'use strict';

/**
 * Context Continuity Engine (CCE) — P0 主入口（生命周期、配置校验、作用域与配额）
 *
 * P0 契约：
 * - 仅允许 'off' 与 'observe' 模式；'shadow'/'enforce' 告警并降为 'off'。
 * - 缺文件、schemaVersion 不支持、非法类型或越界值均按 'off'。
 * - 持久化默认且在 P0 强制关闭；features 全部强制关闭。
 * - 环境变量 CCE_DISABLED=1 / CCE_MODE=off 仅允许降级关停，不允许提权。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { anonymizeId, DEFAULT_BLOCK_BYTES, DEFAULT_MAX_SCAN_BYTES, snapshotRequest, compareSnapshots } = require('./fingerprint');
const { normalizeUsage, mergeUsageSnapshot, computeUsageStats } = require('./usage');
const { BoundedTelemetry, ALLOWED_OUTCOMES, ALLOWED_PHASES } = require('./telemetry');
const { NOOP_TRACE, ContinuityTrace } = require('./observer');
const { buildContinuityReport, formatContinuityReport } = require('./report');
const {
  CONTROLLED_PLAN_REASONS,
  preserveArrayMetadata,
  preserveReceipts,
  extractToolNames,
  inspectToolCallPairs,
  isValidToolTransactionBoundary,
  inspectMediaAndCache,
  hasRoleHierarchyViolation,
  planOutboundRequest,
} = require('./planner');
const {
  RAG_DELTA_TAG,
  RAG_DELTA_END_TAG,
  parseRagBlock,
  isErrorBody,
  scopeMatches: ragScopeMatches,
  extractRagEntries,
  computeRagBlockDelta,
  planRagBlockProjection,
  applyRagDeltaMessages,
} = require('./memoryProjection');
const {
  ProviderAffinityController,
  normalizeChannelUrl,
  matchSimpleGlob,
  normalizeAffinityConfig,
  normalizeChannelEntry,
  matchChannelCapability,
  derivePromptCacheKey,
  stripInjectedAffinityFields,
} = require('./providerAffinity');
const {
  LEDGER_STATES,
  DEFAULT_MAX_TRACKS: DEFAULT_LEDGER_MAX_TRACKS,
  DEFAULT_MAX_LEDGER_BYTES,
  DEFAULT_TTL_SECONDS: DEFAULT_LEDGER_TTL_SECONDS,
  computeSessionScope,
  computeTrackScope,
  computeToolSetHash,
  computeVerifiedAncestorMessageCount,
  sanitizeBindingSummary,
  CrossTurnLedger,
} = require('./ledger');
const {
  SEGMENT_KINDS,
  SEGMENT_LIFETIMES,
  SEGMENT_DELIVERIES,
  AUTHORITY_RANK,
  isValidUtf16Range,
  computeScopeHash,
  createSegmentRegistry,
  extractTrustedSegments,
} = require('./segments');
const {
  REPRESENTATIONS,
  DEFAULT_MAX_PRESENCE_ENTRIES,
  normalizePresenceMap,
  reconcileWindowPresence,
  decideMemoryActions,
  stabilizeCrossTurnMemory,
} = require('./presence');
const {
  CCE_PROTOCOL_VERSION,
  PROTOCOL_LIMITS,
  KNOWN_CAPABILITIES,
  ALLOWED_TOOL_REPRESENTATIONS,
  parseClientEnvelope,
  verifyAnchorCoverage,
  generateCandidateRef,
  buildCandidateReceipt,
  stripCceControlFields,
  classifyToolRepresentation,
  verifyToolRepresentationFidelity,
  computeAnchorSequenceDigest,
} = require('./protocol');
const {
  DEFAULT_STORE_LIMITS,
  ScopedForgetStore,
  ControlledFragmentStore,
} = require('./fragmentStore');
const {
  ProducerRegistry,
  createDefaultProducerRegistry,
  planRagProducer,
  planProjectForgeProducer,
  planTavernReminderProducer,
  registerStaticTrayProducer,
} = require('./producers');
const {
  VISIBILITY_VALUES,
  ELIGIBILITY_VALUES,
  planCoalescedReclaim,
  applyReclaimPlan,
  TaskCostLedger,
} = require('./reclaim');
const {
  CCE_RAG_SLOT_START,
  CCE_RAG_SLOT_END,
  RAG_SURFACE_MODES,
  SURFACE_LEAF_SOURCE_KIND,
  deterministicContentDigest,
  computeRagScopeKey,
  isHostTrayMessage,
  stripLeadingSystemNoticeFromContent,
  mapMessagesToClientAnchors,
  parseTrustedRagBlocksInText,
  stripRangesFromText,
  formatRagSlotContent,
  formatRagSlotMessage,
  formatEpochLeafMessage,
  buildTailEphemeralLeafMessages,
  projectSessionSurfaceRag,
} = require('./surfaceProjection');

const HARD_CAPS = Object.freeze({
  blockBytes: 64 * 1024,
  maxScanBytesPerHop: 32 * 1024 * 1024,
  maxTracks: 1024,
  maxResidentBytes: 128 * 1024 * 1024,
  ttlSeconds: 86400,
  maxQueuedEvents: 8192,
});

const DEFAULT_CONFIG = Object.freeze({
  schemaVersion: 1,
  mode: 'off',
  scope: Object.freeze({ agents: Object.freeze([]), routes: Object.freeze([]), models: Object.freeze([]) }),
  diagnostics: Object.freeze({
    sessionSampleRate: 0.01,
    blockBytes: DEFAULT_BLOCK_BYTES,
    maxScanBytesPerHop: DEFAULT_MAX_SCAN_BYTES,
  }),
  limits: Object.freeze({
    maxTracks: 128,
    maxResidentBytes: 32 * 1024 * 1024,
    ttlSeconds: 1800,
    maxQueuedEvents: 512,
  }),
  telemetry: Object.freeze({ persist: false, retentionDays: 3, maxDiskBytes: 16 * 1024 * 1024 }),
  features: Object.freeze({
    providerAffinity: false,
    templateLayout: false,
    deterministicOutbound: false,
    loopAppend: false,
    memoryDelta: false,
    crossTurn: false,
    windowAdvice: false,
    sessionSurface: false,
    producerAdapters: false,
    coalescedReclaim: false,
  }),
  providerAffinity: Object.freeze({
    channels: Object.freeze([]),
    retention: null,
    maxUnsupportedCache: 1024,
  }),
  crossTurn: Object.freeze({
    enforcement: 'shadow',
    maxTracks: DEFAULT_LEDGER_MAX_TRACKS,
    maxLedgerBytes: DEFAULT_MAX_LEDGER_BYTES,
    maxPresencePerTrack: 256,
    ttlSeconds: DEFAULT_LEDGER_TTL_SECONDS,
    ragDedupe: false,
    requireTrustedIdentity: true,
  }),
  sessionSurface: Object.freeze({
    allowInMemoryPayload: false,
    ragMode: RAG_SURFACE_MODES.IN_PLACE_REPLAY,
    ragModeOverrides: Object.freeze([]),
    freezeRagInToolLoop: false,
    stripEmptyRagHeaders: true,
    maxEntriesPerSource: DEFAULT_STORE_LIMITS.maxEntriesPerSource,
    maxBytesPerEntry: DEFAULT_STORE_LIMITS.maxBytesPerEntry,
    maxBytesPerTrack: DEFAULT_STORE_LIMITS.maxBytesPerTrack,
    maxGlobalBytes: DEFAULT_STORE_LIMITS.maxGlobalBytes,
    maxPendingCommits: DEFAULT_STORE_LIMITS.maxPendingCommits,
    ttlSeconds: DEFAULT_STORE_LIMITS.ttlSeconds,
    maxRetainSeconds: DEFAULT_STORE_LIMITS.maxRetainSeconds,
    maxTracks: DEFAULT_STORE_LIMITS.maxTracks,
  }),
});

function isValidRagSurfaceMode(value) {
  return (
    value === RAG_SURFACE_MODES.IN_PLACE_REPLAY
    || value === RAG_SURFACE_MODES.TAIL_EPHEMERAL
    || value === RAG_SURFACE_MODES.EPOCH_DELTA_REPLAY
  );
}

function normalizeRagModeOverrides(rawOverrides, warn = () => {}) {
  if (!Array.isArray(rawOverrides)) {
    warn('sessionSurface.ragModeOverrides 必须是数组，已回退为 off');
    return null;
  }
  const normalized = [];
  for (let i = 0; i < rawOverrides.length; i += 1) {
    const item = rawOverrides[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      warn(`sessionSurface.ragModeOverrides[${i}] 必须是对象，已回退为 off`);
      return null;
    }
    const rawMode = typeof item.ragMode === 'string' ? item.ragMode.trim().toLowerCase() : '';
    if (!isValidRagSurfaceMode(rawMode)) {
      warn(`sessionSurface.ragModeOverrides[${i}].ragMode 非法 ("${item.ragMode}")，已回退为 off`);
      return null;
    }
    const urlPattern = typeof item.urlPattern === 'string' ? item.urlPattern.trim() : '';
    const modelPattern = typeof item.modelPattern === 'string' ? item.modelPattern.trim() : '';
    if (!urlPattern && !modelPattern) {
      warn(`sessionSurface.ragModeOverrides[${i}] 至少需要 urlPattern 或 modelPattern 之一，已回退为 off`);
      return null;
    }
    normalized.push(Object.freeze({
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `override-${i}`,
      urlPattern,
      modelPattern,
      ragMode: rawMode,
    }));
  }
  return Object.freeze(normalized);
}

/**
 * 纯函数：按渠道 URL 与模型白名单解析当前请求的 sessionSurface.ragMode。
 * 按配置顺序首个命中生效；未命中或未配置时回退全局 sessionSurface.ragMode。
 */
function resolveSessionSurfaceRagMode(config, { routeUrl = '', model = '' } = {}) {
  const fallback = isValidRagSurfaceMode(config?.sessionSurface?.ragMode)
    ? config.sessionSurface.ragMode
    : RAG_SURFACE_MODES.IN_PLACE_REPLAY;
  const overrides = config?.sessionSurface?.ragModeOverrides;
  if (!Array.isArray(overrides) || overrides.length === 0) return fallback;
  const normUrl = routeUrl ? normalizeChannelUrl(routeUrl) : '';
  const normModel = String(model || '').trim().toLowerCase();
  for (const rule of overrides) {
    if (!rule || !isValidRagSurfaceMode(rule.ragMode)) continue;
    if (rule.urlPattern) {
      if (!normUrl || !matchSimpleGlob(normUrl, rule.urlPattern.toLowerCase())) continue;
    }
    if (rule.modelPattern) {
      if (!normModel || !matchSimpleGlob(normModel, rule.modelPattern.toLowerCase())) continue;
    }
    return rule.ragMode;
  }
  return fallback;
}

function isPosSafeInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

function clampPosInt(v, fallback, cap) {
  if (!isPosSafeInt(v)) return null;
  return Math.min(v, cap) || fallback;
}

function sanitizeStringList(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') return null;
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

/**
 * 解析并严格校验 CCE 配置。任何非法配置安全回退为 off。
 * @param {unknown} raw
 * @param {{ warn?: (msg: string) => void }} [options]
 */
function parseConfig(raw, options = {}) {
  const warn = typeof options.warn === 'function' ? options.warn : (msg) => console.warn(`[CCE] ${msg}`);
  const off = () => ({
    ...DEFAULT_CONFIG,
    mode: 'off',
    scope: { agents: [], routes: [], models: [] },
    diagnostics: { ...DEFAULT_CONFIG.diagnostics },
    limits: { ...DEFAULT_CONFIG.limits },
    telemetry: { ...DEFAULT_CONFIG.telemetry, persist: false },
    features: { ...DEFAULT_CONFIG.features },
    providerAffinity: { channels: [], retention: null, maxUnsupportedCache: DEFAULT_CONFIG.providerAffinity.maxUnsupportedCache },
    crossTurn: { ...DEFAULT_CONFIG.crossTurn },
  });

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return off();
  }
  if (raw.schemaVersion !== 1) {
    warn(`不支持的 schemaVersion=${String(raw.schemaVersion)}，已回退为 off`);
    return off();
  }
  if (typeof raw.mode !== 'string') {
    warn('配置 mode 必须是字符串，已回退为 off');
    return off();
  }
  let mode = raw.mode.trim().toLowerCase();
  if (mode === 'shadow' || mode === 'enforce') {
    warn(`P0 尚未实现模式 "${mode}"，已自动降级为 off`);
    return off();
  }
  if (mode !== 'off' && mode !== 'observe') {
    warn(`未知模式 "${raw.mode}"，已回退为 off`);
    return off();
  }

  // scope 校验
  const rawScope = raw.scope ?? {};
  if (typeof rawScope !== 'object' || Array.isArray(rawScope)) {
    warn('scope 配置非法，已回退为 off');
    return off();
  }
  const agents = rawScope.agents === undefined ? [] : sanitizeStringList(rawScope.agents);
  const routes = rawScope.routes === undefined ? [] : sanitizeStringList(rawScope.routes);
  const models = rawScope.models === undefined ? [] : sanitizeStringList(rawScope.models);
  if (!agents || !routes || !models) {
    warn('scope 白名单项必须是字符串数组，已回退为 off');
    return off();
  }

  // diagnostics 校验
  const rawDiag = raw.diagnostics ?? {};
  if (typeof rawDiag !== 'object' || Array.isArray(rawDiag)) {
    warn('diagnostics 配置非法，已回退为 off');
    return off();
  }
  const sessionSampleRate = rawDiag.sessionSampleRate === undefined
    ? DEFAULT_CONFIG.diagnostics.sessionSampleRate
    : rawDiag.sessionSampleRate;
  if (typeof sessionSampleRate !== 'number' || !Number.isFinite(sessionSampleRate) || sessionSampleRate < 0 || sessionSampleRate > 1) {
    warn('diagnostics.sessionSampleRate 必须在 [0, 1] 内，已回退为 off');
    return off();
  }
  const blockBytes = rawDiag.blockBytes === undefined
    ? DEFAULT_CONFIG.diagnostics.blockBytes
    : clampPosInt(rawDiag.blockBytes, DEFAULT_CONFIG.diagnostics.blockBytes, HARD_CAPS.blockBytes);
  const maxScanBytesPerHop = rawDiag.maxScanBytesPerHop === undefined
    ? DEFAULT_CONFIG.diagnostics.maxScanBytesPerHop
    : clampPosInt(rawDiag.maxScanBytesPerHop, DEFAULT_CONFIG.diagnostics.maxScanBytesPerHop, HARD_CAPS.maxScanBytesPerHop);
  if (blockBytes === null || maxScanBytesPerHop === null) {
    warn('diagnostics 字节参数必须为正安全整数，已回退为 off');
    return off();
  }

  // limits 校验
  const rawLimits = raw.limits ?? {};
  if (typeof rawLimits !== 'object' || Array.isArray(rawLimits)) {
    warn('limits 配置非法，已回退为 off');
    return off();
  }
  const maxTracks = rawLimits.maxTracks === undefined
    ? DEFAULT_CONFIG.limits.maxTracks
    : clampPosInt(rawLimits.maxTracks, DEFAULT_CONFIG.limits.maxTracks, HARD_CAPS.maxTracks);
  const maxResidentBytes = rawLimits.maxResidentBytes === undefined
    ? DEFAULT_CONFIG.limits.maxResidentBytes
    : clampPosInt(rawLimits.maxResidentBytes, DEFAULT_CONFIG.limits.maxResidentBytes, HARD_CAPS.maxResidentBytes);
  const ttlSeconds = rawLimits.ttlSeconds === undefined
    ? DEFAULT_CONFIG.limits.ttlSeconds
    : clampPosInt(rawLimits.ttlSeconds, DEFAULT_CONFIG.limits.ttlSeconds, HARD_CAPS.ttlSeconds);
  const maxQueuedEvents = rawLimits.maxQueuedEvents === undefined
    ? DEFAULT_CONFIG.limits.maxQueuedEvents
    : clampPosInt(rawLimits.maxQueuedEvents, DEFAULT_CONFIG.limits.maxQueuedEvents, HARD_CAPS.maxQueuedEvents);
  if (maxTracks === null || maxResidentBytes === null || ttlSeconds === null || maxQueuedEvents === null) {
    warn('limits 参数必须为正安全整数，已回退为 off');
    return off();
  }

  // telemetry 校验（P0/P1 强制 persist=false）
  const rawTel = raw.telemetry ?? {};
  if (rawTel && rawTel.persist === true) {
    warn('P0 阶段持久化默认关闭，已忽略 telemetry.persist=true');
  }

  // features 校验（P1/P2 试点开关默认 false；P3/P4 未实现特性强制关闭）
  const rawFeatures = raw.features ?? {};
  if (typeof rawFeatures !== 'object' || Array.isArray(rawFeatures)) {
    warn('features 配置非法，已回退为 off');
    return off();
  }
  const features = { ...DEFAULT_CONFIG.features };
  for (const flag of ['providerAffinity', 'templateLayout', 'deterministicOutbound', 'loopAppend', 'memoryDelta', 'crossTurn', 'sessionSurface', 'producerAdapters', 'coalescedReclaim']) {
    if (rawFeatures[flag] !== undefined) {
      if (typeof rawFeatures[flag] !== 'boolean') {
        warn(`features.${flag} 必须是布尔值，已回退为 off`);
        return off();
      }
      features[flag] = rawFeatures[flag];
    }
  }
  for (const flag of ['windowAdvice']) {
    if (rawFeatures[flag] === true) {
      warn(`特性 features.${flag} 尚未开放，已强制关闭`);
    }
    features[flag] = false;
  }

  // providerAffinity 校验（未知渠道 fail-closed；留存默认 null）
  let providerAffinity = {
    channels: [],
    retention: null,
    maxUnsupportedCache: DEFAULT_CONFIG.providerAffinity.maxUnsupportedCache,
  };
  if (raw.providerAffinity !== undefined) {
    const rawAff = raw.providerAffinity;
    if (!rawAff || typeof rawAff !== 'object' || Array.isArray(rawAff)) {
      warn('providerAffinity 配置非法，已回退为 off');
      return off();
    }
    if (rawAff.channels !== undefined) {
      if (!Array.isArray(rawAff.channels)) {
        warn('providerAffinity.channels 必须是数组，已回退为 off');
        return off();
      }
      const channels = [];
      for (const entry of rawAff.channels) {
        const normalized = normalizeChannelEntry(entry);
        if (!normalized || typeof entry.supportsPromptCacheKey !== 'boolean') {
          warn('providerAffinity.channels 含非法映射项，已回退为 off');
          return off();
        }
        channels.push(normalized);
      }
      providerAffinity.channels = channels;
    }
    if (rawAff.retention !== undefined && rawAff.retention !== null) {
      if (typeof rawAff.retention !== 'string' || !rawAff.retention.trim()) {
        warn('providerAffinity.retention 必须为 null 或非空字符串，已回退为 off');
        return off();
      }
      providerAffinity.retention = rawAff.retention.trim();
    }
    if (rawAff.maxUnsupportedCache !== undefined) {
      const cap = clampPosInt(rawAff.maxUnsupportedCache, DEFAULT_CONFIG.providerAffinity.maxUnsupportedCache, 10000);
      if (cap === null) {
        warn('providerAffinity.maxUnsupportedCache 必须为正安全整数，已回退为 off');
        return off();
      }
      providerAffinity.maxUnsupportedCache = cap;
    }
  }

  // crossTurn 校验（P3 可丢弃跨轮 Ledger 与存在性引擎；默认 shadow，无显式作用域契约禁止 enforce）
  const crossTurn = { ...DEFAULT_CONFIG.crossTurn };
  if (raw.crossTurn !== undefined) {
    const rawCt = raw.crossTurn;
    if (!rawCt || typeof rawCt !== 'object' || Array.isArray(rawCt)) {
      warn('crossTurn 配置非法，已回退为 off');
      return off();
    }
    if (rawCt.enforcement !== undefined) {
      if (typeof rawCt.enforcement !== 'string') {
        warn('crossTurn.enforcement 必须是字符串，已回退为 off');
        return off();
      }
      const enf = rawCt.enforcement.trim().toLowerCase();
      if (enf !== 'shadow' && enf !== 'enforce') {
        warn(`crossTurn.enforcement 仅支持 shadow/enforce，收到 "${rawCt.enforcement}" 已回退为 off`);
        return off();
      }
      crossTurn.enforcement = enf;
    }
    if (rawCt.maxTracks !== undefined) {
      const cap = clampPosInt(rawCt.maxTracks, DEFAULT_CONFIG.crossTurn.maxTracks, HARD_CAPS.maxTracks);
      if (cap === null) {
        warn('crossTurn.maxTracks 必须为正安全整数，已回退为 off');
        return off();
      }
      crossTurn.maxTracks = cap;
    }
    if (rawCt.maxLedgerBytes !== undefined) {
      const cap = clampPosInt(rawCt.maxLedgerBytes, DEFAULT_CONFIG.crossTurn.maxLedgerBytes, HARD_CAPS.maxResidentBytes);
      if (cap === null) {
        warn('crossTurn.maxLedgerBytes 必须为正安全整数，已回退为 off');
        return off();
      }
      crossTurn.maxLedgerBytes = cap;
    }
    if (rawCt.maxPresencePerTrack !== undefined) {
      const cap = clampPosInt(rawCt.maxPresencePerTrack, DEFAULT_CONFIG.crossTurn.maxPresencePerTrack, 2048);
      if (cap === null) {
        warn('crossTurn.maxPresencePerTrack 必须为正安全整数，已回退为 off');
        return off();
      }
      crossTurn.maxPresencePerTrack = cap;
    }
    if (rawCt.ttlSeconds !== undefined) {
      const cap = clampPosInt(rawCt.ttlSeconds, DEFAULT_CONFIG.crossTurn.ttlSeconds, HARD_CAPS.ttlSeconds);
      if (cap === null) {
        warn('crossTurn.ttlSeconds 必须为正安全整数，已回退为 off');
        return off();
      }
      crossTurn.ttlSeconds = cap;
    }
    if (rawCt.ragDedupe !== undefined) {
      if (typeof rawCt.ragDedupe !== 'boolean') {
        warn('crossTurn.ragDedupe 必须是布尔值，已回退为 off');
        return off();
      }
      crossTurn.ragDedupe = rawCt.ragDedupe;
    }
    if (rawCt.requireTrustedIdentity !== undefined) {
      if (typeof rawCt.requireTrustedIdentity !== 'boolean') {
        warn('crossTurn.requireTrustedIdentity 必须是布尔值，已回退为 off');
        return off();
      }
      crossTurn.requireTrustedIdentity = rawCt.requireTrustedIdentity;
    }
  }
  // §13 / §15 门禁：enforce 必须具备显式作用域契约（agents + routes + models 均非空）且强制要求可信身份，缺失则自动降为 shadow
  if (crossTurn.enforcement === 'enforce') {
    const hasScopedContract = agents.length > 0 && routes.length > 0 && models.length > 0;
    if (!hasScopedContract) {
      warn('crossTurn.enforcement="enforce" 缺少完整 scope(agents/routes/models) 白名单，已降级为 shadow');
      crossTurn.enforcement = 'shadow';
    }
    if (!crossTurn.requireTrustedIdentity) {
      warn('crossTurn.enforcement="enforce" 禁止放宽可信身份约束，已强制恢复 requireTrustedIdentity=true');
      crossTurn.requireTrustedIdentity = true;
    }
  }

  // 应急关停环境变量（仅允许关停，禁止提权）
  if (process.env.CCE_DISABLED === '1' || String(process.env.CCE_MODE || '').toLowerCase() === 'off') {
    mode = 'off';
    features.providerAffinity = false;
    features.templateLayout = false;
    features.deterministicOutbound = false;
    features.loopAppend = false;
    features.memoryDelta = false;
    features.crossTurn = false;
    features.sessionSurface = false;
    features.producerAdapters = false;
    features.coalescedReclaim = false;
    crossTurn.enforcement = 'shadow';
    crossTurn.ragDedupe = false;
  }

  // sessionSurface v2 校验（默认零正文 reference-only，严守正整数硬上限）
  const sessionSurface = { ...DEFAULT_CONFIG.sessionSurface };
  if (raw.sessionSurface !== undefined) {
    const rawSs = raw.sessionSurface;
    if (!rawSs || typeof rawSs !== 'object' || Array.isArray(rawSs)) {
      warn('sessionSurface 配置非法，已回退为 off');
      return off();
    }
    if (rawSs.allowInMemoryPayload !== undefined) {
      if (typeof rawSs.allowInMemoryPayload !== 'boolean') {
        warn('sessionSurface.allowInMemoryPayload 必须是布尔值，已回退为 off');
        return off();
      }
      sessionSurface.allowInMemoryPayload = rawSs.allowInMemoryPayload;
    }
    if (rawSs.ragMode !== undefined) {
      const m = typeof rawSs.ragMode === 'string' ? rawSs.ragMode.trim().toLowerCase() : '';
      if (!isValidRagSurfaceMode(m)) {
        warn(`sessionSurface.ragMode 非法 ("${rawSs.ragMode}")，已回退为 off`);
        return off();
      }
      sessionSurface.ragMode = m;
    }
    if (rawSs.ragModeOverrides !== undefined) {
      const overrides = normalizeRagModeOverrides(rawSs.ragModeOverrides, warn);
      if (overrides === null) return off();
      sessionSurface.ragModeOverrides = overrides;
    }
    if (rawSs.freezeRagInToolLoop !== undefined) {
      if (typeof rawSs.freezeRagInToolLoop !== 'boolean') {
        warn('sessionSurface.freezeRagInToolLoop 必须是布尔值，已回退为 off');
        return off();
      }
      sessionSurface.freezeRagInToolLoop = rawSs.freezeRagInToolLoop;
    }
    if (rawSs.stripEmptyRagHeaders !== undefined) {
      if (typeof rawSs.stripEmptyRagHeaders !== 'boolean') {
        warn('sessionSurface.stripEmptyRagHeaders 必须是布尔值，已回退为 off');
        return off();
      }
      sessionSurface.stripEmptyRagHeaders = rawSs.stripEmptyRagHeaders;
    }
    for (const [k, hardCap] of [
      ['maxEntriesPerSource', 1024],
      ['maxBytesPerEntry', 256 * 1024],
      ['maxBytesPerTrack', 8 * 1024 * 1024],
      ['maxGlobalBytes', 64 * 1024 * 1024],
      ['maxPendingCommits', 512],
      ['ttlSeconds', HARD_CAPS.ttlSeconds],
      ['maxRetainSeconds', HARD_CAPS.ttlSeconds],
      ['maxTracks', HARD_CAPS.maxTracks],
    ]) {
      if (rawSs[k] !== undefined) {
        const cap = clampPosInt(rawSs[k], DEFAULT_CONFIG.sessionSurface[k], hardCap);
        if (cap === null) {
          warn(`sessionSurface.${k} 必须为正安全整数，已回退为 off`);
          return off();
        }
        sessionSurface[k] = cap;
      }
    }
  }
  if (process.env.CCE_DISABLED === '1' || String(process.env.CCE_MODE || '').toLowerCase() === 'off') {
    sessionSurface.allowInMemoryPayload = false;
  }

  return {
    schemaVersion: 1,
    mode,
    scope: { agents, routes, models },
    diagnostics: { sessionSampleRate, blockBytes, maxScanBytesPerHop },
    limits: { maxTracks, maxResidentBytes, ttlSeconds, maxQueuedEvents },
    telemetry: {
      persist: false,
      retentionDays: DEFAULT_CONFIG.telemetry.retentionDays,
      maxDiskBytes: DEFAULT_CONFIG.telemetry.maxDiskBytes,
    },
    features,
    providerAffinity,
    crossTurn,
    sessionSurface,
  };
}

function loadConfigFromFile(configPath, options = {}) {
  try {
    if (!fs.existsSync(configPath)) {
      return parseConfig(null, options);
    }
    const text = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(text);
    return parseConfig(parsed, options);
  } catch (err) {
    const warn = typeof options.warn === 'function' ? options.warn : (msg) => console.warn(`[CCE] ${msg}`);
    warn(`读取配置失败 (${err.code || 'PARSE_ERROR'})，已回退为 off`);
    return parseConfig(null, options);
  }
}

/**
 * 进程内可丢弃的短期指纹基线表（仅存 HMAC 指纹与字节数，绝不存正文）。
 */
class TrackBaselineStore {
  constructor(limits = {}, now = () => Date.now()) {
    this.maxTracks = limits.maxTracks || DEFAULT_CONFIG.limits.maxTracks;
    this.ttlMs = (limits.ttlSeconds || DEFAULT_CONFIG.limits.ttlSeconds) * 1000;
    this.now = now;
    this.map = new Map();
  }

  _prune(nowTs = this.now()) {
    const cutoff = nowTs - this.ttlMs;
    for (const [k, entry] of this.map.entries()) {
      if (entry.ts < cutoff) this.map.delete(k);
    }
  }

  get(key) {
    if (!key) return null;
    const entry = this.map.get(key);
    if (!entry) return null;
    if (this.now() - entry.ts > this.ttlMs) {
      this.map.delete(key);
      return null;
    }
    return entry;
  }

  set(key, entry) {
    if (!key || !entry) return;
    this._prune();
    if (this.map.has(key)) this.map.delete(key);
    while (this.map.size >= this.maxTracks) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
    }
    this.map.set(key, entry);
  }

  clear() {
    this.map.clear();
  }
}

function scopeMatches(scope, ctx) {
  if (scope.agents.length > 0 && (!ctx.agent || !scope.agents.includes(ctx.agent))) return false;
  if (scope.routes.length > 0 && (!ctx.route || !scope.routes.includes(ctx.route))) return false;
  if (scope.models.length > 0 && (!ctx.model || !scope.models.includes(ctx.model))) return false;
  return true;
}

function deterministicSample(sessionKey, rate) {
  if (rate <= 0) return false;
  if (rate >= 1) return true;
  const h = crypto.createHash('sha256').update(String(sessionKey || '')).digest();
  const ratio = h.readUInt32BE(0) / 0x100000000;
  return ratio < rate;
}

function generateRunId() {
  return `r-${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * 根据运行时有序预处理管线生成确定性短修订号（顺序或集合变化即换版）。
 * @param {Array<string>} orderedPipeline
 */
function computePipelineRevision(orderedPipeline) {
  const list = Array.isArray(orderedPipeline) ? orderedPipeline.map((s) => String(s ?? '')) : [];
  const h = crypto.createHash('sha256').update(list.join('|')).digest('hex').slice(0, 12);
  return `pl_${h}`;
}

function createEngine(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const configPath = options.configPath || path.join(process.cwd(), 'config', 'contextContinuity.config.json');
  const config = options.config !== undefined
    ? parseConfig(options.config, { warn: options.warn })
    : loadConfigFromFile(configPath, { warn: options.warn });

  const telemetry = new BoundedTelemetry({ ...config.limits, now });
  const trackStore = new TrackBaselineStore(config.limits, now);
  const affinityController = new ProviderAffinityController({ config: config.providerAffinity });
  const ledger = new CrossTurnLedger({
    maxTracks: config.crossTurn.maxTracks,
    maxLedgerBytes: config.crossTurn.maxLedgerBytes,
    maxPresencePerTrack: config.crossTurn.maxPresencePerTrack,
    ttlSeconds: config.crossTurn.ttlSeconds,
    now,
  });
  const forgetStore = options.forgetStore instanceof ScopedForgetStore
    ? options.forgetStore
    : new ScopedForgetStore();
  const fragmentStore = new ControlledFragmentStore({
    ...config.sessionSurface,
    forgetStore,
    now,
  });
  const producerRegistry = createDefaultProducerRegistry();
  let activeEpoch = 0;

  return {
    getMode() {
      if (process.env.CCE_DISABLED === '1' || String(process.env.CCE_MODE || '').toLowerCase() === 'off') {
        return 'off';
      }
      return config.mode;
    },
    getConfig() {
      return config;
    },
    getEpoch() {
      return activeEpoch;
    },
    begin(context = {}) {
      try {
        if (this.getMode() !== 'observe') return NOOP_TRACE;
        const model = typeof context.model === 'string' ? context.model : null;
        const route = typeof context.route === 'string' ? context.route : null;
        const agent = typeof context.agent === 'string' ? context.agent : null;
        if (!scopeMatches(config.scope, { agent, route, model })) {
          return NOOP_TRACE;
        }

        const runId = generateRunId();
        const sessionIdentity = context.sessionId || context.conversationId || null;
        const userScope = context.userScope || null;
        const branch = context.branch || null;
        const hasIdentity = Boolean(sessionIdentity);

        const scopeId = anonymizeId('s', `${userScope || ''}|${agent || ''}|${sessionIdentity || runId}|${branch || ''}`);
        const routeId = route ? anonymizeId('r', route) : null;
        const trackKey = hasIdentity ? anonymizeId('t', `${scopeId}|${agent || ''}`) : null;
        const sampleSelected = deterministicSample(trackKey || runId, config.diagnostics.sessionSampleRate);

        const providerAffinity = config.features.providerAffinity === true
          ? {
              controller: affinityController,
              identity: { userScope, agent, sessionIdentity, branch },
              enabled: true,
            }
          : null;

        return new ContinuityTrace({
          runId,
          scopeId,
          routeId,
          trackKey,
          trackStore,
          config,
          telemetry,
          pipelineRevision: typeof context.pipelineRevision === 'string' ? context.pipelineRevision : 'p0',
          sampleSelected,
          providerAffinity,
          ledger: config.features.crossTurn === true ? ledger : null,
          crossTurnIdentity: {
            userScope,
            agent,
            sessionIdentity,
            sessionId: sessionIdentity,
            conversationId: context.conversationId || null,
            branch,
            routeScope: route,
            route,
            model,
            policyRevision: typeof context.policyRevision === 'string' ? context.policyRevision : 'p0',
            projectionRevision: typeof context.projectionRevision === 'string' ? context.projectionRevision : 'v1',
            isAux: Boolean(context.isAux),
          },
          now,
        });
      } catch {
        telemetry.recordDrop('error');
        return NOOP_TRACE;
      }
    },
    getEvents() {
      return telemetry.snapshot();
    },
    drainEvents() {
      return telemetry.drain();
    },
    getDropStats() {
      return telemetry.getDropStats();
    },
    getReport() {
      return buildContinuityReport(telemetry.snapshot(), {
        dropStats: telemetry.getDropStats(),
        ledgerStats: config.features.crossTurn === true ? ledger.getStats() : null,
      });
    },
    getAffinityController() {
      return affinityController;
    },
    getLedger() {
      return ledger;
    },
    getForgetStore() {
      return forgetStore;
    },
    getFragmentStore() {
      return fragmentStore;
    },
    getProducerRegistry() {
      return producerRegistry;
    },
    getSessionSurfaceStats() {
      return {
        enabled: Boolean(config.features?.sessionSurface),
        ragMode: config.sessionSurface?.ragMode || RAG_SURFACE_MODES.IN_PLACE_REPLAY,
        freezeRagInToolLoop: Boolean(
          config.sessionSurface?.freezeRagInToolLoop
          || config.sessionSurface?.ragMode === RAG_SURFACE_MODES.TAIL_EPHEMERAL
          || config.sessionSurface?.ragMode === RAG_SURFACE_MODES.EPOCH_DELTA_REPLAY
        ),
        stripEmptyRagHeaders: config.sessionSurface?.stripEmptyRagHeaders !== false,
        producerAdapters: Boolean(config.features?.producerAdapters),
        coalescedReclaim: Boolean(config.features?.coalescedReclaim),
        producers: producerRegistry.list().map((p) => ({
          id: p.id,
          sourceKind: p.sourceKind,
          allowCoexist: p.allowCoexist,
          allowInMemoryPayload: p.allowInMemoryPayload,
          triggerBoundary: p.triggerBoundary,
        })),
        fragmentStore: fragmentStore.getStats(),
      };
    },
    shouldFreezeRagInToolLoop() {
      const envDisabled = process.env.CCE_DISABLED === '1' || String(process.env.CCE_MODE || '').toLowerCase() === 'off';
      if (envDisabled || config.mode === 'off' || config.features?.sessionSurface !== true) {
        return false;
      }
      return Boolean(
        config.sessionSurface?.freezeRagInToolLoop === true
        || config.sessionSurface?.ragMode === RAG_SURFACE_MODES.TAIL_EPHEMERAL
        || config.sessionSurface?.ragMode === RAG_SURFACE_MODES.EPOCH_DELTA_REPLAY
      );
    },
    parseClientEnvelope(ext, opts) {
      return parseClientEnvelope(ext, opts);
    },
    revokeCrossTurn(revokeCtx = {}) {
      return ledger.revoke(revokeCtx);
    },
    revokeSessionMemory({ sessionScope, trackScope = null, affectedRefs = null, reason = 'policy_revoked', addForgetRule = false } = {}) {
      const fsRes = fragmentStore.revoke({ sessionScope, trackScope, affectedRefs, reason, addForgetRule });
      const ldgRes = sessionScope ? ledger.revoke({ sessionScope, reason }) : null;
      return { fragmentRevoke: fsRes, ledgerRevoke: ldgRes };
    },
    forgetTopicMemory({ sessionScope, targetRef, kind = 'entry', reason = 'user_forget' } = {}) {
      if (!sessionScope || !targetRef) return { forgotten: false, reason: 'missing_scope_or_ref' };
      const rule = forgetStore.addRule(sessionScope, { targetRef, kind, reason });
      const revokeRes = this.revokeSessionMemory({
        sessionScope,
        affectedRefs: [targetRef],
        reason,
        addForgetRule: false,
      });
      return { forgotten: Boolean(rule), rule, revoke: revokeRes };
    },
    syncClientForgetRules({ sessionScope, forgetRules = [] } = {}) {
      if (!sessionScope || !Array.isArray(forgetRules) || forgetRules.length === 0) {
        return { synced: 0 };
      }
      let synced = 0;
      for (const rawRule of forgetRules) {
        const targetRef = typeof rawRule === 'string'
          ? rawRule.trim()
          : String(rawRule?.targetRef || '').trim();
        if (!targetRef) continue;
        if (forgetStore.isForgotten(sessionScope, targetRef)) continue;
        this.forgetTopicMemory({
          sessionScope,
          targetRef,
          kind: rawRule?.kind || 'entry',
          reason: rawRule?.reason || 'client_forget_rule',
        });
        synced += 1;
      }
      return { synced };
    },
    projectSessionSurfaceRag({
      messages,
      anchors = [],
      sessionScope = null,
      trackScope = null,
      allowMoveEphemeralTrayTail = true,
      ragMode = null,
      routeUrl = '',
      model = '',
      stripEmptyRagHeaders = null,
    } = {}) {
      const envDisabled = process.env.CCE_DISABLED === '1' || String(process.env.CCE_MODE || '').toLowerCase() === 'off';
      const effectiveRagMode = isValidRagSurfaceMode(ragMode)
        ? ragMode
        : resolveSessionSurfaceRagMode(config, { routeUrl, model });
      const allowInPlaceReplay = Boolean(
        !envDisabled
        && config.mode !== 'off'
        && config.features?.sessionSurface === true
        && config.features?.producerAdapters === true
        && (effectiveRagMode === RAG_SURFACE_MODES.TAIL_EPHEMERAL || config.sessionSurface?.allowInMemoryPayload === true)
      );
      return projectSessionSurfaceRag({
        messages,
        anchors,
        sessionScope,
        trackScope,
        fragmentStore,
        producerRegistry,
        allowInPlaceReplay,
        allowMoveEphemeralTrayTail,
        ragMode: effectiveRagMode,
        stripEmptyRagHeaders: typeof stripEmptyRagHeaders === 'boolean'
          ? stripEmptyRagHeaders
          : (config.sessionSurface?.stripEmptyRagHeaders !== false),
      });
    },
    rollbackSessionSurface(reason = 'manual_rollback') {
      // §26 安全回退：提升全局代次、清空易失候选与碎片区，但严格保留权威 forgetStore 排除规则！
      activeEpoch += 1;
      fragmentStore.clearVolatile();
      ledger.clear();
      trackStore.clear();
      return {
        rolledBack: true,
        reason,
        epoch: activeEpoch,
        preservedForgetRulesCount: forgetStore.countTotal(),
      };
    },
    invalidateAll() {
      activeEpoch += 1;
      trackStore.clear();
      affinityController.clear();
      ledger.clear();
      fragmentStore.clearVolatile();
    },
    reset() {
      activeEpoch += 1;
      trackStore.clear();
      affinityController.clear();
      ledger.clear();
      fragmentStore.clearVolatile();
      telemetry.clear();
    },
    telemetry,
  };
}

let defaultEngineInstance = null;
function getDefaultEngine() {
  if (!defaultEngineInstance) {
    defaultEngineInstance = createEngine();
  }
  return defaultEngineInstance;
}

module.exports = {
  createEngine,
  getDefaultEngine,
  parseConfig,
  loadConfigFromFile,
  DEFAULT_CONFIG,
  HARD_CAPS,
  NOOP_TRACE,
  ContinuityTrace,
  BoundedTelemetry,
  TrackBaselineStore,
  normalizeUsage,
  mergeUsageSnapshot,
  computeUsageStats,
  snapshotRequest,
  compareSnapshots,
  anonymizeId,
  computePipelineRevision,
  buildContinuityReport,
  formatContinuityReport,
  ALLOWED_OUTCOMES,
  ALLOWED_PHASES,
  ProviderAffinityController,
  normalizeAffinityConfig,
  matchChannelCapability,
  derivePromptCacheKey,
  stripInjectedAffinityFields,
  CONTROLLED_PLAN_REASONS,
  preserveArrayMetadata,
  preserveReceipts,
  extractToolNames,
  inspectToolCallPairs,
  isValidToolTransactionBoundary,
  inspectMediaAndCache,
  hasRoleHierarchyViolation,
  planOutboundRequest,
  RAG_DELTA_TAG,
  RAG_DELTA_END_TAG,
  parseRagBlock,
  isErrorBody,
  ragScopeMatches,
  extractRagEntries,
  computeRagBlockDelta,
  planRagBlockProjection,
  applyRagDeltaMessages,
  LEDGER_STATES,
  computeSessionScope,
  computeTrackScope,
  computeToolSetHash,
  computeVerifiedAncestorMessageCount,
  sanitizeBindingSummary,
  CrossTurnLedger,
  SEGMENT_KINDS,
  SEGMENT_LIFETIMES,
  SEGMENT_DELIVERIES,
  AUTHORITY_RANK,
  isValidUtf16Range,
  computeScopeHash,
  createSegmentRegistry,
  extractTrustedSegments,
  REPRESENTATIONS,
  DEFAULT_MAX_PRESENCE_ENTRIES,
  normalizePresenceMap,
  reconcileWindowPresence,
  decideMemoryActions,
  stabilizeCrossTurnMemory,
  CCE_PROTOCOL_VERSION,
  PROTOCOL_LIMITS,
  KNOWN_CAPABILITIES,
  ALLOWED_TOOL_REPRESENTATIONS,
  parseClientEnvelope,
  verifyAnchorCoverage,
  generateCandidateRef,
  buildCandidateReceipt,
  stripCceControlFields,
  classifyToolRepresentation,
  verifyToolRepresentationFidelity,
  computeAnchorSequenceDigest,
  DEFAULT_STORE_LIMITS,
  ScopedForgetStore,
  ControlledFragmentStore,
  ProducerRegistry,
  createDefaultProducerRegistry,
  planRagProducer,
  planProjectForgeProducer,
  planTavernReminderProducer,
  registerStaticTrayProducer,
  VISIBILITY_VALUES,
  ELIGIBILITY_VALUES,
  planCoalescedReclaim,
  applyReclaimPlan,
  TaskCostLedger,
  CCE_RAG_SLOT_START,
  CCE_RAG_SLOT_END,
  RAG_SURFACE_MODES,
  SURFACE_LEAF_SOURCE_KIND,
  deterministicContentDigest,
  computeRagScopeKey,
  isHostTrayMessage,
  stripLeadingSystemNoticeFromContent,
  mapMessagesToClientAnchors,
  parseTrustedRagBlocksInText,
  stripRangesFromText,
  formatRagSlotContent,
  formatRagSlotMessage,
  formatEpochLeafMessage,
  buildTailEphemeralLeafMessages,
  projectSessionSurfaceRag,
  normalizeRagModeOverrides,
  resolveSessionSurfaceRagMode,
};
