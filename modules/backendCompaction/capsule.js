'use strict';

const crypto = require('crypto');
const {
    computeSpanHash,
    estimateTokens,
    flattenMessageContent,
    replayUnitAltKey,
    verifyFcPairingInvariant,
} = require('./textPhase.js');
const { evaluateGain: defaultEvaluateGain } = require('./llmClient.js');

const CAPSULE_KINDS = Object.freeze({
    FORGE_TODO: 'forge-todo',
    GENERAL_LLM: 'general-llm',
    FLOWLOCK_COMPACT: 'flowlock-compact',
    RECURSIVE_MERGE: 'recursive-merge',
    ASYNC_PREFETCH: 'async-prefetch',
    OVERSIZED_ESCAPE: 'oversized-escape',
    ALGEBRAIC_READ_REDUCE: 'algebraic-read-reduce',
});

function computeContentFingerprint(text) {
    return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function safeSaveSpan(store, record, rawPayload, warnings = null, label = 'saveSpan') {
    if (!store || typeof store.saveSpan !== 'function') {
        if (Array.isArray(warnings)) warnings.push(`${label} 跳过：归档存储不可用，已保留原文`);
        return false;
    }
    try {
        const res = store.saveSpan(record, rawPayload);
        if (res === false) {
            if (Array.isArray(warnings)) warnings.push(`${label} 归档写入返回失败，已保留原文`);
            return false;
        }
        return true;
    } catch (error) {
        if (Array.isArray(warnings)) {
            warnings.push(`${label} 归档写入失败，已保留原文: ${error?.message || String(error)}`);
        }
        return false;
    }
}

function replaceUnitRange(units, startUnitIdx, endUnitIdxExclusive, replacementMessage) {
    const out = [];
    for (let i = 0; i < startUnitIdx; i += 1) {
        out.push(...units[i].messages);
    }
    out.push(replacementMessage);
    for (let i = endUnitIdxExclusive; i < units.length; i += 1) {
        out.push(...units[i].messages);
    }
    return out;
}

function buildRawPayload(spanUnits) {
    const rawMessages = [];
    const safeUnits = Array.isArray(spanUnits) ? spanUnits : [];
    for (const unit of safeUnits) {
        if (Array.isArray(unit?.messages)) {
            for (const msg of unit.messages) rawMessages.push(msg);
        }
    }
    return {
        unitCount: safeUnits.length,
        unitHashes: safeUnits.map(u => u?.unitHash || ''),
        messages: rawMessages,
        canonicalText: safeUnits.map((u, idx) => `--- [unit ${idx} · ${u?.kind || 'plain'}] ---\n${u?.canonicalText || ''}`).join('\n\n'),
    };
}

function computeAltSpanMeta(level, spanUnits, primaryKeys, primarySpanHash, scopeSalt) {
    if (!Array.isArray(spanUnits) || spanUnits.length === 0) {
        return { altSpanHash: '', altFirstKey: '', altKeys: [] };
    }
    const altKeys = spanUnits.map(replayUnitAltKey);
    let diff = false;
    for (let i = 0; i < altKeys.length; i += 1) {
        if (altKeys[i] !== primaryKeys[i]) {
            diff = true;
            break;
        }
    }
    if (!diff) return { altSpanHash: '', altFirstKey: '', altKeys: [] };
    const altSpanHash = computeSpanHash(level, altKeys, scopeSalt);
    if (altSpanHash === primarySpanHash) return { altSpanHash: '', altFirstKey: '', altKeys: [] };
    return { altSpanHash, altFirstKey: altKeys[0] || '', altKeys };
}

function getUnitPrimaryKey(unit, isRecursive = false) {
    if (!unit) return '';
    if (isRecursive && unit.isBackendSpan && unit.spanMeta?.spanId) {
        return String(unit.spanMeta.spanId);
    }
    if (!isRecursive && unit.isBackendSpan && unit.spanMeta?.spanId && !unit.unitHash) {
        return String(unit.spanMeta.spanId);
    }
    return String(unit.unitHash || '');
}

function getUnitAltKey(unit, isRecursive = false) {
    if (!unit) return '';
    if (isRecursive) return getUnitPrimaryKey(unit, true);
    return String(replayUnitAltKey(unit) || '');
}

function matchesSequenceAt(units, start, expectedKeys, keyGetter) {
    if (start < 0 || start + expectedKeys.length > units.length) return false;
    for (let j = 0; j < expectedKeys.length; j += 1) {
        if (keyGetter(units[start + j]) !== expectedKeys[j]) return false;
    }
    return true;
}

/**
 * Verify `targetRange` (when provided) or uniquely locate `sourceKeys` / `altSourceKeys`
 * inside `units[0 .. endLimit)`.
 * Rejects drifted (0 matches) and ambiguous (>= 2 matches) targets.
 */
function locateCapsuleRange(units, sourceKeys, altSourceKeys = [], options = {}) {
    if (!Array.isArray(units) || !Array.isArray(sourceKeys) || sourceKeys.length === 0) {
        return { ok: false, reason: 'INVALID_SOURCE_KEYS', matchCount: 0 };
    }
    const isRecursive = Boolean(options.isRecursive);
    const hasAlt = Array.isArray(altSourceKeys) && altSourceKeys.length === sourceKeys.length && altSourceKeys.every(Boolean);
    const endLimit = Number.isInteger(options.endLimit)
        ? Math.min(units.length, Math.max(0, options.endLimit))
        : units.length;
    const primaryGetter = u => getUnitPrimaryKey(u, isRecursive);
    const altGetter = u => getUnitAltKey(u, isRecursive);

    const targetRange = options.targetRange;
    if (targetRange && Number.isInteger(targetRange.start) && Number.isInteger(targetRange.end)) {
        const { start, end } = targetRange;
        if (start >= 0 && end <= endLimit && end - start === sourceKeys.length) {
            if (matchesSequenceAt(units, start, sourceKeys, primaryGetter)) {
                return { ok: true, start, end, matchKind: 'primary', matchCount: 1 };
            }
            if (hasAlt && matchesSequenceAt(units, start, altSourceKeys, altGetter)) {
                return { ok: true, start, end, matchKind: 'alt', matchCount: 1 };
            }
        }
        // Target range provided by caller drifted: fall through to strict unique relocation
        // ONLY if caller explicitly opted into allowRelocate; otherwise reject drift immediately.
        if (options.allowRelocate !== true) {
            return { ok: false, reason: 'DRIFT_TARGET_RANGE_MISMATCH', matchCount: 0 };
        }
    }

    const matches = [];
    const maxStart = endLimit - sourceKeys.length;
    for (let i = 0; i <= maxStart; i += 1) {
        if (matchesSequenceAt(units, i, sourceKeys, primaryGetter)) {
            matches.push({ start: i, end: i + sourceKeys.length, matchKind: 'primary' });
        } else if (hasAlt && matchesSequenceAt(units, i, altSourceKeys, altGetter)) {
            matches.push({ start: i, end: i + sourceKeys.length, matchKind: 'alt' });
        }
    }

    if (matches.length === 1) {
        return { ok: true, ...matches[0], matchCount: 1 };
    }
    if (matches.length > 1) {
        return { ok: false, reason: 'DRIFT_AMBIGUOUS', matchCount: matches.length };
    }
    return { ok: false, reason: 'DRIFT_NO_MATCH', matchCount: 0 };
}

function lookupAuthoritativeSpan(store, spanHash, altSpanHash, scopeKey) {
    if (!store || typeof store.lookupBySpanHash !== 'function') return null;
    const opts = { scopeKey: String(scopeKey || '') };
    const primary = spanHash ? store.lookupBySpanHash(spanHash, opts) : null;
    if (primary && primary.cardContent) return primary;
    if (altSpanHash && altSpanHash !== spanHash) {
        const alt = store.lookupBySpanHash(altSpanHash, opts);
        if (alt && alt.cardContent) return alt;
    }
    return null;
}

/**
 * Construct a normalized unit-range Compaction Capsule carrying an explicit coverage proof.
 */
function createUnitRangeCapsule(spec = {}) {
    const level = Math.max(1, Math.floor(Number(spec.level) || 1));
    const scopeKey = String(spec.scopeKey || '');
    const sourceKeys = Array.isArray(spec.sourceKeys) ? spec.sourceKeys.map(k => String(k || '')).filter(Boolean) : [];
    const spanUnits = Array.isArray(spec.spanUnits) ? spec.spanUnits : null;
    const spanHash = String(spec.spanHash || '');
    const spanId = String(spec.spanId || '');
    const childSpanIds = Array.isArray(spec.childSpanIds) ? spec.childSpanIds.filter(Boolean) : [];
    const isRecursive = Boolean(spec.isRecursive || level > 1 || childSpanIds.length > 0);

    let altSpanHash = String(spec.altSpanHash || '');
    let altFirstKey = String(spec.altFirstKey || '');
    let altSourceKeys = Array.isArray(spec.altSourceKeys) ? spec.altSourceKeys.filter(Boolean) : [];

    // Centrally populate dual-phase replay metadata (altSpanHash / altFirstKey / altSourceKeys)
    // whenever level-1 raw spanUnits are available so no compaction branch can silently omit it.
    if (!isRecursive && spanUnits && spanUnits.length === sourceKeys.length && sourceKeys.length > 0) {
        if (!altSpanHash || !altFirstKey || altSourceKeys.length !== sourceKeys.length) {
            const altMeta = computeAltSpanMeta(level, spanUnits, sourceKeys, spanHash, scopeKey);
            if (!altSpanHash && altMeta.altSpanHash) altSpanHash = altMeta.altSpanHash;
            if (!altFirstKey && altMeta.altFirstKey) altFirstKey = altMeta.altFirstKey;
            if (altSourceKeys.length !== sourceKeys.length && altMeta.altKeys.length === sourceKeys.length) {
                altSourceKeys = altMeta.altKeys;
            }
        }
    }

    const cardContent = typeof spec.cardContent === 'string'
        ? spec.cardContent
        : (typeof spec.replacement?.content === 'string' ? spec.replacement.content : '');
    const replacement = spec.replacement && typeof spec.replacement === 'object'
        ? spec.replacement
        : (cardContent ? { role: 'user', content: cardContent } : null);

    const coveredUnitCount = Number.isInteger(spec.coveredUnitCount)
        ? spec.coveredUnitCount
        : (spanUnits ? spanUnits.length : sourceKeys.length);

    const unitCount = Number.isInteger(spec.unitCount) && spec.unitCount > 0
        ? spec.unitCount
        : coveredUnitCount;

    const beforeTokens = Number.isFinite(Number(spec.beforeTokens)) ? Number(spec.beforeTokens) : 0;
    const afterTokens = Number.isFinite(Number(spec.afterTokens))
        ? Number(spec.afterTokens)
        : estimateTokens(cardContent);

    const rawPayload = spec.rawPayload !== undefined
        ? spec.rawPayload
        : (spanUnits ? buildRawPayload(spanUnits) : null);

    return {
        capsuleId: String(spec.capsuleId || spanId || ''),
        kind: String(spec.kind || spec.mode || CAPSULE_KINDS.GENERAL_LLM),
        replacementKind: 'unit-range',
        scopeKey,
        level,
        mode: String(spec.mode || spec.kind || CAPSULE_KINDS.GENERAL_LLM),
        spanId,
        spanHash,
        altSpanHash,
        firstKey: String(spec.firstKey || sourceKeys[0] || ''),
        altFirstKey,
        sourceKeys,
        altSourceKeys,
        spanLength: Number.isInteger(spec.spanLength) && spec.spanLength > 0 ? spec.spanLength : sourceKeys.length,
        unitCount,
        coveredUnitCount,
        partialCoverage: Boolean(spec.partialCoverage),
        childSpanIds,
        isRecursive,
        targetRange: spec.targetRange || null,
        allowRelocate: spec.allowRelocate === true,
        endLimit: Number.isInteger(spec.endLimit) ? spec.endLimit : null,
        cardContent,
        replacement,
        stage: spec.stage || null,
        beforeTokens,
        afterTokens,
        gainPolicy: spec.gainPolicy || { check: true },
        rawPayload,
        persistOnly: Boolean(spec.persistOnly),
        staged: Boolean(spec.staged),
        alreadyPersisted: Boolean(spec.alreadyPersisted),
        preferExistingOnConflict: spec.preferExistingOnConflict !== false,
        label: String(spec.label || spec.mode || 'CompactionCapsule'),
        trigger: String(spec.trigger || spec.mode || 'compaction'),
        meta: spec.meta && typeof spec.meta === 'object' ? { ...spec.meta } : {},
    };
}

/**
 * Construct an in-place message-patch Compaction Capsule (used by oversized-escape & algebraic-read-reduce).
 */
function createMessagePatchCapsule(spec = {}) {
    const patches = Array.isArray(spec.patches) ? spec.patches.map(p => ({
        unitIdx: Number(p.unitIdx),
        expectedUnitHash: String(p.expectedUnitHash || ''),
        msgIdx: Number(p.msgIdx),
        expectedRole: String(p.expectedRole || ''),
        expectedToolCallId: p.expectedToolCallId || null,
        expectedContentHash: String(p.expectedContentHash || ''),
        spanId: String(p.spanId || ''),
        spanHash: String(p.spanHash || ''),
        mode: String(p.mode || spec.mode || 'message-patch'),
        beforeTokens: Number(p.beforeTokens) || 0,
        afterTokens: Number(p.afterTokens) || 0,
        replacementContent: String(p.replacementContent || ''),
        rawPayload: p.rawPayload || null,
        label: String(p.label || spec.label || 'message-patch'),
        meta: p.meta && typeof p.meta === 'object' ? { ...p.meta } : {},
    })) : [];

    return {
        capsuleId: String(spec.capsuleId || (patches[0]?.spanId) || ''),
        kind: String(spec.kind || spec.mode || CAPSULE_KINDS.ALGEBRAIC_READ_REDUCE),
        replacementKind: 'message-patch',
        scopeKey: String(spec.scopeKey || ''),
        level: Math.max(1, Math.floor(Number(spec.level) || 1)),
        mode: String(spec.mode || spec.kind || CAPSULE_KINDS.ALGEBRAIC_READ_REDUCE),
        trigger: String(spec.trigger || spec.mode || 'message-patch'),
        patches,
        allOrNothing: spec.allOrNothing === true,
        preferExistingOnConflict: spec.preferExistingOnConflict !== false,
        label: String(spec.label || spec.mode || 'MessagePatchCapsule'),
        meta: spec.meta && typeof spec.meta === 'object' ? { ...spec.meta } : {},
    };
}

function buildCommittedSpanSummary(capsule, overrides = {}) {
    const base = {
        trigger: capsule.trigger,
        capsuleId: overrides.spanId || capsule.capsuleId || capsule.spanId,
        capsuleKind: capsule.kind,
        spanId: overrides.spanId || capsule.spanId,
        spanHash: capsule.spanHash,
        altSpanHash: capsule.altSpanHash || '',
        level: overrides.level || capsule.level,
        mode: overrides.mode || capsule.mode,
        cardMessage: overrides.cardMessage !== undefined ? overrides.cardMessage : capsule.replacement,
        reused: Boolean(overrides.reused),
        beforeTokens: overrides.beforeTokens !== undefined ? overrides.beforeTokens : capsule.beforeTokens,
        afterTokens: overrides.afterTokens !== undefined ? overrides.afterTokens : capsule.afterTokens,
        coveredUnitCount: capsule.coveredUnitCount,
        partialCoverage: capsule.partialCoverage,
    };
    if (capsule.meta && typeof capsule.meta === 'object') {
        Object.assign(base, capsule.meta);
    }
    return base;
}

function commitUnitRangeCapsule(capsule, ctx = {}) {
    const store = ctx.store || null;
    const units = ctx.units || null;
    const warnings = Array.isArray(ctx.warnings) ? ctx.warnings : null;
    const noGainMemory = ctx.noGainMemory || null;
    const evaluateGainFn = typeof ctx.evaluateGain === 'function' ? ctx.evaluateGain : defaultEvaluateGain;

    // 1. Structural & coverage proof invariant
    if (!capsule.spanHash || !capsule.spanId || !capsule.cardContent || !capsule.replacement) {
        return { ok: false, committed: false, reason: 'INVALID_CAPSULE' };
    }
    if (!Array.isArray(capsule.sourceKeys) || capsule.sourceKeys.length === 0) {
        return { ok: false, committed: false, reason: 'EMPTY_COVERAGE' };
    }
    if (capsule.coveredUnitCount !== capsule.sourceKeys.length) {
        if (warnings) {
            warnings.push(`${capsule.label} 拒绝提交：覆盖证明不一致 (covered=${capsule.coveredUnitCount}, sourceKeys=${capsule.sourceKeys.length})`);
        }
        return { ok: false, committed: false, reason: 'COVERAGE_MISMATCH' };
    }

    // 2. Drift & uniqueness verification against current working units (unless persistOnly)
    let matchRange = null;
    if (!capsule.persistOnly) {
        if (!Array.isArray(units) || units.length === 0) {
            return { ok: false, committed: false, reason: 'MISSING_UNITS' };
        }
        const located = locateCapsuleRange(units, capsule.sourceKeys, capsule.altSourceKeys, {
            targetRange: capsule.targetRange,
            allowRelocate: capsule.allowRelocate,
            endLimit: capsule.endLimit,
            isRecursive: capsule.isRecursive,
        });
        if (!located.ok) {
            return {
                ok: false,
                committed: false,
                reason: located.reason,
                matchCount: located.matchCount || 0,
            };
        }
        matchRange = { start: located.start, end: located.end, matchKind: located.matchKind };
    }

    // 3. Authoritative dedup / race protection (never let stale async candidate overwrite newer commit)
    const existing = lookupAuthoritativeSpan(store, capsule.spanHash, capsule.altSpanHash, capsule.scopeKey);
    if (existing && existing.cardContent && capsule.preferExistingOnConflict) {
        const existingMsg = { role: 'user', content: existing.cardContent };
        const existingAfterTokens = Number(existing.afterTokens) || estimateTokens(existing.cardContent);
        if (capsule.persistOnly) {
            return {
                ok: true,
                committed: true,
                reused: true,
                persisted: true,
                reason: 'REUSED_EXISTING',
                messages: null,
                matchRange: null,
                span: buildCommittedSpanSummary(capsule, {
                    spanId: existing.spanId || capsule.spanId,
                    level: existing.level || capsule.level,
                    mode: existing.mode || capsule.mode,
                    cardMessage: existingMsg,
                    reused: true,
                    afterTokens: existingAfterTokens,
                }),
            };
        }
        const candidateMessages = replaceUnitRange(units, matchRange.start, matchRange.end, existingMsg);
        const fc = verifyFcPairingInvariant(candidateMessages);
        if (!fc.ok) {
            if (warnings) {
                warnings.push(`${capsule.label} 复用权威记录未通过 FC 门禁，已保留原文: ${fc.reason}`);
            }
            return { ok: false, committed: false, reason: 'FC_INVARIANT_FAILED', fcReason: fc.reason };
        }
        if (existing.staged === true && typeof store?.markSpanActivated === 'function') {
            store.markSpanActivated(existing.spanId || capsule.spanId);
        }
        return {
            ok: true,
            committed: true,
            reused: true,
            persisted: true,
            reason: 'REUSED_EXISTING',
            messages: candidateMessages,
            matchRange,
            span: buildCommittedSpanSummary(capsule, {
                spanId: existing.spanId || capsule.spanId,
                level: existing.level || capsule.level,
                mode: existing.mode || capsule.mode,
                cardMessage: existingMsg,
                reused: true,
                afterTokens: existingAfterTokens,
            }),
        };
    }

    // 4. Gain gate (only when committing a fresh record)
    const gainPolicy = capsule.gainPolicy || { check: true };
    if (gainPolicy.check !== false && !capsule.alreadyPersisted) {
        const compareBefore = Number.isFinite(Number(gainPolicy.compareBeforeTokens))
            ? Number(gainPolicy.compareBeforeTokens)
            : capsule.beforeTokens;
        if (gainPolicy.requireStrictShrinkOnly) {
            if (!gainPolicy.emergency && capsule.afterTokens >= compareBefore) {
                noGainMemory?.remember?.(capsule.spanHash);
                return { ok: false, committed: false, reason: 'NO_GAIN' };
            }
        } else {
            const gain = evaluateGainFn(compareBefore, capsule.afterTokens, {
                minSavedTokens: gainPolicy.minSavedTokens,
                minRatio: gainPolicy.minRatio,
                emergency: Boolean(gainPolicy.emergency),
            });
            if (!gain.ok) {
                noGainMemory?.remember?.(capsule.spanHash);
                return { ok: false, committed: false, reason: 'NO_GAIN' };
            }
        }
    }

    // 5. Materialize & verify FC pairing invariant BEFORE touching archiveStore
    let candidateMessages = null;
    if (!capsule.persistOnly) {
        candidateMessages = replaceUnitRange(units, matchRange.start, matchRange.end, capsule.replacement);
        const fc = verifyFcPairingInvariant(candidateMessages);
        if (!fc.ok) {
            if (warnings) {
                warnings.push(`${capsule.label} 拼接未通过 FC 门禁，已拒绝提交并保留原文: ${fc.reason}`);
            }
            return { ok: false, committed: false, reason: 'FC_INVARIANT_FAILED', fcReason: fc.reason };
        }
    }

    // 6. Lossless archive commit gate (if saveSpan fails, NEVER replace working context)
    if (!capsule.alreadyPersisted) {
        const record = {
            spanId: capsule.spanId,
            spanHash: capsule.spanHash,
            altSpanHash: capsule.altSpanHash || '',
            scopeKey: capsule.scopeKey,
            level: capsule.level,
            mode: capsule.mode,
            unitCount: capsule.unitCount,
            spanLength: capsule.spanLength || capsule.sourceKeys.length,
            firstKey: capsule.firstKey || capsule.sourceKeys[0] || '',
            altFirstKey: capsule.altFirstKey || '',
            childSpanIds: capsule.childSpanIds || [],
            cardContent: capsule.cardContent,
            stage: capsule.stage || null,
            beforeTokens: capsule.beforeTokens,
            afterTokens: capsule.afterTokens,
            staged: Boolean(capsule.staged),
            createdAt: Date.now(),
        };
        const saved = safeSaveSpan(store, record, capsule.rawPayload, warnings, capsule.label);
        if (!saved) {
            return { ok: false, committed: false, reason: 'ARCHIVE_SAVE_FAILED' };
        }
    }

    return {
        ok: true,
        committed: true,
        reused: Boolean(capsule.alreadyPersisted),
        persisted: true,
        reason: 'OK',
        messages: candidateMessages,
        matchRange,
        span: buildCommittedSpanSummary(capsule, {
            reused: Boolean(capsule.alreadyPersisted),
        }),
    };
}

function materializePatchedUnits(units, patchMap) {
    const out = [];
    for (let uIdx = 0; uIdx < units.length; uIdx += 1) {
        const u = units[uIdx];
        const msgs = Array.isArray(u?.messages) ? u.messages : [];
        for (let mIdx = 0; mIdx < msgs.length; mIdx += 1) {
            const key = `${uIdx}:${mIdx}`;
            const replacementText = patchMap.get(key);
            if (replacementText !== undefined) {
                out.push({ ...msgs[mIdx], content: replacementText });
            } else {
                out.push(msgs[mIdx]);
            }
        }
    }
    return out;
}

function commitMessagePatchCapsule(capsule, ctx = {}) {
    const store = ctx.store || null;
    const units = ctx.units || null;
    const warnings = Array.isArray(ctx.warnings) ? ctx.warnings : null;

    if (!Array.isArray(units) || units.length === 0 || !Array.isArray(capsule.patches) || capsule.patches.length === 0) {
        return { ok: false, committed: false, reason: 'INVALID_CAPSULE' };
    }

    // 1. Validate every patch against live unitHash / role / tool_call_id / content fingerprint (anti-drift)
    const verifiedPatches = [];
    let driftedCount = 0;
    for (const p of capsule.patches) {
        if (!p.spanHash || !p.spanId || !p.replacementContent) {
            driftedCount += 1;
            continue;
        }
        const u = units[p.unitIdx];
        if (!u || String(u.unitHash || '') !== p.expectedUnitHash) {
            driftedCount += 1;
            continue;
        }
        const msg = Array.isArray(u.messages) ? u.messages[p.msgIdx] : null;
        if (!msg) {
            driftedCount += 1;
            continue;
        }
        if (p.expectedRole && msg.role !== p.expectedRole) {
            driftedCount += 1;
            continue;
        }
        if ((p.expectedToolCallId || null) !== (msg.tool_call_id || null)) {
            driftedCount += 1;
            continue;
        }
        const liveContent = typeof msg.content === 'string' ? msg.content : flattenMessageContent(msg.content);
        if (p.expectedContentHash && computeContentFingerprint(liveContent) !== p.expectedContentHash) {
            driftedCount += 1;
            continue;
        }
        verifiedPatches.push(p);
    }

    if (verifiedPatches.length === 0 || (capsule.allOrNothing && driftedCount > 0)) {
        return { ok: false, committed: false, reason: 'DRIFT_PATCH_MISMATCH', driftedCount };
    }

    // 2. Pre-check FC invariant before persisting anything
    const previewMap = new Map();
    for (const p of verifiedPatches) {
        const existing = capsule.preferExistingOnConflict
            ? lookupAuthoritativeSpan(store, p.spanHash, '', capsule.scopeKey)
            : null;
        previewMap.set(`${p.unitIdx}:${p.msgIdx}`, existing?.cardContent || p.replacementContent);
    }
    const precheckMessages = materializePatchedUnits(units, previewMap);
    const preFc = verifyFcPairingInvariant(precheckMessages);
    if (!preFc.ok) {
        if (warnings) {
            warnings.push(`${capsule.label} 未通过 FC 门禁，已保留原文: ${preFc.reason}`);
        }
        return { ok: false, committed: false, reason: 'FC_INVARIANT_FAILED', fcReason: preFc.reason };
    }

    // 3. Archive each patch first (lossless guarantee); drop any patch whose archive write fails
    const appliedPatches = [];
    const finalPatchMap = new Map();
    let totalBeforeTokens = 0;
    let totalAfterTokens = 0;
    let reusedAll = true;
    let archiveFailedCount = 0;

    for (const p of verifiedPatches) {
        const existing = capsule.preferExistingOnConflict
            ? lookupAuthoritativeSpan(store, p.spanHash, '', capsule.scopeKey)
            : null;
        if (existing && existing.cardContent) {
            const effectiveText = existing.cardContent;
            const effectiveAfter = Number(existing.afterTokens) || estimateTokens(effectiveText);
            finalPatchMap.set(`${p.unitIdx}:${p.msgIdx}`, effectiveText);
            appliedPatches.push({
                ...p,
                spanId: existing.spanId || p.spanId,
                replacementContent: effectiveText,
                afterTokens: effectiveAfter,
                reused: true,
            });
            totalBeforeTokens += p.beforeTokens;
            totalAfterTokens += effectiveAfter;
            continue;
        }

        reusedAll = false;
        const saved = safeSaveSpan(store, {
            spanId: p.spanId,
            spanHash: p.spanHash,
            altSpanHash: '',
            scopeKey: capsule.scopeKey,
            level: capsule.level,
            mode: p.mode || capsule.mode,
            unitCount: 1,
            spanLength: 1,
            firstKey: p.expectedUnitHash || '',
            altFirstKey: '',
            childSpanIds: [],
            cardContent: p.replacementContent,
            stage: null,
            beforeTokens: p.beforeTokens,
            afterTokens: p.afterTokens,
            createdAt: Date.now(),
        }, p.rawPayload, warnings, p.label || capsule.label);

        if (!saved) {
            archiveFailedCount += 1;
            if (capsule.allOrNothing) {
                return { ok: false, committed: false, reason: 'ARCHIVE_SAVE_FAILED', archiveFailedCount };
            }
            continue;
        }

        finalPatchMap.set(`${p.unitIdx}:${p.msgIdx}`, p.replacementContent);
        appliedPatches.push({ ...p, reused: false });
        totalBeforeTokens += p.beforeTokens;
        totalAfterTokens += p.afterTokens;
    }

    if (appliedPatches.length === 0) {
        return { ok: false, committed: false, reason: 'ARCHIVE_SAVE_FAILED', archiveFailedCount };
    }

    // 4. Final materialization & FC invariant double-check
    const finalMessages = materializePatchedUnits(units, finalPatchMap);
    const finalFc = verifyFcPairingInvariant(finalMessages);
    if (!finalFc.ok) {
        if (warnings) {
            warnings.push(`${capsule.label} 最终物化未通过 FC 门禁，已保留原文: ${finalFc.reason}`);
        }
        return { ok: false, committed: false, reason: 'FC_INVARIANT_FAILED', fcReason: finalFc.reason };
    }

    const firstPatch = appliedPatches[0];
    return {
        ok: true,
        committed: true,
        reused: reusedAll,
        persisted: true,
        reason: reusedAll ? 'REUSED_EXISTING' : 'OK',
        messages: finalMessages,
        appliedPatches,
        span: {
            trigger: capsule.trigger,
            capsuleId: firstPatch.spanId,
            capsuleKind: capsule.kind,
            spanId: firstPatch.spanId,
            level: capsule.level,
            mode: capsule.mode,
            reused: reusedAll,
            beforeTokens: totalBeforeTokens,
            afterTokens: totalAfterTokens,
            coveredUnitCount: appliedPatches.length,
            partialCoverage: appliedPatches.length < capsule.patches.length,
            ...(capsule.meta || {}),
        },
    };
}

/**
 * Single authoritative Compaction Capsule commit gate.
 * Every compaction path (T1, Mode B, recursive L2+, async prefetch, detached persist,
 * oversized escape, algebraic read reduction) MUST commit through this gate.
 */
function commitCompactionCapsule(capsule, ctx = {}) {
    if (!capsule || typeof capsule !== 'object') {
        return { ok: false, committed: false, reason: 'INVALID_CAPSULE' };
    }
    if (capsule.replacementKind === 'message-patch') {
        return commitMessagePatchCapsule(capsule, ctx);
    }
    return commitUnitRangeCapsule(capsule, ctx);
}

module.exports = {
    CAPSULE_KINDS,
    safeSaveSpan,
    replaceUnitRange,
    buildRawPayload,
    computeAltSpanMeta,
    computeContentFingerprint,
    locateCapsuleRange,
    createUnitRangeCapsule,
    createMessagePatchCapsule,
    commitCompactionCapsule,
};
