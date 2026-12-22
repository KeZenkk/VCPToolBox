'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Readable } = require('node:stream');

const {
  createEngine,
  parseConfig,
  NOOP_TRACE,
  normalizeUsage,
  mergeUsageSnapshot,
  computeUsageStats,
  snapshotRequest,
  compareSnapshots,
  BoundedTelemetry,
} = require('../modules/contextContinuity');
const { exactCommonPrefixUtf8Bytes } = require('../modules/contextContinuity/fingerprint');
const { withStreamUsage, resetStreamUsageChannels } = require('../modules/streamUsageOption');
const StreamHandler = require('../modules/handlers/streamHandler');
const NonStreamHandler = require('../modules/handlers/nonStreamHandler');

/**
 * 构造本地 mock SSE Response（无需真实网络），记录读取次数防重复消费。
 */
function makeSseResponse(chunks, { status = 200, ok = status >= 200 && status < 300, model = undefined } = {}) {
  let reads = 0;
  let cachedStream = null;
  const res = {
    ok,
    status,
    statusText: ok ? 'OK' : 'Error',
    headers: { get: () => 'text/event-stream', forEach: () => {} },
    get body() {
      if (!cachedStream) {
        reads += 1;
        cachedStream = Readable.from(chunks);
      }
      return cachedStream;
    },
    clone() {
      return { text: async () => chunks.join('') };
    },
    async text() {
      reads += 1;
      return chunks.join('');
    },
    getReadCount() {
      return reads;
    },
  };
  if (model) {
    Object.defineProperty(res, 'vcpAttemptModel', { value: model, configurable: true });
  }
  return res;
}

function makeStubToolCallParser() {
  return {
    parse: () => [],
    separate: (calls) => ({ normal: calls, archery: [] }),
    endsWithCompleteToolRequest: () => false,
    hasIncompleteToolRequest: () => false,
    removeToolRequests: (s) => s,
  };
}

/**
 * 构造轻量 mock Express res，捕获写出的全部 SSE 帧或 JSON。
 */
function makeMockRes() {
  const chunks = [];
  const headers = new Map();
  let ended = false;
  let statusCode = 200;
  let jsonBody = null;
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    status(code) { statusCode = code; return res; },
    setHeader(k, v) { headers.set(String(k).toLowerCase(), v); },
    getHeader(k) { return headers.get(String(k).toLowerCase()); },
    flushHeaders() { res.headersSent = true; },
    write(data) { res.headersSent = true; chunks.push(String(data)); return true; },
    json(obj) { res.headersSent = true; jsonBody = obj; ended = true; res.writableEnded = true; return res; },
    send(data) {
      res.headersSent = true;
      if (Buffer.isBuffer(data) || typeof data === 'string') {
        const text = Buffer.isBuffer(data) ? data.toString('utf8') : data;
        chunks.push(text);
        try { jsonBody = JSON.parse(text); } catch { /* plain text */ }
      } else if (data !== undefined) {
        jsonBody = data;
      }
      ended = true;
      res.writableEnded = true;
      return res;
    },
    end(data) {
      if (data !== undefined) chunks.push(String(data));
      ended = true;
      res.writableEnded = true;
    },
    once() {},
    on() {},
    removeListener() {},
    getOutput() { return chunks.join(''); },
    getJson() { return jsonBody; },
    getStatus() { return statusCode; },
    isEnded() { return ended; },
  };
  return res;
}

/**
 * 启动本地假 HTTP 上游服务，记录收到的全部请求体与请求头。
 */
async function startMockUpstream(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const bufs = [];
    for await (const chunk of req) bufs.push(chunk);
    const rawBody = Buffer.concat(bufs).toString('utf8');
    requests.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
      rawBody,
    });
    await handler(req, res, rawBody, requests.length);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function makeObserveEngine(overrides = {}) {
  return createEngine({
    config: {
      schemaVersion: 1,
      mode: 'observe',
      diagnostics: { sessionSampleRate: 1, blockBytes: 16, maxScanBytesPerHop: 1024 * 1024 },
      limits: { maxTracks: 16, maxResidentBytes: 1024 * 1024, ttlSeconds: 600, maxQueuedEvents: 256 },
      ...overrides,
    },
    warn: () => {},
  });
}

function makeOffEngine() {
  return createEngine({ config: { schemaVersion: 1, mode: 'off' }, warn: () => {} });
}

/**
 * 模拟 fetchWithRetry 的最小包装（支持 continuityTrace 与多模型回退），驱动真实 StreamHandler / NonStreamHandler。
 */
function makeMockFetchWithRetry(upstreamFn) {
  return async (url, options, retryOpts = {}) => {
    const trace = retryOpts.continuityTrace?.enabled ? retryOpts.continuityTrace : null;
    const candidates = retryOpts.modelFallbackCandidates;
    const maxAttempts = Math.max(1, Array.isArray(candidates) ? candidates.length : 1, retryOpts.retries || 1);
    let lastTicket = null;
    for (let i = 0; i < maxAttempts; i += 1) {
      const attemptModel = Array.isArray(candidates) && candidates.length > 0
        ? candidates[Math.min(i, candidates.length - 1)]
        : undefined;
      let bodyStr = options.body;
      if (attemptModel && typeof bodyStr === 'string') {
        const parsed = JSON.parse(bodyStr);
        parsed.model = attemptModel;
        bodyStr = JSON.stringify(parsed);
      }
      let ticket = null;
      if (trace) {
        const hopMeta = i === 0
          ? (retryOpts.continuityHop || { hop: 1, phase: 'initial' })
          : { ...(retryOpts.continuityHop || { hop: 1 }), phase: 'retry', retryOf: lastTicket?.attemptId || null };
        ticket = trace.dispatched(hopMeta, { model: attemptModel, routeScope: url, body: bodyStr });
        lastTicket = ticket;
      }
      const res = await upstreamFn(url, { ...options, body: bodyStr }, i, attemptModel);
      if (trace && ticket) trace.bindResponse(res, ticket);
      if (attemptModel && res && typeof res === 'object') {
        Object.defineProperty(res, 'vcpAttemptModel', { value: attemptModel, configurable: true });
      }
      const shouldRetry = res.status === 500 || res.status === 503 || res.status === 429;
      if (shouldRetry && i < maxAttempts - 1) {
        if (trace && ticket) trace.settle(ticket, 'http_error', { reason: `status_${res.status}` });
        continue;
      }
      return res;
    }
    throw new Error('Exhausted mock retries');
  };
}

// =============================================================================
// T01: off / observe 对相同固定输入，请求体、头、顺序、响应帧、工具副作用逐字节一致
// =============================================================================
test('T01: off and observe produce byte-identical upstream requests, headers, responses, and tool side effects', async (t) => {
  let turnSeq = 0;
  const mock = await startMockUpstream(async (req, res) => {
    turnSeq += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (turnSeq === 1) {
      // 第 1 跳触发一个原生工具调用
      res.write(`data: ${JSON.stringify({
        id: 'cmpl-1',
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_t01_1',
              type: 'function',
              function: { name: 'vcptools', arguments: JSON.stringify({ tool_name: 'EchoTool', text: 'hello' }) },
            }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens: 12 },
      })}\n\n`);
      res.write('data: [DONE]\n\n');
    } else {
      // 第 2 跳返回最终正文
      res.write(`data: ${JSON.stringify({
        id: 'cmpl-2',
        choices: [{ index: 0, delta: { content: 'DONE_REPLY' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 140, prompt_tokens_details: { cached_tokens: 96 }, completion_tokens: 5 },
      })}\n\n`);
      res.write('data: [DONE]\n\n');
    }
    res.end();
  });
  t.after(() => mock.close());

  async function runScenario(engine) {
    turnSeq = 0;
    const startIdx = mock.requests.length;
    const toolCalls = [];
    const originalBody = {
      model: 'test-model',
      stream: true,
      requestId: 'req-t01',
      messages: [
        { role: 'system', content: 'You are a deterministic test bot.' },
        { role: 'user', content: 'Call EchoTool once.' },
      ],
      tools: [{ type: 'function', function: { name: 'vcptools', parameters: { type: 'object', properties: {} } } }],
    };
    const trace = engine.begin({
      model: originalBody.model,
      route: `${mock.baseUrl}/v1/chat/completions`,
      agent: 'agent-t01',
      sessionId: 'sess-t01',
    });
    const abortController = new AbortController();
    const fetchFn = makeMockFetchWithRetry(async (url, opts) => {
      const r = await fetch(url, { method: opts.method, headers: opts.headers, body: opts.body, signal: opts.signal });
      const nodeStream = r.body ? Readable.fromWeb(r.body) : Readable.from([]);
      return {
        ok: r.ok,
        status: r.status,
        statusText: r.statusText,
        headers: r.headers,
        body: nodeStream,
        clone: () => ({ text: () => r.clone().text() }),
        text: () => r.text(),
      };
    });
    const firstRes = await fetchFn(
      `${mock.baseUrl}/v1/chat/completions`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-test-secret', Accept: 'text/event-stream' },
        body: JSON.stringify(originalBody),
        signal: abortController.signal,
      },
      { continuityTrace: trace, continuityHop: { hop: 1, phase: 'initial' } },
    );
    const res = makeMockRes();
    const handler = new StreamHandler({
      apiUrl: mock.baseUrl,
      apiKey: 'sk-test-secret',
      DEBUG_MODE: false,
      SHOW_VCP_OUTPUT: false,
      maxVCPLoopStream: 3,
      apiRetries: 1,
      apiRetryDelay: 1,
      apiConnectionTimeoutMs: 5000,
      abortController,
      originalBody,
      requestPreprocessorConfig: { backendCompactionDisabled: true },
      ownsNativeVcpTools: true,
      explicitlyHostedNativeFc: false,
      ToolCallParser: makeStubToolCallParser(),
      fetchWithRetry: fetchFn,
      continuityTrace: trace,
      pluginManager: {
        executeToolCall: async (name, args) => {
          toolCalls.push({ name, args });
          return { success: true, raw: 'ok', content: [{ type: 'text', text: 'echoed' }] };
        },
      },
      toolExecutor: {
        execute: async (call) => {
          toolCalls.push(call);
          return { success: true, raw: 'ok', content: [{ type: 'text', text: 'echoed' }] };
        },
        processToolCalls: async (calls) => {
          for (const c of calls) toolCalls.push(c);
          return { results: calls.map((c) => ({ callId: c.id, name: c.name, result: 'ok', isError: false })) };
        },
        executeAll: async (calls) => calls.map((call) => {
          toolCalls.push({ name: call.name, args: call.args });
          return { success: true, raw: 'ok', recordId: 'tcr-t01', content: [{ type: 'text', text: `result ${call.name}` }] };
        }),
      },
      formatToolResult: (r) => r?.raw || 'ok',
      isToolResultError: () => false,
    });
    await handler.handle({ headers: {}, body: originalBody }, res, firstRes);
    trace.close();

    const captured = mock.requests.slice(startIdx).map((r) => ({
      method: r.method,
      url: r.url,
      authorization: r.headers.authorization,
      contentType: r.headers['content-type'],
      rawBody: r.rawBody,
    }));
    return { captured, output: res.getOutput(), toolCalls };
  }

  const offResult = await runScenario(makeOffEngine());
  const observeEngine = makeObserveEngine();
  const obsResult = await runScenario(observeEngine);

  assert.equal(offResult.captured.length, obsResult.captured.length);
  assert.ok(offResult.captured.length >= 2, `expected >= 2 hops, got ${offResult.captured.length}`);
  assert.deepEqual(obsResult.captured, offResult.captured, 'upstream bodies and headers must be byte-identical');
  const normalizeWallClock = (s) => s
    .replace(/chatcmpl-(?:vcp-batch|vcp-tool-results|VCP-separator|VCP-final-stop)-\d+/g, (m) => m.replace(/-\d+$/, '-<TS>'))
    .replace(/"created":\d+/g, '"created":<CREATED>')
    .replace(/VCP_TOOL_BATCH_(START|END):\d{4}-\d{2}-\d{2}T[\d:.+-]+/g, 'VCP_TOOL_BATCH_$1:<ISO>');
  assert.equal(normalizeWallClock(obsResult.output), normalizeWallClock(offResult.output), 'client SSE frames must be identical');
  assert.deepEqual(obsResult.toolCalls, offResult.toolCalls, 'tool side effects must be identical');

  const events = observeEngine.getEvents();
  const dispatches = events.filter((e) => e.event === 'dispatch');
  const settlements = events.filter((e) => e.event === 'settlement');
  assert.equal(dispatches.length, obsResult.captured.length);
  assert.equal(settlements.length, obsResult.captured.length);
  // 首跳 cold，第二跳 tool append 且包含缓存读
  assert.equal(dispatches[0].baselineKind, 'none');
  assert.equal(dispatches[1].baselineKind, 'previous_hop');
  assert.equal(dispatches[1].phase, 'tool');
  assert.equal(settlements[0].usage.cacheRead, 0);
  assert.equal(settlements[1].usage.cacheRead, 96);
  // 确保脱敏：不含 API Key 和明文提示词
  const dumped = JSON.stringify(events);
  assert.equal(dumped.includes('sk-test-secret'), false);
  assert.equal(dumped.includes('deterministic test bot'), false);
});

// =============================================================================
// T02: 后端压缩、断点压缩分别关闭和同时关闭时，CCE 仍逐跳独立观测
// =============================================================================
test('T02: CCE records every hop independently when backendCompaction and loopCompaction are disabled', async () => {
  const combos = [
    { backendCompactionDisabled: true, loopCompaction: null },
    { backendCompactionDisabled: false, loopCompaction: null },
    { backendCompactionDisabled: true, loopCompaction: { noteSent: () => null, noteUsage: () => {}, atBreakpoint: async () => false } },
  ];

  for (const combo of combos) {
    const engine = makeObserveEngine();
    const trace = engine.begin({ model: 'm-t02', route: 'https://r.invalid', agent: 'a', sessionId: `s-${Math.random()}` });
    const abortController = new AbortController();
    let calls = 0;
    const fetchFn = makeMockFetchWithRetry(async () => {
      calls += 1;
      return makeSseResponse([
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: { content: 'hello t02' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 50, prompt_tokens_details: { cached_tokens: 20 }, completion_tokens: 5 },
        })}\n\n`,
        'data: [DONE]\n\n',
      ]);
    });
    const originalBody = { model: 'm-t02', stream: true, messages: [{ role: 'user', content: 'hi' }] };
    const firstRes = await fetchFn('https://r.invalid/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify(originalBody),
    }, { continuityTrace: trace, continuityHop: { hop: 1, phase: 'initial' } });

    const res = makeMockRes();
    const handler = new StreamHandler({
      apiUrl: 'https://r.invalid',
      apiKey: 'k',
      DEBUG_MODE: false,
      SHOW_VCP_OUTPUT: false,
      maxVCPLoopStream: 2,
      apiRetries: 1,
      apiRetryDelay: 1,
      abortController,
      originalBody,
      requestPreprocessorConfig: { backendCompactionDisabled: combo.backendCompactionDisabled },
      loopCompaction: combo.loopCompaction,
      ToolCallParser: makeStubToolCallParser(),
      fetchWithRetry: fetchFn,
      continuityTrace: trace,
    });
    await handler.handle({ headers: {}, body: originalBody }, res, firstRes);
    trace.close();

    assert.equal(calls, 1);
    const settlements = engine.getEvents().filter((e) => e.event === 'settlement');
    assert.equal(settlements.length, 1);
    assert.equal(settlements[0].outcome, 'accepted');
    assert.equal(settlements[0].usage.inputTotal, 50);
    assert.equal(settlements[0].usage.cacheRead, 20);
  }
});

// =============================================================================
// T03: include_usage 被拒重发、模型回退、非流式语义重试 — 每次 fetch 一票据，失败不推进基线
// =============================================================================
test('T03a: withStreamUsage 400 rejection settles failed attempt and links retryOf', async () => {
  resetStreamUsageChannels();
  const engine = makeObserveEngine();
  const trace = engine.begin({ model: 'm-usage', route: 'https://u.invalid', agent: 'a', sessionId: 's-t03a' });
  let fetchCount = 0;

  const baseFetch = makeMockFetchWithRetry(async (_url, opts) => {
    fetchCount += 1;
    const parsed = JSON.parse(opts.body);
    if (fetchCount === 1) {
      assert.deepEqual(parsed.stream_options, { include_usage: true });
      return makeSseResponse(['{"error":"Unrecognized argument: stream_options.include_usage"}'], { status: 400, ok: false });
    }
    assert.equal(parsed.stream_options, undefined);
    return makeSseResponse([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ]);
  });

  const wrapped = withStreamUsage(baseFetch);
  const res = await wrapped(
    'https://u.invalid/v1/chat/completions',
    { method: 'POST', body: JSON.stringify({ model: 'm-usage', stream: true, messages: [{ role: 'user', content: 'hi' }] }) },
    { continuityTrace: trace, continuityHop: { hop: 1, phase: 'initial' } },
  );
  const ticket = trace.ticketForResponse(res);
  assert.ok(ticket);
  trace.settle(ticket, 'accepted');
  trace.close();

  assert.equal(fetchCount, 2);
  const dispatches = engine.getEvents().filter((e) => e.event === 'dispatch');
  const settlements = engine.getEvents().filter((e) => e.event === 'settlement');
  assert.equal(dispatches.length, 2);
  assert.equal(settlements.length, 2);
  assert.equal(dispatches[1].phase, 'retry');
  assert.equal(dispatches[1].retryOf, dispatches[0].attemptId);
  assert.equal(settlements[0].outcome, 'http_error');
  assert.equal(settlements[1].outcome, 'accepted');
  // 失败 attempt 不推进基线，所以第二跳仍为 none
  assert.equal(dispatches[1].baselineKind, 'none');
});

test('T03b: model fallback retry issues separate tickets and attributes actual model', async () => {
  const engine = makeObserveEngine();
  const trace = engine.begin({ model: 'm-primary', route: 'https://f.invalid', agent: 'a', sessionId: 's-t03b' });
  const seenModels = [];

  const fetchFn = makeMockFetchWithRetry(async (_url, opts, idx) => {
    seenModels.push(JSON.parse(opts.body).model);
    if (idx === 0) {
      return makeSseResponse(['{"error":"upstream 503"}'], { status: 503, ok: false });
    }
    return makeSseResponse([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'fallback ok' }, finish_reason: 'stop' }] })}\n\n`,
    ]);
  });

  const res = await fetchFn(
    'https://f.invalid/v1/chat/completions',
    { method: 'POST', body: JSON.stringify({ model: 'm-primary', stream: true, messages: [{ role: 'user', content: 'hi' }] }) },
    { continuityTrace: trace, continuityHop: { hop: 1, phase: 'initial' }, modelFallbackCandidates: ['m-primary', 'm-fallback'] },
  );
  const ticket = trace.ticketForResponse(res);
  trace.settle(ticket, 'accepted');
  trace.close();

  assert.deepEqual(seenModels, ['m-primary', 'm-fallback']);
  const dispatches = engine.getEvents().filter((e) => e.event === 'dispatch');
  const settlements = engine.getEvents().filter((e) => e.event === 'settlement');
  assert.equal(dispatches.length, 2);
  assert.equal(dispatches[0].model, 'm-primary');
  assert.equal(dispatches[1].model, 'm-fallback');
  assert.equal(dispatches[1].phase, 'retry');
  assert.equal(settlements[0].outcome, 'http_error');
  assert.equal(settlements[1].outcome, 'accepted');
});

test('T03c: NonStreamHandler semantic retry settles reasoning-only attempt as incomplete and accepts valid retry', async () => {
  const engine = makeObserveEngine();
  const trace = engine.begin({ model: 'm-ns', route: 'https://ns.invalid', agent: 'a', sessionId: 's-t03c' });
  let calls = 0;

  const makeJsonRes = (obj, status = 200) => {
    const text = JSON.stringify(obj);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => 'application/json', forEach: () => {} },
      async arrayBuffer() { return Buffer.from(text, 'utf8'); },
      async text() { return text; },
    };
  };

  const fetchFn = makeMockFetchWithRetry(async () => {
    calls += 1;
    if (calls === 1) {
      return makeJsonRes({
        id: 'ns-1',
        choices: [{ index: 0, message: { role: 'assistant', content: '', reasoning_content: 'thinking only' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 80, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens: 40 },
      });
    }
    return makeJsonRes({
      id: 'ns-2',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Final answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 80, prompt_tokens_details: { cached_tokens: 64 }, completion_tokens: 10 },
    });
  });

  const originalBody = { model: 'm-ns', stream: false, messages: [{ role: 'user', content: 'hi' }] };
  const firstRes = await fetchFn('https://ns.invalid/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify(originalBody),
  }, { continuityTrace: trace, continuityHop: { hop: 1, phase: 'initial' } });

  const res = makeMockRes();
  const handler = new NonStreamHandler({
    apiUrl: 'https://ns.invalid',
    apiKey: 'k',
    DEBUG_MODE: false,
    SHOW_VCP_OUTPUT: false,
    maxVCPLoopNonStream: 2,
    apiRetries: 2,
    apiRetryDelay: 1,
    abortController: new AbortController(),
    originalBody,
    requestPreprocessorConfig: { backendCompactionDisabled: true },
    ToolCallParser: makeStubToolCallParser(),
    fetchWithRetry: fetchFn,
    continuityTrace: trace,
  });
  await handler.handle({ headers: {}, body: originalBody }, res, firstRes);
  trace.close();

  assert.equal(calls, 2);
  const json = res.getJson();
  assert.equal(json?.choices?.[0]?.message?.content, 'Final answer');
  const settlements = engine.getEvents().filter((e) => e.event === 'settlement');
  assert.equal(settlements.length, 2);
  assert.equal(settlements[0].outcome, 'incomplete');
  assert.equal(settlements[0].usage.cacheRead, 0);
  assert.equal(settlements[1].outcome, 'accepted');
  assert.equal(settlements[1].usage.cacheRead, 64);
});

// =============================================================================
// T04: 流式多帧 usage 合并、终帧缺 usage、HTTP 200 内错误、取消、不重复消费响应体
// =============================================================================
test('T04: streaming multi-frame usage merge preserves valid fields; incomplete/error never commits baseline', async () => {
  // 多帧合并与终帧缺 usage
  let merged = null;
  merged = mergeUsageSnapshot(merged, { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 60 }, completion_tokens: 1 });
  merged = mergeUsageSnapshot(merged, { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 60 }, completion_tokens: 15 });
  merged = mergeUsageSnapshot(merged, null); // 终帧缺 usage
  assert.equal(merged.inputTotal, 100);
  assert.equal(merged.cacheRead, 60);
  assert.equal(merged.output, 15);
  assert.equal(merged.status, 'reported');

  // StreamHandler 端到端：多帧 usage + HTTP 200 body 只读一次
  const engine = makeObserveEngine();
  const trace = engine.begin({ model: 'm-t04', route: 'https://s.invalid', agent: 'a', sessionId: 's-t04' });
  const sseRes = makeSseResponse([
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'A' }, finish_reason: null }], usage: { prompt_tokens: 120, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens: 1 } })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'B' }, finish_reason: 'stop' }], usage: { prompt_tokens: 120, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens: 2 } })}\n\n`,
    'data: [DONE]\n\n',
  ]);
  const originalBody = { model: 'm-t04', stream: true, messages: [{ role: 'user', content: 'hi' }] };
  const t1 = trace.dispatched({ hop: 1, phase: 'initial' }, { model: 'm-t04', routeScope: 'https://s.invalid', body: JSON.stringify(originalBody) });
  trace.bindResponse(sseRes, t1);
  const res = makeMockRes();
  const handler = new StreamHandler({
    apiUrl: 'https://s.invalid',
    apiKey: 'k',
    DEBUG_MODE: false,
    SHOW_VCP_OUTPUT: false,
    maxVCPLoopStream: 1,
    apiRetries: 1,
    apiRetryDelay: 1,
    abortController: new AbortController(),
    originalBody,
    requestPreprocessorConfig: { backendCompactionDisabled: true },
    ToolCallParser: makeStubToolCallParser(),
    fetchWithRetry: async () => sseRes,
    continuityTrace: trace,
  });
  await handler.handle({ headers: {}, body: originalBody }, res, sseRes);
  trace.close();

  assert.equal(sseRes.getReadCount(), 1, 'SSE response body must be consumed exactly once');
  const settlements = engine.getEvents().filter((e) => e.event === 'settlement');
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0].outcome, 'accepted');
  assert.equal(settlements[0].usage.inputTotal, 120);
  assert.equal(settlements[0].usage.cacheRead, 80);
  assert.equal(settlements[0].usage.output, 2);

  // close() 幂等终结未结算悬空票据且不推进基线
  const eng2 = makeObserveEngine();
  const tr2 = eng2.begin({ model: 'm-t04', route: 'https://s.invalid', agent: 'a', sessionId: 's-t04-cancel' });
  tr2.dispatched({ hop: 1, phase: 'initial' }, { model: 'm-t04', routeScope: 'https://s.invalid', body: JSON.stringify(originalBody) });
  tr2.close();
  tr2.close(); // 幂等
  const s2 = eng2.getEvents().filter((e) => e.event === 'settlement');
  assert.equal(s2.length, 1);
  assert.equal(s2[0].outcome, 'cancelled');
});

// =============================================================================
// T05: 缺失/null/空白/布尔/零/冲突字段及四种协议样本 + 分母正确性
// =============================================================================
test('T05: usage normalizer separates explicit zero from missing/invalid/ambiguous across 4 protocols', () => {
  // 缺失、null、空白、布尔、负数、小数
  assert.equal(normalizeUsage(undefined).status, 'missing');
  assert.equal(normalizeUsage(null).status, 'missing');
  assert.equal(normalizeUsage({}).status, 'missing');
  assert.equal(normalizeUsage({ prompt_tokens: null }).status, 'missing');
  assert.equal(normalizeUsage({ prompt_tokens: '' }).status, 'invalid');
  assert.equal(normalizeUsage({ prompt_tokens: '   ' }).status, 'invalid');
  assert.equal(normalizeUsage({ prompt_tokens: false }).status, 'invalid');
  assert.equal(normalizeUsage({ prompt_tokens: true }).status, 'invalid');
  assert.equal(normalizeUsage({ prompt_tokens: -5 }).status, 'invalid');
  assert.equal(normalizeUsage({ prompt_tokens: 1.5 }).status, 'invalid');

  // 明确零 vs 缺失
  const explicitZero = normalizeUsage({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens: 0 });
  assert.equal(explicitZero.status, 'reported');
  assert.equal(explicitZero.cacheRead, 0);
  assert.equal(explicitZero.output, 0);

  const missingCache = normalizeUsage({ prompt_tokens: 100, completion_tokens: 10 });
  assert.equal(missingCache.status, 'reported');
  assert.equal(missingCache.cacheRead, null);

  // 同义字段冲突 -> ambiguous
  const conflict = normalizeUsage({
    prompt_tokens: 100,
    prompt_tokens_details: { cached_tokens: 50 },
    prompt_cache_hit_tokens: 60,
  });
  assert.equal(conflict.status, 'ambiguous');

  // 读取超过总输入 -> invalid
  const overRead = normalizeUsage({ prompt_tokens: 50, prompt_tokens_details: { cached_tokens: 80 } });
  assert.equal(overRead.status, 'invalid');

  // 四种协议样本
  const chat = normalizeUsage({ prompt_tokens: 200, prompt_tokens_details: { cached_tokens: 150 }, completion_tokens: 20 });
  assert.deepEqual(chat, { inputTotal: 200, cacheRead: 150, cacheWrite: null, output: 20, status: 'reported', source: 'chat' });

  const responses = normalizeUsage({ input_tokens: 300, input_tokens_details: { cached_tokens: 100 }, output_tokens: 30 });
  assert.deepEqual(responses, { inputTotal: 300, cacheRead: 100, cacheWrite: null, output: 30, status: 'reported', source: 'responses' });

  const anthropic = normalizeUsage({
    input_tokens: 100,
    cache_read_input_tokens: 400,
    cache_creation_input_tokens: 50,
    output_tokens: 25,
  });
  assert.deepEqual(anthropic, { inputTotal: 550, cacheRead: 400, cacheWrite: 50, output: 25, status: 'reported', source: 'anthropic' });

  const gemini = normalizeUsage({
    usageMetadata: { promptTokenCount: 500, cachedContentTokenCount: 250, candidatesTokenCount: 40 },
  });
  assert.deepEqual(gemini, { inputTotal: 500, cacheRead: 250, cacheWrite: null, output: 40, status: 'reported', source: 'gemini' });

  // 加权读取率分母只含明确回报且总输入 > 0 的样本（排除 missing / ambiguous / invalid）
  const stats = computeUsageStats([explicitZero, missingCache, conflict, overRead, chat, responses, anthropic, gemini]);
  assert.equal(stats.comparableCount, 5);
  assert.equal(stats.explicitZeroCount, 1);
  assert.equal(stats.sumInputTotal, 100 + 200 + 300 + 550 + 500);
  assert.equal(stats.sumCacheRead, 0 + 150 + 100 + 400 + 250);
  assert.equal(stats.weightedReadRatio, 900 / 1650);
  assert.equal(stats.ambiguousCount, 1);
  assert.equal(stats.invalidCount, 1);
});

// =============================================================================
// T06: 前缀指纹与分块下界不超过真实公共 UTF-8 字节数（含中文与 emoji 跨块）
// =============================================================================
test('T06: fingerprint LCP lower bound never exceeds exact UTF-8 common prefix bytes', () => {
  const opts = { blockBytes: 16, maxScanBytesPerHop: 1024 * 1024 };
  const cases = [
    ['hello world 中文🚀测试末尾追加', 'hello world 中文🚀测试末尾追加!!!'],
    ['开头改变一段中文和emoji🚀🔥✨', '开头改了一段中文和emoji🚀🔥✨'],
    ['same text exact', 'same text exact'],
    ['abcdef0123456789MIDDLE_A_tail', 'abcdef0123456789MIDDLE_B_tail'],
    ['1234567890abcdef_long', '1234567890abcdef'],
  ];
  for (const [a, b] of cases) {
    const s1 = snapshotRequest({ messages: [{ role: 'user', content: a }] }, opts);
    const s2 = snapshotRequest({ messages: [{ role: 'user', content: b }] }, opts);
    const diff = compareSnapshots(s1, s2);
    if (a === b) {
      assert.equal(diff.comparison, 'equal');
      assert.equal(diff.verifiedCommonBytes, s1.totalMessageBytes);
    } else {
      const exact = exactCommonPrefixUtf8Bytes(a, b);
      assert.ok(
        diff.verifiedCommonBytes <= exact,
        `verifiedCommonBytes (${diff.verifiedCommonBytes}) exceeded exact (${exact}) for "${a}" vs "${b}"`,
      );
    }
  }
});

// =============================================================================
// T14: 故障注入（非法配置、队列满、TTL、超大 body、观测抛错、脱敏白名单）
// =============================================================================
test('T14: fault injection degrades safely without blocking or leaking sensitive fields', () => {
  // 非法配置 / shadow / enforce 均降级 off
  assert.equal(parseConfig({ schemaVersion: 2, mode: 'observe' }, { warn: () => {} }).mode, 'off');
  assert.equal(parseConfig({ schemaVersion: 1, mode: 'shadow' }, { warn: () => {} }).mode, 'off');
  assert.equal(parseConfig({ schemaVersion: 1, mode: 'enforce' }, { warn: () => {} }).mode, 'off');
  assert.equal(parseConfig({ schemaVersion: 1, mode: 'bogus' }, { warn: () => {} }).mode, 'off');
  assert.equal(parseConfig(null, { warn: () => {} }).mode, 'off');

  // off 模式返回冻结 NOOP_TRACE
  const off = makeOffEngine();
  assert.equal(off.begin({ model: 'm' }), NOOP_TRACE);

  // 队列满与 TTL 过期只丢诊断数据并计数
  let fakeNow = 1000;
  const tel = new BoundedTelemetry({ maxQueuedEvents: 2, maxResidentBytes: 4096, ttlSeconds: 5, now: () => fakeNow });
  tel.push({ event: 'dispatch', runId: 'r1', hop: 1, attemptId: 'r1.1', secretLeak: 'MUST_DROP', prompt: 'SECRET' });
  tel.push({ event: 'dispatch', runId: 'r1', hop: 2, attemptId: 'r1.2' });
  tel.push({ event: 'dispatch', runId: 'r1', hop: 3, attemptId: 'r1.3' });
  assert.equal(tel.getDropStats().queueFull, 1);
  const snap = tel.snapshot();
  assert.equal(snap.length, 2);
  assert.equal(JSON.stringify(snap).includes('MUST_DROP'), false);
  assert.equal(JSON.stringify(snap).includes('SECRET'), false);

  fakeNow += 10_000;
  assert.equal(tel.snapshot().length, 0);
  assert.ok(tel.getDropStats().ttlExpired >= 2);

  // 超大请求体安全降级为 partial / observer_budget，不抛错
  const tinyEngine = makeObserveEngine({ diagnostics: { sessionSampleRate: 1, blockBytes: 16, maxScanBytesPerHop: 128 } });
  const trace = tinyEngine.begin({ model: 'm-big', route: 'https://b.invalid', agent: 'a', sessionId: 's-big' });
  const hugeBody = JSON.stringify({ model: 'm-big', messages: [{ role: 'user', content: 'x'.repeat(2048) }] });
  const ticket = trace.dispatched({ hop: 1, phase: 'initial' }, { model: 'm-big', routeScope: 'https://b.invalid', body: hugeBody });
  assert.ok(ticket);
  trace.settle(ticket, 'accepted');
  trace.close();
  const d = tinyEngine.getEvents().find((e) => e.event === 'dispatch');
  assert.equal(d.comparison, 'partial');
  assert.equal(d.reason, 'observer_budget');

  // 注入抛错 telemetry，主调用不中断
  const broken = makeObserveEngine();
  broken.telemetry.push = () => { throw new Error('telemetry boom'); };
  const trBroken = broken.begin({ model: 'm', route: 'https://e.invalid', agent: 'a', sessionId: 's' });
  const tk = trBroken.dispatched({ hop: 1, phase: 'initial' }, { model: 'm', body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'ok' }] }) });
  assert.ok(tk);
  assert.doesNotThrow(() => trBroken.settle(tk, 'accepted'));
  assert.doesNotThrow(() => trBroken.close());
  assert.ok(trBroken.droppedErrors >= 1);
});

// =============================================================================
// T15: 负对照 — 改首块、打乱工具顺序、重复结算必须明确检出
// =============================================================================
test('T15: negative controls detect modified first block, reordered tools, and duplicate settlements', () => {
  const opts = { blockBytes: 16, maxScanBytesPerHop: 1024 * 1024 };
  const base = snapshotRequest({
    model: 'm',
    tools: [
      { type: 'function', function: { name: 'tool_a', parameters: {} } },
      { type: 'function', function: { name: 'tool_b', parameters: {} } },
    ],
    messages: [
      { role: 'system', content: 'FIRST BLOCK CONTENT' },
      { role: 'user', content: 'hello' },
    ],
  }, opts);

  const alteredHead = snapshotRequest({
    model: 'm',
    tools: [
      { type: 'function', function: { name: 'tool_a', parameters: {} } },
      { type: 'function', function: { name: 'tool_b', parameters: {} } },
    ],
    messages: [
      { role: 'system', content: 'XIRST BLOCK CONTENT' },
      { role: 'user', content: 'hello' },
    ],
  }, opts);
  const headDiff = compareSnapshots(base, alteredHead);
  assert.notEqual(headDiff.comparison, 'equal');
  assert.equal(headDiff.firstDiff?.domain, 'messages');
  assert.equal(headDiff.firstDiff?.messageIndex, 0);

  const reorderedTools = snapshotRequest({
    model: 'm',
    tools: [
      { type: 'function', function: { name: 'tool_b', parameters: {} } },
      { type: 'function', function: { name: 'tool_a', parameters: {} } },
    ],
    messages: [
      { role: 'system', content: 'FIRST BLOCK CONTENT' },
      { role: 'user', content: 'hello' },
    ],
  }, opts);
  const toolDiff = compareSnapshots(base, reorderedTools);
  assert.equal(toolDiff.toolsChanged, true);
  assert.notEqual(toolDiff.comparison, 'equal');

  // 重复结算必须只记一次并增加 duplicateSettlements
  const eng = makeObserveEngine();
  const tr = eng.begin({ model: 'm', route: 'https://n.invalid', agent: 'a', sessionId: 's-neg' });
  const tk = tr.dispatched({ hop: 1, phase: 'initial' }, { model: 'm', body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }] }) });
  assert.equal(tr.settle(tk, 'accepted'), true);
  assert.equal(tr.settle(tk, 'http_error'), false);
  tr.close();
  const summary = eng.getEvents().find((e) => e.event === 'run_summary');
  assert.equal(summary.duplicateSettlements, 1);
  assert.equal(summary.attemptsAccepted, 1);
});
