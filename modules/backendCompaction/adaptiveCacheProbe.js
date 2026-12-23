'use strict';

/**
 * VCP Pure-Backend Compaction · adaptiveCacheProbe.js
 *
 * Self-learning KV Prefix Cache probe driven by realized `compaction_settlement`
 * receipts. Whenever a low-watermark T1 Todo tail-cut causes an upstream channel
 * or model to slash its retained KV cache (e.g. Stravia / pooled proxies whose
 * rewrite invalidates the whole prefix down to the ~5K system prompt or 0),
 * the model is immediately persisted into the adaptive blacklist so future
 * low-watermark T1 micro-cuts are deferred until approaching the T2 watermark.
 *
 * Cold-start bootstrap: on first initialization when `adaptive-cache-probe.json`
 * does not exist yet, scans recent `telemetry/compaction-*.jsonl` files within
 * the configured TTL window so known full-prefix-invalidation models are
 * protected immediately on restart without paying another cache-miss tuition.
 */

const fs = require('node:fs');
const path = require('node:path');

const PROBE_SCHEMA_VERSION = 1;
const PROBE_FILENAME = 'adaptive-cache-probe.json';
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_SLASH_THRESHOLD_RATIO = 0.50;
const DEFAULT_MIN_HOT_CACHED_TOKENS = 20000;
const DEFAULT_MIN_EXPECTED_RETAINED_TOKENS = 15000;
const DEFAULT_MIN_CACHE_HIT_RATIO = 0.60;
const TAIL_CUT_TRIGGERS = new Set(['tool-loop-todo-done', 'todo-done']);
const IGNORED_TEST_MODELS = new Set(['test', 'test-model', 'unknown']);

function normalizeModelKey(name) {
    if (typeof name !== 'string') return '';
    const trimmed = name.trim().toLowerCase();
    if (!trimmed || IGNORED_TEST_MODELS.has(trimmed)) return '';
    return trimmed;
}

function toFiniteNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function clampPositive(value, fallback, min, max) {
    const n = toFiniteNumber(value);
    if (n === null) return fallback;
    return Math.min(max, Math.max(min, n));
}

/**
 * Pure verdict for a single `compaction_settlement` receipt.
 *
 * Returns `{ eligible, slashed, expectedRetained, retainedRatio, hitBefore, hitAfter, reason }`.
 */
function evaluateTailCutSettlement(settlement, options = {}) {
    if (!settlement || typeof settlement !== 'object') {
        return { eligible: false, slashed: false, reason: 'invalid-settlement' };
    }
    const trigger = typeof settlement.trigger === 'string' ? settlement.trigger.trim().toLowerCase() : '';
    if (!TAIL_CUT_TRIGGERS.has(trigger)) {
        return { eligible: false, slashed: false, reason: 'non-tail-cut-trigger' };
    }

    const beforeP = toFiniteNumber(settlement.beforePromptTokens);
    const afterP = toFiniteNumber(settlement.afterPromptTokens);
    const beforeC = toFiniteNumber(settlement.beforeCachedTokens);
    const afterC = toFiniteNumber(settlement.afterCachedTokens);
    if (beforeP === null || beforeP <= 0 || afterP === null || afterP <= 0 || beforeC === null || afterC === null) {
        return { eligible: false, slashed: false, reason: 'incomplete-usage-baseline' };
    }

    const minHotCached = clampPositive(options.minHotCachedTokens, DEFAULT_MIN_HOT_CACHED_TOKENS, 1000, 1000000);
    const minCacheHitRatio = clampPositive(options.minCacheHitRatio, DEFAULT_MIN_CACHE_HIT_RATIO, 0.1, 0.99);
    const minExpectedRetained = clampPositive(options.minExpectedRetainedTokens, DEFAULT_MIN_EXPECTED_RETAINED_TOKENS, 1000, 1000000);
    const slashThreshold = clampPositive(options.slashThresholdRatio, DEFAULT_SLASH_THRESHOLD_RATIO, 0.05, 0.90);

    const hitBefore = beforeC / beforeP;
    const hitAfter = afterC / afterP;
    if (beforeC < minHotCached || hitBefore < minCacheHitRatio) {
        return {
            eligible: false,
            slashed: false,
            hitBefore: Number(hitBefore.toFixed(4)),
            hitAfter: Number(hitAfter.toFixed(4)),
            reason: 'cold-baseline',
        };
    }

    // A standard prefix-preserving channel retains at least (beforeC - removedPromptTokens).
    const promptDelta = Math.max(0, beforeP - afterP);
    const expectedRetained = Math.max(0, Math.round(beforeC - promptDelta));
    if (expectedRetained < minExpectedRetained) {
        return {
            eligible: false,
            slashed: false,
            expectedRetained,
            hitBefore: Number(hitBefore.toFixed(4)),
            hitAfter: Number(hitAfter.toFixed(4)),
            reason: 'insufficient-expected-retained',
        };
    }

    const retainedRatio = Math.max(0, afterC) / expectedRetained;
    const realizedNet = toFiniteNumber(settlement.realizedNetBenefitTokens);
    const netNegative = realizedNet === null ? true : realizedNet < 0;
    const slashed = retainedRatio < slashThreshold && netNegative;

    return {
        eligible: true,
        slashed,
        expectedRetained,
        retainedRatio: Number(retainedRatio.toFixed(4)),
        hitBefore: Number(hitBefore.toFixed(4)),
        hitAfter: Number(hitAfter.toFixed(4)),
        realizedNetBenefitTokens: realizedNet,
        reason: slashed ? 'tail-cut-cache-slashed' : (netNegative ? 'prefix-preserved' : 'net-positive'),
    };
}

function parseTimestampMs(value, fallbackMs) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
    if (typeof value === 'string' && value.trim()) {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return fallbackMs;
}

function createAdaptiveCacheProbeStore(options = {}) {
    const archiveDir = typeof options.archiveDir === 'string' ? options.archiveDir.trim() : '';
    const telemetryDir = typeof options.telemetryDir === 'string' && options.telemetryDir.trim()
        ? options.telemetryDir.trim()
        : (archiveDir ? path.join(archiveDir, 'telemetry') : '');
    const persist = options.persist !== false && Boolean(archiveDir);
    const filePath = persist ? path.join(archiveDir, PROBE_FILENAME) : '';
    const defaultTtlMs = clampPositive(options.ttlMs, DEFAULT_TTL_MS, 60 * 1000, 90 * 24 * 60 * 60 * 1000);
    const bootstrapFromTelemetry = options.bootstrapFromTelemetry !== false;
    const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();

    let initialized = false;
    let state = {
        schemaVersion: PROBE_SCHEMA_VERSION,
        bootstrappedAt: null,
        updatedAt: null,
        models: Object.create(null),
    };

    function writeStateAtomic() {
        if (!persist || !filePath) return false;
        try {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            const payload = JSON.stringify({
                schemaVersion: PROBE_SCHEMA_VERSION,
                bootstrappedAt: state.bootstrappedAt,
                updatedAt: state.updatedAt,
                models: state.models,
            }, null, 2) + '\n';
            const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
            fs.writeFileSync(tmpPath, payload, 'utf8');
            fs.renameSync(tmpPath, filePath);
            return true;
        } catch {
            return false;
        }
    }

    function applySlashRecord(modelNames, settlement, verdict, eventMs, ttlMs, source = 'live') {
        const keys = [];
        for (const raw of modelNames) {
            const key = normalizeModelKey(raw);
            if (key && !keys.includes(key)) keys.push(key);
        }
        if (keys.length === 0) return { keys: [], newlyBlacklisted: false, entry: null };

        let newlyBlacklisted = false;
        let lastEntry = null;
        for (const key of keys) {
            const prev = state.models[key];
            const prevAt = Number(prev?.blacklistedAt) || 0;
            if (!prev) newlyBlacklisted = true;
            const blacklistedAt = Math.max(prevAt, eventMs);
            const slashCount = (Number(prev?.slashCount) || 0) + 1;
            const entry = {
                model: key,
                blacklistedAt,
                expiresAt: blacklistedAt + ttlMs,
                slashCount,
                source: prev?.source === 'live' ? 'live' : source,
                lastEvidence: {
                    trigger: settlement.trigger || 'tool-loop-todo-done',
                    beforePromptTokens: toFiniteNumber(settlement.beforePromptTokens),
                    afterPromptTokens: toFiniteNumber(settlement.afterPromptTokens),
                    beforeCachedTokens: toFiniteNumber(settlement.beforeCachedTokens),
                    afterCachedTokens: toFiniteNumber(settlement.afterCachedTokens),
                    expectedRetainedTokens: verdict.expectedRetained,
                    retainedRatio: verdict.retainedRatio,
                    realizedNetBenefitTokens: verdict.realizedNetBenefitTokens,
                    settledAt: eventMs,
                },
            };
            state.models[key] = entry;
            lastEntry = entry;
        }
        state.updatedAt = nowFn();
        return { keys, newlyBlacklisted, entry: lastEntry };
    }

    function bootstrapFromRecentTelemetry(nowMs, evalOptions = {}) {
        if (!bootstrapFromTelemetry || !telemetryDir) return 0;
        let files = [];
        try {
            if (!fs.existsSync(telemetryDir)) return 0;
            files = fs.readdirSync(telemetryDir)
                .filter(name => /^compaction-\d{4}-\d{2}-\d{2}\.jsonl$/i.test(name))
                .sort();
        } catch {
            return 0;
        }
        const ttlMs = clampPositive(evalOptions.ttlMs, defaultTtlMs, 60 * 1000, 90 * 24 * 60 * 60 * 1000);
        const cutoffMs = nowMs - ttlMs;
        let importedCount = 0;

        for (const name of files) {
            const fullPath = path.join(telemetryDir, name);
            let content = '';
            try {
                content = fs.readFileSync(fullPath, 'utf8');
            } catch {
                continue;
            }
            if (!content.trim()) continue;
            const lines = content.split(/\r?\n/);
            for (const line of lines) {
                if (!line || !line.includes('"compaction_settlement"')) continue;
                let rec = null;
                try {
                    rec = JSON.parse(line);
                } catch {
                    continue;
                }
                if (!rec || rec.event !== 'compaction_settlement') continue;
                const eventMs = parseTimestampMs(rec.ts, 0);
                if (!eventMs || eventMs < cutoffMs || eventMs > nowMs + 60000) continue;
                const verdict = evaluateTailCutSettlement(rec, evalOptions);
                if (!verdict.slashed) continue;
                const applied = applySlashRecord([rec.actualModel, rec.model], rec, verdict, eventMs, ttlMs, 'telemetry-bootstrap');
                if (applied.keys.length > 0) importedCount += 1;
            }
        }
        return importedCount;
    }

    function ensureInitialized(evalOptions = {}) {
        if (initialized) return;
        initialized = true;
        const nowMs = nowFn();

        if (persist && filePath && fs.existsSync(filePath)) {
            try {
                const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
                const parsed = raw.trim() ? JSON.parse(raw) : null;
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    const loadedModels = parsed.models && typeof parsed.models === 'object' && !Array.isArray(parsed.models)
                        ? parsed.models
                        : {};
                    const cleanModels = Object.create(null);
                    for (const [k, v] of Object.entries(loadedModels)) {
                        const key = normalizeModelKey(k);
                        if (!key || !v || typeof v !== 'object') continue;
                        const blacklistedAt = toFiniteNumber(v.blacklistedAt);
                        if (blacklistedAt === null || blacklistedAt <= 0) continue;
                        cleanModels[key] = { ...v, model: key, blacklistedAt };
                    }
                    state = {
                        schemaVersion: PROBE_SCHEMA_VERSION,
                        bootstrappedAt: parsed.bootstrappedAt ?? null,
                        updatedAt: parsed.updatedAt ?? null,
                        models: cleanModels,
                    };
                    return;
                }
            } catch {
                // Corrupt file falls back cleanly to empty state without crashing requests.
            }
        }

        // First-time cold start: bootstrap from recent telemetry if available.
        const imported = bootstrapFromRecentTelemetry(nowMs, evalOptions);
        state.bootstrappedAt = nowMs;
        state.updatedAt = nowMs;
        if (imported > 0 || persist) {
            writeStateAtomic();
        }
    }

    function pruneExpired(nowMs, ttlMs) {
        let pruned = false;
        for (const [key, entry] of Object.entries(state.models)) {
            const blacklistedAt = Number(entry?.blacklistedAt) || 0;
            const effectiveExpiry = Math.min(
                Number(entry?.expiresAt) || (blacklistedAt + ttlMs),
                blacklistedAt + ttlMs,
            );
            if (!blacklistedAt || nowMs > effectiveExpiry) {
                delete state.models[key];
                pruned = true;
            }
        }
        if (pruned) {
            state.updatedAt = nowMs;
            writeStateAtomic();
        }
    }

    function resolveEvalOptions(cfg, overrides = {}) {
        const gate = cfg?.cacheGate || {};
        return {
            slashThresholdRatio: overrides.slashThresholdRatio ?? gate.adaptiveSlashThresholdRatio ?? DEFAULT_SLASH_THRESHOLD_RATIO,
            minHotCachedTokens: overrides.minHotCachedTokens ?? gate.adaptiveMinHotCachedTokens ?? DEFAULT_MIN_HOT_CACHED_TOKENS,
            minExpectedRetainedTokens: overrides.minExpectedRetainedTokens ?? gate.adaptiveMinExpectedRetainedTokens ?? DEFAULT_MIN_EXPECTED_RETAINED_TOKENS,
            minCacheHitRatio: overrides.minCacheHitRatio ?? gate.minCacheHitRatio ?? DEFAULT_MIN_CACHE_HIT_RATIO,
            ttlMs: overrides.ttlMs ?? gate.adaptiveBlacklistTtlMs ?? defaultTtlMs,
        };
    }

    function observeSettlement({ model, actualModel, settlement, cfg, nowMs = nowFn() } = {}) {
        const gate = cfg?.cacheGate || {};
        if (gate.enabled === false || gate.adaptivePrefixProbe === false) {
            return { blacklisted: false, newlyBlacklisted: false, keys: [], verdict: { eligible: false, slashed: false, reason: 'probe-disabled' } };
        }
        const evalOpts = resolveEvalOptions(cfg);
        ensureInitialized(evalOpts);
        const verdict = evaluateTailCutSettlement(settlement, evalOpts);
        if (!verdict.slashed) {
            return { blacklisted: false, newlyBlacklisted: false, keys: [], verdict };
        }
        const applied = applySlashRecord([actualModel, model], settlement, verdict, nowMs, evalOpts.ttlMs, 'live');
        if (applied.keys.length > 0) {
            writeStateAtomic();
        }
        return {
            blacklisted: applied.keys.length > 0,
            newlyBlacklisted: applied.newlyBlacklisted,
            keys: applied.keys,
            entry: applied.entry,
            verdict,
        };
    }

    function isBlacklisted(modelCandidates, options = {}) {
        const evalOpts = resolveEvalOptions(options.cfg, options);
        ensureInitialized(evalOpts);
        const nowMs = options.nowMs ?? nowFn();
        const ttlMs = clampPositive(evalOpts.ttlMs, defaultTtlMs, 60 * 1000, 90 * 24 * 60 * 60 * 1000);
        pruneExpired(nowMs, ttlMs);

        const list = Array.isArray(modelCandidates) ? modelCandidates : [modelCandidates];
        for (const raw of list) {
            const key = normalizeModelKey(raw);
            if (!key) continue;
            const entry = state.models[key];
            if (entry) {
                return { blacklisted: true, matchedKey: key, entry: { ...entry } };
            }
        }
        return { blacklisted: false, matchedKey: '', entry: null };
    }

    function getSnapshot(options = {}) {
        const evalOpts = resolveEvalOptions(options.cfg, options);
        ensureInitialized(evalOpts);
        const nowMs = options.nowMs ?? nowFn();
        const ttlMs = clampPositive(evalOpts.ttlMs, defaultTtlMs, 60 * 1000, 90 * 24 * 60 * 60 * 1000);
        pruneExpired(nowMs, ttlMs);
        return {
            schemaVersion: state.schemaVersion,
            filePath,
            bootstrappedAt: state.bootstrappedAt,
            updatedAt: state.updatedAt,
            models: Object.fromEntries(
                Object.entries(state.models).map(([k, v]) => [k, { ...v }]),
            ),
        };
    }

    function clearModel(modelName) {
        ensureInitialized();
        const key = normalizeModelKey(modelName);
        if (!key || !state.models[key]) return false;
        delete state.models[key];
        state.updatedAt = nowFn();
        writeStateAtomic();
        return true;
    }

    return {
        filePath,
        observeSettlement,
        isBlacklisted,
        getSnapshot,
        clearModel,
    };
}

module.exports = {
    PROBE_SCHEMA_VERSION,
    PROBE_FILENAME,
    DEFAULT_TTL_MS,
    DEFAULT_SLASH_THRESHOLD_RATIO,
    DEFAULT_MIN_HOT_CACHED_TOKENS,
    DEFAULT_MIN_EXPECTED_RETAINED_TOKENS,
    normalizeModelKey,
    evaluateTailCutSettlement,
    createAdaptiveCacheProbeStore,
};
