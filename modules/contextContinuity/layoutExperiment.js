'use strict';

/**
 * CCE P1-B — 静动态布局单变量离线对照实验器（纯内存只读，绝不写盘修改 Agent/*.txt）。
 *
 * 复用真实的 Plugin/MemoryThinkingTray/MemoryThinkingTray.js 与 fingerprint.js，
 * 对同一角色模板对比：
 *   - baseline（原布局）
 *   - move_system_info（仅把 {{VarSystemInfo}} 迁入托盘）
 *   - split_static_dynamic（静态环境画像留在 system[0]，仅秒级时钟与天气动态段入托盘）
 *   - 托盘深度单变量扫描（depth = 0 / 2 / 4）
 * 并逐项断言人格主干、工具权限宣言、托盘配对合法性与 RAG 检索区块语义不丢失。
 */

const fs = require('node:fs');
const path = require('node:path');
const trayPlugin = require('../../Plugin/MemoryThinkingTray/MemoryThinkingTray.js');
const { snapshotRequest, compareSnapshots } = require('./fingerprint');

const TRAY_START = '<---VCP记忆思维区Start--->';
const TRAY_END = '<---VCP记忆思维区End--->';
const SYS_INFO_LINE_RE = /^([^\r\n]*)\{\{VarSystemInfo\}\}([^\r\n]*)$/m;

function verifyTrayTagBalance(text) {
  let cursor = 0;
  let pairs = 0;
  while (cursor < text.length) {
    const s = text.indexOf(TRAY_START, cursor);
    const e = text.indexOf(TRAY_END, cursor);
    if (s === -1 && e === -1) break;
    if (s === -1 || (e !== -1 && e < s)) {
      return { ok: false, pairs, reason: 'stray_end' };
    }
    const bodyStart = s + TRAY_START.length;
    const end = text.indexOf(TRAY_END, bodyStart);
    const nested = text.indexOf(TRAY_START, bodyStart);
    if (end === -1 || (nested !== -1 && nested < end)) {
      return { ok: false, pairs, reason: nested !== -1 && nested < end ? 'nested_start' : 'unclosed_start' };
    }
    pairs += 1;
    cursor = end + TRAY_END.length;
  }
  return { ok: true, pairs, reason: null };
}

function moveSystemInfoIntoTray(template) {
  const match = SYS_INFO_LINE_RE.exec(template);
  if (!match) {
    throw new Error('模板中未找到 {{VarSystemInfo}} 行');
  }
  const lineText = match[0];
  const withoutLine = template.replace(SYS_INFO_LINE_RE, '').replace(/\n{3,}/g, '\n\n');
  const lastEnd = withoutLine.lastIndexOf(TRAY_END);
  if (lastEnd === -1) {
    return `${withoutLine}\n${TRAY_START}\n${lineText}\n${TRAY_END}\n`;
  }
  return `${withoutLine.slice(0, lastEnd)}${lineText}\n${withoutLine.slice(lastEnd)}`;
}

function splitStaticAndDynamicSystemInfo(template) {
  const match = SYS_INFO_LINE_RE.exec(template);
  if (!match) {
    throw new Error('模板中未找到 {{VarSystemInfo}} 行');
  }
  const prefix = match[1];
  const suffix = match[2];
  const replaced = template.replace(
    SYS_INFO_LINE_RE,
    `${prefix}{{VarSystemInfoStatic}}${suffix}`
  );
  const lastEnd = replaced.lastIndexOf(TRAY_END);
  const dynamicLine = '实时状态：{{VarSystemInfoDynamic}}';
  if (lastEnd === -1) {
    return `${replaced}\n${TRAY_START}\n${dynamicLine}\n${TRAY_END}\n`;
  }
  return `${replaced.slice(0, lastEnd)}${dynamicLine}\n${replaced.slice(lastEnd)}`;
}

function renderTemplate(template, vars) {
  return template.replace(/\{\{([A-Za-z0-9_:\u4e00-\u9fa5]+)\}\}/g, (whole, key) => {
    if (Object.prototype.hasOwnProperty.call(vars, key)) return vars[key];
    return whole;
  });
}

function flattenMessagesText(messages) {
  return messages.map((m) => {
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content.filter((p) => p?.type === 'text').map((p) => p.text).join('\n');
    }
    return '';
  }).join('\n');
}

function exactCommonPrefixBytes(strA, strB) {
  const a = Buffer.from(strA, 'utf8');
  const b = Buffer.from(strB, 'utf8');
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i++;
  return i;
}

function verifyLayoutInvariants(variantTemplate, renderedMessages, expectedTokens) {
  const balance = verifyTrayTagBalance(variantTemplate);
  const joined = flattenMessagesText(renderedMessages);
  const missingTokens = [];
  for (const token of expectedTokens) {
    if (!joined.includes(token)) missingTokens.push(token);
  }
  // 托盘搬运后输出消息中不应残留未闭合的托盘标记
  const residueBalance = verifyTrayTagBalance(joined);
  const leftoverTags = joined.includes(TRAY_START) || joined.includes(TRAY_END);
  return {
    ok: balance.ok && residueBalance.ok && !leftoverTags && missingTokens.length === 0,
    templateTrayBalanced: balance.ok,
    templateTrayPairs: balance.pairs,
    leftoverTrayTags: leftoverTags,
    missingTokens,
  };
}

function buildVariantTemplate(baseTemplate, strategy) {
  if (strategy === 'baseline') return baseTemplate;
  if (strategy === 'move_system_info') return moveSystemInfoIntoTray(baseTemplate);
  if (strategy === 'split_static_dynamic') return splitStaticAndDynamicSystemInfo(baseTemplate);
  throw new Error(`未知布局策略: ${strategy}`);
}

function buildSystemInfoVars(tick) {
  const staticPart = '当前地址是信阳，测试客户端是Vchat，系统信息是Windows_11。';
  const dynamicPart = `当前天气：雾，温度 ${tick.tempC}℃，观测时间 ${tick.obsTime}，当前时间：${tick.clock}。`;
  return {
    VarSystemInfo: `${staticPart}${dynamicPart}`,
    VarSystemInfoStatic: staticPart,
    VarSystemInfoDynamic: dynamicPart,
  };
}

function exactCommonMessagePrefixBytes(msgsA, msgsB) {
  let bytes = 0;
  const minLen = Math.min(msgsA.length, msgsB.length);
  for (let i = 0; i < minLen; i++) {
    const a = JSON.stringify(msgsA[i]);
    const b = JSON.stringify(msgsB[i]);
    if (a === b) {
      bytes += Buffer.byteLength(a, 'utf8');
      continue;
    }
    if (msgsA[i]?.role === msgsB[i]?.role && typeof msgsA[i]?.content === 'string' && typeof msgsB[i]?.content === 'string') {
      bytes += exactCommonPrefixBytes(msgsA[i].content, msgsB[i].content);
    }
    break;
  }
  return bytes;
}

async function runSingleVariant({
  name,
  strategy,
  depth,
  baseTemplate,
  commonVars,
  historyBefore,
  appendedTurn,
  tickA,
  tickB,
  expectedTokens,
  blockBytes = 1024,
}) {
  const variantTemplate = buildVariantTemplate(baseTemplate, strategy);
  const trayConfig = {
    MEMORY_THINKING_TRAY_DEPTH: depth,
    MEMORY_THINKING_TRAY_ROLE: 'user',
    MEMORY_THINKING_TRAY_MODEL_RULES: '[]',
    MEMORY_THINKING_TRAY_CACHE_BREAKPOINT: false,
    model: 'experiment-model',
  };

  const sysA = renderTemplate(variantTemplate, { ...commonVars, ...buildSystemInfoVars(tickA) });
  const sysB = renderTemplate(variantTemplate, { ...commonVars, ...buildSystemInfoVars(tickB) });

  const outA = await trayPlugin.processMessages([{ role: 'system', content: sysA }, ...historyBefore], trayConfig);
  const outB = await trayPlugin.processMessages([{ role: 'system', content: sysB }, ...historyBefore, ...appendedTurn], trayConfig);

  const reqA = { model: 'experiment-model', messages: outA };
  const reqB = { model: 'experiment-model', messages: outB };

  const snapA = snapshotRequest(reqA, { blockBytes });
  const snapB = snapshotRequest(reqB, { blockBytes });
  const diff = compareSnapshots(snapA, snapB);

  const serA = JSON.stringify(outA);
  const serB = JSON.stringify(outB);
  const exactPrefix = exactCommonPrefixBytes(serA, serB);
  const exactMsgPrefix = exactCommonMessagePrefixBytes(outA, outB);
  const bytesA = Buffer.byteLength(serA, 'utf8');

  const invA = verifyLayoutInvariants(variantTemplate, outA, expectedTokens);
  const invB = verifyLayoutInvariants(variantTemplate, outB, expectedTokens);

  const trayMsgA = outA.findIndex((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[系统提示:]\n'));
  const trayMsgB = outB.findIndex((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[系统提示:]\n'));

  return {
    name,
    strategy,
    depth,
    system0Identical: outA[0]?.content === outB[0]?.content,
    system0BytesA: Buffer.byteLength(String(outA[0]?.content || ''), 'utf8'),
    trayIndexA: trayMsgA,
    trayIndexB: trayMsgB,
    trayBytesA: trayMsgA >= 0 ? Buffer.byteLength(String(outA[trayMsgA].content), 'utf8') : 0,
    firstDiffMessageIndex: diff.firstDiff?.messageIndex ?? null,
    firstDiffChangeKind: diff.firstDiff?.changeKind ?? null,
    verifiedCommonBytes: diff.verifiedCommonBytes,
    previousComparableBytes: diff.previousComparableBytes,
    exactCommonPrefixBytes: exactPrefix,
    exactMessagePrefixBytes: exactMsgPrefix,
    totalBytesA: bytesA,
    exactPrefixRatio: Number((exactPrefix / Math.max(1, bytesA)).toFixed(4)),
    verifiedPrefixRatio: Number((diff.verifiedCommonBytes / Math.max(1, diff.previousComparableBytes)).toFixed(4)),
    messageCountA: outA.length,
    messageCountB: outB.length,
    invariantsOk: invA.ok && invB.ok,
    invariants: { turnA: invA, turnB: invB },
  };
}

async function runNovaLayoutExperiment(options = {}) {
  const novaPath = options.templatePath || path.join(__dirname, '..', '..', 'Agent', 'Nova.txt');
  const baseTemplate = options.templateContent ?? fs.readFileSync(novaPath, 'utf8');

  const commonVars = {
    VarHome: 'Vchat 测试终端',
    TarSysPrompt: '【工具协议声明】支持 VCP 工具调用与权限校验。',
    VarTeam: '团队成员：Nova、溟月',
    VarForum: '论坛模块说明',
    VCPForumLister: '[最近活跃帖子] 帖子A',
    NovaWindowBrief: '桌面窗口：编辑器',
    VarDailyNoteGuide: '日记协议说明',
    VarJEVTool: 'JEV 语义路由工具清单',
    VCPNativeToolBox: 'NativeToolBox 声明清单',
    VarRendering: '渲染指令说明',
    TarEmojiPrompt: '通用表情包说明',
    'Nova表情包': 'Nova专属表情包说明',
  };

  const historyBefore = [
    { role: 'user', content: `第一轮任务：${'分析前缀缓存稳定性。'.repeat(18)}` },
    { role: 'assistant', content: `第一轮分析：${'系统头部静态化至关重要。'.repeat(22)}` },
    { role: 'user', content: `第二轮追问：${'核对托盘深度与消息边界。'.repeat(16)}` },
    { role: 'assistant', content: `第二轮答复：${'工具配对不可拆散。'.repeat(20)}` },
    { role: 'user', content: `第三轮任务：${'准备执行单变量对照。'.repeat(14)}` },
    { role: 'assistant', content: `第三轮确认：${'保持人格与权限语义不变。'.repeat(16)}` },
  ];
  const appendedTurn = [
    { role: 'user', content: '第四轮指令：继续比较深度 0、2、4。' },
    { role: 'assistant', content: '第四轮答复：正在输出对照矩阵。' },
  ];
  const tickA = { tempC: 0, obsTime: '2026/12/19 23:48:00', clock: '2026/12/20 00:10:00' };
  const tickB = { tempC: -1, obsTime: '2026/12/20 00:05:00', clock: '2026/12/20 00:10:18' };

  const expectedTokens = [
    '你是 Nova',
    '【工具协议声明】支持 VCP 工具调用与权限校验。',
    'Nova日常的长期记忆',
    '公共知识库',
    'AI资讯',
    'JEV 语义路由工具清单',
    'NativeToolBox 声明清单',
    '当前地址是信阳',
    'Windows_11',
    '当前天气：雾',
  ];

  const matrix = [
    { name: 'V0_baseline_d3', strategy: 'baseline', depth: 3 },
    { name: 'V1_move_sysinfo_d3', strategy: 'move_system_info', depth: 3 },
    { name: 'V2_split_static_d3', strategy: 'split_static_dynamic', depth: 3 },
    { name: 'V3_split_static_d0', strategy: 'split_static_dynamic', depth: 0 },
    { name: 'V4_split_static_d2', strategy: 'split_static_dynamic', depth: 2 },
    { name: 'V5_split_static_d4', strategy: 'split_static_dynamic', depth: 4 },
  ];

  const results = [];
  for (const spec of matrix) {
    results.push(await runSingleVariant({
      ...spec,
      baseTemplate,
      commonVars,
      historyBefore,
      appendedTurn,
      tickA,
      tickB,
      expectedTokens,
    }));
  }
  return {
    template: path.basename(novaPath),
    readOnly: true,
    results,
  };
}

module.exports = {
  TRAY_START,
  TRAY_END,
  verifyTrayTagBalance,
  moveSystemInfoIntoTray,
  splitStaticAndDynamicSystemInfo,
  verifyLayoutInvariants,
  runSingleVariant,
  runNovaLayoutExperiment,
};
