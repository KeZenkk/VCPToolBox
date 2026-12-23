'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    resolveToolResultGuardConfig,
    estimateDenseDigitExtraTokens,
    computeEffectiveChars,
    compactLowEntropyPayloads,
    guardToolResultGroups,
    sliceSafeHead,
    sliceSafeTail,
    solveWaterFillingCap,
} = require('../modules/toolResultGuard.js');
const { buildNativeToolMessages } = require('../modules/nativeToolLoop.js');
const { estimateTokens } = require('../modules/backendCompaction/textPhase.js');

function hasLoneSurrogate(str) {
    for (let i = 0; i < str.length; i += 1) {
        const c = str.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
            if (i + 1 >= str.length) return true;
            const low = str.charCodeAt(i + 1);
            if (low < 0xdc00 || low > 0xdfff) return true;
            i += 1;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
            return true;
        }
    }
    return false;
}

function makeTempSpillDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-tool-guard-'));
    t.after(() => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
    return dir;
}

test('real 65.6KB byte-array bomb folds >98%, preserves surrounding diagnostics, and spills full original', (t) => {
    const spillDir = makeTempSpillDir(t);
    const bytes = Array.from({ length: 18500 }, (_, i) => (i * 37 + 81) % 256);
    const prefix = 'Bash: exited (exit 0)\n[stdout]\n{"compatible_hash":';
    const suffix = ',"status":"ok","tail_note":"KEEP_THIS_DIAGNOSTIC"}\n';
    const raw = `${prefix}[${bytes.join(',')}]${suffix}`;
    assert.ok(raw.length > 65000, `expected >65KB fixture, got ${raw.length}`);

    const groups = [{ name: 'ProjectForge', callId: 'call_byte_1', parts: [{ type: 'text', text: raw }] }];
    const res = guardToolResultGroups(groups, { spillDir });

    assert.equal(res.changed, true);
    assert.equal(res.stats.numericArrayFolds, 1);
    assert.equal(res.stats.itemTruncations, 0);
    const guardedText = res.groups[0].parts[0].text;
    assert.ok(guardedText.length < 1000, `expected <1KB after fold, got ${guardedText.length}`);
    assert.match(guardedText, /byte-array 0\.\.255/);
    assert.match(guardedText, /共 18500 项/);
    assert.match(guardedText, /sha256:[0-9a-f]{12}/);
    assert.ok(guardedText.includes('KEEP_THIS_DIAGNOSTIC'), 'surrounding diagnostic tail must survive intact');
    assert.equal(res.stats.spilledFiles.length, 1);
    assert.equal(fs.readFileSync(res.stats.spilledFiles[0], 'utf8'), raw);

    // Idempotency: re-running guard on already-guarded output is a strict no-op.
    const second = guardToolResultGroups(res.groups, { spillDir });
    assert.equal(second.changed, false);
    assert.strictEqual(second.groups, res.groups);
});

test('unclosed bracket and bare comma-number streams also fold cleanly', () => {
    const nums = Array.from({ length: 120 }, (_, i) => (i * 13) % 256).join(',');
    const unclosed = `ible_hash":[${nums}`;
    const bare = `dump=${nums}\nend=1`;

    const r1 = compactLowEntropyPayloads(unclosed);
    assert.equal(r1.changed, true);
    assert.equal(r1.stats.numericArrayFolds, 1);
    assert.ok(r1.text.startsWith('ible_hash":[0,13,26,'));
    assert.ok(!r1.text.endsWith(']'), 'unclosed bracket must not fabricate fake closing bracket');

    const r2 = compactLowEntropyPayloads(bare);
    assert.equal(r2.changed, true);
    assert.equal(r2.stats.numericArrayFolds, 1);
    assert.ok(r2.text.includes('end=1'));
});

test('ordinary code, hashes, UUIDs, and small arrays suffer zero false positives (zero-copy passthrough)', (t) => {
    const spillDir = makeTempSpillDir(t);
    const sha256 = 'a'.repeat(32) + '1234567890abcdef'.repeat(2); // 64 hex chars
    const sha512 = 'deadbeef01234567'.repeat(8); // 128 hex chars
    const normalCode = [
        'const port = 6005; // 2026-12-22 L1433',
        'const ip = "127.0.0.1";',
        `const sha256 = "${sha256}";`,
        `const sha512 = "${sha512}";`,
        'const uuid = "29080ffa-2d65-46db-8e81-ecd42ff465b4";',
        'const coords = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];',
        'function sum(a, b) { return a + b; }',
    ].join('\n');

    assert.equal(estimateDenseDigitExtraTokens(normalCode), 0);
    const groups = [{ name: 'ProjectForge', callId: 'call_clean', parts: [{ type: 'text', text: normalCode }] }];
    const res = guardToolResultGroups(groups, { spillDir });
    assert.equal(res.changed, false);
    assert.strictEqual(res.groups, groups);
    assert.equal(res.stats.spilledFiles.length, 0);
});

test('oversized data-URI base64, bare base64, hex dumps, and repeated log spam fold in O(N) without ReDoS', () => {
    const dataUri = `img="data:image/png;base64,${'AbCd0123+/'.repeat(200)}"`;
    const bareB64 = `blob="${'ZyXw9876AbCd+/'.repeat(220)}"`;
    const hexDump = `raw=${'deadbeef01234567'.repeat(60)}`;
    const spamLines = ['START', ...Array.from({ length: 30 }, () => '[WARN] polling retry timeout'), 'END_MARKER'].join('\n');
    const combined = `${dataUri}\n${bareB64}\n${hexDump}\n${spamLines}`;

    const t0 = Date.now();
    const res = compactLowEntropyPayloads(combined);
    const elapsedMs = Date.now() - t0;

    assert.equal(res.changed, true);
    assert.equal(res.stats.base64Folds, 2);
    assert.equal(res.stats.hexFolds, 1);
    assert.equal(res.stats.repeatLineFolds, 1);
    assert.ok(res.text.includes('START') && res.text.includes('END_MARKER'));
    assert.ok(res.text.length < 1500, `expected compact result, got ${res.text.length}`);
    assert.ok(elapsedMs < 200, `expected fast linear scan, took ${elapsedMs}ms`);
});

test('per-item cap preserves head + tail error stack, UTF-16 surrogate pairs, and spills original', (t) => {
    const spillDir = makeTempSpillDir(t);
    const headAnchor = 'HEADER_LINE_KEEP_ME\n';
    const middle = Array.from({ length: 1800 }, (_, i) => `🐋log_entry_${i}_alpha_beta_gamma_delta_${(i * 17) % 997}\n`).join('');
    const tailAnchor = '\nFATAL_ERROR_STACK: ECONNREFUSED 127.0.0.1:6005\nEXIT_CODE=1';
    const raw = headAnchor + middle + tailAnchor;
    assert.ok(raw.length > 75000);

    const groups = [{ name: 'ProjectForge', callId: 'call_big', parts: [{ type: 'text', text: raw }] }];
    const res = guardToolResultGroups(groups, { maxItemChars: 12000, spillDir });

    assert.equal(res.changed, true);
    assert.equal(res.stats.itemTruncations, 1);
    const out = res.groups[0].parts[0].text;
    assert.ok(computeEffectiveChars(out) <= 12000, `effectiveChars ${computeEffectiveChars(out)} exceeded 12000`);
    assert.equal(hasLoneSurrogate(out), false, 'truncated output must never split UTF-16 surrogate pairs');
    assert.ok(out.includes('HEADER_LINE_KEEP_ME'));
    assert.ok(out.includes('FATAL_ERROR_STACK: ECONNREFUSED'));
    assert.equal(res.stats.spilledFiles.length, 1);
    assert.equal(fs.readFileSync(res.stats.spilledFiles[0], 'utf8'), raw);
});

test('water-filling batch cap leaves small results untouched and avoids double-truncation markers', (t) => {
    const spillDir = makeTempSpillDir(t);
    const makeBig = (tag) => `${tag}_START\n` +
        Array.from({ length: 650 }, (_, i) => `${tag}_line_${i}_payload_abcdefghij_klmnopqr\n`).join('') +
        `${tag}_END_OK`;
    const small1 = 'small_ok_1: 12 lines';
    const small2 = 'small_ok_2: passed 10/10';
    const big1 = makeBig('BIG1'); // ~25K
    const big2 = makeBig('BIG2'); // ~25K
    const big3 = makeBig('BIG3'); // ~25K (total ~75K > batch cap 30K)

    const groups = [
        { name: 't_small1', callId: 'c1', parts: [{ type: 'text', text: small1 }] },
        { name: 't_big1', callId: 'c2', parts: [{ type: 'text', text: big1 }] },
        { name: 't_small2', callId: 'c3', parts: [{ type: 'text', text: small2 }] },
        { name: 't_big2', callId: 'c4', parts: [{ type: 'text', text: big2 }] },
        { name: 't_big3', callId: 'c5', parts: [{ type: 'text', text: big3 }] },
    ];

    const res = guardToolResultGroups(groups, {
        maxItemChars: 28000,
        maxBatchChars: 30000,
        spillDir,
    });

    assert.equal(res.changed, true);
    assert.equal(res.stats.batchTruncations, 3);
    // Small groups untouched by reference!
    assert.strictEqual(res.groups[0], groups[0]);
    assert.strictEqual(res.groups[2], groups[2]);
    assert.equal(res.groups[0].parts[0].text, small1);
    assert.equal(res.groups[2].parts[0].text, small2);
    // Total batch effective weight obeys cap
    assert.ok(res.stats.finalEffectiveChars <= 30000, `batch finalEffectiveChars=${res.stats.finalEffectiveChars}`);
    // Each fat item has head+tail and exactly ONE guard marker (no double wrap)
    for (const [idx, tag] of [[1, 'BIG1'], [3, 'BIG2'], [4, 'BIG3']]) {
        const txt = res.groups[idx].parts[0].text;
        assert.ok(txt.includes(`${tag}_START`) && txt.includes(`${tag}_END_OK`));
        const markerMatches = txt.match(/\[ToolResultGuard 流内体积护栏/g) || [];
        assert.equal(markerMatches.length, 1, `expected single guard marker for ${tag}, got ${markerMatches.length}`);
    }
});

test('dense space-separated numeric matrix triggers effective-weight guard & aligns textPhase countTextTokens', (t) => {
    const spillDir = makeTempSpillDir(t);
    // Space-separated numbers (not comma array) so Layer 1A leaves them alone, testing Layer 2 dense-digit weighting!
    const matrix = Array.from({ length: 6000 }, (_, i) => String((i * 79 + 11) % 256)).join(' ');
    assert.ok(matrix.length > 18000 && matrix.length < 25000);

    const extra = estimateDenseDigitExtraTokens(matrix);
    assert.ok(extra > 8000, `expected >8K extra digit tokens, got ${extra}`);
    const eff = computeEffectiveChars(matrix);
    assert.ok(eff > 42000, `expected effectiveChars >42K, got ${eff}`);

    // textPhase.estimateTokens reflects dense digit bomb while keeping ordinary text exact
    assert.equal(estimateTokens('hello world 2026 L1433'), Math.ceil('hello world 2026 L1433'.length / 3));
    const byteArray65k = '[' + Array.from({ length: 18500 }, (_, i) => (i * 37 + 81) % 256).join(',') + ']';
    const calibrated = estimateTokens(byteArray65k);
    assert.ok(calibrated > 45000 && calibrated < 65000, `expected Gemini-calibrated ~53K tokens, got ${calibrated}`);

    // Guard caps the space-separated numeric matrix below maxItemChars=36000 effective chars
    const groups = [{ name: 'Bash', callId: 'call_mat', parts: [{ type: 'text', text: matrix }] }];
    const res = guardToolResultGroups(groups, { maxItemChars: 36000, spillDir });
    assert.equal(res.changed, true);
    assert.equal(res.stats.itemTruncations, 1);
    assert.ok(computeEffectiveChars(res.groups[0].parts[0].text) <= 36000);
});

test('image_url parts pass through untouched, KV native tool results stay byte-identical, and env toggle disables guard', (t) => {
    const spillDir = makeTempSpillDir(t);
    const imgPart = { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(4000) } };
    const bigText = 'HEAD\n' + 'x'.repeat(20000) + '\nTAIL';
    const calls = [{ id: 'call_mm_1', type: 'function', function: { name: 'vcptools', arguments: '{}' } }];
    const groups = [{ name: 'ChromeBridge', callId: 'call_mm_1', parts: [{ type: 'text', text: bigText }, imgPart] }];

    const guarded = guardToolResultGroups(groups, { maxItemChars: 6000, spillDir });
    assert.equal(guarded.changed, true);
    assert.strictEqual(guarded.groups[0].parts[1], imgPart, 'structured image_url part must remain untouched by reference');

    const nativeMsgs = buildNativeToolMessages(calls, guarded.groups);
    assert.equal(nativeMsgs.length, 1);
    assert.ok(Array.isArray(nativeMsgs[0].content));
    assert.strictEqual(nativeMsgs[0].content[1], imgPart);
    assert.equal(nativeMsgs[0].content[0].text, guarded.groups[0].parts[0].text);

    // Disabled via env => strict no-op
    const cfgOff = resolveToolResultGuardConfig({}, { TOOL_RESULT_GUARD_ENABLED: 'false' });
    assert.equal(cfgOff.enabled, false);
    const passthrough = guardToolResultGroups(groups, {}, { TOOL_RESULT_GUARD_ENABLED: 'false' });
    assert.equal(passthrough.changed, false);
    assert.strictEqual(passthrough.groups, groups);
});

test('unit helpers sliceSafeHead/Tail and solveWaterFillingCap handle edge boundaries', () => {
    const emojiStr = 'a'.repeat(5) + '🐋' + 'b'.repeat(5); // length 12, surrogate at indices 5..6
    assert.equal(hasLoneSurrogate(sliceSafeHead(emojiStr, 6)), false);
    assert.equal(hasLoneSurrogate(sliceSafeTail(emojiStr, 6)), false);
    assert.equal(solveWaterFillingCap([1000, 1000, 20000, 20000], 22000, 500), 10000);
});

test('regression: small valid JSON numeric array is not corrupted', () => {
    const json100 = JSON.stringify({ readings: Array.from({ length: 100 }, (_, i) => i + 1) });
    const res = compactLowEntropyPayloads(json100, { spillEnabled: false });
    assert.equal(res.changed, false);
    assert.deepEqual(JSON.parse(res.text), JSON.parse(json100));
});

test('regression: multiple text parts in one group share maxItemChars cap', () => {
    const mk = (pfx, n) => Array.from({ length: n }, (_, i) => pfx + '-' + String(i).padStart(4, '0') + '-' + 'abcdefghij'.repeat(4)).join('\n');
    const groups = [{ name: 't', parts: [{ type: 'text', text: mk('A', 460) }, { type: 'text', text: mk('B', 460) }] }];
    const res = guardToolResultGroups(groups, { spillEnabled: false });
    const after = res.groups[0].parts.reduce((s, p) => s + (p.text?.length || 0), 0);
    assert.ok(after <= 36000, `expected <= 36000, got ${after}`);
});

test('regression: 64 concurrent receipts respect maxBatchChars hard cap', () => {
    const mk = (pfx, n) => Array.from({ length: n }, (_, i) => pfx + '-' + String(i).padStart(4, '0') + '-' + 'abcdefghij'.repeat(4)).join('\n');
    const groups = Array.from({ length: 64 }, (_, i) => ({ name: 't', parts: [{ type: 'text', text: mk('G' + i, 23) }] }));
    const res = guardToolResultGroups(groups, { spillEnabled: false });
    const after = res.groups.reduce((s, g) => s + g.parts.reduce((ss, p) => ss + (p.text?.length || 0), 0), 0);
    assert.ok(after <= 56000, `expected <= 56000, got ${after}`);
});
