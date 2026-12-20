#!/usr/bin/env node
/**
 * scripts/bench-context-continuity.mjs
 *
 * VCP 上下文连续性引擎（CCE）P0b 离线基准脚本：
 * - 完全本地运行，零真实上游调用、零用户数据、零付费
 * - 覆盖约 8k / 64k / 200k / 350k Token 等效合成文本 + 1 MiB / 8 MiB 媒体档位
 * - 预热后先跑 off/off 的 A/A 噪声基线，再交错对比 off/observe 与 observe+sample(100%)
 * - 输出 P50 / P95、绝对毫秒、相对增量、扫描字节、丢弃数、堆峰值、RSS 与事件循环延迟
 */

import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createEngine, NOOP_TRACE, computePipelineRevision } = require('../modules/contextContinuity');

const args = process.argv.slice(2);
const quickMode = args.includes('--quick');
const itersArg = args.find((a) => a.startsWith('--iterations='));
const ITERATIONS = itersArg ? Math.max(5, Number(itersArg.split('=')[1]) || 30) : (quickMode ? 10 : 30);
const WARMUP = quickMode ? 2 : 5;

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeMs(values) {
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    n: values.length,
    mean: Number((sum / (values.length || 1)).toFixed(3)),
    p50: Number(percentile(values, 50).toFixed(3)),
    p95: Number(percentile(values, 95).toFixed(3)),
  };
}

function buildTextBody(approxTokens, model = 'bench-model') {
  // 粗略按 1 token ≈ 4 ASCII 字符生成合成消息
  const targetChars = approxTokens * 4;
  const msgCount = Math.max(4, Math.min(40, Math.floor(approxTokens / 4000) || 4));
  const perMsg = Math.floor(targetChars / msgCount);
  const chunk = 'alpha beta gamma delta epsilon zeta eta theta iota kappa 0123456789 ';
  const fill = chunk.repeat(Math.ceil(perMsg / chunk.length)).slice(0, perMsg);
  const messages = [
    { role: 'system', content: 'Synthetic system prompt for offline CCE benchmark.' },
  ];
  for (let i = 0; i < msgCount; i++) {
    messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: fill });
  }
  return { model, stream: true, messages };
}

function buildMediaBody(bytes, model = 'bench-media') {
  const payload = Buffer.alloc(bytes, 65).toString('base64');
  return {
    model,
    stream: true,
    messages: [
      { role: 'system', content: 'Synthetic media benchmark.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect synthetic image payload.' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${payload}` } },
        ],
      },
    ],
  };
}

function runOneCycle(engine, parsedBody, serializedBody, withStageSample = false) {
  const trace = engine.begin({
    model: parsedBody.model,
    route: 'https://bench.invalid',
    agent: 'bench-agent',
    sessionId: 'bench-session',
  });
  if (trace === NOOP_TRACE) {
    // off 模式仅保留基线对照路径
    trace.close();
    return { scannedBytes: 0 };
  }
  if (withStageSample) {
    trace.setPipelineRevision(computePipelineRevision(['VCPTavern', 'MemoryThinkingTray', 'RAGDiaryPlugin']));
    trace.stage('MemoryThinkingTray', 0, 'in', parsedBody.messages);
    trace.stage('MemoryThinkingTray', 0, 'out', parsedBody.messages);
  }
  const ticket = trace.dispatched(
    { hop: 1, phase: 'initial' },
    { model: parsedBody.model, routeScope: 'https://bench.invalid', body: serializedBody, parsed: parsedBody },
  );
  if (ticket) {
    trace.usage(ticket, { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 500 }, completion_tokens: 20 });
    trace.settle(ticket, 'accepted');
  }
  trace.close();
  const ev = engine.drainEvents();
  const d = ev.find((e) => e.event === 'dispatch');
  return { scannedBytes: d?.scannedBytes || 0 };
}

function measureProfile(name, parsedBody, serializedBody) {
  const offEngineA = createEngine({ config: { schemaVersion: 1, mode: 'off' } });
  const offEngineB = createEngine({ config: { schemaVersion: 1, mode: 'off' } });
  const lightObserveEngine = createEngine({
    config: {
      schemaVersion: 1,
      mode: 'observe',
      diagnostics: { sessionSampleRate: 0, blockBytes: 1024, maxScanBytesPerHop: 4 * 1024 * 1024 },
      limits: { maxTracks: 16, maxResidentBytes: 16 * 1024 * 1024, ttlSeconds: 300, maxQueuedEvents: 512 },
    },
  });
  const sampleObserveEngine = createEngine({
    config: {
      schemaVersion: 1,
      mode: 'observe',
      diagnostics: { sessionSampleRate: 1, blockBytes: 1024, maxScanBytesPerHop: 4 * 1024 * 1024 },
      limits: { maxTracks: 16, maxResidentBytes: 16 * 1024 * 1024, ttlSeconds: 300, maxQueuedEvents: 512 },
    },
  });

  // 预热
  for (let i = 0; i < WARMUP; i++) {
    runOneCycle(offEngineA, parsedBody, serializedBody, false);
    runOneCycle(lightObserveEngine, parsedBody, serializedBody, false);
  }

  const aaOffA = [];
  const aaOffB = [];
  const interOff = [];
  const interObs = [];
  const sampledObs = [];
  let maxScannedBytes = 0;
  let peakHeapUsed = 0;
  let peakRss = 0;

  const eld = monitorEventLoopDelay({ resolution: 10 });
  eld.enable();

  // A/A 基线（off vs off）
  for (let i = 0; i < ITERATIONS; i++) {
    const t0 = performance.now();
    runOneCycle(offEngineA, parsedBody, serializedBody, false);
    aaOffA.push(performance.now() - t0);

    const t1 = performance.now();
    runOneCycle(offEngineB, parsedBody, serializedBody, false);
    aaOffB.push(performance.now() - t1);
  }

  // 交错对比（off vs light observe）
  for (let i = 0; i < ITERATIONS; i++) {
    const t0 = performance.now();
    runOneCycle(offEngineA, parsedBody, serializedBody, false);
    interOff.push(performance.now() - t0);

    const t1 = performance.now();
    const res = runOneCycle(lightObserveEngine, parsedBody, serializedBody, false);
    interObs.push(performance.now() - t1);
    if (res.scannedBytes > maxScannedBytes) maxScannedBytes = res.scannedBytes;

    const t2 = performance.now();
    runOneCycle(sampleObserveEngine, parsedBody, serializedBody, true);
    sampledObs.push(performance.now() - t2);

    const mem = process.memoryUsage();
    if (mem.heapUsed > peakHeapUsed) peakHeapUsed = mem.heapUsed;
    if (mem.rss > peakRss) peakRss = mem.rss;
  }

  eld.disable();

  const lightDrops = lightObserveEngine.getDropStats();
  const sampleDrops = sampleObserveEngine.getDropStats();

  return {
    profile: name,
    rawBodyBytes: Buffer.byteLength(serializedBody, 'utf8'),
    iterations: ITERATIONS,
    aaNoise: {
      offA: summarizeMs(aaOffA),
      offB: summarizeMs(aaOffB),
      deltaP95Ms: Number((percentile(aaOffB, 95) - percentile(aaOffA, 95)).toFixed(3)),
    },
    lightObserve: {
      off: summarizeMs(interOff),
      observe: summarizeMs(interObs),
      deltaP50Ms: Number((percentile(interObs, 50) - percentile(interOff, 50)).toFixed(3)),
      deltaP95Ms: Number((percentile(interObs, 95) - percentile(interOff, 95)).toFixed(3)),
      scannedBytes: maxScannedBytes,
      drops: lightDrops.total,
    },
    sampledObserve: {
      observeWithStage: summarizeMs(sampledObs),
      drops: sampleDrops.total,
    },
    memory: {
      peakHeapMB: Number((peakHeapUsed / (1024 * 1024)).toFixed(2)),
      peakRssMB: Number((peakRss / (1024 * 1024)).toFixed(2)),
    },
    eventLoopDelayP95Ms: Number((eld.percentile(95) / 1e6).toFixed(3)),
  };
}

const profiles = quickMode
  ? [
      ['8k_tokens', buildTextBody(8_000)],
      ['64k_tokens', buildTextBody(64_000)],
      ['1MiB_media', buildMediaBody(1024 * 1024)],
    ]
  : [
      ['8k_tokens', buildTextBody(8_000)],
      ['64k_tokens', buildTextBody(64_000)],
      ['200k_tokens', buildTextBody(200_000)],
      ['350k_tokens', buildTextBody(350_000)],
      ['1MiB_media', buildMediaBody(1024 * 1024)],
      ['8MiB_media', buildMediaBody(8 * 1024 * 1024)],
    ];

const results = [];
for (const [name, parsed] of profiles) {
  const serialized = JSON.stringify(parsed);
  results.push(measureProfile(name, parsed, serialized));
}

const output = {
  schemaVersion: 1,
  nodeVersion: process.version,
  quickMode,
  iterations: ITERATIONS,
  warmup: WARMUP,
  note: 'Local offline benchmark only. Measures CCE observe overhead (no network wait, no upstream cost).',
  results,
};

console.log(JSON.stringify(output, null, 2));
