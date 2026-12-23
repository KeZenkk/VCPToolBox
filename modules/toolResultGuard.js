'use strict';

/**
 * VCP In-Stream Tool Result Guard (Single Source of Truth)
 *
 * Dual-layer deterministic protection applied at the tool-result ingress boundary
 * (before messages enter `currentMessagesForLoop` and before `emitNativeToolResults`
 * persists them to client history), keeping live loop messages and cross-turn
 * replayed history byte-identical so KV prefix caches are never invalidated.
 *
 * Layer 1 (Channel ②): Low-entropy / high-token-inflation payload folding
 *   - High-density numeric / byte arrays (e.g. `[81,171,213,...]` that trigger 2.5x
 *     digit-by-digit tokenization blowups on Gemini).
 *   - Oversized base64 / data-URI blobs inside text parts (structured `image_url`
 *     parts are never touched).
 *   - Oversized continuous hex / raw binary dumps (>= 512 chars; preserves hashes/UUIDs).
 *   - Consecutive identical log spam lines (>= 16 repeats).
 *
 * Layer 2 (Channel ①): Per-item & per-batch water-filling volume cap
 *   - Accounts for residual dense-digit tokenization weight (Gemini 1-digit/token).
 *   - Preserves head (structure/headers) + tail (error stacks/exit codes) with
 *     UTF-16 surrogate-pair safety and newline alignment.
 *   - Spills original full text to `<VCPToolBox>/data/tool-result-spills/` with
 *     bounded retention so no diagnostic data is silently lost.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_SPILL_DIR = path.join(REPO_ROOT, 'data', 'tool-result-spills');

const DEFAULTS = Object.freeze({
    enabled: true,
    maxItemChars: 36000,
    maxBatchChars: 56000,
    headRatio: 0.65,
    minPerPartChars: 1200,
    numericArrayMinItems: 48,
    numericArrayMinChars: 240,
    hexMinChars: 512,
    dataUriBase64MinChars: 1024,
    bareBase64MinChars: 2048,
    repeatLineMinCount: 16,
    spillEnabled: true,
    spillDir: DEFAULT_SPILL_DIR,
    spillMaxFiles: 120,
    spillTtlMs: 24 * 60 * 60 * 1000,
    minSpillChars: 4000,
});

function parseBoolEnv(raw, fallback) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    if (typeof raw === 'boolean') return raw;
    const norm = String(raw).trim().toLowerCase();
    if (['0', 'false', 'off', 'no', 'disabled'].includes(norm)) return false;
    if (['1', 'true', 'on', 'yes', 'enabled'].includes(norm)) return true;
    return fallback;
}

function parseIntEnv(raw, fallback, min, max) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number.parseInt(String(raw).trim(), 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function parseFloatEnv(raw, fallback, min, max) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number.parseFloat(String(raw).trim());
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function resolveToolResultGuardConfig(overrides = {}, env = process.env) {
    const o = overrides && typeof overrides === 'object' ? overrides : {};
    const e = env && typeof env === 'object' ? env : {};
    const maxItemChars = parseIntEnv(
        o.maxItemChars ?? e.TOOL_RESULT_MAX_CHARS,
        DEFAULTS.maxItemChars,
        1000,
        2_000_000
    );
    const maxBatchChars = Math.max(
        maxItemChars,
        parseIntEnv(
            o.maxBatchChars ?? e.TOOL_RESULT_BATCH_MAX_CHARS,
            DEFAULTS.maxBatchChars,
            2000,
            4_000_000
        )
    );
    const spillDirRaw = o.spillDir ?? e.TOOL_RESULT_SPILL_DIR;
    const spillDir = typeof spillDirRaw === 'string' && spillDirRaw.trim()
        ? path.resolve(spillDirRaw.trim())
        : DEFAULTS.spillDir;

    return {
        enabled: parseBoolEnv(o.enabled ?? e.TOOL_RESULT_GUARD_ENABLED, DEFAULTS.enabled),
        maxItemChars,
        maxBatchChars,
        headRatio: parseFloatEnv(o.headRatio ?? e.TOOL_RESULT_HEAD_RATIO, DEFAULTS.headRatio, 0.2, 0.85),
        minPerPartChars: parseIntEnv(o.minPerPartChars, DEFAULTS.minPerPartChars, 256, 8000),
        numericArrayMinItems: parseIntEnv(o.numericArrayMinItems, DEFAULTS.numericArrayMinItems, 16, 10000),
        numericArrayMinChars: parseIntEnv(o.numericArrayMinChars, DEFAULTS.numericArrayMinChars, 64, 100000),
        hexMinChars: parseIntEnv(o.hexMinChars, DEFAULTS.hexMinChars, 128, 100000),
        dataUriBase64MinChars: parseIntEnv(o.dataUriBase64MinChars, DEFAULTS.dataUriBase64MinChars, 256, 100000),
        bareBase64MinChars: parseIntEnv(o.bareBase64MinChars, DEFAULTS.bareBase64MinChars, 512, 100000),
        repeatLineMinCount: parseIntEnv(o.repeatLineMinCount, DEFAULTS.repeatLineMinCount, 6, 10000),
        spillEnabled: parseBoolEnv(o.spillEnabled ?? e.TOOL_RESULT_SPILL_ENABLED, DEFAULTS.spillEnabled),
        spillDir,
        spillMaxFiles: parseIntEnv(o.spillMaxFiles ?? e.TOOL_RESULT_SPILL_MAX_FILES, DEFAULTS.spillMaxFiles, 10, 2000),
        spillTtlMs: parseIntEnv(o.spillTtlMs, DEFAULTS.spillTtlMs, 60_000, 30 * 24 * 60 * 60 * 1000),
        minSpillChars: parseIntEnv(o.minSpillChars, DEFAULTS.minSpillChars, 500, 200000),
    };
}

function sha256Short(text) {
    return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

/**
 * UTF-16 surrogate-pair safe head slice with optional newline boundary snap.
 */
function sliceSafeHead(text, maxChars) {
    if (maxChars <= 0) return '';
    if (text.length <= maxChars) return text;
    let end = maxChars;
    const prev = text.charCodeAt(end - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
    // Snap back to a nearby newline within the last 12% so code/log lines stay intact.
    const snapFloor = Math.floor(end * 0.88);
    const nl = text.lastIndexOf('\n', end);
    if (nl >= snapFloor && nl > 0) {
        end = nl;
    }
    return text.slice(0, end);
}

/**
 * UTF-16 surrogate-pair safe tail slice with optional newline boundary snap.
 */
function sliceSafeTail(text, maxChars) {
    if (maxChars <= 0) return '';
    if (text.length <= maxChars) return text;
    let start = text.length - maxChars;
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
    // Snap forward to a nearby newline within the first 12% of the tail window.
    const snapCeil = start + Math.floor(maxChars * 0.12);
    const nl = text.indexOf('\n', start);
    if (nl !== -1 && nl <= snapCeil && nl + 1 < text.length) {
        start = nl + 1;
    }
    return text.slice(start);
}

/**
 * O(N) linear estimator of extra tokens induced by high-density digit clusters
 * (e.g. byte arrays `[81,171,213,...]`, numeric tables, long digit runs) under
 * digit-splitting tokenizers like Gemini (~1 token/digit vs 1/3 token/char heuristic).
 *
 * Ordinary short numbers (years, ports, line numbers, IPs, small arrays) contribute
 * strictly 0 so baseline estimates and existing tests never drift.
 */
function estimateDenseDigitExtraTokens(text) {
    if (typeof text !== 'string' || text.length < 16) return 0;
    const len = text.length;
    let extraDigits = 0;

    // Track clusters made solely of digits and numeric separators (comma, space, tab, colon, minus, dot, brackets).
    let clusterDigits = 0;
    let clusterLen = 0;
    let runDigits = 0;
    let longSingleRunDigits = 0;

    const flushCluster = () => {
        if (clusterDigits >= 32 && clusterDigits * 100 >= clusterLen * 52) {
            extraDigits += clusterDigits;
        } else if (longSingleRunDigits > 0) {
            extraDigits += longSingleRunDigits;
        }
        clusterDigits = 0;
        clusterLen = 0;
        longSingleRunDigits = 0;
    };

    for (let i = 0; i < len; i += 1) {
        const c = text.charCodeAt(i);
        if (c >= 48 && c <= 57) { // '0'..'9'
            clusterDigits += 1;
            clusterLen += 1;
            runDigits += 1;
        } else {
            if (runDigits >= 16) longSingleRunDigits += runDigits;
            runDigits = 0;
            // Numeric cluster separators: ',' ' ' '\t' '\r' '\n' '-' '.' '[' ']'
            if (
                c === 44 || c === 32 || c === 9 || c === 10 || c === 13 ||
                c === 45 || c === 46 || c === 91 || c === 93
            ) {
                if (clusterDigits > 0) {
                    clusterLen += 1;
                    // Guard against long whitespace gaps bridging unrelated numbers.
                    if (clusterLen - clusterDigits > clusterDigits + 24) {
                        flushCluster();
                    }
                }
            } else {
                if (clusterLen > 0 || longSingleRunDigits > 0) flushCluster();
            }
        }
    }
    if (runDigits >= 16) longSingleRunDigits += runDigits;
    if (clusterLen > 0 || longSingleRunDigits > 0) flushCluster();

    // Baseline countTextTokens assigns ~1/3 token per ASCII digit; Gemini digit-splitting
    // consumes ~1.0 token per digit => +2/3 extra token per dense digit.
    return extraDigits > 0 ? Math.floor((extraDigits * 2) / 3) : 0;
}

/**
 * Effective character budget weight incorporating dense-digit inflation
 * (same 3 chars/token scale as `countTextTokens`).
 */
function computeEffectiveChars(text) {
    if (typeof text !== 'string' || !text.length) return 0;
    const extraTokens = estimateDenseDigitExtraTokens(text);
    return text.length + extraTokens * 3;
}

function isDigitCode(c) {
    return c >= 48 && c <= 57;
}

function isWhitespaceCode(c) {
    return c === 32 || c === 9 || c === 10 || c === 13;
}

function isHexCode(c) {
    return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isWordIdentCode(c) {
    return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isBase64Code(c) {
    return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) ||
        c === 43 || c === 47 || c === 61 || c === 45 || c === 95;
}

/**
 * Parse a single numeric token starting at `pos`: optional '-', digits, optional '.digits'.
 * Returns end index if valid, or -1 otherwise. O(tokenLen), zero backtracking.
 */
function scanNumberToken(text, pos) {
    const len = text.length;
    let i = pos;
    if (i < len && text.charCodeAt(i) === 45) i += 1; // '-'
    const intStart = i;
    while (i < len && isDigitCode(text.charCodeAt(i))) i += 1;
    if (i === intStart) return -1;
    if (i < len && text.charCodeAt(i) === 46) { // '.'
        const fracStart = i + 1;
        let j = fracStart;
        while (j < len && isDigitCode(text.charCodeAt(j))) j += 1;
        if (j > fracStart) i = j;
    }
    return i;
}

/**
 * Layer 1A: O(N) linear folder for high-density comma-separated numeric arrays
 * (both bracketed `[81,171,213,...]` and unclosed/bare comma-number streams).
 */
function foldNumericArrays(text, cfg, stats) {
    if (text.length < cfg.numericArrayMinChars) return text;
    if (text.length < 1200) {
        const trimmed = text.trim();
        if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
            try { JSON.parse(trimmed); return text; } catch { /* fall through */ }
        }
    }
    const len = text.length;
    let out = '';
    let lastEmit = 0;
    let i = 0;

    while (i < len) {
        const ch = text.charCodeAt(i);
        const startsWithBracket = ch === 91; // '['
        const startsWithNumber = isDigitCode(ch) || (ch === 45 && i + 1 < len && isDigitCode(text.charCodeAt(i + 1)));

        if (!startsWithBracket && !startsWithNumber) {
            i += 1;
            continue;
        }
        // If bare number (no '['), ensure previous char is not an identifier char (avoid cutting mid-token).
        if (!startsWithBracket && i > 0 && isWordIdentCode(text.charCodeAt(i - 1))) {
            i += 1;
            continue;
        }

        const seqStart = i;
        let p = startsWithBracket ? i + 1 : i;
        while (p < len && isWhitespaceCode(text.charCodeAt(p))) p += 1;

        const firstEnd = scanNumberToken(text, p);
        if (firstEnd === -1) {
            i += 1;
            continue;
        }

        const headSamples = [text.slice(p, firstEnd)];
        const tailSamples = [text.slice(p, firstEnd)];
        let count = 1;
        let minVal = Number(headSamples[0]);
        let maxVal = minVal;
        let allIntBytes = Number.isInteger(minVal) && minVal >= 0 && minVal <= 255;
        let lastNumEnd = firstEnd;
        p = firstEnd;

        while (p < len) {
            let ws = p;
            while (ws < len && isWhitespaceCode(text.charCodeAt(ws))) ws += 1;
            if (ws >= len || text.charCodeAt(ws) !== 44) break; // ','
            let nextStart = ws + 1;
            while (nextStart < len && isWhitespaceCode(text.charCodeAt(nextStart))) nextStart += 1;
            const nextEnd = scanNumberToken(text, nextStart);
            if (nextEnd === -1) break;

            const tok = text.slice(nextStart, nextEnd);
            const val = Number(tok);
            count += 1;
            if (headSamples.length < 8) headSamples.push(tok);
            tailSamples.push(tok);
            if (tailSamples.length > 4) tailSamples.shift();
            if (val < minVal) minVal = val;
            if (val > maxVal) maxVal = val;
            if (allIntBytes && (!Number.isInteger(val) || val < 0 || val > 255)) {
                allIntBytes = false;
            }
            lastNumEnd = nextEnd;
            p = nextEnd;
        }

        let seqEnd = lastNumEnd;
        let hasClosingBracket = false;
        if (startsWithBracket) {
            let ws = lastNumEnd;
            while (ws < len && isWhitespaceCode(text.charCodeAt(ws))) ws += 1;
            if (ws < len && text.charCodeAt(ws) === 93) { // ']'
                seqEnd = ws + 1;
                hasClosingBracket = true;
            }
        }

        const spanLen = seqEnd - seqStart;
        if (count >= cfg.numericArrayMinItems && spanLen >= cfg.numericArrayMinChars) {
            const rawSpan = text.slice(seqStart, seqEnd);
            const omitted = count - headSamples.length - tailSamples.length;
            const kindLabel = allIntBytes ? 'byte-array 0..255' : `range ${minVal}..${maxVal}`;
            const digest = sha256Short(rawSpan);
            const summary = `... /* [ToolResultGuard 已折叠数值序列: 省略 ${omitted} 项, 共 ${count} 项 / ${spanLen} chars, ${kindLabel}, sha256:${digest}] */ ...`;
            const replacement = startsWithBracket
                ? `[${headSamples.join(',')}, ${summary}, ${tailSamples.join(',')}${hasClosingBracket ? ']' : ''}`
                : `${headSamples.join(',')}, ${summary}, ${tailSamples.join(',')}`;

            if (replacement.length < rawSpan.length) {
                out += text.slice(lastEmit, seqStart) + replacement;
                lastEmit = seqEnd;
                stats.numericArrayFolds += 1;
                stats.lowEntropySavedChars += (rawSpan.length - replacement.length);
            }
            i = seqEnd;
        } else {
            // Advance past scanned numbers so we stay strictly O(N).
            i = Math.max(i + 1, lastNumEnd);
        }
    }

    if (lastEmit === 0) return text;
    return out + text.slice(lastEmit);
}

/**
 * Layer 1B: Fold oversized data-URI base64 and bare base64 blobs inside text parts.
 * Structured `{ type: 'image_url' }` parts are untouched at caller level.
 */
function foldBase64Blobs(text, cfg, stats) {
    if (text.length < Math.min(cfg.dataUriBase64MinChars, cfg.bareBase64MinChars)) return text;

    // 1) Data URIs: data:<mime>;base64,<payload>
    let result = text;
    if (result.includes(';base64,')) {
        const len = result.length;
        let out = '';
        let lastEmit = 0;
        let searchFrom = 0;
        while (searchFrom < len) {
            const idx = result.indexOf(';base64,', searchFrom);
            if (idx === -1) break;
            // Walk back up to 80 chars to find `data:`
            const dataIdx = result.lastIndexOf('data:', idx);
            const payloadStart = idx + 8;
            let payloadEnd = payloadStart;
            while (payloadEnd < len && isBase64Code(result.charCodeAt(payloadEnd))) {
                payloadEnd += 1;
            }
            const payloadLen = payloadEnd - payloadStart;
            if (dataIdx !== -1 && idx - dataIdx <= 80 && payloadLen >= cfg.dataUriBase64MinChars) {
                const payload = result.slice(payloadStart, payloadEnd);
                const approxKb = ((payloadLen * 3) / 4 / 1024).toFixed(1);
                const replacement = `${payload.slice(0, 32)}...[ToolResultGuard 已折叠 data-URI base64: ${payloadLen} chars (~${approxKb} KB), sha256:${sha256Short(payload)}]...${payload.slice(-16)}`;
                out += result.slice(lastEmit, payloadStart) + replacement;
                lastEmit = payloadEnd;
                stats.base64Folds += 1;
                stats.lowEntropySavedChars += (payloadLen - replacement.length);
            }
            searchFrom = Math.max(payloadEnd, idx + 8);
        }
        if (lastEmit > 0) result = out + result.slice(lastEmit);
    }

    // 2) Bare contiguous base64 blobs (>= bareBase64MinChars)
    if (result.length >= cfg.bareBase64MinChars) {
        const len = result.length;
        let out = '';
        let lastEmit = 0;
        let i = 0;
        while (i < len) {
            if (!isBase64Code(result.charCodeAt(i))) {
                i += 1;
                continue;
            }
            const start = i;
            let hasUpper = false;
            let hasLower = false;
            let hasDigit = false;
            let hasB64Sym = false;
            let nonHexCount = 0;
            while (i < len && isBase64Code(result.charCodeAt(i))) {
                const c = result.charCodeAt(i);
                if (c >= 65 && c <= 90) hasUpper = true;
                else if (c >= 97 && c <= 122) hasLower = true;
                else if (c >= 48 && c <= 57) hasDigit = true;
                else if (c === 43 || c === 47 || c === 61) hasB64Sym = true;
                if (!isHexCode(c)) nonHexCount += 1;
                i += 1;
            }
            const spanLen = i - start;
            // Must look genuinely base64-like (mixed case+digit or +/=) and not pure hex (handled by 1C).
            if (
                spanLen >= cfg.bareBase64MinChars &&
                nonHexCount > 0 &&
                hasDigit &&
                ((hasUpper && hasLower) || hasB64Sym)
            ) {
                const blob = result.slice(start, i);
                const approxKb = ((spanLen * 3) / 4 / 1024).toFixed(1);
                const replacement = `${blob.slice(0, 32)}...[ToolResultGuard 已折叠编码载荷: ${spanLen} chars (~${approxKb} KB), sha256:${sha256Short(blob)}]...${blob.slice(-16)}`;
                out += result.slice(lastEmit, start) + replacement;
                lastEmit = i;
                stats.base64Folds += 1;
                stats.lowEntropySavedChars += (spanLen - replacement.length);
            }
        }
        if (lastEmit > 0) result = out + result.slice(lastEmit);
    }

    return result;
}

/**
 * Layer 1C: Fold oversized continuous hex or raw digit dumps (>= hexMinChars, default 512).
 * Short hashes (SHA-256 = 64, SHA-512 = 128) and UUIDs are strictly preserved.
 */
function foldLongHexOrDigitRuns(text, cfg, stats) {
    if (text.length < cfg.hexMinChars) return text;
    const len = text.length;
    let out = '';
    let lastEmit = 0;
    let i = 0;

    while (i < len) {
        if (!isHexCode(text.charCodeAt(i))) {
            i += 1;
            continue;
        }
        if (i > 0 && isWordIdentCode(text.charCodeAt(i - 1))) {
            while (i < len && isWordIdentCode(text.charCodeAt(i))) i += 1;
            continue;
        }
        const start = i;
        let digits = 0;
        let hexAlpha = 0;
        while (i < len && isHexCode(text.charCodeAt(i))) {
            const c = text.charCodeAt(i);
            if (c >= 48 && c <= 57) digits += 1;
            else hexAlpha += 1;
            i += 1;
        }
        // If followed immediately by non-hex identifier char, it's an identifier, not pure hex.
        if (i < len && isWordIdentCode(text.charCodeAt(i))) {
            while (i < len && isWordIdentCode(text.charCodeAt(i))) i += 1;
            continue;
        }
        const spanLen = i - start;
        if (spanLen >= cfg.hexMinChars && digits > 0) {
            const raw = text.slice(start, i);
            const kind = hexAlpha > 0 ? 'hex dump' : '连续数字串';
            const replacement = `${raw.slice(0, 32)}...[ToolResultGuard 已折叠 ${kind}: ${spanLen} chars, sha256:${sha256Short(raw)}]...${raw.slice(-16)}`;
            out += text.slice(lastEmit, start) + replacement;
            lastEmit = i;
            stats.hexFolds += 1;
            stats.lowEntropySavedChars += (spanLen - replacement.length);
        }
    }

    if (lastEmit === 0) return text;
    return out + text.slice(lastEmit);
}

/**
 * Layer 1D: Collapse long runs of consecutive identical non-empty lines (>= repeatLineMinCount).
 */
function foldRepeatedLines(text, cfg, stats) {
    if (!text.includes('\n')) return text;
    const lines = text.split('\n');
    if (lines.length < cfg.repeatLineMinCount) return text;

    const out = [];
    let changed = false;
    let i = 0;
    while (i < lines.length) {
        const key = lines[i].trimEnd();
        let j = i + 1;
        if (key.length > 0) {
            while (j < lines.length && lines[j].trimEnd() === key) j += 1;
        }
        const runLen = j - i;
        if (runLen >= cfg.repeatLineMinCount) {
            changed = true;
            const omitted = runLen - 4;
            out.push(lines[i], lines[i + 1], lines[i + 2]);
            out.push(`[ToolResultGuard 已折叠 ${omitted} 行完全相同输出 (共重复 ${runLen} 次)]`);
            out.push(lines[j - 1]);
            stats.repeatLineFolds += 1;
            stats.lowEntropySavedChars += omitted * (key.length + 1);
        } else {
            for (let k = i; k < j; k += 1) out.push(lines[k]);
        }
        i = j;
    }

    return changed ? out.join('\n') : text;
}

function compactLowEntropyPayloads(text, overrides = {}, env = process.env) {
    const cfg = resolveToolResultGuardConfig(overrides, env);
    const stats = {
        numericArrayFolds: 0,
        base64Folds: 0,
        hexFolds: 0,
        repeatLineFolds: 0,
        lowEntropySavedChars: 0,
    };
    if (typeof text !== 'string' || !text.length) {
        return { text: text == null ? '' : String(text), changed: false, stats };
    }
    let cur = foldNumericArrays(text, cfg, stats);
    cur = foldBase64Blobs(cur, cfg, stats);
    cur = foldLongHexOrDigitRuns(cur, cfg, stats);
    cur = foldRepeatedLines(cur, cfg, stats);
    return {
        text: cur,
        changed: cur !== text,
        stats,
    };
}

let lastPruneAtMs = 0;

function pruneSpillDirectory(spillDir, maxFiles, ttlMs) {
    const now = Date.now();
    if (now - lastPruneAtMs < 30_000) return;
    lastPruneAtMs = now;
    try {
        const entries = fs.readdirSync(spillDir, { withFileTypes: true })
            .filter(e => e.isFile() && e.name.endsWith('.txt'))
            .map(e => {
                const fullPath = path.join(spillDir, e.name);
                try {
                    const st = fs.statSync(fullPath);
                    return { fullPath, mtimeMs: st.mtimeMs };
                } catch {
                    return null;
                }
            })
            .filter(Boolean)
            .sort((a, b) => b.mtimeMs - a.mtimeMs);

        for (let i = 0; i < entries.length; i += 1) {
            if (i >= maxFiles || (now - entries[i].mtimeMs) > ttlMs) {
                try { fs.unlinkSync(entries[i].fullPath); } catch { /* best-effort */ }
            }
        }
    } catch {
        // Best-effort cleanup never blocks the tool loop.
    }
}

function spillOriginalText(text, toolName, cfg) {
    if (!cfg.spillEnabled || typeof text !== 'string' || text.length < cfg.minSpillChars) {
        return null;
    }
    try {
        fs.mkdirSync(cfg.spillDir, { recursive: true });
        const safeTool = String(toolName || 'tool').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'tool';
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const hash = sha256Short(text);
        const fileName = `${stamp}_${safeTool}_${hash}.txt`;
        const fullPath = path.join(cfg.spillDir, fileName);
        if (!fs.existsSync(fullPath)) {
            fs.writeFileSync(fullPath, text, 'utf8');
        }
        pruneSpillDirectory(cfg.spillDir, cfg.spillMaxFiles, cfg.spillTtlMs);
        return fullPath;
    } catch {
        return null;
    }
}

/**
 * Truncate text into head + diagnostic marker + tail so that its effective weight
 * (including residual dense-digit inflation) fits within `maxEffectiveChars`.
 */
function truncateTextToBudget(text, maxEffectiveChars, {
    headRatio,
    originalChars,
    toolName,
    spillPath,
    reason,
}) {
    const budget = Math.max(256, Math.floor(maxEffectiveChars));
    if (computeEffectiveChars(text) <= budget) {
        return { text, truncated: false };
    }

    const totalLines = text.split('\n').length;
    const spillHint = spillPath
        ? `\n完整原文已归档: ${spillPath}（可按行/片段按需回查，切勿整份再次直吐）`
        : '\n（建议缩小查询范围、加行数/过滤条件或只打印摘要后重试）';
    const buildMarker = (keptHead, keptTail) => {
        const omittedChars = Math.max(0, text.length - keptHead - keptTail);
        return `\n\n--- [ToolResultGuard 流内体积护栏 (${reason}) · 工具: ${toolName || 'unknown'} · 原文 ${originalChars} chars / ${totalLines} 行 · 本次省略 ${omittedChars} chars (保留头 ${keptHead} + 尾 ${keptTail})] ---${spillHint}\n\n`;
    };

    // Account for any residual dense-digit inflation ratio in this text.
    const currentEffective = computeEffectiveChars(text);
    const densityFactor = currentEffective > text.length ? (currentEffective / text.length) : 1;
    let allowedRawChars = Math.max(160, Math.floor(budget / densityFactor));

    for (let attempt = 0; attempt < 4; attempt += 1) {
        const probeMarker = buildMarker(Math.floor(allowedRawChars * headRatio), Math.floor(allowedRawChars * (1 - headRatio)));
        const payloadBudget = Math.max(120, allowedRawChars - probeMarker.length);
        const headBudget = Math.max(60, Math.floor(payloadBudget * headRatio));
        const tailBudget = Math.max(40, payloadBudget - headBudget);

        const head = sliceSafeHead(text, headBudget);
        const tail = sliceSafeTail(text, tailBudget);
        const marker = buildMarker(head.length, tail.length);
        const candidate = `${head}${marker}${tail}`;
        const eff = computeEffectiveChars(candidate);
        if (eff <= budget || allowedRawChars <= 200) {
            return { text: candidate, truncated: true };
        }
        // Shrink proportionally if residual dense digits concentrated in head/tail.
        allowedRawChars = Math.max(160, Math.floor(allowedRawChars * (budget / eff) * 0.95));
    }

    const fallbackHead = sliceSafeHead(text, Math.max(80, Math.floor(budget * 0.5)));
    const fallbackTail = sliceSafeTail(text, Math.max(40, Math.floor(budget * 0.25)));
    const fallbackMarker = buildMarker(fallbackHead.length, fallbackTail.length);
    return { text: `${fallbackHead}${fallbackMarker}${fallbackTail}`, truncated: true };
}

/**
 * Water-filling solver: given positive item weights and a total batch budget,
 * returns the uniform ceiling `cap` such that sum(min(w_i, cap)) <= totalBudget
 * (with each item guaranteed at least `floorPerItem`).
 */
function solveWaterFillingCap(weights, totalBudget, floorPerItem) {
    const n = weights.length;
    if (n === 0) return totalBudget;
    const sorted = weights.slice().sort((a, b) => a - b);
    let prefixSum = 0;
    for (let i = 0; i < n; i += 1) {
        const remaining = n - i;
        const candidate = Math.floor((totalBudget - prefixSum) / remaining);
        if (candidate <= sorted[i]) {
            const effectiveFloor = Math.min(floorPerItem, Math.max(64, Math.floor(totalBudget / n)));
            return Math.max(effectiveFloor, candidate);
        }
        prefixSum += sorted[i];
    }
    return sorted[n - 1];
}

/**
 * Guard a batch of `modelResultGroups` before entering `buildNativeToolMessages`
 * or `buildToolPayloadMessage`.
 *
 * Input shape: Array<{ name?: string, callId?: string, parts: Array<{ type: string, text?: string, ... }> }>
 * Returns: { groups, changed, stats }
 */
function guardToolResultGroups(groups, overrides = {}, env = process.env) {
    const cfg = resolveToolResultGuardConfig(overrides, env);
    const stats = {
        enabled: cfg.enabled,
        originalChars: 0,
        finalChars: 0,
        savedChars: 0,
        originalEffectiveChars: 0,
        finalEffectiveChars: 0,
        numericArrayFolds: 0,
        base64Folds: 0,
        hexFolds: 0,
        repeatLineFolds: 0,
        itemTruncations: 0,
        batchTruncations: 0,
        spilledFiles: [],
    };

    if (!cfg.enabled || !Array.isArray(groups) || groups.length === 0) {
        return { groups, changed: false, stats };
    }

    // Build working entries for all text parts while keeping non-text parts (e.g. image_url) intact.
    const textEntries = [];
    const groupMeta = groups.map((group, gIdx) => {
        const parts = Array.isArray(group?.parts) ? group.parts : [];
        const workingParts = parts.map((part, pIdx) => {
            if (!part || part.type !== 'text' || typeof part.text !== 'string') {
                return { isText: false, part };
            }
            const originalText = part.text;
            const origEff = computeEffectiveChars(originalText);
            stats.originalChars += originalText.length;
            stats.originalEffectiveChars += origEff;

            // Layer 1: Low-entropy folding
            const folded = compactLowEntropyPayloads(originalText, cfg, env);
            stats.numericArrayFolds += folded.stats.numericArrayFolds;
            stats.base64Folds += folded.stats.base64Folds;
            stats.hexFolds += folded.stats.hexFolds;
            stats.repeatLineFolds += folded.stats.repeatLineFolds;

            const entry = {
                isText: true,
                gIdx,
                pIdx,
                toolName: group?.name || 'tool',
                origPart: part,
                originalText,
                foldedText: folded.text,
                currentText: folded.text,
                effectiveChars: computeEffectiveChars(folded.text),
                changed: folded.changed,
                truncatedByItem: false,
                truncatedByBatch: false,
                spillPath: null,
            };

            // Layer 2A: Per-item cap
            if (entry.effectiveChars > cfg.maxItemChars) {
                entry.spillPath = spillOriginalText(originalText, entry.toolName, cfg);
                if (entry.spillPath) stats.spilledFiles.push(entry.spillPath);
                const cut = truncateTextToBudget(entry.foldedText, cfg.maxItemChars, {
                    headRatio: cfg.headRatio,
                    originalChars: originalText.length,
                    toolName: entry.toolName,
                    spillPath: entry.spillPath,
                    reason: `单条上限 ${cfg.maxItemChars}`,
                });
                if (cut.truncated) {
                    entry.currentText = cut.text;
                    entry.effectiveChars = computeEffectiveChars(cut.text);
                    entry.changed = true;
                    entry.truncatedByItem = true;
                    stats.itemTruncations += 1;
                }
            } else if (folded.changed && (originalText.length - folded.text.length) >= cfg.minSpillChars) {
                // Large low-entropy fold (>4K saved): spill original silently & append concise pointer.
                entry.spillPath = spillOriginalText(originalText, entry.toolName, cfg);
                if (entry.spillPath) {
                    stats.spilledFiles.push(entry.spillPath);
                    entry.currentText = `${entry.foldedText}\n[ToolResultGuard 提示: 已折叠高熵/低密度大段载荷，完整原文已归档至 ${entry.spillPath}]`;
                    entry.effectiveChars = computeEffectiveChars(entry.currentText);
                }
            }

            textEntries.push(entry);
            return entry;
        });
        return { group, workingParts };
    });

    // Layer 2A.5: Per-group cap when a single tool returns multiple text parts whose sum exceeds maxItemChars
    for (const { workingParts } of groupMeta) {
        const grpTexts = workingParts.filter(w => w.isText);
        if (grpTexts.length <= 1) continue;
        const grpSum = grpTexts.reduce((s, e) => s + e.effectiveChars, 0);
        if (grpSum <= cfg.maxItemChars) continue;
        const grpCap = solveWaterFillingCap(
            grpTexts.map(e => e.effectiveChars),
            cfg.maxItemChars,
            Math.min(cfg.minPerPartChars, Math.max(64, Math.floor(cfg.maxItemChars / grpTexts.length)))
        );
        for (const entry of grpTexts) {
            if (entry.effectiveChars <= grpCap) continue;
            if (!entry.spillPath) {
                entry.spillPath = spillOriginalText(entry.originalText, entry.toolName, cfg);
                if (entry.spillPath) stats.spilledFiles.push(entry.spillPath);
            }
            const cut = truncateTextToBudget(entry.foldedText, grpCap, {
                headRatio: cfg.headRatio,
                originalChars: entry.originalText.length,
                toolName: entry.toolName,
                spillPath: entry.spillPath,
                reason: `单条多部件合计上限 ${cfg.maxItemChars} / 配额 ${grpCap}`,
            });
            if (cut.truncated) {
                entry.currentText = cut.text;
                entry.effectiveChars = computeEffectiveChars(cut.text);
                entry.changed = true;
                entry.truncatedByItem = true;
                stats.itemTruncations += 1;
            }
        }
    }

    // Layer 2B: Per-batch water-filling cap (only triggers when multiple/large parts exceed maxBatchChars)
    const totalEffectiveAfterItem = textEntries.reduce((sum, e) => sum + e.effectiveChars, 0);
    if (totalEffectiveAfterItem > cfg.maxBatchChars && textEntries.length > 0) {
        const cap = solveWaterFillingCap(
            textEntries.map(e => e.effectiveChars),
            cfg.maxBatchChars,
            cfg.minPerPartChars
        );
        for (const entry of textEntries) {
            if (entry.effectiveChars <= cap) continue;
            if (!entry.spillPath) {
                entry.spillPath = spillOriginalText(entry.originalText, entry.toolName, cfg);
                if (entry.spillPath) stats.spilledFiles.push(entry.spillPath);
            }
            // Re-slice cleanly from `foldedText` (never double-wrap a prior truncation marker).
            const cut = truncateTextToBudget(entry.foldedText, cap, {
                headRatio: cfg.headRatio,
                originalChars: entry.originalText.length,
                toolName: entry.toolName,
                spillPath: entry.spillPath,
                reason: `单批并发水位 ${cfg.maxBatchChars} / 配额 ${cap}`,
            });
            if (cut.truncated) {
                entry.currentText = cut.text;
                entry.effectiveChars = computeEffectiveChars(cut.text);
                entry.changed = true;
                entry.truncatedByBatch = true;
                stats.batchTruncations += 1;
            }
        }
    }

    let anyChanged = false;
    for (const e of textEntries) {
        stats.finalChars += e.currentText.length;
        stats.finalEffectiveChars += e.effectiveChars;
        if (e.changed) anyChanged = true;
    }
    stats.savedChars = Math.max(0, stats.originalChars - stats.finalChars);

    if (!anyChanged) {
        return { groups, changed: false, stats };
    }

    const guardedGroups = groupMeta.map(({ group, workingParts }) => {
        const groupChanged = workingParts.some(w => w.isText && w.changed);
        if (!groupChanged) return group;
        return {
            ...group,
            parts: workingParts.map(w => (w.isText && w.changed ? { ...w.origPart, text: w.currentText } : (w.isText ? w.origPart : w.part))),
        };
    });

    return { groups: guardedGroups, changed: true, stats };
}

module.exports = {
    DEFAULTS,
    resolveToolResultGuardConfig,
    estimateDenseDigitExtraTokens,
    computeEffectiveChars,
    compactLowEntropyPayloads,
    guardToolResultGroups,
    sliceSafeHead,
    sliceSafeTail,
    solveWaterFillingCap,
};
