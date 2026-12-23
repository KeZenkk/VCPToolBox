'use strict';

/**
 * VCP Pure-Backend Compaction · textPhase.js
 *
 * Deterministic text-phase primitives for the recursive backend compactor.
 * This module intentionally has no third-party dependencies.  It uses Node's
 * built-in crypto and the repository's existing Flowlock masker when present.
 */

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { estimateDenseDigitExtraTokens } = require('../toolResultGuard.js');

const SPAN_CARD_PREFIX = '[VCP-BCMP:';
const SPAN_HASH_VERSION = 'vcp-bcmp-v1';
const UNIT_HASH_VERSION = 'vcp-bcmp-unit-v1';
const DEFAULT_MAX_REPLAY_DEPTH = 4;
const DEFAULT_MIN_PROTECTED_TAIL_UNITS = 1;

const SPAN_CARD_PATTERN = /\[VCP-BCMP:([^|\]\r\n]+)\|L(\d+)\|mode=([^|\]\r\n]+)\|units=(\d+)\|children=([^\]\r\n]*)\]/;

const SYSTEM_ROLES = new Set(['system', 'developer']);
const MEDIA_PART_TYPES = new Set([
    'image_url',
    'image',
    'input_image',
    'video_url',
    'video',
    'input_video',
    'audio_url',
    'audio',
    'input_audio',
    'file',
    'input_file',
    'media',
]);
const FLOWLOCK_COMPACT_PATTERN = /\[\[Flowlock::NextPrompt::compact\]\]/i;
const FLOWLOCK_TERMINAL_PATTERN = /\[\[Flowlock::(?:Complete|Fail|Stop)\]\]|\[\[TaskComplete(?:\s*\]\]|\s[\s\S]*?\]\])|\[\[TaskFailed(?:\s*\]\]|\s[\s\S]*?\]\])/i;
const FLOWLOCK_HEARTBEAT_ONLY_PATTERN = /^(?:\s|\[\[Flowlock::NextHeartbeat::\d+\]\]|\[\[NextHeartbeat::\d+\]\])+$/i;
const VIRTUAL_USER_PREFIXES = [
    '[系统提示:]',
    '[系统邀请指令:]',
    '<!-- VCP_TOOL_PAYLOAD -->',
    '<<<[VCP_TOOL_BATCH_START:',
    '【工具返回批次开始',
    '[[VCP调用结果信息汇总:',
];
const HOSTED_TOOL_SUMMARY_PLACEHOLDER = '原始结果保留上下文摘要';

let flowlockProtocol = null;
try {
    // Repository-local dependency explicitly allowed by the frozen contract.
    flowlockProtocol = require('../../Plugin/AgentAssistant/flowlockProtocol.js');
} catch {
    flowlockProtocol = null;
}

function normalizeNewlines(value) {
    return String(value == null ? '' : value).replace(/\r\n?/g, '\n');
}

function trimOuterBlankLines(value) {
    let text = normalizeNewlines(value);
    text = text.replace(/^(?:[ \t]*\n)+/, '');
    text = text.replace(/(?:\n[ \t]*)+$/, '');
    return text;
}

function isMediaPart(part) {
    if (!part || typeof part !== 'object') return false;
    if (typeof part.type === 'string' && MEDIA_PART_TYPES.has(part.type)) return true;
    if (part.image_url != null || part.input_image != null) return true;
    if (part.video_url != null || part.audio_url != null) return true;
    if (part.file != null || part.input_file != null) return true;
    return false;
}

function placeholderForMediaPart(part) {
    const type = part && typeof part.type === 'string' ? part.type.toLowerCase() : '';
    if (type.includes('image') || part?.image_url != null) return '[image]';
    if (type.includes('audio')) return '[audio]';
    if (type.includes('video')) return '[video]';
    if (type.includes('file')) return '[file]';
    return '[media]';
}

/**
 * Extract only text from OpenAI/VCP content.  Media is represented by a short
 * placeholder and data: base64 payloads are never inspected or copied.
 */
function flattenMessageContent(content) {
    if (typeof content === 'string') return content;
    if (content == null) return '';

    if (Array.isArray(content)) {
        const parts = [];
        for (const part of content) {
            if (typeof part === 'string') {
                parts.push(part);
                continue;
            }
            if (!part || typeof part !== 'object') continue;
            if (typeof part.text === 'string') {
                parts.push(part.text);
                continue;
            }
            if (isMediaPart(part)) {
                parts.push(placeholderForMediaPart(part));
                continue;
            }
            if (typeof part.content === 'string') {
                parts.push(part.content);
            } else if (Array.isArray(part.content)) {
                const nested = flattenMessageContent(part.content);
                if (nested) parts.push(nested);
            }
        }
        return parts.join('\n');
    }

    if (typeof content === 'object') {
        if (typeof content.text === 'string') return content.text;
        if (isMediaPart(content)) return placeholderForMediaPart(content);
        if (typeof content.content === 'string') return content.content;
        if (Array.isArray(content.content)) return flattenMessageContent(content.content);
    }

    return '';
}

function countTextTokens(text) {
    const source = String(text == null ? '' : text);
    const len = source.length;
    if (!len) return 0;
    let codePoints = 0;
    let cjk = 0;
    for (let i = 0; i < len; i += 1) {
        const code = source.charCodeAt(i);
        codePoints += 1;
        if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
            const low = source.charCodeAt(i + 1);
            if (low >= 0xdc00 && low <= 0xdfff) {
                const cp = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
                if ((cp >= 0x20000 && cp <= 0x2ebef) || (cp >= 0x30000 && cp <= 0x323af)) {
                    cjk += 1;
                }
                i += 1;
                continue;
            }
        }
        if (
            (code >= 0x3400 && code <= 0x4dbf) ||
            (code >= 0x4e00 && code <= 0x9fff) ||
            (code >= 0xf900 && code <= 0xfaff)
        ) {
            cjk += 1;
        }
    }
    // Same calibration as contextBudget: each character contributes 1/3 and
    // CJK contributes an extra 1/3, rounded up for a conservative estimate.
    // High-density digit clusters (e.g. byte arrays `[81,171,213,...]`) add
    // digit-splitting calibration so Gemini's ~1 token/digit cost is reflected.
    return Math.ceil((codePoints + cjk) / 3) + estimateDenseDigitExtraTokens(source);
}

function stringifyToolArgumentsForEstimate(args) {
    if (typeof args === 'string') return args;
    if (args == null) return '';
    try {
        return JSON.stringify(args);
    } catch {
        return String(args);
    }
}

function estimateMessageTokens(message) {
    if (!message || typeof message !== 'object') return 0;
    let total = estimateTokens(message.content);
    const calls = Array.isArray(message.tool_calls)
        ? message.tool_calls
        : (message.tool_calls && typeof message.tool_calls === 'object' ? [message.tool_calls] : []);
    for (const call of calls) {
        if (!call || typeof call !== 'object') continue;
        const fn = call.function && typeof call.function === 'object' ? call.function : call;
        total += countTextTokens(fn.name || fn.tool_name || '');
        total += countTextTokens(stringifyToolArgumentsForEstimate(fn.arguments ?? fn.args ?? ''));
    }
    if (message.function_call && typeof message.function_call === 'object') {
        total += countTextTokens(message.function_call.name || '');
        total += countTextTokens(stringifyToolArgumentsForEstimate(message.function_call.arguments ?? ''));
    }
    return total;
}

/**
 * Approximate token count for a string, content-part array, message, or array
 * of messages.  Images contribute only their placeholder, never base64 bytes.
 */
function estimateTokens(value) {
    if (value == null) return 0;
    if (typeof value === 'string') return countTextTokens(value);
    if (typeof value === 'number' || typeof value === 'boolean') return countTextTokens(String(value));

    if (Array.isArray(value)) {
        let total = 0;
        for (const item of value) {
            if (item && typeof item === 'object' && !Array.isArray(item) && (
                Object.prototype.hasOwnProperty.call(item, 'role') ||
                Object.prototype.hasOwnProperty.call(item, 'content') ||
                Object.prototype.hasOwnProperty.call(item, 'tool_calls') ||
                Object.prototype.hasOwnProperty.call(item, 'function_call')
            )) {
                total += estimateMessageTokens(item);
            } else {
                total += estimateTokens(item);
            }
        }
        return total;
    }

    if (typeof value === 'object') {
        if (isMediaPart(value)) return countTextTokens(placeholderForMediaPart(value));
        if (typeof value.text === 'string') return countTextTokens(value.text);
        if (Object.prototype.hasOwnProperty.call(value, 'content') ||
            Object.prototype.hasOwnProperty.call(value, 'tool_calls') ||
            Object.prototype.hasOwnProperty.call(value, 'function_call')) {
            return estimateMessageTokens(value);
        }
        let total = 0;
        for (const [key, item] of Object.entries(value)) {
            total += countTextTokens(key);
            if (typeof item === 'string' && /^(?:data:|https?:)/i.test(item)) {
                total += countTextTokens('[media]');
            } else {
                total += estimateTokens(item);
            }
        }
        return total;
    }

    return 0;
}

function parseSpanCardHeader(content) {
    const text = typeof content === 'string' ? content : flattenMessageContent(content);
    const match = SPAN_CARD_PATTERN.exec(text);
    if (!match) return null;
    const spanId = String(match[1] || '').trim();
    const level = Number.parseInt(match[2], 10);
    const mode = String(match[3] || '').trim();
    const unitCount = Number.parseInt(match[4], 10);
    if (!spanId || !Number.isSafeInteger(level) || level < 1 ||
        !Number.isSafeInteger(unitCount) || unitCount < 0) {
        return null;
    }
    const childSpanIds = String(match[5] || '')
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
    return { spanId, level, mode, unitCount, childSpanIds };
}

function computeSpanHash(level, childKeys, scopeSalt = '') {
    const keys = Array.isArray(childKeys)
        ? childKeys
        : (childKeys == null ? [] : [childKeys]);
    const salt = typeof scopeSalt === 'string' ? scopeSalt.trim() : '';
    const scopePart = salt ? `scope=${salt}|` : '';
    const payload = `${SPAN_HASH_VERSION}|L${level}|${scopePart}${keys.join('|')}`;
    return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

const SYSTEM_NOTICE_HEADER_RE = /^\s*\[系统通知\][\s\S]*?——以上系统提示由VCP系统广播发出\(而非用户\)，以下为用户内容——\s*\r?\n\s*\[系统通知结束\]\s*(?:\r?\n)?/;
const EPHEMERAL_INJECTION_MARKERS = [
    '<!-- VCP_RAG_BLOCK_START',
    '<!-- VCP_CCE_RAG_SLOT',
    '<!-- VCP_CCE_SURFACE_LEAF',
    '——VCP系统广播通知栏——',
    '————VCP元思维模块————',
    '$$势陷[',
    '# JEV 语义工具入口',
    '————[最近活跃的5个帖子]————',
    '————————以上是过往记忆区————————',
    '当前天气：【天气信息】',
    '——————实时环境、日程、论坛与动态工具箱——————',
];

function stripEphemeralSystemNoticeHeader(value) {
    const text = normalizeNewlines(value == null ? '' : value);
    if (!SYSTEM_NOTICE_HEADER_RE.test(text)) return text;
    return text.replace(SYSTEM_NOTICE_HEADER_RE, '').trimStart();
}

function stripTrailingSystemReminder(value) {
    // 线性反向定位最末一对 <system-reminder>...</system-reminder>，避免正文源码/注释中
    // 出现字面未闭合的 <system-reminder> 时被正则最左匹配一路吞掉中间正文。
    const openTag = '<system-reminder>';
    const closeTag = '</system-reminder>';
    let text = normalizeNewlines(value == null ? '' : value);
    while (true) {
        const trimmedEnd = text.replace(/[ \t\r\n]+$/, '');
        const lower = trimmedEnd.toLowerCase();
        if (!lower.endsWith(closeTag)) break;
        const closeStart = trimmedEnd.length - closeTag.length;
        const openStart = lower.lastIndexOf(openTag, closeStart);
        if (openStart < 0) break;
        text = trimmedEnd.slice(0, openStart).replace(/[ \t]*\n+$/, '').trimEnd();
    }
    return text;
}

function isEphemeralSystemInjectionText(text, role = 'user') {
    if (role !== 'user' && role !== 'system') return false;
    const normalized = normalizeNewlines(text).trimStart();
    if (!normalized.startsWith('[系统提示:]')) return false;
    if (isBackendSpanText(normalized) || isFrontendCheckpointText(normalized, 'user')) return false;
    return EPHEMERAL_INJECTION_MARKERS.some(marker => normalized.includes(marker));
}

function extractStableTopicPathFromSystem(systemTexts) {
    for (const raw of systemTexts) {
        const text = normalizeNewlines(raw);
        const match = /^当前聊天记录文件路径\s*[:：]\s*([^\r\n]+)$/m.exec(text);
        if (match && match[1]) {
            const normalizedPath = match[1].trim().replace(/\\/g, '/').toLowerCase();
            if (normalizedPath) return normalizedPath;
        }
    }
    return '';
}

function extractStableRoleFromSystem(systemTexts) {
    for (const raw of systemTexts) {
        const text = normalizeNewlines(raw);
        const match = /^(?:#{1,3}\s*Role\s*[:：]|(?:\*\*|__)?角色(?:\*\*|__)?\s*[:：])\s*([^\r\n]{1,64})$/im.exec(text);
        if (match && match[1]) {
            const name = match[1].trim();
            if (name) return name;
        }
    }
    return '';
}

function stripVolatileSystemLines(text) {
    return normalizeNewlines(text)
        .replace(/<!--\s*VCP_RAG_BLOCK_START[\s\S]*?VCP_RAG_BLOCK_END\s*-->/g, '')
        .replace(/^.*(?:当前时间|获取时间|观测时间|发布时间|结束时间|距离上次与主人交谈|当前天气|未来3日预报|空气质量|天气预警).*$/gm, '')
        .replace(/\d{4}[/-]\d{1,2}[/-]\d{1,2}[ T,，星期一二三四五六日天\d:：]+/g, '')
        .trim();
}

/**
 * Derive a deterministic session scope salt so identical tool/text slices in
 * different conversations NEVER cross-replay each other's cached cards, while
 * remaining 100% stable across turns even when system prompts embed dynamic
 * clocks, weather, RAG blocks, or forum feeds.
 */
function computeScopeSalt(messages, explicitSessionId = '') {
    const sid = typeof explicitSessionId === 'string' ? explicitSessionId.trim() : '';
    if (sid) {
        return crypto.createHash('sha256').update(`sid:${sid}`, 'utf8').digest('hex').slice(0, 16);
    }
    const source = Array.isArray(messages) ? messages : [];
    const sysTexts = [];
    for (let i = 0; i < source.length; i += 1) {
        const msg = source[i];
        if (!msg || typeof msg !== 'object') continue;
        if (SYSTEM_ROLES.has(msg.role)) {
            sysTexts.push(flattenMessageContent(msg.content));
            continue;
        }
        break;
    }

    // 1) Stable VCPChat topic history path embedded in system prompt (unique per topic, invariant across turns).
    const topicPath = extractStableTopicPathFromSystem(sysTexts);
    if (topicPath) {
        return crypto.createHash('sha256').update(`topicPath:${topicPath}`, 'utf8').digest('hex').slice(0, 16);
    }

    // 2) Stable role identity (NEVER hash full volatile system prompt with clocks/weather/RAG) + Genesis user message.
    const anchorParts = [];
    const stableRole = extractStableRoleFromSystem(sysTexts);
    if (stableRole) {
        anchorParts.push(`role:${stableRole}`);
    }
    for (let i = 0; i < source.length; i += 1) {
        const msg = source[i];
        if (isRealUserMessage(msg)) {
            const cleanUserText = trimOuterBlankLines(stripTrailingSystemReminder(stripEphemeralSystemNoticeHeader(flattenMessageContent(msg.content))));
            if (cleanUserText) {
                anchorParts.push(`gen:${cleanUserText}`);
                break;
            }
        }
    }
    if (anchorParts.length === 0 && sysTexts.length > 0) {
        const staticSys = trimOuterBlankLines(stripVolatileSystemLines(sysTexts.join('\n---\n'))).slice(0, 500);
        if (staticSys) anchorParts.push(`sys:${staticSys}`);
    }
    if (anchorParts.length === 0) return '';
    return crypto.createHash('sha256').update(`gen:${anchorParts.join('\n---\n')}`, 'utf8').digest('hex').slice(0, 16);
}

function makeSpanId(spanHash) {
    return `bcmp-${String(spanHash || '').slice(0, 16)}`;
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sortJsonValue(value, seen = new WeakSet()) {
    if (value == null || typeof value !== 'object') return value;
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    if (Array.isArray(value)) {
        return value.map(item => sortJsonValue(item, seen));
    }
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
        sorted[key] = sortJsonValue(value[key], seen);
    }
    return sorted;
}

function canonicalJson(value) {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) return '';
        try {
            return JSON.stringify(sortJsonValue(JSON.parse(trimmed)));
        } catch {
            return normalizeNewlines(trimmed);
        }
    }
    if (value == null) return '';
    try {
        return JSON.stringify(sortJsonValue(value));
    } catch {
        return normalizeNewlines(String(value));
    }
}

function messageToolCalls(message) {
    if (!message || typeof message !== 'object') return [];
    if (Array.isArray(message.tool_calls)) return message.tool_calls;
    if (message.tool_calls && typeof message.tool_calls === 'object') return [message.tool_calls];
    return [];
}

function unwrapNativeToolCall(call) {
    if (!call || typeof call !== 'object') return null;
    const fn = call.function && typeof call.function === 'object' ? call.function : call;
    let name = fn.name || fn.tool_name || call.name || call.tool_name || '';
    let args = fn.arguments ?? fn.args ?? call.arguments ?? call.args ?? call.input ?? null;

    if (typeof args === 'string') {
        const trimmed = args.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try { args = JSON.parse(trimmed); } catch { /* preserve raw string */ }
        }
    }

    // Some VCP bridges expose a single generic "vcptools" function whose
    // JSON payload carries the real plugin name and its arguments.
    if (String(name).toLowerCase() === 'vcptools' && isPlainObject(args) && args.tool_name) {
        name = args.tool_name;
        const rest = { ...args };
        delete rest.tool_name;
        args = rest;
    }

    if (!name) return null;
    const toolName = String(name);
    const callId = call.id ?? null;
    return {
        id: callId,
        callId,
        name: toolName,
        toolName,
        args,
        raw: call,
    };
}

function collectNativeToolCalls(message) {
    const calls = messageToolCalls(message).map(unwrapNativeToolCall).filter(Boolean);
    if (message.function_call && typeof message.function_call === 'object') {
        const normalized = unwrapNativeToolCall({
            ...message.function_call,
            function: message.function_call,
        });
        if (normalized) calls.push(normalized);
    }
    return calls;
}

function findLegacyField(block, key) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const started = new RegExp(`(?:^|[\\n,，])\\s*${escaped}\\s*[:：]\\s*「始」([\\s\\S]*?)「末」`, 'i').exec(block);
    if (started) return started[1];
    const plain = new RegExp(`(?:^|[\\n,，])\\s*${escaped}\\s*[:：]\\s*([^\\n,，]+)`, 'i').exec(block);
    return plain ? plain[1].trim() : '';
}

function parseLegacyToolRequestBlock(block) {
    const fields = {};
    const fieldPattern = /(?:^|[\n,，])\s*([A-Za-z_][\w.-]*)\s*[:：]\s*「始」(?:ESCAPE)?([\s\S]*?)「末」(?:ESCAPE)?/gi;
    let match;
    while ((match = fieldPattern.exec(block)) !== null) {
        fields[match[1]] = match[2];
    }
    const toolName = (findLegacyField(block, 'tool_name') || fields.tool_name || '').trim();
    if (!toolName) return null;
    const args = {};
    for (const [key, value] of Object.entries(fields)) {
        if (!['tool_name', 'archery', 'ink', 'river', 'vref'].includes(key)) {
            args[key] = normalizeNewlines(value).replace(/^\n/, '').replace(/[ \t\n]+$/, '');
        }
    }
    return {
        id: null,
        callId: null,
        name: toolName,
        toolName,
        args,
        raw: block,
    };
}

function extractLegacyToolCalls(content) {
    const text = flattenMessageContent(content);
    if (!text.includes('TOOL_REQUEST')) return [];
    const calls = [];
    const requestPattern = /<<<\[(TOOL_REQUEST|TOOL_REQUEST_ESCAPE)\]>>>([\s\S]*?)<<<\[(?:END_)\1\]>>>/gi;
    let match;
    while ((match = requestPattern.exec(text)) !== null) {
        const parsed = parseLegacyToolRequestBlock(match[2]);
        if (parsed) calls.push(parsed);
    }
    return calls;
}

function unwrapToolBatchShell(text) {
    const trimmed = normalizeNewlines(text).trim();
    const rawMatch = /^<<<\[VCP_TOOL_BATCH_START:([^\]\n]+)\]>>>\s*([\s\S]*?)\s*<<<\[VCP_TOOL_BATCH_END:\1\]>>>$/i.exec(trimmed);
    if (rawMatch) return rawMatch[2].trim();
    const projMatch = /^【工具返回批次开始[^】\n]*】\s*([\s\S]*?)\s*【工具返回批次结束[^】\n]*】$/.exec(trimmed);
    if (projMatch) return projMatch[1].trim();
    return '';
}

function extractLegacyToolResults(content) {
    const rawText = flattenMessageContent(content);
    if (
        !rawText
        || (
            !rawText.includes('VCP调用结果信息汇总')
            && !rawText.includes('VCP_TOOL_BATCH_START')
            && !rawText.includes('工具返回批次开始')
        )
    ) {
        return [];
    }
    const text = normalizeNewlines(rawText);
    const results = [];
    const startMarker = '[[VCP调用结果信息汇总:';
    const endMarker = 'VCP调用结果结束]]';

    // Prefer line-anchored top-level receipt blocks with nesting balance so Bash/test stdout
    // printing literal or nested VCP receipts never truncates or shifts subsequent receipts.
    const topStartRe = /(?:^|\n)\[\[VCP调用结果信息汇总:[ \t]*\n-\s*工具名称\s*[:：]/g;
    const endLineRe = /(?:^|\n)VCP调用结果结束\]\](?=[ \t]*(?:\n|$))/g;
    const tokenEvents = [];
    let m;
    while ((m = topStartRe.exec(text)) !== null) {
        const pos = m[0].startsWith('\n') ? m.index + 1 : m.index;
        tokenEvents.push({ type: 'start', pos });
    }
    while ((m = endLineRe.exec(text)) !== null) {
        const pos = m[0].startsWith('\n') ? m.index + 1 : m.index;
        tokenEvents.push({ type: 'end', pos, endPos: pos + endMarker.length });
    }
    if (tokenEvents.length > 0) {
        tokenEvents.sort((a, b) => (a.pos - b.pos) || (a.type === 'end' ? -1 : 1));
        let depth = 0;
        let blockStart = -1;
        let lastEndPos = -1;
        for (const ev of tokenEvents) {
            if (ev.type === 'start') {
                if (depth === 0) {
                    blockStart = ev.pos;
                    lastEndPos = -1;
                }
                depth += 1;
            } else if (depth > 0) {
                lastEndPos = ev.endPos;
                depth -= 1;
                if (depth === 0 && blockStart >= 0) {
                    const raw = text.slice(blockStart, ev.endPos);
                    results.push({ id: null, text: raw, raw });
                    blockStart = -1;
                    lastEndPos = -1;
                }
            }
        }
        // Fallback when stdout truncated an inner unclosed nested startMarker: close at last seen top-level endLine.
        if (depth > 0 && blockStart >= 0 && lastEndPos > blockStart) {
            const raw = text.slice(blockStart, lastEndPos);
            results.push({ id: null, text: raw, raw });
        }
    }

    // Legacy fallback for minimal single-line synthetic fixtures without "- 工具名称:" header.
    if (results.length === 0) {
        let cursor = 0;
        while (cursor < text.length) {
            const start = text.indexOf(startMarker, cursor);
            if (start === -1) break;
            const end = text.indexOf(endMarker, start + startMarker.length);
            if (end === -1) break;
            const raw = text.slice(start, end + endMarker.length);
            results.push({ id: null, text: raw, raw });
            cursor = end + endMarker.length;
        }
    }
    if (results.length === 0) {
        const batchInner = unwrapToolBatchShell(text);
        if (batchInner) {
            results.push({ id: null, text: batchInner, raw: text });
        }
    }
    return results;
}

function unwrapVcpReceiptBlock(rawText) {
    const source = normalizeNewlines(rawText == null ? '' : rawText).trim();
    if (!source.startsWith('[[VCP调用结果信息汇总:')) {
        return { wrapped: false, toolName: '', wrapperStatus: '', body: source };
    }
    const withoutStart = source.slice('[[VCP调用结果信息汇总:'.length);
    const endIdx = withoutStart.lastIndexOf('VCP调用结果结束]]');
    const inner = (endIdx >= 0 ? withoutStart.slice(0, endIdx) : withoutStart).trim();
    const toolMatch = /^-\s*工具名称\s*[:：]\s*([^\r\n]+)/m.exec(inner);
    const statusMatch = /^-\s*执行状态\s*[:：]\s*([^\r\n]+)/m.exec(inner);
    const bodyMatch = /^-\s*返回内容\s*[:：][ \t]*(?:\n)?([\s\S]*)$/m.exec(inner);
    const toolName = toolMatch ? toolMatch[1].trim() : '';
    const rawStatus = statusMatch ? statusMatch[1].trim() : '';
    let wrapperStatus = '';
    if (/❌|error|fail/i.test(rawStatus)) wrapperStatus = 'error';
    else if (/✅|success|ok/i.test(rawStatus)) wrapperStatus = 'success';
    const body = bodyMatch ? trimOuterBlankLines(bodyMatch[1]) : trimOuterBlankLines(inner);
    return { wrapped: true, toolName, wrapperStatus, body };
}

function hydrateHostedPlaceholderResults(nativeResults, legacyResults, callNameById = new Map(), callNameByIndex = []) {
    const parsedLegacy = legacyResults.map(item => ({
        ...item,
        parsed: unwrapVcpReceiptBlock(item.text),
    }));
    const consumedLegacy = new Set();

    for (let idx = 0; idx < nativeResults.length; idx += 1) {
        const item = nativeResults[idx];
        const trimmed = String(item.text || '').trim();
        if (trimmed === HOSTED_TOOL_SUMMARY_PLACEHOLDER) {
            const expectedName = String(
                item.toolName || (item.callId != null ? callNameById.get(item.callId) : '') || callNameByIndex[idx] || ''
            ).trim().toLowerCase();

            let matchIdx = -1;
            if (expectedName) {
                matchIdx = parsedLegacy.findIndex((entry, lIdx) => {
                    if (consumedLegacy.has(lIdx)) return false;
                    const lName = entry.parsed.toolName.toLowerCase();
                    return Boolean(lName) && (lName === expectedName || lName.includes(expectedName) || expectedName.includes(lName));
                });
            }
            if (matchIdx < 0) {
                matchIdx = parsedLegacy.findIndex((_, lIdx) => !consumedLegacy.has(lIdx));
            }
            // Never duplicate the last receipt when fewer receipts than placeholders exist.
            if (matchIdx >= 0) {
                const chosen = parsedLegacy[matchIdx];
                item.text = chosen.parsed.body;
                item.wrapperStatus = chosen.parsed.wrapperStatus || '';
                item.hydratedFromLegacy = true;
                consumedLegacy.add(matchIdx);
            }
        } else {
            const unwrapped = unwrapVcpReceiptBlock(item.text);
            if (unwrapped.wrapped) {
                item.text = unwrapped.body;
                item.wrapperStatus = unwrapped.wrapperStatus || '';
            }
        }
    }

    const unconsumedLegacy = [];
    for (let lIdx = 0; lIdx < parsedLegacy.length; lIdx += 1) {
        if (consumedLegacy.has(lIdx)) continue;
        const entry = parsedLegacy[lIdx];
        unconsumedLegacy.push({
            id: entry.id ?? null,
            toolName: entry.parsed.toolName || '',
            wrapperStatus: entry.parsed.wrapperStatus || '',
            text: entry.parsed.body,
            raw: entry.raw,
            messageIndex: entry.messageIndex,
        });
    }

    return {
        nativeResults,
        unconsumedLegacy,
        consumedLegacy,
        parsedLegacy,
    };
}

function collectUnitToolResults(messages) {
    const nativeResults = [];
    const legacyResults = [];
    const callNameById = new Map();
    const callNameByIndex = [];
    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        if (!message || typeof message !== 'object') continue;
        if (message.role === 'assistant') {
            for (const call of collectNativeToolCalls(message)) {
                callNameByIndex.push(call.name || '');
                if (call.id !== undefined && call.id !== null) {
                    callNameById.set(call.id, call.name || '');
                }
            }
        }
        const text = flattenMessageContent(message.content);
        if (message.role === 'tool' || message.role === 'function') {
            const callId = message.tool_call_id ?? message.call_id ?? null;
            const toolName = message.name || (callId != null ? (callNameById.get(callId) || '') : '');
            nativeResults.push({
                id: callId,
                callId,
                name: toolName,
                toolName,
                text,
                raw: message,
                messageIndex: index,
            });
            continue;
        }
        for (const legacy of extractLegacyToolResults(text)) {
            legacyResults.push({ ...legacy, messageIndex: index });
        }
    }

    const hydrated = hydrateHostedPlaceholderResults(nativeResults, legacyResults, callNameById, callNameByIndex);
    return [
        ...hydrated.nativeResults,
        ...hydrated.unconsumedLegacy,
    ];
}

function hasMediaContent(content) {
    if (Array.isArray(content)) return content.some(part => isMediaPart(part));
    return isMediaPart(content);
}

function hasMediaMessage(message) {
    if (!message || typeof message !== 'object') return false;
    if (hasMediaContent(message.content)) return true;
    if (Array.isArray(message.tool_calls) && message.tool_calls.some(call => hasMediaContent(call?.function?.arguments))) {
        return true;
    }
    return false;
}

function fallbackFindWholeThought(text, fromIndex) {
    const re = /<(think|thought|thinking|reasoning)(?:\s[^>]*)?>/ig;
    re.lastIndex = fromIndex;
    const open = re.exec(text);
    if (!open) return null;
    const closeMarker = `</${open[1]}>`;
    const close = text.toLowerCase().indexOf(closeMarker.toLowerCase(), open.index + open[0].length);
    return {
        startIndex: open.index,
        endIndex: close === -1 ? text.length : close + closeMarker.length,
    };
}

function fallbackFindFencedCode(text, fromIndex) {
    let cursor = fromIndex;
    if (cursor > 0 && text[cursor - 1] !== '\n') {
        const nl = text.indexOf('\n', cursor);
        if (nl === -1) return null;
        cursor = nl + 1;
    }
    while (cursor < text.length) {
        const lineEnd = text.indexOf('\n', cursor);
        const rawEnd = lineEnd === -1 ? text.length : lineEnd;
        const line = text.slice(cursor, rawEnd).replace(/\r$/, '');
        const opening = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
        if (opening) {
            const fenceChar = opening[1][0];
            const fenceLen = opening[1].length;
            let scan = lineEnd === -1 ? text.length : lineEnd + 1;
            let endIndex = text.length;
            const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar === '`' ? '`' : '~'}{${fenceLen},}[ \\t]*$`);
            while (scan < text.length) {
                const nextEnd = text.indexOf('\n', scan);
                const nextRawEnd = nextEnd === -1 ? text.length : nextEnd;
                const closeLine = text.slice(scan, nextRawEnd).replace(/\r$/, '');
                if (closeRe.test(closeLine)) {
                    endIndex = nextEnd === -1 ? text.length : nextEnd + 1;
                    break;
                }
                if (nextEnd === -1) break;
                scan = nextEnd + 1;
            }
            return { startIndex: cursor, endIndex };
        }
        if (lineEnd === -1) break;
        cursor = lineEnd + 1;
    }
    return null;
}

function fallbackFindInlineCode(text, fromIndex) {
    let cursor = fromIndex;
    while (cursor < text.length) {
        const start = text.indexOf('`', cursor);
        if (start === -1) return null;
        let runEnd = start;
        while (runEnd < text.length && text[runEnd] === '`') runEnd += 1;
        const tickLen = runEnd - start;
        let scan = runEnd;
        let closeEnd = -1;
        while (scan < text.length) {
            const next = text.indexOf('`', scan);
            if (next === -1) break;
            let nextEnd = next;
            while (nextEnd < text.length && text[nextEnd] === '`') nextEnd += 1;
            if (nextEnd - next === tickLen) {
                closeEnd = nextEnd;
                break;
            }
            scan = nextEnd;
        }
        if (closeEnd !== -1) return { startIndex: start, endIndex: closeEnd };
        cursor = runEnd;
    }
    return null;
}

function earlierRegion(a, b) {
    if (!b) return a;
    if (!a || b.startIndex < a.startIndex) return b;
    return a;
}

function fallbackFindManagedRegion(text, fromIndex) {
    let region = null;
    const markers = [
        ['<<<[TOOL_REQUEST]>>>', '<<<[END_TOOL_REQUEST]>>>', true],
        ['[[VCP调用结果信息汇总', 'VCP调用结果结束]]', false],
        ['<<<[VCP元思考链]>>>', '<<<[END_VCP元思考链]>>>', true],
        ['<<<[VCP_DESKTOP_PUSH]>>>', '<<<[END_VCP_DESKTOP_PUSH]>>>', true],
    ];
    for (const [startMarker, endMarker, insensitive] of markers) {
        const haystack = insensitive ? text.toLowerCase() : text;
        const needle = insensitive ? startMarker.toLowerCase() : startMarker;
        const start = haystack.indexOf(needle, fromIndex);
        if (start === -1) continue;
        const endNeedle = insensitive ? endMarker.toLowerCase() : endMarker;
        const endAt = haystack.indexOf(endNeedle, start + needle.length);
        region = earlierRegion(region, {
            startIndex: start,
            endIndex: endAt === -1 ? text.length : endAt + endMarker.length,
        });
    }

    const batchStart = text.toLowerCase().indexOf('<<<[vcp_tool_batch_start:', fromIndex);
    if (batchStart !== -1) {
        const batchEndStart = text.toLowerCase().indexOf('<<<[vcp_tool_batch_end:', batchStart + 25);
        const closeSuffix = batchEndStart === -1 ? -1 : text.indexOf(']>>>', batchEndStart + 23);
        region = earlierRegion(region, {
            startIndex: batchStart,
            endIndex: batchEndStart === -1 || closeSuffix === -1
                ? text.length
                : closeSuffix + 4,
        });
    }

    region = earlierRegion(region, fallbackFindWholeThought(text, fromIndex));
    region = earlierRegion(region, fallbackFindFencedCode(text, fromIndex));
    region = earlierRegion(region, fallbackFindInlineCode(text, fromIndex));
    return region;
}

function fallbackMaskProtectedRegions(text) {
    const source = String(text == null ? '' : text);
    const chunks = [];
    let cursor = 0;
    while (cursor < source.length) {
        const region = fallbackFindManagedRegion(source, cursor);
        if (!region) {
            chunks.push(source.slice(cursor));
            break;
        }
        if (region.startIndex > cursor) chunks.push(source.slice(cursor, region.startIndex));
        const protectedText = source.slice(region.startIndex, region.endIndex);
        chunks.push(protectedText.replace(/[^\r\n]/g, ' '));
        cursor = Math.max(region.endIndex, cursor + 1);
    }
    return chunks.join('');
}

function maskProtectedProtocolRegions(text) {
    let masked = String(text == null ? '' : text);
    if (flowlockProtocol && typeof flowlockProtocol.maskProtectedProtocolRegions === 'function') {
        masked = flowlockProtocol.maskProtectedProtocolRegions(masked);
    }
    // Always compose our built-in 8-region guard (tool blocks + <think>/<thought> + fenced/inline code)
    // so older upstream flowlockProtocol versions cannot bypass code-fence or think-block protection.
    return fallbackMaskProtectedRegions(masked);
}

function detectFlowlockMarkers(messages) {
    // P2-2: Only scan top-level assistant prose (NEVER role:'tool' outputs or user tool payloads),
    // and strip protocol tool blocks / code fences / inline code / thought tags before matching.
    const list = Array.isArray(messages) ? messages : [messages];
    const parts = [];
    let hasFlowlockHint = false;
    for (const message of list) {
        if (!message || typeof message !== 'object' || message.role !== 'assistant') continue;
        const text = flattenMessageContent(message.content);
        if (!text) continue;
        parts.push(text);
        if (!hasFlowlockHint && (text.includes('Flowlock') || text.includes('flowlock') || /flowlock/i.test(text))) {
            hasFlowlockHint = true;
        }
    }
    if (!hasFlowlockHint || parts.length === 0) {
        return { compact: false, terminal: false };
    }
    const source = parts.join('\n');
    const masked = maskProtectedProtocolRegions(source);
    return {
        compact: FLOWLOCK_COMPACT_PATTERN.test(masked),
        terminal: FLOWLOCK_TERMINAL_PATTERN.test(masked),
    };
}

const STRICT_SPAN_ID_RE = /^bcmp-[0-9a-f]{16}$/;
const STRICT_BACKEND_SPAN_PREFIX = '[系统提示:] <context_checkpoint>\n[VCP-BCMP:';

function isBackendSpanText(text) {
    const normalized = normalizeNewlines(text).trimStart();
    if (!normalized.startsWith(STRICT_BACKEND_SPAN_PREFIX)) return false;
    const meta = parseSpanCardHeader(normalized);
    return Boolean(meta && STRICT_SPAN_ID_RE.test(meta.spanId));
}

function resolveTrustedBackendSpan(message, text, options = {}) {
    if (!message || message.role !== 'user') return null;
    if (!isBackendSpanText(text)) return null;
    const meta = parseSpanCardHeader(text);
    if (!meta || !STRICT_SPAN_ID_RE.test(meta.spanId)) return null;
    // P2-1: When archiveStore or isTrustedSpan verifier is provided, forged [VCP-BCMP:]
    // headers that do not exist in this session's store are downgraded to plain text!
    if (typeof options?.isTrustedSpan === 'function') {
        if (!options.isTrustedSpan(meta.spanId)) return null;
    } else if (options?.store && typeof options.store.getSpan === 'function') {
        const rec = options.store.getSpan(meta.spanId, { scopeKey: options.scopeKey || '' });
        if (!rec) return null;
    }
    return meta;
}

function isFrontendCheckpointText(text, role = 'user') {
    if (role !== 'user' && role !== 'system') return false;
    const value = normalizeNewlines(text).trimStart();
    if (isBackendSpanText(value)) return false;
    return value.startsWith('<context_checkpoint>') || value.startsWith('[系统提示:] <context_checkpoint>');
}

function isPureFlowlockHeartbeat(text) {
    const value = normalizeNewlines(text).trim();
    return Boolean(value) && FLOWLOCK_HEARTBEAT_ONLY_PATTERN.test(value);
}

function isVirtualUserText(text) {
    const value = normalizeNewlines(text).trimStart();
    return VIRTUAL_USER_PREFIXES.some(prefix => value.startsWith(prefix));
}

function isRealUserMessage(message) {
    if (!message || typeof message !== 'object' || message.role !== 'user') return false;
    if (message.__vcpMetaThinkingV3__) return false;
    const rawText = flattenMessageContent(message.content);
    if (isBackendSpanText(rawText)) return false;
    if (isFrontendCheckpointText(rawText)) return false;
    if (isEphemeralSystemInjectionText(rawText, 'user')) return false;
    const text = stripTrailingSystemReminder(stripEphemeralSystemNoticeHeader(rawText));
    if (isPureFlowlockHeartbeat(text)) return false;
    if (isVirtualUserText(text)) return false;
    if (!text.trim() && !hasMediaMessage(message)) return false;
    return true;
}

function makeUnitHash(canonicalText) {
    return crypto.createHash('sha256')
        .update(`${UNIT_HASH_VERSION}|${canonicalText}`, 'utf8')
        .digest('hex');
}

function messageContentForCanonical(message) {
    const text = flattenMessageContent(message?.content);
    if (message?.role === 'user') {
        return trimOuterBlankLines(stripTrailingSystemReminder(stripEphemeralSystemNoticeHeader(text)));
    }
    if (message?.role === 'tool' || message?.role === 'function') {
        return trimOuterBlankLines(stripTrailingSystemReminder(text));
    }
    return trimOuterBlankLines(text);
}

function toolCallForCanonical(call) {
    const normalized = unwrapNativeToolCall(call);
    if (!normalized) return null;
    return {
        name: normalized.name,
        argsText: canonicalJson(normalized.args),
    };
}

/**
 * Canonical text phase for a set of messages.  Dynamic ids and tool-call result
 * ids are deliberately omitted; results are rebound to calls by id/sequence in
 * call order.  CRLF and insignificant JSON key order are normalized.
 */
function canonicalizeUnitTextPhase(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return '';
    const blocks = [];
    const consumed = new Set();

    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        if (!message || typeof message !== 'object') continue;
        if (consumed.has(index)) continue;

        if (message.role === 'assistant') {
            const calls = collectNativeToolCalls(message);
            if (calls.length > 0) {
                const immediateResults = [];
                let scan = index + 1;
                while (scan < messages.length && messages[scan]?.role === 'tool') {
                    immediateResults.push({ index: scan, message: messages[scan] });
                    scan += 1;
                }
                const trailingLegacyEntries = [];
                const trailingReceiptMsgIndices = [];
                let receiptScan = scan;
                while (receiptScan < messages.length && isPureToolReceiptUserMessage(messages[receiptScan])) {
                    const extracted = extractLegacyToolResults(messages[receiptScan].content);
                    if (extracted.length > 0) {
                        trailingReceiptMsgIndices.push(receiptScan);
                        for (const item of extracted) {
                            trailingLegacyEntries.push({
                                ...item,
                                messageIndex: receiptScan,
                                parsed: unwrapVcpReceiptBlock(item.text),
                            });
                        }
                    }
                    receiptScan += 1;
                }

                const usedResults = new Set();
                const consumedLegacyIndices = new Set();
                const callBlocks = [];
                for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
                    const call = calls[callIndex];
                    const canonicalCall = toolCallForCanonical(call);
                    if (!canonicalCall) continue;

                    let resultEntry = null;
                    const callId = call.id;
                    if (callId !== undefined && callId !== null) {
                        resultEntry = immediateResults.find(entry =>
                            !usedResults.has(entry.index) &&
                            entry.message?.tool_call_id === callId
                        ) || null;
                    }
                    if (!resultEntry) {
                        resultEntry = immediateResults.find(entry => !usedResults.has(entry.index)) || null;
                    }
                    let resultText = '';
                    if (resultEntry) {
                        usedResults.add(resultEntry.index);
                        consumed.add(resultEntry.index);
                        const rawResultText = messageContentForCanonical(resultEntry.message);
                        if (rawResultText.trim() === HOSTED_TOOL_SUMMARY_PLACEHOLDER && trailingLegacyEntries.length > 0) {
                            const expectedName = String(canonicalCall.name || '').trim().toLowerCase();
                            let lIdx = trailingLegacyEntries.findIndex((entry, idx) => {
                                if (consumedLegacyIndices.has(idx)) return false;
                                const lName = entry.parsed.toolName.toLowerCase();
                                return Boolean(lName) && (lName === expectedName || lName.includes(expectedName) || expectedName.includes(lName));
                            });
                            if (lIdx < 0) {
                                lIdx = trailingLegacyEntries.findIndex((_, idx) => !consumedLegacyIndices.has(idx));
                            }
                            if (lIdx >= 0) {
                                consumedLegacyIndices.add(lIdx);
                                resultText = trimOuterBlankLines(trailingLegacyEntries[lIdx].parsed.body);
                            } else {
                                resultText = rawResultText;
                            }
                        } else {
                            const unwrapped = unwrapVcpReceiptBlock(rawResultText);
                            resultText = trimOuterBlankLines(unwrapped.wrapped ? unwrapped.body : rawResultText);
                        }
                    }
                    callBlocks.push([
                        `[tool-call ${callIndex}]`,
                        `${canonicalCall.name}`,
                        canonicalCall.argsText,
                        '[result]',
                        resultText,
                        '[/tool-call]',
                    ].join('\n'));
                }

                // If every receipt inside a trailing VCP_TOOL_BATCH user message has been hydrated
                // into its paired tool-call block, omit the volatile timestamp wrapper so tool_loop
                // and next-turn hostedToolHistory replay produce identical canonical unitHashes.
                if (trailingReceiptMsgIndices.length > 0) {
                    const remainingByMsg = new Map();
                    trailingLegacyEntries.forEach((entry, lIdx) => {
                        if (!consumedLegacyIndices.has(lIdx)) {
                            const arr = remainingByMsg.get(entry.messageIndex) || [];
                            arr.push(entry);
                            remainingByMsg.set(entry.messageIndex, arr);
                        }
                    });
                    for (const msgIdx of trailingReceiptMsgIndices) {
                        const leftover = remainingByMsg.get(msgIdx);
                        if (!leftover || leftover.length === 0) {
                            consumed.add(msgIdx);
                        }
                    }
                }

                blocks.push([
                    '[assistant]',
                    messageContentForCanonical(message),
                    ...callBlocks,
                    '[/assistant]',
                ].join('\n'));
                continue;
            }
        }

        const role = String(message.role || 'unknown');
        blocks.push(`[${role}]\n${messageContentForCanonical(message)}\n[/${role}]`);

        if (message.role === 'tool' || message.role === 'function') {
            const legacyResults = extractLegacyToolResults(message.content);
            for (const legacy of legacyResults) {
                blocks.push(`[legacy-tool-result]\n${trimOuterBlankLines(legacy.text)}\n[/legacy-tool-result]`);
            }
        }
    }

    return trimOuterBlankLines(blocks.join('\n'));
}

/**
 * Dual-phase canonical receipt fingerprint: strips tool_calls / role:tool wire
 * framing and hashes only [assistant prose] + ordered [toolName, unwrapped receipt body].
 * Produces the exact same hash for live `tool_loop` native FC exchanges AND
 * next-turn VCPChat `hostedToolHistory` sealed-receipt projections (where
 * `expandHostedHistoryMessage` strips `tool_calls` and `role:tool` and replays
 * optional `assistant(prose)` + `user(VCP_TOOL_BATCH)`).
 */
function normalizeReceiptBodyForDualPhase(value, preserveBlankLines = false) {
    // 流内 buildNativeToolMessages 合并多段 content[] 常以 \n\n 连接，而前端
    // visibleToolResults（VCP_TOOL_BATCH）常以 \n 连接；双相重放对称折叠连续空行，
    // 在不削弱正文篡改检测的前提下消除两段间空行差导致的跨轮哈希漂移。
    // preserveBlankLines=true 仅用于重放查表时向后兼容已落盘的旧版归档卡。
    const trimmed = trimOuterBlankLines(value);
    if (!trimmed) return '';
    return preserveBlankLines ? trimmed : trimmed.replace(/\n{2,}/g, '\n');
}

function canonicalizeReceiptTextPhase(messages, options = {}) {
    if (!Array.isArray(messages) || messages.length === 0) return '';
    const first = messages[0];
    if (!first || typeof first !== 'object') return '';
    const preserveBlankLines = Boolean(options?.preserveBlankLines);

    // Case 1: assistant with native tool_calls (+ role:tool + optional trailing VCP_TOOL_BATCH)
    if (first.role === 'assistant') {
        const calls = collectNativeToolCalls(first);
        if (calls.length > 0) {
            const immediateResults = [];
            let scan = 1;
            while (scan < messages.length && messages[scan]?.role === 'tool') {
                immediateResults.push({ index: scan, message: messages[scan] });
                scan += 1;
            }
            const trailingLegacyEntries = [];
            while (scan < messages.length && isPureToolReceiptUserMessage(messages[scan])) {
                const extracted = extractLegacyToolResults(messages[scan].content);
                for (const item of extracted) {
                    trailingLegacyEntries.push({ ...item, parsed: unwrapVcpReceiptBlock(item.text) });
                }
                scan += 1;
            }
            const usedResults = new Set();
            const consumedLegacyIndices = new Set();
            const resBlocks = [];
            for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
                const call = calls[callIndex];
                const canonicalCall = toolCallForCanonical(call);
                if (!canonicalCall) continue;
                let resultEntry = null;
                const callId = call.id;
                if (callId !== undefined && callId !== null) {
                    resultEntry = immediateResults.find(entry => !usedResults.has(entry.index) && entry.message?.tool_call_id === callId) || null;
                }
                if (!resultEntry) {
                    resultEntry = immediateResults.find(entry => !usedResults.has(entry.index)) || null;
                }
                let resultText = '';
                let resolvedToolName = String(canonicalCall.name || '').trim().toLowerCase();
                if (resultEntry) {
                    usedResults.add(resultEntry.index);
                    const rawResultText = messageContentForCanonical(resultEntry.message);
                    if (rawResultText.trim() === HOSTED_TOOL_SUMMARY_PLACEHOLDER && trailingLegacyEntries.length > 0) {
                        let lIdx = trailingLegacyEntries.findIndex((entry, idx) => {
                            if (consumedLegacyIndices.has(idx)) return false;
                            const lName = entry.parsed.toolName.toLowerCase();
                            return Boolean(lName) && (lName === resolvedToolName || lName.includes(resolvedToolName) || resolvedToolName.includes(lName));
                        });
                        if (lIdx < 0) lIdx = trailingLegacyEntries.findIndex((_, idx) => !consumedLegacyIndices.has(idx));
                        if (lIdx >= 0) {
                            consumedLegacyIndices.add(lIdx);
                            resultText = normalizeReceiptBodyForDualPhase(trailingLegacyEntries[lIdx].parsed.body, preserveBlankLines);
                            if (trailingLegacyEntries[lIdx].parsed.toolName) {
                                resolvedToolName = trailingLegacyEntries[lIdx].parsed.toolName.toLowerCase();
                            }
                        } else {
                            resultText = normalizeReceiptBodyForDualPhase(rawResultText, preserveBlankLines);
                        }
                    } else {
                        const unwrapped = unwrapVcpReceiptBlock(rawResultText);
                        resultText = normalizeReceiptBodyForDualPhase(unwrapped.wrapped ? unwrapped.body : rawResultText, preserveBlankLines);
                        if (unwrapped.wrapped && unwrapped.toolName) {
                            resolvedToolName = unwrapped.toolName.toLowerCase();
                        }
                    }
                }
                resBlocks.push(`[res ${callIndex}]\n${resolvedToolName}\n${resultText}\n[/res]`);
            }
            if (resBlocks.length === 0) return '';
            return trimOuterBlankLines([
                '[receipt-exchange]',
                '[prose]',
                messageContentForCanonical(first),
                ...resBlocks,
                '[/receipt-exchange]',
            ].join('\n'));
        }

        // Case 2: hostedToolHistory sealed-receipt pair: assistant(prose) + user(VCP_TOOL_BATCH)
        if (messages.length >= 2 && isPureToolReceiptUserMessage(messages[1])) {
            const resBlocks = [];
            let resIdx = 0;
            for (let i = 1; i < messages.length; i += 1) {
                if (!isPureToolReceiptUserMessage(messages[i])) continue;
                const extracted = extractLegacyToolResults(messages[i].content);
                for (const item of extracted) {
                    const parsed = unwrapVcpReceiptBlock(item.text);
                    const toolName = String(parsed.toolName || '').trim().toLowerCase();
                    const body = normalizeReceiptBodyForDualPhase(parsed.wrapped ? parsed.body : item.text, preserveBlankLines);
                    resBlocks.push(`[res ${resIdx}]\n${toolName}\n${body}\n[/res]`);
                    resIdx += 1;
                }
            }
            if (resBlocks.length === 0) return '';
            return trimOuterBlankLines([
                '[receipt-exchange]',
                '[prose]',
                messageContentForCanonical(first),
                ...resBlocks,
                '[/receipt-exchange]',
            ].join('\n'));
        }
    }

    // Case 3: hostedToolHistory standalone sealed receipt (when assistant had empty prose)
    if (messages.length === 1 && isPureToolReceiptUserMessage(first)) {
        const extracted = extractLegacyToolResults(first.content);
        if (extracted.length === 0) return '';
        const resBlocks = extracted.map((item, resIdx) => {
            const parsed = unwrapVcpReceiptBlock(item.text);
            const toolName = String(parsed.toolName || '').trim().toLowerCase();
            const body = normalizeReceiptBodyForDualPhase(parsed.wrapped ? parsed.body : item.text, preserveBlankLines);
            return `[res ${resIdx}]\n${toolName}\n${body}\n[/res]`;
        });
        return trimOuterBlankLines([
            '[receipt-exchange]',
            '[prose]',
            '',
            ...resBlocks,
            '[/receipt-exchange]',
        ].join('\n'));
    }

    return '';
}

function shouldAbsorbFollowingToolMessages(message, nativeCalls, legacyCalls) {
    const hasRawToolCalls = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
    return Boolean(message && message.role === 'assistant' &&
        (hasRawToolCalls || nativeCalls.length > 0 || legacyCalls.length > 0));
}

function isPureToolReceiptUserMessage(message, options = {}) {
    if (!message || typeof message !== 'object' || message.role !== 'user') return false;
    if (hasMediaMessage(message)) return false;
    const text = flattenMessageContent(message.content);
    if (resolveTrustedBackendSpan(message, text, options)) return false;
    if (isFrontendCheckpointText(text, 'user')) return false;
    const trimmed = normalizeNewlines(text).trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('<<<[VCP_TOOL_BATCH_START:') && (trimmed.includes('<<<[VCP_TOOL_BATCH_END:') || trimmed.endsWith(']>>>'))) {
        return true;
    }
    if (trimmed.startsWith('【工具返回批次开始') && trimmed.includes('【工具返回批次结束')) {
        return true;
    }
    if (trimmed.startsWith('<!-- VCP_TOOL_PAYLOAD -->')) {
        return true;
    }
    if (trimmed.startsWith('[[VCP调用结果信息汇总:') && trimmed.endsWith('VCP调用结果结束]]')) {
        return true;
    }
    return false;
}

/**
 * Segment messages into immutable atomic interaction units.  Native function
 * call exchanges are always assistant.tool_calls plus every immediately
 * following role:'tool' message (and any immediately following VCP_TOOL_BATCH
 * / VCP_TOOL_PAYLOAD receipt user message).  Orphan tools and protected
 * media/system messages remain standalone so replay can never cut through them.
 */
const UNIT_CACHE = new WeakMap();
const SESSION_PREFIX_CACHE = new Map();
const MAX_SESSION_PREFIX_SCOPES = 64;
const HAS_NATIVE_CRC32 = typeof zlib.crc32 === 'function';

function fastStringCrc(str) {
    if (typeof str !== 'string') return '0';
    if (!str.length) return '0:0';
    if (HAS_NATIVE_CRC32) {
        return `${str.length}:${zlib.crc32(str)}`;
    }
    let h = 2166136261;
    for (let i = 0; i < str.length; i += 1) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return `${str.length}:${h >>> 0}`;
}

function fastMessageFingerprint(msg) {
    if (!msg || typeof msg !== 'object') return null;
    let contentSig = '';
    const c = msg.content;
    if (typeof c === 'string') {
        contentSig = `s:${fastStringCrc(c)}`;
    } else if (c == null) {
        contentSig = 'n';
    } else if (Array.isArray(c)) {
        const parts = [];
        for (let i = 0; i < c.length; i += 1) {
            const p = c[i];
            if (typeof p === 'string') {
                parts.push(`s:${fastStringCrc(p)}`);
            } else if (p && typeof p === 'object' && typeof p.text === 'string' && (!p.type || p.type === 'text' || p.type === 'output_text' || p.type === 'input_text')) {
                parts.push(`t:${p.type || ''}:${fastStringCrc(p.text)}`);
            } else {
                return null;
            }
        }
        contentSig = `a:[${parts.join(',')}]`;
    } else {
        return null;
    }
    let tcSig = '';
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const tcs = [];
        for (let i = 0; i < msg.tool_calls.length; i += 1) {
            const tc = msg.tool_calls[i];
            if (!tc || typeof tc !== 'object') return null;
            const fn = tc.function;
            const rawArgs = fn ? fn.arguments : tc.arguments;
            if (typeof rawArgs === 'object' && rawArgs !== null) return null;
            const name = fn ? (fn.name || '') : (tc.name || '');
            tcs.push(`${tc.id || ''}|${name}|${fastStringCrc(String(rawArgs ?? ''))}`);
        }
        tcSig = tcs.join(';');
    } else if (msg.tool_calls) {
        return null;
    }
    let fcSig = '';
    if (msg.function_call && typeof msg.function_call === 'object') {
        if (typeof msg.function_call.arguments === 'object' && msg.function_call.arguments !== null) return null;
        fcSig = `${msg.function_call.name || ''}|${fastStringCrc(String(msg.function_call.arguments ?? ''))}`;
    }
    return `${msg.role || ''}|${msg.tool_call_id || ''}|${msg.__vcpMetaThinkingV3__ ? 1 : 0}|${contentSig}|${tcSig}|${fcSig}`;
}

function buildAtomicUnitObject({ unitIndex, kind, startIdx, endIdx, unitMessages, protectedUnit, backendSpan, spanMeta, computed }) {
    const unit = {
        unitIndex,
        kind,
        startIdx,
        endIdx,
        messages: unitMessages,
        protected: Boolean(protectedUnit),
        isGenesisPin: false,
        isEphemeralInjection: computed.isEphemeralInjection,
        isBackendSpan: Boolean(backendSpan),
        spanMeta,
        hasNativeFc: computed.hasNativeFc,
        hasMedia: computed.hasMedia,
        estimatedTokens: computed.estimatedTokens,
        toolCalls: computed.toolCalls,
        hasFlowlockCompact: computed.hasFlowlockCompact,
        hasFlowlockTerminal: computed.hasFlowlockTerminal,
    };
    Object.defineProperties(unit, {
        canonicalText: {
            enumerable: true,
            configurable: true,
            get() {
                if (computed._canonicalText === undefined) {
                    computed._canonicalText = canonicalizeUnitTextPhase(unit.messages);
                }
                return computed._canonicalText;
            },
            set(val) { computed._canonicalText = val; },
        },
        unitHash: {
            enumerable: true,
            configurable: true,
            get() {
                if (computed._unitHash === undefined) {
                    computed._unitHash = makeUnitHash(unit.canonicalText);
                }
                return computed._unitHash;
            },
            set(val) { computed._unitHash = val; },
        },
        receiptUnitHash: {
            enumerable: true,
            configurable: true,
            get() {
                if (computed._receiptUnitHash === undefined) {
                    const rc = canonicalizeReceiptTextPhase(unit.messages);
                    computed._receiptUnitHash = rc ? makeUnitHash(rc) : unit.unitHash;
                }
                return computed._receiptUnitHash;
            },
            set(val) { computed._receiptUnitHash = val; },
        },
        legacyReceiptUnitHash: {
            enumerable: false,
            configurable: true,
            get() {
                if (computed._legacyReceiptUnitHash === undefined) {
                    const rc = canonicalizeReceiptTextPhase(unit.messages, { preserveBlankLines: true });
                    computed._legacyReceiptUnitHash = rc ? makeUnitHash(rc) : unit.unitHash;
                }
                return computed._legacyReceiptUnitHash;
            },
            set(val) { computed._legacyReceiptUnitHash = val; },
        },
        toolResults: {
            enumerable: true,
            configurable: true,
            get() {
                if (computed._toolResults === undefined) {
                    computed._toolResults = collectUnitToolResults(unit.messages);
                }
                return computed._toolResults;
            },
            set(val) { computed._toolResults = val; },
        },
    });
    return unit;
}

function snapshotMessageSig(msg) {
    return {
        msg,
        role: msg?.role,
        content: msg?.content,
        toolCalls: msg?.tool_calls,
        functionCall: msg?.function_call,
        toolCallId: msg?.tool_call_id,
        metaFlag: msg?.__vcpMetaThinkingV3__,
    };
}

function matchesUnitCache(entry, kind, unitMessages) {
    if (!entry || entry.kind !== kind || entry.sigs.length !== unitMessages.length) return false;
    for (let i = 0; i < unitMessages.length; i += 1) {
        const s = entry.sigs[i];
        const m = unitMessages[i];
        if (
            s.msg !== m
            || s.role !== m?.role
            || s.content !== m?.content
            || s.toolCalls !== m?.tool_calls
            || s.functionCall !== m?.function_call
            || s.toolCallId !== m?.tool_call_id
            || s.metaFlag !== m?.__vcpMetaThinkingV3__
        ) {
            return false;
        }
        // Only trust string/null/undefined content for O(1) ref equality; objects/arrays may be mutated in place.
        if (typeof s.content === 'object' && s.content !== null) return false;
        if (Array.isArray(s.toolCalls) && s.toolCalls.length > 0 && s.toolCalls.some(tc => tc && typeof tc === 'object' && typeof tc.function?.arguments === 'object')) {
            return false;
        }
    }
    return true;
}

function segmentAtomicUnits(messages, options = {}) {
    const source = Array.isArray(messages) ? messages : [];
    const units = [];
    let index = 0;

    const scopeCacheKey = typeof options?.scopeKey === 'string' && options.scopeKey.trim()
        ? options.scopeKey.trim()
        : '';
    const cachedPrefix = scopeCacheKey ? SESSION_PREFIX_CACHE.get(scopeCacheKey) : null;
    const nextPrefixEntries = scopeCacheKey ? [] : null;

    if (cachedPrefix && cachedPrefix.length > 0 && source.length > 0) {
        for (let pIdx = 0; pIdx < cachedPrefix.length; pIdx += 1) {
            const entry = cachedPrefix[pIdx];
            const endExclusive = index + entry.msgCount;
            if (endExclusive > source.length) break;
            if (entry.backendSpan) break;
            let matched = true;
            for (let k = 0; k < entry.msgCount; k += 1) {
                const curMsg = source[index + k];
                const prevSig = entry.sigs ? entry.sigs[k] : null;
                if (
                    prevSig
                    && prevSig.msg === curMsg
                    && prevSig.role === curMsg?.role
                    && prevSig.content === curMsg?.content
                    && prevSig.toolCalls === curMsg?.tool_calls
                    && prevSig.functionCall === curMsg?.function_call
                    && prevSig.toolCallId === curMsg?.tool_call_id
                    && prevSig.metaFlag === curMsg?.__vcpMetaThinkingV3__
                    && (typeof prevSig.content !== 'object' || prevSig.content === null)
                ) {
                    continue;
                }
                const fp = fastMessageFingerprint(curMsg);
                if (!fp || fp !== entry.fps[k]) {
                    matched = false;
                    break;
                }
            }
            if (!matched) break;
            // Guard against a newly appended role:'tool' or VCP_TOOL_BATCH merging into the last cached unit.
            // Only needed at the tail of cachedPrefix (or if the next cached unit will not match nextMsg anyway).
            if (endExclusive < source.length && pIdx === cachedPrefix.length - 1) {
                const nextMsg = source[endExclusive];
                if (nextMsg && (nextMsg.role === 'tool' || (nextMsg.role === 'user' && isPureToolReceiptUserMessage(nextMsg, options)))) {
                    break;
                }
            }
            const unitMessages = entry.msgCount === 1
                ? [source[index]]
                : source.slice(index, endExclusive);
            units.push(buildAtomicUnitObject({
                unitIndex: units.length,
                kind: entry.kind,
                startIdx: index,
                endIdx: endExclusive - 1,
                unitMessages,
                protectedUnit: entry.protectedUnit,
                backendSpan: false,
                spanMeta: null,
                computed: entry.computed,
            }));
            if (nextPrefixEntries) nextPrefixEntries.push(entry);
            index = endExclusive;
        }
    }

    while (index < source.length) {
        const message = source[index] || {};
        const role = message.role;
        const text = flattenMessageContent(message.content);
        const nativeCalls = collectNativeToolCalls(message);
        const legacyCalls = extractLegacyToolCalls(message.content);
        const trustedSpanMeta = resolveTrustedBackendSpan(message, text, options);
        const backendSpan = Boolean(trustedSpanMeta);
        const frontendCheckpoint = !backendSpan && isFrontendCheckpointText(text, role);
        const isOrphanTool = (role === 'tool' || role === 'function');

        let endIdx = index;
        let kind = 'plain';
        let unitMessages = [message];

        if (SYSTEM_ROLES.has(role)) {
            kind = 'system';
            unitMessages = [message];
        } else if (backendSpan) {
            kind = 'backend-span';
        } else if (frontendCheckpoint) {
            kind = 'frontend-checkpoint';
        } else if (shouldAbsorbFollowingToolMessages(message, nativeCalls, legacyCalls)) {
            kind = 'fc-exchange';
            let scan = index + 1;
            while (scan < source.length && source[scan]?.role === 'tool') {
                unitMessages.push(source[scan]);
                scan += 1;
            }
            while (scan < source.length && isPureToolReceiptUserMessage(source[scan], options)) {
                unitMessages.push(source[scan]);
                scan += 1;
            }
            endIdx = scan - 1;
        } else if (role === 'assistant' && index + 1 < source.length && isPureToolReceiptUserMessage(source[index + 1], options)) {
            // Sealed-receipt exchange projected by VCPChat hostedToolHistory:
            // each assistant prose turn pairs with at most ONE immediately following VCP_TOOL_BATCH;
            // subsequent VCP_TOOL_BATCH messages belong to later empty-prose hops.
            kind = 'fc-exchange';
            unitMessages.push(source[index + 1]);
            endIdx = index + 1;
        } else if (isOrphanTool) {
            // A role:'tool' that was not absorbed above has no matching call.
            // It is protected and can never be folded or replayed.
            kind = 'plain';
        }

        const anchorMsg = unitMessages[0];
        const cachedEntry = anchorMsg && typeof anchorMsg === 'object' ? UNIT_CACHE.get(anchorMsg) : null;
        let computed = null;
        if (matchesUnitCache(cachedEntry, kind, unitMessages)) {
            computed = cachedEntry.data;
        } else {
            const allNativeCalls = [];
            let hasNativeFc = false;
            let hasMedia = false;
            for (let localIndex = 0; localIndex < unitMessages.length; localIndex += 1) {
                const current = unitMessages[localIndex];
                const calls = localIndex === 0 ? nativeCalls : collectNativeToolCalls(current);
                const legacy = localIndex === 0 ? legacyCalls : extractLegacyToolCalls(current?.content);
                if (calls.length > 0) {
                    hasNativeFc = true;
                    allNativeCalls.push(...calls);
                }
                allNativeCalls.push(...legacy);
                if (hasMediaMessage(current)) hasMedia = true;
            }
            const flowlock = detectFlowlockMarkers(unitMessages);
            const ephemeralInjection = unitMessages.length === 1 && isEphemeralSystemInjectionText(text, role);
            const estimatedTokens = unitMessages.reduce((sum, item) => sum + estimateTokens(item), 0);
            computed = {
                hasNativeFc,
                hasMedia,
                estimatedTokens,
                _canonicalText: undefined,
                _unitHash: undefined,
                _receiptUnitHash: undefined,
                _toolResults: undefined,
                toolCalls: allNativeCalls,
                hasFlowlockCompact: flowlock.compact,
                hasFlowlockTerminal: flowlock.terminal,
                isEphemeralInjection: Boolean(ephemeralInjection),
            };
            if (anchorMsg && typeof anchorMsg === 'object') {
                UNIT_CACHE.set(anchorMsg, {
                    kind,
                    sigs: unitMessages.map(snapshotMessageSig),
                    data: computed,
                });
            }
        }

        const protectedUnit = SYSTEM_ROLES.has(role) ||
            frontendCheckpoint ||
            computed.hasMedia ||
            isOrphanTool;
        const spanMeta = trustedSpanMeta;

        units.push(buildAtomicUnitObject({
            unitIndex: units.length,
            kind,
            startIdx: index,
            endIdx,
            unitMessages,
            protectedUnit,
            backendSpan,
            spanMeta,
            computed,
        }));

        if (nextPrefixEntries && !backendSpan) {
            const fps = [];
            let allFpValid = true;
            for (let k = 0; k < unitMessages.length; k += 1) {
                const fp = fastMessageFingerprint(unitMessages[k]);
                if (!fp) { allFpValid = false; break; }
                fps.push(fp);
            }
            if (allFpValid && nextPrefixEntries.length === units.length - 1) {
                nextPrefixEntries.push({
                    msgCount: unitMessages.length,
                    kind,
                    fps,
                    sigs: unitMessages.map(snapshotMessageSig),
                    protectedUnit: Boolean(protectedUnit),
                    backendSpan: false,
                    computed,
                });
            }
        }

        index = endIdx + 1;
    }

    if (scopeCacheKey && nextPrefixEntries && nextPrefixEntries.length > 0) {
        if (SESSION_PREFIX_CACHE.has(scopeCacheKey)) {
            SESSION_PREFIX_CACHE.delete(scopeCacheKey);
        } else if (SESSION_PREFIX_CACHE.size >= MAX_SESSION_PREFIX_SCOPES) {
            const oldestKey = SESSION_PREFIX_CACHE.keys().next().value;
            SESSION_PREFIX_CACHE.delete(oldestKey);
        }
        SESSION_PREFIX_CACHE.set(scopeCacheKey, nextPrefixEntries);
    }

    for (const unit of units) {
        const realUser = unit.messages.find(message => isRealUserMessage(message));
        if (realUser) {
            unit.isGenesisPin = true;
            break;
        }
        if (options?.stopGenesisScan === true) break;
    }

    return units;
}

function cloneMessageForReplay(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return message;
    return { ...message };
}

function cardMessageFromCache(cached) {
    if (!cached) return null;
    if (cached.cardMessage && typeof cached.cardMessage === 'object') {
        return cloneMessageForReplay(cached.cardMessage);
    }
    if (typeof cached.cardContent === 'string') {
        return { role: 'user', content: cached.cardContent };
    }
    if (cached.card && typeof cached.card === 'object') {
        if (cached.card.cardMessage && typeof cached.card.cardMessage === 'object') {
            return cloneMessageForReplay(cached.card.cardMessage);
        }
        if (typeof cached.card.cardContent === 'string') {
            return { role: 'user', content: cached.card.cardContent };
        }
        if (typeof cached.card.content === 'string') {
            return { role: 'user', content: cached.card.content };
        }
    }
    if (typeof cached.content === 'string') {
        return { role: 'user', content: cached.content };
    }
    return null;
}

function safeLookupSpan(store, spanHash, scopeSalt = '') {
    if (!store) return null;
    let rec = null;
    if (typeof store.lookupBySpanHash === 'function') {
        try {
            rec = store.lookupBySpanHash(spanHash, { scopeKey: scopeSalt });
        } catch {
            return null;
        }
    } else if (store instanceof Map) {
        rec = store.get(spanHash) || null;
    } else if (typeof store.get === 'function') {
        try { rec = store.get(spanHash) || null; } catch { return null; }
    }
    if (rec && scopeSalt && rec.scopeKey && rec.scopeKey !== scopeSalt) {
        return null;
    }
    return rec;
}

function replayUnitKey(unit) {
    if (unit?.isBackendSpan && unit.spanMeta?.spanId) return unit.spanMeta.spanId;
    return unit?.unitHash || '';
}

function replayUnitAltKey(unit) {
    if (unit?.isBackendSpan && unit.spanMeta?.spanId) return unit.spanMeta.spanId;
    return unit?.receiptUnitHash || unit?.unitHash || '';
}

function replayUnitLegacyAltKey(unit) {
    if (unit?.isBackendSpan && unit.spanMeta?.spanId) return unit.spanMeta.spanId;
    return unit?.legacyReceiptUnitHash || unit?.receiptUnitHash || unit?.unitHash || '';
}

function clampInteger(value, fallback, min, max) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function collectCandidateLengths(scopeIndex, firstKey, maxLen) {
    const lengths = new Set();
    const addFromBucket = bucket => {
        if (!bucket) return;
        if (firstKey) {
            const indexed = bucket.byFirstKey.get(firstKey);
            if (indexed) {
                for (const len of indexed) {
                    if (len >= 1 && len <= maxLen) lengths.add(len);
                }
            }
        }
        if (bucket.unindexedLengths && bucket.unindexedLengths.size > 0) {
            for (const len of bucket.unindexedLengths) {
                if (len >= 1 && len <= maxLen) lengths.add(len);
            }
        }
    };
    addFromBucket(scopeIndex.scopeBucket);
    addFromBucket(scopeIndex.globalBucket);
    if (lengths.size <= 1) return [...lengths];
    return [...lengths].sort((a, b) => b - a);
}

function collectReplayCandidates(units, start, runEnd, store, maxDepth, scopeSalt = '', scopeIndex = undefined, options = {}) {
    const maxLen = runEnd - start;
    if (maxLen <= 0) return [];
    const allowStaged = options?.allowStaged === true;
    const candidates = [];

    let probeLengths = null;
    if (scopeIndex !== undefined) {
        if (scopeIndex === null) return candidates;
        const firstKey = replayUnitKey(units[start]);
        const primaryLens = collectCandidateLengths(scopeIndex, firstKey, maxLen);
        if (scopeIndex.hasAltHashes !== false) {
            const altFirstKey = replayUnitAltKey(units[start]);
            const legacyAltFirstKey = replayUnitLegacyAltKey(units[start]);
            const altLens = (altFirstKey && altFirstKey !== firstKey)
                ? collectCandidateLengths(scopeIndex, altFirstKey, maxLen)
                : [];
            const legacyLens = (legacyAltFirstKey && legacyAltFirstKey !== firstKey && legacyAltFirstKey !== altFirstKey)
                ? collectCandidateLengths(scopeIndex, legacyAltFirstKey, maxLen)
                : [];
            if (altLens.length > 0 || legacyLens.length > 0) {
                const merged = new Set([...primaryLens, ...altLens, ...legacyLens]);
                probeLengths = [...merged].sort((a, b) => b - a);
            } else {
                probeLengths = primaryLens;
            }
        } else {
            probeLengths = primaryLens;
        }
        if (probeLengths.length === 0) return candidates;
    } else if (store instanceof Map && store.size === 0) {
        return candidates;
    }

    const probeLength = length => {
        const slice = units.slice(start, start + length);
        let maxSpanLevel = 0;
        for (const u of slice) {
            if (u && u.isBackendSpan && u.spanMeta && Number(u.spanMeta.level) > maxSpanLevel) {
                maxSpanLevel = Number(u.spanMeta.level);
            }
        }
        const targetLevel = maxSpanLevel > 0 ? maxSpanLevel + 1 : 1;
        if (targetLevel > maxDepth) return false;
        // Never re-wrap a single existing span into the same span.
        if (slice.length === 1 && maxSpanLevel > 0) return false;
        const keys = slice.map(replayUnitKey);
        let spanHash = computeSpanHash(targetLevel, keys, scopeSalt);
        let cached = safeLookupSpan(store, spanHash, scopeSalt);
        if (!cached && (scopeIndex === undefined || scopeIndex.hasAltHashes !== false)) {
            const altKeys = slice.map(replayUnitAltKey);
            let hasAltDiff = false;
            for (let i = 0; i < keys.length; i += 1) {
                if (altKeys[i] !== keys[i]) { hasAltDiff = true; break; }
            }
            if (hasAltDiff) {
                const altSpanHash = computeSpanHash(targetLevel, altKeys, scopeSalt);
                const altCached = safeLookupSpan(store, altSpanHash, scopeSalt);
                if (altCached) {
                    spanHash = altSpanHash;
                    cached = altCached;
                }
            }
            if (!cached) {
                const legacyAltKeys = slice.map(replayUnitLegacyAltKey);
                let hasLegacyDiff = false;
                for (let i = 0; i < keys.length; i += 1) {
                    if (legacyAltKeys[i] !== keys[i] && legacyAltKeys[i] !== altKeys[i]) { hasLegacyDiff = true; break; }
                }
                if (hasLegacyDiff) {
                    const legacySpanHash = computeSpanHash(targetLevel, legacyAltKeys, scopeSalt);
                    const legacyCached = safeLookupSpan(store, legacySpanHash, scopeSalt);
                    if (legacyCached) {
                        spanHash = legacySpanHash;
                        cached = legacyCached;
                    }
                }
            }
        }
        if (cached && cached.staged === true && !allowStaged) {
            return false;
        }
        const cardMessage = cardMessageFromCache(cached);
        if (cardMessage) {
            candidates.push({
                start,
                end: start + length,
                level: targetLevel,
                spanHash,
                spanId: cached?.spanId || makeSpanId(spanHash),
                cached,
                cardMessage,
            });
            return true;
        }
        return false;
    };

    if (probeLengths) {
        for (const length of probeLengths) {
            if (probeLength(length)) break;
        }
    } else {
        for (let length = maxLen; length >= 1; length -= 1) {
            if (probeLength(length)) break;
        }
    }
    return candidates;
}

/**
 * Replay cached span cards over a message list. Each pass dynamically computes
 * the target level from each candidate slice (L1 for raw units, L(max+1) for
 * child spans) and matches the longest cached key run first until fixed point.
 * Protected and genesis units are hard walls; the final N units are untouched.
 */
function replayCachedSpans(messages, store, options = {}) {
    const original = Array.isArray(messages) ? messages.slice() : [];
    let current = original.slice();
    const maxDepth = clampInteger(options.maxDepth, DEFAULT_MAX_REPLAY_DEPTH, 1, 8);
    const tailCount = clampInteger(
        options.minProtectedTailUnits,
        DEFAULT_MIN_PROTECTED_TAIL_UNITS,
        0,
        1000000
    );
    const scopeSalt = options.scopeSalt !== undefined
        ? String(options.scopeSalt || '')
        : computeScopeSalt(original, options.sessionId || '');
    const segOpts = store && typeof store.getSpan === 'function' ? { store, scopeKey: scopeSalt } : {};
    const hasIndexedStore = Boolean(store && typeof store.getReplayScopeIndex === 'function');
    const scopeIndex = hasIndexedStore ? store.getReplayScopeIndex(scopeSalt) : undefined;
    const initialUnits = Array.isArray(options.initialUnits) ? options.initialUnits : null;
    const allowStaged = options.allowStaged === true;
    const activateStaged = options.activateStaged === true;

    if (hasIndexedStore && scopeIndex === null) {
        return {
            messages: current,
            replayedSpans: [],
            passCount: 0,
            scopeSalt,
            units: initialUnits || segmentAtomicUnits(current, segOpts),
        };
    }

    const replayedSpans = [];
    let passCount = 0;
    let currentUnits = initialUnits;
    let needsFinalSegment = false;
    let touchedUnitIndices = null;

    for (let depth = 0; depth < maxDepth; depth += 1) {
        const units = currentUnits || segmentAtomicUnits(current, segOpts);
        currentUnits = units;
        needsFinalSegment = false;

        // 构造跳过瞬态注入托盘（MemoryThinkingTray 等 isEphemeralInjection 单元）的逻辑视图：
        // 即使托盘按 depth=3 等深度插进了某张已归档缓存卡的连续区间内，也不腰斩 Pass 1 重放；
        // 替换卡片时再将被夹在跨度内部的瞬态托盘原封不动保留在卡片之后，零数据丢失。
        const durableIndices = [];
        const durableUnits = [];
        for (let i = 0; i < units.length; i += 1) {
            if (units[i]?.isEphemeralInjection) continue;
            durableIndices.push(i);
            durableUnits.push(units[i]);
        }

        const tailStart = Math.max(0, durableUnits.length - tailCount);
        const replacements = [];
        let cursor = 0;

        while (cursor < durableUnits.length) {
            const unit = durableUnits[cursor];
            const eligible = unit &&
                !unit.protected &&
                !unit.isGenesisPin &&
                cursor < tailStart;
            if (!eligible) {
                cursor += 1;
                continue;
            }

            let runEnd = cursor + 1;
            while (runEnd < durableUnits.length) {
                const next = durableUnits[runEnd];
                if (!next || next.protected || next.isGenesisPin || runEnd >= tailStart) break;
                runEnd += 1;
            }

            // On depth >= 1, a run that contains no newly inserted backend-span already missed on earlier passes.
            if (touchedUnitIndices && touchedUnitIndices.size > 0) {
                let runHasTouched = false;
                for (let dIdx = cursor; dIdx < runEnd; dIdx += 1) {
                    if (touchedUnitIndices.has(durableIndices[dIdx])) { runHasTouched = true; break; }
                }
                if (!runHasTouched) {
                    cursor = runEnd;
                    continue;
                }
            }

            const matches = collectReplayCandidates(
                durableUnits,
                cursor,
                runEnd,
                store,
                maxDepth,
                scopeSalt,
                scopeIndex,
                { allowStaged }
            );
            if (matches.length > 0) {
                const match = matches[0];
                const physStart = durableIndices[match.start];
                const physEnd = durableIndices[match.end - 1] + 1;
                replacements.push({
                    ...match,
                    physStart,
                    physEnd,
                });
                cursor = match.end;
            } else {
                cursor += 1;
            }
        }

        if (replacements.length === 0) break;

        const nextMessages = [];
        const nextUnits = [];
        const nextTouched = new Set();
        let sourceUnit = 0;
        let replacementIndex = 0;
        const pushClonedUnit = (unit) => {
            const msgStartIdx = nextMessages.length;
            for (const message of unit.messages) nextMessages.push(message);
            const msgEndIdx = nextMessages.length - 1;
            const clonedUnit = Object.defineProperties(Object.create(Object.getPrototypeOf(unit)), Object.getOwnPropertyDescriptors(unit));
            clonedUnit.unitIndex = nextUnits.length;
            clonedUnit.startIdx = msgStartIdx;
            clonedUnit.endIdx = msgEndIdx;
            nextUnits.push(clonedUnit);
        };

        while (sourceUnit < units.length) {
            const replacement = replacements[replacementIndex];
            if (replacement && sourceUnit === replacement.physStart) {
                const displacedEphemerals = [];
                for (let i = replacement.physStart; i < replacement.physEnd; i += 1) {
                    if (units[i]?.isEphemeralInjection) {
                        displacedEphemerals.push(units[i]);
                    }
                }
                const cardMsg = cloneMessageForReplay(replacement.cardMessage);
                const msgStartIdx = nextMessages.length;
                nextMessages.push(cardMsg);
                const spanUnit = segmentAtomicUnits([cardMsg], { ...segOpts, scopeKey: '', stopGenesisScan: true })[0];
                if (spanUnit) {
                    spanUnit.unitIndex = nextUnits.length;
                    spanUnit.startIdx = msgStartIdx;
                    spanUnit.endIdx = msgStartIdx;
                    spanUnit.isGenesisPin = false;
                    nextTouched.add(nextUnits.length);
                    nextUnits.push(spanUnit);
                }
                for (const ephemUnit of displacedEphemerals) {
                    pushClonedUnit(ephemUnit);
                }
                sourceUnit = replacement.physEnd;
                replacementIndex += 1;
                const wasStaged = Boolean(replacement.cached?.staged);
                if (wasStaged && activateStaged && typeof store?.markSpanActivated === 'function') {
                    store.markSpanActivated(replacement.spanId);
                }
                replayedSpans.push({
                    spanId: replacement.spanId,
                    spanHash: replacement.spanHash,
                    level: replacement.level,
                    start: replacement.physStart,
                    end: replacement.physEnd,
                    ...(wasStaged ? { wasStaged: true } : {}),
                });
                continue;
            }
            pushClonedUnit(units[sourceUnit]);
            sourceUnit += 1;
        }
        current = nextMessages;
        currentUnits = nextUnits;
        touchedUnitIndices = nextTouched;
        needsFinalSegment = false;
        passCount += 1;
    }

    return {
        messages: current,
        replayedSpans,
        passCount,
        scopeSalt,
        units: needsFinalSegment || !currentUnits ? segmentAtomicUnits(current, segOpts) : currentUnits,
    };
}

function sameId(left, right) {
    if (left === undefined || left === null || right === undefined || right === null) return false;
    return typeof left === typeof right && left === right;
}

function verifyFcPairingInvariant(messages) {
    if (!Array.isArray(messages)) {
        return { ok: false, reason: 'messages-not-array', index: -1 };
    }

    const consumedToolIndices = new Set();
    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        if (!message || typeof message !== 'object') {
            return { ok: false, reason: 'invalid-message', index };
        }

        if (message.role === 'tool' && !consumedToolIndices.has(index)) {
            return { ok: false, reason: 'orphan-tool-result', index };
        }

        if (message.role !== 'assistant' || message.tool_calls == null) continue;
        if (!Array.isArray(message.tool_calls)) {
            return { ok: false, reason: 'tool-calls-not-array', index };
        }

        const calls = message.tool_calls.filter(call => call && typeof call === 'object');
        if (calls.length === 0) continue;
        const callIds = [];
        for (const call of calls) {
            if (call.id === undefined || call.id === null || call.id === '') {
                return { ok: false, reason: 'missing-tool-call-id', index };
            }
            if (callIds.some(id => sameId(id, call.id))) {
                return { ok: false, reason: 'duplicate-tool-call-id', index };
            }
            callIds.push(call.id);
        }

        let scan = index + 1;
        const resultIds = [];
        while (scan < messages.length && messages[scan]?.role === 'tool') {
            if (consumedToolIndices.has(scan)) {
                return { ok: false, reason: 'duplicate-tool-result-message', index: scan };
            }
            const result = messages[scan];
            if (result.tool_call_id === undefined || result.tool_call_id === null || result.tool_call_id === '') {
                return { ok: false, reason: 'missing-tool-result-id', index: scan };
            }
            if (!callIds.some(id => sameId(id, result.tool_call_id))) {
                return { ok: false, reason: 'unexpected-tool-result-id', index: scan };
            }
            if (resultIds.some(id => sameId(id, result.tool_call_id))) {
                return { ok: false, reason: 'duplicate-tool-result-id', index: scan };
            }
            resultIds.push(result.tool_call_id);
            consumedToolIndices.add(scan);
            scan += 1;
        }

        if (resultIds.length !== callIds.length) {
            return {
                ok: false,
                reason: resultIds.length === 0 ? 'missing-tool-results' : 'truncated-tool-results',
                index,
            };
        }
    }

    return { ok: true, reason: '', index: -1 };
}

module.exports = {
    SPAN_CARD_PREFIX,
    estimateTokens,
    flattenMessageContent,
    unwrapVcpReceiptBlock,
    stripEphemeralSystemNoticeHeader,
    stripTrailingSystemReminder,
    isEphemeralSystemInjectionText,
    isRealUserMessage,
    parseSpanCardHeader,
    canonicalizeUnitTextPhase,
    canonicalizeReceiptTextPhase,
    computeScopeSalt,
    computeSpanHash,
    makeSpanId,
    replayUnitAltKey,
    segmentAtomicUnits,
    replayCachedSpans,
    verifyFcPairingInvariant,
};
