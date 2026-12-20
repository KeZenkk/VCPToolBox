'use strict';

/**
 * Context Continuity Engine (CCE) — P0b 脱敏聚合报告模块（纯只读）
 *
 * 从 BoundedTelemetry 内存事件流或脱敏 JSONL 记录数组构建分层统计报告：
 * - 加权缓存读取率 = Σ cacheRead / Σ inputTotal（仅含明确回报且 inputTotal > 0 的样本）
 * - 前缀留存率 = Σ verifiedCommonBytes / Σ previousComparableBytes（仅完整非截断同域样本）
 * - 阶段归因按 (runId, pipelineRevision, stageKey, ordinal) 去重，优先采信带 survivesDispatch 的终态条目
 * - 严格只消费脱敏白名单字段，不含正文、URL、原始会话 ID 或密钥
 */

const { computeUsageStats } = require('./usage');

function bump(map, key, updater) {
  const safeKey = key === null || key === undefined || key === '' ? 'unknown' : String(key);
  let bucket = map.get(safeKey);
  if (!bucket) {
    bucket = {
      key: safeKey,
      dispatches: 0,
      settlements: 0,
      accepted: 0,
      failed: 0,
      prefixVerifiedBytes: 0,
      prefixComparableBytes: 0,
      prefixSamples: 0,
      partialCount: 0,
      usages: [],
      sessions: new Set(),
    };
    map.set(safeKey, bucket);
  }
  updater(bucket);
}

function finalizeBuckets(map) {
  const out = {};
  for (const [k, b] of map.entries()) {
    const usageStats = computeUsageStats(b.usages);
    out[k] = {
      dispatches: b.dispatches,
      settlements: b.settlements,
      accepted: b.accepted,
      failed: b.failed,
      sessions: b.sessions.size,
      prefixRetention: b.prefixComparableBytes > 0
        ? b.prefixVerifiedBytes / b.prefixComparableBytes
        : null,
      prefixSamples: b.prefixSamples,
      prefixVerifiedBytes: b.prefixVerifiedBytes,
      prefixComparableBytes: b.prefixComparableBytes,
      partialCount: b.partialCount,
      usage: usageStats,
    };
  }
  return out;
}

function formatRatio(val) {
  return typeof val === 'number' && Number.isFinite(val)
    ? `${(val * 100).toFixed(2)}%`
    : 'N/A';
}

function incrementCount(obj, key) {
  const k = key === null || key === undefined || key === '' ? 'unknown' : String(key);
  obj[k] = (obj[k] || 0) + 1;
}

/**
 * 构建脱敏聚合报告。
 * @param {Array<object>} events
 * @param {{ dropStats?: object|null }} [options]
 */
function buildContinuityReport(events, options = {}) {
  const list = Array.isArray(events) ? events : [];
  const runs = new Map();
  const byModel = new Map();
  const byRoute = new Map();
  const byPhase = new Map();
  const byBaselineKind = new Map();

  const comparisonCounts = {};
  const reasonCounts = {};
  const evidenceCounts = {};
  const firstDiffCounts = {};
  const ledgerStateCounts = {};
  const firstHopComparisonCounts = {};
  const overallUsages = [];
  const allSessions = new Set();

  let dispatchCount = 0;
  let settlementCount = 0;
  let acceptedAttempts = 0;
  let duplicateSettlements = 0;
  let prefixVerifiedBytes = 0;
  let prefixComparableBytes = 0;
  let prefixSamples = 0;
  let firstHopVerifiedBytes = 0;
  let firstHopComparableBytes = 0;
  let firstHopSamples = 0;
  let ledgerCommits = 0;
  let ledgerConflicts = 0;
  let presenceTotals = { full: 0, excerpt: 0, pointer: 0, absent: 0 };
  let partialDispatches = 0;
  let toolsChangedCount = 0;
  let systemChangedCount = 0;
  let dropSummary = {
    droppedTotal: 0,
    queueFull: 0,
    byteLimit: 0,
    ttlExpired: 0,
    errorCount: 0,
    invalidEvent: 0,
  };

  // 按 (runId, pipelineRevision, stageKey, ordinal) 去重阶段条目，优先保留带 survivesDispatch 的归因终态
  const stageDedup = new Map();

  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.scopeId) allSessions.add(ev.scopeId);

    if (ev.event === 'drop_summary') {
      dropSummary.droppedTotal += ev.droppedTotal || 0;
      dropSummary.queueFull += ev.queueFull || 0;
      dropSummary.byteLimit += ev.byteLimit || 0;
      dropSummary.ttlExpired += ev.ttlExpired || 0;
      dropSummary.errorCount += ev.errorCount || 0;
      dropSummary.invalidEvent += ev.invalidEvent || 0;
      continue;
    }

    if (ev.event === 'run_summary') {
      if (ev.runId) {
        runs.set(ev.runId, {
          outcome: ev.outcome || 'incomplete',
          attemptsTotal: ev.attemptsTotal || 0,
          attemptsAccepted: ev.attemptsAccepted || 0,
          hopsTotal: ev.hopsTotal || 0,
          duplicateSettlements: ev.duplicateSettlements || 0,
          droppedErrors: ev.droppedErrors || 0,
        });
      }
      duplicateSettlements += ev.duplicateSettlements || 0;
      if (ev.ledgerState) incrementCount(ledgerStateCounts, ev.ledgerState);
      if (ev.ledgerCommitted === true) ledgerCommits += 1;
      if (ev.ledgerConflict === true) ledgerConflicts += 1;
      if (typeof ev.presenceFullCount === 'number') presenceTotals.full += ev.presenceFullCount;
      if (typeof ev.presenceExcerptCount === 'number') presenceTotals.excerpt += ev.presenceExcerptCount;
      if (typeof ev.presencePointerCount === 'number') presenceTotals.pointer += ev.presencePointerCount;
      if (typeof ev.presenceAbsentCount === 'number') presenceTotals.absent += ev.presenceAbsentCount;
      continue;
    }

    if (ev.event === 'dispatch') {
      dispatchCount += 1;
      if (ev.partial) partialDispatches += 1;
      if (ev.toolsChanged) toolsChangedCount += 1;
      if (ev.systemChanged) systemChangedCount += 1;
      if (ev.firstHopComparison) {
        incrementCount(firstHopComparisonCounts, ev.firstHopComparison);
        if (
          typeof ev.firstHopPreviousComparableBytes === 'number'
          && ev.firstHopPreviousComparableBytes > 0
          && typeof ev.firstHopVerifiedCommonBytes === 'number'
          && !ev.partial
        ) {
          firstHopSamples += 1;
          firstHopVerifiedBytes += ev.firstHopVerifiedCommonBytes;
          firstHopComparableBytes += ev.firstHopPreviousComparableBytes;
        }
      }

      incrementCount(comparisonCounts, ev.comparison);
      if (ev.reason) incrementCount(reasonCounts, ev.reason);
      incrementCount(evidenceCounts, ev.evidence || 'unknown');

      if (ev.firstDiff && typeof ev.firstDiff === 'object') {
        const key = ev.firstDiff.domain === 'messages'
          ? `messages[${ev.firstDiff.messageIndex ?? '?'}]`
          : String(ev.firstDiff.domain || 'unknown');
        incrementCount(firstDiffCounts, key);
      }

      const comparable = !ev.partial
        && ev.baselineKind !== 'none'
        && typeof ev.previousComparableBytes === 'number'
        && ev.previousComparableBytes > 0;

      if (comparable) {
        prefixSamples += 1;
        prefixVerifiedBytes += ev.verifiedCommonBytes || 0;
        prefixComparableBytes += ev.previousComparableBytes;
      }

      const applyDispatch = (b) => {
        b.dispatches += 1;
        if (ev.scopeId) b.sessions.add(ev.scopeId);
        if (ev.partial) b.partialCount += 1;
        if (comparable) {
          b.prefixSamples += 1;
          b.prefixVerifiedBytes += ev.verifiedCommonBytes || 0;
          b.prefixComparableBytes += ev.previousComparableBytes;
        }
      };
      bump(byModel, ev.model, applyDispatch);
      bump(byRoute, ev.routeId, applyDispatch);
      bump(byPhase, ev.phase, applyDispatch);
      bump(byBaselineKind, ev.baselineKind, applyDispatch);
      continue;
    }

    if (ev.event === 'settlement') {
      settlementCount += 1;
      if (ev.outcome === 'accepted') acceptedAttempts += 1;
      if (ev.usage) overallUsages.push(ev.usage);

      const applySettlement = (b) => {
        b.settlements += 1;
        if (ev.scopeId) b.sessions.add(ev.scopeId);
        if (ev.outcome === 'accepted') b.accepted += 1;
        else b.failed += 1;
        if (ev.usage) b.usages.push(ev.usage);
      };
      bump(byModel, ev.model, applySettlement);
      bump(byRoute, ev.routeId, applySettlement);
      bump(byPhase, ev.phase, applySettlement);
      bump(byBaselineKind, ev.baselineKind, applySettlement);
      continue;
    }

    if (ev.event === 'stage_diff') {
      const dedupKey = `${ev.runId || 'none'}|${ev.pipelineRevision || 'p0'}|${ev.stageKey || 'unknown'}|${ev.ordinal ?? 0}`;
      const existing = stageDedup.get(dedupKey);
      if (!existing || (existing.survivesDispatch === null && ev.survivesDispatch !== null)) {
        stageDedup.set(dedupKey, ev);
      }
    }
  }

  // 汇总去重后的阶段表
  const byStage = {};
  for (const ev of stageDedup.values()) {
    const stageName = `${ev.stageKey || 'unknown'}#${ev.ordinal ?? 0}`;
    let s = byStage[stageName];
    if (!s) {
      s = {
        stageKey: ev.stageKey || 'unknown',
        ordinal: ev.ordinal ?? 0,
        samples: 0,
        changedCount: 0,
        equalCount: 0,
        skippedCount: 0,
        errorCount: 0,
        unpairedCount: 0,
        survivedCount: 0,
        cancelledOutCount: 0,
        stageOrderChangedCount: 0,
        evidenceCounts: {},
        crossTurnChanges: 0,
        firstDiffHistogram: {},
      };
      byStage[stageName] = s;
    }
    s.samples += 1;
    if (ev.stageOrderChanged) s.stageOrderChangedCount += 1;
    if (ev.edge === 'skip') {
      s.skippedCount += 1;
    } else if (ev.edge === 'error') {
      s.errorCount += 1;
      if (ev.comparison !== 'unpaired' && ev.comparison !== 'equal') s.changedCount += 1;
    } else if (ev.comparison === 'unpaired') {
      s.unpairedCount += 1;
    } else if (ev.comparison === 'equal') {
      s.equalCount += 1;
    } else {
      s.changedCount += 1;
    }

    if (ev.survivesDispatch === true) s.survivedCount += 1;
    if (ev.survivesDispatch === false && ev.evidence === 'cancelled_out') s.cancelledOutCount += 1;
    if (ev.crossTurnComparison && ev.crossTurnComparison !== 'equal') s.crossTurnChanges += 1;
    incrementCount(s.evidenceCounts, ev.evidence || 'unknown');
    if (ev.firstDiff && typeof ev.firstDiff === 'object') {
      const fk = ev.firstDiff.domain === 'messages'
        ? `messages[${ev.firstDiff.messageIndex ?? '?'}]`
        : String(ev.firstDiff.domain || 'unknown');
      incrementCount(s.firstDiffHistogram, fk);
    }
  }

  return {
    schemaVersion: 1,
    overview: {
      eventCount: list.length,
      runCount: runs.size,
      sessionCount: allSessions.size,
      dispatchCount,
      settlementCount,
      acceptedAttempts,
      duplicateSettlements,
      partialDispatches,
      toolsChangedCount,
      systemChangedCount,
      prefixRetention: prefixComparableBytes > 0 ? prefixVerifiedBytes / prefixComparableBytes : null,
      prefixSamples,
      prefixVerifiedBytes,
      prefixComparableBytes,
      usage: computeUsageStats(overallUsages),
      dropSummary: options.dropStats
        ? { ...dropSummary, liveDroppedTotal: options.dropStats.total || 0, queued: options.dropStats.queued || 0 }
        : dropSummary,
    },
    breakdowns: {
      byModel: finalizeBuckets(byModel),
      byRoute: finalizeBuckets(byRoute),
      byPhase: finalizeBuckets(byPhase),
      byBaselineKind: finalizeBuckets(byBaselineKind),
      comparisonCounts,
      reasonCounts,
      evidenceCounts,
      firstDiffCounts,
    },
    crossTurn: {
      ledgerStates: ledgerStateCounts,
      commits: ledgerCommits,
      conflicts: ledgerConflicts,
      firstHopToFirstHop: {
        samples: firstHopSamples,
        retention: firstHopComparableBytes > 0 ? firstHopVerifiedBytes / firstHopComparableBytes : null,
        verifiedBytes: firstHopVerifiedBytes,
        comparableBytes: firstHopComparableBytes,
        comparisons: firstHopComparisonCounts,
      },
      presence: presenceTotals,
      liveLedger: options.ledgerStats || null,
    },
    byStage,
  };
}

/**
 * 输出紧凑可读的中文脱敏汇总文本（CLI / 排障用）。
 */
function formatContinuityReport(report) {
  const o = report?.overview || {};
  const u = o.usage || {};
  const ct = report?.crossTurn || null;
  const lines = [
    `CCE 脱敏聚合报告 (schema v${report?.schemaVersion || 1})`,
    `- 运行/会话: ${o.runCount || 0} runs / ${o.sessionCount || 0} sessions`,
    `- 派发/结算/接受: ${o.dispatchCount || 0} / ${o.settlementCount || 0} / ${o.acceptedAttempts || 0} (重复结算: ${o.duplicateSettlements || 0})`,
    `- 前缀留存率(完整同域样本): ${formatRatio(o.prefixRetention)} (样本=${o.prefixSamples || 0}, 截断=${o.partialDispatches || 0})`,
    `- 用量加权读取率: ${formatRatio(u.weightedReadRatio)} (可比=${u.comparableCount || 0}, 显式0=${u.explicitZeroCount || 0}, 缺失=${u.missingCount || 0}, 冲突=${u.ambiguousCount || 0}, 非法=${u.invalidCount || 0})`,
    `- 域变化: tools=${o.toolsChangedCount || 0}, system=${o.systemChangedCount || 0}`,
  ];
  if (ct && (ct.firstHopToFirstHop?.samples > 0 || ct.commits > 0 || ct.conflicts > 0 || ct.liveLedger)) {
    const f2f = ct.firstHopToFirstHop || {};
    const live = ct.liveLedger;
    lines.push(
      `- 跨轮连续性: 首跳对首跳=${formatRatio(f2f.retention)} (样本=${f2f.samples || 0}), 提交=${ct.commits || 0}, 冲突=${ct.conflicts || 0}${live ? `, 活体轨迹=${live.tracks || 0}/${live.maxTracks || 0}, 撤销=${live.revocations || 0}` : ''}`,
    );
  }
  const stageEntries = Object.entries(report?.byStage || {});
  if (stageEntries.length > 0) {
    lines.push('- 阶段采样归因:');
    for (const [name, s] of stageEntries) {
      lines.push(
        `  * ${name}: samples=${s.samples} changed=${s.changedCount} survived=${s.survivedCount} cancelled_out=${s.cancelledOutCount} skip=${s.skippedCount} err=${s.errorCount}`,
      );
    }
  }
  return lines.join('\n');
}

module.exports = {
  buildContinuityReport,
  formatContinuityReport,
};
