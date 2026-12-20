'use strict';

/**
 * VCP Pure-Backend Compaction · scheduler.js (P3)
 *
 * Pure scheduling & cost-benefit decision helpers:
 *   1. Elastic span selection (`chooseElasticSpanEnd`):
 *      Calculates real token deficit + hysteresis headroom and chooses a natural
 *      whole-unit boundary (Todo boundary > user turn boundary > minimal sufficient
 *      prefix) instead of blindly folding an entire 180K run on a 2K overage.
 *   2. Pre-LLM T2 recursive merge worthiness & deterministic trial merge
 *      (`evaluateRecursiveMergeWorthiness`):
 *      Computes the absolute theoretical saving ceiling and runs zero-cost
 *      deterministic `mergeStages` BEFORE paying for an 18s LLM recursive merge.
 */

const { estimateTokens } = require('./textPhase.js');
const { mergeStages, renderSpanCard } = require('./ledger.js');

const TODO_DONE_COMMANDS = new Set(['updatetodos', 'todo_write', 'taskaction', 'todo_checkpoint']);

function readUnitTokens(u) {
    if (!u || typeof u !== 'object') return 0;
    const raw = u.estimatedTokens ?? u.tokens ?? u.tokenEstimate;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function sumUnitTokens(units) {
    let total = 0;
    if (!Array.isArray(units)) return 0;
    for (const u of units) {
        total += readUnitTokens(u);
    }
    return total;
}

function unitHasTodoDoneSignal(unit) {
    if (!unit || !Array.isArray(unit.toolCalls) || unit.toolCalls.length === 0) return false;
    for (const tc of unit.toolCalls) {
        const args = tc?.args && typeof tc.args === 'object' ? tc.args : null;
        const cmd = String(tc?.command || args?.command || '').trim().toLowerCase();
        if (!TODO_DONE_COMMANDS.has(cmd) || !args) continue;
        if (
            args.done
            || args.complete
            || args.completed
            || args.status === 'done'
            || args.status === 'completed'
            || args.action === 'complete'
        ) {
            return true;
        }
    }
    return false;
}

function isUserTurnBoundaryUnit(unit) {
    if (!unit || unit.kind !== 'plain' || unit.isEphemeralInjection) return false;
    if (!Array.isArray(unit.messages) || unit.messages.length !== 1) return false;
    const msg = unit.messages[0];
    return Boolean(msg && msg.role === 'user');
}

/**
 * Choose an elastic whole-unit prefix end offset inside `runUnits` (1..runUnits.length).
 * Guarantees:
 * - Never splits an atomic unit.
 * - Never leaves tiny fragmented tails (< minRemainderTokens) when near full run.
 * - Uses hysteresis headroom to avoid micro-compaction oscillation on every next hop.
 * - Preserves backward compatibility for small windows / small runs (returns full run).
 */
function chooseElasticSpanEnd({
    runUnits,
    totalTokens = 0,
    budget = {},
    calibrationRatio = 1,
    cfg = null,
    emergency = false,
} = {}) {
    const n = Array.isArray(runUnits) ? runUnits.length : 0;
    const fullRunTokens = sumUnitTokens(runUnits);
    const elasticCfg = cfg?.elastic || {};
    const enabled = elasticCfg.enabled !== false;
    const minElasticSpanTokens = Number.isFinite(Number(elasticCfg.minElasticSpanTokens))
        ? Number(elasticCfg.minElasticSpanTokens)
        : 12000;
    const autoCompactTokens = Math.max(1, Number(budget.autoCompactTokens) || 1);
    const gainMinSavedTokens = Math.max(0, Number(budget.gainMinSavedTokens) || 0);
    const minT1BellyTokens = Math.max(0, Number(budget.minT1BellyTokens) || 0);
    const cal = Number.isFinite(Number(calibrationRatio)) && Number(calibrationRatio) > 0
        ? Number(calibrationRatio)
        : 1;

    const fullResult = reason => ({
        endOffset: n,
        elasticTrimmed: false,
        reason,
        deficitTokens: Math.max(0, Math.round(totalTokens - autoCompactTokens)),
        targetReleaseRawTokens: fullRunTokens,
        selectedRawTokens: fullRunTokens,
        retainedRawTokens: 0,
        fullRunTokens,
        candidates: [{ kind: 'full-run', endOffset: n, tokens: fullRunTokens }],
    });

    if (!enabled || n <= 2 || fullRunTokens < minElasticSpanTokens) {
        return fullResult(!enabled ? 'elastic-disabled' : (n <= 2 ? 'too-few-units' : 'below-min-elastic-span'));
    }

    const baseHeadroom = Number.isFinite(Number(elasticCfg.headroomRatio))
        ? Number(elasticCfg.headroomRatio)
        : 0.15;
    const headroomRatio = emergency ? Math.max(baseHeadroom, 0.25) : baseHeadroom;
    const minReleaseRatio = Number.isFinite(Number(elasticCfg.minReleaseRatio))
        ? Number(elasticCfg.minReleaseRatio)
        : 0.12;
    const maxOvershootRatio = Number.isFinite(Number(elasticCfg.maxOvershootRatio))
        ? Number(elasticCfg.maxOvershootRatio)
        : 1.5;
    const minRemainderTokens = Number.isFinite(Number(elasticCfg.minRemainderTokens))
        ? Number(elasticCfg.minRemainderTokens)
        : 1500;

    const targetWaterline = Math.floor(autoCompactTokens * (1 - headroomRatio));
    const calibratedDeficit = Math.max(0, Math.round(totalTokens - targetWaterline));
    const rawDeficit = Math.max(0, Math.round((totalTokens - autoCompactTokens) / cal));
    const minReleaseFloor = Math.max(
        gainMinSavedTokens * 2,
        Math.floor((autoCompactTokens * minReleaseRatio) / cal),
    );
    const targetReleaseRawTokens = Math.max(
        minReleaseFloor,
        Math.ceil((calibratedDeficit / cal) * 1.12) + 600,
    );

    if (fullRunTokens <= targetReleaseRawTokens * 1.15) {
        return {
            endOffset: n,
            elasticTrimmed: false,
            reason: 'full-run-fits-target',
            deficitTokens: Math.max(0, Math.round(totalTokens - autoCompactTokens)),
            targetReleaseRawTokens,
            selectedRawTokens: fullRunTokens,
            retainedRawTokens: 0,
            fullRunTokens,
            candidates: [{ kind: 'full-run', endOffset: n, tokens: fullRunTokens }],
        };
    }

    // Prefix token sums: prefix[k] = tokens of runUnits[0..k-1]
    const prefix = new Array(n + 1).fill(0);
    for (let i = 0; i < n; i += 1) {
        prefix[i + 1] = prefix[i] + readUnitTokens(runUnits[i]);
    }

    const isLegallyFoldablePrefix = endOffset => {
        if (endOffset < 1 || endOffset > n) return false;
        if (endOffset < n && endOffset < 2) return false;
        if (endOffset >= 2) return true;
        return prefix[endOffset] >= Math.max(minT1BellyTokens * 2, gainMinSavedTokens * 2);
    };

    // 1) Minimal sufficient prefix
    let minSuffEnd = n;
    for (let k = 1; k <= n; k += 1) {
        if (!isLegallyFoldablePrefix(k)) continue;
        if (prefix[k] >= targetReleaseRawTokens) {
            minSuffEnd = k;
            break;
        }
    }

    const maxNaturalTokens = Math.floor(targetReleaseRawTokens * maxOvershootRatio);
    let maxWindowEnd = minSuffEnd;
    for (let k = minSuffEnd; k <= n; k += 1) {
        if (prefix[k] <= maxNaturalTokens) maxWindowEnd = k;
        else break;
    }

    const candidates = [];
    const seenOffsets = new Set();
    const addCandidate = (kind, endOffset) => {
        if (endOffset < 1 || endOffset > n || !isLegallyFoldablePrefix(endOffset)) return;
        const key = `${kind}:${endOffset}`;
        if (seenOffsets.has(key)) return;
        seenOffsets.add(key);
        candidates.push({
            kind,
            endOffset,
            tokens: prefix[endOffset],
            retainedTokens: fullRunTokens - prefix[endOffset],
        });
    };

    addCandidate('min-sufficient', minSuffEnd);

    // 2) Natural Todo boundary inside [minSuffEnd, maxWindowEnd]
    let todoEnd = -1;
    for (let k = minSuffEnd; k <= maxWindowEnd; k += 1) {
        if (unitHasTodoDoneSignal(runUnits[k - 1])) {
            todoEnd = k;
            break;
        }
    }
    if (todoEnd > 0) addCandidate('todo-boundary', todoEnd);

    // 3) Natural user-turn boundary: units[k] starts a fresh user turn (so 0..k-1 ends a complete turn)
    let userTurnEnd = -1;
    for (let k = minSuffEnd; k <= maxWindowEnd && k < n; k += 1) {
        if (isUserTurnBoundaryUnit(runUnits[k])) {
            userTurnEnd = k;
            break;
        }
    }
    // Also check slightly before minSuffEnd if it still covers the raw budget overage cleanly
    if (userTurnEnd < 0 && minSuffEnd > 2) {
        const minAcceptTokens = Math.max(gainMinSavedTokens * 2, rawDeficit + 600);
        for (let k = minSuffEnd - 1; k >= Math.max(2, minSuffEnd - 3); k -= 1) {
            if (isUserTurnBoundaryUnit(runUnits[k]) && prefix[k] >= minAcceptTokens) {
                userTurnEnd = k;
                break;
            }
        }
    }
    if (userTurnEnd > 0) addCandidate('user-turn-boundary', userTurnEnd);
    addCandidate('full-run', n);

    // Preference: Todo boundary > user turn boundary > minimal sufficient prefix
    let chosen = candidates.find(c => c.kind === 'todo-boundary')
        || candidates.find(c => c.kind === 'user-turn-boundary')
        || candidates.find(c => c.kind === 'min-sufficient')
        || { kind: 'full-run', endOffset: n, tokens: fullRunTokens, retainedTokens: 0 };

    // Avoid leaving tiny unusable fragmented remainder at the end of the run
    if (chosen.endOffset < n) {
        const remainderTokens = fullRunTokens - prefix[chosen.endOffset];
        const remainderUnits = n - chosen.endOffset;
        if (remainderUnits <= 0 || remainderTokens < minRemainderTokens) {
            chosen = { kind: 'full-run-absorb-tail', endOffset: n, tokens: fullRunTokens, retainedTokens: 0 };
        }
    }

    return {
        endOffset: chosen.endOffset,
        elasticTrimmed: chosen.endOffset < n,
        reason: chosen.kind,
        deficitTokens: Math.max(0, Math.round(totalTokens - autoCompactTokens)),
        targetReleaseRawTokens,
        selectedRawTokens: prefix[chosen.endOffset],
        retainedRawTokens: fullRunTokens - prefix[chosen.endOffset],
        fullRunTokens,
        candidates,
    };
}

/**
 * Pre-LLM worthiness check & zero-cost deterministic trial merge for T2+ recursive compaction.
 * Prevents spending 18s on an LLM call to save 111 tokens when facing a 100K budget deficit,
 * while preserving 100% deterministic algebraic merging and Zero-Wait tool_loop behavior.
 */
function evaluateRecursiveMergeWorthiness({
    childRecords = [],
    forgeStages = [],
    beforeCardTokens = 0,
    totalOrigBeforeTokens = 0,
    totalUnitCount = 0,
    nextLevel = 2,
    spanId = '',
    childSpanIds = [],
    totalTokens = 0,
    budget = {},
    emergency = false,
    phase = 'before_upstream',
    cfg = null,
} = {}) {
    const recCfg = cfg?.recursive || {};
    const autoCompactTokens = Math.max(0, Number(budget.autoCompactTokens) || 0);
    const deficitTokens = Math.max(0, Math.round(totalTokens - autoCompactTokens));
    // Even an ideal summary still pays ~120 tokens for the checkpoint envelope & metadata header.
    const theoreticalMaxSavedTokens = Math.max(0, Math.round(beforeCardTokens - 120));

    const highDeficitThresholdTokens = Number.isFinite(Number(recCfg.highDeficitThresholdTokens))
        ? Number(recCfg.highDeficitThresholdTokens)
        : 4000;
    const minCardSavedFloor = Number.isFinite(Number(recCfg.minCardSavedFloor))
        ? Number(recCfg.minCardSavedFloor)
        : 500;
    const minDeficitShareRatio = Number.isFinite(Number(recCfg.minDeficitShareRatio))
        ? Number(recCfg.minDeficitShareRatio)
        : 0.03;

    // 1) Absolute theoretical ceiling gate before touching any LLM:
    // If we have a large budget deficit (e.g. 100K) and these cards cannot even contribute
    // >= minCardSavedFloor OR >= 3% of the deficit, skip wasting time & breaking prefix cache.
    if (
        !emergency
        && deficitTokens >= highDeficitThresholdTokens
        && theoreticalMaxSavedTokens < minCardSavedFloor
        && (theoreticalMaxSavedTokens / Math.max(1, deficitTokens)) < minDeficitShareRatio
    ) {
        return {
            worthMerging: false,
            shouldCallLlm: false,
            llmStrategy: 'skip-negligible-ceiling',
            reason: 'NEGLIGIBLE_GAIN_CEILING',
            beforeCardTokens,
            theoreticalMaxSavedTokens,
            deficitTokens,
            deterministicStage: null,
            deterministicRendered: null,
            deterministicAfterTokens: beforeCardTokens,
            deterministicSavedTokens: 0,
        };
    }

    const isPureForge = Array.isArray(forgeStages)
        && Array.isArray(childRecords)
        && childRecords.length > 0
        && forgeStages.length === childRecords.length;

    if (!isPureForge) {
        // General/mixed recursive merge still requires LLM, guarded by the ceiling gate above.
        return {
            worthMerging: true,
            shouldCallLlm: true,
            llmStrategy: 'sync-llm',
            reason: 'GENERAL_RECURSIVE',
            beforeCardTokens,
            theoreticalMaxSavedTokens,
            deficitTokens,
            deterministicStage: null,
            deterministicRendered: null,
            deterministicAfterTokens: beforeCardTokens,
            deterministicSavedTokens: 0,
        };
    }

    // 2) Pure Forge T2+: run zero-cost deterministic algebraic trial merge BEFORE any LLM call.
    const nonEmptySidecars = forgeStages
        .map(s => (typeof s?.sidecar?.text === 'string' ? s.sidecar.text.trim() : ''))
        .filter(Boolean);
    const uniqueSidecars = [...new Set(nonEmptySidecars)];
    const preservedSidecarText = uniqueSidecars.join('；');
    const totalUniqueSidecarChars = preservedSidecarText.length;
    const maxNarrativeChars = Math.min(1200, Math.max(240, Math.floor(beforeCardTokens * 1.1)));
    // Keep full deduplicated child decision notes intact during deterministic trial merge
    // (up to safety cap) so deterministic Zero-Wait publication & LLM-degraded fallback
    // NEVER drop irreplaceable decision notes.
    const deterministicSidecarCap = Math.min(1800, Math.max(maxNarrativeChars, totalUniqueSidecarChars + 64));
    const deterministicStage = mergeStages(forgeStages, {
        sidecar: preservedSidecarText,
        sidecarMaxChars: deterministicSidecarCap,
        beforeTokens: totalOrigBeforeTokens,
        unitCount: totalUnitCount,
    });
    const deterministicRendered = renderSpanCard({
        spanId,
        level: nextLevel,
        mode: 'forge-todo',
        unitCount: totalUnitCount,
        childSpanIds,
        stage: deterministicStage,
        beforeTokens: totalOrigBeforeTokens,
    });
    const deterministicAfterTokens = estimateTokens(deterministicRendered.content);
    const deterministicSavedTokens = beforeCardTokens - deterministicAfterTokens;

    const hasOpenIssues = Array.isArray(deterministicStage.openIssues) && deterministicStage.openIssues.length > 0;
    const hasRichSidecars = nonEmptySidecars.length >= 2 || totalUniqueSidecarChars > 240;
    const mergedSidecarLen = typeof deterministicStage?.sidecar?.text === 'string'
        ? deterministicStage.sidecar.text.length
        : 0;
    // Check whether deterministic merge kept all deduplicated child decision notes without truncation.
    const sidecarPreservedWithoutLoss = uniqueSidecars.length === 0
        || (totalUniqueSidecarChars <= deterministicSidecarCap && mergedSidecarLen >= totalUniqueSidecarChars);

    const llmMode = String(recCfg.llmMode || 'auto').trim().toLowerCase();
    const asyncLlmInToolLoop = recCfg.asyncLlmInToolLoop !== false;

    let llmStrategy = 'sync-llm';
    let shouldCallLlm = true;
    let reason = 'SYNC_LLM_NARRATIVE';

    if (llmMode === 'off') {
        llmStrategy = 'skip-deterministic-sufficient';
        shouldCallLlm = false;
        reason = 'LLM_MODE_OFF';
    } else if (llmMode !== 'always' && !hasOpenIssues && !hasRichSidecars) {
        // Pure file/test ledger cards without openIssues or rich sidecars need zero LLM synthesis!
        llmStrategy = 'skip-deterministic-sufficient';
        shouldCallLlm = false;
        reason = 'DETERMINISTIC_SUFFICIENT';
    } else if (
        llmMode !== 'always'
        && phase === 'tool_loop'
        && asyncLlmInToolLoop
        && deterministicSavedTokens > 0
        && sidecarPreservedWithoutLoss
    ) {
        // Inherit T1 Zero-Wait: publish lossless deterministic L2 immediately (0ms),
        // hydrate semantic LLM narrative in background for subsequent 0ms replays.
        llmStrategy = 'async-zero-wait';
        shouldCallLlm = true;
        reason = 'TOOL_LOOP_ZERO_WAIT_L2';
    }

    return {
        worthMerging: true,
        shouldCallLlm,
        llmStrategy,
        reason,
        beforeCardTokens,
        theoreticalMaxSavedTokens,
        deficitTokens,
        maxNarrativeChars,
        hasOpenIssues,
        hasRichSidecars,
        sidecarPreservedWithoutLoss,
        deterministicStage,
        deterministicRendered,
        deterministicAfterTokens,
        deterministicSavedTokens,
    };
}

module.exports = {
    sumUnitTokens,
    unitHasTodoDoneSignal,
    isUserTurnBoundaryUnit,
    chooseElasticSpanEnd,
    evaluateRecursiveMergeWorthiness,
};
