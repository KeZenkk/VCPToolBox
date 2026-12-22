'use strict';

const crypto = require('crypto');
const loopPageStore = require('./loopPageStore');

const PAGE_IO_ERRORS = new Set(['EEXIST','ENOSPC','EDQUOT','EACCES','EPERM','EROFS','ENOENT','ENOTDIR','EIO','EMFILE','ENFILE']);
const DEFAULT_PAGE_THRESHOLD_CHARS = 28000;
const DEFAULT_DEDUP_MIN_CHARS = 1000;
const DEFAULT_DELTA_MIN_CHARS = 2000;
const MAX_PAGE_TABLE_CHARS = 3200;
const MAX_PREVIEW_LINE_CHARS = 220;
const MAX_TRACKED_TOOLS = 24;
const MAX_DELTA_STORED_TEXT_CHARS = 320000;
const EXPLICIT_READFILE_EXEMPT_CAP_CHARS = 64000;

function parseGuardEnabled(raw) {
  if (raw === undefined || raw === null || raw === '') return false;
  const s = String(raw).trim().toLowerCase();
  return s === 'on' || s === 'true' || s === '1' || s === 'yes';
}

function parsePositiveInt(raw, fallback, min = 1) {
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function resolveGuardConfig(overrides = {}) {
  const enabled = overrides.enabled !== undefined
    ? Boolean(overrides.enabled)
    : parseGuardEnabled(process.env.IntraTurnGuard);
  return {
    enabled,
    pageThresholdChars: parsePositiveInt(
      overrides.pageThresholdChars ?? process.env.VCP_LOOP_PAGE_THRESHOLD_CHARS,
      DEFAULT_PAGE_THRESHOLD_CHARS,
      4000
    ),
    dedupMinChars: parsePositiveInt(
      overrides.dedupMinChars ?? process.env.VCP_LOOP_DEDUP_MIN_CHARS,
      DEFAULT_DEDUP_MIN_CHARS,
      256
    ),
    deltaMinChars: parsePositiveInt(
      overrides.deltaMinChars ?? process.env.VCP_LOOP_DELTA_MIN_CHARS,
      DEFAULT_DELTA_MIN_CHARS,
      512
    ),
    ttlMs: overrides.ttlMs ?? loopPageStore.getDefaultTtlMs(),
    pageDir: overrides.pageDir ?? loopPageStore.getPageDir()
  };
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function clampLine(line, maxChars = MAX_PREVIEW_LINE_CHARS) {
  if (typeof line !== 'string') return '';
  if (line.length <= maxChars) return line;
  const headLen = Math.floor((maxChars - 42) * 0.65);
  const tailLen = Math.max(20, maxChars - 42 - headLen);
  return `${line.slice(0, headLen)} ... [该行共 ${line.length} 字] ... ${line.slice(-tailLen)}`;
}

function capPageTable(text, maxChars = MAX_PAGE_TABLE_CHARS) {
  if (text.length <= maxChars) return text;
  const marker = '\n... [页表已达 3.2KB 上限，更多细节请用 ToolCallRecordQuery 按行/正则/JSON路径读取]';
  return text.slice(0, Math.max(200, maxChars - marker.length)) + marker;
}

function formatSizeKB(chars) {
  return `${(chars / 1000).toFixed(1)}KB`;
}

function detectEmbeddedJsonSpan(text) {
  const trimmed = text.trim();
  if (text.length > 2_000_000) return null;

  // Case 1: Pure JSON
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed);
      const start = text.indexOf(trimmed[0]);
      const end = text.lastIndexOf(trimmed[trimmed.length - 1]) + 1;
      return { kind: 'json', parsed, start, end };
    } catch {
      // fall through
    }
  }

  // Case 2: Markdown fenced ```json ... ``` covering majority of payload
  const fenceRe = /```json\s*([\s\S]+?)\s*```/i;
  const fm = fenceRe.exec(text);
  if (fm && fm[1].length >= text.length * 0.5) {
    try {
      const parsed = JSON.parse(fm[1].trim());
      const start = text.indexOf(fm[1].trim(), fm.index);
      return { kind: 'log+json', parsed, start, end: start + fm[1].trim().length };
    } catch {
      // fall through
    }
  }

  // Case 3: Terminal wrapper (PowerShell / Motty) with embedded large JSON body
  const firstObj = text.indexOf('{');
  const firstArr = text.indexOf('[');
  const candidates = [firstObj, firstArr].filter(x => x >= 0 && x < 2000).sort((a, b) => a - b);
  for (const s of candidates) {
    const closeCh = text[s] === '{' ? '}' : ']';
    const e = text.lastIndexOf(closeCh);
    if (e > s && (e - s + 1) >= text.length * 0.55) {
      try {
        const parsed = JSON.parse(text.slice(s, e + 1));
        return { kind: 'log+json', parsed, start: s, end: e + 1 };
      } catch {
        // continue
      }
    }
  }

  return null;
}

function classifyContent(text, toolName = '') {
  const jsonHit = detectEmbeddedJsonSpan(text);
  if (jsonHit) {
    return {
      type: jsonHit.kind,
      subType: Array.isArray(jsonHit.parsed) ? 'array' : typeof jsonHit.parsed,
      jsonParsed: jsonHit.parsed,
      jsonSpan: { start: jsonHit.start, end: jsonHit.end }
    };
  }

  const head600 = text.slice(0, 600);
  const tLower = String(toolName || '').toLowerCase();

  // PluginSourceViewer or explicit source code file read
  if (head600.includes('# 插件源码查询结果') || head600.includes('plugin-manifest.json') || tLower.includes('pluginsourceviewer')) {
    return { type: 'code', subType: 'plugin-source' };
  }

  // Terminal / execution / command output
  if (
    head600.includes('[execution=') ||
    head600.includes('🖥️ 目标主机:') ||
    head600.includes('PowerShell 执行结果') ||
    head600.includes('终端当前可见') ||
    tLower.includes('powershell') ||
    tLower.includes('motty')
  ) {
    return { type: 'log', subType: tLower.includes('motty') ? 'ssh' : 'shell' };
  }

  // Search / grep results (file:line: hits)
  const grepMatches = text.match(/^[^\n]{2,140}:\d+:/gm);
  if (grepMatches && grepMatches.length >= 10) {
    return { type: 'markdown', subType: 'grep' };
  }

  // Multi-entry markdown / DailyNoteSearcher
  const noteMarkers = (text.match(/\[路径:/g) || []).length;
  const tagMarkers = (text.match(/^Tag:/gm) || []).length;
  const mdHeadings = (text.match(/^#{1,3}\s+\S/gm) || []).length;
  if (noteMarkers >= 2 || tagMarkers >= 2 || tLower.includes('dailynote') || mdHeadings >= 5) {
    return { type: 'markdown', subType: noteMarkers >= 2 ? 'dailynote' : 'doc' };
  }

  // Code declaration & statement density check
  const codeDecls = text.match(
    /^[ \t]*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\s+\w+|class\s+\w+|const\s+\w+\s*=\s*(?:async\s+)?(?:\(|function)|pub(?:\([^)]*\))?\s+(?:async\s+)?fn\s+\w+|fn\s+\w+|(?:pub\s+)?(?:struct|enum|trait)\s+\w+|impl(?:<[^>]+>)?\s+\w+|def\s+\w+|async\s+def\s+\w+|#include\s)/gm
  );
  const codeStmts = text.match(
    /^[ \t]*(?:'use strict';|"use strict";|import\s+.+|export\s+.+|module\.exports\b|const\s+\w+\s*=|let\s+\w+\s*=|var\s+\w+\s*=|return\s+.+;|use\s+[a-z0-9_:]+;|from\s+\S+\s+import\s+)/gm
  );
  if (
    (codeDecls && codeDecls.length >= 4) ||
    (codeDecls && codeDecls.length >= 2 && codeStmts && codeStmts.length >= 4) ||
    (codeStmts && codeStmts.length >= 12) ||
    /\.(?:js|cjs|mjs|ts|tsx|jsx|rs|py|go|java|c|cpp|h|hpp|css|html|sh|ps1|sql)['"`\s]/i.test(head600)
  ) {
    return { type: 'code', subType: 'source' };
  }

  // Generic log lines (timestamps / log levels)
  const logLines = text.match(/^(?:\[?\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}|\[?(?:ERROR|WARN|INFO|DEBUG|TRACE|FATAL)\b)/gim);
  if (logLines && logLines.length >= 8) {
    return { type: 'log', subType: 'log' };
  }

  return { type: 'text', subType: 'plain' };
}

function buildPageHeader({ pageId, typeLabel, toolName, chars, lines, isJson }) {
  const jsonHint = isJson ? ' | jsonPath="$.key[0:5]"' : '';
  return '[VCP-LOOP-PAGE] id=' + pageId + ' | type=' + typeLabel + ' | tool=' + toolName +
    ' | ' + chars + ' chars / ' + lines + ' lines\n' +
    '临时原文（可能过期或被淘汰）ToolCallRecordQuery(上述 id)：lines="1-120" | grep="关键词",context=3 | charOffset=0,maxChars=8000' + jsonHint + ' | full=true';
}

function buildCodePageTable(text, allLines, meta) {
  const out = [buildPageHeader({ ...meta, typeLabel: `code(${meta.subType || 'source'})`, isJson: false })];

  // 1. Detect multi-file sections (e.g. PluginSourceViewer `### file` / `=== file ===`)
  const sections = [];
  for (let i = 0; i < allLines.length; i++) {
    const l = allLines[i];
    if (/^(?:={3,}\s+.+\s+={3,}|#{2,3}\s+(?:文件[:：]\s*)?\S+\.\w{1,6}\b)/.test(l.trim())) {
      sections.push({ line: i + 1, title: l.trim().replace(/^#+\s*|^=+\s*|\s*=+$/g, '') });
    }
  }
  if (sections.length >= 2) {
    out.push('\n## 文件/分节边界');
    for (let i = 0; i < Math.min(sections.length, 20); i++) {
      const s = sections[i];
      const nextLine = i + 1 < sections.length ? sections[i + 1].line - 1 : allLines.length;
      out.push(`  L${s.line}-L${nextLine}  ${clampLine(s.title, 120)}`);
    }
    if (sections.length > 20) out.push(`  ... 共 ${sections.length} 个分节`);
  }

  // 2. Fast zero-dependency symbol map
  const symRe = /^[ \t]*(?:(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]{0,60})\)|(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][\w$]*)|(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]{0,50}\)\s*=>|function\b)|(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)\s*\(([^)]{0,50})\)|(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)|impl(?:<[^>]{0,40}>)?\s+([A-Za-z_][\w:<>\s]{0,45})|(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]{0,50})\)|module\.exports\s*=)/;
  const symbols = [];
  for (let i = 0; i < allLines.length; i++) {
    const line = allLines[i];
    if (line.length > 400) continue;
    const m = symRe.exec(line);
    if (m) {
      symbols.push(`  L${i + 1}  ${clampLine(line.trim(), 96)}`);
    }
  }
  if (symbols.length > 0) {
    out.push(`\n## 符号行号地图（共 ${symbols.length} 处）`);
    const maxShow = 42;
    if (symbols.length <= maxShow) {
      out.push(...symbols);
    } else {
      const step = symbols.length / maxShow;
      for (let k = 0; k < maxShow; k++) {
        out.push(symbols[Math.min(symbols.length - 1, Math.floor(k * step))]);
      }
      out.push(`  ... （已均布采样 ${maxShow}/${symbols.length} 处，精确查找请 grep）`);
    }
  }

  // 3. Head & tail anchors
  out.push('\n## 头部锚点 (L1-L12)');
  for (let i = 0; i < Math.min(12, allLines.length); i++) {
    out.push(`  L${i + 1}: ${clampLine(allLines[i], 140)}`);
  }
  if (allLines.length > 24) {
    const tailStart = Math.max(12, allLines.length - 10);
    out.push(`\n## 尾部出口 (L${tailStart + 1}-L${allLines.length})`);
    for (let i = tailStart; i < allLines.length; i++) {
      out.push(`  L${i + 1}: ${clampLine(allLines[i], 140)}`);
    }
  }

  return capPageTable(out.join('\n'));
}

function buildLogPageTable(text, allLines, meta) {
  const out = [buildPageHeader({ ...meta, typeLabel: `log(${meta.subType || 'shell'})`, isJson: false })];

  // 1. Execution status header (first 10 lines)
  out.push('\n## 1. 执行状态头 (L1-L10)');
  const headCount = Math.min(10, allLines.length);
  for (let i = 0; i < headCount; i++) {
    out.push(`  L${i + 1}: ${clampLine(allLines[i], 180)}`);
  }

  // 2. Diagnostic error/warn index with dedup folding
  const errRe = /\b(?:error|exception|failed|failure|panic|traceback|fatal|denied|enoent|econnrefused|etimedout|timeout|unhandled|segfault|exit code [1-9])\b|error\[\w+\]|退出码:\s*[1-9]/i;
  const warnRe = /\b(?:warn|warning|deprecated)\b/i;

  const diagHits = [];
  const normCounts = new Map();
  let totalErrors = 0;
  let totalWarns = 0;

  for (let i = 0; i < allLines.length; i++) {
    const line = allLines[i];
    const isErr = errRe.test(line);
    const isWarn = !isErr && warnRe.test(line);
    if (!isErr && !isWarn) continue;
    if (isErr) totalErrors++;
    else totalWarns++;

    const sig = line.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 80);
    const prev = normCounts.get(sig);
    if (prev) {
      prev.count++;
      prev.lastLine = i + 1;
    } else {
      const entry = { line: i + 1, lastLine: i + 1, level: isErr ? 'ERR ' : 'WARN', text: clampLine(line.trim(), 145), count: 1 };
      normCounts.set(sig, entry);
      diagHits.push(entry);
    }
  }

  if (diagHits.length > 0) {
    // Prioritize errors before warnings
    const errs = diagHits.filter(d => d.level === 'ERR ');
    const warns = diagHits.filter(d => d.level === 'WARN');
    const ordered = [...errs, ...warns];
    out.push(`\n## 2. 诊断异常索引（错误 ${totalErrors} 行 / 警告 ${totalWarns} 行，去重后 ${ordered.length} 类）`);
    const shown = ordered.length <= 12 ? ordered : [...ordered.slice(0, 8), ...ordered.slice(-4)];
    for (const d of shown) {
      const mult = d.count > 1 ? ` (×${d.count}, 末次 L${d.lastLine})` : '';
      out.push(`  L${d.line} [${d.level.trim()}] ${d.text}${mult}`);
    }
  } else {
    out.push('\n## 2. 诊断异常索引\n  全文未检出明显 Error/Exception/Failed/Panic 关键字。');
  }

  // 3. Tail conclusion window (up to 28 lines, strictly budgeted <= 1150 chars)
  const tailLines = [];
  let tailBudget = 1150;
  for (let i = allLines.length - 1; i >= Math.max(headCount, allLines.length - 28); i--) {
    const formatted = `  L${i + 1}: ${clampLine(allLines[i], 190)}`;
    if (tailBudget - formatted.length - 1 < 0 && tailLines.length >= 4) break;
    tailLines.push(formatted);
    tailBudget -= (formatted.length + 1);
  }
  tailLines.reverse();
  if (tailLines.length > 0) {
    out.push(`\n## 3. 尾屏结论区（末 ${tailLines.length} 行）`);
    out.push(...tailLines);
  }

  return capPageTable(out.join('\n'));
}

function estimateJsonSize(val, depth = 0) {
  if (val === null || val === undefined) return 4;
  if (typeof val === 'string') return val.length + 2;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val).length;
  if (depth >= 2) {
    try { return JSON.stringify(val).length; } catch { return 0; }
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return 2;
    if (val.length <= 20) {
      return val.reduce((acc, v) => acc + estimateJsonSize(v, depth + 1) + 1, 2);
    }
    const sampleAvg = (estimateJsonSize(val[0], depth + 1) + estimateJsonSize(val[Math.floor(val.length / 2)], depth + 1) + estimateJsonSize(val[val.length - 1], depth + 1)) / 3;
    return Math.round(sampleAvg * val.length);
  }
  if (typeof val === 'object') {
    let sum = 2;
    for (const [k, v] of Object.entries(val)) {
      sum += k.length + 4 + estimateJsonSize(v, depth + 1);
    }
    return sum;
  }
  return 0;
}

function describeItemSchema(item) {
  if (item === null) return 'null';
  if (Array.isArray(item)) return `Array[${item.length}]`;
  if (typeof item !== 'object') return typeof item;
  const entries = Object.entries(item).slice(0, 10).map(([k, v]) => {
    const t = v === null ? 'null' : (Array.isArray(v) ? `arr[${v.length}]` : typeof v);
    return `${k}:${t}`;
  });
  const suffix = Object.keys(item).length > 10 ? ', ...' : '';
  return `{ ${entries.join(', ')}${suffix} }`;
}

function renderJsonSkeleton(val, pathPrefix, totalChars, depth, linesOut, maxLines) {
  if (linesOut.length >= maxLines) return;
  const indent = '  '.repeat(depth + 1);

  if (val === null || typeof val !== 'object') {
    if (typeof val === 'string' && val.length > 100) {
      const pct = totalChars > 0 ? ` · 占 ${((val.length * 100) / totalChars).toFixed(1)}%` : '';
      linesOut.push(`${indent}${pathPrefix}: String (${val.length.toLocaleString('en-US')} chars${pct}) 预览: ${JSON.stringify(val.slice(0, 95) + '...')}`);
    } else {
      linesOut.push(`${indent}${pathPrefix}: ${JSON.stringify(val)}`);
    }
    return;
  }

  if (Array.isArray(val)) {
    const approx = estimateJsonSize(val, depth);
    const pct = totalChars > 0 && approx > totalChars * 0.08 ? ` (~${formatSizeKB(approx)}, ${Math.min(100, Math.round(approx * 100 / totalChars))}%)` : '';
    linesOut.push(`${indent}${pathPrefix}: Array[${val.length}]${pct}`);
    if (val.length > 0 && linesOut.length < maxLines) {
      linesOut.push(`${indent}  元素 Schema: ${clampLine(describeItemSchema(val[0]), 150)}`);
      const firstStr = clampLine(JSON.stringify(val[0]), 155);
      linesOut.push(`${indent}  sample[0]: ${firstStr}`);
      if (val.length > 1 && linesOut.length < maxLines) {
        const lastStr = clampLine(JSON.stringify(val[val.length - 1]), 155);
        linesOut.push(`${indent}  sample[${val.length - 1}]: ${lastStr}`);
      }
    }
    return;
  }

  const keys = Object.keys(val);
  linesOut.push(`${indent}${pathPrefix}: Object (${keys.length} keys)`);
  if (depth >= 2) {
    linesOut.push(`${indent}  keys: ${clampLine(keys.slice(0, 20).join(', ') + (keys.length > 20 ? `, ...(+${keys.length - 20})` : ''), 160)}`);
    return;
  }

  const maxKeys = depth === 0 ? 22 : 10;
  for (let i = 0; i < Math.min(keys.length, maxKeys); i++) {
    if (linesOut.length >= maxLines) break;
    const k = keys[i];
    const childPath = /^[A-Za-z_$][\w$]*$/.test(k) ? `${pathPrefix}.${k}` : `${pathPrefix}[${JSON.stringify(k)}]`;
    renderJsonSkeleton(val[k], childPath, totalChars, depth + 1, linesOut, maxLines);
  }
  if (keys.length > maxKeys) {
    linesOut.push(`${indent}  ... 其余 ${keys.length - maxKeys} 个键未展开`);
  }
}

function buildJsonPageTable(text, allLines, meta) {
  const out = [buildPageHeader({ ...meta, typeLabel: meta.type, isJson: true })];

  // If terminal output wrapping JSON, preserve outer status header lines
  if (meta.type === 'log+json' && meta.jsonSpan && meta.jsonSpan.start > 0) {
    const prefixLines = text.slice(0, meta.jsonSpan.start).split(/\r?\n/).filter(l => l.trim().length > 0).slice(0, 6);
    if (prefixLines.length > 0) {
      out.push('\n## 外壳执行头');
      for (const l of prefixLines) out.push(`  ${clampLine(l, 180)}`);
    }
  }

  out.push('\n## JSON 结构骨架与体积热力图');
  const skel = [];
  renderJsonSkeleton(meta.jsonParsed, '$', meta.chars, 0, skel, 44);
  out.push(...skel);

  return capPageTable(out.join('\n'));
}

function buildMarkdownPageTable(text, allLines, meta) {
  const out = [buildPageHeader({ ...meta, typeLabel: `search/${meta.subType || 'markdown'}`, isJson: false })];

  if (meta.subType === 'grep') {
    const byFile = new Map();
    const firstHits = [];
    for (let i = 0; i < allLines.length; i++) {
      const m = /^([^\n:]{1,140}):(\d+):(.*)$/.exec(allLines[i]);
      if (m) {
        const f = m[1].trim();
        let rec = byFile.get(f);
        if (!rec) {
          rec = { count: 0, first: i + 1, last: i + 1 };
          byFile.set(f, rec);
        }
        rec.count++;
        rec.last = i + 1;
        if (firstHits.length < 12) firstHits.push(`  L${i + 1}: ${clampLine(allLines[i], 150)}`);
      }
    }
    out.push(`\n## 按文件聚合命中目录（共 ${byFile.size} 个文件）`);
    let shown = 0;
    for (const [f, rec] of byFile.entries()) {
      if (shown++ >= 28) {
        out.push(`  ... 其余 ${byFile.size - 28} 个文件请 grep 查询`);
        break;
      }
      out.push(`  [L${rec.first}-L${rec.last} | ${rec.count} hits] ${clampLine(f, 110)}`);
    }
    if (firstHits.length > 0) {
      out.push('\n## 首批命中样本');
      out.push(...firstHits);
    }
    return capPageTable(out.join('\n'));
  }

  // Headings / DailyNote entries TOC
  const entries = [];
  for (let i = 0; i < allLines.length; i++) {
    const l = allLines[i].trim();
    if (/^(?:#{1,3}\s+\S|[-*]\s+\[\d{4}-\d{2}-\d{2}\]|【.+】|\d+\.\s+\[)/.test(l)) {
      entries.push({ line: i + 1, title: clampLine(l, 110) });
    }
  }

  if (entries.length > 0) {
    out.push(`\n## 条目/章节目录（共 ${entries.length} 项，附精确行号与体积）`);
    for (let i = 0; i < Math.min(entries.length, 34); i++) {
      const cur = entries[i];
      const endLine = i + 1 < entries.length ? entries[i + 1].line - 1 : allLines.length;
      const secChars = allLines.slice(cur.line - 1, endLine).join('\n').length;
      out.push(`  ${i + 1}. [L${cur.line}-L${endLine} | ${formatSizeKB(secChars)}] ${cur.title}`);
    }
    if (entries.length > 34) out.push(`  ... 共 ${entries.length} 项，请用 grep 精准定位`);
  }

  out.push('\n## 首段预览 (L1-L14)');
  for (let i = 0; i < Math.min(14, allLines.length); i++) {
    out.push(`  L${i + 1}: ${clampLine(allLines[i], 150)}`);
  }

  return capPageTable(out.join('\n'));
}

function buildGenericPageTable(text, allLines, meta) {
  const out = [buildPageHeader({ ...meta, typeLabel: 'text', isJson: false })];
  out.push('\n## 头部预览 (L1-L16)');
  for (let i = 0; i < Math.min(16, allLines.length); i++) {
    out.push(`  L${i + 1}: ${clampLine(allLines[i], 170)}`);
  }
  if (allLines.length > 32) {
    const tailStart = allLines.length - 14;
    out.push(`\n## 尾部预览 (L${tailStart + 1}-L${allLines.length})`);
    for (let i = tailStart; i < allLines.length; i++) {
      out.push(`  L${i + 1}: ${clampLine(allLines[i], 170)}`);
    }
  }
  return capPageTable(out.join('\n'));
}

function buildStructureAwarePageTable(text, toolName, config) {
  const { pageId, sha256, pageTable, contentType } = makePageTable(text, toolName, config);
  return { pageId, sha256, pageTable, contentType };
}

function makePageTable(text, toolName, config, knownHash, knownLines, budgetOnly = false) {
  const classification = classifyContent(text, toolName);
  const sha = knownHash || sha256Hex(text);
  const written = loopPageStore.writePage({
    budgetOnly,
    raw: text,
    toolName,
    contentType: classification.type,
    sha256: sha,
    ttlMs: config.ttlMs,
    pageDir: config.pageDir,
    jsonSpan: classification.jsonSpan || null
  });

  if (budgetOnly && !written) return null;
  const allLines = knownLines || text.split(/\r?\n/);
  const meta = {
    pageId: written.id,
    toolName,
    chars: written.chars,
    lines: written.lines,
    type: classification.type,
    subType: classification.subType,
    jsonParsed: classification.jsonParsed,
    jsonSpan: classification.jsonSpan
  };

  let pageTable;
  if (classification.type === 'json' || classification.type === 'log+json') {
    pageTable = buildJsonPageTable(text, allLines, meta);
  } else if (classification.type === 'log') {
    pageTable = buildLogPageTable(text, allLines, meta);
  } else if (classification.type === 'code') {
    pageTable = buildCodePageTable(text, allLines, meta);
  } else if (classification.type === 'markdown') {
    pageTable = buildMarkdownPageTable(text, allLines, meta);
  } else {
    pageTable = buildGenericPageTable(text, allLines, meta);
  }

  return { pageId: written.id, sha256: sha, pageTable, contentType: classification.type, allLines };
}

/**
 * Detect lossless line-overlap delta for rolling logs / terminal screen snapshots (e.g. QueryVisible).
 * Returns null if overlap is not strong enough or lossless guarantee cannot be verified.
 */
function computeLineOverlapDelta(prevLines, curLines, curTextLen) {
  if (!Array.isArray(prevLines) || prevLines.length < 6 || curLines.length < 6) return null;

  // Strategy A: Leading common prefix (optionally skipping volatile 0..2 header lines)
  let best = null;
  for (const skip of [0, 1, 2]) {
    if (prevLines.length <= skip + 4 || curLines.length <= skip + 4) continue;
    let matchCount = 0;
    const maxLen = Math.min(prevLines.length - skip, curLines.length - skip);
    while (matchCount < maxLen && prevLines[skip + matchCount] === curLines[skip + matchCount]) {
      matchCount++;
    }
    if (matchCount >= 5 && matchCount >= curLines.length * 0.65) {
      const addedLines = curLines.slice(skip + matchCount);
      const headerLines = skip > 0 ? curLines.slice(0, skip) : [];
      best = {
        matchedLines: matchCount,
        headerLines,
        addedLines,
        kind: 'prefix-lines'
      };
      break;
    }
  }

  // Strategy B: Rolling window suffix-of-prev == prefix-of-cur (handles xterm scrollback eviction!)
  if (!best) {
    // Pick a 3-line anchor near the tail of prevLines (skipping trailing blank lines)
    let endIdx = prevLines.length - 1;
    while (endIdx >= 4 && !prevLines[endIdx].trim()) endIdx--;
    if (endIdx >= 3) {
      const a0 = prevLines[endIdx - 2];
      const a1 = prevLines[endIdx - 1];
      const a2 = prevLines[endIdx];
      // Find matching 3-line anchor inside curLines (search from end backwards for maximal overlap)
      let hit = -1;
      for (let j = curLines.length - 1; j >= 2; j--) {
        if (curLines[j] === a2 && curLines[j - 1] === a1 && curLines[j - 2] === a0) {
          hit = j;
          break;
        }
      }
      if (hit >= 4) {
        // Verify contiguous backwards match to confirm genuine scrollback overlap
        let k = 0;
        while (endIdx - k >= 0 && hit - k >= 0 && prevLines[endIdx - k] === curLines[hit - k]) {
          k++;
        }
        const curStartOfMatch = hit - k + 1;
        // Accept only if match covers nearly everything up to `hit` (at most 3 volatile header lines before match)
        if (k >= 5 && curStartOfMatch <= 3 && k >= curLines.length * 0.65) {
          best = {
            matchedLines: k,
            headerLines: curStartOfMatch > 0 ? curLines.slice(0, curStartOfMatch) : [],
            addedLines: curLines.slice(hit + 1),
            kind: 'rolling-lines'
          };
        }
      }
    }
  }

  if (!best) return null;

  const addedText = best.addedLines.join('\n');
  const headerText = best.headerLines.join('\n');
  const emittedLen = addedText.length + headerText.length;
  const omittedChars = curTextLen - emittedLen;

  // Require meaningful savings (>= 1500 chars omitted AND at least 50% reduction)
  if (omittedChars < 1500 || emittedLen > curTextLen * 0.5) return null;

  return {
    matchedLines: best.matchedLines,
    headerLinesCount: best.headerLines.length,
    totalLines: curLines.length,
    omittedChars,
    headerText,
    addedText
  };
}

function isSelfManagedPagingExempt(toolName, call, textLen) {
  const nameLower = String(toolName || '').toLowerCase();
  if (nameLower === 'toolcallrecordquery') return true;
  if (nameLower === 'projectforge') {
    const cmd = String(call?.args?.command || '').trim().toLowerCase();
    if (cmd === 'query') return true;
  }
  if (nameLower === 'fileoperator' || nameLower === 'serverfileoperator') {
    const cmd = String(call?.args?.command || '').trim().toLowerCase();
    const args = call?.args || {};
    const hasExplicitRange = Boolean(
      (args.lines !== undefined && args.lines !== null && String(args.lines).trim() !== '') ||
      args.startLine !== undefined || args.endLine !== undefined ||
      args.start_line !== undefined || args.end_line !== undefined
    );
    if (cmd === 'readfile' && hasExplicitRange && textLen <= EXPLICIT_READFILE_EXEMPT_CAP_CHARS) {
      return true;
    }
  }
  return false;
}

// Ignore only success metadata produced by the terminal bridges.
function hasTerminalDiagnostic(text) {
  const body = text.replace(/^\[execution=completed; output=complete; errors=0; terminatingError=false; nativeExit=(?:0|n\/a); durationMs=\d+\]\r?$/m, '')
    .replace(/^🔢 退出码: 0\r?$/m, '');
  return /errors?|\berr\b|exception|failed|failure|panic|traceback|fatal|denied|warn|timeout|rejected|stderr|truncated|exit(?: code)?[:= ]+[-]?[1-9]|nativeExit=|execution=|标准错误|截断|错误|异常|失败|拒绝|警告|超时|退出码|审核留言/i.test(body);
}

function createIntraTurnGuard(overrides = {}) {
  const config = resolveGuardConfig(overrides);
  const seenByHash = new Map();
  const lastByTool = new Map();
  let deliveredChars = 0;
  // Only compact an intact native pair at final projection. Canonical loop messages
  // remain self-contained, so compaction, retries and budget enforcement can fall back.
  let wraps;
  function projectVisible(body) {
    if (!wraps || !Array.isArray(body?.messages)) return body;
    const m = body.messages;
    let out;
    for (let i = 3; i < m.length; i++) {
      const dst = m[i];
      if (dst?.role !== 'tool') continue;
      const w = wraps.get(dst.tool_call_id);
      if (!w || dst.content?.length !== w.size || typeof dst.content !== 'string') continue;
      const src = m[i - 2];
      if (src?.role !== 'tool' || src.tool_call_id !== w.id || typeof src.content !== 'string'
          || src.content.length !== w.len || (out && out[i - 2] !== src)) continue;
      const paired = (msg, id) => msg?.role === 'assistant' && msg.tool_calls?.length === 1 && msg.tool_calls[0]?.id === id;
      if (!paired(m[i - 3], w.id) || !paired(m[i - 1], dst.tool_call_id)) continue;
      if (!src.content.isWellFormed() || !dst.content.isWellFormed()) continue;
      if (sha256Hex(src.content) !== w.hash || sha256Hex(dst.content) !== w.target) continue;
      out ??= m.slice();
      out[i] = { ...dst, content: w.delta };
    }
    return out ? { ...body, messages: out } : body;
  }
  const stats = {
    enabled: config.enabled,
    dedupHits: 0,
    deltaHits: 0,
    pageHits: 0,
    savedChars: 0
  };

  function rememberToolText(toolKey, { hop, text, linesArr, pageId, nativeId, hash }) {
    if (text.length > MAX_DELTA_STORED_TEXT_CHARS) return;
    if (!lastByTool.has(toolKey) && lastByTool.size >= MAX_TRACKED_TOOLS) {
      const oldestKey = lastByTool.keys().next().value;
      lastByTool.delete(oldestKey);
    }
    lastByTool.set(toolKey, {
      hop,
      text,
      nativeId, hash,
      linesArr: linesArr || text.split(/\r?\n/),
      chars: text.length,
      pageId: pageId || null
    });
  }

  function processTextPart(text, { toolName, call, hop, nativeId }) {
    if (!config.enabled || typeof text !== 'string' || text.length === 0) {
      return text;
    }

    const nameLower = String(toolName || '').toLowerCase();
    // 1. Absolute bypass: ToolCallRecordQuery itself OR explicit delivery="full"
    if (isSelfManagedPagingExempt(toolName, call, text.length)) return text;
    if (call?.markHistory || (call && String(call.delivery || '').trim().toLowerCase() === 'full')) return text;

    const chars = text.length;
    const hash = chars >= config.dedupMinChars ? sha256Hex(text) : null;
    const toolKey = nameLower || 'unknown';

    let linesArr = null;
    // 2. Layer 1: Exact CAS Deduplication (0 bits lost!)
    if (call?.delivery === 'budget' && chars <= config.pageThresholdChars && /^(?:server)?powershellexecutor$|^mottycontroller$/.test(nameLower) && hasTerminalDiagnostic(text)) return text;
    if (hash && seenByHash.has(hash)) {
      const prev = seenByHash.get(hash);
      // A hash is not a lease: a prior page may have expired or been evicted.
      // A budget overview did not deliver the original. Never inherit its opt-in on a later call.
      if (prev.pageId && chars <= config.pageThresholdChars && call?.delivery !== 'budget') {
        seenByHash.set(hash, { hop, toolName, chars, pageId: null });
        if (chars >= config.deltaMinChars) rememberToolText(toolKey, { hop, text, nativeId, hash });
        return text;
      }
      const record = prev.pageId ? loopPageStore.loadPageRecord(prev.pageId, config.pageDir) : null;
      if (!prev.pageId || (record && record.id === prev.pageId && record.sha256 === hash && record.raw === text)) {
        const source = prev.pageId ? '原文 ToolCallRecordQuery(id="' + prev.pageId + '")' : '复用该跳内容';
        const out = '[VCP-LOOP-DEDUP] ' + toolName + ' 同本轮 #' + prev.hop + '（' + chars + ' chars, sha256=' + hash.slice(0, 10) + '）；' + source + '。';
        stats.dedupHits++;
        stats.savedChars += Math.max(0, chars - out.length);
        return out;
      }
      seenByHash.delete(hash);
      if (chars > config.pageThresholdChars) return pageCurrent();
      // Expired optional pages re-enter normal bounded admission, including disk failure fallback.
    }

    // Page the complete current snapshot only once, never a second copy of its suffix.
    function pageCurrent(note = '', budgetOnly = false) {
      const built = makePageTable(text, toolName, config, hash, linesArr, budgetOnly);
      if (budgetOnly && !built) return text;
      if (hash) seenByHash.set(hash, { hop, toolName, chars, pageId: built.pageId });
      rememberToolText(toolKey, { hop, text, linesArr: built.allLines, pageId: built.pageId });
      const out = note ? capPageTable(built.pageTable.replace('\n', () => '\n' + note + '\n')) : built.pageTable;
      stats.pageHits++;
      stats.savedChars += Math.max(0, chars - out.length);
      return out;
    }

    function rememberDelta(linesArr) {
      let pageId = null;
      if (chars > config.pageThresholdChars) {
        const classification = classifyContent(text, toolName);
        pageId = loopPageStore.writePage({raw: text, toolName, contentType: classification.type,
          jsonSpan: classification.jsonSpan || null, sha256: hash, ttlMs: config.ttlMs, pageDir: config.pageDir}).id;
      }
      if (hash) seenByHash.set(hash, { hop, toolName, chars, pageId });
      rememberToolText(toolKey, { hop, text, linesArr, pageId });
      return pageId;
    }

    // 3. Layer 2: Lossless Prefix / Rolling-Line-Overlap Delta (0 bits lost!)
    // A small new snapshot cannot point to a paged base with only a delta and no retrieval ID.
    if (chars >= config.deltaMinChars && lastByTool.has(toolKey)
        && !(chars <= config.pageThresholdChars && lastByTool.get(toolKey).pageId)) {
      const prev = lastByTool.get(toolKey);

      // 3a. Strict prefix growth
      if (chars > prev.chars && text.startsWith(prev.text)) {
        const delta = text.slice(prev.chars);
        if (delta.length <= chars * 0.55) {
          if (delta.length > config.pageThresholdChars && !isSelfManagedPagingExempt(toolName, call, delta.length)) {
            return pageCurrent('相对 #' + prev.hop + ' 追加；新增区起点 charOffset=' + prev.chars + '，共 ' + delta.length + ' chars');
          }
          const snapshotPageId = rememberDelta();
          const snapNote = snapshotPageId ? '；完整快照 ToolCallRecordQuery(id="' + snapshotPageId + '")' : '';
          const out = '[VCP-LOOP-DELTA] ' + toolName + ' 相对 #' + prev.hop + ' 前缀 ' + prev.chars + ' chars 不变，追加 ' + delta.length + ' chars' + snapNote + '：\n' + delta;
          stats.deltaHits++;
          stats.savedChars += Math.max(0, chars - out.length);
          return out;
        }
      }

      // Bound the per-turn metadata and the inline delta. Never chain projections.
      if (nativeId && prev.nativeId && nativeId !== prev.nativeId && hash && prev.hash
          && prev.hop + 1 === hop && prev.chars >= 2000 && chars > prev.chars
          && chars <= config.pageThresholdChars && chars - prev.chars <= 1024
          && !wraps?.has(nativeId) && (wraps?.size || 0) < 16 && /^(?:server)?powershellexecutor$|^mottycontroller$/.test(nameLower)) {
        const offset = text.indexOf(prev.text);
        if (offset > 0) {
          const left = text.slice(0, offset), right = text.slice(offset + prev.chars);
          const aligned = left.endsWith('\n') && right.startsWith('\n') && !prev.text.includes('\r')
            && left.split('\n', 5).length <= 4 && prev.linesArr.length >= 6;
          if (hasTerminalDiagnostic(text)) return text;
          if (!aligned && text.isWellFormed() && prev.text.isWellFormed()) {
            const delta = '[VCP-LOOP-DELTA] ' + toolName + ' #' + prev.hop + ' 完整原文不变，另加 JSON [前,后]：' + JSON.stringify([left,right]);
            if (delta.length < prev.chars / 2 && delta.length <= 1400) {
              wraps ??= new Map();
              wraps.set(nativeId, { id: prev.nativeId, hash: prev.hash, len: prev.chars, size: chars, target: hash, delta });
              lastByTool.delete(toolKey);
              return text;
            }
          }
        }
      }

      // 3b. Rolling line overlap (xterm scrollback / growing logs)
      linesArr = text.split(/\r?\n/);
      const overlap = computeLineOverlapDelta(prev.linesArr, linesArr, chars);
      if (overlap) {
        const headerPart = overlap.headerText ? overlap.headerText + '\n' : '';
        const addedPart = overlap.addedText || '(无新增内容)';
        const size = headerPart.length + addedPart.length;
        // Only roll ordinary terminal output into the page index. Keep diagnostic
        // and non-terminal deltas on the original inline path, even if large.
        if (size > config.pageThresholdChars && /^(?:server)?powershellexecutor$|^mottycontroller$/.test(nameLower)
            && !/\b(?:err(?:or)?|exception|failed|failure|panic|traceback|fatal|denied|warn(?:ing)?|timeout|rejected|exit(?: code)?[:= ]+[-]?[1-9])\b|错误|异常|失败|拒绝|警告|超时|退出码[:： ]+[-]?[1-9]/i.test(headerPart + addedPart)) {
          const start = overlap.headerLinesCount + overlap.matchedLines + 1;
          if (start <= overlap.totalLines) {
            return pageCurrent('相对 #' + prev.hop + ' 重叠 ' + overlap.matchedLines + '/' + overlap.totalLines + ' 行；末尾新增区从第 ' + start + ' 行开始');
          }
        }
        const snapshotPageId = rememberDelta(linesArr);
        const snapNote = snapshotPageId ? '；完整快照 ToolCallRecordQuery(id="' + snapshotPageId + '")' : '';
        const out = '[VCP-LOOP-DELTA] ' + toolName + ' 相对 #' + prev.hop + ' 重叠 ' + overlap.matchedLines + '/' + overlap.totalLines + ' 行，以下为头部及新增行' + snapNote + '：\n' + headerPart + addedPart;
        stats.deltaHits++;
        stats.savedChars += Math.max(0, chars - out.length);
        return out;
      }
    }

    // 4. Layer 3: Structure-Aware Virtual Memory Page Table (>28KB default, non-exempt)
    if (chars > config.pageThresholdChars && !isSelfManagedPagingExempt(toolName, call, chars)) {
      return pageCurrent();
    }

    // Explicit opt-in only. This never rewrites a previously emitted result.
    if (call?.delivery === 'budget' && deliveredChars + chars > config.pageThresholdChars
        && chars > MAX_PAGE_TABLE_CHARS * 2 && chars <= config.pageThresholdChars && (stats.budgetPages || 0) < 8
        && /^(?:server)?powershellexecutor$|^mottycontroller$/.test(nameLower)) {
      try {
        const page = pageCurrent('', true);
        if (page === text) return text;
        stats.budgetPages = (stats.budgetPages || 0) + 1;
        return page;
      } catch (error) {
        // Optional pagination alone must not turn a previously successful inline response into a failure.
        if (!PAGE_IO_ERRORS.has(error?.code)) throw error;
        stats.budgetWriteFallbacks = (stats.budgetWriteFallbacks || 0) + 1;
        return text;
      }
    }

    // 5. Normal inline pass-through (95.7% of all tool calls!) — still record for future dedup/delta
    if (hash) seenByHash.set(hash, { hop, toolName, chars, pageId: null });
    if (chars >= config.deltaMinChars) {
      rememberToolText(toolKey, { hop, text, linesArr, pageId: null, nativeId, hash });
    }
    return text;
  }

  function guardGroups(modelResultGroups, { calls = [], hop = 1 } = {}) {
    if (!config.enabled || !Array.isArray(modelResultGroups) || modelResultGroups.length === 0) {
      return modelResultGroups;
    }

    const callById = new Map();
    for (const c of calls) {
      if (!c) continue;
      for (const sym of Object.getOwnPropertySymbols(c)) {
        if (typeof c[sym] === 'string') callById.set(c[sym], c);
      }
    }

    return modelResultGroups.map((group, idx) => {
      if (!group || !Array.isArray(group.parts) || group.parts.length === 0) return group;
      const matchedCall = (group.callId && callById.get(group.callId))
        || (idx < calls.length && calls[idx]?.name === group.name ? calls[idx] : null);
      const toolName = group.name || matchedCall?.name || 'unknown';

      let changed = false;
      const nextParts = group.parts.map(part => {
        if (!part || part.type !== 'text' || typeof part.text !== 'string') return part;
        const eligible = group.budgetEligible === true && group.parts.length === 1
          && matchedCall?.name === toolName && !matchedCall.archery
          && (!group.callId || callById.get(group.callId) === matchedCall);
        const call = matchedCall?.delivery === 'budget' && !eligible ? undefined : matchedCall;
        const nativeId = eligible && calls.length === 1 && modelResultGroups.length === 1
          && typeof group.callId === 'string' && group.callId.length <= 256
          && group.callId ? group.callId : undefined;
        if (matchedCall?.markHistory || matchedCall?.delivery === 'full') return part;
        let nextText;
        try {
          nextText = group.budgetEligible === false && part.text.length <= config.pageThresholdChars
          && /^(?:server)?powershellexecutor$|^mottycontroller$/.test(String(toolName).toLowerCase())
          ? part.text : processTextPart(part.text, { toolName, call, hop, nativeId });
        } catch (err) {
          // A page that could not be persisted is not a usable reference.
          if (!PAGE_IO_ERRORS.has(err?.code)) throw err;
          console.warn('[IntraTurnGuard] storage unavailable; preserving input:', err.code);
          nextText = part.text;
        }
        deliveredChars += nextText.length;
        if (nextText !== part.text) {
          changed = true;
          return { ...part, text: nextText };
        }
        return part;
      });

      return changed ? { ...group, parts: nextParts } : group;
    });
  }

  return {
    config,
    stats,
    guardGroups,
    projectVisible,
    processTextPart
  };
}

module.exports = {
  createIntraTurnGuard,
  resolveGuardConfig,
  classifyContent,
  buildStructureAwarePageTable,
  computeLineOverlapDelta
};
