'use strict';

/**
 * Context Continuity Engine (CCE) — P0 脱敏有界内存事件流
 *
 * - 仅允许白名单字段（随机运行号、匿名作用域、受控枚举、数值、变更位置）。
 * - 严禁写入正文、摘要文本、工具参数、图片、URL、日记路径、原始会话 ID、API Key、请求头或原始异常。
 * - 同时受条目数、驻留字节与 TTL 约束；队满丢诊断数据，绝不阻塞主请求。
 * - 持久化默认关闭（P0 仅内存）。
 */

const ALLOWED_EVENTS = new Set([
  'dispatch',
  'stage_diff',
  'settlement',
  'run_summary',
  'drop_summary',
]);

const DEFAULT_MAX_EVENTS = 512;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_TTL_MS = 1800 * 1000;

function safeInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function safeEnum(v, allowed) {
  return typeof v === 'string' && allowed.has(v) ? v : null;
}

const ALLOWED_PHASES = new Set(['initial', 'tool', 'retry', 'recovery', 'aux']);
const ALLOWED_OUTCOMES = new Set([
  'accepted', 'http_error', 'protocol_error', 'incomplete',
  'cancelled', 'timeout', 'transport_error', 'superseded',
]);
const ALLOWED_COMPARISONS = new Set(['cold', 'equal', 'append', 'truncate', 'modified', 'partial', 'unpaired']);
const ALLOWED_BASELINES = new Set([
  'none',
  'previous_hop',
  'previous_turn',
  'previous_turn_first_hop',
  'previous_failed_attempt',
]);
const ALLOWED_LEDGER_STATES = new Set([
  'BYPASS',
  'FRESH',
  'APPEND',
  'TOOL',
  'RETRY',
  'REWIND',
  'REBASE',
]);
const ALLOWED_EDGES = new Set(['in', 'out', 'skip', 'error']);
const ALLOWED_EVIDENCE = new Set(['bound', 'candidate', 'multiple', 'cancelled_out', 'unknown']);
const ALLOWED_USAGE_STATUS = new Set(['reported', 'missing', 'ambiguous', 'invalid']);
const ALLOWED_USAGE_SOURCE = new Set(['chat', 'responses', 'anthropic', 'gemini', 'unknown']);

function sanitizeFirstDiff(diff) {
  if (!diff || typeof diff !== 'object') return null;
  return {
    domain: typeof diff.domain === 'string' ? diff.domain.slice(0, 32) : null,
    messageIndex: safeInt(diff.messageIndex),
    role: typeof diff.role === 'string' ? diff.role.slice(0, 24) : null,
    partIndex: safeInt(diff.partIndex),
    blockIndex: safeInt(diff.blockIndex),
    resolution: typeof diff.resolution === 'string' ? diff.resolution.slice(0, 24) : null,
    changeKind: typeof diff.changeKind === 'string' ? diff.changeKind.slice(0, 32) : null,
  };
}

function sanitizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  return {
    inputTotal: safeInt(u.inputTotal),
    cacheRead: safeInt(u.cacheRead),
    cacheWrite: safeInt(u.cacheWrite),
    output: safeInt(u.output),
    status: safeEnum(u.status, ALLOWED_USAGE_STATUS) || 'missing',
    source: safeEnum(u.source, ALLOWED_USAGE_SOURCE) || 'unknown',
  };
}

function sanitizeReason(reason) {
  if (typeof reason !== 'string') return null;
  return /^[a-z0-9_:-]{1,48}$/.test(reason) ? reason : 'unknown';
}

function sanitizeId(id) {
  if (typeof id !== 'string') return null;
  return /^[a-zA-Z0-9._:-]{1,64}$/.test(id) ? id : null;
}

/**
 * 严格白名单构造事件对象；未列出的字段一律抛弃。
 */
function sanitizeEvent(raw, now) {
  if (!raw || typeof raw !== 'object') return null;
  const event = safeEnum(raw.event, ALLOWED_EVENTS);
  if (!event) return null;

  const base = {
    schemaVersion: 1,
    event,
    ts: safeInt(raw.ts) ?? now,
  };

  if (event === 'dispatch') {
    return {
      ...base,
      runId: sanitizeId(raw.runId),
      hop: safeInt(raw.hop),
      attemptId: sanitizeId(raw.attemptId),
      phase: safeEnum(raw.phase, ALLOWED_PHASES) || 'initial',
      retryOf: sanitizeId(raw.retryOf),
      scopeId: sanitizeId(raw.scopeId),
      routeId: sanitizeId(raw.routeId),
      model: sanitizeId(raw.model),
      pipelineRevision: sanitizeId(raw.pipelineRevision),
      baselineKind: safeEnum(raw.baselineKind, ALLOWED_BASELINES) || 'none',
      comparison: safeEnum(raw.comparison, ALLOWED_COMPARISONS) || 'cold',
      verifiedCommonBytes: safeInt(raw.verifiedCommonBytes) ?? 0,
      previousComparableBytes: safeInt(raw.previousComparableBytes) ?? 0,
      firstDiff: sanitizeFirstDiff(raw.firstDiff),
      toolsChanged: Boolean(raw.toolsChanged),
      toolChoiceChanged: Boolean(raw.toolChoiceChanged),
      systemChanged: Boolean(raw.systemChanged),
      unknownControlChange: Boolean(raw.unknownControlChange),
      transportChanged: Boolean(raw.transportChanged),
      scannedBytes: safeInt(raw.scannedBytes) ?? 0,
      partial: Boolean(raw.partial),
      reason: sanitizeReason(raw.reason),
      evidence: safeEnum(raw.evidence, ALLOWED_EVIDENCE) || 'unknown',
      stageChangedCount: safeInt(raw.stageChangedCount),
      ledgerState: safeEnum(raw.ledgerState, ALLOWED_LEDGER_STATES),
      firstHopComparison: safeEnum(raw.firstHopComparison, ALLOWED_COMPARISONS),
      firstHopVerifiedCommonBytes: safeInt(raw.firstHopVerifiedCommonBytes),
      firstHopPreviousComparableBytes: safeInt(raw.firstHopPreviousComparableBytes),
    };
  }

  if (event === 'stage_diff') {
    return {
      ...base,
      runId: sanitizeId(raw.runId),
      scopeId: sanitizeId(raw.scopeId),
      pipelineRevision: sanitizeId(raw.pipelineRevision),
      stageKey: sanitizeId(raw.stageKey),
      ordinal: safeInt(raw.ordinal) ?? 0,
      edge: safeEnum(raw.edge, ALLOWED_EDGES) || 'out',
      comparison: safeEnum(raw.comparison, ALLOWED_COMPARISONS) || 'unpaired',
      verifiedCommonBytes: safeInt(raw.verifiedCommonBytes) ?? 0,
      firstDiff: sanitizeFirstDiff(raw.firstDiff),
      evidence: safeEnum(raw.evidence, ALLOWED_EVIDENCE) || 'unknown',
      partial: Boolean(raw.partial),
      survivesDispatch: typeof raw.survivesDispatch === 'boolean' ? raw.survivesDispatch : null,
      crossTurnComparison: safeEnum(raw.crossTurnComparison, ALLOWED_COMPARISONS),
      stageOrderChanged: Boolean(raw.stageOrderChanged),
    };
  }

  if (event === 'settlement') {
    return {
      ...base,
      runId: sanitizeId(raw.runId),
      hop: safeInt(raw.hop),
      attemptId: sanitizeId(raw.attemptId),
      phase: safeEnum(raw.phase, ALLOWED_PHASES) || 'initial',
      retryOf: sanitizeId(raw.retryOf),
      scopeId: sanitizeId(raw.scopeId),
      routeId: sanitizeId(raw.routeId),
      model: sanitizeId(raw.model),
      baselineKind: safeEnum(raw.baselineKind, ALLOWED_BASELINES) || 'none',
      outcome: safeEnum(raw.outcome, ALLOWED_OUTCOMES) || 'incomplete',
      comparison: safeEnum(raw.comparison, ALLOWED_COMPARISONS) || 'cold',
      verifiedCommonBytes: safeInt(raw.verifiedCommonBytes) ?? 0,
      firstDiff: sanitizeFirstDiff(raw.firstDiff),
      toolsChanged: Boolean(raw.toolsChanged),
      evidence: safeEnum(raw.evidence, ALLOWED_EVIDENCE) || 'unknown',
      usage: sanitizeUsage(raw.usage),
      duplicateSettlements: safeInt(raw.duplicateSettlements) ?? 0,
      reason: sanitizeReason(raw.reason),
    };
  }

  if (event === 'run_summary') {
    return {
      ...base,
      runId: sanitizeId(raw.runId),
      scopeId: sanitizeId(raw.scopeId),
      attemptsTotal: safeInt(raw.attemptsTotal) ?? 0,
      attemptsAccepted: safeInt(raw.attemptsAccepted) ?? 0,
      hopsTotal: safeInt(raw.hopsTotal) ?? 0,
      duplicateSettlements: safeInt(raw.duplicateSettlements) ?? 0,
      droppedErrors: safeInt(raw.droppedErrors) ?? 0,
      outcome: safeEnum(raw.outcome, ALLOWED_OUTCOMES) || 'incomplete',
      ledgerState: safeEnum(raw.ledgerState, ALLOWED_LEDGER_STATES),
      ledgerCommitted: typeof raw.ledgerCommitted === 'boolean' ? raw.ledgerCommitted : null,
      ledgerConflict: Boolean(raw.ledgerConflict),
      ledgerReason: sanitizeReason(raw.ledgerReason),
      presenceFullCount: safeInt(raw.presenceFullCount),
      presenceExcerptCount: safeInt(raw.presenceExcerptCount),
      presencePointerCount: safeInt(raw.presencePointerCount),
      presenceAbsentCount: safeInt(raw.presenceAbsentCount),
    };
  }

  // drop_summary
  return {
    ...base,
    droppedTotal: safeInt(raw.droppedTotal) ?? 0,
    queueFull: safeInt(raw.queueFull) ?? 0,
    byteLimit: safeInt(raw.byteLimit) ?? 0,
    ttlExpired: safeInt(raw.ttlExpired) ?? 0,
    errorCount: safeInt(raw.errorCount) ?? 0,
    invalidEvent: safeInt(raw.invalidEvent) ?? 0,
  };
}

class BoundedTelemetry {
  constructor(options = {}) {
    this.maxEvents = Number.isSafeInteger(options.maxQueuedEvents) && options.maxQueuedEvents > 0
      ? options.maxQueuedEvents
      : DEFAULT_MAX_EVENTS;
    this.maxBytes = Number.isSafeInteger(options.maxResidentBytes) && options.maxResidentBytes > 0
      ? options.maxResidentBytes
      : DEFAULT_MAX_BYTES;
    this.ttlMs = Number.isSafeInteger(options.ttlSeconds) && options.ttlSeconds > 0
      ? options.ttlSeconds * 1000
      : DEFAULT_TTL_MS;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();

    this.entries = [];
    this.residentBytes = 0;
    this.dropped = {
      total: 0,
      queueFull: 0,
      byteLimit: 0,
      ttlExpired: 0,
      errorCount: 0,
      invalidEvent: 0,
    };
  }

  recordDrop(reason) {
    this.dropped.total += 1;
    if (reason === 'queue_full') this.dropped.queueFull += 1;
    else if (reason === 'byte_limit') this.dropped.byteLimit += 1;
    else if (reason === 'ttl_expired') this.dropped.ttlExpired += 1;
    else if (reason === 'error') this.dropped.errorCount += 1;
    else this.dropped.invalidEvent += 1;
  }

  pruneExpired(nowTs = this.now()) {
    const cutoff = nowTs - this.ttlMs;
    while (this.entries.length > 0 && this.entries[0].ts < cutoff) {
      const removed = this.entries.shift();
      this.residentBytes = Math.max(0, this.residentBytes - removed.bytes);
      this.recordDrop('ttl_expired');
    }
  }

  push(rawEvent) {
    try {
      const nowTs = this.now();
      this.pruneExpired(nowTs);
      const clean = sanitizeEvent(rawEvent, nowTs);
      if (!clean) {
        this.recordDrop('invalid_event');
        return false;
      }
      const bytes = Buffer.byteLength(JSON.stringify(clean), 'utf8');
      if (bytes > this.maxBytes) {
        this.recordDrop('byte_limit');
        return false;
      }

      while (this.entries.length >= this.maxEvents) {
        const evicted = this.entries.shift();
        this.residentBytes = Math.max(0, this.residentBytes - evicted.bytes);
        this.recordDrop('queue_full');
      }
      while (this.entries.length > 0 && this.residentBytes + bytes > this.maxBytes) {
        const evicted = this.entries.shift();
        this.residentBytes = Math.max(0, this.residentBytes - evicted.bytes);
        this.recordDrop('byte_limit');
      }

      this.entries.push({ event: clean, bytes, ts: clean.ts });
      this.residentBytes += bytes;
      return true;
    } catch {
      this.recordDrop('error');
      return false;
    }
  }

  snapshot() {
    this.pruneExpired();
    return this.entries.map((e) => e.event);
  }

  drain() {
    this.pruneExpired();
    const out = this.entries.map((e) => e.event);
    this.entries = [];
    this.residentBytes = 0;
    return out;
  }

  getDropStats() {
    return { ...this.dropped, queued: this.entries.length, residentBytes: this.residentBytes };
  }

  emitDropSummary() {
    if (this.dropped.total === 0) return false;
    return this.push({
      event: 'drop_summary',
      droppedTotal: this.dropped.total,
      queueFull: this.dropped.queueFull,
      byteLimit: this.dropped.byteLimit,
      ttlExpired: this.dropped.ttlExpired,
      errorCount: this.dropped.errorCount,
      invalidEvent: this.dropped.invalidEvent,
    });
  }

  clear() {
    this.entries = [];
    this.residentBytes = 0;
    this.dropped = {
      total: 0,
      queueFull: 0,
      byteLimit: 0,
      ttlExpired: 0,
      errorCount: 0,
      invalidEvent: 0,
    };
  }
}

module.exports = {
  BoundedTelemetry,
  sanitizeEvent,
  ALLOWED_OUTCOMES,
  ALLOWED_PHASES,
  ALLOWED_BASELINES,
  ALLOWED_LEDGER_STATES,
  ALLOWED_EDGES,
};
