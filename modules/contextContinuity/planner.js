'use strict';

/**
 * Context Continuity Engine (CCE) — P2-A 同轮统一出站规划内核（纯函数）
 *
 * 契约（对应 docs/CONTEXT_CONTINUITY_ENGINE.md §11 & §19.2）：
 * - 规划点位于「权限门控 + 媒体投影 + Tavern + 压缩/断点拼接」之后、最终预算与序列化之前。
 * - 纯函数、零 I/O、零副作用：绝不重新执行工具、插件、检索、摘要或网络请求，绝不修改原输入对象。
 * - 强制守卫：工具授权不可复活、角色层级守恒、原生 tool_calls ↔ tool 事务原子性、多模态与 cache_control 保真、
 *   receipts WeakMap 与非索引数组元数据保真、多备选模型兼容性、预算复核回退与最多 1 次重规划护栏。
 * - features.loopAppend=false 时 O(1) 原对象直通（零行为变化）。
 */

const { snapshotRequest, compareSnapshots } = require('./fingerprint');

const CONTROLLED_PLAN_REASONS = Object.freeze(new Set([
  'loop_append_disabled',
  'cold_start',
  'prefix_preserved',
  'append_preserved',
  'tools_changed',
  'tool_choice_changed',
  'system_changed',
  'history_modified',
  'required_rewrite',
  'window_splice',
  'budget_trim',
  'policy_revoked',
  'multi_model_fallback',
  'budget_exceeded',
  'replan_limit_reached',
  'candidate_rejected_tool_auth',
  'candidate_rejected_role_hierarchy',
  'candidate_rejected_unpaired_tools',
  'candidate_rejected_media_loss',
  'candidate_rejected_cache_control_loss',
  'unpaired_tool_group',
  'invalid_body',
]));

const SYSTEM_ROLES = new Set(['system', 'developer']);
const HOST_TRAY_HEADER_PREFIX = '[系统提示:]';

function isHostTrayContent(content) {
  if (typeof content !== 'string') return false;
  return content.startsWith(`${HOST_TRAY_HEADER_PREFIX}\n`)
    || content.startsWith(`${HOST_TRAY_HEADER_PREFIX}\r\n`);
}

function isRelocatableSystemTrayMessage(msg) {
  return Boolean(msg && msg.role === 'system' && isHostTrayContent(msg.content));
}

function countLeadingStaticSystemMessages(messages) {
  let count = 0;
  while (
    count < messages.length
    && SYSTEM_ROLES.has(messages[count]?.role)
    && !isRelocatableSystemTrayMessage(messages[count])
  ) {
    count += 1;
  }
  return count;
}

function preserveArrayMetadata(source, target) {
  if (!Array.isArray(source) || !Array.isArray(target) || source === target) {
    return target;
  }
  const descriptors = Object.getOwnPropertyDescriptors(source);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key === 'string' && /^(?:length|\d+)$/.test(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(target, key)) {
      Object.defineProperty(target, key, descriptors[key]);
    }
  }
  return target;
}

function preserveReceipts(sourceMessages, targetMessages, receipts) {
  if (!receipts || typeof receipts.has !== 'function' || !Array.isArray(sourceMessages) || !Array.isArray(targetMessages)) {
    return;
  }
  const len = Math.min(sourceMessages.length, targetMessages.length);
  for (let i = 0; i < len; i++) {
    const src = sourceMessages[i];
    const dst = targetMessages[i];
    if (src && dst && src !== dst && receipts.has(src)) {
      receipts.set(dst, receipts.get(src));
    }
  }
}

function extractToolNames(body) {
  const ordered = [];
  const set = new Set();
  if (Array.isArray(body?.tools)) {
    for (const tool of body.tools) {
      const raw = tool?.function?.name || tool?.name || '';
      const name = String(raw).trim().toLowerCase();
      if (!name) continue;
      ordered.push(name);
      set.add(name);
    }
  }
  if (Array.isArray(body?.functions)) {
    for (const fn of body.functions) {
      const name = String(fn?.name || '').trim().toLowerCase();
      if (!name) continue;
      ordered.push(name);
      set.add(name);
    }
  }
  return { ordered, set };
}

function normalizeAllowedTools(allowedTools) {
  if (!allowedTools) return null;
  if (allowedTools instanceof Set) {
    const out = new Set();
    for (const item of allowedTools) {
      const name = String(item || '').trim().toLowerCase();
      if (name) out.add(name);
    }
    return out;
  }
  if (Array.isArray(allowedTools)) {
    const out = new Set();
    for (const item of allowedTools) {
      const name = String(item || '').trim().toLowerCase();
      if (name) out.add(name);
    }
    return out;
  }
  return null;
}

/**
 * 校验原生 assistant.tool_calls ↔ tool 事务配对完整性。
 * 区分：
 * - hasTrailingUnclosedToolGroup：末尾尚未追加 tool 回执（常见于执行工具后、buildNativeToolMessages 前）
 * - hasInteriorUnclosedToolGroup：对话中段出现未闭合或被打断的 tool_calls（严禁出现）
 */
function inspectToolCallPairs(messages) {
  const result = {
    pairCount: 0,
    hasTrailingUnclosedToolGroup: false,
    hasInteriorUnclosedToolGroup: false,
    duplicateIds: [],
    orphanToolIndices: [],
    unclosedAssistantIndices: [],
  };
  if (!Array.isArray(messages)) return result;

  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    if (msg?.role === 'tool') {
      result.orphanToolIndices.push(i);
      i += 1;
      continue;
    }
    if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const expected = new Set();
      let hasInvalidOrDup = false;
      for (const call of msg.tool_calls) {
        const id = typeof call?.id === 'string' && call.id.trim() ? call.id : null;
        if (!id || expected.has(id)) {
          hasInvalidOrDup = true;
          if (id) result.duplicateIds.push(id);
        } else {
          expected.add(id);
        }
      }

      let j = i + 1;
      const seen = new Set();
      while (j < messages.length && messages[j]?.role === 'tool') {
        const callId = typeof messages[j]?.tool_call_id === 'string' ? messages[j].tool_call_id : null;
        if (!callId || !expected.has(callId)) {
          result.orphanToolIndices.push(j);
        } else if (seen.has(callId)) {
          hasInvalidOrDup = true;
          result.duplicateIds.push(callId);
        } else {
          seen.add(callId);
        }
        j += 1;
      }

      const closed = !hasInvalidOrDup && expected.size === msg.tool_calls.length && seen.size === expected.size;
      if (closed) {
        result.pairCount += expected.size;
      } else {
        result.unclosedAssistantIndices.push(i);
        if (j === messages.length) {
          result.hasTrailingUnclosedToolGroup = true;
        } else {
          result.hasInteriorUnclosedToolGroup = true;
        }
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return result;
}

function isValidToolTransactionBoundary(messages) {
  const report = inspectToolCallPairs(messages);
  return (
    !report.hasTrailingUnclosedToolGroup
    && !report.hasInteriorUnclosedToolGroup
    && report.duplicateIds.length === 0
    && report.orphanToolIndices.length === 0
  );
}

function inspectMediaAndCache(messages) {
  let mediaCount = 0;
  let cacheControlCount = 0;
  if (!Array.isArray(messages)) return { mediaCount, cacheControlCount };
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.cache_control) cacheControlCount += 1;
    const content = msg.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'image_url' || part.type === 'input_audio') {
          mediaCount += 1;
        }
        if (part.cache_control) cacheControlCount += 1;
      }
    } else if (content && typeof content === 'object' && content.cache_control) {
      cacheControlCount += 1;
    }
  }
  return { mediaCount, cacheControlCount };
}

function hasRoleHierarchyViolation(baseMessages, candidateMessages) {
  if (!Array.isArray(baseMessages) || !Array.isArray(candidateMessages)) return false;

  // 1. 前导静态 system/developer 区间必须严格按原下标守恒（禁删、禁减、禁增、禁降、禁挪）
  const baseLeadingSys = countLeadingStaticSystemMessages(baseMessages);
  const candLeadingSys = countLeadingStaticSystemMessages(candidateMessages);
  if (baseLeadingSys !== candLeadingSys) return true;

  // 2. 非前导区仅允许已存在于 base 中的宿主 system 托盘（[系统提示:]）整体重定位/合并或空壳回收；
  //    严禁无源新增非前导 system、严禁将 user/assistant/tool 升格为 system、严禁把 system 托盘降级为非系统角色，
  //    且非托盘的普通 system/developer 消息仍严格按位守恒。
  const baseTail = baseMessages.slice(baseLeadingSys);
  const candTail = candidateMessages.slice(candLeadingSys);

  const baseNonSystemContents = new Set();
  const baseTraySysContents = new Set();
  const baseRest = [];
  let baseTraySysCount = 0;
  let baseNonSysTrayCount = 0;
  for (const msg of baseTail) {
    if (isRelocatableSystemTrayMessage(msg)) {
      baseTraySysCount += 1;
      baseTraySysContents.add(msg.content);
      continue;
    }
    if (msg && !SYSTEM_ROLES.has(msg.role)) {
      if (typeof msg.content === 'string') {
        baseNonSystemContents.add(msg.content);
        if (isHostTrayContent(msg.content)) baseNonSysTrayCount += 1;
      }
    }
    baseRest.push(msg);
  }

  const candRest = [];
  let candTraySysCount = 0;
  let candNonSysTrayCount = 0;
  for (const msg of candTail) {
    if (isRelocatableSystemTrayMessage(msg)) {
      // 严禁把原本非 system 角色的消息借壳升格为 system 托盘
      if (baseNonSystemContents.has(msg.content)) return true;
      candTraySysCount += 1;
      continue;
    }
    if (msg && !SYSTEM_ROLES.has(msg.role) && typeof msg.content === 'string') {
      // 严禁把原有 system 托盘降级为非系统角色
      if (baseTraySysContents.has(msg.content)) return true;
      if (isHostTrayContent(msg.content)) candNonSysTrayCount += 1;
    }
    candRest.push(msg);
  }

  // 非前导 system 托盘数量守恒：无源禁生、有源禁膨胀；若归零则绝不允许转化为非系统托盘
  if (baseTraySysCount === 0) {
    if (candTraySysCount > 0) return true;
  } else {
    if (candTraySysCount > baseTraySysCount) return true;
    if (candTraySysCount === 0 && candNonSysTrayCount > baseNonSysTrayCount) return true;
  }

  // 3. 剥离合法重定位的宿主 system 托盘后，剩余消息序列严格按角色层级守恒
  const minLen = Math.min(baseRest.length, candRest.length);
  for (let i = 0; i < minLen; i++) {
    const br = baseRest[i]?.role;
    const cr = candRest[i]?.role;
    if (!br || !cr || br === cr) continue;
    const baseSys = SYSTEM_ROLES.has(br);
    const candSys = SYSTEM_ROLES.has(cr);
    // 严禁把 system/developer 降级为非系统角色，或把 user/tool/assistant 升格为系统角色
    if (baseSys !== candSys) return true;
  }
  for (let i = minLen; i < baseRest.length; i++) {
    if (SYSTEM_ROLES.has(baseRest[i]?.role)) return true;
  }
  for (let i = minLen; i < candRest.length; i++) {
    if (SYSTEM_ROLES.has(candRest[i]?.role)) return true;
  }

  return false;
}

function addReason(reasons, code) {
  const safe = CONTROLLED_PLAN_REASONS.has(code) ? code : 'required_rewrite';
  if (!reasons.includes(safe)) reasons.push(safe);
}

function evaluateCandidateSafety(baseBody, candidateBody, allowedSet) {
  const baseTools = extractToolNames(baseBody);
  const candTools = extractToolNames(candidateBody);
  // 1. 授权不可复活：若存在 allowedSet，候选不得出现白名单外的工具；否则不得多于 baseBody
  const limitSet = allowedSet || baseTools.set;
  for (const name of candTools.set) {
    if (!limitSet.has(name)) {
      return { ok: false, reason: 'candidate_rejected_tool_auth' };
    }
  }

  // 2. 角色层级守恒
  if (hasRoleHierarchyViolation(baseBody.messages, candidateBody.messages)) {
    return { ok: false, reason: 'candidate_rejected_role_hierarchy' };
  }

  // 3. 工具事务配对不得被候选中段拆坏或引入重复/孤立 ID
  const basePairs = inspectToolCallPairs(baseBody.messages);
  const candPairs = inspectToolCallPairs(candidateBody.messages);
  if (
    candPairs.hasInteriorUnclosedToolGroup
    || candPairs.duplicateIds.length > basePairs.duplicateIds.length
    || candPairs.orphanToolIndices.length > basePairs.orphanToolIndices.length
    || (basePairs.pairCount > 0 && candPairs.pairCount < basePairs.pairCount)
  ) {
    return { ok: false, reason: 'candidate_rejected_unpaired_tools' };
  }

  // 4. 多模态块与 cache_control 断点不得丢失
  const baseMeta = inspectMediaAndCache(baseBody.messages);
  const candMeta = inspectMediaAndCache(candidateBody.messages);
  if (candMeta.mediaCount < baseMeta.mediaCount) {
    return { ok: false, reason: 'candidate_rejected_media_loss' };
  }
  if (candMeta.cacheControlCount < baseMeta.cacheControlCount) {
    return { ok: false, reason: 'candidate_rejected_cache_control_loss' };
  }

  return { ok: true, reason: null };
}

function checkBudgetOver(checkBudget, body) {
  if (typeof checkBudget !== 'function') return false;
  const out = checkBudget(body);
  if (out === true) return true;
  if (out && typeof out === 'object' && out.over === true) return true;
  return false;
}

function buildBindings(body, baseRevision, toolPairs, mediaCache, diff = null) {
  const tools = extractToolNames(body);
  return {
    messageCount: Array.isArray(body?.messages) ? body.messages.length : 0,
    toolCount: tools.ordered.length,
    toolCallPairs: toolPairs.pairCount,
    hasTrailingUnclosedToolGroup: toolPairs.hasTrailingUnclosedToolGroup,
    hasInteriorUnclosedToolGroup: toolPairs.hasInteriorUnclosedToolGroup,
    orphanToolCount: toolPairs.orphanToolIndices.length,
    mediaCount: mediaCache.mediaCount,
    cacheControlCount: mediaCache.cacheControlCount,
    baseRevision,
    comparison: diff ? diff.comparison : 'cold',
    verifiedCommonBytes: diff ? diff.verifiedCommonBytes : 0,
    firstDiff: diff ? diff.firstDiff : null,
  };
}

/**
 * 统一出站规划纯函数。
 * @param {object} projectedBody - 已完成权限门控、媒体投影、Tavern 与压缩/断点拼接的出站请求体
 * @param {object} [ctx]
 * @returns {{
 *   body: object,
 *   disposition: 'passthrough'|'preserved'|'rebased'|'required_rewrite'|'budget_fallback',
 *   reasons: string[],
 *   bindings: object,
 *   baseRevision: number,
 *   prefixPreserved: boolean|null,
 *   replanned: boolean,
 * }}
 */
function planOutboundRequest(projectedBody, ctx = {}) {
  const reasons = [];
  const baseRevision = Number.isSafeInteger(ctx.baseRevision) && ctx.baseRevision >= 0 ? ctx.baseRevision : 0;
  const alreadyReplanned = Boolean(ctx.replanned);

  if (!projectedBody || typeof projectedBody !== 'object' || !Array.isArray(projectedBody.messages)) {
    addReason(reasons, 'invalid_body');
    return {
      body: projectedBody,
      disposition: 'passthrough',
      reasons,
      bindings: {
        messageCount: 0,
        toolCount: 0,
        toolCallPairs: 0,
        hasTrailingUnclosedToolGroup: false,
        hasInteriorUnclosedToolGroup: false,
        orphanToolCount: 0,
        mediaCount: 0,
        cacheControlCount: 0,
        baseRevision,
        comparison: 'cold',
        verifiedCommonBytes: 0,
        firstDiff: null,
      },
      baseRevision,
      prefixPreserved: null,
      replanned: alreadyReplanned,
    };
  }

  // 默认关闭时严格 O(1) 原对象直通，零遍历改写、零分配
  if (ctx.enabled !== true) {
    addReason(reasons, 'loop_append_disabled');
    return {
      body: projectedBody,
      disposition: 'passthrough',
      reasons,
      bindings: {
        messageCount: projectedBody.messages.length,
        toolCount: extractToolNames(projectedBody).ordered.length,
        toolCallPairs: 0,
        hasTrailingUnclosedToolGroup: false,
        hasInteriorUnclosedToolGroup: false,
        orphanToolCount: 0,
        mediaCount: 0,
        cacheControlCount: 0,
        baseRevision,
        comparison: 'cold',
        verifiedCommonBytes: 0,
        firstDiff: null,
      },
      baseRevision,
      prefixPreserved: null,
      replanned: alreadyReplanned,
    };
  }

  const allowedSet = normalizeAllowedTools(ctx.allowedTools);
  const hasMultiFallback = Array.isArray(ctx.modelFallbackCandidates) && ctx.modelFallbackCandidates.length > 1;
  const hasCandidate = ctx.candidateBody && typeof ctx.candidateBody === 'object' && ctx.candidateBody !== projectedBody;

  let chosenBody = projectedBody;
  let disposition = 'preserved';

  if (alreadyReplanned) {
    addReason(reasons, 'replan_limit_reached');
  } else if (hasCandidate) {
    if (hasMultiFallback) {
      // 存在多备选模型回退时，拒绝依赖特定模型历史的候选优化，防止把 A 计划复用到 B
      addReason(reasons, 'multi_model_fallback');
    } else {
      const safety = evaluateCandidateSafety(projectedBody, ctx.candidateBody, allowedSet);
      if (safety.ok) {
        chosenBody = ctx.candidateBody;
        preserveArrayMetadata(projectedBody.messages, chosenBody.messages);
        preserveReceipts(projectedBody.messages, chosenBody.messages, ctx.receipts);
      } else {
        addReason(reasons, safety.reason);
        disposition = 'required_rewrite';
      }
    }
  } else if (hasMultiFallback) {
    addReason(reasons, 'multi_model_fallback');
  }

  // 预算复核：越界则先撤销可选优化，退回原生 projectedBody
  if (checkBudgetOver(ctx.checkBudget, chosenBody)) {
    addReason(reasons, 'budget_exceeded');
    if (chosenBody !== projectedBody) {
      chosenBody = projectedBody;
    }
    disposition = 'budget_fallback';
  }

  const toolPairs = inspectToolCallPairs(chosenBody.messages);
  const mediaCache = inspectMediaAndCache(chosenBody.messages);
  if (toolPairs.hasInteriorUnclosedToolGroup || toolPairs.orphanToolIndices.length > 0 || toolPairs.duplicateIds.length > 0) {
    addReason(reasons, 'unpaired_tool_group');
  }

  // 与上一已确认成功跳基线核对前缀保留情况
  let diff = null;
  let prefixPreserved = null;
  const prevSnap = ctx.previousSnapshot || null;
  if (prevSnap && typeof prevSnap === 'object') {
    const currSnap = snapshotRequest(chosenBody, {
      blockBytes: ctx.blockBytes,
      maxScanBytesPerHop: ctx.maxScanBytesPerHop,
    });
    diff = compareSnapshots(prevSnap, currSnap);
    if (diff.comparison === 'equal' || diff.comparison === 'append') {
      prefixPreserved = !diff.toolsChanged && !diff.toolChoiceChanged && !diff.systemChanged;
      if (prefixPreserved) {
        addReason(reasons, diff.comparison === 'append' ? 'append_preserved' : 'prefix_preserved');
      }
    } else {
      prefixPreserved = false;
    }

    if (diff.toolsChanged) addReason(reasons, 'tools_changed');
    if (diff.toolChoiceChanged) addReason(reasons, 'tool_choice_changed');
    if (diff.systemChanged) addReason(reasons, 'system_changed');

    if (ctx.reason && CONTROLLED_PLAN_REASONS.has(ctx.reason)) {
      addReason(reasons, ctx.reason);
      if (disposition === 'preserved' && !prefixPreserved) {
        disposition = ctx.reason === 'required_rewrite' ? 'required_rewrite' : 'rebased';
      }
    } else if (!prefixPreserved && disposition === 'preserved') {
      addReason(reasons, 'history_modified');
      disposition = 'rebased';
    }
  } else {
    addReason(reasons, 'cold_start');
    if (ctx.reason && CONTROLLED_PLAN_REASONS.has(ctx.reason)) {
      addReason(reasons, ctx.reason);
    }
  }

  // 保证返回体仍保留原非索引元数据
  if (chosenBody !== projectedBody) {
    preserveArrayMetadata(projectedBody.messages, chosenBody.messages);
  }

  return {
    body: chosenBody,
    disposition,
    reasons,
    bindings: buildBindings(chosenBody, baseRevision, toolPairs, mediaCache, diff),
    baseRevision,
    prefixPreserved,
    replanned: alreadyReplanned || chosenBody !== projectedBody && ctx.markReplanned === true,
  };
}

module.exports = {
  CONTROLLED_PLAN_REASONS,
  preserveArrayMetadata,
  preserveReceipts,
  extractToolNames,
  inspectToolCallPairs,
  isValidToolTransactionBoundary,
  inspectMediaAndCache,
  hasRoleHierarchyViolation,
  planOutboundRequest,
};
