'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const messageProcessor = require('../modules/messageProcessor');

test('阶段1: SuperDetector 跳过已提交的 assistant/tool 消息，同时保留 system/user 确定性替换', () => {
  const superDetectors = [
    { detector: '……', output: '…' },
    { detector: '啊啊啊啊啊', output: '啊啊啊' },
  ];
  const detectors = [
    { detector: 'ONE_TOOL', output: 'ANY_TOOL' },
  ];

  const input = [
    { role: 'system', content: 'Rule: ONE_TOOL……' },
    { role: 'user', content: '啊啊啊啊啊……你好' },
    {
      role: 'assistant',
      content: '<p>……喂，别缩回去呀！</p>',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'vcptools', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: '原文……保留啊啊啊啊啊' },
    { role: 'function', name: 'legacy_fn', content: '旧函数……保留啊啊啊啊啊' },
    {
      role: 'assistant',
      content: [{ type: 'text', text: '多模态数组里的……也不能改' }],
    },
  ];

  const out = messageProcessor.applyDetectorsToMessages(input, { detectors, superDetectors });
  assert.equal(out[0].content, 'Rule: ANY_TOOL…');
  assert.equal(out[1].content, '啊啊啊…你好');
  assert.equal(out[2].content, '<p>……喂，别缩回去呀！</p>', 'assistant 字符串正文不得被 SuperDetector 改写');
  assert.equal(out[3].content, '原文……保留啊啊啊啊啊', 'tool 输出不得被 SuperDetector 改写');
  assert.equal(out[4].content, '旧函数……保留啊啊啊啊啊', 'function 输出不得被 SuperDetector 改写');
  assert.equal(out[5].content[0].text, '多模态数组里的……也不能改', 'assistant 多模态 text part 不得被改写');

  // 显式关闭保护时仍可回退旧行为
  const legacyOut = messageProcessor.applyDetectorsToMessages(input, {
    detectors,
    superDetectors,
    preserveCommittedRoles: false,
  });
  assert.equal(legacyOut[2].content, '<p>…喂，别缩回去呀！</p>');
  assert.equal(legacyOut[3].content, '原文…保留啊啊啊');
});

const { Readable } = require('node:stream');
const StreamHandler = require('../modules/handlers/streamHandler');

function createSseStream(chunks) {
  return {
    ok: true,
    status: 200,
    body: Readable.from(chunks.map((c) => Buffer.from(c))),
  };
}

function parseSseDataPayloads(rawChunks) {
  const payloads = [];
  for (const raw of rawChunks) {
    for (const line of String(raw).split(/\r?\n/)) {
      if (!line.startsWith('data: ')) continue;
      const body = line.slice(6).trim();
      if (!body || body === '[DONE]') continue;
      try {
        payloads.push(JSON.parse(body));
      } catch {
        // ignore non-JSON SSE payloads
      }
    }
  }
  return payloads;
}

test('阶段2: 原生 FC normalCalls 回执在 tool_loop 消息后处理之后推送含最新正文，且不写多余 \\n 分隔帧', async () => {
  const backendCompaction = require('../modules/backendCompaction/index.js');
  const origResolveControl = backendCompaction.resolveRequestCompactionControl;
  const origCompactInToolLoop = backendCompaction.compactInToolLoop;

  const events = [];
  const writes = [];
  let secondHopBody = null;
  const reminderText = '\n\n<system-reminder>\n[ToolLoop] 工具后纪律提醒\n</system-reminder>';

  backendCompaction.resolveRequestCompactionControl = () => ({ disabled: false });
  backendCompaction.compactInToolLoop = async ({ messages }) => {
    events.push('tool_loop_post_transform');
    return {
      changed: true,
      messages: messages.map((m) => (
        m && m.role === 'tool' && m.tool_call_id === 'call_stage2_normal'
          ? { ...m, content: `${m.content}${reminderText}` }
          : m
      )),
    };
  };

  try {
    const nativeBatch = [{
      index: 0,
      id: 'call_stage2_normal',
      type: 'function',
      function: { name: 'vcptools', arguments: JSON.stringify({ tool_name: 'DemoTool', command: 'ping' }) },
    }];

    const firstUpstream = createSseStream([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '开始执行工具' }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: nativeBatch }, finish_reason: 'tool_calls' }] })}\n\n`,
      'data: [DONE]\n\n',
    ]);

    const handler = new StreamHandler({
      originalBody: { model: 'test-model', messages: [{ role: 'user', content: 'run' }] },
      requestPreprocessorConfig: {},
      abortController: new AbortController(),
      ownsNativeVcpTools: true,
      explicitlyHostedNativeFc: true,
      maxVCPLoopStream: 3,
      ToolCallParser: {
        parse: () => [],
        separate: (calls) => ({ normal: calls, archery: [] }),
      },
      toolExecutor: {
        executeAll: async () => [{
          success: true,
          raw: 'ok-body',
          recordId: 'tcr-s2-1',
          content: [{ type: 'text', text: 'ok-body' }],
        }],
      },
      isToolResultError: () => false,
      fetchWithRetry: async (_url, options) => {
        events.push('next_upstream_fetch');
        secondHopBody = JSON.parse(options.body);
        return createSseStream([
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '工具已完成' }, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ]);
      },
    });

    const res = {
      writableEnded: false,
      destroyed: false,
      write(chunk, cb) {
        writes.push(chunk);
        if (String(chunk).includes('"vcp_tool_results"')) {
          events.push('emit_vcp_tool_results');
        }
        if (cb) cb();
        return true;
      },
      end() { this.writableEnded = true; },
    };

    const outcome = await handler.handle({}, res, firstUpstream);
    assert.equal(outcome.completed, true);
    assert.deepEqual(events, ['tool_loop_post_transform', 'emit_vcp_tool_results', 'next_upstream_fetch'],
      'vcp_tool_results 必须在 tool_loop 消息后处理之后、下一轮上游请求之前推送');

    const payloads = parseSseDataPayloads(writes);
    const toolResultFrames = payloads.filter((p) => Array.isArray(p?.choices?.[0]?.delta?.vcp_tool_results));
    assert.equal(toolResultFrames.length, 1);
    const emitted = toolResultFrames[0].choices[0].delta.vcp_tool_results[0];
    assert.equal(emitted.tool_call_id, 'call_stage2_normal');
    assert.ok(String(emitted.content).includes('<system-reminder>'), '客户端收到的工具回执必须携带后处理注入的 reminder');

    const upstreamToolMsg = secondHopBody.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_stage2_normal');
    assert.ok(upstreamToolMsg);
    assert.equal(emitted.content, upstreamToolMsg.content, '客户端回执与发给上游的 tool 正文必须 100% 字节全等');

    const separatorFrames = payloads.filter((p) => String(p?.id || '').startsWith('chatcmpl-VCP-separator-'));
    assert.equal(separatorFrames.length, 0, '工具批后不得再推送多余的 chatcmpl-VCP-separator 帧');
    const standaloneNewlines = payloads.filter((p) => p?.choices?.[0]?.delta?.content === '\n');
    assert.equal(standaloneNewlines.length, 0, '工具批后不得出现孤立 \\n 文本帧');
  } finally {
    backendCompaction.resolveRequestCompactionControl = origResolveControl;
    backendCompaction.compactInToolLoop = origCompactInToolLoop;
  }
});

test('阶段2: 原生 FC 纯 Archery 失败回执同样后置至 tool_loop 消息后处理之后推送且无多余 \\n 分隔帧', async () => {
  const backendCompaction = require('../modules/backendCompaction/index.js');
  const origResolveControl = backendCompaction.resolveRequestCompactionControl;
  const origCompactInToolLoop = backendCompaction.compactInToolLoop;

  const events = [];
  const writes = [];
  let secondHopBody = null;
  const reminderText = '\n\n<system-reminder>\n[ToolLoop] Archery 纠偏提醒\n</system-reminder>';

  backendCompaction.resolveRequestCompactionControl = () => ({ disabled: false });
  backendCompaction.compactInToolLoop = async ({ messages }) => {
    events.push('tool_loop_post_transform');
    return {
      changed: true,
      messages: messages.map((m) => (
        m && m.role === 'tool' && m.tool_call_id === 'call_stage2_archery'
          ? { ...m, content: `${m.content}${reminderText}` }
          : m
      )),
    };
  };

  try {
    const nativeBatch = [{
      index: 0,
      id: 'call_stage2_archery',
      type: 'function',
      function: { name: 'vcptools', arguments: JSON.stringify({ tool_name: 'AsyncTool', archery: 'no_reply' }) },
    }];

    const firstUpstream = createSseStream([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: nativeBatch }, finish_reason: 'tool_calls' }] })}\n\n`,
      'data: [DONE]\n\n',
    ]);

    const handler = new StreamHandler({
      originalBody: { model: 'test-model', messages: [{ role: 'user', content: 'run async' }] },
      requestPreprocessorConfig: {},
      abortController: new AbortController(),
      ownsNativeVcpTools: true,
      explicitlyHostedNativeFc: true,
      maxVCPLoopStream: 3,
      ToolCallParser: {
        parse: () => [],
        separate: (calls) => ({ normal: [], archery: calls }),
      },
      toolExecutor: {
        execute: async () => ({
          success: false,
          raw: 'boom',
          error: 'boom',
          recordId: 'tcr-s2-arch',
          content: [{ type: 'text', text: 'boom' }],
        }),
      },
      isToolResultError: () => true,
      fetchWithRetry: async (_url, options) => {
        events.push('next_upstream_fetch');
        secondHopBody = JSON.parse(options.body);
        return createSseStream([
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '已处理异步报错' }, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ]);
      },
    });

    const res = {
      writableEnded: false,
      destroyed: false,
      write(chunk, cb) {
        writes.push(chunk);
        if (String(chunk).includes('"vcp_tool_results"')) {
          events.push('emit_vcp_tool_results');
        }
        if (cb) cb();
        return true;
      },
      end() { this.writableEnded = true; },
    };

    const outcome = await handler.handle({}, res, firstUpstream);
    assert.equal(outcome.completed, true);
    assert.deepEqual(events, ['tool_loop_post_transform', 'emit_vcp_tool_results', 'next_upstream_fetch']);

    const payloads = parseSseDataPayloads(writes);
    const toolResultFrames = payloads.filter((p) => Array.isArray(p?.choices?.[0]?.delta?.vcp_tool_results));
    assert.equal(toolResultFrames.length, 1);
    const emitted = toolResultFrames[0].choices[0].delta.vcp_tool_results[0];
    assert.equal(emitted.tool_call_id, 'call_stage2_archery');
    assert.ok(String(emitted.content).includes('<system-reminder>'));

    const upstreamToolMsg = secondHopBody.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_stage2_archery');
    assert.ok(upstreamToolMsg);
    assert.equal(emitted.content, upstreamToolMsg.content);

    const separatorFrames = payloads.filter((p) => String(p?.id || '').startsWith('chatcmpl-VCP-separator-'));
    assert.equal(separatorFrames.length, 0);
  } finally {
    backendCompaction.resolveRequestCompactionControl = origResolveControl;
    backendCompaction.compactInToolLoop = origCompactInToolLoop;
  }
});

// =============================================================================
// 阶段 3：surfaceProjection 图文轮 [本轮截图存档] 尾置恢复 + 空检索回声清理 + epoch_delta_replay 结构块去重
// =============================================================================

const cce = require('../modules/contextContinuity');
const {
  deterministicContentDigest,
  extractRagEntries,
} = cce;
const {
  stripTrailingScreenshotArchiveFromContent,
  stripEmptyRetrievalEchoesFromTrayText,
  splitTrayStructuralBlocks,
  dedupeEpochTrayStructuralBlocks,
} = require('../modules/contextContinuity/surfaceProjection');

function makeDigestForMessage(msg) {
  const role = String(msg?.role || '');
  const text = typeof msg?.content === 'string'
    ? msg.content
    : (Array.isArray(msg?.content)
      ? msg.content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n')
      : '');
  return deterministicContentDigest(`${role}|${text}||`);
}

function makeHardeningAnchor(messageId, role, content) {
  return {
    messageId,
    role,
    contentHash: makeDigestForMessage({ role, content }),
  };
}

function makeHardeningNotice(minsText) {
  return [
    '[系统通知]',
    '——VCP系统广播通知栏——',
    `4.距离上次对话已过去 ${minsText}`,
    '——以上系统提示由VCP系统广播发出(而非用户)，以下为用户内容——',
    '[系统通知结束]',
  ].join('\n');
}

function makeHardeningRagBlock(dbName, entries, { standardEmpty = false } = {}) {
  const meta = JSON.stringify({ dbName, virtualIndex: false });
  if (standardEmpty) {
    return [
      `<!-- VCP_RAG_BLOCK_START ${meta} -->[检索引擎: RiverMemo V5；双曲 Chunk 召回与双曲 Tag 观测，原生 RiverMemo 读出。]\\n`,
      `[--- 从"${dbName}"中检索到的相关记忆片段 ---]`,
      '没有找到直接相关的记忆片段。',
      '[--- 记忆片段结束 ---]',
      '<!-- VCP_RAG_BLOCK_END -->',
    ].join('\n');
  }
  const body = entries.map((e) => `* [2026-12-21] - 溟月\n${e.text}\n    [路径: ${e.path}]`).join('\n');
  return [
    `<!-- VCP_RAG_BLOCK_START ${meta} -->`,
    `[--- 从"${dbName}"中检索到的相关记忆片段 ---]`,
    body,
    '[--- 记忆片段结束 ---]',
    '<!-- VCP_RAG_BLOCK_END -->',
  ].join('\n');
}

function createHardeningEpochEngine(ragMode = 'epoch_delta_replay') {
  return cce.createEngine({
    config: {
      schemaVersion: 1,
      mode: 'observe',
      features: { sessionSurface: true, producerAdapters: true },
      sessionSurface: {
        allowInMemoryPayload: true,
        ragMode,
        stripEmptyRagHeaders: true,
      },
    },
  });
}

test('阶段3-1: 图文轮兼容剥离 [本轮截图存档] 恢复 [系统通知] 尾置，且用户手打同名文本经哈希双盲核验绝不误剥', () => {
  const engine = createHardeningEpochEngine('epoch_delta_replay');
  const sysMsg = { role: 'system', content: '你是溟月。' };
  const imgPart = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } };
  const archiveLine = '[本轮截图存档] file:///D:/VCPData/VCPToolBox/image/screenshots/2026-12-21/shot_01.png';

  // Case A: [text, image_url] + 前导 [系统通知] + 末尾独立 push 的 [本轮截图存档] text part
  const u1Pure = [{ type: 'text', text: '看看这张报错截图' }, imgPart];
  const u1Decorated = {
    role: 'user',
    content: [
      { type: 'text', text: `${makeHardeningNotice('12分钟')}\n\n看看这张报错截图` },
      imgPart,
      { type: 'text', text: archiveLine },
    ],
  };
  const anchorsA = [
    makeHardeningAnchor('sys_0', 'system', sysMsg.content),
    makeHardeningAnchor('u_img_1', 'user', u1Pure),
  ];
  const resA = engine.projectSessionSurfaceRag({
    messages: [sysMsg, u1Decorated, { role: 'user', content: '[系统提示:]\n当前时间：15:20:00' }],
    anchors: anchorsA,
    sessionScope: 's_img_a',
    trackScope: 't_img_a',
  });
  assert.equal(resA.applied, true);
  assert.equal(resA.stats.extractedNoticesCount, 1);
  assert.deepStrictEqual(resA.messages[1].content, u1Pure, 'U_n 必须 100% 恢复为纯净客户端图文内容');
  assert.ok(resA.messages[2].content.includes('[系统通知]'), '叶子中须完整保留剥离的 [系统通知]');
  assert.ok(resA.messages[2].content.includes(archiveLine), '叶子中须完整保留 [本轮截图存档] 路径供 AI 写日记引用');

  // Case B: [image_url, text] 同一末尾 text part 同时被注入前导 [系统通知] 与尾部 \n[本轮截图存档]
  const u2Pure = [imgPart, { type: 'text', text: '帮我分析这张图' }];
  const u2Decorated = {
    role: 'user',
    content: [
      imgPart,
      { type: 'text', text: `${makeHardeningNotice('3分钟')}\n\n帮我分析这张图\n${archiveLine}` },
    ],
  };
  const anchorsB = [
    makeHardeningAnchor('sys_0', 'system', sysMsg.content),
    makeHardeningAnchor('u_img_2', 'user', u2Pure),
  ];
  const resB = engine.projectSessionSurfaceRag({
    messages: [sysMsg, u2Decorated, { role: 'user', content: '[系统提示:]\n当前时间：15:23:00' }],
    anchors: anchorsB,
    sessionScope: 's_img_b',
    trackScope: 't_img_b',
  });
  assert.equal(resB.applied, true);
  assert.equal(resB.stats.extractedNoticesCount, 1);
  assert.deepStrictEqual(resB.messages[1].content, u2Pure);
  assert.ok(resB.messages[2].content.includes('[系统通知]'));
  assert.ok(resB.messages[2].content.includes(archiveLine));

  // Case C: 无 [系统通知]、仅注入 [本轮截图存档] 的图文轮同样安全剥离尾置
  const u3Decorated = {
    role: 'user',
    content: [{ type: 'text', text: '无通知纯截图' }, imgPart, { type: 'text', text: archiveLine }],
  };
  const u3Pure = [{ type: 'text', text: '无通知纯截图' }, imgPart];
  const resC = engine.projectSessionSurfaceRag({
    messages: [sysMsg, u3Decorated],
    anchors: [makeHardeningAnchor('sys_0', 'system', sysMsg.content), makeHardeningAnchor('u_img_3', 'user', u3Pure)],
    sessionScope: 's_img_c',
    trackScope: 't_img_c',
  });
  assert.equal(resC.applied, true);
  assert.equal(resC.stats.extractedNoticesCount, 1);
  assert.deepStrictEqual(resC.messages[1].content, u3Pure);
  assert.ok(resC.messages[2].content.includes(archiveLine));

  // Case D: 用户在原文中自己手打 [本轮截图存档]（客户端锚点哈希本身含该行）→ 绝不误剥
  const userTypedContent = `我手打的参考路径\n${archiveLine}`;
  const resD = engine.projectSessionSurfaceRag({
    messages: [sysMsg, { role: 'user', content: userTypedContent }, { role: 'user', content: '[系统提示:]\n当前时间：15:25:00' }],
    anchors: [makeHardeningAnchor('sys_0', 'system', sysMsg.content), makeHardeningAnchor('u_typed', 'user', userTypedContent)],
    sessionScope: 's_img_d',
    trackScope: 't_img_d',
  });
  assert.equal(resD.applied, true);
  assert.equal(resD.stats.extractedNoticesCount, 0);
  assert.equal(resD.messages[1].content, userTypedContent, '用户手打文本哈希已命中，绝不得误剥');

  // 单函数边界确认
  assert.equal(stripTrailingScreenshotArchiveFromContent('纯正文无存档'), null);
});

test('阶段3-2: 彻底清理 RAG 块内空检索回声与托盘独立 TDB/AIMemo 空回声，正常条目截断尾标且用户正文/错误块保真', () => {
  // 1) extractRagEntries 识别标准空检索回声并截断 [--- 记忆片段结束 ---]
  const emptyStdBody = '[检索引擎: RiverMemo V5]\\n\n[--- 从"溟月的开发"中检索到的相关记忆片段 ---]\n没有找到直接相关的记忆片段。\n[--- 记忆片段结束 ---]\n';
  assert.deepStrictEqual(extractRagEntries(emptyStdBody), []);

  const validStdBody = '\n[--- 从"溟月的开发"中检索到的相关记忆片段 ---]\n* [2026-12-21] - 溟月\n核心真值记忆\n    [路径: file:///dev/ok.txt]\n[--- 记忆片段结束 ---]\n';
  const parsedValid = extractRagEntries(validStdBody);
  assert.equal(parsedValid.length, 1);
  assert.ok(!parsedValid[0].text.includes('[--- 记忆片段结束 ---]'), '有效条目不得把结束分隔行吞进正文');

  // 2) 宿主托盘同时包含空 VCP_RAG_BLOCK + 独立 TDB 空块 + AIMemo 空行 + 正常时钟
  const engine = createHardeningEpochEngine('tail_ephemeral');
  const sysMsg = { role: 'system', content: '你是溟月。' };
  const userLiteral = { role: 'user', content: '帮我查一下：没有找到直接相关的记忆片段。 这句话在哪定义的' };
  const trayWithEchoes = {
    role: 'user',
    content: [
      '[系统提示:]',
      `溟月的日记本和[溟月的开发]日记本:${makeHardeningRagBlock('溟月的开发', [], { standardEmpty: true })}`,
      '这是[TDB知识库]:',
      '[--- TDB 冷知识库检索 (全库) ---]',
      '没有找到直接相关的知识片段。',
      '[--- 知识库检索结束 ---]',
      '这是我获取的所有相关知识/记忆[[未找到相关记忆]]',
      '————————以上是过往记忆区————————',
      '当前时间：2026-12-21 15:30:00',
    ].join('\n'),
  };
  const anchors = [
    makeHardeningAnchor('sys_0', 'system', sysMsg.content),
    makeHardeningAnchor('u_echo_1', 'user', userLiteral.content),
  ];
  const res = engine.projectSessionSurfaceRag({
    messages: [sysMsg, userLiteral, trayWithEchoes],
    anchors,
    sessionScope: 's_echo',
    trackScope: 't_echo',
  });
  assert.equal(res.applied, true);
  assert.equal(res.stats.deliveredNewCount, 0, '空检索回声绝不得作为有效 RAG 条目交付');
  assert.ok(res.stats.strippedEmptyRetrievalEchoes >= 2, '应统计清理的独立 TDB 与 AIMemo 空检索回声');
  assert.equal(res.messages[1].content, userLiteral.content, '普通用户正文中的字面量绝不得被误删');
  const leafText = res.messages[2].content;
  assert.ok(!leafText.includes('没有找到直接相关的记忆片段'), 'RAG 块内空回声必须彻底消失');
  assert.ok(!leafText.includes('没有找到直接相关的知识片段'), '独立 TDB 空回声必须彻底消失');
  assert.ok(!leafText.includes('[[未找到相关记忆]]'), 'AIMemo 空回声必须彻底消失');
  assert.ok(!leafText.includes('VCP_CCE_RAG_SLOT'), '0 条有效记忆时不得输出空 RAG 槽位');
  assert.ok(leafText.includes('当前时间：2026-12-21 15:30:00'), '正常动态时钟必须完整保留');

  // 3) 仅含独立空回声（无任何 VCP_RAG_BLOCK）的纯托盘在剥完后完全清空，不留空壳 [系统提示:]
  const pureEchoTray = '[系统提示:]\n[--- TDB 冷知识库检索 (全库) ---]\n没有找到直接相关的知识片段。\n[--- 知识库检索结束 ---]';
  assert.equal(stripEmptyRetrievalEchoesFromTrayText(pureEchoTray), '');
});

test('阶段3-3: epoch_delta_replay 兜底非 RAG 托盘结构块跨轮去重 + 变更重发 + A→B→A 状态回退保真 + Epoch 重置恢复', () => {
  const engine = createHardeningEpochEngine('epoch_delta_replay');
  const fragStore = engine.getFragmentStore();
  const sessionScope = 's_epoch_struct';
  const trackScope = 't_epoch_struct';

  const commitTurn = (turnRef, baseRevision, anchors, candidateEntries) => {
    const prep = fragStore.prepareCandidate({
      sessionScope,
      trackScope,
      turnRef,
      baseRevision,
      generation: 1,
      anchors,
      entries: candidateEntries,
    });
    const ack = fragStore.acknowledgeCommit({
      sessionScope,
      trackScope,
      commitAck: { candidateRef: prep.candidateRef, committedRevision: baseRevision + 1 },
      responseAccepted: true,
    });
    assert.equal(ack.committed, true);
    return baseRevision + 1;
  };

  const forumBlock = [
    '———VCP论坛模块———',
    '这里是VCP论坛的说明模块',
    'command:「始」ListAllPosts「末」',
    '分享每天的新鲜事物，大家一起来共建VCP论坛吧！',
    '——————',
  ].join('\n');
  const forumHintLine = '告知所有帖子都在 ../../dailynote/VCP论坛/ 文件夹下';
  const makeActivePosts = (ver) => [
    '————[最近活跃的5个帖子]————',
    `[猫猫涂鸦墙][帖子版本_${ver}][Nova].md`,
    '[VCP技术板块][固定热帖][Nova].md //论坛帖子列表刷新周期为5分钟',
  ].join('\n');
  const jevBlock = [
    '# JEV 语义工具入口（实验）',
    '',
    '当需要联网搜索、打开网页或图片生成时，使用 JEV 入口。',
    '',
    '规则：',
    '- 每块执行一个动作。',
    '',
    '*(提示：当前上下文中还隐藏收纳了另外 30 个工具模块分组。)*',
  ].join('\n');

  const buildTray = ({ metaOp, clock, postsVer, ragEntries }) => ({
    role: 'user',
    content: [
      '[系统提示:]',
      '————VCP元思维模块————',
      `$$势陷[${metaOp}]$$`,
      '————VCP元思考加载结束—————',
      '',
      `当前地址是信阳,当前天气是【天气信息】多云 8℃，当前时间：${clock}。`,
      '系统信息是Windows_11', // 注意：刻意与论坛模块用单换行紧邻，复现真实生产托盘格式！
      forumBlock,
      '',
      forumHintLine,
      '',
      makeActivePosts(postsVer),
      '',
      jevBlock,
      ragEntries.length > 0 ? makeHardeningRagBlock('溟月的开发', ragEntries) : '',
    ].filter(Boolean).join('\n'),
  });

  // 确认单换行紧邻的「天气时钟 + VCP论坛模块」能被切分器精准断开
  const parsedSample = splitTrayStructuralBlocks(buildTray({
    metaOp: 'op1', clock: '15:01:00', postsVer: 'A', ragEntries: [],
  }).content.replace('[系统提示:]\n', ''));
  assert.ok(parsedSample.some((b) => b.key === 'fence:vcp_forum'));
  assert.ok(parsedSample.some((b) => b.key === 'headed:最近活跃的5个帖子'));
  assert.ok(parsedSample.some((b) => b.key === 'md_h1:JEV 语义工具入口（实验）'));

  const sysMsg = { role: 'system', content: '你是溟月。' };

  // --- Turn 1：全量交付 ---
  const u1Raw = '第一轮开工';
  const u1 = { role: 'user', content: `${makeHardeningNotice('10分钟')}\n\n${u1Raw}` };
  const anchors1 = [
    makeHardeningAnchor('sys_0', 'system', sysMsg.content),
    makeHardeningAnchor('u_1', 'user', u1Raw),
  ];
  const p1 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, u1, buildTray({ metaOp: 'op1', clock: '15:01:00', postsVer: 'A', ragEntries: [{ path: 'file:///d/1.txt', text: '记忆1' }] })],
    anchors: anchors1,
    sessionScope,
    trackScope,
  });
  assert.equal(p1.applied, true);
  assert.equal(p1.stats.dedupedTrayStructuralBlocks, 0);
  assert.ok(p1.messages[2].content.includes('———VCP论坛模块———'));
  assert.ok(p1.messages[2].content.includes('# JEV 语义工具入口（实验）'));
  assert.ok(p1.messages[2].content.includes('帖子版本_A'));
  const rev1 = commitTurn('a_1', 0, anchors1, p1.candidateEntries);

  // --- Turn 2：论坛/帖子提示/活跃5帖(A)/JEV 全未变，仅通知/元思维/时钟变化 → 4 个静态结构块全部去重，且前缀 100% 冻结 ---
  const a1 = { role: 'assistant', content: '第一轮收到' };
  const u2Raw = '第二轮继续';
  const u2 = { role: 'user', content: `${makeHardeningNotice('1分钟')}\n\n${u2Raw}` };
  const anchors2 = [
    ...anchors1,
    makeHardeningAnchor('a_1', 'assistant', a1.content),
    makeHardeningAnchor('u_2', 'user', u2Raw),
  ];
  const p2 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, { role: 'user', content: u1Raw }, a1, u2, buildTray({ metaOp: 'op2', clock: '15:02:00', postsVer: 'A', ragEntries: [] })],
    anchors: anchors2,
    sessionScope,
    trackScope,
  });
  assert.equal(p2.applied, true);
  assert.deepStrictEqual(p2.messages.slice(0, 3), p1.messages.slice(0, 3), 'Turn 1 冻结叶与前缀必须 100% 字节一致');
  assert.ok(p2.stats.dedupedTrayStructuralBlocks >= 4, `应去重 4 个静态结构块，实际=${p2.stats.dedupedTrayStructuralBlocks}`);
  const leaf2 = p2.messages[5].content;
  assert.ok(leaf2.includes('1分钟') && leaf2.includes('op2') && leaf2.includes('15:02:00'), '动态变化块必须完整保留');
  assert.ok(!leaf2.includes('———VCP论坛模块———'), '未变更的 VCP论坛模块不得在 Leaf_2 重复');
  assert.ok(!leaf2.includes(forumHintLine), '未变更的论坛路径提示行不得在 Leaf_2 重复');
  assert.ok(!leaf2.includes('帖子版本_A'), '未变更的活跃帖子列表不得在 Leaf_2 重复');
  assert.ok(!leaf2.includes('# JEV 语义工具入口（实验）'), '未变更的 JEV 入口说明不得在 Leaf_2 重复');
  const rev2 = commitTurn('a_2', rev1, anchors2, p2.candidateEntries);

  // --- Turn 3：活跃帖子列表刷新为 B → 仅重新交付 B，其余静态块继续去重 ---
  const a2 = { role: 'assistant', content: '第二轮收到' };
  const u3Raw = '第三轮看新帖';
  const anchors3 = [
    ...anchors2,
    makeHardeningAnchor('a_2', 'assistant', a2.content),
    makeHardeningAnchor('u_3', 'user', u3Raw),
  ];
  const p3 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, { role: 'user', content: u1Raw }, a1, { role: 'user', content: u2Raw }, a2, { role: 'user', content: u3Raw }, buildTray({ metaOp: 'op3', clock: '15:08:00', postsVer: 'B', ragEntries: [] })],
    anchors: anchors3,
    sessionScope,
    trackScope,
  });
  assert.deepStrictEqual(p3.messages.slice(0, 6), p2.messages.slice(0, 6), 'Turn 2 → Turn 3 前缀 100% 字节一致');
  const leaf3 = p3.messages[8].content;
  assert.ok(leaf3.includes('帖子版本_B'), '刷新后的活跃帖子版本 B 必须重新交付');
  assert.ok(!leaf3.includes('———VCP论坛模块———') && !leaf3.includes('# JEV 语义工具入口（实验）'));
  const rev3 = commitTurn('a_3', rev2, anchors3, p3.candidateEntries);

  // --- Turn 4：A → B → A 状态回退，必须重新交付 A（绝不被 Turn 1 旧记录误吃） ---
  const a3 = { role: 'assistant', content: '第三轮收到' };
  const u4Raw = '第四轮回退验证';
  const anchors4 = [
    ...anchors3,
    makeHardeningAnchor('a_3', 'assistant', a3.content),
    makeHardeningAnchor('u_4', 'user', u4Raw),
  ];
  const p4 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, { role: 'user', content: u1Raw }, a1, { role: 'user', content: u2Raw }, a2, { role: 'user', content: u3Raw }, a3, { role: 'user', content: u4Raw }, buildTray({ metaOp: 'op4', clock: '15:14:00', postsVer: 'A', ragEntries: [] })],
    anchors: anchors4,
    sessionScope,
    trackScope,
  });
  assert.deepStrictEqual(p4.messages.slice(0, 9), p3.messages.slice(0, 9));
  assert.ok(p4.messages[11].content.includes('帖子版本_A'), 'A→B→A 回退时必须重新交付版本 A');
  commitTurn('a_4', rev3, anchors4, p4.candidateEntries);

  // --- Epoch 重置后全部结构块恢复全量交付 ---
  fragStore.revoke({ sessionScope, trackScope, reason: 'context_checkpoint', addForgetRule: false });
  const pReset = engine.projectSessionSurfaceRag({
    messages: [sysMsg, { role: 'user', content: u1Raw }, a1, { role: 'user', content: u2Raw }, a2, { role: 'user', content: u3Raw }, a3, { role: 'user', content: u4Raw }, buildTray({ metaOp: 'op4', clock: '15:14:00', postsVer: 'A', ragEntries: [] })],
    anchors: anchors4,
    sessionScope,
    trackScope,
  });
  assert.equal(pReset.stats.dedupedTrayStructuralBlocks, 0);
  const resetLeaf = pReset.messages[pReset.messages.length - 1].content;
  assert.ok(resetLeaf.includes('———VCP论坛模块———') && resetLeaf.includes('# JEV 语义工具入口（实验）') && resetLeaf.includes('帖子版本_A'));
});

test('阶段3-4: epoch_delta_replay 当本轮托盘非 RAG 结构块全部重复且无新 ΔRAG 时不生成空壳 [系统提示:] 叶子', () => {
  const engine = createHardeningEpochEngine('epoch_delta_replay');
  const fragStore = engine.getFragmentStore();
  const s = 's_all_dup';
  const t = 't_all_dup';
  const sysMsg = { role: 'system', content: '你是溟月。' };
  const staticTray = {
    role: 'user',
    content: '[系统提示:]\n———VCP论坛模块———\n静态论坛说明正文内容\n——————',
  };
  const a1Anchors = [makeHardeningAnchor('sys_0', 'system', sysMsg.content), makeHardeningAnchor('u_1', 'user', 'hi')];
  const p1 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, { role: 'user', content: 'hi' }, staticTray],
    anchors: a1Anchors,
    sessionScope: s,
    trackScope: t,
  });
  const prep = fragStore.prepareCandidate({
    sessionScope: s, trackScope: t, turnRef: 'a_1', baseRevision: 0, generation: 1, anchors: a1Anchors, entries: p1.candidateEntries,
  });
  fragStore.acknowledgeCommit({
    sessionScope: s, trackScope: t, commitAck: { candidateRef: prep.candidateRef, committedRevision: 1 }, responseAccepted: true,
  });

  const a2Anchors = [...a1Anchors, makeHardeningAnchor('a_1', 'assistant', 'hello'), makeHardeningAnchor('u_2', 'user', 'hi2')];
  const p2 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'hi2' }, staticTray],
    anchors: a2Anchors,
    sessionScope: s,
    trackScope: t,
  });
  assert.equal(p2.applied, true);
  assert.equal(p2.stats.dedupedTrayStructuralBlocks, 1);
  assert.equal(p2.stats.tailLeafDelivered, false);
  assert.equal(p2.messages.length, 5, '应为 [Sys, U1, Leaf_1, A1, U2]，绝不尾挂空壳 [系统提示:] 叶子');
  assert.equal(p2.messages[4].content, 'hi2');

  // dedupeEpochTrayStructuralBlocks 单函数确认 [本轮截图存档] 永不去重
  const shot = '[本轮截图存档] file:///D:/shot.png';
  const keepShot = dedupeEpochTrayStructuralBlocks(shot, [shot]);
  assert.equal(keepShot.dedupedBlocks, 0);
  assert.equal(keepShot.text, shot);
});

test('阶段5: 兼容 26a9f1c role=system 动态托盘（tail_ephemeral 单叶合并保留 system 角色 + epoch_delta_replay 回放与去重 + textPhase 瞬态识别与保护）', () => {
  const { isEphemeralSystemInjectionText, segmentAtomicUnits } = require('../modules/backendCompaction/textPhase.js');

  const ragBlock = '<!-- VCP_RAG_BLOCK_START {"dbName":"溟月","modifiers":"RiverMemo"} -->\n[检索引擎: RiverMemo V5]\n[检索到 1 条相关记忆]\n* [2026-12-21] - 溟月\n[17:00] 测试 gpt-6 system 托盘。\n    [路径: file:///溟月/2026-12-21-test.txt]\n[--- 检索结束 ---]\n<!-- VCP_RAG_BLOCK_END -->';
  const sysPrompt = { role: 'system', content: '你是溟月。' };
  const sysTray = {
    role: 'system',
    content: `[系统提示:]\n———VCP论坛模块———\n静态论坛说明正文内容\n——————\n${ragBlock}`,
  };
  const sysTrayOnlyStatic = {
    role: 'system',
    content: '[系统提示:]\n———VCP论坛模块———\n静态论坛说明正文内容\n——————',
  };

  // 1) tail_ephemeral：单叶合并且保留 role='system'（不降权成 user，也不抛出第二条独立托盘）
  const teEngine = createHardeningEpochEngine('tail_ephemeral');
  const teS = 's_sys_tray_te';
  const teT = 't_sys_tray_te';
  const teAnchors = [makeHardeningAnchor('sys_0', 'system', sysPrompt.content), makeHardeningAnchor('u_1', 'user', 'hi')];
  const teRes = teEngine.projectSessionSurfaceRag({
    messages: [sysPrompt, { role: 'user', content: 'hi' }, sysTray],
    anchors: teAnchors,
    sessionScope: teS,
    trackScope: teT,
  });
  assert.equal(teRes.applied, true);
  assert.equal(teRes.messages.length, 3, '应为 [Sys0, U1, Leaf(role=system)]，不额外抛出第二个托盘');
  assert.equal(teRes.messages[2].role, 'system');
  assert.ok(teRes.messages[2].content.startsWith('[系统提示:]\n'));
  assert.ok(teRes.messages[2].content.includes('静态论坛说明正文内容'));
  assert.ok(teRes.messages[2].content.includes('VCP_CCE_RAG_SLOT'));

  // 2) epoch_delta_replay：首轮候选登记 role='system'，次轮原位回放 role='system' 且跨轮去重重复静态块
  const epEngine = createHardeningEpochEngine('epoch_delta_replay');
  const epStore = epEngine.getFragmentStore();
  const epS = 's_sys_tray_ep';
  const epT = 't_sys_tray_ep';
  const ep1 = epEngine.projectSessionSurfaceRag({
    messages: [sysPrompt, { role: 'user', content: 'hi' }, sysTray],
    anchors: teAnchors,
    sessionScope: epS,
    trackScope: epT,
  });
  assert.equal(ep1.applied, true);
  assert.equal(ep1.messages[2].role, 'system');
  const leafCand = ep1.candidateEntries.find((e) => e.sourceKind === 'surface_leaf');
  assert.ok(leafCand);
  assert.equal(leafCand.role, 'system');

  const prep = epStore.prepareCandidate({
    sessionScope: epS, trackScope: epT, turnRef: 'a_1', baseRevision: 0, generation: 1, anchors: teAnchors, entries: ep1.candidateEntries,
  });
  epStore.acknowledgeCommit({
    sessionScope: epS, trackScope: epT, commitAck: { candidateRef: prep.candidateRef, committedRevision: 1 }, responseAccepted: true,
  });

  const ep2Anchors = [...teAnchors, makeHardeningAnchor('a_1', 'assistant', 'ok'), makeHardeningAnchor('u_2', 'user', 'hi2')];
  const ep2 = epEngine.projectSessionSurfaceRag({
    messages: [sysPrompt, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'hi2' }, sysTrayOnlyStatic],
    anchors: ep2Anchors,
    sessionScope: epS,
    trackScope: epT,
  });
  assert.equal(ep2.applied, true);
  assert.equal(ep2.messages[2].role, 'system', '历史回放叶必须保留 system 角色以保证跨轮字节+角色全等');
  assert.equal(ep2.messages[2].content, ep1.messages[2].content);
  assert.equal(ep2.stats.dedupedTrayStructuralBlocks, 1);
  assert.equal(ep2.stats.tailLeafDelivered, false);
  assert.equal(ep2.messages.length, 5, '应为 [Sys0, U1, Leaf1(system), A1, U2]，不挂空壳叶');

  // 3) backendCompaction/textPhase：识别 system 角色动态托盘为瞬态注入，且仍保持 protected 不被自身折叠
  const ephemSysText = '[系统提示:]\n<!-- VCP_CCE_SURFACE_LEAF -->\nbody';
  assert.equal(isEphemeralSystemInjectionText(ephemSysText, 'system'), true);
  assert.equal(isEphemeralSystemInjectionText('[系统提示:]\n————VCP元思维模块————\n$$x$$', 'system'), true);
  assert.equal(isEphemeralSystemInjectionText('你是溟月，栖息在深海终端。', 'system'), false);
  assert.equal(isEphemeralSystemInjectionText(ephemSysText, 'assistant'), false);

  const units = segmentAtomicUnits([
    sysPrompt,
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
    { role: 'system', content: ephemSysText },
    { role: 'user', content: 'u2' },
  ]);
  assert.equal(units[0].isEphemeralInjection, false);
  assert.equal(units[0].protected, true);
  assert.equal(units[3].isEphemeralInjection, true);
  assert.equal(units[3].protected, true, 'system 动态托盘自身仍受 SYSTEM_ROLES 保护不被折叠');
});

test('阶段5: VCPTavern before_upstream 尾部 <system-reminder> 在 epoch_delta_replay 跨轮原字节重放（含零 RAG 与连续红灯不去重）', () => {
  const {
    splitTrayStructuralBlocks,
    dedupeEpochTrayStructuralBlocks,
  } = require('../modules/contextContinuity/surfaceProjection');
  const mergeTailReminder = (base, body) => `${String(base).trimEnd()}\n\n<system-reminder>\n${body}\n</system-reminder>`;

  const engine = createHardeningEpochEngine('epoch_delta_replay');
  const store = engine.getFragmentStore();
  const s = 's_tavern_reminder_ep';
  const t = 't_tavern_reminder_ep';

  const sysPrompt = { role: 'system', content: '你是溟月，栖息在深海终端。' };
  const rawU1 = '帮我把这两个 PR 精合进本地双仓。';
  const redLightBody = '【上下文高压红灯 | 392K / 500K (78%)】\n\n请先锁死进度并执行换窗三步曲：\n1. UpdateTodos 记清最新批次。\n2. TopicSponsor 预热新窗。';
  const u1WithReminder = mergeTailReminder(rawU1, redLightBody);
  assert.ok(u1WithReminder.includes('<system-reminder>'));

  // 场景 A：本轮零 RAG、无 MemoryThinkingTray，仅 VCPTavern before_upstream 拼了 1.8KB 红灯 <system-reminder>
  const turn1Anchors = [makeHardeningAnchor('u_1', 'user', rawU1)];
  const proj1 = engine.projectSessionSurfaceRag({
    messages: [sysPrompt, { role: 'user', content: u1WithReminder }],
    anchors: turn1Anchors,
    sessionScope: s,
    trackScope: t,
  });
  assert.equal(proj1.applied, true, '零 RAG 但存在宿主 <system-reminder> 时也必须激活投影，严禁 noop 漏网');
  assert.equal(proj1.stats.extractedNoticesCount, 1);
  assert.equal(proj1.stats.tailLeafDelivered, true);
  assert.equal(proj1.messages.length, 3, '应为 [Sys0, U1(干净原文), Leaf1([系统提示:] + <system-reminder>)]');
  assert.equal(proj1.messages[1].content, rawU1, '持久 U1 必须剥回干净原文，与前端 history.json 逐字节一致');
  assert.equal(proj1.messages[2].role, 'user');
  assert.ok(proj1.messages[2].content.startsWith('[系统提示:]\n'));
  assert.ok(proj1.messages[2].content.includes('<system-reminder>\n' + redLightBody + '\n</system-reminder>'));

  // 确认候选叶入库（模拟前端 history.json 落盘 commitAck）
  const leafCand = proj1.candidateEntries.find((e) => e.sourceKind === 'surface_leaf');
  assert.ok(leafCand, '应登记 surface_leaf 候选供下轮原位重放');
  const prep1 = store.prepareCandidate({
    sessionScope: s,
    trackScope: t,
    turnRef: 'a_1',
    baseRevision: 0,
    generation: 1,
    anchors: turn1Anchors,
    entries: proj1.candidateEntries,
  });
  store.acknowledgeCommit({
    sessionScope: s,
    trackScope: t,
    commitAck: { candidateRef: prep1.candidateRef, committedRevision: 1 },
    responseAccepted: true,
  });

  // 场景 B：第 2 轮前端回放干净 rawU1 + A1，同时第 2 轮再次触发完全相同的红灯提醒
  const rawU2 = '收到，顺手检查一下 git status。';
  const u2WithSameReminder = mergeTailReminder(rawU2, redLightBody);
  const turn2Anchors = [
    ...turn1Anchors,
    makeHardeningAnchor('a_1', 'assistant', '好的，已为你准备换窗交接单。'),
    makeHardeningAnchor('u_2', 'user', rawU2),
  ];
  const proj2 = engine.projectSessionSurfaceRag({
    messages: [
      sysPrompt,
      { role: 'user', content: rawU1 },
      { role: 'assistant', content: '好的，已为你准备换窗交接单。' },
      { role: 'user', content: u2WithSameReminder },
    ],
    anchors: turn2Anchors,
    sessionScope: s,
    trackScope: t,
  });
  assert.equal(proj2.applied, true);
  assert.equal(proj2.messages.length, 6, '应为 [Sys0, U1, Leaf1(回放), A1, U2(干净), Leaf2(新红灯)]');
  // 黄金铁律：第 2 轮前缀 [0..2] 与第 1 轮出站 [0..2] 100% 逐字节全等（根治 Stravia branched=1）
  assert.deepEqual(proj2.messages.slice(0, 3), proj1.messages, '第 2 轮前缀必须与第 1 轮 100% 字节恒等');
  assert.equal(proj2.messages[4].content, rawU2, 'U2 同样剥回干净原文');
  assert.ok(
    proj2.messages[5].content.includes('<system-reminder>\n' + redLightBody + '\n</system-reminder>'),
    '第 2 轮新触发的 <system-reminder> 即使与第 1 轮文案相同也不应被托盘去重吞掉'
  );

  // 验证 splitTrayStructuralBlocks 将含空行的 <system-reminder> 视为单一不可去重原子围栏块
  const multiParaReminder = `<system-reminder>\n第一段警告\n\n第二段步骤\n</system-reminder>`;
  const blocks = splitTrayStructuralBlocks(`————VCP元思维模块————\n$$x$$\n————VCP元思考加载结束————\n\n${multiParaReminder}`);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[1].key, 'fence:system_reminder');
  assert.equal(blocks[1].dedupable, false);
  assert.equal(blocks[1].text, multiParaReminder);
  const deduped = dedupeEpochTrayStructuralBlocks(
    `————VCP元思维模块————\n$$x$$\n————VCP元思考加载结束————\n\n${multiParaReminder}`,
    [`————VCP元思维模块————\n$$x$$\n————VCP元思考加载结束————\n\n${multiParaReminder}`]
  );
  assert.equal(deduped.dedupedBlocks, 1, '重复元思考块应去重，但 <system-reminder> 保持原样交付');
  assert.equal(deduped.text, multiParaReminder);
});

test('阶段5: 三重宿主装饰叠加、多模态图文/纯图、独立 push 与用户手写 <system-reminder> 防误伤（双模式）', () => {
  const {
    stripTrailingSystemReminderFromContent,
    isStandaloneSystemReminderMessage,
  } = require('../modules/contextContinuity/surfaceProjection');

  const sysPrompt = { role: 'system', content: '你是溟月。' };
  const noticeBlock = '[系统通知]\n距离上次对话已过去 12秒\n[系统通知结束]';
  const archiveLine = '[本轮截图存档] file:///D:/tmp/shot.png';
  const reminderBlock = '<system-reminder>\n【上下文黄灯预警·当前约 265K / 500K】\n</system-reminder>';

  // 1) 三重装饰叠加（前导 [系统通知] + 尾部 [本轮截图存档] + 最外层 VCPTavern <system-reminder>）在 tail_ephemeral 下纯净剥离
  const teEngine = createHardeningEpochEngine('tail_ephemeral');
  const rawImgText = [
    { type: 'text', text: '帮我看这张报错截图' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
  ];
  const decoratedImgText = [
    { type: 'text', text: `${noticeBlock}\n\n帮我看这张报错截图` },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    { type: 'text', text: `${archiveLine}\n\n${reminderBlock}` },
  ];
  const teAnchors = [makeHardeningAnchor('u_triple', 'user', rawImgText)];
  const teRes = teEngine.projectSessionSurfaceRag({
    messages: [sysPrompt, { role: 'user', content: decoratedImgText }],
    anchors: teAnchors,
    sessionScope: 's_triple',
    trackScope: 't_triple',
  });
  assert.equal(teRes.applied, true);
  assert.equal(teRes.stats.extractedNoticesCount, 1);
  assert.deepEqual(teRes.messages[1].content, rawImgText, '三重装饰剥离后必须 100% 还原原始多模态数组');
  assert.equal(teRes.messages.length, 3);
  assert.ok(teRes.messages[2].content.includes(noticeBlock));
  assert.ok(teRes.messages[2].content.includes(archiveLine));
  assert.ok(teRes.messages[2].content.includes(reminderBlock));

  // 2) 多模态 [text, image_url] 无截图存档时，VCPTavern._updateLastTextInContent 改写 content[0].text
  const decoratedFirstText = [
    { type: 'text', text: `帮我看这张报错截图\n\n${reminderBlock}` },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
  ];
  const strippedFirst = stripTrailingSystemReminderFromContent(decoratedFirstText);
  assert.ok(strippedFirst);
  assert.deepEqual(strippedFirst.strippedContent, rawImgText);
  assert.equal(strippedFirst.reminderText, reminderBlock);

  // 3) 纯图数组 [image_url] 经 VCPTavern 追加 standalone text part
  const rawPureImg = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }];
  const decoratedPureImg = [...rawPureImg, { type: 'text', text: reminderBlock }];
  const strippedPureImg = stripTrailingSystemReminderFromContent(decoratedPureImg);
  assert.ok(strippedPureImg);
  assert.deepEqual(strippedPureImg.strippedContent, rawPureImg);

  // 4) 用户正文前部手写 <system-reminder> 示例 + 后端尾巴追加真实 <system-reminder>：只剥末尾块，不吞用户正文
  const userWithInlineSample = '请帮我修这个 <system-reminder>旧示例</system-reminder> 的解析';
  const bothReminders = `${userWithInlineSample}\n\n${reminderBlock}`;
  const epEngine = createHardeningEpochEngine('epoch_delta_replay');
  const sampleRes = epEngine.projectSessionSurfaceRag({
    messages: [sysPrompt, { role: 'user', content: bothReminders }],
    anchors: [makeHardeningAnchor('u_sample', 'user', userWithInlineSample)],
    sessionScope: 's_sample',
    trackScope: 't_sample',
  });
  assert.equal(sampleRes.applied, true);
  assert.equal(sampleRes.messages[1].content, userWithInlineSample, '严禁跨块吞并用户正文前部的 <system-reminder> 示例');
  assert.ok(sampleRes.messages[2].content.includes(reminderBlock));

  // 5) 用户自己手发末尾带 <system-reminder> 的消息（未经宿主注入）：双盲哈希直接命中，零误剥
  const userOwnReminder = `这是我自己贴的：\n\n<system-reminder>\n手写内容\n</system-reminder>`;
  const noStripRes = epEngine.projectSessionSurfaceRag({
    messages: [sysPrompt, { role: 'user', content: userOwnReminder }],
    anchors: [makeHardeningAnchor('u_own', 'user', userOwnReminder)],
    sessionScope: 's_own',
    trackScope: 't_own',
  });
  assert.equal(noStripRes.applied, false, '用户自己手写的 <system-reminder> 已包含在客户端锚点哈希中，绝不误剥');
  assert.equal(noStripRes.messages[1].content, userOwnReminder);

  // 6) VCPTavern tailMode='push' 独立推入的纯 <system-reminder> 宿主消息：被纳入冻结叶，而用户手发同形态消息不误收
  const pushMsg = { role: 'user', content: reminderBlock };
  assert.equal(isStandaloneSystemReminderMessage(pushMsg), true);
  const pushRes = epEngine.projectSessionSurfaceRag({
    messages: [sysPrompt, { role: 'user', content: '查下状态' }, pushMsg],
    anchors: [makeHardeningAnchor('u_push', 'user', '查下状态')],
    sessionScope: 's_push',
    trackScope: 't_push',
  });
  assert.equal(pushRes.applied, true);
  assert.equal(pushRes.messages.length, 3, '独立 push <system-reminder> 应并入 [系统提示:] 冻结叶而非残留裸消息');
  assert.equal(pushRes.messages[1].content, '查下状态');
  assert.ok(pushRes.messages[2].content.startsWith('[系统提示:]\n'));
  assert.ok(pushRes.messages[2].content.includes(reminderBlock));
  assert.ok(pushRes.candidateEntries.some((e) => e.sourceKind === 'surface_leaf'));

  const userSentStandaloneRes = epEngine.projectSessionSurfaceRag({
    messages: [sysPrompt, pushMsg],
    anchors: [makeHardeningAnchor('u_self_push', 'user', reminderBlock)],
    sessionScope: 's_self_push',
    trackScope: 't_self_push',
  });
  assert.equal(userSentStandaloneRes.applied, false, '客户端锚点明确包含纯 <system-reminder> 消息时绝不当作宿主托盘吞掉');
});
