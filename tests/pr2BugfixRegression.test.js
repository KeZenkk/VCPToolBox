'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const StreamHandler = require('../modules/handlers/streamHandler');
const NonStreamHandler = require('../modules/handlers/nonStreamHandler');
const { withNativeToolDebug, resolveNativeVcpTools } = require('../modules/nativeToolDebug');

function makeSseResponse(chunks) {
  const payload = chunks.map((c) => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: Readable.from([Buffer.from(payload, 'utf8')]),
  };
}

function makeJsonResponse(bodyObj) {
  const raw = JSON.stringify(bodyObj);
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => raw,
    arrayBuffer: async () => new TextEncoder().encode(raw).buffer,
  };
}

function createFakeRes() {
  const writes = [];
  return {
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    statusCode: 200,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    getHeader(k) { return this.headers[k]; },
    status(code) { this.statusCode = code; return this; },
    write(chunk, cb) { writes.push(String(chunk)); this.headersSent = true; cb?.(); return true; },
    end(chunk) { if (chunk) writes.push(String(chunk)); this.writableEnded = true; },
    send(chunk) { this.end(chunk); },
    getOutput() { return writes.join(''); },
  };
}

function makeAutoInkTavernPlugin() {
  return {
    getPlugin: (name) => (name === 'VAbility' ? { name: 'VAbility' } : null),
    messagePreprocessors: new Map([['VCPTavern', {}]]),
    executeMessagePreprocessor: async (name, messages, config) => {
      if (name === 'VCPTavern' && config?.tavernContext?.phase === 'before_tool_exec') {
        const call = config.tavernContext.toolEvents?.[0] || {};
        if (call.name === 'VAbility' && call.args?.get && !call.args?.ink) {
          config.tavernInteraction.pendingToolGuard = {
            blocked: false,
            rewrittenArgs: { ink: 'mark_history' },
          };
        }
      }
      return messages;
    },
  };
}

test('StreamHandler: before_tool_exec 注入 ink=mark_history 后同步激活 markHistory 与可见回执(forceThisOne)', async () => {
  const executedCalls = [];
  const fc = resolveNativeVcpTools(
    withNativeToolDebug({
      model: 'gemini-4-carbon',
      stream: true,
      messages: [{ role: 'user', content: 'load ability' }],
    }, 'true'),
    { hostedNativeFc: 'vcptools-v1' },
    false,
    'false',
  );

  const firstResp = makeSseResponse([
    {
      id: 'hop-1',
      object: 'chat.completion.chunk',
      choices: [{
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id: 'call_va_1',
            type: 'function',
            function: { name: 'vcptools', arguments: JSON.stringify({ tool_name: 'VAbility', get: 'V工程' }) },
          }],
        },
        finish_reason: 'tool_calls',
      }],
    },
  ]);

  const secondResp = makeSseResponse([
    {
      id: 'hop-2',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: '已载入' }, finish_reason: 'stop' }],
    },
  ]);

  const reqCfg = {
    tavernInteraction: {
      activePhases: new Set(['before_tool_exec']),
      trackTools: true,
      observedTools: [],
    },
  };

  const res = createFakeRes();
  const ctx = {
    originalBody: fc.body,
    requestPreprocessorConfig: reqCfg,
    pluginManager: makeAutoInkTavernPlugin(),
    abortController: new AbortController(),
    ownsNativeVcpTools: fc.owned,
    explicitlyHostedNativeFc: fc.explicitlyHosted,
    showVcpInfo: false,
    ToolCallParser: {
      parse: () => [],
      separate: (calls) => ({ normal: calls, archery: [] }),
    },
    toolExecutor: {
      executeAll: async (calls) => {
        executedCalls.push(...calls);
        return calls.map(() => ({
          success: true,
          raw: 'VENGINEERING_MANUAL_BODY',
          content: [{ type: 'text', text: 'VENGINEERING_MANUAL_BODY' }],
        }));
      },
    },
    isToolResultError: () => false,
    fetchWithRetry: async () => secondResp,
  };

  const result = await new StreamHandler(ctx).handle({}, res, firstResp);
  assert.equal(result.completed, true);
  assert.equal(executedCalls.length, 1);
  assert.equal(executedCalls[0].args.ink, 'mark_history');
  assert.equal(executedCalls[0].markHistory, true, 'before_tool_exec 改写 ink 后必须同步置位 toolCall.markHistory');
  assert.equal(reqCfg.tavernInteraction.observedTools[0]?.args?.ink, 'mark_history', 'observeTavernTool 必须记录改写后的真实参数');

  const out = res.getOutput();
  assert.match(out, /VENGINEERING_MANUAL_BODY/, '关闭全局展示时，auto-ink 必须触发 forceThisOne 输出可见回执');

  const finishStops = out
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice(6)).choices?.[0]?.finish_reason)
    .filter((r) => r === 'stop');
  assert.equal(finishStops.length, 1, '托管原生 FC 单跳 stop 后循环终结只允许发出 1 次 finish_reason=stop');
});

test('NonStreamHandler: before_tool_exec 注入 ink=mark_history 后同步激活 markHistory 与可见回执(forceThisOne)', async () => {
  const executedCalls = [];
  const fc = resolveNativeVcpTools(
    withNativeToolDebug({
      model: 'gemini-4-carbon',
      stream: false,
      messages: [{ role: 'user', content: 'load ability nonstream' }],
    }, 'true'),
    { hostedNativeFc: 'vcptools-v1' },
    false,
    'false',
  );

  const firstResp = makeJsonResponse({
    id: 'ns-hop-1',
    object: 'chat.completion',
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: 'call_va_ns_1',
          type: 'function',
          function: { name: 'vcptools', arguments: JSON.stringify({ tool_name: 'VAbility', get: 'V工程' }) },
        }],
      },
      finish_reason: 'tool_calls',
    }],
  });

  const secondResp = makeJsonResponse({
    id: 'ns-hop-2',
    object: 'chat.completion',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: '非流式已载入' },
      finish_reason: 'stop',
    }],
  });

  const reqCfg = {
    tavernInteraction: {
      activePhases: new Set(['before_tool_exec']),
      trackTools: true,
      observedTools: [],
    },
  };

  const res = createFakeRes();
  const ctx = {
    originalBody: fc.body,
    requestPreprocessorConfig: reqCfg,
    pluginManager: makeAutoInkTavernPlugin(),
    abortController: new AbortController(),
    ownsNativeVcpTools: fc.owned,
    explicitlyHostedNativeFc: fc.explicitlyHosted,
    showVcpInfo: false,
    ToolCallParser: {
      parse: () => [],
      separate: (calls) => ({ normal: calls, archery: [] }),
    },
    toolExecutor: {
      executeAll: async (calls) => {
        executedCalls.push(...calls);
        return calls.map(() => ({
          success: true,
          raw: 'NS_VENGINEERING_MANUAL',
          content: [{ type: 'text', text: 'NS_VENGINEERING_MANUAL' }],
        }));
      },
    },
    isToolResultError: () => false,
    fetchWithRetry: async () => secondResp,
  };

  const result = await new NonStreamHandler(ctx).handle({}, res, firstResp);
  assert.equal(result.completed, true);
  assert.equal(executedCalls.length, 1);
  assert.equal(executedCalls[0].args.ink, 'mark_history');
  assert.equal(executedCalls[0].markHistory, true);
  assert.equal(reqCfg.tavernInteraction.observedTools[0]?.args?.ink, 'mark_history');
  assert.match(res.getOutput(), /NS_VENGINEERING_MANUAL/);
});

test('StreamHandler: 托管原生 FC 纯单跳 stop 回复仅下发一次 finish_reason=stop 且不丢失正文与用量', async () => {
  const fc = resolveNativeVcpTools(
    withNativeToolDebug({
      model: 'gemini-4-carbon',
      stream: true,
      messages: [{ role: 'user', content: 'hello' }],
    }, 'true'),
    { hostedNativeFc: 'vcptools-v1' },
    false,
    'false',
  );

  const singleHopResp = makeSseResponse([
    {
      id: 'single-1',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: '你好主人' }, finish_reason: null }],
    },
    {
      id: 'single-1',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop', native_finish_reason: 'STOP' }],
      usage: { prompt_tokens: 1200, completion_tokens: 20, total_tokens: 1220 },
    },
  ]);

  const res = createFakeRes();
  const ctx = {
    originalBody: fc.body,
    pluginManager: { getPlugin: () => null, messagePreprocessors: new Map() },
    abortController: new AbortController(),
    ownsNativeVcpTools: fc.owned,
    explicitlyHostedNativeFc: fc.explicitlyHosted,
    ToolCallParser: {
      parse: () => [],
      separate: (calls) => ({ normal: calls, archery: [] }),
    },
    toolExecutor: { executeAll: async () => [] },
    isToolResultError: () => false,
    fetchWithRetry: async () => { throw new Error('should not loop'); },
  };

  const result = await new StreamHandler(ctx).handle({}, res, singleHopResp);
  assert.equal(result.completed, true);
  const frames = res.getOutput()
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice(6)));

  const stopFrames = frames.filter((f) => f.choices?.[0]?.finish_reason === 'stop');
  assert.equal(stopFrames.length, 1, '单跳托管原生 FC 只应发出 1 帧 finish_reason=stop');
  assert.ok(frames.some((f) => f.usage?.prompt_tokens === 1200), '原始 usage 帧必须保留');
  assert.ok(frames.some((f) => f.choices?.[0]?.delta?.content === '你好主人'), '正文 delta 必须保留');
});
