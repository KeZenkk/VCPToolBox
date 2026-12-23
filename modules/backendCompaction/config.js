'use strict';

/**
 * VCP Pure-Backend Compaction · config.js
 *
 * Independent hot-reloaded configuration for the pure-backend text-phase
 * recursive compaction engine.
 * Default location: <VCPToolBox>/config/backendCompaction.config.json
 */

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '../..');

const VALID_MODES = Object.freeze(['off', 'observe', 'request', 'on']);
const VALID_MODE_SET = new Set(VALID_MODES);

const DEFAULT_BACKEND_COMPACTION_CONFIG = Object.freeze({
    schemaVersion: 2,
    enabled: true,
    mode: 'on',
    archiveDir: '',
    models: Object.freeze({
        primary: '',
        fallback: '',
        sidecar: '',
        apiUrl: '',
        apiKey: '',
        timeoutMs: 45000,
    }),
    thresholds: Object.freeze({
        autoCompactRatio: 0.85,
        maxContextWindowTokens: 0,
        hostedFcAutoCapTokens: 350000,
        minT1BellyTokens: 3000,
        minLoopT1Tokens: 6000,
        minFlowlockCompactTokens: 1200,
        keepRecentUnits: 4,
        recentTailMaxTokens: 40000,
        gainMinSavedTokens: 1500,
        gainMinRatio: 0.15,
        maxBlockChars: 0,
    }),
    recursive: Object.freeze({
        fanIn: 4,
        maxDepth: 4,
        onlyOverWatermark: true,
        llmMode: 'auto',
        asyncLlmInToolLoop: true,
        highDeficitThresholdTokens: 4000,
        minCardSavedFloor: 500,
        minDeficitShareRatio: 0.03,
    }),
    elastic: Object.freeze({
        enabled: true,
        headroomRatio: 0.15,
        minReleaseRatio: 0.12,
        minElasticSpanTokens: 12000,
        maxOvershootRatio: 1.5,
        minRemainderTokens: 1500,
    }),
    toolLoop: Object.freeze({
        enabled: true,
        foldOnTodoDone: true,
        foldOnBudgetOver: true,
        asyncSidecar: true,
    }),
    cacheGate: Object.freeze({
        enabled: true,
        maxDeferRatio: 0.90,
        minCacheHitRatio: 0.60,
        expectedRemainingHops: 4,
        fullPrefixInvalidationOnRewrite: false,
        adaptivePrefixProbe: true,
        adaptiveSlashThresholdRatio: 0.50,
        adaptiveMinHotCachedTokens: 20000,
        adaptiveMinExpectedRetainedTokens: 15000,
        adaptiveBlacklistTtlMs: 7 * 24 * 60 * 60 * 1000,
    }),
    circuitBreaker: Object.freeze({
        failureThreshold: 3,
        cooldownMs: 300000,
    }),
    storage: Object.freeze({
        maxSpans: 2000,
    }),
    telemetry: Object.freeze({
        enabled: true,
        dir: '',
        retentionDays: 7,
    }),
    asyncPrefetch: Object.freeze({
        enabled: true,
        triggerRatio: 0.70,
        waitRatio: 0.90,
        maxOutputTokens: 8192,
        timeoutMs: 180000,
        maxPerReply: 2,
        strictBoundaryDeclaration: true,
        isolateOnAmbiguousBoundary: true,
    }),
    prompts: Object.freeze({
        sidecarSystem: '',
        t2System: '',
        generalSystem: '',
        extraConstraints: '',
    }),
});

function defaultConfigPath(repoRoot = REPO_ROOT) {
    return path.join(repoRoot, 'config', 'backendCompaction.config.json');
}

function defaultArchiveDir(repoRoot = REPO_ROOT) {
    return path.join(repoRoot, 'data', 'backend-compaction');
}

function defaultTelemetryDir(archiveDir = defaultArchiveDir(REPO_ROOT)) {
    return path.join(archiveDir, 'telemetry');
}

function normalizeMode(value) {
    if (typeof value !== 'string') return '';
    const lowered = value.trim().toLowerCase();
    return VALID_MODE_SET.has(lowered) ? lowered : '';
}

function cleanString(value, fallback = '') {
    return typeof value === 'string' ? value.trim() : fallback;
}

function cleanPrompt(value, maxLen = 8000) {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (!trimmed) return '';
    return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function clampNumber(value, fallback, min, max, integer = false) {
    const parsed = typeof value === 'number'
        ? value
        : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
    if (!Number.isFinite(parsed)) return fallback;
    const clamped = Math.min(max, Math.max(min, parsed));
    return integer ? Math.floor(clamped) : clamped;
}

function resolveBackendCompactionConfig(raw = null, options = {}) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const m = src.models && typeof src.models === 'object' && !Array.isArray(src.models) ? src.models : {};
    const t = src.thresholds && typeof src.thresholds === 'object' && !Array.isArray(src.thresholds) ? src.thresholds : {};
    const r = src.recursive && typeof src.recursive === 'object' && !Array.isArray(src.recursive) ? src.recursive : {};
    const el = src.elastic && typeof src.elastic === 'object' && !Array.isArray(src.elastic) ? src.elastic : {};
    const tl = src.toolLoop && typeof src.toolLoop === 'object' && !Array.isArray(src.toolLoop) ? src.toolLoop : {};
    const cg = src.cacheGate && typeof src.cacheGate === 'object' && !Array.isArray(src.cacheGate) ? src.cacheGate : {};
    const cb = src.circuitBreaker && typeof src.circuitBreaker === 'object' && !Array.isArray(src.circuitBreaker) ? src.circuitBreaker : {};
    const st = src.storage && typeof src.storage === 'object' && !Array.isArray(src.storage) ? src.storage : {};
    const tel = src.telemetry && typeof src.telemetry === 'object' && !Array.isArray(src.telemetry) ? src.telemetry : {};
    const ap = src.asyncPrefetch && typeof src.asyncPrefetch === 'object' && !Array.isArray(src.asyncPrefetch) ? src.asyncPrefetch : {};
    const p = src.prompts && typeof src.prompts === 'object' && !Array.isArray(src.prompts) ? src.prompts : {};
    const repoRoot = options.repoRoot || REPO_ROOT;

    const envMode = normalizeMode(process.env.VCP_BACKEND_COMPACTION_MODE);
    const envEnabledRaw = process.env.VCP_BACKEND_COMPACTION_ENABLED;
    const srcMode = normalizeMode(src.mode);
    let mode = DEFAULT_BACKEND_COMPACTION_CONFIG.mode;
    if (src.enabled === false) {
        mode = 'off';
    } else if (srcMode) {
        mode = srcMode;
    } else if (src.enabled === true) {
        mode = 'on';
    }
    if (typeof envEnabledRaw === 'string' && envEnabledRaw.trim() !== '') {
        const envEnabled = !['0', 'false', 'off', 'no'].includes(envEnabledRaw.trim().toLowerCase());
        if (!envEnabled) {
            mode = 'off';
        } else if (mode === 'off') {
            mode = 'on';
        }
    }
    if (envMode) {
        mode = envMode;
    }
    const enabled = mode !== 'off';

    const rawArchiveDir = cleanString(src.archiveDir) || cleanString(process.env.BACKEND_COMPACTION_ARCHIVE_DIR);
    const resolvedArchiveDir = rawArchiveDir
        ? (path.isAbsolute(rawArchiveDir) ? rawArchiveDir : path.resolve(repoRoot, rawArchiveDir))
        : defaultArchiveDir(repoRoot);

    const rawTelemetryDir = cleanString(tel.dir) || cleanString(process.env.VCP_BACKEND_COMPACTION_TELEMETRY_DIR);
    const resolvedTelemetryDir = rawTelemetryDir
        ? (path.isAbsolute(rawTelemetryDir) ? rawTelemetryDir : path.resolve(repoRoot, rawTelemetryDir))
        : defaultTelemetryDir(resolvedArchiveDir);

    const triggerRatio = clampNumber(ap.triggerRatio, DEFAULT_BACKEND_COMPACTION_CONFIG.asyncPrefetch.triggerRatio, 0.30, 0.95, false);
    const rawWaitRatio = clampNumber(ap.waitRatio, DEFAULT_BACKEND_COMPACTION_CONFIG.asyncPrefetch.waitRatio, 0.40, 0.99, false);
    const waitRatio = Math.min(0.99, Math.max(triggerRatio, rawWaitRatio));

    return {
        schemaVersion: 2,
        enabled,
        mode,
        archiveDir: resolvedArchiveDir,
        models: {
            primary: cleanString(m.primary) || cleanString(process.env.VCP_BACKEND_COMPACTION_MODEL),
            fallback: cleanString(m.fallback) || cleanString(process.env.VCP_BACKEND_COMPACTION_FALLBACK_MODEL),
            sidecar: cleanString(m.sidecar) || cleanString(process.env.VCP_BACKEND_COMPACTION_SIDECAR_MODEL),
            apiUrl: cleanString(m.apiUrl),
            apiKey: cleanString(m.apiKey),
            timeoutMs: clampNumber(m.timeoutMs, DEFAULT_BACKEND_COMPACTION_CONFIG.models.timeoutMs, 3000, 300000, true),
        },
        thresholds: {
            autoCompactRatio: clampNumber(t.autoCompactRatio, DEFAULT_BACKEND_COMPACTION_CONFIG.thresholds.autoCompactRatio, 0.2, 0.98, false),
            maxContextWindowTokens: clampNumber(t.maxContextWindowTokens, DEFAULT_BACKEND_COMPACTION_CONFIG.thresholds.maxContextWindowTokens, 0, 4000000, true),
            hostedFcAutoCapTokens: clampNumber(t.hostedFcAutoCapTokens, DEFAULT_BACKEND_COMPACTION_CONFIG.thresholds.hostedFcAutoCapTokens, 8000, 2000000, true),
            minT1BellyTokens: clampNumber(t.minT1BellyTokens, DEFAULT_BACKEND_COMPACTION_CONFIG.thresholds.minT1BellyTokens, 50, 200000, true),
            minLoopT1Tokens: clampNumber(t.minLoopT1Tokens, DEFAULT_BACKEND_COMPACTION_CONFIG.thresholds.minLoopT1Tokens, 100, 200000, true),
            minFlowlockCompactTokens: clampNumber(t.minFlowlockCompactTokens, DEFAULT_BACKEND_COMPACTION_CONFIG.thresholds.minFlowlockCompactTokens, 50, 200000, true),
            keepRecentUnits: clampNumber(t.keepRecentUnits, DEFAULT_BACKEND_COMPACTION_CONFIG.thresholds.keepRecentUnits, 1, 20, true),
            recentTailMaxTokens: clampNumber(t.recentTailMaxTokens, DEFAULT_BACKEND_COMPACTION_CONFIG.thresholds.recentTailMaxTokens, 512, 200000, true),
            gainMinSavedTokens: clampNumber(t.gainMinSavedTokens, DEFAULT_BACKEND_COMPACTION_CONFIG.thresholds.gainMinSavedTokens, 0, 200000, true),
            gainMinRatio: clampNumber(t.gainMinRatio, DEFAULT_BACKEND_COMPACTION_CONFIG.thresholds.gainMinRatio, 0, 0.9, false),
            maxBlockChars: (t.maxBlockChars === 0 || t.maxBlockChars === '0')
                ? 0
                : (t.maxBlockChars === undefined || t.maxBlockChars === null || t.maxBlockChars === ''
                    ? DEFAULT_BACKEND_COMPACTION_CONFIG.thresholds.maxBlockChars
                    : clampNumber(t.maxBlockChars, DEFAULT_BACKEND_COMPACTION_CONFIG.thresholds.maxBlockChars, 2000, 500000, true)),
        },
        recursive: {
            fanIn: clampNumber(r.fanIn, DEFAULT_BACKEND_COMPACTION_CONFIG.recursive.fanIn, 2, 16, true),
            maxDepth: clampNumber(r.maxDepth, DEFAULT_BACKEND_COMPACTION_CONFIG.recursive.maxDepth, 1, 8, true),
            onlyOverWatermark: typeof r.onlyOverWatermark === 'boolean'
                ? r.onlyOverWatermark
                : DEFAULT_BACKEND_COMPACTION_CONFIG.recursive.onlyOverWatermark,
            llmMode: ['auto', 'always', 'off'].includes(String(r.llmMode || '').trim().toLowerCase())
                ? String(r.llmMode).trim().toLowerCase()
                : DEFAULT_BACKEND_COMPACTION_CONFIG.recursive.llmMode,
            asyncLlmInToolLoop: typeof r.asyncLlmInToolLoop === 'boolean'
                ? r.asyncLlmInToolLoop
                : DEFAULT_BACKEND_COMPACTION_CONFIG.recursive.asyncLlmInToolLoop,
            highDeficitThresholdTokens: clampNumber(r.highDeficitThresholdTokens, DEFAULT_BACKEND_COMPACTION_CONFIG.recursive.highDeficitThresholdTokens, 0, 500000, true),
            minCardSavedFloor: clampNumber(r.minCardSavedFloor, DEFAULT_BACKEND_COMPACTION_CONFIG.recursive.minCardSavedFloor, 0, 50000, true),
            minDeficitShareRatio: clampNumber(r.minDeficitShareRatio, DEFAULT_BACKEND_COMPACTION_CONFIG.recursive.minDeficitShareRatio, 0, 0.5, false),
        },
        elastic: {
            enabled: typeof el.enabled === 'boolean' ? el.enabled : DEFAULT_BACKEND_COMPACTION_CONFIG.elastic.enabled,
            headroomRatio: clampNumber(el.headroomRatio, DEFAULT_BACKEND_COMPACTION_CONFIG.elastic.headroomRatio, 0.02, 0.5, false),
            minReleaseRatio: clampNumber(el.minReleaseRatio, DEFAULT_BACKEND_COMPACTION_CONFIG.elastic.minReleaseRatio, 0.02, 0.5, false),
            minElasticSpanTokens: clampNumber(el.minElasticSpanTokens, DEFAULT_BACKEND_COMPACTION_CONFIG.elastic.minElasticSpanTokens, 200, 500000, true),
            maxOvershootRatio: clampNumber(el.maxOvershootRatio, DEFAULT_BACKEND_COMPACTION_CONFIG.elastic.maxOvershootRatio, 1.0, 4.0, false),
            minRemainderTokens: clampNumber(el.minRemainderTokens, DEFAULT_BACKEND_COMPACTION_CONFIG.elastic.minRemainderTokens, 0, 100000, true),
        },
        toolLoop: {
            enabled: typeof tl.enabled === 'boolean' ? tl.enabled : DEFAULT_BACKEND_COMPACTION_CONFIG.toolLoop.enabled,
            foldOnTodoDone: typeof tl.foldOnTodoDone === 'boolean' ? tl.foldOnTodoDone : DEFAULT_BACKEND_COMPACTION_CONFIG.toolLoop.foldOnTodoDone,
            foldOnBudgetOver: typeof tl.foldOnBudgetOver === 'boolean' ? tl.foldOnBudgetOver : DEFAULT_BACKEND_COMPACTION_CONFIG.toolLoop.foldOnBudgetOver,
            asyncSidecar: typeof tl.asyncSidecar === 'boolean' ? tl.asyncSidecar : DEFAULT_BACKEND_COMPACTION_CONFIG.toolLoop.asyncSidecar,
        },
        cacheGate: {
            enabled: typeof cg.enabled === 'boolean' ? cg.enabled : DEFAULT_BACKEND_COMPACTION_CONFIG.cacheGate.enabled,
            maxDeferRatio: clampNumber(cg.maxDeferRatio, DEFAULT_BACKEND_COMPACTION_CONFIG.cacheGate.maxDeferRatio, 0.2, 0.95, false),
            minCacheHitRatio: clampNumber(cg.minCacheHitRatio, DEFAULT_BACKEND_COMPACTION_CONFIG.cacheGate.minCacheHitRatio, 0.1, 0.99, false),
            expectedRemainingHops: clampNumber(cg.expectedRemainingHops, DEFAULT_BACKEND_COMPACTION_CONFIG.cacheGate.expectedRemainingHops, 1, 20, true),
            fullPrefixInvalidationOnRewrite: typeof cg.fullPrefixInvalidationOnRewrite === 'boolean'
                ? cg.fullPrefixInvalidationOnRewrite
                : DEFAULT_BACKEND_COMPACTION_CONFIG.cacheGate.fullPrefixInvalidationOnRewrite,
            adaptivePrefixProbe: typeof cg.adaptivePrefixProbe === 'boolean'
                ? cg.adaptivePrefixProbe
                : DEFAULT_BACKEND_COMPACTION_CONFIG.cacheGate.adaptivePrefixProbe,
            adaptiveSlashThresholdRatio: clampNumber(
                cg.adaptiveSlashThresholdRatio,
                DEFAULT_BACKEND_COMPACTION_CONFIG.cacheGate.adaptiveSlashThresholdRatio,
                0.05,
                0.90,
                false,
            ),
            adaptiveMinHotCachedTokens: clampNumber(
                cg.adaptiveMinHotCachedTokens,
                DEFAULT_BACKEND_COMPACTION_CONFIG.cacheGate.adaptiveMinHotCachedTokens,
                1000,
                1000000,
                true,
            ),
            adaptiveMinExpectedRetainedTokens: clampNumber(
                cg.adaptiveMinExpectedRetainedTokens,
                DEFAULT_BACKEND_COMPACTION_CONFIG.cacheGate.adaptiveMinExpectedRetainedTokens,
                1000,
                1000000,
                true,
            ),
            adaptiveBlacklistTtlMs: clampNumber(
                cg.adaptiveBlacklistTtlMs,
                DEFAULT_BACKEND_COMPACTION_CONFIG.cacheGate.adaptiveBlacklistTtlMs,
                60 * 1000,
                90 * 24 * 60 * 60 * 1000,
                true,
            ),
        },
        circuitBreaker: {
            failureThreshold: clampNumber(cb.failureThreshold, DEFAULT_BACKEND_COMPACTION_CONFIG.circuitBreaker.failureThreshold, 1, 20, true),
            cooldownMs: clampNumber(cb.cooldownMs, DEFAULT_BACKEND_COMPACTION_CONFIG.circuitBreaker.cooldownMs, 5000, 3600000, true),
        },
        storage: {
            maxSpans: clampNumber(st.maxSpans, DEFAULT_BACKEND_COMPACTION_CONFIG.storage.maxSpans, 50, 50000, true),
        },
        telemetry: {
            enabled: typeof tel.enabled === 'boolean' ? tel.enabled : DEFAULT_BACKEND_COMPACTION_CONFIG.telemetry.enabled,
            dir: resolvedTelemetryDir,
            retentionDays: clampNumber(tel.retentionDays, DEFAULT_BACKEND_COMPACTION_CONFIG.telemetry.retentionDays, 1, 365, true),
        },
        asyncPrefetch: {
            enabled: typeof ap.enabled === 'boolean' ? ap.enabled : DEFAULT_BACKEND_COMPACTION_CONFIG.asyncPrefetch.enabled,
            triggerRatio,
            waitRatio,
            maxOutputTokens: clampNumber(ap.maxOutputTokens, DEFAULT_BACKEND_COMPACTION_CONFIG.asyncPrefetch.maxOutputTokens, 512, 32768, true),
            timeoutMs: clampNumber(ap.timeoutMs, DEFAULT_BACKEND_COMPACTION_CONFIG.asyncPrefetch.timeoutMs, 5000, 600000, true),
            maxPerReply: clampNumber(ap.maxPerReply, DEFAULT_BACKEND_COMPACTION_CONFIG.asyncPrefetch.maxPerReply, 1, 10, true),
            strictBoundaryDeclaration: typeof ap.strictBoundaryDeclaration === 'boolean'
                ? ap.strictBoundaryDeclaration
                : DEFAULT_BACKEND_COMPACTION_CONFIG.asyncPrefetch.strictBoundaryDeclaration,
            isolateOnAmbiguousBoundary: typeof ap.isolateOnAmbiguousBoundary === 'boolean'
                ? ap.isolateOnAmbiguousBoundary
                : DEFAULT_BACKEND_COMPACTION_CONFIG.asyncPrefetch.isolateOnAmbiguousBoundary,
        },
        prompts: {
            sidecarSystem: cleanPrompt(p.sidecarSystem),
            t2System: cleanPrompt(p.t2System),
            generalSystem: cleanPrompt(p.generalSystem),
            extraConstraints: cleanPrompt(p.extraConstraints, 4000),
        },
    };
}

const configCache = new Map();

function seedDefaultConfigFile(filePath) {
    try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const payload = JSON.stringify({
            schemaVersion: DEFAULT_BACKEND_COMPACTION_CONFIG.schemaVersion,
            enabled: DEFAULT_BACKEND_COMPACTION_CONFIG.enabled,
            mode: DEFAULT_BACKEND_COMPACTION_CONFIG.mode,
            archiveDir: '',
            models: { ...DEFAULT_BACKEND_COMPACTION_CONFIG.models },
            thresholds: { ...DEFAULT_BACKEND_COMPACTION_CONFIG.thresholds },
            recursive: { ...DEFAULT_BACKEND_COMPACTION_CONFIG.recursive },
            elastic: { ...DEFAULT_BACKEND_COMPACTION_CONFIG.elastic },
            toolLoop: { ...DEFAULT_BACKEND_COMPACTION_CONFIG.toolLoop },
            cacheGate: { ...DEFAULT_BACKEND_COMPACTION_CONFIG.cacheGate },
            circuitBreaker: { ...DEFAULT_BACKEND_COMPACTION_CONFIG.circuitBreaker },
            storage: { ...DEFAULT_BACKEND_COMPACTION_CONFIG.storage },
            telemetry: { ...DEFAULT_BACKEND_COMPACTION_CONFIG.telemetry },
            asyncPrefetch: { ...DEFAULT_BACKEND_COMPACTION_CONFIG.asyncPrefetch },
            prompts: { ...DEFAULT_BACKEND_COMPACTION_CONFIG.prompts },
        }, null, 2) + '\n';
        fs.writeFileSync(filePath, payload, { encoding: 'utf8', flag: 'wx' });
    } catch {
        // Ignore race or read-only directory errors; runtime still falls back safely.
    }
}

function loadBackendCompactionConfig(options = {}) {
    const repoRoot = options.repoRoot || REPO_ROOT;
    const filePath = options.configPath || defaultConfigPath(repoRoot);
    const seedIfMissing = options.seedIfMissing !== false;

    let stat = null;
    try {
        stat = fs.statSync(filePath);
    } catch {
        if (seedIfMissing) {
            seedDefaultConfigFile(filePath);
            try { stat = fs.statSync(filePath); } catch { stat = null; }
        }
    }

    const mtimeMs = stat ? stat.mtimeMs : -1;
    const cached = configCache.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs && !options.override) {
        return cached.config;
    }

    let parsed = null;
    if (stat) {
        try {
            const rawText = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
            if (rawText.trim()) parsed = JSON.parse(rawText);
        } catch (error) {
            parsed = null;
            console.warn(`[BackendCompaction] 配置文件 JSON 解析失败，已回退默认配置 (${filePath}): ${error?.message || error}`);
        }
    }

    const ov = options.override && typeof options.override === 'object' ? options.override : null;
    const mergedRaw = ov
        ? {
            ...(parsed || {}),
            ...ov,
            ...(ov.enabled === false && ov.mode === undefined ? { mode: 'off' } : {}),
            ...(ov.enabled === true && ov.mode === undefined && parsed?.mode === 'off' ? { mode: 'on' } : {}),
            ...(ov.mode !== undefined && ov.enabled === undefined ? { enabled: normalizeMode(ov.mode) !== 'off' } : {}),
            models: { ...(parsed?.models || {}), ...(ov.models || {}) },
            thresholds: { ...(parsed?.thresholds || {}), ...(ov.thresholds || {}) },
            recursive: { ...(parsed?.recursive || {}), ...(ov.recursive || {}) },
            toolLoop: { ...(parsed?.toolLoop || {}), ...(ov.toolLoop || {}) },
            cacheGate: { ...(parsed?.cacheGate || {}), ...(ov.cacheGate || {}) },
            circuitBreaker: { ...(parsed?.circuitBreaker || {}), ...(ov.circuitBreaker || {}) },
            storage: { ...(parsed?.storage || {}), ...(ov.storage || {}) },
            telemetry: { ...(parsed?.telemetry || {}), ...(ov.telemetry || {}) },
            asyncPrefetch: { ...(parsed?.asyncPrefetch || {}), ...(ov.asyncPrefetch || {}) },
            prompts: { ...(parsed?.prompts || {}), ...(ov.prompts || {}) },
        }
        : parsed;

    const resolved = resolveBackendCompactionConfig(mergedRaw, { repoRoot });
    if (!options.override) {
        configCache.set(filePath, { mtimeMs, config: resolved });
    }
    return resolved;
}

function clearConfigCache() {
    configCache.clear();
}

function resolveCompactionBudget({ limit, hasNativeFc = false, config = null } = {}) {
    const cfg = config || resolveBackendCompactionConfig();
    const t = cfg.thresholds;
    const callerLimit = Number.isFinite(Number(limit)) && Number(limit) > 0
        ? Math.floor(Number(limit))
        : 1_000_000;
    const effectiveLimit = t.maxContextWindowTokens > 0
        ? Math.min(callerLimit, t.maxContextWindowTokens)
        : callerLimit;
    const baseAutoTokens = Math.floor(effectiveLimit * t.autoCompactRatio);
    const autoCompactTokens = hasNativeFc
        ? Math.min(baseAutoTokens, t.hostedFcAutoCapTokens)
        : baseAutoTokens;
    // Scale recentTailMaxTokens with small windows so small models never starve with empty-range.
    const scaledRecentTailMaxTokens = Math.min(
        t.recentTailMaxTokens,
        Math.max(512, Math.floor(effectiveLimit * 0.1))
    );
    const ap = cfg.asyncPrefetch || DEFAULT_BACKEND_COMPACTION_CONFIG.asyncPrefetch;
    const effectiveAutoBase = hasNativeFc
        ? Math.min(effectiveLimit, Math.floor(autoCompactTokens / Math.max(0.2, t.autoCompactRatio)))
        : effectiveLimit;
    const prefetchTriggerTokens = Math.max(1, Math.floor(effectiveAutoBase * ap.triggerRatio));
    const prefetchWaitTokens = Math.max(prefetchTriggerTokens, Math.floor(effectiveAutoBase * ap.waitRatio));
    return {
        limit: effectiveLimit,
        baseAutoTokens,
        autoCompactTokens,
        emergencyTokens: Math.floor(effectiveLimit * 0.9),
        prefetchTriggerTokens,
        prefetchWaitTokens,
        minT1BellyTokens: t.minT1BellyTokens,
        minLoopT1Tokens: t.minLoopT1Tokens,
        minFlowlockCompactTokens: t.minFlowlockCompactTokens,
        keepRecentUnits: t.keepRecentUnits,
        recentTailMaxTokens: scaledRecentTailMaxTokens,
        gainMinSavedTokens: t.gainMinSavedTokens,
        gainMinRatio: t.gainMinRatio,
        maxBlockChars: t.maxBlockChars,
    };
}

module.exports = {
    VALID_MODES,
    DEFAULT_BACKEND_COMPACTION_CONFIG,
    defaultConfigPath,
    defaultArchiveDir,
    defaultTelemetryDir,
    normalizeMode,
    resolveBackendCompactionConfig,
    loadBackendCompactionConfig,
    clearConfigCache,
    resolveCompactionBudget,
};
