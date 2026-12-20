'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createEngine,
  computePipelineRevision,
  buildContinuityReport,
  formatContinuityReport,
  NOOP_TRACE,
} = require('../modules/contextContinuity');

function makeObserveEngine(overrides = {}) {
  return createEngine({
    config: {
      schemaVersion: 1,
      mode: 'observe',
      diagnostics: {
        sessionSampleRate: 1,
        blockBytes: 64,
        maxScanBytesPerHop: 1024 * 1024,
        ...(overrides.diagnostics || {}),
      },
      limits: {
        maxTracks: 32,
        maxResidentBytes: 8 * 1024 * 1024,
        ttlSeconds: 600,
        maxQueuedEvents: 512,
        ...(overrides.limits || {}),
      },
    },
  });
}

function runAndAccept(trace, body, model = 'm-p0b', route = 'https://p0b.invalid') {
  const tk = trace.dispatched(
    { hop: 1, phase: 'initial' },
    { model, routeScope: route, body: JSON.stringify(body), parsed: body },
  );
  assert.ok(tk);
  trace.usage(tk, {
    prompt_tokens: 1000,
    prompt_tokens_details: { cached_tokens: 400 },
    completion_tokens: 20,
  });
  trace.settle(tk, 'accepted');
  trace.close();
  return tk;
}

// =============================================================================
// T07: 插件原地写、换数组、改后抛错、后来还原(cancelled_out)、多写入者(multiple)、节点重排
// =============================================================================
test('T07a: detects in-place mutation, thrown-after-mutation, and array replacement', () => {
  const engine = makeObserveEngine();
  const rev = computePipelineRevision(['InPlacePlugin', 'ThrowMutatePlugin', 'ReplacePlugin']);

  // 先建立上一轮成功基线
  const baseBody = {
    model: 'm-p0b',
    messages: [
      { role: 'system', content: 'SYS_BASE' },
      { role: 'user', content: 'USER_BASE' },
    ],
  };
  const tr0 = engine.begin({ model: 'm-p0b', route: 'https://p0b.invalid', agent: 'a', sessionId: 's-t07a' });
  tr0.setPipelineRevision(rev);
  runAndAccept(tr0, baseBody);
  engine.drainEvents();

  // 第 2 轮：测试 1) 原地修改（同数组引用） 2) 原地修改后抛错（传入 view） 3) 替换新数组
  const tr1 = engine.begin({ model: 'm-p0b', route: 'https://p0b.invalid', agent: 'a', sessionId: 's-t07a' });
  tr1.setPipelineRevision(rev);

  const msgs = [
    { role: 'system', content: 'SYS_BASE' },
    { role: 'user', content: 'USER_BASE' },
  ];
  // 1) 原地修改 messages[1]
  tr1.stage('InPlacePlugin', 0, 'in', msgs);
  msgs[1].content = 'USER_MUTATED_IN_PLACE';
  tr1.stage('InPlacePlugin', 0, 'out', msgs);

  // 2) 原地修改 messages[1] 后抛错
  tr1.stage('ThrowMutatePlugin', 0, 'in', msgs);
  msgs[1].content = 'USER_MUTATED_THEN_THREW';
  tr1.stage('ThrowMutatePlugin', 0, 'error', msgs);

  // 3) 替换新数组（修改 messages[1]）
  tr1.stage('ReplacePlugin', 0, 'in', msgs);
  const replaced = [
    { role: 'system', content: 'SYS_BASE' },
    { role: 'user', content: 'USER_REPLACED' },
  ];
  tr1.stage('ReplacePlugin', 0, 'out', replaced);

  runAndAccept(tr1, { model: 'm-p0b', messages: replaced });

  const events = engine.getEvents();
  const report = buildContinuityReport(events);

  // 三个插件均修改了同一处 messages[1]，不得强行指认单一插件 -> multiple
  const dispatch = events.find((e) => e.event === 'dispatch');
  assert.equal(dispatch.evidence, 'multiple');
  assert.equal(dispatch.firstDiff?.domain, 'messages');
  assert.equal(dispatch.firstDiff?.messageIndex, 1);

  assert.equal(report.byStage['InPlacePlugin#0'].changedCount, 1);
  assert.equal(report.byStage['InPlacePlugin#0'].survivedCount, 1);
  assert.equal(report.byStage['InPlacePlugin#0'].evidenceCounts.multiple, 1);

  assert.equal(report.byStage['ThrowMutatePlugin#0'].errorCount, 1);
  assert.equal(report.byStage['ThrowMutatePlugin#0'].changedCount, 1);
  assert.equal(report.byStage['ThrowMutatePlugin#0'].survivedCount, 1);

  assert.equal(report.byStage['ReplacePlugin#0'].changedCount, 1);
  assert.equal(report.byStage['ReplacePlugin#0'].survivedCount, 1);
});

test('T07b: marks reverted stage as cancelled_out and detects pipelineRevision reorder', () => {
  const engine = makeObserveEngine();
  const rev1 = computePipelineRevision(['ClockPlugin', 'TrayPlugin']);
  const rev2 = computePipelineRevision(['TrayPlugin', 'ClockPlugin']);
  assert.notEqual(rev1, rev2);

  const baseBody = {
    model: 'm-p0b',
    messages: [
      { role: 'system', content: 'SYS_STABLE_CONTENT' },
      { role: 'user', content: 'HISTORY_1' },
      { role: 'user', content: 'HISTORY_2' },
      { role: 'user', content: 'TAIL_OLD' },
    ],
  };

  // 第 1 轮建立基线
  const tr0 = engine.begin({ model: 'm-p0b', route: 'https://p0b.invalid', agent: 'a', sessionId: 's-t07b' });
  tr0.setPipelineRevision(rev1);
  tr0.stage('ClockPlugin', 0, 'in', baseBody.messages);
  tr0.stage('ClockPlugin', 0, 'out', baseBody.messages);
  tr0.stage('TrayPlugin', 0, 'in', baseBody.messages);
  tr0.stage('TrayPlugin', 0, 'out', baseBody.messages);
  runAndAccept(tr0, baseBody);
  engine.drainEvents();

  // 第 2 轮：ClockPlugin 改写第 0 条，但 TrayPlugin 把时钟搬回尾部并恢复第 0 条 -> 第 0 条被消除，最终分叉在第 3 条
  const tr1 = engine.begin({ model: 'm-p0b', route: 'https://p0b.invalid', agent: 'a', sessionId: 's-t07b' });
  tr1.setPipelineRevision(rev1);
  const startMsgs = [
    { role: 'system', content: 'SYS_STABLE_CONTENT' },
    { role: 'user', content: 'HISTORY_1' },
    { role: 'user', content: 'HISTORY_2' },
    { role: 'user', content: 'TAIL_OLD' },
  ];
  tr1.stage('ClockPlugin', 0, 'in', startMsgs);
  const afterClock = [
    { role: 'system', content: 'SYS_STABLE_CONTENT [CLOCK=23:15]' },
    { role: 'user', content: 'HISTORY_1' },
    { role: 'user', content: 'HISTORY_2' },
    { role: 'user', content: 'TAIL_OLD' },
  ];
  tr1.stage('ClockPlugin', 0, 'out', afterClock);

  tr1.stage('TrayPlugin', 0, 'in', afterClock);
  const afterTray = [
    { role: 'system', content: 'SYS_STABLE_CONTENT' },
    { role: 'user', content: 'HISTORY_1' },
    { role: 'user', content: 'HISTORY_2' },
    { role: 'user', content: 'TAIL_OLD [CLOCK=23:15]' },
  ];
  tr1.stage('TrayPlugin', 0, 'out', afterTray);

  runAndAccept(tr1, { model: 'm-p0b', messages: afterTray });
  const r1Events = engine.drainEvents();
  const r1Dispatch = r1Events.find((e) => e.event === 'dispatch');
  assert.equal(r1Dispatch.firstDiff?.messageIndex, 3);

  const r1Report = buildContinuityReport(r1Events);
  assert.equal(r1Report.byStage['ClockPlugin#0'].cancelledOutCount, 1);
  assert.equal(r1Report.byStage['ClockPlugin#0'].survivedCount, 0);
  assert.equal(r1Report.byStage['TrayPlugin#0'].survivedCount, 0); // Tray 首次差异在 0（恢复动作），不把恢复误判为破坏者

  // 第 3 轮：节点重排，pipelineRevision 变化 -> stageOrderChanged=true 且不做跨轮同阶段配对
  const tr2 = engine.begin({ model: 'm-p0b', route: 'https://p0b.invalid', agent: 'a', sessionId: 's-t07b' });
  tr2.setPipelineRevision(rev2);
  tr2.stage('TrayPlugin', 0, 'in', afterTray);
  tr2.stage('TrayPlugin', 0, 'out', afterTray);
  runAndAccept(tr2, { model: 'm-p0b', messages: afterTray });
  const r2Events = engine.drainEvents();
  const stageEv = r2Events.find((e) => e.event === 'stage_diff' && e.stageKey === 'TrayPlugin');
  assert.equal(stageEv.stageOrderChanged, true);
  assert.equal(stageEv.crossTurnComparison, null);

  // $StaticPlaceholderInjection 前导 $ 被清洗为 StaticPlaceholderInjection，避免被 telemetry 白名单置 null
  const tr3 = engine.begin({ model: 'm-p0b', route: 'https://p0b.invalid', agent: 'a', sessionId: 's-t07b-static' });
  tr3.stage('$StaticPlaceholderInjection', 0, 'in', startMsgs);
  tr3.stage('$StaticPlaceholderInjection', 0, 'out', startMsgs);
  runAndAccept(tr3, { model: 'm-p0b', messages: startMsgs });
  const s3 = engine.drainEvents().find((e) => e.event === 'stage_diff');
  assert.equal(s3.stageKey, 'StaticPlaceholderInjection');
});

// =============================================================================
// T08: Nova 与溟月布局对照（时钟位置、真 system 与虚拟 user 托盘分离报告）
// =============================================================================
test('T08: separates clock source from final dispatch spot across Nova-like and Mingyue-like layouts', () => {
  const engine = makeObserveEngine();
  const rev = computePipelineRevision(['TarSysPrompt', 'MemoryThinkingTray', 'RAGDiaryPlugin']);

  const runPair = (sessionId, makeMessages) => {
    const tr0 = engine.begin({ model: 'm-layout', route: 'https://l.invalid', agent: 'a', sessionId });
    tr0.setPipelineRevision(rev);
    const m0 = makeMessages('23:00:00', 'RAG_V1');
    tr0.stage('TarSysPrompt', 0, 'in', m0);
    tr0.stage('TarSysPrompt', 0, 'out', m0);
    runAndAccept(tr0, { model: 'm-layout', messages: m0 }, 'm-layout', 'https://l.invalid');
    engine.drainEvents();

    const tr1 = engine.begin({ model: 'm-layout', route: 'https://l.invalid', agent: 'a', sessionId });
    tr1.setPipelineRevision(rev);
    const m1 = makeMessages('23:01:00', 'RAG_V1');
    tr1.stage('TarSysPrompt', 0, 'in', m0);
    tr1.stage('TarSysPrompt', 0, 'out', m1);
    runAndAccept(tr1, { model: 'm-layout', messages: m1 }, 'm-layout', 'https://l.invalid');
    return engine.drainEvents();
  };

  // Nova 原型：时钟在 message[0]（真 system 头部）
  const novaEvents = runPair('s-nova', (clock, rag) => [
    { role: 'system', content: `ROLE_CORE CLOCK=${clock}` },
    { role: 'user', content: 'HISTORY_STABLE' },
    { role: 'assistant', content: 'ASSISTANT_STABLE' },
    { role: 'user', content: `VIRTUAL_TRAY ${rag}` },
  ]);
  const novaDispatch = novaEvents.find((e) => e.event === 'dispatch');
  assert.equal(novaDispatch.firstDiff?.domain, 'messages');
  assert.equal(novaDispatch.firstDiff?.messageIndex, 0);
  assert.equal(novaDispatch.evidence, 'candidate');

  // 溟月原型：时钟位于尾部虚拟 user 托盘（message[3]），message[0] 保持不动
  const mingyueEvents = runPair('s-mingyue', (clock, rag) => [
    { role: 'system', content: 'ROLE_CORE_STATIC' },
    { role: 'user', content: 'HISTORY_STABLE' },
    { role: 'assistant', content: 'ASSISTANT_STABLE' },
    { role: 'user', content: `VIRTUAL_TRAY CLOCK=${clock} ${rag}` },
  ]);
  const mingyueDispatch = mingyueEvents.find((e) => e.event === 'dispatch');
  assert.equal(mingyueDispatch.firstDiff?.domain, 'messages');
  assert.equal(mingyueDispatch.firstDiff?.messageIndex, 3);
  assert.ok(mingyueDispatch.verifiedCommonBytes > novaDispatch.verifiedCommonBytes);

  // 未采样（sessionSampleRate=0）不产生 stage_diff 且 off 模式返回 NOOP_TRACE
  const lightEng = makeObserveEngine({ diagnostics: { sessionSampleRate: 0 } });
  const trLight = lightEng.begin({ model: 'm-layout', route: 'https://l.invalid', agent: 'a', sessionId: 's-light' });
  trLight.stage('TarSysPrompt', 0, 'in', [{ role: 'system', content: 'A' }]);
  trLight.stage('TarSysPrompt', 0, 'out', [{ role: 'system', content: 'B' }]);
  runAndAccept(trLight, { model: 'm-layout', messages: [{ role: 'system', content: 'B' }] }, 'm-layout', 'https://l.invalid');
  assert.equal(lightEng.getEvents().filter((e) => e.event === 'stage_diff').length, 0);

  const offEng = createEngine({ config: { schemaVersion: 1, mode: 'off' } });
  assert.equal(offEng.begin({ model: 'm-layout' }), NOOP_TRACE);
});

// =============================================================================
// P0b Report: 阶段去重优先终态、前缀留存排除 partial/cold、显式零/缺失分离与零泄露
// =============================================================================
test('P0b report: aggregates deduplicated stages, strict retention/usage denominators, and redacts secrets', () => {
  const sampleEvents = [
    {
      event: 'dispatch',
      runId: 'r-1',
      scopeId: 's_a',
      routeId: 'r_x',
      model: 'm1',
      phase: 'initial',
      baselineKind: 'none',
      comparison: 'cold',
      verifiedCommonBytes: 0,
      previousComparableBytes: 0,
      partial: false,
      reason: 'cold_start',
      evidence: 'unknown',
    },
    {
      event: 'settlement',
      runId: 'r-1',
      scopeId: 's_a',
      routeId: 'r_x',
      model: 'm1',
      phase: 'initial',
      baselineKind: 'none',
      outcome: 'accepted',
      usage: { inputTotal: 1000, cacheRead: 0, cacheWrite: null, output: 50, status: 'reported', source: 'chat' },
    },
    {
      event: 'dispatch',
      runId: 'r-2',
      scopeId: 's_a',
      routeId: 'r_x',
      model: 'm1',
      phase: 'tool',
      baselineKind: 'previous_hop',
      comparison: 'append',
      verifiedCommonBytes: 800,
      previousComparableBytes: 1000,
      partial: false,
      firstDiff: { domain: 'messages', messageIndex: 2 },
      evidence: 'candidate',
    },
    // partial 截断样本不得进入 prefixRetention 分母
    {
      event: 'dispatch',
      runId: 'r-3',
      scopeId: 's_b',
      routeId: 'r_x',
      model: 'm1',
      phase: 'tool',
      baselineKind: 'previous_hop',
      comparison: 'partial',
      verifiedCommonBytes: 100,
      previousComparableBytes: 5000,
      partial: true,
      evidence: 'unknown',
    },
    {
      event: 'settlement',
      runId: 'r-2',
      scopeId: 's_a',
      routeId: 'r_x',
      model: 'm1',
      phase: 'tool',
      baselineKind: 'previous_hop',
      outcome: 'accepted',
      usage: { inputTotal: 1000, cacheRead: 800, cacheWrite: null, output: 20, status: 'reported', source: 'chat' },
    },
    // 缺失 usage 不进入 weightedReadRatio 分母
    {
      event: 'settlement',
      runId: 'r-3',
      scopeId: 's_b',
      routeId: 'r_x',
      model: 'm1',
      phase: 'tool',
      baselineKind: 'previous_hop',
      outcome: 'incomplete',
      usage: { inputTotal: null, cacheRead: null, cacheWrite: null, output: null, status: 'missing', source: 'chat' },
    },
    // 同阶段先发 survivesDispatch:null 再补发终态 survivesDispatch:true，报告必须去重只计 1 次且采信终态
    {
      event: 'stage_diff',
      runId: 'r-2',
      scopeId: 's_a',
      pipelineRevision: 'pl_1',
      stageKey: 'RAGDiaryPlugin',
      ordinal: 0,
      edge: 'out',
      comparison: 'modified',
      firstDiff: { domain: 'messages', messageIndex: 2 },
      evidence: 'candidate',
      survivesDispatch: null,
    },
    {
      event: 'stage_diff',
      runId: 'r-2',
      scopeId: 's_a',
      pipelineRevision: 'pl_1',
      stageKey: 'RAGDiaryPlugin',
      ordinal: 0,
      edge: 'out',
      comparison: 'modified',
      firstDiff: { domain: 'messages', messageIndex: 2 },
      evidence: 'candidate',
      survivesDispatch: true,
    },
    {
      event: 'run_summary',
      runId: 'r-1',
      scopeId: 's_a',
      attemptsTotal: 1,
      attemptsAccepted: 1,
      hopsTotal: 1,
      duplicateSettlements: 0,
      droppedErrors: 0,
      outcome: 'accepted',
    },
    {
      event: 'run_summary',
      runId: 'r-2',
      scopeId: 's_a',
      attemptsTotal: 1,
      attemptsAccepted: 1,
      hopsTotal: 1,
      duplicateSettlements: 0,
      droppedErrors: 0,
      outcome: 'accepted',
    },
  ];

  const report = buildContinuityReport(sampleEvents);
  assert.equal(report.overview.runCount, 2);
  assert.equal(report.overview.sessionCount, 2);
  assert.equal(report.overview.prefixSamples, 1);
  assert.equal(report.overview.partialDispatches, 1);
  assert.equal(report.overview.prefixRetention, 0.8);
  assert.equal(report.overview.usage.comparableCount, 2);
  assert.equal(report.overview.usage.explicitZeroCount, 1);
  assert.equal(report.overview.usage.missingCount, 1);
  assert.equal(report.overview.usage.weightedReadRatio, 0.4);

  assert.equal(report.byStage['RAGDiaryPlugin#0'].samples, 1);
  assert.equal(report.byStage['RAGDiaryPlugin#0'].survivedCount, 1);
  assert.equal(report.byStage['RAGDiaryPlugin#0'].firstDiffHistogram['messages[2]'], 1);

  const text = formatContinuityReport(report);
  assert.match(text, /前缀留存率.*80\.00%/);
  assert.match(text, /用量加权读取率.*40\.00%/);
  assert.match(text, /RAGDiaryPlugin#0: samples=1 changed=1 survived=1/);
});
