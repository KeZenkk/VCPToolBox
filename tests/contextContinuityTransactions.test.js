'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const ChatCompletionHandler = require('../modules/chatCompletionHandler');
const StreamHandler = require('../modules/handlers/streamHandler');
const NonStreamHandler = require('../modules/handlers/nonStreamHandler');
const {
  createEngine,
  parseConfig,
  snapshotRequest,
  planOutboundRequest,
  isValidToolTransactionBoundary,
  inspectToolCallPairs,
  preserveArrayMetadata,
  preserveReceipts,
  planRagBlockProjection,
  applyRagDeltaMessages,
  RAG_DELTA_TAG,
} = require('../modules/contextContinuity');

function makeRagBlock({ dbName = '溟月的开发', diaryNames = ['溟月的开发'], virtualIndex = false, entries = [] } = {}) {
  const meta = JSON.stringify({ dbName, diaryNames, virtualIndex });
  const body = entries.length > 0
    ? `\n[检索到 ${entries.length} 条相关记忆]\n${entries.join('\n')}\n[--- 检索结束 ---]\n`
    : '\n[检索到 0 条相关记忆]\n[--- 检索结束 ---]\n';
  return `<!-- VCP_RAG_BLOCK_START ${meta} -->${body}<!-- VCP_RAG_BLOCK_END -->`;
}

function makeStreamResp(chunks) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'text/event-stream', forEach: () => {} },
    body: Readable.from(chunks),
  };
}

function makeJsonResp(payload) {
  const text = JSON.stringify(payload);
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json', forEach: () => {} },
    arrayBuffer: async () => Buffer.from(text, 'utf8'),
    text: async () => text,
    clone: () => ({ text: async () => text }),
  };
}

test('P2 config & kill-switch: loopAppend/memoryDelta default false, reject invalid types, and CCE_DISABLED=1 clears both', () => {
  const def = parseConfig({ schemaVersion: 1, mode: 'observe' });
  assert.equal(def.features.loopAppend, false);
  assert.equal(def.features.memoryDelta, false);
  assert.equal(def.features.crossTurn, false);
  assert.equal(def.features.windowAdvice, false);

  const enabled = parseConfig({
    schemaVersion: 1,
    mode: 'observe',
    features: { loopAppend: true, memoryDelta: true, crossTurn: true, windowAdvice: true },
  }, { warn: () => {} });
  assert.equal(enabled.features.loopAppend, true);
  assert.equal(enabled.features.memoryDelta, true);
  assert.equal(enabled.features.crossTurn, true);
  assert.equal(enabled.features.windowAdvice, false);

  const badType = parseConfig({ schemaVersion: 1, mode: 'observe', features: { loopAppend: 'yes' } }, { warn: () => {} });
  assert.equal(badType.mode, 'off');
  assert.equal(badType.features.loopAppend, false);

  const prevDisabled = process.env.CCE_DISABLED;
  const prevMode = process.env.CCE_MODE;
  try {
    process.env.CCE_DISABLED = '1';
    const killed = parseConfig({ schemaVersion: 1, mode: 'observe', features: { loopAppend: true, memoryDelta: true, crossTurn: true } });
    assert.equal(killed.mode, 'off');
    assert.equal(killed.features.loopAppend, false);
    assert.equal(killed.features.memoryDelta, false);
    assert.equal(killed.features.crossTurn, false);

    delete process.env.CCE_DISABLED;
    process.env.CCE_MODE = 'off';
    const killedMode = parseConfig({ schemaVersion: 1, mode: 'observe', features: { loopAppend: true, memoryDelta: true, crossTurn: true } });
    assert.equal(killedMode.mode, 'off');
    assert.equal(killedMode.features.loopAppend, false);
    assert.equal(killedMode.features.memoryDelta, false);
    assert.equal(killedMode.features.crossTurn, false);
  } finally {
    if (prevDisabled === undefined) delete process.env.CCE_DISABLED; else process.env.CCE_DISABLED = prevDisabled;
    if (prevMode === undefined) delete process.env.CCE_MODE; else process.env.CCE_MODE = prevMode;
  }
});

test('T01-T05 planner: disabled passthrough, append-only preservation, controlled reasons, and fallback/tools/history detection', () => {
  const baseBody = {
    model: 'gpt-5-mini',
    tools: [{ type: 'function', function: { name: 'alpha', parameters: { type: 'object' } } }],
    messages: [
      { role: 'system', content: 'sys prompt' },
      { role: 'user', content: 'hello' },
    ],
  };

  // Disabled -> exact same reference (zero behavior change)
  const offPlan = planOutboundRequest(baseBody, { enabled: false });
  assert.equal(offPlan.body, baseBody);
  assert.equal(offPlan.disposition, 'passthrough');
  assert.ok(offPlan.reasons.includes('loop_append_disabled'));

  // Cold start
  const cold = planOutboundRequest(baseBody, { enabled: true, previousSnapshot: null });
  assert.equal(cold.body, baseBody);
  assert.equal(cold.disposition, 'preserved');
  assert.ok(cold.reasons.includes('cold_start'));

  const prevSnap = snapshotRequest(baseBody);

  // Append-only next hop preserves prefix
  const appended = {
    ...baseBody,
    messages: [
      ...baseBody.messages,
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'next' },
    ],
  };
  const appendPlan = planOutboundRequest(appended, { enabled: true, previousSnapshot: prevSnap, baseRevision: 1 });
  assert.equal(appendPlan.disposition, 'preserved');
  assert.equal(appendPlan.prefixPreserved, true);
  assert.equal(appendPlan.body, appended);
  assert.ok(appendPlan.reasons.includes('append_preserved'));

  // Tools changed -> rebased with tools_changed
  const toolsChanged = {
    ...appended,
    tools: [{ type: 'function', function: { name: 'beta', parameters: { type: 'object' } } }],
  };
  const tcPlan = planOutboundRequest(toolsChanged, { enabled: true, previousSnapshot: prevSnap });
  assert.equal(tcPlan.prefixPreserved, false);
  assert.equal(tcPlan.disposition, 'rebased');
  assert.ok(tcPlan.reasons.includes('tools_changed'));

  // History edit -> rebased with history_modified
  const historyEdited = {
    ...appended,
    messages: [{ role: 'system', content: 'sys prompt MODIFIED' }, ...appended.messages.slice(1)],
  };
  const hePlan = planOutboundRequest(historyEdited, { enabled: true, previousSnapshot: prevSnap });
  assert.equal(hePlan.prefixPreserved, false);
  assert.equal(hePlan.disposition, 'rebased');
  assert.ok(hePlan.reasons.includes('history_modified'));

  // Candidate trying to resurrect a revoked tool must be rejected
  const resurrectedCandidate = {
    ...baseBody,
    tools: [
      ...baseBody.tools,
      { type: 'function', function: { name: 'revoked_tool', parameters: { type: 'object' } } },
    ],
  };
  const revokedPlan = planOutboundRequest(baseBody, {
    enabled: true,
    previousSnapshot: prevSnap,
    candidateBody: resurrectedCandidate,
    allowedTools: new Set(['alpha']),
  });
  assert.equal(revokedPlan.body, baseBody);
  assert.equal(revokedPlan.disposition, 'required_rewrite');
  assert.ok(revokedPlan.reasons.includes('candidate_rejected_tool_auth'));

  // Candidate exceeding budget falls back to projectedBody
  const safeCandidate = { ...appended };
  const budgetFallbackPlan = planOutboundRequest(baseBody, {
    enabled: true,
    previousSnapshot: prevSnap,
    candidateBody: safeCandidate,
    checkBudget: (b) => ({ over: b === safeCandidate }),
  });
  assert.equal(budgetFallbackPlan.body, baseBody);
  assert.equal(budgetFallbackPlan.disposition, 'budget_fallback');
  assert.ok(budgetFallbackPlan.reasons.includes('budget_exceeded'));

  // Second replan blocked by replan_limit_reached
  const replanCapped = planOutboundRequest(baseBody, {
    enabled: true,
    previousSnapshot: prevSnap,
    candidateBody: safeCandidate,
    replanned: true,
  });
  assert.equal(replanCapped.body, baseBody);
  assert.ok(replanCapped.reasons.includes('replan_limit_reached'));

  // Multi-model fallback refuses candidate bound to single model history
  const multiFallbackPlan = planOutboundRequest(baseBody, {
    enabled: true,
    previousSnapshot: prevSnap,
    candidateBody: safeCandidate,
    modelFallbackCandidates: ['gpt-5-mini', 'gpt-5-backup'],
  });
  assert.equal(multiFallbackPlan.body, baseBody);
  assert.ok(multiFallbackPlan.reasons.includes('multi_model_fallback'));
});

test('T06-T07 negative controls: unclosed tool groups, orphan tools, duplicate IDs, and metadata/WeakMap preservation', () => {
  // Valid closed group
  const closed = [
    { role: 'user', content: 'run' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
  ];
  assert.equal(isValidToolTransactionBoundary(closed), true);
  const closedInfo = inspectToolCallPairs(closed);
  assert.equal(closedInfo.pairCount, 1);
  assert.equal(closedInfo.hasTrailingUnclosedToolGroup, false);
  assert.equal(closedInfo.hasInteriorUnclosedToolGroup, false);
  assert.equal(closedInfo.duplicateIds.length, 0);
  assert.equal(closedInfo.orphanToolIndices.length, 0);

  // Negative 1: unclosed assistant.tool_calls (missing tool reply)
  const unclosed = closed.slice(0, 2);
  assert.equal(isValidToolTransactionBoundary(unclosed), false);

  // Negative 2: orphan tool message
  const orphan = [{ role: 'user', content: 'hi' }, { role: 'tool', tool_call_id: 'ghost', content: 'oops' }];
  assert.equal(isValidToolTransactionBoundary(orphan), false);

  // Negative 3: duplicate tool_call_id
  const dup = [
    { role: 'assistant', content: null, tool_calls: [
      { id: 'dup1', type: 'function', function: { name: 'f', arguments: '{}' } },
      { id: 'dup1', type: 'function', function: { name: 'g', arguments: '{}' } },
    ] },
    { role: 'tool', tool_call_id: 'dup1', content: 'a' },
    { role: 'tool', tool_call_id: 'dup1', content: 'b' },
  ];
  assert.equal(isValidToolTransactionBoundary(dup), false);

  // Preserve non-index array metadata (e.g. OneRing) & WeakMap receipts
  const src = [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }];
  Object.defineProperty(src, '__oneRingMeta', { value: { version: 7 }, enumerable: false });
  const receipts = new WeakMap();
  receipts.set(src[1], { round: 2, groups: [{ name: 'Demo' }] });
  const dst = [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }, { role: 'user', content: 'extra' }];
  preserveArrayMetadata(src, dst);
  preserveReceipts(src, dst, receipts);
  assert.deepEqual(dst.__oneRingMeta, { version: 7 });
  assert.deepEqual(receipts.get(dst[1]), { round: 2, groups: [{ name: 'Demo' }] });
});

test('P2-C RAG delta projection: unchanged zero-touch, monotonic append preserves system[0], unclosed defers, removal/scope-change rewrites', async () => {
  const e1 = '* [2026-12-19] - 溟月\n[01:00] 记忆一\n    [路径: file:///溟月的开发/a.txt]';
  const e2 = '* [2026-12-20] - 溟月\n[02:00] 记忆二\n    [路径: file:///溟月的开发/b.txt]';
  const e1Updated = '* [2026-12-19] - 溟月\n[01:30] 记忆一（修订版）\n    [路径: file:///溟月的开发/a.txt]';

  const blockBase = makeRagBlock({ entries: [e1] });
  const blockAdded = makeRagBlock({ entries: [e1, e2] });
  const blockUpdated = makeRagBlock({ entries: [e1Updated] });
  const blockRemoved = makeRagBlock({ entries: [] });
  const blockScopeChanged = makeRagBlock({ dbName: '其他库', diaryNames: ['其他库'], entries: [e1, e2] });
  const blockError = makeRagBlock({ entries: ['[RAG ERROR] 数据库连接失败'] });

  const closedMessages = [
    { role: 'system', content: `前置人格\n${blockBase}` },
    { role: 'user', content: '查看进展' },
  ];
  Object.defineProperty(closedMessages, '__oneRingMeta', { value: { tag: 'keep-me' }, enumerable: false });

  // 1. Unchanged -> byte-identical system[0], no appended message
  const unchangedPlan = planRagBlockProjection({
    messages: closedMessages,
    oldBlock: blockBase,
    newBlock: blockBase,
    deltaEnabled: true,
  });
  assert.equal(unchangedPlan.disposition, 'unchanged');

  // 2. Monotonic append via REAL refreshRagBlocksIfNeeded
  let nextReturn = blockAdded;
  const pluginManager = {
    messagePreprocessors: new Map([['RAGDiaryPlugin', { refreshRagBlock: async () => nextReturn }]]),
  };
  const outAdded = await ChatCompletionHandler.refreshRagBlocksIfNeeded(
    closedMessages,
    { lastAiMessage: 'a', toolResultsText: 'b' },
    pluginManager,
    false,
    { deltaEnabled: true }
  );
  assert.equal(outAdded[0].content, closedMessages[0].content, 'system[0] must stay byte-identical on monotonic delta');
  assert.equal(outAdded.length, 3);
  assert.equal(outAdded[2].role, 'user');
  assert.ok(outAdded[2].content.includes(`<!-- ${RAG_DELTA_TAG} `));
  assert.ok(!outAdded[2].content.includes('VCP_RAG_BLOCK_START'), 'delta must never spoof privileged system RAG block');
  assert.deepEqual(outAdded.__oneRingMeta, { tag: 'keep-me' });

  // 3. Updated entry (same path) -> delta_append with [已更新]
  const updPlan = planRagBlockProjection({
    messages: closedMessages,
    oldBlock: blockBase,
    newBlock: blockUpdated,
    deltaEnabled: true,
  });
  assert.equal(updPlan.disposition, 'delta_append');
  assert.ok(updPlan.message.content.includes('[已更新]'));

  // 4. Unclosed assistant.tool_calls -> deferred_unpaired (MUST NOT splice user msg inside tool batch!)
  const unclosedMessages = [
    { role: 'system', content: `前置人格\n${blockBase}` },
    { role: 'user', content: '查文件' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
  ];
  const outUnclosed = await ChatCompletionHandler.refreshRagBlocksIfNeeded(
    unclosedMessages,
    { lastAiMessage: '', toolResultsText: '' },
    pluginManager,
    false,
    { deltaEnabled: true }
  );
  assert.equal(outUnclosed.length, unclosedMessages.length, 'must NOT splice delta message after unclosed tool_calls');
  assert.equal(outUnclosed[0].content, unclosedMessages[0].content);

  // 5. Removal -> required_rewrite (deleted memory MUST NOT linger in system[0])
  nextReturn = blockRemoved;
  const outRemoved = await ChatCompletionHandler.refreshRagBlocksIfNeeded(
    closedMessages,
    { lastAiMessage: '', toolResultsText: '' },
    pluginManager,
    false,
    { deltaEnabled: true }
  );
  assert.ok(!outRemoved[0].content.includes('记忆一'), 'removed memory must be rewritten out of system[0]');
  assert.equal(outRemoved.length, 2);

  // 6. Scope change & error body -> required_rewrite
  assert.equal(planRagBlockProjection({
    messages: closedMessages,
    oldBlock: blockBase,
    newBlock: blockScopeChanged,
    deltaEnabled: true,
  }).disposition, 'required_rewrite');
  assert.equal(planRagBlockProjection({
    messages: closedMessages,
    oldBlock: blockBase,
    newBlock: blockError,
    deltaEnabled: true,
  }).disposition, 'required_rewrite');

  // 7. Legacy mode (deltaEnabled=false) keeps exact original in-place rewrite
  nextReturn = blockAdded;
  const outLegacy = await ChatCompletionHandler.refreshRagBlocksIfNeeded(
    closedMessages,
    { lastAiMessage: '', toolResultsText: '' },
    pluginManager,
    false
  );
  assert.equal(outLegacy.length, 2);
  assert.ok(outLegacy[0].content.includes('记忆二'));

  // 8. applyRagDeltaMessages refuses unclosed boundary directly
  assert.equal(
    applyRagDeltaMessages(unclosedMessages, [{ role: 'user', content: 'illegal' }]),
    unclosedMessages
  );
});

test('T08-T09 + T13: StreamHandler and NonStreamHandler route all loop hops through shared planOutbound preserving multimodal/cache_control', async () => {
  const imagePart = { type: 'image_url', image_url: { url: 'https://example.com/chart.png', detail: 'high' } };
  const textPart = { type: 'text', text: 'keep me', cache_control: { type: 'ephemeral' } };
  const baseBody = {
    model: 'test-model',
    tools: [
      { type: 'function', function: { name: 'first_tool', parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'second_tool', parameters: { type: 'object' } } },
    ],
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: [textPart, imagePart] },
    ],
  };

  for (const stream of [false, true]) {
    const engine = createEngine({
      config: {
        schemaVersion: 1,
        mode: 'observe',
        diagnostics: { sessionSampleRate: 1 },
        features: { loopAppend: true, memoryDelta: true },
      },
    });
    const trace = engine.begin({ sessionId: `p2-${stream}`, agent: 'Mingyue', model: 'test-model', route: 'https://u.test' });
    const planCalls = [];
    const wireBodies = [];
    const planOutbound = (body, planCtx = {}) => {
      const plan = planOutboundRequest(body, {
        enabled: true,
        previousSnapshot: trace.lastAcceptedSnapshot || null,
        baseRevision: trace.revision || 0,
        ...planCtx,
      });
      trace.recordPlan(plan);
      planCalls.push({ disposition: plan.disposition, reasons: plan.reasons });
      return plan.body;
    };

    let callSeq = 0;
    const ctx = {
      originalBody: { ...baseBody, stream },
      planOutbound,
      continuityTrace: trace,
      pluginManager: { messagePreprocessors: new Map() },
      abortController: new AbortController(),
      apiRetries: 1,
      apiRetryDelay: 0,
      apiUrl: 'https://u.test',
      apiKey: 'k',
      ToolCallParser: {
        parse: (txt) => txt === 'RUN_TOOL' ? [{ name: 'Demo', args: {} }] : [],
        separate: (calls) => ({ normal: calls, archery: [] }),
      },
      toolExecutor: {
        execute: async () => ({ success: true, content: [{ type: 'text', text: 'tool-ok' }] }),
        executeAll: async () => [{ success: true, content: [{ type: 'text', text: 'tool-ok' }] }],
      },
      isToolResultError: () => false,
      fetchWithRetry: async (_url, options) => {
        callSeq += 1;
        wireBodies.push(JSON.parse(options.body));
        return stream
          ? makeStreamResp([
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'DONE' }, finish_reason: 'stop' }] })}\n\n`,
              'data: [DONE]\n\n',
            ])
          : makeJsonResp({ choices: [{ index: 0, message: { role: 'assistant', content: 'DONE' }, finish_reason: 'stop' }] });
      },
    };
    const res = {
      writableEnded: false,
      destroyed: false,
      write: (_v, cb) => { if (cb) cb(); },
      end: () => { res.writableEnded = true; },
      send: () => { res.writableEnded = true; },
      json: () => { res.writableEnded = true; },
    };
    const initial = stream
      ? makeStreamResp([
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'RUN_TOOL' }, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ])
      : makeJsonResp({ choices: [{ index: 0, message: { role: 'assistant', content: 'RUN_TOOL' }, finish_reason: 'stop' }] });

    await new (stream ? StreamHandler : NonStreamHandler)(ctx).handle({}, res, initial);
    assert.ok(planCalls.length >= 1, `stream=${stream} must invoke shared planOutbound`);
    assert.equal(callSeq, 1);
    assert.deepEqual(wireBodies[0].tools, baseBody.tools);
    assert.deepEqual(wireBodies[0].messages[1].content, [textPart, imagePart]);
  }
});
