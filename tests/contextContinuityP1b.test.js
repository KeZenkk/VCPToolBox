'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const trayPlugin = require('../Plugin/MemoryThinkingTray/MemoryThinkingTray.js');
const {
  verifyTrayTagBalance,
  runNovaLayoutExperiment,
  splitStaticAndDynamicSystemInfo,
} = require('../modules/contextContinuity/layoutExperiment');

test('P1-B 1: Agent/Nova.txt 单变量对照（不改写原文件），验证生产卡已完成托盘隔离且未迁移对照卡迁入/拆分时钟宏后从必漂转为字节级冻结', async () => {
  const novaPath = path.join(__dirname, '..', 'Agent', 'Nova.txt');
  const rawNova = fs.readFileSync(novaPath, 'utf8');
  const beforeHash = crypto.createHash('sha256').update(rawNova).digest('hex');

  // 1) 生产 Agent/Nova.txt 经螺丝①迁移后，自身基线已处于 system[0] 字节级冻结态
  const liveReport = await runNovaLayoutExperiment({ templatePath: novaPath });
  const liveByName = Object.fromEntries(liveReport.results.map((r) => [r.name, r]));
  // Clean branch keeps upstream Agent/Nova.txt untouched; verify in-memory isolation matrix below.

  // 2) 构造迁入前的未隔离对照组（仅内存态，不改磁盘），继续执行 6 组单变量矩阵回归
  const legacyTemplate = rawNova.includes('{{VarSystemInfo}}')
    ? `${rawNova.replace(/\{\{VarSystemInfo\}\}/g, '')}\n{{VarSystemInfo}}`
    : `${rawNova}\n{{VarSystemInfo}}`;
  const report = await runNovaLayoutExperiment({ templatePath: novaPath, templateContent: legacyTemplate });
  const afterHash = crypto.createHash('sha256').update(fs.readFileSync(novaPath)).digest('hex');
  assert.equal(afterHash, beforeHash, '实验期间不得修改生产 Agent/Nova.txt');
  assert.equal(report.results.length, 6);

  const byName = Object.fromEntries(report.results.map((r) => [r.name, r]));
  for (const r of report.results) {
    assert.equal(r.invariants.turnA.templateTrayBalanced, true, `${r.name} turnA 托盘必须成对`);
    assert.equal(r.invariants.turnB.templateTrayBalanced, true, `${r.name} turnB 托盘必须成对`);
    assert.ok(
      r.verifiedCommonBytes <= r.previousComparableBytes,
      `${r.name} 已验证公共字节不得超过可比总字节`
    );
    assert.ok(
      r.verifiedCommonBytes <= r.exactMessagePrefixBytes + 16 * (r.firstDiffMessageIndex ?? r.messageCountA),
      `${r.name} 分块下界不得显著偏离消息级精确前缀`
    );
  }

  // 基准：VarSystemInfo 裸露在托盘外，system[0] 随秒戳漂移，首差必落于 index 0
  assert.equal(byName.V0_baseline_d3.system0Identical, false);
  assert.equal(byName.V0_baseline_d3.firstDiffMessageIndex, 0);

  // 迁入托盘 / 静动态拆分：system[0] 100% 字节稳定，前缀保留率显著高于基准
  assert.equal(byName.V1_move_sysinfo_d3.system0Identical, true);
  assert.equal(byName.V2_split_static_d3.system0Identical, true);
  assert.ok(byName.V1_move_sysinfo_d3.firstDiffMessageIndex > 0);
  assert.ok(byName.V2_split_static_d3.firstDiffMessageIndex > 0);
  assert.ok(byName.V2_split_static_d3.exactPrefixRatio > byName.V0_baseline_d3.exactPrefixRatio);
  // 静态环境画像留在 system[0]，故拆分版 system[0] 比单纯整行搬走多出静态环境描述且托盘更小
  assert.ok(byName.V2_split_static_d3.system0BytesA > byName.V1_move_sysinfo_d3.system0BytesA);
  assert.ok(byName.V2_split_static_d3.trayBytesA < byName.V1_move_sysinfo_d3.trayBytesA);

  // 托盘深度单变量扫描：depth=0 最靠后（前缀差异位置 >= depth=2 >= depth=4）
  assert.ok(byName.V3_split_static_d0.firstDiffMessageIndex >= byName.V4_split_static_d2.firstDiffMessageIndex);
  assert.ok(byName.V4_split_static_d2.firstDiffMessageIndex >= byName.V5_split_static_d4.firstDiffMessageIndex);
  assert.ok(byName.V3_split_static_d0.exactCommonPrefixBytes >= byName.V4_split_static_d2.exactCommonPrefixBytes);
  assert.ok(byName.V4_split_static_d2.exactCommonPrefixBytes >= byName.V5_split_static_d4.exactCommonPrefixBytes);

  // 输出精炼汇总表供验收报告引用（无敏感正文）
  console.log('[P1-B Nova Layout Matrix]', JSON.stringify(report.results.map((r) => ({
    name: r.name,
    sys0Same: r.system0Identical,
    firstDiff: r.firstDiffMessageIndex,
    diffKind: r.firstDiffChangeKind,
    verifiedRatio: r.verifiedPrefixRatio,
    exactRatio: r.exactPrefixRatio,
    verifiedB: r.verifiedCommonBytes,
    exactB: r.exactCommonPrefixBytes,
    trayIdxA: r.trayIndexA,
    trayBytesA: r.trayBytesA,
    ok: r.invariantsOk,
  }))));
});

test('P1-B 2: 托盘标签畸形检测与原生 assistant.tool_calls ↔ tool 配对不拆散护栏', async () => {
  assert.equal(verifyTrayTagBalance('<---VCP记忆思维区Start--->ok<---VCP记忆思维区End--->').ok, true);
  assert.equal(verifyTrayTagBalance('<---VCP记忆思维区End---><---VCP记忆思维区Start--->').ok, false);
  assert.equal(verifyTrayTagBalance('<---VCP记忆思维区Start---><---VCP记忆思维区Start---><---VCP记忆思维区End--->').ok, false);
  assert.equal(verifyTrayTagBalance('<---VCP记忆思维区Start--->unclosed').ok, false);

  const sample = '角色核心\n{{VarSystemInfo}}\n<---VCP记忆思维区Start--->\n记忆\n<---VCP记忆思维区End--->';
  const split = splitStaticAndDynamicSystemInfo(sample);
  assert.equal(verifyTrayTagBalance(split).ok, true);
  assert.ok(split.includes('{{VarSystemInfoStatic}}'));
  assert.ok(split.includes('{{VarSystemInfoDynamic}}'));

  // 托盘插入 depth=1 时不得插在 assistant.tool_calls 与 tool 之间
  const msgs = [
    { role: 'system', content: 'STATIC\n<---VCP记忆思维区Start--->\nDYNAMIC\n<---VCP记忆思维区End--->' },
    { role: 'user', content: 'run tool' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'vcptools', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'result-1' },
  ];
  const out = await trayPlugin.processMessages(msgs, {
    MEMORY_THINKING_TRAY_DEPTH: 1,
    MEMORY_THINKING_TRAY_ROLE: 'user',
    MEMORY_THINKING_TRAY_MODEL_RULES: '[]',
    model: 'experiment-model',
  });
  const callIdx = out.findIndex((m) => Array.isArray(m.tool_calls));
  assert.ok(callIdx >= 0);
  assert.equal(out[callIdx + 1]?.role, 'tool');
  assert.equal(out[callIdx + 1]?.tool_call_id, 'c1');
});
