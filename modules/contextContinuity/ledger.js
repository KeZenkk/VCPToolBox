'use strict';

/**
 * Context Continuity Engine (CCE) — P3-A 可丢弃进程内跨轮 Ledger 与 7 态状态机
 *
 * 硬契约（见 docs/CONTEXT_CONTINUITY_ENGINE.md §10 & §20.2）：
 * - 严格零正文、进程内可丢弃表示索引；重启、TTL 过期、容量驱逐与跨进程未命中一律安全冷启动 FRESH。
 * - 双层不可逆匿名作用域：sessionScope 与 trackScope，绝不以 IP、客户端自报文本、首句相似度或密钥明文作复用依据。
 * - 7 态优先级：撤销/强制失效 → BYPASS → REWIND / REBASE → FRESH → RETRY / TOOL / APPEND。
 * - A→B→A 严格按 trackScope 隔离，绝不把 B 轨的工具签名或绑定移植给 A。
 * - 并发 CAS 原子提交：epoch/generation/revision 不一致时丢弃旧候选（commit_conflict），绝不阻塞或污染业务响应。
 * - revoke 立即递增 epoch 并清除受影响索引与派生绑定，即使后续推理失败也不回滚，彻底阻止迟到流复活旧状态。
 */

const { anonymizeId, compareSnapshots } = require('./fingerprint');

const LEDGER_STATES = Object.freeze({
  BYPASS: 'BYPASS',
  FRESH: 'FRESH',
  APPEND: 'APPEND',
  TOOL: 'TOOL',
  RETRY: 'RETRY',
  REWIND: 'REWIND',
  REBASE: 'REBASE',
});

const DEFAULT_MAX_TRACKS = 128;
const DEFAULT_MAX_LEDGER_BYTES = 16 * 1024 * 1024;
const DEFAULT_TTL_SECONDS = 1800;
const MAX_SESSION_EPOCH_ENTRIES = 2048;

function normStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function safePositiveInt(value, fallback, cap) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return fallback;
  return cap ? Math.min(value, cap) : value;
}

/**
 * 计算不可逆会话作用域（缺权威 sessionIdentity 时返回 null，强制 BYPASS）。
 */
function computeSessionScope({ userScope = '', agent = '', sessionIdentity = '', branch = '' } = {}) {
  const sid = normStr(sessionIdentity);
  if (!sid) return null;
  const payload = JSON.stringify([
    normStr(userScope),
    normStr(agent),
    sid,
    normStr(branch),
  ]);
  return anonymizeId('ss', payload);
}

/**
 * 计算不可逆轨迹作用域（绑定会话 + 渠道 + 实际模型 + 投影版本 + 策略权限版本）。
 */
function computeTrackScope({
  sessionScope,
  routeScope = '',
  model = '',
  projectionRevision = 'p0',
  policyRevision = 'pol0',
} = {}) {
  if (!sessionScope || typeof sessionScope !== 'string') return null;
  const payload = JSON.stringify([
    sessionScope,
    normStr(routeScope),
    normStr(model).toLowerCase(),
    normStr(projectionRevision) || 'p0',
    normStr(policyRevision) || 'pol0',
  ]);
  return anonymizeId('ts', payload);
}

/**
 * 计算工具定义集合的脱敏稳定摘要（顺序/名称/参数 schema 变化均会换值）。
 */
function computeToolSetHash(bodyOrTools) {
  let tools = null;
  let toolChoice = undefined;
  if (Array.isArray(bodyOrTools)) {
    tools = bodyOrTools;
  } else if (bodyOrTools && typeof bodyOrTools === 'object') {
    if (Array.isArray(bodyOrTools.tools)) tools = bodyOrTools.tools;
    else if (Array.isArray(bodyOrTools.functions)) tools = bodyOrTools.functions;
    if (Object.prototype.hasOwnProperty.call(bodyOrTools, 'tool_choice')) {
      toolChoice = bodyOrTools.tool_choice;
    }
  }
  if (!tools && toolChoice === undefined) return 'tl_none';
  try {
    return anonymizeId('tl', JSON.stringify({ tools: tools || [], toolChoice: toolChoice ?? null }));
  } catch {
    return 'tl_unserializable';
  }
}

/**
 * 脱敏复制绑定摘要列表（严禁带入任何正文或原始路径）。
 */
function sanitizeBindingSummary(binding) {
  if (!binding || typeof binding !== 'object') return null;
  const id = normStr(binding.id);
  const revision = normStr(binding.revision);
  if (!id || !revision) return null;
  return {
    id: id.slice(0, 128),
    revision: revision.slice(0, 64),
    kind: normStr(binding.kind).slice(0, 24) || 'opaque',
    lifetime: normStr(binding.lifetime).slice(0, 24) || 'turn',
    delivery: normStr(binding.delivery).slice(0, 24) || 'preserve',
    messageIndex: Number.isSafeInteger(binding.messageIndex) && binding.messageIndex >= 0
      ? binding.messageIndex
      : (Number.isSafeInteger(binding.binding?.messageIndex) && binding.binding.messageIndex >= 0
          ? binding.binding.messageIndex
          : null),
    part: Number.isSafeInteger(binding.part) && binding.part >= 0
      ? binding.part
      : (Number.isSafeInteger(binding.binding?.part) ? binding.binding.part : 0),
    start: Number.isSafeInteger(binding.start) && binding.start >= 0
      ? binding.start
      : (Number.isSafeInteger(binding.binding?.start) ? binding.binding.start : 0),
    end: Number.isSafeInteger(binding.end) && binding.end >= 0
      ? binding.end
      : (Number.isSafeInteger(binding.binding?.end) ? binding.binding.end : 0),
    viewRevision: Number.isSafeInteger(binding.viewRevision)
      ? binding.viewRevision
      : (Number.isSafeInteger(binding.binding?.viewRevision) ? binding.binding.viewRevision : 0),
    role: normStr(binding.originalRole || binding.role).slice(0, 24) || 'unknown',
    authority: normStr(binding.authority).slice(0, 32) || 'untrusted',
    opaque: Boolean(binding.opaque || binding.kind === 'opaque'),
    groupId: normStr(binding.groupId).slice(0, 64) || null,
  };
}

function sanitizeOrderedBindings(bindings, maxItems = 512) {
  if (!Array.isArray(bindings) || bindings.length === 0) return [];
  const out = [];
  const cap = Math.min(bindings.length, maxItems);
  for (let i = 0; i < cap; i++) {
    const clean = sanitizeBindingSummary(bindings[i]);
    if (clean) out.push(clean);
  }
  return out;
}

function sanitizeSourceRevisions(sourceRevisions) {
  if (!sourceRevisions || typeof sourceRevisions !== 'object' || Array.isArray(sourceRevisions)) return {};
  const out = {};
  const keys = Object.keys(sourceRevisions).slice(0, 128);
  for (const key of keys) {
    const safeKey = normStr(key).slice(0, 64);
    const val = normStr(sourceRevisions[key]).slice(0, 64);
    if (safeKey && val) out[safeKey] = val;
  }
  return out;
}

function sanitizePresenceMap(presence, maxItems = 256) {
  if (!presence) return {};
  const entries = presence instanceof Map
    ? Array.from(presence.entries())
    : (typeof presence === 'object' && !Array.isArray(presence) ? Object.entries(presence) : []);
  const out = {};
  let count = 0;
  for (const [rawKey, item] of entries) {
    if (count >= maxItems) break;
    if (!item || typeof item !== 'object') continue;
    const entryId = normStr(item.entryId || rawKey).slice(0, 128);
    if (!entryId) continue;
    const rep = item.representation;
    const safeRep = rep === 'full' || rep === 'excerpt' || rep === 'pointer' || rep === 'absent'
      ? rep
      : 'absent';
    out[entryId] = {
      entryId,
      revision: normStr(item.revision).slice(0, 64),
      scopeHash: normStr(item.scopeHash).slice(0, 64),
      representation: safeRep,
      generation: Number.isSafeInteger(item.generation) && item.generation >= 0 ? item.generation : 0,
      survivingBinding: item.survivingBinding && typeof item.survivingBinding === 'object'
        ? {
            messageIndex: Number.isSafeInteger(item.survivingBinding.messageIndex) ? item.survivingBinding.messageIndex : null,
            part: Number.isSafeInteger(item.survivingBinding.part) ? item.survivingBinding.part : 0,
            start: Number.isSafeInteger(item.survivingBinding.start) ? item.survivingBinding.start : 0,
            end: Number.isSafeInteger(item.survivingBinding.end) ? item.survivingBinding.end : 0,
            role: normStr(item.survivingBinding.role).slice(0, 24) || 'unknown',
          }
        : null,
      lastFullHop: Number.isSafeInteger(item.lastFullHop) && item.lastFullHop >= 0 ? item.lastFullHop : null,
      lastPointerHop: Number.isSafeInteger(item.lastPointerHop) && item.lastPointerHop >= 0 ? item.lastPointerHop : null,
    };
    count += 1;
  }
  return out;
}

function estimateSnapshotBytes(snap) {
  if (!snap || typeof snap !== 'object') return 0;
  const msgs = Array.isArray(snap.messages) ? snap.messages : [];
  let bytes = 256;
  for (let i = 0; i < msgs.length; i++) {
    const parts = Array.isArray(msgs[i]?.parts) ? msgs[i].parts : [];
    bytes += 96;
    for (let j = 0; j < parts.length; j++) {
      const blocks = Array.isArray(parts[j]?.blocks) ? parts[j].blocks : [];
      bytes += 64 + blocks.length * 40;
    }
  }
  return bytes;
}

function estimateEntryBytes(entry) {
  const bindingsBytes = (entry.orderedBindings?.length || 0) * 180;
  const presenceBytes = Object.keys(entry.presence || {}).length * 220;
  const revBytes = Object.keys(entry.sourceRevisions || {}).length * 80;
  const snapBytes = estimateSnapshotBytes(entry.firstHopSnapshot)
    + (entry.lastHopSnapshot === entry.firstHopSnapshot ? 0 : estimateSnapshotBytes(entry.lastHopSnapshot));
  return 512 + bindingsBytes + presenceBytes + revBytes + snapBytes;
}

/**
 * 计算两个 snapshotRequest 之间逐消息完整一致的祖先消息数量。
 * 严禁把最长公共子序列当作连续前缀，只接受从 index 0 开始的连续全等前缀。
 */
function computeVerifiedAncestorMessageCount(prevSnap, currSnap, diff) {
  if (!prevSnap || !currSnap) return 0;
  const prevMsgs = Array.isArray(prevSnap.messages) ? prevSnap.messages : [];
  const currMsgs = Array.isArray(currSnap.messages) ? currSnap.messages : [];
  if (diff && (diff.toolsChanged || diff.toolChoiceChanged || diff.systemChanged)) {
    return 0;
  }
  if (diff && diff.comparison === 'equal') {
    return Math.min(prevMsgs.length, currMsgs.length);
  }
  if (diff && diff.comparison === 'append') {
    return prevMsgs.length;
  }
  if (diff && diff.comparison === 'truncate') {
    return currMsgs.length;
  }
  if (diff && diff.firstDiff && diff.firstDiff.domain === 'messages' && Number.isSafeInteger(diff.firstDiff.messageIndex)) {
    return Math.max(0, Math.min(diff.firstDiff.messageIndex, prevMsgs.length, currMsgs.length));
  }
  // 回退逐消息摘要严格比对
  const limit = Math.min(prevMsgs.length, currMsgs.length);
  let matched = 0;
  for (let i = 0; i < limit; i++) {
    if (prevMsgs[i]?.digest && prevMsgs[i].digest === currMsgs[i]?.digest && prevMsgs[i]?.role === currMsgs[i]?.role) {
      matched += 1;
    } else {
      break;
    }
  }
  return matched;
}

function filterAncestorBindings(orderedBindings, ancestorMessageCount) {
  if (!Array.isArray(orderedBindings) || ancestorMessageCount <= 0) return [];
  return orderedBindings.filter(
    (b) => Number.isSafeInteger(b.messageIndex) && b.messageIndex >= 0 && b.messageIndex < ancestorMessageCount
  );
}

function filterAncestorPresence(presenceMap, ancestorMessageCount) {
  if (!presenceMap || typeof presenceMap !== 'object' || ancestorMessageCount <= 0) return {};
  const out = {};
  for (const [k, v] of Object.entries(presenceMap)) {
    const idx = v?.survivingBinding?.messageIndex;
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < ancestorMessageCount) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * 进程内可丢弃跨轮 Ledger。
 */
class CrossTurnLedger {
  constructor(options = {}) {
    this.maxTracks = safePositiveInt(options.maxTracks, DEFAULT_MAX_TRACKS, 1024);
    this.maxPresencePerTrack = safePositiveInt(options.maxPresencePerTrack, 256, 2048);
    this.maxLedgerBytes = safePositiveInt(options.maxLedgerBytes, DEFAULT_MAX_LEDGER_BYTES, 64 * 1024 * 1024);
    this.ttlMs = safePositiveInt(options.ttlSeconds, DEFAULT_TTL_SECONDS, 86400) * 1000;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();

    this._tracks = new Map();
    this._residentBytes = 0;
    this._globalEpoch = 0;
    this._sessionEpochs = new Map();
    this._sessionRevoked = new Map();
    this._sessionLastTrack = new Map();
    this._handleSeq = 0;

    this._stats = {
      begins: 0,
      commits: 0,
      commitConflicts: 0,
      revocations: 0,
      evictionsTtl: 0,
      evictionsCap: 0,
      byState: {
        BYPASS: 0,
        FRESH: 0,
        APPEND: 0,
        TOOL: 0,
        RETRY: 0,
        REWIND: 0,
        REBASE: 0,
      },
    };
  }

  _getCurrentEpoch(sessionScope) {
    const sessEpoch = sessionScope ? (this._sessionEpochs.get(sessionScope) || 0) : 0;
    return this._globalEpoch + sessEpoch;
  }

  _bumpSessionEpoch(sessionScope) {
    if (!sessionScope) {
      this._globalEpoch += 1;
      return this._globalEpoch;
    }
    const next = (this._sessionEpochs.get(sessionScope) || 0) + 1;
    if (this._sessionEpochs.has(sessionScope)) this._sessionEpochs.delete(sessionScope);
    this._sessionEpochs.set(sessionScope, next);
    while (this._sessionEpochs.size > MAX_SESSION_EPOCH_ENTRIES) {
      const oldest = this._sessionEpochs.keys().next().value;
      if (oldest === undefined) break;
      this._sessionEpochs.delete(oldest);
      this._sessionRevoked.delete(oldest);
      this._sessionLastTrack.delete(oldest);
    }
    return this._globalEpoch + next;
  }

  _deleteTrack(trackScope) {
    const existing = this._tracks.get(trackScope);
    if (!existing) return false;
    this._tracks.delete(trackScope);
    this._residentBytes = Math.max(0, this._residentBytes - (existing.estimatedBytes || 0));
    return true;
  }

  _pruneExpired(nowTs = this.now()) {
    const cutoff = nowTs - this.ttlMs;
    for (const [key, entry] of this._tracks.entries()) {
      if (entry.lastUpdatedAt < cutoff) {
        this._deleteTrack(key);
        this._stats.evictionsTtl += 1;
      }
    }
  }

  _enforceCapacity() {
    while (this._tracks.size > this.maxTracks || this._residentBytes > this.maxLedgerBytes) {
      const oldestKey = this._tracks.keys().next().value;
      if (oldestKey === undefined) break;
      this._deleteTrack(oldestKey);
      this._stats.evictionsCap += 1;
    }
  }

  getTrack(trackScope) {
    if (!trackScope) return null;
    this._pruneExpired();
    const entry = this._tracks.get(trackScope);
    if (!entry) return null;
    // 刷新 LRU 位置
    this._tracks.delete(trackScope);
    this._tracks.set(trackScope, entry);
    return entry;
  }

  getStats() {
    this._pruneExpired();
    return {
      tracks: this._tracks.size,
      maxTracks: this.maxTracks,
      residentBytes: this._residentBytes,
      maxLedgerBytes: this.maxLedgerBytes,
      globalEpoch: this._globalEpoch,
      begins: this._stats.begins,
      commits: this._stats.commits,
      commitConflicts: this._stats.commitConflicts,
      revocations: this._stats.revocations,
      evictionsTtl: this._stats.evictionsTtl,
      evictionsCap: this._stats.evictionsCap,
      byState: { ...this._stats.byState },
    };
  }

  /**
   * 立即递增 epoch 并清除受影响索引、候选与派生绑定；即使后续推理失败也不回滚。
   */
  revoke({ sessionScope = null, trackScope = null, reason = 'policy_revoked' } = {}) {
    this._stats.revocations += 1;
    const nowTs = this.now();
    let cleared = 0;

    if (!sessionScope && !trackScope) {
      this._globalEpoch += 1;
      cleared = this._tracks.size;
      this._tracks.clear();
      this._residentBytes = 0;
      this._sessionLastTrack.clear();
      return { epoch: this._globalEpoch, cleared, reason };
    }

    let resolvedSession = sessionScope;
    if (trackScope && !resolvedSession) {
      const entry = this._tracks.get(trackScope);
      if (entry) resolvedSession = entry.sessionScope;
    }

    const newEpoch = this._bumpSessionEpoch(resolvedSession);
    if (resolvedSession) {
      this._sessionRevoked.set(resolvedSession, { reason: normStr(reason) || 'policy_revoked', ts: nowTs });
    }

    if (trackScope) {
      if (this._deleteTrack(trackScope)) cleared += 1;
    } else if (resolvedSession) {
      for (const [k, entry] of Array.from(this._tracks.entries())) {
        if (entry.sessionScope === resolvedSession) {
          if (this._deleteTrack(k)) cleared += 1;
        }
      }
      this._sessionLastTrack.delete(resolvedSession);
    }

    return { epoch: newEpoch, cleared, reason: normStr(reason) || 'policy_revoked' };
  }

  /**
   * 逻辑轮/尝试开始：执行 7 态优先级判定，返回绑定了 (epoch, generation, revision) 的候选句柄。
   */
  beginTurn(ctx = {}) {
    const nowTs = this.now();
    this._pruneExpired(nowTs);
    this._stats.begins += 1;
    this._handleSeq += 1;
    const handleId = `lh_${this._handleSeq}`;

    const phase = normStr(ctx.phase) || 'initial';
    const protocolTrusted = ctx.protocolTrusted !== false;
    const sessionScope = ctx.sessionScope || computeSessionScope({
      userScope: ctx.userScope,
      agent: ctx.agent,
      sessionIdentity: ctx.sessionIdentity,
      branch: ctx.branch,
    });
    const providerScope = normStr(ctx.providerScope)
      || (normStr(ctx.routeScope) ? anonymizeId('r', normStr(ctx.routeScope)) : '');
    const model = normStr(ctx.model);
    const projectionRevision = normStr(ctx.projectionRevision) || 'p0';
    const policyRevision = normStr(ctx.policyRevision) || 'pol0';
    const toolSetHash = normStr(ctx.toolSetHash) || computeToolSetHash(ctx.body || ctx.tools || null);
    const trackScope = ctx.trackScope || computeTrackScope({
      sessionScope,
      routeScope: providerScope || normStr(ctx.routeScope),
      model,
      projectionRevision,
      policyRevision,
    });

    // 1. 最高优先级：显式撤销/删除信号（立即生效且不可回滚）
    if (ctx.revoked === true || ctx.deleted === true) {
      const revokeReason = normStr(ctx.revokeReason) || 'policy_revoked';
      if (sessionScope || trackScope) {
        this.revoke({ sessionScope, trackScope: ctx.scopeWideRevoke ? null : trackScope, reason: revokeReason });
      }
    }

    const baseEpoch = this._getCurrentEpoch(sessionScope);

    // 2. 次高优先级：BYPASS（辅助请求、缺可信身份或协议不可信）
    const currentSnapshot = ctx.snapshot && typeof ctx.snapshot === 'object' ? ctx.snapshot : null;
    if (phase === 'aux' || !protocolTrusted || !sessionScope || !trackScope || !currentSnapshot) {
      const reason = !sessionScope
        ? 'missing_identity'
        : (phase === 'aux' ? 'aux_request' : (!protocolTrusted ? 'untrusted_protocol' : 'observer_budget'));
      this._stats.byState.BYPASS += 1;
      return {
        handleId,
        state: LEDGER_STATES.BYPASS,
        reason,
        sessionScope: sessionScope || null,
        trackScope: trackScope || null,
        providerScope: providerScope || null,
        model: model || null,
        toolSetHash,
        policyRevision,
        projectionRevision,
        baseEpoch,
        baseGeneration: 0,
        baseRevision: 0,
        nextGeneration: 0,
        ancestorMessageCount: 0,
        switchedFromTrack: false,
        comparison: 'cold',
        diff: null,
        firstHopBaseline: null,
        lastHopBaseline: null,
        survivingAncestorBindings: [],
        presenceSeed: {},
      };
    }

    const existing = this.getTrack(trackScope);
    const lastSessionTrack = this._sessionLastTrack.get(sessionScope) || null;
    const recentRevoke = this._sessionRevoked.get(sessionScope) || null;

    // 3. 当前 trackScope 无有效记录（冷启动 / TTL / 驱逐 / revoke / 跨轨切换）
    if (!existing) {
      let state = LEDGER_STATES.FRESH;
      let reason = recentRevoke ? recentRevoke.reason : 'cold_start';
      let switchedFromTrack = false;
      let nextGeneration = 1;

      if (lastSessionTrack && lastSessionTrack.trackScope !== trackScope) {
        switchedFromTrack = true;
        state = LEDGER_STATES.REBASE;
        nextGeneration = (lastSessionTrack.generation || 1) + 1;
        if (lastSessionTrack.policyRevision !== policyRevision) reason = 'policy_revoked';
        else if (lastSessionTrack.providerScope !== providerScope || lastSessionTrack.model !== model) reason = 'route_changed';
        else if (lastSessionTrack.projectionRevision !== projectionRevision) reason = 'projection_changed';
        else if (lastSessionTrack.toolSetHash !== toolSetHash) reason = 'tools_changed';
        else reason = 'route_changed';
      }

      this._stats.byState[state] += 1;
      return {
        handleId,
        state,
        reason,
        sessionScope,
        trackScope,
        providerScope,
        model,
        toolSetHash,
        policyRevision,
        projectionRevision,
        baseEpoch,
        baseGeneration: 0,
        baseRevision: 0,
        nextGeneration,
        ancestorMessageCount: 0,
        switchedFromTrack,
        comparison: 'cold',
        diff: compareSnapshots(null, currentSnapshot),
        firstHopBaseline: null,
        lastHopBaseline: null,
        survivingAncestorBindings: [],
        presenceSeed: {},
      };
    }

    // 4. 当前 trackScope 存在有效历史：先判 REBASE（策略/工具/投影/窗口重建/渠道）
    const diff = compareSnapshots(existing.lastHopSnapshot, currentSnapshot);
    const switchedFromTrack = Boolean(lastSessionTrack && lastSessionTrack.trackScope !== trackScope);

    let rebaseReason = null;
    if (ctx.windowRebuilt === true) rebaseReason = 'window_splice';
    else if (ctx.explicitRebase === true) rebaseReason = normStr(ctx.rebaseReason) || 'required_rewrite';
    else if (existing.policyRevision !== policyRevision) rebaseReason = 'policy_revoked';
    else if (existing.projectionRevision !== projectionRevision) rebaseReason = 'projection_changed';
    else if (existing.providerScope !== providerScope || existing.model !== model) rebaseReason = 'route_changed';
    else if (existing.toolSetHash !== toolSetHash || diff.toolsChanged) rebaseReason = 'tools_changed';
    else if (diff.toolChoiceChanged) rebaseReason = 'tool_choice_changed';
    else if (diff.systemChanged) rebaseReason = 'system_changed';

    if (rebaseReason) {
      this._stats.byState.REBASE += 1;
      return {
        handleId,
        state: LEDGER_STATES.REBASE,
        reason: rebaseReason,
        sessionScope,
        trackScope,
        providerScope,
        model,
        toolSetHash,
        policyRevision,
        projectionRevision,
        baseEpoch,
        baseGeneration: existing.generation,
        baseRevision: existing.revision,
        nextGeneration: existing.generation + 1,
        ancestorMessageCount: 0,
        switchedFromTrack,
        comparison: diff.comparison,
        diff,
        firstHopBaseline: existing.firstHopSnapshot || null,
        lastHopBaseline: existing.lastHopSnapshot || null,
        survivingAncestorBindings: [],
        presenceSeed: {},
      };
    }

    // 5. 判定 REWIND（历史编辑、删除、截断、重生成、分叉）
    const isRewind = ctx.explicitRewind === true
      || diff.comparison === 'truncate'
      || diff.comparison === 'modified';

    if (isRewind) {
      const ancestorCount = computeVerifiedAncestorMessageCount(existing.lastHopSnapshot, currentSnapshot, diff);
      if (ancestorCount <= 0) {
        this._stats.byState.FRESH += 1;
        return {
          handleId,
          state: LEDGER_STATES.FRESH,
          reason: 'history_edit',
          sessionScope,
          trackScope,
          providerScope,
          model,
          toolSetHash,
          policyRevision,
          projectionRevision,
          baseEpoch,
          baseGeneration: existing.generation,
          baseRevision: existing.revision,
          nextGeneration: existing.generation + 1,
          ancestorMessageCount: 0,
          switchedFromTrack,
          comparison: diff.comparison,
          diff,
          firstHopBaseline: existing.firstHopSnapshot || null,
          lastHopBaseline: existing.lastHopSnapshot || null,
          survivingAncestorBindings: [],
          presenceSeed: {},
        };
      }

      const survivingAncestorBindings = filterAncestorBindings(existing.orderedBindings, ancestorCount);
      const presenceSeed = filterAncestorPresence(existing.presence, ancestorCount);
      this._stats.byState.REWIND += 1;
      return {
        handleId,
        state: LEDGER_STATES.REWIND,
        reason: 'history_edit',
        sessionScope,
        trackScope,
        providerScope,
        model,
        toolSetHash,
        policyRevision,
        projectionRevision,
        baseEpoch,
        baseGeneration: existing.generation,
        baseRevision: existing.revision,
        nextGeneration: existing.generation,
        ancestorMessageCount: ancestorCount,
        switchedFromTrack,
        comparison: diff.comparison,
        diff,
        firstHopBaseline: existing.firstHopSnapshot || null,
        lastHopBaseline: existing.lastHopSnapshot || null,
        survivingAncestorBindings,
        presenceSeed,
      };
    }

    // 6. 合法祖先完整保留：按相位细分 RETRY / TOOL / APPEND
    let state = LEDGER_STATES.APPEND;
    let reason = diff.comparison === 'equal' ? 'prefix_preserved' : 'append_preserved';
    if (phase === 'retry') {
      state = LEDGER_STATES.RETRY;
      reason = 'retry_same_ancestor';
    } else if (phase === 'tool') {
      state = LEDGER_STATES.TOOL;
      reason = 'tool_transaction_append';
    }

    const ancestorCount = computeVerifiedAncestorMessageCount(existing.lastHopSnapshot, currentSnapshot, diff);
    this._stats.byState[state] += 1;
    return {
      handleId,
      state,
      reason,
      sessionScope,
      trackScope,
      providerScope,
      model,
      toolSetHash,
      policyRevision,
      projectionRevision,
      baseEpoch,
      baseGeneration: existing.generation,
      baseRevision: existing.revision,
      nextGeneration: existing.generation,
      ancestorMessageCount: ancestorCount,
      switchedFromTrack,
      comparison: diff.comparison,
      diff,
      firstHopBaseline: existing.firstHopSnapshot || null,
      lastHopBaseline: existing.lastHopSnapshot || null,
      survivingAncestorBindings: existing.orderedBindings.slice(),
      presenceSeed: { ...existing.presence },
    };
  }

  /**
   * 逻辑轮完成后的 CAS 原子提交；任何未完成、半轮、撤销或同基线并发冲突均拒绝落账，绝不影响业务响应。
   */
  commitTurn(turnHandle, payload = {}) {
    if (!turnHandle || typeof turnHandle !== 'object') {
      return { committed: false, conflict: false, reason: 'invalid_handle' };
    }
    if (turnHandle.state === LEDGER_STATES.BYPASS || !turnHandle.trackScope || !turnHandle.sessionScope) {
      return { committed: false, conflict: false, reason: 'bypass' };
    }
    if (payload.outcome !== 'accepted' || payload.incomplete === true) {
      return { committed: false, conflict: false, reason: 'incomplete_turn' };
    }
    const lastHopSnapshot = payload.lastHopSnapshot && typeof payload.lastHopSnapshot === 'object'
      ? payload.lastHopSnapshot
      : null;
    if (!lastHopSnapshot) {
      return { committed: false, conflict: false, reason: 'missing_snapshot' };
    }

    // 实际派发模型/渠道若在容灾期间偏离原轨，拒绝把 B 模型的快照写进 A 轨
    if (payload.actualModel && turnHandle.model && normStr(payload.actualModel).toLowerCase() !== turnHandle.model.toLowerCase()) {
      return { committed: false, conflict: true, reason: 'model_mismatch' };
    }
    if (payload.actualProviderScope && turnHandle.providerScope && normStr(payload.actualProviderScope) !== turnHandle.providerScope) {
      return { committed: false, conflict: true, reason: 'route_changed' };
    }

    const nowTs = this.now();
    this._pruneExpired(nowTs);

    // CAS 检查 1：epoch 必须仍匹配（阻断 revoke 后的迟到流复活）
    const currentEpoch = this._getCurrentEpoch(turnHandle.sessionScope);
    if (currentEpoch !== turnHandle.baseEpoch) {
      this._stats.commitConflicts += 1;
      return { committed: false, conflict: true, reason: 'policy_revoked' };
    }

    // CAS 检查 2：trackScope 的 generation & revision 必须与 beginTurn 观测值完全一致
    const currentEntry = this._tracks.get(turnHandle.trackScope) || null;
    if (turnHandle.baseRevision === 0) {
      if (currentEntry && currentEntry.revision > 0) {
        this._stats.commitConflicts += 1;
        return { committed: false, conflict: true, reason: 'commit_conflict' };
      }
    } else {
      if (
        !currentEntry
        || currentEntry.revision !== turnHandle.baseRevision
        || currentEntry.generation !== turnHandle.baseGeneration
      ) {
        this._stats.commitConflicts += 1;
        return { committed: false, conflict: true, reason: 'commit_conflict' };
      }
    }

    const firstHopSnapshot = payload.firstHopSnapshot && typeof payload.firstHopSnapshot === 'object'
      ? payload.firstHopSnapshot
      : lastHopSnapshot;

    const nextEntry = {
      trackScope: turnHandle.trackScope,
      sessionScope: turnHandle.sessionScope,
      epoch: currentEpoch,
      generation: turnHandle.nextGeneration || 1,
      revision: turnHandle.baseRevision + 1,
      providerScope: turnHandle.providerScope,
      model: turnHandle.model,
      toolSetHash: normStr(payload.toolSetHash) || turnHandle.toolSetHash,
      policyRevision: normStr(payload.policyRevision) || turnHandle.policyRevision,
      projectionRevision: normStr(payload.projectionRevision) || turnHandle.projectionRevision,
      orderedBindings: sanitizeOrderedBindings(payload.orderedBindings),
      sourceRevisions: sanitizeSourceRevisions(payload.sourceRevisions),
      presence: sanitizePresenceMap(payload.presence, this.maxPresencePerTrack),
      lastAcceptedAttempt: normStr(payload.lastAcceptedAttempt).slice(0, 64) || null,
      firstHopSnapshot,
      lastHopSnapshot,
      createdAt: currentEntry ? currentEntry.createdAt : nowTs,
      lastUpdatedAt: nowTs,
      estimatedBytes: 0,
    };
    nextEntry.estimatedBytes = estimateEntryBytes(nextEntry);

    if (currentEntry) {
      this._deleteTrack(turnHandle.trackScope);
    }
    this._tracks.set(turnHandle.trackScope, nextEntry);
    this._residentBytes += nextEntry.estimatedBytes;
    this._enforceCapacity();

    // 若新条目本身单条超 maxLedgerBytes 被立即驱逐，返回可观测降级结果
    const persisted = this._tracks.has(turnHandle.trackScope);
    if (!persisted) {
      return { committed: false, conflict: false, reason: 'ledger_budget' };
    }

    this._sessionLastTrack.set(turnHandle.sessionScope, {
      trackScope: nextEntry.trackScope,
      generation: nextEntry.generation,
      providerScope: nextEntry.providerScope,
      model: nextEntry.model,
      toolSetHash: nextEntry.toolSetHash,
      policyRevision: nextEntry.policyRevision,
      projectionRevision: nextEntry.projectionRevision,
      ts: nowTs,
    });
    this._sessionRevoked.delete(turnHandle.sessionScope);
    this._stats.commits += 1;

    return {
      committed: true,
      conflict: false,
      reason: 'committed',
      epoch: nextEntry.epoch,
      generation: nextEntry.generation,
      revision: nextEntry.revision,
    };
  }

  clear() {
    this._globalEpoch += 1;
    this._tracks.clear();
    this._residentBytes = 0;
    this._sessionLastTrack.clear();
    this._sessionRevoked.clear();
  }
}

module.exports = {
  LEDGER_STATES,
  DEFAULT_MAX_TRACKS,
  DEFAULT_MAX_LEDGER_BYTES,
  DEFAULT_TTL_SECONDS,
  computeSessionScope,
  computeTrackScope,
  computeToolSetHash,
  computeVerifiedAncestorMessageCount,
  sanitizeBindingSummary,
  CrossTurnLedger,
};
