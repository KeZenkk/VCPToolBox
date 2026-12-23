'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { createIntraTurnGuard } = require('../modules/vcpLoop/intraTurnGuard');
const loopPageStore = require('../modules/vcpLoop/loopPageStore');
const { NATIVE_CALL_ID, normalizeNativeVcpCalls } = require('../modules/nativeToolLoop');
const ToolCallParser = require('../modules/vcpLoop/toolCallParser');
const ChatCompletionHandler = require('../modules/chatCompletionHandler');

function makeTempPageDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-loop-pages-test-'));
}

function cleanupDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test('Layer 1: Exact CAS deduplication folds repeated >1KB payloads into 1-line lossless pointer without touching hop 1', () => {
  const pageDir = makeTempPageDir();
  try {
    const guard = createIntraTurnGuard({ enabled: true, pageDir, pageThresholdChars: 28000 });
    const payload = Array.from({ length: 240 }, (_, i) => `Line ${i + 1}: repeated diagnostic payload alpha-beta-gamma`).join('\n');
    assert.ok(payload.length > 10000 && payload.length < 28000);

    const g1 = [{ name: 'PowerShellExecutor', callId: 'c1', parts: [{ type: 'text', text: payload }] }];
    const out1 = guard.guardGroups(g1, { calls: [{ name: 'PowerShellExecutor', [NATIVE_CALL_ID]: 'c1' }], hop: 1 });
    assert.equal(out1[0].parts[0].text, payload);

    const g2 = [{ name: 'PowerShellExecutor', callId: 'c2', parts: [{ type: 'text', text: payload }] }];
    const out2 = guard.guardGroups(g2, { calls: [{ name: 'PowerShellExecutor', [NATIVE_CALL_ID]: 'c2' }], hop: 2 });

    assert.match(out2[0].parts[0].text, /^\[VCP-LOOP-DEDUP\]/);
    assert.ok(out2[0].parts[0].text.includes('#1'));
    assert.ok(out2[0].parts[0].text.length < 320);
    // Original hop 1 payload completely untouched
    assert.equal(out1[0].parts[0].text, payload);
    assert.equal(guard.stats.dedupHits, 1);
  } finally {
    cleanupDir(pageDir);
  }
});

test('Layer 2a & 2b: Strict prefix growth AND rolling xterm scrollback produce lossless [VCP-LOOP-DELTA]', () => {
  const pageDir = makeTempPageDir();
  try {
    const guard = createIntraTurnGuard({ enabled: true, pageDir, pageThresholdChars: 28000 });

    // Strict prefix growth
    const baseLog = Array.from({ length: 120 }, (_, i) => `2026-12-11 02:00:${String(i % 60).padStart(2, '0')} INFO step=${i} building crate`).join('\n');
    const added = '\n2026-12-11 02:02:01 INFO Finished release target in 14.2s\nBUILD_OK_MARKER_991';
    const hop1 = guard.guardGroups([{ name: 'MottyController', callId: 'm1', parts: [{ type: 'text', text: baseLog }] }], { hop: 1 });
    assert.equal(hop1[0].parts[0].text, baseLog);

    const hop2 = guard.guardGroups([{ name: 'MottyController', callId: 'm2', parts: [{ type: 'text', text: baseLog + added }] }], { hop: 2 });
    const deltaText = hop2[0].parts[0].text;
    assert.match(deltaText, /^\[VCP-LOOP-DELTA\]/);
    assert.ok(deltaText.includes('BUILD_OK_MARKER_991'));
    assert.ok(deltaText.length < baseLog.length * 0.15);

    // Rolling scrollback (top 15 ancient lines evicted, 3 new lines appended)
    const scrollLines = Array.from({ length: 200 }, (_, i) => `PS C:\\project> old_cmd_${i}: ${'x'.repeat(40)}`);
    const snap1 = scrollLines.join('\n');
    const snap2 = [...scrollLines.slice(15), 'NEW_ROLLING_LINE_1', 'NEW_ROLLING_LINE_2', 'FINAL_EXIT_0'].join('\n');

    guard.guardGroups([{ name: 'PowerShellExecutor', callId: 'p1', parts: [{ type: 'text', text: snap1 }] }], { hop: 3 });
    const rollOut = guard.guardGroups([{ name: 'PowerShellExecutor', callId: 'p2', parts: [{ type: 'text', text: snap2 }] }], { hop: 4 });
    const rollText = rollOut[0].parts[0].text;
    assert.match(rollText, /^\[VCP-LOOP-DELTA\]/);
    assert.ok(rollText.includes('NEW_ROLLING_LINE_1'));
    assert.ok(rollText.includes('FINAL_EXIT_0'));
    assert.ok(!rollText.includes('old_cmd_40'));
    assert.ok(rollText.length < snap2.length * 0.12);
  } finally {
    cleanupDir(pageDir);
  }
});

test('Layer 3 Anti-Jail Red Team: Code / Log (with 10KB single line) / Minified JSON / Markdown page tables + 100% lossless recovery', () => {
  const pageDir = makeTempPageDir();
  try {
    const guard = createIntraTurnGuard({ enabled: true, pageDir, pageThresholdChars: 28000 });

    // 1) 75KB Code file (1500 lines)
    const codeLines = ["'use strict';", "const fs = require('fs');"];
    for (let i = 3; i <= 1500; i++) {
      if (i === 400) codeLines.push('async function targetAlphaHandler(ctx, opts) {');
      else if (i === 1234) codeLines.push('function needleTargetFn_1234(secretArg) { return secretArg * 42; }');
      else codeLines.push(`  const v_${i} = "padding_code_line_${i}_${'a'.repeat(30)}";`);
    }
    const codeRaw = codeLines.join('\n');
    assert.ok(codeRaw.length > 60000);

    const codeOut = guard.guardGroups([{ name: 'ServerFileOperator', callId: 'f1', parts: [{ type: 'text', text: codeRaw }] }], {
      calls: [{ name: 'ServerFileOperator', args: { command: 'ReadFile', filePath: 'demo.js' }, [NATIVE_CALL_ID]: 'f1' }],
      hop: 1
    })[0].parts[0].text;

    assert.match(codeOut, /^\[VCP-LOOP-PAGE\] id=(page-[a-z0-9]+)/);
    assert.ok(codeOut.includes('type=code'));
    assert.ok(codeOut.includes('L400') && codeOut.includes('targetAlphaHandler'));
    assert.ok(codeOut.length <= 3200, `Code page table exceeded 3200: ${codeOut.length}`);

    const codePageId = codeOut.match(/id=(page-[a-z0-9]+)/)[1];
    // Read lines 1200-1300
    const sliceRes = loopPageStore.queryPage(codePageId, { lines: '1200-1300' }, pageDir);
    assert.ok(sliceRes.found && sliceRes.text.includes('L1234: function needleTargetFn_1234'));
    // Grep
    const grepRes = loopPageStore.queryPage(codePageId, { grep: 'needleTargetFn_1234', context: 1 }, pageDir);
    assert.ok(grepRes.found && grepRes.text.includes('>L1234:'));
    // 100% verbatim full recovery
    const fullCode = loopPageStore.queryPage(codePageId, { full: true }, pageDir);
    assert.strictEqual(fullCode.text, codeRaw);

    // 2) 55KB Log with error at L640 + 10KB single line at tail
    const logLines = [
      '```powershell',
      '[execution=completed; output=complete; errors=1; terminatingError=false; nativeExit=1; durationMs=48210]',
      'Running cargo test --workspace'
    ];
    for (let i = 4; i <= 900; i++) {
      if (i === 640) logLines.push('error[E0308]: mismatched types in crates/cg-core/src/engine.rs:842:17');
      else logLines.push(`   Compiling crate_${i} v0.1.0 (${'z'.repeat(35)})`);
    }
    const giantLine = 'GIANT_SINGLE_LINE_START_' + 'Q'.repeat(10000) + '_GIANT_SINGLE_LINE_END';
    logLines.push(giantLine);
    logLines.push('test result: FAILED. 55 passed; 1 failed');
    const logRaw = logLines.join('\n');

    const logOut = guard.guardGroups([{ name: 'PowerShellExecutor', callId: 'l1', parts: [{ type: 'text', text: logRaw }] }], { hop: 2 })[0].parts[0].text;
    assert.ok(logOut.includes('type=log'));
    assert.ok(logOut.includes('nativeExit=1'));
    assert.ok(logOut.includes('L640 [ERR]'));
    assert.ok(logOut.includes('该行共'), 'Ultra-long line must be clamped with byte notice');
    assert.ok(logOut.length <= 3200, `Log page table exceeded 3200: ${logOut.length}`);
    const logPageId = logOut.match(/id=(page-[a-z0-9]+)/)[1];
    assert.strictEqual(loopPageStore.queryPage(logPageId, { full: true }, pageDir).text, logRaw);

    // 3) 40KB single-line minified JSON (like real DB Item #16 & #2!)
    const bigJsonObj = {
      status: 'ok',
      total: 120,
      content: 'HEADER_NOTE_' + 'A'.repeat(32000) + '_TAIL_NOTE',
      items: Array.from({ length: 120 }, (_, i) => ({ id: i + 1, host: `node-${i}`, ok: i % 10 !== 0 }))
    };
    const jsonRaw = JSON.stringify(bigJsonObj); // 1 single line > 36KB!
    assert.equal(jsonRaw.includes('\n'), false);

    const jsonOut = guard.guardGroups([{ name: 'ServerPowerShellExecutor', callId: 'j1', parts: [{ type: 'text', text: jsonRaw }] }], { hop: 3 })[0].parts[0].text;
    assert.ok(jsonOut.includes('type=json'));
    assert.ok(jsonOut.includes('$.content') && jsonOut.includes('$.items: Array[120]'));
    assert.ok(jsonOut.length <= 3200);
    const jsonPageId = jsonOut.match(/id=(page-[a-z0-9]+)/)[1];

    const jpSlice = loopPageStore.queryPage(jsonPageId, { jsonPath: '$.items[2:5]' }, pageDir);
    assert.ok(jpSlice.text.includes('"host": "node-2"') && jpSlice.text.includes('"host": "node-4"') && !jpSlice.text.includes('"host": "node-5"'));

    const jpStr = loopPageStore.queryPage(jsonPageId, { jsonPath: '$.content', charOffset: 0, maxChars: 20 }, pageDir);
    assert.ok(jpStr.text.includes('HEADER_NOTE_AAAAAAAA'));

    assert.strictEqual(loopPageStore.queryPage(jsonPageId, { full: true }, pageDir).text, jsonRaw);

    // 4) Markdown / DailyNoteSearcher TOC
    const mdRaw = Array.from({ length: 15 }, (_, i) =>
      `* [2026-12-${String(i + 1).padStart(2, '0')}] - DemoAgent\n[01:00] 日记条目 #${i + 1}\n${'内容正文段落'.repeat(360)}\n[路径: file:///DemoAgent/note_${i + 1}.txt]`
    ).join('\n');
    const mdOut = guard.guardGroups([{ name: 'DailyNoteSearcher', callId: 'd1', parts: [{ type: 'text', text: mdRaw }] }], { hop: 4 })[0].parts[0].text;
    assert.ok(mdOut.includes('type=search/dailynote'));
    assert.ok(mdOut.includes('条目/章节目录') && mdOut.includes('2026-12-01') && mdOut.includes('2026-12-15'));
    assert.ok(mdOut.length <= 3200);
  } finally {
    cleanupDir(pageDir);
  }
});

test('Exemptions & Kill-Switch: delivery="full", ToolCallRecordQuery anti-recursion, ProjectForge.Query, explicit ReadFile, and IntraTurnGuard=off', () => {
  const pageDir = makeTempPageDir();
  try {
    const guard = createIntraTurnGuard({ enabled: true, pageDir, pageThresholdChars: 28000 });
    const huge = 'X'.repeat(45000);

    // 1) delivery="full" bypasses paging AND dedup completely
    const full1 = guard.guardGroups([{ name: 'MottyController', callId: 'c1', parts: [{ type: 'text', text: huge }] }], {
      calls: [{ name: 'MottyController', delivery: 'full', [NATIVE_CALL_ID]: 'c1' }],
      hop: 1
    });
    assert.strictEqual(full1[0].parts[0].text, huge);
    const full2 = guard.guardGroups([{ name: 'MottyController', callId: 'c2', parts: [{ type: 'text', text: huge }] }], {
      calls: [{ name: 'MottyController', delivery: 'full', [NATIVE_CALL_ID]: 'c2' }],
      hop: 2
    });
    assert.strictEqual(full2[0].parts[0].text, huge);

    // 2) ToolCallRecordQuery NEVER re-paged
    const tcrOut = guard.guardGroups([{ name: 'ToolCallRecordQuery', callId: 't1', parts: [{ type: 'text', text: huge }] }], { hop: 3 });
    assert.strictEqual(tcrOut[0].parts[0].text, huge);

    // 3) ProjectForge.Query exempt from paging
    const pfOut = guard.guardGroups([{ name: 'ProjectForge', callId: 'q1', parts: [{ type: 'text', text: 'Y'.repeat(32000) }] }], {
      calls: [{ name: 'ProjectForge', args: { command: 'Query', code: 'return 1' }, [NATIVE_CALL_ID]: 'q1' }],
      hop: 4
    });
    assert.equal(pfOut[0].parts[0].text.length, 32000);

    // 4) Explicit ReadFile with startLine/endLine (<=64KB) exempt from paging
    const rfExplicit = guard.guardGroups([{ name: 'ServerFileOperator', callId: 'r1', parts: [{ type: 'text', text: 'Z'.repeat(35000) }] }], {
      calls: [{ name: 'ServerFileOperator', args: { command: 'ReadFile', filePath: 'a.js', startLine: 1, endLine: 400 }, [NATIVE_CALL_ID]: 'r1' }],
      hop: 5
    });
    assert.equal(rfExplicit[0].parts[0].text.length, 35000);

    // 5) Kill-switch disabled passes everything verbatim
    const offGuard = createIntraTurnGuard({ enabled: false, pageDir, pageThresholdChars: 28000 });
    const offOut = offGuard.guardGroups([{ name: 'MottyController', callId: 'o1', parts: [{ type: 'text', text: huge }] }], { hop: 1 });
    assert.strictEqual(offOut[0].parts[0].text, huge);
  } finally {
    cleanupDir(pageDir);
  }
});

test('E2E stdio: ToolCallRecordQuery.js reads spilled page-* across child process boundary without enabling SQLite audit store', () => {
  const pageDir = makeTempPageDir();
  try {
    const raw = JSON.stringify({ ok: true, secret: 'CROSS_PROC_VERBATIM_777', arr: [10, 20, 30, 40] });
    const written = loopPageStore.writePage({ raw, toolName: 'MottyController', contentType: 'json', pageDir });

    const pluginScript = path.resolve(__dirname, '../Plugin/ToolCallRecordQuery/ToolCallRecordQuery.js');
    const runStdio = (payload) => {
      const stdout = execFileSync(process.execPath, [pluginScript], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        env: { ...process.env, VCP_LOOP_PAGE_DIR: pageDir }
      });
      return JSON.parse(stdout.trim());
    };

    const jp = runStdio({ id: written.id, jsonPath: '$.arr[1:3]' });
    assert.equal(jp.status, 'success');
    assert.ok(jp.result.content[0].text.includes('20') && jp.result.content[0].text.includes('30'));

    const full = runStdio({ id: written.id, full: true });
    assert.equal(full.status, 'success');
    assert.strictEqual(full.result.content[0].text, raw);
  } finally {
    cleanupDir(pageDir);
  }
});

test('log+json hybrid (PowerShell wrapper around minified JSON) preserves outer execution header AND supports jsonPath + verbatim full', () => {
  const pageDir = makeTempPageDir();
  try {
    const guard = createIntraTurnGuard({ enabled: true, pageDir, pageThresholdChars: 28000 });
    const innerObj = {
      ok: true,
      summary: 'deployed',
      logs: Array.from({ length: 180 }, (_, i) => ({ seq: i, msg: `deploy_event_${i}_${'k'.repeat(160)}` }))
    };
    const hybrid =
      '```powershell\n' +
      '[execution=completed; output=complete; errors=0; terminatingError=false; nativeExit=0; durationMs=312]\n' +
      JSON.stringify(innerObj) +
      '\n```';
    assert.ok(hybrid.length > 32000);

    const out = guard.guardGroups([{ name: 'PowerShellExecutor', callId: 'h1', parts: [{ type: 'text', text: hybrid }] }], { hop: 1 })[0].parts[0].text;
    assert.ok(out.includes('type=log+json'));
    assert.ok(out.includes('nativeExit=0'), 'Must keep outer PowerShell execution header');
    assert.ok(out.includes('$.logs: Array[180]'), 'Must include inner JSON schema heatmap');
    assert.ok(out.length <= 3200);

    const pid = out.match(/id=(page-[a-z0-9]+)/)[1];
    const jp = loopPageStore.queryPage(pid, { jsonPath: '$.logs[5:7]' }, pageDir);
    assert.ok(jp.text.includes('deploy_event_5_') && jp.text.includes('deploy_event_6_') && !jp.text.includes('deploy_event_7_'));
    assert.strictEqual(loopPageStore.queryPage(pid, { full: true }, pageDir).text, hybrid);
  } finally {
    cleanupDir(pageDir);
  }
});
