'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const StreamHandler = require('../modules/handlers/streamHandler');
const ToolCallParser = require('../modules/vcpLoop/toolCallParser');
const { withNativeToolDebug, resolveNativeVcpTools } = require('../modules/nativeToolDebug');

function makeSseResponse(chunks) {
  const payload = chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return { ok: true, status: 200, body: Readable.from([payload]) };
}

function parseSseFrames(writes) {
  return writes
    .join('')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.startsWith('data:') && !l.includes('[DONE]'))
    .map(l => JSON.parse(l.slice(5).trim()));
}

test('StreamHandler emits vcp_reasoning_content on final stop chunk for both single-hop and multi-hop turns, suppresses on empty body, and avoids duplicate on native archery', async () => {
  // 1. Multi-hop hosted native FC turn: Hop 1 tool_calls -> Hop 2 final stop
  {
    const controller = new AbortController();
    const writes = [];
    const baseBody = { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }], requestId: 'req-multi' };
    const fc = resolveNativeVcpTools(withNativeToolDebug(baseBody, 'true'), { hostedNativeFc: 'vcptools-v1' }, false, 'false');

    const hop1Sig = '[Stravia · Thinking · Hop1]\n计划调工具\n[/Stravia][Stravia · Ref · Hop1Ref]';
    const hop2Sig = '[Stravia · Thinking · Hop2Leaf]\n汇总终稿\n[/Stravia][Stravia · Ref · LeafRef13399]';

    const hop1Response = makeSseResponse([
      { choices: [{ index: 0, delta: { reasoning_content: hop1Sig }, finish_reason: null }] },
      {
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_1',
              type: 'function',
              function: { name: 'vcptools', arguments: '{"tool_name":"Demo"}' },
            }],
          },
          finish_reason: 'tool_calls',
        }],
      },
    ]);

    const hop2Response = makeSseResponse([
      { choices: [{ index: 0, delta: { reasoning_content: hop2Sig }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: '<div id="vcp-root">Done</div>' }, finish_reason: 'stop' }] },
    ]);

    const outboundBodies = [];
    const ctx = {
      originalBody: fc.body,
      pluginManager: {
        getPlugin: name => (name === 'Demo' ? { name: 'Demo' } : null),
        messagePreprocessors: new Map(),
      },
      abortController: controller,
      ownsNativeVcpTools: fc.owned,
      explicitlyHostedNativeFc: fc.explicitlyHosted,
      reasoningToContentEnabled: true,
      reasoningToContentModel: 'gemini',
      reasoningTag: 'think',
      ToolCallParser: {
        parse: () => [],
        separate: calls => ({ normal: calls, archery: [] }),
      },
      toolExecutor: {
        executeAll: async calls => calls.map(() => ({
          success: true,
          raw: 'ok',
          recordId: 'tcr-1',
          content: [{ type: 'text', text: 'tool-ok' }],
        })),
      },
      isToolResultError: () => false,
      fetchWithRetry: async (_url, options) => {
        outboundBodies.push(JSON.parse(options.body));
        return hop2Response;
      },
    };

    const res = {
      writableEnded: false,
      destroyed: false,
      write(v, cb) { writes.push(v); cb?.(); },
      end() { this.writableEnded = true; },
    };

    const outcome = await new StreamHandler(ctx).handle({}, res, hop1Response);
    assert.equal(outcome.completed, true);
    assert.equal(res.writableEnded, true);
    assert.equal(outboundBodies.length, 1);

    const frames = parseSseFrames(writes);
    const fcFrame = frames.find(f => f.choices?.[0]?.delta?.vcp_tool_calls_complete === true);
    assert.ok(fcFrame, 'expected vcp_tool_calls_complete frame on Hop 1');
    assert.equal(fcFrame.choices[0].delta.vcp_reasoning_content, hop1Sig);

    const finalStopFrame = frames.find(f => String(f.id || '').startsWith('chatcmpl-VCP-final-stop-'));
    assert.ok(finalStopFrame, 'expected chatcmpl-VCP-final-stop frame on Hop 2');
    assert.equal(finalStopFrame.choices[0].finish_reason, 'stop');
    assert.equal(finalStopFrame.choices[0].delta.vcp_reasoning_content, hop2Sig);
  }

  // 2. Single-hop plain response (no tools) emits vcp_reasoning_content on final-stop
  {
    const controller = new AbortController();
    const writes = [];
    const singleSig = '[Stravia · Thinking · Single]\n直接回复\n[/Stravia][Stravia · Ref · SingleRef]';
    const singleResponse = makeSseResponse([
      { choices: [{ index: 0, delta: { reasoning_content: singleSig }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: '你好' }, finish_reason: 'stop' }] },
    ]);
    const ctx = {
      originalBody: { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }] },
      pluginManager: { messagePreprocessors: new Map() },
      abortController: controller,
      reasoningToContentEnabled: true,
      reasoningToContentModel: 'gemini',
      reasoningTag: 'think',
      ToolCallParser: { parse: () => [], separate: () => ({ normal: [], archery: [] }) },
      isToolResultError: () => false,
    };
    const res = {
      writableEnded: false,
      destroyed: false,
      write(v, cb) { writes.push(v); cb?.(); },
      end() { this.writableEnded = true; },
    };
    const outcome = await new StreamHandler(ctx).handle({}, res, singleResponse);
    assert.equal(outcome.completed, true);
    const frames = parseSseFrames(writes);
    const finalStopFrame = frames.find(f => String(f.id || '').startsWith('chatcmpl-VCP-final-stop-'));
    assert.ok(finalStopFrame);
    assert.equal(finalStopFrame.choices[0].delta.vcp_reasoning_content, singleSig);
  }

  // 3. Empty visible body after recovery exhaustion must NOT attach bogus vcp_reasoning_content on final-stop
  {
    const controller = new AbortController();
    const writes = [];
    const emptyResponse = () => makeSseResponse([
      { choices: [{ index: 0, delta: { reasoning_content: 'only-thought' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop' }] },
    ]);
    const ctx = {
      originalBody: { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }] },
      pluginManager: { messagePreprocessors: new Map() },
      abortController: controller,
      reasoningToContentEnabled: true,
      reasoningToContentModel: 'gemini',
      reasoningTag: 'think',
      ToolCallParser: { parse: () => [], separate: () => ({ normal: [], archery: [] }) },
      isToolResultError: () => false,
      fetchWithRetry: async () => emptyResponse(),
    };
    const res = {
      writableEnded: false,
      destroyed: false,
      write(v, cb) { writes.push(v); cb?.(); },
      end() { this.writableEnded = true; },
    };
    await new StreamHandler(ctx).handle({}, res, emptyResponse());
    const frames = parseSseFrames(writes);
    const finalStopFrame = frames.find(f => String(f.id || '').startsWith('chatcmpl-VCP-final-stop-'));
    assert.ok(finalStopFrame);
    assert.equal(finalStopFrame.choices[0].delta.vcp_reasoning_content, undefined);
  }

  // 4. Final prose followed by pure-text archery call preserves vcp_reasoning_content without extra upstream hop
  {
    const controller = new AbortController();
    const writes = [];
    const executed = [];
    let fetchCount = 0;
    const leafSig = '[Stravia · Thinking · TrailingArchery]\n终态静默落盘\n[/Stravia][Stravia · Ref · ArcheryLeafSig]';
    const diaryBlock = '\n<<<[TOOL_REQUEST]>>>\nmaid:「始」Nova「末」, \ntool_name:「始」DailyNote「末」, \ncommand:「始」create「末」, \nContent:「始」验证终态静默工具保签名「末」, \narchery:「始」no_reply「末」\n<<<[END_TOOL_REQUEST]>>>';
    const resp = makeSseResponse([
      { choices: [{ index: 0, delta: { reasoning_content: leafSig }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: '<div id="vcp-root">正文</div>' + diaryBlock }, finish_reason: 'stop' }] },
    ]);
    const ctx = {
      originalBody: { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }] },
      pluginManager: { getPlugin: name => (name === 'DailyNote' ? { name: 'DailyNote' } : null), messagePreprocessors: new Map() },
      abortController: controller,
      ownsNativeVcpTools: true,
      explicitlyHostedNativeFc: true,
      reasoningToContentEnabled: true,
      reasoningToContentModel: 'gemini',
      reasoningTag: 'think',
      ToolCallParser,
      toolExecutor: {
        execute: async call => {
          executed.push(call.name);
          return { success: true, raw: 'ok', content: [{ type: 'text', text: 'saved' }] };
        },
        executeAll: async () => [],
      },
      isToolResultError: () => false,
      fetchWithRetry: async () => {
        fetchCount += 1;
        throw new Error('must not trigger extra upstream hop');
      },
    };
    const res = {
      writableEnded: false,
      destroyed: false,
      write(v, cb) { writes.push(v); cb?.(); },
      end() { this.writableEnded = true; },
    };
    const outcome = await new StreamHandler(ctx).handle({}, res, resp);
    assert.equal(outcome.completed, true);
    assert.deepEqual(executed, ['DailyNote']);
    assert.equal(fetchCount, 0);
    const frames = parseSseFrames(writes);
    const finalStopFrame = frames.find(f => String(f.id || '').startsWith('chatcmpl-VCP-final-stop-'));
    assert.ok(finalStopFrame);
    assert.equal(finalStopFrame.choices[0].delta.vcp_reasoning_content, leafSig);
  }

  // 5. Native FC pure archery with visible prose keeps reasoning on vcp_tool_calls_complete, emits silent vcp_tool_results, and does NOT duplicate reasoning on final-stop
  {
    const controller = new AbortController();
    const writes = [];
    const baseBody = { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }], requestId: 'req-native-archery' };
    const fc = resolveNativeVcpTools(withNativeToolDebug(baseBody, 'true'), { hostedNativeFc: 'vcptools-v1' }, false, 'false');
    const nativeSig = '[Stravia · Thinking · NativeArchery]\n原生静默日记\n[/Stravia][Stravia · Ref · NativeArcheryRef]';
    const resp = makeSseResponse([
      { choices: [{ index: 0, delta: { reasoning_content: nativeSig }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: '正文已交付。' }, finish_reason: null }] },
      {
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_silent_1',
              type: 'function',
              function: { name: 'vcptools', arguments: '{"tool_name":"DailyNote","archery":"no_reply","Content":"记一笔"}' },
            }],
          },
          finish_reason: 'tool_calls',
        }],
      },
    ]);
    const ctx = {
      originalBody: fc.body,
      pluginManager: { getPlugin: name => (name === 'DailyNote' ? { name: 'DailyNote' } : null), messagePreprocessors: new Map() },
      abortController: controller,
      ownsNativeVcpTools: fc.owned,
      explicitlyHostedNativeFc: fc.explicitlyHosted,
      reasoningToContentEnabled: true,
      reasoningToContentModel: 'gemini',
      reasoningTag: 'think',
      ToolCallParser,
      toolExecutor: {
        execute: async () => ({ success: true, raw: 'ok', content: [{ type: 'text', text: 'diary saved' }] }),
        executeAll: async () => [],
      },
      isToolResultError: () => false,
    };
    const res = {
      writableEnded: false,
      destroyed: false,
      write(v, cb) { writes.push(v); cb?.(); },
      end() { this.writableEnded = true; },
    };
    const outcome = await new StreamHandler(ctx).handle({}, res, resp);
    assert.equal(outcome.completed, true);
    const frames = parseSseFrames(writes);
    const fcFrame = frames.find(f => f.choices?.[0]?.delta?.vcp_tool_calls_complete === true);
    assert.ok(fcFrame);
    assert.equal(fcFrame.choices[0].delta.vcp_reasoning_content, nativeSig);
    const resultsFrame = frames.find(f => Array.isArray(f.choices?.[0]?.delta?.vcp_tool_results));
    assert.ok(resultsFrame, 'expected silent native vcp_tool_results sealing frame');
    const finalStopFrame = frames.find(f => String(f.id || '').startsWith('chatcmpl-VCP-final-stop-'));
    assert.ok(finalStopFrame);
    assert.equal(finalStopFrame.choices[0].delta.vcp_reasoning_content, undefined);
  }
});
