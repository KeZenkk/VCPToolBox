'use strict';

/**
 * VCP Pure-Backend Compaction · telemetry.js
 *
 * Privacy-first daily JSONL telemetry writer for compaction decisions,
 * shadow/live runs, usage calibration, and async prefix-cache prefetching.
 *
 * Hard invariants:
 *   1. NEVER persists raw message content, prompts, card bodies, or API keys.
 *   2. Daily file rotation (`compaction-YYYY-MM-DD.jsonl`) with async retention cleanup.
 *   3. Write/cleanup errors are throttled to console.warn and NEVER throw into main requests.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LOG_FILE_RE = /^compaction-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DEFAULT_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const WARN_THROTTLE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function pad2(n) {
    return String(n).padStart(2, '0');
}

function formatDateKey(tsMs) {
    const d = new Date(Number.isFinite(tsMs) ? tsMs : Date.now());
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function parseDateKeyUtcMs(dateKey) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
    if (!m) return NaN;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function hashIdentifier(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    return crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);
}

function sanitizeShortString(value, maxLen = 120) {
    if (typeof value !== 'string') return '';
    let clean = value
        .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
        .replace(/\b(?:sk|pk|rk|vcp)-[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED_KEY]')
        .replace(/([?&](?:api[_-]?key|token|key|secret|password|pw)=)[^&\s]+/gi, '$1[REDACTED]')
        .replace(/[\r\n\t]+/g, ' ')
        .trim();
    if (clean.length > maxLen) {
        clean = `${clean.slice(0, Math.max(0, maxLen - 1))}…`;
    }
    return clean;
}

function finiteNumberOrNull(value, decimals = null) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    if (typeof decimals === 'number' && decimals >= 0) {
        const factor = 10 ** decimals;
        return Math.round(n * factor) / factor;
    }
    return n;
}

function sanitizeSpanSummary(span) {
    if (!span || typeof span !== 'object') return null;
    const out = {};
    if (span.spanId) out.spanId = sanitizeShortString(String(span.spanId), 40);
    if (Number.isFinite(Number(span.level))) out.level = Math.floor(Number(span.level));
    if (span.mode) out.mode = sanitizeShortString(String(span.mode), 32);
    if (span.trigger) out.trigger = sanitizeShortString(String(span.trigger), 32);
    if (Number.isFinite(Number(span.beforeTokens))) out.beforeTokens = Math.floor(Number(span.beforeTokens));
    if (Number.isFinite(Number(span.afterTokens))) out.afterTokens = Math.floor(Number(span.afterTokens));
    if (typeof span.reused === 'boolean') out.reused = span.reused;
    return Object.keys(out).length > 0 ? out : null;
}

function sanitizePrefetchSummary(prefetch) {
    if (!prefetch || typeof prefetch !== 'object') return null;
    const out = {};
    if (prefetch.status) out.status = sanitizeShortString(String(prefetch.status), 32);
    if (prefetch.model) out.model = sanitizeShortString(String(prefetch.model), 96);
    if (typeof prefetch.adopted === 'boolean') out.adopted = prefetch.adopted;
    if (typeof prefetch.waited === 'boolean') out.waited = prefetch.waited;
    const promptTokens = finiteNumberOrNull(prefetch.promptTokens, 0);
    const cacheReadTokens = finiteNumberOrNull(prefetch.cacheReadTokens, 0);
    const completionTokens = finiteNumberOrNull(prefetch.completionTokens, 0);
    const cacheHitRate = finiteNumberOrNull(prefetch.cacheHitRate, 4);
    const durationMs = finiteNumberOrNull(prefetch.durationMs, 0);
    const attempts = finiteNumberOrNull(prefetch.attempts, 0);
    if (promptTokens !== null) out.promptTokens = promptTokens;
    if (cacheReadTokens !== null) out.cacheReadTokens = cacheReadTokens;
    if (completionTokens !== null) out.completionTokens = completionTokens;
    if (cacheHitRate !== null) out.cacheHitRate = cacheHitRate;
    if (durationMs !== null) out.durationMs = durationMs;
    if (attempts !== null) out.attempts = attempts;
    if (prefetch.errorCode) out.errorCode = sanitizeShortString(String(prefetch.errorCode), 64);
    if (prefetch.reason) out.reason = sanitizeShortString(String(prefetch.reason), 64);
    return Object.keys(out).length > 0 ? out : null;
}

/**
 * Strictly whitelist metadata fields so no message text, card body, prompt,
 * or credential can ever leak into JSONL telemetry logs.
 */
function sanitizeMissSummary(miss) {
    if (!miss || typeof miss !== 'object') return null;
    const out = {};
    const keys = ['recalls', 'rereads', 'deadends', 'sidecarGapHits', 'penaltyTokens'];
    for (const key of keys) {
        const val = finiteNumberOrNull(miss[key], 0);
        if (val !== null) out[key] = Math.max(0, val);
    }
    return Object.keys(out).length > 0 ? out : null;
}

function sanitizeTelemetryRecord(input = {}, nowMs = Date.now()) {
    const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const tsMs = Number.isFinite(Number(src.tsMs)) ? Number(src.tsMs) : nowMs;
    const record = {
        ts: typeof src.ts === 'string' && src.ts.trim() ? src.ts.trim() : new Date(tsMs).toISOString(),
        event: sanitizeShortString(String(src.event || 'decision'), 40) || 'decision',
    };

    const stringFields = [
        ['mode', 16],
        ['phase', 24],
        ['requestId', 80],
        ['scopeSalt', 32],
        ['model', 96],
        ['actualModel', 96],
        ['usageSource', 16],
        ['trigger', 40],
        ['reason', 64],
        ['errorCode', 64],
        ['signal', 32],
        ['foldKind', 32],
        ['spanId', 40],
        ['targetHash', 24],
        ['probeModel', 96],
        ['probeReason', 64],
    ];
    for (const [key, maxLen] of stringFields) {
        if (src[key] !== undefined && src[key] !== null && String(src[key]).trim() !== '') {
            record[key] = sanitizeShortString(String(src[key]), maxLen);
        }
    }

    if (src.sessionId) {
        record.sessionHash = hashIdentifier(src.sessionId);
    } else if (src.sessionHash) {
        record.sessionHash = sanitizeShortString(String(src.sessionHash), 24);
    }

    const intFields = [
        'limit',
        'autoCompactTokens',
        'beforeTokens',
        'afterTokens',
        'savedTokens',
        'rawBeforeTokens',
        'rawAfterTokens',
        'promptTokens',
        'cachedTokens',
        'toolOverheadEstimateTokens',
        'dispatchSeq',
        'usageSeq',
        'dispatchCount',
        'usageCount',
        'settlementCount',
        'estimatedCacheInvalidationTokens',
        'estimatedCacheRePrefillCost',
        'estimatedNetBenefitTokens',
        'beforePromptTokens',
        'afterPromptTokens',
        'beforeCachedTokens',
        'afterCachedTokens',
        'addedRawTokensSinceCompact',
        'realizedSavedPromptTokens',
        'adjustedRealizedSavedTokens',
        'realizedCacheDropTokens',
        'realizedCacheRePrefillCost',
        'realizedNetBenefitTokens',
        'replayedCount',
        'createdCount',
        'warningCount',
        'durationMs',
        'turnCount',
        'compactedTurns',
        'unitCount',
        'messageCount',
        'spanLevel',
        'turnsSinceFold',
        'penaltyTokens',
        'expectedRetainedTokens',
        'slashCount',
    ];
    for (const key of intFields) {
        const val = finiteNumberOrNull(src[key], 0);
        if (val !== null) record[key] = val;
    }

    const floatFields = [
        'savedRatio',
        'usageRatio',
        'calibrationRatio',
        'cacheHitRate',
        'cacheHitRateBefore',
        'cacheHitRateAfter',
        'retainedRatio',
    ];
    for (const key of floatFields) {
        const val = finiteNumberOrNull(src[key], 4);
        if (val !== null) record[key] = val;
    }

    const boolFields = [
        'changed',
        'applied',
        'wouldCompact',
        'skipped',
        'emergency',
        'flowlock',
        'hasNativeFc',
        'duringSidecarGap',
        'rangeOverlap',
        'newlyBlacklisted',
    ];
    for (const key of boolFields) {
        if (typeof src[key] === 'boolean') record[key] = src[key];
    }

    if (Array.isArray(src.plannedTriggers) && src.plannedTriggers.length > 0) {
        record.plannedTriggers = src.plannedTriggers
            .map(item => sanitizeShortString(String(item), 32))
            .filter(Boolean)
            .slice(0, 12);
    }

    if (Array.isArray(src.spans) && src.spans.length > 0) {
        const cleanedSpans = src.spans.map(sanitizeSpanSummary).filter(Boolean).slice(0, 20);
        if (cleanedSpans.length > 0) record.spans = cleanedSpans;
    }

    if (src.prefetch) {
        const cleanedPrefetch = sanitizePrefetchSummary(src.prefetch);
        if (cleanedPrefetch) record.prefetch = cleanedPrefetch;
    }

    if (src.miss) {
        const cleanedMiss = sanitizeMissSummary(src.miss);
        if (cleanedMiss) record.miss = cleanedMiss;
    }

    if (src.errorSummary) {
        record.errorSummary = sanitizeShortString(String(src.errorSummary), 160);
    }

    return record;
}

function createTelemetryLogger({
    enabled = true,
    dir = '',
    retentionDays = 7,
    now = () => Date.now(),
    cleanupIntervalMs = DEFAULT_CLEANUP_INTERVAL_MS,
    silentWarnings = false,
} = {}) {
    const resolvedDir = typeof dir === 'string' && dir.trim() ? dir.trim() : '';
    const effectiveEnabled = Boolean(enabled && resolvedDir);
    const keepDays = Math.max(1, Math.min(365, Math.floor(Number(retentionDays) || 7)));

    let writeQueue = Promise.resolve();
    let lastCleanupAt = 0;
    let lastCleanupDateKey = '';
    let lastWarnAt = 0;

    function warnThrottled(message) {
        if (silentWarnings) return;
        const ts = now();
        if (ts - lastWarnAt >= WARN_THROTTLE_MS) {
            lastWarnAt = ts;
            console.warn(`[BackendCompaction:Telemetry] ${message}`);
        }
    }

    async function cleanupExpiredFiles(nowMs) {
        if (!effectiveEnabled) return 0;
        const todayKey = formatDateKey(nowMs);
        const todayUtc = parseDateKeyUtcMs(todayKey);
        if (!Number.isFinite(todayUtc)) return 0;
        let removed = 0;
        try {
            const entries = await fs.promises.readdir(resolvedDir, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isFile()) continue;
                const match = LOG_FILE_RE.exec(entry.name);
                if (!match) continue;
                const fileUtc = parseDateKeyUtcMs(match[1]);
                if (!Number.isFinite(fileUtc)) continue;
                const ageDays = Math.floor((todayUtc - fileUtc) / DAY_MS);
                if (ageDays >= keepDays) {
                    try {
                        await fs.promises.unlink(path.join(resolvedDir, entry.name));
                        removed += 1;
                    } catch {
                        // Ignore race with concurrent deletion.
                    }
                }
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                warnThrottled(`清理过期遥测日志失败: ${error?.message || error}`);
            }
        }
        return removed;
    }

    function record(eventPayload = {}) {
        if (!effectiveEnabled) return null;
        const nowMs = now();
        const sanitized = sanitizeTelemetryRecord(eventPayload, nowMs);
        const dateKey = formatDateKey(nowMs);
        const filePath = path.join(resolvedDir, `compaction-${dateKey}.jsonl`);
        const line = `${JSON.stringify(sanitized)}\n`;
        const shouldCleanup = (nowMs - lastCleanupAt >= cleanupIntervalMs) || dateKey !== lastCleanupDateKey;
        if (shouldCleanup) {
            lastCleanupAt = nowMs;
            lastCleanupDateKey = dateKey;
        }

        writeQueue = writeQueue
            .then(async () => {
                await fs.promises.mkdir(resolvedDir, { recursive: true });
                await fs.promises.appendFile(filePath, line, 'utf8');
                if (shouldCleanup) {
                    await cleanupExpiredFiles(nowMs);
                }
            })
            .catch(error => {
                warnThrottled(`写入遥测日志失败 (${filePath}): ${error?.message || error}`);
            });

        return sanitized;
    }

    async function flush() {
        await writeQueue;
    }

    return {
        enabled: effectiveEnabled,
        dir: resolvedDir,
        retentionDays: keepDays,
        record,
        flush,
        cleanupNow: () => cleanupExpiredFiles(now()),
    };
}

module.exports = {
    LOG_FILE_RE,
    formatDateKey,
    hashIdentifier,
    sanitizeShortString,
    sanitizeTelemetryRecord,
    createTelemetryLogger,
};
