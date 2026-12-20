'use strict';

/**
 * VCP Pure-Backend Compaction · archiveStore.js
 *
 * Content-addressed persistent span index & lossless raw archive.
 * - Index: <archiveDir>/index.json (spanHash -> spanId -> metadata + cardContent)
 * - Raw payloads: <archiveDir>/spans/<spanId>.json
 * - Atomic writes with Windows EPERM short retry fallback
 * - Bounded LRU eviction that never evicts referenced child spans
 * - Strict SPAN_ID_RE path guard (zero traversal / junction escape possible)
 * - Recursive child expansion for L2+ spans + dual-layer ReDoS guard
 */

const fs = require('node:fs');
const path = require('node:path');
const { isSqliteAvailable, createSqliteArchiveStore, closeAllSqliteStores, closeSqliteStoresUnder } = require('./sqliteArchiveStore.js');
const crypto = require('node:crypto');

const SPAN_ID_RE = /^bcmp-[0-9a-f]{16}$/;
const MAX_REGEX_LENGTH = 200;
const MAX_SEARCH_CHUNK_CHARS = 4096;
const SEARCH_CHUNK_OVERLAP = 256;
const MAX_EXPAND_DEPTH = 10;

function clampInt(value, fallback, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(n)));
}

/**
 * Static ReDoS validator: rejects overlong patterns, backreferences, lookarounds,
 * nested quantifiers like (a+)+ / ([a-z]+)* / (\w+\s?)+ / (a+){2,}, repeated alternation
 * groups like (a|aa)+, unbracketed consecutive unbounded quantifiers like ^a*a*...*b$,
 * and excessive total unbounded quantifiers (> 3).
 */
const MAX_UNBOUNDED_QUANTIFIERS = 3;

function validateSafeRegex(query) {
    const raw = String(query ?? '');
    if (!raw) return { ok: false, reason: '正则表达式不能为空' };
    if (raw.length > MAX_REGEX_LENGTH) {
        return { ok: false, reason: `正则表达式超过上限 ${MAX_REGEX_LENGTH} 字符` };
    }
    if (/\\[1-9]/.test(raw)) {
        return { ok: false, reason: '禁止使用回溯反向引用（\\1..\\9）' };
    }
    if (/\(\?(?:=|!|<=|<!)/.test(raw)) {
        return { ok: false, reason: '禁止使用环视断言（潜在回溯风险）' };
    }

    // Parse group stack & token stream ignoring escapes and character classes to detect
    // nested quantifiers, repeated alternation, and adjacent/excessive unbounded quantifiers.
    const stack = [];
    let inCharClass = false;
    let i = 0;
    let totalUnbounded = 0;
    // Track previous unbounded atom so mathematically disjoint pairs like \s+\w+ pass,
    // while overlapping adjacent unbounded quantifiers like a*a*, .*.*, \w+\w+, [a-z]+a+ are rejected.
    let prevUnboundedAtom = null;

    function atomsCanOverlap(a, b) {
        if (!a || !b) return false;
        if (a === '.' || b === '.' || a === 'GROUP' || b === 'GROUP') return true;
        if (a === b) return true;
        const pair = [a, b];
        const has = x => pair.includes(x);
        // \s is mathematically disjoint from \w, \d, and \S
        if (has('\\s') && (has('\\w') || has('\\d') || has('\\S'))) return false;
        // \d is disjoint from pure non-digit ASCII letters
        if (has('\\d') && pair.some(x => /^[a-zA-Z]$/.test(x))) return false;
        // Two distinct single literals never overlap (e.g. a+b+ is safe!)
        if (a.length === 1 && b.length === 1 && a.toLowerCase() !== b.toLowerCase()) return false;
        // Any char class or broad shorthand (\w, \S, \D, \W) vs non-disjoint atom: conservatively treat as overlapping.
        return true;
    }

    function readQuantifierAt(pos) {
        if (pos >= raw.length) return { found: false, unbounded: false, end: pos };
        const ch = raw[pos];
        if (ch === '+' || ch === '*') {
            let end = pos + 1;
            if (raw[end] === '?') end += 1;
            return { found: true, unbounded: true, end };
        }
        if (ch === '?') {
            let end = pos + 1;
            if (raw[end] === '?') end += 1;
            return { found: true, unbounded: false, end };
        }
        if (ch === '{') {
            const m = /^\{(\d+)(?:,(\d*))?\}\??/.exec(raw.slice(pos));
            if (m) {
                const lo = Number(m[1]);
                const hi = m[2] === undefined ? lo : (m[2] === '' ? Infinity : Number(m[2]));
                const unbounded = hi > 1;
                return { found: true, unbounded, end: pos + m[0].length };
            }
        }
        return { found: false, unbounded: false, end: pos };
    }

    while (i < raw.length) {
        const ch = raw[i];
        if (inCharClass) {
            if (ch === '\\') {
                i += 2;
                continue;
            }
            if (ch === ']') {
                inCharClass = false;
                const q = readQuantifierAt(i + 1);
                if (q.found && q.unbounded) {
                    if (atomsCanOverlap(prevUnboundedAtom, 'CLASS')) {
                        return { ok: false, reason: '检测到连续重叠无界量词（潜在 ReDoS 回溯爆炸），已拒绝' };
                    }
                    totalUnbounded += 1;
                    if (totalUnbounded > MAX_UNBOUNDED_QUANTIFIERS) {
                        return { ok: false, reason: `无界量词数量超过上限 ${MAX_UNBOUNDED_QUANTIFIERS}（潜在 ReDoS 风险），已拒绝` };
                    }
                    if (stack.length > 0) stack[stack.length - 1].hasQuantifier = true;
                    prevUnboundedAtom = 'CLASS';
                    i = q.end;
                    continue;
                }
                prevUnboundedAtom = null;
                i = q.found ? q.end : i + 1;
                continue;
            }
            i += 1;
            continue;
        }
        if (ch === '[') {
            inCharClass = true;
            i += 1;
            continue;
        }
        if (ch === '(') {
            stack.push({ hasQuantifier: false, hasAlternation: false, outerPrevAtom: prevUnboundedAtom });
            prevUnboundedAtom = null;
            i += 1;
            continue;
        }
        if (ch === '|') {
            if (stack.length > 0) stack[stack.length - 1].hasAlternation = true;
            prevUnboundedAtom = null;
            i += 1;
            continue;
        }
        if (ch === ')') {
            const group = stack.pop();
            const q = readQuantifierAt(i + 1);
            if (group && q.found && q.unbounded) {
                if (group.hasQuantifier) {
                    return { ok: false, reason: '检测到嵌套量词（潜在 ReDoS 回溯爆炸），已拒绝' };
                }
                if (group.hasAlternation) {
                    return { ok: false, reason: '检测到重复交替分组（潜在 ReDoS 回溯爆炸），已拒绝' };
                }
                if (atomsCanOverlap(group.outerPrevAtom, 'GROUP')) {
                    return { ok: false, reason: '检测到连续重叠无界量词（潜在 ReDoS 回溯爆炸），已拒绝' };
                }
                totalUnbounded += 1;
                if (totalUnbounded > MAX_UNBOUNDED_QUANTIFIERS) {
                    return { ok: false, reason: `无界量词数量超过上限 ${MAX_UNBOUNDED_QUANTIFIERS}（潜在 ReDoS 风险），已拒绝` };
                }
            }
            if (stack.length > 0 && group) {
                if (group.hasQuantifier || (q.found && q.unbounded)) stack[stack.length - 1].hasQuantifier = true;
                if (group.hasAlternation) stack[stack.length - 1].hasAlternation = true;
            }
            prevUnboundedAtom = q.found && q.unbounded ? 'GROUP' : null;
            i = q.end > i ? q.end : i + 1;
            continue;
        }

        // Ordinary atom (escaped char or single literal/wildcard).
        const atomEnd = ch === '\\' ? Math.min(raw.length, i + 2) : i + 1;
        const atomToken = raw.slice(i, atomEnd);
        const isZeroWidthAnchor = (ch === '^' || ch === '$') || (ch === '\\' && (raw[i + 1] === 'b' || raw[i + 1] === 'B'));
        const q = readQuantifierAt(atomEnd);
        if (q.found) {
            if (q.unbounded) {
                if (atomsCanOverlap(prevUnboundedAtom, atomToken)) {
                    return { ok: false, reason: '检测到连续重叠无界量词（潜在 ReDoS 回溯爆炸），已拒绝' };
                }
                totalUnbounded += 1;
                if (totalUnbounded > MAX_UNBOUNDED_QUANTIFIERS) {
                    return { ok: false, reason: `无界量词数量超过上限 ${MAX_UNBOUNDED_QUANTIFIERS}（潜在 ReDoS 风险），已拒绝` };
                }
                if (stack.length > 0) stack[stack.length - 1].hasQuantifier = true;
                prevUnboundedAtom = atomToken;
            }
            i = q.end;
            continue;
        }
        if (!isZeroWidthAnchor) {
            prevUnboundedAtom = null;
        }
        i = atomEnd;
    }

    try {
        const regex = new RegExp(raw, 'i');
        return { ok: true, regex };
    } catch (error) {
        return { ok: false, reason: `非法正则表达式: ${error.message}` };
    }
}

function syncSleepMs(ms) {
    try {
        const sab = new SharedArrayBuffer(4);
        Atomics.wait(new Int32Array(sab), 0, 0, ms);
    } catch {
        const end = Date.now() + ms;
        while (Date.now() < end) { /* spin fallback */ }
    }
}

function writeFileAtomicSync(filePath, content) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, content, 'utf8');
    let lastError = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
        try {
            fs.renameSync(tmpPath, filePath);
            return;
        } catch (error) {
            lastError = error;
            if (error && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY')) {
                if (attempt < 5) {
                    syncSleepMs(attempt * 10);
                    continue;
                }
                try {
                    fs.writeFileSync(filePath, content, 'utf8');
                    return;
                } finally {
                    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
                }
            }
            break;
        }
    }
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw lastError;
}

function emptyIndex() {
    return {
        schemaVersion: 1,
        hashToId: {},
        spans: {},
    };
}

function unwrapSpanFilePayload(parsed) {
    if (parsed && typeof parsed === 'object' && parsed.__bcmpSpanFile === true) {
        return parsed.payload;
    }
    return parsed;
}

function formatRawPayloadText(payload) {
    const inner = unwrapSpanFilePayload(payload);
    if (!inner) return '';
    if (typeof inner.canonicalText === 'string' && inner.canonicalText.trim()) {
        return inner.canonicalText;
    }
    if (Array.isArray(inner.messages)) {
        return inner.messages.map((m, idx) => {
            const body = typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '');
            const tools = Array.isArray(m?.tool_calls) && m.tool_calls.length
                ? `\n[tool_calls] ${JSON.stringify(m.tool_calls)}`
                : '';
            return `[#${idx} ${m?.role || 'unknown'}] ${body}${tools}`;
        }).join('\n\n');
    }
    return JSON.stringify(inner, null, 2);
}

function createArchiveStore(options = {}) {
    const { archiveDir, maxSpans = 2000, storageEngine = 'sqlite' } = options || {};
    if (!archiveDir || typeof archiveDir !== 'string') {
        throw new Error('createArchiveStore 需要有效的 archiveDir 路径');
    }
    if (storageEngine !== 'json' && isSqliteAvailable()) {
        try {
            return createSqliteArchiveStore({
                archiveDir,
                maxSpans,
                SPAN_ID_RE,
                validateSafeRegex,
                unwrapSpanFilePayload,
                formatRawPayloadText,
            });
        } catch (err) {
            console.warn(`[BackendCompactionArchive] SQLite 初始化失败，回退 JSON 存储: ${err.message}`);
        }
    }
    const resolvedDir = path.resolve(archiveDir);
    const spansDir = path.join(resolvedDir, 'spans');
    const indexPath = path.join(resolvedDir, 'index.json');
    const maxEntries = clampInt(maxSpans, 2000, 10, 50000);
    const statTtlMs = clampInt(options?.statTtlMs, 500, 0, 60000);

    let cachedIndex = null;
    let cachedMtimeMs = -2;
    let lastStatAt = 0;
    let replayScopeCache = null;
    let hitsDirty = false;
    let lastHitPersistAt = 0;

    function buildReplayScopeCache(idx) {
        const byScope = new Map();
        const spans = idx?.spans || {};
        for (const rec of Object.values(spans)) {
            if (!rec || !rec.spanHash || !rec.cardContent || rec.mode === 'oversized-escape') continue;
            const scopeKey = String(rec.scopeKey || '');
            const spanLen = Number(rec.spanLength)
                || (Array.isArray(rec.childSpanIds) && rec.childSpanIds.length > 0 ? rec.childSpanIds.length : Number(rec.unitCount) || 0);
            if (spanLen <= 0) continue;
            let bucket = byScope.get(scopeKey);
            if (!bucket) {
                bucket = { byFirstKey: new Map(), unindexedLengths: new Set(), count: 0, hasAltHashes: false };
                byScope.set(scopeKey, bucket);
            }
            const firstKey = typeof rec.firstKey === 'string' && rec.firstKey
                ? rec.firstKey
                : (Array.isArray(rec.childSpanIds) && rec.childSpanIds.length > 0 ? rec.childSpanIds[0] : '');
            const altFirstKey = typeof rec.altFirstKey === 'string' ? rec.altFirstKey : '';
            if (firstKey) {
                let lenSet = bucket.byFirstKey.get(firstKey);
                if (!lenSet) {
                    lenSet = new Set();
                    bucket.byFirstKey.set(firstKey, lenSet);
                }
                lenSet.add(spanLen);
            } else {
                bucket.unindexedLengths.add(spanLen);
            }
            if (altFirstKey && altFirstKey !== firstKey) {
                let altSet = bucket.byFirstKey.get(altFirstKey);
                if (!altSet) {
                    altSet = new Set();
                    bucket.byFirstKey.set(altFirstKey, altSet);
                }
                altSet.add(spanLen);
            }
            if ((typeof rec.altSpanHash === 'string' && rec.altSpanHash) || (altFirstKey && altFirstKey !== firstKey)) {
                bucket.hasAltHashes = true;
            }
            bucket.count += 1;
        }
        return byScope;
    }

    function setCachedIndex(idx, mtimeMs) {
        cachedIndex = idx;
        cachedMtimeMs = mtimeMs;
        lastStatAt = Date.now();
        replayScopeCache = buildReplayScopeCache(idx);
    }

    function rebuildIndexFromSpansDir() {
        const rebuilt = emptyIndex();
        let files = [];
        try {
            files = fs.readdirSync(spansDir);
        } catch {
            return rebuilt;
        }
        for (const name of files) {
            if (!name.endsWith('.json')) continue;
            const spanId = name.slice(0, -5);
            if (!SPAN_ID_RE.test(spanId)) continue;
            try {
                const raw = fs.readFileSync(path.join(spansDir, name), 'utf8').replace(/^\uFEFF/, '');
                const parsed = JSON.parse(raw);
                if (parsed && parsed.__bcmpSpanFile === true && parsed.meta && parsed.meta.spanId === spanId) {
                    const meta = parsed.meta;
                    rebuilt.spans[spanId] = meta;
                    if (meta.spanHash) {
                        rebuilt.hashToId[meta.spanHash] = spanId;
                    }
                    if (meta.altSpanHash && meta.altSpanHash !== meta.spanHash) {
                        rebuilt.hashToId[meta.altSpanHash] = spanId;
                    }
                } else {
                    // Legacy span file without embedded meta: still preserve a minimal entry so it is not orphaned.
                    const stat = fs.statSync(path.join(spansDir, name));
                    rebuilt.spans[spanId] = {
                        spanId,
                        spanHash: '',
                        scopeKey: '',
                        level: 1,
                        mode: 'recovered',
                        unitCount: 1,
                        childSpanIds: [],
                        cardContent: '',
                        stage: null,
                        beforeTokens: 0,
                        afterTokens: 0,
                        createdAt: Math.floor(stat.mtimeMs || Date.now()),
                        lastHitAt: Math.floor(stat.mtimeMs || Date.now()),
                    };
                }
            } catch {
                // Skip unreadable span file.
            }
        }
        return rebuilt;
    }

    function loadIndex({ forceDisk = false } = {}) {
        const now = Date.now();
        if (!forceDisk && cachedIndex && statTtlMs > 0 && (now - lastStatAt) < statTtlMs) {
            return cachedIndex;
        }
        let stat = null;
        try {
            stat = fs.statSync(indexPath);
        } catch {
            stat = null;
        }
        const mtime = stat ? stat.mtimeMs : -1;
        if (!forceDisk && cachedIndex && cachedMtimeMs === mtime) {
            lastStatAt = now;
            return cachedIndex;
        }
        if (!stat) {
            // If index.json does not exist yet, check if spans/ already has recoverable span files.
            const recovered = rebuildIndexFromSpansDir();
            setCachedIndex(recovered, -1);
            return cachedIndex;
        }
        try {
            const raw = fs.readFileSync(indexPath, 'utf8').replace(/^\uFEFF/, '');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && parsed.spans && typeof parsed.spans === 'object') {
                setCachedIndex({
                    schemaVersion: 1,
                    hashToId: parsed.hashToId && typeof parsed.hashToId === 'object' ? parsed.hashToId : {},
                    spans: parsed.spans,
                }, mtime);
                return cachedIndex;
            }
            throw new Error('index.json 缺少合法 spans 字段');
        } catch (error) {
            // P1-1: Never silently overwrite a corrupted index.json with an empty index!
            // Back up the corrupt file and self-heal rebuild from spans/*.json.
            const backupPath = `${indexPath}.corrupt.${Date.now()}`;
            try {
                fs.copyFileSync(indexPath, backupPath);
            } catch { /* best-effort backup */ }
            const recovered = rebuildIndexFromSpansDir();
            console.warn(
                `[BackendCompactionArchive] 检测到损坏 index.json（${error?.message || 'parse-error'}），已备份并从 spans/ 自愈恢复 ${Object.keys(recovered.spans).length} 条记录`,
            );
            let recoveredMtime = -1;
            try {
                writeFileAtomicSync(indexPath, JSON.stringify(recovered, null, 2));
                recoveredMtime = fs.statSync(indexPath).mtimeMs;
            } catch {
                recoveredMtime = -1;
            }
            setCachedIndex(recovered, recoveredMtime);
            return cachedIndex;
        }
    }

    function persistIndex(idx) {
        writeFileAtomicSync(indexPath, JSON.stringify(idx, null, 2));
        hitsDirty = false;
        lastHitPersistAt = Date.now();
        let nextMtime = -1;
        try {
            nextMtime = fs.statSync(indexPath).mtimeMs;
        } catch {
            nextMtime = -1;
        }
        setCachedIndex(idx, nextMtime);
    }

    function getReplayScopeIndex(scopeKey = '') {
        loadIndex();
        if (!replayScopeCache || replayScopeCache.size === 0) return null;
        const normalizedScope = typeof scopeKey === 'string' ? scopeKey.trim() : '';
        const scopeBucket = normalizedScope ? (replayScopeCache.get(normalizedScope) || null) : null;
        const globalBucket = replayScopeCache.get('') || null;
        if (!scopeBucket && !globalBucket) return null;
        const hasAltHashes = Boolean(scopeBucket?.hasAltHashes || globalBucket?.hasAltHashes);
        return { scopeBucket, globalBucket, hasAltHashes };
    }

    function flush() {
        if (!hitsDirty || !cachedIndex) return false;
        const memSnapshot = cachedIndex;
        try {
            const diskIdx = loadIndex({ forceDisk: true });
            for (const [id, memRec] of Object.entries(memSnapshot.spans || {})) {
                if (diskIdx.spans[id] && Number(memRec.lastHitAt || 0) > Number(diskIdx.spans[id].lastHitAt || 0)) {
                    diskIdx.spans[id].lastHitAt = memRec.lastHitAt;
                }
            }
            persistIndex(diskIdx);
            return true;
        } catch {
            return false;
        }
    }

    function spanFilePath(spanId) {
        if (!SPAN_ID_RE.test(String(spanId || ''))) {
            throw new Error(`非法 spanId 格式: ${String(spanId || '')}`);
        }
        const target = path.join(spansDir, `${spanId}.json`);
        const rel = path.relative(spansDir, target);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new Error('span 路径越界');
        }
        return target;
    }

    function wouldCreateCycle(idx, parentId, candidateChildId) {
        if (!candidateChildId || candidateChildId === parentId) return true;
        const visited = new Set([parentId]);
        const queue = [candidateChildId];
        while (queue.length > 0) {
            const cur = queue.shift();
            if (cur === parentId) return true;
            if (visited.has(cur)) continue;
            visited.add(cur);
            const rec = idx.spans[cur];
            if (rec && Array.isArray(rec.childSpanIds)) {
                for (const next of rec.childSpanIds) {
                    if (next === parentId) return true;
                    if (!visited.has(next)) queue.push(next);
                }
            }
        }
        return false;
    }

    function evictIfNeeded(idx) {
        const ids = Object.keys(idx.spans);
        if (ids.length <= maxEntries) return;

        // P2-3: Strict-level-ordered DAG reference set — cycles/self-loops can NEVER
        // protect each other from LRU eviction because a valid child ALWAYS has level < parent.level.
        const referenced = new Set();
        for (const id of ids) {
            const parent = idx.spans[id];
            const parentLevel = Number(parent?.level || 1);
            const children = parent?.childSpanIds;
            if (Array.isArray(children)) {
                for (const c of children) {
                    if (c === id) continue;
                    const childRec = idx.spans[c];
                    if (childRec && Number(childRec.level || 1) < parentLevel) {
                        referenced.add(c);
                    }
                }
            }
        }

        const candidates = ids
            .filter(id => !referenced.has(id))
            .sort((a, b) => {
                const la = Number(idx.spans[a]?.level || 1);
                const lb = Number(idx.spans[b]?.level || 1);
                if (la !== lb) return la - lb;
                const ta = Number(idx.spans[a]?.lastHitAt || idx.spans[a]?.createdAt || 0);
                const tb = Number(idx.spans[b]?.lastHitAt || idx.spans[b]?.createdAt || 0);
                return ta - tb;
            });

        let toRemove = ids.length - maxEntries;
        for (const id of candidates) {
            if (toRemove <= 0) break;
            const rec = idx.spans[id];
            if (rec?.spanHash && idx.hashToId[rec.spanHash] === id) {
                delete idx.hashToId[rec.spanHash];
            }
            if (rec?.altSpanHash && idx.hashToId[rec.altSpanHash] === id) {
                delete idx.hashToId[rec.altSpanHash];
            }
            delete idx.spans[id];
            try {
                fs.unlinkSync(spanFilePath(id));
            } catch { /* ignore */ }
            toRemove -= 1;
        }
    }

    function matchesScope(rec, scopeKey) {
        if (!scopeKey || typeof scopeKey !== 'string') return true;
        if (!rec || !rec.scopeKey) return true;
        return rec.scopeKey === scopeKey;
    }

    function lookupBySpanHash(spanHash, options = {}) {
        if (!spanHash || typeof spanHash !== 'string') return null;
        const idx = loadIndex();
        const spanId = idx.hashToId[spanHash];
        if (!spanId) return null;
        const rec = idx.spans[spanId];
        if (!rec) return null;
        if (!matchesScope(rec, options?.scopeKey)) return null;
        rec.lastHitAt = Date.now();
        hitsDirty = true;
        if (Date.now() - lastHitPersistAt >= 2000) {
            flush();
        }
        return rec;
    }

    function getSpan(spanId, options = {}) {
        if (!SPAN_ID_RE.test(String(spanId || ''))) return null;
        const idx = loadIndex();
        const rec = idx.spans[spanId] || null;
        if (!rec) return null;
        if (!matchesScope(rec, options?.scopeKey)) return null;
        return rec;
    }

    function saveSpan(record, rawPayload = null) {
        if (!record || !SPAN_ID_RE.test(String(record.spanId || ''))) {
            throw new Error(`saveSpan 需要合法的 spanId（bcmp-<16位hex>），收到: ${record?.spanId}`);
        }
        // Reload latest disk index before merging so concurrent writers do not clobber each other.
        const idx = loadIndex({ forceDisk: true });
        const now = Date.now();
        const rawChildren = Array.isArray(record.childSpanIds)
            ? [...new Set(record.childSpanIds.filter(id => SPAN_ID_RE.test(String(id || '')) && id !== record.spanId))]
            : [];
        const safeChildren = rawChildren.filter(childId => !wouldCreateCycle(idx, record.spanId, childId));

        const stored = {
            spanId: record.spanId,
            spanHash: String(record.spanHash || ''),
            altSpanHash: typeof record.altSpanHash === 'string' && record.altSpanHash !== String(record.spanHash || '') ? record.altSpanHash : '',
            scopeKey: String(record.scopeKey || ''),
            level: Number(record.level) || 1,
            mode: String(record.mode || 'general-llm'),
            unitCount: Number(record.unitCount) || 0,
            spanLength: Number(record.spanLength) || 0,
            firstKey: typeof record.firstKey === 'string' ? record.firstKey : '',
            altFirstKey: typeof record.altFirstKey === 'string' && record.altFirstKey !== (typeof record.firstKey === 'string' ? record.firstKey : '') ? record.altFirstKey : '',
            childSpanIds: safeChildren,
            cardContent: String(record.cardContent || ''),
            stage: record.stage || null,
            beforeTokens: Number(record.beforeTokens) || 0,
            afterTokens: Number(record.afterTokens) || 0,
            createdAt: Number(record.createdAt) || now,
            lastHitAt: Number(record.lastHitAt) || now,
            staged: Boolean(record.staged),
        };

        // P1-2: Write raw payload (with embedded meta for index self-healing) FIRST.
        // If disk write fails (EIO/ENOSPC), throw BEFORE mutating index.json!
        if (rawPayload !== null && rawPayload !== undefined) {
            const wrapped = {
                __bcmpSpanFile: true,
                meta: stored,
                payload: rawPayload,
            };
            writeFileAtomicSync(spanFilePath(stored.spanId), JSON.stringify(wrapped));
        }

        idx.spans[stored.spanId] = stored;
        if (stored.spanHash) {
            idx.hashToId[stored.spanHash] = stored.spanId;
        }
        if (stored.altSpanHash && stored.altSpanHash !== stored.spanHash) {
            idx.hashToId[stored.altSpanHash] = stored.spanId;
        }
        evictIfNeeded(idx);
        persistIndex(idx);
        return stored;
    }

    function updateSpanCard(spanId, patch = {}) {
        if (!SPAN_ID_RE.test(String(spanId || ''))) return null;
        const idx = loadIndex({ forceDisk: true });
        const rec = idx.spans[spanId];
        if (!rec) return null;
        let changed = false;
        if (typeof patch.cardContent === 'string' && patch.cardContent && patch.cardContent !== rec.cardContent) {
            rec.cardContent = patch.cardContent;
            changed = true;
        }
        if (patch.stage !== undefined) {
            rec.stage = patch.stage;
            changed = true;
        }
        if (Number.isFinite(Number(patch.afterTokens)) && Number(patch.afterTokens) >= 0) {
            rec.afterTokens = Number(patch.afterTokens);
            changed = true;
        }
        if (!changed) return rec;
        try {
            const fp = spanFilePath(spanId);
            if (fs.existsSync(fp)) {
                const raw = fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, '');
                const parsed = JSON.parse(raw);
                if (parsed && parsed.__bcmpSpanFile === true) {
                    parsed.meta = { ...rec };
                    writeFileAtomicSync(fp, JSON.stringify(parsed));
                }
            }
        } catch {
            // Best-effort sync of embedded meta in span payload file.
        }
        persistIndex(idx);
        return rec;
    }

    function markSpanActivated(spanId) {
        if (!SPAN_ID_RE.test(String(spanId || ''))) return null;
        const idx = loadIndex({ forceDisk: true });
        const rec = idx.spans[spanId];
        if (!rec) return null;
        if (!rec.staged) return rec;
        rec.staged = false;
        rec.lastHitAt = Date.now();
        try {
            const fp = spanFilePath(spanId);
            if (fs.existsSync(fp)) {
                const raw = fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, '');
                const parsed = JSON.parse(raw);
                if (parsed && parsed.__bcmpSpanFile === true) {
                    parsed.meta = { ...rec };
                    writeFileAtomicSync(fp, JSON.stringify(parsed));
                }
            }
        } catch {
            // Best-effort sync of embedded meta in span payload file.
        }
        persistIndex(idx);
        return rec;
    }

    function listSpans({ limit = 20, level = null } = {}) {
        const idx = loadIndex();
        const safeLimit = clampInt(limit, 20, 1, 100);
        const targetLevel = level !== null && level !== undefined && level !== '' ? Number(level) : null;
        const all = Object.values(idx.spans)
            .filter(rec => targetLevel === null || !Number.isFinite(targetLevel) || rec.level === targetLevel)
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

        return {
            total: all.length,
            spans: all.slice(0, safeLimit).map(rec => ({
                spanId: rec.spanId,
                level: rec.level,
                mode: rec.mode,
                unitCount: rec.unitCount,
                childSpanIds: rec.childSpanIds || [],
                beforeTokens: rec.beforeTokens,
                afterTokens: rec.afterTokens,
                createdAt: rec.createdAt,
            })),
        };
    }

    function loadExpandedEntry(spanId, { expandChildren = true, visited = new Set(), depth = 0 } = {}) {
        if (!SPAN_ID_RE.test(String(spanId || ''))) {
            throw new Error(`非法 spanId: ${spanId}`);
        }
        if (visited.has(spanId) || depth > MAX_EXPAND_DEPTH) {
            return { text: '', rawMissing: false, missingSpanIds: [] };
        }
        visited.add(spanId);
        const rec = getSpan(spanId);
        if (!rec) {
            const err = new Error(`未找到归档 span: ${spanId}`);
            err.code = 'ENOENT';
            throw err;
        }

        if (expandChildren && Array.isArray(rec.childSpanIds) && rec.childSpanIds.length > 0) {
            const parts = [];
            const missingSpanIds = [];
            for (const childId of rec.childSpanIds) {
                try {
                    const childRes = loadExpandedEntry(childId, { expandChildren: true, visited, depth: depth + 1 });
                    if (childRes.text) parts.push(`=== [Child Span ${childId}] ===\n${childRes.text}`);
                    if (childRes.rawMissing) missingSpanIds.push(...childRes.missingSpanIds);
                } catch {
                    missingSpanIds.push(childId);
                    parts.push(`=== [Child Span ${childId} (已过期或缺失)] ===`);
                }
            }
            if (parts.length > 0) {
                return {
                    text: parts.join('\n\n'),
                    rawMissing: missingSpanIds.length > 0,
                    missingSpanIds,
                };
            }
        }

        const file = spanFilePath(spanId);
        try {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
            return {
                text: formatRawPayloadText(parsed),
                rawMissing: false,
                missingSpanIds: [],
            };
        } catch {
            // P1-2: Do NOT silently pass off summary card as lossless raw archive!
            const fallback = rec.cardContent
                ? `[警告：原始归档文件 ${spanId}.json 缺失或不可读，以下仅返回摘要卡]\n${rec.cardContent}`
                : `[警告：原始归档文件 ${spanId}.json 缺失或不可读]`;
            return {
                text: fallback,
                rawMissing: true,
                missingSpanIds: [spanId],
            };
        }
    }

    function readSpan({ spanId, offset = 0, limit = 6000, expandChildren = true } = {}) {
        if (!SPAN_ID_RE.test(String(spanId || ''))) {
            throw new Error(`非法 spanId 格式（必须为 bcmp-<16位十六进制>）: ${String(spanId || '')}`);
        }
        const rec = getSpan(spanId);
        if (!rec) {
            const err = new Error(`未找到归档 span: ${spanId}`);
            err.code = 'ENOENT';
            throw err;
        }
        const safeOffset = clampInt(offset, 0, 0, 100_000_000);
        const safeLimit = clampInt(limit, 6000, 1, 32000);
        const expanded = loadExpandedEntry(spanId, { expandChildren: expandChildren !== false });
        const fullText = expanded.text;
        const totalChars = fullText.length;
        const slice = fullText.slice(safeOffset, safeOffset + safeLimit);
        const nextOffset = Math.min(totalChars, safeOffset + slice.length);

        return {
            spanId: rec.spanId,
            level: rec.level,
            mode: rec.mode,
            childSpanIds: rec.childSpanIds || [],
            text: slice,
            offset: safeOffset,
            nextOffset,
            totalChars,
            complete: nextOffset >= totalChars,
            rawMissing: expanded.rawMissing,
            ...(expanded.rawMissing ? { missingSpanIds: expanded.missingSpanIds, warning: `部分原始归档文件缺失: ${expanded.missingSpanIds.join(', ')}` } : {}),
        };
    }

    function testLineSafe(line, regex, literalLower, deadlineMs) {
        if (!regex) {
            const idx = line.toLowerCase().indexOf(literalLower);
            return idx >= 0;
        }
        if (line.length <= MAX_SEARCH_CHUNK_CHARS) {
            return regex.test(line);
        }
        for (let pos = 0; pos < line.length; pos += (MAX_SEARCH_CHUNK_CHARS - SEARCH_CHUNK_OVERLAP)) {
            if (Date.now() > deadlineMs) return null; // timed out
            const chunk = line.slice(pos, pos + MAX_SEARCH_CHUNK_CHARS);
            if (regex.test(chunk)) return true;
        }
        return false;
    }

    function searchSpans({ query, isRegex = false, limit = 20, spanId = '', budgetMs = 250 } = {}) {
        const q = String(query ?? '');
        if (!q.trim()) {
            throw new Error('searchSpans 需要非空 query');
        }
        let regex = null;
        if (isRegex) {
            const check = validateSafeRegex(q);
            if (!check.ok) {
                const err = new Error(`不安全的正则表达式: ${check.reason}`);
                err.code = 'UNSAFE_REGEX';
                throw err;
            }
            regex = check.regex;
        }

        const safeLimit = clampInt(limit, 20, 1, 50);
        const safeBudget = clampInt(budgetMs, 250, 20, 5000);
        const deadlineMs = Date.now() + safeBudget;
        const literalLower = q.toLowerCase();

        let targetIds = [];
        if (spanId) {
            if (!SPAN_ID_RE.test(String(spanId))) {
                throw new Error(`非法 spanId 格式: ${spanId}`);
            }
            targetIds = [spanId];
        } else {
            const idx = loadIndex();
            // Prefer leaf L1 spans first to avoid duplicate hits across parent/child, then higher spans without children.
            targetIds = Object.values(idx.spans)
                .filter(rec => !Array.isArray(rec.childSpanIds) || rec.childSpanIds.length === 0)
                .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
                .map(rec => rec.spanId);
        }

        const matches = [];
        let truncated = false;
        let timedOut = false;
        let totalScanned = 0;

        for (const id of targetIds) {
            if (Date.now() > deadlineMs) {
                timedOut = true;
                break;
            }
            let fullText = '';
            try {
                fullText = loadExpandedEntry(id, { expandChildren: Boolean(spanId) }).text;
            } catch {
                continue;
            }
            totalScanned += 1;
            const lines = fullText.split(/\r?\n/);
            for (let lineNo = 0; lineNo < lines.length; lineNo++) {
                if ((lineNo & 31) === 0 && Date.now() > deadlineMs) {
                    timedOut = true;
                    break;
                }
                const line = lines[lineNo];
                const hit = testLineSafe(line, regex, literalLower, deadlineMs);
                if (hit === null) {
                    timedOut = true;
                    break;
                }
                if (hit) {
                    matches.push({
                        spanId: id,
                        line: lineNo + 1,
                        excerpt: line.length > 300 ? `${line.slice(0, 300)}…` : line,
                    });
                    if (matches.length >= safeLimit) {
                        truncated = true;
                        break;
                    }
                }
            }
            if (truncated || timedOut) break;
        }

        return {
            matches,
            truncated,
            timedOut,
            totalScanned,
        };
    }

    return {
        archiveDir: resolvedDir,
        lookupBySpanHash,
        getReplayScopeIndex,
        getSpan,
        storageEngine: 'json',
        saveSpan,
        updateSpanCard,
        markSpanActivated,
        flush,
        close: () => { flush(); },
        listSpans,
        readSpan,
        searchSpans,
    };
}

module.exports = {
    SPAN_ID_RE,
    validateSafeRegex,
    createArchiveStore,
    closeAllArchiveStores: closeAllSqliteStores,
    closeArchiveStoresUnder: closeSqliteStoresUnder,
};
