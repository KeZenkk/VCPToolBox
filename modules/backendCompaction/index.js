'use strict';

/**
 * VCP Pure-Backend Text-Phase Recursive Compaction Engine · index.js
 *
 * Zero frontend modification required. Works identically for VCPChat, OpenWebUI,
 * Cherry Studio, SillyTavern, and pure-backend AgentAssistant loops.
 *
 * Two-pass pipeline on every `before_upstream` and `tool_loop` invocation:
 *   Pass 1 (0ms, zero-LLM): Text-phase canonical span hash replay (L1 -> L2 -> L3...).
 *   Pass 2 (incremental):
 *     - Recursive merge (L_k -> L_{k+1}) when fanIn same-level spans accumulate
 *     - Mode A Forge Todo T1 deterministic ledger (+ optional <=300c sidecar)
 *     - Mode B Flowlock ::compact active seal (high-fidelity LLM card)
 *     - Budget-auto watermark fallback (with 90% emergency gain relaxation)
 *
 * Safety nets:
 *   - Original input array is never mutated; non-enumerable metadata (e.g. __oneRingMeta) is preserved.
 *   - Every transformed array is gated by verifyFcPairingInvariant(); any violation rolls back safely.
 *   - Any LLM / IO error degrades gracefully and never blocks the main chat request.
 */

const {
    loadBackendCompactionConfig,
    resolveCompactionBudget,
} = require('./config.js');
const { promptTokensFromUsage } = require('../contextBudget.js');
const { createTelemetryLogger } = require('./telemetry.js');
const { createAdaptiveCacheProbeStore } = require('./adaptiveCacheProbe.js');
const {
    createMissTracker,
    extractFoldTrackablesFromUnits,
    parsePathAndRange,
} = require('./missTracker.js');
const {
    estimateTokens,
    flattenMessageContent,
    stripEphemeralSystemNoticeHeader,
    stripTrailingSystemReminder,
    computeScopeSalt,
    segmentAtomicUnits,
    computeSpanHash,
    makeSpanId,
    replayCachedSpans,
    verifyFcPairingInvariant,
} = require('./textPhase.js');
const {
    hasForgeTodoSignal,
    extractUnitFacts,
    isResultSuccess,
    pairUnitCallsAndResults,
    buildT1Stage,
    mergeStages,
    attachSidecarNote,
    renderStageMarkdown,
    renderSpanCard,
} = require('./ledger.js');
const { createArchiveStore } = require('./archiveStore.js');
const {
    normalizeSidecarNote,
    parseSupersededIssuesAndCleanBody,
    extractSidecarExtraContext,
    buildSidecarMessages,
    buildRecursiveMergeMessages,
    buildGeneralPhaseMessages,
    evaluateGain,
    RouteBreaker,
    NoGainMemory,
    callCompactionModelWithFallback,
} = require('./llmClient.js');
const {
    CAPSULE_KINDS,
    buildRawPayload,
    computeAltSpanMeta,
    computeContentFingerprint,
    locateCapsuleRange,
    createUnitRangeCapsule,
    createMessagePatchCapsule,
    commitCompactionCapsule,
} = require('./capsule.js');
const {
    verifyDispatchCoverage,
    createPrefetchState,
    detachPrefetchSignal,
    cancelPrefetchState,
    startPrefetchJob,
    awaitPrefetchIfRunning,
    snapshotPrefetchTelemetry,
} = require('./asyncPrefetch.js');
const {
    chooseElasticSpanEnd,
    evaluateRecursiveMergeWorthiness,
} = require('./scheduler.js');

function parseDisabledHeaderValue(raw) {
    if (typeof raw !== 'string') return false;
    const normalized = raw.trim().toLowerCase();
    return normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'disabled' || normalized === 'none';
}

function readHeaderCaseInsensitive(headers, targetName) {
    if (!headers || typeof headers !== 'object') return undefined;
    if (typeof headers[targetName] === 'string') return headers[targetName];
    const lowerTarget = targetName.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === lowerTarget) {
            return Array.isArray(value) ? value[0] : value;
        }
    }
    return undefined;
}

/**
 * 在请求边界一次性解析单次压缩绕过信号，优先级高于服务端默认/环境变量配置。
 */
function resolveRequestCompactionControl({
    vcpchatExtensions = null,
    headers = null,
    requestPreprocessorConfig = null,
} = {}) {
    if (requestPreprocessorConfig?.backendCompactionDisabled === true) {
        return { disabled: true, reason: 'request-disabled', source: 'preprocessor-config' };
    }
    const ext = (vcpchatExtensions && typeof vcpchatExtensions === 'object')
        ? vcpchatExtensions
        : (requestPreprocessorConfig?.vcpchatExtensions && typeof requestPreprocessorConfig.vcpchatExtensions === 'object'
            ? requestPreprocessorConfig.vcpchatExtensions
            : null);
    const reqCtx = ext?.requestContext && typeof ext.requestContext === 'object' ? ext.requestContext : null;

    if (
        ext?.vcpCompaction === false
        || ext?.backendCompaction === false
        || ext?.compaction === false
        || ext?.vcpCompaction?.enabled === false
        || ext?.backendCompaction?.enabled === false
        || ext?.compaction?.enabled === false
        || (typeof ext?.vcpCompaction?.mode === 'string' && ext.vcpCompaction.mode.trim().toLowerCase() === 'off')
        || (typeof ext?.compaction?.mode === 'string' && ext.compaction.mode.trim().toLowerCase() === 'off')
        || (typeof ext?.backendCompaction?.mode === 'string' && ext.backendCompaction.mode.trim().toLowerCase() === 'off')
    ) {
        return { disabled: true, reason: 'request-disabled', source: 'vcpchatExtensions' };
    }
    if (
        reqCtx?.vcpCompactionEnabled === false
        || reqCtx?.backendCompactionEnabled === false
        || reqCtx?.compactionEnabled === false
        || reqCtx?.vcpCompactionDisabled === true
        || reqCtx?.backendCompactionDisabled === true
        || reqCtx?.compactionDisabled === true
    ) {
        return { disabled: true, reason: 'request-disabled', source: 'vcpchatExtensions.requestContext' };
    }
    const headerCompaction = readHeaderCaseInsensitive(headers, 'x-vcp-compaction');
    if (parseDisabledHeaderValue(headerCompaction)) {
        return { disabled: true, reason: 'request-disabled', source: 'header:x-vcp-compaction' };
    }
    const headerBackendCompaction = readHeaderCaseInsensitive(headers, 'x-vcp-backend-compaction');
    if (parseDisabledHeaderValue(headerBackendCompaction)) {
        return { disabled: true, reason: 'request-disabled', source: 'header:x-vcp-backend-compaction' };
    }
    return { disabled: false, reason: '', source: '' };
}

function preserveArrayMetadata(source, target) {
    if (!Array.isArray(source) || !Array.isArray(target) || source === target) {
        return target;
    }
    const descriptors = Object.getOwnPropertyDescriptors(source);
    for (const key of Object.keys(descriptors)) {
        if (key === 'length' || /^\d+$/.test(key)) continue;
        if (!Object.prototype.hasOwnProperty.call(target, key)) {
            Object.defineProperty(target, key, descriptors[key]);
        }
    }
    return target;
}

function sumUnitTokens(units) {
    let total = 0;
    for (const unit of units) total += Number(unit?.estimatedTokens) || 0;
    return total;
}

/**
 * First-principles KV Prefix Cache Break-Even Gate:
 * Defer low-watermark opportunistic T1 folding when high upstream KV cache hit rate
 * means re-prefilling the invalidated suffix costs more than the discounted cache
 * savings over the next expectedRemainingHops.
 */
function shouldDeferForKvCache({ units, spanEnd, spanTokens, totalTokens, calibrationRatio = 1, budget, activeUsageInfo, cfg, fullPrefixInvalidation = false }) {
    const gate = cfg?.cacheGate;
    if (!gate || gate.enabled === false) return false;
    if (!activeUsageInfo || !Number.isFinite(activeUsageInfo.promptTokens) || activeUsageInfo.promptTokens <= 0) {
        return false;
    }
    const cachedTokens = Number(activeUsageInfo.cachedTokens);
    if (!Number.isFinite(cachedTokens) || cachedTokens <= 0) return false;
    if (totalTokens >= Math.floor(budget.autoCompactTokens * gate.maxDeferRatio)) return false;
    const cacheHitRatio = cachedTokens / activeUsageInfo.promptTokens;
    if (cacheHitRatio < gate.minCacheHitRatio) return false;

    const cal = Number.isFinite(calibrationRatio) && calibrationRatio > 0 ? calibrationRatio : 1;
    const cardTokensEst = 600;
    const savedTokensEst = Math.max(0, Math.round((spanTokens - cardTokensEst) * cal));
    if (savedTokensEst <= 0) return true;
    const fullPrefixRewrite = fullPrefixInvalidation === true || gate.fullPrefixInvalidationOnRewrite === true;
    const rawTotalTokens = sumUnitTokens(units);
    const invalidatedRawTokens = fullPrefixRewrite
        ? Math.max(0, rawTotalTokens - spanTokens) + cardTokensEst
        : sumUnitTokens(units.slice(spanEnd)) + cardTokensEst;
    const rePrefillTokens = Math.min(cachedTokens, Math.round(invalidatedRawTokens * cal));
    // Break-even: 0.9 * rePrefillTokens > 0.1 * H * savedTokensEst
    return rePrefillTokens * 9 > savedTokensEst * gate.expectedRemainingHops;
}

function resolveModels(cfg, requestModel, preferSidecar = false) {
    const primary = cfg.models.primary || requestModel || '';
    const fallback = cfg.models.fallback || '';
    const sidecar = cfg.models.sidecar || '';
    if (preferSidecar) {
        return [...new Set([sidecar, primary, fallback].filter(Boolean))];
    }
    return [...new Set([primary, fallback].filter(Boolean))];
}

function resolveApiCredentials(cfg, options = {}) {
    return {
        apiUrl: options.apiUrl || cfg.models.apiUrl || process.env.API_URL || '',
        apiKey: options.apiKey || cfg.models.apiKey || process.env.API_Key || '',
    };
}

const TODO_ONLY_COMMANDS = new Set(['updatetodos', 'taskaction', 'createtodo', 'createtask']);

function isPureTodoExchangeUnit(unit) {
    const calls = Array.isArray(unit?.toolCalls) ? unit.toolCalls : [];
    if (calls.length === 0) return false;
    return calls.every(call => {
        const cmd = String(call?.command || call?.args?.command || '').trim().toLowerCase();
        return TODO_ONLY_COMMANDS.has(cmd);
    });
}

function isBarrierUnit(unit, { phase = 'before_upstream', unitIndex = -1, activeTurnStart = -1 } = {}) {
    if (!unit) return true;
    if (phase === 'tool_loop' && unit.isEphemeralInjection) return true;
    if (phase === 'tool_loop' && activeTurnStart >= 0 && unitIndex === activeTurnStart) return true;
    return Boolean(unit.protected || unit.isGenesisPin || unit.hasMedia);
}

/**
 * Find contiguous foldable runs of non-barrier units.
 * If `rawOnly` is true, backend-span units also act as segment boundaries.
 */
function findFoldableRuns(units, { endLimit = units.length, rawOnly = false, spansOnly = false, phase = 'before_upstream', activeTurnStart = -1 } = {}) {
    const runs = [];
    let start = -1;
    const upper = Math.min(units.length, Math.max(0, endLimit));
    for (let i = 0; i < upper; i++) {
        const u = units[i];
        const eligible = !isBarrierUnit(u, { phase, unitIndex: i, activeTurnStart })
            && (!rawOnly || !u.isBackendSpan)
            && (!spansOnly || u.isBackendSpan);
        if (eligible) {
            if (start === -1) start = i;
        } else if (start !== -1) {
            runs.push({ start, end: i });
            start = -1;
        }
    }
    if (start !== -1) runs.push({ start, end: upper });
    return runs;
}

/**
 * Locate the start unit index of the active (trailing) user turn so budget-auto
 * / emergency folding never slices into the current turn's active tool exchange.
 */
function findActiveTurnStartUnitIndex(units) {
    for (let i = units.length - 1; i >= 0; i--) {
        const u = units[i];
        if (!u || u.kind !== 'plain' || u.isEphemeralInjection || !Array.isArray(u.messages) || u.messages.length !== 1) continue;
        const msg = u.messages[0];
        if (!msg || msg.role !== 'user') continue;
        const text = stripTrailingSystemReminder(stripEphemeralSystemNoticeHeader(flattenMessageContent(msg.content))).trim();
        if (!text) continue;
        if (
            text.startsWith('[系统提示:]')
            || text.startsWith('<!-- VCP_TOOL_PAYLOAD -->')
            || text.startsWith('<<<[VCP_TOOL_BATCH_START:')
            || text.startsWith('【工具返回批次开始')
            || text.startsWith('[[VCP调用结果信息汇总:')
            || text.startsWith('[系统邀请指令:]')
            || text.startsWith('[[Flowlock::')
        ) {
            continue;
        }
        return i;
    }
    return -1;
}

/**
 * Compute how many trailing units must stay hot (never folded by budget-auto).
 * Even under emergency=true, we protect the active turn's trailing tool exchange
 * so a just-completed tool_calls+tool pair is never ripped out mid-turn.
 */
function computeProtectedTailEnd(units, budget, { emergency = false, minTailUnits = 1, phase = 'before_upstream' } = {}) {
    if (!units.length) return 0;
    let effectiveMinTail = Math.max(1, minTailUnits);
    if (phase === 'tool_loop' && units.length >= 2) {
        effectiveMinTail = Math.max(effectiveMinTail, 2);
    }
    // If the trailing unit is a plain cue immediately following a fresh fc-exchange,
    // keep both units together even in emergency mode.
    if (
        units.length >= 2
        && units[units.length - 1]?.kind === 'plain'
        && units[units.length - 2]?.kind === 'fc-exchange'
    ) {
        effectiveMinTail = Math.max(effectiveMinTail, 2);
    }
    // Also protect the entire trailing contiguous fc-exchange tail of the current turn
    // (capped so older historical turns can still fold).
    const activeTurnStart = findActiveTurnStartUnitIndex(units);
    let activeTurnFloor = units.length - effectiveMinTail;
    if (activeTurnStart >= 0) {
        let activeHasFc = false;
        for (let i = activeTurnStart + 1; i < units.length; i++) {
            if (units[i]?.kind === 'fc-exchange') {
                activeHasFc = true;
                break;
            }
        }
        if (activeHasFc) {
            // In tool_loop or active FC turns, protect at least the last 2 units
            // (or the whole active turn if it fits within recentTailMaxTokens).
            const activeTokens = sumUnitTokens(units.slice(activeTurnStart));
            if (activeTokens <= budget.recentTailMaxTokens) {
                activeTurnFloor = Math.min(activeTurnFloor, activeTurnStart);
            } else {
                // Keep at least the latest fc-exchange and any trailing cue after it.
                for (let i = units.length - 1; i >= activeTurnStart; i--) {
                    if (units[i]?.kind === 'fc-exchange') {
                        activeTurnFloor = Math.min(activeTurnFloor, i);
                        break;
                    }
                }
            }
        }
    }

    const desiredCount = emergency ? effectiveMinTail : Math.max(effectiveMinTail, budget.keepRecentUnits || 4);
    let kept = 0;
    let tailTokens = 0;
    let cutIdx = units.length;
    for (let i = units.length - 1; i >= 0; i--) {
        const u = units[i];
        if (kept < effectiveMinTail || i >= activeTurnFloor) {
            kept += 1;
            tailTokens += Number(u.estimatedTokens) || 0;
            cutIdx = i;
            continue;
        }
        if (kept >= desiredCount) break;
        const nextTokens = tailTokens + (Number(u.estimatedTokens) || 0);
        if (nextTokens > budget.recentTailMaxTokens) break;
        kept += 1;
        tailTokens = nextTokens;
        cutIdx = i;
    }
    return Math.max(0, Math.min(cutIdx, activeTurnFloor));
}

const OVERSIZED_MARKER_RE = /\[超长单条内容已无损归档\s*·\s*原约\s*\d+\s*tokens\s*·\s*spanId="bcmp-[0-9a-f]{16}"\]/;
const SUPERSEDED_READ_MARKER_RE = /\[VCP-BCMP-SUP:bcmp-[0-9a-f]{16}\]/;

function buildOversizedPreviewText(fullText, { spanId, beforeTokens, headChars = 1400, tailChars = 800 } = {}) {
    const safeHead = fullText.slice(0, headChars).trimEnd();
    const safeTail = fullText.slice(Math.max(headChars, fullText.length - tailChars)).trimStart();
    return [
        safeHead,
        '',
        `[超长单条内容已无损归档 · 原约 ${beforeTokens} tokens · spanId="${spanId}"]`,
        `> 逃生舱回查：需要核查被省略的中间原文时，调用 \`BackendCompactionArchive\`（\`ReadCompacted\` / \`SearchCompacted\`，参数 \`spanId="${spanId}"\`）。`,
        '',
        safeTail,
    ].join('\n');
}

const MAX_REQUEST_CONTEXTS = 512;
const REQUEST_CONTEXT_TTL_MS = 30 * 60 * 1000;

function cachedTokensFromUsage(usage) {
    if (!usage || typeof usage !== 'object') return null;
    const candidates = [
        usage.prompt_tokens_details?.cached_tokens,
        usage.prompt_cache_hit_tokens,
        usage.cache_read_input_tokens,
    ];
    for (const candidate of candidates) {
        const n = Number(candidate);
        if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return null;
}

function resolveCompactionRequestId({ explicitId, requestId, messageId, tavernRequestId, fallbackId } = {}) {
    for (const candidate of [explicitId, requestId, messageId, tavernRequestId, fallbackId]) {
        if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
        if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate);
    }
    return '';
}

function estimateToolSchemaTokens(body) {
    if (!body || typeof body !== 'object') return 0;
    let total = 0;
    for (const key of ['tools', 'functions']) {
        if (Array.isArray(body[key]) && body[key].length > 0) {
            try {
                total += estimateTokens(JSON.stringify(body[key]));
            } catch {
                total += estimateTokens(String(body[key]));
            }
        }
    }
    return total;
}

function estimateDispatchBodyTokens(body, segOpts = {}) {
    if (!body || typeof body !== 'object') {
        return {
            hasMessages: false,
            messageCount: 0,
            unitCount: 0,
            messageEstimateTokens: 0,
            toolOverheadEstimateTokens: 0,
            totalEstimateTokens: 0,
        };
    }
    const toolOverheadEstimateTokens = estimateToolSchemaTokens(body);
    if (!Array.isArray(body.messages)) {
        return {
            hasMessages: false,
            messageCount: 0,
            unitCount: 0,
            messageEstimateTokens: 0,
            toolOverheadEstimateTokens,
            totalEstimateTokens: toolOverheadEstimateTokens,
        };
    }
    const units = segmentAtomicUnits(body.messages, segOpts);
    const messageEstimateTokens = sumUnitTokens(units);
    return {
        hasMessages: true,
        messageCount: body.messages.length,
        unitCount: units.length,
        messageEstimateTokens,
        toolOverheadEstimateTokens,
        totalEstimateTokens: messageEstimateTokens + toolOverheadEstimateTokens,
    };
}

function estimateCompactionCacheCost({
    rawAfterTokens,
    savedTokens,
    createdSpans,
    activeUsageInfo,
    calibrationRatio = 1,
}) {
    const hasFreshCreation = Array.isArray(createdSpans) && createdSpans.length > 0;
    const cachedTokens = Number(activeUsageInfo?.cachedTokens);
    const promptTokens = Number(activeUsageInfo?.promptTokens);
    const hasCachedBaseline = Number.isFinite(cachedTokens) && cachedTokens > 0;
    const cal = Number.isFinite(calibrationRatio) && calibrationRatio > 0 ? calibrationRatio : 1;
    const estimatedCacheInvalidationTokens = (hasFreshCreation && hasCachedBaseline)
        ? Math.min(cachedTokens, Math.max(0, Math.round(Math.max(0, Number(rawAfterTokens) || 0) * cal)))
        : 0;
    // Under standard 10:1 KV cache pricing (cached=0.1x, uncached=1.0x), re-prefilling invalidated cache
    // incurs a 0.9x marginal penalty per invalidated token on the immediate next hop.
    const estimatedCacheRePrefillCost = Math.round(estimatedCacheInvalidationTokens * 0.9);
    const estSaved = Math.max(0, Number(savedTokens) || 0);
    return {
        hasCachedBaseline,
        cacheHitRateBefore: (hasCachedBaseline && Number.isFinite(promptTokens) && promptTokens > 0)
            ? Number((cachedTokens / promptTokens).toFixed(4))
            : null,
        estimatedCacheInvalidationTokens,
        estimatedCacheRePrefillCost,
        estimatedNetBenefitTokens: estSaved - estimatedCacheRePrefillCost,
    };
}

function calibrateTokens(rawTokens, usageInfo) {
    const raw = Math.max(0, Number(rawTokens) || 0);
    if (!usageInfo || !Number.isFinite(usageInfo.promptTokens) || usageInfo.promptTokens <= 0) {
        return {
            tokens: raw,
            usageSource: 'estimate',
            calibrationRatio: 1,
            deltaFactor: 1,
            toolOverheadEstimateTokens: 0,
        };
    }
    const promptTokens = usageInfo.promptTokens;
    const refMsg = Number(usageInfo.referenceMessageEstimateTokens) > 0
        ? Number(usageInfo.referenceMessageEstimateTokens)
        : (Number(usageInfo.referenceEstimateTokens) || 0);
    const refTools = Math.max(0, Number(usageInfo.toolOverheadEstimateTokens) || 0);
    if (refMsg <= 0) {
        return {
            tokens: Math.max(0, Math.round(promptTokens)),
            usageSource: 'usage',
            calibrationRatio: raw > 0 ? promptTokens / raw : 1,
            deltaFactor: 1,
            toolOverheadEstimateTokens: refTools,
        };
    }
    const refTotal = refMsg + refTools;
    const rawRatio = promptTokens / refTotal;
    // Separate fixed overhead (tool schemas / hidden system tokens) from marginal per-message slope alpha:
    // real tokenizers on mixed CJK+code stay within [0.5, 1.65] of our local heuristic.
    const clampedDeltaFactor = Math.min(1.65, Math.max(0.5, rawRatio));
    let calibrated;
    if (raw >= refMsg) {
        calibrated = Math.round(promptTokens + (raw - refMsg) * clampedDeltaFactor);
    } else {
        const estToolsActual = refTools * clampedDeltaFactor;
        const proportional = Math.round(estToolsActual + raw * clampedDeltaFactor);
        const additive = Math.round(promptTokens - (refMsg - raw) * clampedDeltaFactor);
        calibrated = Math.min(Math.round(promptTokens), Math.max(proportional, additive, 0));
    }
    const finalTokens = Math.max(0, calibrated);
    return {
        tokens: finalTokens,
        usageSource: 'usage',
        calibrationRatio: raw > 0 ? finalTokens / raw : rawRatio,
        deltaFactor: Number(clampedDeltaFactor.toFixed(4)),
        toolOverheadEstimateTokens: refTools,
    };
}

function evaluateObserveDecisions({
    units,
    totalTokens,
    budget,
    emergency,
    cfg,
    phase,
    replayedSpans,
    limit,
}) {
    const plannedTriggers = [];
    if (Array.isArray(replayedSpans) && replayedSpans.length > 0) {
        plannedTriggers.push('cache-replay');
    }

    const allowRecursiveNow = !cfg.recursive.onlyOverWatermark || totalTokens >= budget.autoCompactTokens;
    if (allowRecursiveNow) {
        const spanRuns = findFoldableRuns(units, {
            endLimit: Math.max(0, units.length - 1),
            spansOnly: true,
        });
        let hasRecursiveCandidate = false;
        for (const run of spanRuns) {
            if (run.end - run.start < cfg.recursive.fanIn && totalTokens < budget.autoCompactTokens) continue;
            let groupStart = run.start;
            while (groupStart < run.end) {
                const baseLevel = Number(units[groupStart].spanMeta?.level) || 1;
                let groupEnd = groupStart + 1;
                if (totalTokens < budget.autoCompactTokens) {
                    while (groupEnd < run.end && (Number(units[groupEnd].spanMeta?.level) || 1) === baseLevel) {
                        groupEnd += 1;
                    }
                } else {
                    groupEnd = run.end;
                }
                const minNeeded = totalTokens >= budget.autoCompactTokens ? 2 : cfg.recursive.fanIn;
                if (groupEnd - groupStart >= minNeeded && baseLevel < cfg.recursive.maxDepth) {
                    hasRecursiveCandidate = true;
                    break;
                }
                groupStart = groupEnd;
            }
            if (hasRecursiveCandidate) break;
        }
        if (hasRecursiveCandidate) plannedTriggers.push('recursive-merge');
    }

    const activeTurnStart = phase === 'tool_loop' ? findActiveTurnStartUnitIndex(units) : -1;
    const allowTodoFold = phase !== 'tool_loop' || cfg.toolLoop.foldOnTodoDone;
    if (allowTodoFold) {
        const rawRuns = findFoldableRuns(units, { endLimit: units.length, rawOnly: true, phase, activeTurnStart });
        for (let rIdx = rawRuns.length - 1; rIdx >= 0; rIdx--) {
            const run = rawRuns[rIdx];
            const runUnits = units.slice(run.start, run.end);
            if (!hasForgeTodoSignal(runUnits)) continue;
            const runFacts = extractUnitFacts(runUnits, { needAnchors: false });
            if (!runFacts.hasForgeTodo || !runFacts.hasTodoDone) continue;
            let doneOffset = -1;
            for (let k = runUnits.length - 1; k >= 0; k--) {
                if (hasForgeTodoSignal([runUnits[k]]) && extractUnitFacts([runUnits[k]], { needAnchors: false }).hasTodoDone) {
                    doneOffset = k;
                    break;
                }
            }
            if (doneOffset < 0) continue;
            let spanEnd = run.start + doneOffset + 1;
            if (phase === 'tool_loop' && spanEnd === units.length && !isPureTodoExchangeUnit(units[units.length - 1])) {
                spanEnd = Math.max(run.start, spanEnd - 1);
            }
            if (spanEnd <= run.start) continue;
            const suffixTokens = sumUnitTokens(units.slice(spanEnd));
            if (totalTokens < budget.autoCompactTokens && suffixTokens > budget.recentTailMaxTokens) continue;
            const spanTokens = sumUnitTokens(units.slice(run.start, spanEnd));
            const minBelly = phase === 'tool_loop' ? budget.minLoopT1Tokens : budget.minT1BellyTokens;
            if (spanTokens >= minBelly) {
                plannedTriggers.push(phase === 'tool_loop' ? 'tool-loop-todo-done' : 'todo-done');
                break;
            }
        }
    }

    if (phase !== 'tool_loop') {
        const rawRuns = findFoldableRuns(units, { endLimit: Math.max(0, units.length - 1), rawOnly: true });
        for (let rIdx = rawRuns.length - 1; rIdx >= 0; rIdx--) {
            const run = rawRuns[rIdx];
            const runUnits = units.slice(run.start, run.end);
            let compactOffset = -1;
            for (let k = runUnits.length - 1; k >= 0; k--) {
                if (runUnits[k].hasFlowlockTerminal) break;
                if (runUnits[k].hasFlowlockCompact) {
                    compactOffset = k;
                    break;
                }
            }
            if (compactOffset < 0) continue;
            const spanEnd = run.start + compactOffset + 1;
            if (sumUnitTokens(units.slice(run.start, spanEnd)) >= budget.minFlowlockCompactTokens) {
                plannedTriggers.push('flowlock-compact');
                break;
            }
        }
    }

    const allowBudgetFold = phase !== 'tool_loop' || cfg.toolLoop.foldOnBudgetOver;
    if (allowBudgetFold && totalTokens >= budget.autoCompactTokens) {
        const protectedEnd = computeProtectedTailEnd(units, budget, {
            emergency,
            minTailUnits: 1,
            phase,
        });
        const candidateRuns = findFoldableRuns(units, {
            endLimit: protectedEnd,
            rawOnly: true,
            phase,
            activeTurnStart,
        });
        for (const run of candidateRuns) {
            const spanUnits = units.slice(run.start, run.end);
            const spanTokens = sumUnitTokens(spanUnits);
            if (spanUnits.length >= 2 || spanTokens >= budget.minT1BellyTokens * 2) {
                plannedTriggers.push('budget-auto');
                break;
            }
        }

        const thresholdTokens = Math.max(
            12000,
            Math.min(
                Number(budget.recentTailMaxTokens) || 20000,
                Math.floor((Number(budget.autoCompactTokens) || Math.floor(limit * 0.85)) * 0.45),
            ),
        );
        let hasOversized = false;
        for (const u of units) {
            if (!u || u.kind === 'system' || u.isBackendSpan || u.kind === 'frontend-checkpoint' || u.hasMedia) continue;
            if ((Number(u.estimatedTokens) || 0) < thresholdTokens) continue;
            for (const msg of u.messages) {
                if (!msg || msg.role === 'system') continue;
                if (u.kind === 'fc-exchange' && msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0 && !msg.content) continue;
                const text = flattenMessageContent(msg.content);
                if (!text || text.length < 4000 || OVERSIZED_MARKER_RE.test(text)) continue;
                if (estimateTokens(text) >= thresholdTokens) {
                    hasOversized = true;
                    break;
                }
            }
            if (hasOversized) break;
        }
        if (hasOversized) plannedTriggers.push('oversized-escape');
    }

    return {
        wouldCompact: plannedTriggers.length > 0,
        plannedTriggers,
    };
}

function createBackendCompactionEngine(engineOptions = {}) {
    const storeCache = new Map();
    const telemetryCache = new Map();
    const probeStoreCache = new Map();
    const requestContexts = new Map();
    const detachedPrefetches = new Map();
    const pendingSidecars = new Map();
    const DETACHED_PREFETCH_TTL_MS = 10 * 60 * 1000;
    const MAX_DETACHED_PREFETCHES = 32;
    const breaker = engineOptions.breaker || new RouteBreaker({
        failureThreshold: engineOptions.failureThreshold ?? 3,
        cooldownMs: engineOptions.cooldownMs ?? 300000,
    });
    const sidecarBreaker = engineOptions.sidecarBreaker || engineOptions.breaker || new RouteBreaker({
        failureThreshold: engineOptions.failureThreshold ?? 3,
        cooldownMs: engineOptions.cooldownMs ?? 300000,
    });
    const noGainMemory = engineOptions.noGainMemory || new NoGainMemory({ ttlMs: 600000 });
    const missTracker = engineOptions.missTracker || createMissTracker();
    const warnThrottleMap = new Map();
    const inFlightForcedCompactions = new Map();

    function getAdaptiveCacheProbe(cfg) {
        if (engineOptions.adaptiveCacheProbe) return engineOptions.adaptiveCacheProbe;
        const archiveDir = cfg?.archiveDir || '';
        const telemetryDir = cfg?.telemetry?.dir || '';
        const ttlMs = cfg?.cacheGate?.adaptiveBlacklistTtlMs;
        const key = `${archiveDir}|${telemetryDir}`;
        let probe = probeStoreCache.get(key);
        if (!probe) {
            probe = createAdaptiveCacheProbeStore({
                archiveDir,
                telemetryDir,
                ttlMs,
                bootstrapFromTelemetry: engineOptions.bootstrapAdaptiveCacheProbe !== false,
                now: engineOptions.now,
            });
            probeStoreCache.set(key, probe);
        }
        return probe;
    }

    function getTelemetryLogger(cfg) {
        if (engineOptions.telemetryLogger) return engineOptions.telemetryLogger;
        const tel = cfg?.telemetry || {};
        const key = `${Boolean(tel.enabled)}|${tel.dir || ''}|${tel.retentionDays || 7}`;
        let logger = telemetryCache.get(key);
        if (!logger) {
            logger = createTelemetryLogger({
                enabled: Boolean(tel.enabled),
                dir: tel.dir || '',
                retentionDays: tel.retentionDays || 7,
                silentWarnings: Boolean(engineOptions.silentWarnings),
            });
            telemetryCache.set(key, logger);
        }
        return logger;
    }

    async function flushTelemetry() {
        const tasks = [];
        if (engineOptions.telemetryLogger && typeof engineOptions.telemetryLogger.flush === 'function') {
            tasks.push(engineOptions.telemetryLogger.flush());
        }
        for (const logger of telemetryCache.values()) {
            if (logger && typeof logger.flush === 'function') tasks.push(logger.flush());
        }
        await Promise.all(tasks);
    }

    function pruneDetachedPrefetches(nowMs = Date.now()) {
        for (const [salt, entry] of detachedPrefetches.entries()) {
            const ageMs = nowMs - (entry.detachedAt || 0);
            const st = entry.state;
            const doneAndStale = !st || st.adopted || st.persistedInStore || st.status === 'cancelled' || st.status === 'failed';
            if (ageMs > DETACHED_PREFETCH_TTL_MS || doneAndStale) {
                if (st && st.status === 'running') {
                    cancelPrefetchState(st, 'detached-expired');
                }
                detachedPrefetches.delete(salt);
            }
        }
        while (detachedPrefetches.size > MAX_DETACHED_PREFETCHES) {
            const oldestSalt = detachedPrefetches.keys().next().value;
            if (oldestSalt === undefined) break;
            const oldest = detachedPrefetches.get(oldestSalt);
            if (oldest?.state?.status === 'running') {
                cancelPrefetchState(oldest.state, 'detached-evicted');
            }
            detachedPrefetches.delete(oldestSalt);
        }
    }

    function persistDetachedPrefetch(state) {
        if (!state || state.adopted || state.persistedInStore || state.status !== 'ready' || !state.summaryText) {
            return false;
        }
        const meta = state.persistMeta;
        if (!meta || !meta.store || !meta.spanId || !meta.spanHash || !meta.scopeSalt) {
            return false;
        }
        try {
            const rendered = renderSpanCard({
                spanId: meta.spanId,
                level: 1,
                mode: 'async-prefetch',
                unitCount: meta.unitCount,
                childSpanIds: [],
                summaryText: state.summaryText,
                beforeTokens: meta.beforeTokens,
            });
            const sourceKeys = Array.isArray(meta.sourceKeys) && meta.sourceKeys.length
                ? meta.sourceKeys
                : (Array.isArray(state.anchorUnitHashes) ? state.anchorUnitHashes : []);
            const capsule = createUnitRangeCapsule({
                kind: CAPSULE_KINDS.ASYNC_PREFETCH,
                scopeKey: meta.scopeSalt,
                level: 1,
                mode: 'async-prefetch',
                trigger: 'async-prefetch',
                spanId: meta.spanId,
                spanHash: meta.spanHash,
                altSpanHash: meta.altSpanHash || '',
                firstKey: meta.firstKey || sourceKeys[0] || '',
                altFirstKey: meta.altFirstKey || '',
                sourceKeys,
                altSourceKeys: Array.isArray(state.altAnchorUnitHashes) ? state.altAnchorUnitHashes : [],
                spanLength: meta.spanLength || sourceKeys.length || meta.unitCount,
                unitCount: meta.unitCount,
                coveredUnitCount: sourceKeys.length,
                childSpanIds: [],
                cardContent: rendered.content,
                replacement: rendered.message,
                beforeTokens: meta.beforeTokens,
                afterTokens: estimateTokens(rendered.content),
                gainPolicy: {
                    check: true,
                    minSavedTokens: meta.minSavedTokens,
                    minRatio: meta.minRatio,
                    emergency: false,
                },
                rawPayload: meta.rawPayload,
                persistOnly: true,
                staged: true,
                preferExistingOnConflict: true,
                label: '离线异步预压缩归档',
            });
            const res = commitCompactionCapsule(capsule, {
                store: meta.store,
                noGainMemory,
                evaluateGain,
            });
            if (!res.ok) {
                if (res.reason === 'NO_GAIN') {
                    state.status = 'failed';
                    state.errorCode = 'PREFETCH_NO_GAIN';
                }
                return false;
            }
            state.persistedInStore = true;
            return true;
        } catch {
            return false;
        }
    }

    function parkDetachedPrefetch(state) {
        if (!state || !state.scopeSalt) return false;
        const nowMs = Date.now();
        pruneDetachedPrefetches(nowMs);
        detachPrefetchSignal(state);
        const salt = state.scopeSalt;
        const prev = detachedPrefetches.get(salt);
        if (prev && prev.state !== state && prev.state?.status === 'running') {
            cancelPrefetchState(prev.state, 'detached-replaced');
        }
        if (state.status === 'ready') {
            persistDetachedPrefetch(state);
            if (state.persistedInStore) {
                detachedPrefetches.delete(salt);
                return true;
            }
        }
        detachedPrefetches.set(salt, { state, detachedAt: nowMs });
        if (state.status === 'running' && state.activePromise) {
            state.activePromise.then(() => {
                if (state.detached && !state.adopted && !state.persistedInStore && state.status === 'ready') {
                    persistDetachedPrefetch(state);
                }
                const cur = detachedPrefetches.get(salt);
                if (cur && cur.state === state && (state.persistedInStore || state.status !== 'ready')) {
                    detachedPrefetches.delete(salt);
                }
            }).catch(() => {});
        }
        pruneDetachedPrefetches(nowMs);
        return true;
    }

    function pruneRequestContexts(nowMs = Date.now()) {
        for (const [key, ctx] of requestContexts.entries()) {
            if (nowMs - (ctx.updatedAt || ctx.createdAt || 0) > REQUEST_CONTEXT_TTL_MS) {
                if (ctx?.prefetchState) cancelPrefetchState(ctx.prefetchState, 'context-expired');
                requestContexts.delete(key);
            }
        }
        while (requestContexts.size > MAX_REQUEST_CONTEXTS) {
            const oldestKey = requestContexts.keys().next().value;
            if (oldestKey === undefined) break;
            const oldestCtx = requestContexts.get(oldestKey);
            if (oldestCtx?.prefetchState) cancelPrefetchState(oldestCtx.prefetchState, 'context-evicted');
            requestContexts.delete(oldestKey);
        }
    }

    function getOrCreateRequestContext(requestId) {
        const key = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : '';
        if (!key) return null;
        let ctx = requestContexts.get(key);
        if (!ctx) {
            const nowMs = Date.now();
            pruneRequestContexts(nowMs);
            ctx = {
                requestId: key,
                createdAt: nowMs,
                updatedAt: nowMs,
                sessionId: '',
                scopeSalt: '',
                model: '',
                actualModel: '',
                mode: 'on',
                lastOutboundEstimate: 0,
                lastToolOverheadEstimate: 0,
                dispatchSeq: 0,
                usageSeq: 0,
                usageInfo: null,
                lastDispatch: null,
                pendingSettlement: null,
                settlements: [],
                turnCount: 0,
                compactedTurns: 0,
                shadowCompactedTurns: 0,
                lastConfig: null,
                prefetchState: null,
            };
            requestContexts.set(key, ctx);
        } else {
            ctx.updatedAt = Date.now();
        }
        return ctx;
    }

    function noteUsage(requestId, usage, meta = {}) {
        const promptTokens = promptTokensFromUsage(usage);
        if (promptTokens === null) {
            return { ok: false, promptTokens: null, cachedTokens: null };
        }
        const cachedTokens = cachedTokensFromUsage(usage);
        const ctx = getOrCreateRequestContext(requestId);
        if (!ctx) {
            return { ok: false, promptTokens, cachedTokens };
        }
        ctx.usageSeq += 1;
        const explicitEst = Number(meta?.estimatedTokens);
        const dispatchMsgEst = Number(ctx.lastDispatch?.messageEstimateTokens) || 0;
        const dispatchToolsEst = Number(ctx.lastDispatch?.toolOverheadEstimateTokens) || 0;
        const referenceMessageEstimateTokens = Number.isFinite(explicitEst) && explicitEst > 0
            ? Math.floor(explicitEst)
            : (dispatchMsgEst > 0 ? dispatchMsgEst : (ctx.lastOutboundEstimate > 0 ? ctx.lastOutboundEstimate : 0));
        const toolOverheadEstimateTokens = Number.isFinite(Number(meta?.toolOverheadEstimateTokens)) && Number(meta.toolOverheadEstimateTokens) >= 0
            ? Math.floor(Number(meta.toolOverheadEstimateTokens))
            : (dispatchToolsEst > 0 ? dispatchToolsEst : (ctx.lastToolOverheadEstimate || 0));
        const referenceEstimateTokens = referenceMessageEstimateTokens;
        const actualModel = typeof meta?.actualModel === 'string' && meta.actualModel.trim()
            ? meta.actualModel.trim()
            : (ctx.actualModel || ctx.model || '');
        ctx.actualModel = actualModel;
        const nowMs = Date.now();
        ctx.usageInfo = {
            promptTokens,
            cachedTokens,
            actualModel,
            referenceEstimateTokens,
            referenceMessageEstimateTokens,
            toolOverheadEstimateTokens,
            dispatchSeq: ctx.dispatchSeq,
            usageSeq: ctx.usageSeq,
            updatedAt: nowMs,
        };

        // P1 Realized Compaction & Cache-Cost Settlement:
        // When the next upstream response arrives after a committed compaction, settle the real
        // prompt delta and KV cache impact against the pre-compaction baseline.
        let settlement = null;
        const pending = ctx.pendingSettlement;
        if (pending && (ctx.dispatchSeq > pending.beforeDispatchSeq || ctx.usageSeq > pending.beforeUsageSeq)) {
            const beforePromptTokens = Number.isFinite(pending.beforePromptTokens) ? pending.beforePromptTokens : null;
            const beforeCachedTokens = Number.isFinite(pending.beforeCachedTokens) ? pending.beforeCachedTokens : null;
            const realizedSavedPromptTokens = beforePromptTokens !== null
                ? (beforePromptTokens - promptTokens)
                : null;
            const addedRawTokensSinceCompact = (
                referenceMessageEstimateTokens > 0 && pending.rawAfterTokens > 0
            )
                ? Math.max(0, referenceMessageEstimateTokens - pending.rawAfterTokens)
                : 0;
            const slope = Number.isFinite(pending.deltaFactor) && pending.deltaFactor > 0
                ? pending.deltaFactor
                : 1;
            const adjustedRealizedSavedTokens = realizedSavedPromptTokens !== null
                ? Math.round(realizedSavedPromptTokens + addedRawTokensSinceCompact * slope)
                : null;
            const realizedCacheDropTokens = (beforeCachedTokens !== null && cachedTokens !== null)
                ? Math.max(0, beforeCachedTokens - cachedTokens)
                : null;
            const realizedCacheRePrefillCost = realizedCacheDropTokens !== null
                ? Math.round(realizedCacheDropTokens * 0.9)
                : null;
            const realizedNetBenefitTokens = (adjustedRealizedSavedTokens !== null && realizedCacheRePrefillCost !== null)
                ? (adjustedRealizedSavedTokens - realizedCacheRePrefillCost)
                : adjustedRealizedSavedTokens;
            const cacheHitRateBefore = (beforePromptTokens && beforePromptTokens > 0 && beforeCachedTokens !== null)
                ? Number((beforeCachedTokens / beforePromptTokens).toFixed(4))
                : null;
            const cacheHitRateAfter = (promptTokens > 0 && cachedTokens !== null)
                ? Number((cachedTokens / promptTokens).toFixed(4))
                : null;
            settlement = {
                trigger: pending.trigger,
                phase: pending.phase,
                spanIds: pending.spanIds,
                beforeDispatchSeq: pending.beforeDispatchSeq,
                afterDispatchSeq: pending.afterDispatchSeq || ctx.dispatchSeq,
                usageSeq: ctx.usageSeq,
                beforePromptTokens,
                afterPromptTokens: promptTokens,
                beforeCachedTokens,
                afterCachedTokens: cachedTokens,
                estimatedSavedTokens: pending.estimatedSavedTokens,
                estimatedCacheInvalidationTokens: pending.estimatedCacheInvalidationTokens,
                estimatedCacheRePrefillCost: pending.estimatedCacheRePrefillCost,
                addedRawTokensSinceCompact,
                realizedSavedPromptTokens,
                adjustedRealizedSavedTokens,
                realizedCacheDropTokens,
                realizedCacheRePrefillCost,
                realizedNetBenefitTokens,
                cacheHitRateBefore,
                cacheHitRateAfter,
                settledAt: nowMs,
            };
            ctx.settlements.push(settlement);
            if (ctx.settlements.length > 16) ctx.settlements.shift();
            ctx.pendingSettlement = null;

            const cfg = ctx.lastConfig;
            let probeResult = null;
            if (cfg && cfg.mode !== 'off' && cfg.cacheGate?.enabled !== false && cfg.cacheGate?.adaptivePrefixProbe !== false) {
                try {
                    probeResult = getAdaptiveCacheProbe(cfg).observeSettlement({
                        model: ctx.model,
                        actualModel,
                        settlement,
                        cfg,
                        nowMs,
                    });
                } catch {
                    probeResult = null;
                }
            }
            if (cfg && cfg.mode !== 'off' && cfg.telemetry?.enabled) {
                const telemetry = getTelemetryLogger(cfg);
                telemetry.record({
                    event: 'compaction_settlement',
                    mode: ctx.mode,
                    phase: pending.phase,
                    requestId: ctx.requestId,
                    sessionId: ctx.sessionId,
                    scopeSalt: ctx.scopeSalt,
                    model: ctx.model,
                    actualModel,
                    trigger: pending.trigger,
                    dispatchSeq: settlement.afterDispatchSeq,
                    usageSeq: ctx.usageSeq,
                    beforePromptTokens,
                    afterPromptTokens: promptTokens,
                    beforeCachedTokens,
                    afterCachedTokens: cachedTokens,
                    savedTokens: pending.estimatedSavedTokens,
                    addedRawTokensSinceCompact,
                    realizedSavedPromptTokens,
                    adjustedRealizedSavedTokens,
                    estimatedCacheInvalidationTokens: pending.estimatedCacheInvalidationTokens,
                    estimatedCacheRePrefillCost: pending.estimatedCacheRePrefillCost,
                    realizedCacheDropTokens,
                    realizedCacheRePrefillCost,
                    realizedNetBenefitTokens,
                    cacheHitRateBefore,
                    cacheHitRateAfter,
                });
                if (probeResult?.blacklisted) {
                    telemetry.record({
                        event: 'adaptive_cache_probe',
                        mode: ctx.mode,
                        phase: pending.phase,
                        requestId: ctx.requestId,
                        sessionId: ctx.sessionId,
                        scopeSalt: ctx.scopeSalt,
                        model: ctx.model,
                        actualModel,
                        trigger: pending.trigger,
                        probeModel: probeResult.keys[0] || actualModel || ctx.model || '',
                        probeReason: probeResult.verdict?.reason || 'tail-cut-cache-slashed',
                        beforePromptTokens,
                        afterPromptTokens: promptTokens,
                        beforeCachedTokens,
                        afterCachedTokens: cachedTokens,
                        expectedRetainedTokens: probeResult.verdict?.expectedRetained,
                        retainedRatio: probeResult.verdict?.retainedRatio,
                        realizedNetBenefitTokens,
                        slashCount: probeResult.entry?.slashCount,
                        newlyBlacklisted: probeResult.newlyBlacklisted,
                    });
                }
            }
        }

        return {
            ok: true,
            promptTokens,
            cachedTokens,
            referenceEstimateTokens,
            referenceMessageEstimateTokens,
            toolOverheadEstimateTokens,
            dispatchSeq: ctx.dispatchSeq,
            usageSeq: ctx.usageSeq,
            settlement,
        };
    }

    function noteDispatch(requestId, info = {}) {
        const ctx = getOrCreateRequestContext(requestId);
        if (!ctx) return null;
        const nowMs = Date.now();
        ctx.dispatchSeq += 1;
        const actualModel = typeof info.model === 'string' && info.model.trim() ? info.model.trim() : ctx.actualModel;
        if (actualModel) ctx.actualModel = actualModel;

        // P1 Unified Metering: compute reference token estimates with the exact same
        // textPhase unit estimator used inside compactMessages, separating fixed tool schemas
        // from message payload so calibrateTokens never mixes budgetGuard ratios with unit sums.
        const refBody = (info.body && Array.isArray(info.body.messages))
            ? info.body
            : ((info.projectedBody && Array.isArray(info.projectedBody.messages)) ? info.projectedBody : (info.body || info.projectedBody || null));
        const bodyEst = estimateDispatchBodyTokens(refBody);
        const explicitEst = Number(info.estimatedTokens);
        const messageEstimateTokens = bodyEst.hasMessages
            ? bodyEst.messageEstimateTokens
            : (Number.isFinite(explicitEst) && explicitEst > 0 ? Math.floor(explicitEst) : 0);
        const toolOverheadEstimateTokens = bodyEst.toolOverheadEstimateTokens;
        const totalEstimateTokens = messageEstimateTokens + toolOverheadEstimateTokens;

        ctx.lastDispatch = {
            dispatchSeq: ctx.dispatchSeq,
            phase: typeof info.phase === 'string' && info.phase ? info.phase : (ctx.dispatchSeq === 1 ? 'before_upstream' : 'tool_loop'),
            round: Number.isFinite(Number(info.round)) ? Number(info.round) : ctx.dispatchSeq,
            attempt: Number.isFinite(Number(info.attempt)) ? Number(info.attempt) : 0,
            model: actualModel || ctx.model || '',
            body: info.body || null,
            projectedBody: info.projectedBody || null,
            apiUrl: info.apiUrl || '',
            apiKey: info.apiKey || '',
            messageCount: bodyEst.messageCount,
            unitCount: bodyEst.unitCount,
            messageEstimateTokens,
            toolOverheadEstimateTokens,
            totalEstimateTokens,
            dispatchedAt: nowMs,
        };
        if (messageEstimateTokens > 0) {
            ctx.lastOutboundEstimate = messageEstimateTokens;
        }
        ctx.lastToolOverheadEstimate = toolOverheadEstimateTokens;
        if (ctx.pendingSettlement && !ctx.pendingSettlement.afterDispatchSeq && ctx.dispatchSeq > ctx.pendingSettlement.beforeDispatchSeq) {
            ctx.pendingSettlement.afterDispatchSeq = ctx.dispatchSeq;
        }
        return ctx.lastDispatch;
    }

    function finishRequest(requestId, summary = {}) {
        const key = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : '';
        if (!key) return false;
        const ctx = requestContexts.get(key);
        requestContexts.delete(key);
        if (!ctx) return false;
        if (ctx.prefetchState) {
            const finishReason = summary.reason || 'completed';
            const allowGracefulCarry = finishReason === 'completed'
                && Boolean(ctx.prefetchState.scopeSalt)
                && (
                    ctx.prefetchState.status === 'running'
                    || (ctx.prefetchState.status === 'ready' && !ctx.prefetchState.adopted && !ctx.prefetchState.persistedInStore)
                );
            if (allowGracefulCarry) {
                parkDetachedPrefetch(ctx.prefetchState);
            } else {
                cancelPrefetchState(ctx.prefetchState, finishReason);
            }
        }
        const cfg = ctx.lastConfig;
        if (cfg && cfg.mode !== 'off' && cfg.telemetry?.enabled) {
            const telemetry = getTelemetryLogger(cfg);
            let totalRealizedSaved = 0;
            let hasRealizedSaved = false;
            let totalRealizedCacheDrop = 0;
            let hasRealizedCacheDrop = false;
            let totalRealizedNetBenefit = 0;
            let hasRealizedNetBenefit = false;
            for (const s of (Array.isArray(ctx.settlements) ? ctx.settlements : [])) {
                if (Number.isFinite(s.adjustedRealizedSavedTokens)) {
                    totalRealizedSaved += s.adjustedRealizedSavedTokens;
                    hasRealizedSaved = true;
                }
                if (Number.isFinite(s.realizedCacheDropTokens)) {
                    totalRealizedCacheDrop += s.realizedCacheDropTokens;
                    hasRealizedCacheDrop = true;
                }
                if (Number.isFinite(s.realizedNetBenefitTokens)) {
                    totalRealizedNetBenefit += s.realizedNetBenefitTokens;
                    hasRealizedNetBenefit = true;
                }
            }
            telemetry.record({
                event: 'request_summary',
                mode: ctx.mode,
                requestId: key,
                sessionId: ctx.sessionId,
                scopeSalt: ctx.scopeSalt,
                model: summary.model || ctx.model,
                actualModel: summary.actualModel || ctx.actualModel,
                usageSource: ctx.usageInfo ? 'usage' : 'estimate',
                promptTokens: ctx.usageInfo?.promptTokens ?? null,
                cachedTokens: ctx.usageInfo?.cachedTokens ?? null,
                toolOverheadEstimateTokens: ctx.lastToolOverheadEstimate || 0,
                dispatchCount: ctx.dispatchSeq,
                usageCount: ctx.usageSeq,
                settlementCount: Array.isArray(ctx.settlements) ? ctx.settlements.length : 0,
                adjustedRealizedSavedTokens: hasRealizedSaved ? totalRealizedSaved : null,
                realizedCacheDropTokens: hasRealizedCacheDrop ? totalRealizedCacheDrop : null,
                realizedNetBenefitTokens: hasRealizedNetBenefit ? totalRealizedNetBenefit : null,
                turnCount: ctx.turnCount,
                compactedTurns: ctx.compactedTurns,
                prefetch: snapshotPrefetchTelemetry(ctx.prefetchState),
                miss: missTracker.getSessionSummary(ctx.sessionId || ctx.scopeSalt),
                reason: summary.reason || 'completed',
                errorCode: summary.errorCode || '',
                durationMs: Date.now() - ctx.createdAt,
            });
        }
        return true;
    }

    function getRequestContext(requestId) {
        const key = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : '';
        return key ? (requestContexts.get(key) || null) : null;
    }

    function emitThrottledWarnings(warnings, phase, requestId) {
        if (engineOptions.silentWarnings || !Array.isArray(warnings) || warnings.length === 0) return;
        const now = Date.now();
        for (const msg of warnings) {
            const key = String(msg).slice(0, 48);
            const lastAt = warnThrottleMap.get(key) || 0;
            if (now - lastAt >= 30000) {
                warnThrottleMap.set(key, now);
                console.warn(`[BackendCompaction] (${phase}${requestId ? ` req=${requestId}` : ''}) ${msg}`);
            }
        }
        if (warnThrottleMap.size > 100) {
            for (const [k, ts] of warnThrottleMap.entries()) {
                if (now - ts > 120000) warnThrottleMap.delete(k);
            }
        }
    }

    function getStore(cfg) {
        if (engineOptions.store) return engineOptions.store;
        const key = `${cfg.archiveDir}|${cfg.storage.maxSpans}`;
        let store = storeCache.get(key);
        if (!store) {
            store = createArchiveStore({
                archiveDir: cfg.archiveDir,
                maxSpans: cfg.storage.maxSpans,
            });
            storeCache.set(key, store);
        }
        return store;
    }

    function scheduleAsyncSidecarHydration({
        spanId,
        spanUnits,
        stage,
        beforeTokens,
        cfg,
        store,
        sidecarModels,
        apiCreds,
        fetchImpl,
    }) {
        if (!spanId || pendingSidecars.has(spanId)) return;
        if (!store || typeof store.updateSpanCard !== 'function') return;
        const extraContext = extractSidecarExtraContext(spanUnits, 4000);
        const sidecarPrompt = buildSidecarMessages({
            stageMarkdown: renderStageMarkdown(stage),
            extraContext,
            maxChars: 300,
            prompts: cfg.prompts,
        });
        const job = (async () => {
            try {
                const llmRes = await callCompactionModelWithFallback({
                    models: sidecarModels,
                    messages: sidecarPrompt,
                    apiUrl: apiCreds.apiUrl,
                    apiKey: apiCreds.apiKey,
                    timeoutMs: cfg.models.timeoutMs,
                    maxTokens: 2048,
                    maxOutputChars: 1200,
                    signal: null,
                    breaker: sidecarBreaker,
                    fetchImpl,
                });
                const cleanedNote = normalizeSidecarNote(llmRes.text);
                if (!cleanedNote) return;
                let hydratedStage = attachSidecarNote(stage, {
                    sidecar: cleanedNote,
                    sidecarMaxChars: 300,
                });
                const hydratedRendered = renderSpanCard({
                    spanId,
                    level: 1,
                    mode: 'forge-todo',
                    unitCount: spanUnits.length,
                    childSpanIds: [],
                    stage: hydratedStage,
                    beforeTokens,
                });
                const hydratedAfterTokens = estimateTokens(hydratedRendered.content);
                hydratedStage = attachSidecarNote(hydratedStage, {
                    sidecar: cleanedNote,
                    degraded: false,
                    reason: '',
                    sidecarMaxChars: 300,
                    afterTokens: hydratedAfterTokens,
                });
                store.updateSpanCard(spanId, {
                    cardContent: hydratedRendered.content,
                    stage: hydratedStage,
                    afterTokens: hydratedAfterTokens,
                });
                missTracker.markSidecarHydrated(spanId);
            } catch (error) {
                emitThrottledWarnings(
                    [`T1 后台异步 sidecar 水合跳过 (${spanId}): ${error?.message || String(error)}`],
                    'tool_loop_sidecar',
                    spanId,
                );
            }
        })().finally(() => {
            pendingSidecars.delete(spanId);
        });
        pendingSidecars.set(spanId, job);
    }

    async function foldForgeT1Span({ spanUnits, spanFacts, targetRange = null, trigger = 'todo-done', scopeSalt = '', phase = 'before_upstream', cfg, store, budget, emergency, requestModel, apiCreds, signal, fetchImpl, warnings }) {
        const beforeTokens = sumUnitTokens(spanUnits);
        const childHashes = spanUnits.map(u => u.unitHash);
        const spanHash = computeSpanHash(1, childHashes, scopeSalt);
        const { altSpanHash, altFirstKey, altKeys } = computeAltSpanMeta(1, spanUnits, childHashes, spanHash, scopeSalt);
        const spanId = makeSpanId(spanHash);

        if (noGainMemory.has(spanHash)) {
            return null;
        }

        // Cache double-check in case another concurrent request already built this exact span.
        const existing = store.lookupBySpanHash(spanHash, { scopeKey: scopeSalt });
        if (existing && existing.cardContent) {
            return {
                capsule: createUnitRangeCapsule({
                    kind: CAPSULE_KINDS.FORGE_TODO,
                    scopeKey: scopeSalt,
                    level: existing.level || 1,
                    mode: existing.mode || 'forge-todo',
                    trigger,
                    spanId: existing.spanId || spanId,
                    spanHash,
                    altSpanHash,
                    firstKey: childHashes[0] || '',
                    altFirstKey,
                    sourceKeys: childHashes,
                    altSourceKeys: altKeys,
                    spanUnits,
                    unitCount: spanUnits.length,
                    coveredUnitCount: spanUnits.length,
                    childSpanIds: [],
                    targetRange,
                    cardContent: existing.cardContent,
                    beforeTokens,
                    afterTokens: existing.afterTokens || estimateTokens(existing.cardContent),
                    gainPolicy: { check: false },
                    alreadyPersisted: true,
                    preferExistingOnConflict: true,
                    label: 'T1 Forge 压缩(复用)',
                }),
                onCommitted: null,
            };
        }

        let stage = buildT1Stage(spanFacts, {
            mode: 'forge-todo',
            beforeTokens,
            unitCount: spanUnits.length,
            sidecarMaxChars: 300,
        });

        // Optional <=300c sidecar note; failure degrades deterministically (Zero-LLM fallback!).
        // In tool_loop hot path (asyncSidecar=true by default), publish deterministic ledger with 0ms wait
        // and hydrate the optional sidecar asynchronously in background for subsequent replays.
        const sidecarModels = resolveModels(cfg, requestModel, true);
        const canRunSidecar = Boolean(sidecarModels.length && apiCreds.apiUrl && apiCreds.apiKey);
        const useAsyncSidecar = phase === 'tool_loop' && cfg.toolLoop?.asyncSidecar !== false;

        if (canRunSidecar && !useAsyncSidecar) {
            try {
                const extraContext = extractSidecarExtraContext(spanUnits, 4000);
                const sidecarPrompt = buildSidecarMessages({
                    stageMarkdown: renderStageMarkdown(stage),
                    extraContext,
                    maxChars: 300,
                    prompts: cfg.prompts,
                });
                const llmRes = await callCompactionModelWithFallback({
                    models: sidecarModels,
                    messages: sidecarPrompt,
                    apiUrl: apiCreds.apiUrl,
                    apiKey: apiCreds.apiKey,
                    timeoutMs: cfg.models.timeoutMs,
                    maxTokens: 2048,
                    maxOutputChars: 1200,
                    signal,
                    breaker: sidecarBreaker,
                    fetchImpl,
                });
                const cleanedNote = normalizeSidecarNote(llmRes.text);
                if (cleanedNote) {
                    stage = attachSidecarNote(stage, {
                        sidecar: cleanedNote,
                        sidecarMaxChars: 300,
                    });
                }
            } catch (error) {
                if (error?.name === 'AbortError' && signal?.aborted) throw error;
                warnings.push(`T1 sidecar 降级为确定性账本: ${error?.message || String(error)}`);
                stage = attachSidecarNote(stage, {
                    sidecar: '',
                    degraded: true,
                    reason: error?.message || 'sidecar-failed',
                });
            }
        }

        const rendered = renderSpanCard({
            spanId,
            level: 1,
            mode: 'forge-todo',
            unitCount: spanUnits.length,
            childSpanIds: [],
            stage,
            beforeTokens,
        });
        const afterTokens = estimateTokens(rendered.content);

        stage = attachSidecarNote(stage, {
            sidecar: stage.sidecar?.text || '',
            degraded: stage.sidecar?.degraded === true,
            reason: stage.sidecar?.reason || '',
            sidecarMaxChars: 300,
            afterTokens,
        });

        const willHydrateAsync = Boolean(canRunSidecar && useAsyncSidecar && !signal?.aborted);
        const capsule = createUnitRangeCapsule({
            kind: CAPSULE_KINDS.FORGE_TODO,
            scopeKey: scopeSalt,
            level: 1,
            mode: 'forge-todo',
            trigger,
            spanId,
            spanHash,
            altSpanHash,
            firstKey: childHashes[0] || '',
            altFirstKey,
            sourceKeys: childHashes,
            altSourceKeys: altKeys,
            spanUnits,
            unitCount: spanUnits.length,
            coveredUnitCount: spanUnits.length,
            childSpanIds: [],
            targetRange,
            cardContent: rendered.content,
            replacement: rendered.message,
            stage,
            beforeTokens,
            afterTokens,
            gainPolicy: {
                check: true,
                minSavedTokens: budget.gainMinSavedTokens,
                minRatio: budget.gainMinRatio,
                emergency,
            },
            rawPayload: buildRawPayload(spanUnits),
            preferExistingOnConflict: true,
            label: 'T1 Forge 压缩',
            meta: { sidecarAsync: willHydrateAsync },
        });

        const onCommitted = willHydrateAsync
            ? (commitRes) => {
                if (commitRes && commitRes.ok && !commitRes.reused && !signal?.aborted) {
                    scheduleAsyncSidecarHydration({
                        spanId: commitRes.span?.spanId || spanId,
                        spanUnits,
                        stage,
                        beforeTokens,
                        cfg,
                        store,
                        sidecarModels,
                        apiCreds,
                        fetchImpl,
                    });
                }
            }
            : null;

        return { capsule, onCommitted };
    }

    async function foldGeneralSpan({ spanUnits, level = 1, childSpanIds = [], targetRange = null, trigger = 'budget-auto', scopeSalt = '', flowlock = false, cfg, store, budget, emergency, requestModel, apiCreds, signal, fetchImpl, warnings }) {
        const beforeTokens = sumUnitTokens(spanUnits);
        const isRecursive = Boolean(level > 1 || childSpanIds.length > 0);
        const childKeys = childSpanIds.length
            ? childSpanIds
            : spanUnits.map(u => (u.isBackendSpan && u.spanMeta?.spanId ? u.spanMeta.spanId : u.unitHash));
        const spanHash = computeSpanHash(level, childKeys, scopeSalt);
        const { altSpanHash, altFirstKey, altKeys } = childSpanIds.length
            ? { altSpanHash: '', altFirstKey: '', altKeys: [] }
            : computeAltSpanMeta(level, spanUnits, childKeys, spanHash, scopeSalt);
        const spanId = makeSpanId(spanHash);
        const capsuleKind = isRecursive
            ? CAPSULE_KINDS.RECURSIVE_MERGE
            : (flowlock ? CAPSULE_KINDS.FLOWLOCK_COMPACT : CAPSULE_KINDS.GENERAL_LLM);
        const modeName = flowlock ? 'flowlock-compact' : 'general-llm';

        if (noGainMemory.has(spanHash)) {
            return null;
        }

        const existing = store.lookupBySpanHash(spanHash, { scopeKey: scopeSalt });
        if (existing && existing.cardContent) {
            return {
                capsule: createUnitRangeCapsule({
                    kind: capsuleKind,
                    scopeKey: scopeSalt,
                    level: existing.level || level,
                    mode: existing.mode || modeName,
                    trigger,
                    spanId: existing.spanId || spanId,
                    spanHash,
                    altSpanHash,
                    firstKey: childKeys[0] || '',
                    altFirstKey,
                    sourceKeys: childKeys,
                    altSourceKeys: altKeys,
                    spanUnits: isRecursive ? null : spanUnits,
                    unitCount: spanUnits.length,
                    coveredUnitCount: spanUnits.length,
                    childSpanIds,
                    isRecursive,
                    targetRange,
                    cardContent: existing.cardContent,
                    beforeTokens,
                    afterTokens: existing.afterTokens || estimateTokens(existing.cardContent),
                    gainPolicy: { check: false },
                    alreadyPersisted: true,
                    preferExistingOnConflict: true,
                    label: 'Mode B 通用压缩(复用)',
                }),
                onCommitted: null,
            };
        }

        const models = resolveModels(cfg, requestModel, false);
        if (!models.length || !apiCreds.apiUrl || !apiCreds.apiKey) {
            warnings.push('Mode B 通用压缩跳过：未配置压缩模型或 API 凭证');
            return null;
        }

        const promptMessages = buildGeneralPhaseMessages({
            units: spanUnits,
            level,
            flowlock,
            maxBlockChars: budget.maxBlockChars,
            wholeUnitsOnly: true,
            allowBlockClip: false,
            prompts: cfg.prompts,
        });
        const initialCoverage = promptMessages?.__compactionCoverage || null;
        if (initialCoverage && initialCoverage.includedUnitCount <= 0) {
            warnings.push(`Mode B 通用压缩跳过：首个原子单元超过单块字符限制（maxBlockChars=${budget.maxBlockChars}），拒绝以残缺输入冒充完整总结`);
            return null;
        }

        let summaryText = '';
        let finalCoverage = initialCoverage;
        try {
            const llmRes = await callCompactionModelWithFallback({
                models,
                messages: promptMessages,
                buildTrimmedMessages: targetChars => buildGeneralPhaseMessages({
                    units: spanUnits,
                    level,
                    flowlock,
                    maxBlockChars: budget.maxBlockChars,
                    maxTranscriptChars: targetChars,
                    shrunkForCapacity: true,
                    wholeUnitsOnly: true,
                    allowBlockClip: false,
                    prompts: cfg.prompts,
                }),
                apiUrl: apiCreds.apiUrl,
                apiKey: apiCreds.apiKey,
                timeoutMs: cfg.models.timeoutMs,
                maxTokens: 4096,
                maxOutputChars: Math.max(2400, budget.maxBlockChars || 6000),
                signal,
                breaker,
                fetchImpl,
            });
            summaryText = llmRes.text;
            if (llmRes.coverage) finalCoverage = llmRes.coverage;
        } catch (error) {
            if (error?.name === 'AbortError' && signal?.aborted) throw error;
            warnings.push(`Mode B 通用压缩降级放行: ${error?.message || String(error)}`);
            return null;
        }

        if (finalCoverage && (finalCoverage.truncatedBlocks > 0 || finalCoverage.includedUnitCount <= 0)) {
            warnings.push('Mode B 通用压缩拒绝提交：模型未收到完整原子单元覆盖，已保留原文');
            return null;
        }

        const coveredUnitCount = finalCoverage
            ? Math.max(0, Math.min(spanUnits.length, Number(finalCoverage.includedUnitCount) || 0))
            : spanUnits.length;
        if (coveredUnitCount <= 0) {
            return null;
        }
        const coveredUnits = coveredUnitCount < spanUnits.length ? spanUnits.slice(0, coveredUnitCount) : spanUnits;
        const effectiveChildSpanIds = childSpanIds.length
            ? childSpanIds.slice(0, coveredUnits.length)
            : [];
        const effectiveBeforeTokens = coveredUnits.length === spanUnits.length ? beforeTokens : sumUnitTokens(coveredUnits);
        const effectiveChildKeys = effectiveChildSpanIds.length
            ? effectiveChildSpanIds
            : coveredUnits.map(u => (u.isBackendSpan && u.spanMeta?.spanId ? u.spanMeta.spanId : u.unitHash));
        const effectiveSpanHash = coveredUnits.length === spanUnits.length
            ? spanHash
            : computeSpanHash(level, effectiveChildKeys, scopeSalt);
        const effectiveAltMeta = effectiveChildSpanIds.length
            ? { altSpanHash: '', altFirstKey: '', altKeys: [] }
            : (coveredUnits.length === spanUnits.length
                ? { altSpanHash, altFirstKey, altKeys }
                : computeAltSpanMeta(level, coveredUnits, effectiveChildKeys, effectiveSpanHash, scopeSalt));
        const effectiveSpanId = coveredUnits.length === spanUnits.length ? spanId : makeSpanId(effectiveSpanHash);
        const effectiveTargetRange = targetRange && Number.isInteger(targetRange.start)
            ? { start: targetRange.start, end: targetRange.start + coveredUnits.length }
            : null;

        if (effectiveSpanHash !== spanHash) {
            if (noGainMemory.has(effectiveSpanHash)) return null;
            const existingCovered = store.lookupBySpanHash(effectiveSpanHash, { scopeKey: scopeSalt });
            if (existingCovered && existingCovered.cardContent) {
                return {
                    capsule: createUnitRangeCapsule({
                        kind: capsuleKind,
                        scopeKey: scopeSalt,
                        level: existingCovered.level || level,
                        mode: existingCovered.mode || modeName,
                        trigger,
                        spanId: existingCovered.spanId || effectiveSpanId,
                        spanHash: effectiveSpanHash,
                        altSpanHash: effectiveAltMeta.altSpanHash,
                        firstKey: effectiveChildKeys[0] || '',
                        altFirstKey: effectiveAltMeta.altFirstKey,
                        sourceKeys: effectiveChildKeys,
                        altSourceKeys: effectiveAltMeta.altKeys,
                        spanUnits: isRecursive ? null : coveredUnits,
                        unitCount: coveredUnits.length,
                        coveredUnitCount: coveredUnits.length,
                        partialCoverage: coveredUnits.length < spanUnits.length,
                        childSpanIds: effectiveChildSpanIds,
                        isRecursive,
                        targetRange: effectiveTargetRange,
                        cardContent: existingCovered.cardContent,
                        beforeTokens: effectiveBeforeTokens,
                        afterTokens: existingCovered.afterTokens || estimateTokens(existingCovered.cardContent),
                        gainPolicy: { check: false },
                        alreadyPersisted: true,
                        preferExistingOnConflict: true,
                        label: 'Mode B 通用压缩(复用)',
                    }),
                    onCommitted: null,
                };
            }
        }

        const totalUnits = coveredUnits.reduce((sum, u) => sum + (u.isBackendSpan ? (u.spanMeta?.unitCount || 1) : 1), 0);
        const rendered = renderSpanCard({
            spanId: effectiveSpanId,
            level,
            mode: modeName,
            unitCount: totalUnits,
            childSpanIds: effectiveChildSpanIds,
            summaryText,
            beforeTokens: effectiveBeforeTokens,
        });
        const afterTokens = estimateTokens(rendered.content);

        return {
            capsule: createUnitRangeCapsule({
                kind: capsuleKind,
                scopeKey: scopeSalt,
                level,
                mode: modeName,
                trigger,
                spanId: effectiveSpanId,
                spanHash: effectiveSpanHash,
                altSpanHash: effectiveAltMeta.altSpanHash,
                firstKey: effectiveChildKeys[0] || '',
                altFirstKey: effectiveAltMeta.altFirstKey,
                sourceKeys: effectiveChildKeys,
                altSourceKeys: effectiveAltMeta.altKeys,
                spanUnits: isRecursive ? null : coveredUnits,
                unitCount: totalUnits,
                coveredUnitCount: coveredUnits.length,
                partialCoverage: coveredUnits.length < spanUnits.length,
                childSpanIds: effectiveChildSpanIds,
                isRecursive,
                targetRange: effectiveTargetRange,
                cardContent: rendered.content,
                replacement: rendered.message,
                stage: null,
                beforeTokens: effectiveBeforeTokens,
                afterTokens,
                gainPolicy: {
                    check: true,
                    minSavedTokens: budget.gainMinSavedTokens,
                    minRatio: budget.gainMinRatio,
                    emergency,
                },
                rawPayload: buildRawPayload(coveredUnits),
                preferExistingOnConflict: true,
                label: 'Mode B 通用压缩',
            }),
            onCommitted: null,
        };
    }

    function scheduleAsyncRecursiveLlmHydration({
        spanId,
        nextLevel,
        childSpanIds,
        childRecords,
        forgeStages,
        deterministicStage,
        maxNarrativeChars,
        totalOrigBeforeTokens,
        totalUnitCount,
        cfg,
        store,
        models,
        apiCreds,
        fetchImpl,
    }) {
        const key = `rec:${spanId}`;
        if (!spanId || pendingSidecars.has(key) || !store || typeof store.updateSpanCard !== 'function') {
            return;
        }
        const job = (async () => {
            try {
                const mergePrompt = buildRecursiveMergeMessages({
                    mergedMarkdown: renderStageMarkdown(deterministicStage),
                    childMarkdowns: childRecords.map(r => r.cardContent),
                    level: nextLevel,
                    maxChars: maxNarrativeChars,
                    prompts: cfg.prompts,
                });
                const llmRes = await callCompactionModelWithFallback({
                    models,
                    messages: mergePrompt,
                    apiUrl: apiCreds.apiUrl,
                    apiKey: apiCreds.apiKey,
                    timeoutMs: cfg.models.timeoutMs,
                    maxTokens: 2048,
                    maxOutputChars: Math.max(1200, maxNarrativeChars * 2),
                    signal: null,
                    breaker,
                    fetchImpl,
                });
                const parsed = parseSupersededIssuesAndCleanBody(llmRes.text);
                const hydratedStage = mergeStages(forgeStages, {
                    supersededOpenIssues: parsed.supersededOpenIssues,
                    sidecar: parsed.narrative,
                    sidecarMaxChars: maxNarrativeChars,
                    beforeTokens: totalOrigBeforeTokens,
                    unitCount: totalUnitCount,
                });
                const hydratedRendered = renderSpanCard({
                    spanId,
                    level: nextLevel,
                    mode: 'forge-todo',
                    unitCount: totalUnitCount,
                    childSpanIds,
                    stage: hydratedStage,
                    beforeTokens: totalOrigBeforeTokens,
                });
                const hydratedAfterTokens = estimateTokens(hydratedRendered.content);
                store.updateSpanCard(spanId, {
                    cardContent: hydratedRendered.content,
                    stage: hydratedStage,
                    afterTokens: hydratedAfterTokens,
                });
                missTracker.markSidecarHydrated(spanId);
            } catch (error) {
                emitThrottledWarnings(
                    [`L${nextLevel} 后台异步递归综述水合跳过 (${spanId}): ${error?.message || String(error)}`],
                    'tool_loop_recursive_llm',
                    spanId,
                );
            }
        })().finally(() => {
            pendingSidecars.delete(key);
        });
        pendingSidecars.set(key, job);
    }

    async function mergeRecursiveSpanGroup({ spanUnits, targetRange = null, trigger = 'recursive-merge', scopeSalt = '', phase = 'before_upstream', totalTokens = 0, cfg, store, budget, emergency, flowlock, requestModel, apiCreds, signal, fetchImpl, warnings }) {
        const childRecords = spanUnits.map(u => store.getSpan(u.spanMeta.spanId, { scopeKey: scopeSalt })).filter(Boolean);
        if (childRecords.length !== spanUnits.length) {
            return null;
        }
        const maxChildLevel = Math.max(...childRecords.map(r => Number(r.level) || 1));
        const nextLevel = maxChildLevel + 1;
        if (nextLevel > cfg.recursive.maxDepth) return null;

        const childSpanIds = childRecords.map(r => r.spanId);
        const spanHash = computeSpanHash(nextLevel, childSpanIds, scopeSalt);
        const spanId = makeSpanId(spanHash);

        if (noGainMemory.has(spanHash)) return null;

        const beforeCardTokens = sumUnitTokens(spanUnits);
        const existing = store.lookupBySpanHash(spanHash, { scopeKey: scopeSalt });
        if (existing && existing.cardContent) {
            return {
                capsule: createUnitRangeCapsule({
                    kind: CAPSULE_KINDS.RECURSIVE_MERGE,
                    scopeKey: scopeSalt,
                    level: existing.level || nextLevel,
                    mode: existing.mode || 'forge-todo',
                    trigger,
                    spanId: existing.spanId || spanId,
                    spanHash,
                    firstKey: childSpanIds[0] || '',
                    sourceKeys: childSpanIds,
                    unitCount: spanUnits.length,
                    coveredUnitCount: childSpanIds.length,
                    childSpanIds,
                    isRecursive: true,
                    targetRange,
                    cardContent: existing.cardContent,
                    beforeTokens: beforeCardTokens,
                    afterTokens: existing.afterTokens || estimateTokens(existing.cardContent),
                    gainPolicy: { check: false },
                    alreadyPersisted: true,
                    preferExistingOnConflict: true,
                    label: `L${nextLevel} 递归归并(复用)`,
                }),
                onCommitted: null,
            };
        }

        const forgeStages = childRecords.map(r => r.stage).filter(s => s && s.mode === 'forge-todo');
        const totalOrigBeforeTokens = childRecords.reduce((sum, r) => sum + (Number(r.beforeTokens) || 0), 0);
        const totalUnitCount = childRecords.reduce((sum, r) => sum + (Number(r.unitCount) || 1), 0);

        // P3: Pre-LLM worthiness check & zero-cost deterministic trial merge BEFORE paying for LLM!
        const worthiness = evaluateRecursiveMergeWorthiness({
            childRecords,
            forgeStages,
            beforeCardTokens,
            totalOrigBeforeTokens,
            totalUnitCount,
            nextLevel,
            spanId,
            childSpanIds,
            totalTokens,
            budget,
            emergency,
            phase,
            cfg,
        });
        if (!worthiness.worthMerging) {
            return null;
        }

        if (forgeStages.length === childRecords.length) {
            const maxNarrativeChars = worthiness.maxNarrativeChars || Math.min(1200, Math.max(240, Math.floor(beforeCardTokens * 1.1)));
            let merged = worthiness.deterministicStage || mergeStages(forgeStages, {
                sidecarMaxChars: maxNarrativeChars,
                beforeTokens: totalOrigBeforeTokens,
                unitCount: totalUnitCount,
            });
            let rendered = worthiness.deterministicRendered || renderSpanCard({
                spanId,
                level: nextLevel,
                mode: 'forge-todo',
                unitCount: totalUnitCount,
                childSpanIds,
                stage: merged,
                beforeTokens: totalOrigBeforeTokens,
            });
            let afterTokens = worthiness.deterministicAfterTokens || estimateTokens(rendered.content);
            const models = resolveModels(cfg, requestModel, false);
            const canCallLlm = Boolean(models.length && apiCreds.apiUrl && apiCreds.apiKey);
            let asyncRecursiveHydration = false;

            if (canCallLlm && worthiness.shouldCallLlm && worthiness.llmStrategy === 'sync-llm') {
                try {
                    const mergePrompt = buildRecursiveMergeMessages({
                        mergedMarkdown: renderStageMarkdown(merged),
                        childMarkdowns: childRecords.map(r => r.cardContent),
                        level: nextLevel,
                        maxChars: maxNarrativeChars,
                        prompts: cfg.prompts,
                    });
                    const llmRes = await callCompactionModelWithFallback({
                        models,
                        messages: mergePrompt,
                        apiUrl: apiCreds.apiUrl,
                        apiKey: apiCreds.apiKey,
                        timeoutMs: cfg.models.timeoutMs,
                        maxTokens: 2048,
                        maxOutputChars: Math.max(1200, maxNarrativeChars * 2),
                        signal,
                        breaker,
                        fetchImpl,
                    });
                    const parsed = parseSupersededIssuesAndCleanBody(llmRes.text);
                    merged = mergeStages(forgeStages, {
                        supersededOpenIssues: parsed.supersededOpenIssues,
                        sidecar: parsed.narrative,
                        sidecarMaxChars: maxNarrativeChars,
                        beforeTokens: totalOrigBeforeTokens,
                        unitCount: totalUnitCount,
                    });
                    rendered = renderSpanCard({
                        spanId,
                        level: nextLevel,
                        mode: 'forge-todo',
                        unitCount: totalUnitCount,
                        childSpanIds,
                        stage: merged,
                        beforeTokens: totalOrigBeforeTokens,
                    });
                    afterTokens = estimateTokens(rendered.content);
                } catch (error) {
                    if (error?.name === 'AbortError' && signal?.aborted) throw error;
                    warnings.push(`L${nextLevel} 递归综述降级为确定性代数归并: ${error?.message || String(error)}`);
                }
            } else if (canCallLlm && worthiness.shouldCallLlm && worthiness.llmStrategy === 'async-zero-wait' && !signal?.aborted) {
                asyncRecursiveHydration = true;
            }

            return {
                capsule: createUnitRangeCapsule({
                    kind: CAPSULE_KINDS.RECURSIVE_MERGE,
                    scopeKey: scopeSalt,
                    level: nextLevel,
                    mode: 'forge-todo',
                    trigger,
                    spanId,
                    spanHash,
                    firstKey: childSpanIds[0] || '',
                    sourceKeys: childSpanIds,
                    spanLength: childSpanIds.length,
                    unitCount: totalUnitCount,
                    coveredUnitCount: childSpanIds.length,
                    childSpanIds,
                    isRecursive: true,
                    targetRange,
                    cardContent: rendered.content,
                    replacement: rendered.message,
                    stage: merged,
                    beforeTokens: totalOrigBeforeTokens,
                    afterTokens,
                    gainPolicy: {
                        check: true,
                        compareBeforeTokens: beforeCardTokens,
                        requireStrictShrinkOnly: true,
                        emergency,
                    },
                    rawPayload: {
                        recursive: true,
                        level: nextLevel,
                        childSpanIds,
                        unitCount: totalUnitCount,
                    },
                    preferExistingOnConflict: true,
                    label: `L${nextLevel} 递归归并`,
                    meta: {
                        beforeTokens: beforeCardTokens,
                        llmStrategy: worthiness.llmStrategy,
                        recursiveAsyncLlm: asyncRecursiveHydration,
                    },
                }),
                onCommitted: (asyncRecursiveHydration
                    ? (committed) => {
                        if (!committed.reused) {
                            scheduleAsyncRecursiveLlmHydration({
                                spanId,
                                nextLevel,
                                childSpanIds,
                                childRecords,
                                forgeStages,
                                deterministicStage: merged,
                                maxNarrativeChars,
                                totalOrigBeforeTokens,
                                totalUnitCount,
                                cfg,
                                store,
                                models,
                                apiCreds,
                                fetchImpl,
                            });
                        }
                    }
                    : null),
            };
        }

        // General / mixed recursive merge -> Mode B LLM over child span cards.
        return foldGeneralSpan({
            spanUnits,
            level: nextLevel,
            childSpanIds,
            targetRange,
            trigger,
            scopeSalt,
            flowlock,
            cfg,
            store,
            budget,
            emergency: true, // Recursive merge of already-compressed cards accepts smaller net shrink as long as after < before
            requestModel,
            apiCreds,
            signal,
            fetchImpl,
            warnings,
        });
    }

    /**
     * P1-6 Oversized single-unit escape hatch (Zero-LLM, 100% lossless via archiveStore,
     * preserves Native FC tool_call_id pairing & turn roles).
     */
    function tryShrinkOversizedSingleUnit({ units, scopeSalt, store, budget, limit, minTokensOverride = 0, warnings = null }) {
        // Trigger only for truly monstrous single payloads (>= 12K tokens by default, or explicit >= 4K override)
        // so normal small-window / 503-fallback / contextBudget-observe messages are never hijacked.
        const thresholdTokens = minTokensOverride > 0
            ? Math.max(4000, Math.floor(minTokensOverride))
            : Math.max(
                12000,
                Math.min(
                    Number(budget.recentTailMaxTokens) || 20000,
                    Math.floor((Number(budget.autoCompactTokens) || Math.floor(limit * 0.85)) * 0.45),
                ),
            );

        let bestUnitIdx = -1;
        let bestMsgIdx = -1;
        let bestMsgTokens = 0;

        for (let uIdx = 0; uIdx < units.length; uIdx++) {
            const u = units[uIdx];
            if (!u || u.kind === 'system' || u.isBackendSpan || u.kind === 'frontend-checkpoint' || u.hasMedia) {
                continue;
            }
            if ((Number(u.estimatedTokens) || 0) < thresholdTokens) continue;
            for (let mIdx = 0; mIdx < u.messages.length; mIdx++) {
                const msg = u.messages[mIdx];
                if (!msg || msg.role === 'system') continue;
                // In fc-exchange, never mutate assistant(tool_calls) structure; shrink oversized tool results or huge text.
                if (u.kind === 'fc-exchange' && msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0 && !msg.content) {
                    continue;
                }
                const text = flattenMessageContent(msg.content);
                if (!text || text.length < 4000 || OVERSIZED_MARKER_RE.test(text)) continue;
                const msgTokens = estimateTokens(text);
                if (msgTokens >= thresholdTokens && msgTokens > bestMsgTokens) {
                    bestMsgTokens = msgTokens;
                    bestUnitIdx = uIdx;
                    bestMsgIdx = mIdx;
                }
            }
        }

        if (bestUnitIdx < 0 || bestMsgIdx < 0) return null;

        const targetUnit = units[bestUnitIdx];
        const origMsg = targetUnit.messages[bestMsgIdx];
        const fullText = flattenMessageContent(origMsg.content);
        const spanHash = computeSpanHash(1, [`oversized:${targetUnit.unitHash}:${bestMsgIdx}`], scopeSalt);
        const spanId = makeSpanId(spanHash);

        const existing = store.lookupBySpanHash(spanHash, { scopeKey: scopeSalt });
        const previewText = existing?.cardContent || buildOversizedPreviewText(fullText, {
            spanId,
            beforeTokens: bestMsgTokens,
        });
        const afterTokens = estimateTokens(previewText);
        if (!existing && afterTokens >= bestMsgTokens * 0.85) return null;

        const capsule = createMessagePatchCapsule({
            kind: CAPSULE_KINDS.OVERSIZED_ESCAPE,
            scopeKey: scopeSalt,
            level: 1,
            mode: 'oversized-escape',
            trigger: 'oversized-escape',
            allOrNothing: true,
            preferExistingOnConflict: true,
            label: '2E 超大载荷逃生舱',
            patches: [{
                unitIdx: bestUnitIdx,
                expectedUnitHash: targetUnit.unitHash,
                msgIdx: bestMsgIdx,
                expectedRole: origMsg.role,
                expectedToolCallId: origMsg.tool_call_id || null,
                expectedContentHash: computeContentFingerprint(fullText),
                spanId,
                spanHash,
                mode: 'oversized-escape',
                beforeTokens: bestMsgTokens,
                afterTokens,
                replacementContent: previewText,
                rawPayload: {
                    oversized: true,
                    role: origMsg.role,
                    tool_call_id: origMsg.tool_call_id || null,
                    messages: [origMsg],
                    canonicalText: fullText,
                },
                label: '2E 超大载荷逃生舱',
            }],
        });

        const committed = commitCompactionCapsule(capsule, { units, store, warnings });
        if (!committed.ok) return null;
        return {
            messages: committed.messages,
            span: committed.span,
        };
    }

    /**
     * Zero-LLM Algebraic Read Reduction (Read-Before-Edit & Duplicate-Read Superseding):
     * At high watermark (before 45s LLM general compaction), losslessly archive stale ReadCode
     * outputs whose (projectId, path) was later mutated by a successful EditCode/CreateFile/RemoveFile
     * or re-read in a later ReadCode, replacing them in-place with a 1-line archive pointer while
     * keeping tool_call_id pairing 100% intact.
     */
    function parseReadScope(args) {
        if (!args || typeof args !== 'object') return null;
        const multiTarget = Boolean(
            (Array.isArray(args.paths) && args.paths.length > 0)
            || (typeof args.paths === 'string' && args.paths.trim())
            || (typeof args.glob === 'string' && args.glob.trim())
        );
        const raw = String(args.path || args.from || args.file_path || '').trim();
        if (!raw) return null;

        const basePath = raw.split(/[:#]/)[0].trim().replace(/\\/g, '/');
        if (!basePath) return null;
        const proj = String(args.projectId || '').trim();
        const key = `${proj}\0${basePath}`;

        const parsed = parsePathAndRange(args);
        const hashIdx = raw.indexOf('#');
        const inlineSymbol = hashIdx >= 0 ? raw.slice(hashIdx + 1).trim() : '';
        const explicitSymbol = typeof args.symbol === 'string' ? args.symbol.trim() : '';
        const symbol = explicitSymbol || inlineSymbol || '';
        const find = typeof args.find === 'string' ? args.find.trim() : '';
        const linesRaw = typeof args.lines === 'string' ? args.lines.trim() : '';
        const tailMatch = /^tail:(\d+)$/i.exec(linesRaw) || /:tail:(\d+)$/i.exec(raw);
        const tailLines = tailMatch ? Math.max(1, Number(tailMatch[1])) : 0;

        let kind = 'full';
        let range = parsed?.range || null;
        if (multiTarget) {
            kind = 'multi';
        } else if (find) {
            kind = 'find';
        } else if (symbol) {
            kind = 'symbol';
        } else if (tailLines > 0) {
            kind = 'tail';
        } else if (range) {
            kind = 'lines';
        }

        return {
            key,
            path: basePath,
            kind,
            range,
            symbol,
            find,
            tailLines,
            multiTarget,
        };
    }

    function doesReadSubsume(laterScope, earlierScope) {
        if (!laterScope || !earlierScope) return false;
        if (laterScope.key !== earlierScope.key) return false;
        if (laterScope.multiTarget || earlierScope.multiTarget) return false;
        if (laterScope.find || earlierScope.find) {
            if (!laterScope.find || !earlierScope.find || laterScope.find !== earlierScope.find) return false;
            if (laterScope.range && earlierScope.range) {
                return laterScope.range[0] <= earlierScope.range[0] && laterScope.range[1] >= earlierScope.range[1];
            }
            return !laterScope.range;
        }
        if (laterScope.kind === 'full') return true;
        if (laterScope.kind === 'lines' && earlierScope.kind === 'lines' && laterScope.range && earlierScope.range) {
            return laterScope.range[0] <= earlierScope.range[0] && laterScope.range[1] >= earlierScope.range[1];
        }
        if (laterScope.kind === 'symbol' && earlierScope.kind === 'symbol') {
            return Boolean(laterScope.symbol) && laterScope.symbol === earlierScope.symbol;
        }
        if (laterScope.kind === 'tail' && earlierScope.kind === 'tail') {
            return laterScope.tailLines >= earlierScope.tailLines;
        }
        return false;
    }

    function extractMutatedPathKeys(cmd, args) {
        if (!args || typeof args !== 'object') return [];
        const proj = String(args.projectId || '').trim();
        const keys = new Set();
        const addRaw = raw => {
            const p = String(raw || '').trim().split(/[:#]/)[0].trim().replace(/\\/g, '/');
            if (p) keys.add(`${proj}\0${p}`);
        };
        addRaw(args.path);
        addRaw(args.from);
        addRaw(args.to);
        addRaw(args.file_path);
        if (Array.isArray(args.paths)) {
            for (const item of args.paths) addRaw(item);
        } else if (typeof args.paths === 'string' && args.paths.trim()) {
            for (const item of args.paths.split(/[\r\n,]+/)) addRaw(item);
        }
        if (cmd === 'editcode' && Array.isArray(args.files)) {
            for (const f of args.files) {
                if (f && typeof f === 'object') addRaw(f.path);
            }
        }
        return [...keys];
    }

    function tryAlgebraicReadReduction({ units, protectedEnd, scopeSalt, store, warnings = null }) {
        const limitEnd = Math.min(units.length, Math.max(0, Number(protectedEnd) || 0));
        if (limitEnd < 2) return null;

        const MUTATE_CMDS = new Set(['editcode', 'createfile', 'removefile', 'movefile', 'movecode', 'writefile', 'replace_file_content']);
        const latestMutateByKey = new Map();
        const readsByKey = new Map();
        const readEntries = [];

        for (let uIdx = 0; uIdx < units.length; uIdx++) {
            const u = units[uIdx];
            if (!u || u.kind !== 'fc-exchange' || u.isBackendSpan || u.protected) continue;
            const pairs = pairUnitCallsAndResults(u);
            for (let cIdx = 0; cIdx < pairs.length; cIdx++) {
                const { call: tc, result } = pairs[cIdx];
                const args = tc?.args && typeof tc.args === 'object' ? tc.args : null;
                const cmd = String(tc?.command || args?.command || '').trim().toLowerCase();
                if (!cmd || !args) continue;

                const verdict = isResultSuccess(result);
                if (MUTATE_CMDS.has(cmd)) {
                    // Only a verified successful mutation can invalidate prior reads!
                    if (verdict !== true) continue;
                    const mutatedKeys = extractMutatedPathKeys(cmd, args);
                    for (const key of mutatedKeys) {
                        latestMutateByKey.set(key, uIdx);
                    }
                } else if (cmd === 'readcode') {
                    const scope = parseReadScope(args);
                    if (!scope || scope.multiTarget) continue;
                    const rawResText = typeof result === 'string'
                        ? result
                        : String(result?.text ?? result?.output ?? result?.content ?? '');
                    const hasReadablePayload = rawResText.trim().length > 0
                        && !SUPERSEDED_READ_MARKER_RE.test(rawResText)
                        && !OVERSIZED_MARKER_RE.test(rawResText);
                    if (verdict !== false && hasReadablePayload) {
                        let list = readsByKey.get(scope.key);
                        if (!list) { list = []; readsByKey.set(scope.key, list); }
                        list.push({ uIdx, scope });
                    }
                    if (uIdx < limitEnd) {
                        readEntries.push({
                            uIdx,
                            callId: tc.callId || tc.id || '',
                            key: scope.key,
                            path: scope.path,
                            range: scope.range || null,
                            scope,
                        });
                    }
                }
            }
        }

        if (readEntries.length === 0) return null;

        const targetsByUnit = new Map();
        for (const entry of readEntries) {
            const lastMut = latestMutateByKey.get(entry.key);
            let reason = '';
            if (lastMut !== undefined && lastMut > entry.uIdx) {
                reason = 'superseded-by-edit';
            } else {
                const laterReads = readsByKey.get(entry.key) || [];
                for (let i = laterReads.length - 1; i >= 0; i--) {
                    const lr = laterReads[i];
                    if (lr.uIdx <= entry.uIdx) break;
                    if (doesReadSubsume(lr.scope, entry.scope)) {
                        reason = 'duplicate-read';
                        break;
                    }
                }
            }
            if (!reason) continue;
            let list = targetsByUnit.get(entry.uIdx);
            if (!list) { list = []; targetsByUnit.set(entry.uIdx, list); }
            list.push({ ...entry, reason });
        }
        if (targetsByUnit.size === 0) return null;

        const candidatePatches = [];
        let candidateSaved = 0;

        for (let uIdx = 0; uIdx < units.length; uIdx++) {
            const u = units[uIdx];
            const unitTargets = targetsByUnit.get(uIdx);
            if (!unitTargets || unitTargets.length === 0) continue;

            const byCallId = new Map();
            for (const t of unitTargets) {
                if (t.callId) byCallId.set(t.callId, t);
            }
            const totalCallsInUnit = Array.isArray(u.toolCalls) ? u.toolCalls.length : 0;
            const totalToolMsgsInUnit = u.messages.filter(m => m && m.role === 'tool').length;

            for (let mIdx = 0; mIdx < u.messages.length; mIdx++) {
                const msg = u.messages[mIdx];
                if (msg && msg.role === 'tool' && typeof msg.content === 'string' && msg.content.length >= 2000 && !SUPERSEDED_READ_MARKER_RE.test(msg.content) && !OVERSIZED_MARKER_RE.test(msg.content)) {
                    // Strict callId binding: NEVER fall back to unitTargets[0] when msg.tool_call_id is present
                    // or when the unit has multiple parallel tool calls (e.g. ReadCode + Bash).
                    let matched = null;
                    if (msg.tool_call_id) {
                        matched = byCallId.get(msg.tool_call_id) || null;
                    } else if (totalCallsInUnit === 1 && totalToolMsgsInUnit === 1 && unitTargets.length === 1) {
                        matched = unitTargets[0];
                    }
                    if (matched) {
                        const fullText = msg.content;
                        const beforeTokens = estimateTokens(fullText);
                        const spanHash = computeSpanHash(1, [`sup-read:${u.unitHash}:${mIdx}`], scopeSalt);
                        const spanId = makeSpanId(spanHash);
                        const pointer = `[VCP-BCMP-SUP:${spanId}] ReadCode(${matched.path}) 已过时（${matched.reason}），原文约 ${beforeTokens} tokens 已无损归档；需核对旧版本时请调 ReadCompacted("${spanId}")。`;
                        const afterTokens = estimateTokens(pointer);
                        if (beforeTokens - afterTokens >= 200) {
                            candidateSaved += (beforeTokens - afterTokens);
                            candidatePatches.push({
                                unitIdx: uIdx,
                                expectedUnitHash: u.unitHash,
                                msgIdx: mIdx,
                                expectedRole: msg.role,
                                expectedToolCallId: msg.tool_call_id || null,
                                expectedContentHash: computeContentFingerprint(fullText),
                                spanId,
                                spanHash,
                                mode: 'algebraic-read-reduce',
                                beforeTokens,
                                afterTokens,
                                replacementContent: pointer,
                                rawPayload: { canonicalText: fullText, messages: [msg] },
                                label: '代数归约',
                                meta: { pathKey: matched.key, range: matched.range || null },
                            });
                        }
                    }
                }
            }
        }

        if (candidatePatches.length === 0 || candidateSaved < 400) return null;

        const capsule = createMessagePatchCapsule({
            kind: CAPSULE_KINDS.ALGEBRAIC_READ_REDUCE,
            scopeKey: scopeSalt,
            level: 1,
            mode: 'algebraic-read-reduce',
            trigger: 'algebraic-read-reduce',
            allOrNothing: false,
            preferExistingOnConflict: true,
            label: '代数归约',
            patches: candidatePatches,
        });
        const committed = commitCompactionCapsule(capsule, { units, store, warnings });
        if (!committed.ok || !Array.isArray(committed.appliedPatches) || committed.appliedPatches.length === 0) {
            return null;
        }
        const actualSaved = (committed.span.beforeTokens || 0) - (committed.span.afterTokens || 0);
        if (actualSaved < 400) return null;

        const lastApplied = committed.appliedPatches[committed.appliedPatches.length - 1];
        const reducedItems = committed.appliedPatches.map(p => ({
            spanId: p.spanId,
            pathKey: p.meta?.pathKey || '',
            range: p.meta?.range || null,
        }));
        return {
            messages: committed.messages,
            reducedItems,
            span: {
                ...committed.span,
                spanId: lastApplied.spanId,
                reducedCount: committed.appliedPatches.length,
            },
        };
    }

    async function compactMessages({
        messages,
        phase = 'before_upstream',
        limit = 1_000_000,
        flowlock = false,
        requestId = null,
        sessionId = '',
        model = '',
        recursionDepth = 0,
        signal = null,
        configPath = engineOptions.configPath,
        configOverride = engineOptions.configOverride || null,
        disabled = false,
        handoffReady = false,
        force = false,
        apiUrl = '',
        apiKey = '',
        usage = null,
        fetchImpl = engineOptions.fetchImpl,
    } = {}) {
        const startedAt = Date.now();
        const emptyResult = (reason, resolvedMode = 'off') => ({
            messages,
            changed: false,
            stats: {
                phase,
                requestId,
                mode: resolvedMode,
                applied: false,
                wouldCompact: false,
                skipped: true,
                reason,
                usageSource: 'estimate',
                promptTokens: null,
                cachedTokens: null,
                calibrationRatio: 1,
                replayedSpans: [],
                createdSpans: [],
                warnings: [],
                beforeTokens: 0,
                afterTokens: 0,
                rawBeforeTokens: 0,
                rawAfterTokens: 0,
            },
        });

        if (!Array.isArray(messages) || messages.length === 0) {
            return emptyResult('empty-messages');
        }
        if (disabled === true) {
            return emptyResult('request-disabled', 'off');
        }

        const cfg = loadBackendCompactionConfig({
            repoRoot: engineOptions.repoRoot,
            configPath,
            override: configOverride,
            seedIfMissing: engineOptions.seedIfMissing,
        });
        const mode = cfg.mode || (cfg.enabled ? 'on' : 'off');
        if (!cfg.enabled || mode === 'off') {
            return emptyResult('disabled', 'off');
        }
        if (phase === 'tool_loop' && !cfg.toolLoop.enabled) {
            return emptyResult('tool-loop-disabled', mode);
        }
        if (phase === 'tool_loop' && handoffReady === true) {
            return emptyResult('handoff-gate-ready', mode);
        }

        const isForced = Boolean(force === true && mode === 'on');
        const warnings = [];
        const store = getStore(cfg);
        const telemetry = getTelemetryLogger(cfg);
        const apiCreds = resolveApiCredentials(cfg, { apiUrl, apiKey });
        const scopeSalt = computeScopeSalt(messages, sessionId);
        if (isForced && scopeSalt && inFlightForcedCompactions.has(scopeSalt)) {
            return {
                messages,
                changed: false,
                stats: {
                    ...emptyResult('already-running', mode).stats,
                    scopeSalt,
                },
            };
        }
        const forceLockKey = (isForced && scopeSalt) ? scopeSalt : '';
        if (forceLockKey) {
            inFlightForcedCompactions.set(forceLockKey, requestId || `manual-${startedAt}`);
        }
        try {
        const segOpts = {
            store,
            scopeKey: scopeSalt,
        };
        const initialUnits = segmentAtomicUnits(messages, segOpts);
        const initialTokens = sumUnitTokens(initialUnits);
        const missSessionKey = sessionId || scopeSalt;
        if (missSessionKey) {
            const missSignals = missTracker.observeUnits(missSessionKey, initialUnits);
            for (const sig of missSignals) {
                telemetry.record({
                    event: 'miss_signal',
                    mode,
                    phase,
                    requestId,
                    sessionId,
                    scopeSalt,
                    model,
                    ...sig,
                });
            }
        }
        const initialHasNativeFc = initialUnits.some(u => u.hasNativeFc);
        const initialBudget = resolveCompactionBudget({ limit, hasNativeFc: initialHasNativeFc, config: cfg });

        const reqCtx = getOrCreateRequestContext(requestId);
        if (reqCtx) {
            reqCtx.mode = mode;
            reqCtx.lastConfig = cfg;
            reqCtx.turnCount += 1;
            if (sessionId) reqCtx.sessionId = sessionId;
            if (scopeSalt) reqCtx.scopeSalt = scopeSalt;
            if (model) reqCtx.model = model;
            if (!reqCtx.prefetchState && scopeSalt && cfg.asyncPrefetch?.enabled) {
                pruneDetachedPrefetches();
                const carried = detachedPrefetches.get(scopeSalt);
                if (carried?.state && (carried.state.status === 'running' || (carried.state.status === 'ready' && !carried.state.adopted && !carried.state.persistedInStore))) {
                    carried.state.carriedFromPrevious = true;
                    carried.state.detached = false;
                    reqCtx.prefetchState = carried.state;
                    detachedPrefetches.delete(scopeSalt);
                }
            }
        }

        let activeUsageInfo = null;
        const directPromptTokens = promptTokensFromUsage(usage);
        if (directPromptTokens !== null) {
            const refMsgEst = reqCtx && reqCtx.lastOutboundEstimate > 0
                ? reqCtx.lastOutboundEstimate
                : initialTokens;
            activeUsageInfo = {
                promptTokens: directPromptTokens,
                cachedTokens: cachedTokensFromUsage(usage),
                actualModel: reqCtx?.actualModel || model || '',
                referenceEstimateTokens: refMsgEst,
                referenceMessageEstimateTokens: refMsgEst,
                toolOverheadEstimateTokens: reqCtx?.lastToolOverheadEstimate || 0,
                dispatchSeq: reqCtx?.dispatchSeq || 0,
                usageSeq: reqCtx?.usageSeq || 0,
                updatedAt: Date.now(),
            };
            if (reqCtx) reqCtx.usageInfo = activeUsageInfo;
        } else if (reqCtx?.usageInfo && Number.isFinite(reqCtx.usageInfo.promptTokens) && reqCtx.usageInfo.promptTokens > 0) {
            const refMsgEst = reqCtx.usageInfo.referenceMessageEstimateTokens > 0
                ? reqCtx.usageInfo.referenceMessageEstimateTokens
                : (reqCtx.usageInfo.referenceEstimateTokens > 0 ? reqCtx.usageInfo.referenceEstimateTokens : initialTokens);
            activeUsageInfo = {
                ...reqCtx.usageInfo,
                referenceEstimateTokens: refMsgEst,
                referenceMessageEstimateTokens: refMsgEst,
                toolOverheadEstimateTokens: Number(reqCtx.usageInfo.toolOverheadEstimateTokens) || reqCtx.lastToolOverheadEstimate || 0,
            };
        }

        const initialCal = calibrateTokens(initialTokens, activeUsageInfo);
        const initialCalibratedTokens = initialCal.tokens;
        const usageSource = initialCal.usageSource;
        const calibrationRatio = Number(initialCal.calibrationRatio.toFixed(4));
        const promptTokens = activeUsageInfo?.promptTokens ?? null;
        const cachedTokens = activeUsageInfo?.cachedTokens ?? null;

        // Pass 1: 0ms Text-Phase Recursive Replay (zero LLM cost, works across any frontend,
        // scoped by session/Genesis salt to prevent cross-session cache bleed).
        // 未曾实际采纳的离线 async-prefetch 预备卡（staged=true）仅在越过水位线或强制压缩时才允许
        // 0ms 秒换上线并升级为已激活态（staged=false），严禁在低水位偷跑插进前置历史劈爆热缓存。
        const pass1Budget = resolveCompactionBudget({ limit, hasNativeFc: initialHasNativeFc, config: cfg });
        const allowStagedReplay = Boolean(
            isForced
            || initialCalibratedTokens >= pass1Budget.autoCompactTokens
            || initialCalibratedTokens >= pass1Budget.emergencyTokens
        );
        const replayRes = replayCachedSpans(messages, store, {
            maxDepth: cfg.recursive.maxDepth,
            minProtectedTailUnits: 1,
            scopeSalt,
            sessionId,
            initialUnits,
            allowStaged: allowStagedReplay,
            activateStaged: mode === 'on',
        });
        let working = replayRes.messages;
        let workingUnits = Array.isArray(replayRes.units) ? replayRes.units : initialUnits;
        const replayedSpans = replayRes.replayedSpans || [];
        const createdSpans = [];

        if (mode === 'observe') {
            const observeUnits = workingUnits;
            const observeRawTokens = sumUnitTokens(observeUnits);
            const observeCal = calibrateTokens(observeRawTokens, activeUsageInfo);
            const observeHasNativeFc = observeUnits.some(u => u.hasNativeFc);
            const observeBudget = resolveCompactionBudget({ limit, hasNativeFc: observeHasNativeFc, config: cfg });
            const observeEmergency = observeCal.tokens >= observeBudget.emergencyTokens;
            const plan = evaluateObserveDecisions({
                units: observeUnits,
                totalTokens: observeCal.tokens,
                budget: observeBudget,
                emergency: observeEmergency,
                cfg,
                phase,
                replayedSpans,
                limit,
            });
            if (reqCtx) reqCtx.lastOutboundEstimate = initialTokens;
            const observeReason = plan.wouldCompact ? 'observe-would-compact' : 'observe-no-op';
            telemetry.record({
                event: 'decision',
                mode: 'observe',
                phase,
                requestId,
                sessionId,
                scopeSalt,
                model,
                actualModel: reqCtx?.actualModel || '',
                usageSource,
                limit: observeBudget.limit,
                autoCompactTokens: observeBudget.autoCompactTokens,
                beforeTokens: initialCalibratedTokens,
                afterTokens: initialCalibratedTokens,
                rawBeforeTokens: initialTokens,
                rawAfterTokens: initialTokens,
                savedTokens: 0,
                savedRatio: 0,
                usageRatio: observeBudget.limit > 0 ? initialCalibratedTokens / observeBudget.limit : null,
                promptTokens,
                cachedTokens,
                calibrationRatio,
                replayedCount: replayedSpans.length,
                createdCount: 0,
                warningCount: warnings.length,
                unitCount: initialUnits.length,
                messageCount: messages.length,
                changed: false,
                applied: false,
                wouldCompact: plan.wouldCompact,
                plannedTriggers: plan.plannedTriggers,
                skipped: false,
                emergency: observeEmergency,
                flowlock: Boolean(flowlock),
                hasNativeFc: observeHasNativeFc,
                reason: observeReason,
                durationMs: Date.now() - startedAt,
            });
            return {
                messages,
                changed: false,
                stats: {
                    phase,
                    requestId,
                    recursionDepth,
                    mode: 'observe',
                    applied: false,
                    wouldCompact: plan.wouldCompact,
                    plannedTriggers: plan.plannedTriggers,
                    skipped: false,
                    reason: observeReason,
                    usageSource,
                    promptTokens,
                    cachedTokens,
                    calibrationRatio,
                    limit: observeBudget.limit,
                    autoCompactTokens: observeBudget.autoCompactTokens,
                    replayedSpans,
                    createdSpans: [],
                    warnings,
                    beforeTokens: initialCalibratedTokens,
                    afterTokens: initialCalibratedTokens,
                    rawBeforeTokens: initialTokens,
                    rawAfterTokens: initialTokens,
                    savedTokens: 0,
                },
            };
        }

        // Pass 2: Incremental folding + recursive level-up + oversized single-unit escape hatch.
        const maxIterations = Math.max(2, cfg.recursive.maxDepth + 2);
        for (let iter = 0; iter < maxIterations; iter++) {
            if (signal?.aborted) break;
            const units = iter === 0 && Array.isArray(workingUnits)
                ? workingUnits
                : segmentAtomicUnits(working, segOpts);
            workingUnits = units;
            const rawTotalTokens = sumUnitTokens(units);
            const iterCal = calibrateTokens(rawTotalTokens, activeUsageInfo);
            const totalTokens = iterCal.tokens;
            const hasNativeFc = units.some(u => u.hasNativeFc);
            const budget = resolveCompactionBudget({ limit, hasNativeFc, config: cfg });
            const emergency = totalTokens >= budget.emergencyTokens;
            let didFoldThisIter = false;

            // 2A. T2 Recursive merge: aligned with DSH compaction — when onlyOverWatermark=true (default),
            // already-folded T1 cards stay untouched at low watermark to preserve 100% KV Prefix Cache,
            // and only merge into L2+ once totalTokens >= autoCompactTokens (or onlyOverWatermark=false).
            const allowRecursiveNow = isForced || !cfg.recursive.onlyOverWatermark || totalTokens >= budget.autoCompactTokens;
            const spanRuns = allowRecursiveNow
                ? findFoldableRuns(units, {
                    endLimit: Math.max(0, units.length - 1),
                    spansOnly: true,
                })
                : [];
            for (const run of spanRuns) {
                if (!isForced && run.end - run.start < cfg.recursive.fanIn && totalTokens < budget.autoCompactTokens) {
                    continue;
                }
                // Group contiguous same-level spans within this run (or mixed when over budget).
                let groupStart = run.start;
                while (groupStart < run.end) {
                    const baseLevel = Number(units[groupStart].spanMeta?.level) || 1;
                    let groupEnd = groupStart + 1;
                    if (!isForced && totalTokens < budget.autoCompactTokens) {
                        while (groupEnd < run.end && (Number(units[groupEnd].spanMeta?.level) || 1) === baseLevel) {
                            groupEnd += 1;
                        }
                    } else {
                        groupEnd = run.end;
                    }
                    const minNeeded = (isForced || totalTokens >= budget.autoCompactTokens) ? 2 : cfg.recursive.fanIn;
                    if (groupEnd - groupStart >= minNeeded && baseLevel < cfg.recursive.maxDepth) {
                        const targetEnd = Math.min(groupEnd, groupStart + Math.max(minNeeded, cfg.recursive.fanIn));
                        const candidate = await mergeRecursiveSpanGroup({
                            spanUnits: units.slice(groupStart, targetEnd),
                            targetRange: { start: groupStart, end: targetEnd },
                            trigger: isForced ? 'manual-force' : 'recursive-merge',
                            scopeSalt,
                            phase,
                            totalTokens,
                            cfg,
                            store,
                            budget,
                            emergency,
                            flowlock,
                            requestModel: model,
                            apiCreds,
                            signal,
                            fetchImpl,
                            warnings,
                        });
                        if (candidate?.capsule) {
                            const committed = commitCompactionCapsule(candidate.capsule, {
                                units,
                                store,
                                warnings,
                                noGainMemory,
                                evaluateGain,
                            });
                            if (committed.ok) {
                                working = committed.messages;
                                createdSpans.push(committed.span);
                                candidate.onCommitted?.(committed);
                                if (mode === 'on') {
                                    missTracker.recordFold(missSessionKey, {
                                        spanId: committed.span.spanId,
                                        level: committed.span.level || 2,
                                        foldKind: '2A-recursive',
                                    });
                                }
                                didFoldThisIter = true;
                                break;
                            }
                        }
                    }
                    groupStart = groupEnd;
                }
                if (didFoldThisIter) break;
            }
            if (didFoldThisIter) continue;

            // 2B. Mode A Forge Todo Done -> deterministic T1 (+ optional <=300c sidecar).
            const activeTurnStart = phase === 'tool_loop' ? findActiveTurnStartUnitIndex(units) : -1;
            const allowTodoFold = !isForced && (phase !== 'tool_loop' || cfg.toolLoop.foldOnTodoDone);
            if (allowTodoFold) {
                const rawRuns = findFoldableRuns(units, { endLimit: units.length, rawOnly: true, phase, activeTurnStart });
                for (let rIdx = rawRuns.length - 1; rIdx >= 0; rIdx--) {
                    const run = rawRuns[rIdx];
                    const runUnits = units.slice(run.start, run.end);
                    if (!hasForgeTodoSignal(runUnits)) continue;

                    // Fast O(N) backward scan over toolCalls only: locate the last unit with a completed
                    // todo action BEFORE touching toolResults or running full extractUnitFacts.
                    let doneOffset = -1;
                    for (let k = runUnits.length - 1; k >= 0; k--) {
                        const u = runUnits[k];
                        if (!u || !Array.isArray(u.toolCalls) || u.toolCalls.length === 0) continue;
                        let mayHaveDone = false;
                        for (const tc of u.toolCalls) {
                            const args = tc?.args && typeof tc.args === 'object' ? tc.args : null;
                            const cmd = String(tc?.command || args?.command || '').trim().toLowerCase();
                            if (cmd === 'updatetodos' || cmd === 'todo_write' || cmd === 'taskaction' || cmd === 'todo_checkpoint') {
                                if (args && (args.done || args.complete || args.completed || args.status === 'done' || args.status === 'completed' || args.action === 'complete')) {
                                    mayHaveDone = true;
                                    break;
                                }
                                // String/unparsed args fallback: let single-unit extractUnitFacts verify.
                                if (!args) { mayHaveDone = true; break; }
                            }
                        }
                        if (!mayHaveDone) continue;
                        const singleFacts = extractUnitFacts([u], { needAnchors: false });
                        if (singleFacts.hasTodoDone) {
                            doneOffset = k;
                            break;
                        }
                    }
                    if (doneOffset < 0) continue;

                    let spanEnd = run.start + doneOffset + 1;
                    // In tool_loop, if the trailing active unit mixes UpdateTodos(done) with other
                    // unread tool results (e.g. parallel ReadCode/Bash/Query), NEVER swallow that
                    // trailing unit before the model gets a chance to read it and reply!
                    if (phase === 'tool_loop' && spanEnd === units.length && !isPureTodoExchangeUnit(units[units.length - 1])) {
                        spanEnd = Math.max(run.start, spanEnd - 1);
                    }
                    if (spanEnd <= run.start) continue;

                    // Align with DSH T1 tail-cut: fold right at the Todo switch boundary (where VCP
                    // memory recall / todo_relay already refreshes context), never digging back into
                    // the middle of a long cached prefix while below the T2 watermark.
                    const suffixTokens = sumUnitTokens(units.slice(spanEnd));
                    if (totalTokens < budget.autoCompactTokens && suffixTokens > budget.recentTailMaxTokens) {
                        continue;
                    }
                    const spanUnits = units.slice(run.start, spanEnd);
                    const spanTokens = sumUnitTokens(spanUnits);
                    const minBelly = phase === 'tool_loop' ? budget.minLoopT1Tokens : budget.minT1BellyTokens;
                    if (spanTokens < minBelly) continue;
                    // 默认标准 KV Prefix Cache（fullPrefixInvalidationOnRewrite=false）下，刚闭合的尾部换挡
                    // 仅改写末尾极短区域，前序热前缀保持字节不变，故对尾部换挡照常放行 T1 尾切。
                    // 当显式开启 fullPrefixInvalidationOnRewrite=true，或 adaptivePrefixProbe 依据历史
                    // compaction_settlement 实盘回执观测到该模型发生过尾切缓存腰斩而自动拉黑时，
                    // 取消尾部换挡豁免，低水位下同步拦截 tool_loop 与 before_upstream 的小刀 Todo 尾切。
                    const adaptiveProbeEnabled = cfg?.cacheGate?.enabled !== false && cfg?.cacheGate?.adaptivePrefixProbe !== false;
                    const probeHit = adaptiveProbeEnabled
                        ? getAdaptiveCacheProbe(cfg).isBlacklisted(
                            [reqCtx?.actualModel, model],
                            { cfg, ttlMs: cfg?.cacheGate?.adaptiveBlacklistTtlMs },
                        )
                        : { blacklisted: false };
                    const effectiveFullPrefixInvalidation = cfg?.cacheGate?.fullPrefixInvalidationOnRewrite === true
                        || probeHit.blacklisted;
                    const allowFreshTailBypass = !effectiveFullPrefixInvalidation
                        && (spanEnd === units.length || suffixTokens <= 2000);
                    if (phase === 'tool_loop' && !allowFreshTailBypass && shouldDeferForKvCache({
                        units,
                        spanEnd,
                        spanTokens,
                        totalTokens,
                        calibrationRatio: iterCal.calibrationRatio,
                        budget,
                        activeUsageInfo,
                        cfg,
                        fullPrefixInvalidation: effectiveFullPrefixInvalidation,
                    })) {
                        continue;
                    }
                    if (phase === 'before_upstream'
                        && effectiveFullPrefixInvalidation
                        && !emergency
                        && cfg?.cacheGate?.enabled !== false
                        && totalTokens < Math.floor(budget.autoCompactTokens * (cfg?.cacheGate?.maxDeferRatio ?? 0.90))
                    ) {
                        const hasKnownColdCache = activeUsageInfo
                            && Number.isFinite(activeUsageInfo.promptTokens)
                            && activeUsageInfo.promptTokens > 0
                            && (
                                !Number.isFinite(activeUsageInfo.cachedTokens)
                                || activeUsageInfo.cachedTokens <= 0
                                || (activeUsageInfo.cachedTokens / activeUsageInfo.promptTokens) < (cfg?.cacheGate?.minCacheHitRatio ?? 0.60)
                            );
                        if (!hasKnownColdCache) {
                            continue;
                        }
                    }

                    const spanFacts = extractUnitFacts(spanUnits);
                    const candidate = await foldForgeT1Span({
                        spanUnits,
                        spanFacts,
                        targetRange: { start: run.start, end: spanEnd },
                        trigger: phase === 'tool_loop' ? 'tool-loop-todo-done' : 'todo-done',
                        scopeSalt,
                        phase,
                        cfg,
                        store,
                        budget,
                        emergency,
                        requestModel: model,
                        apiCreds,
                        signal,
                        fetchImpl,
                        warnings,
                    });
                    if (candidate?.capsule) {
                        const committed = commitCompactionCapsule(candidate.capsule, {
                            units,
                            store,
                            warnings,
                            noGainMemory,
                            evaluateGain,
                        });
                        if (committed.ok) {
                            working = committed.messages;
                            createdSpans.push(committed.span);
                            candidate.onCommitted?.(committed);
                            if (mode === 'on') {
                                const trackables = extractFoldTrackablesFromUnits(
                                    units.slice(committed.matchRange.start, committed.matchRange.end),
                                );
                                missTracker.recordFold(missSessionKey, {
                                    spanId: committed.span.spanId,
                                    level: committed.span.level || 1,
                                    foldKind: '2B-T1',
                                    awaitingSidecar: Boolean(committed.span.sidecarAsync),
                                    ...trackables,
                                });
                            }
                            didFoldThisIter = true;
                            break;
                        }
                    }
                }
            }
            if (didFoldThisIter) continue;

            // 2C. Mode B Flowlock ::compact active seal (before_upstream).
            if (phase !== 'tool_loop') {
                const rawRuns = findFoldableRuns(units, {
                    endLimit: Math.max(0, units.length - 1),
                    rawOnly: true,
                });
                for (let rIdx = rawRuns.length - 1; rIdx >= 0; rIdx--) {
                    const run = rawRuns[rIdx];
                    const runUnits = units.slice(run.start, run.end);
                    // Terminal Flowlock commands cancel compact intent in the same segment.
                    let compactOffset = -1;
                    for (let k = runUnits.length - 1; k >= 0; k--) {
                        if (runUnits[k].hasFlowlockTerminal) break;
                        if (runUnits[k].hasFlowlockCompact) {
                            compactOffset = k;
                            break;
                        }
                    }
                    if (compactOffset < 0) continue;

                    const spanEnd = run.start + compactOffset + 1;
                    const spanUnits = units.slice(run.start, spanEnd);
                    const spanTokens = sumUnitTokens(spanUnits);
                    if (spanTokens < budget.minFlowlockCompactTokens) continue;

                    const candidate = await foldGeneralSpan({
                        spanUnits,
                        level: 1,
                        childSpanIds: [],
                        targetRange: { start: run.start, end: spanEnd },
                        trigger: 'flowlock-compact',
                        scopeSalt,
                        flowlock: true,
                        cfg,
                        store,
                        budget,
                        emergency,
                        requestModel: model,
                        apiCreds,
                        signal,
                        fetchImpl,
                        warnings,
                    });
                    if (candidate?.capsule) {
                        const committed = commitCompactionCapsule(candidate.capsule, {
                            units,
                            store,
                            warnings,
                            noGainMemory,
                            evaluateGain,
                        });
                        if (committed.ok) {
                            working = committed.messages;
                            createdSpans.push(committed.span);
                            candidate.onCommitted?.(committed);
                            didFoldThisIter = true;
                            break;
                        }
                    }
                }
            }
            if (didFoldThisIter) continue;

            // 2C-bis. Mode B Same-Prefix Async Prefetch adoption & waitRatio barrier (via Compaction Capsule gate).
            const allowBudgetFold = phase !== 'tool_loop' || cfg.toolLoop.foldOnBudgetOver;
            let prefetchInFlightBelowWait = false;
            if (allowBudgetFold && cfg.asyncPrefetch?.enabled && reqCtx?.prefetchState) {
                const pState = reqCtx.prefetchState;
                if (pState.scopeSalt === scopeSalt) {
                    if (pState.status === 'running' && totalTokens >= budget.prefetchWaitTokens) {
                        await awaitPrefetchIfRunning(pState, { signal });
                        if (signal?.aborted) break;
                    }
                    if (pState.status === 'running') {
                        prefetchInFlightBelowWait = true;
                    } else if (pState.status === 'ready' && pState.summaryText) {
                        const protectedEndForPrefetch = computeProtectedTailEnd(units, budget, {
                            emergency,
                            minTailUnits: 1,
                            phase,
                        });
                        const located = locateCapsuleRange(units, pState.anchorUnitHashes, pState.altAnchorUnitHashes, {
                            endLimit: protectedEndForPrefetch,
                        });
                        if (located.ok) {
                            const spanUnits = units.slice(located.start, located.end);
                            const beforeTokens = sumUnitTokens(spanUnits);
                            const childKeys = spanUnits.map(u => u.unitHash);
                            const spanHash = computeSpanHash(1, childKeys, scopeSalt);
                            const { altSpanHash, altFirstKey, altKeys } = computeAltSpanMeta(1, spanUnits, childKeys, spanHash, scopeSalt);
                            const spanId = makeSpanId(spanHash);
                            const rendered = renderSpanCard({
                                spanId,
                                level: 1,
                                mode: 'async-prefetch',
                                unitCount: spanUnits.length,
                                childSpanIds: [],
                                summaryText: pState.summaryText,
                                beforeTokens,
                            });
                            const capsule = createUnitRangeCapsule({
                                kind: CAPSULE_KINDS.ASYNC_PREFETCH,
                                scopeKey: scopeSalt,
                                level: 1,
                                mode: 'async-prefetch',
                                trigger: 'async-prefetch',
                                spanId,
                                spanHash,
                                altSpanHash,
                                firstKey: childKeys[0] || '',
                                altFirstKey,
                                sourceKeys: pState.anchorUnitHashes,
                                altSourceKeys: Array.isArray(pState.altAnchorUnitHashes) && pState.altAnchorUnitHashes.length
                                    ? pState.altAnchorUnitHashes
                                    : altKeys,
                                spanUnits,
                                unitCount: spanUnits.length,
                                coveredUnitCount: pState.anchorUnitHashes.length,
                                childSpanIds: [],
                                targetRange: null,
                                endLimit: protectedEndForPrefetch,
                                cardContent: rendered.content,
                                replacement: rendered.message,
                                beforeTokens,
                                afterTokens: estimateTokens(rendered.content),
                                gainPolicy: {
                                    check: true,
                                    minSavedTokens: budget.gainMinSavedTokens,
                                    minRatio: budget.gainMinRatio,
                                    emergency,
                                },
                                rawPayload: buildRawPayload(spanUnits),
                                alreadyPersisted: Boolean(pState.persistedInStore),
                                preferExistingOnConflict: true,
                                label: '异步预压缩归档',
                                meta: { cacheHitRate: pState.cacheHitRate },
                            });
                            const committed = commitCompactionCapsule(capsule, {
                                units,
                                store,
                                warnings,
                                noGainMemory,
                                evaluateGain,
                            });
                            if (committed.ok) {
                                pState.status = 'adopted';
                                pState.adopted = true;
                                pState.persistedInStore = true;
                                working = committed.messages;
                                createdSpans.push(committed.span);
                                didFoldThisIter = true;
                            } else {
                                pState.status = 'failed';
                                if (committed.reason === 'NO_GAIN') pState.errorCode = 'PREFETCH_NO_GAIN';
                                else if (committed.reason === 'FC_INVARIANT_FAILED') pState.errorCode = 'PREFETCH_FC_INVARIANT';
                                else if (committed.reason === 'ARCHIVE_SAVE_FAILED') pState.errorCode = 'PREFETCH_ARCHIVE_FAILED';
                                else pState.errorCode = 'PREFETCH_ANCHOR_MISMATCH';
                            }
                        } else {
                            pState.status = 'failed';
                            pState.errorCode = 'PREFETCH_ANCHOR_MISMATCH';
                        }
                    }
                }
            }
            if (didFoldThisIter) continue;

            // 2D-pre (formerly 2E). Zero-LLM lossless escape hatches FIRST:
            // 1) Shrink any monstrous single payload in <5ms BEFORE paying for a 45s LLM budget-auto call.
            // 2) Algebraically reduce stale Read-Before-Edit / duplicate ReadCode payloads in <2ms.
            if (allowBudgetFold && (isForced || totalTokens >= budget.autoCompactTokens)) {
                const shrunk = tryShrinkOversizedSingleUnit({
                    units,
                    scopeSalt,
                    store,
                    budget,
                    limit,
                    warnings,
                });
                if (shrunk) {
                    working = shrunk.messages;
                    createdSpans.push(shrunk.span);
                    if (mode === 'on' && shrunk.span?.spanId) {
                        missTracker.recordFold(missSessionKey, {
                            spanId: shrunk.span.spanId,
                            level: 1,
                            foldKind: '2E-oversized',
                        });
                    }
                    didFoldThisIter = true;
                    continue;
                }
                const protectedEndForAlgebraic = computeProtectedTailEnd(units, budget, {
                    emergency,
                    minTailUnits: 1,
                    phase,
                });
                const reduced = tryAlgebraicReadReduction({
                    units,
                    protectedEnd: protectedEndForAlgebraic,
                    scopeSalt,
                    store,
                    warnings,
                });
                if (reduced) {
                    working = reduced.messages;
                    createdSpans.push(reduced.span);
                    if (mode === 'on' && Array.isArray(reduced.reducedItems)) {
                        for (const item of reduced.reducedItems) {
                            missTracker.recordFold(missSessionKey, {
                                spanId: item.spanId,
                                level: 1,
                                foldKind: '2D-pre',
                                foldedFiles: [{ pathKey: item.pathKey, range: item.range || null }],
                            });
                        }
                    }
                    didFoldThisIter = true;
                    continue;
                }
            }

            // 2D. Budget-auto watermark fallback (or explicit manual force below watermark).
            if (allowBudgetFold && (isForced || (!prefetchInFlightBelowWait && totalTokens >= budget.autoCompactTokens))) {
                const protectedEnd = computeProtectedTailEnd(units, budget, {
                    emergency: isForced ? true : emergency,
                    minTailUnits: 1,
                    phase,
                });
                const candidateRuns = findFoldableRuns(units, {
                    endLimit: protectedEnd,
                    rawOnly: true,
                    phase,
                    activeTurnStart,
                });
                const minForceBellyTokens = Math.max(400, Math.min(Number(budget.minT1BellyTokens) || 1200, 1200));
                for (const run of candidateRuns) {
                    const fullRunUnits = units.slice(run.start, run.end);
                    const fullRunTokens = sumUnitTokens(fullRunUnits);
                    if (isForced) {
                        if (fullRunUnits.length < 1 || fullRunTokens < minForceBellyTokens) continue;
                    } else if (fullRunUnits.length < 2 && fullRunTokens < budget.minT1BellyTokens * 2) {
                        continue;
                    }

                    // P3 Elastic scheduling: choose a natural whole-unit prefix sized to actual
                    // budget deficit + headroom instead of blindly sweeping a 180K run on a 2K overage.
                    // Manual force folds the full foldable raw run ahead of the protected tail.
                    const elasticPlan = isForced
                        ? { endOffset: fullRunUnits.length, elasticTrimmed: false, reason: 'manual-force', retainedRawTokens: 0 }
                        : chooseElasticSpanEnd({
                            runUnits: fullRunUnits,
                            totalTokens,
                            budget,
                            calibrationRatio: iterCal.calibrationRatio,
                            cfg,
                            emergency,
                        });
                    const chosenEnd = run.start + Math.max(1, Math.min(fullRunUnits.length, elasticPlan.endOffset));
                    const spanUnits = chosenEnd < run.end ? units.slice(run.start, chosenEnd) : fullRunUnits;
                    const spanTokens = chosenEnd < run.end ? sumUnitTokens(spanUnits) : fullRunTokens;
                    if (isForced) {
                        if (spanTokens < minForceBellyTokens) continue;
                    } else if (spanUnits.length < 2 && spanTokens < budget.minT1BellyTokens * 2) {
                        continue;
                    }

                    const spanFacts = extractUnitFacts(spanUnits);
                    const useForge = spanFacts.hasForgeTodo && !spanFacts.projectClosed;
                    const foldTrigger = isForced ? 'manual-force' : 'budget-auto';
                    const candidate = useForge
                        ? await foldForgeT1Span({
                            spanUnits,
                            spanFacts,
                            targetRange: { start: run.start, end: chosenEnd },
                            trigger: foldTrigger,
                            scopeSalt,
                            phase,
                            cfg,
                            store,
                            budget,
                            emergency: isForced ? true : emergency,
                            requestModel: model,
                            apiCreds,
                            signal,
                            fetchImpl,
                            warnings,
                        })
                        : await foldGeneralSpan({
                            spanUnits,
                            level: 1,
                            childSpanIds: [],
                            targetRange: { start: run.start, end: chosenEnd },
                            trigger: foldTrigger,
                            scopeSalt,
                            flowlock,
                            cfg,
                            store,
                            budget,
                            emergency: isForced ? true : emergency,
                            requestModel: model,
                            apiCreds,
                            signal,
                            fetchImpl,
                            warnings,
                        });
                    if (candidate?.capsule) {
                        const committed = commitCompactionCapsule(candidate.capsule, {
                            units,
                            store,
                            warnings,
                            noGainMemory,
                            evaluateGain,
                        });
                        if (committed.ok) {
                            const foldedUnits = units.slice(committed.matchRange.start, committed.matchRange.end);
                            working = committed.messages;
                            createdSpans.push({
                                ...committed.span,
                                elasticTrimmed: elasticPlan.elasticTrimmed,
                                elasticReason: elasticPlan.reason,
                                retainedRawTokens: elasticPlan.retainedRawTokens,
                            });
                            candidate.onCommitted?.(committed);
                            if (mode === 'on') {
                                const trackables = extractFoldTrackablesFromUnits(foldedUnits);
                                missTracker.recordFold(missSessionKey, {
                                    spanId: committed.span.spanId,
                                    level: committed.span.level || 1,
                                    foldKind: committed.span.mode === 'forge-todo' ? '2D-forge' : '2D-general',
                                    awaitingSidecar: Boolean(committed.span.sidecarAsync),
                                    ...trackables,
                                });
                            }
                            didFoldThisIter = true;
                            break;
                        }
                    }
                }
            }
            if (didFoldThisIter) continue;
            // 2F. Non-blocking Mode B Same-Prefix Async Prefetch launch at triggerRatio (default 0.70).
            if (
                !didFoldThisIter
                && !isForced
                && allowBudgetFold
                && cfg.asyncPrefetch?.enabled
                && reqCtx?.lastDispatch?.body
                && totalTokens >= budget.prefetchTriggerTokens
                && totalTokens < budget.autoCompactTokens
                && (!hasForgeTodoSignal(units) || totalTokens >= Math.floor(budget.autoCompactTokens * 0.9))
            ) {
                const prefetchApiUrl = reqCtx.lastDispatch.apiUrl || apiCreds.apiUrl;
                const prefetchApiKey = reqCtx.lastDispatch.apiKey || apiCreds.apiKey;
                const prefetchModel = reqCtx.lastDispatch.model || model || resolveModels(cfg, model, false)[0] || '';
                if (prefetchApiUrl && prefetchApiKey && prefetchModel) {
                    const protectedEndForPrefetch = computeProtectedTailEnd(units, budget, {
                        emergency: false,
                        minTailUnits: 1,
                        phase,
                    });
                    const candidateRuns = findFoldableRuns(units, {
                        endLimit: protectedEndForPrefetch,
                        rawOnly: true,
                        phase,
                        activeTurnStart,
                    });
                    const genesisUnit = units.find(u => u && u.isGenesisPin);
                    const genesisText = genesisUnit ? String(genesisUnit.canonicalText || '') : '';
                    for (const run of candidateRuns) {
                        const fullRunUnits = units.slice(run.start, run.end);
                        const fullRunTokens = sumUnitTokens(fullRunUnits);
                        if (fullRunUnits.length < 2 && fullRunTokens < budget.minT1BellyTokens * 2) continue;

                        // Seal-the-past elastic prefix sizing for prefetch as well
                        const prefetchElastic = chooseElasticSpanEnd({
                            runUnits: fullRunUnits,
                            totalTokens: Math.max(totalTokens, budget.autoCompactTokens),
                            budget,
                            calibrationRatio: iterCal.calibrationRatio,
                            cfg,
                            emergency: false,
                        });
                        const spanUnits = prefetchElastic.endOffset < fullRunUnits.length
                            ? fullRunUnits.slice(0, prefetchElastic.endOffset)
                            : fullRunUnits;
                        const spanTokens = prefetchElastic.endOffset < fullRunUnits.length
                            ? sumUnitTokens(spanUnits)
                            : fullRunTokens;
                        if (spanUnits.length < 2 && spanTokens < budget.minT1BellyTokens * 2) continue;

                        // Coverage proof: ONLY bind anchorUnitHashes that are provably present in sentBody!
                        const coverage = verifyDispatchCoverage({
                            sentBody: reqCtx.lastDispatch.body,
                            targetUnits: spanUnits,
                            store,
                            scopeSalt,
                        });

                        let prefetchMode = 'same-prefix-sealed';
                        let coveredSpanUnits = null;
                        let coveredAltUnitHashes = null;
                        let scopeBoundary = null;

                        if (coverage.ok && coverage.coveredCount > 0) {
                            coveredSpanUnits = coverage.coveredCount < spanUnits.length
                                ? spanUnits.slice(0, coverage.coveredCount)
                                : spanUnits;
                            coveredAltUnitHashes = coverage.coveredAltUnitHashes;
                            scopeBoundary = cfg.asyncPrefetch?.strictBoundaryDeclaration === false
                                ? null
                                : (coverage.scopeBoundary || null);
                        } else if (
                            coverage.ambiguous
                            && cfg.asyncPrefetch?.isolateOnAmbiguousBoundary !== false
                        ) {
                            // Fidelity > cache hit: same-prefix has ambiguous duplicate segments;
                            // verify that the chosen past slice is uniquely anchorable in live `units`,
                            // then fall back to an isolated, explicitly bounded prefetch request.
                            const liveCheck = locateCapsuleRange(
                                units,
                                spanUnits.map(u => u.unitHash),
                                {
                                    endLimit: protectedEndForPrefetch,
                                    targetRange: null,
                                },
                            );
                            if (liveCheck.ok) {
                                prefetchMode = 'isolated-bounded';
                                coveredSpanUnits = spanUnits;
                                scopeBoundary = {
                                    dispatchStart: run.start,
                                    dispatchEnd: run.start + spanUnits.length,
                                    dispatchedUnitCount: units.length,
                                    targetUnitCount: spanUnits.length,
                                    excludedPrefixUnits: run.start,
                                    excludedSuffixUnits: Math.max(0, units.length - (run.start + spanUnits.length)),
                                    isolatedFallbackReason: coverage.reason || 'dispatch-anchor-ambiguous',
                                };
                            }
                        }

                        if (!coveredSpanUnits || coveredSpanUnits.length === 0) continue;
                        const coveredSpanTokens = sumUnitTokens(coveredSpanUnits);
                        if (coveredSpanUnits.length < 2 && coveredSpanTokens < budget.minT1BellyTokens * 2) continue;
                        const spanFacts = extractUnitFacts(coveredSpanUnits);
                        if (spanFacts.hasForgeTodo && !spanFacts.projectClosed) continue;
                        if (!reqCtx.prefetchState) reqCtx.prefetchState = createPrefetchState();
                        const prefetchChildKeys = coveredSpanUnits.map(u => u.unitHash);
                        const prefetchSpanHash = computeSpanHash(1, prefetchChildKeys, scopeSalt);
                        const { altSpanHash: prefetchAltSpanHash, altFirstKey: prefetchAltFirstKey } = computeAltSpanMeta(
                            1,
                            coveredSpanUnits,
                            prefetchChildKeys,
                            prefetchSpanHash,
                            scopeSalt,
                        );
                        const prefetchSpanId = makeSpanId(prefetchSpanHash);
                        startPrefetchJob(reqCtx.prefetchState, {
                            apiUrl: prefetchApiUrl,
                            apiKey: prefetchApiKey,
                            sentBody: reqCtx.lastDispatch.body,
                            projectedBody: reqCtx.lastDispatch.projectedBody || null,
                            targetUnits: coveredSpanUnits,
                            genesisText,
                            prefetchMode,
                            scopeBoundary,
                            frozenDispatchSeq: reqCtx.dispatchSeq || 0,
                            model: prefetchModel,
                            scopeSalt,
                            anchorUnitHashes: prefetchChildKeys,
                            altAnchorUnitHashes: coveredAltUnitHashes,
                            coverageProof: coverage.ok ? {
                                fullMatch: coverage.fullMatch,
                                coveredCount: coverage.coveredCount,
                                dispatchStart: coverage.dispatchStart,
                                dispatchEnd: coverage.dispatchEnd,
                                dispatchedUnitCount: coverage.dispatchedUnitCount,
                                dispatchedAt: reqCtx.lastDispatch.dispatchedAt || 0,
                            } : {
                                fullMatch: true,
                                coveredCount: coveredSpanUnits.length,
                                isolatedFallback: true,
                                reason: coverage.reason || 'dispatch-anchor-ambiguous',
                                dispatchedAt: reqCtx.lastDispatch.dispatchedAt || 0,
                            },
                            persistMeta: {
                                store,
                                spanId: prefetchSpanId,
                                spanHash: prefetchSpanHash,
                                altSpanHash: prefetchAltSpanHash,
                                scopeSalt,
                                sourceKeys: prefetchChildKeys,
                                unitCount: coveredSpanUnits.length,
                                spanLength: prefetchChildKeys.length,
                                firstKey: prefetchChildKeys[0] || '',
                                altFirstKey: prefetchAltFirstKey,
                                beforeTokens: coveredSpanTokens,
                                rawPayload: buildRawPayload(coveredSpanUnits),
                                minSavedTokens: budget.gainMinSavedTokens,
                                minRatio: budget.gainMinRatio,
                            },
                            maxOutputTokens: cfg.asyncPrefetch.maxOutputTokens,
                            maxOutputChars: Math.max(2400, budget.maxBlockChars || 6000),
                            timeoutMs: cfg.asyncPrefetch.timeoutMs,
                            maxPerReply: cfg.asyncPrefetch.maxPerReply,
                            signal,
                            extraConstraints: cfg.prompts?.extraConstraints || '',
                            fetchImpl,
                        });
                        break;
                    }
                }
            }
            if (!didFoldThisIter) break;
        }

        emitThrottledWarnings(warnings, phase, requestId);

        const changed = working !== messages && (replayedSpans.length > 0 || createdSpans.length > 0);
        if (!changed) {
            if (reqCtx) reqCtx.lastOutboundEstimate = initialTokens;
            telemetry.record({
                event: 'decision',
                mode,
                phase,
                requestId,
                sessionId,
                scopeSalt,
                model,
                actualModel: reqCtx?.actualModel || '',
                usageSource,
                limit: initialBudget.limit,
                autoCompactTokens: initialBudget.autoCompactTokens,
                beforeTokens: initialCalibratedTokens,
                afterTokens: initialCalibratedTokens,
                rawBeforeTokens: initialTokens,
                rawAfterTokens: initialTokens,
                savedTokens: 0,
                savedRatio: 0,
                usageRatio: initialBudget.limit > 0 ? initialCalibratedTokens / initialBudget.limit : null,
                promptTokens,
                cachedTokens,
                calibrationRatio,
                replayedCount: 0,
                createdCount: 0,
                warningCount: warnings.length,
                unitCount: initialUnits.length,
                messageCount: messages.length,
                changed: false,
                applied: false,
                wouldCompact: false,
                skipped: false,
                emergency: initialCalibratedTokens >= initialBudget.emergencyTokens,
                flowlock: Boolean(flowlock),
                hasNativeFc: initialHasNativeFc,
                prefetch: snapshotPrefetchTelemetry(reqCtx?.prefetchState),
                reason: 'no-op',
                durationMs: Date.now() - startedAt,
            });
            return {
                messages,
                changed: false,
                stats: {
                    phase,
                    requestId,
                    recursionDepth,
                    mode,
                    applied: false,
                    wouldCompact: false,
                    skipped: false,
                    reason: 'no-op',
                    usageSource,
                    promptTokens,
                    cachedTokens,
                    calibrationRatio,
                    limit: initialBudget.limit,
                    autoCompactTokens: initialBudget.autoCompactTokens,
                    replayedSpans,
                    createdSpans,
                    warnings,
                    prefetch: snapshotPrefetchTelemetry(reqCtx?.prefetchState),
                    beforeTokens: initialCalibratedTokens,
                    afterTokens: initialCalibratedTokens,
                    rawBeforeTokens: initialTokens,
                    rawAfterTokens: initialTokens,
                    savedTokens: 0,
                },
            };
        }

        // Final hard invariant gate: NEVER ship a broken Native FC pairing sequence.
        const fcCheck = verifyFcPairingInvariant(working);
        if (!fcCheck.ok) {
            warnings.push(`FC 配对校验未通过，已安全回退原始消息: ${fcCheck.reason} (index=${fcCheck.index})`);
            emitThrottledWarnings(warnings, phase, requestId);
            if (reqCtx) reqCtx.lastOutboundEstimate = initialTokens;
            telemetry.record({
                event: 'rollback',
                mode,
                phase,
                requestId,
                sessionId,
                scopeSalt,
                model,
                actualModel: reqCtx?.actualModel || '',
                usageSource,
                limit: initialBudget.limit,
                autoCompactTokens: initialBudget.autoCompactTokens,
                beforeTokens: initialCalibratedTokens,
                afterTokens: initialCalibratedTokens,
                rawBeforeTokens: initialTokens,
                rawAfterTokens: initialTokens,
                savedTokens: 0,
                warningCount: warnings.length,
                changed: false,
                applied: false,
                wouldCompact: false,
                skipped: true,
                reason: 'fc-invariant-rollback',
                errorSummary: fcCheck.reason,
                durationMs: Date.now() - startedAt,
            });
            return {
                messages,
                changed: false,
                stats: {
                    phase,
                    requestId,
                    recursionDepth,
                    mode,
                    applied: false,
                    wouldCompact: false,
                    skipped: true,
                    reason: 'fc-invariant-rollback',
                    usageSource,
                    promptTokens,
                    cachedTokens,
                    calibrationRatio,
                    replayedSpans: [],
                    createdSpans: [],
                    warnings,
                    beforeTokens: initialCalibratedTokens,
                    afterTokens: initialCalibratedTokens,
                    rawBeforeTokens: initialTokens,
                    rawAfterTokens: initialTokens,
                    savedTokens: 0,
                },
            };
        }

        const finalMessages = preserveArrayMetadata(messages, working);
        const finalRawTokens = sumUnitTokens(segmentAtomicUnits(finalMessages, segOpts));
        const finalCal = calibrateTokens(finalRawTokens, activeUsageInfo);
        const afterTokens = finalCal.tokens;
        const savedTokens = Math.max(0, initialCalibratedTokens - afterTokens);
        const savedRatio = initialCalibratedTokens > 0 ? savedTokens / initialCalibratedTokens : 0;
        const allSpans = [...replayedSpans, ...createdSpans];
        const primaryTrigger = createdSpans[0]?.trigger || (replayedSpans.length > 0 ? 'cache-replay' : 'compacted');

        if (mode === 'request') {
            if (reqCtx) {
                reqCtx.lastOutboundEstimate = initialTokens;
                reqCtx.shadowCompactedTurns += 1;
            }
            telemetry.record({
                event: 'shadow_compact',
                mode: 'request',
                phase,
                requestId,
                sessionId,
                scopeSalt,
                model,
                actualModel: reqCtx?.actualModel || '',
                usageSource,
                trigger: primaryTrigger,
                limit: initialBudget.limit,
                autoCompactTokens: initialBudget.autoCompactTokens,
                beforeTokens: initialCalibratedTokens,
                afterTokens,
                rawBeforeTokens: initialTokens,
                rawAfterTokens: finalRawTokens,
                savedTokens,
                savedRatio,
                usageRatio: initialBudget.limit > 0 ? initialCalibratedTokens / initialBudget.limit : null,
                promptTokens,
                cachedTokens,
                calibrationRatio,
                replayedCount: replayedSpans.length,
                createdCount: createdSpans.length,
                warningCount: warnings.length,
                unitCount: initialUnits.length,
                messageCount: messages.length,
                spans: allSpans,
                changed: false,
                applied: false,
                wouldCompact: true,
                skipped: false,
                emergency: initialCalibratedTokens >= initialBudget.emergencyTokens,
                flowlock: Boolean(flowlock),
                hasNativeFc: initialHasNativeFc,
                prefetch: snapshotPrefetchTelemetry(reqCtx?.prefetchState),
                reason: 'request-shadow-compacted',
                durationMs: Date.now() - startedAt,
            });
            return {
                messages,
                changed: false,
                stats: {
                    phase,
                    requestId,
                    recursionDepth,
                    mode: 'request',
                    applied: false,
                    wouldCompact: true,
                    shadowChanged: true,
                    skipped: false,
                    reason: 'request-shadow-compacted',
                    usageSource,
                    promptTokens,
                    cachedTokens,
                    calibrationRatio,
                    limit: initialBudget.limit,
                    autoCompactTokens: initialBudget.autoCompactTokens,
                    replayedSpans,
                    createdSpans,
                    warnings,
                    prefetch: snapshotPrefetchTelemetry(reqCtx?.prefetchState),
                    beforeTokens: initialCalibratedTokens,
                    afterTokens,
                    rawBeforeTokens: initialTokens,
                    rawAfterTokens: finalRawTokens,
                    savedTokens,
                },
            };
        }

        const cacheCostEstimate = estimateCompactionCacheCost({
            rawAfterTokens: finalRawTokens,
            savedTokens,
            createdSpans,
            activeUsageInfo,
            calibrationRatio: initialCal.deltaFactor || calibrationRatio,
        });
        if (mode === 'on' && createdSpans.length > 0 && missSessionKey) {
            missTracker.seedSeenUnits(missSessionKey, initialUnits);
        }
        if (reqCtx && !isForced) {
            reqCtx.lastOutboundEstimate = finalRawTokens;
            reqCtx.compactedTurns += 1;
            reqCtx.pendingSettlement = {
                trigger: primaryTrigger,
                phase,
                spanIds: allSpans.map(s => s?.spanId).filter(Boolean),
                beforeDispatchSeq: reqCtx.dispatchSeq || 0,
                afterDispatchSeq: 0,
                beforeUsageSeq: reqCtx.usageSeq || 0,
                beforePromptTokens: promptTokens,
                beforeCachedTokens: cachedTokens,
                beforeTokens: initialCalibratedTokens,
                afterTokens,
                rawBeforeTokens: initialTokens,
                rawAfterTokens: finalRawTokens,
                deltaFactor: initialCal.deltaFactor || 1,
                estimatedSavedTokens: savedTokens,
                estimatedCacheInvalidationTokens: cacheCostEstimate.estimatedCacheInvalidationTokens,
                estimatedCacheRePrefillCost: cacheCostEstimate.estimatedCacheRePrefillCost,
                estimatedNetBenefitTokens: cacheCostEstimate.estimatedNetBenefitTokens,
                createdAt: Date.now(),
            };
        }
        telemetry.record({
            event: 'compaction',
            mode: 'on',
            phase,
            requestId,
            sessionId,
            scopeSalt,
            model,
            actualModel: reqCtx?.actualModel || '',
            usageSource,
            trigger: primaryTrigger,
            limit: initialBudget.limit,
            autoCompactTokens: initialBudget.autoCompactTokens,
            beforeTokens: initialCalibratedTokens,
            afterTokens,
            rawBeforeTokens: initialTokens,
            rawAfterTokens: finalRawTokens,
            savedTokens,
            savedRatio,
            usageRatio: initialBudget.limit > 0 ? initialCalibratedTokens / initialBudget.limit : null,
            promptTokens,
            cachedTokens,
            toolOverheadEstimateTokens: activeUsageInfo?.toolOverheadEstimateTokens || reqCtx?.lastToolOverheadEstimate || 0,
            dispatchSeq: reqCtx?.dispatchSeq || 0,
            calibrationRatio,
            estimatedCacheInvalidationTokens: cacheCostEstimate.estimatedCacheInvalidationTokens,
            estimatedCacheRePrefillCost: cacheCostEstimate.estimatedCacheRePrefillCost,
            estimatedNetBenefitTokens: cacheCostEstimate.estimatedNetBenefitTokens,
            cacheHitRateBefore: cacheCostEstimate.cacheHitRateBefore,
            replayedCount: replayedSpans.length,
            createdCount: createdSpans.length,
            warningCount: warnings.length,
            unitCount: initialUnits.length,
            messageCount: messages.length,
            spans: allSpans,
            changed: true,
            applied: true,
            wouldCompact: true,
            skipped: false,
            emergency: initialCalibratedTokens >= initialBudget.emergencyTokens,
            flowlock: Boolean(flowlock),
            hasNativeFc: initialHasNativeFc,
            prefetch: snapshotPrefetchTelemetry(reqCtx?.prefetchState),
            reason: 'compacted',
            durationMs: Date.now() - startedAt,
        });

        return {
            messages: finalMessages,
            changed: true,
            stats: {
                phase,
                requestId,
                recursionDepth,
                mode: 'on',
                applied: true,
                wouldCompact: true,
                skipped: false,
                reason: 'compacted',
                usageSource,
                promptTokens,
                cachedTokens,
                toolOverheadEstimateTokens: activeUsageInfo?.toolOverheadEstimateTokens || reqCtx?.lastToolOverheadEstimate || 0,
                dispatchSeq: reqCtx?.dispatchSeq || 0,
                calibrationRatio,
                limit: initialBudget.limit,
                autoCompactTokens: initialBudget.autoCompactTokens,
                replayedSpans,
                createdSpans,
                warnings,
                prefetch: snapshotPrefetchTelemetry(reqCtx?.prefetchState),
                cacheCostEstimate,
                beforeTokens: initialCalibratedTokens,
                afterTokens,
                rawBeforeTokens: initialTokens,
                rawAfterTokens: finalRawTokens,
                savedTokens,
            },
        };
        } finally {
            if (forceLockKey) {
                inFlightForcedCompactions.delete(forceLockKey);
            }
        }
    }

    async function compactBeforeUpstream(params = {}) {
        try {
            return await compactMessages({ ...params, phase: 'before_upstream' });
        } catch (error) {
            console.warn('[BackendCompaction] before_upstream 降级放行:', error?.message || error);
            return {
                messages: params.messages,
                changed: false,
                stats: {
                    phase: 'before_upstream',
                    skipped: true,
                    reason: 'error-fallback',
                    error: error?.message || String(error),
                    replayedSpans: [],
                    createdSpans: [],
                    warnings: [error?.message || String(error)],
                },
            };
        }
    }

    async function compactInToolLoop(params = {}) {
        try {
            return await compactMessages({ ...params, phase: 'tool_loop' });
        } catch (error) {
            console.warn('[BackendCompaction] tool_loop 降级放行:', error?.message || error);
            return {
                messages: params.messages,
                changed: false,
                stats: {
                    phase: 'tool_loop',
                    skipped: true,
                    reason: 'error-fallback',
                    error: error?.message || String(error),
                    replayedSpans: [],
                    createdSpans: [],
                    warnings: [error?.message || String(error)],
                },
            };
        }
    }

    return {
        compactMessages,
        compactBeforeUpstream,
        compactInToolLoop,
        noteUsage,
        noteDispatch,
        finishRequest,
        getRequestContext,
        getDetachedPrefetchCount: () => detachedPrefetches.size,
        getPendingSidecarCount: () => pendingSidecars.size,
        awaitPendingSidecars: async () => { await Promise.allSettled([...pendingSidecars.values()]); },
        getTelemetryLogger,
        flushTelemetry,
        getAdaptiveCacheProbe,
        getAdaptiveCacheBlacklist: (opts = {}) => {
            const probeCfg = opts.cfg || loadBackendCompactionConfig({
                repoRoot: engineOptions.repoRoot,
                configPath: engineOptions.configPath,
                override: opts.override || engineOptions.configOverride,
            });
            return getAdaptiveCacheProbe(probeCfg).getSnapshot({ cfg: probeCfg, nowMs: opts.nowMs });
        },
        getMissSummary: (sessionKey) => missTracker.getSessionSummary(sessionKey),
        missTracker,
        breaker,
        noGainMemory,
        getStore,
    };
}

const defaultEngine = createBackendCompactionEngine();

module.exports = {
    createBackendCompactionEngine,
    compactMessages: params => defaultEngine.compactMessages(params),
    compactBeforeUpstream: params => defaultEngine.compactBeforeUpstream(params),
    compactInToolLoop: params => defaultEngine.compactInToolLoop(params),
    noteUsage: (requestId, usage, meta) => defaultEngine.noteUsage(requestId, usage, meta),
    noteDispatch: (requestId, info) => defaultEngine.noteDispatch(requestId, info),
    finishRequest: (requestId, summary) => defaultEngine.finishRequest(requestId, summary),
    getRequestContext: requestId => defaultEngine.getRequestContext(requestId),
    flushTelemetry: () => defaultEngine.flushTelemetry(),
    cachedTokensFromUsage,
    calibrateTokens,
    resolveCompactionRequestId,
    estimateToolSchemaTokens,
    estimateDispatchBodyTokens,
    estimateCompactionCacheCost,
    preserveArrayMetadata,
    resolveRequestCompactionControl,
    CAPSULE_KINDS,
    locateCapsuleRange,
    createUnitRangeCapsule,
    createMessagePatchCapsule,
    commitCompactionCapsule,
    chooseElasticSpanEnd,
    evaluateRecursiveMergeWorthiness,
    defaultEngine,
};
