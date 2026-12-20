'use strict';

/**
 * CCE v2 — P4a 双端合成回放与 T16–T17 首差异定位夹具
 *
 * 覆盖 docs/CONTEXT_CONTINUITY_ENGINE.md §25：
 * - T16：无变化两轮、无工具与并行工具、流式与非流式，三口径对比：
 *        prev_first_hop → next_first_hop / prev_last_hop → next_first_hop / same_turn hop_k → hop_{k+1}
 * - T17：单变量突变（时钟、托盘深度、工具回执表示、工具顺序、RAG 版本、窗口重建、首块篡改报警）
 * - 真正导入 VCPChat 的 ESM 模块（modules/chat/hostedToolHistory.js）与 VCPToolBox 的 CCE 指纹/规划器，
 *   并发往本地假上游 HTTP 服务捕获最终出站 JSON body。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const cce = require('../modules/contextContinuity');

const VCPCHAT_ROOT = path.resolve(__dirname, '..', '..', 'VCPChat');

async function loadVcpChatHostedToolHistory() {
  const target = path.join(VCPCHAT_ROOT, 'modules', 'chat', 'hostedToolHistory.js');
  return import(pathToFileURL(target).href);
}

function startCaptureServer() {
  const captured = [];
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = JSON.parse(raw); } catch { body = null; }
      captured.push({ url: req.url, headers: req.headers, body, raw });
      if (body?.stream === true) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 96 } } })}\n\n`);
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 96 } },
        }));
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
        captured,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function dispatchToFakeUpstream(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  await res.text();
  return res.status;
}

function makeRagBlock(dbName, version, entries) {
  const meta = JSON.stringify({ dbName, diaryNames: [dbName], version });
  const body = entries.map((e) => `* [2026-12-20] - 溟月\n${e.text}\n    [路径: ${e.path}]`).join('\n');
  return `<!-- VCP_RAG_BLOCK_START ${meta} -->\n[检索到 ${entries.length} 条相关记忆]\n${body}\n<!-- VCP_RAG_BLOCK_END -->`;
}

function makeStableSystem({ clock = '2026-12-20 17:00:00', ragVersion = 'v1', trayDepth = 'inline' } = {}) {
  const base = '# Role: 溟月\n稳定人格主干与编程约束。';
  const rag = makeRagBlock('溟月的开发', ragVersion, [
    { path: 'file:///dev/a.txt', text: '条目A：前缀缓存必须稳定。' },
  ]);
  const env = `当前时间：${clock}`;
  if (trayDepth === 'inline') return `${base}\n\n${env}\n\n${rag}`;
  return `${base}\n\n${rag}`;
}

function buildComparisonLedger(prevFirst, prevLast, nextFirst, prevHop, nextHop) {
  const opts = { blockBytes: 64, maxScanBytesPerHop: 4 * 1024 * 1024 };
  const sPrevFirst = cce.snapshotRequest(prevFirst, opts);
  const sPrevLast = cce.snapshotRequest(prevLast, opts);
  const sNextFirst = cce.snapshotRequest(nextFirst, opts);
  const sPrevHop = prevHop ? cce.snapshotRequest(prevHop, opts) : null;
  const sNextHop = nextHop ? cce.snapshotRequest(nextHop, opts) : null;
  return {
    firstToFirst: cce.compareSnapshots(sPrevFirst, sNextFirst),
    lastToFirst: cce.compareSnapshots(sPrevLast, sNextFirst),
    sameTurn: sPrevHop && sNextHop ? cce.compareSnapshots(sPrevHop, sNextHop) : null,
  };
}

function buildNativeParallelTurn(systemText, userText, toolCalls, toolResults) {
  const msgs = [
    { role: 'system', content: systemText },
    { role: 'user', content: userText },
    { role: 'assistant', content: null, tool_calls: toolCalls },
    ...toolResults,
  ];
  return msgs;
}

test('T16: 无变化两轮（无工具与并行工具，流式与非流式）三口径对比均能完整报告首差异与可比字节', async () => {
  const srv = await startCaptureServer();
  try {
    const tools = [
      { type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
      { type: 'function', function: { name: 'run_test', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } } },
    ];
    const sys = makeStableSystem();

    for (const stream of [false, true]) {
      // 场景 A：无工具纯追加两轮
      const t1First = { model: 'gpt-test', stream, tools, messages: [{ role: 'system', content: sys }, { role: 'user', content: '你好，检查状态' }] };
      const t1Last = t1First;
      const t2First = { model: 'gpt-test', stream, tools, messages: [...t1Last.messages, { role: 'assistant', content: '状态正常' }, { role: 'user', content: '继续下一步' }] };

      await dispatchToFakeUpstream(srv.url, t1First);
      await dispatchToFakeUpstream(srv.url, t2First);
      const sent1 = srv.captured.at(-2).body;
      const sent2 = srv.captured.at(-1).body;

      const noToolCmp = buildComparisonLedger(sent1, sent1, sent2, sent1, sent2);
      assert.equal(noToolCmp.firstToFirst.comparison, 'append');
      assert.equal(noToolCmp.lastToFirst.comparison, 'append');
      assert.equal(noToolCmp.firstToFirst.firstDiff, null);
      assert.ok(noToolCmp.firstToFirst.verifiedCommonBytes > 0);
      assert.equal(noToolCmp.lastToFirst.previousComparableBytes, noToolCmp.lastToFirst.verifiedCommonBytes);

      // 场景 B：原生并行工具事务（第1轮首跳→第1轮末跳→第2轮首跳保持原生表示）
      const calls = [
        { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } },
        { id: 'call_2', type: 'function', function: { name: 'run_test', arguments: '{"cmd":"node --test"}' } },
      ];
      const results = [
        { role: 'tool', tool_call_id: 'call_1', name: 'read_file', content: 'export const ok = 1;' },
        { role: 'tool', tool_call_id: 'call_2', name: 'run_test', content: 'pass 1 / fail 0' },
      ];
      const p1First = { model: 'gpt-test', stream, tools, messages: [{ role: 'system', content: sys }, { role: 'user', content: '查文件并跑测试' }] };
      const p1Last = { model: 'gpt-test', stream, tools, messages: buildNativeParallelTurn(sys, '查文件并跑测试', calls, results) };
      const p2First = { model: 'gpt-test', stream, tools, messages: [...p1Last.messages, { role: 'assistant', content: '全部通过' }, { role: 'user', content: '继续' }] };

      await dispatchToFakeUpstream(srv.url, p1First);
      await dispatchToFakeUpstream(srv.url, p1Last);
      await dispatchToFakeUpstream(srv.url, p2First);
      const sP1F = srv.captured.at(-3).body;
      const sP1L = srv.captured.at(-2).body;
      const sP2F = srv.captured.at(-1).body;

      const parallelCmp = buildComparisonLedger(sP1F, sP1L, sP2F, sP1F, sP1L);
      assert.equal(parallelCmp.sameTurn.comparison, 'append');
      assert.equal(parallelCmp.firstToFirst.comparison, 'append');
      assert.equal(parallelCmp.lastToFirst.comparison, 'append');
      assert.equal(parallelCmp.lastToFirst.firstDiff, null);
    }
  } finally {
    await srv.close();
  }
});

test('T17: 单变量突变准确暴露首差异（时钟/托盘深度/工具回执表示/工具顺序/RAG版本/窗口/首块篡改）', async () => {
  const { expandHostedHistoryMessage } = await loadVcpChatHostedToolHistory();

  const tools = [
    { type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
    { type: 'function', function: { name: 'run_test', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } } },
  ];
  const baseSys = makeStableSystem({ clock: '2026-12-20 17:00:00', ragVersion: 'v1', trayDepth: 'inline' });
  const baseCalls = [
    { id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } },
  ];
  const baseResults = [
    { role: 'tool', tool_call_id: 'call_a', name: 'read_file', content: 'ok' },
  ];
  const baseLastHop = {
    model: 'gpt-test',
    tools,
    messages: buildNativeParallelTurn(baseSys, '执行任务', baseCalls, baseResults),
  };
  const baseSnap = cce.snapshotRequest(baseLastHop, { blockBytes: 64 });

  // 1) 时钟变化 → 首差异在 messages[0]（system）
  const clockChanged = {
    ...baseLastHop,
    messages: [
      { role: 'system', content: makeStableSystem({ clock: '2026-12-20 17:00:09' }) },
      ...baseLastHop.messages.slice(1),
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'next' },
    ],
  };
  const cClock = cce.compareSnapshots(baseSnap, cce.snapshotRequest(clockChanged, { blockBytes: 64 }));
  assert.notEqual(cClock.comparison, 'append');
  assert.equal(cClock.firstDiff?.domain, 'messages');
  assert.equal(cClock.firstDiff?.messageIndex, 0);

  // 2) 托盘深度移位（从 system 内移到 user 尾部）→ 首差异在 messages[0]
  const trayMoved = {
    ...baseLastHop,
    messages: [
      { role: 'system', content: makeStableSystem({ trayDepth: 'tail' }) },
      ...baseLastHop.messages.slice(1),
      { role: 'user', content: '[系统提示:]\n当前时间：2026-12-20 17:00:00' },
    ],
  };
  const cTray = cce.compareSnapshots(baseSnap, cce.snapshotRequest(trayMoved, { blockBytes: 64 }));
  assert.notEqual(cTray.comparison, 'append');
  assert.equal(cTray.firstDiff?.messageIndex, 0);

  // 3) 真实 VCPChat hostedToolHistory.expandHostedHistoryMessage 跨轮展开 → 首差异在工具回执位 messages[2]
  const receiptText = '<<<[VCP_TOOL_BATCH_START:batch_1]>>>\nread_file: ok\n<<<[VCP_TOOL_BATCH_END:batch_1]>>>';
  const hostedMsg = {
    role: 'assistant',
    content: `${receiptText}已完成读取`,
    assistantSegments: [
      { tool_calls: baseCalls },
      { content: receiptText, receipt: true },
      { content: '已完成读取' },
    ],
  };
  const expanded = expandHostedHistoryMessage(hostedMsg);
  assert.equal(expanded[0]?.role, 'user');
  assert.equal(expanded[0]?.tool_calls, undefined);
  assert.equal(expanded[1]?.role, 'assistant');
  const hostedNextTurn = {
    ...baseLastHop,
    messages: [
      baseLastHop.messages[0],
      baseLastHop.messages[1],
      ...expanded,
      { role: 'user', content: '继续' },
    ],
  };
  const cReceipt = cce.compareSnapshots(baseSnap, cce.snapshotRequest(hostedNextTurn, { blockBytes: 64 }));
  assert.notEqual(cReceipt.comparison, 'append');
  assert.equal(cReceipt.firstDiff?.domain, 'messages');
  assert.equal(cReceipt.firstDiff?.messageIndex, 2);

  // 4) 工具顺序变更 → 首差异在 tools 域且 toolsChanged=true
  const reorderedTools = {
    ...baseLastHop,
    tools: [tools[1], tools[0]],
    messages: [...baseLastHop.messages, { role: 'assistant', content: 'done' }, { role: 'user', content: 'next' }],
  };
  const cTools = cce.compareSnapshots(baseSnap, cce.snapshotRequest(reorderedTools, { blockBytes: 64 }));
  assert.equal(cTools.toolsChanged, true);
  assert.equal(cTools.firstDiff?.domain, 'tools');

  // 5) RAG 版本变更（原地改写 system 块）→ 首差异在 messages[0]
  const ragChanged = {
    ...baseLastHop,
    messages: [
      { role: 'system', content: makeStableSystem({ ragVersion: 'v2' }) },
      ...baseLastHop.messages.slice(1),
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'next' },
    ],
  };
  const cRag = cce.compareSnapshots(baseSnap, cce.snapshotRequest(ragChanged, { blockBytes: 64 }));
  assert.notEqual(cRag.comparison, 'append');
  assert.equal(cRag.firstDiff?.messageIndex, 0);

  // 6) 窗口重建（历史被压缩检查点取代）→ 报非 append 且首差异在 messages[1]
  const windowed = {
    ...baseLastHop,
    messages: [
      baseLastHop.messages[0],
      { role: 'user', content: '<context_checkpoint>摘要</context_checkpoint>' },
      { role: 'user', content: 'next' },
    ],
  };
  const cWindow = cce.compareSnapshots(baseSnap, cce.snapshotRequest(windowed, { blockBytes: 64 }));
  assert.notEqual(cWindow.comparison, 'append');
  assert.equal(cWindow.firstDiff?.messageIndex, 1);

  // 7) 负对照：人为篡改首块（system）绝不能误判为 equal/append，必须报警
  const tampered = {
    ...baseLastHop,
    messages: [{ role: 'system', content: 'TAMPERED\n' + baseSys }, ...baseLastHop.messages.slice(1)],
  };
  const cTamper = cce.compareSnapshots(baseSnap, cce.snapshotRequest(tampered, { blockBytes: 64 }));
  assert.equal(cTamper.comparison, 'modified');
  assert.equal(cTamper.firstDiff?.messageIndex, 0);
  assert.equal(cTamper.verifiedCommonBytes, 0);
});
