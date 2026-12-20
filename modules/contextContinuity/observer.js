'use strict';

/**
 * Context Continuity Engine (CCE) — P0 Trace 观察器
 *
 * - off 模式使用冻结的 NOOP_TRACE，跳过所有遍历与分配。
 * - 每次真实 fetch 前调用 dispatched() 生成单调递增的 attemptId 与独立票据。
 * - 响应对象到票据使用请求局部 WeakMap，并发安全，绝不依赖全局 lastDispatch。
 * - settle() 严格幂等（恰好一次），失败/取消/超时/不完整不推进成功基线。
 * - 所有回调内部异常局部捕获并累计丢弃计数，绝不抛出、绝不吞掉宿主 AbortError。
 */

const { snapshotRequest, compareSnapshots, anonymizeId } = require('./fingerprint');
const { mergeUsageSnapshot } = require('./usage');
const { ALLOWED_OUTCOMES, ALLOWED_PHASES, ALLOWED_EDGES } = require('./telemetry');
const { computeSessionScope, computeToolSetHash } = require('./ledger');

const NOOP_TRACE = Object.freeze({
  enabled: false,
  runId: null,
  setPipelineRevision() {},
  stage() {},
  dispatched() { return null; },
  bindResponse() {},
  ticketForResponse() { return null; },
  usage() {},
  recordPlan() {},
  beginCrossTurn() { return null; },
  recordCrossTurnPresence() {},
  revokeCrossTurn() { return null; },
  getCrossTurnState() { return null; },
  settle() { return false; },
  close() {},
});

class ContinuityTrace {
  constructor({
    runId,
    scopeId,
    routeId = null,
    trackKey = null,
    trackStore = null,
    config,
    telemetry,
    pipelineRevision = 'p0',
    sampleSelected = false,
    providerAffinity = null,
    ledger = null,
    crossTurnIdentity = null,
    now = () => Date.now(),
  }) {
    this.enabled = true;
    this.runId = runId;
    this.scopeId = scopeId;
    this.routeId = routeId;
    this.trackKey = trackKey;
    this.trackStore = trackStore;
    this.config = config;
    this.telemetry = telemetry;
    this.pipelineRevision = pipelineRevision;
    this.sampleSelected = Boolean(sampleSelected);
    this.providerAffinity = providerAffinity;
    this.ledger = ledger;
    this.crossTurnIdentity = crossTurnIdentity;
    this.now = now;

    this.attemptSeq = 0;
    this.hopHighWater = 0;
    this.revision = 0;
    this.generation = 1;
    this.closed = false;

    this.attemptsTotal = 0;
    this.attemptsAccepted = 0;
    this.duplicateSettlements = 0;
    this.droppedErrors = 0;

    // 请求局部绑定，并发安全
    this.records = new Map();
    this.responseTickets = new WeakMap();
    this.pendingStages = new Map();
    this.stageHistory = [];
    this.stageSnapshots = new Map();
    this.stageOrderChanged = false;
    this.prevTurnStages = null;
    this.prevTurnPipelineRevision = null;
    this.lastDispatchEvidence = 'unknown';
    this.lastPlan = null;
    this.firstAcceptedSnapshot = null;
    this.lastAcceptedAttemptId = null;
    this.lastAcceptedToolSetHash = null;
    this.lastAcceptedBindings = null;
    this.lastAcceptedPresence = null;
    this.lastAcceptedSourceRevisions = null;
    this.crossTurnHandle = null;
    this.crossTurnRevoked = false;
    this.crossTurnCommitResult = null;
    this.crossTurnPresenceStats = null;

    if (this.sampleSelected && this.trackStore && this.trackKey) {
      const prev = this.trackStore.get(this.trackKey);
      if (prev && prev.stages) {
        this.prevTurnStages = prev.stages;
        this.prevTurnPipelineRevision = prev.pipelineRevision || null;
      }
    }

    // 基线仅存 HMAC 指纹与统计，不含正文
    this.lastAcceptedSnapshot = null;
    this.lastFailedSnapshot = null;
    this.lastOutcome = 'incomplete';
  }

  setPipelineRevision(revision) {
    if (this.closed || typeof revision !== 'string') return;
    const cleaned = revision.trim().slice(0, 64);
    if (!cleaned) return;
    this.pipelineRevision = cleaned;
    if (this.prevTurnPipelineRevision && this.prevTurnPipelineRevision !== cleaned) {
      this.stageOrderChanged = true;
    }
  }

  _diffTargetsSameSpot(stageDiff, finalDiff) {
    if (!stageDiff || !finalDiff) return false;
    if (stageDiff.domain !== finalDiff.domain) return false;
    if (finalDiff.domain !== 'messages') return true;
    return stageDiff.messageIndex === finalDiff.messageIndex;
  }

  _stageCancelledOutByFinal(stageDiff, finalSnap, prevBaseline, finalDiff) {
    if (!stageDiff || !finalSnap || !prevBaseline) return false;
    // 若阶段修改了某消息索引，但最终派发快照在该索引前无差异或该索引本身与基线已一致，视为后续步骤消除
    if (stageDiff.domain === 'messages' && Number.isSafeInteger(stageDiff.messageIndex)) {
      const idx = stageDiff.messageIndex;
      if (finalDiff && finalDiff.domain === 'messages' && Number.isSafeInteger(finalDiff.messageIndex) && finalDiff.messageIndex > idx) {
        return true;
      }
      if (!finalDiff) {
        return true;
      }
      const bm = prevBaseline.messages?.[idx];
      const fm = finalSnap.messages?.[idx];
      if (bm && fm && !bm.partial && !fm.partial && bm.digest !== null && bm.digest === fm.digest) {
        return true;
      }
    }
    return false;
  }

  _computeAttribution(finalDiff, finalSnap, prevBaseline) {
    if (!this.sampleSelected || this.stageHistory.length === 0) {
      return { evidence: 'unknown', stageChangedCount: 0, entries: [] };
    }
    const changed = this.stageHistory.filter((entry) => entry.comparison !== 'equal' && entry.comparison !== 'unpaired');
    if (!prevBaseline || !finalSnap) {
      return {
        evidence: 'unknown',
        stageChangedCount: changed.length,
        entries: changed.map((e) => ({ ...e, survivesDispatch: null, evidence: 'unknown' })),
      };
    }

    const survivors = [];
    const cancelled = [];
    for (const entry of changed) {
      if (this._diffTargetsSameSpot(entry.firstDiff, finalDiff)) {
        survivors.push(entry);
      } else if (this._stageCancelledOutByFinal(entry.firstDiff, finalSnap, prevBaseline, finalDiff)) {
        cancelled.push(entry);
      }
    }

    let overallEvidence = 'unknown';
    if (survivors.length === 1) {
      overallEvidence = 'candidate';
    } else if (survivors.length > 1) {
      overallEvidence = 'multiple';
    } else if (cancelled.length > 0 && !finalDiff) {
      overallEvidence = 'cancelled_out';
    }

    const entries = [];
    for (const entry of changed) {
      let survivesDispatch = null;
      let ev = 'unknown';
      if (survivors.includes(entry)) {
        survivesDispatch = true;
        ev = survivors.length === 1 ? 'candidate' : 'multiple';
      } else if (cancelled.includes(entry)) {
        survivesDispatch = false;
        ev = 'cancelled_out';
      }
      entries.push({ entry, survivesDispatch, evidence: ev });
    }
    return { evidence: overallEvidence, stageChangedCount: changed.length, entries };
  }

  _safeError() {
    this.droppedErrors += 1;
    try {
      this.telemetry?.recordDrop('error');
    } catch { /* ignore */ }
  }

  _safeEmit(event) {
    try {
      return this.telemetry?.push(event) ?? false;
    } catch {
      this._safeError();
      return false;
    }
  }

  _parseBodyOnce(actual) {
    if (actual?.parsed && typeof actual.parsed === 'object') {
      return { parsed: actual.parsed, ok: true };
    }
    const body = actual?.body;
    if (typeof body !== 'string') {
      return { parsed: null, ok: false };
    }
    const maxBytes = this.config?.diagnostics?.maxScanBytesPerHop || 4 * 1024 * 1024;
    if (Buffer.byteLength(body, 'utf8') > maxBytes * 2) {
      // 超大序列化请求体不重复 JSON.parse，避免拖垮内存
      return { parsed: null, ok: false, oversized: true };
    }
    try {
      const parsed = JSON.parse(body);
      return parsed && typeof parsed === 'object' ? { parsed, ok: true } : { parsed: null, ok: false };
    } catch {
      return { parsed: null, ok: false };
    }
  }

  stage(key, ordinal, edge, view) {
    if (!this.sampleSelected || this.closed) return;
    try {
      const safeEdge = ALLOWED_EDGES.has(edge) ? edge : 'out';
      const safeOrdinal = Number.isSafeInteger(ordinal) && ordinal >= 0 ? ordinal : 0;
      const stageId = `${String(key ?? 'unknown').replace(/^\$/, '').replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 48)}` || 'unknown';
      const mapKey = `${this.pipelineRevision}:${stageId}:${safeOrdinal}`;

      const messages = Array.isArray(view)
        ? view
        : Array.isArray(view?.messages)
          ? view.messages
          : null;
      const snap = messages
        ? snapshotRequest({ messages }, this.config?.diagnostics)
        : null;

      if (safeEdge === 'skip') {
        this.pendingStages.delete(mapKey);
        this._safeEmit({
          event: 'stage_diff',
          runId: this.runId,
          scopeId: this.scopeId,
          pipelineRevision: this.pipelineRevision,
          stageKey: stageId,
          ordinal: safeOrdinal,
          edge: 'skip',
          comparison: 'unpaired',
          verifiedCommonBytes: 0,
          firstDiff: null,
          evidence: 'unknown',
          partial: false,
          survivesDispatch: null,
          crossTurnComparison: null,
          stageOrderChanged: this.stageOrderChanged,
        });
        return;
      }

      if (safeEdge === 'error') {
        const beforeSnap = this.pendingStages.get(mapKey) || null;
        this.pendingStages.delete(mapKey);
        // 若插件原地改写后再抛错且传入了 view，仍可检出实际差异
        if (beforeSnap && snap) {
          const errDiff = compareSnapshots(beforeSnap, snap);
          this.stageSnapshots.set(mapKey, snap);
          const record = {
            stageKey: stageId,
            ordinal: safeOrdinal,
            edge: 'error',
            comparison: errDiff.comparison,
            verifiedCommonBytes: errDiff.verifiedCommonBytes,
            firstDiff: errDiff.firstDiff,
            partial: snap.partial || beforeSnap.partial,
            crossTurnComparison: null,
          };
          this.stageHistory.push(record);
          this._safeEmit({
            event: 'stage_diff',
            runId: this.runId,
            scopeId: this.scopeId,
            pipelineRevision: this.pipelineRevision,
            ...record,
            evidence: errDiff.comparison === 'equal' ? 'unknown' : 'candidate',
            survivesDispatch: null,
            stageOrderChanged: this.stageOrderChanged,
          });
        } else {
          this._safeEmit({
            event: 'stage_diff',
            runId: this.runId,
            scopeId: this.scopeId,
            pipelineRevision: this.pipelineRevision,
            stageKey: stageId,
            ordinal: safeOrdinal,
            edge: 'error',
            comparison: 'unpaired',
            verifiedCommonBytes: 0,
            firstDiff: null,
            evidence: 'unknown',
            partial: Boolean(snap?.partial),
            survivesDispatch: null,
            crossTurnComparison: null,
            stageOrderChanged: this.stageOrderChanged,
          });
        }
        return;
      }

      if (safeEdge === 'in') {
        if (snap) this.pendingStages.set(mapKey, snap);
        return;
      }

      const beforeSnap = this.pendingStages.get(mapKey) || null;
      this.pendingStages.delete(mapKey);
      if (!beforeSnap || !snap) {
        this._safeEmit({
          event: 'stage_diff',
          runId: this.runId,
          scopeId: this.scopeId,
          pipelineRevision: this.pipelineRevision,
          stageKey: stageId,
          ordinal: safeOrdinal,
          edge: 'out',
          comparison: 'unpaired',
          verifiedCommonBytes: 0,
          firstDiff: null,
          evidence: 'unknown',
          partial: Boolean(snap?.partial),
          survivesDispatch: null,
          crossTurnComparison: null,
          stageOrderChanged: this.stageOrderChanged,
        });
        return;
      }

      const diff = compareSnapshots(beforeSnap, snap);
      this.stageSnapshots.set(mapKey, snap);

      // 与上一成功请求同阶段比较（仅当 pipelineRevision 未变）
      let crossTurnComparison = null;
      if (!this.stageOrderChanged && this.prevTurnStages) {
        const prevStageSnap = this.prevTurnStages.get(mapKey);
        if (prevStageSnap) {
          crossTurnComparison = compareSnapshots(prevStageSnap, snap).comparison;
        }
      }

      const record = {
        stageKey: stageId,
        ordinal: safeOrdinal,
        edge: 'out',
        comparison: diff.comparison,
        verifiedCommonBytes: diff.verifiedCommonBytes,
        firstDiff: diff.firstDiff,
        partial: snap.partial || beforeSnap.partial,
        crossTurnComparison,
      };
      this.stageHistory.push(record);
      this._safeEmit({
        event: 'stage_diff',
        runId: this.runId,
        scopeId: this.scopeId,
        pipelineRevision: this.pipelineRevision,
        ...record,
        evidence: diff.comparison === 'equal' ? 'unknown' : 'candidate',
        survivesDispatch: null,
        stageOrderChanged: this.stageOrderChanged,
      });
    } catch {
      this._safeError();
    }
  }

  dispatched(hopInfo, actual) {
    if (this.closed) return null;
    try {
      const hopNum = Number.isSafeInteger(hopInfo?.hop) && hopInfo.hop > 0
        ? hopInfo.hop
        : Math.max(1, this.hopHighWater || 1);
      if (hopNum > this.hopHighWater) this.hopHighWater = hopNum;

      const phase = ALLOWED_PHASES.has(hopInfo?.phase) ? hopInfo.phase : 'initial';
      const retryOf = typeof hopInfo?.retryOf === 'string' ? hopInfo.retryOf : null;

      this.attemptSeq += 1;
      this.attemptsTotal += 1;
      const attemptId = `${this.runId}.${this.attemptSeq}`;

      const { parsed, ok, oversized } = this._parseBodyOnce(actual);
      const model = (typeof parsed?.model === 'string' && parsed.model)
        || (typeof actual?.model === 'string' && actual.model)
        || null;
      const routeScope = typeof actual?.routeScope === 'string' && actual.routeScope
        ? actual.routeScope
        : null;
      const routeId = routeScope ? anonymizeId('r', routeScope) : this.routeId;

      const snapshot = ok
        ? snapshotRequest(parsed, this.config?.diagnostics)
        : null;

      // 决定比较基线：先看同轮已接受基线，再看跨轮短期基线（含首跳对首跳次级基线）
      let baseline = null;
      let baselineKind = 'none';
      let prevFirstHopBaseline = null;
      if (this.lastAcceptedSnapshot) {
        baseline = this.lastAcceptedSnapshot;
        baselineKind = 'previous_hop';
      } else if (this.crossTurnHandle?.lastHopBaseline) {
        baseline = this.crossTurnHandle.lastHopBaseline;
        baselineKind = 'previous_turn';
        prevFirstHopBaseline = this.crossTurnHandle.firstHopBaseline || null;
      } else if (this.trackStore && this.trackKey) {
        const prevTurn = this.trackStore.get(this.trackKey);
        if (prevTurn && prevTurn.routeId === routeId && prevTurn.model === model) {
          baseline = prevTurn.snapshot;
          baselineKind = 'previous_turn';
          prevFirstHopBaseline = prevTurn.firstHopSnapshot || null;
        }
      }

      let firstHopDiff = null;
      if (hopNum === 1 && phase === 'initial' && snapshot && prevFirstHopBaseline) {
        firstHopDiff = compareSnapshots(prevFirstHopBaseline, snapshot);
      }

      let diff;
      let reason = null;
      if (!snapshot) {
        diff = {
          comparison: oversized ? 'partial' : 'cold',
          verifiedCommonBytes: 0,
          previousComparableBytes: baseline?.totalMessageBytes || 0,
          firstDiff: null,
          toolsChanged: false,
          toolChoiceChanged: false,
          systemChanged: false,
          unknownControlChange: false,
          transportChanged: false,
        };
        reason = 'observer_budget';
      } else if (!baseline) {
        diff = compareSnapshots(null, snapshot);
        reason = this.trackKey ? 'cold_start' : 'missing_identity';
      } else {
        diff = compareSnapshots(baseline, snapshot);
        if (diff.toolsChanged) reason = 'tools_changed';
      }

      const attribution = hopNum === 1 && phase === 'initial'
        ? this._computeAttribution(diff.firstDiff, snapshot, baseline)
        : { evidence: 'unknown', stageChangedCount: 0, entries: [] };
      if (hopNum === 1 && phase === 'initial') {
        this.lastDispatchEvidence = attribution.evidence;
        // 为曾产生差异的阶段补发归因结论（标注是否存活至最终派发 / 是否被后续步骤消除）
        for (const item of attribution.entries) {
          this._safeEmit({
            event: 'stage_diff',
            runId: this.runId,
            scopeId: this.scopeId,
            pipelineRevision: this.pipelineRevision,
            stageKey: item.entry.stageKey,
            ordinal: item.entry.ordinal,
            edge: item.entry.edge,
            comparison: item.entry.comparison,
            verifiedCommonBytes: item.entry.verifiedCommonBytes,
            firstDiff: item.entry.firstDiff,
            evidence: item.evidence,
            partial: item.entry.partial,
            survivesDispatch: item.survivesDispatch,
            crossTurnComparison: item.entry.crossTurnComparison,
            stageOrderChanged: this.stageOrderChanged,
          });
        }
      }

      const ticket = Object.freeze({
        attemptId,
        baseRevision: this.revision,
        generation: this.generation,
      });

      this.records.set(attemptId, {
        attemptId,
        hop: hopNum,
        phase,
        retryOf,
        model,
        routeId,
        baselineKind,
        snapshot,
        diff,
        reason,
        evidence: attribution.evidence,
        usage: null,
        settled: false,
        createdAt: this.now(),
      });

      this._safeEmit({
        event: 'dispatch',
        runId: this.runId,
        hop: hopNum,
        attemptId,
        phase,
        retryOf,
        scopeId: this.scopeId,
        routeId,
        model,
        pipelineRevision: this.pipelineRevision,
        baselineKind,
        comparison: diff.comparison,
        verifiedCommonBytes: diff.verifiedCommonBytes,
        previousComparableBytes: diff.previousComparableBytes,
        firstDiff: diff.firstDiff,
        toolsChanged: diff.toolsChanged,
        toolChoiceChanged: diff.toolChoiceChanged,
        systemChanged: diff.systemChanged,
        unknownControlChange: diff.unknownControlChange,
        transportChanged: diff.transportChanged,
        scannedBytes: snapshot?.scannedBytes ?? 0,
        partial: Boolean(snapshot?.partial || oversized),
        reason,
        evidence: attribution.evidence,
        stageChangedCount: this.sampleSelected ? attribution.stageChangedCount : null,
        ledgerState: this.crossTurnHandle?.state || null,
        firstHopComparison: firstHopDiff ? firstHopDiff.comparison : null,
        firstHopVerifiedCommonBytes: firstHopDiff ? firstHopDiff.verifiedCommonBytes : null,
        firstHopPreviousComparableBytes: firstHopDiff ? firstHopDiff.previousComparableBytes : null,
      });

      return ticket;
    } catch {
      this._safeError();
      return null;
    }
  }

  bindResponse(response, ticket) {
    if (!response || typeof response !== 'object' || !ticket?.attemptId) return;
    try {
      this.responseTickets.set(response, ticket);
    } catch {
      this._safeError();
    }
  }

  ticketForResponse(response) {
    if (!response || typeof response !== 'object') return null;
    try {
      return this.responseTickets.get(response) || null;
    } catch {
      this._safeError();
      return null;
    }
  }

  usage(ticket, raw, options = {}) {
    if (!ticket?.attemptId) return;
    try {
      const rec = this.records.get(ticket.attemptId);
      if (!rec) return;
      rec.usage = mergeUsageSnapshot(rec.usage, raw, options);
    } catch {
      this._safeError();
    }
  }

  settle(ticket, outcome, meta = {}) {
    if (!ticket?.attemptId) return false;
    try {
      const rec = this.records.get(ticket.attemptId);
      if (!rec) return false;
      if (rec.settled) {
        this.duplicateSettlements += 1;
        return false;
      }

      const safeOutcome = ALLOWED_OUTCOMES.has(outcome) ? outcome : 'incomplete';
      rec.settled = true;
      rec.outcome = safeOutcome;
      this.lastOutcome = safeOutcome;

      // 仅 accepted 才推进成功基线；失败/取消/超时/不完整/被替换绝不覆盖成功基线
      if (safeOutcome === 'accepted') {
        this.attemptsAccepted += 1;
        if (rec.snapshot) {
          if (!this.firstAcceptedSnapshot) {
            this.firstAcceptedSnapshot = rec.snapshot;
          }
          this.lastAcceptedSnapshot = rec.snapshot;
          this.lastAcceptedAttemptId = rec.attemptId;
          this.lastAcceptedModel = rec.model;
          this.lastAcceptedRouteId = rec.routeId;
          this.revision += 1;
        }
      } else if (rec.snapshot) {
        this.lastFailedSnapshot = rec.snapshot;
      }

      const reason = meta?.reason || (rec.usage === null ? 'usage_missing' : rec.reason);

      this._safeEmit({
        event: 'settlement',
        runId: this.runId,
        hop: rec.hop,
        attemptId: rec.attemptId,
        phase: rec.phase,
        retryOf: rec.retryOf,
        scopeId: this.scopeId,
        routeId: rec.routeId,
        model: rec.model,
        baselineKind: rec.baselineKind,
        outcome: safeOutcome,
        comparison: rec.diff.comparison,
        verifiedCommonBytes: rec.diff.verifiedCommonBytes,
        firstDiff: rec.diff.firstDiff,
        toolsChanged: rec.diff.toolsChanged,
        evidence: rec.evidence || 'unknown',
        usage: rec.usage,
        duplicateSettlements: this.duplicateSettlements,
        reason,
      });

      // 释放本 attempt 对快照的强引用（若未成为最新基线）
      if (
        rec.snapshot !== this.lastAcceptedSnapshot
        && rec.snapshot !== this.firstAcceptedSnapshot
        && rec.snapshot !== this.lastFailedSnapshot
      ) {
        rec.snapshot = null;
      }
      return true;
    } catch {
      this._safeError();
      return false;
    }
  }

  recordPlan(plan) {
    if (!plan || typeof plan !== 'object' || this.closed) return;
    try {
      this.lastPlan = {
        disposition: typeof plan.disposition === 'string' ? plan.disposition : 'legacy',
        reasons: Array.isArray(plan.reasons) ? plan.reasons.slice(0, 8) : [],
        prefixPreserved: Boolean(plan.prefixPreserved),
        replanned: Boolean(plan.replanned),
        baseRevision: Number.isSafeInteger(plan.baseRevision) ? plan.baseRevision : this.revision,
        ts: this.now(),
      };
    } catch {
      this._safeError();
    }
  }

  beginCrossTurn(body, ctx = {}) {
    if (!this.ledger || this.config?.features?.crossTurn !== true || this.closed) {
      return null;
    }
    try {
      const idBase = this.crossTurnIdentity || {};
      const snapshot = ctx.snapshot && typeof ctx.snapshot === 'object'
        ? ctx.snapshot
        : (body && typeof body === 'object' ? snapshotRequest(body, this.config?.diagnostics) : null);
      const sessionIdentity = ctx.sessionIdentity || ctx.sessionId || idBase.sessionIdentity || idBase.sessionId || null;
      const routeScope = ctx.routeScope || ctx.route || idBase.routeScope || idBase.route || null;
      const providerScope = ctx.providerScope || (routeScope ? anonymizeId('r', routeScope) : this.routeId);
      const effectivePhase = ctx.phase || (ctx.isAux || idBase.isAux ? 'aux' : 'initial');
      const hasRevokeSignal = Boolean(
        ctx.revoked === true
        || ctx.revoke === true
        || ctx.deleted === true
        || (Array.isArray(ctx.revokedEntryIds) && ctx.revokedEntryIds.length > 0)
      );
      const handle = this.ledger.beginTurn({
        ...idBase,
        ...ctx,
        sessionIdentity,
        routeScope,
        providerScope,
        phase: effectivePhase,
        revoked: hasRevokeSignal,
        deleted: Boolean(ctx.deleted),
        scopeWideRevoke: ctx.scopeWideRevoke !== false,
        body,
        snapshot,
        model: ctx.model || body?.model || idBase.model || null,
        tools: ctx.tools !== undefined ? ctx.tools : body?.tools,
        functions: ctx.functions !== undefined ? ctx.functions : body?.functions,
        diagnostics: this.config?.diagnostics,
      });
      this.crossTurnHandle = handle;
      if (handle?.toolSetHash) {
        this.lastAcceptedToolSetHash = handle.toolSetHash;
      } else if (body && typeof body === 'object') {
        this.lastAcceptedToolSetHash = computeToolSetHash(body);
      }
      if (Number.isSafeInteger(handle?.nextGeneration) && handle.nextGeneration > 0) {
        this.generation = handle.nextGeneration;
      }
      if (hasRevokeSignal) {
        this.crossTurnRevoked = true;
      }
      return handle;
    } catch {
      this._safeError();
      return null;
    }
  }

  recordCrossTurnPresence(reconcileResult, bindings = null) {
    if (!reconcileResult || typeof reconcileResult !== 'object' || this.closed) return;
    try {
      const resolvedBindings = Array.isArray(bindings)
        ? bindings
        : (Array.isArray(reconcileResult.extracted?.orderedBindings) ? reconcileResult.extracted.orderedBindings : null);
      if (resolvedBindings) {
        this.lastAcceptedBindings = resolvedBindings;
      }
      if (reconcileResult.presence && typeof reconcileResult.presence === 'object') {
        this.lastAcceptedPresence = reconcileResult.presence;
        const srcRevs = {};
        for (const [eid, rec] of Object.entries(reconcileResult.presence)) {
          if (rec && typeof rec.revision === 'string' && rec.revision) {
            srcRevs[eid] = rec.revision;
          }
        }
        this.lastAcceptedSourceRevisions = srcRevs;
      }
      const counts = reconcileResult.summary || reconcileResult.counts || null;
      if (counts && typeof counts === 'object') {
        this.crossTurnPresenceStats = {
          full: Number.isSafeInteger(counts.full) ? counts.full : 0,
          excerpt: Number.isSafeInteger(counts.excerpt) ? counts.excerpt : 0,
          pointer: Number.isSafeInteger(counts.pointer) ? counts.pointer : 0,
          absent: Number.isSafeInteger(counts.absent) ? counts.absent : 0,
        };
      }
      const revokedList = Array.isArray(reconcileResult.revoked)
        ? reconcileResult.revoked
        : (Array.isArray(reconcileResult.revokedEntries) ? reconcileResult.revokedEntries : []);
      if (revokedList.length > 0) {
        this.revokeCrossTurn(
          revokedList.map((e) => e?.entryId).filter(Boolean),
          'policy_revoked',
        );
      }
    } catch {
      this._safeError();
    }
  }

  revokeCrossTurn(entryIds = null, reason = 'policy_revoked') {
    if (!this.ledger) return null;
    try {
      this.crossTurnRevoked = true;
      const idBase = this.crossTurnIdentity || {};
      const sessionScope = this.crossTurnHandle?.sessionScope
        || computeSessionScope({
          userScope: idBase.userScope,
          agent: idBase.agent,
          sessionIdentity: idBase.sessionIdentity || idBase.sessionId,
          branch: idBase.branch,
        });
      if (!sessionScope) return null;
      return this.ledger.revoke({
        sessionScope,
        reason,
      });
    } catch {
      this._safeError();
      return null;
    }
  }

  getCrossTurnState() {
    return {
      handle: this.crossTurnHandle,
      commitResult: this.crossTurnCommitResult,
      presenceStats: this.crossTurnPresenceStats,
      revoked: this.crossTurnRevoked,
    };
  }

  close(defaultOutcome = 'cancelled') {
    if (this.closed) return;
    try {
      const safeDefault = ALLOWED_OUTCOMES.has(defaultOutcome) ? defaultOutcome : 'cancelled';
      for (const rec of this.records.values()) {
        if (!rec.settled) {
          this.settle({ attemptId: rec.attemptId }, safeDefault, { reason: 'closed_unsettled' });
        }
      }
      this.closed = true;

      // 若有已确认的逻辑轮成功基线且存在可信作用域键，发布跨轮短期指纹基线（零正文）
      if (this.trackStore && this.trackKey && this.lastAcceptedSnapshot && this.attemptsAccepted > 0) {
        this.trackStore.set(this.trackKey, {
          snapshot: this.lastAcceptedSnapshot,
          firstHopSnapshot: this.firstAcceptedSnapshot || this.lastAcceptedSnapshot,
          model: this.lastAcceptedModel || null,
          routeId: this.lastAcceptedRouteId || this.routeId,
          pipelineRevision: this.pipelineRevision,
          stages: this.sampleSelected && this.stageSnapshots.size > 0
            ? new Map(this.stageSnapshots)
            : null,
          ts: this.now(),
        });
      }

      // P3 跨轮 Ledger CAS 提交：仅在宿主确认逻辑轮完整接受时发布；半轮/中断绝不入账，已发生的撤权永不回滚
      if (this.ledger && this.config?.features?.crossTurn === true && this.crossTurnHandle) {
        if (safeDefault === 'accepted' && this.attemptsAccepted > 0 && this.lastAcceptedSnapshot) {
          this.crossTurnCommitResult = this.ledger.commitTurn(this.crossTurnHandle, {
            outcome: 'accepted',
            incomplete: false,
            firstHopSnapshot: this.firstAcceptedSnapshot || this.lastAcceptedSnapshot,
            lastHopSnapshot: this.lastAcceptedSnapshot,
            actualModel: this.lastAcceptedModel || this.crossTurnHandle.model,
            actualProviderScope: this.lastAcceptedRouteId || this.crossTurnHandle.providerScope,
            toolSetHash: this.lastAcceptedToolSetHash || this.crossTurnHandle.toolSetHash,
            orderedBindings: this.lastAcceptedBindings || this.crossTurnHandle.survivingAncestorBindings || [],
            sourceRevisions: this.lastAcceptedSourceRevisions || {},
            presence: this.lastAcceptedPresence || this.crossTurnHandle.presenceSeed || {},
            lastAcceptedAttempt: this.lastAcceptedAttemptId,
          });
        } else {
          this.crossTurnCommitResult = {
            committed: false,
            conflict: false,
            reason: this.crossTurnRevoked ? 'policy_revoked' : 'incomplete_turn',
          };
        }
      }

      this._safeEmit({
        event: 'run_summary',
        runId: this.runId,
        scopeId: this.scopeId,
        attemptsTotal: this.attemptsTotal,
        attemptsAccepted: this.attemptsAccepted,
        hopsTotal: this.hopHighWater,
        duplicateSettlements: this.duplicateSettlements,
        droppedErrors: this.droppedErrors,
        outcome: this.attemptsAccepted > 0 ? 'accepted' : this.lastOutcome,
        ledgerState: this.crossTurnHandle?.state || null,
        ledgerCommitted: this.crossTurnCommitResult ? Boolean(this.crossTurnCommitResult.committed) : null,
        ledgerConflict: Boolean(this.crossTurnCommitResult?.conflict),
        ledgerReason: this.crossTurnCommitResult?.reason || this.crossTurnHandle?.reason || null,
        presenceFullCount: this.crossTurnPresenceStats ? this.crossTurnPresenceStats.full : null,
        presenceExcerptCount: this.crossTurnPresenceStats ? this.crossTurnPresenceStats.excerpt : null,
        presencePointerCount: this.crossTurnPresenceStats ? this.crossTurnPresenceStats.pointer : null,
        presenceAbsentCount: this.crossTurnPresenceStats ? this.crossTurnPresenceStats.absent : null,
      });

      if (this.droppedErrors > 0) {
        try { this.telemetry?.emitDropSummary(); } catch { this._safeError(); }
      }
    } catch {
      this._safeError();
    } finally {
      this.closed = true;
      this.pendingStages.clear();
      this.stageHistory = [];
      this.stageSnapshots.clear();
      this.prevTurnStages = null;
      this.records.clear();
      this.firstAcceptedSnapshot = null;
      this.lastAcceptedSnapshot = null;
      this.lastFailedSnapshot = null;
    }
  }
}

module.exports = {
  NOOP_TRACE,
  ContinuityTrace,
};
