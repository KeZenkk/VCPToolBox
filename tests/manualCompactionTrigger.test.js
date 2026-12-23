'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createBackendCompactionEngine } = require('../modules/backendCompaction/index.js');
const { closeArchiveStoresUnder } = require('../modules/backendCompaction/archiveStore.js');

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-manual-force-'));
}

function makeConversation(turns = 6, bodyLen = 1400) {
    const msgs = [
        { role: 'system', content: 'You are a helpful coding assistant. Current time: 2026-12-24 00:00:00' },
    ];
    for (let i = 1; i <= turns; i += 1) {
        msgs.push({ role: 'user', content: `Turn ${i} question about module_${i}.js: ` + `alpha_${i} `.repeat(Math.ceil(bodyLen / 10)) });
        msgs.push({ role: 'assistant', content: `Turn ${i} detailed answer for module_${i}.js: ` + `beta_${i} `.repeat(Math.ceil(bodyLen / 10)) });
    }
    return msgs;
}

function makeFakeFetch(summaryText, { onCall = null, delayMs = 0 } = {}) {
    let calls = 0;
    const fetchImpl = async () => {
        calls += 1;
        if (onCall) onCall(calls);
        if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
        return {
            ok: true,
            status: 200,
            async text() {
                return JSON.stringify({
                    choices: [{ message: { content: summaryText } }],
                    usage: { prompt_tokens: 1200, completion_tokens: 180 },
                });
            },
            async json() {
                return {
                    choices: [{ message: { content: summaryText } }],
                    usage: { prompt_tokens: 1200, completion_tokens: 180 },
                };
            },
        };
    };
    fetchImpl.getCalls = () => calls;
    return fetchImpl;
}

test('low-watermark force:true compacts once, stays idempotent, and Pass 1 replays 0ms on next turn with changed system prompt', async () => {
    const tmp = makeTempDir();
    try {
        const archiveDir = path.join(tmp, 'archive');
        const telemetryDir = path.join(tmp, 'telemetry');
        const summary = [
            '### 1. 宏观目标与硬约束',
            '- 讨论 module_1.js 到 module_6.js 的核心改动',
            '### 2. 已确认事实与精确数据',
            '- 所有模块均按约定排查完毕。',
            '### 3. 已访坐标与已排雷死路',
            '- module_1.js .. module_5.js',
            '### 4. 已落盘产物与下一步游标',
            '- 准备进入下一步测试。',
        ].join('\n');
        const fetchImpl = makeFakeFetch(summary);
        const engine = createBackendCompactionEngine({
            repoRoot: tmp,
            configPath: path.join(tmp, 'missing.json'),
            fetchImpl,
            configOverride: {
                enabled: true,
                mode: 'on',
                archiveDir,
                storage: { maxSpans: 200 },
                telemetry: { enabled: false, dir: telemetryDir },
                models: { primary: 'mock-summary-model', sidecar: '', fallback: '' },
                asyncPrefetch: { enabled: true },
            },
        });

        const sessionId = 'topic_manual_force_001';
        const messages = makeConversation(6, 1800);

        // 1) First manual force below watermark (limit 1M, auto 850K)
        const r1 = await engine.compactBeforeUpstream({
            messages,
            limit: 1_000_000,
            sessionId,
            requestId: 'req-manual-1',
            model: 'mock-main-model',
            force: true,
            apiUrl: 'http://127.0.0.1:9/v1/chat/completions',
            apiKey: 'test-key',
        });
        assert.equal(r1.changed, true, 'first force should compact below watermark');
        assert.equal(r1.stats.createdSpans.length, 1);
        assert.equal(r1.stats.createdSpans[0].trigger, 'manual-force');
        assert.equal(fetchImpl.getCalls(), 1);
        assert.ok(r1.stats.savedTokens > 0);
        // Must not leave pendingSettlement behind on manual force
        assert.equal(engine.getRequestContext('req-manual-1')?.pendingSettlement || null, null);

        // 2) Second manual force with identical history must hit Pass 1 0ms (0 new LLM calls)
        const r2 = await engine.compactBeforeUpstream({
            messages,
            limit: 1_000_000,
            sessionId,
            requestId: 'req-manual-2',
            model: 'mock-main-model',
            force: true,
            apiUrl: 'http://127.0.0.1:9/v1/chat/completions',
            apiKey: 'test-key',
        });
        assert.equal(r2.changed, true);
        assert.equal(r2.stats.replayedSpans.length, 1);
        assert.equal(r2.stats.createdSpans.length, 0);
        assert.equal(fetchImpl.getCalls(), 1, 'second click must reuse cached card without calling LLM again');

        // 3) Next real turn with mutated dynamic system prompt + appended user question hits Pass 1 0ms!
        const nextTurnMessages = [
            { role: 'system', content: 'You are a helpful coding assistant. Current time: 2026-12-24 00:18:55 Weather: Fog' },
            ...messages.slice(1),
            { role: 'user', content: '继续聊聊 module_6.js 下一步怎么测？' },
        ];
        const r3 = await engine.compactBeforeUpstream({
            messages: nextTurnMessages,
            limit: 1_000_000,
            sessionId,
            requestId: 'req-real-next-turn',
            model: 'mock-main-model',
            force: false,
            apiUrl: 'http://127.0.0.1:9/v1/chat/completions',
            apiKey: 'test-key',
        });
        assert.equal(r3.changed, true, 'next real send must replay card from Pass 1');
        assert.equal(r3.stats.replayedSpans.length, 1);
        assert.equal(r3.stats.createdSpans.length, 0);
        assert.equal(fetchImpl.getCalls(), 1, 'next real turn must consume 0 LLM calls');
        assert.equal(r3.stats.replayedSpans[0].spanId, r1.stats.createdSpans[0].spanId);
    } finally {
        closeArchiveStoresUnder(tmp);
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('concurrent force:true calls on the same session return already-running without duplicate LLM calls', async () => {
    const tmp = makeTempDir();
    try {
        let llmCalls = 0;
        const fetchImpl = makeFakeFetch('### 1. 宏观目标与硬约束\n- 并发去重测试\n### 2. 已确认事实与精确数据\n- 仅执行一次', {
            delayMs: 120,
            onCall: () => { llmCalls += 1; },
        });
        const engine = createBackendCompactionEngine({
            repoRoot: tmp,
            configPath: path.join(tmp, 'missing.json'),
            fetchImpl,
            configOverride: {
                enabled: true,
                mode: 'on',
                archiveDir: path.join(tmp, 'archive'),
                storage: { maxSpans: 200 },
                telemetry: { enabled: false, dir: path.join(tmp, 'telemetry') },
                models: { primary: 'mock-summary-model', sidecar: '', fallback: '' },
            },
        });
        const messages = makeConversation(5, 1600);
        const [a, b] = await Promise.all([
            engine.compactBeforeUpstream({
                messages, limit: 1_000_000, sessionId: 'topic_dup_001', requestId: 'dup-1',
                model: 'm', force: true, apiUrl: 'http://127.0.0.1:9/v1/chat/completions', apiKey: 'k',
            }),
            engine.compactBeforeUpstream({
                messages, limit: 1_000_000, sessionId: 'topic_dup_001', requestId: 'dup-2',
                model: 'm', force: true, apiUrl: 'http://127.0.0.1:9/v1/chat/completions', apiKey: 'k',
            }),
        ]);
        const skipped = [a, b].find(r => r.stats?.reason === 'already-running');
        const succeeded = [a, b].find(r => r.changed === true);
        assert.ok(skipped, 'one concurrent call should return already-running');
        assert.ok(succeeded, 'the other call should complete compaction');
        assert.equal(llmCalls, 1, 'LLM must be called exactly once');
    } finally {
        closeArchiveStoresUnder(tmp);
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('force:true safely skips tiny conversations and respects disabled=true', async () => {
    const tmp = makeTempDir();
    try {
        const fetchImpl = makeFakeFetch('unused');
        const engine = createBackendCompactionEngine({
            repoRoot: tmp,
            configPath: path.join(tmp, 'missing.json'),
            fetchImpl,
            configOverride: {
                enabled: true,
                mode: 'on',
                archiveDir: path.join(tmp, 'archive'),
                storage: { maxSpans: 200 },
                telemetry: { enabled: false, dir: path.join(tmp, 'telemetry') },
                models: { primary: 'mock-summary-model', sidecar: '', fallback: '' },
            },
        });
        const tiny = [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'hello' },
        ];
        const rTiny = await engine.compactBeforeUpstream({
            messages: tiny, limit: 1_000_000, sessionId: 'tiny-1', force: true,
            apiUrl: 'http://127.0.0.1:9/v1/chat/completions', apiKey: 'k',
        });
        assert.equal(rTiny.changed, false);
        assert.equal(fetchImpl.getCalls(), 0);

        const big = makeConversation(5, 1600);
        const rDisabled = await engine.compactBeforeUpstream({
            messages: big, limit: 1_000_000, sessionId: 'disabled-1', force: true, disabled: true,
            apiUrl: 'http://127.0.0.1:9/v1/chat/completions', apiKey: 'k',
        });
        assert.equal(rDisabled.changed, false);
        assert.equal(fetchImpl.getCalls(), 0);
    } finally {
        closeArchiveStoresUnder(tmp);
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
