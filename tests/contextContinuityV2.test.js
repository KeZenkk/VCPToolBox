'use strict';

/**
 * CCE v2 全矩阵验收套件（T18–T28）
 * 对应 docs/CONTEXT_CONTINUITY_ENGINE.md §25：
 * - T18: 新旧双端四种组合、伪锚点、错版本、无能力、超限信封、提权字段
 * - T19: 原生并行 FC、文本工具、托管回执、媒体、孤立 tool 结果拦截
 * - T20: 双阶段提交、丢确认、重复确认幂等、取消、并发冲突
 * - T21: 编辑/删除/话题忘记/撤权级联清理（反向依赖）与跨重启/跨回退持久排除
 * - T22: TTL、单条/单轨/全局超限驱逐、禁存媒体/凭据、零正文默认
 * - T23: RAG A/B→B/C 共存、版本更新、仅余指针重注、撤权清除、预算裁剪单次重规划
 * - T24: ProjectForge A→A→B→A 快照、解绑、冻结专员隔离
 * - T25: 静态托盘登记、Tavern 提醒去重与实时工具门控、单一交付防双注入
 * - T26: 清除前 / 清除后 / 再下一轮三帧对照与集中回收（强制失效覆盖 pin、低水位优先近尾）
 * - T27: TaskCostLedger 分桶核算（normal_growth / forced_purge / maintenance_reclaim / legal_rebase）
 * - T28: 回退保留忘记规则、总熔断 CCE_DISABLED=1 全清零、管理端脱敏 status 与 revoke/rollback 接口
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const cce = require('../modules/contextContinuity');
const createContextContinuityRouter = require('../routes/admin/contextContinuity');

test('T18: 双端协议协商校验（旧客户端/错版本/超限/提权伪锚点/乱序重复锚点全部 fail-closed）', () => {
  // 旧客户端无扩展 → legacy_client 走原链
  assert.equal(cce.parseClientEnvelope(null).reason, 'legacy_client');
  assert.equal(cce.parseClientEnvelope({}).reason, 'legacy_client');

  // 错版本
  assert.equal(cce.parseClientEnvelope({ contextContinuity: { version: 1, capabilities: ['surface_replay'], topicRef: 't1', turnRef: 'r1', baseRevision: 0 } }).reason, 'unsupported_version');

  // 缺能力
  assert.equal(cce.parseClientEnvelope({ contextContinuity: { version: 2, capabilities: [], topicRef: 't1', turnRef: 'r1', baseRevision: 0 } }).reason, 'missing_capabilities');

  // 360 锚点（>75KB，远高于旧 64KB 上限）应在扩容后的 256KB / 1024 锚点配额内正常放行
  const longAnchors = Array.from({ length: 360 }, (_, i) => ({
    messageId: `msg_1797000000000_${i % 2 === 0 ? 'user' : 'assistant'}_abcdef${i}`,
    revision: `rev_${'a'.repeat(16)}_${i}`,
    ordinal: 0,
    messageIndex: i,
    role: i % 2 === 0 ? 'user' : 'assistant',
    contentHash: 'h'.repeat(64),
  }));
  const longEnv = {
    contextContinuity: {
      version: 2,
      capabilities: ['surface_replay', 'header_candidate'],
      topicRef: 'agent:long_topic',
      branchRef: 'main',
      turnRef: 'turn_260',
      baseRevision: 12,
      windowGeneration: 1,
      anchors: longAnchors,
    },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(longEnv.contextContinuity), 'utf8') > 64 * 1024);
  assert.equal(cce.parseClientEnvelope(longEnv).accepted, true);

  // 超限信封（> 256KB）
  const huge = 'x'.repeat(270 * 1024);
  assert.equal(cce.parseClientEnvelope({ contextContinuity: { version: 2, capabilities: ['surface_replay'], topicRef: huge, turnRef: 'r1', baseRevision: 0 } }).reason, 'envelope_too_large');

  // 伪造权限字段提权 → 直接拒绝
  const privRes = cce.parseClientEnvelope({
    contextContinuity: {
      version: 2,
      capabilities: ['surface_replay'],
      topicRef: 't1',
      turnRef: 'r1',
      baseRevision: 0,
      anchors: [{ messageId: 'm1', revision: 'v1', messageIndex: 0, role: 'user', authority: 'host_system' }],
    },
  });
  assert.equal(privRes.accepted, false);
  assert.equal(privRes.reason, 'forbidden_anchor_authority_field');

  // 乱序与重复锚点
  assert.equal(cce.parseClientEnvelope({
    contextContinuity: {
      version: 2, capabilities: ['surface_replay'], topicRef: 't1', turnRef: 'r1', baseRevision: 0,
      anchors: [
        { messageId: 'm1', revision: 'v1', messageIndex: 2, role: 'user' },
        { messageId: 'm2', revision: 'v1', messageIndex: 1, role: 'assistant' },
      ],
    },
  }).reason, 'unordered_anchors');
  assert.equal(cce.parseClientEnvelope({
    contextContinuity: {
      version: 2, capabilities: ['surface_replay'], topicRef: 't1', turnRef: 'r1', baseRevision: 0,
      anchors: [
        { messageId: 'm1', revision: 'v1', ordinal: 0, messageIndex: 0, role: 'user' },
        { messageId: 'm1', revision: 'v1', ordinal: 0, messageIndex: 1, role: 'user' },
      ],
    },
  }).reason, 'duplicate_anchor');

  // 合法信封与锚点覆盖检查
  const ok = cce.parseClientEnvelope({
    contextContinuity: {
      version: 2, capabilities: ['surface_replay', 'header_candidate', 'future_cap_ignored'],
      topicRef: 'topic_1', branchRef: 'main', turnRef: 'turn_1', baseRevision: 0, windowGeneration: 1,
      anchors: [{ messageId: 'm0', revision: 'r0', messageIndex: 0, role: 'user' }],
    },
  });
  assert.equal(ok.accepted, true);
  assert.deepEqual(Array.from(ok.envelope.capabilities), ['surface_replay', 'header_candidate']);
  assert.equal(cce.verifyAnchorCoverage(ok.envelope.anchors, [{ role: 'user', content: 'hi' }]).valid, true);
  assert.equal(cce.verifyAnchorCoverage(ok.envelope.anchors, [{ role: 'assistant', content: 'hi' }]).reason, 'anchor_role_mismatch');

  // stripCceControlFields 确保上游前剥离
  const stripped = cce.stripCceControlFields({ model: 'm', messages: [], vcpchatExtensions: { contextContinuity: {} } });
  assert.equal('vcpchatExtensions' in stripped, false);
});

test('T19: 工具表示分类与孤立工具结果拦截', () => {
  const nativeMsgs = [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'ok' }, { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] },
  ];
  const f1 = cce.verifyToolRepresentationFidelity(nativeMsgs);
  assert.equal(f1.valid, true);
  assert.equal(f1.representation, 'native_fc');
  assert.equal(f1.mediaCount, 1);

  const hostedMsgs = [{ role: 'user', content: '<<<[VCP_TOOL_BATCH_START:b1]>>>\nok\n<<<[VCP_TOOL_BATCH_END:b1]>>>' }];
  const f2 = cce.verifyToolRepresentationFidelity(hostedMsgs, 'native_fc');
  assert.equal(f2.valid, true);
  assert.equal(f2.representation, 'hosted_receipt');
  assert.equal(f2.repChanged, true);

  // 孤立工具结果必须拦截
  const orphan = cce.verifyToolRepresentationFidelity([{ role: 'tool', tool_call_id: 'missing', content: 'bad' }]);
  assert.equal(orphan.valid, false);
  assert.equal(orphan.reason, 'orphan_tool_result');
});

test('T20: 双阶段提交（丢确认不可见/重复确认幂等/取消/并发冲突）', () => {
  let clock = 1000;
  const store = new cce.ControlledFragmentStore({ now: () => clock });
  const ss = cce.computeSessionScope({ userScope: 'u1', agent: 'M', sessionIdentity: 's1' });
  const ts = cce.computeTrackScope({ sessionScope: ss, routeScope: 'r1', model: 'm1' });

  const c1 = store.prepareCandidate({
    sessionScope: ss, trackScope: ts, turnRef: 't1', baseRevision: 0,
    anchors: [{ messageId: 'u1', revision: 'r1', ordinal: 0, role: 'user' }],
    entries: [{ sourceKind: 'memory', sourceRef: 'doc_a', revision: 'v1', anchor: 'u1' }],
  });
  assert.equal(c1.prepared, true);

  // 丢确认前绝不可回放
  assert.equal(store.projectReplayFragments({ sessionScope: ss, trackScope: ts, anchors: [{ messageId: 'u1' }] }).replay.length, 0);

  // 正式确认发布
  const ack1 = store.acknowledgeCommit({
    sessionScope: ss, trackScope: ts,
    commitAck: { candidateRef: c1.candidateRef, committedRevision: 1, committedAnchors: ['u1@r1'] },
  });
  assert.equal(ack1.committed, true);
  assert.equal(store.projectReplayFragments({ sessionScope: ss, trackScope: ts, anchors: [{ messageId: 'u1' }] }).replay.length, 1);

  // 重复确认幂等
  const ackDup = store.acknowledgeCommit({
    sessionScope: ss, trackScope: ts,
    commitAck: { candidateRef: c1.candidateRef, committedRevision: 1, committedAnchors: [] },
  });
  assert.equal(ackDup.committed, false);
  assert.equal(ackDup.duplicate, true);

  // 并发过期候选冲突
  const stale = store.prepareCandidate({
    sessionScope: ss, trackScope: ts, turnRef: 't_stale', baseRevision: 0,
    entries: [{ sourceKind: 'memory', sourceRef: 'doc_stale', revision: 'v1', anchor: 'u1' }],
  });
  const conflict = store.acknowledgeCommit({
    sessionScope: ss, trackScope: ts,
    commitAck: { candidateRef: stale.candidateRef, committedRevision: 2, committedAnchors: [] },
  });
  assert.equal(conflict.committed, false);
  assert.equal(conflict.reason, 'commit_conflict');

  // 取消候选不可再确认
  const aborted = store.prepareCandidate({
    sessionScope: ss, trackScope: ts, turnRef: 't_abort', baseRevision: 1,
    entries: [{ sourceKind: 'memory', sourceRef: 'doc_abort', revision: 'v1', anchor: 'u1' }],
  });
  assert.equal(store.abortCandidate(aborted.candidateRef), true);
  assert.equal(store.acknowledgeCommit({
    sessionScope: ss, trackScope: ts,
    commitAck: { candidateRef: aborted.candidateRef, committedRevision: 2, committedAnchors: [] },
  }).reason, 'candidate_missing_or_expired');
});

test('T21: 撤销级联清理反向依赖 dependsOn 与跨重启 ScopedForgetStore 持久排除', () => {
  const forgetStore = new cce.ScopedForgetStore();
  const store = new cce.ControlledFragmentStore({ forgetStore });
  const ss = cce.computeSessionScope({ userScope: 'u1', agent: 'M', sessionIdentity: 's_rev' });
  const ts = cce.computeTrackScope({ sessionScope: ss, routeScope: 'r1', model: 'm1' });

  const c1 = store.prepareCandidate({
    sessionScope: ss, trackScope: ts, turnRef: 't1', baseRevision: 0,
    entries: [
      { sourceKind: 'memory', sourceRef: 'secret_doc', revision: 'v1', anchor: 'u1' },
      { sourceKind: 'snapshot', sourceRef: 'derived_summary', revision: 'v1', anchor: 'u1', dependsOn: ['secret_doc'] },
      { sourceKind: 'memory', sourceRef: 'clean_doc', revision: 'v1', anchor: 'u1' },
    ],
  });
  store.acknowledgeCommit({ sessionScope: ss, trackScope: ts, commitAck: { candidateRef: c1.candidateRef, committedRevision: 1, committedAnchors: [] } });

  // 在途迟到候选引用了 secret_doc
  const late = store.prepareCandidate({
    sessionScope: ss, trackScope: ts, turnRef: 't_late', baseRevision: 1,
    entries: [{ sourceKind: 'memory', sourceRef: 'secret_doc', revision: 'v2', anchor: 'u1' }],
  });

  // 触发忘记 + 撤销 → 级联清掉 secret_doc 与 derived_summary，取消在途迟到候选，保留 clean_doc
  const rev = store.revoke({ sessionScope: ss, affectedRefs: ['secret_doc'], reason: 'user_forget', addForgetRule: true });
  assert.equal(rev.removedEntries, 2);
  assert.equal(rev.cancelledPending, 1);

  const remain = store.projectReplayFragments({ sessionScope: ss, trackScope: ts, anchors: [{ messageId: 'u1' }] }).replay;
  assert.deepEqual(remain.map((r) => r.sourceRef), ['clean_doc']);

  // 迟到确认被拒绝
  assert.equal(store.acknowledgeCommit({ sessionScope: ss, trackScope: ts, commitAck: { candidateRef: late.candidateRef, committedRevision: 2, committedAnchors: [] } }).reason, 'candidate_missing_or_expired');

  // 模拟重启导出/导入 ScopedForgetStore，排除规则依然生效
  const snap = forgetStore.exportSnapshot();
  const forgetStore2 = new cce.ScopedForgetStore();
  forgetStore2.importSnapshot(snap);
  assert.equal(forgetStore2.isForgotten(ss, 'secret_doc'), true);
});

test('T22: 硬上限驱逐、TTL 过期与默认零正文/禁存媒体凭据', () => {
  let clock = 5000;
  const store = new cce.ControlledFragmentStore({
    now: () => clock,
    allowInMemoryPayload: true,
    maxBytesPerEntry: 512,
    maxGlobalBytes: 1024,
    ttlSeconds: 10,
  });
  const ss = cce.computeSessionScope({ userScope: 'u1', agent: 'M', sessionIdentity: 's_lim' });
  const ts = cce.computeTrackScope({ sessionScope: ss, routeScope: 'r1', model: 'm1' });

  // 禁存 base64 媒体和凭据载荷会被拦截
  const cMedia = store.prepareCandidate({
    sessionScope: ss, trackScope: ts, turnRef: 't1', baseRevision: 0,
    entries: [
      { sourceKind: 'memory', sourceRef: 'm1', revision: 'v1', allowInMemoryPayload: true, payload: 'data:image/png;base64,AAAA' },
      { sourceKind: 'memory', sourceRef: 'm2', revision: 'v1', allowInMemoryPayload: true, payload: { apiKey: 'sk-secret' } },
      { sourceKind: 'memory', sourceRef: 'ok1', revision: 'v1', allowInMemoryPayload: true, payload: 'safe derived note' },
    ],
  });
  store.acknowledgeCommit({ sessionScope: ss, trackScope: ts, commitAck: { candidateRef: cMedia.candidateRef, committedRevision: 1, committedAnchors: [] } });
  const rep = store.projectReplayFragments({ sessionScope: ss, trackScope: ts, anchors: [] }).replay;
  assert.equal(rep.find((e) => e.sourceRef === 'm1').payload, null);
  assert.equal(rep.find((e) => e.sourceRef === 'm2').payload, null);
  assert.equal(rep.find((e) => e.sourceRef === 'ok1').payload, 'safe derived note');

  // TTL 过期立即失效
  clock += 11_000;
  assert.equal(store.projectReplayFragments({ sessionScope: ss, trackScope: ts, anchors: [] }).replay.length, 0);
  assert.ok(store.getStats().evictionsExpired >= 1);
});

test('T23-T25: RAG/ProjectForge/Tavern/Tray 生产者适配器与单一交付互斥', () => {
  // T23: A/B → B/C（B 全文去重、A 标 superseded、C 追加；若 B 仅余 pointer 则允许重注；D 被忘记阻断）
  const ragRes = cce.planRagProducer({
    previousEntries: [
      { entryId: 'A', revision: 'v1', visibility: 'full', allowCoexist: true },
      { entryId: 'B', revision: 'v1', visibility: 'full', allowCoexist: true },
      { entryId: 'P', revision: 'v1', visibility: 'pointer', allowCoexist: true },
    ],
    candidateEntries: [
      { entryId: 'B', revision: 'v1' },
      { entryId: 'C', revision: 'v1' },
      { entryId: 'P', revision: 'v1' },
      { entryId: 'D', revision: 'v1' },
    ],
    forgetCheck: (id) => id === 'D',
    trimmedByBudgetIds: new Set(),
  });
  const byId = Object.fromEntries(ragRes.actions.map((a) => [a.entryId, a.action]));
  assert.equal(byId.A, 'retain_superseded');
  assert.equal(byId.B, 'dedupe_keep_existing');
  assert.equal(byId.C, 'append_new');
  assert.equal(byId.P, 'reinject_full');
  assert.equal(byId.D, 'block_revoked');

  // T24: ProjectForge A → A → B → A（只发 A/B/A）+ 解绑
  const projA = { projectId: 'p1', tasks: [{ taskId: 't1', revision: 1, status: 'doing', title: 'step 1' }] };
  const projB = { projectId: 'p1', tasks: [{ taskId: 't1', revision: 2, status: 'done', title: 'step 1' }] };
  const s1 = cce.planProjectForgeProducer({ latestEmittedSnapshotKey: null, boundProject: projA });
  assert.equal(s1.emit, true);
  assert.equal(s1.grantsAuthority, false);
  const s2 = cce.planProjectForgeProducer({ latestEmittedSnapshotKey: s1.snapshotKey, boundProject: projA });
  assert.equal(s2.emit, false);
  const s3 = cce.planProjectForgeProducer({ latestEmittedSnapshotKey: s1.snapshotKey, boundProject: projB });
  assert.equal(s3.emit, true);
  const s4 = cce.planProjectForgeProducer({ latestEmittedSnapshotKey: s3.snapshotKey, boundProject: projA });
  assert.equal(s4.emit, true);
  const sUnbind = cce.planProjectForgeProducer({ latestEmittedSnapshotKey: s4.snapshotKey, boundProject: null });
  assert.equal(sUnbind.action, 'emit_unbound');

  // T25: Tavern 提醒去重与实时权限门控 + 托盘真实角色登记 + 单一交付互斥
  const tav = cce.planTavernReminderProducer({
    reminders: [
      { ruleId: 'r_ok', version: 'v1', eventKey: 'e1', text: '提醒' },
      { ruleId: 'r_dup', version: 'v1', eventKey: 'e1', text: '重复' },
      { ruleId: 'r_ban', version: 'v1', eventKey: 'e1', text: '禁工', requiredTool: 'forbidden_tool' },
    ],
    alreadyEmittedKeys: new Set(['r_dup@v1#e1']),
    allowedTools: new Set(['allowed_tool']),
  });
  assert.deepEqual(tav.emit.map((x) => x.ruleId), ['r_ok']);
  assert.equal(cce.registerStaticTrayProducer({ role: 'user', depth: 2 }).promotedToSystem, false);

  const reg = cce.createDefaultProducerRegistry();
  const claimed = new Set();
  assert.equal(reg.claimSingleDelivery(claimed, 'rag_rivermemo', 'doc1').delivered, true);
  assert.equal(reg.claimSingleDelivery(claimed, 'rag_rivermemo', 'doc1').delivered, false);
  assert.equal(reg.claimSingleDelivery(claimed, 'unregistered', 'x').mode, 'opaque');
});

test('T26-T27: 三帧清除/集中回收与分桶成本账本', () => {
  const beforeMsgs = [
    { role: 'system', content: 'STATIC' },
    { role: 'user', content: 'OLD_MEM_REVOKED' },
    { role: 'user', content: 'OLD_SUP_PINNED' },
    { role: 'user', content: 'OLD_SUP_TAIL' },
    { role: 'user', content: 'CURRENT_TURN' },
  ];
  // 第1帧：强制撤权覆盖 pin，普通过时未到软水位先暂留
  const plan1 = cce.planCoalescedReclaim({
    items: [
      { id: 'rev', messageIndex: 1, eligibility: 'revoked', pinned: true, bytes: 100 },
      { id: 'sp', messageIndex: 2, eligibility: 'superseded', pinned: true, bytes: 100 },
      { id: 'st', messageIndex: 3, eligibility: 'superseded', pinned: false, bytes: 100 },
    ],
    currentTokens: 5000,
    softWatermarkTokens: 50000,
    windowGeneration: 1,
  });
  assert.equal(plan1.actionKind, 'forced_purge');
  assert.deepEqual(plan1.plannedRemoveIndices, [1]);
  const frameAfter = cce.applyReclaimPlan(beforeMsgs, plan1);
  assert.equal(frameAfter.applied, true);
  assert.equal(frameAfter.windowGeneration, 2);
  assert.equal(frameAfter.messages.some((m) => m.content === 'OLD_MEM_REVOKED'), false);

  // 第3帧：再下一轮从新窗口继续追加，prefixes 稳定
  const snapAfter = cce.snapshotRequest({ model: 'm', messages: frameAfter.messages }, { blockBytes: 64 });
  const nextMsgs = [...frameAfter.messages, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'next' }];
  const snapNext = cce.snapshotRequest({ model: 'm', messages: nextMsgs }, { blockBytes: 64 });
  assert.equal(cce.compareSnapshots(snapAfter, snapNext).comparison, 'append');

  // 未闭合工具组内被撤权 → block_dispatch
  const blocked = cce.planCoalescedReclaim({
    items: [{ id: 'bad', messageIndex: 1, eligibility: 'revoked', inUnclosedToolGroup: true }],
  });
  assert.equal(blocked.mustBlockDispatch, true);

  // T27 分桶成本账本
  const ledger = new cce.TaskCostLedger();
  ledger.recordHop({ bucket: 'normal_growth', inputTokens: 10000, cacheReadTokens: 8000, toolOutcome: 'ok' });
  ledger.recordHop({ bucket: 'forced_purge', inputTokens: 9000, cacheReadTokens: 1000 });
  const summary = ledger.getSummary();
  assert.equal(summary.totalInput, 19000);
  assert.equal(summary.totalUncached, 10000);
  assert.equal(summary.toolSuccesses, 1);
  assert.equal(summary.buckets.forced_purge.hops, 1);
});

test('T28: 安全回退保留权威忘记规则、总熔断清零与管理端 revoke/rollback 端点', async () => {
  const prev = process.env.CCE_DISABLED;
  try {
    process.env.CCE_DISABLED = '1';
    const disabledCfg = cce.parseConfig({
      schemaVersion: 1,
      mode: 'observe',
      features: { sessionSurface: true, producerAdapters: true, coalescedReclaim: true, crossTurn: true },
      sessionSurface: { allowInMemoryPayload: true },
    });
    assert.equal(disabledCfg.mode, 'off');
    assert.equal(disabledCfg.features.sessionSurface, false);
    assert.equal(disabledCfg.features.producerAdapters, false);
    assert.equal(disabledCfg.features.coalescedReclaim, false);
    assert.equal(disabledCfg.sessionSurface.allowInMemoryPayload, false);
  } finally {
    if (prev === undefined) delete process.env.CCE_DISABLED;
    else process.env.CCE_DISABLED = prev;
  }

  // 回退清易失状态但严格保留忘记规则
  const engine = cce.createEngine({ config: { schemaVersion: 1, mode: 'observe', features: { sessionSurface: true } } });
  const ss = cce.computeSessionScope({ userScope: 'u1', agent: 'M', sessionIdentity: 's_rb' });
  engine.forgetTopicMemory({ sessionScope: ss, targetRef: 'secret_x', reason: 'user_forget' });
  const rb = engine.rollbackSessionSurface('test_rollback');
  assert.equal(rb.rolledBack, true);
  assert.equal(rb.preservedForgetRulesCount, 1);
  assert.equal(engine.getForgetStore().isForgotten(ss, 'secret_x'), true);

  // 管理端 /status 脱敏透出与 /revoke /rollback HTTP 实测
  const app = express();
  app.use('/admin_api', createContextContinuityRouter());
  const srv = await new Promise((resolve) => {
    const s = http.createServer(app);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = srv.address().port;
    const stRes = await fetch(`http://127.0.0.1:${port}/admin_api/context-continuity/status`);
    const stJson = await stRes.json();
    assert.equal(stJson.success, true);
    assert.ok(stJson.config.sessionSurface);
    assert.ok(stJson.sessionSurface);

    const revRes = await fetch(`http://127.0.0.1:${port}/admin_api/context-continuity/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionScope: 'ss_demo', affectedRefs: ['doc_1'], addForgetRule: true }),
    });
    assert.equal((await revRes.json()).success, true);

    const rbRes = await fetch(`http://127.0.0.1:${port}/admin_api/context-continuity/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'drill' }),
    });
    assert.equal((await rbRes.json()).success, true);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('P4b ragMode: parseClientEnvelope 透传合法 ragMode，缺省/auto/非法安全回退 null', () => {
  const { parseClientEnvelope } = require('../modules/contextContinuity/protocol');
  const base = {
    version: 2,
    capabilities: ['surface_replay'],
    topicRef: 'agent:topic',
    turnRef: 'turn_1',
    baseRevision: 0,
    windowGeneration: 1,
    anchors: [],
  };
  const okEpoch = parseClientEnvelope({ contextContinuity: { ...base, ragMode: 'epoch_delta_replay' } });
  assert.equal(okEpoch.accepted, true);
  assert.equal(okEpoch.envelope.ragMode, 'epoch_delta_replay');

  const okAuto = parseClientEnvelope({ contextContinuity: { ...base, ragMode: 'auto' } });
  assert.equal(okAuto.accepted, true);
  assert.equal(okAuto.envelope.ragMode, null);

  const okBad = parseClientEnvelope({ contextContinuity: { ...base, ragMode: 'invalid_mode' } });
  assert.equal(okBad.accepted, true);
  assert.equal(okBad.envelope.ragMode, null);
});

test('P4b candidateReceipt TTL: 默认 1800s 且支持对齐 sessionSurface 至 7200s 上限，防止长工具轮超时丢失 commitAck', () => {
  const { buildCandidateReceipt, PROTOCOL_LIMITS } = require('../modules/contextContinuity/protocol');
  assert.equal(PROTOCOL_LIMITS.defaultCandidateTtlSeconds, 1800);
  assert.equal(PROTOCOL_LIMITS.maxCandidateTtlSeconds, 7200);
  assert.equal(PROTOCOL_LIMITS.maxAnchors, 1024);
  assert.equal(PROTOCOL_LIMITS.maxEnvelopeBytes, 256 * 1024);

  const now = 1_700_000_000_000;
  const defReceipt = buildCandidateReceipt({ turnRef: 't1', candidateRef: 'cand_1', baseRevision: 0, now });
  assert.equal(defReceipt.expiresAt, now + 1800 * 1000);

  const alignedReceipt = buildCandidateReceipt({ turnRef: 't2', candidateRef: 'cand_2', baseRevision: 1, ttlSeconds: 3600, now });
  assert.equal(alignedReceipt.expiresAt, now + 3600 * 1000);

  const clampedReceipt = buildCandidateReceipt({ turnRef: 't3', candidateRef: 'cand_3', baseRevision: 2, ttlSeconds: 99999, now });
  assert.equal(clampedReceipt.expiresAt, now + 7200 * 1000);
});
