'use strict';

/**
 * CCE v2 — ③(客户端双向闭环) + ①(上一轮 RAG 原位继承与尾增) 双仓真端到端联调验收
 *
 * 直接导入 VCPChat 真实 ESM 模块（contextContinuityClient.js / historyInvalidationDetector.js）
 * 与 VCPToolBox 真实 ChatCompletionHandler + ContextContinuityEngine + 本地 HTTP mock 上游，
 * 端到端验证：
 * 1. 两轮原位冻结 + 尾增差集 + X-VCP-CCE-Candidate 响应头双向闭环 + 控制字段剥离
 * 2. 未落盘中断/取消（无 commitAck）绝不错误回放未确认候选片段
 * 3. 用户编辑/删除经 VCPChat detectHistoryInvalidation 触发撤权清空，零幽灵复活
 * 4. 显式 forgetRules 同步至服务端 ScopedForgetStore，同时清除历史原位与拦住新召回
 * 5. 默认关闭（sessionSurface=false）零响应头、零结构变更门禁
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createServer } = require('node:http');
const { pathToFileURL } = require('node:url');

const ChatCompletionHandler = require('../modules/chatCompletionHandler');
const NonStreamHandler = require('../modules/handlers/nonStreamHandler');
const { formatToolResultBatch } = require('../modules/toolResultBatch');
const contextContinuity = require('../modules/contextContinuity');

function resolveVcpChatRoot() {
  const candidates = [
    process.env.VCPCHAT_ROOT,
    'D:\\VCPData\\VCPChat',
    path.resolve(__dirname, '..', '..', 'VCPChat'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'modules', 'chat', 'contextContinuityClient.js'))) {
      return dir;
    }
  }
  throw new Error(`Unable to locate VCPChat root in: ${candidates.join(', ')}`);
}

async function loadVcpChatCceModules() {
  const root = resolveVcpChatRoot();
  const clientMod = await import(pathToFileURL(path.join(root, 'modules', 'chat', 'contextContinuityClient.js')).href);
  return clientMod;
}

function makeRagBlock(dbName, entries) {
  const meta = JSON.stringify({ dbName, diaryNames: [dbName], engine: 'RiverMemo V5' });
  const body = entries
    .map((entry) => `* [2026-12-20] - 溟月\n${entry.text}\n    [路径: ${entry.path}]`)
    .join('\n');
  return `<!-- VCP_RAG_BLOCK_START ${meta} -->\n[检索到 ${entries.length} 条相关记忆]\n${body}\n<!-- VCP_RAG_BLOCK_END -->`;
}

function makeTrayUserMessage(ragBlock, clockText) {
  return {
    role: 'user',
    content: `[系统提示:]\n\n${ragBlock}\n\n当前时间：${clockText}`,
  };
}

function createMockRes() {
  const headers = new Map();
  const chunks = [];
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    headers,
    chunks,
    body: null,
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(name, value) {
      headers.set(String(name).toLowerCase(), value);
    },
    getHeader(name) {
      return headers.get(String(name).toLowerCase());
    },
    flushHeaders() {
      this.headersSent = true;
    },
    write(chunk, cb) {
      this.headersSent = true;
      chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      if (typeof cb === 'function') cb();
      return true;
    },
    end(chunk, cb) {
      if (typeof chunk === 'function') {
        cb = chunk;
        chunk = undefined;
      }
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      }
      this.headersSent = true;
      this.writableEnded = true;
      if (typeof cb === 'function') cb();
      this.emit('finish');
    },
    json(payload) {
      this.body = payload;
      this.headersSent = true;
      this.writableEnded = true;
      this.emit('finish');
    },
    send(buf) {
      const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
      try {
        this.json(JSON.parse(text));
      } catch {
        this.body = text;
        this.headersSent = true;
        this.writableEnded = true;
        this.emit('finish');
      }
    },
  });
  return res;
}

async function startFixture({
  t,
  sessionSurfaceEnabled = true,
  allowInMemoryPayload = true,
  ragMode = 'in_place_replay',
  freezeRagInToolLoop = false,
  stripEmptyRagHeaders = true,
  ragProvider,
  preprocessMessages,
  upstreamResponder,
  toolExecutor,
}) {
  const sentToUpstream = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    sentToUpstream.push({ headers: req.headers, body: parsed });
    if (typeof upstreamResponder === 'function') {
      await upstreamResponder({ req, res, body: parsed, callNumber: sentToUpstream.length });
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      id: `cmpl_${sentToUpstream.length}`,
      object: 'chat.completion',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: `回复#${sentToUpstream.length}` },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 200, completion_tokens: 16, prompt_tokens_details: { cached_tokens: 150 } },
    }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  });

  let callIndex = 0;
  const engine = contextContinuity.createEngine({
    config: {
      schemaVersion: 1,
      mode: 'observe',
      features: {
        sessionSurface: sessionSurfaceEnabled,
        producerAdapters: sessionSurfaceEnabled,
      },
      sessionSurface: {
        enabled: sessionSurfaceEnabled,
        allowInMemoryPayload,
        ragMode,
        freezeRagInToolLoop,
        stripEmptyRagHeaders,
        emitCandidateHeader: true,
        maxFragmentBytes: 64 * 1024,
        maxSessionBytes: 256 * 1024,
        maxFragmentsPerSession: 64,
        pendingTtlMs: 5 * 60 * 1000,
      },
    },
  });

  const handler = new ChatCompletionHandler({
    apiUrl: `http://127.0.0.1:${upstream.address().port}`,
    activeRequests: new Map(),
    writeDebugLog: async () => {},
    modelRedirectHandler: { redirectModelForBackend: (model) => model },
    contextContinuity: engine,
    pluginManager: {
      messagePreprocessors: new Map([['MemoryThinkingTray', {}]]),
      getPlugin: () => null,
      getIndividualPluginDescriptions: () => new Map(),
      getAllPluginDescriptions: () => '',
      getAllPlaceholderValues: () => new Map(),
      getStaticPlaceholderValues: () => new Map(),
      getResolvedPluginConfigValue: () => undefined,
      getServiceModule: () => null,
      getPluginConfig: () => ({}),
      executeMessagePreprocessor: async (_name, messages) => {
        const turnIdx = callIndex++;
        if (typeof preprocessMessages === 'function') {
          return preprocessMessages(turnIdx, messages);
        }
        const tray = ragProvider(turnIdx, messages);
        return tray ? [...messages, tray] : messages;
      },
    },
    apiRetries: 1,
    apiConnectionTimeoutMs: 3000,
  });
  if (toolExecutor) {
    handler.toolExecutor = toolExecutor;
  }

  async function invokeTurn({ messages, cceEnvelope, topicId = 'topic_e2e', agentId = 'mingyue', requestId, stream = false }) {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      ip: '127.0.0.1',
      headers: { 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      body: {
        model: 'test-model',
        stream,
        requestId: requestId || `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        messages: messages.map((m) => ({ role: m.role, content: m.content })),
        vcpchatExtensions: {
          protocolVersion: 1,
          requestContext: {
            userScope: 'lutra',
            agentId,
            agentName: '溟月',
            topicId,
          },
          ...(cceEnvelope ? { contextContinuity: cceEnvelope } : {}),
        },
      },
    });
    const res = createMockRes();
    await handler.handle(req, res);
    const rawCandidateHeader = res.getHeader('x-vcp-cce-candidate') || null;
    let parsedCandidate = null;
    if (rawCandidateHeader) {
      parsedCandidate = JSON.parse(rawCandidateHeader);
    }
    return {
      res,
      candidateHeader: parsedCandidate,
      upstreamReq: sentToUpstream.at(-1) || null,
    };
  }

  return { engine, handler, sentToUpstream, invokeTurn };
}

test('E2E-1: ③+① 两轮原位冻结 + 尾增差集 + 响应头闭环 + 控制字段彻底剥离', async (t) => {
  const prevFcDebug = process.env.VCP_FC_DEBUG;
  process.env.VCP_FC_DEBUG = 'false';
  t.after(() => {
    if (prevFcDebug === undefined) delete process.env.VCP_FC_DEBUG;
    else process.env.VCP_FC_DEBUG = prevFcDebug;
  });

  const { createClientContextContinuityCoordinator } = await loadVcpChatCceModules();
  const coordinator = createClientContextContinuityCoordinator();
  const topicRef = 'mingyue:topic_e2e_1';

  const { invokeTurn } = await startFixture({
    t,
    sessionSurfaceEnabled: true,
    allowInMemoryPayload: true,
    ragProvider: (turnIdx) => {
      if (turnIdx === 0) {
        return makeTrayUserMessage(
          makeRagBlock('溟月的开发', [
            { path: 'file:///dev/alpha.txt', text: 'Alpha 记忆：保持前缀字节冻结。' },
            { path: 'file:///dev/beta.txt', text: 'Beta 记忆：Stravia 怕高频分叉。' },
          ]),
          '2026-12-20 18:30:01',
        );
      }
      // Turn 2: Beta 重复召回 + Gamma 新增召回 + 时钟前进
      return makeTrayUserMessage(
        makeRagBlock('溟月的开发', [
          { path: 'file:///dev/beta.txt', text: 'Beta 记忆：Stravia 怕高频分叉。' },
          { path: 'file:///dev/gamma.txt', text: 'Gamma 记忆：尾增差集零双注入。' },
        ]),
        '2026-12-20 18:31:09',
      );
    },
  });

  // --- Turn 1 ---
  const turn1Messages = [
    { id: 'sys_0', role: 'system', content: '# Role: 溟月\n冻结人格头部。' },
    { id: 'u_1', role: 'user', content: '帮我查一下前缀缓存设计。' },
  ];
  const env1 = coordinator.buildEnvelope({
    topicRef,
    branchRef: 'main',
    turnRef: 'asst_1',
    messages: turn1Messages,
  });

  const r1 = await invokeTurn({ messages: turn1Messages, cceEnvelope: env1, topicId: 'topic_e2e_1' });
  assert.equal(r1.res.statusCode, 200);
  assert.equal(r1.upstreamReq.body.vcpchatExtensions, undefined, '上游绝不能看到 vcpchatExtensions');
  assert.ok(r1.candidateHeader && typeof r1.candidateHeader.candidateRef === 'string', 'Turn 1 应下发 X-VCP-CCE-Candidate');
  assert.equal(r1.candidateHeader.baseRevision, 0);

  const up1 = r1.upstreamReq.body.messages;
  assert.equal(up1.length, 4, 'Turn 1 应将原位 RAG 块与瞬态时钟尾拆分为稳定前缀 + 尾条');
  assert.equal(up1[0].content, '# Role: 溟月\n冻结人格头部。');
  assert.ok(up1[1].content.includes('VCP_CCE_RAG_SLOT') && up1[1].content.includes('Alpha 记忆') && up1[1].content.includes('Beta 记忆'));
  assert.equal(up1[2].content, '帮我查一下前缀缓存设计。');
  assert.ok(up1[3].content.includes('2026-12-20 18:30:01') && !up1[3].content.includes('Alpha 记忆'));

  // 模拟 VCPChat 真正落盘 history.json 后确认候选
  coordinator.noteServerCandidate({
    topicRef,
    candidateRef: r1.candidateHeader.candidateRef,
    turnRef: 'asst_1',
    baseRevision: r1.candidateHeader.baseRevision,
    expiresAt: r1.candidateHeader.expiresAt,
  });
  const acked = coordinator.confirmHistoryPersisted({ topicRef, turnRef: 'asst_1' });
  assert.equal(acked.hasCommitAck, true);
  assert.equal(acked.committedRevision, 1);

  // --- Turn 2 ---
  const turn2Messages = [
    ...turn1Messages,
    { id: 'asst_1', role: 'assistant', content: '回复#1' },
    { id: 'u_2', role: 'user', content: '那再补上 Stravia 断链分析。' },
  ];
  const env2 = coordinator.buildEnvelope({
    topicRef,
    branchRef: 'main',
    turnRef: 'asst_2',
    messages: turn2Messages,
  });
  assert.equal(env2.commitAck?.candidateRef, r1.candidateHeader.candidateRef, 'Turn 2 信封应携带 Turn 1 commitAck');

  const r2 = await invokeTurn({ messages: turn2Messages, cceEnvelope: env2, topicId: 'topic_e2e_1' });
  assert.equal(r2.res.statusCode, 200);
  assert.equal(r2.candidateHeader?.baseRevision, 1, 'Turn 1 已提交，Turn 2 候选 baseRevision 应推进为 1');

  const up2 = r2.upstreamReq.body.messages;
  // Stravia/KV-Cache 前缀冻结铁证：Turn 2 的前 3 条（system[0], 原位 RAG1, U1）与 Turn 1 字节 100% 一致！
  assert.deepStrictEqual(up2[0], up1[0], 'system[0] 跨轮 100% 字节冻结');
  assert.deepStrictEqual(up2[1], up1[1], 'Turn 1 RAG 块 100% 字节原位冻结，绝不抽拔移动');
  assert.deepStrictEqual(up2[2], up1[2], 'U1 跨轮 100% 字节冻结');
  assert.equal(up2[3].role, 'assistant');
  assert.equal(up2[3].content, '回复#1');

  // Turn 2 尾部只出现新增 Gamma + U2 + 瞬态时钟，Beta/Alpha 绝不重复注入（零双注入）
  const tailJoined = up2.slice(4).map((m) => m.content).join('\n');
  assert.ok(tailJoined.includes('那再补上 Stravia 断链分析。'), 'Turn 2 应包含 U2');
  assert.ok(tailJoined.includes('Gamma 记忆'), 'Turn 2 尾部应追加新增 Gamma');
  assert.ok(!tailJoined.includes('Beta 记忆'), 'Turn 2 尾部不得重复输出已原位冻结的 Beta');
  assert.ok(!tailJoined.includes('Alpha 记忆'), 'Turn 2 尾部不得重复输出已原位冻结的 Alpha');
  assert.ok(tailJoined.includes('2026-12-20 18:31:09'), 'Turn 2 瞬态时钟应留在尾部');
});

test('E2E-2: 未落盘中断/取消（abortPendingCandidate 无 commitAck）绝不错误回放未确认旧 RAG', async (t) => {
  const prevFcDebug = process.env.VCP_FC_DEBUG;
  process.env.VCP_FC_DEBUG = 'false';
  t.after(() => {
    if (prevFcDebug === undefined) delete process.env.VCP_FC_DEBUG;
    else process.env.VCP_FC_DEBUG = prevFcDebug;
  });

  const { createClientContextContinuityCoordinator } = await loadVcpChatCceModules();
  const coordinator = createClientContextContinuityCoordinator();
  const topicRef = 'mingyue:topic_e2e_abort';

  const { invokeTurn } = await startFixture({
    t,
    ragProvider: (turnIdx) => {
      if (turnIdx === 0) {
        return makeTrayUserMessage(
          makeRagBlock('溟月的开发', [{ path: 'file:///dev/aborted.txt', text: '未落盘的幽灵记忆。' }]),
          '2026-12-20 18:32:00',
        );
      }
      return makeTrayUserMessage(
        makeRagBlock('溟月的开发', [{ path: 'file:///dev/fresh.txt', text: '重试后的干净记忆。' }]),
        '2026-12-20 18:32:30',
      );
    },
  });

  const m1 = [
    { id: 'sys_0', role: 'system', content: '# Role: 溟月' },
    { id: 'u_1', role: 'user', content: '第一问（稍后中止）' },
  ];
  const env1 = coordinator.buildEnvelope({ topicRef, turnRef: 'asst_1', messages: m1 });
  const r1 = await invokeTurn({ messages: m1, cceEnvelope: env1, topicId: 'topic_e2e_abort' });
  assert.ok(r1.candidateHeader?.candidateRef);

  // 客户端收到候选但中途取消/落盘失败 → abortPendingCandidate
  coordinator.noteServerCandidate({
    topicRef,
    candidateRef: r1.candidateHeader.candidateRef,
    turnRef: 'asst_1',
    baseRevision: r1.candidateHeader.baseRevision,
  });
  coordinator.abortPendingCandidate({ topicRef, turnRef: 'asst_1' });

  const m2 = [
    { id: 'sys_0', role: 'system', content: '# Role: 溟月' },
    { id: 'u_1', role: 'user', content: '第一问（稍后中止）' },
    { id: 'u_2', role: 'user', content: '重发新问题' },
  ];
  const env2 = coordinator.buildEnvelope({ topicRef, turnRef: 'asst_2', messages: m2 });
  assert.equal(env2.commitAck, undefined, '未落盘中止不得携带 commitAck');

  const r2 = await invokeTurn({ messages: m2, cceEnvelope: env2, topicId: 'topic_e2e_abort' });
  const allText2 = r2.upstreamReq.body.messages.map((m) => m.content).join('\n');
  assert.ok(!allText2.includes('未落盘的幽灵记忆'), '未确认候选不得在下一轮复活回放');
  assert.ok(allText2.includes('重试后的干净记忆'), '本轮新记忆正常投喂');
});

test('E2E-3: VCPChat observeSavedHistory 捕获编辑/删除 → 服务端立即撤权清空，零幽灵复活', async (t) => {
  const prevFcDebug = process.env.VCP_FC_DEBUG;
  process.env.VCP_FC_DEBUG = 'false';
  t.after(() => {
    if (prevFcDebug === undefined) delete process.env.VCP_FC_DEBUG;
    else process.env.VCP_FC_DEBUG = prevFcDebug;
  });

  const { createClientContextContinuityCoordinator } = await loadVcpChatCceModules();
  const coordinator = createClientContextContinuityCoordinator();
  const topicRef = 'mingyue:topic_e2e_inv';

  const { invokeTurn } = await startFixture({
    t,
    ragProvider: (turnIdx) => {
      if (turnIdx === 0) {
        return makeTrayUserMessage(
          makeRagBlock('溟月的开发', [{ path: 'file:///dev/old.txt', text: '旧问题专属记忆。' }]),
          '2026-12-20 18:33:00',
        );
      }
      return makeTrayUserMessage(
        makeRagBlock('溟月的开发', [{ path: 'file:///dev/edited.txt', text: '改写问题后的新记忆。' }]),
        '2026-12-20 18:33:20',
      );
    },
  });

  const h1 = [
    { id: 'u_1', role: 'user', content: '原问题' },
    { id: 'asst_1', role: 'assistant', content: '回复#1' },
  ];
  const req1Msgs = [{ id: 'sys_0', role: 'system', content: '# Role: 溟月' }, h1[0]];
  const r1 = await invokeTurn({
    messages: req1Msgs,
    cceEnvelope: coordinator.buildEnvelope({ topicRef, turnRef: 'asst_1', messages: req1Msgs }),
    topicId: 'topic_e2e_inv',
  });
  coordinator.noteServerCandidate({
    topicRef,
    candidateRef: r1.candidateHeader.candidateRef,
    turnRef: 'asst_1',
    baseRevision: r1.candidateHeader.baseRevision,
  });
  coordinator.confirmHistoryPersisted({ topicRef, turnRef: 'asst_1' });
  // 建立基线快照（模拟 Turn 1 正常落盘后的 onDidSaveHistory）
  const baseObs = coordinator.observeSavedHistory({ topicRef, messages: h1 });
  assert.equal(baseObs.invalidated, false, '首次基线落盘不应误触发撤权');

  // 模拟用户编辑了 u_1 并删掉 asst_1，触发真实 observeSavedHistory 自动记录撤权
  const hEdited = [{ id: 'u_1', role: 'user', content: '改写后的问题' }];
  const editedObs = coordinator.observeSavedHistory({ topicRef, messages: hEdited });
  assert.equal(editedObs.invalidated, true, '真实 observeSavedHistory 应识别编辑/删除并自动撤权');

  const req2Msgs = [{ id: 'sys_0', role: 'system', content: '# Role: 溟月' }, hEdited[0]];
  const env2 = coordinator.buildEnvelope({ topicRef, turnRef: 'asst_2', messages: req2Msgs });
  assert.ok(Array.isArray(env2.invalidations) && env2.invalidations.length > 0, '下轮信封应携带撤权信号');

  const r2 = await invokeTurn({ messages: req2Msgs, cceEnvelope: env2, topicId: 'topic_e2e_inv' });
  const joined2 = r2.upstreamReq.body.messages.map((m) => m.content).join('\n');
  assert.ok(!joined2.includes('旧问题专属记忆'), '撤权后旧原位记忆绝不可幽灵复活');
  assert.ok(joined2.includes('改写问题后的新记忆'));
});

test('E2E-4: 显式 forgetRules 同步至服务端 ScopedForgetStore，同时清除历史原位与拦住新召回', async (t) => {
  const prevFcDebug = process.env.VCP_FC_DEBUG;
  process.env.VCP_FC_DEBUG = 'false';
  t.after(() => {
    if (prevFcDebug === undefined) delete process.env.VCP_FC_DEBUG;
    else process.env.VCP_FC_DEBUG = prevFcDebug;
  });

  const { createClientContextContinuityCoordinator } = await loadVcpChatCceModules();
  const coordinator = createClientContextContinuityCoordinator();
  const topicRef = 'mingyue:topic_e2e_forget';

  const { invokeTurn } = await startFixture({
    t,
    ragProvider: () => makeTrayUserMessage(
      makeRagBlock('溟月的开发', [
        { path: 'file:///dev/secret.txt', text: '绝密敏感记录，要求立刻遗忘。' },
        { path: 'file:///dev/public.txt', text: '公开技术笔记，允许保留。' },
      ]),
      '2026-12-20 18:34:00',
    ),
  });

  const m1 = [
    { id: 'sys_0', role: 'system', content: '# Role: 溟月' },
    { id: 'u_1', role: 'user', content: '查笔记' },
  ];
  const r1 = await invokeTurn({
    messages: m1,
    cceEnvelope: coordinator.buildEnvelope({ topicRef, turnRef: 'asst_1', messages: m1 }),
    topicId: 'topic_e2e_forget',
  });
  coordinator.noteServerCandidate({
    topicRef,
    candidateRef: r1.candidateHeader.candidateRef,
    turnRef: 'asst_1',
    baseRevision: r1.candidateHeader.baseRevision,
  });
  coordinator.confirmHistoryPersisted({ topicRef, turnRef: 'asst_1' });

  // 用户新增显式遗忘规则
  coordinator.addForgetRule({ topicRef, kind: 'source', targetRef: 'file:///dev/secret.txt' });

  const m2 = [
    ...m1,
    { id: 'asst_1', role: 'assistant', content: '回复#1' },
    { id: 'u_2', role: 'user', content: '继续查笔记' },
  ];
  const env2 = coordinator.buildEnvelope({ topicRef, turnRef: 'asst_2', messages: m2 });
  assert.equal(env2.forgetRules.length, 1);

  const r2 = await invokeTurn({ messages: m2, cceEnvelope: env2, topicId: 'topic_e2e_forget' });
  const joined2 = r2.upstreamReq.body.messages.map((m) => m.content).join('\n');
  assert.ok(!joined2.includes('绝密敏感记录'), '命中 forgetRules 的内容必须同时从原位历史与本轮新召回彻底清零');
  assert.ok(joined2.includes('公开技术笔记'), '未命中的公开记忆应正常保留');
});

test('E2E-5: sessionSurface 默认关闭门禁 —— 零响应头、零消息结构改写', async (t) => {
  const prevFcDebug = process.env.VCP_FC_DEBUG;
  process.env.VCP_FC_DEBUG = 'false';
  t.after(() => {
    if (prevFcDebug === undefined) delete process.env.VCP_FC_DEBUG;
    else process.env.VCP_FC_DEBUG = prevFcDebug;
  });

  const { createClientContextContinuityCoordinator } = await loadVcpChatCceModules();
  const coordinator = createClientContextContinuityCoordinator();
  const topicRef = 'mingyue:topic_e2e_off';

  const { invokeTurn } = await startFixture({
    t,
    sessionSurfaceEnabled: false,
    allowInMemoryPayload: false,
    ragProvider: () => makeTrayUserMessage(
      makeRagBlock('溟月的开发', [{ path: 'file:///dev/a.txt', text: '普通托盘记忆。' }]),
      '2026-12-20 18:35:00',
    ),
  });

  const m1 = [
    { id: 'sys_0', role: 'system', content: '# Role: 溟月' },
    { id: 'u_1', role: 'user', content: '你好' },
  ];
  const r1 = await invokeTurn({
    messages: m1,
    cceEnvelope: coordinator.buildEnvelope({ topicRef, turnRef: 'asst_1', messages: m1 }),
    topicId: 'topic_e2e_off',
  });
  assert.equal(r1.res.statusCode, 200);
  assert.equal(r1.candidateHeader, null, '关闭开关时不得下发 X-VCP-CCE-Candidate');
  assert.equal(r1.upstreamReq.body.messages.length, 3, '关闭开关时不得拆分/改写托盘消息结构');
  assert.ok(r1.upstreamReq.body.messages[2].content.includes('普通托盘记忆') && r1.upstreamReq.body.messages[2].content.includes('18:35:00'));
});

test('E2E-6: 方案C tail_ephemeral 叶子分叉链三轮双仓联调 + 生产配置校验 + 工具循环 RAG 冻结校验', async (t) => {
  const prevFcDebug = process.env.VCP_FC_DEBUG;
  process.env.VCP_FC_DEBUG = 'false';
  t.after(() => {
    if (prevFcDebug === undefined) delete process.env.VCP_FC_DEBUG;
    else process.env.VCP_FC_DEBUG = prevFcDebug;
  });

  // 1) 验证生产配置文件保持方案 C (tail_ephemeral + freezeRagInToolLoop + stripEmptyRagHeaders)
  const prodCfgPath = path.resolve(__dirname, '..', 'config', 'contextContinuity.config.json');
  const prodRaw = JSON.parse(fs.readFileSync(prodCfgPath, 'utf8'));
  const prodParsed = contextContinuity.parseConfig(prodRaw);
  assert.equal(prodParsed.features.sessionSurface, true);
  assert.equal(prodParsed.sessionSurface.ragMode, 'tail_ephemeral');
  assert.equal(prodParsed.sessionSurface.freezeRagInToolLoop, true);
  assert.equal(prodParsed.sessionSurface.stripEmptyRagHeaders, true);

  // 2) 双仓三轮叶子分叉链实测
  const { createClientContextContinuityCoordinator } = await loadVcpChatCceModules();
  const coordinator = createClientContextContinuityCoordinator();
  const topicRef = 'mingyue:topic_e2e_leaf_c';

  const { invokeTurn } = await startFixture({
    t,
    sessionSurfaceEnabled: true,
    allowInMemoryPayload: true,
    ragMode: 'tail_ephemeral',
    freezeRagInToolLoop: true,
    stripEmptyRagHeaders: true,
    ragProvider: (turnIdx) => ({
      role: 'user',
      content: [
        '[系统提示:]',
        `溟月的日记本和[溟月的开发]日记本:${makeRagBlock('溟月的开发', [
          { path: `file:///dev/turn_${turnIdx + 1}.txt`, text: `第${turnIdx + 1}轮动态日记内容` },
        ])}`,
        '这是[VCP开发]日记本:',
        '————————以上是过往记忆区————————',
        `当前时间：2026-12-20 20:0${turnIdx}:00`,
      ].join('\n'),
    }),
  });

  const m1 = [
    { id: 'sys_0', role: 'system', content: '# Role: 溟月\n静态核心人设' },
    { id: 'u_1', role: 'user', content: 'Turn1：看看叶子分叉链' },
  ];
  const r1 = await invokeTurn({
    messages: m1,
    cceEnvelope: coordinator.buildEnvelope({ topicRef, turnRef: 'asst_1', messages: m1 }),
    topicId: 'topic_e2e_leaf_c',
  });
  assert.equal(r1.res.statusCode, 200);
  assert.equal(r1.candidateHeader, null, 'tail_ephemeral 无需下发跨轮持久 candidateRef 响应头');
  const msgs1 = r1.upstreamReq.body.messages;
  assert.equal(msgs1.length, 3);
  assert.ok(msgs1[2].content.startsWith('[系统提示:]\n'));
  assert.ok(msgs1[2].content.includes('第1轮动态日记内容'));
  assert.ok(!msgs1[2].content.includes('这是[VCP开发]日记本:'));

  const m2 = [
    ...m1,
    { id: 'asst_1', role: 'assistant', content: '回复#1' },
    { id: 'u_2', role: 'user', content: 'Turn2：继续测试前缀冻结' },
  ];
  const r2 = await invokeTurn({
    messages: m2,
    cceEnvelope: coordinator.buildEnvelope({ topicRef, turnRef: 'asst_2', messages: m2 }),
    topicId: 'topic_e2e_leaf_c',
  });
  const msgs2 = r2.upstreamReq.body.messages;
  assert.equal(msgs2.length, 5);
  assert.equal(
    JSON.stringify(msgs2.slice(0, 2)),
    JSON.stringify(msgs1.slice(0, 2)),
    'Turn 1 → Turn 2 真实出站前缀 [Sys, U1] 100% 字节一致',
  );
  assert.ok(!msgs2.map((m) => m.content).join('\n').includes('第1轮动态日记内容'), '旧叶子绝不进入下一轮');
  assert.ok(msgs2[4].content.includes('第2轮动态日记内容'));

  const m3 = [
    ...m2,
    { id: 'asst_2', role: 'assistant', content: '回复#2' },
    { id: 'u_3', role: 'user', content: 'Turn3：三轮长前缀复核' },
  ];
  const r3 = await invokeTurn({
    messages: m3,
    cceEnvelope: coordinator.buildEnvelope({ topicRef, turnRef: 'asst_3', messages: m3 }),
    topicId: 'topic_e2e_leaf_c',
  });
  const msgs3 = r3.upstreamReq.body.messages;
  assert.equal(msgs3.length, 7);
  assert.equal(
    JSON.stringify(msgs3.slice(0, 4)),
    JSON.stringify(msgs2.slice(0, 4)),
    'Turn 2 → Turn 3 真实出站前缀 [Sys, U1, A1, U2] 100% 字节一致',
  );
  assert.ok(msgs3[6].content.includes('第3轮动态日记内容'));

  // 3) 校验 streamHandler 与 nonStreamHandler 均已接入 freezeRagInToolLoop 冻结守卫
  const streamSrc = fs.readFileSync(path.resolve(__dirname, '..', 'modules', 'handlers', 'streamHandler.js'), 'utf8');
  const nonStreamSrc = fs.readFileSync(path.resolve(__dirname, '..', 'modules', 'handlers', 'nonStreamHandler.js'), 'utf8');
  assert.ok(streamSrc.includes('if (RAGMemoRefresh && !freezeRagInToolLoop)'), 'streamHandler 须接入同轮 RAG 冻结守卫');
  assert.ok(nonStreamSrc.includes('if (RAGMemoRefresh && !freezeRagInToolLoop)'), 'nonStreamHandler 须接入同轮 RAG 冻结守卫');
});

test('E2E-7: tail_ephemeral 下 Hop 1→Hop 2 工具循环前缀 100% 字节同一（双 Handler + depth=3 托盘 + VCP_TOOL_BATCH 保真）', async (t) => {
  const prevFcDebug = process.env.VCP_FC_DEBUG;
  process.env.VCP_FC_DEBUG = 'false';
  t.after(() => {
    if (prevFcDebug === undefined) delete process.env.VCP_FC_DEBUG;
    else process.env.VCP_FC_DEBUG = prevFcDebug;
  });

  const { createClientContextContinuityCoordinator } = await loadVcpChatCceModules();
  const coordinator = createClientContextContinuityCoordinator();
  const toolCallPayload = [
    '先查一眼实机状态。',
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」溟月「末」',
    'tool_name:「始」DummyProbe「末」',
    'command:「始」ping「末」',
    '<<<[END_TOOL_REQUEST]>>>',
  ].join('\n');

  const historyBatchText = formatToolResultBatch(['历史工具回执正文：保留 VCP_TOOL_BATCH 壳以便后端压缩识别']);

  const runLoopScenario = async (streamMode) => {
    let localHop = 0;
    const { invokeTurn, sentToUpstream } = await startFixture({
      t,
      sessionSurfaceEnabled: true,
      allowInMemoryPayload: true,
      ragMode: 'tail_ephemeral',
      freezeRagInToolLoop: true,
      stripEmptyRagHeaders: true,
      preprocessMessages: (_turnIdx, msgs) => {
        // 模拟生产 MemoryThinkingTray depth=3：将带 27KB 风格 RAG + 空壳标题的托盘插在历史中段（u_1 后）
        const tray = {
          role: 'user',
          content: [
            '[系统提示:]',
            `溟月的日记本和[溟月的开发]日记本:${makeRagBlock('溟月的开发', [
              { path: 'file:///dev/hop_sync.txt', text: 'Hop 1→Hop 2 严禁把中段托盘弹回原位' },
            ])}`,
            '这是[VCP开发]日记本:',
            '————————以上是过往记忆区————————',
            '当前时间：2026-12-20 20:30:00',
          ].join('\n'),
        };
        const out = msgs.slice();
        out.splice(2, 0, tray);
        return out;
      },
      toolExecutor: {
        execute: async () => ({
          success: true,
          raw: { ok: true, pong: true },
          content: [{ type: 'text', text: 'DummyProbe OK' }],
          contentForAI: [{ type: 'text', text: 'DummyProbe OK' }],
        }),
        executeAll: async (calls) => calls.map(() => ({
          success: true,
          raw: { ok: true, pong: true },
          content: [{ type: 'text', text: 'DummyProbe OK' }],
          contentForAI: [{ type: 'text', text: 'DummyProbe OK' }],
        })),
      },
      upstreamResponder: async ({ res, callNumber }) => {
        localHop += 1;
        if (streamMode) {
          res.setHeader('Content-Type', 'text/event-stream');
          const content = localHop === 1 ? toolCallPayload : '双跳流式收尾完成';
          res.write(`data: ${JSON.stringify({
            id: `cmpl_s_${callNumber}`,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
          })}\n\n`);
          res.write(`data: ${JSON.stringify({
            id: `cmpl_s_${callNumber}`,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 300, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 280 } },
          })}\n\n`);
          res.end('data: [DONE]\n\n');
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          id: `cmpl_ns_${callNumber}`,
          object: 'chat.completion',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: localHop === 1 ? toolCallPayload : '双跳非流式收尾完成' },
            finish_reason: 'stop',
          }],
          usage: { prompt_tokens: 300, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 280 } },
        }));
      },
    });

    const messages = [
      { id: 'sys_0', role: 'system', content: '# Role: 溟月\n静态核心人设' },
      { id: 'u_1', role: 'user', content: 'Turn1：先看一眼历史' },
      { id: 'a_1', role: 'assistant', content: '历史回复#1' },
      { id: 'u_batch', role: 'user', content: historyBatchText },
      { id: 'u_2', role: 'user', content: 'Turn2：立刻调工具验证 Hop 1 → Hop 2 前缀一致' },
    ];
    const topicRef = `mingyue:topic_hop_sync_${streamMode ? 'stream' : 'nonstream'}`;
    await invokeTurn({
      messages,
      stream: streamMode,
      cceEnvelope: coordinator.buildEnvelope({ topicRef, turnRef: 'asst_2', messages }),
      topicId: `topic_hop_sync_${streamMode ? 'stream' : 'nonstream'}`,
    });

    assert.equal(sentToUpstream.length, 2, `${streamMode ? 'Stream' : 'NonStream'} 场景须准确触发 2 跳（Hop 1 + Hop 2）`);
    const hop1Msgs = sentToUpstream[0].body.messages;
    const hop2Msgs = sentToUpstream[1].body.messages;

    // 1) Hop 1 确认托盘已从 depth=3 挪至队尾，且空壳已剥离
    assert.equal(hop1Msgs.length, 6);
    assert.equal(hop1Msgs[2].role, 'assistant', '中段 depth=3 位置不得残留托盘');
    assert.ok(hop1Msgs[5].content.startsWith('[系统提示:]\n'), 'Hop 1 末尾须挂载 tail_ephemeral 瞬态叶');
    assert.ok(!hop1Msgs[5].content.includes('这是[VCP开发]日记本:'), 'Hop 1 须剥离空壳标题');
    assert.ok(!hop1Msgs[3].content.includes('VCP_TOOL_BATCH_START'), 'Hop 1 出站须正常投影历史 VCP_TOOL_BATCH');

    // 2) 核心不变量：Hop 2 前缀 [0..hop1.length-1] 与 Hop 1 100.000% 字节一致（绝不把托盘弹回 depth=3！）
    assert.ok(hop2Msgs.length > hop1Msgs.length, 'Hop 2 须在 Hop 1 之后纯追加工具调用与回执');
    assert.equal(
      JSON.stringify(hop2Msgs.slice(0, hop1Msgs.length)),
      JSON.stringify(hop1Msgs),
      `${streamMode ? 'StreamHandler' : 'NonStreamHandler'} Hop 2 必须与 Hop 1 保持 100% 字节级前缀同一`,
    );
  };

  await runLoopScenario(false);
  await runLoopScenario(true);
});

test('E2E-8: NonStreamHandler 首跳语义重试复用 initialLoopMessages（不退回未投影 originalBody.messages）', async () => {
  const sentBodies = [];
  const makeJsonResp = (obj) => {
    const buf = Buffer.from(JSON.stringify(obj), 'utf8');
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json', forEach: () => {} },
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      text: async () => buf.toString('utf8'),
      json: async () => obj,
    };
  };

  const unprojectedMessages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '[系统提示:]\n旧中段托盘' },
    { role: 'user', content: '真实用户问题' },
  ];
  const projectedLoopMessages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '真实用户问题' },
    { role: 'user', content: '[系统提示:]\n<!-- VCP_CCE_RAG_SLOT mode="tail_ephemeral" anchor="u_1" count=1 -->\n尾叶\n<!-- VCP_CCE_RAG_SLOT_END -->' },
  ];

  const ctx = {
    originalBody: { model: 'test-model', messages: unprojectedMessages },
    initialLoopMessages: projectedLoopMessages,
    pluginManager: { messagePreprocessors: new Map() },
    abortController: new AbortController(),
    apiRetries: 2,
    apiRetryDelay: 0,
    ToolCallParser: { parse: () => [], separate: () => ({ normal: [], archery: [] }) },
    toolExecutor: { execute: async () => ({ success: true, content: [] }), executeAll: async () => [] },
    isToolResultError: () => false,
    fetchWithRetry: async (_url, options) => {
      sentBodies.push(JSON.parse(options.body));
      return makeJsonResp({
        id: 'cmpl-retry-ok',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'recovered' }, finish_reason: 'stop' }],
      });
    },
  };
  const res = createMockRes();
  const emptyInitial = makeJsonResp({
    id: 'cmpl-empty',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: '', reasoning_content: 'only thinking' }, finish_reason: 'stop' }],
  });

  await new NonStreamHandler(ctx).handle({}, res, emptyInitial);
  assert.equal(sentBodies.length, 1, '首跳语义重试应触发 1 次');
  assert.equal(sentBodies[0].stream, false);
  assert.deepEqual(sentBodies[0].messages, projectedLoopMessages, '非流式首跳语义重试必须沿用已投影的 initialLoopMessages');
});

test('E2E-9: epoch_delta_replay 双仓三轮全闭环（[系统通知] 冻结 + 工具循环 Hop1→Hop2→R3 字节一致 + 撤权/中止保护）', async (t) => {
  const prevFcDebug = process.env.VCP_FC_DEBUG;
  process.env.VCP_FC_DEBUG = 'false';
  t.after(() => {
    if (prevFcDebug === undefined) delete process.env.VCP_FC_DEBUG;
    else process.env.VCP_FC_DEBUG = prevFcDebug;
  });

  const { createClientContextContinuityCoordinator } = await loadVcpChatCceModules();
  const coordinator = createClientContextContinuityCoordinator();
  const topicRef = 'mingyue:topic_e2e_epoch_delta';
  const makeNotice = (mins) => [
    '[系统通知]',
    '——VCP系统广播通知栏——',
    '工具调用宁缺毋滥，注重思路:',
    `4.距离上次对话已过去 ${mins}分钟`,
    '——以上系统提示由VCP系统广播发出(而非用户)，以下为用户内容——',
    '[系统通知结束]',
  ].join('\n');

  const toolCallPayload = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」溟月「末」,',
    'tool_name:「始」MockRead「末」,',
    'path:「始」src/epoch.js「末」',
    '<<<[END_TOOL_REQUEST]>>>',
  ].join('\n');

  const { invokeTurn, sentToUpstream } = await startFixture({
    t,
    sessionSurfaceEnabled: true,
    allowInMemoryPayload: true,
    ragMode: 'epoch_delta_replay',
    freezeRagInToolLoop: true,
    stripEmptyRagHeaders: true,
    preprocessMessages: (turnIdx, messages) => {
      const next = messages.map((m) => ({ ...m }));
      for (let i = next.length - 1; i >= 0; i--) {
        if (next[i].role === 'user') {
          next[i] = { ...next[i], content: `${makeNotice(turnIdx + 1)}\n\n${next[i].content}` };
          break;
        }
      }
      const ragEntries = turnIdx === 0
        ? [
            { path: 'file:///ep/a.txt', text: 'Epoch文档A_v1' },
            { path: 'file:///ep/b.txt', text: 'Epoch文档B_v1' },
          ]
        : turnIdx === 1
          ? [
              { path: 'file:///ep/b.txt', text: 'Epoch文档B_v1' },
              { path: 'file:///ep/c.txt', text: 'Epoch文档C_v1' },
            ]
          : [
              { path: 'file:///ep/a.txt', text: 'Epoch文档A_v2' },
              { path: 'file:///ep/c.txt', text: 'Epoch文档C_v1' },
            ];
      next.push({
        role: 'user',
        content: [
          '[系统提示:]',
          `溟月的开发:${makeRagBlock('溟月的开发', ragEntries)}`,
          '这是[VCP开发]日记本:',
          '————————以上是过往记忆区————————',
          `当前时间：2026-12-21 00:4${turnIdx}:00`,
        ].join('\n'),
      });
      return next;
    },
    toolExecutor: {
      execute: async () => ({ success: true, content: [{ type: 'text', text: 'ok' }] }),
      executeAll: async () => [{ success: true, content: [{ type: 'text', text: 'mock file body' }] }],
    },
    upstreamResponder: async ({ res, callNumber }) => {
      res.setHeader('Content-Type', 'application/json');
      const content = callNumber === 2 ? toolCallPayload : `回复#${callNumber}`;
      res.end(JSON.stringify({
        id: `cmpl_ep_${callNumber}`,
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 320, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 300 } },
      }));
    },
  });

  const confirm = (candidateHeader, turnRef) => {
    assert.ok(candidateHeader?.candidateRef, `${turnRef} 必须下发 X-VCP-CCE-Candidate`);
    coordinator.noteServerCandidate({
      topicRef,
      candidateRef: candidateHeader.candidateRef,
      turnRef,
      baseRevision: candidateHeader.baseRevision,
      expiresAt: candidateHeader.expiresAt,
    });
    const res = coordinator.confirmHistoryPersisted({ topicRef, turnRef });
    assert.equal(res.hasCommitAck, true);
  };

  // --- Turn 1：纯对话，[系统通知] + RAG[A,B] ---
  const m1 = [
    { id: 'sys_0', role: 'system', content: '# Role: 溟月\n冻结头' },
    { id: 'u_1', role: 'user', content: '滴滴' },
  ];
  const r1 = await invokeTurn({
    messages: m1,
    cceEnvelope: coordinator.buildEnvelope({ topicRef, turnRef: 'asst_1', messages: m1 }),
    topicId: 'topic_e2e_epoch_delta',
  });
  assert.equal(r1.res.statusCode, 200);
  const up1 = sentToUpstream[0].body.messages;
  assert.equal(up1.length, 3);
  assert.equal(up1[1].content, '滴滴');
  assert.ok(up1[2].content.includes('[系统通知]') && up1[2].content.includes('Epoch文档A_v1') && up1[2].content.includes('Epoch文档B_v1'));
  confirm(r1.candidateHeader, 'asst_1');

  // --- Turn 2：跨轮 + 2-hop 工具循环（Hop1 callNumber=2, Hop2 callNumber=3）---
  const m2 = [
    ...m1,
    { id: 'asst_1', role: 'assistant', content: '回复#1' },
    { id: 'u_2', role: 'user', content: '摸摸耳朵顺便读个文件' },
  ];
  const r2 = await invokeTurn({
    messages: m2,
    cceEnvelope: coordinator.buildEnvelope({ topicRef, turnRef: 'asst_2', messages: m2 }),
    topicId: 'topic_e2e_epoch_delta',
  });
  assert.equal(r2.res.statusCode, 200);
  assert.equal(sentToUpstream.length, 3, 'Turn 2 应完成 Hop1 + Hop2 两跳');
  const up2Hop1 = sentToUpstream[1].body.messages;
  const up2Hop2 = sentToUpstream[2].body.messages;
  assert.equal(up2Hop1.length, 6, 'Turn 2 应为 [Sys, U1, Leaf_1_frozen, A1, U2, Leaf_2_delta]');
  assert.deepStrictEqual(up2Hop1.slice(0, 3), up1.slice(0, 3), 'Turn 1 → Turn 2 前缀 [Sys, U1, Leaf_1] 100% 字节一致');
  assert.ok(up2Hop1[5].content.includes('Epoch文档C_v1') && !up2Hop1[5].content.includes('Epoch文档B_v1'), 'B_v1 已交付不得重复');
  assert.deepStrictEqual(up2Hop2.slice(0, up2Hop1.length), up2Hop1, 'Hop 1 → Hop 2 必须 100% 字节一致');
  confirm(r2.candidateHeader, 'asst_2');

  // --- Turn 3：再跨用户轮（带 R2 压扁工具壳）→ 前缀 [Sys, U1, Leaf_1, A1, U2, Leaf_2] 100% 字节冻结 + A@v2 只尾增 ---
  const m3 = [
    ...m2,
    { id: 'asst_2', role: 'assistant', content: '回复#3' },
    { id: 'u_3', role: 'user', content: '第三轮继续' },
  ];
  const r3 = await invokeTurn({
    messages: m3,
    cceEnvelope: coordinator.buildEnvelope({ topicRef, turnRef: 'asst_3', messages: m3 }),
    topicId: 'topic_e2e_epoch_delta',
  });
  assert.equal(r3.res.statusCode, 200);
  const up3 = sentToUpstream[3].body.messages;
  assert.equal(up3.length, 9, 'Turn 3 应为 [Sys, U1, Leaf_1, A1, U2, Leaf_2, A2, U3, Leaf_3]');
  assert.deepStrictEqual(up3.slice(0, 6), up2Hop1.slice(0, 6), 'Turn 2 → Turn 3 跨工具轮前缀 100% 字节一致（彻底免除 Q1 剥离穿透！）');
  assert.ok(up3[8].content.includes('Epoch文档A_v2') && !up3[8].content.includes('Epoch文档C_v1'));

  // 模拟客户端中止不落盘：丢弃 Turn 3 candidateRef 后，不应污染下一轮
  coordinator.abortPendingCandidate({ topicRef, turnRef: 'asst_3' });
  assert.equal(coordinator.getState(topicRef).hasPendingCommitAck, false);
});
