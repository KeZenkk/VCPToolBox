'use strict';

/**
 * Context Continuity Engine (CCE) v2 — 阶段 3 (①-A) RAG 区块原位回放与尾增投影引擎
 *
 * 物理目标：
 * 1. Turn 1 首次交付的 RAG 条目以确定性格式落位在对应用户锚点（anchor）的固定槽位，
 *    并在 Turn 1 响应完成 + 客户端 history.json 落盘 commitAck 双重确认后进入受控 FragmentStore。
 * 2. Turn 2+ 从 FragmentStore 按合法存活 anchors 原位回放旧 RAG 条目（与 Turn 1 100% 字节一致），
 *    同时用 ProducerRegistry 单一交付互斥锁抑制旧托盘里重复召回的条目，尾部仅吐出未在窗的增量 ΔRAG。
 * 3. 对同路径改版（revision 变化），严禁回改旧轮原位，只在当前轮尾部追加新版，保证前缀缓存与 Stravia 直线不断链。
 * 4. 严格服从 fail-closed 门禁：
 *    - 默认关闭（allowInPlaceReplay !== true 或 allowInMemoryPayload !== true 时零行为变化）
 *    - 未确认 pending 候选绝不回放；删改撤权/锚点消失/本话题忘掉立即生效且绝不复活
 *    - 错误占位 RAG 块原样透传，非 RAG 托盘内容（时钟/天气/论坛等）完整保真。
 */

const crypto = require('crypto');
const { preserveArrayMetadata, isValidToolTransactionBoundary } = require('./planner');
const { parseRagBlock, isErrorBody, extractRagEntries } = require('./memoryProjection');
const { createDefaultProducerRegistry, planRagProducer } = require('./producers');

const RAG_BLOCK_GLOBAL_RE = /<!--\s*VCP_RAG_BLOCK_START\s+\{[\s\S]*?\}\s*-->[\s\S]*?<!--\s*VCP_RAG_BLOCK_END\s*-->/g;
const TRAY_HEADER_PREFIX = '[系统提示:]';
const CCE_RAG_SLOT_START = '<!-- VCP_CCE_RAG_SLOT';
const CCE_RAG_SLOT_END = '<!-- VCP_CCE_RAG_SLOT_END -->';
const RAG_PRODUCER_ID = 'rag_rivermemo';
const RAG_SOURCE_KIND = 'memory';
const RAG_SURFACE_MODES = Object.freeze({
  IN_PLACE_REPLAY: 'in_place_replay',
  TAIL_EPHEMERAL: 'tail_ephemeral',
  EPOCH_DELTA_REPLAY: 'epoch_delta_replay',
});
const SURFACE_LEAF_SOURCE_KIND = 'surface_leaf';
const SURFACE_LEAF_SCOPE = 'surface:leaf';
const LEADING_SYSTEM_NOTICE_RE = /^\s*\[系统通知[:：]?\][\s\S]*?\[系统通知结束\]\s*/;
const STANDALONE_SYSTEM_NOTICE_RE = /^\s*\[系统通知[:：]?\][\s\S]*?\[系统通知结束\]\s*$/;
const CAPTURE_LEAF_HEADER = '[系统提示:]\n[本轮实时采集画面与信息]';
const TRAILING_SCREENSHOT_ARCHIVE_INLINE_RE = /\r?\n[ \t]*(\[本轮截图存档\][ \t]+file:\/\/\/[^\r\n]+)[ \t]*$/;
const STANDALONE_SCREENSHOT_ARCHIVE_RE = /^[ \t]*(\[本轮截图存档\][ \t]+file:\/\/\/[^\r\n]+)[ \t]*$/;
const EMPTY_RAG_DIVIDER_RE = /^[—─\-=]{3,}\s*以上是过往记忆区\s*[—─\-=]{3,}$/;
const EMPTY_RAG_LABEL_PREFIX_RE = /^[^\n]{1,64}[:：]\s*$/;
const EMPTY_RAG_STANDALONE_LABEL_RE = /^(?:这是)?[^\n:：]{1,64}(?:日记本|知识库|记忆库|记忆区)\s*[:：]\s*$/;
const EMPTY_RAG_TRAILING_PUNCT_RE = /^[ \t]*[。.．;；]?[ \t]*$/;
// 独立（非 VCP_RAG_BLOCK 包裹）的空检索回声区块与单行（如 TDBPlaceholderProcessor / AIMemoHandler / 未包裹记忆片段回声）
const EMPTY_RETRIEVAL_ECHO_BLOCK_RE = /(?:^|\r?\n)[ \t]*\[---\s*(?:TDB\s*冷知识库检索[^\r\n\]]*|从"[^"\r\n]+"中检索到的相关记忆片段|"[^"\r\n]+"\s*(?:多时间感知检索结果|语义组增强检索结果))\s*---\][ \t]*\r?\n(?:(?!\[---|\*\s*\[)[^\r\n]*\r?\n){0,4}[ \t]*(?:没有找到直接相关的(?:记忆|知识)片段[。.！!]?|\[检索到\s*0\s*条[^\r\n\]]*\])[ \t]*(?:\r?\n[ \t]*没有找到直接相关的(?:记忆|知识)片段[。.！!]?[ \t]*)?\r?\n[ \t]*\[---\s*(?:记忆片段结束|知识库检索结束|检索结束)\s*---\][ \t]*(?=\r?\n|$)/g;
const EMPTY_RETRIEVAL_ECHO_LINE_RE = /^(?:这是我获取的所有相关知识\/记忆\[\[(?:未找到相关记忆|知识库为空)\]\]|没有找到直接相关的(?:记忆|知识)片段[。.！!]?)$/;

// epoch_delta_replay 非 RAG 托盘结构块边界识别器
const TRAY_FENCE_NOTICE_START_RE = /^\s*\[系统通知[:：]?\]\s*$/;
const TRAY_FENCE_NOTICE_END_RE = /^\s*\[系统通知结束\]\s*$/;
const TRAY_FENCE_META_START_RE = /^[—─\-]{3,}\s*VCP元思维模块\s*[—─\-]{3,}$/;
const TRAY_FENCE_META_END_RE = /^[—─\-]{3,}\s*VCP元思考加载结束\s*[—─\-]{3,}$/;
const TRAY_FENCE_FORUM_START_RE = /^[—─\-]{3,}\s*VCP论坛模块\s*[—─\-]{3,}$/;
const TRAY_FENCE_DASH_CLOSE_RE = /^[—─\-]{4,}$/;
const TRAY_FENCE_REMINDER_START_RE = /^<system-reminder>(?:\s|$)/i;
const TRAY_FENCE_REMINDER_END_RE = /<\/system-reminder>\s*$/i;
const TRAY_HEADED_SECTION_RE = /^[—─\-]{3,}\s*\[([^\]]+)\]\s*[—─\-]{3,}$/;
const TRAY_MD_H1_RE = /^#\s+(.+)$/;
const TRAY_NON_DEDUP_ANCHOR_RE = /^\[本轮截图存档\]/;

function shaShort(text, len = 12) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, len);
}

/**
 * 与客户端 contextContinuityClient.js 保持同一确定性 FNV-1a 64 位双半摘要算法，
 * 用于在消息流被预处理插槽前后稳定认回客户端锚点（零额外依赖）。
 */
function deterministicContentDigest(text) {
  const str = String(text ?? '');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `fnv:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .join('\n');
  }
  if (content && typeof content.text === 'string') return content.text;
  return '';
}

function computeRagScopeKey(metadata) {
  if (!metadata || typeof metadata !== 'object') return 'rag:default';
  const dbName = String(metadata.dbName || '').trim();
  const virtualIndex = Boolean(metadata.virtualIndex);
  const diaries = Array.isArray(metadata.diaryNames)
    ? metadata.diaryNames.map((x) => String(x || '').trim()).filter(Boolean).sort().join('|')
    : '';
  const raw = `${dbName}||${virtualIndex ? '1' : '0'}||${diaries}`;
  return `rag:${shaShort(raw, 12)}`;
}

/**
 * 判断一条消息是否是 MemoryThinkingTray 搬运出的宿主托盘消息。
 */
function isHostTrayMessage(message) {
  if (!message || (message.role !== 'user' && message.role !== 'system')) return false;
  if (typeof message.content !== 'string') return false;
  return message.content.startsWith(`${TRAY_HEADER_PREFIX}\n`) || message.content.startsWith(`${TRAY_HEADER_PREFIX}\r\n`);
}

/**
 * 判断一条消息是否是 VCPTavern before_upstream 以 tailMode='push' 独立推入的纯 <system-reminder> 宿主消息。
 * 注意：此函数仅作形态判定，仍须经 mapMessagesToClientAnchors 的 clientHashSet 双盲核验后才认定为宿主托盘，
 * 绝不把用户手发的消息误收，也不纳入 isTrustedRagHostMessage。
 */
function isStandaloneSystemReminderMessage(message) {
  if (!message || message.role !== 'user' || typeof message.content !== 'string') return false;
  const extracted = extractTrailingSystemReminderFromText(message.content);
  return Boolean(extracted && extracted.standalone);
}

/**
 * 识别 VCPTavern relative/depth 注入的独立 `[系统通知]...[系统通知结束]` 宿主消息
 * （如 deepseekmemochat.json rule-1768242054809），仍须经 clientHashSet 双盲核验，绝不误伤用户正文。
 */
function isStandaloneSystemNoticeMessage(message) {
  if (!message || message.role !== 'user') return false;
  if (typeof message.content === 'string') {
    return STANDALONE_SYSTEM_NOTICE_RE.test(message.content);
  }
  if (Array.isArray(message.content) && message.content.length > 0) {
    if (!message.content.every((p) => p && p.type === 'text' && typeof p.text === 'string')) return false;
    const joined = message.content.map((p) => p.text).join('\n');
    return STANDALONE_SYSTEM_NOTICE_RE.test(joined);
  }
  return false;
}

/**
 * O(N) 无回溯地从字符串末尾提取最后一个完整闭合的 <system-reminder>...</system-reminder> 宿主提醒块。
 * 优先按标准拼接分隔符（\r\n\r\n 或 \n\n）精确还原（保住用户正文末尾自带的空格/换行），
 * 同时保留贪婪剥离备选供双盲哈希校验，绝不跨块吞并用户正文前部手写的 <system-reminder> 示例。
 */
function extractTrailingSystemReminderCandidatesFromText(text) {
  if (typeof text !== 'string' || !text) return [];
  const trimmedEnd = text.replace(/[ \t]+$/, '');
  const closeTag = '</system-reminder>';
  const openTag = '<system-reminder>';
  const lower = trimmedEnd.toLowerCase();
  if (!lower.endsWith(closeTag)) return [];
  const closeIdx = trimmedEnd.length - closeTag.length;
  const openIdx = lower.lastIndexOf(openTag, closeIdx);
  if (openIdx === -1) return [];
  if (lower.indexOf(closeTag, openIdx) !== closeIdx) return [];
  const reminderText = trimmedEnd.slice(openIdx).trim();
  const before = trimmedEnd.slice(0, openIdx);
  if (!before.trim()) {
    return [{ reminderText, strippedText: '', standalone: true }];
  }

  const results = [];
  const seen = new Set();
  const pushCandidate = (strippedText) => {
    if (!strippedText || seen.has(strippedText)) return;
    seen.add(strippedText);
    results.push({ reminderText, strippedText, standalone: false });
  };

  if (before.endsWith('\r\n\r\n')) {
    pushCandidate(before.slice(0, -4));
  } else if (before.endsWith('\n\n')) {
    pushCandidate(before.slice(0, -2));
  }
  const sepMatch = before.match(/(?:\r?\n[ \t]*)+$/);
  if (sepMatch) {
    pushCandidate(before.slice(0, sepMatch.index));
  }
  return results;
}

function extractTrailingSystemReminderFromText(text) {
  const candidates = extractTrailingSystemReminderCandidatesFromText(text);
  return candidates.length > 0 ? candidates[0] : null;
}

/**
 * 判断一条消息是否包含宿主可信的 VCP_RAG_BLOCK（仅扫宿主托盘消息或前导 system 消息，绝不把普通用户正文伪标记当真源）。
 */
function isTrustedRagHostMessage(message, index, leadingSystemCount) {
  if (!message || typeof message !== 'object') return false;
  if (index < leadingSystemCount && message.role === 'system') return true;
  if (isHostTrayMessage(message)) return true;
  return false;
}

function deterministicMessageDigest(msg) {
  const role = String(msg?.role || '');
  const text = extractMessageText(msg?.content);
  const toolCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls.map((c) => c?.id || '').join(',') : '';
  const toolCallId = msg?.tool_call_id || '';
  return deterministicContentDigest(`${role}|${text}|${toolCalls}|${toolCallId}`);
}

/**
 * 从消息 content（string 或多模态数组的首个 text part）中尝试剥离前导 [系统通知]...[系统通知结束] 块。
 * 仅用于与客户端锚点哈希对拍后确认属宿主注入（如 dailychat.json 的 rule-1768242054809），绝不误伤用户正文。
 */
function stripLeadingSystemNoticeFromContent(content) {
  if (typeof content === 'string') {
    const match = content.match(LEADING_SYSTEM_NOTICE_RE);
    if (!match) return null;
    const noticeText = match[0].trim();
    const strippedContent = content.slice(match[0].length);
    if (!noticeText || !strippedContent.trim()) return null;
    return { noticeText, strippedContent };
  }
  if (Array.isArray(content)) {
    const firstTextIdx = content.findIndex((part) => part && part.type === 'text' && typeof part.text === 'string');
    if (firstTextIdx === -1) return null;
    const origText = content[firstTextIdx].text;
    const match = origText.match(LEADING_SYSTEM_NOTICE_RE);
    if (!match) return null;
    const noticeText = match[0].trim();
    const nextText = origText.slice(match[0].length);
    if (!noticeText) return null;
    const nextParts = content.slice();
    if (nextText.trim()) {
      nextParts[firstTextIdx] = { ...content[firstTextIdx], text: nextText };
    } else {
      nextParts.splice(firstTextIdx, 1);
      if (nextParts.length === 0) return null;
    }
    return { noticeText, strippedContent: nextParts };
  }
  return null;
}

/**
 * 从消息 content（string 或多模态数组的末尾 text part）中尝试剥离 ScreenshotArchiver 注入的
 * `[本轮截图存档] file:///...` 尾部装饰。
 * 仅用于与客户端锚点哈希双盲对拍后确认属宿主注入，绝不误伤用户正文。
 */
function stripTrailingScreenshotArchiveFromContent(content) {
  if (typeof content === 'string') {
    const match = content.match(TRAILING_SCREENSHOT_ARCHIVE_INLINE_RE);
    if (!match) return null;
    const archiveText = match[1].trim();
    const strippedContent = content.slice(0, match.index);
    if (!archiveText || !strippedContent.trim()) return null;
    return { archiveText, strippedContent };
  }
  if (Array.isArray(content) && content.length > 0) {
    const lastIdx = content.length - 1;
    const lastPart = content[lastIdx];
    if (!lastPart || lastPart.type !== 'text' || typeof lastPart.text !== 'string') {
      return null;
    }
    const standaloneMatch = lastPart.text.match(STANDALONE_SCREENSHOT_ARCHIVE_RE);
    if (standaloneMatch) {
      if (content.length <= 1) return null;
      const archiveText = standaloneMatch[1].trim();
      if (!archiveText) return null;
      return {
        archiveText,
        strippedContent: content.slice(0, lastIdx),
      };
    }
    const inlineMatch = lastPart.text.match(TRAILING_SCREENSHOT_ARCHIVE_INLINE_RE);
    if (!inlineMatch) return null;
    const archiveText = inlineMatch[1].trim();
    const nextText = lastPart.text.slice(0, inlineMatch.index);
    if (!archiveText) return null;
    const nextParts = content.slice();
    if (nextText.length > 0) {
      nextParts[lastIdx] = { ...lastPart, text: nextText };
    } else if (nextParts.length > 1) {
      nextParts.splice(lastIdx, 1);
    } else {
      return null;
    }
    return { archiveText, strippedContent: nextParts };
  }
  return null;
}

/**
 * 从消息 content（string 或多模态数组中最后一个 text part）尝试剥离 VCPTavern before_upstream 尾部追加的
 * `<system-reminder>...</system-reminder>` 宿主提醒块。
 * 与 VCPTavern._updateLastTextInContent 对称（支持 [text, image_url] 与纯图追加 standalone text part），
 * 仅用于与客户端锚点哈希双盲对拍后确认属宿主注入，绝不误伤用户手写正文。
 */
function stripTrailingSystemReminderCandidatesFromContent(content) {
  if (typeof content === 'string') {
    return extractTrailingSystemReminderCandidatesFromText(content)
      .filter((extracted) => !extracted.standalone && extracted.strippedText.trim())
      .map((extracted) => ({
        reminderText: extracted.reminderText,
        strippedContent: extracted.strippedText,
      }));
  }
  if (Array.isArray(content) && content.length > 0) {
    let lastTextIdx = -1;
    for (let i = content.length - 1; i >= 0; i--) {
      const part = content[i];
      if (part && part.type === 'text' && typeof part.text === 'string') {
        lastTextIdx = i;
        break;
      }
    }
    if (lastTextIdx === -1) return [];
    const targetPart = content[lastTextIdx];
    const extractedList = extractTrailingSystemReminderCandidatesFromText(targetPart.text);
    const results = [];
    for (const extracted of extractedList) {
      if (extracted.standalone) {
        if (content.length <= 1) continue;
        const nextParts = content.slice();
        nextParts.splice(lastTextIdx, 1);
        results.push({
          reminderText: extracted.reminderText,
          strippedContent: nextParts,
        });
        continue;
      }
      const nextParts = content.slice();
      if (extracted.strippedText.length > 0) {
        nextParts[lastTextIdx] = { ...targetPart, text: extracted.strippedText };
      } else if (nextParts.length > 1) {
        nextParts.splice(lastTextIdx, 1);
      } else {
        continue;
      }
      results.push({
        reminderText: extracted.reminderText,
        strippedContent: nextParts,
      });
    }
    return results;
  }
  return [];
}

function stripTrailingSystemReminderFromContent(content) {
  const candidates = stripTrailingSystemReminderCandidatesFromContent(content);
  return candidates.length > 0 ? candidates[0] : null;
}

/**
 * 构造用户消息的宿主装饰剥离候选（最小改动优先）：
 * 宿主可能依次施加前导 [系统通知]、CapturePreprocessor 运行时截图/采集报错、
 * 尾部 [本轮截图存档]、以及最外层尾部 VCPTavern <system-reminder>，
 * 按子集顺序构造候选；所有候选都必须通过客户端原始锚点 contentHash 双盲核验才会生效。
 */
function buildStrippedUserDecorationCandidates(content, captureMetaList = null) {
  const candidates = [];
  const pushBaseCandidates = (baseContent, trailingReminderText = null) => {
    const appendReminder = (parts) => {
      const clean = parts.filter((p) => typeof p === 'string' && p.trim());
      if (trailingReminderText) clean.push(trailingReminderText);
      return clean.join('\n\n');
    };
    const noticeOnly = stripLeadingSystemNoticeFromContent(baseContent);
    if (noticeOnly) {
      candidates.push({
        noticeText: appendReminder([noticeOnly.noticeText]),
        strippedContent: noticeOnly.strippedContent,
        ...(trailingReminderText ? { extractedReminderText: trailingReminderText } : {}),
      });
      const noticeAndArchive = stripTrailingScreenshotArchiveFromContent(noticeOnly.strippedContent);
      if (noticeAndArchive) {
        candidates.push({
          noticeText: appendReminder([noticeOnly.noticeText, noticeAndArchive.archiveText]),
          strippedContent: noticeAndArchive.strippedContent,
          extractedArchiveText: noticeAndArchive.archiveText,
          ...(trailingReminderText ? { extractedReminderText: trailingReminderText } : {}),
        });
      }
    }
    const archiveOnly = stripTrailingScreenshotArchiveFromContent(baseContent);
    if (archiveOnly) {
      candidates.push({
        noticeText: appendReminder([archiveOnly.archiveText]),
        strippedContent: archiveOnly.strippedContent,
        extractedArchiveText: archiveOnly.archiveText,
        ...(trailingReminderText ? { extractedReminderText: trailingReminderText } : {}),
      });
    }
  };

  pushBaseCandidates(content, null);

  const reminderCandidates = stripTrailingSystemReminderCandidatesFromContent(content);
  for (const reminderOnly of reminderCandidates) {
    candidates.push({
      noticeText: reminderOnly.reminderText,
      strippedContent: reminderOnly.strippedContent,
      extractedReminderText: reminderOnly.reminderText,
    });
    pushBaseCandidates(reminderOnly.strippedContent, reminderOnly.reminderText);
  }

  // CapturePreprocessor 运行时截图/窗口列表/采集报错剥离候选（同样受 clientHashSet 双盲保护）
  if (Array.isArray(captureMetaList) && captureMetaList.length > 0) {
    const outerReminder = reminderCandidates.length > 0 ? reminderCandidates[0] : null;
    const afterReminderContent = outerReminder ? outerReminder.strippedContent : content;
    const outerArchive = stripTrailingScreenshotArchiveFromContent(afterReminderContent);
    const trailingReminderText = outerReminder ? outerReminder.reminderText : null;
    const archiveText = outerArchive ? outerArchive.archiveText : null;

    for (let idx = captureMetaList.length - 1; idx >= 0; idx--) {
      const meta = captureMetaList[idx];
      if (!meta || !Array.isArray(meta.capturedParts) || meta.capturedParts.length === 0) continue;
      const leafParts = meta.capturedParts.map((part) => (part && typeof part === 'object' ? { ...part } : part));
      if (archiveText) {
        leafParts.push({ type: 'text', text: archiveText });
      }

      const preContent = meta.preCaptureContent;
      const preNotice = stripLeadingSystemNoticeFromContent(preContent);
      const noticePartsDirect = trailingReminderText ? [trailingReminderText] : [];
      candidates.push({
        noticeText: noticePartsDirect.join('\n\n'),
        strippedContent: preContent,
        capturedLeafParts: leafParts,
        ...(archiveText ? { extractedArchiveText: archiveText } : {}),
        ...(trailingReminderText ? { extractedReminderText: trailingReminderText } : {}),
      });
      if (preNotice) {
        const noticePartsWithLead = [preNotice.noticeText, ...(trailingReminderText ? [trailingReminderText] : [])];
        candidates.push({
          noticeText: noticePartsWithLead.join('\n\n'),
          strippedContent: preNotice.strippedContent,
          capturedLeafParts: leafParts,
          ...(archiveText ? { extractedArchiveText: archiveText } : {}),
          ...(trailingReminderText ? { extractedReminderText: trailingReminderText } : {}),
        });
      }
    }
  }
  return candidates;
}

/**
 * 将最终预处理后的 messages[] 与客户端上报的稳定 anchors[] 精准配对。
 * 预处理阶段可能插入 1 条或多条宿主托盘消息（MemoryThinkingTray），配对时跳过宿主插入消息，
 * 优先按 role + contentHash 顺序对齐，并在 extractSystemNotice=true 时识别经哈希核验的宿主 [系统通知] 前缀。
 */
function mapMessagesToClientAnchors(messages, clientAnchors = [], options = {}) {
  const indexToAnchor = new Map();
  const anchorToIndex = new Map();
  const hostTrayIndices = new Set();
  const extractedNoticesByMsgIndex = new Map();
  const extractSystemNotice = options.extractSystemNotice === true;

  if (!Array.isArray(messages) || !Array.isArray(clientAnchors) || clientAnchors.length === 0) {
    return { indexToAnchor, anchorToIndex, hostTrayIndices, extractedNoticesByMsgIndex };
  }

  let leadingSystemCount = 0;
  while (leadingSystemCount < messages.length && messages[leadingSystemCount]?.role === 'system') {
    leadingSystemCount += 1;
  }

  // 识别宿主托盘消息：以 [系统提示:] 开头（或叶模式下 VCPTavern 独立注入的纯 <system-reminder> / 独立 [系统通知]）且不与客户端锚点同哈希
  const clientHashSet = new Set(clientAnchors.map((a) => `${a.role}:${a.contentHash || ''}`));
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const isTavernStandalone = extractSystemNotice
      && (isStandaloneSystemReminderMessage(msg) || isStandaloneSystemNoticeMessage(msg));
    if (isHostTrayMessage(msg) || isTavernStandalone) {
      const canonicalDigest = deterministicMessageDigest(msg);
      const rawDigest = deterministicContentDigest(extractMessageText(msg.content));
      if (!clientHashSet.has(`${msg.role}:${canonicalDigest}`) && !clientHashSet.has(`${msg.role}:${rawDigest}`)) {
        hostTrayIndices.add(i);
      }
    }
  }

  const captureMetaList = Array.isArray(messages.__vcpCaptureMeta) ? messages.__vcpCaptureMeta : null;
  let lastNonTrayUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!hostTrayIndices.has(i) && messages[i]?.role === 'user') {
      lastNonTrayUserIdx = i;
      break;
    }
  }

  // 非托盘消息列表按序与 clientAnchors 对齐
  const candidateIndices = [];
  for (let i = 0; i < messages.length; i++) {
    if (!hostTrayIndices.has(i)) candidateIndices.push(i);
  }

  let aCursor = 0;
  for (const msgIdx of candidateIndices) {
    if (aCursor >= clientAnchors.length) break;
    const msg = messages[msgIdx];
    const msgRole = String(msg?.role || '');
    const msgCanonicalHash = deterministicMessageDigest(msg);
    const msgRawHash = deterministicContentDigest(extractMessageText(msg?.content));
    const hashMatches = (candHash) => candHash === msgCanonicalHash || candHash === msgRawHash;

    // 仅当剥离前不匹配客户端锚点哈希、剥离宿主装饰（[系统通知] 和/或 [本轮截图存档]）后
    // 恰好匹配锚点哈希时才认定为宿主注入，绝不误伤用户正文。
    let decorationCandidates = null;
    const tryMatchStrippedNotice = (cand) => {
      if (!extractSystemNotice || msgRole !== 'user' || !cand?.contentHash) return null;
      if (hashMatches(cand.contentHash)) return null;
      if (decorationCandidates === null) {
        decorationCandidates = buildStrippedUserDecorationCandidates(
          msg.content,
          msgIdx === lastNonTrayUserIdx ? captureMetaList : null
        );
      }
      for (const item of decorationCandidates) {
        const strippedMsg = { ...msg, content: item.strippedContent };
        const sCanon = deterministicMessageDigest(strippedMsg);
        const sRaw = deterministicContentDigest(extractMessageText(item.strippedContent));
        if (cand.contentHash === sCanon || cand.contentHash === sRaw) {
          return item;
        }
      }
      return null;
    };

    // 先检查精确对齐（当前游标 role 匹配，且若非 system 则优先匹配 contentHash）
    let matchedAnchorIdx = -1;
    let matchedDecoration = null;
    const direct = clientAnchors[aCursor];
    if (direct && direct.role === msgRole && (msgIdx < leadingSystemCount || !direct.contentHash || hashMatches(direct.contentHash))) {
      matchedAnchorIdx = aCursor;
    } else if (direct && direct.role === msgRole) {
      const dec = tryMatchStrippedNotice(direct);
      if (dec) {
        matchedAnchorIdx = aCursor;
        matchedDecoration = dec;
      }
    }
    if (matchedAnchorIdx === -1) {
      // 在小窗口内向前探测精确 role+hash 匹配（兼容少量预处理插槽）
      const lookaheadLimit = Math.min(clientAnchors.length, aCursor + 6);
      for (let k = aCursor; k < lookaheadLimit; k++) {
        const cand = clientAnchors[k];
        if (cand && cand.role === msgRole && cand.contentHash && hashMatches(cand.contentHash)) {
          matchedAnchorIdx = k;
          break;
        }
        if (cand && cand.role === msgRole) {
          const dec = tryMatchStrippedNotice(cand);
          if (dec) {
            matchedAnchorIdx = k;
            matchedDecoration = dec;
            break;
          }
        }
      }
      // system 消息经过占位符展开后哈希必然与客户端原文不同，按 role 兜底绑定
      if (matchedAnchorIdx === -1 && direct && direct.role === msgRole) {
        matchedAnchorIdx = aCursor;
      }
    }

    if (matchedAnchorIdx !== -1) {
      const anchor = clientAnchors[matchedAnchorIdx];
      indexToAnchor.set(msgIdx, anchor);
      if (anchor.messageId) {
        anchorToIndex.set(String(anchor.messageId), msgIdx);
      }
      if (matchedDecoration) {
        extractedNoticesByMsgIndex.set(msgIdx, matchedDecoration);
      }
      aCursor = matchedAnchorIdx + 1;
    }
  }

  return { indexToAnchor, anchorToIndex, hostTrayIndices, extractedNoticesByMsgIndex };
}

/**
 * 从单条宿主可信消息中提取全部合法（非错误占位）RAG 区块与条目，并返回剥离指定区块后的干净文本。
 */
function parseTrustedRagBlocksInText(text) {
  if (typeof text !== 'string' || !text.includes('VCP_RAG_BLOCK_START')) {
    return { blocks: [], hasAny: false };
  }
  const blocks = [];
  RAG_BLOCK_GLOBAL_RE.lastIndex = 0;
  let match;
  while ((match = RAG_BLOCK_GLOBAL_RE.exec(text)) !== null) {
    const raw = match[0];
    const start = match.index;
    const end = start + raw.length;
    const parsed = parseRagBlock(raw);
    if (!parsed || isErrorBody(parsed.body)) {
      blocks.push({
        start,
        end,
        raw,
        valid: false,
        reason: !parsed ? 'parse_failed' : 'error_body',
        metadata: null,
        scopeKey: null,
        entries: [],
      });
      continue;
    }
    const scopeKey = computeRagScopeKey(parsed.metadata);
    const entries = extractRagEntries(parsed.body);
    blocks.push({
      start,
      end,
      raw,
      valid: true,
      metadata: parsed.metadata,
      scopeKey,
      dbName: String(parsed.metadata.dbName || ''),
      entries,
    });
  }
  return { blocks, hasAny: blocks.length > 0 };
}

/**
 * 清理宿主托盘中的独立空检索回声（如 TDB 冷知识库空检索块、未包裹的空记忆片段框、
 * AIMemo「[[未找到相关记忆]] / [[知识库为空]]」单行回声），并顺带清除因此悬空的日记本/知识库标题行。
 * 仅对宿主托盘文本运行，绝不触碰普通用户或助手正文。
 */
function stripEmptyRetrievalEchoesFromTrayText(text, options = {}) {
  if (typeof text !== 'string' || !text) return '';
  const stripEmptyRagHeaders = options.stripEmptyRagHeaders !== false;
  if (!stripEmptyRagHeaders) return text;

  let strippedEchoes = 0;
  let strippedHeaders = 0;

  EMPTY_RETRIEVAL_ECHO_BLOCK_RE.lastIndex = 0;
  let out = text.replace(EMPTY_RETRIEVAL_ECHO_BLOCK_RE, () => {
    strippedEchoes += 1;
    return '\n';
  });

  const lines = out.split(/\r?\n/);
  const filtered = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (EMPTY_RETRIEVAL_ECHO_LINE_RE.test(trimmed)) {
      strippedEchoes += 1;
      continue;
    }
    filtered.push(line);
  }
  out = filtered.join('\n');

  // 若确实清理了独立空检索回声，进一步清理因此悬空的孤立标题行与过往记忆区横线
  if (strippedEchoes > 0) {
    const postLines = out.split(/\r?\n/);
    const cleanedLines = [];
    for (const line of postLines) {
      const trimmed = line.trim();
      if (EMPTY_RAG_DIVIDER_RE.test(trimmed) || EMPTY_RAG_STANDALONE_LABEL_RE.test(trimmed)) {
        strippedHeaders += 1;
        continue;
      }
      cleanedLines.push(line);
    }
    out = cleanedLines.join('\n');
  }

  if (options.meta && typeof options.meta === 'object') {
    options.meta.strippedEmptyRetrievalEchoes = (options.meta.strippedEmptyRetrievalEchoes || 0) + strippedEchoes;
    options.meta.strippedEmptyHeaders = (options.meta.strippedEmptyHeaders || 0) + strippedHeaders;
  }

  if (strippedEchoes === 0) return text;

  const normalized = out.replace(/\n{3,}/g, '\n\n').trim();
  if (!normalized || normalized === TRAY_HEADER_PREFIX) {
    return '';
  }
  return normalized;
}

function hasStandaloneEmptyRetrievalEcho(text) {
  if (typeof text !== 'string' || !text) return false;
  EMPTY_RETRIEVAL_ECHO_BLOCK_RE.lastIndex = 0;
  if (EMPTY_RETRIEVAL_ECHO_BLOCK_RE.test(text)) {
    EMPTY_RETRIEVAL_ECHO_BLOCK_RE.lastIndex = 0;
    return true;
  }
  for (const line of text.split(/\r?\n/)) {
    if (EMPTY_RETRIEVAL_ECHO_LINE_RE.test(line.trim())) return true;
  }
  return false;
}

/**
 * 将宿主非 RAG 托盘正文切分为确定性原子结构块（供 epoch_delta_replay 跨轮去重）：
 * - 显式起止围栏块：[系统通知]...[系统通知结束]、VCP元思维模块、VCP论坛模块；
 * - 显式标题节：————[xxx]————（如最近活跃的5个帖子）、Markdown # 顶层工具入口节（如 # JEV 语义工具入口）；
 * - 通用段落：空行分隔的其余段落（极短单行动态时钟与 [本轮截图存档] 标记为不可去重以保真）。
 */
function splitTrayStructuralBlocks(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks = [];

  const isBlockStarter = (trimmed) => (
    TRAY_FENCE_NOTICE_START_RE.test(trimmed)
    || TRAY_FENCE_META_START_RE.test(trimmed)
    || TRAY_FENCE_FORUM_START_RE.test(trimmed)
    || TRAY_FENCE_REMINDER_START_RE.test(trimmed)
    || TRAY_HEADED_SECTION_RE.test(trimmed)
    || TRAY_MD_H1_RE.test(trimmed)
  );

  let i = 0;
  while (i < lines.length) {
    while (i < lines.length && !lines[i].trim()) i += 1;
    if (i >= lines.length) break;

    const trimmed = lines[i].trim();

    // 1) 显式起止围栏块
    let fenceKey = null;
    let fenceEndRe = null;
    let fenceDedupable = true;
    if (TRAY_FENCE_NOTICE_START_RE.test(trimmed)) {
      fenceKey = 'fence:system_notice';
      fenceEndRe = TRAY_FENCE_NOTICE_END_RE;
    } else if (TRAY_FENCE_META_START_RE.test(trimmed)) {
      fenceKey = 'fence:meta_thinking';
      fenceEndRe = TRAY_FENCE_META_END_RE;
    } else if (TRAY_FENCE_FORUM_START_RE.test(trimmed)) {
      fenceKey = 'fence:vcp_forum';
      fenceEndRe = TRAY_FENCE_DASH_CLOSE_RE;
    } else if (TRAY_FENCE_REMINDER_START_RE.test(trimmed)) {
      // VCPTavern before_upstream 提醒块：保持整块原子性（不被内部空行撕裂）且不跨轮去重（冷却由 VCPTavern 自身仲裁）
      fenceKey = 'fence:system_reminder';
      fenceEndRe = TRAY_FENCE_REMINDER_END_RE;
      fenceDedupable = false;
    }

    if (fenceKey && fenceEndRe) {
      const buf = [lines[i]];
      const singleLineClosed = fenceKey === 'fence:system_reminder' && fenceEndRe.test(trimmed);
      i += 1;
      if (!singleLineClosed) {
        while (i < lines.length) {
          buf.push(lines[i]);
          const endTrimmed = lines[i].trim();
          i += 1;
          if (fenceEndRe.test(endTrimmed)) break;
        }
      }
      const blockText = buf.join('\n').trim();
      if (blockText) {
        blocks.push({ key: fenceKey, text: blockText, dedupable: fenceDedupable });
      }
      continue;
    }

    // 2) 显式标题节：————[xxx]————
    const headedMatch = trimmed.match(TRAY_HEADED_SECTION_RE);
    if (headedMatch) {
      const key = `headed:${headedMatch[1].trim()}`;
      const buf = [lines[i]];
      i += 1;
      while (i < lines.length) {
        const curTrimmed = lines[i].trim();
        if (!curTrimmed) break;
        if (isBlockStarter(curTrimmed)) break;
        buf.push(lines[i]);
        i += 1;
      }
      const blockText = buf.join('\n').trim();
      if (blockText) {
        blocks.push({ key, text: blockText, dedupable: true });
      }
      continue;
    }

    // 3) Markdown 顶层标题节（如 # JEV 语义工具入口（实验），允许内部包含空行）
    const h1Match = trimmed.match(TRAY_MD_H1_RE);
    if (h1Match) {
      const key = `md_h1:${h1Match[1].trim()}`;
      const buf = [lines[i]];
      i += 1;
      while (i < lines.length) {
        const curTrimmed = lines[i].trim();
        if (curTrimmed && isBlockStarter(curTrimmed)) break;
        buf.push(lines[i]);
        i += 1;
      }
      const blockText = buf.join('\n').trim();
      if (blockText) {
        blocks.push({ key, text: blockText, dedupable: true });
      }
      continue;
    }

    // 4) 通用连续非空段落（遇到空行或下一个结构块起点即断开）
    const buf = [lines[i]];
    i += 1;
    while (i < lines.length) {
      const curTrimmed = lines[i].trim();
      if (!curTrimmed) break;
      if (isBlockStarter(curTrimmed)) break;
      buf.push(lines[i]);
      i += 1;
    }
    const blockText = buf.join('\n').trim();
    if (blockText) {
      const isNonDedupAnchor = TRAY_NON_DEDUP_ANCHOR_RE.test(blockText);
      const isShortSingleLine = !blockText.includes('\n') && blockText.length < 24;
      const dedupable = !isNonDedupAnchor && !isShortSingleLine;
      blocks.push({
        key: `para:${shaShort(blockText, 12)}`,
        text: blockText,
        dedupable,
      });
    }
  }

  return blocks;
}

/**
 * epoch_delta_replay 兜底非 RAG 托盘结构块跨轮去重：
 * 按时间顺序扫描当前 Epoch 内已冻结回放的历史叶，记录每个结构块 key 最新一次交付的哈希；
 * 当本轮结构块与该 key 最新历史交付 100% 一致时安全跳过；若内容变化或 A→B→A 回退则重新交付。
 */
function dedupeEpochTrayStructuralBlocks(currentNonRagBody, orderedHistoricalLeafTexts = []) {
  if (typeof currentNonRagBody !== 'string' || !currentNonRagBody.trim()) {
    return { text: '', dedupedBlocks: 0 };
  }
  if (!Array.isArray(orderedHistoricalLeafTexts) || orderedHistoricalLeafTexts.length === 0) {
    return { text: currentNonRagBody.trim(), dedupedBlocks: 0 };
  }

  const latestHashByKey = new Map();
  for (const histText of orderedHistoricalLeafTexts) {
    if (typeof histText !== 'string' || !histText.trim()) continue;
    for (const blk of splitTrayStructuralBlocks(histText)) {
      if (!blk.dedupable) continue;
      latestHashByKey.set(blk.key, shaShort(blk.text, 16));
    }
  }

  if (latestHashByKey.size === 0) {
    return { text: currentNonRagBody.trim(), dedupedBlocks: 0 };
  }

  const currentBlocks = splitTrayStructuralBlocks(currentNonRagBody);
  const kept = [];
  let dedupedBlocks = 0;

  for (const blk of currentBlocks) {
    if (blk.dedupable) {
      const h = shaShort(blk.text, 16);
      if (latestHashByKey.get(blk.key) === h) {
        dedupedBlocks += 1;
        continue;
      }
      latestHashByKey.set(blk.key, h);
    }
    kept.push(blk.text);
  }

  return {
    text: kept.join('\n\n').trim(),
    dedupedBlocks,
  };
}

/**
 * 从文本中精确移除指定的 [start, end) 区间，可选同步清理因剥离 RAG 块而残留的空壳标题行、
 * 独立空检索回声与记忆区收尾分隔线。
 */
function stripRangesFromText(text, ranges, options = {}) {
  if (!Array.isArray(ranges) || ranges.length === 0) return text;
  const stripEmptyRagHeaders = options.stripEmptyRagHeaders !== false;
  const hasOpaqueFallback = options.hasOpaqueFallback === true;
  const sorted = ranges.slice().sort((a, b) => a.start - b.start);
  let strippedEmptyHeaders = 0;

  // 若启用空壳标题清理，扩展每个已剥离 RAG 区间以吞并紧邻同行的纯标签头（如「溟月的日记本和[溟月的开发]日记本:」）
  // 及紧跟块尾的孤立句号（如「。」），零误伤非标签正文行。
  const effectiveRanges = sorted.map((r) => {
    if (!stripEmptyRagHeaders) return { start: r.start, end: r.end };
    let start = r.start;
    let end = r.end;
    const lineStart = text.lastIndexOf('\n', start - 1) + 1;
    const nextNewline = text.indexOf('\n', end);
    const lineEnd = nextNewline === -1 ? text.length : nextNewline;
    const beforeOnLine = text.slice(lineStart, start);
    const afterOnLine = text.slice(end, lineEnd);

    if (
      beforeOnLine.trim().length > 0
      && EMPTY_RAG_LABEL_PREFIX_RE.test(beforeOnLine.trim())
      && EMPTY_RAG_TRAILING_PUNCT_RE.test(afterOnLine)
    ) {
      start = lineStart;
      end = lineEnd;
      strippedEmptyHeaders += 1;
    } else if (beforeOnLine.trim().length === 0 && EMPTY_RAG_TRAILING_PUNCT_RE.test(afterOnLine)) {
      start = lineStart;
      end = lineEnd;
    }
    return { start, end };
  });

  const merged = [];
  for (const r of effectiveRanges) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end) {
      prev.end = Math.max(prev.end, r.end);
    } else {
      merged.push({ start: r.start, end: r.end });
    }
  }

  let out = '';
  let cursor = 0;
  for (const r of merged) {
    if (r.start > cursor) {
      out += text.slice(cursor, r.start);
    }
    cursor = Math.max(cursor, r.end);
  }
  if (cursor < text.length) {
    out += text.slice(cursor);
  }

  // 当本消息已剥离全部合法 RAG 块且无损坏占位残留时，清理独立空检索回声、孤立空日记本标题行及「以上是过往记忆区」收尾分隔线
  if (stripEmptyRagHeaders && !hasOpaqueFallback) {
    const echoMeta = { strippedEmptyRetrievalEchoes: 0, strippedEmptyHeaders: 0 };
    const echoCleaned = stripEmptyRetrievalEchoesFromTrayText(out, {
      stripEmptyRagHeaders: true,
      meta: echoMeta,
    });
    if (echoMeta.strippedEmptyRetrievalEchoes > 0) {
      out = echoCleaned;
      strippedEmptyHeaders += echoMeta.strippedEmptyHeaders;
      if (options.meta && typeof options.meta === 'object') {
        options.meta.strippedEmptyRetrievalEchoes = (options.meta.strippedEmptyRetrievalEchoes || 0)
          + echoMeta.strippedEmptyRetrievalEchoes;
      }
    }
    const lines = out.split(/\r?\n/);
    const filtered = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (EMPTY_RAG_DIVIDER_RE.test(trimmed) || EMPTY_RAG_STANDALONE_LABEL_RE.test(trimmed)) {
        strippedEmptyHeaders += 1;
        continue;
      }
      filtered.push(line);
    }
    out = filtered.join('\n');
  }

  if (options.meta && typeof options.meta === 'object') {
    options.meta.strippedEmptyHeaders = (options.meta.strippedEmptyHeaders || 0) + strippedEmptyHeaders;
  }

  // 规整被抽空后的空白（若仅剩 [系统提示:] 与空白则视为完全抽空）
  const normalized = out.replace(/\n{3,}/g, '\n\n').trim();
  if (!normalized || normalized === TRAY_HEADER_PREFIX) {
    return '';
  }
  return normalized;
}

/**
 * 确定性、字节级稳定的 RAG 槽位文本渲染器。
 */
function formatRagSlotContent(anchorId, entries, options = {}) {
  const safeAnchor = String(anchorId || 'unknown');
  const mode = options.mode === RAG_SURFACE_MODES.TAIL_EPHEMERAL
    ? RAG_SURFACE_MODES.TAIL_EPHEMERAL
    : RAG_SURFACE_MODES.IN_PLACE_REPLAY;
  const sorted = entries.slice().sort((a, b) => {
    const ordA = Number.isSafeInteger(a.ordinal) ? a.ordinal : 0;
    const ordB = Number.isSafeInteger(b.ordinal) ? b.ordinal : 0;
    if (ordA !== ordB) return ordA - ordB;
    return String(a.sourceRef || '').localeCompare(String(b.sourceRef || ''));
  });

  const sections = [];
  for (const item of sorted) {
    const payload = item.payload && typeof item.payload === 'object' ? item.payload : item;
    const dbLabel = payload.dbName ? `[库:${payload.dbName}] ` : '';
    const entryText = String(payload.text || '').trim();
    if (!entryText) continue;
    sections.push(`${dbLabel}${entryText}`);
  }
  if (sections.length === 0) return null;

  const modeAttr = mode === RAG_SURFACE_MODES.TAIL_EPHEMERAL
    ? ' mode="tail_ephemeral"'
    : (mode === RAG_SURFACE_MODES.EPOCH_DELTA_REPLAY ? ' mode="epoch_delta_replay"' : '');
  return [
    `${CCE_RAG_SLOT_START}${modeAttr} anchor="${safeAnchor}" count=${sections.length} -->`,
    sections.join('\n\n'),
    CCE_RAG_SLOT_END,
  ].join('\n');
}

/**
 * 确定性、字节级稳定的 RAG 槽位消息格式化器。
 * Turn 1 首次交付与 Turn 2+ 原位回放均走本函数，确保相同 (anchorId, entries) 生成 100% 字节一致的消息。
 */
function formatRagSlotMessage(anchorId, entries, options = {}) {
  const content = formatRagSlotContent(anchorId, entries, options);
  if (!content) return null;
  return {
    role: 'user',
    content,
  };
}

/**
 * 将剩余瞬态托盘（如有）与当轮 tail_ephemeral RAG 槽位合并为单条 `[系统提示:]` 瞬态叶子消息。
 * 以 `[系统提示:]\n` 开头且紧跟在当前轮持久用户消息 U_n 之后：
 * - 对 KV Prefix Cache / Stravia 树前缀：构成严格叶子分叉链（主干 U1..Un 零 RAG 污染，叶子挂在 Un 后）；
 * - 对 ChainGate VcpProfile：满足 `is_transient_turn_at`（sibling durable user），零误判 Rewind。
 */
function collectLeafBodyParts(deferredTailTrays, leadingNoticeTexts = []) {
  const textTrayBodies = [];
  const nonTextTrays = [];
  let leafRole = 'user';

  for (const notice of leadingNoticeTexts) {
    const trimmed = String(notice || '').trim();
    if (trimmed) textTrayBodies.push(trimmed);
  }

  for (const trayMsg of deferredTailTrays) {
    if (trayMsg && (trayMsg.role === 'user' || trayMsg.role === 'system') && typeof trayMsg.content === 'string') {
      if (trayMsg.role === 'system') leafRole = 'system';
      let body = trayMsg.content.trim();
      if (body.startsWith(TRAY_HEADER_PREFIX)) {
        body = body.slice(TRAY_HEADER_PREFIX.length).trim();
      }
      if (body) textTrayBodies.push(body);
    } else if (trayMsg) {
      nonTextTrays.push(trayMsg);
    }
  }

  return { textTrayBodies, nonTextTrays, leafRole };
}

function buildTailEphemeralLeafMessages(deferredTailTrays, slotContent, leadingNoticeTexts = []) {
  const result = [];
  const { textTrayBodies, nonTextTrays, leafRole } = collectLeafBodyParts(deferredTailTrays, leadingNoticeTexts);

  for (const msg of nonTextTrays) {
    result.push(msg);
  }

  const parts = [];
  if (textTrayBodies.length > 0) {
    parts.push(textTrayBodies.join('\n\n'));
  }
  if (slotContent) {
    parts.push(slotContent);
  }
  if (parts.length > 0) {
    result.push({
      role: leafRole,
      content: `${TRAY_HEADER_PREFIX}\n${parts.join('\n\n')}`,
    });
  }
  return result;
}

/**
 * 确定性构建 epoch_delta_replay 冻结叶子消息（首次交付与跨轮回放共用同一构造器，确保 100% 字节与角色全等）。
 */
function formatEpochLeafMessage(nonRagBody, slotContent, options = {}) {
  const parts = [];
  const cleanBody = String(nonRagBody || '').trim();
  if (cleanBody) parts.push(cleanBody);
  if (slotContent) parts.push(slotContent);
  if (parts.length === 0) return null;
  const role = options?.role === 'system' ? 'system' : 'user';
  return {
    role,
    content: `${TRAY_HEADER_PREFIX}\n${parts.join('\n\n')}`,
  };
}

/**
 * 查找当前轮的目标用户消息锚点（最新一条已锚定的 user 消息；无则回退到最后一条已锚定消息）。
 */
function findCurrentTurnUserAnchor(messages, indexToAnchor, hostTrayIndices) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (hostTrayIndices.has(i)) continue;
    if (messages[i]?.role === 'user') {
      const anchor = indexToAnchor.get(i);
      if (anchor?.messageId) {
        return { messageIndex: i, anchorId: String(anchor.messageId) };
      }
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (hostTrayIndices.has(i)) continue;
    const anchor = indexToAnchor.get(i);
    if (anchor?.messageId) {
      return { messageIndex: i, anchorId: String(anchor.messageId) };
    }
  }
  return null;
}

/**
 * 核心入口：执行 CCE v2 的 RAG 区块原位回放与尾增投影。
 *
 * 契约：
 * - 任一前置门禁未满足（未开启 / 缺作用域 / 缺合法锚点 / allowInMemoryPayload=false），
 *   严格原样返回原始 messages 引用（applied=false），零副作用、零行为变化。
 * - 启用时：
 *   1. 从 fragmentStore 读取已 commitAck 确认且锚点存活、未忘掉、未过期的旧 RAG 片段；
 *   2. 将旧片段按原始 anchor 位置原位回放（与首轮落位 100% 字节一致）；
 *   3. 用 planRagProducer + ProducerRegistry.claimSingleDelivery 计算本轮新召回 RAG 的真实增量；
 *      - 已在窗且同版本 → 去重跳过，且从旧托盘里剥离防双注入；
 *      - 同 ID 改版 → 不回改旧轮原位，只在当前轮新槽位尾部追加新版；
 *      - 被 forgetStore 命中 → 彻底过滤绝不输出、绝不入候选；
 *      - 错误占位 RAG 块 → fail-closed 原样保留在旧消息中不触碰；
 *   4. 剥离已被接管 RAG 块后，若宿主托盘仍有剩余非 RAG 内容（如时钟/天气/论坛），完整保留；
 *      当 allowMoveEphemeralTrayTail=true 且当前处于合法工具事务边界时，将剩余瞬态托盘置于当前轮末尾，
 *      使当前轮真实用户消息 U_n 在下一轮也能落入不可变前缀。
 */
function projectSessionSurfaceRag({
  messages,
  anchors = [],
  sessionScope = null,
  trackScope = null,
  fragmentStore = null,
  producerRegistry = null,
  allowInPlaceReplay = false,
  allowMoveEphemeralTrayTail = true,
  ragMode = RAG_SURFACE_MODES.IN_PLACE_REPLAY,
  stripEmptyRagHeaders = true,
} = {}) {
  const normalizedMode = ragMode === RAG_SURFACE_MODES.TAIL_EPHEMERAL
    ? RAG_SURFACE_MODES.TAIL_EPHEMERAL
    : (ragMode === RAG_SURFACE_MODES.EPOCH_DELTA_REPLAY
      ? RAG_SURFACE_MODES.EPOCH_DELTA_REPLAY
      : RAG_SURFACE_MODES.IN_PLACE_REPLAY);
  const isTailEphemeral = normalizedMode === RAG_SURFACE_MODES.TAIL_EPHEMERAL;
  const isEpochDeltaReplay = normalizedMode === RAG_SURFACE_MODES.EPOCH_DELTA_REPLAY;

  const noop = (reason) => ({
    applied: false,
    mode: normalizedMode,
    reason,
    messages,
    candidateEntries: [],
    stats: {
      replayedCount: 0,
      replayedLeafCount: 0,
      deliveredNewCount: 0,
      updatedCount: 0,
      dedupedCount: 0,
      forgottenFilteredCount: 0,
      strippedLegacyBlocks: 0,
      strippedEmptyHeaders: 0,
      extractedNoticesCount: 0,
      opaqueFallbackBlocks: 0,
      tailLeafDelivered: false,
    },
  });

  if (!allowInPlaceReplay) return noop('disabled');
  if (!Array.isArray(messages) || messages.length === 0) return noop('empty_messages');
  if (!sessionScope || !trackScope || !fragmentStore) return noop('missing_scope_or_store');
  if (!isTailEphemeral && fragmentStore.allowInMemoryPayload !== true) return noop('in_memory_payload_disabled');
  if (!Array.isArray(anchors) || anchors.length === 0) return noop('missing_anchors');

  const registry = producerRegistry || createDefaultProducerRegistry();
  const deliverySet = new Set();
  const forgetCheck = (sourceRef, rawEntryId = null) => {
    const store = fragmentStore.forgetStore;
    if (!store || typeof store.isForgotten !== 'function') return false;
    const checkOne = (ref) => {
      if (typeof ref !== 'string' || !ref) return false;
      if (store.isForgotten(sessionScope, ref)) return true;
      if (ref.startsWith('path:') && store.isForgotten(sessionScope, ref.slice(5))) return true;
      return false;
    };
    if (checkOne(sourceRef) || checkOne(rawEntryId)) return true;
    if (typeof sourceRef === 'string') {
      const sep = sourceRef.indexOf('::');
      if (sep !== -1 && checkOne(sourceRef.slice(sep + 2))) return true;
    }
    return false;
  };

  const {
    indexToAnchor,
    anchorToIndex,
    hostTrayIndices,
    extractedNoticesByMsgIndex,
  } = mapMessagesToClientAnchors(messages, anchors, {
    extractSystemNotice: isTailEphemeral || isEpochDeltaReplay,
  });
  const currentTurn = findCurrentTurnUserAnchor(messages, indexToAnchor, hostTrayIndices);
  if (!currentTurn) return noop('no_anchored_turn');

  let leadingSystemCount = 0;
  while (leadingSystemCount < messages.length && messages[leadingSystemCount]?.role === 'system') {
    leadingSystemCount += 1;
  }

  const replayedRagByAnchor = new Map(); // anchorId -> [fragment]
  const replayedLeafByAnchor = new Map(); // anchorId -> nonRagBody (string)
  const replayedLeafRoleByAnchor = new Map(); // anchorId -> 'user' | 'system'
  const previousEntries = [];
  const stats = {
    replayedCount: 0,
    replayedLeafCount: 0,
    deliveredNewCount: 0,
    updatedCount: 0,
    dedupedCount: 0,
    forgottenFilteredCount: 0,
    strippedLegacyBlocks: 0,
    strippedEmptyHeaders: 0,
    strippedEmptyRetrievalEchoes: 0,
    dedupedTrayStructuralBlocks: 0,
    extractedNoticesCount: 0,
    opaqueFallbackBlocks: 0,
    tailLeafDelivered: false,
  };

  // 1) in_place_replay 与 epoch_delta_replay 从 FragmentStore 回放旧轮已确认片段；
  //    tail_ephemeral（方案 C 叶子分叉链）跨轮零旧 RAG 留存，不回放旧片段。
  if (!isTailEphemeral) {
    const replayResult = fragmentStore.projectReplayFragments({
      sessionScope,
      trackScope,
      anchors,
    });

    for (const frag of replayResult.replay || []) {
      if (!frag.anchor || !anchorToIndex.has(frag.anchor)) continue;
      if (frag.sourceKind === SURFACE_LEAF_SOURCE_KIND) {
        if (!isEpochDeltaReplay) continue;
        if (!frag.payload || typeof frag.payload !== 'object' || typeof frag.payload.text !== 'string' || !frag.payload.text.trim()) {
          continue;
        }
        if (forgetCheck(frag.sourceRef)) {
          stats.forgottenFilteredCount += 1;
          continue;
        }
        if (!replayedLeafByAnchor.has(frag.anchor)) {
          replayedLeafByAnchor.set(frag.anchor, frag.payload.text);
          replayedLeafRoleByAnchor.set(frag.anchor, frag.role === 'system' ? 'system' : 'user');
          stats.replayedLeafCount += 1;
        }
        continue;
      }
      if (frag.sourceKind !== RAG_SOURCE_KIND) continue;
      if (!frag.payload || typeof frag.payload !== 'object' || typeof frag.payload.text !== 'string' || !frag.payload.text.trim()) {
        continue;
      }
      if (forgetCheck(frag.sourceRef, frag.payload?.rawEntryId)) {
        stats.forgottenFilteredCount += 1;
        continue;
      }
      // 领取单一交付权：凡已原位回放的 (sourceRef, revision) 不允许同轮再次重复输出
      const claim = registry.claimSingleDelivery(deliverySet, RAG_PRODUCER_ID, `${frag.sourceRef}@${frag.revision}`);
      if (!claim.delivered) {
        stats.dedupedCount += 1;
        continue;
      }
      if (!replayedRagByAnchor.has(frag.anchor)) {
        replayedRagByAnchor.set(frag.anchor, []);
      }
      replayedRagByAnchor.get(frag.anchor).push(frag);
      previousEntries.push({
        entryId: frag.sourceRef,
        revision: frag.revision,
        visibility: 'full',
        allowCoexist: true,
        scope: frag.scope,
        eligibility: frag.eligibility,
      });
      stats.replayedCount += 1;
    }
  }

  // 2) 扫描本轮宿主可信消息中的 RAG 区块（不触碰普通用户/助手消息正文）
  const candidateRagItems = []; // ordered list of parsed entries
  const stripRangesByMsgIndex = new Map(); // msgIndex -> [{ start, end }]
  const opaqueFallbackMsgIndices = new Set();
  const seenCandidateKeys = new Set();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!isTrustedRagHostMessage(msg, i, leadingSystemCount)) continue;
    if (typeof msg.content !== 'string') continue;

    const { blocks, hasAny } = parseTrustedRagBlocksInText(msg.content);
    if (!hasAny) continue;

    const rangesToStrip = [];
    for (const block of blocks) {
      if (!block.valid) {
        stats.opaqueFallbackBlocks += 1;
        opaqueFallbackMsgIndices.add(i);
        continue;
      }
      // 合法 RAG 区块全部由投影单一交付接管，无论内部条目是新增、去重还是被遗忘都从旧位置剥离防双注入
      rangesToStrip.push({ start: block.start, end: block.end });
      stats.strippedLegacyBlocks += 1;

      for (const entry of block.entries) {
        const sourceRef = `${block.scopeKey}::${entry.id}`;
        const dedupKey = `${sourceRef}@${entry.hash}`;
        if (seenCandidateKeys.has(dedupKey)) {
          stats.dedupedCount += 1;
          continue;
        }
        seenCandidateKeys.add(dedupKey);
        candidateRagItems.push({
          entryId: sourceRef,
          revision: entry.hash,
          scope: block.scopeKey,
          dbName: block.dbName,
          rawEntryId: entry.id,
          text: entry.text,
        });
      }
    }
    if (rangesToStrip.length > 0) {
      stripRangesByMsgIndex.set(i, rangesToStrip);
    }
  }

  // 若既无旧片段/冻结叶可回放，本轮也无任何合法 RAG 区块被接管、无独立空检索回声、无须挪移的瞬态托盘或 [系统通知]，则零改动原样返回
  const hasExtractedNotice = (isTailEphemeral || isEpochDeltaReplay) && extractedNoticesByMsgIndex.size > 0;
  let hasStandaloneEchoInTray = false;
  if (stripEmptyRagHeaders) {
    for (const trayIdx of hostTrayIndices) {
      if (!opaqueFallbackMsgIndices.has(trayIdx) && hasStandaloneEmptyRetrievalEcho(messages[trayIdx]?.content)) {
        hasStandaloneEchoInTray = true;
        break;
      }
    }
  }
  const hasMovableTrayInLeafMode = Boolean(
    (isTailEphemeral || isEpochDeltaReplay)
    && allowMoveEphemeralTrayTail
    && hostTrayIndices.size > 0
    && isValidToolTransactionBoundary(messages)
    && messages[messages.length - 1]?.role !== 'tool'
  );
  if (
    stats.replayedCount === 0
    && stats.replayedLeafCount === 0
    && stats.strippedLegacyBlocks === 0
    && !hasStandaloneEchoInTray
    && !hasExtractedNotice
    && !hasMovableTrayInLeafMode
  ) {
    return noop('no_rag_activity');
  }

  // 3) 用 P4d planRagProducer 计算本轮增量动作（处理 A/B → B/C、同路径改版与忘掉拦截）
  const ragPlan = planRagProducer({
    previousEntries,
    candidateEntries: candidateRagItems,
    forgetCheck,
  });

  const candidateByKey = new Map();
  for (const item of candidateRagItems) {
    candidateByKey.set(`${item.entryId}@${item.revision}`, item);
  }

  const newEntriesForCurrentTurn = [];
  const candidateEntriesForStore = [];
  let currentOrdinal = (replayedRagByAnchor.get(currentTurn.anchorId)?.length || 0);

  for (const act of ragPlan.actions) {
    if (act.action === 'block_revoked') {
      stats.forgottenFilteredCount += 1;
      continue;
    }
    if (act.action === 'dedupe_keep_existing') {
      stats.dedupedCount += 1;
      continue;
    }
    if (
      act.action === 'append_new'
      || act.action === 'update_version'
      || act.action === 'update_scope'
      || act.action === 'reinject_full'
    ) {
      const item = candidateByKey.get(`${act.entryId}@${act.revision}`);
      if (!item) continue;
      // 二次通过 ProducerRegistry 单一交付锁
      const claim = registry.claimSingleDelivery(deliverySet, RAG_PRODUCER_ID, `${item.entryId}@${item.revision}`);
      if (!claim.delivered) {
        stats.dedupedCount += 1;
        continue;
      }
      const entryRecord = {
        sourceKind: RAG_SOURCE_KIND,
        sourceRef: item.entryId,
        revision: item.revision,
        scope: item.scope,
        anchor: currentTurn.anchorId,
        side: (isTailEphemeral || isEpochDeltaReplay) ? 'after' : 'before',
        ordinal: currentOrdinal,
        role: 'user',
        allowInMemoryPayload: !isTailEphemeral,
        payload: {
          dbName: item.dbName,
          scopeKey: item.scope,
          entryId: item.rawEntryId,
          entryHash: item.revision,
          text: item.text,
        },
      };
      currentOrdinal += 1;
      newEntriesForCurrentTurn.push(entryRecord);
      if (!isTailEphemeral) {
        candidateEntriesForStore.push(entryRecord);
      }
      if (act.action === 'update_version' || act.action === 'update_scope') {
        stats.updatedCount += 1;
      } else {
        stats.deliveredNewCount += 1;
      }
    }
  }

  // 4) 组装确定性出站 messages[]
  // - in_place_replay：旧片段按原始 anchor 的 side='before' 原位插入，新片段插入当前轮 anchor 的 side='before'，
  //   瞬态托盘置于末尾；
  // - tail_ephemeral（方案 C 叶子分叉链）：不插入任何历史槽位，主干 [System, U1, A1, ..., U_n] 100% 纯净冻结；
  //   将经哈希核验剥离出的 [系统通知]、剩余瞬态托盘与当轮最新 RAG 合并为单条 `[系统提示:]` 瞬态叶子严格挂于 U_n 之后（末尾 depth=0）；
  // - epoch_delta_replay：历史每轮锚点 U_k 之后（side='after'）原位字节级回放该轮冻结叶（[系统通知] + 非RAG托盘 + 该轮交付的 ΔRAG）；
  //   当前轮 U_n 之后挂出本轮新冻结叶（仅含未在窗的 ΔRAG），同时作为候选存入 FragmentStore 待 commitAck 发布；
  //   若处于非法工具事务边界（如末尾为 role='tool'）则 fail-closed 绝不破坏工具配对。
  const deferredTailTrays = [];
  const extractedNoticeTexts = [];
  const canMoveTrayToTail = Boolean(
    allowMoveEphemeralTrayTail
    && isValidToolTransactionBoundary(messages)
    && messages[messages.length - 1]?.role !== 'tool'
  );
  const currentModeSlotContent = (isTailEphemeral || isEpochDeltaReplay) && newEntriesForCurrentTurn.length > 0
    ? formatRagSlotContent(currentTurn.anchorId, newEntriesForCurrentTurn, { mode: normalizedMode })
    : null;

  // 在 epoch_delta_replay 下预先搜集当前轮待冻结的 [系统通知] 与非 RAG 托盘（仅在安全工具边界时搬运）
  const epochCurrentMessages = [];
  const skippedTrayIndices = new Set();
  if (isEpochDeltaReplay && canMoveTrayToTail) {
    for (let i = 0; i < messages.length; i++) {
      if (extractedNoticesByMsgIndex.has(i)) {
        const noticeObj = extractedNoticesByMsgIndex.get(i);
        if (noticeObj.noticeText) extractedNoticeTexts.push(noticeObj.noticeText);
        if (Array.isArray(noticeObj.capturedLeafParts) && noticeObj.capturedLeafParts.length > 0) {
          deferredTailTrays.push({
            role: 'user',
            content: [{ type: 'text', text: CAPTURE_LEAF_HEADER }, ...noticeObj.capturedLeafParts],
          });
        }
        stats.extractedNoticesCount += 1;
      }
      if (!hostTrayIndices.has(i)) continue;
      const origMsg = messages[i];
      if (stripRangesByMsgIndex.has(i)) {
        const stripMeta = { strippedEmptyHeaders: 0, strippedEmptyRetrievalEchoes: 0 };
        const cleaned = stripRangesFromText(origMsg.content, stripRangesByMsgIndex.get(i), {
          stripEmptyRagHeaders,
          hasOpaqueFallback: opaqueFallbackMsgIndices.has(i),
          meta: stripMeta,
        });
        stats.strippedEmptyHeaders += stripMeta.strippedEmptyHeaders;
        stats.strippedEmptyRetrievalEchoes += stripMeta.strippedEmptyRetrievalEchoes;
        skippedTrayIndices.add(i);
        if (cleaned) {
          deferredTailTrays.push({ ...origMsg, content: cleaned });
        }
      } else {
        skippedTrayIndices.add(i);
        if (stripEmptyRagHeaders && !opaqueFallbackMsgIndices.has(i) && typeof origMsg.content === 'string') {
          const echoMeta = { strippedEmptyHeaders: 0, strippedEmptyRetrievalEchoes: 0 };
          const cleaned = stripEmptyRetrievalEchoesFromTrayText(origMsg.content, {
            stripEmptyRagHeaders: true,
            meta: echoMeta,
          });
          stats.strippedEmptyHeaders += echoMeta.strippedEmptyHeaders;
          stats.strippedEmptyRetrievalEchoes += echoMeta.strippedEmptyRetrievalEchoes;
          if (cleaned) {
            deferredTailTrays.push(cleaned === origMsg.content ? origMsg : { ...origMsg, content: cleaned });
          }
        } else {
          deferredTailTrays.push(origMsg);
        }
      }
    }
  }

  let currentEpochLeafMsg = null;
  let currentEpochNonTextTrays = [];
  if (isEpochDeltaReplay && canMoveTrayToTail) {
    const { textTrayBodies, nonTextTrays, leafRole } = collectLeafBodyParts(deferredTailTrays, extractedNoticeTexts);
    currentEpochNonTextTrays = nonTextTrays;
    const rawNonRagBody = textTrayBodies.join('\n\n');
    const resolvedLeafRole = (leafRole === 'system' || replayedLeafRoleByAnchor.get(currentTurn.anchorId) === 'system')
      ? 'system'
      : 'user';

    // 按锚点时间顺序收集当前 Epoch 内已冻结回放的历史非 RAG 托盘叶，执行兜底结构块跨轮去重
    const orderedHistoricalLeafTexts = [];
    for (let i = 0; i < messages.length; i++) {
      const a = indexToAnchor.get(i);
      const aId = a?.messageId ? String(a.messageId) : null;
      if (aId && aId !== currentTurn.anchorId && replayedLeafByAnchor.has(aId)) {
        orderedHistoricalLeafTexts.push(replayedLeafByAnchor.get(aId));
      }
    }
    if (replayedLeafByAnchor.has(currentTurn.anchorId)) {
      orderedHistoricalLeafTexts.push(replayedLeafByAnchor.get(currentTurn.anchorId));
    }

    const dedupeRes = dedupeEpochTrayStructuralBlocks(rawNonRagBody, orderedHistoricalLeafTexts);
    stats.dedupedTrayStructuralBlocks += dedupeRes.dedupedBlocks;
    const currentNonRagBody = dedupeRes.text;

    const hasCurrentReplay = replayedLeafByAnchor.has(currentTurn.anchorId)
      || replayedRagByAnchor.has(currentTurn.anchorId);
    // 只有当本锚点尚未冻结过旧叶时，才将当前轮新剥离（且经结构去重后非空）的 nonRagBody 登记为候选，避免覆盖已冻结历史叶
    if (currentNonRagBody && !replayedLeafByAnchor.has(currentTurn.anchorId)) {
      candidateEntriesForStore.push({
        sourceKind: SURFACE_LEAF_SOURCE_KIND,
        sourceRef: `leaf:${currentTurn.anchorId}`,
        revision: shaShort(currentNonRagBody, 16),
        scope: SURFACE_LEAF_SCOPE,
        anchor: currentTurn.anchorId,
        side: 'after',
        ordinal: 0,
        role: resolvedLeafRole,
        allowInMemoryPayload: true,
        payload: {
          text: currentNonRagBody,
        },
      });
    }
    const mergedBody = hasCurrentReplay
      ? [replayedLeafByAnchor.get(currentTurn.anchorId) || '', currentNonRagBody].filter(Boolean).join('\n\n')
      : currentNonRagBody;
    const mergedRagEntries = hasCurrentReplay
      ? [...(replayedRagByAnchor.get(currentTurn.anchorId) || []), ...newEntriesForCurrentTurn]
      : newEntriesForCurrentTurn;
    const mergedSlotContent = mergedRagEntries.length > 0
      ? formatRagSlotContent(currentTurn.anchorId, mergedRagEntries, { mode: normalizedMode })
      : null;
    currentEpochLeafMsg = formatEpochLeafMessage(mergedBody, mergedSlotContent, { role: resolvedLeafRole });
    if (currentEpochLeafMsg) {
      epochCurrentMessages.push(currentEpochLeafMsg);
      stats.tailLeafDelivered = true;
    }
  }

  const nextMessages = [];
  for (let i = 0; i < messages.length; i++) {
    if (isEpochDeltaReplay && skippedTrayIndices.has(i)) continue;
    const origMsg = messages[i];
    const anchor = indexToAnchor.get(i);
    const anchorId = anchor?.messageId ? String(anchor.messageId) : null;

    // 4a) in_place_replay 在原位锚点前插入该锚点的确定性 RAG 槽位；
    //     tail_ephemeral / epoch_delta_replay 仅在无法安全尾置（非法工具事务边界）时降级回放于当前锚点前
    if (normalizedMode === RAG_SURFACE_MODES.IN_PLACE_REPLAY && anchorId) {
      const slotEntries = [];
      if (replayedRagByAnchor.has(anchorId)) {
        slotEntries.push(...replayedRagByAnchor.get(anchorId));
      }
      if (anchorId === currentTurn.anchorId && newEntriesForCurrentTurn.length > 0) {
        slotEntries.push(...newEntriesForCurrentTurn);
      }
      if (slotEntries.length > 0) {
        const slotMsg = formatRagSlotMessage(anchorId, slotEntries, { mode: normalizedMode });
        if (slotMsg) {
          nextMessages.push(slotMsg);
        }
      }
    } else if ((isTailEphemeral || isEpochDeltaReplay) && !canMoveTrayToTail && anchorId === currentTurn.anchorId && currentModeSlotContent) {
      nextMessages.push({
        role: 'user',
        content: `${TRAY_HEADER_PREFIX}\n${currentModeSlotContent}`,
      });
    }

    // 4b) 处理当前消息本体（若被剥离了 RAG 区块、[系统通知] 或 CapturePreprocessor 运行时采集则生成清理后的副本，不原地污染原对象）
    let baseMsg = origMsg;
    if ((isTailEphemeral || isEpochDeltaReplay) && canMoveTrayToTail && extractedNoticesByMsgIndex.has(i)) {
      const noticeObj = extractedNoticesByMsgIndex.get(i);
      if (isTailEphemeral) {
        if (noticeObj.noticeText) extractedNoticeTexts.push(noticeObj.noticeText);
        if (Array.isArray(noticeObj.capturedLeafParts) && noticeObj.capturedLeafParts.length > 0) {
          deferredTailTrays.push({
            role: 'user',
            content: [{ type: 'text', text: CAPTURE_LEAF_HEADER }, ...noticeObj.capturedLeafParts],
          });
        }
        stats.extractedNoticesCount += 1;
      }
      baseMsg = { ...origMsg, content: noticeObj.strippedContent };
    }

    if (stripRangesByMsgIndex.has(i)) {
      const stripMeta = { strippedEmptyHeaders: 0, strippedEmptyRetrievalEchoes: 0 };
      const cleaned = stripRangesFromText(baseMsg.content, stripRangesByMsgIndex.get(i), {
        stripEmptyRagHeaders,
        hasOpaqueFallback: opaqueFallbackMsgIndices.has(i),
        meta: stripMeta,
      });
      stats.strippedEmptyHeaders += stripMeta.strippedEmptyHeaders;
      stats.strippedEmptyRetrievalEchoes += stripMeta.strippedEmptyRetrievalEchoes;
      if (!cleaned) {
        // 整条托盘只含 RAG 且已完全迁移至确定性槽位，不留空壳消息
        if (hostTrayIndices.has(i)) {
          continue;
        }
        // system 消息绝不删除，保留空白占位或原样
        nextMessages.push({ ...baseMsg, content: '' });
      } else {
        const updatedMsg = { ...baseMsg, content: cleaned };
        if (hostTrayIndices.has(i) && canMoveTrayToTail && !isEpochDeltaReplay) {
          deferredTailTrays.push(updatedMsg);
        } else {
          nextMessages.push(updatedMsg);
        }
      }
    } else if (hostTrayIndices.has(i)) {
      let trayMsg = baseMsg;
      if (stripEmptyRagHeaders && !opaqueFallbackMsgIndices.has(i) && typeof baseMsg.content === 'string') {
        const echoMeta = { strippedEmptyHeaders: 0, strippedEmptyRetrievalEchoes: 0 };
        const cleaned = stripEmptyRetrievalEchoesFromTrayText(baseMsg.content, {
          stripEmptyRagHeaders: true,
          meta: echoMeta,
        });
        stats.strippedEmptyHeaders += echoMeta.strippedEmptyHeaders;
        stats.strippedEmptyRetrievalEchoes += echoMeta.strippedEmptyRetrievalEchoes;
        if (!cleaned) {
          continue;
        }
        if (cleaned !== baseMsg.content) {
          trayMsg = { ...baseMsg, content: cleaned };
        }
      }
      if (canMoveTrayToTail && !isEpochDeltaReplay) {
        // 瞬态托盘统一移至当前轮末尾（U_n 之后），确保主干 U_1..U_n 全部落入不可变前缀
        deferredTailTrays.push(trayMsg);
      } else {
        nextMessages.push(trayMsg);
      }
    } else {
      nextMessages.push(baseMsg);
    }

    // 4c) epoch_delta_replay：在每个锚点 U_k 之后（side='after'）原位插入冻结叶
    if (isEpochDeltaReplay && anchorId) {
      if (anchorId === currentTurn.anchorId && canMoveTrayToTail) {
        for (const leafMsg of epochCurrentMessages) {
          nextMessages.push(leafMsg);
        }
      } else if (anchorId !== currentTurn.anchorId && (replayedLeafByAnchor.has(anchorId) || replayedRagByAnchor.has(anchorId))) {
        const histNonRag = replayedLeafByAnchor.get(anchorId) || '';
        const histRag = replayedRagByAnchor.get(anchorId) || [];
        const histSlotContent = histRag.length > 0
          ? formatRagSlotContent(anchorId, histRag, { mode: normalizedMode })
          : null;
        const histLeafMsg = formatEpochLeafMessage(histNonRag, histSlotContent, {
          role: replayedLeafRoleByAnchor.get(anchorId) || 'user',
        });
        if (histLeafMsg) {
          nextMessages.push(histLeafMsg);
        }
      }
    }
  }

  if (isTailEphemeral && canMoveTrayToTail) {
    const leafMsgs = buildTailEphemeralLeafMessages(deferredTailTrays, currentModeSlotContent, extractedNoticeTexts);
    for (const leafMsg of leafMsgs) {
      nextMessages.push(leafMsg);
    }
    stats.tailLeafDelivered = leafMsgs.length > 0;
  } else if (isEpochDeltaReplay && canMoveTrayToTail) {
    for (const nonTextMsg of currentEpochNonTextTrays) {
      nextMessages.push(nonTextMsg);
    }
  } else {
    for (const trayMsg of deferredTailTrays) {
      nextMessages.push(trayMsg);
    }
  }

  preserveArrayMetadata(messages, nextMessages);

  return {
    applied: true,
    mode: normalizedMode,
    reason: 'ok',
    messages: nextMessages,
    candidateEntries: candidateEntriesForStore,
    stats,
  };
}

module.exports = {
  CCE_RAG_SLOT_START,
  CCE_RAG_SLOT_END,
  RAG_SURFACE_MODES,
  SURFACE_LEAF_SOURCE_KIND,
  deterministicContentDigest,
  computeRagScopeKey,
  isHostTrayMessage,
  isStandaloneSystemReminderMessage,
  isStandaloneSystemNoticeMessage,
  stripLeadingSystemNoticeFromContent,
  stripTrailingScreenshotArchiveFromContent,
  stripTrailingSystemReminderFromContent,
  stripEmptyRetrievalEchoesFromTrayText,
  splitTrayStructuralBlocks,
  dedupeEpochTrayStructuralBlocks,
  mapMessagesToClientAnchors,
  parseTrustedRagBlocksInText,
  stripRangesFromText,
  formatRagSlotContent,
  formatRagSlotMessage,
  formatEpochLeafMessage,
  buildTailEphemeralLeafMessages,
  projectSessionSurfaceRag,
};
