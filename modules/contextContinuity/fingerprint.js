'use strict';

/**
 * Context Continuity Engine (CCE) — P0 短期指纹与分域最长公共前缀 (LCP)
 *
 * - 使用进程随机密钥 HMAC-SHA-256，不导出密钥，重启即冷启动。
 * - 按域、角色、字段、类型、长度分帧，绝不使用 WeakMap 引用跳过已被原地修改的对象。
 * - 字符串按 UTF-8 固定 blockBytes 分块摘要，末块可变；分块下界永不超过真实公共字节数。
 * - 只保留摘要与字节统计，不留存消息正文、URL、图片或工具参数。
 */

const crypto = require('crypto');

const PROCESS_HMAC_KEY = crypto.randomBytes(32);

const DEFAULT_BLOCK_BYTES = 1024;
const DEFAULT_MAX_SCAN_BYTES = 4 * 1024 * 1024;

// 顶层已知字段分类：传输控制字段不视为模型前缀控制变化；其余未列字段变化标为 unknown_control_change
const TRANSPORT_FIELDS = new Set(['stream', 'stream_options', 'user']);
const KNOWN_CONTENT_DOMAINS = new Set(['tools', 'functions', 'tool_choice', 'messages', 'system']);

function makeHmac() {
  return crypto.createHmac('sha256', PROCESS_HMAC_KEY);
}

/**
 * 计算不可逆匿名短 ID（用于作用域/会话隔离，不导出原始值）。
 * @param {string} prefix
 * @param {string} value
 * @returns {string}
 */
function anonymizeId(prefix, value) {
  const h = makeHmac();
  h.update('anon:');
  h.update(String(prefix));
  h.update(':');
  h.update(String(value ?? ''));
  return `${prefix}_${h.digest('hex').slice(0, 12)}`;
}

/**
 * 对字节缓冲按固定块大小计算块摘要列表（支持扫描预算）。
 */
function hashBufferChunks(buf, blockBytes, budget) {
  const totalBytes = buf.length;
  const blocks = [];
  const overall = makeHmac();
  overall.update(`str:${totalBytes}:`);

  let offset = 0;
  let partial = false;
  while (offset < totalBytes) {
    if (budget.remaining <= 0) {
      partial = true;
      budget.exhausted = true;
      break;
    }
    const remainingChunk = Math.min(blockBytes, totalBytes - offset);
    const take = Math.min(remainingChunk, budget.remaining);
    const slice = buf.subarray(offset, offset + take);
    budget.remaining -= take;
    budget.scanned += take;

    overall.update(slice);

    if (take < remainingChunk) {
      // 预算在块内耗尽：不能将半块记作完整块指纹
      partial = true;
      budget.exhausted = true;
      break;
    }

    const blockHash = makeHmac();
    blockHash.update(`blk:${take}:`);
    blockHash.update(slice);
    blocks.push({
      bytes: take,
      digest: blockHash.digest('hex'),
    });
    offset += take;
  }

  return {
    type: 'string',
    byteLength: totalBytes,
    digest: partial ? null : overall.digest('hex'),
    blocks,
    partial,
  };
}

/**
 * 递归对任意 JS 值做确定性分帧 HMAC（保持键顺序语义或稳定化元信息）。
 * 严禁依赖对象引用缓存以防原地篡改漏检。
 */
function hashValue(value, budget, depth = 0) {
  if (depth > 32) {
    budget.exhausted = true;
    return { digest: null, byteLength: 0, partial: true };
  }
  if (budget.remaining <= 0) {
    budget.exhausted = true;
    return { digest: null, byteLength: 0, partial: true };
  }

  if (value === undefined) {
    return { digest: makeHmac().update('t:undef').digest('hex'), byteLength: 1, partial: false };
  }
  if (value === null) {
    return { digest: makeHmac().update('t:null').digest('hex'), byteLength: 4, partial: false };
  }
  const kind = typeof value;
  if (kind === 'boolean') {
    const tag = value ? 't:bool:1' : 't:bool:0';
    return { digest: makeHmac().update(tag).digest('hex'), byteLength: tag.length, partial: false };
  }
  if (kind === 'number') {
    const s = Object.is(value, -0) ? '-0' : String(value);
    return { digest: makeHmac().update(`t:num:${s}`).digest('hex'), byteLength: s.length, partial: false };
  }
  if (kind === 'string') {
    const buf = Buffer.from(value, 'utf8');
    if (buf.length > budget.remaining) {
      budget.scanned += budget.remaining;
      budget.remaining = 0;
      budget.exhausted = true;
      return { digest: null, byteLength: buf.length, partial: true };
    }
    budget.remaining -= buf.length;
    budget.scanned += buf.length;
    const h = makeHmac();
    h.update(`t:str:${buf.length}:`);
    h.update(buf);
    return { digest: h.digest('hex'), byteLength: buf.length, partial: false };
  }
  if (Array.isArray(value)) {
    const h = makeHmac();
    h.update(`t:arr:${value.length}:`);
    let bytes = 0;
    let partial = false;
    for (let i = 0; i < value.length; i++) {
      const sub = hashValue(value[i], budget, depth + 1);
      bytes += sub.byteLength;
      if (sub.partial || sub.digest === null) {
        partial = true;
        break;
      }
      h.update(`[${i}:${sub.digest}]`);
    }
    return { digest: partial ? null : h.digest('hex'), byteLength: bytes, partial };
  }
  if (kind === 'object') {
    const keys = Object.keys(value);
    const h = makeHmac();
    h.update(`t:obj:${keys.length}:`);
    let bytes = 0;
    let partial = false;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const kb = Buffer.byteLength(k, 'utf8');
      if (kb > budget.remaining) {
        budget.exhausted = true;
        partial = true;
        break;
      }
      budget.remaining -= kb;
      budget.scanned += kb;
      bytes += kb;
      const sub = hashValue(value[k], budget, depth + 1);
      bytes += sub.byteLength;
      if (sub.partial || sub.digest === null) {
        partial = true;
        break;
      }
      // 保留精确字段顺序与 undefined/null 差异
      h.update(`{${kb}:${k}=${sub.digest}}`);
    }
    return { digest: partial ? null : h.digest('hex'), byteLength: bytes, partial };
  }

  return { digest: makeHmac().update(`t:other:${kind}`).digest('hex'), byteLength: 0, partial: false };
}

function summarizePart(part, blockBytes, budget) {
  if (typeof part === 'string') {
    const buf = Buffer.from(part, 'utf8');
    const chunked = hashBufferChunks(buf, blockBytes, budget);
    return {
      partKind: 'text',
      byteLength: chunked.byteLength,
      digest: chunked.digest,
      blocks: chunked.blocks,
      partial: chunked.partial,
    };
  }
  if (!part || typeof part !== 'object') {
    const h = hashValue(part, budget);
    return {
      partKind: part === null ? 'null' : typeof part,
      byteLength: h.byteLength,
      digest: h.digest,
      blocks: null,
      partial: h.partial,
    };
  }
  const typeTag = typeof part.type === 'string' ? part.type : 'object';
  // text content block 走 UTF-8 分块以精确汇报中文/emoji 跨块下界
  if (typeTag === 'text' && typeof part.text === 'string') {
    const keys = Object.keys(part);
    const hasExtraFields = keys.some((k) => k !== 'type' && k !== 'text');
    const buf = Buffer.from(part.text, 'utf8');
    const chunked = hashBufferChunks(buf, blockBytes, budget);
    let extraDigest = null;
    let extraPartial = false;
    if (hasExtraFields) {
      const extra = {};
      for (const k of keys) {
        if (k !== 'type' && k !== 'text') extra[k] = part[k];
      }
      const eh = hashValue(extra, budget);
      extraDigest = eh.digest;
      extraPartial = eh.partial;
    }
    const combinedPartial = chunked.partial || extraPartial;
    let digest = null;
    if (!combinedPartial) {
      const h = makeHmac();
      h.update(`part:text:${chunked.digest}:${extraDigest ?? 'none'}`);
      digest = h.digest('hex');
    }
    return {
      partKind: 'text_block',
      byteLength: chunked.byteLength,
      digest,
      blocks: hasExtraFields ? null : chunked.blocks,
      extraDigest,
      partial: combinedPartial,
    };
  }

  // 非文本块（如 image_url / input_audio / 未知对象）：按完整原始值流式分帧摘要
  const h = hashValue(part, budget);
  return {
    partKind: typeTag,
    byteLength: h.byteLength,
    digest: h.digest,
    blocks: null,
    partial: h.partial,
  };
}

function summarizeMessage(msg, blockBytes, budget) {
  if (!msg || typeof msg !== 'object') {
    const h = hashValue(msg, budget);
    return {
      role: null,
      contentKind: typeof msg,
      byteLength: h.byteLength,
      digest: h.digest,
      metaDigest: null,
      parts: [],
      partial: h.partial,
    };
  }

  const role = typeof msg.role === 'string' ? msg.role : null;

  // 消息级元字段（除 role/content 外，如 tool_calls/tool_call_id/name/reasoning_content 等）
  const metaKeys = Object.keys(msg).filter((k) => k !== 'content');
  const metaObj = {};
  for (const k of metaKeys) metaObj[k] = msg[k];
  const metaHash = hashValue(metaObj, budget);

  const content = msg.content;
  let contentKind = 'other';
  let parts = [];
  let contentBytes = 0;
  let contentPartial = false;

  if (typeof content === 'string') {
    contentKind = 'string';
    const p = summarizePart(content, blockBytes, budget);
    parts = [p];
    contentBytes = p.byteLength;
    contentPartial = p.partial;
  } else if (Array.isArray(content)) {
    contentKind = 'array';
    for (let i = 0; i < content.length; i++) {
      const p = summarizePart(content[i], blockBytes, budget);
      parts.push(p);
      contentBytes += p.byteLength;
      if (p.partial) {
        contentPartial = true;
        break;
      }
    }
  } else if (content === null) {
    contentKind = 'null';
  } else if (content === undefined) {
    contentKind = 'absent';
  } else {
    contentKind = typeof content;
    const p = summarizePart(content, blockBytes, budget);
    parts = [p];
    contentBytes = p.byteLength;
    contentPartial = p.partial;
  }

  const partial = metaHash.partial || contentPartial;
  let digest = null;
  if (!partial) {
    const h = makeHmac();
    h.update(`msg:${role ?? 'none'}:${contentKind}:${metaHash.digest}:`);
    for (let i = 0; i < parts.length; i++) {
      h.update(`[${i}:${parts[i].partKind}:${parts[i].digest}]`);
    }
    digest = h.digest('hex');
  }

  return {
    role,
    contentKind,
    byteLength: contentBytes + metaHash.byteLength,
    digest,
    metaDigest: metaHash.digest,
    metaPartial: metaHash.partial,
    parts,
    partial,
  };
}

/**
 * 为已解析的请求体创建脱敏结构化指纹快照（零正文留存）。
 * @param {object} parsedBody
 * @param {{ blockBytes?: number, maxScanBytesPerHop?: number }} [options]
 */
function snapshotRequest(parsedBody, options = {}) {
  const blockBytes = Number.isSafeInteger(options.blockBytes) && options.blockBytes > 0
    ? options.blockBytes
    : DEFAULT_BLOCK_BYTES;
  const maxScanBytes = Number.isSafeInteger(options.maxScanBytesPerHop) && options.maxScanBytesPerHop > 0
    ? options.maxScanBytesPerHop
    : DEFAULT_MAX_SCAN_BYTES;

  const budget = { remaining: maxScanBytes, scanned: 0, exhausted: false };

  if (!parsedBody || typeof parsedBody !== 'object') {
    return {
      blockBytes,
      model: null,
      toolsDigest: null,
      toolChoiceDigest: null,
      systemDigest: null,
      controlsDigest: null,
      transportDigest: null,
      messages: [],
      totalMessageBytes: 0,
      scannedBytes: 0,
      partial: true,
    };
  }

  const toolsPayload = Object.prototype.hasOwnProperty.call(parsedBody, 'tools')
    ? { kind: 'tools', value: parsedBody.tools }
    : Object.prototype.hasOwnProperty.call(parsedBody, 'functions')
      ? { kind: 'functions', value: parsedBody.functions }
      : null;
  const toolsHash = toolsPayload ? hashValue(toolsPayload, budget) : { digest: 'absent', byteLength: 0, partial: false };

  const toolChoiceHash = Object.prototype.hasOwnProperty.call(parsedBody, 'tool_choice')
    ? hashValue(parsedBody.tool_choice, budget)
    : { digest: 'absent', byteLength: 0, partial: false };

  const systemHash = Object.prototype.hasOwnProperty.call(parsedBody, 'system')
    ? hashValue(parsedBody.system, budget)
    : { digest: 'absent', byteLength: 0, partial: false };

  const controls = {};
  const transport = {};
  for (const key of Object.keys(parsedBody)) {
    if (KNOWN_CONTENT_DOMAINS.has(key) || key === 'model') continue;
    if (TRANSPORT_FIELDS.has(key)) {
      transport[key] = parsedBody[key];
    } else {
      controls[key] = parsedBody[key];
    }
  }
  const controlsHash = hashValue(controls, budget);
  const transportHash = hashValue(transport, budget);

  const rawMessages = Array.isArray(parsedBody.messages) ? parsedBody.messages : [];
  const messages = [];
  let totalMessageBytes = 0;
  for (let i = 0; i < rawMessages.length; i++) {
    const m = summarizeMessage(rawMessages[i], blockBytes, budget);
    messages.push(m);
    totalMessageBytes += m.byteLength;
    if (m.partial) {
      break;
    }
  }

  return {
    blockBytes,
    model: typeof parsedBody.model === 'string' ? parsedBody.model : null,
    toolsDigest: toolsHash.digest,
    toolsPartial: toolsHash.partial,
    toolChoiceDigest: toolChoiceHash.digest,
    toolChoicePartial: toolChoiceHash.partial,
    systemDigest: systemHash.digest,
    systemPartial: systemHash.partial,
    controlsDigest: controlsHash.digest,
    controlsPartial: controlsHash.partial,
    transportDigest: transportHash.digest,
    messageCount: rawMessages.length,
    messages,
    totalMessageBytes,
    scannedBytes: budget.scanned,
    partial: budget.exhausted,
  };
}

/**
 * 比较两份消息内已验证相同的头部块字节数（绝不超过真实公共字节数）。
 */
function commonBytesInMessage(prevMsg, currMsg) {
  if (prevMsg.role !== currMsg.role || prevMsg.contentKind !== currMsg.contentKind) {
    return { bytes: 0, partIndex: null, blockIndex: null, resolution: 'message', changeKind: 'role_or_kind' };
  }
  if (prevMsg.metaPartial || currMsg.metaPartial || prevMsg.metaDigest !== currMsg.metaDigest) {
    return { bytes: 0, partIndex: null, blockIndex: null, resolution: 'message', changeKind: 'metadata' };
  }

  let bytes = 0;
  const minParts = Math.min(prevMsg.parts.length, currMsg.parts.length);
  for (let p = 0; p < minParts; p++) {
    const pp = prevMsg.parts[p];
    const cp = currMsg.parts[p];
    if (pp.partKind !== cp.partKind) {
      return { bytes, partIndex: p, blockIndex: null, resolution: 'part', changeKind: 'part_kind' };
    }
    if (!pp.partial && !cp.partial && pp.digest !== null && pp.digest === cp.digest) {
      bytes += cp.byteLength;
      continue;
    }
    if (Array.isArray(pp.blocks) && Array.isArray(cp.blocks)) {
      const minBlocks = Math.min(pp.blocks.length, cp.blocks.length);
      for (let b = 0; b < minBlocks; b++) {
        if (pp.blocks[b].bytes === cp.blocks[b].bytes && pp.blocks[b].digest === cp.blocks[b].digest) {
          bytes += cp.blocks[b].bytes;
        } else {
          return { bytes, partIndex: p, blockIndex: b, resolution: 'block', changeKind: 'content_block' };
        }
      }
      if (pp.partial || cp.partial) {
        return { bytes, partIndex: p, blockIndex: minBlocks, resolution: 'budget', changeKind: 'partial' };
      }
      const changeKind = pp.blocks.length < cp.blocks.length
        ? 'part_append'
        : pp.blocks.length > cp.blocks.length
          ? 'part_truncate'
          : 'content_block';
      return { bytes, partIndex: p, blockIndex: minBlocks, resolution: 'block', changeKind };
    }
    if (pp.partial || cp.partial) {
      return { bytes, partIndex: p, blockIndex: null, resolution: 'budget', changeKind: 'partial' };
    }
    return { bytes, partIndex: p, blockIndex: null, resolution: 'part', changeKind: 'part_modified' };
  }

  if (prevMsg.parts.length !== currMsg.parts.length) {
    return {
      bytes,
      partIndex: minParts,
      blockIndex: null,
      resolution: 'part',
      changeKind: prevMsg.parts.length < currMsg.parts.length ? 'part_append' : 'part_truncate',
    };
  }
  return { bytes, partIndex: null, blockIndex: null, resolution: 'budget', changeKind: 'partial' };
}

/**
 * 比较两个结构化快照，返回分域稳定性与已验证公共字节下界。
 */
function compareSnapshots(prev, curr) {
  if (!prev || !curr) {
    return {
      comparison: 'cold',
      verifiedCommonBytes: 0,
      previousComparableBytes: 0,
      firstDiff: null,
      toolsChanged: false,
      toolChoiceChanged: false,
      systemChanged: false,
      unknownControlChange: false,
      transportChanged: false,
    };
  }

  const toolsChanged = prev.toolsPartial || curr.toolsPartial
    ? false
    : prev.toolsDigest !== curr.toolsDigest;
  const toolChoiceChanged = prev.toolChoicePartial || curr.toolChoicePartial
    ? false
    : prev.toolChoiceDigest !== curr.toolChoiceDigest;
  const systemChanged = prev.systemPartial || curr.systemPartial
    ? false
    : prev.systemDigest !== curr.systemDigest;
  const unknownControlChange = prev.controlsPartial || curr.controlsPartial
    ? false
    : prev.controlsDigest !== curr.controlsDigest;
  const transportChanged = prev.transportDigest !== curr.transportDigest;

  let firstDomainDiff = null;
  if (toolsChanged) {
    firstDomainDiff = { domain: 'tools', messageIndex: null, role: null, partIndex: null, blockIndex: null, resolution: 'domain', changeKind: 'tools_changed' };
  } else if (toolChoiceChanged) {
    firstDomainDiff = { domain: 'tool_choice', messageIndex: null, role: null, partIndex: null, blockIndex: null, resolution: 'domain', changeKind: 'tool_choice_changed' };
  } else if (systemChanged) {
    firstDomainDiff = { domain: 'system', messageIndex: null, role: 'system', partIndex: null, blockIndex: null, resolution: 'domain', changeKind: 'system_changed' };
  }

  let verifiedCommonBytes = 0;
  let firstMsgDiff = null;
  let sawPartial = Boolean(prev.partial || curr.partial);

  const minLen = Math.min(prev.messages.length, curr.messages.length);
  for (let i = 0; i < minLen; i++) {
    const pm = prev.messages[i];
    const cm = curr.messages[i];
    if (!pm.partial && !cm.partial && pm.digest !== null && pm.digest === cm.digest) {
      verifiedCommonBytes += cm.byteLength;
      continue;
    }
    const detail = commonBytesInMessage(pm, cm);
    verifiedCommonBytes += detail.bytes;
    if (detail.resolution === 'budget') {
      sawPartial = true;
      break;
    }
    firstMsgDiff = {
      domain: 'messages',
      messageIndex: i,
      role: cm.role ?? pm.role ?? null,
      partIndex: detail.partIndex,
      blockIndex: detail.blockIndex,
      resolution: detail.resolution,
      changeKind: detail.changeKind,
    };
    break;
  }

  let comparison;
  if (firstMsgDiff) {
    comparison = 'modified';
  } else if (sawPartial) {
    comparison = 'partial';
  } else if (prev.messageCount < curr.messageCount) {
    comparison = 'append';
  } else if (prev.messageCount > curr.messageCount) {
    comparison = 'truncate';
  } else if (toolsChanged || toolChoiceChanged || systemChanged) {
    comparison = 'modified';
  } else {
    comparison = 'equal';
  }

  return {
    comparison,
    verifiedCommonBytes,
    previousComparableBytes: prev.totalMessageBytes || 0,
    firstDiff: firstMsgDiff || firstDomainDiff,
    toolsChanged,
    toolChoiceChanged,
    systemChanged,
    unknownControlChange,
    transportChanged,
  };
}

/**
 * 简单字节级精确公共前缀（仅用于单测核对分块下界 <= 真实公共字节数）。
 */
function exactCommonPrefixUtf8Bytes(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  const n = Math.min(ba.length, bb.length);
  let i = 0;
  while (i < n && ba[i] === bb[i]) i++;
  return i;
}

module.exports = {
  DEFAULT_BLOCK_BYTES,
  DEFAULT_MAX_SCAN_BYTES,
  anonymizeId,
  snapshotRequest,
  compareSnapshots,
  exactCommonPrefixUtf8Bytes,
};
