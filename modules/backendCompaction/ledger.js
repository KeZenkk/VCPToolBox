'use strict';

/**
 * VCP Pure-Backend Compaction · ledger.js
 *
 * Deterministic Mode A engineering ledger & recursive algebraic merger (L1 -> L2 -> L3...).
 * Zero DOM dependencies, strict cross-project isolation (${projectId}\0${path}),
 * idempotent reduceFileFacts, red-test cancellation by green tests, SubmitReport closure,
 * and lossless sidecar attachment.
 */

const { unwrapVcpReceiptBlock } = require('./textPhase.js');

const FILE_CMD_TO_OP = Object.freeze({
    createfile: 'create',
    create: 'create',
    writefile: 'create',
    write: 'create',
    editcode: 'edit',
    resolveedit: 'edit',
    edit: 'edit',
    replace: 'edit',
    patch: 'edit',
    appendfile: 'edit',
    removefile: 'delete',
    deletefile: 'delete',
    delete: 'delete',
    movefile: 'move',
    renamefile: 'move',
    move: 'move',
    movecode: 'edit',
    copycode: 'edit',
    copyfile: 'copy',
    copy: 'copy',
    rollback: 'rollback',
});

const TERMINAL_REPORT_STATUS_RE = /^(?:done|completed|passed|finished|approved|closed|success|ok)$/i;

const STATE_TO_OP = Object.freeze({
    landed: 'edit',
    created: 'create',
    deleted: 'delete',
    moved: 'move',
    rolled_back: 'rollback',
});

const TODO_COMMANDS = new Set(['updatetodos', 'taskaction', 'createtodo', 'createtask']);
const CLOSE_COMMANDS = new Set(['submitreport', 'closeproject', 'archiveproject']);
const TEST_COMMAND_RE = /\b(?:node\s+--test|npm\s+(?:run\s+)?test|npx\s+(?:vitest|jest)|pnpm\s+test|yarn\s+test|pytest|go\s+test|cargo\s+test|mvn\s+test|gradle\s+test)\b/i;
const ZERO_FAIL_LINE_RE = /(?:(?:ℹ|#)\s*fail(?:ed|ures?)?\s*[:=]?\s*0\b|\b0\s+fail(?:ed|ures?)?\b|\bfail(?:ed|ures?)?\s*[:=]\s*0\b)/i;
const FAIL_LINE_RE = /(?:✗|✘|❌|\bFAILED\b|\bFAILURE\b|\bFAIL\b(?!\s*[:=]?\s*0\b)|AssertionError|tests?\s+failed|\b[1-9]\d*\s+fail(?:ed|ures?)?\b|\bfail(?:ed|ures?)?\s*[:=]?\s*[1-9]\d*\b|\[exit code:\s*[1-9]\d*\]|\bexited\s*\(exit\s+[1-9]\d*\))/i;
const PASS_TEXT_RE = /(?:^|\n)[^\n]*(?:\bpass(?:ed)?\b|#\s*pass\s+[1-9]\d*|ℹ\s*pass\s+[1-9]\d*|\b[1-9]\d*\s+passing\b|ℹ\s*fail\s+0\b|\[exit code:\s*0\]|\bexited\s*\(exit\s+0\))/i;
const EXPLICIT_EXIT_ZERO_RE = /(?:\[exit code:\s*0\]|\bexited\s*\(exit\s+0\))/i;
const EXPLICIT_PASS_COUNT_RE = /(?:(?:ℹ|#)\s*pass\s+[1-9]\d*|\b[1-9]\d*\s+passing\b|\b[1-9]\d*\s+passed\b)/i;

function isExplicitGreenTestRunnerOutput(text) {
    const str = String(text || '');
    return EXPLICIT_EXIT_ZERO_RE.test(str) && ZERO_FAIL_LINE_RE.test(str) && EXPLICIT_PASS_COUNT_RE.test(str);
}

function findFirstFailureLine(text) {
    for (const line of String(text || '').split(/\r?\n/)) {
        if (!line.trim()) continue;
        if (ZERO_FAIL_LINE_RE.test(line)) continue;
        if (FAIL_LINE_RE.test(line)) return line.trim();
    }
    return '';
}
const URL_RE = /https?:\/\/[^\s<>"'`\\^|{}\])\u3000-\u303f\uff01-\uff5e]+/gu;
const LOCAL_ASSET_URL_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?\/(?:pw=[^/\s]+\/)?(?:images|avatars|stickers|emojis|assets)\//i;
const EMOJI_IMAGE_URL_RE = /(?:表情包|emoji|sticker)[^\s]*\.(?:webp|png|jpe?g|gif|svg)(?:[?#][^\s]*)?$/i;
const HASH_RE = /(?<![0-9a-f-])(?=[0-9a-f]{7,40}(?![0-9a-f-]))(?=[0-9a-f]*[a-f])(?=[0-9a-f]*[0-9])[0-9a-f]{7,40}/gi;

function sanitizeAnchorUrl(rawUrl) {
    const url = String(rawUrl || '').trim();
    if (!url) return '';
    if (LOCAL_ASSET_URL_RE.test(url) || EMOJI_IMAGE_URL_RE.test(url)) return '';
    return url.replace(/(\/pw=)[^/\s]+/i, '$1***');
}

function unique(list) {
    const out = [];
    const seen = new Set();
    for (const item of list || []) {
        const s = typeof item === 'string' ? item.trim() : '';
        if (!s || seen.has(s)) continue;
        seen.add(s);
        out.push(s);
    }
    return out;
}

function cleanPath(value) {
    if (typeof value !== 'string') return '';
    return value.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function normalizeFileOp(op, state = '') {
    const rawOp = String(op || '').trim().toLowerCase();
    if (rawOp && FILE_CMD_TO_OP[rawOp]) {
        return FILE_CMD_TO_OP[rawOp];
    }
    const rawState = String(state || '').trim().toLowerCase();
    if (rawState && STATE_TO_OP[rawState]) {
        return STATE_TO_OP[rawState];
    }
    return '';
}

function compositeKey(projectId, filePath) {
    return `${String(projectId || '').trim()}\0${cleanPath(filePath)}`;
}

/**
 * Reduce a sequence of raw file operations OR already-reduced ledger items
 * into net file state per (projectId, path). Strictly isolated across projects
 * and 100% idempotent when called on previously reduced items.
 */
function reduceFileFacts(fileOps = []) {
    const list = Array.isArray(fileOps) ? fileOps : [];
    const map = new Map();

    for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const op = normalizeFileOp(raw.op || raw.command, raw.state);
        const projectId = String(raw.projectId || '').trim();
        const filePath = cleanPath(raw.path || raw.toPath || raw.to || raw.targetPath || '');
        const fromPath = cleanPath(raw.fromPath || raw.from || raw.sourcePath || '');
        const nodeId = String(raw.nodeId || '').trim();
        const batchId = String(raw.batchId || '').trim();
        const touches = Number.isFinite(raw.touches) && raw.touches > 0 ? Math.floor(raw.touches) : 1;

        if (!op) continue;

        if (op === 'move' && fromPath && filePath && fromPath !== filePath) {
            const fromKey = compositeKey(projectId, fromPath);
            const toKey = compositeKey(projectId, filePath);
            const prev = map.get(fromKey);
            const origin = prev?.originPath || fromPath;
            const createdInSpan = Boolean(prev?.createdInSpan);
            const prevTouches = prev?.touches || 0;
            map.delete(fromKey);
            if (origin === filePath && !createdInSpan) {
                if (prev?.edited) {
                    map.set(toKey, {
                        projectId,
                        path: filePath,
                        op: 'edit',
                        state: 'landed',
                        createdInSpan: false,
                        edited: true,
                        nodeId: nodeId || prev.nodeId || '',
                        batchId: batchId || prev.batchId || '',
                        touches: prevTouches + touches,
                    });
                }
            } else {
                map.set(toKey, {
                    projectId,
                    path: filePath,
                    fromPath: createdInSpan ? '' : origin,
                    originPath: origin,
                    op: createdInSpan ? 'create' : 'move',
                    state: createdInSpan ? 'landed' : 'moved',
                    createdInSpan,
                    edited: Boolean(prev?.edited),
                    nodeId: nodeId || prev?.nodeId || '',
                    batchId: batchId || prev?.batchId || '',
                    touches: prevTouches + touches,
                });
            }
            continue;
        }

        if (!filePath) continue;
        const key = compositeKey(projectId, filePath);
        const prev = map.get(key);

        if (op === 'create') {
            map.set(key, {
                projectId,
                path: filePath,
                op: 'create',
                state: 'landed',
                createdInSpan: true,
                edited: false,
                nodeId: nodeId || prev?.nodeId || '',
                batchId: batchId || prev?.batchId || '',
                touches: (prev?.touches || 0) + touches,
            });
        } else if (op === 'delete') {
            if (prev && prev.createdInSpan) {
                map.delete(key);
            } else {
                map.set(key, {
                    projectId,
                    path: filePath,
                    op: 'delete',
                    state: 'deleted',
                    createdInSpan: false,
                    edited: false,
                    nodeId: nodeId || prev?.nodeId || '',
                    batchId: batchId || prev?.batchId || '',
                    touches: (prev?.touches || 0) + touches,
                });
            }
        } else if (op === 'rollback') {
            map.set(key, {
                projectId,
                path: filePath,
                op: 'rollback',
                state: 'rolled_back',
                createdInSpan: Boolean(prev?.createdInSpan),
                edited: Boolean(prev?.edited),
                nodeId: nodeId || prev?.nodeId || '',
                batchId: batchId || prev?.batchId || '',
                touches: (prev?.touches || 0) + touches,
            });
        } else if (op === 'copy') {
            map.set(key, {
                projectId,
                path: filePath,
                fromPath: fromPath || prev?.fromPath || '',
                op: 'copy',
                state: 'landed',
                createdInSpan: prev ? prev.createdInSpan : true,
                edited: true,
                nodeId: nodeId || prev?.nodeId || '',
                batchId: batchId || prev?.batchId || '',
                touches: (prev?.touches || 0) + touches,
            });
        } else {
            map.set(key, {
                projectId,
                path: filePath,
                fromPath: prev?.fromPath || '',
                originPath: prev?.originPath || '',
                op: prev?.createdInSpan ? 'create' : (prev?.op === 'move' ? 'move' : 'edit'),
                state: prev?.state === 'moved' ? 'moved' : 'landed',
                createdInSpan: Boolean(prev?.createdInSpan),
                edited: true,
                nodeId: nodeId || prev?.nodeId || '',
                batchId: batchId || prev?.batchId || '',
                touches: (prev?.touches || 0) + touches,
            });
        }
    }

    return [...map.values()]
        .map(item => ({
            projectId: item.projectId,
            path: item.path,
            ...(item.fromPath ? { fromPath: item.fromPath } : {}),
            op: item.op,
            state: item.state,
            ...(item.createdInSpan ? { createdInSpan: true } : {}),
            ...(item.nodeId ? { nodeId: item.nodeId } : {}),
            ...(item.batchId ? { batchId: item.batchId } : {}),
            touches: item.touches,
        }))
        .sort((a, b) => a.projectId.localeCompare(b.projectId) || a.path.localeCompare(b.path));
}

function fieldOf(args, ...keys) {
    if (!args || typeof args !== 'object') return '';
    for (const k of keys) {
        if (args[k] !== undefined && args[k] !== null && String(args[k]).trim() !== '') {
            return String(args[k]).trim();
        }
    }
    return '';
}

function extractNodeBatch(text = '') {
    const str = unwrapVcpReceiptBlock(text).body;
    const nodeMatch = /\bnode=(n\d+)\b/i.exec(str)
        || /节点\s*`?(n\d+)`?/i.exec(str)
        || /^###\s*`?(n\d+)`?\s*·/m.exec(str);
    const batchMatch = /\bbatch=(b\d+)\b/i.exec(str)
        || /批次\s*`?(b\d+)`?/i.exec(str);
    const strippedSignature = str.replace(/^-\s*署名\s*[:：]\s*@[^\r\n]+$/gm, '');
    const projMatch = /(?:^|\n)\s*-\s*工程\s*[:：]\s*`?([a-z0-9_-]{3,20})`?/i.exec(str)
        || /（`([a-z0-9_-]{3,20})`）/.exec(str)
        || /(?:^|[\s·(（])@([a-z0-9_-]{3,16})\b/i.exec(strippedSignature);
    const receiptPathMatch = /^##\s*(?:✅|❌)?\s*(?:已写入|已创建|已删除|已移动|已搬移|已复制|已回退|未写入|未创建|未删除|未移动)\s*·\s*`([^`\r\n]+)`/m.exec(str);
    return {
        nodeId: nodeMatch ? nodeMatch[1] : '',
        batchId: batchMatch ? batchMatch[1] : '',
        projectId: projMatch ? projMatch[1] : '',
        receiptPath: receiptPathMatch ? cleanPath(receiptPathMatch[1]) : '',
    };
}

const EXPLICIT_FAIL_RESULT_RE = /(?:未完成|未写入|未创建|未删除|未移动|failed-before-commit|file commit conflict|拒绝访问|❌|✖|✗|✘|\bKilled\b|\bSIGTERM\b|\bSIGKILL\b|\bSegmentation fault\b|\bAssertionError\b|\bTraceback\b|\bENOENT\b|\bEPERM\b|\bEACCES\b|\[exit code:\s*[1-9]\d*\]|\bexited\s*\(exit\s+[1-9]\d*\))/i;
const STRUCTURED_FAIL_TEXT_RE = /(?:"(?:status|state)"\s*:\s*"(?:error|failed|fail|rejected|aborted|timeout)"|"(?:ok|success)"\s*:\s*false\b|^\s*(?:error|failed|fail)\s*[:!-])/im;
const EXPLICIT_SUCCESS_RESULT_RE = /(?:✅|✔|已写入|已创建|已删除|已移动|已搬移|已回退|已复制|已提交|\bok\b|\bsuccess\b|\bcommitted\b|\bcreated\b|\bedited\b|\bupdated\b|\bmoved\b|\bdeleted\b|\bremoved\b|\bsaved\b|\bwritten\b|\bsubmitted\b|\brolled\s*back\b|\bnode=n\d+\b|\bbatch=b\d+\b|节点\s*`?n\d+`?|批次\s*`?b\d+`?|→done\b|##\s*Todo\b|\[exit code:\s*0\]|\bexited\s*\(exit\s+0\)|ℹ\s*fail\s+0\b|\b0\s+fail(?:ed|ures?)?\b|"(?:status|state)"\s*:\s*"(?:ok|success|committed|completed|passed)"|"(?:ok|success)"\s*:\s*true\b|\bpass(?:ed)?\b)/i;
const EXPLICIT_FORGE_SUCCESS_HEADING_RE = /^##\s*✅\s*(?:已写入|已创建|已删除|已移动|已搬移|已复制|已回退|Todo\s*已更新|工程已创建|报告已提交)/m;
const EXPLICIT_FORGE_FAIL_HEADING_RE = /(?:^##\s*❌|^\[错误\]\s*执行错误|\b(?:failed-before-commit|file commit conflict)\b|未写入|未创建|未删除|未移动|未完成)/im;

function stripFencedCodeBlocks(text) {
    const str = String(text || '');
    if (!str.includes('```')) return str;
    return str.replace(/```[^\r\n]*\r?\n[\s\S]*?(?:```|$)/g, '\n');
}

function verdictFromReceiptText(rawText, externalWrapperStatus = '') {
    const unwrapped = unwrapVcpReceiptBlock(rawText);
    const effectiveWrapperStatus = String(externalWrapperStatus || unwrapped.wrapperStatus || '').trim().toLowerCase();
    const text = unwrapped.body.trim();
    if (!text) return effectiveWrapperStatus === 'error' ? false : null;
    if (effectiveWrapperStatus === 'error') return false;
    if (isExplicitGreenTestRunnerOutput(text)) return true;

    const prose = stripFencedCodeBlocks(text).trim();
    const scanText = prose || text;
    if (EXPLICIT_FORGE_SUCCESS_HEADING_RE.test(scanText) && !EXPLICIT_FORGE_FAIL_HEADING_RE.test(scanText)) {
        return true;
    }
    if (STRUCTURED_FAIL_TEXT_RE.test(scanText) || EXPLICIT_FAIL_RESULT_RE.test(scanText) || Boolean(findFirstFailureLine(scanText))) {
        return false;
    }
    if (EXPLICIT_SUCCESS_RESULT_RE.test(scanText)) return true;
    return null;
}

/**
 * P0-3 Tri-state result verdict:
 *   - true:  explicitly succeeded (structured ok/status or explicit success confirmation without failure lines)
 *   - false: explicitly failed (structured error/non-zero exit or failure banner/signal)
 *   - null:  missing receipt or ambiguous output (NEVER fabricate [已落盘] or ✅ PASS!)
 */
function isResultSuccess(result) {
    if (result === null || result === undefined) return null;
    if (typeof result === 'string') {
        return verdictFromReceiptText(result);
    }
    if (typeof result !== 'object') return null;

    const status = String(result.status || '').trim().toLowerCase();
    const wrapperStatus = String(result.wrapperStatus || '').trim().toLowerCase();
    if (
        result.ok === false
        || result.success === false
        || (Number.isFinite(result.exitCode) && result.exitCode !== 0)
        || status === 'error'
        || status === 'failed'
        || status === 'fail'
        || status === 'rejected'
        || status === 'aborted'
        || status === 'timeout'
        || status === 'cancelled'
        || wrapperStatus === 'error'
    ) {
        return false;
    }

    const rawText = String(result.text ?? result.output ?? result.content ?? '').trim();
    const textVerdict = rawText ? verdictFromReceiptText(rawText, wrapperStatus) : null;
    if (textVerdict === false) return false;
    if (textVerdict === true) return true;

    if (
        result.ok === true
        || result.success === true
        || result.exitCode === 0
        || status === 'ok'
        || status === 'success'
        || status === 'committed'
        || status === 'completed'
        || status === 'passed'
    ) {
        return true;
    }

    return null;
}

function extractPathList(rawValue) {
    if (Array.isArray(rawValue)) {
        return rawValue.map(item => cleanPath(String(item || ''))).filter(Boolean);
    }
    if (typeof rawValue === 'string' && rawValue.trim()) {
        return rawValue.split(/[\r\n,]+/).map(item => cleanPath(item)).filter(Boolean);
    }
    return [];
}

function parseArgsObject(rawArgs) {
    if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
    if (typeof rawArgs === 'string') {
        try {
            const parsed = JSON.parse(rawArgs);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        } catch { /* ignore */ }
    }
    return {};
}

function pairUnitCallsAndResults(unit) {
    const calls = Array.isArray(unit?.toolCalls) ? unit.toolCalls : [];
    const results = Array.isArray(unit?.toolResults) ? unit.toolResults : [];
    const usedResults = new Set();
    const pairs = [];

    for (let i = 0; i < calls.length; i++) {
        const call = calls[i];
        const callId = call?.callId ?? call?.id ?? null;
        const callName = String(call?.toolName || call?.name || '').toLowerCase();
        let matchedIdx = -1;
        if (callId) {
            matchedIdx = results.findIndex((r, idx) => !usedResults.has(idx) && (r.callId ?? r.id) && (r.callId ?? r.id) === callId);
        }
        if (matchedIdx < 0 && results[i] && !usedResults.has(i)) {
            const resName = String(results[i].toolName || results[i].name || '').toLowerCase();
            const sameName = !resName || !callName || resName === callName;
            if (sameName) matchedIdx = i;
        }
        if (matchedIdx < 0 && calls.length === 1 && results.length === 1 && !usedResults.has(0)) {
            matchedIdx = 0;
        }
        if (matchedIdx >= 0) usedResults.add(matchedIdx);
        pairs.push({ call, result: matchedIdx >= 0 ? results[matchedIdx] : null });
    }
    return pairs;
}

function normalizeTestCommand(cmd) {
    return String(cmd || '').trim().replace(/\s+/g, ' ');
}

function extractCompactTestCommand(rawScript) {
    const str = String(rawScript || '').trim();
    if (!str) return '';
    if (!str.includes('\n')) {
        const single = normalizeTestCommand(str);
        return single.length > 180 ? `${single.slice(0, 179)}…` : single;
    }
    const matchingLines = str
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#') && TEST_COMMAND_RE.test(line));
    const joined = normalizeTestCommand(matchingLines.length > 0 ? matchingLines.join(' && ') : str);
    return joined.length > 180 ? `${joined.slice(0, 179)}…` : joined;
}

function extractErrorSummaryLine(cleanBody, fallback) {
    const body = String(cleanBody || '').trim();
    if (!body) return fallback;
    const prose = stripFencedCodeBlocks(body).trim() || body;
    const failLine = findFirstFailureLine(prose);
    if (failLine) return failLine;
    for (const line of prose.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (EXPLICIT_FAIL_RESULT_RE.test(trimmed)) return trimmed;
    }
    return prose.split(/\r?\n/).find(l => l.trim()) || fallback;
}

function retireFileErrors(errors, retiredIssues, projectId, targetPath) {
    const normTarget = cleanPath(targetPath);
    if (!normTarget) return;
    for (const err of errors) {
        if (err.resolved || err.kind !== 'file') continue;
        const samePath = cleanPath(err.path) === normTarget;
        const sameProj = !projectId || !err.projectId || err.projectId === projectId;
        if (samePath && sameProj) {
            err.resolved = true;
            retiredIssues.push(err.text);
        }
    }
}

function hasForgeTodoSignal(units = []) {
    if (!Array.isArray(units) || units.length === 0) return false;
    for (const unit of units) {
        const calls = unit?.toolCalls;
        if (!Array.isArray(calls) || calls.length === 0) continue;
        for (const call of calls) {
            const args = parseArgsObject(call?.args);
            const cmdLower = String(call?.command || args.command || '').trim().toLowerCase();
            if (TODO_COMMANDS.has(cmdLower) || (cmdLower === 'createproject' && Boolean(args.todos))) {
                return true;
            }
        }
    }
    return false;
}

function extractUnitFacts(units = [], options = {}) {
    const needAnchors = options?.needAnchors !== false;
    const list = Array.isArray(units) ? units : [];
    const fileOps = [];
    const todos = [];
    const pendingTodoEntries = [];
    const projectClosedMap = new Map();
    const testsByKey = new Map();
    const errors = [];
    const retiredIssues = [];
    const projectOrder = [];
    const urls = [];
    const hashes = [];

    let hasForgeTodo = false;
    let hasTodoDone = false;
    let lastCloseIdx = -1;
    let lastTodoAfterClose = false;
    let callCursor = 0;
    let estimatedTokens = 0;

    for (const unit of list) {
        if (!unit) continue;
        estimatedTokens += Number(unit.estimatedTokens) || 0;
        if (needAnchors) {
            const textCorpus = String(unit.canonicalText || '');
            for (const m of textCorpus.matchAll(URL_RE)) {
                const cleanedUrl = sanitizeAnchorUrl(m[0]);
                if (cleanedUrl) urls.push(cleanedUrl);
            }
            for (const m of textCorpus.matchAll(HASH_RE)) {
                if (m[0].length >= 7 && m[0].length <= 40) hashes.push(m[0]);
            }
        }

        const pairs = pairUnitCallsAndResults(unit);
        for (const { call, result } of pairs) {
            callCursor += 1;
            const args = parseArgsObject(call.args);
            const toolName = String(call.toolName || call.name || '').trim();
            const cmdRaw = String(call.command || args.command || '').trim();
            const cmdLower = cmdRaw.toLowerCase();
            const unwrappedReceipt = unwrapVcpReceiptBlock(String(result?.text || ''));
            const resultText = unwrappedReceipt.body;
            const meta = extractNodeBatch(resultText);
            const projectId = String(call.projectId || args.projectId || meta.projectId || '').trim();
            if (projectId) projectOrder.push(projectId);
            const ok = isResultSuccess(result);

            // P1-9: SubmitReport only closes forge-todo when status is omitted or a terminal completion status.
            if (CLOSE_COMMANDS.has(cmdLower) && ok === true) {
                const closeStatus = fieldOf(args, 'status');
                const isTerminalClose = !closeStatus || TERMINAL_REPORT_STATUS_RE.test(closeStatus);
                if (isTerminalClose) {
                    lastCloseIdx = callCursor;
                    lastTodoAfterClose = false;
                    if (projectId) {
                        projectClosedMap.set(projectId, true);
                        for (let pIdx = pendingTodoEntries.length - 1; pIdx >= 0; pIdx -= 1) {
                            if (pendingTodoEntries[pIdx].projectId === projectId) {
                                pendingTodoEntries.splice(pIdx, 1);
                            }
                        }
                    } else {
                        for (const key of projectClosedMap.keys()) projectClosedMap.set(key, true);
                    }
                }
            }

            if (TODO_COMMANDS.has(cmdLower) || (cmdLower === 'createproject' && Boolean(args.todos))) {
                hasForgeTodo = true;
                if (lastCloseIdx >= 0) lastTodoAfterClose = true;
                if (projectId) projectClosedMap.set(projectId, false);
                const taskAction = String(args.taskAction || args.action || '').trim().toLowerCase();
                const doneField = fieldOf(args, 'done');
                const bodyDoneMatches = [...resultText.matchAll(/(?:^|[\n，,：:\s])#([1-9]\d*)→done\b/gu)].map(m => m[1]);
                const isDoneAction = ok === true && (
                    Boolean(doneField)
                    || bodyDoneMatches.length > 0
                    || taskAction === 'complete'
                    || taskAction === 'advance'
                );
                if (isDoneAction) hasTodoDone = true;
                const doneIds = unique([...(doneField ? doneField.split(/[,，\s]+/) : []), ...bodyDoneMatches]).filter(Boolean);
                for (const m of resultText.matchAll(/^-\s*\[(?:x|X|done|completed)\]\s*#([1-9]\d*)\b/gm)) {
                    if (!doneIds.includes(m[1])) doneIds.push(m[1]);
                }
                if (doneIds.length > 0) {
                    const doneSet = new Set(doneIds);
                    for (let pIdx = pendingTodoEntries.length - 1; pIdx >= 0; pIdx -= 1) {
                        const entry = pendingTodoEntries[pIdx];
                        const sameProj = !projectId || !entry.projectId || entry.projectId === projectId;
                        if (sameProj && entry.seq && doneSet.has(entry.seq)) {
                            pendingTodoEntries.splice(pIdx, 1);
                        }
                    }
                }
                for (const m of resultText.matchAll(/^-\s*\[(?:pending|doing|[ ~])\]\s*(.+)$/gm)) {
                    const line = m[1].trim().slice(0, 120);
                    if (!line) continue;
                    const seqMatch = /^#([1-9]\d*)\b/.exec(line);
                    const seq = seqMatch ? seqMatch[1] : '';
                    if (seq) {
                        const existingIdx = pendingTodoEntries.findIndex(entry => {
                            const sameProj = !projectId || !entry.projectId || entry.projectId === projectId;
                            return sameProj && entry.seq === seq;
                        });
                        if (existingIdx >= 0) pendingTodoEntries.splice(existingIdx, 1);
                    }
                    pendingTodoEntries.push({ projectId, seq, line });
                }
                todos.push({
                    projectId,
                    command: cmdRaw || call.toolName,
                    taskAction,
                    done: doneIds,
                    isDone: isDoneAction,
                    ok,
                });
            }

            const fileOp = normalizeFileOp(cmdLower);
            if (fileOp && ok === true) {
                // P1-9: Support RemoveFile multi-paths, FileOperator destinationPath/targetPath/newPath,
                // and ResolveEdit (whose args only carry ticketId/pick, so target path & projectId live in receipt).
                const destPath = cleanPath(fieldOf(args, 'destinationPath', 'destPath', 'newPath', 'toPath', 'to', 'targetPath', 'path', 'filePath'))
                    || meta.receiptPath;
                const fromPath = cleanPath(fieldOf(args, 'from', 'fromPath', 'sourcePath', 'oldPath'));
                const multiPaths = cmdLower === 'removefile' || cmdLower === 'deletefile'
                    ? extractPathList(args.paths)
                    : [];
                const touchedPaths = [];

                if (cmdLower === 'movecode') {
                    // P2-4: Code-block move is an edit on target (and source), NOT a whole-file move!
                    if (destPath) {
                        fileOps.push({ projectId, op: 'edit', path: destPath, fromPath: '', nodeId: meta.nodeId, batchId: meta.batchId });
                        touchedPaths.push(destPath);
                    }
                    if (fromPath && fromPath !== destPath) {
                        fileOps.push({ projectId, op: 'edit', path: fromPath, fromPath: '', nodeId: meta.nodeId, batchId: meta.batchId });
                        touchedPaths.push(fromPath);
                    }
                    const srcPath = cleanPath(fieldOf(args, 'path', 'filePath'));
                    if (srcPath && srcPath !== destPath && srcPath !== fromPath) {
                        fileOps.push({ projectId, op: 'edit', path: srcPath, fromPath: '', nodeId: meta.nodeId, batchId: meta.batchId });
                        touchedPaths.push(srcPath);
                    }
                } else if (multiPaths.length > 0) {
                    for (const p of multiPaths) {
                        fileOps.push({ projectId, op: fileOp, path: p, fromPath: '', nodeId: meta.nodeId, batchId: meta.batchId });
                        touchedPaths.push(p);
                    }
                    if (destPath && !multiPaths.includes(destPath)) {
                        fileOps.push({ projectId, op: fileOp, path: destPath, fromPath: '', nodeId: meta.nodeId, batchId: meta.batchId });
                        touchedPaths.push(destPath);
                    }
                } else if (fileOp === 'move') {
                    const src = fromPath || cleanPath(fieldOf(args, 'path', 'filePath'));
                    const dst = cleanPath(fieldOf(args, 'destinationPath', 'destPath', 'newPath', 'toPath', 'to', 'targetPath')) || (fromPath ? cleanPath(fieldOf(args, 'path', 'filePath')) : '');
                    if (dst || src) {
                        fileOps.push({
                            projectId,
                            op: 'move',
                            path: dst || src,
                            fromPath: dst && src && dst !== src ? src : fromPath,
                            nodeId: meta.nodeId,
                            batchId: meta.batchId,
                        });
                        if (dst) touchedPaths.push(dst);
                        if (src) touchedPaths.push(src);
                    }
                } else if (destPath || fromPath) {
                    const effectivePath = destPath || fromPath;
                    fileOps.push({
                        projectId,
                        op: fileOp,
                        path: effectivePath,
                        fromPath: '',
                        nodeId: meta.nodeId,
                        batchId: meta.batchId,
                    });
                    touchedPaths.push(effectivePath);
                }

                for (const p of touchedPaths) {
                    retireFileErrors(errors, retiredIssues, projectId, p);
                }
            } else if (fileOp && ok === false) {
                const targetPath = cleanPath(fieldOf(args, 'path', 'destinationPath', 'targetPath', 'filePath')) || meta.receiptPath;
                const targetLabel = targetPath || projectId;
                const errLine = extractErrorSummaryLine(resultText, `${cmdRaw} failed`);
                errors.push({
                    kind: 'file',
                    projectId,
                    path: targetPath,
                    key: `${projectId}|${cmdLower}|${targetLabel}`,
                    text: `${cmdRaw}(${targetLabel}): ${errLine.slice(0, 180)}`,
                    resolved: false,
                });
            }

            const isForgeBash = cmdLower === 'bash' || cmdLower === 'runbash' || cmdLower === 'exec';
            const rawShellScript = isForgeBash
                ? fieldOf(args, 'script', 'cmd', 'code')
                : fieldOf(args, 'command', 'cmd', 'script');
            const looksShell = /bash|pwsh|shell|exec|terminal/i.test(toolName)
                || isForgeBash
                || TEST_COMMAND_RE.test(rawShellScript);
            if (looksShell && TEST_COMMAND_RE.test(rawShellScript)) {
                const testKey = extractCompactTestCommand(rawShellScript);
                const explicitGreen = isExplicitGreenTestRunnerOutput(resultText);
                const failLine = explicitGreen ? '' : findFirstFailureLine(resultText);
                const failed = !explicitGreen && (ok === false || Boolean(failLine));
                const passed = explicitGreen || (!failed && (ok === true || PASS_TEXT_RE.test(resultText)));
                const prevTest = testsByKey.get(testKey);
                if (passed) {
                    if (prevTest && prevTest.status === 'failed') {
                        retiredIssues.push(`测试失败已核销: ${testKey}`);
                    }
                    testsByKey.set(testKey, { command: testKey, status: 'passed' });
                    for (const err of errors) {
                        if (err.key === `test|${testKey}`) {
                            err.resolved = true;
                            retiredIssues.push(err.text);
                        }
                    }
                } else if (failed) {
                    const reasonLine = failLine || resultText.slice(0, 160).trim() || 'command failed';
                    testsByKey.set(testKey, { command: testKey, status: 'failed', reason: reasonLine });
                    errors.push({
                        kind: 'test',
                        key: `test|${testKey}`,
                        text: `测试失败 (${testKey}): ${reasonLine.slice(0, 180)}`,
                        resolved: false,
                    });
                }
            }
        }
    }

    const items = reduceFileFacts(fileOps);
    const openProjectsInOrder = [...projectOrder].reverse().filter(pid => pid && projectClosedMap.get(pid) !== true);
    const hasAnyTrackedClose = projectClosedMap.size > 0
        ? [...projectClosedMap.values()].every(Boolean)
        : (lastCloseIdx >= 0 && !lastTodoAfterClose);
    const projectClosed = openProjectsInOrder.length > 0 ? false : hasAnyTrackedClose;
    const rawActiveProject = openProjectsInOrder[0] || ([...projectOrder].reverse().find(Boolean) || '');
    const activeProjectId = projectClosed ? '' : rawActiveProject;
    const hasMultiProjectContext = new Set([...projectOrder, ...pendingTodoEntries.map(e => e.projectId)].filter(Boolean)).size > 1;
    const pendingTodos = pendingTodoEntries.map(e => (
        hasMultiProjectContext && e.projectId ? `[@${e.projectId}] ${e.line}` : e.line
    ));
    const openIssues = unique(errors.filter(e => !e.resolved).map(e => e.text));

    return {
        items,
        fileOps,
        todos,
        pendingTodos: unique(pendingTodos).slice(-5),
        tests: [...testsByKey.values()],
        errors,
        openIssues,
        retiredIssues: unique(retiredIssues),
        urls: unique(urls).slice(0, 40),
        hashes: unique(hashes).slice(0, 40),
        activeProjectId,
        projectClosed,
        hasForgeTodo,
        hasTodoDone,
        estimatedTokens,
    };
}

function trimSidecar(value, maxChars = 300) {
    if (typeof value !== 'string') return '';
    const text = value.trim().replace(/\r\n/g, '\n');
    const chars = Array.from(text);
    if (chars.length <= maxChars) return text;
    return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`;
}

function buildSidecarObj(options = {}, defaultMaxChars = 300) {
    const maxChars = Number.isFinite(options.sidecarMaxChars) && options.sidecarMaxChars > 0
        ? Math.floor(options.sidecarMaxChars)
        : defaultMaxChars;
    const text = trimSidecar(options.sidecar ?? options.sidecarText ?? '', maxChars);
    if (text) return { text, degraded: false, reason: '' };
    if (options.degraded === true || options.sidecarFailed === true || options.sidecarError) {
        return { text: '', degraded: true, reason: String(options.reason || options.sidecarError || 'sidecar-unavailable') };
    }
    return { text: '', degraded: false, reason: '' };
}

function buildT1Stage(factsOrUnits, options = {}) {
    const facts = Array.isArray(factsOrUnits)
        ? extractUnitFacts(factsOrUnits)
        : (factsOrUnits && typeof factsOrUnits === 'object' ? factsOrUnits : extractUnitFacts([]));
    const items = reduceFileFacts(facts.items || facts.fileOps || []);
    const sidecar = buildSidecarObj(options, 300);
    const beforeTokens = Number.isFinite(options.beforeTokens) ? options.beforeTokens : (facts.estimatedTokens || 0);
    const afterTokens = Number.isFinite(options.afterTokens) ? options.afterTokens : 0;

    return {
        version: 2,
        level: 1,
        mode: options.mode || (facts.hasForgeTodo && !facts.projectClosed ? 'forge-todo' : 'general-llm'),
        activeProjectId: options.activeProjectId ?? facts.activeProjectId ?? '',
        projectClosed: Boolean(options.projectClosed ?? facts.projectClosed),
        facts: {
            items,
            todos: Array.isArray(facts.todos) ? facts.todos : [],
            pendingTodos: unique(facts.pendingTodos || []).slice(-5),
            tests: Array.isArray(facts.tests) ? facts.tests : [],
            urls: unique(facts.urls || []),
            hashes: unique(facts.hashes || []),
        },
        openIssues: unique(facts.openIssues || []),
        supersededOpenIssues: unique([
            ...(facts.retiredIssues || []),
            ...(options.supersededOpenIssues || []),
        ]),
        sidecar,
        sourceStats: {
            beforeTokens,
            afterTokens,
            savedTokens: Math.max(0, beforeTokens - afterTokens),
            unitCount: Number.isFinite(options.unitCount) ? options.unitCount : 0,
        },
    };
}

function isIssueRetired(issue, retiredSet) {
    const clean = String(issue || '').trim().toLowerCase();
    if (!clean) return true;
    for (const r of retiredSet) {
        if (!r) continue;
        if (clean === r || clean.includes(r) || r.includes(clean)) return true;
    }
    return false;
}

function mergeStages(childStages = [], options = {}) {
    const list = (Array.isArray(childStages) ? childStages : []).filter(s => s && typeof s === 'object');
    const maxLevel = list.reduce((m, s) => Math.max(m, Number(s.level) || 1), 1);
    const nextLevel = Number.isFinite(options.level) ? options.level : (maxLevel + 1);

    const allItems = [];
    const allTodos = [];
    const allPendingTodos = [];
    const testsByCmd = new Map();
    const allUrls = [];
    const allHashes = [];
    const rawIssues = [];
    const retiredList = [...(options.supersededOpenIssues || [])];
    let activeProjectId = '';
    let projectClosed = false;
    let totalBefore = 0;
    let totalUnits = 0;

    for (const st of list) {
        if (st.activeProjectId) {
            activeProjectId = st.activeProjectId;
            projectClosed = false;
        }
        if (st.projectClosed === true && !st.activeProjectId) {
            projectClosed = true;
            activeProjectId = '';
        }
        const f = st.facts || {};
        if (Array.isArray(f.items)) {
            for (const item of f.items) {
                allItems.push(item);
                if (item && item.path && item.state && item.state !== 'rolled_back') {
                    retiredList.push(`(${cleanPath(item.path)}):`);
                }
            }
        }
        if (Array.isArray(f.todos)) allTodos.push(...f.todos);
        if (Array.isArray(f.pendingTodos)) allPendingTodos.push(...f.pendingTodos);
        if (Array.isArray(f.tests)) {
            for (const t of f.tests) {
                if (!t || !t.command) continue;
                const prev = testsByCmd.get(t.command);
                if (t.status === 'passed' && prev && prev.status === 'failed') {
                    retiredList.push(t.command);
                }
                testsByCmd.set(t.command, t);
            }
        }
        if (Array.isArray(f.urls)) allUrls.push(...f.urls);
        if (Array.isArray(f.hashes)) allHashes.push(...f.hashes);
        if (Array.isArray(st.openIssues)) rawIssues.push(...st.openIssues);
        if (Array.isArray(st.supersededOpenIssues)) retiredList.push(...st.supersededOpenIssues);
        totalBefore += Number(st.sourceStats?.beforeTokens) || 0;
        totalUnits += Number(st.sourceStats?.unitCount) || 0;
    }

    const mergedItems = reduceFileFacts(allItems);
    const retiredSet = new Set(unique(retiredList).map(s => s.toLowerCase()));
    const openIssues = unique(rawIssues.filter(issue => !isIssueRetired(issue, retiredSet)));
    const sidecar = buildSidecarObj(options, 1200);
    const beforeTokens = Number.isFinite(options.beforeTokens) ? options.beforeTokens : totalBefore;
    const afterTokens = Number.isFinite(options.afterTokens) ? options.afterTokens : 0;

    return {
        version: 2,
        level: nextLevel,
        mode: options.mode || 'forge-todo',
        activeProjectId: projectClosed ? '' : activeProjectId,
        projectClosed,
        facts: {
            items: mergedItems,
            todos: allTodos,
            pendingTodos: unique(allPendingTodos).slice(-5),
            tests: [...testsByCmd.values()],
            urls: unique(allUrls).slice(0, 60),
            hashes: unique(allHashes).slice(0, 60),
        },
        openIssues,
        supersededOpenIssues: unique(retiredList),
        sidecar,
        sourceStats: {
            beforeTokens,
            afterTokens,
            savedTokens: Math.max(0, beforeTokens - afterTokens),
            unitCount: Number.isFinite(options.unitCount) ? options.unitCount : totalUnits,
        },
    };
}

function attachSidecarNote(stage, options = {}) {
    if (!stage || typeof stage !== 'object') return stage;
    const defaultMax = (Number(stage.level) || 1) >= 2 ? 1200 : 300;
    const sidecar = buildSidecarObj(options, defaultMax);
    const next = {
        ...stage,
        sidecar,
    };
    if (Number.isFinite(options.afterTokens)) {
        const before = Number(stage.sourceStats?.beforeTokens) || 0;
        next.sourceStats = {
            ...(stage.sourceStats || {}),
            beforeTokens: before,
            afterTokens: options.afterTokens,
            savedTokens: Math.max(0, before - options.afterTokens),
        };
    }
    return next;
}

function renderStageMarkdown(stage) {
    if (!stage || typeof stage !== 'object') return '';
    const level = Number(stage.level) || 1;
    const proj = stage.activeProjectId ? ` · @${stage.activeProjectId}` : (stage.projectClosed ? ' · 已结案' : '');
    const lines = [
        `## Forge 工程压缩账本 · L${level}${proj}`,
        '以下为后端确定性账本；`已落盘` 为历史回执终态，施工前仍需按需校验磁盘现状。',
    ];

    const items = Array.isArray(stage.facts?.items) ? stage.facts.items : [];
    if (items.length) {
        lines.push('### 净文件状态');
        for (const item of items) {
            const tag = item.state === 'deleted'
                ? '已删除'
                : (item.state === 'moved' ? `已迁移自 \`${item.fromPath}\`` : (item.state === 'rolled_back' ? '已回滚' : '已落盘·勿重探'));
            const coords = [
                item.op,
                item.projectId ? `@${item.projectId}` : '',
                item.nodeId ? `node=${item.nodeId}` : '',
                item.batchId ? `batch=${item.batchId}` : '',
            ].filter(Boolean).join(' · ');
            lines.push(`- [${tag}] \`${item.path}\` (${coords})`);
        }
    }

    const tests = Array.isArray(stage.facts?.tests) ? stage.facts.tests : [];
    if (tests.length) {
        lines.push('### 测试核销状态');
        for (const t of tests) {
            const mark = t.status === 'passed' ? '✅ PASS' : '❌ FAIL';
            lines.push(`- ${mark} \`${t.command}\`${t.reason ? ` — ${t.reason}` : ''}`);
        }
    }

    const openIssues = Array.isArray(stage.openIssues) ? stage.openIssues : [];
    if (openIssues.length) {
        lines.push('### 仍未决事项');
        for (const issue of openIssues) lines.push(`- ${issue}`);
    }

    // P2-6: Compactly preserve key pending todos, URLs, and commit/artifact hashes.
    const pendingTodos = Array.isArray(stage.facts?.pendingTodos) ? stage.facts.pendingTodos.slice(-5) : [];
    const keyUrls = Array.isArray(stage.facts?.urls) ? stage.facts.urls.slice(0, 3) : [];
    const keyHashes = Array.isArray(stage.facts?.hashes)
        ? stage.facts.hashes.filter(h => h.length >= 7 && h.length <= 40).slice(0, 4)
        : [];
    if (pendingTodos.length || keyUrls.length || keyHashes.length) {
        lines.push('### 关键线索锚点');
        if (pendingTodos.length) lines.push(`- 待办：${pendingTodos.join('；')}`);
        if (keyUrls.length) lines.push(`- 链接：${keyUrls.join(' | ')}`);
        if (keyHashes.length) lines.push(`- 哈希：${keyHashes.map(h => `\`${h}\``).join(', ')}`);
    }

    if (stage.sidecar?.text) {
        lines.push(level >= 2 ? '### 阶段综述与取舍' : '### Sidecar 取舍与余险');
        lines.push(stage.sidecar.text);
    }

    return lines.join('\n');
}

function renderSpanCard({
    spanId,
    level = 1,
    mode = 'forge-todo',
    unitCount = 0,
    childSpanIds = [],
    stage = null,
    summaryText = '',
    beforeTokens = 0,
} = {}) {
    const cleanChildren = (Array.isArray(childSpanIds) ? childSpanIds : []).filter(Boolean);
    const header = `[VCP-BCMP:${spanId}|L${level}|mode=${mode}|units=${unitCount}|children=${cleanChildren.join(',')}]`;
    const body = stage ? renderStageMarkdown(stage) : String(summaryText || '').trim();
    const tokenHint = beforeTokens > 0 ? ` · 原约 ${beforeTokens} tokens` : '';
    const recallHint = `> 逃生舱回查：原始完整记录无损保存在后端归档（${unitCount} 单元${tokenHint}），需要核查细节时调用 \`BackendCompactionArchive\`（\`ReadCompacted\` / \`SearchCompacted\`，参数 \`spanId="${spanId}"\`）。`;

    const content = `${[
        '[系统提示:] <context_checkpoint>',
        header,
        body,
        recallHint,
        '</context_checkpoint>',
    ].filter(Boolean).join('\n')}\n`;

    return {
        content,
        message: { role: 'user', content },
    };
}

module.exports = {
    normalizeFileOp,
    isResultSuccess,
    pairUnitCallsAndResults,
    reduceFileFacts,
    hasForgeTodoSignal,
    extractUnitFacts,
    buildT1Stage,
    mergeStages,
    attachSidecarNote,
    renderStageMarkdown,
    renderSpanCard,
};
