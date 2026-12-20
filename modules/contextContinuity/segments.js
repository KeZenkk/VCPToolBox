'use strict';

/**
 * Context Continuity Engine (CCE) — P3-B 语义片段登记与可靠绑定层
 *
 * 硬契约（见 docs/CONTEXT_CONTINUITY_ENGINE.md §9.1 & §20.3）：
 * - 文本绑定使用 JS UTF-16 [start, end)，与 UTF-8 字节统计坐标分离；严禁切断 UTF-16 代理对。
 * - 非文本块（image_url / input_audio 等）按完整 part 绑定。
 * - 来源与权限域由宿主单向绑定，绝不信任插件自报更高权限，绝不从用户伪标记授予可信来源。
 * - 越界、交叠冲突、角色层级变化、未知依赖、无法证明映射或插件原地写抛错一律降为 opaque 并撤销优化资格。
 * - 纯只读提取真实 system RAG 区块、VCP_RAG_DELTA、context_checkpoint、托盘与原生 tool_calls↔tool 事务组。
 */

const crypto = require('crypto');
const {
  RAG_DELTA_TAG,
  RAG_DELTA_END_TAG,
  parseRagBlock,
  extractRagEntries,
} = require('./memoryProjection');

const SEGMENT_KINDS = Object.freeze(new Set([
  'base',
  'dialogue',
  'memory',
  'snapshot',
  'reminder',
  'tool',
  'policy',
  'checkpoint',
  'opaque',
]));

const SEGMENT_LIFETIMES = Object.freeze(new Set([
  'request',
  'turn',
  'window',
  'until_replaced',
  'durable',
]));

const SEGMENT_DELIVERIES = Object.freeze(new Set([
  'preserve',
  'append_on_change',
  'refresh',
  'must_remove',
]));

const AUTHORITY_RANK = Object.freeze({
  host_system: 4,
  host_memory: 3,
  host_compaction: 3,
  host_tray: 2,
  host_tool: 2,
  host_memory_delta: 1,
  plugin_declared: 1,
  untrusted: 0,
});

const RAG_BLOCK_REGEX = /<!--\s*VCP_RAG_BLOCK_START\s+(\{[\s\S]*?\})\s*-->([\s\S]*?)<!--\s*VCP_RAG_BLOCK_END\s*-->/g;
const RAG_DELTA_REGEX = /<!--\s*VCP_RAG_DELTA\s+(\{[\s\S]*?\})\s*-->([\s\S]*?)<!--\s*VCP_RAG_DELTA_END\s*-->/g;
const CHECKPOINT_REGEX = /<context_checkpoint\b([^>]*)>([\s\S]*?)<\/context_checkpoint>/gi;
const TRAY_START = '<---VCP记忆思维区Start--->';
const TRAY_END = '<---VCP记忆思维区End--->';

function shaShort(text, len = 16) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, len);
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * 校验 JS UTF-16 [start, end) 区间合法性，且严禁切断代理对（如 emoji / CJK 扩展字符）。
 */
function isValidUtf16Range(text, start, end) {
  if (typeof text !== 'string') return false;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return false;
  if (start < 0 || end < start || end > text.length) return false;
  if (start > 0 && start < text.length) {
    if (isHighSurrogate(text.charCodeAt(start - 1)) && isLowSurrogate(text.charCodeAt(start))) {
      return false;
    }
  }
  if (end > 0 && end < text.length) {
    if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
      return false;
    }
  }
  return true;
}

function isSystemRole(role) {
  return role === 'system' || role === 'developer';
}

/**
 * 计算 Markdown 代码围栏的 UTF-16 字符区间，避免把代码文档中的伪标签当真实协议块。
 */
function findCodeFenceRanges(text) {
  if (typeof text !== 'string' || !text.includes('```')) return [];
  const ranges = [];
  const fenceRegex = /```[\s\S]*?```/g;
  let m;
  while ((m = fenceRegex.exec(text)) !== null) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

function isInsideRanges(offset, ranges) {
  for (let i = 0; i < ranges.length; i++) {
    if (offset >= ranges[i][0] && offset < ranges[i][1]) return true;
  }
  return false;
}

function computeScopeHash(metadata) {
  if (!metadata || typeof metadata !== 'object') return 'scope_none';
  const dbName = typeof metadata.dbName === 'string' ? metadata.dbName.trim() : '';
  const diaryNames = Array.isArray(metadata.diaryNames)
    ? metadata.diaryNames.map((n) => String(n ?? '').trim()).sort()
    : [];
  const virtualIndex = Boolean(metadata.virtualIndex);
  const modifiers = typeof metadata.modifiers === 'string' ? metadata.modifiers.trim() : '';
  return shaShort(JSON.stringify({ dbName, diaryNames, virtualIndex, modifiers }), 12);
}

function resolveMessagePart(msg, partIndex) {
  if (!msg || typeof msg !== 'object') return { ok: false, reason: 'missing_message' };
  if (typeof msg.content === 'string') {
    if (partIndex !== 0) return { ok: false, reason: 'part_out_of_range' };
    return { ok: true, isText: true, text: msg.content, partObj: null };
  }
  if (Array.isArray(msg.content)) {
    if (!Number.isSafeInteger(partIndex) || partIndex < 0 || partIndex >= msg.content.length) {
      return { ok: false, reason: 'part_out_of_range' };
    }
    const partObj = msg.content[partIndex];
    if (partObj && partObj.type === 'text' && typeof partObj.text === 'string') {
      return { ok: true, isText: true, text: partObj.text, partObj };
    }
    return { ok: true, isText: false, text: null, partObj };
  }
  if (msg.content === null || msg.content === undefined) {
    if (partIndex !== 0) return { ok: false, reason: 'part_out_of_range' };
    return { ok: true, isText: false, text: null, partObj: null };
  }
  return { ok: false, reason: 'unsupported_content' };
}

/**
 * 创建请求局部语义片段登记器（§9.1）。
 * 来源与权限域由宿主控制，插件不可自行提权。
 */
function createSegmentRegistry({ messages = [], viewRevision = 0, hostSource = 'host' } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  let currentViewRevision = Number.isSafeInteger(viewRevision) ? viewRevision : 0;
  const segments = [];
  const byId = new Map();
  const degradationLog = [];

  function recordDegradation(segment, reason) {
    segment.kind = 'opaque';
    segment.opaque = true;
    segment.optimizable = false;
    segment.degradeReason = reason;
    degradationLog.push({ id: segment.id, reason, source: segment.source });
  }

  function register(spec, hostBinding = {}) {
    if (!spec || typeof spec !== 'object') {
      return { ok: false, opaque: true, reason: 'invalid_spec', segment: null };
    }

    const source = typeof hostBinding.source === 'string' && hostBinding.source.trim()
      ? hostBinding.source.trim()
      : hostSource;
    const requestedAuthority = typeof hostBinding.authority === 'string' && Object.prototype.hasOwnProperty.call(AUTHORITY_RANK, hostBinding.authority)
      ? hostBinding.authority
      : 'plugin_declared';
    const maxAllowedAuthority = typeof hostBinding.maxAuthority === 'string' && Object.prototype.hasOwnProperty.call(AUTHORITY_RANK, hostBinding.maxAuthority)
      ? hostBinding.maxAuthority
      : requestedAuthority;
    // 宿主硬锁权限上限，防止插件自报提权
    const effectiveAuthority = AUTHORITY_RANK[requestedAuthority] <= AUTHORITY_RANK[maxAllowedAuthority]
      ? requestedAuthority
      : 'untrusted';

    const id = typeof spec.id === 'string' && spec.id.trim()
      ? spec.id.trim().slice(0, 128)
      : `seg_${segments.length + 1}`;
    const revision = typeof spec.revision === 'string' && spec.revision.trim()
      ? spec.revision.trim().slice(0, 64)
      : 'rev_unknown';
    const rawKind = typeof spec.kind === 'string' && SEGMENT_KINDS.has(spec.kind) ? spec.kind : 'opaque';
    const lifetime = typeof spec.lifetime === 'string' && SEGMENT_LIFETIMES.has(spec.lifetime) ? spec.lifetime : 'turn';
    const delivery = typeof spec.delivery === 'string' && SEGMENT_DELIVERIES.has(spec.delivery) ? spec.delivery : 'preserve';

    const rawBinding = spec.binding && typeof spec.binding === 'object' ? spec.binding : {};
    const messageIndex = Number.isSafeInteger(rawBinding.messageIndex)
      ? rawBinding.messageIndex
      : (Number.isSafeInteger(spec.messageIndex) ? spec.messageIndex : -1);
    const messageId = typeof rawBinding.messageId === 'string' && rawBinding.messageId.trim()
      ? rawBinding.messageId.trim()
      : (messageIndex >= 0 ? `m:${messageIndex}` : 'm:invalid');
    const part = Number.isSafeInteger(rawBinding.part) ? rawBinding.part : 0;
    const start = Number.isSafeInteger(rawBinding.start) ? rawBinding.start : 0;
    const end = Number.isSafeInteger(rawBinding.end) ? rawBinding.end : 0;
    const segViewRev = Number.isSafeInteger(rawBinding.viewRevision) ? rawBinding.viewRevision : currentViewRevision;

    const targetMsg = messageIndex >= 0 && messageIndex < list.length ? list[messageIndex] : null;
    const actualRole = typeof targetMsg?.role === 'string' ? targetMsg.role : 'unknown';
    const originalRole = typeof spec.originalRole === 'string' && spec.originalRole.trim()
      ? spec.originalRole.trim()
      : actualRole;

    const segment = {
      id,
      revision,
      kind: rawKind,
      lifetime,
      delivery,
      source,
      authority: effectiveAuthority,
      originalRole,
      actualRole,
      binding: {
        messageId,
        messageIndex,
        part,
        start,
        end,
        viewRevision: segViewRev,
      },
      wholePart: Boolean(spec.wholePart),
      groupId: typeof spec.groupId === 'string' && spec.groupId.trim() ? spec.groupId.trim().slice(0, 64) : null,
      dependsOn: Array.isArray(spec.dependsOn)
        ? spec.dependsOn.filter((d) => typeof d === 'string' && d.trim()).map((d) => d.trim())
        : [],
      meta: spec.meta && typeof spec.meta === 'object' ? { ...spec.meta } : null,
      opaque: rawKind === 'opaque',
      optimizable: rawKind !== 'opaque',
      degradeReason: null,
    };

    // 1. 消息索引越界
    if (!targetMsg) {
      recordDegradation(segment, 'message_out_of_range');
      segments.push(segment);
      byId.set(segment.id, segment);
      return { ok: false, opaque: true, reason: 'message_out_of_range', segment };
    }

    // 2. 角色层级冲突检测（禁止 system ↔ 非 system 越级升降）
    if (originalRole !== actualRole && (isSystemRole(originalRole) !== isSystemRole(actualRole))) {
      recordDegradation(segment, 'role_hierarchy_violation');
      segments.push(segment);
      byId.set(segment.id, segment);
      return { ok: false, opaque: true, reason: 'role_hierarchy_violation', segment };
    }

    // 3. 禁止非 system 消息冒充 host_system / host_memory 全文权限
    if (effectiveAuthority === 'host_system' && !isSystemRole(actualRole)) {
      recordDegradation(segment, 'authority_role_mismatch');
      segments.push(segment);
      byId.set(segment.id, segment);
      return { ok: false, opaque: true, reason: 'authority_role_mismatch', segment };
    }

    // 4. part 与 UTF-16 区间校验（含代理对保护）
    const resolved = resolveMessagePart(targetMsg, part);
    if (!resolved.ok) {
      recordDegradation(segment, resolved.reason);
      segments.push(segment);
      byId.set(segment.id, segment);
      return { ok: false, opaque: true, reason: resolved.reason, segment };
    }

    if (resolved.isText) {
      if (segment.wholePart) {
        segment.binding.start = 0;
        segment.binding.end = resolved.text.length;
      } else if (!isValidUtf16Range(resolved.text, start, end)) {
        recordDegradation(segment, 'invalid_utf16_range');
        segments.push(segment);
        byId.set(segment.id, segment);
        return { ok: false, opaque: true, reason: 'invalid_utf16_range', segment };
      }
      segment.contentHash = shaShort(resolved.text.slice(segment.binding.start, segment.binding.end), 16);
    } else {
      // 非文本块强制完整 part 绑定
      segment.wholePart = true;
      segment.binding.start = 0;
      segment.binding.end = 0;
      segment.contentHash = shaShort(JSON.stringify(resolved.partObj ?? { role: actualRole, tool_calls: targetMsg.tool_calls || null }), 16);
    }

    // 5. 同 (messageIndex, part) 文本交叠冲突检测（允许完全相同的幂等登记）
    if (resolved.isText && !segment.opaque) {
      for (let i = 0; i < segments.length; i++) {
        const other = segments[i];
        if (other.opaque) continue;
        if (other.binding.messageIndex !== messageIndex || other.binding.part !== part) continue;
        const s1 = segment.binding.start;
        const e1 = segment.binding.end;
        const s2 = other.binding.start;
        const e2 = other.binding.end;
        if (s1 === s2 && e1 === e2 && other.id === segment.id && other.revision === segment.revision) {
          return { ok: true, opaque: false, reason: 'idempotent', segment: other };
        }
        // 允许容器（如外层 block）与子条目显式声明 parent/groupId 共存；否则严格判定交叠冲突
        const isExplicitChild = Boolean(
          (segment.meta?.parentId && segment.meta.parentId === other.id)
          || (other.meta?.parentId && other.meta.parentId === segment.id)
        );
        if (!isExplicitChild && s1 < e2 && s2 < e1) {
          recordDegradation(other, 'overlap_conflict');
          recordDegradation(segment, 'overlap_conflict');
          segments.push(segment);
          byId.set(segment.id, segment);
          return { ok: false, opaque: true, reason: 'overlap_conflict', segment };
        }
      }
    }

    segments.push(segment);
    byId.set(segment.id, segment);
    return { ok: true, opaque: segment.opaque, reason: 'registered', segment };
  }

  /**
   * 校验声明依赖链：未知依赖或上游已降级为 opaque 时，级联降级下游。
   */
  function validateDependencies() {
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (seg.opaque || seg.dependsOn.length === 0) continue;
        for (let j = 0; j < seg.dependsOn.length; j++) {
          const dep = byId.get(seg.dependsOn[j]);
          if (!dep || dep.opaque) {
            recordDegradation(seg, !dep ? 'unknown_dependency' : 'opaque_dependency');
            changed = true;
            break;
          }
        }
      }
    }
    return segments;
  }

  /**
   * 插件原地写后抛错时，撤销该来源已登记全部片段的优化资格（不重跑插件）。
   */
  function markOpaqueForSource(source, reason = 'plugin_error') {
    let count = 0;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.source === source && !seg.opaque) {
        recordDegradation(seg, reason);
        count += 1;
      }
    }
    return count;
  }

  /**
   * 结构移动/拆楼/替换后由可靠编辑器更新绑定；无法证明映射者自动标 opaque。
   */
  function remapAfterStructuralEdit(nextMessages, mapper, nextViewRevision = currentViewRevision + 1) {
    const targetList = Array.isArray(nextMessages) ? nextMessages : [];
    currentViewRevision = nextViewRevision;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.opaque) continue;
      if (typeof mapper !== 'function') {
        recordDegradation(seg, 'unprovable_remap');
        continue;
      }
      const mapped = mapper(seg);
      if (!mapped || typeof mapped !== 'object') {
        recordDegradation(seg, 'unprovable_remap');
        continue;
      }
      const nextIdx = mapped.messageIndex;
      const nextPart = Number.isSafeInteger(mapped.part) ? mapped.part : seg.binding.part;
      const nextStart = Number.isSafeInteger(mapped.start) ? mapped.start : seg.binding.start;
      const nextEnd = Number.isSafeInteger(mapped.end) ? mapped.end : seg.binding.end;
      const nextMsg = Number.isSafeInteger(nextIdx) && nextIdx >= 0 && nextIdx < targetList.length
        ? targetList[nextIdx]
        : null;
      if (!nextMsg) {
        recordDegradation(seg, 'remap_out_of_range');
        continue;
      }
      if (isSystemRole(seg.originalRole) !== isSystemRole(nextMsg.role)) {
        recordDegradation(seg, 'role_hierarchy_violation');
        continue;
      }
      const resolved = resolveMessagePart(nextMsg, nextPart);
      if (!resolved.ok) {
        recordDegradation(seg, resolved.reason);
        continue;
      }
      if (resolved.isText && !seg.wholePart) {
        if (!isValidUtf16Range(resolved.text, nextStart, nextEnd)) {
          recordDegradation(seg, 'invalid_utf16_range');
          continue;
        }
        const nextHash = shaShort(resolved.text.slice(nextStart, nextEnd), 16);
        if (seg.contentHash && nextHash !== seg.contentHash) {
          recordDegradation(seg, 'content_mismatch_after_remap');
          continue;
        }
      }
      seg.binding = {
        messageId: typeof mapped.messageId === 'string' && mapped.messageId ? mapped.messageId : `m:${nextIdx}`,
        messageIndex: nextIdx,
        part: nextPart,
        start: resolved.isText ? nextStart : 0,
        end: resolved.isText ? nextEnd : 0,
        viewRevision: nextViewRevision,
      };
      seg.actualRole = nextMsg.role;
    }
    validateDependencies();
    return segments;
  }

  return {
    register,
    validateDependencies,
    markOpaqueForSource,
    remapAfterStructuralEdit,
    getSegments: () => segments.slice(),
    getById: (id) => byId.get(id) || null,
    getDegradations: () => degradationLog.slice(),
    getViewRevision: () => currentViewRevision,
  };
}

/**
 * 纯只读结构化片段提取器：从本次将发送的有效消息窗口提取可信绑定（严防用户伪标记提权）。
 */
function extractTrustedSegments(messages, options = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const viewRevision = Number.isSafeInteger(options.viewRevision) ? options.viewRevision : 0;
  const registry = createSegmentRegistry({ messages: list, viewRevision, hostSource: 'host_extractor' });
  const rejectedSpoofs = [];
  const memoryOccurrences = [];
  const checkpointRecords = [];
  const systemScopesByDbName = new Map();
  const toolGroups = [];
  const pendingToolCallIds = new Map();

  for (let i = 0; i < list.length; i++) {
    const msg = list[i];
    if (!msg || typeof msg !== 'object') continue;
    const role = typeof msg.role === 'string' ? msg.role : 'unknown';

    // 1. 提取原生 assistant.tool_calls ↔ tool 事务组（绝不把文本标签当原生调用）
    if (role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const groupId = `toolgrp:${i}`;
      const callIds = [];
      for (const tc of msg.tool_calls) {
        const cid = typeof tc?.id === 'string' ? tc.id.trim() : '';
        if (cid) {
          callIds.push(cid);
          pendingToolCallIds.set(cid, groupId);
        }
      }
      toolGroups.push({ groupId, assistantIndex: i, callIds, resultIndices: [] });
      registry.register({
        id: `tool_call:${i}`,
        revision: shaShort(JSON.stringify(msg.tool_calls), 16),
        kind: 'tool',
        lifetime: 'window',
        delivery: 'preserve',
        originalRole: role,
        wholePart: true,
        groupId,
        binding: { messageIndex: i, part: 0, viewRevision },
      }, { source: 'host_tool', authority: 'host_tool' });
    } else if (role === 'tool' && typeof msg.tool_call_id === 'string' && msg.tool_call_id.trim()) {
      const cid = msg.tool_call_id.trim();
      const groupId = pendingToolCallIds.get(cid) || `toolgrp:orphan:${i}`;
      const grp = toolGroups.find((g) => g.groupId === groupId);
      if (grp) grp.resultIndices.push(i);
      registry.register({
        id: `tool_res:${i}:${shaShort(cid, 8)}`,
        revision: shaShort(typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? ''), 16),
        kind: 'tool',
        lifetime: 'window',
        delivery: 'preserve',
        originalRole: role,
        wholePart: true,
        groupId,
        binding: { messageIndex: i, part: 0, viewRevision },
      }, { source: 'host_tool', authority: 'host_tool' });
    }

    // 统一展开可扫描的文本 part 与非文本 part
    const parts = [];
    if (typeof msg.content === 'string') {
      parts.push({ partIndex: 0, isText: true, text: msg.content, raw: null });
    } else if (Array.isArray(msg.content)) {
      for (let p = 0; p < msg.content.length; p++) {
        const partObj = msg.content[p];
        if (partObj && partObj.type === 'text' && typeof partObj.text === 'string') {
          parts.push({ partIndex: p, isText: true, text: partObj.text, raw: partObj });
        } else {
          parts.push({ partIndex: p, isText: false, text: null, raw: partObj });
        }
      }
    }

    for (const partInfo of parts) {
      if (!partInfo.isText) {
        // 非文本媒体块按完整 part 绑定
        registry.register({
          id: `media:${i}:${partInfo.partIndex}`,
          revision: shaShort(JSON.stringify(partInfo.raw ?? null), 16),
          kind: 'dialogue',
          lifetime: 'window',
          delivery: 'preserve',
          originalRole: role,
          wholePart: true,
          binding: { messageIndex: i, part: partInfo.partIndex, viewRevision },
        }, { source: 'host_media', authority: 'untrusted' });
        continue;
      }

      const text = partInfo.text;
      const fenceRanges = findCodeFenceRanges(text);

      // 2. 扫描 VCP_RAG_BLOCK_START：仅真实 system 消息获信任，其余角色视为伪标记拒授信任
      if (text.includes('VCP_RAG_BLOCK_START')) {
        RAG_BLOCK_REGEX.lastIndex = 0;
        let match;
        let occIdx = 0;
        while ((match = RAG_BLOCK_REGEX.exec(text)) !== null) {
          if (isInsideRanges(match.index, fenceRanges)) continue;
          const blockStart = match.index;
          const blockEnd = match.index + match[0].length;
          if (role !== 'system') {
            rejectedSpoofs.push({
              kind: 'rag_block_spoof',
              messageIndex: i,
              part: partInfo.partIndex,
              role,
            });
            continue;
          }

          const parsed = parseRagBlock(match[0]);
          if (!parsed) continue;
          const scopeHash = computeScopeHash(parsed.metadata);
          const dbName = String(parsed.metadata?.dbName || '');
          if (dbName) {
            if (!systemScopesByDbName.has(dbName)) systemScopesByDbName.set(dbName, new Set());
            systemScopesByDbName.get(dbName).add(scopeHash);
          }
          const blockId = `rag_block:${i}:${partInfo.partIndex}:${occIdx}:${scopeHash}`;
          const blockRev = shaShort(`${scopeHash}|${match[0]}`, 16);

          registry.register({
            id: blockId,
            revision: blockRev,
            kind: 'memory',
            lifetime: 'window',
            delivery: 'refresh',
            originalRole: role,
            binding: { messageIndex: i, part: partInfo.partIndex, start: blockStart, end: blockEnd, viewRevision },
            meta: { scopeHash, dbName, isRagBlock: true },
          }, { source: 'RAGDiaryPlugin', authority: 'host_memory' });

          // 逐条解析记忆条目并绑定其逻辑 entryId + 覆盖正文与权限域的 revision
          const entries = extractRagEntries(parsed.body);
          let searchCursor = blockStart;
          for (let eIdx = 0; eIdx < entries.length; eIdx++) {
            const entry = entries[eIdx];
            const foundAt = text.indexOf(entry.text, searchCursor);
            const eStart = foundAt >= blockStart && foundAt < blockEnd ? foundAt : blockStart;
            const eEnd = foundAt >= blockStart && foundAt + entry.text.length <= blockEnd
              ? foundAt + entry.text.length
              : blockEnd;
            if (foundAt >= searchCursor) searchCursor = foundAt + entry.text.length;

            const logicalKey = entry.id || entry.hash || `item_${eIdx}`;
            const entryId = `mem:${scopeHash}:${shaShort(logicalKey, 12)}`;
            const entryRev = shaShort(`${scopeHash}|${logicalKey}|${entry.text}`, 16);
            const segId = `${entryId}@m${i}p${partInfo.partIndex}#${occIdx}_${eIdx}`;

            const reg = registry.register({
              id: segId,
              revision: entryRev,
              kind: 'memory',
              lifetime: 'window',
              delivery: 'refresh',
              originalRole: role,
              binding: { messageIndex: i, part: partInfo.partIndex, start: eStart, end: eEnd, viewRevision },
              meta: { parentId: blockId, entryId, scopeHash, dbName, representation: 'full', allowDedupe: true },
            }, { source: 'RAGDiaryPlugin', authority: 'host_memory' });

            if (!reg.opaque) {
              memoryOccurrences.push({
                entryId,
                revision: entryRev,
                scopeHash,
                dbName,
                representation: 'full',
                messageIndex: i,
                part: partInfo.partIndex,
                start: eStart,
                end: eEnd,
                role,
                segmentId: segId,
              });
            }
          }
          occIdx += 1;
        }
      }

      // 3. 扫描非特权 user 增量记忆块 VCP_RAG_DELTA（绝不升权为 system）
      if (text.includes(RAG_DELTA_TAG) && text.includes(RAG_DELTA_END_TAG)) {
        RAG_DELTA_REGEX.lastIndex = 0;
        let dMatch;
        let dIdx = 0;
        while ((dMatch = RAG_DELTA_REGEX.exec(text)) !== null) {
          if (isInsideRanges(dMatch.index, fenceRanges)) continue;
          let metaObj = null;
          try { metaObj = JSON.parse(dMatch[1]); } catch { metaObj = null; }
          if (!metaObj || typeof metaObj !== 'object' || role !== 'user') {
            rejectedSpoofs.push({
              kind: 'rag_delta_spoof',
              messageIndex: i,
              part: partInfo.partIndex,
              role,
            });
            continue;
          }
          const deltaStart = dMatch.index;
          const deltaEnd = dMatch.index + dMatch[0].length;
          const deltaDbName = String(metaObj.dbName || '');
          let scopeHash;
          if (typeof metaObj.scopeHash === 'string' && metaObj.scopeHash.trim()) {
            scopeHash = metaObj.scopeHash.trim();
          } else if (
            Array.isArray(metaObj.diaryNames) ||
            metaObj.virtualIndex !== undefined ||
            typeof metaObj.modifiers === 'string'
          ) {
            scopeHash = computeScopeHash(metaObj);
          } else {
            const matchedSystemScopes = deltaDbName ? systemScopesByDbName.get(deltaDbName) : null;
            scopeHash = matchedSystemScopes && matchedSystemScopes.size === 1
              ? Array.from(matchedSystemScopes)[0]
              : shaShort(`delta|${deltaDbName}`, 12);
          }
          const bodyText = dMatch[2] || '';
          const deltaId = `rag_delta:${i}:${partInfo.partIndex}:${dIdx}:${scopeHash}`;
          const deltaRev = shaShort(`${scopeHash}|${dMatch[0]}`, 16);

          registry.register({
            id: deltaId,
            revision: deltaRev,
            kind: 'memory',
            lifetime: 'window',
            delivery: 'append_on_change',
            originalRole: role,
            binding: { messageIndex: i, part: partInfo.partIndex, start: deltaStart, end: deltaEnd, viewRevision },
            meta: { scopeHash, dbName: String(metaObj.dbName || ''), isRagDelta: true },
          }, { source: 'CCE.memoryProjection', authority: 'host_memory_delta' });

          const entries = extractRagEntries(bodyText);
          let cursor = deltaStart;
          for (let eIdx = 0; eIdx < entries.length; eIdx++) {
            const entry = entries[eIdx];
            const foundAt = text.indexOf(entry.text, cursor);
            const eStart = foundAt >= deltaStart && foundAt < deltaEnd ? foundAt : deltaStart;
            const eEnd = foundAt >= deltaStart && foundAt + entry.text.length <= deltaEnd
              ? foundAt + entry.text.length
              : deltaEnd;
            if (foundAt >= cursor) cursor = foundAt + entry.text.length;
            const logicalKey = entry.id || entry.hash || `delta_${eIdx}`;
            const entryId = `mem:${scopeHash}:${shaShort(logicalKey, 12)}`;
            const entryRev = shaShort(`${scopeHash}|${logicalKey}|${entry.text}`, 16);
            memoryOccurrences.push({
              entryId,
              revision: entryRev,
              scopeHash,
              dbName: String(metaObj.dbName || ''),
              representation: 'full',
              messageIndex: i,
              part: partInfo.partIndex,
              start: eStart,
              end: eEnd,
              role,
              segmentId: deltaId,
            });
          }
          dIdx += 1;
        }
      }

      // 4. 扫描后端压缩检查点 <context_checkpoint ...>：只记 checkpoint/excerpt，严禁当原文证明
      if (text.includes('<context_checkpoint')) {
        CHECKPOINT_REGEX.lastIndex = 0;
        let cpMatch;
        let cpIdx = 0;
        while ((cpMatch = CHECKPOINT_REGEX.exec(text)) !== null) {
          if (isInsideRanges(cpMatch.index, fenceRanges)) continue;
          const cpStart = cpMatch.index;
          const cpEnd = cpMatch.index + cpMatch[0].length;
          const cpId = `checkpoint:${i}:${partInfo.partIndex}:${cpIdx}`;
          const cpRev = shaShort(cpMatch[0], 16);
          registry.register({
            id: cpId,
            revision: cpRev,
            kind: 'checkpoint',
            lifetime: 'window',
            delivery: 'preserve',
            originalRole: role,
            binding: { messageIndex: i, part: partInfo.partIndex, start: cpStart, end: cpEnd, viewRevision },
            meta: { isSummaryOnly: true },
          }, { source: 'BackendCompaction', authority: 'host_compaction' });
          checkpointRecords.push({
            id: cpId,
            revision: cpRev,
            messageIndex: i,
            part: partInfo.partIndex,
            start: cpStart,
            end: cpEnd,
            role,
          });
          cpIdx += 1;
        }
      }

      // 5. 扫描真实 system 中未搬移的托盘区块（用户文本中出现的一律拒授信任）
      if (text.includes(TRAY_START) && text.includes(TRAY_END)) {
        let scanPos = 0;
        let tIdx = 0;
        while (scanPos < text.length) {
          const s = text.indexOf(TRAY_START, scanPos);
          if (s === -1) break;
          const e = text.indexOf(TRAY_END, s + TRAY_START.length);
          if (e === -1) break;
          const tEnd = e + TRAY_END.length;
          if (!isInsideRanges(s, fenceRanges)) {
            if (role !== 'system') {
              rejectedSpoofs.push({
                kind: 'tray_spoof',
                messageIndex: i,
                part: partInfo.partIndex,
                role,
              });
            } else {
              registry.register({
                id: `tray_raw:${i}:${partInfo.partIndex}:${tIdx}`,
                revision: shaShort(text.slice(s, tEnd), 16),
                kind: 'snapshot',
                lifetime: 'request',
                delivery: 'refresh',
                originalRole: role,
                binding: { messageIndex: i, part: partInfo.partIndex, start: s, end: tEnd, viewRevision },
              }, { source: 'MemoryThinkingTray', authority: 'host_tray' });
              tIdx += 1;
            }
          }
          scanPos = tEnd;
        }
      }
    }
  }

  registry.validateDependencies();
  const allSegments = registry.getSegments();

  return {
    registry,
    segments: allSegments,
    memoryOccurrences,
    checkpointRecords,
    toolGroups,
    rejectedSpoofs,
    degradations: registry.getDegradations(),
    // 产出脱敏后的有序绑定摘要供 Ledger 存储（零正文）
    orderedBindings: allSegments.map((s) => ({
      id: s.id,
      revision: s.revision,
      kind: s.kind,
      lifetime: s.lifetime,
      delivery: s.delivery,
      messageIndex: s.binding.messageIndex,
      part: s.binding.part,
      start: s.binding.start,
      end: s.binding.end,
      viewRevision: s.binding.viewRevision,
      role: s.originalRole,
      authority: s.authority,
      opaque: s.opaque,
      groupId: s.groupId,
    })),
  };
}

module.exports = {
  SEGMENT_KINDS,
  SEGMENT_LIFETIMES,
  SEGMENT_DELIVERIES,
  AUTHORITY_RANK,
  isValidUtf16Range,
  computeScopeHash,
  createSegmentRegistry,
  extractTrustedSegments,
};
