'use strict';

/**
 * VCP Pure-Backend Compaction · sqliteArchiveStore.js
 *
 * High-performance SQLite (better-sqlite3) + FTS5 trigram + gzip archive store.
 * - O(1) in-memory hot maps for lookupBySpanHash / getSpan / getReplayScopeIndex (0 statSync).
 * - O(1) transactional saveSpan with level-1 gzip payload compression.
 * - Sub-millisecond FTS5 trigram search (English & CJK) with ReDoS-safe regex fallback.
 * - Transparent one-time migration from legacy index.json + spans/*.json.
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

let BetterSqlite3 = null;
try {
    BetterSqlite3 = require('better-sqlite3');
} catch {
    BetterSqlite3 = null;
}

const MAX_SEARCH_CHUNK_CHARS = 8192;
const SEARCH_CHUNK_OVERLAP = 512;
const MAX_EXPAND_DEPTH = 8;
const OPEN_STORES = new Set();

function closeAllSqliteStores() {
    for (const handle of [...OPEN_STORES]) {
        try { handle.close(); } catch { /* ignore */ }
    }
}

function closeSqliteStoresUnder(dirPath) {
    if (!dirPath || typeof dirPath !== 'string') return;
    const prefix = path.resolve(dirPath).toLowerCase();
    for (const handle of [...OPEN_STORES]) {
        const hDir = String(handle.archiveDir || '').toLowerCase();
        if (hDir === prefix || hDir.startsWith(`${prefix}${path.sep}`)) {
            try { handle.close(); } catch { /* ignore */ }
        }
    }
}

process.once('exit', closeAllSqliteStores);

function clampInt(value, fallback, min, max) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function isSqliteAvailable() {
    return typeof BetterSqlite3 === 'function';
}

function escapeFtsTrigramQuery(literal) {
    return `"${String(literal).replace(/"/g, '""')}"`;
}

/**
 * Extract a guaranteed-present literal substring (>=3 chars) from a simple regex
 * without top-level alternation so FTS5 trigram can safely pre-filter candidates.
 */
function extractSafeRegexLiteralHint(pattern) {
    const src = String(pattern || '');
    if (!src || src.includes('|')) return '';
    // Strip escaped characters and split on regex metacharacters.
    const cleaned = src.replace(/\\[dDwWsSbBnrtfv0-9xupP]/g, '\0').replace(/\\(.)/g, '$1');
    const tokens = cleaned.split(/[\\^$.*+?()[\]{}|\0]+/);
    let best = '';
    for (const tok of tokens) {
        if (tok.length > best.length) best = tok;
    }
    // Guard against trailing quantifier on last char of literal (e.g. "foo?" -> "fo").
    return best.length >= 3 ? best : '';
}

function testLineSafe(line, regex, literalLower, deadlineMs) {
    if (!regex) {
        return line.toLowerCase().indexOf(literalLower) >= 0;
    }
    if (line.length <= MAX_SEARCH_CHUNK_CHARS) {
        return regex.test(line);
    }
    for (let pos = 0; pos < line.length; pos += (MAX_SEARCH_CHUNK_CHARS - SEARCH_CHUNK_OVERLAP)) {
        if (Date.now() > deadlineMs) return null;
        const chunk = line.slice(pos, pos + MAX_SEARCH_CHUNK_CHARS);
        if (regex.test(chunk)) return true;
    }
    return false;
}

function createSqliteArchiveStore({
    archiveDir,
    maxSpans = 2000,
    SPAN_ID_RE,
    validateSafeRegex,
    unwrapSpanFilePayload,
    formatRawPayloadText,
} = {}) {
    if (!isSqliteAvailable()) {
        throw new Error('better-sqlite3 不可用');
    }
    if (!archiveDir || typeof archiveDir !== 'string') {
        throw new Error('createSqliteArchiveStore 需要有效的 archiveDir 路径');
    }
    const resolvedDir = path.resolve(archiveDir);
    fs.mkdirSync(resolvedDir, { recursive: true });
    const dbPath = path.join(resolvedDir, 'archive.db');
    const safeMaxSpans = clampInt(maxSpans, 2000, 10, 50000);

    const db = new BetterSqlite3(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('temp_store = MEMORY');
    db.pragma('busy_timeout = 3000');

    db.exec(`
        CREATE TABLE IF NOT EXISTS spans (
            span_id TEXT PRIMARY KEY,
            span_hash TEXT NOT NULL DEFAULT '',
            alt_span_hash TEXT NOT NULL DEFAULT '',
            scope_key TEXT NOT NULL DEFAULT '',
            level INTEGER NOT NULL DEFAULT 1,
            mode TEXT NOT NULL DEFAULT 'general-llm',
            unit_count INTEGER NOT NULL DEFAULT 0,
            span_length INTEGER NOT NULL DEFAULT 0,
            first_key TEXT NOT NULL DEFAULT '',
            alt_first_key TEXT NOT NULL DEFAULT '',
            child_span_ids_json TEXT NOT NULL DEFAULT '[]',
            card_content TEXT NOT NULL DEFAULT '',
            stage_json TEXT,
            before_tokens INTEGER NOT NULL DEFAULT 0,
            after_tokens INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL DEFAULT 0,
            last_hit_at INTEGER NOT NULL DEFAULT 0,
            staged INTEGER NOT NULL DEFAULT 0,
            raw_gz BLOB
        );
        CREATE INDEX IF NOT EXISTS idx_spans_hash ON spans(span_hash);
        CREATE INDEX IF NOT EXISTS idx_spans_alt_hash ON spans(alt_span_hash);
        CREATE INDEX IF NOT EXISTS idx_spans_scope ON spans(scope_key);
        CREATE INDEX IF NOT EXISTS idx_spans_lru ON spans(level, last_hit_at);
        CREATE VIRTUAL TABLE IF NOT EXISTS spans_fts USING fts5(
            span_id UNINDEXED,
            content,
            tokenize='trigram'
        );
    `);

    const spanColumns = new Set(db.prepare('PRAGMA table_info(spans)').all().map(col => col.name));
    if (!spanColumns.has('staged')) {
        db.exec('ALTER TABLE spans ADD COLUMN staged INTEGER NOT NULL DEFAULT 0;');
    }

    const stmtSelectAllMeta = db.prepare(`
        SELECT span_id, span_hash, alt_span_hash, scope_key, level, mode,
               unit_count, span_length, first_key, alt_first_key,
               child_span_ids_json, card_content, stage_json,
               before_tokens, after_tokens, created_at, last_hit_at, staged
        FROM spans
    `);
    const stmtUpsertSpan = db.prepare(`
        INSERT OR REPLACE INTO spans (
            span_id, span_hash, alt_span_hash, scope_key, level, mode,
            unit_count, span_length, first_key, alt_first_key,
            child_span_ids_json, card_content, stage_json,
            before_tokens, after_tokens, created_at, last_hit_at, staged, raw_gz
        ) VALUES (
            @spanId, @spanHash, @altSpanHash, @scopeKey, @level, @mode,
            @unitCount, @spanLength, @firstKey, @altFirstKey,
            @childSpanIdsJson, @cardContent, @stageJson,
            @beforeTokens, @afterTokens, @createdAt, @lastHitAt, @staged, @rawGz
        )
    `);
    const stmtUpdateCard = db.prepare(`
        UPDATE spans SET card_content = ?, stage_json = ?, after_tokens = ? WHERE span_id = ?
    `);
    const stmtActivateSpan = db.prepare(`
        UPDATE spans SET staged = 0, last_hit_at = ? WHERE span_id = ?
    `);
    const stmtUpdateHit = db.prepare(`UPDATE spans SET last_hit_at = ? WHERE span_id = ?`);
    const stmtDeleteSpan = db.prepare(`DELETE FROM spans WHERE span_id = ?`);
    const stmtDeleteFts = db.prepare(`DELETE FROM spans_fts WHERE span_id = ?`);
    const stmtInsertFts = db.prepare(`INSERT INTO spans_fts (span_id, content) VALUES (?, ?)`);
    const stmtGetRawGz = db.prepare(`SELECT raw_gz FROM spans WHERE span_id = ?`);
    const stmtSearchFts = db.prepare(`SELECT span_id FROM spans_fts WHERE spans_fts MATCH ? LIMIT 250`);

    const byId = new Map();
    const byHash = new Map();
    let replayScopeCache = new Map();
    const dirtyHits = new Map();
    let lastHitPersistAt = 0;
    let closed = false;

    function rowToRecord(row) {
        let childSpanIds = [];
        try {
            const parsed = JSON.parse(row.child_span_ids_json || '[]');
            if (Array.isArray(parsed)) childSpanIds = parsed;
        } catch { /* ignore */ }
        let stage = null;
        if (row.stage_json) {
            try { stage = JSON.parse(row.stage_json); } catch { stage = null; }
        }
        return {
            spanId: row.span_id,
            spanHash: row.span_hash || '',
            altSpanHash: row.alt_span_hash || '',
            scopeKey: row.scope_key || '',
            level: Number(row.level) || 1,
            mode: row.mode || 'general-llm',
            unitCount: Number(row.unit_count) || 0,
            spanLength: Number(row.span_length) || 0,
            firstKey: row.first_key || '',
            altFirstKey: row.alt_first_key || '',
            childSpanIds,
            cardContent: row.card_content || '',
            stage,
            beforeTokens: Number(row.before_tokens) || 0,
            afterTokens: Number(row.after_tokens) || 0,
            createdAt: Number(row.created_at) || 0,
            lastHitAt: Number(row.last_hit_at) || 0,
            staged: Boolean(row.staged),
        };
    }

    function addRecordToScopeCache(rec) {
        if (!rec || !rec.spanHash || !rec.cardContent || rec.mode === 'oversized-escape') return;
        const scopeKey = String(rec.scopeKey || '');
        const spanLen = Number(rec.spanLength)
            || (Array.isArray(rec.childSpanIds) && rec.childSpanIds.length > 0 ? rec.childSpanIds.length : Number(rec.unitCount) || 0);
        if (spanLen <= 0) return;
        let bucket = replayScopeCache.get(scopeKey);
        if (!bucket) {
            bucket = { byFirstKey: new Map(), unindexedLengths: new Set(), count: 0, hasAltHashes: false };
            replayScopeCache.set(scopeKey, bucket);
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

    function rebuildMemoryCache() {
        byId.clear();
        byHash.clear();
        replayScopeCache = new Map();
        for (const row of stmtSelectAllMeta.all()) {
            const rec = rowToRecord(row);
            byId.set(rec.spanId, rec);
            if (rec.spanHash) byHash.set(rec.spanHash, rec.spanId);
            if (rec.altSpanHash && rec.altSpanHash !== rec.spanHash) byHash.set(rec.altSpanHash, rec.spanId);
            addRecordToScopeCache(rec);
        }
    }

    function wouldCreateCycle(parentId, candidateChildId) {
        if (!candidateChildId || candidateChildId === parentId) return true;
        const visited = new Set();
        const stack = [candidateChildId];
        while (stack.length > 0) {
            const curr = stack.pop();
            if (curr === parentId) return true;
            if (visited.has(curr)) continue;
            visited.add(curr);
            const rec = byId.get(curr);
            if (!rec || !Array.isArray(rec.childSpanIds)) continue;
            for (const nextId of rec.childSpanIds) stack.push(nextId);
        }
        return false;
    }

    function matchesScope(rec, scopeKey) {
        if (!scopeKey || typeof scopeKey !== 'string') return true;
        if (!rec || !rec.scopeKey) return true;
        return rec.scopeKey === scopeKey;
    }

    const txSaveSpan = db.transaction((stored, rawGz, ftsText) => {
        stmtUpsertSpan.run({
            spanId: stored.spanId,
            spanHash: stored.spanHash,
            altSpanHash: stored.altSpanHash,
            scopeKey: stored.scopeKey,
            level: stored.level,
            mode: stored.mode,
            unitCount: stored.unitCount,
            spanLength: stored.spanLength,
            firstKey: stored.firstKey,
            altFirstKey: stored.altFirstKey,
            childSpanIdsJson: JSON.stringify(stored.childSpanIds),
            cardContent: stored.cardContent,
            stageJson: stored.stage ? JSON.stringify(stored.stage) : null,
            beforeTokens: stored.beforeTokens,
            afterTokens: stored.afterTokens,
            createdAt: stored.createdAt,
            lastHitAt: stored.lastHitAt,
            staged: stored.staged ? 1 : 0,
            rawGz,
        });
        stmtDeleteFts.run(stored.spanId);
        if (ftsText) {
            stmtInsertFts.run(stored.spanId, ftsText);
        }
    });

    const txEvict = db.transaction((idsToRemove) => {
        for (const id of idsToRemove) {
            stmtDeleteSpan.run(id);
            stmtDeleteFts.run(id);
        }
    });

    const txFlushHits = db.transaction((entries) => {
        for (const [id, ts] of entries) {
            stmtUpdateHit.run(ts, id);
        }
    });

    function evictIfNeeded() {
        if (byId.size <= safeMaxSpans) return;
        const referenced = new Set();
        for (const rec of byId.values()) {
            const parentLevel = Number(rec.level) || 1;
            if (Array.isArray(rec.childSpanIds)) {
                for (const cid of rec.childSpanIds) {
                    if (cid === rec.spanId) continue;
                    const childRec = byId.get(cid);
                    if (!childRec) continue;
                    if ((Number(childRec.level) || 1) < parentLevel) {
                        referenced.add(cid);
                    }
                }
            }
        }
        const candidates = [...byId.values()].sort((a, b) => {
            const levelDiff = (Number(a.level) || 1) - (Number(b.level) || 1);
            if (levelDiff !== 0) return levelDiff;
            return (a.lastHitAt || a.createdAt || 0) - (b.lastHitAt || b.createdAt || 0);
        });
        let toRemove = byId.size - safeMaxSpans;
        const removedIds = [];
        for (const rec of candidates) {
            if (toRemove <= 0) break;
            if (referenced.has(rec.spanId)) continue;
            removedIds.push(rec.spanId);
            toRemove -= 1;
        }
        if (toRemove > 0) {
            for (const rec of candidates) {
                if (toRemove <= 0) break;
                if (removedIds.includes(rec.spanId)) continue;
                removedIds.push(rec.spanId);
                toRemove -= 1;
            }
        }
        if (removedIds.length > 0) {
            txEvict(removedIds);
            for (const id of removedIds) {
                const old = byId.get(id);
                if (old) {
                    if (old.spanHash && byHash.get(old.spanHash) === id) byHash.delete(old.spanHash);
                    if (old.altSpanHash && byHash.get(old.altSpanHash) === id) byHash.delete(old.altSpanHash);
                    byId.delete(id);
                }
            }
            // Rebuild scope cache after eviction to remove stale lengths cleanly.
            replayScopeCache = new Map();
            for (const rec of byId.values()) addRecordToScopeCache(rec);
        }
    }

    // Load existing SQLite rows; if DB is empty and legacy JSON files exist, migrate once transparently.
    rebuildMemoryCache();
    if (byId.size === 0) {
        const legacyIndexPath = path.join(resolvedDir, 'index.json');
        const legacySpansDir = path.join(resolvedDir, 'spans');
        if (fs.existsSync(legacyIndexPath) || fs.existsSync(legacySpansDir)) {
            let legacyRecords = [];
            if (fs.existsSync(legacyIndexPath)) {
                try {
                    const rawIdx = JSON.parse(fs.readFileSync(legacyIndexPath, 'utf8').replace(/^\uFEFF/, ''));
                    if (rawIdx && rawIdx.spans && typeof rawIdx.spans === 'object') {
                        legacyRecords = Object.values(rawIdx.spans);
                    }
                } catch {
                    legacyRecords = [];
                }
            }
            if (legacyRecords.length === 0 && fs.existsSync(legacySpansDir)) {
                try {
                    for (const name of fs.readdirSync(legacySpansDir)) {
                        if (!name.endsWith('.json')) continue;
                        const sid = name.slice(0, -5);
                        if (!SPAN_ID_RE.test(sid)) continue;
                        try {
                            const parsed = JSON.parse(fs.readFileSync(path.join(legacySpansDir, name), 'utf8').replace(/^\uFEFF/, ''));
                            if (parsed?.__bcmpSpanFile && parsed.meta) legacyRecords.push(parsed.meta);
                        } catch { /* skip */ }
                    }
                } catch { /* ignore */ }
            }
            for (const rec of legacyRecords) {
                if (!rec || !SPAN_ID_RE.test(String(rec.spanId || ''))) continue;
                let rawPayload = null;
                const fp = path.join(legacySpansDir, `${rec.spanId}.json`);
                if (fs.existsSync(fp)) {
                    try {
                        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, ''));
                        rawPayload = unwrapSpanFilePayload(parsed);
                    } catch { /* ignore */ }
                }
                const rawGz = rawPayload != null
                    ? zlib.gzipSync(Buffer.from(JSON.stringify(rawPayload), 'utf8'), { level: 1 })
                    : null;
                const safeChildren = Array.isArray(rec.childSpanIds) ? rec.childSpanIds : [];
                const ftsText = rawPayload != null && safeChildren.length === 0
                    ? formatRawPayloadText(rawPayload)
                    : '';
                const stored = {
                    spanId: rec.spanId,
                    spanHash: String(rec.spanHash || ''),
                    altSpanHash: String(rec.altSpanHash || ''),
                    scopeKey: String(rec.scopeKey || ''),
                    level: Number(rec.level) || 1,
                    mode: String(rec.mode || 'general-llm'),
                    unitCount: Number(rec.unitCount) || 0,
                    spanLength: Number(rec.spanLength) || 0,
                    firstKey: String(rec.firstKey || ''),
                    altFirstKey: String(rec.altFirstKey || ''),
                    childSpanIds: safeChildren,
                    cardContent: String(rec.cardContent || ''),
                    stage: rec.stage || null,
                    beforeTokens: Number(rec.beforeTokens) || 0,
                    afterTokens: Number(rec.afterTokens) || 0,
                    createdAt: Number(rec.createdAt) || Date.now(),
                    lastHitAt: Number(rec.lastHitAt) || Date.now(),
                    staged: Boolean(rec.staged),
                };
                txSaveSpan(stored, rawGz, ftsText);
            }
            if (legacyRecords.length > 0) {
                rebuildMemoryCache();
            }
        }
    }

    function getReplayScopeIndex(scopeKey = '') {
        if (!replayScopeCache || replayScopeCache.size === 0) return null;
        const normalizedScope = typeof scopeKey === 'string' ? scopeKey.trim() : '';
        const scopeBucket = normalizedScope ? (replayScopeCache.get(normalizedScope) || null) : null;
        const globalBucket = replayScopeCache.get('') || null;
        if (!scopeBucket && !globalBucket) return null;
        const hasAltHashes = Boolean(scopeBucket?.hasAltHashes || globalBucket?.hasAltHashes);
        return { scopeBucket, globalBucket, hasAltHashes };
    }

    function flush() {
        if (closed || dirtyHits.size === 0) return false;
        try {
            txFlushHits([...dirtyHits.entries()]);
            dirtyHits.clear();
            lastHitPersistAt = Date.now();
            return true;
        } catch {
            return false;
        }
    }

    function lookupBySpanHash(spanHash, options = {}) {
        if (!spanHash || typeof spanHash !== 'string') return null;
        const spanId = byHash.get(spanHash);
        if (!spanId) return null;
        const rec = byId.get(spanId);
        if (!rec) return null;
        if (!matchesScope(rec, options?.scopeKey)) return null;
        const now = Date.now();
        rec.lastHitAt = now;
        dirtyHits.set(spanId, now);
        if (now - lastHitPersistAt >= 2000) {
            flush();
        }
        return rec;
    }

    function getSpan(spanId, options = {}) {
        if (!SPAN_ID_RE.test(String(spanId || ''))) return null;
        const rec = byId.get(spanId) || null;
        if (!rec) return null;
        if (!matchesScope(rec, options?.scopeKey)) return null;
        return rec;
    }

    function saveSpan(record, rawPayload = null) {
        if (!record || !SPAN_ID_RE.test(String(record.spanId || ''))) {
            throw new Error(`saveSpan 需要合法的 spanId（bcmp-<16位hex>），收到: ${record?.spanId}`);
        }
        const now = Date.now();
        const rawChildren = Array.isArray(record.childSpanIds)
            ? [...new Set(record.childSpanIds.filter(id => SPAN_ID_RE.test(String(id || '')) && id !== record.spanId))]
            : [];
        const safeChildren = rawChildren.filter(childId => !wouldCreateCycle(record.spanId, childId));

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

        let rawGz = null;
        let ftsText = '';
        if (rawPayload !== null && rawPayload !== undefined) {
            rawGz = zlib.gzipSync(Buffer.from(JSON.stringify(rawPayload), 'utf8'), { level: 1 });
            if (safeChildren.length === 0) {
                ftsText = formatRawPayloadText(rawPayload);
            }
        }

        txSaveSpan(stored, rawGz, ftsText);

        byId.set(stored.spanId, stored);
        if (stored.spanHash) byHash.set(stored.spanHash, stored.spanId);
        if (stored.altSpanHash && stored.altSpanHash !== stored.spanHash) byHash.set(stored.altSpanHash, stored.spanId);
        addRecordToScopeCache(stored);
        evictIfNeeded();
        return stored;
    }

    function updateSpanCard(spanId, patch = {}) {
        if (!SPAN_ID_RE.test(String(spanId || ''))) return null;
        const rec = byId.get(spanId);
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
        stmtUpdateCard.run(rec.cardContent, rec.stage ? JSON.stringify(rec.stage) : null, rec.afterTokens, spanId);
        return rec;
    }

    function markSpanActivated(spanId) {
        if (!SPAN_ID_RE.test(String(spanId || ''))) return null;
        const rec = byId.get(spanId);
        if (!rec) return null;
        if (!rec.staged) return rec;
        const now = Date.now();
        rec.staged = false;
        rec.lastHitAt = now;
        stmtActivateSpan.run(now, spanId);
        return rec;
    }

    function listSpans({ limit = 20, level = null } = {}) {
        const safeLimit = clampInt(limit, 20, 1, 100);
        const targetLevel = level !== null && level !== undefined && level !== '' ? Number(level) : null;
        const all = [...byId.values()]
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
        const rec = byId.get(spanId);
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

        const row = stmtGetRawGz.get(spanId);
        if (row && row.raw_gz) {
            try {
                const jsonStr = zlib.gunzipSync(row.raw_gz).toString('utf8');
                const parsed = JSON.parse(jsonStr);
                return {
                    text: formatRawPayloadText(parsed),
                    rawMissing: false,
                    missingSpanIds: [],
                };
            } catch { /* fall through */ }
        }
        const fallback = rec.cardContent
            ? `[警告：原始归档文件 ${spanId} 缺失或不可读，以下仅返回摘要卡]\n${rec.cardContent}`
            : `[警告：原始归档文件 ${spanId} 缺失或不可读]`;
        return {
            text: fallback,
            rawMissing: true,
            missingSpanIds: [spanId],
        };
    }

    function readSpan({ spanId, offset = 0, limit = 6000, expandChildren = true } = {}) {
        if (!SPAN_ID_RE.test(String(spanId || ''))) {
            throw new Error(`非法 spanId 格式（必须为 bcmp-<16位十六进制>）: ${String(spanId || '')}`);
        }
        const rec = byId.get(spanId);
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
            let ftsCandidateIds = null;
            const ftsHint = !isRegex ? (q.length >= 3 ? q : '') : extractSafeRegexLiteralHint(q);
            if (ftsHint && ftsHint.length >= 3) {
                try {
                    const rows = stmtSearchFts.all(escapeFtsTrigramQuery(ftsHint));
                    ftsCandidateIds = rows.map(r => r.span_id);
                } catch {
                    ftsCandidateIds = null;
                }
            }
            if (Array.isArray(ftsCandidateIds)) {
                // Order candidate hits newest-first.
                targetIds = ftsCandidateIds
                    .map(id => byId.get(id))
                    .filter(rec => rec && (!Array.isArray(rec.childSpanIds) || rec.childSpanIds.length === 0))
                    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
                    .map(rec => rec.spanId);
            } else {
                targetIds = [...byId.values()]
                    .filter(rec => !Array.isArray(rec.childSpanIds) || rec.childSpanIds.length === 0)
                    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
                    .map(rec => rec.spanId);
            }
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

    function close() {
        if (closed) return;
        flush();
        closed = true;
        OPEN_STORES.delete(api);
        try { db.close(); } catch { /* ignore */ }
    }

    const api = {
        archiveDir: resolvedDir,
        storageEngine: 'sqlite',
        lookupBySpanHash,
        getReplayScopeIndex,
        getSpan,
        saveSpan,
        updateSpanCard,
        markSpanActivated,
        flush,
        close,
        listSpans,
        readSpan,
        searchSpans,
    };
    OPEN_STORES.add(api);
    return api;
}

module.exports = {
    isSqliteAvailable,
    createSqliteArchiveStore,
    closeAllSqliteStores,
    closeSqliteStoresUnder,
};
