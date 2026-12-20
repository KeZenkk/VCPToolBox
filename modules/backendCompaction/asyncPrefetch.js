'use strict';

/**
 * VCP Pure-Backend Compaction · asyncPrefetch.js
 *
 * Mode B Same-Prefix Async Prefetch Bypass:
 *   - Reuses the byte-exact outbound request body captured via `noteDispatch`
 *     (post stream_options fallback & model failover) to maximize upstream KV Cache hit rate.
 *   - Fires non-blocking background SSE streaming compaction at `triggerRatio` (default 0.70).
 *   - Only awaits in-flight prefetch once usage reaches `waitRatio` (default 0.90).
 *   - Neutralizes all 6 PR #690 hazards:
 *     1. Extracts <context_checkpoint> body and runs `sanitizeCompactionOutput` to strip <think>/forged shells.
 *     2. Integrates with `archiveStore.saveSpan` in caller so `BackendCompactionArchive` stays 100% lossless.
 *     3. Anchors snapshots by `textPhase` atomic unit hashes + `scopeSalt` (immune to dynamic system prompt drift).
 *     4. Leaves final `verifyFcPairingInvariant` & `evaluateGain` gating mandatory before adoption.
 *     5. Isolates single-attempt failures (tool_calls/HTTP/timeout/empty) without disabling sync Mode B fallback.
 *     6. Binds strictly to the active request `AbortSignal` and cancels cleanly on request end.
 */

const { promptTokensFromUsage } = require('../contextBudget.js');
const {
    segmentAtomicUnits,
    replayUnitAltKey,
} = require('./textPhase.js');
const {
    V2_HARD_RULES_HEADER,
    normalizeBaseApiUrl,
    sanitizeCompactionOutput,
    isCapacityRejection,
} = require('./llmClient.js');

const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const DEFAULT_TIMEOUT_MS = 180000;
const DEFAULT_MAX_PER_REPLY = 2;

function setSafeErrorCode(err, code) {
    if (!err || (typeof err !== 'object' && typeof err !== 'function') || !code) return err;
    try {
        Object.defineProperty(err, 'code', {
            value: code,
            writable: true,
            configurable: true,
            enumerable: true,
        });
    } catch {
        try {
            err.code = code;
        } catch {
            // Ignore read-only native DOMException.code getters on Node 20/22+
        }
    }
    return err;
}

function createPrefetchError(message, code, extra = {}) {
    const err = new Error(message || '异步预压缩失败');
    if (extra.name) err.name = extra.name;
    if (extra.cause !== undefined) err.cause = extra.cause;
    if (code) setSafeErrorCode(err, code);
    if (extra.status !== undefined) err.status = extra.status;
    if (extra.capacityRejected !== undefined) err.capacityRejected = extra.capacityRejected;
    return err;
}

function extractCacheReadTokens(usage) {
    if (!usage || typeof usage !== 'object') return null;
    const candidates = [
        usage?.prompt_tokens_details?.cached_tokens,
        usage?.input_tokens_details?.cached_tokens,
        usage?.cache_read_input_tokens,
        usage?.prompt_cache_hit_tokens,
        usage?.cached_tokens,
    ];
    for (const raw of candidates) {
        const n = Number(raw);
        if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return null;
}

function extractCompletionTokens(usage) {
    if (!usage || typeof usage !== 'object') return null;
    const candidates = [
        usage.completion_tokens,
        usage.output_tokens,
    ];
    for (const raw of candidates) {
        const n = Number(raw);
        if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return null;
}

function extractPrefetchUsage(usage) {
    const promptTokens = promptTokensFromUsage(usage);
    const cacheReadTokens = extractCacheReadTokens(usage);
    const completionTokens = extractCompletionTokens(usage);
    let cacheHitRate = null;
    if (promptTokens !== null && promptTokens > 0 && cacheReadTokens !== null) {
        cacheHitRate = Math.round(Math.min(1, Math.max(0, cacheReadTokens / promptTokens)) * 10000) / 10000;
    }
    return {
        promptTokens,
        cacheReadTokens,
        completionTokens,
        cacheHitRate,
    };
}

function sanitizeBoundaryExcerpt(text, maxChars = 120) {
    const cleaned = String(text || '')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
    if (!cleaned) return '';
    if (cleaned.length <= maxChars) return cleaned;
    return `${cleaned.slice(0, maxChars - 1)}…`;
}

function buildPrefetchScopeBoundary({ dispatchedUnits = [], dispatchStart = 0, dispatchEnd = 0, targetUnits = [] } = {}) {
    const totalDispatched = Array.isArray(dispatchedUnits) ? dispatchedUnits.length : 0;
    const targetList = Array.isArray(targetUnits) && targetUnits.length > 0
        ? targetUnits
        : (Array.isArray(dispatchedUnits) ? dispatchedUnits.slice(dispatchStart, dispatchEnd) : []);
    const firstUnit = targetList[0] || null;
    const lastUnit = targetList[targetList.length - 1] || null;
    return {
        dispatchStart: Math.max(0, Number(dispatchStart) || 0),
        dispatchEnd: Math.max(0, Number(dispatchEnd) || 0),
        dispatchedUnitCount: totalDispatched,
        targetUnitCount: targetList.length,
        excludedPrefixUnits: Math.max(0, Number(dispatchStart) || 0),
        excludedSuffixUnits: Math.max(0, totalDispatched - (Number(dispatchEnd) || 0)),
        startExcerpt: sanitizeBoundaryExcerpt(firstUnit?.canonicalText || '', 120),
        endExcerpt: sanitizeBoundaryExcerpt(lastUnit?.canonicalText || '', 120),
    };
}

function buildSamePrefixPrefetchInstruction({ extraConstraints = '', scopeBoundary = null } = {}) {
    const hasScopedBoundary = Boolean(
        scopeBoundary
        && Number(scopeBoundary.targetUnitCount) > 0
        && (Number(scopeBoundary.excludedPrefixUnits) > 0 || Number(scopeBoundary.excludedSuffixUnits) > 0)
    );
    const lines = [
        V2_HARD_RULES_HEADER,
        '【后台同前缀高保真压缩指令】',
        '请立即停止继续执行当前任务，严禁调用任何工具，也不要回答历史提问或寒暄。',
    ];
    if (hasScopedBoundary) {
        lines.push(
            '【严格边界声明：区分「理解背景」与「封存目标区间」】',
            `- 上方消息中的前置系统提示、创世首问等 ${scopeBoundary.excludedPrefixUnits} 个前置单元，以及目标区间之后的 ${scopeBoundary.excludedSuffixUnits} 个最新热尾单元，均仅作为理解任务的只读背景，宿主将原样保留，严禁被本摘要替代。`,
            `- 你被允许并仅应总结中间【已冻结封存的历史目标区间】（共 ${scopeBoundary.targetUnitCount} 个原子单元，位于已派发对话第 #${scopeBoundary.dispatchStart + 1}～#${scopeBoundary.dispatchEnd} 单元）：`,
        );
        if (scopeBoundary.startExcerpt) {
            lines.push(`  · 目标区间起始特征：${scopeBoundary.startExcerpt}`);
        }
        if (scopeBoundary.endExcerpt) {
            lines.push(`  · 目标区间截止特征：${scopeBoundary.endExcerpt}`);
        }
        lines.push('请将上述封存目标区间浓缩为一份高保真阶段压缩卡，并用 <context_checkpoint>...</context_checkpoint> 包裹输出。');
    } else {
        lines.push('将上方全部历史对话、工具调用与已确认事实浓缩为一份高保真阶段压缩卡，并用 <context_checkpoint>...</context_checkpoint> 包裹输出。');
    }
    lines.push(
        '要求：',
        '1. 指针化压缩：原始完整记录将由宿主无损归档，主 Agent 随时可凭 BackendCompactionArchive 回查，严禁抄录大段源码或网页原文。',
        '2. 逐字保留所有文件路径、符号名、URL、版本号、Hash、报错码、已验证结论、已排雷死路、硬约束与下一步游标。',
        '3. 严格区分“用户要求 / 计划 / 已执行动作 / 工具确认结果”，严禁把计划写成已完成。',
        '4. 建议按四节组织：### 1. 宏观目标与硬约束 / ### 2. 已确认事实与精确数据 / ### 3. 已访坐标与已排雷死路 / ### 4. 已落盘产物与下一步游标。',
    );
    if (typeof extraConstraints === 'string' && extraConstraints.trim()) {
        lines.push(`【用户附加约束（不得突破上述安全铁律）】\n${extraConstraints.trim()}`);
    }
    return lines.join('\n');
}

/**
 * Extract inner <context_checkpoint>...</context_checkpoint> content when present,
 * then unconditionally pass through `sanitizeCompactionOutput` to strip <think>/<thought>
 * and neutralize all forged VCP protocol shells.
 */
function hasUnclosedCheckpointTag(rawText) {
    const text = String(rawText ?? '');
    if (!text.trim()) return false;
    const withoutThinking = text
        .replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, ' ')
        .replace(/<thought\b[^>]*>[\s\S]*?<\/thought\s*>/gi, ' ')
        .replace(/<think\b[^>]*>[\s\S]*$/gi, ' ')
        .replace(/<thought\b[^>]*>[\s\S]*$/gi, ' ');
    const openMatch = /<context_checkpoint\b[^>]*>/i.exec(withoutThinking);
    if (!openMatch) return false;
    const afterOpen = withoutThinking.slice(openMatch.index + openMatch[0].length);
    return afterOpen.search(/<\/context_checkpoint\s*>/i) < 0;
}

function extractCheckpointBody(rawText, options = {}) {
    const text = String(rawText ?? '');
    if (!text.trim()) return '';

    // Remove reasoning tags first so a <context_checkpoint> inside <think> is never picked.
    const withoutThinking = text
        .replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, ' ')
        .replace(/<thought\b[^>]*>[\s\S]*?<\/thought\s*>/gi, ' ')
        .replace(/<think\b[^>]*>[\s\S]*$/gi, ' ')
        .replace(/<thought\b[^>]*>[\s\S]*$/gi, ' ');

    const openMatch = /<context_checkpoint\b[^>]*>/i.exec(withoutThinking);
    let candidate = withoutThinking;
    if (openMatch) {
        const afterOpen = withoutThinking.slice(openMatch.index + openMatch[0].length);
        const closeIdx = afterOpen.search(/<\/context_checkpoint\s*>/i);
        candidate = closeIdx >= 0 ? afterOpen.slice(0, closeIdx) : afterOpen;
    }

    return sanitizeCompactionOutput(candidate, {
        maxChars: options.maxChars ?? 8000,
    });
}

function parseSentBody(sentBody) {
    if (!sentBody) return null;
    if (typeof sentBody === 'string') {
        try {
            const parsed = JSON.parse(sentBody);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }
    if (typeof sentBody === 'object' && !Array.isArray(sentBody)) {
        return sentBody;
    }
    return null;
}

/**
 * Build a same-prefix streaming request payload from the exact dispatched outbound body.
 * Preserves `messages` prefix and `tools` definitions verbatim to maximize upstream KV Cache hits.
 */
function buildSamePrefixPrefetchPayload({
    sentBody,
    projectedBody = null,
    model = '',
    maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
    extraConstraints = '',
    scopeBoundary = null,
} = {}) {
    const parsed = parseSentBody(sentBody);
    if (!parsed || !Array.isArray(parsed.messages) || parsed.messages.length === 0) {
        return null;
    }
    const targetModel = String(model || parsed.model || '').trim();
    if (!targetModel) return null;

    const baseMessages = parsed.messages;
    if (!Array.isArray(baseMessages) || baseMessages.length === 0) {
        return null;
    }

    const cloned = { ...parsed };
    cloned.model = targetModel;
    cloned.messages = [
        ...baseMessages,
        {
            role: 'user',
            content: buildSamePrefixPrefetchInstruction({ extraConstraints, scopeBoundary }),
        },
    ];
    cloned.stream = true;
    cloned.max_tokens = Math.max(512, Math.min(32768, Math.floor(Number(maxOutputTokens) || DEFAULT_MAX_OUTPUT_TOKENS)));
    cloned.temperature = 0.1;
    // Remove fields that conflict with single-choice streaming text compaction.
    delete cloned.n;
    delete cloned.max_completion_tokens;
    // Preserve `stream_options` only if present on the actual dispatched body (respecting fallback).
    if (parsed.stream_options && typeof parsed.stream_options === 'object') {
        cloned.stream_options = { ...parsed.stream_options };
    }
    return cloned;
}

/**
 * Fidelity-first isolated bounded prefetch payload:
 * Used when same-prefix dispatch coverage cannot be uniquely proved (e.g. duplicate
 * ambiguous segments or missing dispatch prefix). Sends ONLY the explicitly frozen
 * historical target units plus a minimal read-only genesis background.
 */
function buildIsolatedBoundedPrefetchPayload({
    targetUnits = [],
    genesisText = '',
    model = '',
    maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
    extraConstraints = '',
} = {}) {
    const targetModel = String(model || '').trim();
    if (!targetModel || !Array.isArray(targetUnits) || targetUnits.length === 0) {
        return null;
    }
    const blocks = targetUnits.map((u, idx) => (
        `<<<[SEALED_UNIT #${idx + 1} · ${u.kind || 'unit'}]>>>\n${String(u.canonicalText || '').trim()}\n<<<[END_SEALED_UNIT #${idx + 1}]>>>`
    ));
    const userSections = [];
    if (typeof genesisText === 'string' && genesisText.trim()) {
        userSections.push(`【只读任务背景（创世首问，严禁替代或改写）】\n${genesisText.trim().slice(0, 1200)}`);
    }
    userSections.push(
        `【待封存目标历史区间（共 ${targetUnits.length} 个完整原子单元，严格仅总结下方区间）】\n\n${blocks.join('\n\n')}`,
    );
    const sysLines = [
        V2_HARD_RULES_HEADER,
        '【后台独立边界高保真压缩器】',
        '严禁调用任何工具；严格仅总结用户消息中【待封存目标历史区间】内的已确认事实，并以 <context_checkpoint>...</context_checkpoint> 包裹输出。',
        '1. 指针化压缩：完整原文已无损归档，严禁抄录大段源码或日志。',
        '2. 逐字保留路径、符号名、URL、Hash、报错码、已验证结论、已排雷死路与下一步游标。',
        '3. 严格区分计划与已执行确认结果。',
    ];
    if (typeof extraConstraints === 'string' && extraConstraints.trim()) {
        sysLines.push(`【用户附加约束（不得突破安全铁律）】\n${extraConstraints.trim()}`);
    }
    return {
        model: targetModel,
        stream: true,
        temperature: 0.1,
        max_tokens: Math.max(512, Math.min(32768, Math.floor(Number(maxOutputTokens) || DEFAULT_MAX_OUTPUT_TOKENS))),
        messages: [
            { role: 'system', content: sysLines.join('\n') },
            { role: 'user', content: userSections.join('\n\n') },
        ],
    };
}

function parseSseDataPayload(jsonStr, state) {
    let chunk;
    try {
        chunk = JSON.parse(jsonStr);
    } catch {
        return;
    }
    if (!chunk || typeof chunk !== 'object') return;
    if (chunk.usage && typeof chunk.usage === 'object') {
        state.usage = chunk.usage;
    }
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    for (const choice of choices) {
        if (!choice || typeof choice !== 'object') continue;
        const delta = choice.delta && typeof choice.delta === 'object' ? choice.delta : null;
        const message = choice.message && typeof choice.message === 'object' ? choice.message : null;
        const finishReason = String(choice.finish_reason || '').toLowerCase();

        if (
            (delta && ((Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) || delta.function_call))
            || (message && ((Array.isArray(message.tool_calls) && message.tool_calls.length > 0) || message.function_call))
            || finishReason === 'tool_calls'
            || finishReason === 'function_call'
        ) {
            state.toolCallDetected = true;
            return;
        }

        if (delta) {
            if (typeof delta.content === 'string') {
                state.contentParts.push(delta.content);
            } else if (Array.isArray(delta.content)) {
                for (const part of delta.content) {
                    if (typeof part === 'string') state.contentParts.push(part);
                    else if (part && typeof part.text === 'string') state.contentParts.push(part.text);
                }
            }
        } else if (message) {
            if (typeof message.content === 'string') {
                state.contentParts.push(message.content);
            } else if (Array.isArray(message.content)) {
                for (const part of message.content) {
                    if (typeof part === 'string') state.contentParts.push(part);
                    else if (part && typeof part.text === 'string') state.contentParts.push(part.text);
                }
            }
        }
        if (finishReason) state.finishReason = finishReason;
    }
}

function processSseBuffer(buffer, state, flushAll = false) {
    let rest = buffer;
    while (true) {
        const nlIdx = rest.indexOf('\n');
        if (nlIdx < 0) {
            if (!flushAll) break;
        }
        const rawLine = nlIdx >= 0 ? rest.slice(0, nlIdx) : rest;
        rest = nlIdx >= 0 ? rest.slice(nlIdx + 1) : '';
        const line = rawLine.replace(/\r$/, '').trim();
        if (!line || line.startsWith(':')) {
            if (flushAll && !rest) break;
            continue;
        }
        if (line.startsWith('data:')) {
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') {
                if (flushAll && !rest) break;
                continue;
            }
            parseSseDataPayload(payload, state);
            if (state.toolCallDetected) return '';
        }
        if (flushAll && !rest) break;
    }
    return rest;
}

async function consumeSsePrefetchResponse(response, { abortController = null } = {}) {
    const state = {
        contentParts: [],
        usage: null,
        finishReason: '',
        toolCallDetected: false,
    };

    const contentType = typeof response?.headers?.get === 'function'
        ? String(response.headers.get('content-type') || '').toLowerCase()
        : '';

    const body = response?.body;
    const isJsonFallback = contentType.includes('application/json') && !contentType.includes('text/event-stream');

    if (isJsonFallback || !body) {
        const rawText = typeof response?.text === 'function' ? await response.text() : '';
        const trimmed = rawText.trim();
        if (trimmed.startsWith('{')) {
            parseSseDataPayload(trimmed, state);
        } else {
            processSseBuffer(rawText, state, true);
        }
        if (state.toolCallDetected) {
            throw createPrefetchError('异步预压缩模型尝试调用工具，已中止本次预跑', 'PREFETCH_TOOL_CALL_REJECTED');
        }
        return {
            rawText: state.contentParts.join(''),
            usage: state.usage,
            finishReason: state.finishReason,
        };
    }

    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    if (typeof body.getReader === 'function') {
        const reader = body.getReader();
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
                buffer = processSseBuffer(buffer, state, false);
                if (state.toolCallDetected) {
                    try { await reader.cancel(); } catch { /* ignore */ }
                    if (abortController) {
                        try { abortController.abort(); } catch { /* ignore */ }
                    }
                    throw createPrefetchError('异步预压缩模型尝试调用工具，已中止本次预跑', 'PREFETCH_TOOL_CALL_REJECTED');
                }
            }
            buffer += decoder.decode();
            processSseBuffer(buffer, state, true);
        } finally {
            try { reader.releaseLock(); } catch { /* ignore */ }
        }
    } else if (typeof body[Symbol.asyncIterator] === 'function') {
        for await (const chunk of body) {
            buffer += typeof chunk === 'string'
                ? chunk
                : (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : decoder.decode(chunk, { stream: true }));
            buffer = processSseBuffer(buffer, state, false);
            if (state.toolCallDetected) {
                if (typeof body.destroy === 'function') {
                    try { body.destroy(); } catch { /* ignore */ }
                }
                if (abortController) {
                    try { abortController.abort(); } catch { /* ignore */ }
                }
                throw createPrefetchError('异步预压缩模型尝试调用工具，已中止本次预跑', 'PREFETCH_TOOL_CALL_REJECTED');
            }
        }
        processSseBuffer(buffer, state, true);
    } else if (typeof response.text === 'function') {
        const rawText = await response.text();
        processSseBuffer(rawText, state, true);
    }

    if (state.toolCallDetected) {
        throw createPrefetchError('异步预压缩模型尝试调用工具，已中止本次预跑', 'PREFETCH_TOOL_CALL_REJECTED');
    }

    return {
        rawText: state.contentParts.join(''),
        usage: state.usage,
        finishReason: state.finishReason,
    };
}

async function runSamePrefixPrefetch({
    apiUrl,
    apiKey,
    sentBody,
    projectedBody = null,
    targetUnits = null,
    genesisText = '',
    prefetchMode = 'same-prefix-sealed',
    scopeBoundary = null,
    model = '',
    maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
    maxOutputChars = 8000,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal = null,
    extraConstraints = '',
    fetchImpl = null,
    now = () => Date.now(),
} = {}) {
    const startedAt = now();
    const endpoint = normalizeBaseApiUrl(apiUrl);
    if (!endpoint || !apiKey) {
        throw createPrefetchError('异步预压缩缺少 API 端点或凭证', 'PREFETCH_UNCONFIGURED');
    }
    const effectiveMode = prefetchMode === 'isolated-bounded' ? 'isolated-bounded' : 'same-prefix-sealed';
    const payload = effectiveMode === 'isolated-bounded'
        ? buildIsolatedBoundedPrefetchPayload({
            targetUnits,
            genesisText,
            model,
            maxOutputTokens,
            extraConstraints,
        })
        : buildSamePrefixPrefetchPayload({
            sentBody,
            projectedBody,
            model,
            maxOutputTokens,
            extraConstraints,
            scopeBoundary,
        });
    if (!payload) {
        throw createPrefetchError('异步预压缩缺少有效出站请求体前缀', 'PREFETCH_INVALID_PAYLOAD');
    }
    const doFetch = fetchImpl || globalThis.fetch;
    if (typeof doFetch !== 'function') {
        throw createPrefetchError('当前运行环境缺少 fetch 实现', 'PREFETCH_FETCH_UNAVAILABLE');
    }
    if (signal?.aborted) {
        throw createPrefetchError('异步预压缩已随主请求取消', 'PREFETCH_ABORTED', {
            name: 'AbortError',
            cause: signal.reason,
        });
    }

    const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Math.floor(Number(timeoutMs))
        : DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    let timedOut = false;
    let timer = null;
    let rejectExternal = null;

    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            timedOut = true;
            const err = createPrefetchError(`异步预压缩超时（${effectiveTimeoutMs}ms）`, 'PREFETCH_TIMEOUT', {
                name: 'AbortError',
            });
            controller.abort(err);
            reject(err);
        }, effectiveTimeoutMs);
    });

    const externalAbortPromise = signal
        ? new Promise((_, reject) => {
            rejectExternal = reject;
        })
        : null;

    const onExternalAbort = () => {
        const err = createPrefetchError('异步预压缩已随主请求取消', 'PREFETCH_ABORTED', {
            name: 'AbortError',
            cause: signal?.reason,
        });
        controller.abort(err);
        if (rejectExternal) rejectExternal(err);
    };
    if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });

    const raceWithDeadline = pending => {
        const racers = [pending, timeoutPromise];
        if (externalAbortPromise) racers.push(externalAbortPromise);
        return Promise.race(racers);
    };

    try {
        const resp = await raceWithDeadline(Promise.resolve().then(() => doFetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'text/event-stream',
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(payload),
            signal: controller.signal,
        })));

        if (signal?.aborted) {
            throw createPrefetchError('异步预压缩已随主请求取消', 'PREFETCH_ABORTED', {
                name: 'AbortError',
                cause: signal.reason,
            });
        }
        if (timedOut) {
            throw createPrefetchError(`异步预压缩超时（${effectiveTimeoutMs}ms）`, 'PREFETCH_TIMEOUT', {
                name: 'AbortError',
            });
        }
        if (!resp.ok) {
            const errBody = typeof resp.text === 'function' ? await raceWithDeadline(resp.text()) : '';
            throw createPrefetchError(`异步预压缩 HTTP ${resp.status}: ${String(errBody || '').slice(0, 240)}`, `PREFETCH_HTTP_${resp.status}`, {
                status: resp.status,
                capacityRejected: isCapacityRejection(resp.status, errBody),
            });
        }

        const streamed = await raceWithDeadline(consumeSsePrefetchResponse(resp, { abortController: controller }));
        const finishReason = String(streamed.finishReason || '').trim().toLowerCase();
        if (finishReason === 'length' || finishReason === 'max_tokens') {
            throw createPrefetchError(
                `异步预压缩输出达到长度上限被截断（finish_reason=${finishReason}），拒绝冒充完整结果`,
                'PREFETCH_OUTPUT_TRUNCATED'
            );
        }
        if (hasUnclosedCheckpointTag(streamed.rawText)) {
            throw createPrefetchError(
                '异步预压缩 <context_checkpoint> 标签未闭合（输出不完整），拒绝采纳',
                'PREFETCH_INCOMPLETE_CHECKPOINT'
            );
        }
        const summaryText = extractCheckpointBody(streamed.rawText, { maxChars: maxOutputChars });
        if (!summaryText) {
            throw createPrefetchError('异步预压缩输出经净化后为空', 'PREFETCH_EMPTY_AFTER_SANITIZE');
        }

        const usageMetrics = extractPrefetchUsage(streamed.usage);
        return {
            model: payload.model,
            prefetchMode: effectiveMode,
            scopeBoundary: scopeBoundary || null,
            summaryText,
            finishReason,
            usage: streamed.usage,
            ...usageMetrics,
            durationMs: Math.max(0, now() - startedAt),
        };
    } catch (error) {
        if (timedOut) {
            throw createPrefetchError(`异步预压缩超时（${effectiveTimeoutMs}ms）`, 'PREFETCH_TIMEOUT', {
                name: 'AbortError',
                cause: error,
            });
        }
        if (signal?.aborted) {
            throw createPrefetchError('异步预压缩已随主请求取消', 'PREFETCH_ABORTED', {
                name: 'AbortError',
                cause: error,
            });
        }
        throw error;
    } finally {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onExternalAbort);
    }
}

function findUniqueContiguousMatch(units, targetKeys, { endLimit = units.length, keyFn = u => u.unitHash, allowProtected = false } = {}) {
    if (!Array.isArray(units) || !Array.isArray(targetKeys) || targetKeys.length === 0) {
        return { match: null, ambiguous: false };
    }
    const upper = Math.min(units.length, Math.max(0, endLimit));
    const len = targetKeys.length;
    if (upper < len) return { match: null, ambiguous: false };

    let firstMatch = null;
    for (let start = 0; start <= upper - len; start += 1) {
        let matched = true;
        for (let k = 0; k < len; k += 1) {
            const u = units[start + k];
            if (!u) {
                matched = false;
                break;
            }
            if (!allowProtected && (u.protected || u.isGenesisPin || u.hasMedia)) {
                matched = false;
                break;
            }
            if (keyFn(u) !== targetKeys[k]) {
                matched = false;
                break;
            }
        }
        if (matched) {
            if (firstMatch) {
                return { match: null, ambiguous: true };
            }
            firstMatch = { start, end: start + len };
        }
    }
    return { match: firstMatch, ambiguous: false };
}

/**
 * Prove that a target unit slice (or its maximal contiguous prefix) was actually present
 * and uniquely identifiable inside the dispatched `sentBody.messages`.
 * Prevents async prefetch from ever replacing newer units that the prefetch model never saw.
 */
function verifyDispatchCoverage({ sentBody, targetUnits, store = null, scopeSalt = '' } = {}) {
    const parsed = parseSentBody(sentBody);
    if (!parsed || !Array.isArray(parsed.messages) || parsed.messages.length === 0) {
        return { ok: false, reason: 'invalid-sent-body', coveredCount: 0, fullMatch: false };
    }
    if (!Array.isArray(targetUnits) || targetUnits.length === 0) {
        return { ok: false, reason: 'empty-target-units', coveredCount: 0, fullMatch: false };
    }
    const dispatchedUnits = segmentAtomicUnits(parsed.messages, { store, scopeKey: scopeSalt });
    if (!dispatchedUnits.length) {
        return { ok: false, reason: 'empty-dispatched-units', coveredCount: 0, fullMatch: false };
    }

    const fullPrimaryKeys = targetUnits.map(u => u.unitHash);
    const fullAltKeys = targetUnits.map(u => replayUnitAltKey(u));
    const hasDistinctAlt = fullAltKeys.some((k, idx) => k && k !== fullPrimaryKeys[idx]);

    let sawAmbiguous = false;
    for (let prefixLen = targetUnits.length; prefixLen >= 1; prefixLen -= 1) {
        const pKeys = fullPrimaryKeys.slice(0, prefixLen);
        const primary = findUniqueContiguousMatch(dispatchedUnits, pKeys, {
            endLimit: dispatchedUnits.length,
            keyFn: u => u.unitHash,
            allowProtected: false,
        });
        if (primary.ambiguous) {
            sawAmbiguous = true;
            continue;
        }
        if (primary.match) {
            const coveredSlice = targetUnits.slice(0, prefixLen);
            return {
                ok: true,
                ambiguous: false,
                fullMatch: prefixLen === targetUnits.length,
                coveredCount: prefixLen,
                dispatchStart: primary.match.start,
                dispatchEnd: primary.match.end,
                dispatchedUnitCount: dispatchedUnits.length,
                matchedBy: 'primary',
                coveredUnitHashes: pKeys,
                coveredAltUnitHashes: hasDistinctAlt ? fullAltKeys.slice(0, prefixLen) : null,
                scopeBoundary: buildPrefetchScopeBoundary({
                    dispatchedUnits,
                    dispatchStart: primary.match.start,
                    dispatchEnd: primary.match.end,
                    targetUnits: coveredSlice,
                }),
            };
        }
        if (hasDistinctAlt) {
            const aKeys = fullAltKeys.slice(0, prefixLen);
            const alt = findUniqueContiguousMatch(dispatchedUnits, aKeys, {
                endLimit: dispatchedUnits.length,
                keyFn: u => replayUnitAltKey(u),
                allowProtected: false,
            });
            if (alt.ambiguous) {
                sawAmbiguous = true;
                continue;
            }
            if (alt.match) {
                const coveredSlice = targetUnits.slice(0, prefixLen);
                return {
                    ok: true,
                    ambiguous: false,
                    fullMatch: prefixLen === targetUnits.length,
                    coveredCount: prefixLen,
                    dispatchStart: alt.match.start,
                    dispatchEnd: alt.match.end,
                    dispatchedUnitCount: dispatchedUnits.length,
                    matchedBy: 'alt',
                    coveredUnitHashes: pKeys,
                    coveredAltUnitHashes: aKeys,
                    scopeBoundary: buildPrefetchScopeBoundary({
                        dispatchedUnits,
                        dispatchStart: alt.match.start,
                        dispatchEnd: alt.match.end,
                        targetUnits: coveredSlice,
                    }),
                };
            }
        }
    }

    return {
        ok: false,
        ambiguous: sawAmbiguous,
        reason: sawAmbiguous ? 'dispatch-anchor-ambiguous' : 'dispatch-coverage-mismatch',
        coveredCount: 0,
        fullMatch: false,
        scopeBoundary: null,
    };
}

/**
 * Find the matching unit slice in current `units` corresponding to a prefetched snapshot's
 * anchor unit hashes. Rejects ambiguous (duplicate) matches to prevent replacing the wrong span.
 */
function findMatchingPrefetchSpan(units, anchorUnitHashes, { endLimit = units.length, altAnchorUnitHashes = null } = {}) {
    if (!Array.isArray(units) || !Array.isArray(anchorUnitHashes) || anchorUnitHashes.length === 0) {
        return null;
    }
    const primary = findUniqueContiguousMatch(units, anchorUnitHashes, {
        endLimit,
        keyFn: u => u.unitHash,
        allowProtected: false,
    });
    if (primary.ambiguous) return null;
    if (primary.match) {
        return { ...primary.match, matchedBy: 'primary' };
    }

    if (Array.isArray(altAnchorUnitHashes) && altAnchorUnitHashes.length === anchorUnitHashes.length) {
        const alt = findUniqueContiguousMatch(units, altAnchorUnitHashes, {
            endLimit,
            keyFn: u => replayUnitAltKey(u),
            allowProtected: false,
        });
        if (alt.ambiguous) return null;
        if (alt.match) {
            return { ...alt.match, matchedBy: 'alt' };
        }
    }
    return null;
}

/**
 * Per-request async prefetch state controller.
 * Bound to a requestContext (`reqCtx.prefetch`) inside the compaction engine.
 */
function createPrefetchState({ now = () => Date.now() } = {}) {
    return {
        status: 'idle', // 'idle' | 'running' | 'ready' | 'failed' | 'adopted' | 'cancelled'
        attempts: 0,
        activeController: null,
        activePromise: null,
        scopeSalt: '',
        anchorUnitHashes: [],
        altAnchorUnitHashes: null,
        coverageProof: null,
        scopeBoundary: null,
        prefetchMode: 'same-prefix-sealed',
        frozenDispatchSeq: 0,
        model: '',
        summaryText: '',
        promptTokens: null,
        cacheReadTokens: null,
        completionTokens: null,
        cacheHitRate: null,
        durationMs: null,
        errorCode: '',
        errorMessage: '',
        waited: false,
        adopted: false,
        detached: false,
        carriedFromPrevious: false,
        persistedInStore: false,
        detachSignal: null,
        persistMeta: null,
        startedAt: 0,
        finishedAt: 0,
        now,
    };
}

function detachPrefetchSignal(state) {
    if (!state) return false;
    if (typeof state.detachSignal === 'function') {
        try {
            state.detachSignal();
        } catch {
            // ignore
        }
        state.detachSignal = null;
    }
    state.detached = true;
    return true;
}

function cancelPrefetchState(state, reason = 'request-finished') {
    if (!state) return;
    if (typeof state.detachSignal === 'function') {
        try {
            state.detachSignal();
        } catch {
            // ignore
        }
        state.detachSignal = null;
    }
    if (state.activeController) {
        try {
            state.activeController.abort(createPrefetchError(`异步预压缩已取消 (${reason})`, 'PREFETCH_CANCELLED', { name: 'AbortError' }));
        } catch {
            // ignore
        }
        state.activeController = null;
    }
    if (state.status === 'running') {
        state.status = 'cancelled';
        state.errorCode = 'PREFETCH_CANCELLED';
        state.finishedAt = state.now();
    }
    state.activePromise = null;
}

function startPrefetchJob(state, {
    apiUrl,
    apiKey,
    sentBody,
    projectedBody = null,
    targetUnits = null,
    genesisText = '',
    prefetchMode = 'same-prefix-sealed',
    scopeBoundary = null,
    frozenDispatchSeq = 0,
    model = '',
    scopeSalt = '',
    anchorUnitHashes = [],
    altAnchorUnitHashes = null,
    coverageProof = null,
    persistMeta = null,
    maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
    maxOutputChars = 8000,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxPerReply = DEFAULT_MAX_PER_REPLY,
    signal = null,
    extraConstraints = '',
    fetchImpl = null,
} = {}) {
    if (!state) return false;
    const cap = Math.max(1, Math.min(10, Math.floor(Number(maxPerReply) || DEFAULT_MAX_PER_REPLY)));
    if (state.status === 'running' || state.status === 'ready') return false;
    if (state.attempts >= cap) return false;
    const effectiveMode = prefetchMode === 'isolated-bounded' ? 'isolated-bounded' : 'same-prefix-sealed';
    if (effectiveMode === 'isolated-bounded') {
        if (!Array.isArray(targetUnits) || targetUnits.length === 0) return false;
    } else if (!sentBody) {
        return false;
    }
    if (!Array.isArray(anchorUnitHashes) || anchorUnitHashes.length === 0) return false;
    if (signal?.aborted) return false;

    const jobController = new AbortController();
    const onExternalAbort = () => {
        cancelPrefetchState(state, 'external-abort');
    };
    if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });
    const detach = () => {
        if (signal) signal.removeEventListener('abort', onExternalAbort);
    };

    state.status = 'running';
    state.attempts += 1;
    state.activeController = jobController;
    state.detachSignal = detach;
    state.scopeSalt = scopeSalt;
    state.anchorUnitHashes = anchorUnitHashes.slice();
    state.altAnchorUnitHashes = Array.isArray(altAnchorUnitHashes) ? altAnchorUnitHashes.slice() : null;
    state.coverageProof = coverageProof || null;
    state.scopeBoundary = scopeBoundary || null;
    state.prefetchMode = effectiveMode;
    state.frozenDispatchSeq = Math.max(0, Number(frozenDispatchSeq) || 0);
    state.persistMeta = persistMeta || null;
    state.model = String(model || '');
    state.summaryText = '';
    state.errorCode = '';
    state.errorMessage = '';
    state.waited = false;
    state.adopted = false;
    state.detached = false;
    state.persistedInStore = false;
    state.startedAt = state.now();
    state.finishedAt = 0;

    const promise = runSamePrefixPrefetch({
        apiUrl,
        apiKey,
        sentBody,
        projectedBody,
        targetUnits,
        genesisText,
        prefetchMode: effectiveMode,
        scopeBoundary,
        model,
        maxOutputTokens,
        maxOutputChars,
        timeoutMs,
        signal: jobController.signal,
        extraConstraints,
        fetchImpl,
        now: state.now,
    }).then(res => {
        if (state.activeController !== jobController) return null;
        state.status = 'ready';
        state.model = res.model || state.model;
        state.summaryText = res.summaryText;
        state.promptTokens = res.promptTokens;
        state.cacheReadTokens = res.cacheReadTokens;
        state.completionTokens = res.completionTokens;
        state.cacheHitRate = res.cacheHitRate;
        state.durationMs = res.durationMs;
        state.finishedAt = state.now();
        state.activeController = null;
        return res;
    }).catch(error => {
        if (state.activeController !== jobController) return null;
        state.status = jobController.signal.aborted && error?.code === 'PREFETCH_CANCELLED' ? 'cancelled' : 'failed';
        state.errorCode = String(error?.code || 'PREFETCH_FAILED');
        state.errorMessage = String(error?.message || error);
        state.durationMs = Math.max(0, state.now() - state.startedAt);
        state.finishedAt = state.now();
        state.activeController = null;
        return null;
    }).finally(() => {
        detach();
        if (state.detachSignal === detach) state.detachSignal = null;
        if (state.activePromise === promise) {
            state.activePromise = null;
        }
    });

    state.activePromise = promise;
    return true;
}

async function awaitPrefetchIfRunning(state, { signal = null } = {}) {
    if (!state || state.status !== 'running' || !state.activePromise) {
        return state?.status || 'idle';
    }
    if (signal?.aborted) {
        cancelPrefetchState(state, 'external-abort');
        return 'cancelled';
    }
    state.waited = true;
    let onAbort = null;
    const racers = [state.activePromise];
    if (signal) {
        racers.push(new Promise(resolve => {
            onAbort = () => {
                cancelPrefetchState(state, 'external-abort');
                resolve(null);
            };
            signal.addEventListener('abort', onAbort, { once: true });
        }));
    }
    try {
        await Promise.race(racers);
    } finally {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
    return state.status;
}

function snapshotPrefetchTelemetry(state, extra = {}) {
    if (!state || (state.status === 'idle' && state.attempts === 0)) return null;
    return {
        status: state.status,
        model: state.model || '',
        prefetchMode: state.prefetchMode || 'same-prefix-sealed',
        frozenDispatchSeq: state.frozenDispatchSeq || 0,
        scopeBoundary: state.scopeBoundary || null,
        adopted: Boolean(extra.adopted ?? state.adopted),
        waited: Boolean(state.waited),
        promptTokens: state.promptTokens,
        cacheReadTokens: state.cacheReadTokens,
        completionTokens: state.completionTokens,
        cacheHitRate: state.cacheHitRate,
        durationMs: state.durationMs,
        attempts: state.attempts,
        errorCode: state.errorCode || '',
        reason: extra.reason || '',
    };
}

module.exports = {
    DEFAULT_MAX_OUTPUT_TOKENS,
    DEFAULT_TIMEOUT_MS,
    DEFAULT_MAX_PER_REPLY,
    extractCacheReadTokens,
    extractCompletionTokens,
    extractPrefetchUsage,
    buildPrefetchScopeBoundary,
    buildSamePrefixPrefetchInstruction,
    extractCheckpointBody,
    buildSamePrefixPrefetchPayload,
    buildIsolatedBoundedPrefetchPayload,
    consumeSsePrefetchResponse,
    runSamePrefixPrefetch,
    verifyDispatchCoverage,
    findMatchingPrefetchSpan,
    createPrefetchState,
    detachPrefetchSignal,
    cancelPrefetchState,
    startPrefetchJob,
    awaitPrefetchIfRunning,
    snapshotPrefetchTelemetry,
};
