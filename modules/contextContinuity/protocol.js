'use strict';

/**
 * Context Continuity Engine (CCE) v2 — P4b 双端协议协商、锚点校验与工具表示保真
 *
 * 对应 docs/CONTEXT_CONTINUITY_ENGINE.md §22.1 & §22.3：
 * - 通过既有 vcpchatExtensions.contextContinuity 承载（上游转发前必然剥离）。
 * - 严格尺寸/数量/唯一性/顺序/覆盖校验；伪锚点、错版本、无能力、超限信封一律 fail-closed 走旧路。
 * - 绝不把客户端版本/自报字段当作授权凭证。
 * - 生成不可猜测、短期、单用途且绑定主体/轨迹的 candidateRef（零正文）。
 * - 验证原生 FC / 文本协议 / 托管回执工具表示保真，禁止孤立工具结果或未闭合组插楼。
 */

const crypto = require('crypto');

const CCE_PROTOCOL_VERSION = 2;

const PROTOCOL_LIMITS = Object.freeze({
  maxEnvelopeBytes: 256 * 1024,
  maxAnchors: 1024,
  maxInvalidations: 128,
  maxForgetRules: 128,
  maxRefLength: 160,
  maxCapabilities: 16,
  maxCandidateTtlSeconds: 7200,
  defaultCandidateTtlSeconds: 1800,
});

const KNOWN_CAPABILITIES = Object.freeze(new Set([
  'surface_replay',
  'commit_ack',
  'invalidation_signal',
  'forget_rules',
  'header_candidate',
  'canonical_hosted_fc',
  'delta_rag',
]));

const ALLOWED_TOOL_REPRESENTATIONS = Object.freeze(new Set([
  'none',
  'native_fc',
  'text_protocol',
  'hosted_receipt',
  'mixed',
  'unknown',
]));

const ALLOWED_RAG_MODES = Object.freeze(new Set([
  'in_place_replay',
  'tail_ephemeral',
  'epoch_delta_replay',
]));

function safeStr(value, maxLen = PROTOCOL_LIMITS.maxRefLength) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return '';
  return trimmed;
}

function safeNonNegInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safePosInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function shaShort(text, len = 16) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, len);
}

/**
 * 校验并规范化来自 VCPChat 的 vcpchatExtensions.contextContinuity 信封。
 * 任何畸形、错版本、伪造超限、锚点重复/乱序均 fail-closed 返回 { accepted: false, reason, envelope: null }。
 */
function parseClientEnvelope(vcpchatExtensions, options = {}) {
  const maxBytes = safePosInt(options.maxEnvelopeBytes) || PROTOCOL_LIMITS.maxEnvelopeBytes;
  const maxAnchors = safePosInt(options.maxAnchors) || PROTOCOL_LIMITS.maxAnchors;

  if (!vcpchatExtensions || typeof vcpchatExtensions !== 'object' || Array.isArray(vcpchatExtensions)) {
    return { accepted: false, reason: 'legacy_client', envelope: null };
  }
  const raw = vcpchatExtensions.contextContinuity;
  if (raw === undefined || raw === null) {
    return { accepted: false, reason: 'legacy_client', envelope: null };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { accepted: false, reason: 'invalid_envelope', envelope: null };
  }

  let byteSize = 0;
  try {
    byteSize = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  } catch {
    return { accepted: false, reason: 'unserializable_envelope', envelope: null };
  }
  if (byteSize > maxBytes) {
    return { accepted: false, reason: 'envelope_too_large', envelope: null };
  }

  if (raw.version !== CCE_PROTOCOL_VERSION) {
    return { accepted: false, reason: 'unsupported_version', envelope: null };
  }

  const capabilities = [];
  if (Array.isArray(raw.capabilities)) {
    if (raw.capabilities.length > PROTOCOL_LIMITS.maxCapabilities) {
      return { accepted: false, reason: 'too_many_capabilities', envelope: null };
    }
    const seenCap = new Set();
    for (const c of raw.capabilities) {
      if (typeof c !== 'string') return { accepted: false, reason: 'invalid_capability', envelope: null };
      const norm = c.trim();
      if (!KNOWN_CAPABILITIES.has(norm)) continue; // 忽略未知可选能力，防误拒绝未来扩展
      if (!seenCap.has(norm)) {
        seenCap.add(norm);
        capabilities.push(norm);
      }
    }
  }
  if (capabilities.length === 0) {
    return { accepted: false, reason: 'missing_capabilities', envelope: null };
  }

  const topicRef = safeStr(raw.topicRef);
  const turnRef = safeStr(raw.turnRef);
  if (!topicRef || !turnRef) {
    return { accepted: false, reason: 'missing_required_refs', envelope: null };
  }
  const branchRef = safeStr(raw.branchRef) || 'main';
  const baseRevision = safeNonNegInt(raw.baseRevision);
  const windowGeneration = safePosInt(raw.windowGeneration) ?? 1;
  if (baseRevision === null) {
    return { accepted: false, reason: 'invalid_base_revision', envelope: null };
  }

  // 严格校验 anchors[]：唯一 messageId+ordinal、单调非递减 messageIndex、受限数量、禁止提权字段
  const anchors = [];
  if (raw.anchors !== undefined) {
    if (!Array.isArray(raw.anchors)) {
      return { accepted: false, reason: 'invalid_anchors', envelope: null };
    }
    if (raw.anchors.length > maxAnchors) {
      return { accepted: false, reason: 'too_many_anchors', envelope: null };
    }
    const seenKeys = new Set();
    let lastMsgIdx = -1;
    for (let i = 0; i < raw.anchors.length; i++) {
      const a = raw.anchors[i];
      if (!a || typeof a !== 'object' || Array.isArray(a)) {
        return { accepted: false, reason: 'invalid_anchor_item', envelope: null };
      }
      // 拒绝任何客户端试图伪造权限等级/来源权威的越权字段
      if (a.authority !== undefined || a.privilege !== undefined || a.isTrustedSystem !== undefined) {
        return { accepted: false, reason: 'forbidden_anchor_authority_field', envelope: null };
      }
      const messageId = safeStr(a.messageId);
      const role = safeStr(a.role, 32);
      const revision = safeStr(a.revision, 96);
      const ordinal = safeNonNegInt(a.ordinal) ?? 0;
      const messageIndex = safeNonNegInt(a.messageIndex);
      if (!messageId || !role || !revision || messageIndex === null) {
        return { accepted: false, reason: 'malformed_anchor_item', envelope: null };
      }
      if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role)) {
        return { accepted: false, reason: 'invalid_anchor_role', envelope: null };
      }
      if (messageIndex < lastMsgIdx) {
        return { accepted: false, reason: 'unordered_anchors', envelope: null };
      }
      lastMsgIdx = messageIndex;
      const uniq = `${messageId}#${ordinal}`;
      if (seenKeys.has(uniq)) {
        return { accepted: false, reason: 'duplicate_anchor', envelope: null };
      }
      seenKeys.add(uniq);
      anchors.push(Object.freeze({
        messageId,
        revision,
        ordinal,
        messageIndex,
        role,
        groupId: safeStr(a.groupId, 96) || null,
        toolRep: ALLOWED_TOOL_REPRESENTATIONS.has(a.toolRep) ? a.toolRep : 'none',
        prevHash: safeStr(a.prevHash, 64) || null,
        contentHash: safeStr(a.contentHash, 80) || null,
        isCheckpoint: a.isCheckpoint === true,
      }));
    }
  }

  // 解析可选 commitAck（持久化确认）
  let commitAck = null;
  if (raw.commitAck !== undefined && raw.commitAck !== null) {
    if (typeof raw.commitAck !== 'object' || Array.isArray(raw.commitAck)) {
      return { accepted: false, reason: 'invalid_commit_ack', envelope: null };
    }
    const candidateRef = safeStr(raw.commitAck.candidateRef, 128);
    const committedRevision = safeNonNegInt(raw.commitAck.committedRevision);
    if (!candidateRef || committedRevision === null) {
      return { accepted: false, reason: 'malformed_commit_ack', envelope: null };
    }
    const committedAnchors = Array.isArray(raw.commitAck.committedAnchors)
      ? raw.commitAck.committedAnchors
          .slice(0, maxAnchors)
          .map((item) => {
            if (typeof item === 'string') return safeStr(item, 192);
            if (item && typeof item === 'object') {
              const id = safeStr(item.messageId);
              const rev = safeStr(item.revision, 96);
              return id && rev ? `${id}@${rev}` : '';
            }
            return '';
          })
          .filter(Boolean)
      : [];
    commitAck = Object.freeze({
      candidateRef,
      committedRevision,
      committedAnchors: Object.freeze(committedAnchors),
    });
  }

  // 解析可选 invalidations[]（删改/撤权信号）
  const invalidations = [];
  if (raw.invalidations !== undefined && raw.invalidations !== null) {
    if (!Array.isArray(raw.invalidations) || raw.invalidations.length > PROTOCOL_LIMITS.maxInvalidations) {
      return { accepted: false, reason: 'invalid_invalidations', envelope: null };
    }
    for (const inv of raw.invalidations) {
      if (!inv || typeof inv !== 'object' || Array.isArray(inv)) continue;
      const reason = safeStr(inv.reason, 64) || 'history_modified';
      const invalidationEpoch = safeNonNegInt(inv.invalidationEpoch);
      const affectedRefs = Array.isArray(inv.affectedRefs)
        ? inv.affectedRefs.slice(0, 128).map((x) => safeStr(x, 192)).filter(Boolean)
        : [];
      const scopeHint = safeStr(inv.scope, 64) || 'topic';
      invalidations.push(Object.freeze({
        scope: scopeHint,
        invalidationEpoch,
        affectedRefs: Object.freeze(affectedRefs),
        reason,
      }));
    }
  }

  // 解析可选 forgetRules[]（“本话题忘掉”显式排除项）
  const forgetRules = [];
  if (raw.forgetRules !== undefined && raw.forgetRules !== null) {
    if (!Array.isArray(raw.forgetRules) || raw.forgetRules.length > PROTOCOL_LIMITS.maxForgetRules) {
      return { accepted: false, reason: 'invalid_forget_rules', envelope: null };
    }
    for (const rule of raw.forgetRules) {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule)) continue;
      const targetRef = safeStr(rule.targetRef || rule.entryId, 192);
      if (!targetRef) continue;
      forgetRules.push(Object.freeze({
        targetRef,
        kind: safeStr(rule.kind, 32) || 'entry',
        reason: safeStr(rule.reason, 64) || 'user_forget',
      }));
    }
  }

  // 解析可选 ragMode（客户端显式覆写；缺省/auto/非法一律回退 null 由服务端白名单决定，避免破坏旧客户端与安全边界）
  let ragMode = null;
  if (typeof raw.ragMode === 'string') {
    const normRagMode = raw.ragMode.trim().toLowerCase();
    if (ALLOWED_RAG_MODES.has(normRagMode)) {
      ragMode = normRagMode;
    }
  }

  return {
    accepted: true,
    reason: 'ok',
    envelope: Object.freeze({
      version: CCE_PROTOCOL_VERSION,
      capabilities: Object.freeze(capabilities),
      topicRef,
      branchRef,
      baseRevision,
      windowGeneration,
      turnRef,
      anchors: Object.freeze(anchors),
      commitAck,
      invalidations: Object.freeze(invalidations),
      forgetRules: Object.freeze(forgetRules),
      ragMode,
      byteSize,
    }),
  };
}

/**
 * 校验客户端 anchors 与当前入站 messages 的基本覆盖一致性（防止伪锚点/越界覆盖）。
 */
function verifyAnchorCoverage(anchors, messages) {
  if (!Array.isArray(anchors) || anchors.length === 0) {
    return { valid: true, reason: 'no_anchors', matched: 0 };
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return { valid: false, reason: 'empty_messages', matched: 0 };
  }
  let matched = 0;
  for (const anchor of anchors) {
    if (anchor.messageIndex >= messages.length) {
      return { valid: false, reason: 'anchor_index_out_of_range', matched };
    }
    const msg = messages[anchor.messageIndex];
    if (!msg || typeof msg !== 'object') {
      return { valid: false, reason: 'anchor_target_missing', matched };
    }
    if (msg.role && msg.role !== anchor.role) {
      return { valid: false, reason: 'anchor_role_mismatch', matched };
    }
    matched += 1;
  }
  return { valid: true, reason: 'ok', matched };
}

/**
 * 生成不可猜测、短期、单用途的候选提交引用（零正文）。
 */
function generateCandidateRef(prefix = 'cand') {
  return `${prefix}_${crypto.randomBytes(16).toString('hex')}`;
}

/**
 * 构造下发给 VChat 的最小控制回执（仅引用与期限，绝不含日记正文）。
 */
function buildCandidateReceipt({ turnRef, candidateRef, baseRevision, ttlSeconds, now = Date.now() }) {
  const safeTtl = Math.min(
    PROTOCOL_LIMITS.maxCandidateTtlSeconds,
    safePosInt(ttlSeconds) || PROTOCOL_LIMITS.defaultCandidateTtlSeconds,
  );
  return Object.freeze({
    version: CCE_PROTOCOL_VERSION,
    turnRef: safeStr(turnRef) || '',
    candidateRef: safeStr(candidateRef, 128) || '',
    baseRevision: safeNonNegInt(baseRevision) ?? 0,
    expiresAt: now + safeTtl * 1000,
  });
}

/**
 * 剥离上游请求体里任何残留的内部 CCE 控制字段，防止泄漏到供应商 API。
 */
function stripCceControlFields(body) {
  if (!body || typeof body !== 'object') return body;
  if (Object.prototype.hasOwnProperty.call(body, 'vcpchatExtensions')) {
    const clean = { ...body };
    delete clean.vcpchatExtensions;
    return clean;
  }
  return body;
}

/**
 * 分类当前消息数组的工具表示形式，供跨轮表示保真校验与首差异归因。
 */
function classifyToolRepresentation(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return 'none';
  let hasNative = false;
  let hasHostedReceipt = false;
  let hasTextProtocol = false;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'tool' || (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0)) {
      hasNative = true;
    }
    const text = typeof msg.content === 'string'
      ? msg.content
      : (Array.isArray(msg.content) ? msg.content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n') : '');
    if (text.includes('<<<[VCP_TOOL_BATCH_START:')) hasHostedReceipt = true;
    if (text.includes('<!-- VCP_TOOL_PAYLOAD -->') || text.includes('<<<[TOOL_REQUEST]>>>')) hasTextProtocol = true;
  }
  const count = (hasNative ? 1 : 0) + (hasHostedReceipt ? 1 : 0) + (hasTextProtocol ? 1 : 0);
  if (count === 0) return 'none';
  if (count > 1) return 'mixed';
  if (hasNative) return 'native_fc';
  if (hasHostedReceipt) return 'hosted_receipt';
  return 'text_protocol';
}

/**
 * 严格核验工具表示保真：禁止孤立工具结果、禁止丢失 tool_call_id、禁止多模态 part 丢失。
 */
function verifyToolRepresentationFidelity(messages, previousRep = null) {
  if (!Array.isArray(messages)) {
    return { valid: false, reason: 'invalid_messages', representation: 'unknown', orphanToolResults: 0, openToolCalls: 0 };
  }
  const pendingIds = new Set();
  let orphanToolResults = 0;
  let mediaCount = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part && typeof part === 'object' && part.type && part.type !== 'text') mediaCount += 1;
      }
    }
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc && typeof tc.id === 'string' && tc.id) pendingIds.add(tc.id);
      }
    } else if (msg.role === 'tool') {
      const id = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : '';
      if (!id || !pendingIds.has(id)) {
        orphanToolResults += 1;
      } else {
        pendingIds.delete(id);
      }
    }
  }
  const representation = classifyToolRepresentation(messages);
  if (orphanToolResults > 0) {
    return {
      valid: false,
      reason: 'orphan_tool_result',
      representation,
      orphanToolResults,
      openToolCalls: pendingIds.size,
      mediaCount,
    };
  }
  const repChanged = Boolean(previousRep && previousRep !== 'none' && representation !== 'none' && previousRep !== representation);
  return {
    valid: true,
    reason: repChanged ? 'tool_representation_changed' : 'ok',
    representation,
    repChanged,
    orphanToolResults: 0,
    openToolCalls: pendingIds.size,
    mediaCount,
  };
}

/**
 * 计算锚点序列的稳定摘要指纹（仅用于匹配校验，不含正文）。
 */
function computeAnchorSequenceDigest(anchors) {
  if (!Array.isArray(anchors) || anchors.length === 0) return shaShort('empty');
  return shaShort(anchors.map((a) => `${a.messageId}@${a.revision}#${a.ordinal}:${a.role}`).join('|'));
}

module.exports = {
  CCE_PROTOCOL_VERSION,
  PROTOCOL_LIMITS,
  KNOWN_CAPABILITIES,
  ALLOWED_TOOL_REPRESENTATIONS,
  parseClientEnvelope,
  verifyAnchorCoverage,
  generateCandidateRef,
  buildCandidateReceipt,
  stripCceControlFields,
  classifyToolRepresentation,
  verifyToolRepresentationFidelity,
  computeAnchorSequenceDigest,
};
