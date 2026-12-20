'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const cce = require('../modules/contextContinuity');
const ChatCompletionHandler = require('../modules/chatCompletionHandler');

function startFakeServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(rawBody); } catch { json = null; }
      handler(req, res, json, rawBody);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('P1-A 1: 代码级默认保持 fail-closed 全关闭，生产配置合法且精准限定本地 NewAPI 3000 + GPT 模型', () => {
  // 1) 代码级最小配置契约仍默认全关闭
  const minCfg = cce.parseConfig({ schemaVersion: 1, mode: 'observe' });
  assert.equal(minCfg.mode, 'observe');
  assert.equal(minCfg.features.providerAffinity, false);
  assert.equal(minCfg.features.templateLayout, false);
  assert.equal(minCfg.features.deterministicOutbound, false);
  assert.deepEqual(minCfg.providerAffinity.channels, []);
  assert.equal(minCfg.providerAffinity.retention, null);
  assert.equal(minCfg.providerAffinity.maxUnsupportedCache, 1024);

  // 2) 生产配置零告警装载，仅放行本地 NewAPI 3000 的 GPT 模型，严守 fail-closed 边界
  const warnings = [];
  const cfgPath = path.join(__dirname, '..', 'config', 'contextContinuity.config.json');
  const cfg = cce.loadConfigFromFile(cfgPath, { warn: (m) => warnings.push(m) });
  assert.deepEqual(warnings, []);
  assert.equal(cfg.mode, 'observe');
  assert.equal(cfg.features.providerAffinity, true);
  assert.equal(cfg.features.templateLayout, true);
  assert.equal(cfg.features.deterministicOutbound, true);
  assert.equal(cfg.features.sessionSurface, true);
  assert.equal(cfg.sessionSurface.ragMode, 'tail_ephemeral');
  assert.equal(cfg.sessionSurface.freezeRagInToolLoop, true);
  assert.equal(cfg.sessionSurface.stripEmptyRagHeaders, true);
  assert.equal(cfg.features.crossTurn, true);
  assert.equal(cfg.features.windowAdvice, false);
  assert.equal(cfg.providerAffinity.retention, null);
  assert.equal(cfg.providerAffinity.maxUnsupportedCache, 1024);
  assert.deepEqual(cfg.providerAffinity.channels, []);
  const sampleChannels = [
    { id: "sample-local-gpt", urlPattern: "http://127.0.0.1:3000/*", modelPattern: "*gpt-*", supportsPromptCacheKey: true, supportsRetention: false },
  ];
  assert.ok(cce.matchChannelCapability(sampleChannels, "http://127.0.0.1:3000/v1/chat/completions", "vendor/gpt-5.5"));
  assert.equal(cce.matchChannelCapability(sampleChannels, "http://127.0.0.1:3000/v1/chat/completions", "claude-opus-4-8"), null);
  assert.equal(cce.matchChannelCapability(sampleChannels, "https://api.example.com/v1/chat/completions", "gpt-5.5"), null);
});

test('P1-A 2: 非法 features / providerAffinity 配置均 fail-closed 回退 off', () => {
  const warnings = [];
  const warn = (m) => warnings.push(m);
  const cases = [
    { schemaVersion: 1, mode: 'observe', features: { providerAffinity: 'yes' } },
    { schemaVersion: 1, mode: 'observe', providerAffinity: 'bad' },
    { schemaVersion: 1, mode: 'observe', providerAffinity: { channels: [{ id: 'x', urlPattern: 'https://a/*', supportsPromptCacheKey: true }] } },
    { schemaVersion: 1, mode: 'observe', providerAffinity: { channels: [{ id: 'x', urlPattern: 'https://a/*', modelPattern: 'm*', supportsPromptCacheKey: 'true' }] } },
    { schemaVersion: 1, mode: 'observe', providerAffinity: { retention: 123 } },
    { schemaVersion: 1, mode: 'observe', providerAffinity: { maxUnsupportedCache: 0 } },
  ];
  for (const raw of cases) {
    const cfg = cce.parseConfig(raw, { warn });
    assert.equal(cfg.mode, 'off');
    assert.equal(cfg.features.providerAffinity, false);
  }
  assert.ok(warnings.length >= cases.length);
});

test('P1-A 3: 环境变量 CCE_DISABLED=1 / CCE_MODE=off 强制关闭观测与亲和开关', () => {
  const prevDisabled = process.env.CCE_DISABLED;
  const prevMode = process.env.CCE_MODE;
  try {
    process.env.CCE_DISABLED = '1';
    const cfg1 = cce.parseConfig({
      schemaVersion: 1,
      mode: 'observe',
      features: { providerAffinity: true, templateLayout: true, deterministicOutbound: true },
    });
    assert.equal(cfg1.mode, 'off');
    assert.equal(cfg1.features.providerAffinity, false);
    assert.equal(cfg1.features.templateLayout, false);
    assert.equal(cfg1.features.deterministicOutbound, false);

    delete process.env.CCE_DISABLED;
    process.env.CCE_MODE = 'off';
    const cfg2 = cce.parseConfig({
      schemaVersion: 1,
      mode: 'observe',
      features: { providerAffinity: true },
    });
    assert.equal(cfg2.mode, 'off');
    assert.equal(cfg2.features.providerAffinity, false);
  } finally {
    if (prevDisabled === undefined) delete process.env.CCE_DISABLED;
    else process.env.CCE_DISABLED = prevDisabled;
    if (prevMode === undefined) delete process.env.CCE_MODE;
    else process.env.CCE_MODE = prevMode;
  }
});

test('P1-A 4: 话题隔离、不可逆脱敏、缺失会话身份拒注与 URL 凭据剥离', () => {
  const controller = new cce.ProviderAffinityController({
    config: {
      channels: [
        { id: 'c1', urlPattern: 'https://api.example.com/v1/*', modelPattern: 'gpt-5*', supportsPromptCacheKey: true },
      ],
    },
  });
  const baseBody = (model = 'gpt-5-mini') => ({
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });

  const urlWithSecrets = 'https://user:pass@api.example.com/v1/chat/completions?api_key=SECRET_QUERY#frag';
  const rA1 = controller.apply(urlWithSecrets, baseBody(), {
    enabled: true,
    identity: { userScope: 'u1', agent: 'Nova', sessionIdentity: 'topic-secret-alpha', branch: 'main' },
  });
  const rA2 = controller.apply('https://api.example.com/v1/chat/completions', baseBody(), {
    enabled: true,
    identity: { userScope: 'u1', agent: 'Nova', sessionIdentity: 'topic-secret-alpha', branch: 'main' },
  });
  const rB = controller.apply('https://api.example.com/v1/chat/completions', baseBody(), {
    enabled: true,
    identity: { userScope: 'u1', agent: 'Nova', sessionIdentity: 'topic-secret-beta', branch: 'main' },
  });
  const rBranch = controller.apply('https://api.example.com/v1/chat/completions', baseBody(), {
    enabled: true,
    identity: { userScope: 'u1', agent: 'Nova', sessionIdentity: 'topic-secret-alpha', branch: 'alt' },
  });
  const rAnon = controller.apply('https://api.example.com/v1/chat/completions', baseBody(), {
    enabled: true,
    identity: { userScope: 'u1', agent: 'Nova', sessionIdentity: '' },
  });

  assert.equal(rA1.applied, true);
  assert.equal(rA2.applied, true);
  assert.equal(rB.applied, true);
  assert.equal(rBranch.applied, true);
  assert.equal(rAnon.applied, false);
  assert.equal(rAnon.reason, 'missing_identity');

  const keyA1 = JSON.parse(rA1.options.body).prompt_cache_key;
  const keyA2 = JSON.parse(rA2.options.body).prompt_cache_key;
  const keyB = JSON.parse(rB.options.body).prompt_cache_key;
  const keyBranch = JSON.parse(rBranch.options.body).prompt_cache_key;

  assert.equal(keyA1, keyA2);
  assert.notEqual(keyA1, keyB);
  assert.notEqual(keyA1, keyBranch);
  assert.ok(keyA1.startsWith('vcp_cc_'));
  assert.ok(keyA1.length <= 64);
  assert.equal(/topic-secret|SECRET_QUERY|user:pass|Nova/.test(keyA1), false);
  assert.equal(JSON.parse(rAnon.options.body).prompt_cache_key, undefined);
  assert.equal(JSON.parse(rA1.options.body).prompt_cache_retention, undefined);
});

test('P1-A 5: 留存默认关闭，仅在显式配置且渠道声明 supportsRetention 时附加', () => {
  const mk = (retention) => new cce.ProviderAffinityController({
    config: {
      retention,
      channels: [
        { id: 'with-ret', urlPattern: 'http://127.0.0.1:9001/*', modelPattern: 'gpt-5*', supportsPromptCacheKey: true, supportsRetention: true },
        { id: 'no-ret', urlPattern: 'http://127.0.0.1:9002/*', modelPattern: 'gpt-5*', supportsPromptCacheKey: true, supportsRetention: false },
      ],
    },
  });
  const opts = { body: JSON.stringify({ model: 'gpt-5', messages: [] }) };
  const ctx = { enabled: true, identity: { sessionIdentity: 's-1' } };

  const dflt = mk(null).apply('http://127.0.0.1:9001/v1/chat/completions', opts, ctx);
  assert.equal(JSON.parse(dflt.options.body).prompt_cache_retention, undefined);

  const on = mk('24h').apply('http://127.0.0.1:9001/v1/chat/completions', opts, ctx);
  assert.equal(JSON.parse(on.options.body).prompt_cache_retention, '24h');
  assert.deepEqual(on.injectedFields, ['prompt_cache_key', 'prompt_cache_retention']);

  const unsupported = mk('24h').apply('http://127.0.0.1:9002/v1/chat/completions', opts, ctx);
  assert.equal(JSON.parse(unsupported.options.body).prompt_cache_retention, undefined);
  assert.deepEqual(unsupported.injectedFields, ['prompt_cache_key']);
});

test('P1-A 6: 真 fetchWithRetry 假上游 — 未知渠道透传、容灾切换模型不泄键、400 单次剥离重试与 invalidateAll 清缓存', async () => {
  const received = [];
  let mode = 'reject_once';
  const srv = await startFakeServer((req, res, json) => {
    received.push(json);
    if (mode === 'reject_once' && json.prompt_cache_key) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unknown parameter: prompt_cache_key' } }));
      return;
    }
    if (mode === 'fallback_503' && json.model === 'gpt-5-pinned') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'overloaded' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'ok',
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 } },
    }));
  });

  try {
    const engine = cce.createEngine({
      config: {
        schemaVersion: 1,
        mode: 'observe',
        features: { providerAffinity: true },
        providerAffinity: {
          channels: [
            { id: 'local-ok', urlPattern: srv.url, modelPattern: 'gpt-5-pinned', supportsPromptCacheKey: true, supportsRetention: true },
          ],
          retention: '24h',
          maxUnsupportedCache: 8,
        },
      },
    });

    // (a) 未知模型透传不注入
    const traceUnknown = engine.begin({ sessionId: 'sess-u', agent: 'Nova', route: srv.url, model: 'unknown-m' });
    const respUnknown = await ChatCompletionHandler.fetchWithRetry(
      srv.url,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'unknown-m', messages: [{ role: 'user', content: 'u' }] }) },
      { retries: 1, delay: 1, continuityTrace: traceUnknown, modelFallbackCandidates: ['unknown-m'] }
    );
    assert.equal(respUnknown.status, 200);
    assert.equal(received[0].prompt_cache_key, undefined);
    assert.equal(received[0].prompt_cache_retention, undefined);

    // (b) 容灾从白名单模型切换到未知模型时，第二跳不泄漏亲和键
    mode = 'fallback_503';
    received.length = 0;
    const traceFb = engine.begin({ sessionId: 'sess-fb', agent: 'Nova', route: srv.url, model: 'gpt-5-pinned' });
    const respFb = await ChatCompletionHandler.fetchWithRetry(
      srv.url,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5-pinned', messages: [{ role: 'user', content: 'fb' }] }) },
      { retries: 2, delay: 1, continuityTrace: traceFb, modelFallbackCandidates: ['gpt-5-pinned', 'other-unknown'] }
    );
    assert.equal(respFb.status, 200);
    assert.equal(received.length, 2);
    assert.ok(received[0].prompt_cache_key?.startsWith('vcp_cc_'));
    assert.equal(received[0].prompt_cache_retention, '24h');
    assert.equal(received[1].model, 'other-unknown');
    assert.equal(received[1].prompt_cache_key, undefined);
    assert.equal(received[1].prompt_cache_retention, undefined);

    // (c) 客户端显式 prompt_cache_key 遭遇 400 拒绝时：不覆盖、不剥离、不重试
    mode = 'reject_once';
    received.length = 0;
    const traceExplicit = engine.begin({ sessionId: 'sess-exp', agent: 'Nova', route: srv.url, model: 'gpt-5-pinned' });
    const respExplicit = await ChatCompletionHandler.fetchWithRetry(
      srv.url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5-pinned', prompt_cache_key: 'client-owned-key', messages: [{ role: 'user', content: 'e' }] }),
      },
      { retries: 1, delay: 1, continuityTrace: traceExplicit, modelFallbackCandidates: ['gpt-5-pinned'] }
    );
    assert.equal(respExplicit.status, 400);
    assert.equal(received.length, 1);
    assert.equal(received[0].prompt_cache_key, 'client-owned-key');

    // (d) CCE 注入遇 400 拒绝（即使 retries=1）：单次剥离重发成功，onDispatch 观测真实请求体，并记住不支持渠道
    received.length = 0;
    const dispatchedBodies = [];
    const traceRej = engine.begin({ sessionId: 'sess-rej', agent: 'Nova', route: srv.url, model: 'gpt-5-pinned' });
    const respRej = await ChatCompletionHandler.fetchWithRetry(
      srv.url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5-pinned', stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'r' }] }),
      },
      {
        retries: 1,
        delay: 1,
        continuityTrace: traceRej,
        modelFallbackCandidates: ['gpt-5-pinned'],
        onDispatch: (_model, body) => dispatchedBodies.push(body),
      }
    );
    assert.equal(respRej.status, 200);
    assert.equal(received.length, 2);
    assert.ok(received[0].prompt_cache_key?.startsWith('vcp_cc_'));
    assert.equal(received[0].prompt_cache_retention, '24h');
    assert.equal(received[1].prompt_cache_key, undefined);
    assert.equal(received[1].prompt_cache_retention, undefined);
    assert.deepEqual(received[1].stream_options, { include_usage: true });
    assert.ok(dispatchedBodies[0].prompt_cache_key?.startsWith('vcp_cc_'));
    assert.equal(dispatchedBodies[1].prompt_cache_key, undefined);
    assert.equal(engine.getAffinityController().getUnsupportedCount(), 1);

    const events = engine.getEvents();
    const rejectedEvt = events.find((e) => e.outcome === 'http_error' && e.reason === 'provider_affinity_rejected');
    assert.ok(rejectedEvt, '首跳 400 必须 settle 为 provider_affinity_rejected');

    // (e) 后续请求直接跳过注入（不浪费 400）
    received.length = 0;
    const traceCached = engine.begin({ sessionId: 'sess-rej2', agent: 'Nova', route: srv.url, model: 'gpt-5-pinned' });
    const respCached = await ChatCompletionHandler.fetchWithRetry(
      srv.url,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5-pinned', messages: [{ role: 'user', content: 'c' }] }) },
      { retries: 1, delay: 1, continuityTrace: traceCached, modelFallbackCandidates: ['gpt-5-pinned'] }
    );
    assert.equal(respCached.status, 200);
    assert.equal(received.length, 1);
    assert.equal(received[0].prompt_cache_key, undefined);

    // (f) 统计计数准确反映命中/显式保留/跳过/400拒绝，invalidateAll 全部清零
    const statsBeforeClear = engine.getAffinityController().getStats();
    assert.equal(statsBeforeClear.applied, 2);
    assert.equal(statsBeforeClear.explicitPreserved, 1);
    assert.equal(statsBeforeClear.rejected, 1);
    assert.equal(statsBeforeClear.skippedUnknown, 2);
    assert.equal(statsBeforeClear.skippedUnsupported, 1);
    assert.equal(statsBeforeClear.unsupportedCount, 1);

    engine.invalidateAll();
    assert.equal(engine.getAffinityController().getUnsupportedCount(), 0);
    assert.equal(engine.getAffinityController().getStats().applied, 0);
    assert.equal(engine.getAffinityController().getStats().rejected, 0);
  } finally {
    await srv.close();
  }
});

test('P1-A 7: /context-continuity/status 输出脱敏 providerAffinity 渠道 ID 与运行计数，不暴露 URL 模式', () => {
  const createContextContinuityRouter = require('../routes/admin/contextContinuity');
  const router = createContextContinuityRouter();
  const statusLayer = router.stack.find((l) => l.route?.path === '/context-continuity/status');
  assert.ok(statusLayer, '应注册 /context-continuity/status 路由');

  let payload = null;
  statusLayer.route.stack[0].handle({}, { json: (data) => { payload = data; } });
  assert.equal(payload.success, true);
  assert.equal(payload.config.providerAffinity.enabled, true);
  assert.deepEqual(payload.config.providerAffinity.channelIds, []);
  assert.equal(payload.config.providerAffinity.retention, null);
  assert.equal(payload.providerAffinity.unsupportedCount, 0);
  assert.equal(typeof payload.providerAffinity.stats.applied, 'number');
  // 脱敏校验：响应体中绝不泄露 urlPattern 原始地址
  assert.equal(JSON.stringify(payload).includes('127.0.0.1:3000'), false);
  assert.equal(JSON.stringify(payload).includes('localhost:3000'), false);
});
