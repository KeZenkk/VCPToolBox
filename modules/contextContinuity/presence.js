'use strict';

/**
 * Context Continuity Engine (CCE) — P3-C 记忆存在性引擎与跨轮防重复/防复活
 *
 * 硬契约（见 docs/CONTEXT_CONTINUITY_ENGINE.md §9.3 & §20.4）：
 * - 不是简单的 seen 集合：每条记录维护
 *   (entryId, revision, representation, generation, survivingBinding, lastFullHop, lastPointerHop)。
 * - representation ∈ {'full', 'excerpt', 'pointer', 'absent'}。
 * - 必须能在「本次将发送的有效窗口」中证实绑定幸存；切窗、压缩、预算裁剪或 REWIND 后从最终幸存绑定重建存在表。
 * - 摘要（如 <context_checkpoint>）与指针绝不能替代原文存在证明。
 * - 同路径改版（revision 变化）立即可见；删除与撤权清除旧存在项与派生物，严禁旧记忆复活。
 * - 远距离且高相关时按检索分数、距离与所需细节决定唤醒重注，不硬编码轮数。
 */

const { extractTrustedSegments } = require('./segments');
const { isValidToolTransactionBoundary, preserveArrayMetadata, preserveReceipts } = require('./planner');
const { RAG_DELTA_TAG, RAG_DELTA_END_TAG } = require('./memoryProjection');

const REPRESENTATIONS = Object.freeze(new Set(['full', 'excerpt', 'pointer', 'absent']));
const DEFAULT_MAX_PRESENCE_ENTRIES = 256;

function normalizePresenceMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!v || typeof v !== 'object' || typeof v.entryId !== 'string') continue;
    const rep = REPRESENTATIONS.has(v.representation) ? v.representation : 'absent';
    out[k] = {
      entryId: v.entryId,
      revision: typeof v.revision === 'string' ? v.revision : '',
      scopeHash: typeof v.scopeHash === 'string' ? v.scopeHash : '',
      representation: rep,
      generation: Number.isSafeInteger(v.generation) && v.generation >= 1 ? v.generation : 1,
      survivingBinding: v.survivingBinding && typeof v.survivingBinding === 'object'
        ? {
            messageIndex: v.survivingBinding.messageIndex,
            part: v.survivingBinding.part,
            start: v.survivingBinding.start,
            end: v.survivingBinding.end,
            role: v.survivingBinding.role,
            segmentId: v.survivingBinding.segmentId || null,
          }
        : null,
      lastFullHop: Number.isSafeInteger(v.lastFullHop) && v.lastFullHop >= 0 ? v.lastFullHop : 0,
      lastPointerHop: Number.isSafeInteger(v.lastPointerHop) && v.lastPointerHop >= 0 ? v.lastPointerHop : 0,
      expiresAt: Number.isFinite(v.expiresAt) ? v.expiresAt : null,
      allowCoexist: Boolean(v.allowCoexist),
    };
  }
  return out;
}

function toSet(input) {
  if (!input) return null;
  if (input instanceof Set) return input;
  if (Array.isArray(input)) return new Set(input.filter((x) => typeof x === 'string' && x));
  return null;
}

/**
 * 在本次即将发送的有效消息窗口上重建并核验记忆存在性表（§9.3）。
 * 绝不沿用上一轮的“曾经见过”当成本轮“仍然存在”。
 */
function reconcileWindowPresence({
  messages = [],
  previousPresence = null,
  extractedSegments = null,
  generation = 1,
  hop = 1,
  now = Date.now(),
  ancestorMessageCount = null,
  windowRebuilt = false,
  revokedEntryIds = null,
  revokedScopeHashes = null,
  excerptEntryIds = null,
  pointerEntryIds = null,
  maxEntries = DEFAULT_MAX_PRESENCE_ENTRIES,
} = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const extracted = extractedSegments || extractTrustedSegments(list);
  const prev = normalizePresenceMap(previousPresence);
  const revokedIds = toSet(revokedEntryIds);
  const revokedScopes = toSet(revokedScopeHashes);
  const excerptIds = toSet(excerptEntryIds);
  const pointerIds = toSet(pointerEntryIds);
  const hasCheckpoints = Array.isArray(extracted.checkpointRecords) && extracted.checkpointRecords.length > 0;

  const next = {};
  const updated = [];
  const duplicates = [];
  const revoked = [];
  const revokedSeen = new Set();
  const expired = [];
  const downgraded = [];

  // 1. 收集本次窗口中真实幸存的全文记忆绑定（按出现顺序保留首个稳定前缀绑定，后部同版本记冗余）
  const liveByEntryId = new Map();
  for (let i = 0; i < extracted.memoryOccurrences.length; i++) {
    const occ = extracted.memoryOccurrences[i];
    if (revokedIds?.has(occ.entryId) || revokedScopes?.has(occ.scopeHash)) {
      if (!revokedSeen.has(occ.entryId)) {
        revokedSeen.add(occ.entryId);
        revoked.push({ entryId: occ.entryId, scopeHash: occ.scopeHash, reason: 'revoked_live_blocked' });
      }
      continue;
    }
    const existingLive = liveByEntryId.get(occ.entryId);
    if (!existingLive) {
      liveByEntryId.set(occ.entryId, occ);
    } else if (existingLive.revision === occ.revision && existingLive.scopeHash === occ.scopeHash) {
      duplicates.push({
        entryId: occ.entryId,
        revision: occ.revision,
        scopeHash: occ.scopeHash,
        primaryMessageIndex: existingLive.messageIndex,
        duplicateMessageIndex: occ.messageIndex,
        duplicateRole: occ.role,
        duplicateSegmentId: occ.segmentId,
      });
    } else {
      // 同 entryId 在本窗口内出现更新版本：以最新出现版本为准并标明更新
      updated.push({
        entryId: occ.entryId,
        oldRevision: existingLive.revision,
        newRevision: occ.revision,
        scopeChanged: existingLive.scopeHash !== occ.scopeHash,
      });
      liveByEntryId.set(occ.entryId, occ);
    }
  }

  // 2. 先核验上轮既有存在项在本次窗口中的真实命运
  for (const [entryId, oldRec] of Object.entries(prev)) {
    if (revokedIds?.has(entryId) || revokedScopes?.has(oldRec.scopeHash)) {
      if (!revokedSeen.has(entryId)) {
        revokedSeen.add(entryId);
        revoked.push({ entryId, scopeHash: oldRec.scopeHash, reason: 'policy_revoked' });
      }
      continue;
    }
    if (oldRec.expiresAt !== null && now >= oldRec.expiresAt) {
      expired.push({ entryId, expiresAt: oldRec.expiresAt });
      next[entryId] = {
        ...oldRec,
        representation: 'absent',
        survivingBinding: null,
        generation,
      };
      continue;
    }

    const live = liveByEntryId.get(entryId);
    if (live) {
      const versionChanged = oldRec.revision !== live.revision || oldRec.scopeHash !== live.scopeHash;
      if (versionChanged) {
        updated.push({
          entryId,
          oldRevision: oldRec.revision,
          newRevision: live.revision,
          scopeChanged: oldRec.scopeHash !== live.scopeHash,
        });
      }
      next[entryId] = {
        entryId,
        revision: live.revision,
        scopeHash: live.scopeHash,
        representation: 'full',
        generation,
        survivingBinding: {
          messageIndex: live.messageIndex,
          part: live.part,
          start: live.start,
          end: live.end,
          role: live.role,
          segmentId: live.segmentId || null,
        },
        lastFullHop: hop,
        lastPointerHop: oldRec.lastPointerHop,
        expiresAt: oldRec.expiresAt,
        allowCoexist: oldRec.allowCoexist,
      };
      liveByEntryId.delete(entryId);
      continue;
    }

    // 本次窗口中找不到该条目的真实全文绑定：绝不保留 full 幻觉！
    const invalidatedByRewind = Number.isSafeInteger(ancestorMessageCount)
      && oldRec.survivingBinding
      && oldRec.survivingBinding.messageIndex >= ancestorMessageCount;

    let downgradedRep = 'absent';
    if (!invalidatedByRewind) {
      if (pointerIds?.has(entryId)) {
        downgradedRep = 'pointer';
      } else if (excerptIds?.has(entryId) || (windowRebuilt && hasCheckpoints && oldRec.representation === 'full')) {
        // 切窗/压缩后仅余检查点摘要时降为 excerpt（明确不是全文证明）
        downgradedRep = 'excerpt';
      }
    }

    if (oldRec.representation === 'full') {
      downgraded.push({
        entryId,
        from: oldRec.representation,
        to: downgradedRep,
        reason: invalidatedByRewind ? 'rewind' : (windowRebuilt ? 'window_rebuilt' : 'missing_from_window'),
      });
    }

    next[entryId] = {
      ...oldRec,
      representation: downgradedRep,
      survivingBinding: null,
      generation,
      lastPointerHop: (downgradedRep === 'pointer' || downgradedRep === 'excerpt') ? hop : oldRec.lastPointerHop,
    };
  }

  // 3. 登记本次窗口新出现的真实全文记忆条目
  for (const [entryId, live] of liveByEntryId.entries()) {
    next[entryId] = {
      entryId,
      revision: live.revision,
      scopeHash: live.scopeHash,
      representation: 'full',
      generation,
      survivingBinding: {
        messageIndex: live.messageIndex,
        part: live.part,
        start: live.start,
        end: live.end,
        role: live.role,
        segmentId: live.segmentId || null,
      },
      lastFullHop: hop,
      lastPointerHop: 0,
      expiresAt: null,
      allowCoexist: false,
    };
  }

  // 4. 有界配额裁切：优先保留 full 幸存绑定，其次最近活跃条目，杜绝无界增长
  const keys = Object.keys(next);
  const cap = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_PRESENCE_ENTRIES;
  let prunedCount = 0;
  if (keys.length > cap) {
    keys.sort((a, b) => {
      const ra = next[a];
      const rb = next[b];
      const pa = ra.representation === 'full' ? 2 : (ra.representation === 'absent' ? 0 : 1);
      const pb = rb.representation === 'full' ? 2 : (rb.representation === 'absent' ? 0 : 1);
      if (pb !== pa) return pb - pa;
      return Math.max(rb.lastFullHop, rb.lastPointerHop) - Math.max(ra.lastFullHop, ra.lastPointerHop);
    });
    for (let i = cap; i < keys.length; i++) {
      delete next[keys[i]];
      prunedCount += 1;
    }
  }

  const summary = {
    total: 0,
    full: 0,
    excerpt: 0,
    pointer: 0,
    absent: 0,
    updated: updated.length,
    duplicates: duplicates.length,
    revoked: revoked.length,
    expired: expired.length,
    downgraded: downgraded.length,
    pruned: prunedCount,
    checkpoints: extracted.checkpointRecords.length,
    rejectedSpoofs: extracted.rejectedSpoofs.length,
  };
  for (const rec of Object.values(next)) {
    summary.total += 1;
    if (rec.representation === 'full') summary.full += 1;
    else if (rec.representation === 'excerpt') summary.excerpt += 1;
    else if (rec.representation === 'pointer') summary.pointer += 1;
    else summary.absent += 1;
  }

  return {
    presence: next,
    summary,
    updated,
    duplicates,
    revoked,
    expired,
    downgraded,
    extracted,
  };
}

/**
 * 基于已重验的窗口存在表，为本轮检索候选裁决动作（严格遵守 §9.3）。
 * - 不硬编码轮数：依据 relevanceScore、distanceTurns、needsDetail 联合判断远距离唤醒。
 * - 摘要（excerpt）与指针（pointer）绝不被当作原文存在证明。
 */
function decideMemoryActions({
  candidates = [],
  presence = null,
  now = Date.now(),
  highRelevanceThreshold = 0.85,
  farDistanceThreshold = 8,
} = {}) {
  const map = normalizePresenceMap(presence);
  const decisions = [];

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (!c || typeof c !== 'object' || typeof c.entryId !== 'string' || !c.entryId) continue;

    if (c.isRevoked === true) {
      decisions.push({ entryId: c.entryId, action: 'remove_revoked', reason: 'policy_revoked', keepReminder: false });
      continue;
    }
    if (Number.isFinite(c.expiresAt) && now >= c.expiresAt) {
      decisions.push({ entryId: c.entryId, action: 'remove_expired', reason: 'expired', keepReminder: false });
      continue;
    }

    const existing = map[c.entryId] || null;
    if (!existing) {
      decisions.push({ entryId: c.entryId, action: 'keep_full', reason: 'first_seen', keepReminder: false });
      continue;
    }
    if (existing.expiresAt !== null && now >= existing.expiresAt) {
      decisions.push({ entryId: c.entryId, action: 'keep_full', reason: 'previous_expired', keepReminder: false });
      continue;
    }
    // 仅有摘要、指针或已不在当前窗口：绝不把指针/摘要当原文，必须放行全文重注
    if (existing.representation !== 'full' || !existing.survivingBinding) {
      decisions.push({
        entryId: c.entryId,
        action: 'reinject_full',
        reason: existing.representation === 'excerpt'
          ? 'excerpt_not_full_proof'
          : (existing.representation === 'pointer' ? 'pointer_not_full_proof' : 'binding_missing'),
        keepReminder: false,
      });
      continue;
    }
    // 权限/库域变化或同路径改版：更新必须可见
    if (typeof c.scopeHash === 'string' && c.scopeHash && existing.scopeHash !== c.scopeHash) {
      decisions.push({ entryId: c.entryId, action: 'update_version', reason: 'scope_changed', keepReminder: false });
      continue;
    }
    if (typeof c.revision === 'string' && c.revision && existing.revision !== c.revision) {
      decisions.push({
        entryId: c.entryId,
        action: c.allowCoexist === true ? 'append_versioned_update' : 'update_version',
        reason: 'revision_changed',
        keepReminder: false,
      });
      continue;
    }
    // 远距离且高相关（或显式需要细节）：动态唤醒重注全文，不硬编码固定轮数
    const score = typeof c.relevanceScore === 'number' && Number.isFinite(c.relevanceScore) ? c.relevanceScore : 0;
    const distance = typeof c.distanceTurns === 'number' && Number.isFinite(c.distanceTurns) ? c.distanceTurns : 0;
    if (c.needsDetail === true || (score >= highRelevanceThreshold && distance >= farDistanceThreshold)) {
      decisions.push({
        entryId: c.entryId,
        action: 'reinject_full',
        reason: c.needsDetail === true ? 'detail_required' : 'far_high_relevance_wakeup',
        keepReminder: false,
      });
      continue;
    }

    if (c.allowDedupe === true) {
      decisions.push({
        entryId: c.entryId,
        action: 'dedupe_redundant',
        reason: 'verified_full_surviving',
        keepReminder: Boolean(c.importantPosition),
        survivingBinding: existing.survivingBinding,
      });
      continue;
    }

    decisions.push({
      entryId: c.entryId,
      action: 'keep_full',
      reason: 'dedupe_not_permitted',
      keepReminder: false,
    });
  }

  return decisions;
}

/**
 * 跨轮记忆投影安全协同（shadow / enforce 双轨）：
 * - shadow 模式零改写消息数组，只返回存在性核验与冗余诊断。
 * - enforce 模式仅在合法工具事务边界、经幸存绑定 100% 证实前置原文仍在且版本/授权完全一致时，
 *   移除后部非特权 user VCP_RAG_DELTA 的完全冗余副本，保持前部 system/历史 KV 前缀字节不变，
 *   并完整保留数组非索引元数据与 WeakMap receipts。
 */
function stabilizeCrossTurnMemory({
  messages = [],
  previousPresence = null,
  generation = 1,
  hop = 1,
  now = Date.now(),
  ancestorMessageCount = null,
  windowRebuilt = false,
  revokedEntryIds = null,
  revokedScopeHashes = null,
  enforcement = 'shadow',
  receipts = null,
  maxEntries = DEFAULT_MAX_PRESENCE_ENTRIES,
} = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const reconciled = reconcileWindowPresence({
    messages: list,
    previousPresence,
    generation,
    hop,
    now,
    ancestorMessageCount,
    windowRebuilt,
    revokedEntryIds,
    revokedScopeHashes,
    maxEntries,
  });

  if (enforcement !== 'enforce') {
    return {
      messages: list,
      changed: false,
      disposition: 'shadow_only',
      removedDeltaIndices: [],
      ...reconciled,
    };
  }

  if (reconciled.duplicates.length === 0) {
    return {
      messages: list,
      changed: false,
      disposition: 'preserved',
      removedDeltaIndices: [],
      ...reconciled,
    };
  }

  // 未闭合工具事务组内严禁改写消息结构
  if (!isValidToolTransactionBoundary(list)) {
    return {
      messages: list,
      changed: false,
      disposition: 'deferred_unpaired',
      removedDeltaIndices: [],
      ...reconciled,
    };
  }

  // 仅允许移除「整条消息都是非特权 user VCP_RAG_DELTA、且其中全部记忆条目均已证实由更早消息全文承载」的冗余消息
  const duplicateMsgIndices = new Set();
  const occByMsgIndex = new Map();
  for (const occ of reconciled.extracted.memoryOccurrences) {
    if (!occByMsgIndex.has(occ.messageIndex)) occByMsgIndex.set(occ.messageIndex, []);
    occByMsgIndex.get(occ.messageIndex).push(occ);
  }

  const dupSet = new Set(reconciled.duplicates.map((d) => `${d.duplicateMessageIndex}|${d.entryId}|${d.revision}`));
  for (const [msgIdx, occs] of occByMsgIndex.entries()) {
    const msg = list[msgIdx];
    if (!msg || msg.role !== 'user' || typeof msg.content !== 'string') continue;
    const trimmed = msg.content.trim();
    if (!trimmed.startsWith(`<!-- ${RAG_DELTA_TAG} `) || !trimmed.endsWith(RAG_DELTA_END_TAG)) continue;
    // 确保整条消息仅包含单个纯净增量块，绝不误删夹杂其中的真实用户文本
    if (trimmed.indexOf(RAG_DELTA_END_TAG) !== trimmed.length - RAG_DELTA_END_TAG.length) continue;
    if (occs.length === 0) continue;
    const allRedundant = occs.every((occ) => dupSet.has(`${msgIdx}|${occ.entryId}|${occ.revision}`));
    if (allRedundant) {
      duplicateMsgIndices.add(msgIdx);
    }
  }

  if (duplicateMsgIndices.size === 0) {
    return {
      messages: list,
      changed: false,
      disposition: 'preserved',
      removedDeltaIndices: [],
      ...reconciled,
    };
  }

  const nextMessages = list.filter((_m, idx) => !duplicateMsgIndices.has(idx));
  preserveArrayMetadata(list, nextMessages);
  preserveReceipts(list, nextMessages, receipts);

  const finalReconciled = reconcileWindowPresence({
    messages: nextMessages,
    previousPresence: reconciled.presence,
    generation,
    hop,
    now,
    ancestorMessageCount,
    windowRebuilt: false,
    revokedEntryIds,
    revokedScopeHashes,
    maxEntries,
  });

  return {
    messages: nextMessages,
    changed: true,
    disposition: 'deduped_delta',
    removedDeltaIndices: Array.from(duplicateMsgIndices).sort((a, b) => a - b),
    ...finalReconciled,
  };
}

module.exports = {
  REPRESENTATIONS,
  DEFAULT_MAX_PRESENCE_ENTRIES,
  normalizePresenceMap,
  reconcileWindowPresence,
  decideMemoryActions,
  stabilizeCrossTurnMemory,
};
