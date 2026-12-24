'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const kbSingleton = require('../KnowledgeBaseManager');
const ragSingleton = require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin');

test('verify native display subsets and hydration fallbacks using real Rust storage', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-rag-chain-audit-'));
    const diaryRoot = path.join(root, 'notes');
    fs.mkdirSync(diaryRoot);
    const kb = new kbSingleton.constructor({
        rootPath: diaryRoot, storePath: path.join(root, 'store'),
        dimension: 4, modelSig: 'chain-audit', fullScanOnStartup: false
    });
    // Disable OS watchers and automatic jobs only; storage/query implementations stay real.
    kb._startWatcher = () => {};
    kb._startRagParamsWatcher = () => {};
    kb._startIdleSweep = () => {};
    kb._startEventLoopWatchdog = () => {};
    const rag = new ragSingleton.constructor();
    const query = new Float32Array([1, 0, 0, 0]);
    const broadcasts = [];
    try {
        await kb.initialize();
        clearTimeout(kb.tagMemoEngine._postStartupDerivedRefreshTimer);
        // Warped AGS needs three distinct positive neighbours per covered tag.
        const tagRows = [['alpha','beta','gamma','delta'], ['beta','gamma','delta','epsilon'], ['gamma','delta','epsilon','zeta']];
        const vectors = { alpha:[1,0,0,0], beta:[.8,.6,0,0], gamma:[.8,0,.6,0],
            delta:[.8,0,0,.6], epsilon:[.8,.36,.48,0], zeta:[.8,0,.36,.48] };
        const contents = [
            '[2026-10-18] - Audit\nalpha memory about database migration',
            '[2026-10-17] - Audit\nbeta memory about native queries',
            '[2026-10-16] - Audit\noutside permission sentinel'
        ].map((text, i) => text + '\nTag: ' + tagRows[i].join(', '));
        const names = ['A', 'B', 'Outside'];
        const files = contents.map((content, i) => {
            const relative = `${names[i]}/note.md`;
            fs.mkdirSync(path.join(diaryRoot, names[i]));
            fs.writeFileSync(path.join(diaryRoot, relative), content);
            return {
                path: relative, diaryName: names[i], checksum: `audit-${i}`,
                mtime: 1, size: Buffer.byteLength(content), expectedVersion: 0,
                chunkStart: i, chunkCount: 1, tagStart: i * 4, tagCount: 4
            };
        });
        await kb.commitIngestionBatch({
            operationId: 'chain-seed', batchId: 'chain-seed', dimension: 4,
            files, chunks: contents.map((content, i) => ({
                content, chunkIndex: 0, vectorSlot: i
            })),
            tags: tagRows.flat().map((name, i) => ({
                name, position: i % 4 + 1, vectorSlot: i
            }))
        }, new Float32Array([1,0,0,0, 0.8,0.6,0,0, 0.6,0.5,0.5,0]),
        new Float32Array(tagRows.flat().flatMap(name => vectors[name])));
        assert.equal(await kb.tagMemoEngine.doMatrixRebuild({ reason: 'audit' }), true);
        const native = await kb.executeNativeRiverQuery(
            { text: 'alpha migration', vector: query },
            { diaryNames: ['A', 'B'], topK: 2, fallbackToLegacy: false }
        );
        assert.equal(native.diagnostics.nativeTopologyV3.jointUsed, true);
        assert(native.artifactSig);
        assert(native.results.length > 0);
        assert(native.results.every(row => ['A', 'B'].includes(row.diaryName)));
        assert(native.results.every(row => row.text && row.fullPath));
        const hybrid = await kb.executeNativeRiverQuery(
            { text: 'alpha migration', vector: query },
            {
                diaryNames: ['A', 'B'], topK: 2, fallbackToLegacy: false,
                supplementalQueryVectors: [{ vector: [0,1,0,0], weight: 0.8 }],
                hybridPlan: { fileCandidates: [
                    { path: 'A/note.md', timeScore: 1, source: 'time' },
                    { path: 'B/note.md', bm25Score: 2, normalizedBM25Score: 1, source: 'bm25_body' }
                ], bm25Mode: 'body', bm25Weight: 0.6 }
            }
        );
        assert.equal(hybrid.diagnostics.nativeTopologyV3.hybridPlanUsed, true);
        assert(hybrid.results.some(row => row.source === 'time'));
        assert.equal((await kb.getDiaryDateIndex('A')).length, 1);
        assert.equal((await kb.getChunksByFilePaths(['A/note.md']))[0].vector.length, 4);
        assert.equal((await kb.getTagVectorByName('alpha')).length, 4);

        // 真实原生多索引查询：共享 Sense，但候选、权限及排序独立。
        const pipelineOriginal = kb.tagIndex.runMemoPipeline.bind(kb.tagIndex);
        let pipelineCalls = 0;
        kb.tagIndex.runMemoPipeline = (...args) => {
            pipelineCalls++;
            return pipelineOriginal(...args);
        };
        const memoryBefore = JSON.parse(kb.tagIndex.memoObservationMemoryStats()).entries;
        try {
            await kb.withMemoObservationScope(async () => {
                const results = await Promise.all(['A', 'B'].map(name =>
                    kb.executeNativeRiverQuery(
                        { text: 'shared native audit', vector: query },
                        { diaryNames: [name], topK: 1, fallbackToLegacy: false }
                    )
                ));
                assert.equal(pipelineCalls, 1, 'two scopes must execute one native Sense');
                results.forEach((result, index) => {
                    assert.equal(result.results.length, 1);
                    assert(result.results.every(row => row.diaryName === ['A', 'B'][index]));
                });
                assert.equal(JSON.parse(kb.tagIndex.memoObservationMemoryStats()).entries,
                    memoryBefore + 1, 'one shared native observation remains alive');
            });
            assert.equal(JSON.parse(kb.tagIndex.memoObservationMemoryStats()).entries,
                memoryBefore, 'request end releases the shared native observation');
        } finally {
            kb.tagIndex.runMemoPipeline = pipelineOriginal;
        }

        rag.vectorDBManager = kb;
        rag.queryCacheEnabled = false;
        rag.ragParams = {};
        rag.rerankConfig = { multiplier: 2 };
        rag.pushVcpInfo = data => broadcasts.push(data);
        rag.getSingleEmbeddingCached = async () => query;
        rag.riverThinkingConfig = {
            enabled: true, candidateK: 16, maxTransitionRecords: 8000, minClosure: 0
        };
        rag.metaThinkingManager.metaThinkingChains = {
            chains: { default: { clusters: ['A', 'B'], kSequence: [1, 1] } }
        };
        // Only a proven native subset is already pairwise distinct. Compare against a
        // second, real storage pass, including order, raw vectors and fallbacks.
        assert.equal(native.results.length, 2);
        const hydrate = kb.hydrateChunksByIds;
        let reads = 0;
        kb.hydrateChunksByIds = function(ids) { reads++; return hydrate.call(this,ids); };
        try {
            const req = {dbName:['A','B'], modifiers:'::RiverMemo', queryVector:query,
                userContent:'alpha migration', dynamicK:2, timeRanges:[]};
            const raw = await rag._processRAGPlaceholder({...req,returnRawResults:true});
            assert.equal(raw.length,2); assert.ok(raw.every(r=>r._vector?.length===4));
            assert.ok(reads>0); reads=0;
            const text = await rag._processRAGPlaceholder(req);
            assert.match(text,/alpha memory/); assert.match(text,/beta memory/);
            assert.equal(reads,0,'joint display must not hydrate again');
            for(const batch of [native.results,hybrid.results]) {
                assert.equal(batch.length,2);
                const rows = batch.map(x=>({...x})).reverse();
                const opts={stage:'final-output',semanticThreshold:0.97,maxResults:rows.length};
                const expected = await kb.deduplicateResults(rows,query,opts);
                const visible = xs=>xs.map(({_vector,...r})=>r);
                const run = async (input,proof,overrides={})=>{
                    reads=0;
                    const out=await kb.deduplicateResults(input,query,{...opts,displayBatch:proof,...overrides});
                    return [reads,visible(out)];
                };
                assert.deepEqual(await run(rows,batch),[0,visible(expected)]);
                assert.ok(Object.isFrozen(batch[0]), 'native rows are immutable');
                assert.throws(() => { batch[0].text = 'changed'; }, TypeError);
                const revision = batch.map((x,i) => i === 0 ? {...x, text:'changed'} : x);
                assert.equal((await run(revision,batch))[0],1);
                const jevRows=rows.map((row,i)=>({...row,rerank_score:i ? .8 : .2,jev_choice:'doc_'+i}));
                const jevReference=await kb.deduplicateResults(jevRows,query,opts);
                assert.deepEqual(await run(jevRows,batch),[0,visible(jevReference)]);
                assert.deepEqual(await run([...rows,rows[0]],batch),[0,visible(expected)]);
                assert.equal((await run(rows,batch,{semanticThreshold:0.92}))[0],1);
                assert.equal((await run(rows,batch,{stage:'candidate'}))[0],1);
                assert.equal((await run(rows,batch,{maxResults:1}))[0],1);
                assert.equal((await run(rows,[...batch]))[0],1);
                assert.equal((await run([{...rows[0],text:'different revision'},rows[1]],batch))[0],1);
                assert.equal((await run([{...rows[0],vector:query},rows[1]],batch))[0],1);
                assert.equal((await run([...rows,{chunkId:3,text:'recent'}],batch,{maxResults:3}))[0],1);
            }
        } finally { kb.hydrateChunksByIds=hydrate; }
    } finally {
        rag.shutdown();
        await kb.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
