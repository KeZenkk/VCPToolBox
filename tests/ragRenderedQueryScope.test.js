'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const rag = require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin');
function fixture(enabled = true) {
    const h = Object.create(rag), cache = new Map();
    const counts = {keys:0, calls:0};
    Object.assign(h, {queryCacheEnabled:enabled, ragConfig:{}, ragParams:{}, shotgunHistoryEnabled:true,
        rerankConfig:{multiplier:2}, pushVcpInfo:null,
        _generateCacheKey(p) { counts.keys++; return rag._generateCacheKey.call(this,p); },
        cacheManager:{generateKey:p=>JSON.stringify(p), get:(_,k)=>cache.get(k), set:(_,k,v)=>cache.set(k,v)},
        vectorDBManager:{config:{nativeRiverQueryEnabled:true},getDiaryNameVector:async()=>[1,0],
            async executeNativeRiverQuery(q,o) {
                counts.calls++;
                const v = o.supplementalQueryVectors.at(-1)?.vector || q.vector;
                return {results:[{chunkId:1, text:v[0]?'alpha fact':'beta fact', score:.9}]};
            },deduplicateResults:async xs=>xs}
    });
    const opts = {dbName:'A',modifiers:'::RiverMemo',queryVector:[1,0],userContent:'继续啊',aiContent:'收到',dynamicK:1,timeRanges:[]};
    const run = more => h._processRAGPlaceholder({...opts,...more});
    const hybrid = history => h._processSingleSystemMessage('《《A日记本::RiverMemo》》',[1,0],'继续啊','收到','',1,[],new Set(),false,.15,.5,{},history);
    return {h,run,hybrid,counts,cache};
}
const segment = n => ({vector:new Float32Array([n,1-n])});
for (const mode of ['inner','hybrid']) test(`render key: ${mode} same words, distinct histories and real hits`,async()=>{
    const {run,hybrid,counts}=fixture();
    const ask = history => mode==='inner'?run({historySegments:history}):hybrid(history);
    assert.match(await ask([segment(1)]),/alpha fact/);
    assert.match(await ask([segment(0)]),/beta fact/);
    assert.match(await ask([segment(0)]),/beta fact/);
    assert.equal(counts.calls,2);
});
test('render key: disabled cache and raw-only requests avoid generating unused keys',async()=>{
    const {run,hybrid,h,cache,counts}=fixture(false);
    await run({});await hybrid([segment(0)]);
    h.queryCacheEnabled=true;
    assert.ok(Array.isArray(await run({returnRawResults:true})));
    assert.equal(counts.keys,0);assert.equal(cache.size,0);
});
test('render key: changing the main query vector invalidates the same text',async()=>{
    const {run}=fixture();
    assert.match(await run({}),/alpha fact/); assert.match(await run({queryVector:[0,1]}),/beta fact/);
});
test('render key: an unconditional hit cannot bypass the hybrid notebook threshold',async()=>{
    const {run,h,hybrid}=fixture(); h.vectorDBManager.getDiaryNameVector=async()=>[0,1];
    assert.match(await run({}),/alpha fact/);assert.equal(await hybrid([]),'');
});
test('render key: disabled history retains cache reuse',async()=>{
    const {run,h,counts}=fixture();h.shotgunHistoryEnabled=false;
    for(const n of [0,1])assert.match(await run({historySegments:[segment(n)]}),/alpha fact/);
    assert.equal(counts.calls,1);
});

test('render key: only effective ordered tail, including non-zero view offsets',async()=>{
    const {run,h,counts}=fixture();h.ragParams={RAGDiaryPlugin:{shotgunHistorySegmentLimit:2}};
    const view=()=>({vector:new Float32Array([7,0,1,7]).subarray(1,3)});
    await run({historySegments:[segment(1),segment(1),view()]});
    await run({historySegments:[segment(0),segment(1),segment(0)]});
    assert.equal(counts.calls,1);
    assert.match(await run({historySegments:[segment(0),segment(0),segment(1)]}),/alpha fact/);
    assert.equal(counts.calls,2);
});
test('render key: no writes for request-local River observation even when caching enabled',async()=>{
    const {run,counts,cache}=fixture();
    await run({requestCache:{riverThinking:{observations:[]}}});
    assert.equal(counts.keys,0);assert.equal(cache.size,0);
});
test('render key: ::Time changes at configured zone midnight, not server midnight',t=>{
    const {h}=fixture(); const dayjs=require('dayjs');
    const zone=process.env.DEFAULT_TIMEZONE||'Asia/Shanghai';
    const instant=dayjs.tz('2026-12-25 00:00:00',zone).valueOf();
    t.mock.timers.enable({apis:['Date'],now:instant-1});
    const key=()=>JSON.parse(h._generateCacheKey({modifiers:'::Time'})).date;
    assert.equal(key(),'2026-12-24');t.mock.timers.tick(1);
    assert.equal(key(),'2026-12-25');
    assert.equal(JSON.parse(h._generateCacheKey({modifiers:''})).date,'static');
});
