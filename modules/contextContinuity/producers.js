'use strict';

/**
 * Context Continuity Engine (CCE) v2 — P4d 生产者统一登记与单一交付适配器
 *
 * 严格遵循 docs/CONTEXT_CONTINUITY_ENGINE.md §23：
 * - 每个片段只能有一条交付路径；切换到投影后关闭旧内联输出，回退走本次干净输入，绝不双注入。
 * - 未适配来源自动标记 opaque 原样透传，不跨轮存留。
 * - 薄适配器复用现有所有者：不重写 RiverMemo、ProjectForge 或 VCPTavern 本体。
 */

const crypto = require('crypto');

function shaShort(text, len = 12) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, len);
}

/**
 * 统一生产者登记表：管理触发边界、去重键、角色/位置约束与单一交付互斥锁。
 */
class ProducerRegistry {
  constructor() {
    this.producers = new Map(); // id -> descriptor
  }

  register(descriptor) {
    if (!descriptor || typeof descriptor.id !== 'string' || !descriptor.id.trim()) {
      throw new Error('Producer descriptor requires non-empty id');
    }
    const id = descriptor.id.trim();
    const record = Object.freeze({
      id,
      sourceKind: String(descriptor.sourceKind || id),
      defaultRole: String(descriptor.defaultRole || 'user'),
      allowCoexist: descriptor.allowCoexist === true,
      allowInMemoryPayload: descriptor.allowInMemoryPayload === true,
      maxBytesPerEntry: Number.isSafeInteger(descriptor.maxBytesPerEntry) && descriptor.maxBytesPerEntry > 0
        ? descriptor.maxBytesPerEntry
        : 8 * 1024,
      triggerBoundary: String(descriptor.triggerBoundary || 'user_turn'),
    });
    this.producers.set(id, record);
    return record;
  }

  get(id) {
    return this.producers.get(String(id || '')) || null;
  }

  list() {
    return Array.from(this.producers.values());
  }

  /**
   * 声明本轮某个片段由投影路径单一交付（返回防双注入票据）。
   * 未登记来源返回 opaque 降级标记，绝不跨轮留存。
   */
  claimSingleDelivery(deliverySet, producerId, fragmentKey) {
    const prod = this.get(producerId);
    if (!prod) {
      return { delivered: true, mode: 'opaque', suppressLegacy: false };
    }
    const key = `${prod.id}::${String(fragmentKey || '')}`;
    if (deliverySet.has(key)) {
      return { delivered: false, mode: 'deduped_duplicate', suppressLegacy: true };
    }
    deliverySet.add(key);
    return { delivered: true, mode: 'projection', suppressLegacy: true, producer: prod };
  }
}

/**
 * 适配器 1：RAG / RiverMemo 边界增量规划（处理 A/B → B/C、仅余指针重注、撤权清除与预算裁剪单次重规划）。
 */
function planRagProducer({
  previousEntries = [], // [{ entryId, revision, visibility: 'full'|'excerpt'|'pointer'|'absent', allowCoexist?, scope? }]
  candidateEntries = [], // [{ entryId, revision, score?, scope?, text? }]
  revokedRefs = new Set(),
  forgetCheck = null,
  trimmedByBudgetIds = new Set(),
  replanCount = 0,
  maxReplans = 1,
}) {
  const prevMap = new Map();
  for (const p of previousEntries) {
    if (p && p.entryId) prevMap.set(String(p.entryId), p);
  }
  const candIds = new Set(candidateEntries.map((c) => String(c.entryId)));
  const actions = [];
  const nextActive = [];

  // 1) 优先处理旧条目：撤权立即清除；非共存且不再命中标 superseded；允许共存原位保留
  for (const prev of prevMap.values()) {
    const id = String(prev.entryId);
    const forgotten = typeof forgetCheck === 'function' && forgetCheck(id);
    if (revokedRefs.has(id) || forgotten) {
      actions.push({ entryId: id, action: 'remove_revoked', eligibility: 'revoked', reason: forgotten ? 'user_forget' : 'policy_revoked' });
      continue;
    }
    if (!candIds.has(id)) {
      if (prev.allowCoexist === true && prev.eligibility !== 'removed') {
        actions.push({ entryId: id, action: 'retain_superseded', eligibility: 'superseded', reason: 'rank_dropped_coexist' });
        nextActive.push({ ...prev, eligibility: 'superseded' });
      } else {
        actions.push({ entryId: id, action: 'mark_superseded', eligibility: 'superseded', reason: 'not_in_new_candidates' });
        nextActive.push({ ...prev, eligibility: 'superseded' });
      }
    }
  }

  // 2) 处理新候选：同版本且 full 仍在窗 → 去重不重复送；仅余 excerpt/pointer → 允许重注；改版 → 更新；预算裁剪后有界重规划一次
  for (const cand of candidateEntries) {
    const id = String(cand.entryId);
    const forgotten = typeof forgetCheck === 'function' && forgetCheck(id);
    if (revokedRefs.has(id) || forgotten) {
      actions.push({ entryId: id, action: 'block_revoked', eligibility: 'revoked', reason: forgotten ? 'user_forget' : 'policy_revoked' });
      continue;
    }
    const prev = prevMap.get(id);
    if (!prev) {
      actions.push({ entryId: id, action: 'append_new', eligibility: 'active', revision: cand.revision });
      nextActive.push({ entryId: id, revision: cand.revision, visibility: 'full', eligibility: 'active', scope: cand.scope || 'default', allowCoexist: cand.allowCoexist !== false });
      continue;
    }
    if (prev.scope && cand.scope && prev.scope !== cand.scope) {
      actions.push({ entryId: id, action: 'update_scope', eligibility: 'active', revision: cand.revision });
      nextActive.push({ entryId: id, revision: cand.revision, visibility: 'full', eligibility: 'active', scope: cand.scope, allowCoexist: cand.allowCoexist !== false });
      continue;
    }
    if (prev.revision !== cand.revision) {
      actions.push({ entryId: id, action: 'update_version', eligibility: 'active', revision: cand.revision, previousRevision: prev.revision });
      nextActive.push({ entryId: id, revision: cand.revision, visibility: 'full', eligibility: 'active', scope: cand.scope || prev.scope || 'default', allowCoexist: cand.allowCoexist !== false });
      continue;
    }
    // 被预算强裁掉了原本用于去重的条目：只允许有界 1 次重规划，不无限循环补回
    if (trimmedByBudgetIds.has(id)) {
      if (replanCount < maxReplans) {
        actions.push({ entryId: id, action: 'skip_budget_trimmed_replan', eligibility: 'absent', reason: 'budget_trim_replan_once' });
      } else {
        actions.push({ entryId: id, action: 'skip_budget_trimmed', eligibility: 'absent', reason: 'budget_trim_cap' });
      }
      continue;
    }
    if (prev.visibility === 'full') {
      actions.push({ entryId: id, action: 'dedupe_keep_existing', eligibility: 'active', revision: cand.revision });
      nextActive.push({ ...prev, eligibility: 'active' });
    } else {
      // excerpt / pointer / absent 绝不当原文存在证明，允许正常重注
      actions.push({ entryId: id, action: 'reinject_full', eligibility: 'active', revision: cand.revision, reason: `prev_visibility_${prev.visibility}` });
      nextActive.push({ entryId: id, revision: cand.revision, visibility: 'full', eligibility: 'active', scope: cand.scope || prev.scope || 'default', allowCoexist: cand.allowCoexist !== false });
    }
  }

  return {
    actions,
    nextActive,
    mustRecomputePrefix: actions.some((a) => a.action === 'remove_revoked'),
    replanIncrement: actions.some((a) => a.action === 'skip_budget_trimmed_replan') ? 1 : 0,
  };
}

/**
 * 适配器 2：ProjectForge 状态快照（按工程绑定 + 稳定任务 ID + 修订号对比，仅变化时追加；A→A→B→A 发 A/B/A）。
 */
function planProjectForgeProducer({
  latestEmittedSnapshotKey = null, // 上次真正发出的快照 key
  boundProject = null, // { projectId, branch?, frozenSubagent?, tasks: [{ taskId, revision, status, title }] }
}) {
  if (!boundProject || !boundProject.projectId) {
    if (latestEmittedSnapshotKey) {
      return {
        emit: true,
        action: 'emit_unbound',
        snapshotKey: null,
        text: '当前没有绑定的工程；此前工程接力状态不再适用。',
        grantsAuthority: false,
      };
    }
    return { emit: false, action: 'noop_unbound', snapshotKey: null, text: null, grantsAuthority: false };
  }

  const tasks = Array.isArray(boundProject.tasks) ? boundProject.tasks : [];
  // 绝不使用数组下标当任务身份：按稳定 taskId 排序生成确定性快照签名
  const normalizedTasks = tasks
    .filter((t) => t && t.taskId !== undefined && t.taskId !== null && String(t.taskId).trim())
    .map((t) => ({
      taskId: String(t.taskId).trim(),
      revision: String(t.revision ?? '0'),
      status: String(t.status || 'pending'),
      title: String(t.title || '').slice(0, 120),
    }))
    .sort((a, b) => a.taskId.localeCompare(b.taskId));

  const canonical = JSON.stringify({
    projectId: String(boundProject.projectId),
    branch: String(boundProject.branch || 'main'),
    frozen: boundProject.frozenSubagent === true,
    tasks: normalizedTasks,
  });
  const snapshotKey = `pf_${shaShort(canonical, 16)}`;

  // 只对比“最新一次已发出快照”：A→A 去重；A→B→A 时最新是 B，故末次 A 仍正常交付
  if (latestEmittedSnapshotKey && latestEmittedSnapshotKey === snapshotKey) {
    return { emit: false, action: 'unchanged_skip', snapshotKey, text: null, grantsAuthority: false };
  }

  const doing = normalizedTasks.filter((t) => t.status === 'doing' || t.status === 'in_progress');
  const lines = [
    `[工程接力快照｜${boundProject.projectId}${boundProject.frozenSubagent ? '·冻结专员' : ''}]`,
    '仅反映当前工程真实状态，不自动授权续跑。',
    ...(doing.length > 0 ? doing.map((t) => `- 进行中 ${t.taskId} (r${t.revision}): ${t.title}`) : ['- 当前无进行中任务']),
  ];
  return {
    emit: true,
    action: latestEmittedSnapshotKey ? 'append_changed' : 'append_initial',
    snapshotKey,
    text: lines.join('\n'),
    grantsAuthority: false,
  };
}

/**
 * 适配器 3：VCPTavern / 工作流提醒（规则版本+事件去重，一次性提醒到期释放，实时校验工具权限）。
 */
function planTavernReminderProducer({
  reminders = [], // [{ ruleId, version, eventKey, text, oneShot?, requiredTool?, expiresAt? }]
  alreadyEmittedKeys = new Set(),
  allowedTools = null, // Set<string> | null
  now = Date.now(),
}) {
  const emit = [];
  const skipped = [];
  for (const r of reminders) {
    if (!r || !r.ruleId || !r.text) continue;
    if (typeof r.expiresAt === 'number' && r.expiresAt <= now) {
      skipped.push({ ruleId: r.ruleId, reason: 'expired' });
      continue;
    }
    // 实时工具门控：绝不让旧提醒复活当前已禁用的工具
    if (r.requiredTool && allowedTools instanceof Set && !allowedTools.has(r.requiredTool)) {
      skipped.push({ ruleId: r.ruleId, reason: 'tool_forbidden_live' });
      continue;
    }
    const dedupeKey = `${r.ruleId}@${r.version || 'v1'}#${r.eventKey || 'default'}`;
    if (alreadyEmittedKeys.has(dedupeKey)) {
      skipped.push({ ruleId: r.ruleId, reason: 'already_emitted' });
      continue;
    }
    emit.push({
      ruleId: r.ruleId,
      dedupeKey,
      text: r.text,
      oneShot: r.oneShot === true,
      role: 'user',
    });
  }
  return { emit, skipped };
}

/**
 * 适配器 4：静态契约与 MemoryThinkingTray 真实落点登记（绝不把虚拟 user 提权成 system，不冻结时钟）。
 */
function registerStaticTrayProducer({ role = 'user', depth = 0, staticCoreHash = '', hasDynamicClock = false }) {
  const normalizedRole = role === 'system' ? 'system' : 'user';
  return Object.freeze({
    sourceKind: 'tray',
    role: normalizedRole,
    depth: Number.isSafeInteger(depth) && depth >= 0 ? depth : 0,
    staticCoreHash: String(staticCoreHash || ''),
    hasDynamicClock: Boolean(hasDynamicClock),
    promotedToSystem: false,
  });
}

function createDefaultProducerRegistry() {
  const reg = new ProducerRegistry();
  reg.register({ id: 'static_tray', sourceKind: 'tray', defaultRole: 'user', allowCoexist: false, allowInMemoryPayload: false, triggerBoundary: 'turn_start' });
  reg.register({ id: 'rag_rivermemo', sourceKind: 'memory', defaultRole: 'user', allowCoexist: true, allowInMemoryPayload: false, triggerBoundary: 'user_or_task' });
  reg.register({ id: 'project_forge', sourceKind: 'snapshot', defaultRole: 'user', allowCoexist: true, allowInMemoryPayload: false, triggerBoundary: 'task_change' });
  reg.register({ id: 'tavern_reminder', sourceKind: 'reminder', defaultRole: 'user', allowCoexist: false, allowInMemoryPayload: false, triggerBoundary: 'event' });
  return reg;
}

module.exports = {
  ProducerRegistry,
  createDefaultProducerRegistry,
  planRagProducer,
  planProjectForgeProducer,
  planTavernReminderProducer,
  registerStaticTrayProducer,
};
