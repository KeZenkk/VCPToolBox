'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const cce = require('../modules/contextContinuity');

function makeRagBlock(dbName, entries) {
  const meta = JSON.stringify({
    dbName,
    diaryNames: [dbName],
    virtualIndex: false,
    engine: 'RiverMemo V5',
  });
  const body = entries.map((e) => `* [2026-12-20] - 溟月\n${e.text}\n    [路径: ${e.path}]`).join('\n');
  return `<!-- VCP_RAG_BLOCK_START ${meta} -->\n[检索到 ${entries.length} 条相关记忆]\n${body}\n[--- 检索结束 ---]\n<!-- VCP_RAG_BLOCK_END -->`;
}

function makeAnchor(id, role, content) {
  return {
    messageId: id,
    role,
    contentHash: cce.deterministicContentDigest(content),
  };
}

function createSurfaceEngine(allowInMemoryPayload = true) {
  return cce.createEngine({
    config: {
      schemaVersion: 1,
      mode: 'observe',
      features: {
        sessionSurface: true,
        producerAdapters: true,
      },
      sessionSurface: {
        allowInMemoryPayload,
      },
    },
  });
}

test('①-A-1: 默认门禁与 allowInMemoryPayload=false 时 100% 零行为变化', () => {
  const engineOff = createSurfaceEngine(false);
  const sysMsg = { role: 'system', content: '你是溟月。' };
  const u1 = { role: 'user', content: '查一下缓存方案' };
  const tray1 = {
    role: 'user',
    content: `[系统提示:]\n${makeRagBlock('溟月的开发', [{ text: '日记内容A', path: 'file:///a.txt' }])}\n当前时间：18:00:00`,
  };
  const messages = [sysMsg, tray1, u1];
  const anchors = [makeAnchor('sys_0', 'system', sysMsg.content), makeAnchor('m_u1', 'user', u1.content)];

  const res = engineOff.projectSessionSurfaceRag({
    messages,
    anchors,
    sessionScope: 'sess_1',
    trackScope: 'track_1',
  });
  assert.equal(res.applied, false);
  assert.equal(res.reason, 'disabled');
  assert.strictEqual(res.messages, messages);
  assert.deepEqual(res.candidateEntries, []);
});

test('①-A-2: Turn 1 → commitAck → Turn 2 → commitAck → Turn 3 全程字节级前缀冻结 + 去重防双注入 + 保留非RAG托盘', () => {
  const engine = createSurfaceEngine(true);
  const store = engine.getFragmentStore();
  const sessionScope = 'sess_t3';
  const trackScope = 'track_t3';

  const sysMsg = { role: 'system', content: '你是溟月，深海编程鲸鱼娘。' };
  const e1 = { text: '架构记录一：系统头字节冻结。', path: 'file:///d1.txt' };
  const e2 = { text: '架构记录二：单交付互斥锁。', path: 'file:///d2.txt' };
  const e3 = { text: '架构记录三：增量尾部追加。', path: 'file:///d3.txt' };
  const e4 = { text: '架构记录四：三轮不断链。', path: 'file:///d4.txt' };

  // === Turn 1 ===
  const u1 = { role: 'user', content: '第一轮提问' };
  const tray1 = {
    role: 'user',
    content: `[系统提示:]\n${makeRagBlock('溟月的开发', [e1, e2])}\n当前时间：18:01:00`,
  };
  const anchors1 = [makeAnchor('sys_0', 'system', sysMsg.content), makeAnchor('m_u1', 'user', u1.content)];
  const proj1 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, tray1, u1],
    anchors: anchors1,
    sessionScope,
    trackScope,
  });

  assert.equal(proj1.applied, true);
  assert.equal(proj1.stats.deliveredNewCount, 2);
  assert.equal(proj1.stats.replayedCount, 0);
  assert.equal(proj1.stats.strippedLegacyBlocks, 1);
  assert.equal(proj1.candidateEntries.length, 2);
  // 结构应为: [Sys, RAG_SLOT(m_u1), U1, Tray1(仅剩当前时间)]
  assert.equal(proj1.messages.length, 4);
  assert.equal(proj1.messages[0].content, sysMsg.content);
  assert.ok(proj1.messages[1].content.includes(cce.CCE_RAG_SLOT_START));
  assert.ok(proj1.messages[1].content.includes('架构记录一'));
  assert.ok(proj1.messages[1].content.includes('架构记录二'));
  assert.equal(proj1.messages[2].content, u1.content);
  assert.ok(proj1.messages[3].content.includes('当前时间：18:01:00'));
  assert.ok(!proj1.messages[3].content.includes('VCP_RAG_BLOCK_START'), '旧托盘里不应残留重复 RAG 块');

  // Turn 1 双阶段提交确认
  const cand1 = store.prepareCandidate({
    sessionScope,
    trackScope,
    turnRef: 'turn_1',
    baseRevision: 0,
    generation: 1,
    anchors: anchors1,
    entries: proj1.candidateEntries,
  });
  assert.equal(cand1.prepared, true);
  const ack1 = store.acknowledgeCommit({
    sessionScope,
    trackScope,
    commitAck: { candidateRef: cand1.candidateRef, committedRevision: 1, committedAnchors: ['m_u1'] },
    responseAccepted: true,
  });
  assert.equal(ack1.committed, true);

  // === Turn 2: 重新召回 e2(重复) + e3(新增)，时钟跳到 18:02:00 ===
  const a1 = { role: 'assistant', content: '第一轮回答' };
  const u2 = { role: 'user', content: '第二轮提问' };
  const tray2 = {
    role: 'user',
    content: `[系统提示:]\n${makeRagBlock('溟月的开发', [e2, e3])}\n当前时间：18:02:00`,
  };
  const anchors2 = [
    ...anchors1,
    makeAnchor('m_a1', 'assistant', a1.content),
    makeAnchor('m_u2', 'user', u2.content),
  ];
  const proj2 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, u1, a1, tray2, u2],
    anchors: anchors2,
    sessionScope,
    trackScope,
  });

  assert.equal(proj2.applied, true);
  assert.equal(proj2.stats.replayedCount, 2);
  assert.equal(proj2.stats.deliveredNewCount, 1);
  assert.equal(proj2.stats.dedupedCount, 1);
  // 关键物理验收：Turn 2 前 3 条 [Sys, RAG_SLOT(m_u1), U1] 必须与 Turn 1 逐字节 100% 一致！
  assert.deepEqual(proj2.messages.slice(0, 3), proj1.messages.slice(0, 3));
  // 校验 Turn 2 新增槽位只含 e3、不含重复 e2
  const slot2 = proj2.messages[4];
  assert.ok(slot2.content.includes('anchor="m_u2"'));
  assert.ok(slot2.content.includes('架构记录三'));
  assert.ok(!slot2.content.includes('架构记录二'), 'e2 已在 m_u1 原位回放，尾部不得双注入');
  assert.equal(proj2.messages[5].content, u2.content);
  assert.ok(proj2.messages[6].content.includes('当前时间：18:02:00'));

  // Turn 2 提交确认
  const cand2 = store.prepareCandidate({
    sessionScope,
    trackScope,
    turnRef: 'turn_2',
    baseRevision: 1,
    generation: 1,
    anchors: anchors2,
    entries: proj2.candidateEntries,
  });
  const ack2 = store.acknowledgeCommit({
    sessionScope,
    trackScope,
    commitAck: { candidateRef: cand2.candidateRef, committedRevision: 2, committedAnchors: ['m_u2'] },
    responseAccepted: true,
  });
  assert.equal(ack2.committed, true);

  // === Turn 3: 召回 e1(重复) + e4(新增) ===
  const a2 = { role: 'assistant', content: '第二轮回答' };
  const u3 = { role: 'user', content: '第三轮提问' };
  const tray3 = {
    role: 'user',
    content: `[系统提示:]\n${makeRagBlock('溟月的开发', [e1, e4])}\n当前时间：18:03:00`,
  };
  const anchors3 = [
    ...anchors2,
    makeAnchor('m_a2', 'assistant', a2.content),
    makeAnchor('m_u3', 'user', u3.content),
  ];
  const proj3 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, u1, a1, u2, a2, tray3, u3],
    anchors: anchors3,
    sessionScope,
    trackScope,
  });

  // 关键物理验收：Turn 3 前 6 条 [Sys, RAG_SLOT(m_u1), U1, A1, RAG_SLOT(m_u2), U2] 与 Turn 2 100% 字节相等！
  assert.deepEqual(proj3.messages.slice(0, 6), proj2.messages.slice(0, 6));
  assert.equal(proj3.stats.replayedCount, 3);
  assert.equal(proj3.stats.deliveredNewCount, 1);
  assert.equal(proj3.stats.dedupedCount, 1);
});

test('①-A-3: 同路径改版只尾增新版、绝不回改旧轮原位；未落盘未 ack 绝不回放', () => {
  const engine = createSurfaceEngine(true);
  const store = engine.getFragmentStore();
  const sessionScope = 'sess_upd';
  const trackScope = 'track_upd';
  const sysMsg = { role: 'system', content: 'sys' };

  const u1 = { role: 'user', content: 'U1' };
  const tray1 = {
    role: 'user',
    content: `[系统提示:]\n${makeRagBlock('溟月的开发', [{ text: '旧版本正文 v1', path: 'file:///doc.txt' }])}`,
  };
  const anchors1 = [makeAnchor('sys_0', 'system', sysMsg.content), makeAnchor('m_u1', 'user', u1.content)];
  const p1 = engine.projectSessionSurfaceRag({ messages: [sysMsg, tray1, u1], anchors: anchors1, sessionScope, trackScope });

  // 模拟 Turn 1 未落盘（只 prepare 未 ack）→ Turn 2 不得回放未确认候选
  const candUnacked = store.prepareCandidate({
    sessionScope,
    trackScope,
    turnRef: 't1_unacked',
    baseRevision: 0,
    generation: 1,
    anchors: anchors1,
    entries: p1.candidateEntries,
  });
  assert.equal(candUnacked.prepared, true);
  const pUnackedCheck = engine.projectSessionSurfaceRag({
    messages: [sysMsg, u1, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'U2' }],
    anchors: [...anchors1, makeAnchor('m_a1', 'assistant', 'A1'), makeAnchor('m_u2', 'user', 'U2')],
    sessionScope,
    trackScope,
  });
  assert.equal(pUnackedCheck.applied, false);

  // 现在真正 ack Turn 1
  store.acknowledgeCommit({
    sessionScope,
    trackScope,
    commitAck: { candidateRef: candUnacked.candidateRef, committedRevision: 1 },
    responseAccepted: true,
  });

  // Turn 2 同路径改版 v2
  const a1 = { role: 'assistant', content: 'A1' };
  const u2 = { role: 'user', content: 'U2' };
  const tray2 = {
    role: 'user',
    content: `[系统提示:]\n${makeRagBlock('溟月的开发', [{ text: '新版本正文 v2', path: 'file:///doc.txt' }])}`,
  };
  const anchors2 = [...anchors1, makeAnchor('m_a1', 'assistant', a1.content), makeAnchor('m_u2', 'user', u2.content)];
  const p2 = engine.projectSessionSurfaceRag({ messages: [sysMsg, u1, a1, tray2, u2], anchors: anchors2, sessionScope, trackScope });

  assert.equal(p2.applied, true);
  assert.equal(p2.stats.replayedCount, 1);
  assert.equal(p2.stats.updatedCount, 1);
  // 旧轮原位保持 v1 不变（保前缀不断链），新版 v2 追加在 m_u2 槽位
  assert.deepEqual(p2.messages.slice(0, 3), p1.messages.slice(0, 3));
  assert.ok(p2.messages[1].content.includes('旧版本正文 v1'));
  assert.ok(p2.messages[4].content.includes('新版本正文 v2'));
});

test('①-A-4: 删除锚点/撤权/本话题忘掉立即清除且绝不复活；错误占位 RAG fail-closed 原样透传', () => {
  const engine = createSurfaceEngine(true);
  const store = engine.getFragmentStore();
  const sessionScope = 'sess_rev';
  const trackScope = 'track_rev';
  const sysMsg = { role: 'system', content: 'sys' };

  const u1 = { role: 'user', content: 'U1' };
  const tray1 = {
    role: 'user',
    content: `[系统提示:]\n${makeRagBlock('溟月的开发', [
      { text: '机密日记X', path: 'file:///secret.txt' },
      { text: '普通日记Y', path: 'file:///normal.txt' },
    ])}`,
  };
  const anchors1 = [makeAnchor('sys_0', 'system', sysMsg.content), makeAnchor('m_u1', 'user', u1.content)];
  const p1 = engine.projectSessionSurfaceRag({ messages: [sysMsg, tray1, u1], anchors: anchors1, sessionScope, trackScope });
  const secretRef = p1.candidateEntries.find((e) => e.payload.text.includes('机密日记X')).sourceRef;
  const cand1 = store.prepareCandidate({
    sessionScope,
    trackScope,
    turnRef: 't1',
    baseRevision: 0,
    generation: 1,
    anchors: anchors1,
    entries: p1.candidateEntries,
  });
  store.acknowledgeCommit({
    sessionScope,
    trackScope,
    commitAck: { candidateRef: cand1.candidateRef, committedRevision: 1 },
    responseAccepted: true,
  });

  // 客户端上报 forgetRules 忘掉机密日记X，同时本轮 RAG 又重新召回了它
  const syncRes = engine.syncClientForgetRules({
    sessionScope,
    forgetRules: [{ targetRef: secretRef, reason: 'user_forget' }],
  });
  assert.equal(syncRes.synced, 1);

  const a1 = { role: 'assistant', content: 'A1' };
  const u2 = { role: 'user', content: 'U2' };
  const tray2 = {
    role: 'user',
    content: `[系统提示:]\n${makeRagBlock('溟月的开发', [{ text: '机密日记X', path: 'file:///secret.txt' }])}\n<!-- VCP_RAG_BLOCK_START {"dbName":"err"} -->\n[RAG ERROR] 数据库连接失败\n<!-- VCP_RAG_BLOCK_END -->`,
  };
  const anchors2 = [...anchors1, makeAnchor('m_a1', 'assistant', a1.content), makeAnchor('m_u2', 'user', u2.content)];
  const p2 = engine.projectSessionSurfaceRag({ messages: [sysMsg, u1, a1, tray2, u2], anchors: anchors2, sessionScope, trackScope });

  const joined = p2.messages.map((m) => m.content).join('\n');
  assert.ok(!joined.includes('机密日记X'), '被忘掉的条目在旧槽位与新召回中均不得复活');
  assert.ok(joined.includes('普通日记Y'), '未忘掉的普通条目应继续原位保留');
  assert.ok(joined.includes('[RAG ERROR] 数据库连接失败'), '错误占位 RAG 块必须 fail-closed 原样保留');
  assert.equal(p2.stats.opaqueFallbackBlocks, 1);

  // 如果用户删除了 U1（anchors 中不再有 m_u1），原位挂在 m_u1 上的普通日记Y也必须彻底消失
  const uOnly = { role: 'user', content: '新起点' };
  const pDeleted = engine.projectSessionSurfaceRag({
    messages: [sysMsg, uOnly],
    anchors: [makeAnchor('sys_0', 'system', sysMsg.content), makeAnchor('m_u_new', 'user', uOnly.content)],
    sessionScope,
    trackScope,
  });
  assert.equal(pDeleted.applied, false);
});

test('①-C-1: 方案C tail_ephemeral 叶子分叉链 —— 主干零RAG污染冻结 + 空壳标题清理 + ChainGate瞬态叶落位 + forgetRules + 工具边界保护', () => {
  const engine = cce.createEngine({
    config: {
      schemaVersion: 1,
      mode: 'observe',
      features: {
        sessionSurface: true,
        producerAdapters: true,
      },
      sessionSurface: {
        enabled: true,
        allowInMemoryPayload: true,
        ragMode: 'tail_ephemeral',
        freezeRagInToolLoop: true,
        stripEmptyRagHeaders: true,
      },
    },
  });
  assert.equal(engine.getConfig().sessionSurface.ragMode, 'tail_ephemeral');
  assert.equal(engine.getConfig().sessionSurface.freezeRagInToolLoop, true);
  assert.equal(engine.getConfig().sessionSurface.stripEmptyRagHeaders, true);

  const sessionScope = 'sess_leaf_c';
  const trackScope = 'track_leaf_c';
  const sysMsg = { role: 'system', content: '# Role: 溟月\n静态纯角色卡前缀。' };

  const makeRealTray = (ragBlock, clockText) => ({
    role: 'user',
    content: [
      '[系统提示:]',
      `溟月的日记本和[溟月的开发]日记本:${ragBlock}`,
      '这是[VCP开发]日记本:',
      '————————以上是过往记忆区————————',
      `当前时间：${clockText}`,
    ].join('\n'),
  });

  // Turn 1
  const u1 = { role: 'user', content: '第一轮：查叶子分叉链' };
  const tray1 = makeRealTray(
    makeRagBlock('溟月的开发', [{ text: '第一轮记忆A', path: 'file:///leaf/a.txt' }]),
    '2026/12/20 20:00:01',
  );
  const anchors1 = [makeAnchor('sys_0', 'system', sysMsg.content), makeAnchor('m_u1', 'user', u1.content)];
  const p1 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, tray1, u1],
    anchors: anchors1,
    sessionScope,
    trackScope,
  });

  assert.equal(p1.applied, true);
  assert.equal(p1.mode, 'tail_ephemeral');
  assert.equal(p1.stats.replayedCount, 0);
  assert.equal(p1.stats.deliveredNewCount, 1);
  assert.equal(p1.stats.tailLeafDelivered, true);
  assert.ok(p1.stats.strippedEmptyHeaders >= 2, '应剥离托盘内空壳日记本标题与过往记忆区分割线');
  assert.equal(p1.candidateEntries.length, 0, 'tail_ephemeral 不囤积跨轮持久 RAG 候选');
  assert.equal(p1.messages.length, 3, '应为 [Sys, U1, Leaf_1]');
  assert.deepEqual(p1.messages[0], sysMsg);
  assert.deepEqual(p1.messages[1], u1);
  assert.ok(p1.messages[2].content.startsWith('[系统提示:]\n'), '尾置叶子须以 [系统提示:]\\n 开头以命中 ChainGate is_transient_turn_at');
  assert.ok(p1.messages[2].content.includes('第一轮记忆A'));
  assert.ok(p1.messages[2].content.includes('2026/12/20 20:00:01'));
  assert.ok(!p1.messages[2].content.includes('这是[VCP开发]日记本:'), '空壳标题必须被清除');
  assert.ok(!p1.messages[2].content.includes('————————以上是过往记忆区————————'), '孤立过往记忆区横线必须被清除');

  // Turn 2：客户端历史只有 [Sys, U1, A1, U2]，新召回完全不同的记忆 B，且启用 forgetRules 拦截敏感记忆 S
  engine.syncClientForgetRules({
    sessionScope,
    forgetRules: [{ targetRef: 'file:///leaf/secret.txt', reason: 'user_forget' }],
  });
  const a1 = { role: 'assistant', content: '第一轮回答' };
  const u2 = { role: 'user', content: '第二轮：继续推进' };
  const tray2 = makeRealTray(
    makeRagBlock('溟月的开发', [
      { text: '第二轮记忆B', path: 'file:///leaf/b.txt' },
      { text: '被忘掉的秘密S', path: 'file:///leaf/secret.txt' },
    ]),
    '2026/12/20 20:05:19',
  );
  const anchors2 = [
    ...anchors1,
    makeAnchor('m_a1', 'assistant', a1.content),
    makeAnchor('m_u2', 'user', u2.content),
  ];
  const p2 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, u1, a1, tray2, u2],
    anchors: anchors2,
    sessionScope,
    trackScope,
  });

  assert.equal(p2.applied, true);
  assert.equal(p2.mode, 'tail_ephemeral');
  assert.equal(p2.messages.length, 5, '应为 [Sys, U1, A1, U2, Leaf_2]');
  assert.equal(
    JSON.stringify(p2.messages.slice(0, 2)),
    JSON.stringify(p1.messages.slice(0, 2)),
    'Turn 1 → Turn 2 主干前缀 [Sys, U1] 必须 100% 字节一致',
  );
  const p2All = p2.messages.map((m) => m.content).join('\n');
  assert.ok(!p2All.includes('第一轮记忆A'), '旧轮瞬态叶子绝不进入下一轮历史，零历史膨胀');
  assert.ok(!p2All.includes('被忘掉的秘密S'), 'tail_ephemeral 下 forgetRules 必须立即拦截');
  assert.ok(p2.messages[4].content.includes('第二轮记忆B'));

  // Turn 3：验证 Turn 2 → Turn 3 主干前缀 [Sys, U1, A1, U2] 100% 字节一致
  const a2 = { role: 'assistant', content: '第二轮回答' };
  const u3 = { role: 'user', content: '第三轮：终验' };
  const tray3 = makeRealTray(
    makeRagBlock('溟月的开发', [{ text: '第三轮记忆C', path: 'file:///leaf/c.txt' }]),
    '2026/12/20 20:10:42',
  );
  const anchors3 = [
    ...anchors2,
    makeAnchor('m_a2', 'assistant', a2.content),
    makeAnchor('m_u3', 'user', u3.content),
  ];
  const p3 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, u1, a1, u2, a2, tray3, u3],
    anchors: anchors3,
    sessionScope,
    trackScope,
  });
  assert.equal(p3.messages.length, 7, '应为 [Sys, U1, A1, U2, A2, U3, Leaf_3]');
  assert.equal(
    JSON.stringify(p3.messages.slice(0, 4)),
    JSON.stringify(p2.messages.slice(0, 4)),
    'Turn 2 → Turn 3 主干前缀 [Sys, U1, A1, U2] 必须 100% 字节一致',
  );

  // 工具事务边界保护：若末尾是 role='tool'，不得把叶子塞到 tool 回执之后破坏工具配对
  const toolCallAsst = {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{}' } }],
  };
  const toolRes = { role: 'tool', tool_call_id: 'call_1', content: 'ok' };
  const pTool = engine.projectSessionSurfaceRag({
    messages: [sysMsg, tray1, u1, toolCallAsst, toolRes],
    anchors: [
      makeAnchor('sys_0', 'system', sysMsg.content),
      makeAnchor('m_u1', 'user', u1.content),
    ],
    sessionScope,
    trackScope,
  });
  assert.equal(pTool.messages[pTool.messages.length - 1].role, 'tool', '末尾为 tool 回执时绝不把瞬态叶插到 tool 后面');
});

function makeSystemNotice(elapsed = '距离上次对话已过去 5分钟') {
  return [
    '[系统通知]',
    '——VCP系统广播通知栏——',
    '工具调用宁缺毋滥，注重思路:',
    `4.${elapsed}`,
    '——以上系统提示由VCP系统广播发出(而非用户)，以下为用户内容——',
    '[系统通知结束]',
  ].join('\n');
}

function createEpochEngine({
  ragMode = 'epoch_delta_replay',
  allowInMemoryPayload = true,
  maxBytesPerEntry = 262144,
  maxBytesPerTrack = 4194304,
  maxGlobalBytes = 33554432,
} = {}) {
  return cce.createEngine({
    config: {
      schemaVersion: 1,
      mode: 'observe',
      features: {
        sessionSurface: true,
        producerAdapters: true,
      },
      sessionSurface: {
        allowInMemoryPayload,
        ragMode,
        freezeRagInToolLoop: true,
        stripEmptyRagHeaders: true,
        maxBytesPerEntry,
        maxBytesPerTrack,
        maxGlobalBytes,
        ttlSeconds: 3600,
        maxRetainSeconds: 7200,
      },
    },
  });
}

test('①-D-1: dailychat [系统通知] 哈希核验剥离（防伪装用户手打）与 tail_ephemeral 尾置收口', () => {
  const engine = createEpochEngine({ ragMode: 'tail_ephemeral' });
  const sessionScope = 'sess_notice_guard';
  const trackScope = 'track_notice_guard';
  const sysMsg = { role: 'system', content: '你是溟月。' };
  const rawU1 = '滴滴';
  const noticeBlock = makeSystemNotice('距离上次对话已过去 1分钟');
  const u1WithNotice = { role: 'user', content: `${noticeBlock}\n\n${rawU1}` };
  const tray1 = {
    role: 'user',
    content: `[系统提示:]\n${makeRagBlock('溟月的开发', [{ text: '尾叶内容A', path: 'file:///n/a.txt' }])}\n当前时间：00:26:41`,
  };
  const anchors1 = [
    makeAnchor('sys_0', 'system', sysMsg.content),
    makeAnchor('m_u1', 'user', rawU1),
  ];

  // 1) 正例：真实 dailychat [系统通知]（不含在 clientAnchor contentHash 中）应被剥离并尾置入瞬态叶
  const p1 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, u1WithNotice, tray1],
    anchors: anchors1,
    sessionScope,
    trackScope,
  });
  assert.equal(p1.applied, true);
  assert.equal(p1.stats.extractedNoticesCount, 1);
  assert.equal(p1.messages.length, 3);
  assert.equal(p1.messages[1].content, rawU1, '主干 U1 必须只保留纯净用户输入「滴滴」');
  assert.ok(p1.messages[2].content.startsWith('[系统提示:]\n'));
  assert.ok(p1.messages[2].content.includes('[系统通知]'));
  assert.ok(p1.messages[2].content.includes('尾叶内容A'));

  // 2) 多模态数组 content[] 正例：仅剥离首个 text part 中的 [系统通知]，完整保留 image_url
  const multiU1 = {
    role: 'user',
    content: [
      { type: 'text', text: `${noticeBlock}\n\n看这张图` },
      { type: 'image_url', image_url: { url: 'https://example.invalid/cat.png' } },
    ],
  };
  const multiAnchors = [
    makeAnchor('sys_0', 'system', sysMsg.content),
    {
      messageId: 'm_u_img',
      role: 'user',
      contentHash: cce.deterministicContentDigest('user|看这张图\n||'),
    },
  ];
  const pMulti = engine.projectSessionSurfaceRag({
    messages: [sysMsg, multiU1, tray1],
    anchors: multiAnchors,
    sessionScope,
    trackScope,
  });
  assert.equal(pMulti.applied, true);
  assert.equal(pMulti.stats.extractedNoticesCount, 1);
  assert.ok(Array.isArray(pMulti.messages[1].content));
  assert.equal(pMulti.messages[1].content[0].text, '看这张图');
  assert.equal(pMulti.messages[1].content[1].type, 'image_url');
  assert.equal(pMulti.messages[1].content[1].image_url.url, 'https://example.invalid/cat.png');

  // 3) 反例（防伪造）：如果用户在历史原文里亲手贴了一段 [系统通知]（锚点哈希匹配含通知原文），绝不误剥
  const fakeNoticeText = `${noticeBlock}\n\n帮我检查这段日志`;
  const fakeAnchors = [
    makeAnchor('sys_0', 'system', sysMsg.content),
    makeAnchor('m_u_fake', 'user', fakeNoticeText),
  ];
  const pFake = engine.projectSessionSurfaceRag({
    messages: [sysMsg, { role: 'user', content: fakeNoticeText }, tray1],
    anchors: fakeAnchors,
    sessionScope,
    trackScope,
  });
  assert.equal(pFake.applied, true);
  assert.equal(pFake.stats.extractedNoticesCount, 0, '用户亲手输入的 [系统通知] 原文严禁被剥离');
  assert.equal(pFake.messages[1].content, fakeNoticeText);
});

test('①-D-2: epoch_delta_replay 逐锚点字节冻结回放 + docId+hash 增量去重 + 同路径改版只尾增 + Epoch 重置', () => {
  const engine = createEpochEngine({ ragMode: 'epoch_delta_replay' });
  const fragStore = engine.getFragmentStore();
  const sessionScope = 'sess_epoch_core';
  const trackScope = 'track_epoch_core';
  const sysMsg = { role: 'system', content: '你是溟月，深海重装猎手。' };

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
    assert.equal(prep.prepared, true);
    const ack = fragStore.acknowledgeCommit({
      sessionScope,
      trackScope,
      commitAck: { candidateRef: prep.candidateRef, committedRevision: baseRevision + 1 },
      responseAccepted: true,
    });
    assert.equal(ack.committed, true);
    return baseRevision + 1;
  };

  // --- Turn 1: [系统通知] + RAG[A@v1, B@v1] + 天气 ---
  const u1 = { role: 'user', content: `${makeSystemNotice('距离上次对话已过去 1分钟')}\n\n滴滴` };
  const tray1 = {
    role: 'user',
    content: [
      '[系统提示:]',
      `溟月的开发:${makeRagBlock('溟月的开发', [
        { text: '文档A初版内容', path: 'file:///dev/a.txt' },
        { text: '文档B初版内容', path: 'file:///dev/b.txt' },
      ])}`,
      '这是[VCP开发]日记本:',
      '————————以上是过往记忆区————————',
      '当前天气：雾 0℃ · 00:26:41',
    ].join('\n'),
  };
  const anchors1 = [
    makeAnchor('sys_0', 'system', sysMsg.content),
    makeAnchor('m_u1', 'user', '滴滴'),
  ];
  const p1 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, u1, tray1],
    anchors: anchors1,
    sessionScope,
    trackScope,
  });
  assert.equal(p1.applied, true);
  assert.equal(p1.mode, 'epoch_delta_replay');
  assert.equal(p1.stats.extractedNoticesCount, 1);
  assert.equal(p1.stats.deliveredNewCount, 2);
  assert.equal(p1.stats.replayedLeafCount, 0);
  assert.equal(p1.messages.length, 3, 'Turn 1 应为 [Sys, U1, Leaf_1]');
  assert.equal(p1.messages[1].content, '滴滴');
  assert.ok(p1.messages[2].content.startsWith('[系统提示:]\n'));
  assert.ok(p1.messages[2].content.includes('[系统通知]'));
  assert.ok(p1.messages[2].content.includes('文档A初版内容'));
  assert.ok(p1.messages[2].content.includes('文档B初版内容'));
  assert.ok(p1.messages[2].content.includes('00:26:41'));
  assert.ok(!p1.messages[2].content.includes('这是[VCP开发]日记本:'));
  assert.ok(p1.candidateEntries.some((e) => e.sourceKind === 'surface_leaf'), '应签发冻结瞬态叶候选');
  const rev1 = commitTurn('asst_1', 0, anchors1, p1.candidateEntries);

  // --- Turn 2: 历史仅存裸「滴滴」+ A1；新召回 B@v1 (重复) + A@v2 (改版) + C@v1 (新增) + 新时钟 ---
  const a1 = { role: 'assistant', content: '滴滴收到，本鲸在呢！' };
  const u2Raw = '摸摸鲸鱼耳朵';
  const u2 = { role: 'user', content: `${makeSystemNotice('距离上次对话已过去 2分钟')}\n\n${u2Raw}` };
  const tray2 = {
    role: 'user',
    content: [
      '[系统提示:]',
      makeRagBlock('溟月的开发', [
        { text: '文档B初版内容', path: 'file:///dev/b.txt' },
        { text: '文档A改版v2内容', path: 'file:///dev/a.txt' },
        { text: '文档C全新内容', path: 'file:///dev/c.txt' },
      ]),
      '当前天气：雾 0℃ · 00:27:55',
    ].join('\n'),
  };
  const anchors2 = [
    ...anchors1,
    makeAnchor('m_a1', 'assistant', a1.content),
    makeAnchor('m_u2', 'user', u2Raw),
  ];
  const p2 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, { role: 'user', content: '滴滴' }, a1, u2, tray2],
    anchors: anchors2,
    sessionScope,
    trackScope,
  });
  assert.equal(p2.applied, true);
  assert.equal(p2.stats.replayedLeafCount, 1, '应原位回放 Turn 1 冻结瞬态叶');
  assert.equal(p2.stats.dedupedCount, 1, 'B@v1 已在 Epoch 内交付，必须去重');
  assert.equal(p2.stats.updatedCount, 1, 'A@v2 属同路径改版，记为 update');
  assert.equal(p2.stats.deliveredNewCount, 1, 'C@v1 属新增 ΔRAG');
  assert.equal(p2.messages.length, 6, 'Turn 2 应为 [Sys, U1, Leaf_1_frozen, A1, U2, Leaf_2_delta]');
  // 核心不变量：Turn 2 的 [0..2] 与 Turn 1 100% 字节一致！
  assert.deepStrictEqual(p2.messages.slice(0, 3), p1.messages.slice(0, 3));
  assert.equal(p2.messages[4].content, u2Raw);
  assert.ok(p2.messages[5].content.includes('文档A改版v2内容'));
  assert.ok(p2.messages[5].content.includes('文档C全新内容'));
  assert.ok(!p2.messages[5].content.includes('文档B初版内容'), 'B@v1 不得重复注入 Leaf_2');
  assert.ok(p2.messages[5].content.includes('00:27:55'));
  assert.equal(p2.candidateEntries.filter((e) => e.sourceKind === 'surface_leaf').length, 1);
  commitTurn('asst_2', rev1, anchors2, p2.candidateEntries);

  // --- Epoch 重置：模拟 context_checkpoint / 主动撤销，清空旧 turn_leaf 与旧 RAG 基线后重新全量交付 ---
  const revoked = fragStore.revoke({
    sessionScope,
    trackScope,
    reason: 'context_checkpoint',
    addForgetRule: false,
  });
  assert.equal(revoked.revoked, true);
  const p3AfterReset = engine.projectSessionSurfaceRag({
    messages: [sysMsg, { role: 'user', content: '滴滴' }, a1, { role: 'user', content: u2Raw }, tray2],
    anchors: anchors2,
    sessionScope,
    trackScope,
  });
  assert.equal(p3AfterReset.applied, true);
  assert.equal(p3AfterReset.stats.replayedLeafCount, 0, 'Epoch 重置后不得回放旧冻结叶');
  assert.equal(p3AfterReset.stats.dedupedCount, 0, 'Epoch 重置后 B@v1 须允许重新交付');
  assert.equal(p3AfterReset.stats.deliveredNewCount, 3);
  assert.ok(p3AfterReset.messages[p3AfterReset.messages.length - 1].content.includes('文档B初版内容'));
});

test('①-D-3: epoch_delta_replay forgetRules 即时撤权不复活 + 门禁 fail-closed + 非法工具边界与错误块保真', () => {
  const sysMsg = { role: 'system', content: '你是溟月。' };
  const u1 = { role: 'user', content: '查一下记忆' };
  const anchors1 = [makeAnchor('sys_0', 'system', sysMsg.content), makeAnchor('m_u1', 'user', u1.content)];
  const tray1 = {
    role: 'user',
    content: `[系统提示:]\n${makeRagBlock('溟月的开发', [
      { text: '正常记忆A', path: 'file:///g/a.txt' },
      { text: '待忘掉记忆SECRET', path: 'file:///g/secret.txt' },
    ])}\n当前时间：00:30:00`,
  };

  // 1) allowInMemoryPayload=false 时 epoch_delta_replay 严格 fail-closed 零介入
  const closedEngine = createEpochEngine({ ragMode: 'epoch_delta_replay', allowInMemoryPayload: false });
  const closedRes = closedEngine.projectSessionSurfaceRag({
    messages: [sysMsg, u1, tray1],
    anchors: anchors1,
    sessionScope: 's_closed',
    trackScope: 't_closed',
  });
  assert.equal(closedRes.applied, false);
  assert.equal(closedRes.reason, 'disabled');

  // 2) Turn 1 落库后对 secret.txt 加 forgetRule → Turn 2 含 secret 的旧冻结叶必须立刻剔除、且绝不复活
  const engine = createEpochEngine({ ragMode: 'epoch_delta_replay' });
  const fragStore = engine.getFragmentStore();
  const s = 's_forget';
  const t = 't_forget';
  const p1 = engine.projectSessionSurfaceRag({ messages: [sysMsg, u1, tray1], anchors: anchors1, sessionScope: s, trackScope: t });
  const prep1 = fragStore.prepareCandidate({ sessionScope: s, trackScope: t, turnRef: 'a1', baseRevision: 0, generation: 1, anchors: anchors1, entries: p1.candidateEntries });
  fragStore.acknowledgeCommit({ sessionScope: s, trackScope: t, commitAck: { candidateRef: prep1.candidateRef, committedRevision: 1 }, responseAccepted: true });

  engine.syncClientForgetRules({
    sessionScope: s,
    forgetRules: [{ targetRef: 'file:///g/secret.txt', reason: 'user_forget' }],
  });
  const a1 = { role: 'assistant', content: '收到' };
  const u2 = { role: 'user', content: '再查一次' };
  const anchors2 = [...anchors1, makeAnchor('m_a1', 'assistant', a1.content), makeAnchor('m_u2', 'user', u2.content)];
  const p2 = engine.projectSessionSurfaceRag({
    messages: [sysMsg, u1, a1, u2, tray1],
    anchors: anchors2,
    sessionScope: s,
    trackScope: t,
  });
  const p2Joined = p2.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
  assert.equal(p2.stats.replayedLeafCount, 1, 'surface_leaf 仅含非 RAG 托盘正文，与单条 RAG 忘掉解耦保真');
  assert.ok(!p2Joined.includes('待忘掉记忆SECRET'), '被忘掉记忆绝不得在旧叶或新叶复活');
  assert.ok(p2Joined.includes('正常记忆A'));

  // 3) 末尾为 role='tool' 与损坏错误占位 RAG 块时，均 fail-closed 保真不破坏配对
  const errTray = {
    role: 'user',
    content: '[系统提示:]\n<!-- VCP_RAG_BLOCK_START {"dbName":"溟月的开发"} -->\n[Error] 检索超时\n<!-- VCP_RAG_BLOCK_END -->\n当前时间：00:31:00',
  };
  const pTool = engine.projectSessionSurfaceRag({
    messages: [
      sysMsg,
      errTray,
      u1,
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ],
    anchors: anchors1,
    sessionScope: 's_err',
    trackScope: 't_err',
  });
  assert.equal(pTool.messages[pTool.messages.length - 1].role, 'tool');
  assert.ok(pTool.messages.some((m) => typeof m.content === 'string' && m.content.includes('[Error] 检索超时')));
});

test('①-E-1: sessionSurface.ragModeOverrides 按渠道/模型白名单分流 + 非法配置 fail-closed + backendCompaction 瞬态叶识别', () => {
  const { parseConfig, resolveSessionSurfaceRagMode } = require('../modules/contextContinuity');
  const { isEphemeralSystemInjectionText } = require('../modules/backendCompaction/textPhase');

  const cfg = parseConfig({
    schemaVersion: 1,
    mode: 'observe',
    features: { sessionSurface: true, producerAdapters: true },
    sessionSurface: {
      allowInMemoryPayload: true,
      ragMode: 'tail_ephemeral',
      ragModeOverrides: [
        { id: 'stravia-local', urlPattern: 'http://127.0.0.1:23471/*', ragMode: 'epoch_delta_replay' },
        { id: 'stravia-alias', modelPattern: '*stravia*', ragMode: 'epoch_delta_replay' },
      ],
    },
  });
  assert.equal(cfg.mode, 'observe');
  assert.equal(resolveSessionSurfaceRagMode(cfg, { routeUrl: 'http://127.0.0.1:23471/v1/chat/completions', model: 'gemini-helium' }), 'epoch_delta_replay');
  assert.equal(resolveSessionSurfaceRagMode(cfg, { routeUrl: 'http://127.0.0.1:3000/v1/chat/completions', model: 'stravia/gemini-helium' }), 'epoch_delta_replay');
  assert.equal(resolveSessionSurfaceRagMode(cfg, { routeUrl: 'http://127.0.0.1:3000/v1/chat/completions', model: 'deepseek-v4.1-flash' }), 'tail_ephemeral');

  const warnings = [];
  const bad1 = parseConfig({
    schemaVersion: 1,
    mode: 'observe',
    sessionSurface: { ragModeOverrides: [{ ragMode: 'epoch_delta_replay' }] },
  }, { warn: (m) => warnings.push(m) });
  assert.equal(bad1.mode, 'off');
  assert.ok(warnings.length > 0);

  const bad2 = parseConfig({
    schemaVersion: 1,
    mode: 'observe',
    sessionSurface: { ragModeOverrides: [{ urlPattern: 'http://127.0.0.1:23471/*', ragMode: 'bogus' }] },
  });
  assert.equal(bad2.mode, 'off');

  assert.equal(isEphemeralSystemInjectionText('[系统提示:]\n[系统通知]\n——VCP系统广播通知栏——\n1. 测试\n[系统通知结束]'), true);
  assert.equal(isEphemeralSystemInjectionText('[系统提示:]\n<!-- VCP_CCE_SURFACE_LEAF -->\nbody'), true);
  assert.equal(isEphemeralSystemInjectionText('[系统通知]\n——VCP系统广播通知栏——\n用户手打伪装'), false);
});
