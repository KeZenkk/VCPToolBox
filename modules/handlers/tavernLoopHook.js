'use strict';

/**
 * VCPTavern 显式占位符边界钩子与工具循环按需观测模块。
 *
 * 核心铁律（Zero-Cost When Unreferenced）：
 * 1. 未在请求顶层 system 命中显式 {{VCPTavern::...}} / [[VCPTavern::...]] 占位符时，
 *    requestPreprocessorConfig.tavernInteraction 保持未激活，后续相位与工具观测 100% 零执行；
 * 2. 即使命中了纯静态预设（如 RPGMaster / dailychat），若预设中无任何工具相关规则，
 *    trackTools 仍为 false，工具循环内绝不执行 extractToolResultText 序列化或截断；
 * 3. 有规则改写消息数组时自动保留原数组上的非枚举元数据（如 OneRing 的 __oneRingMeta）。
 */

const actionEngine = require('../../Plugin/VCPTavern/actionEngine');
const MAX_RESULT_TEXT_LEN = 4000;
const MAX_ERROR_TEXT_LEN = 1000;

function preserveArrayMetadata(source, target) {
  if (!Array.isArray(source) || !Array.isArray(target) || source === target) {
    return target;
  }
  const descriptors = Object.getOwnPropertyDescriptors(source);
  for (const key of Object.keys(descriptors)) {
    if (key === 'length' || /^\d+$/.test(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(target, key)) {
      Object.defineProperty(target, key, descriptors[key]);
    }
  }
  return target;
}

function safeTruncateText(value, maxLen = MAX_RESULT_TEXT_LEN) {
  if (value === undefined || value === null) return '';
  let text = '';
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value, (k, v) => {
        if ((k === 'url' || k === 'image_url') && typeof v === 'string' && v.startsWith('data:')) {
          return '[OmittedDataUrl]';
        }
        return v;
      });
    } catch {
      text = String(value);
    }
  }
  if (!text) return '';
  if (text.length <= maxLen) return text;
  const sep = '\n...[truncated]...\n';
  if (maxLen <= sep.length + 16) return text.slice(0, maxLen);
  const budget = maxLen - sep.length;
  const tailLen = Math.floor(budget * 0.45);
  const headLen = budget - tailLen;
  return text.slice(0, headLen) + sep + text.slice(text.length - tailLen);
}

function extractToolResultText(result, maxLen = MAX_RESULT_TEXT_LEN) {
  if (!result) return '';
  if (typeof result === 'string') return safeTruncateText(result, maxLen);

  const chunks = [];
  const pushChunk = (rawText) => {
    if (!rawText) return;
    const str = String(rawText).trim();
    if (!str) return;
    chunks.push(str);
  };

  const parts = Array.isArray(result.contentForAI)
    ? result.contentForAI
    : (Array.isArray(result.content) ? result.content : null);
  if (parts) {
    for (const part of parts) {
      if (typeof part === 'string') {
        pushChunk(part);
      } else if (part && part.type === 'text' && typeof part.text === 'string') {
        pushChunk(part.text);
      }
    }
  }

  if (chunks.length === 0 && result.raw !== undefined && result.raw !== null) {
    return safeTruncateText(result.raw, maxLen);
  }
  if (chunks.length === 0 && result.error) {
    return safeTruncateText(result.error, maxLen);
  }
  return safeTruncateText(chunks.join('\n'), maxLen);
}

function buildCompactToolEvent(event) {
  if (!event || !event.name) return null;
  const resultText = typeof event.resultText === 'string'
    ? safeTruncateText(event.resultText, MAX_RESULT_TEXT_LEN)
    : (event.result !== undefined
      ? extractToolResultText(event.result, MAX_RESULT_TEXT_LEN)
      : (event.raw !== undefined ? safeTruncateText(event.raw, MAX_RESULT_TEXT_LEN) : undefined));
  return {
    name: event.name,
    args: event.args && typeof event.args === 'object' ? event.args : {},
    success: event.success !== false,
    error: event.error ? safeTruncateText(event.error, MAX_ERROR_TEXT_LEN) : null,
    resultText: resultText || undefined,
    archery: Boolean(event.archery),
  };
}

function hasHumanNarrationText(rawText, minChars = 6) {
  if (typeof rawText !== 'string' || !rawText) return false;
  const cleaned = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<<<\[TOOL_REQUEST\]>>>[\s\S]*?<<<\[END_TOOL_REQUEST\]>>>/g, '')
    .replace(/<<<\[(?:END_)?ROLE_DIVIDE_[A-Z_]+\]>>>/g, '')
    .replace(/\[\[Flowlock::[\s\S]*?\]\]/gi, '')
    .replace(/\s+/g, '')
    .trim();
  return cleaned.length >= Math.max(1, Number(minChars) || 6);
}

function isTavernToolTrackingActive(requestPreprocessorConfig) {
  return requestPreprocessorConfig?.tavernInteraction?.trackTools === true;
}

function isTavernPhaseActive(phase, requestPreprocessorConfig) {
  const normalized = String(phase || '').trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === 'turn_start') return true;
  const activePhases = requestPreprocessorConfig?.tavernInteraction?.activePhases;
  return activePhases instanceof Set && activePhases.has(normalized);
}

/**
 * 按需观测单次工具调用：仅当本请求已显式激活 VCPTavern 且预设启用了工具相关规则时执行提取与入账。
 * 未激活时第一行短路返回 null，零序列化、零对象构造。
 */
function observeTavernTool(requestPreprocessorConfig, rawEventOrFactory) {
  if (!isTavernToolTrackingActive(requestPreprocessorConfig)) {
    return null;
  }
  const raw = typeof rawEventOrFactory === 'function' ? rawEventOrFactory() : rawEventOrFactory;
  const compact = buildCompactToolEvent(raw);
  if (!compact) return null;
  const interaction = requestPreprocessorConfig.tavernInteraction;
  if (!Array.isArray(interaction.observedTools)) {
    interaction.observedTools = [];
  }
  interaction.observedTools.push(compact);
  return compact;
}

function recordObservedTool(requestPreprocessorConfig, event) {
  return observeTavernTool(requestPreprocessorConfig, event);
}

function stripEphemeralTavernBlocks(messages, requestPreprocessorConfig, pluginManager = null) {
  const records = requestPreprocessorConfig?.tavernInteraction?._ephemeralBlocks;
  if (!Array.isArray(records) || records.length === 0 || !Array.isArray(messages) || messages.length === 0) {
    return messages;
  }
  const tavernModule = pluginManager?.messagePreprocessors?.get?.('VCPTavern');
  if (typeof tavernModule?.stripEphemeralBlocks === 'function') {
    const cleaned = tavernModule.stripEphemeralBlocks(messages, requestPreprocessorConfig);
    return Array.isArray(cleaned) ? preserveArrayMetadata(messages, cleaned) : messages;
  }
  return messages;
}

async function applyTavernPhase({
  pluginManager,
  phase,
  messages,
  requestPreprocessorConfig,
  requestId = null,
  agentName = null,
  model = null,
  requestedModel = null,
  source = null,
  isFlowlock = undefined,
  recursionDepth = undefined,
  maxRecursion = undefined,
  silentLoopSteps = undefined,
  budget = undefined,
  getBudget = null,
  toolEvents = undefined,
  responseText = undefined,
  finishReason = undefined,
  loggerPrefix = '[VCP TavernPhase]',
}) {
  if (!isTavernPhaseActive(phase, requestPreprocessorConfig)) {
    return messages;
  }
  if (!pluginManager?.messagePreprocessors?.has('VCPTavern')) {
    return messages;
  }
  const tavernModule = pluginManager.messagePreprocessors.get('VCPTavern');
  const normalizedPhase = String(phase || '').trim().toLowerCase();
  if (normalizedPhase === 'turn_start') {
    const hasPendingReeval = Boolean(requestPreprocessorConfig?.tavernInteraction?._tavernMeta?.pendingTurnStartReeval);
    if (!hasPendingReeval && typeof tavernModule?.hasExplicitTrigger === 'function' && !tavernModule.hasExplicitTrigger(messages)) {
      return messages;
    }
  } else if (typeof tavernModule?.shouldRunPhase === 'function' && !tavernModule.shouldRunPhase(normalizedPhase, requestPreprocessorConfig)) {
    return messages;
  }
  try {
    const shouldResolveBudgetNow = normalizedPhase !== 'turn_start'
      && requestPreprocessorConfig?.tavernInteraction?.needsBudget !== false;
    const resolvedBudget = (budget !== undefined && budget !== null)
      ? budget
      : (shouldResolveBudgetNow && typeof getBudget === 'function' ? getBudget() : undefined);
    const lazyBudgetGetter = (
      resolvedBudget === undefined
      && normalizedPhase === 'turn_start'
      && typeof getBudget === 'function'
    ) ? getBudget : undefined;
    const compactToolEvents = Array.isArray(toolEvents)
      ? toolEvents.map(ev => (ev && ev.name && (ev.result === undefined && ev.raw === undefined)) ? ev : buildCompactToolEvent(ev)).filter(Boolean)
      : undefined;

    const prevCtx = requestPreprocessorConfig?.tavernContext || {};
    const nextConfig = {
      ...(requestPreprocessorConfig || {}),
      tavernContext: {
        ...prevCtx,
        phase: normalizedPhase,
        requestId: requestId || prevCtx.requestId || null,
        ...(agentName ? { agentName } : {}),
        model: model || prevCtx.model || null,
        requestedModel: requestedModel || prevCtx.requestedModel || prevCtx.model || null,
        source: source || prevCtx.source || 'chat',
        ...(isFlowlock !== undefined ? { isFlowlock: Boolean(isFlowlock) } : {}),
        ...(recursionDepth !== undefined ? { recursionDepth } : {}),
        ...(maxRecursion !== undefined ? { maxRecursion } : {}),
        ...(silentLoopSteps !== undefined ? { silentLoopSteps } : {}),
        ...(resolvedBudget !== undefined && resolvedBudget !== null ? { budget: resolvedBudget } : {}),
        ...(lazyBudgetGetter ? { getBudget: lazyBudgetGetter } : {}),
        ...(compactToolEvents !== undefined ? { toolEvents: compactToolEvents } : {}),
        ...(responseText !== undefined ? { responseText: String(responseText) } : {}),
        ...(finishReason !== undefined ? { finishReason: String(finishReason) } : {}),
      },
    };
    const processed = await pluginManager.executeMessagePreprocessor('VCPTavern', messages, nextConfig);
    if (Array.isArray(processed)) {
      return preserveArrayMetadata(messages, processed);
    }
    return messages;
  } catch (error) {
    console.error(`${loggerPrefix} Error in ${phase} preprocessor VCPTavern:`, error);
    return messages;
  }
}

async function applyTavernToolLoop({
  pluginManager,
  messages,
  requestPreprocessorConfig,
  requestId = null,
  model = null,
  recursionDepth = 0,
  maxRecursion = 0,
  silentLoopSteps = undefined,
  budget = null,
  getBudget = null,
  toolEvents = [],
  loggerPrefix = '[VCP ToolLoop]',
}) {
  if (!isTavernPhaseActive('tool_loop', requestPreprocessorConfig)) {
    return messages;
  }
  // 同轮 tool_loop 保持纯追加（Append-only）：不再于跳间剥离已注入的 <system-reminder>，
  // 避免切断剥离点之后的 KV 前缀尾缓存；跨轮历史由前端/OneRing 天然不含临时信封，
  // 且 backendCompaction 已自带尾部 <system-reminder> 对称剥离。
  return applyTavernPhase({
    pluginManager,
    phase: 'tool_loop',
    messages,
    requestPreprocessorConfig,
    requestId,
    model,
    recursionDepth,
    maxRecursion,
    silentLoopSteps,
    budget,
    getBudget,
    toolEvents: Array.isArray(toolEvents) ? toolEvents : [],
    loggerPrefix,
  });
}

const ALLOW_GUARD_DECISION = Object.freeze({
  blocked: false,
  reason: null,
  message: '',
  rewrittenArgs: null,
  byRules: [],
});

/**
 * 工具执行前确定性拦截/参数改写钩子（before_tool_exec 相位）。
 * 未激活该相位时第一行 O(1) 原对象短路返回，零分配、零执行。
 */
async function applyTavernBeforeToolExec({
  pluginManager,
  messages,
  requestPreprocessorConfig,
  toolName,
  args = {},
  requestId = null,
  model = null,
  recursionDepth = 0,
  maxRecursion = 0,
  loggerPrefix = '[VCP BeforeToolExec]',
}) {
  if (!isTavernPhaseActive('before_tool_exec', requestPreprocessorConfig)) {
    return ALLOW_GUARD_DECISION;
  }
  const interaction = requestPreprocessorConfig?.tavernInteraction;
  const runSingle = async () => {
    if (interaction) interaction.pendingToolGuard = null;
    await applyTavernPhase({
      pluginManager,
      phase: 'before_tool_exec',
      messages,
      requestPreprocessorConfig,
      requestId,
      model,
      recursionDepth,
      maxRecursion,
      toolEvents: [{ name: toolName, args: args && typeof args === 'object' ? args : {}, success: true }],
      loggerPrefix,
    });
    const decision = interaction?.pendingToolGuard || null;
    if (interaction) interaction.pendingToolGuard = null;
    return decision || ALLOW_GUARD_DECISION;
  };
  if (!interaction) {
    return runSingle();
  }
  const prev = interaction._beforeToolExecQueue || Promise.resolve();
  const next = prev.then(runSingle, runSingle);
  interaction._beforeToolExecQueue = next.catch(() => {});
  return next;
}

/**
 * 主回复完成后的确定性校验与状态跃迁钩子（after_response 相位）。
 * 未激活该相位时第一行 O(1) 原对象短路返回，零执行。
 */
async function applyTavernAfterResponse({
  pluginManager,
  messages,
  requestPreprocessorConfig,
  responseText = '',
  finishReason = '',
  requestId = null,
  model = null,
  loggerPrefix = '[VCP AfterResponse]',
}) {
  if (!isTavernPhaseActive('after_response', requestPreprocessorConfig)) {
    return { messages, hostSignals: [] };
  }
  const interaction = requestPreprocessorConfig?.tavernInteraction;
  const prevSignalLen = Array.isArray(interaction?.hostSignals) ? interaction.hostSignals.length : 0;
  const nextMessages = await applyTavernPhase({
    pluginManager,
    phase: 'after_response',
    messages,
    requestPreprocessorConfig,
    requestId,
    model,
    responseText,
    finishReason,
    loggerPrefix,
  });
  const hostSignals = Array.isArray(interaction?.hostSignals)
    ? interaction.hostSignals.slice(prevSignalLen)
    : [];
  return { messages: nextMessages, hostSignals };
}

function applyTavernParamOverrides(requestBody, requestPreprocessorConfig) {
  const interaction = requestPreprocessorConfig?.tavernInteraction;
  if (!interaction?.requestParamOverrides) return requestBody;
  return actionEngine.applyParamOverridesToBody(requestBody, interaction);
}

function applyTavernToolGate(tools, requestPreprocessorConfig) {
  const interaction = requestPreprocessorConfig?.tavernInteraction;
  if (!interaction?.toolGate) return tools;
  return actionEngine.filterToolsByGate(tools, interaction);
}

module.exports = {
  preserveArrayMetadata,
  extractToolResultText,
  hasHumanNarrationText,
  isTavernToolTrackingActive,
  isTavernPhaseActive,
  observeTavernTool,
  recordObservedTool,
  stripEphemeralTavernBlocks,
  applyTavernPhase,
  applyTavernToolLoop,
  applyTavernBeforeToolExec,
  applyTavernAfterResponse,
  applyTavernParamOverrides,
  applyTavernToolGate,
};
