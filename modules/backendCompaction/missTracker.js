'use strict';

/**
 * VCP Pure-Backend Compaction · missTracker.js
 *
 * Lightweight, zero-IO, privacy-first in-memory tracker for C_miss signals:
 *   1. archive_recall     : Model invokes ReadCompacted / SearchCompacted / ListCompacted.
 *   2. sidecar_gap_hit    : Recall or reread hits a T1 span before async Sidecar hydration finishes.
 *   3. post_fold_reread   : Model re-reads a recently folded file without intervening mutation.
 *   4. deadend_recurrence : Model re-runs a failing command from a folded span without intervening mutation.
 *
 * Hard invariants:
 *   - NEVER stores raw file paths, code bodies, or shell commands (12-char SHA-256 hashes only).
 *   - Bounded memory (LRU sessions, bounded spans & seen call keys, TTL expiry).
 *   - O(1) instant early-exit when a session has no folded spans.
 */

const { hashIdentifier } = require('./telemetry.js');
const { estimateTokens } = require('./textPhase.js');

const DEFAULT_MAX_SESSIONS = 128;
const DEFAULT_MAX_SPANS_PER_SESSION = 32;
const DEFAULT_MAX_SEEN_CALLS = 512;
const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_REREAD_WINDOW_TURNS = 8;
const DEFAULT_DEADEND_WINDOW_TURNS = 10;

const MUTATE_CMDS = new Set([
    'editcode',
    'createfile',
    'removefile',
    'movefile',
    'movecode',
    'copycode',
    'writefile',
    'replace_file_content',
    'write_to_file',
]);

const READ_CMDS = new Set([
    'readcode',
    'read_file',
    'view_file',
]);

const EXEC_CMDS = new Set([
    'bash',
    'powershellexecutor',
    'evalsymbol',
    'run_command',
    'execute_bash',
]);

const ARCHIVE_TOOL_NAMES = new Set([
    'backendcompactionarchive',
    'readcompacted',
    'searchcompacted',
    'listcompacted',
]);

const ARCHIVE_RECALL_CMDS = new Set([
    'readcompacted',
    'read',
    'searchcompacted',
    'search',
    'listcompacted',
    'list',
]);

const ZERO_FAIL_LINE_RE = /(?:(?:ℹ|#)\s*fail(?:ed|ures?)?\s*[:=]?\s*0\b|\b0\s+fail(?:ed|ures?)?\b|\bfail(?:ed|ures?)?\s*[:=]\s*0\b)/i;
const FAIL_LINE_RE = /(?:✗|✘|❌|\bFAILED\b|\bFAILURE\b|\bFAIL\b(?!\s*[:=]?\s*0\b)|AssertionError|tests?\s+failed|\b[1-9]\d*\s+fail(?:ed|ures?)?\b|\bfail(?:ed|ures?)?\s*[:=]?\s*[1-9]\d*\b|\[exit code:\s*[1-9]\d*\]|\bexited\s*\(exit\s+[1-9]\d*\)|TypeError:|ReferenceError:|SyntaxError:|Error:)/i;

function findFailureSignature(text) {
    if (typeof text !== 'string' || !text.trim()) return '';
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length && i < 200; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        if (ZERO_FAIL_LINE_RE.test(line)) continue;
        if (FAIL_LINE_RE.test(line)) {
            return line.slice(0, 120);
        }
    }
    return '';
}

function parseLineRangeFromText(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(text);
    if (rangeMatch) {
        const s = Math.max(1, Number(rangeMatch[1]));
        const e = Math.max(s, Number(rangeMatch[2]));
        return [s, e];
    }
    const headMatch = /^head:(\d+)$/i.exec(text);
    if (headMatch) {
        return [1, Math.max(1, Number(headMatch[1]))];
    }
    const singleMatch = /^(\d+)$/.exec(text);
    if (singleMatch) {
        const n = Math.max(1, Number(singleMatch[1]));
        return [n, n];
    }
    return null;
}

function parsePathAndRange(args) {
    if (!args || typeof args !== 'object') return null;
    const raw = String(args.path || args.from || args.file_path || '').trim();
    if (!raw) return null;

    let range = null;
    const colonRange = /:(\d+\s*-\s*\d+|head:\d+|\d+)$/i.exec(raw);
    if (colonRange) {
        range = parseLineRangeFromText(colonRange[1]);
    }
    if (!range && args.lines !== undefined) {
        range = parseLineRangeFromText(args.lines);
    }
    if (!range && Number.isFinite(Number(args.start)) && Number.isFinite(Number(args.end))) {
        const s = Math.max(1, Math.floor(Number(args.start)));
        const e = Math.max(s, Math.floor(Number(args.end)));
        range = [s, e];
    }

    const basePath = raw.split(/[:#]/)[0].trim().replace(/\\/g, '/');
    if (!basePath) return null;
    const proj = String(args.projectId || '').trim();
    const pathKey = `${proj}\0${basePath}`;
    return { pathKey, range };
}

function rangesOverlap(rangesA, rangeB) {
    if (!Array.isArray(rangesA) || rangesA.length === 0) return true;
    if (!rangeB) return true;
    for (let i = 0; i < rangesA.length; i++) {
        const r = rangesA[i];
        if (!r) return true;
        if (r[0] <= rangeB[1] && rangeB[0] <= r[1]) return true;
    }
    return false;
}

function normalizeCommandKey(tc) {
    const args = tc?.args && typeof tc.args === 'object' ? tc.args : null;
    const raw = String(args?.script || args?.command_line || args?.cmd || args?.path || '').trim();
    if (!raw) return '';
    const cmdName = String(tc?.command || tc?.toolName || '').trim().toLowerCase();
    return `${cmdName}\0${raw.replace(/\s+/g, ' ').slice(0, 300)}`;
}

function resolveToolResultText(unit, tc, callIdx, totalCalls) {
    if (!unit || !Array.isArray(unit.messages)) return '';
    const callId = tc?.callId || tc?.id || '';
    if (callId) {
        for (let i = 0; i < unit.messages.length; i++) {
            const m = unit.messages[i];
            if (m && m.role === 'tool' && m.tool_call_id === callId && typeof m.content === 'string') {
                return m.content;
            }
        }
    }
    if (Array.isArray(unit.toolResults) && typeof unit.toolResults[callIdx] === 'string') {
        return unit.toolResults[callIdx];
    }
    if (totalCalls === 1) {
        for (let i = unit.messages.length - 1; i >= 0; i--) {
            const m = unit.messages[i];
            if (m && (m.role === 'tool' || m.role === 'user') && typeof m.content === 'string') {
                return m.content;
            }
        }
    }
    return '';
}

function extractFoldTrackablesFromUnits(spanUnits = []) {
    const foldedFiles = [];
    const failedCmds = [];
    if (!Array.isArray(spanUnits)) return { foldedFiles, failedCmds };

    for (let uIdx = 0; uIdx < spanUnits.length; uIdx++) {
        const u = spanUnits[uIdx];
        if (!u || u.kind !== 'fc-exchange' || u.isBackendSpan) continue;
        const calls = Array.isArray(u.toolCalls) ? u.toolCalls : [];
        for (let cIdx = 0; cIdx < calls.length; cIdx++) {
            const tc = calls[cIdx];
            const args = tc?.args && typeof tc.args === 'object' ? tc.args : null;
            const cmd = String(tc?.command || args?.command || tc?.toolName || '').trim().toLowerCase();
            if (READ_CMDS.has(cmd)) {
                const parsed = parsePathAndRange(args);
                if (parsed) foldedFiles.push(parsed);
            } else if (EXEC_CMDS.has(cmd)) {
                const cmdKey = normalizeCommandKey(tc);
                if (!cmdKey) continue;
                const resultText = resolveToolResultText(u, tc, cIdx, calls.length);
                const failSig = findFailureSignature(resultText);
                if (failSig) {
                    failedCmds.push({ cmdKey, failSig });
                }
            }
        }
    }
    return { foldedFiles, failedCmds };
}

function createMissTracker({
    maxSessions = DEFAULT_MAX_SESSIONS,
    maxSpansPerSession = DEFAULT_MAX_SPANS_PER_SESSION,
    maxSeenCalls = DEFAULT_MAX_SEEN_CALLS,
    ttlMs = DEFAULT_TTL_MS,
    rereadWindowTurns = DEFAULT_REREAD_WINDOW_TURNS,
    deadendWindowTurns = DEFAULT_DEADEND_WINDOW_TURNS,
    now = () => Date.now(),
    estimateTokensFn = estimateTokens,
} = {}) {
    const sessions = new Map();
    const globalSpansById = new Map();

    function removeSpanFromGlobal(spanId) {
        if (spanId) globalSpansById.delete(spanId);
    }

    function evictSession(key) {
        const sess = sessions.get(key);
        if (!sess) return;
        for (const span of sess.spans) {
            removeSpanFromGlobal(span.spanId);
        }
        sessions.delete(key);
    }

    function prune(nowMs) {
        for (const [key, sess] of sessions.entries()) {
            if (nowMs - sess.updatedAt > ttlMs) {
                evictSession(key);
            }
        }
        while (sessions.size > maxSessions) {
            const oldestKey = sessions.keys().next().value;
            if (oldestKey === undefined) break;
            evictSession(oldestKey);
        }
    }

    function getOrCreateSession(sessionKey) {
        const key = String(sessionKey || '').trim();
        if (!key) return null;
        const nowMs = now();
        let sess = sessions.get(key);
        if (!sess) {
            prune(nowMs);
            sess = {
                key,
                updatedAt: nowMs,
                turnSeq: 0,
                lastMutationTurn: 0,
                spans: [],
                spansById: new Map(),
                mutatedAtTurn: new Map(),
                seenCallKeys: new Set(),
                summary: {
                    recalls: 0,
                    rereads: 0,
                    deadends: 0,
                    sidecarGapHits: 0,
                    penaltyTokens: 0,
                },
            };
            sessions.set(key, sess);
        } else {
            sess.updatedAt = nowMs;
        }
        return sess;
    }

    function rememberSeenCall(sess, callKey) {
        if (!callKey) return false;
        if (sess.seenCallKeys.has(callKey)) return true;
        sess.seenCallKeys.add(callKey);
        if (sess.seenCallKeys.size > maxSeenCalls) {
            const oldest = sess.seenCallKeys.values().next().value;
            if (oldest !== undefined) sess.seenCallKeys.delete(oldest);
        }
        return false;
    }

    function recordFold(sessionKey, meta = {}) {
        const sess = getOrCreateSession(sessionKey);
        if (!sess) return null;
        const spanId = String(meta.spanId || '').trim();
        if (!spanId) return null;

        const fileRangesByHash = new Map();
        if (Array.isArray(meta.foldedFiles)) {
            for (const item of meta.foldedFiles) {
                if (!item || !item.pathKey) continue;
                const pHash = hashIdentifier(item.pathKey);
                if (!pHash) continue;
                let ranges = fileRangesByHash.get(pHash);
                if (!ranges) {
                    ranges = [];
                    fileRangesByHash.set(pHash, ranges);
                }
                ranges.push(item.range || null);
            }
        }

        const failedCmdsByHash = new Map();
        if (Array.isArray(meta.failedCmds)) {
            for (const item of meta.failedCmds) {
                if (!item || !item.cmdKey) continue;
                const cHash = hashIdentifier(item.cmdKey);
                if (!cHash) continue;
                failedCmdsByHash.set(cHash, hashIdentifier(item.failSig || ''));
            }
        }

        const existing = sess.spansById.get(spanId);
        if (existing) {
            for (const [pHash, ranges] of fileRangesByHash.entries()) {
                const prev = existing.fileRangesByHash.get(pHash) || [];
                existing.fileRangesByHash.set(pHash, prev.concat(ranges));
            }
            for (const [cHash, fHash] of failedCmdsByHash.entries()) {
                existing.failedCmdsByHash.set(cHash, fHash);
            }
            if (meta.awaitingSidecar && !existing.hydratedAt) {
                existing.awaitingSidecar = true;
            }
            return existing;
        }

        const entry = {
            spanId,
            level: Number.isFinite(Number(meta.level)) ? Math.floor(Number(meta.level)) : 1,
            foldKind: String(meta.foldKind || 'unknown').slice(0, 32),
            foldTurn: sess.turnSeq,
            createdAt: now(),
            awaitingSidecar: Boolean(meta.awaitingSidecar),
            hydratedAt: 0,
            fileRangesByHash,
            failedCmdsByHash,
        };

        sess.spans.push(entry);
        sess.spansById.set(spanId, entry);
        globalSpansById.set(spanId, entry);

        while (sess.spans.length > maxSpansPerSession) {
            const dropped = sess.spans.shift();
            if (dropped) {
                sess.spansById.delete(dropped.spanId);
                removeSpanFromGlobal(dropped.spanId);
            }
        }
        return entry;
    }

    function seedSeenUnits(sessionKey, units = []) {
        const key = String(sessionKey || '').trim();
        if (!key || !Array.isArray(units) || units.length === 0) return 0;
        const sess = sessions.get(key);
        if (!sess) return 0;
        let added = 0;
        for (let uIdx = 0; uIdx < units.length; uIdx++) {
            const u = units[uIdx];
            if (!u || u.kind !== 'fc-exchange' || u.isBackendSpan) continue;
            const calls = Array.isArray(u.toolCalls) ? u.toolCalls : [];
            for (let cIdx = 0; cIdx < calls.length; cIdx++) {
                const tc = calls[cIdx];
                const callKey = tc?.callId || tc?.id || `${u.unitHash || uIdx}:${cIdx}`;
                if (!rememberSeenCall(sess, callKey)) added += 1;
            }
        }
        return added;
    }

    function markSidecarHydrated(spanId) {
        const id = String(spanId || '').trim();
        if (!id) return false;
        const entry = globalSpansById.get(id);
        if (!entry) return false;
        entry.hydratedAt = now();
        entry.awaitingSidecar = false;
        return true;
    }

    function findLatestFoldedSpanForFile(sess, pathHash) {
        for (let i = sess.spans.length - 1; i >= 0; i--) {
            const sp = sess.spans[i];
            if (sp.fileRangesByHash.has(pathHash)) return sp;
        }
        return null;
    }

    function findLatestFoldedSpanForFailedCmd(sess, cmdHash) {
        for (let i = sess.spans.length - 1; i >= 0; i--) {
            const sp = sess.spans[i];
            if (sp.failedCmdsByHash.has(cmdHash)) return sp;
        }
        return null;
    }

    function observeUnits(sessionKey, units = []) {
        const key = String(sessionKey || '').trim();
        if (!key || !Array.isArray(units) || units.length === 0) return [];
        const sess = sessions.get(key);
        if (!sess || sess.spans.length === 0) return [];

        const nowMs = now();
        if (nowMs - sess.updatedAt > ttlMs) {
            evictSession(key);
            return [];
        }
        sess.updatedAt = nowMs;
        sess.turnSeq += 1;
        const currentTurn = sess.turnSeq;
        const signals = [];

        for (let uIdx = 0; uIdx < units.length; uIdx++) {
            const u = units[uIdx];
            if (!u || u.kind !== 'fc-exchange' || u.isBackendSpan) continue;
            const calls = Array.isArray(u.toolCalls) ? u.toolCalls : [];
            for (let cIdx = 0; cIdx < calls.length; cIdx++) {
                const tc = calls[cIdx];
                const callKey = tc?.callId || tc?.id || `${u.unitHash || uIdx}:${cIdx}`;
                if (rememberSeenCall(sess, callKey)) continue;

                const args = tc?.args && typeof tc.args === 'object' ? tc.args : null;
                const toolName = String(tc?.toolName || '').trim().toLowerCase();
                const cmd = String(tc?.command || args?.command || toolName).trim().toLowerCase();

                // 1. Track file mutations first so subsequent reads aren't flagged as post_fold_reread.
                if (MUTATE_CMDS.has(cmd)) {
                    const parsed = parsePathAndRange(args);
                    if (parsed) {
                        const pHash = hashIdentifier(parsed.pathKey);
                        if (pHash) sess.mutatedAtTurn.set(pHash, currentTurn);
                    }
                    sess.lastMutationTurn = currentTurn;
                    continue;
                }

                // 2. archive_recall (+ sidecar_gap_hit)
                const isArchiveRecall = ARCHIVE_TOOL_NAMES.has(toolName)
                    || (toolName === 'backendcompactionarchive' && (!cmd || ARCHIVE_RECALL_CMDS.has(cmd)))
                    || ARCHIVE_RECALL_CMDS.has(toolName);
                if (isArchiveRecall) {
                    const reqSpanId = String(args?.spanId || args?.id || '').trim();
                    const matchedSpan = (reqSpanId && sess.spansById.get(reqSpanId))
                        || (reqSpanId && globalSpansById.get(reqSpanId))
                        || sess.spans[sess.spans.length - 1]
                        || null;
                    const turnsSinceFold = matchedSpan ? Math.max(0, currentTurn - matchedSpan.foldTurn) : 0;
                    const duringSidecarGap = Boolean(matchedSpan && matchedSpan.awaitingSidecar && !matchedSpan.hydratedAt);
                    const resultText = resolveToolResultText(u, tc, cIdx, calls.length);
                    const penaltyTokens = resultText ? Math.max(0, Math.floor(estimateTokensFn(resultText))) : 0;

                    sess.summary.recalls += 1;
                    if (duringSidecarGap) sess.summary.sidecarGapHits += 1;
                    sess.summary.penaltyTokens += penaltyTokens;

                    signals.push({
                        signal: 'archive_recall',
                        foldKind: matchedSpan?.foldKind || 'unknown',
                        spanId: reqSpanId || matchedSpan?.spanId || '',
                        spanLevel: matchedSpan?.level ?? 1,
                        turnsSinceFold,
                        duringSidecarGap,
                        targetHash: reqSpanId ? hashIdentifier(reqSpanId) : '',
                        penaltyTokens,
                    });
                    continue;
                }

                // 3. post_fold_reread (+ sidecar_gap_hit + rangeOverlap)
                if (READ_CMDS.has(cmd)) {
                    const parsed = parsePathAndRange(args);
                    if (!parsed) continue;
                    const pHash = hashIdentifier(parsed.pathKey);
                    if (!pHash) continue;
                    const matchedSpan = findLatestFoldedSpanForFile(sess, pHash);
                    if (!matchedSpan) continue;
                    const turnsSinceFold = Math.max(0, currentTurn - matchedSpan.foldTurn);
                    if (turnsSinceFold > rereadWindowTurns) continue;
                    const lastMutTurn = sess.mutatedAtTurn.get(pHash) || 0;
                    if (lastMutTurn > matchedSpan.foldTurn) continue;

                    const foldedRanges = matchedSpan.fileRangesByHash.get(pHash) || [];
                    const rangeOverlap = rangesOverlap(foldedRanges, parsed.range);
                    const duringSidecarGap = Boolean(matchedSpan.awaitingSidecar && !matchedSpan.hydratedAt);
                    const resultText = resolveToolResultText(u, tc, cIdx, calls.length);
                    const penaltyTokens = resultText ? Math.max(0, Math.floor(estimateTokensFn(resultText))) : 0;

                    sess.summary.rereads += 1;
                    if (duringSidecarGap) sess.summary.sidecarGapHits += 1;
                    sess.summary.penaltyTokens += penaltyTokens;

                    signals.push({
                        signal: 'post_fold_reread',
                        foldKind: matchedSpan.foldKind,
                        spanId: matchedSpan.spanId,
                        spanLevel: matchedSpan.level,
                        turnsSinceFold,
                        duringSidecarGap,
                        rangeOverlap,
                        targetHash: pHash,
                        penaltyTokens,
                    });
                    continue;
                }

                // 4. deadend_recurrence
                if (EXEC_CMDS.has(cmd)) {
                    const cmdKey = normalizeCommandKey(tc);
                    if (!cmdKey) continue;
                    const cHash = hashIdentifier(cmdKey);
                    if (!cHash) continue;
                    const matchedSpan = findLatestFoldedSpanForFailedCmd(sess, cHash);
                    if (!matchedSpan) continue;
                    const turnsSinceFold = Math.max(0, currentTurn - matchedSpan.foldTurn);
                    if (turnsSinceFold > deadendWindowTurns) continue;
                    if (sess.lastMutationTurn > matchedSpan.foldTurn) continue;

                    const resultText = resolveToolResultText(u, tc, cIdx, calls.length);
                    const failSig = findFailureSignature(resultText);
                    if (!failSig) continue;

                    const penaltyTokens = Math.max(0, Math.floor(estimateTokensFn(resultText)));
                    sess.summary.deadends += 1;
                    sess.summary.penaltyTokens += penaltyTokens;

                    signals.push({
                        signal: 'deadend_recurrence',
                        foldKind: matchedSpan.foldKind,
                        spanId: matchedSpan.spanId,
                        spanLevel: matchedSpan.level,
                        turnsSinceFold,
                        duringSidecarGap: Boolean(matchedSpan.awaitingSidecar && !matchedSpan.hydratedAt),
                        targetHash: cHash,
                        penaltyTokens,
                    });
                }
            }
        }

        return signals;
    }

    function getSessionSummary(sessionKey) {
        const key = String(sessionKey || '').trim();
        if (!key) return null;
        const sess = sessions.get(key);
        if (!sess) return null;
        const s = sess.summary;
        if (s.recalls === 0 && s.rereads === 0 && s.deadends === 0 && s.sidecarGapHits === 0 && s.penaltyTokens === 0) {
            return null;
        }
        return { ...s };
    }

    return {
        recordFold,
        seedSeenUnits,
        markSidecarHydrated,
        observeUnits,
        getSessionSummary,
        _debugSize: () => ({ sessions: sessions.size, globalSpans: globalSpansById.size }),
    };
}

module.exports = {
    parsePathAndRange,
    rangesOverlap,
    findFailureSignature,
    extractFoldTrackablesFromUnits,
    createMissTracker,
};
