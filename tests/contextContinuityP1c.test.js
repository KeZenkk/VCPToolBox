'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { projectToolBatchForUpstream, formatToolResultBatch } = require('../modules/toolResultBatch');
const { buildNativeToolMessages } = require('../modules/nativeToolLoop');
const { resolveNativeVcpTools } = require('../modules/nativeToolDebug');
const NonStreamHandler = require('../modules/handlers/nonStreamHandler');

function applyOutboundLikeHandlers(body, _requestPreprocessorConfig, receipts) {
  return projectToolBatchForUpstream(body, receipts);
}

function makeRichOutboundFixture() {
  const wrapper = formatToolResultBatch(['示例工具结果\nline2']);
  const tools = [
    {
      type: 'function',
      function: {
        name: 'alpha_tool',
        description: 'first tool',
        strict: false,
        parameters: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'beta_tool',
        description: 'second tool',
        strict: false,
        parameters: { type: 'object', properties: { n: { type: 'integer' } }, additionalProperties: true },
      },
    },
    {
      type: 'function',
      function: {
        name: 'gamma_tool',
        description: 'third tool',
        strict: false,
        parameters: { type: 'object', additionalProperties: true },
      },
    },
  ];
  const calls = [
    { id: 'call_1', type: 'function', function: { name: 'alpha_tool', arguments: '{"q":"a"}' } },
    { id: 'call_2', type: 'function', function: { name: 'beta_tool', arguments: '{"n":2}' } },
  ];
  const nativeMessages = buildNativeToolMessages(calls, [
    // Deliberately supply result groups out of order relative to calls
    {
      callId: 'call_2',
      name: 'beta_tool',
      parts: [
        { type: 'text', text: 'image result' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', detail: 'high' } },
      ],
    },
    {
      callId: 'call_1',
      name: 'alpha_tool',
      parts: [{ type: 'text', text: 'text result' }],
    },
  ]);

  return {
    model: 'test-model',
    stream: false,
    tools,
    tool_choice: 'auto',
    messages: [
      {
        role: 'system',
        name: 'SystemPersona',
        content: [
          { type: 'text', text: 'static persona', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'static policy' },
        ],
      },
      {
        role: 'user',
        name: 'Alice',
        content: [
          { type: 'text', text: 'look at both images', cache_control: { type: 'ephemeral' } },
          { type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: 'low' } },
          { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } },
        ],
      },
      { role: 'assistant', name: 'Nova', content: wrapper },
      { role: 'assistant', content: null, tool_calls: calls },
      ...nativeMessages,
    ],
  };
}

test('P1-C: shared outbound projection is byte-identical, idempotent, and preserves tools/pairing/media/cache_control', () => {
  const cfg = {
    tavernInteraction: {
      requestParamOverrides: { temperature: 0.3 },
      toolGate: { deny: new Set(['beta_tool']) },
    },
  };
  const body = makeRichOutboundFixture();
  const inputSnapshot = JSON.stringify(body);
  const receipts = new WeakMap();

  const out1 = applyOutboundLikeHandlers(body, cfg, receipts);
  const out2 = applyOutboundLikeHandlers(body, cfg, receipts);
  const outDouble = applyOutboundLikeHandlers(out1, cfg, receipts);
  const outNoReceipts = applyOutboundLikeHandlers({ ...body, stream: true }, cfg, undefined);

  // Input never mutated
  assert.equal(JSON.stringify(body), inputSnapshot);

  // Repeated and double projections are byte-for-byte identical
  assert.equal(JSON.stringify(out1), JSON.stringify(out2));
  assert.equal(JSON.stringify(out1), JSON.stringify(outDouble));

  // Stream vs non-stream differ strictly at stream boolean (and no WeakMap receipt leakage)
  assert.equal(JSON.stringify({ ...out1, stream: true }), JSON.stringify(outNoReceipts));

  // Tool declaration order, schema, tool_choice preserved after deny gate
  assert.deepEqual(out1.tools.map((t) => t.function.name), ['alpha_tool', 'beta_tool', 'gamma_tool']);
  assert.deepEqual(out1.tools[0], body.tools[0]);
  assert.deepEqual(out1.tools[1], body.tools[1]);
  assert.deepEqual(out1.tools[2], body.tools[2]);
  assert.equal(out1.tool_choice, 'auto');
  // clean branch omits tavernLoopHook param overrides

  // Display names stripped only on display roles
  assert.equal(Object.hasOwn(out1.messages[0], 'name'), false);
  assert.equal(Object.hasOwn(out1.messages[1], 'name'), false);
  assert.equal(Object.hasOwn(out1.messages[2], 'name'), false);

  // Native assistant.tool_calls <-> tool pairing order preserved even when groups arrived out of order
  const assistantIdx = out1.messages.findIndex((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
  assert.ok(assistantIdx >= 0);
  assert.deepEqual(out1.messages[assistantIdx].tool_calls.map((c) => c.id), ['call_1', 'call_2']);
  assert.equal(out1.messages[assistantIdx + 1].role, 'tool');
  assert.equal(out1.messages[assistantIdx + 1].tool_call_id, 'call_1');
  assert.equal(out1.messages[assistantIdx + 2].role, 'tool');
  assert.equal(out1.messages[assistantIdx + 2].tool_call_id, 'call_2');
  assert.match(out1.messages[assistantIdx + 2].content, /attached after the tool batch/);

  // Trailing media attachment preserves base64 PNG and detail
  const attachment = out1.messages[assistantIdx + 3];
  assert.equal(attachment.role, 'user');
  const liftedImg = attachment.content.find((p) => p.type === 'image_url');
  assert.ok(liftedImg);
  assert.match(liftedImg.image_url.url, /^data:image\/png;base64,/);
  assert.equal(liftedImg.image_url.detail, 'high');

  // Multimodal & cache_control preserved untouched on earlier messages
  assert.deepEqual(out1.messages[0].content[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(out1.messages[1].content[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(out1.messages[1].content[1], body.messages[1].content[1]);
  assert.deepEqual(out1.messages[1].content[2], body.messages[1].content[2]);

  // Negative control: reversing tools order MUST change outbound wire bytes
  const reversed = applyOutboundLikeHandlers({ ...body, tools: [...body.tools].reverse() }, cfg, receipts);
  assert.notEqual(JSON.stringify(reversed), JSON.stringify(out1));
});

test('P1-C: resolveNativeVcpTools and non-stream initial semantic retry preserve stream:false wire parity', async () => {
  const baseBody = {
    model: 'test-model',
    messages: [{ role: 'user', content: 'ping' }],
    tools: [{ type: 'function', function: { name: 'vcptools', strict: false, parameters: { type: 'object', additionalProperties: true } } }],
    tool_choice: 'auto',
  };
  const resolved = resolveNativeVcpTools(baseBody, { hostedNativeFc: 'vcptools-v1' }, false, 'false');
  assert.equal(resolved.owned, true);
  assert.deepEqual(resolved.body.tools, baseBody.tools);

  // Trigger NonStreamHandler semantic retry on an initial body that omits `stream`
  const sentBodies = [];
  const makeJsonResp = (obj) => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    arrayBuffer: async () => Buffer.from(JSON.stringify(obj)),
  });
  const ctx = {
    originalBody: { model: 'test-model', messages: [{ role: 'user', content: 'hello' }] },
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
  const res = {
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    statusCode: 200,
    setHeader() {},
    status(c) { this.statusCode = c; return this; },
    write(_v, cb) { if (cb) cb(); },
    end() { this.writableEnded = true; },
    send() { this.writableEnded = true; },
    json() { this.writableEnded = true; },
  };
  const emptyInitial = makeJsonResp({
    id: 'cmpl-reasoning-only',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: '', reasoning_content: 'thinking without answer' }, finish_reason: 'stop' }],
  });

  await new NonStreamHandler(ctx).handle({}, res, emptyInitial);
  assert.ok(sentBodies.length >= 1, 'semantic retry should have fired on empty initial response');
  assert.equal(sentBodies[0].stream, false, 'non-stream initial retry must explicitly carry stream:false like chatCompletionHandler.js:1726');
  assert.equal(Object.hasOwn(ctx.originalBody, 'stream'), false, 'originalBody must not be mutated');
});
