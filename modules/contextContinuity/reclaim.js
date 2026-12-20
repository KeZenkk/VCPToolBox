'use strict';

/**
 * Context Continuity Engine (CCE) v2 — P4e 遗忘优先级、集中回收与任务成本分桶账本
 *
 * 严格遵循 docs/CONTEXT_CONTINUITY_ENGINE.md §12 & §24：
 * - 双轴正交：visibility (full|excerpt|pointer|absent) ≠ eligibility (active|superseded|removed|revoked)。
 * - 强制失效（revoked/删除/撤权/范围收窄）永远优先：不等压缩、不等收益预测、覆盖 pin（若不安全则 block_dispatch）。
 * - 普通过时（rank回落/正常推进/到期提醒）允许与压缩/窗口重建/软水位合流集中回收。
 * - 回收后递增 windowGeneration 并重算幸存绑定，保证下一轮可从新窗口继续纯追加。
 * - TaskCostLedger 按 normal_growth / forced_purge / maintenance_reclaim / legal_rebase 分桶记账。
 */

const VISIBILITY_VALUES = Object.freeze(new Set(['full', 'excerpt', 'pointer', 'absent']));
const ELIGIBILITY_VALUES = Object.freeze(new Set(['active', 'superseded', 'removed', 'revoked']));

/**
 * 判断哪些条目必须在本次派发前处理，哪些可以顺延至集中回收点。
 */
function planCoalescedReclaim({
  items = [], // [{ id, messageIndex, role, eligibility, visibility, bytes?, pinned?, inUnclosedToolGroup?, userProtected?, conflict?, expired? }]
  currentTokens = 0,
  softWatermarkTokens = Infinity,
  hardBudgetTokens = Infinity,
  compactionTriggered = false,
  windowGeneration = 1,
}) {
  const immediateRemove = [];
  const immediateReplace = [];
  const coalesceCandidates = [];
  const keepActive = [];
  const blockedSafety = [];

  const overHardBudget = Number.isFinite(hardBudgetTokens) && currentTokens > hardBudgetTokens;
  const overSoftWatermark = Number.isFinite(softWatermarkTokens) && currentTokens >= softWatermarkTokens;
  const allowMaintenanceFlush = compactionTriggered || overSoftWatermark || overHardBudget;

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const elig = ELIGIBILITY_VALUES.has(item.eligibility) ? item.eligibility : 'active';
    const vis = VISIBILITY_VALUES.has(item.visibility) ? item.visibility : 'full';
    const protectedSpan = Boolean(item.pinned || item.inUnclosedToolGroup || item.userProtected);

    // 1) 强制清除/撤权：永远立即执行，高于 pin 与收益预测
    if (elig === 'revoked' || elig === 'removed') {
      if (item.inUnclosedToolGroup) {
        blockedSafety.push({ id: item.id, messageIndex: item.messageIndex, reason: 'revoked_inside_unclosed_tool_group' });
      } else {
        immediateRemove.push({
          id: item.id,
          messageIndex: item.messageIndex,
          reason: elig === 'revoked' ? 'forced_revoke' : 'forced_remove',
          overrodePin: Boolean(item.pinned || item.userProtected),
          bytes: item.bytes || 0,
        });
      }
      continue;
    }

    // 2) 冲突或已到期：立即替换/移除
    if (item.conflict === true || item.expired === true) {
      if (!item.inUnclosedToolGroup) {
        immediateReplace.push({
          id: item.id,
          messageIndex: item.messageIndex,
          reason: item.conflict ? 'fact_conflict' : 'expired',
          bytes: item.bytes || 0,
        });
        continue;
      }
    }

    // 3) 普通过时：仅在集中回收点且未受保护时批量移除；否则原位保持，不反复抖动中段前缀
    if (elig === 'superseded') {
      if (allowMaintenanceFlush && !protectedSpan) {
        coalesceCandidates.push({
          id: item.id,
          messageIndex: item.messageIndex,
          reason: overHardBudget ? 'hard_budget_reclaim' : (compactionTriggered ? 'coalesced_compaction' : 'soft_watermark'),
          bytes: item.bytes || 0,
        });
      } else {
        keepActive.push({ id: item.id, messageIndex: item.messageIndex, visibility: vis, eligibility: 'superseded', deferred: true });
      }
      continue;
    }

    keepActive.push({ id: item.id, messageIndex: item.messageIndex, visibility: vis, eligibility: elig, deferred: false });
  }

  // 低水位优先回收近尾段（index 由大到小排序）
  coalesceCandidates.sort((a, b) => (b.messageIndex ?? -1) - (a.messageIndex ?? -1));

  // 硬预算不足时即便仍未压下来，也明确上报需要进一步重建
  const plannedRemoveIndices = new Set([
    ...immediateRemove.map((x) => x.messageIndex),
    ...immediateReplace.map((x) => x.messageIndex),
    ...coalesceCandidates.map((x) => x.messageIndex),
  ].filter((idx) => Number.isSafeInteger(idx) && idx >= 0));

  const reclaimedBytes = [...immediateRemove, ...immediateReplace, ...coalesceCandidates]
    .reduce((acc, x) => acc + (x.bytes || 0), 0);

  const nextWindowGeneration = plannedRemoveIndices.size > 0 ? windowGeneration + 1 : windowGeneration;
  const actionKind = blockedSafety.length > 0
    ? 'block_dispatch'
    : (immediateRemove.length > 0
        ? 'forced_purge'
        : (coalesceCandidates.length > 0 || immediateReplace.length > 0
            ? 'maintenance_reclaim'
            : 'keep_growing'));

  return {
    actionKind,
    mustBlockDispatch: blockedSafety.length > 0,
    blockedSafety,
    immediateRemove,
    immediateReplace,
    coalesceCandidates,
    keepActive,
    plannedRemoveIndices: Array.from(plannedRemoveIndices).sort((a, b) => a - b),
    reclaimedBytes,
    previousWindowGeneration: windowGeneration,
    nextWindowGeneration,
    firstCutIndex: plannedRemoveIndices.size > 0 ? Math.min(...plannedRemoveIndices) : null,
  };
}

/**
 * 应用回收计划到 messages 副本，绝不修改输入数组，并同步重算幸存绑定与存在表。
 */
function applyReclaimPlan(messages, plan) {
  if (!Array.isArray(messages) || !plan || plan.mustBlockDispatch) {
    return {
      applied: false,
      blocked: Boolean(plan?.mustBlockDispatch),
      messages,
      windowGeneration: plan?.previousWindowGeneration ?? 1,
      removedCount: 0,
    };
  }
  const removeSet = new Set(plan.plannedRemoveIndices || []);
  if (removeSet.size === 0) {
    return {
      applied: false,
      blocked: false,
      messages,
      windowGeneration: plan.previousWindowGeneration ?? 1,
      removedCount: 0,
    };
  }
  const nextMessages = [];
  let removedCount = 0;
  for (let i = 0; i < messages.length; i++) {
    if (removeSet.has(i)) {
      removedCount += 1;
      continue;
    }
    nextMessages.push(messages[i]);
  }
  return {
    applied: true,
    blocked: false,
    messages: nextMessages,
    windowGeneration: plan.nextWindowGeneration,
    removedCount,
    firstCutIndex: plan.firstCutIndex,
  };
}

/**
 * 离线成本与分桶记账器（§12 & T27）：区分正常生长、强制清除、维护回收、合法换轨。
 */
class TaskCostLedger {
  constructor() {
    this.buckets = {
      normal_growth: { hops: 0, inputTokens: 0, uncachedTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, summaryTokens: 0 },
      forced_purge: { hops: 0, inputTokens: 0, uncachedTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, summaryTokens: 0 },
      maintenance_reclaim: { hops: 0, inputTokens: 0, uncachedTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, summaryTokens: 0 },
      legal_rebase: { hops: 0, inputTokens: 0, uncachedTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, summaryTokens: 0 },
    };
    this.peakWindowTokens = 0;
    this.toolSuccesses = 0;
    this.toolFailures = 0;
  }

  recordHop({
    bucket = 'normal_growth',
    inputTokens = 0,
    cacheReadTokens = 0,
    cacheWriteTokens = 0,
    summaryTokens = 0,
    toolOutcome = null,
  }) {
    const b = this.buckets[bucket] || this.buckets.normal_growth;
    const inp = Math.max(0, Number(inputTokens) || 0);
    const cr = Math.min(inp, Math.max(0, Number(cacheReadTokens) || 0));
    const cw = Math.max(0, Number(cacheWriteTokens) || 0);
    const uncached = Math.max(0, inp - cr);
    b.hops += 1;
    b.inputTokens += inp;
    b.uncachedTokens += uncached;
    b.cacheReadTokens += cr;
    b.cacheWriteTokens += cw;
    b.summaryTokens += Math.max(0, Number(summaryTokens) || 0);
    if (inp > this.peakWindowTokens) this.peakWindowTokens = inp;
    if (toolOutcome === 'ok') this.toolSuccesses += 1;
    if (toolOutcome === 'fail') this.toolFailures += 1;
  }

  getSummary() {
    let totalInput = 0;
    let totalUncached = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let totalSummary = 0;
    let totalHops = 0;
    for (const b of Object.values(this.buckets)) {
      totalHops += b.hops;
      totalInput += b.inputTokens;
      totalUncached += b.uncachedTokens;
      totalCacheRead += b.cacheReadTokens;
      totalCacheWrite += b.cacheWriteTokens;
      totalSummary += b.summaryTokens;
    }
    return {
      totalHops,
      totalInput,
      totalUncached,
      totalCacheRead,
      totalCacheWrite,
      totalSummary,
      weightedReadRatio: totalInput > 0 ? totalCacheRead / totalInput : null,
      peakWindowTokens: this.peakWindowTokens,
      toolSuccesses: this.toolSuccesses,
      toolFailures: this.toolFailures,
      buckets: JSON.parse(JSON.stringify(this.buckets)),
    };
  }
}

module.exports = {
  VISIBILITY_VALUES,
  ELIGIBILITY_VALUES,
  planCoalescedReclaim,
  applyReclaimPlan,
  TaskCostLedger,
};
