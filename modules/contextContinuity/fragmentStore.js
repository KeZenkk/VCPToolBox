'use strict';

/**
 * Context Continuity Engine (CCE) v2 — P4c 受控片段区、双阶段提交确认、撤销与有界驱逐内核
 *
 * 严格遵循 docs/CONTEXT_CONTINUITY_ENGINE.md §22.2：
 * - Ledger 始终保持零正文；本模块是独立受控派生层，默认 reference-only（不保留正文）。
 * - 仅对显式声明 allowInMemoryPayload=true 且具备正字节配额的获准来源保留短期进程内派生载荷。
 * - 绝不保留媒体字节、凭据、完整请求或原生工具原始输出；绝不落盘、绝不写日志/诊断。
 * - 硬上限覆盖：单来源、单条、单轨、全局、待确认队列、绝对 TTL 与最长驻留期（先过期后 LRU）。
 * - 双阶段提交：prepareCandidate 生成不可猜测单用途 candidateRef，须同时满足响应完成与历史持久化 commitAck 才发布。
 * - 撤销优先：revoke 先推进 invalidationEpoch 并阻止新读，再级联清理受影响条目、反向依赖 dependsOn 与待确认候选。
 * - ScopedForgetStore 独立于易失碎片区，支持“本话题忘掉”跨驱逐/跨重启/跨回退持久排除。
 */

const crypto = require('crypto');
const { generateCandidateRef, computeAnchorSequenceDigest } = require('./protocol');

const DEFAULT_STORE_LIMITS = Object.freeze({
  maxEntriesPerSource: 64,
  maxBytesPerEntry: 16 * 1024,
  maxBytesPerTrack: 256 * 1024,
  maxGlobalBytes: 8 * 1024 * 1024,
  maxPendingCommits: 64,
  ttlSeconds: 900,
  maxRetainSeconds: 1800,
  maxTracks: 128,
});

const FORBIDDEN_PAYLOAD_FIELDS = Object.freeze([
  'image_url',
  'input_audio',
  'apiKey',
  'authorization',
  'bearer',
]);

function posIntOrZero(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return 0;
  return value;
}

function estimateBytes(value) {
  if (value === null || value === undefined) return 0;
  try {
    return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
  } catch {
    return 0;
  }
}

function containsForbiddenPayload(payload) {
  if (payload === null || payload === undefined) return false;
  if (typeof payload === 'string') {
    return /^data:(?:image|audio|video)\//i.test(payload.trim());
  }
  if (typeof payload !== 'object') return false;
  const serialized = (() => {
    try { return JSON.stringify(payload); } catch { return ''; }
  })();
  if (!serialized) return false;
  if (/data:(?:image|audio|video)\/[a-z0-9.+-]+;base64,/i.test(serialized)) return true;
  if (Array.isArray(payload)) {
    return payload.some((item) => item && typeof item === 'object' && ['image_url', 'input_audio', 'video_url'].includes(item.type));
  }
  for (const key of FORBIDDEN_PAYLOAD_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) return true;
  }
  return false;
}

/**
 * 权威“本话题忘掉”排除策略存储（独立于易失 Ledger / 片段区）。
 * 即使碎片区清空、重启导入或回退到旧链，排除规则依然生效。
 */
class ScopedForgetStore {
  constructor() {
    this.rulesByScope = new Map(); // sessionScope -> Map<targetRef, rule>
    this.epochByScope = new Map(); // sessionScope -> number
  }

  _ensureEpoch(sessionScope) {
    const cur = this.epochByScope.get(sessionScope) || 0;
    return cur;
  }

  bumpEpoch(sessionScope) {
    const next = this._ensureEpoch(sessionScope) + 1;
    this.epochByScope.set(sessionScope, next);
    return next;
  }

  getEpoch(sessionScope) {
    return this._ensureEpoch(sessionScope);
  }

  addRule(sessionScope, { targetRef, kind = 'entry', reason = 'user_forget', addedAt = Date.now() }) {
    if (!sessionScope || !targetRef) return null;
    const key = String(targetRef).trim();
    if (!key) return null;
    let map = this.rulesByScope.get(sessionScope);
    if (!map) {
      map = new Map();
      this.rulesByScope.set(sessionScope, map);
    }
    const rule = Object.freeze({
      sessionScope,
      targetRef: key,
      kind: String(kind || 'entry'),
      reason: String(reason || 'user_forget'),
      addedAt,
    });
    map.set(key, rule);
    this.bumpEpoch(sessionScope);
    return rule;
  }

  isForgotten(sessionScope, targetRef) {
    if (!sessionScope || !targetRef) return false;
    const map = this.rulesByScope.get(sessionScope);
    if (!map) return false;
    return map.has(String(targetRef).trim());
  }

  getRules(sessionScope) {
    const map = this.rulesByScope.get(sessionScope);
    return map ? Array.from(map.values()) : [];
  }

  countTotal() {
    let total = 0;
    for (const map of this.rulesByScope.values()) total += map.size;
    return total;
  }

  exportSnapshot() {
    const out = {};
    for (const [scope, map] of this.rulesByScope.entries()) {
      out[scope] = {
        epoch: this._ensureEpoch(scope),
        rules: Array.from(map.values()).map((r) => ({
          targetRef: r.targetRef,
          kind: r.kind,
          reason: r.reason,
          addedAt: r.addedAt,
        })),
      };
    }
    return out;
  }

  importSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return 0;
    let imported = 0;
    for (const [scope, data] of Object.entries(snapshot)) {
      if (!data || !Array.isArray(data.rules)) continue;
      if (typeof data.epoch === 'number' && data.epoch > this._ensureEpoch(scope)) {
        this.epochByScope.set(scope, data.epoch);
      }
      for (const r of data.rules) {
        if (!r || !r.targetRef) continue;
        this.addRule(scope, { targetRef: r.targetRef, kind: r.kind, reason: r.reason, addedAt: r.addedAt });
        imported += 1;
      }
    }
    return imported;
  }
}

/**
 * 受控派生片段区（默认 reference-only，严守硬上限、CAS 双阶段提交与撤销级联清理）。
 */
class ControlledFragmentStore {
  constructor(options = {}) {
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.allowInMemoryPayload = options.allowInMemoryPayload === true;
    this.forgetStore = options.forgetStore instanceof ScopedForgetStore
      ? options.forgetStore
      : new ScopedForgetStore();
    this.limits = Object.freeze({
      maxEntriesPerSource: posIntOrZero(options.maxEntriesPerSource, DEFAULT_STORE_LIMITS.maxEntriesPerSource),
      maxBytesPerEntry: posIntOrZero(options.maxBytesPerEntry, DEFAULT_STORE_LIMITS.maxBytesPerEntry),
      maxBytesPerTrack: posIntOrZero(options.maxBytesPerTrack, DEFAULT_STORE_LIMITS.maxBytesPerTrack),
      maxGlobalBytes: posIntOrZero(options.maxGlobalBytes, DEFAULT_STORE_LIMITS.maxGlobalBytes),
      maxPendingCommits: posIntOrZero(options.maxPendingCommits, DEFAULT_STORE_LIMITS.maxPendingCommits),
      ttlSeconds: posIntOrZero(options.ttlSeconds, DEFAULT_STORE_LIMITS.ttlSeconds),
      maxRetainSeconds: posIntOrZero(options.maxRetainSeconds, DEFAULT_STORE_LIMITS.maxRetainSeconds),
      maxTracks: posIntOrZero(options.maxTracks, DEFAULT_STORE_LIMITS.maxTracks),
    });

    this.tracks = new Map(); // trackScope -> { sessionScope, trackScope, revision, generation, epoch, entries: Map, bytes, lastAccessAt }
    this.pending = new Map(); // candidateRef -> candidateRecord
    this.ackedRefs = new Map(); // candidateRef -> { expiresAt, committedRevision, trackScope }
    this.globalBytes = 0;
    this.stats = {
      candidatesPrepared: 0,
      commitsPublished: 0,
      commitsDuplicate: 0,
      commitsRejected: 0,
      revocations: 0,
      evictionsExpired: 0,
      evictionsLru: 0,
      payloadsBlocked: 0,
      replaysServed: 0,
      replaysSkipped: 0,
    };
  }

  _retentionEnabled() {
    return this.limits.maxEntriesPerSource > 0
      && this.limits.maxBytesPerEntry > 0
      && this.limits.maxBytesPerTrack > 0
      && this.limits.maxGlobalBytes > 0
      && this.limits.ttlSeconds > 0
      && this.limits.maxTracks > 0;
  }

  _pruneExpired(nowTs = this.now()) {
    // 先清理过期 ackedRefs
    for (const [ref, meta] of this.ackedRefs.entries()) {
      if (meta.expiresAt <= nowTs) this.ackedRefs.delete(ref);
    }
    // 再清理过期 pending 候选
    for (const [ref, cand] of this.pending.entries()) {
      if (cand.expiresAt <= nowTs) {
        this.pending.delete(ref);
        this.globalBytes = Math.max(0, this.globalBytes - cand.bytes);
        this.stats.evictionsExpired += 1;
      }
    }
    // 再清理各轨过期条目（严禁无限续租）
    for (const [trackKey, track] of this.tracks.entries()) {
      for (const [entryKey, entry] of track.entries.entries()) {
        if (entry.validUntil <= nowTs || entry.retainUntil <= nowTs) {
          track.entries.delete(entryKey);
          track.bytes = Math.max(0, track.bytes - entry.bytes);
          this.globalBytes = Math.max(0, this.globalBytes - entry.bytes);
          this.stats.evictionsExpired += 1;
        }
      }
      if (track.entries.size === 0 && (nowTs - track.lastAccessAt) > this.limits.ttlSeconds * 1000) {
        this.tracks.delete(trackKey);
      }
    }
  }

  _evictForBudget(incomingBytes, targetTrackKey = null) {
    // 全局轨迹数超限先按 LRU 淘汰最老轨
    while (this.tracks.size >= this.limits.maxTracks && (!targetTrackKey || !this.tracks.has(targetTrackKey))) {
      let oldestKey = null;
      let oldestTs = Infinity;
      for (const [k, t] of this.tracks.entries()) {
        if (t.lastAccessAt < oldestTs) {
          oldestTs = t.lastAccessAt;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const victim = this.tracks.get(oldestKey);
      this.tracks.delete(oldestKey);
      this.globalBytes = Math.max(0, this.globalBytes - victim.bytes);
      this.stats.evictionsLru += 1;
    }

    // 全局字节超限优先驱逐最旧条目
    let guard = 0;
    while (this.globalBytes + incomingBytes > this.limits.maxGlobalBytes && guard < 4096) {
      guard += 1;
      let oldestTrack = null;
      let oldestEntryKey = null;
      let oldestTs = Infinity;
      for (const track of this.tracks.values()) {
        for (const [ek, e] of track.entries.entries()) {
          if (e.lastUsedAt < oldestTs) {
            oldestTs = e.lastUsedAt;
            oldestTrack = track;
            oldestEntryKey = ek;
          }
        }
      }
      if (!oldestTrack || !oldestEntryKey) break;
      const victim = oldestTrack.entries.get(oldestEntryKey);
      oldestTrack.entries.delete(oldestEntryKey);
      oldestTrack.bytes = Math.max(0, oldestTrack.bytes - victim.bytes);
      this.globalBytes = Math.max(0, this.globalBytes - victim.bytes);
      this.stats.evictionsLru += 1;
    }
  }

  _normalizeEntry(raw, { sessionScope, epoch, generation, nowTs }) {
    if (!raw || typeof raw !== 'object') return null;
    const sourceKind = String(raw.sourceKind || '').trim();
    const sourceRef = String(raw.sourceRef || '').trim();
    const revision = String(raw.revision || '').trim();
    if (!sourceKind || !sourceRef || !revision) return null;
    if (this.forgetStore.isForgotten(sessionScope, sourceRef)) return null;

    // 默认 reference-only；仅当全局与来源均显式放行且无禁存载荷时才保留短期内存载荷
    let payload = null;
    let payloadRef = raw.payloadRef ? String(raw.payloadRef) : null;
    if (raw.payload !== undefined && raw.payload !== null) {
      const canStore = this.allowInMemoryPayload && raw.allowInMemoryPayload === true;
      if (!canStore || containsForbiddenPayload(raw.payload)) {
        this.stats.payloadsBlocked += 1;
        payload = null;
      } else {
        payload = raw.payload;
        if (!payloadRef) {
          payloadRef = `pl_${crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16)}`;
        }
      }
    }

    const ttlMs = Math.min(
      this.limits.ttlSeconds * 1000,
      typeof raw.validUntil === 'number' ? Math.max(0, raw.validUntil - nowTs) : this.limits.ttlSeconds * 1000,
    );
    const retainMs = Math.min(
      this.limits.maxRetainSeconds * 1000,
      typeof raw.retainUntil === 'number' ? Math.max(0, raw.retainUntil - nowTs) : this.limits.maxRetainSeconds * 1000,
    );

    const record = {
      sourceKind,
      sourceRef,
      revision,
      scope: String(raw.scope || sessionScope),
      epoch,
      generation,
      anchor: String(raw.anchor || ''),
      side: raw.side === 'after' ? 'after' : 'before',
      ordinal: Number.isSafeInteger(raw.ordinal) && raw.ordinal >= 0 ? raw.ordinal : 0,
      role: String(raw.role || 'user'),
      groupId: raw.groupId ? String(raw.groupId) : null,
      dependsOn: Array.isArray(raw.dependsOn) ? raw.dependsOn.map(String) : [],
      validUntil: nowTs + ttlMs,
      retainUntil: nowTs + retainMs,
      eligibility: ['active', 'superseded', 'removed', 'revoked'].includes(raw.eligibility) ? raw.eligibility : 'active',
      visibility: ['full', 'excerpt', 'pointer', 'absent'].includes(raw.visibility) ? raw.visibility : 'full',
      payloadRef,
      payload,
      lastUsedAt: nowTs,
      bytes: 0,
    };
    // 估算字节必须涵盖元数据键、引用与载荷副本
    record.bytes = estimateBytes({
      sourceKind: record.sourceKind,
      sourceRef: record.sourceRef,
      revision: record.revision,
      anchor: record.anchor,
      groupId: record.groupId,
      dependsOn: record.dependsOn,
      payloadRef: record.payloadRef,
      payload: record.payload,
    });
    if (record.bytes > this.limits.maxBytesPerEntry) {
      this.stats.payloadsBlocked += 1;
      return null;
    }
    return record;
  }

  /**
   * 准备待确认候选（仅在宿主响应完成 + VChat 历史持久化确认后才会发布）。
   */
  prepareCandidate({
    sessionScope,
    trackScope,
    turnRef,
    baseRevision,
    generation = 1,
    anchors = [],
    entries = [],
    ttlSeconds = null,
  }) {
    const nowTs = this.now();
    this._pruneExpired(nowTs);
    if (!this._retentionEnabled()) {
      return { prepared: false, reason: 'retention_disabled', candidateRef: null };
    }
    if (!sessionScope || !trackScope || !turnRef) {
      return { prepared: false, reason: 'missing_scope', candidateRef: null };
    }
    if (this.pending.size >= this.limits.maxPendingCommits) {
      // 丢弃最旧未确认候选，保持队列严格有界
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey !== undefined) {
        const victim = this.pending.get(oldestKey);
        this.pending.delete(oldestKey);
        this.globalBytes = Math.max(0, this.globalBytes - (victim?.bytes || 0));
        this.stats.evictionsLru += 1;
      }
    }

    const epoch = this.forgetStore.getEpoch(sessionScope);
    const normalizedEntries = [];
    const countBySource = new Map();
    let totalBytes = 0;
    for (const raw of entries) {
      const rec = this._normalizeEntry(raw, { sessionScope, epoch, generation, nowTs });
      if (!rec) continue;
      const srcCount = countBySource.get(rec.sourceKind) || 0;
      if (srcCount >= this.limits.maxEntriesPerSource) continue;
      if (totalBytes + rec.bytes > this.limits.maxBytesPerTrack) break;
      countBySource.set(rec.sourceKind, srcCount + 1);
      normalizedEntries.push(rec);
      totalBytes += rec.bytes;
    }

    this._evictForBudget(totalBytes, trackScope);
    if (this.globalBytes + totalBytes > this.limits.maxGlobalBytes) {
      return { prepared: false, reason: 'global_budget_exceeded', candidateRef: null };
    }

    const candidateRef = generateCandidateRef('cand');
    const effTtl = Math.min(
      this.limits.ttlSeconds,
      typeof ttlSeconds === 'number' && ttlSeconds > 0 ? ttlSeconds : this.limits.ttlSeconds,
    );
    const expiresAt = nowTs + effTtl * 1000;
    const cand = {
      candidateRef,
      sessionScope,
      trackScope,
      turnRef: String(turnRef),
      baseRevision: Number.isSafeInteger(baseRevision) ? baseRevision : 0,
      generation,
      epoch,
      anchorDigest: computeAnchorSequenceDigest(anchors),
      entries: normalizedEntries,
      bytes: totalBytes,
      createdAt: nowTs,
      expiresAt,
      outcomeAccepted: true,
    };
    this.pending.set(candidateRef, cand);
    this.globalBytes += totalBytes;
    this.stats.candidatesPrepared += 1;
    return {
      prepared: true,
      reason: 'ok',
      candidateRef,
      turnRef: cand.turnRef,
      baseRevision: cand.baseRevision,
      expiresAt,
      entryCount: normalizedEntries.length,
      bytes: totalBytes,
    };
  }

  /**
   * 放弃未完成候选（半轮/中断/取消/容灾切模）。
   */
  abortCandidate(candidateRef) {
    const cand = this.pending.get(candidateRef);
    if (!cand) return false;
    this.pending.delete(candidateRef);
    this.globalBytes = Math.max(0, this.globalBytes - cand.bytes);
    return true;
  }

  /**
   * 双阶段确认发布：必须同时满足候存在未过期、epoch 未被撤权推进、baseRevision 一致且历史持久化已确认。
   * 重复确认幂等；冲突或过期安全丢弃且不阻塞聊天。
   */
  acknowledgeCommit({ sessionScope, trackScope, commitAck, responseAccepted = true }) {
    const nowTs = this.now();
    this._pruneExpired(nowTs);
    if (!commitAck || !commitAck.candidateRef) {
      this.stats.commitsRejected += 1;
      return { committed: false, duplicate: false, reason: 'missing_commit_ack' };
    }
    const ref = String(commitAck.candidateRef);
    const prevAck = this.ackedRefs.get(ref);
    if (prevAck) {
      if (prevAck.trackScope === trackScope) {
        this.stats.commitsDuplicate += 1;
        return { committed: false, duplicate: true, reason: 'duplicate_ack', committedRevision: prevAck.committedRevision };
      }
      this.stats.commitsRejected += 1;
      return { committed: false, duplicate: false, reason: 'scope_mismatch' };
    }
    const cand = this.pending.get(ref);
    if (!cand) {
      this.stats.commitsRejected += 1;
      return { committed: false, duplicate: false, reason: 'candidate_missing_or_expired' };
    }
    // 单用途：取出即消费
    this.pending.delete(ref);
    this.globalBytes = Math.max(0, this.globalBytes - cand.bytes);

    if (!responseAccepted || !cand.outcomeAccepted) {
      this.stats.commitsRejected += 1;
      return { committed: false, duplicate: false, reason: 'incomplete_response' };
    }
    if (cand.sessionScope !== sessionScope || cand.trackScope !== trackScope) {
      this.stats.commitsRejected += 1;
      return { committed: false, duplicate: false, reason: 'scope_mismatch' };
    }
    const curEpoch = this.forgetStore.getEpoch(sessionScope);
    if (cand.epoch !== curEpoch) {
      this.stats.commitsRejected += 1;
      return { committed: false, duplicate: false, reason: 'revoked_epoch' };
    }

    let track = this.tracks.get(trackScope);
    if (track && track.revision > cand.baseRevision) {
      this.stats.commitsRejected += 1;
      return { committed: false, duplicate: false, reason: 'commit_conflict' };
    }
    if (!track) {
      track = {
        sessionScope,
        trackScope,
        revision: 0,
        generation: cand.generation,
        epoch: curEpoch,
        entries: new Map(),
        bytes: 0,
        lastAccessAt: nowTs,
      };
      this.tracks.set(trackScope, track);
    }

    // 二次校验忘掉策略并写入受控碎片区
    let addedBytes = 0;
    for (const entry of cand.entries) {
      if (this.forgetStore.isForgotten(sessionScope, entry.sourceRef)) continue;
      const entryKey = `${entry.sourceKind}::${entry.sourceRef}::${entry.anchor}::${entry.ordinal}`;
      const old = track.entries.get(entryKey);
      if (old) {
        track.bytes = Math.max(0, track.bytes - old.bytes);
        this.globalBytes = Math.max(0, this.globalBytes - old.bytes);
      }
      entry.lastUsedAt = nowTs;
      track.entries.set(entryKey, entry);
      track.bytes += entry.bytes;
      addedBytes += entry.bytes;
    }
    this.globalBytes += addedBytes;
    track.revision = commitAck.committedRevision;
    track.generation = cand.generation;
    track.epoch = curEpoch;
    track.lastAccessAt = nowTs;

    this.ackedRefs.set(ref, {
      trackScope,
      committedRevision: commitAck.committedRevision,
      expiresAt: nowTs + this.limits.ttlSeconds * 1000,
    });
    this.stats.commitsPublished += 1;
    return {
      committed: true,
      duplicate: false,
      reason: 'ok',
      committedRevision: track.revision,
      entryCount: track.entries.size,
      bytes: track.bytes,
    };
  }

  /**
   * 立即撤销：先推进 epoch 阻断新读，再级联清理受影响条目、反向依赖 dependsOn 与待确认候选。
   * 绝不因后续推理失败而回滚。
   */
  revoke({ sessionScope, trackScope = null, affectedRefs = null, reason = 'policy_revoked', addForgetRule = false }) {
    if (!sessionScope) return { revoked: false, removedEntries: 0, cancelledPending: 0, epoch: 0 };
    const nextEpoch = this.forgetStore.bumpEpoch(sessionScope);
    const refSet = Array.isArray(affectedRefs) && affectedRefs.length > 0
      ? new Set(affectedRefs.map(String))
      : null;

    if (addForgetRule && refSet) {
      for (const ref of refSet) {
        this.forgetStore.addRule(sessionScope, { targetRef: ref, reason });
      }
    }

    let removedEntries = 0;
    let cancelledPending = 0;

    // 1) 作废所有受影响 pending 候选（阻止迟到确认发布）
    for (const [candRef, cand] of this.pending.entries()) {
      if (cand.sessionScope !== sessionScope) continue;
      if (trackScope && cand.trackScope !== trackScope) continue;
      if (!refSet || cand.entries.some((e) => refSet.has(e.sourceRef) || e.dependsOn.some((d) => refSet.has(d)))) {
        this.pending.delete(candRef);
        this.globalBytes = Math.max(0, this.globalBytes - cand.bytes);
        cancelledPending += 1;
      }
    }

    // 2) 级联清理活动条目及反向依赖 dependsOn
    for (const track of this.tracks.values()) {
      if (track.sessionScope !== sessionScope) continue;
      if (trackScope && track.trackScope !== trackScope) continue;
      if (!refSet) {
        removedEntries += track.entries.size;
        this.globalBytes = Math.max(0, this.globalBytes - track.bytes);
        track.entries.clear();
        track.bytes = 0;
        track.epoch = nextEpoch;
        continue;
      }
      // 闭包计算反向依赖
      const doomed = new Set(refSet);
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const entry of track.entries.values()) {
          if (doomed.has(entry.sourceRef)) continue;
          if (entry.dependsOn.some((d) => doomed.has(d))) {
            doomed.add(entry.sourceRef);
            expanded = true;
          }
        }
      }
      for (const [ek, entry] of track.entries.entries()) {
        if (doomed.has(entry.sourceRef)) {
          track.entries.delete(ek);
          track.bytes = Math.max(0, track.bytes - entry.bytes);
          this.globalBytes = Math.max(0, this.globalBytes - entry.bytes);
          removedEntries += 1;
        }
      }
      track.epoch = nextEpoch;
    }

    this.stats.revocations += 1;
    return {
      revoked: true,
      reason,
      epoch: nextEpoch,
      removedEntries,
      cancelledPending,
    };
  }

  /**
   * 为新轮次筛选合法可回放片段：
   * - 逐条校验 forgetStore、有效期限、eligibility 与 anchors 匹配
   * - 任一条件不可证即跳过（fail-closed）
   * - 绝不把未确认 pending 候选用于回放
   */
  projectReplayFragments({ sessionScope, trackScope, anchors = [], nowTs = this.now() }) {
    this._pruneExpired(nowTs);
    if (!sessionScope || !trackScope) return { replay: [], skipped: 0, reason: 'missing_scope' };
    const track = this.tracks.get(trackScope);
    if (!track || track.sessionScope !== sessionScope) {
      return { replay: [], skipped: 0, reason: 'cold_start' };
    }
    const curEpoch = this.forgetStore.getEpoch(sessionScope);
    const anchorIds = new Set(Array.isArray(anchors) ? anchors.map((a) => `${a.messageId}`) : []);
    const replay = [];
    let skipped = 0;
    for (const entry of track.entries.values()) {
      if (entry.eligibility === 'removed' || entry.eligibility === 'revoked') {
        skipped += 1;
        continue;
      }
      if (this.forgetStore.isForgotten(sessionScope, entry.sourceRef)) {
        skipped += 1;
        continue;
      }
      if (entry.validUntil <= nowTs || entry.retainUntil <= nowTs) {
        skipped += 1;
        continue;
      }
      if (entry.anchor && anchorIds.size > 0 && !anchorIds.has(entry.anchor)) {
        skipped += 1;
        continue;
      }
      // 允许无锚点或锚点已验证，且 epoch 已被更新时仍要求不在 forgetStore
      if (entry.epoch > curEpoch) {
        skipped += 1;
        continue;
      }
      entry.lastUsedAt = nowTs;
      replay.push(Object.freeze({ ...entry }));
    }
    replay.sort((a, b) => {
      if (a.anchor !== b.anchor) return a.anchor.localeCompare(b.anchor);
      if (a.side !== b.side) return a.side === 'before' ? -1 : 1;
      return a.ordinal - b.ordinal;
    });
    track.lastAccessAt = nowTs;
    this.stats.replaysServed += replay.length;
    this.stats.replaysSkipped += skipped;
    return { replay, skipped, reason: 'ok', trackRevision: track.revision, generation: track.generation };
  }

  getStats() {
    this._pruneExpired(this.now());
    return {
      allowInMemoryPayload: this.allowInMemoryPayload,
      tracks: this.tracks.size,
      pendingCommits: this.pending.size,
      globalBytes: this.globalBytes,
      forgetRulesCount: this.forgetStore.countTotal(),
      limits: { ...this.limits },
      ...this.stats,
    };
  }

  clearVolatile() {
    this.tracks.clear();
    this.pending.clear();
    this.ackedRefs.clear();
    this.globalBytes = 0;
  }
}

module.exports = {
  DEFAULT_STORE_LIMITS,
  ScopedForgetStore,
  ControlledFragmentStore,
};
