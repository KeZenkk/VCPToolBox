'use strict';

/**
 * Context Continuity Engine (CCE) — P2-C RAG 增量投影器
 *
 * 契约：
 * - 仅在 options.deltaEnabled === true 时启用增量路径；默认 legacy_inplace 零行为变化。
 * - 内容完全相同（或归一化条目完全一致）时返回 unchanged，不触碰真实 system 消息。
 * - 仅在「作用域（dbName/diaryNames/virtualIndex）未变、无条目删除、无错误占位、
 *   且当前处于合法工具事务边界」时，保持原 system 消息字节级不变，
 *   并在消息末尾追加非特权 user 角色 VCP_RAG_DELTA 消息。
 * - 任何删除、撤权、作用域变化或错误占位一律退回 required_rewrite（真实 system 原地替换），
 *   严禁靠追加掩盖删除导致旧记忆复活。
 * - 未闭合工具组边界一律返回 deferred_unpaired，严禁在 assistant.tool_calls 与 tool 结果间插楼。
 * - VCP_RAG_DELTA 使用 user 角色与独立标记，绝不扩大 _refreshRagBlocksIfNeeded 的真实 system 信任范围。
 */

const crypto = require('crypto');
const {
  preserveArrayMetadata,
  preserveReceipts,
  isValidToolTransactionBoundary,
} = require('./planner');

const RAG_BLOCK_START_RE = /^<!--\s*VCP_RAG_BLOCK_START\s+(\{[\s\S]*?\})\s*-->([\s\S]*?)<!--\s*VCP_RAG_BLOCK_END\s*-->$/;
const RAG_DELTA_TAG = 'VCP_RAG_DELTA';
const RAG_DELTA_END_TAG = '<!-- VCP_RAG_DELTA_END -->';
const EMPTY_RAG_BODY_RE = /\[检索到\s*0\s*条|共找到\s*0\s*条|未检索到|没有找到直接相关的(?:记忆|知识)片段|\[\[未找到相关记忆\]\]|\[\[知识库为空\]\]/;

const ERROR_BODY_PATTERNS = [
  /\[(?:RAG\s*)?(?:ERROR|刷新失败|检索失败)\]/i,
  /无法刷新|数据库连接失败|Embedding\s*失败/i,
];

function shortHash(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}

function parseRagBlock(blockStr) {
  if (typeof blockStr !== 'string') return null;
  const trimmed = blockStr.trim();
  const match = RAG_BLOCK_START_RE.exec(trimmed);
  if (!match) return null;
  let metadata = null;
  try {
    const parsed = JSON.parse(match[1]);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      metadata = parsed;
    }
  } catch {
    return null;
  }
  if (!metadata) return null;
  return { metadata, body: match[2], raw: blockStr };
}

function isErrorBody(body) {
  if (typeof body !== 'string') return true;
  return ERROR_BODY_PATTERNS.some((re) => re.test(body));
}

function scopeMatches(oldMeta, newMeta) {
  if (!oldMeta || !newMeta) return false;
  if (String(oldMeta.dbName || '') !== String(newMeta.dbName || '')) return false;
  if (Boolean(oldMeta.virtualIndex) !== Boolean(newMeta.virtualIndex)) return false;
  const normList = (val) => (Array.isArray(val) ? val.map((x) => String(x || '')).sort().join('|') : '');
  if (normList(oldMeta.diaryNames) !== normList(newMeta.diaryNames)) return false;
  return true;
}

/**
 * 将 RAG 区块正文切分为可比条目；优先用 [路径: ...] 作为稳定身份键，否则退回全文哈希。
 */
function extractRagEntries(body) {
  if (typeof body !== 'string') return [];
  const normalized = body.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const entries = [];
  let current = null;

  for (const line of lines) {
    if (line.startsWith('* [')) {
      if (current) entries.push(current);
      current = [line];
    } else if (current) {
      const trimmedLine = line.trim();
      if (trimmedLine === '[--- 检索结束 ---]' || trimmedLine === '[--- 记忆片段结束 ---]' || trimmedLine === '[--- 知识库检索结束 ---]') {
        entries.push(current);
        current = null;
      } else {
        current.push(line);
      }
    }
  }
  if (current) entries.push(current);

  if (entries.length === 0) {
    const bodyTrimmed = normalized.trim();
    if (!bodyTrimmed || EMPTY_RAG_BODY_RE.test(bodyTrimmed)) return [];
    const hash = shortHash(bodyTrimmed);
    return [{ id: `raw:${hash}`, text: bodyTrimmed, hash, hasStableId: false }];
  }

  return entries.map((entryLines) => {
    const text = entryLines.join('\n').trimEnd();
    const hash = shortHash(text);
    const pathMatch = /\[路径:\s*([^\]]+)\]/.exec(text);
    const id = pathMatch ? `path:${pathMatch[1].trim()}` : `hash:${hash}`;
    return { id, text, hash, hasStableId: Boolean(pathMatch) };
  });
}

function computeRagBlockDelta(oldBody, newBody) {
  const oldEntries = extractRagEntries(oldBody);
  const newEntries = extractRagEntries(newBody);

  const oldMap = new Map();
  for (const e of oldEntries) {
    oldMap.set(e.id, e);
  }
  const newMap = new Map();
  for (const e of newEntries) {
    newMap.set(e.id, e);
  }

  const added = [];
  const updated = [];
  const removed = [];

  for (const [id, entry] of newMap.entries()) {
    const prev = oldMap.get(id);
    if (!prev) {
      added.push(entry);
    } else if (prev.hash !== entry.hash) {
      updated.push(entry);
    }
  }
  for (const [id, entry] of oldMap.entries()) {
    if (!newMap.has(id)) {
      removed.push(entry);
    }
  }

  return { added, updated, removed, oldCount: oldEntries.length, newCount: newEntries.length };
}

/**
 * 规划单个 RAG 区块刷新策略。纯函数，不修改输入数组。
 */
function planRagBlockProjection({
  messages,
  oldBlock,
  newBlock,
  oldMetadata = null,
  newMetadata = null,
  deltaEnabled = false,
} = {}) {
  if (deltaEnabled !== true) {
    return { disposition: 'legacy_inplace', reasons: [], message: null, deltaMeta: null };
  }
  if (newBlock === oldBlock) {
    return { disposition: 'unchanged', reasons: [], message: null, deltaMeta: null };
  }

  const oldParsed = parseRagBlock(oldBlock);
  const newParsed = parseRagBlock(newBlock);
  if (!oldParsed || !newParsed) {
    return { disposition: 'required_rewrite', reasons: ['required_rewrite'], message: null, deltaMeta: null };
  }
  if (isErrorBody(newParsed.body)) {
    return { disposition: 'required_rewrite', reasons: ['required_rewrite'], message: null, deltaMeta: null };
  }

  const effOldMeta = oldMetadata || oldParsed.metadata;
  const effNewMeta = newMetadata || newParsed.metadata;
  if (!scopeMatches(effOldMeta, effNewMeta)) {
    return { disposition: 'required_rewrite', reasons: ['required_rewrite', 'policy_revoked'], message: null, deltaMeta: null };
  }

  const delta = computeRagBlockDelta(oldParsed.body, newParsed.body);
  if (delta.added.length === 0 && delta.updated.length === 0 && delta.removed.length === 0) {
    return { disposition: 'unchanged', reasons: [], message: null, deltaMeta: null };
  }

  // 删除或无稳定 ID 的替换无法靠安全追加表达，必须回退到真实 system 重写以防止旧记忆残留/复活
  if (delta.removed.length > 0) {
    return { disposition: 'required_rewrite', reasons: ['required_rewrite', 'policy_revoked'], message: null, deltaMeta: null, delta };
  }

  if (!isValidToolTransactionBoundary(messages)) {
    return { disposition: 'deferred_unpaired', reasons: ['required_rewrite'], message: null, deltaMeta: null, boundaryValid: false, delta };
  }

  const deltaMeta = {
    dbName: String(effNewMeta.dbName || effOldMeta.dbName || ''),
    scopeHash: computeRagScopeHash(effNewMeta),
    op: delta.updated.length > 0 ? 'update' : 'append',
    baseHash: shortHash(oldBlock),
    newHash: shortHash(newBlock),
    added: delta.added.length,
    updated: delta.updated.length,
  };
  const bodyLines = [];
  for (const e of delta.added) bodyLines.push(e.text);
  for (const e of delta.updated) bodyLines.push(`[已更新] ${e.text}`);

  const message = {
    role: 'user',
    content: `<!-- ${RAG_DELTA_TAG} ${JSON.stringify(deltaMeta)} -->\n[记忆增量更新｜${deltaMeta.dbName}]\n${bodyLines.join('\n')}\n${RAG_DELTA_END_TAG}`,
  };

  return {
    disposition: 'delta_append',
    reasons: [],
    message,
    deltaMeta,
    delta,
  };
}

/**
 * 将已通过边界校验的增量 user 消息安全追加至新消息数组，保留原有对象引用、数组元数据与 WeakMap receipts。
 */
function applyRagDeltaMessages(messages, deltaMessages, receipts = null) {
  if (!Array.isArray(messages) || !Array.isArray(deltaMessages) || deltaMessages.length === 0) {
    return messages;
  }
  if (!isValidToolTransactionBoundary(messages)) {
    return messages;
  }
  const next = [...messages, ...deltaMessages];
  preserveArrayMetadata(messages, next);
  preserveReceipts(messages, next, receipts);
  return next;
}

function computeRagScopeHash(metadata) {
  if (!metadata || typeof metadata !== 'object') return 'scope_none';
  const dbName = typeof metadata.dbName === 'string' ? metadata.dbName.trim() : '';
  const diaryNames = Array.isArray(metadata.diaryNames)
    ? metadata.diaryNames.filter((d) => typeof d === 'string').map((d) => d.trim()).sort()
    : [];
  const virtualIndex = Boolean(metadata.virtualIndex);
  const modifiers = typeof metadata.modifiers === 'string' ? metadata.modifiers.trim() : '';
  return crypto.createHash('sha256')
    .update(JSON.stringify({ dbName, diaryNames, virtualIndex, modifiers }))
    .digest('hex')
    .slice(0, 12);
}

module.exports = {
  RAG_DELTA_TAG,
  RAG_DELTA_END_TAG,
  shortHash,
  computeRagScopeHash,
  parseRagBlock,
  isErrorBody,
  scopeMatches,
  extractRagEntries,
  computeRagBlockDelta,
  planRagBlockProjection,
  applyRagDeltaMessages,
};
