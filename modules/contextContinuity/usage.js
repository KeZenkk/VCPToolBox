'use strict';

/**
 * Context Continuity Engine (CCE) — P0 用量规范化与对账模块
 *
 * 只读旁路解析，不修改现有预算器、压缩器或前端面板口径。
 * 严格区分：明确 0 / 字段缺失 (missing) / 同义冲突 (ambiguous) / 非法值 (invalid)。
 */

const SAFE_DECIMAL_INT_RE = /^[0-9]+$/;

const VALID_SOURCES = new Set(['chat', 'responses', 'anthropic', 'gemini', 'unknown']);

/**
 * 严格解析非负安全整数：在类型转换前排除 null、undefined、布尔、空白、负数、小数与非法字符串。
 * @param {unknown} value
 * @returns {{ state: 'ok', value: number } | { state: 'missing' } | { state: 'invalid' }}
 */
function parseStrictNonNegInt(value) {
  if (value === undefined || value === null) {
    return { state: 'missing' };
  }
  if (typeof value === 'boolean' || typeof value === 'symbol' || typeof value === 'object') {
    return { state: 'invalid' };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isSafeInteger(value) || value < 0) {
      return { state: 'invalid' };
    }
    // 归一化 -0 -> 0
    return { state: 'ok', value: value === 0 ? 0 : value };
  }
  if (typeof value === 'string') {
    // 严禁空白、前导/尾随空格、负号、小数点或科学计数法
    if (value.length === 0 || !SAFE_DECIMAL_INT_RE.test(value)) {
      return { state: 'invalid' };
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return { state: 'invalid' };
    }
    return { state: 'ok', value: parsed === 0 ? 0 : parsed };
  }
  return { state: 'invalid' };
}

function emptyUsage(source = 'unknown', status = 'missing') {
  return {
    inputTotal: null,
    cacheRead: null,
    cacheWrite: null,
    output: null,
    status,
    source: VALID_SOURCES.has(source) ? source : 'unknown',
  };
}

function detectSource(raw, hintSource) {
  if (hintSource && VALID_SOURCES.has(hintSource)) {
    return hintSource;
  }
  if (!raw || typeof raw !== 'object') {
    return 'unknown';
  }
  if (raw.usageMetadata && typeof raw.usageMetadata === 'object') {
    return 'gemini';
  }
  if (
    Object.prototype.hasOwnProperty.call(raw, 'promptTokenCount') ||
    Object.prototype.hasOwnProperty.call(raw, 'cachedContentTokenCount')
  ) {
    return 'gemini';
  }
  const hasChatPrompt = Object.prototype.hasOwnProperty.call(raw, 'prompt_tokens');
  const hasInputTokens = Object.prototype.hasOwnProperty.call(raw, 'input_tokens');
  const hasAnthropicCache =
    Object.prototype.hasOwnProperty.call(raw, 'cache_read_input_tokens') ||
    Object.prototype.hasOwnProperty.call(raw, 'cache_creation_input_tokens');
  const hasResponsesDetails =
    raw.input_tokens_details && typeof raw.input_tokens_details === 'object';

  if (hasChatPrompt) return 'chat';
  if (hasAnthropicCache && !hasResponsesDetails) return 'anthropic';
  if (hasInputTokens && hasResponsesDetails) return 'responses';
  if (hasInputTokens && !hasAnthropicCache) return 'responses';
  if (hasInputTokens && hasAnthropicCache) return 'anthropic';
  return 'unknown';
}

/**
 * 合并多个同义字段结果。
 * @param {Array<{ state: 'ok'|'missing'|'invalid', value?: number }>} candidates
 * @returns {{ state: 'ok', value: number } | { state: 'missing' } | { state: 'invalid' } | { state: 'ambiguous' }}
 */
function resolveSynonyms(candidates) {
  let seenOk = null;
  let sawInvalid = false;
  for (const c of candidates) {
    if (c.state === 'invalid') {
      sawInvalid = true;
      continue;
    }
    if (c.state === 'ok') {
      if (seenOk === null) {
        seenOk = c.value;
      } else if (seenOk !== c.value) {
        return { state: 'ambiguous' };
      }
    }
  }
  if (sawInvalid && seenOk === null) return { state: 'invalid' };
  if (sawInvalid) return { state: 'invalid' };
  if (seenOk !== null) return { state: 'ok', value: seenOk };
  return { state: 'missing' };
}

/**
 * 规范化单条上游 usage 对象（纯只读）。
 * @param {unknown} raw
 * @param {{ source?: string, allowTopLevelCachedTokens?: boolean }} [options]
 * @returns {{ inputTotal: number|null, cacheRead: number|null, cacheWrite: number|null, output: number|null, status: 'reported'|'missing'|'ambiguous'|'invalid', source: string }}
 */
function normalizeUsage(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    const src = options.source && VALID_SOURCES.has(options.source) ? options.source : 'unknown';
    return emptyUsage(src, raw === undefined || raw === null ? 'missing' : 'invalid');
  }

  const source = detectSource(raw, options.source);
  const allowTopCached = options.allowTopLevelCachedTokens === true;

  let inputRes = { state: 'missing' };
  let cacheReadRes = { state: 'missing' };
  let cacheWriteRes = { state: 'missing' };
  let outputRes = { state: 'missing' };

  if (source === 'chat') {
    const details = raw.prompt_tokens_details && typeof raw.prompt_tokens_details === 'object'
      ? raw.prompt_tokens_details
      : null;
    inputRes = parseStrictNonNegInt(raw.prompt_tokens);
    const readCandidates = [
      parseStrictNonNegInt(details?.cached_tokens),
      parseStrictNonNegInt(raw.prompt_cache_hit_tokens),
    ];
    if (allowTopCached) {
      readCandidates.push(parseStrictNonNegInt(raw.cached_tokens));
    }
    cacheReadRes = resolveSynonyms(readCandidates);

    const writeCandidates = [
      parseStrictNonNegInt(details?.cache_write_tokens),
      parseStrictNonNegInt(details?.cache_creation_tokens),
      parseStrictNonNegInt(raw.prompt_cache_write_tokens),
    ];
    cacheWriteRes = resolveSynonyms(writeCandidates);
    outputRes = parseStrictNonNegInt(raw.completion_tokens);
  } else if (source === 'responses') {
    const details = raw.input_tokens_details && typeof raw.input_tokens_details === 'object'
      ? raw.input_tokens_details
      : null;
    inputRes = parseStrictNonNegInt(raw.input_tokens);
    const readCandidates = [parseStrictNonNegInt(details?.cached_tokens)];
    if (allowTopCached) {
      readCandidates.push(parseStrictNonNegInt(raw.cached_tokens));
    }
    cacheReadRes = resolveSynonyms(readCandidates);
    cacheWriteRes = resolveSynonyms([
      parseStrictNonNegInt(details?.cache_write_tokens),
      parseStrictNonNegInt(details?.cache_creation_tokens),
    ]);
    outputRes = parseStrictNonNegInt(raw.output_tokens);
  } else if (source === 'anthropic') {
    const baseInput = parseStrictNonNegInt(raw.input_tokens);
    const readPart = parseStrictNonNegInt(raw.cache_read_input_tokens);
    const writePart = parseStrictNonNegInt(raw.cache_creation_input_tokens);
    cacheReadRes = readPart;
    cacheWriteRes = writePart;
    outputRes = parseStrictNonNegInt(raw.output_tokens);

    if (baseInput.state === 'invalid' || readPart.state === 'invalid' || writePart.state === 'invalid') {
      inputRes = { state: 'invalid' };
    } else if (baseInput.state === 'ok') {
      // 原生分项语义确认：未出现的缓存分项按 0 参与总输入加总，
      // 但 cacheRead / cacheWrite 输出仍保留实报值（未报保留 null），不虚构显式 0。
      const sum =
        baseInput.value +
        (readPart.state === 'ok' ? readPart.value : 0) +
        (writePart.state === 'ok' ? writePart.value : 0);
      inputRes = Number.isSafeInteger(sum) ? { state: 'ok', value: sum } : { state: 'invalid' };
    } else {
      inputRes = { state: 'missing' };
    }
  } else if (source === 'gemini') {
    const meta = raw.usageMetadata && typeof raw.usageMetadata === 'object'
      ? raw.usageMetadata
      : raw;
    inputRes = parseStrictNonNegInt(meta.promptTokenCount);
    cacheReadRes = parseStrictNonNegInt(meta.cachedContentTokenCount);
    cacheWriteRes = { state: 'missing' };
    outputRes = parseStrictNonNegInt(meta.candidatesTokenCount);
  } else {
    // 未知协议：仅当适配器显式声明时才读顶层 cached_tokens，不猜语义
    inputRes = { state: 'missing' };
    cacheReadRes = allowTopCached ? parseStrictNonNegInt(raw.cached_tokens) : { state: 'missing' };
    cacheWriteRes = { state: 'missing' };
    outputRes = { state: 'missing' };
  }

  const inputTotal = inputRes.state === 'ok' ? inputRes.value : null;
  const cacheRead = cacheReadRes.state === 'ok' ? cacheReadRes.value : null;
  const cacheWrite = cacheWriteRes.state === 'ok' ? cacheWriteRes.value : null;
  const output = outputRes.state === 'ok' ? outputRes.value : null;

  const states = [inputRes.state, cacheReadRes.state, cacheWriteRes.state, outputRes.state];

  let status;
  if (states.includes('ambiguous')) {
    status = 'ambiguous';
  } else if (states.includes('invalid')) {
    status = 'invalid';
  } else if (inputTotal !== null && cacheRead !== null && cacheRead > inputTotal) {
    status = 'invalid';
  } else if (inputTotal !== null && cacheWrite !== null && cacheWrite > inputTotal) {
    status = 'invalid';
  } else if (
    source === 'anthropic' &&
    inputTotal !== null &&
    cacheRead !== null &&
    cacheWrite !== null &&
    cacheRead + cacheWrite > inputTotal
  ) {
    status = 'invalid';
  } else if (inputTotal === null && cacheRead === null && cacheWrite === null && output === null) {
    status = 'missing';
  } else if (inputTotal === null) {
    // 仅有输出或部分字段、缺少总输入时仍标 missing（避免进入 weightedReadRatio 分母）
    status = 'missing';
  } else {
    status = 'reported';
  }

  return {
    inputTotal: status === 'invalid' && inputRes.state !== 'ok' ? null : inputTotal,
    cacheRead: cacheReadRes.state === 'ambiguous' || cacheReadRes.state === 'invalid' ? null : cacheRead,
    cacheWrite: cacheWriteRes.state === 'ambiguous' || cacheWriteRes.state === 'invalid' ? null : cacheWrite,
    output: outputRes.state === 'invalid' ? null : output,
    status,
    source,
  };
}

/**
 * 流式累计快照合并：采用最后有效的各字段，绝不逐帧相加；终帧缺 usage 或缺某字段时保留先前有效值。
 * @param {ReturnType<typeof normalizeUsage>|null} prev
 * @param {unknown} raw
 * @param {{ source?: string, allowTopLevelCachedTokens?: boolean }} [options]
 */
function mergeUsageSnapshot(prev, raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return prev ? { ...prev } : normalizeUsage(raw, options);
  }
  const next = normalizeUsage(raw, options);
  if (!prev) return next;

  // 若新帧自身出现冲突或非法，保留冲突/非法状态以便对账发现，不静默抹平
  if (next.status === 'ambiguous' || next.status === 'invalid') {
    return {
      inputTotal: next.inputTotal !== null ? next.inputTotal : prev.inputTotal,
      cacheRead: next.cacheRead !== null ? next.cacheRead : prev.cacheRead,
      cacheWrite: next.cacheWrite !== null ? next.cacheWrite : prev.cacheWrite,
      output: next.output !== null ? next.output : prev.output,
      status: next.status,
      source: next.source !== 'unknown' ? next.source : prev.source,
    };
  }

  const inputTotal = next.inputTotal !== null ? next.inputTotal : prev.inputTotal;
  const cacheRead = next.cacheRead !== null ? next.cacheRead : prev.cacheRead;
  const cacheWrite = next.cacheWrite !== null ? next.cacheWrite : prev.cacheWrite;
  const output = next.output !== null ? next.output : prev.output;
  const source = next.source !== 'unknown' ? next.source : prev.source;

  let status = 'missing';
  if (prev.status === 'ambiguous' || prev.status === 'invalid') {
    // 只有新帧给出完整合法的新快照且覆盖了异常项才维持新状态，否则保留警告
    status = next.status === 'reported' && next.inputTotal !== null ? 'reported' : prev.status;
  } else if (inputTotal !== null) {
    if (cacheRead !== null && cacheRead > inputTotal) {
      status = 'invalid';
    } else if (cacheWrite !== null && cacheWrite > inputTotal) {
      status = 'invalid';
    } else {
      status = 'reported';
    }
  }

  return { inputTotal, cacheRead, cacheWrite, output, status, source };
}

/**
 * 统计口径聚合：weightedReadRatio 仅纳入同一集合中已明确回报缓存读且 inputTotal > 0 的样本。
 * 空集合返回 null（N/A）。
 * @param {Array<ReturnType<typeof normalizeUsage>|null|undefined>} usages
 */
function computeUsageStats(usages) {
  const list = Array.isArray(usages) ? usages : [];
  let sampleCount = 0;
  let reportedCount = 0;
  let comparableCount = 0;
  let explicitZeroCount = 0;
  let missingCount = 0;
  let ambiguousCount = 0;
  let invalidCount = 0;
  let sumInputTotal = 0;
  let sumCacheRead = 0;
  let sumCacheWrite = 0;
  let sumOutput = 0;

  for (const u of list) {
    sampleCount += 1;
    if (!u || typeof u !== 'object') {
      missingCount += 1;
      continue;
    }
    if (u.status === 'ambiguous') {
      ambiguousCount += 1;
      continue;
    }
    if (u.status === 'invalid') {
      invalidCount += 1;
      continue;
    }
    if (u.status !== 'reported') {
      missingCount += 1;
      continue;
    }
    reportedCount += 1;
    if (typeof u.output === 'number' && Number.isSafeInteger(u.output)) {
      sumOutput += u.output;
    }
    if (typeof u.cacheWrite === 'number' && Number.isSafeInteger(u.cacheWrite)) {
      sumCacheWrite += u.cacheWrite;
    }
    if (typeof u.inputTotal === 'number' && u.inputTotal > 0 && typeof u.cacheRead === 'number') {
      comparableCount += 1;
      sumInputTotal += u.inputTotal;
      sumCacheRead += u.cacheRead;
      if (u.cacheRead === 0) {
        explicitZeroCount += 1;
      }
    }
  }

  return {
    sampleCount,
    reportedCount,
    comparableCount,
    coverageRatio: sampleCount > 0 ? comparableCount / sampleCount : null,
    explicitZeroCount,
    explicitZeroRatio: comparableCount > 0 ? explicitZeroCount / comparableCount : null,
    missingCount,
    ambiguousCount,
    invalidCount,
    sumInputTotal,
    sumCacheRead,
    sumCacheWrite,
    sumOutput,
    weightedReadRatio: sumInputTotal > 0 ? sumCacheRead / sumInputTotal : null,
  };
}

module.exports = {
  parseStrictNonNegInt,
  normalizeUsage,
  mergeUsageSnapshot,
  computeUsageStats,
  VALID_SOURCES,
};
