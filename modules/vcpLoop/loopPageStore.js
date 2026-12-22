'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_PAGE_DIR = path.resolve(__dirname, '../../DebugLog/loop-pages');
const DEFAULT_TTL_MS = 30 * 60 * 1000;
const MAX_PAGE_FILES = 200;
const MAX_DIR_BYTES = 150 * 1024 * 1024;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const PAGE_ID_RE = /^page-[a-zA-Z0-9_-]{4,48}$/;

let lastSweepAt = 0;

function getPageDir(overrideDir) {
  if (overrideDir && typeof overrideDir === 'string') return path.resolve(overrideDir);
  if (process.env.VCP_LOOP_PAGE_DIR && process.env.VCP_LOOP_PAGE_DIR.trim()) {
    return path.resolve(process.env.VCP_LOOP_PAGE_DIR.trim());
  }
  return DEFAULT_PAGE_DIR;
}

function getDefaultTtlMs() {
  const mins = Number(process.env.VCP_LOOP_PAGE_TTL_MINUTES);
  if (Number.isFinite(mins) && mins > 0) return Math.round(mins * 60 * 1000);
  return DEFAULT_TTL_MS;
}

function isValidPageId(id) {
  return typeof id === 'string' && PAGE_ID_RE.test(id.trim());
}

function normalizePageId(id) {
  return typeof id === 'string' ? id.trim() : '';
}

function getPageFilePath(pageId, pageDir) {
  const clean = normalizePageId(pageId);
  if (!isValidPageId(clean)) {
    throw new Error(`Invalid loop page ID: ${String(pageId)}`);
  }
  const dir = getPageDir(pageDir);
  const resolved = path.resolve(dir, `${clean}.json`);
  if (!resolved.startsWith(dir + path.sep)) {
    throw new Error('Loop page path escape rejected');
  }
  return resolved;
}

function sweepExpiredPages(pageDir, force = false) {
  const now = Date.now();
  if (!force && now - lastSweepAt < SWEEP_INTERVAL_MS) return;
  lastSweepAt = now;

  const dir = getPageDir(pageDir);
  if (!fs.existsSync(dir)) return;

  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }

  const survivors = [];
  for (const name of entries) {
    if (!name.startsWith('page-') || !name.endsWith('.json')) continue;
    const fullPath = path.join(dir, name);
    try {
      const stat = fs.statSync(fullPath);
      let expiresAt = stat.mtimeMs + getDefaultTtlMs();
      try {
        // Fast check only if file looks old or small enough; fallback to mtime
        if (stat.mtimeMs < now - 60_000 && stat.size < 256 * 1024) {
          const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
          if (Number.isFinite(parsed?.expiresAt)) expiresAt = parsed.expiresAt;
        }
      } catch {
        // ignore malformed metadata during sweep
      }
      if (now > expiresAt) {
        fs.unlinkSync(fullPath);
      } else {
        survivors.push({ fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
      }
    } catch {
      // ignore race with concurrent unlink
    }
  }

  if (survivors.length > MAX_PAGE_FILES) {
    survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
    while (survivors.length > MAX_PAGE_FILES) {
      const victim = survivors.shift();
      try { fs.unlinkSync(victim.fullPath); } catch {}
    }
  }

  let totalBytes = survivors.reduce((acc, s) => acc + s.size, 0);
  if (totalBytes > MAX_DIR_BYTES) {
    survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
    while (totalBytes > MAX_DIR_BYTES && survivors.length > 1) {
      const victim = survivors.shift();
      totalBytes -= victim.size;
      try { fs.unlinkSync(victim.fullPath); } catch {}
    }
  }
}

// Optional mid-size pages must not displace existing results. This is an
// admission check in the synchronous writer, not a reservation across processes.
function hasBudgetRoom(dir, incoming) {
  let files = 0, bytes = incoming;
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith('page-') || !name.endsWith('.json')) continue;
    if (++files >= MAX_PAGE_FILES) return false;
    bytes += fs.statSync(path.join(dir, name)).size;
    if (bytes > MAX_DIR_BYTES) return false;
  }
  return bytes <= MAX_DIR_BYTES;
}

function writePage({ budgetOnly = false, raw, toolName = 'unknown', contentType = 'text', sha256, ttlMs, pageDir, jsonSpan = null }) {
  const dir = getPageDir(pageDir);
  fs.mkdirSync(dir, { recursive: true });
  if (!budgetOnly) sweepExpiredPages(dir, false);

  const text = typeof raw === 'string' ? raw : String(raw ?? '');
  const hash = sha256 || crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  const id = 'page-' + crypto.randomBytes(16).toString('hex');
  const now = Date.now();
  const effectiveTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : getDefaultTtlMs();
  const lines = text.length === 0 ? 0 : text.split(/\r?\n/).length;

  const record = {
    version: 1,
    id,
    toolName: String(toolName || 'unknown'),
    contentType: String(contentType || 'text'),
    chars: text.length,
    bytes: Buffer.byteLength(text, 'utf8'),
    lines,
    sha256: hash,
    createdAt: now,
    expiresAt: now + effectiveTtl,
    jsonSpan,
    raw: text
  };

  const finalPath = getPageFilePath(id, dir);
  const tmpPath = `${finalPath}.${process.pid}.${Date.now()}.tmp`;
  const body = JSON.stringify(record);
  if (budgetOnly && (fs.existsSync(finalPath) || !hasBudgetRoom(dir, Buffer.byteLength(body, 'utf8')))) return null;
  try {
    fs.writeFileSync(tmpPath, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmpPath, finalPath);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }

  return {
    id,
    filePath: finalPath,
    chars: record.chars,
    bytes: record.bytes,
    lines: record.lines,
    sha256: hash,
    expiresAt: record.expiresAt
  };
}

function loadPageRecord(pageId, pageDir) {
  const filePath = getPageFilePath(pageId, pageDir);
  if (!fs.existsSync(filePath)) return null;
  let record;
  try {
    record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
  if (!record || typeof record.raw !== 'string') return null;
  if (Number.isFinite(record.expiresAt) && Date.now() > record.expiresAt) {
    try { fs.unlinkSync(filePath); } catch {}
    return null;
  }
  return record;
}

function parseBool(val) {
  if (typeof val === 'boolean') return val;
  if (val === undefined || val === null || val === '') return false;
  return ['true', '1', 'yes', 'y'].includes(String(val).trim().toLowerCase());
}

function parseLineRange(linesParam, startLineParam, endLineParam, totalLines) {
  let raw = linesParam;
  if ((raw === undefined || raw === null || String(raw).trim() === '') &&
      (startLineParam !== undefined || endLineParam !== undefined)) {
    const s = startLineParam !== undefined && startLineParam !== '' ? Math.max(1, parseInt(startLineParam, 10) || 1) : 1;
    const e = endLineParam !== undefined && endLineParam !== '' ? Math.max(s, parseInt(endLineParam, 10) || totalLines) : totalLines;
    raw = `${s}-${e}`;
  }
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const s = String(raw).trim();
  let m;
  if ((m = /^head:(\d+)$/i.exec(s))) {
    const n = Math.max(1, parseInt(m[1], 10));
    return { start: 1, end: Math.min(n, totalLines) };
  }
  if ((m = /^tail:(\d+)$/i.exec(s))) {
    const n = Math.max(1, parseInt(m[1], 10));
    return { start: Math.max(1, totalLines - n + 1), end: totalLines };
  }
  if ((m = /^(\d+)\s*[-:]\s*(\d+)$/.exec(s))) {
    const a = Math.max(1, parseInt(m[1], 10));
    const b = Math.max(a, parseInt(m[2], 10));
    return { start: Math.min(a, Math.max(1, totalLines)), end: Math.min(b, totalLines) };
  }
  if ((m = /^(\d+)$/.exec(s))) {
    const a = Math.max(1, parseInt(m[1], 10));
    return { start: Math.min(a, Math.max(1, totalLines)), end: Math.min(a, totalLines) };
  }
  return null;
}

function evaluateJsonPath(rootValue, expr) {
  const pathStr = String(expr || '$').trim();
  const normalized = pathStr.startsWith('$') ? pathStr.slice(1) : pathStr;
  if (!normalized) return rootValue;

  const tokens = [];
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '.') {
      i++;
      const start = i;
      while (i < normalized.length && normalized[i] !== '.' && normalized[i] !== '[') i++;
      const prop = normalized.slice(start, i);
      if (prop) tokens.push({ type: prop === '*' ? 'wildcard' : 'prop', value: prop });
    } else if (ch === '[') {
      const close = normalized.indexOf(']', i + 1);
      if (close === -1) throw new Error(`Unclosed bracket in jsonPath: ${pathStr}`);
      const inside = normalized.slice(i + 1, close).trim();
      i = close + 1;
      if (inside === '*') {
        tokens.push({ type: 'wildcard' });
      } else if (/^-?\d*:-?\d*$/.test(inside)) {
        const [a, b] = inside.split(':');
        tokens.push({
          type: 'slice',
          start: a === '' ? undefined : parseInt(a, 10),
          end: b === '' ? undefined : parseInt(b, 10)
        });
      } else if (/^-?\d+$/.test(inside)) {
        tokens.push({ type: 'index', value: parseInt(inside, 10) });
      } else {
        const unquoted = inside.replace(/^['"]|['"]$/g, '');
        tokens.push({ type: 'prop', value: unquoted });
      }
    } else {
      const start = i;
      while (i < normalized.length && normalized[i] !== '.' && normalized[i] !== '[') i++;
      const prop = normalized.slice(start, i);
      if (prop) tokens.push({ type: 'prop', value: prop });
    }
  }

  let current = [rootValue];
  let fanOut = false;

  for (const tok of tokens) {
    const next = [];
    for (const item of current) {
      if (item === null || item === undefined) continue;
      if (tok.type === 'prop') {
        if (typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, tok.value)) {
          next.push(item[tok.value]);
        }
      } else if (tok.type === 'index') {
        if (Array.isArray(item)) {
          const idx = tok.value < 0 ? item.length + tok.value : tok.value;
          if (idx >= 0 && idx < item.length) next.push(item[idx]);
        }
      } else if (tok.type === 'slice') {
        if (Array.isArray(item)) {
          next.push(item.slice(tok.start, tok.end));
        }
      } else if (tok.type === 'wildcard') {
        fanOut = true;
        if (Array.isArray(item)) {
          for (const el of item) next.push(el);
        } else if (typeof item === 'object') {
          for (const v of Object.values(item)) next.push(v);
        }
      }
    }
    current = next;
    if (current.length === 0) break;
  }

  if (current.length === 0) return undefined;
  return fanOut ? current : current[0];
}

function extractEmbeddedJson(record) {
  const raw = record.raw;
  if (record.jsonSpan && Number.isInteger(record.jsonSpan.start) && Number.isInteger(record.jsonSpan.end)) {
    const sub = raw.slice(record.jsonSpan.start, record.jsonSpan.end);
    return JSON.parse(sub);
  }
  const trimmed = raw.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    return JSON.parse(trimmed);
  }
  const firstObj = raw.indexOf('{');
  const firstArr = raw.indexOf('[');
  const starts = [firstObj, firstArr].filter(x => x >= 0).sort((a, b) => a - b);
  for (const s of starts) {
    const closeCh = raw[s] === '{' ? '}' : ']';
    const e = raw.lastIndexOf(closeCh);
    if (e > s) {
      try {
        return JSON.parse(raw.slice(s, e + 1));
      } catch {
        // continue
      }
    }
  }
  throw new Error('该页表原文中未找到可解析的 JSON 数据');
}

function queryPage(pageId, args = {}, pageDir, rowBudget = 24000, multi = null) {
  if (!multi && Array.isArray(args.grep)) throw new Error('Array grep requires pages with lines or count');
  const cleanId = normalizePageId(pageId);
  if (!isValidPageId(cleanId)) {
    return {
      found: false,
      text: `[VCP-LOOP-PAGE-ERROR] 非法的页表 ID: ${String(pageId)}`
    };
  }

  const record = loadPageRecord(cleanId, pageDir);
  if (!record) {
    return {
      found: false,
      text: `[VCP-LOOP-PAGE-MISSING] 未找到页表 ${cleanId}（可能已超过 TTL 过期自动清理）。原文不可用，不代表零命中；勿自动重放写操作。`
    };
  }

  const raw = record.raw;

  if (record.id !== cleanId || record.sha256 !== crypto.createHash('sha256').update(raw, 'utf8').digest('hex')) {
    return {found: false, text: '[VCP-LOOP-PAGE-ERROR] Invalid page integrity: ' + cleanId};
  }
  const exactLines = args.view === 'lines';
  const reportView = exactLines || args.view === 'count' || args.view === 'locations';
  if (reportView) {
    if (['lines','startLine','endLine','start_line','end_line','charOffset','char_offset','maxChars','max_chars'].some(k=>args[k]!=null)) throw new Error('Unsupported page slice with count/locations/lines');
    if (parseBool(args.full) || args.jsonPath != null || args.json_path != null ||
        (!multi && (typeof args.grep !== 'string' || !args.grep.trim() || args.grep.length > 1024))) {
      throw new Error('Page count/locations/lines requires grep alone (1–1024 characters).');
    }
  }
  // 1. 100% verbatim full read (zero truncation!)
  if (parseBool(args.full)) {
    return {
      found: true,
      mode: 'full',
      recordMeta: { id: record.id, toolName: record.toolName, chars: record.chars, lines: record.lines },
      text: raw
    };
  }

  // 2. JSON Path read (supports minified/single-line JSON + charOffset slicing on huge string values)
  const jsonPathExpr = args.jsonPath ?? args.json_path;
  if (typeof jsonPathExpr === 'string' && jsonPathExpr.trim()) {
    try {
      const rootObj = extractEmbeddedJson(record);
      const val = evaluateJsonPath(rootObj, jsonPathExpr.trim());
      if (val === undefined) {
        return {
          found: true,
          mode: 'jsonPath',
          text: `[VCP-LOOP-PAGE-READ] id=${cleanId} | jsonPath="${jsonPathExpr.trim()}" 未命中任何节点。`
        };
      }
      let serialized = typeof val === 'string' ? val : JSON.stringify(val, null, 2);
      const charOffset = args.charOffset ?? args.char_offset;
      const maxChars = args.maxChars ?? args.max_chars;
      if (charOffset !== undefined || maxChars !== undefined) {
        const start = Math.max(0, parseInt(charOffset, 10) || 0);
        const limit = Math.max(1, parseInt(maxChars, 10) || 12000);
        const slice = serialized.slice(start, start + limit);
        const end = start + slice.length;
        return {
          found: true,
          mode: 'jsonPath',
          text: `[VCP-LOOP-PAGE-READ] id=${cleanId} | jsonPath="${jsonPathExpr.trim()}" | chars ${start}-${end}/${serialized.length}\n${slice}`
        };
      }
      return {
        found: true,
        mode: 'jsonPath',
        text: `[VCP-LOOP-PAGE-READ] id=${cleanId} | jsonPath="${jsonPathExpr.trim()}" | ${serialized.length} chars\n${serialized}`
      };
    } catch (err) {
      return {
        found: true,
        mode: 'jsonPath',
        text: `[VCP-LOOP-PAGE-ERROR] id=${cleanId} | jsonPath="${jsonPathExpr.trim()}" 解析失败: ${err.message}`
      };
    }
  }

  // 3. Regex / literal grep search with context lines
  const grepQuery = args.grep ?? args.pattern ?? args.search ?? args.keyword ?? args.q;
  if (multi || (typeof grepQuery === 'string' && grepQuery.trim())) {
    const isRegex = args.is_regex === undefined ? true : parseBool(args.is_regex);
    const caseSensitive = parseBool(args.case_sensitive ?? args.caseSensitive);
    const requestedContext = parseInt(args.context ?? args.context_lines, 10);
    const context = Math.max(0, Math.min(20, Number.isNaN(requestedContext) ? (exactLines ? 0 : 2) : requestedContext));
    const maxMatches = Math.max(1, Math.min(200, parseInt(args.maxMatches ?? args.max_matches ?? args.limit, 10) || 40));

    let matcher;
    // Union of literal match lines, per-term counts retain the caller's order.
    const counts = multi ? multi.map(() => 0) : undefined;
    if (multi) {
      matcher = { test(line) {
        const candidate = caseSensitive ? line : line.toLowerCase();
        let matched = false;
        for (let k=0;k<multi.length;k++) if (candidate.includes(multi[k])) { counts[k]++; matched=true; }
        return matched;
      }};
    } else if (isRegex) {
      try {
        matcher = new RegExp(grepQuery, caseSensitive ? '' : 'i');
      } catch (err) {
        if (reportView) throw err;
        const escaped = grepQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        matcher = new RegExp(escaped, caseSensitive ? '' : 'i');
      }
    } else {
      const needle = caseSensitive ? grepQuery : grepQuery.toLowerCase();
      matcher = { test: (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle) };
    }

    // Exact hit rows with optional adjacent evidence. Never split a row or a context window.
    // Split only on this explicit path; limit encoded output independently for each page.
    if (exactLines) {
      const source = raw.split(/\r?\n/);
      const rows = [], lines = [];
      let hits = 0, next = 0, remaining = rowBudget;
      for (let i = 0; i < source.length; i++) {
        if (!matcher.test(source[i])) continue;
        hits++;
        if (hits > maxMatches || hits !== lines.length + 1) continue;
        const end = Math.min(i + context + 1, source.length);
        const from = Math.max(next, i - context);
        const pending = [];
        let cost = String(i + 1).length + 1;
        for (let j = from; j < end; j++) {
          if (source[j].length > remaining - cost) { cost = remaining + 1; break; }
          const row = [j + 1, source[j]];
          cost += JSON.stringify(row).length + 1;
          if (cost > remaining) break;
          pending.push(row);
        }
        if (cost > remaining) continue;
        remaining -= cost;
        lines.push(i + 1);
        rows.push(...pending);
        next = end;
      }
      return {found:true, mode:'lines', text: JSON.stringify({id:cleanId,totalLines:source.length,hits,lines,rows,counts,truncated:hits>lines.length})};
    }
    // Explicit index/count views scan the entire page but retain only a bounded prefix.
    if (args.view === 'count' || args.view === 'locations') {
      let hits = 0;
      const lines = [];
      let totalLines = 0, start = 0;
      while (start <= raw.length) {
        const lf = raw.indexOf('\n', start);
        const end = lf < 0 ? raw.length : lf > start && raw[lf - 1] === '\r' ? lf - 1 : lf;
        totalLines++;
        if (matcher.test(raw.slice(start, end))) {
          hits++;
          if (args.view === 'locations' && lines.length < maxMatches) lines.push(totalLines);
        }
        if (lf < 0) break;
        start = lf + 1;
      }
      const summary = { id: cleanId, totalLines, hits, counts };
      if (args.view === 'locations') Object.assign(summary, { lines, truncated: hits > lines.length });
      return { found: true, mode: args.view, text: JSON.stringify(summary) };
    }
    const allLines = raw.split(/\r?\n/);
    const hitLineIndices = [];
    for (let i = 0; i < allLines.length; i++) {
      if (matcher.test(allLines[i])) hitLineIndices.push(i);
    }

    if (hitLineIndices.length === 0) {
      return {
        found: true,
        mode: 'grep',
        text: `[VCP-LOOP-PAGE-GREP] id=${cleanId} | query="${grepQuery}" | 0 处命中（总计 ${allLines.length} 行 / ${record.chars} chars）。`
      };
    }

    const shownHits = hitLineIndices.slice(0, maxMatches);
    const hitSet = new Set(shownHits);
    const ranges = [];
    for (const idx of shownHits) {
      const s = Math.max(0, idx - context);
      const e = Math.min(allLines.length - 1, idx + context);
      if (ranges.length && s <= ranges[ranges.length - 1][1] + 1) {
        ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], e);
      } else {
        ranges.push([s, e]);
      }
    }

    const out = [];
    out.push(`[VCP-LOOP-PAGE-GREP] id=${cleanId} | query="${grepQuery}" | 命中 ${hitLineIndices.length} 行（展示前 ${shownHits.length} 处，context=${context}）`);
    for (let r = 0; r < ranges.length; r++) {
      if (r > 0) out.push('---');
      const [s, e] = ranges[r];
      for (let i = s; i <= e; i++) {
        const mark = hitSet.has(i) ? '>' : ' ';
        out.push(`${mark}L${i + 1}: ${allLines[i]}`);
      }
    }
    if (hitLineIndices.length > shownHits.length) {
      out.push(`... 还有 ${hitLineIndices.length - shownHits.length} 处命中未展开；可收窄 grep 正则或调高 maxMatches。`);
    }
    return {
      found: true,
      mode: 'grep',
      text: out.join('\n')
    };
  }

  // 4. Character offset slice (crucial for minified/ultra-long-line blobs)
  const charOffset = args.charOffset ?? args.char_offset;
  const maxChars = args.maxChars ?? args.max_chars;
  if (charOffset !== undefined || maxChars !== undefined) {
    const start = Math.max(0, parseInt(charOffset, 10) || 0);
    const limit = Math.max(1, parseInt(maxChars, 10) || 12000);
    const slice = raw.slice(start, start + limit);
    const end = start + slice.length;
    return {
      found: true,
      mode: 'charOffset',
      text: `[VCP-LOOP-PAGE-READ] id=${cleanId} | chars ${start}-${end}/${record.chars}\n${slice}`
    };
  }

  // 5. Line range read (lines="215-295" / "head:50" / "tail:50" / startLine+endLine)
  const allLines = raw.split(/\r?\n/);
  const range = parseLineRange(args.lines, args.startLine ?? args.start_line, args.endLine ?? args.end_line, allLines.length);
  if (range) {
    const withNums = args.lineNumbers === undefined ? true : parseBool(args.lineNumbers);
    const sliced = allLines.slice(range.start - 1, range.end);
    const body = withNums
      ? sliced.map((l, idx) => `L${range.start + idx}: ${l}`).join('\n')
      : sliced.join('\n');
    return {
      found: true,
      mode: 'lines',
      text: `[VCP-LOOP-PAGE-READ] id=${cleanId} | lines L${range.start}-L${range.end}/${allLines.length} (${body.length} chars)\n${body}`
    };
  }

  // 6. Default when only id="page-xxx" is passed: return generous first 16K chars + clear pointer to read more or full=true
  const defaultChunk = 16000;
  if (raw.length <= defaultChunk) {
    return {
      found: true,
      mode: 'default',
      text: `[VCP-LOOP-PAGE-READ] id=${cleanId} | 完整原文 (${record.chars} chars / ${record.lines} lines)\n${raw}`
    };
  }
  return {
    found: true,
    mode: 'default',
    text: `[VCP-LOOP-PAGE-READ] id=${cleanId} | 未指定切片参数，展示前 ${defaultChunk}/${record.chars} chars（共 ${record.lines} 行；继续读可用 charOffset=${defaultChunk} / lines="M-N" / grep / full=true）：\n${raw.slice(0, defaultChunk)}`
  };
}

module.exports = {
  getPageDir,
  getDefaultTtlMs,
  isValidPageId,
  normalizePageId,
  sweepExpiredPages,
  writePage,
  loadPageRecord,
  evaluateJsonPath,
  queryPage, queryPageBatch
};

// Only explicitly named temporary pages; no history database fallback or extra state.
function queryPageBatch(ids, args, pageDir) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 8 || !ids.every(isValidPageId)) {
    throw new Error('Expected 1–8 page IDs');
  }
  const keys = ids.map(normalizePageId);
  if (new Set(keys).size !== keys.length) throw new Error('Duplicate page ID');
  if (!['locations','count','lines'].includes(args.view)) throw new Error('Batch requires view: count, locations or lines');
  // Batch queries are literal only. Each missing/expired page is distinct from zero hits.
  if (args.is_regex !== undefined && ![false,'false',0,'0'].includes(args.is_regex)) throw new Error('Batch requires literal grep');
  let multi = null;
  if (Array.isArray(args.grep)) {
    const terms = args.grep;
    if (!['lines','count'].includes(args.view) || terms.length<1 || terms.length>8 ||
        !terms.every(s=>typeof s==='string' && s.length<=1024 && s.trim() && !/[\r\n]/.test(s)) || terms.join('').length>1024)
      throw new Error('Use 1-8 single-line literals, total <=1024, with lines or count');
    multi = parseBool(args.case_sensitive ?? args.caseSensitive) ? terms : terms.map(t=>t.toLowerCase());
    if (new Set(multi).size!==terms.length) throw new Error('Duplicate grep term');
  }
  const results = keys.map(id => {
    const item = queryPage(id, { ...args, is_regex: false }, pageDir, Math.floor(24000 / keys.length), multi);
    if (!item.found) return { id, missing: true };
    if (item.mode !== args.view) throw new Error('Unexpected page mode');
    return JSON.parse(item.text);
  });
  return { complete: results.every(x => !x.missing && !x.truncated), results };
}
