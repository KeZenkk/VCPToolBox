'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const rag = require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin');
const cce = require('../modules/contextContinuity');
const prefix = 'common text '.repeat(10);
const a = prefix + 'fixed';
const b = prefix + 'failed';
const receipt = (body, esc = '') => ({role:'assistant', content:`<<<[TOOL_REQUEST]>>>tool_name:「始」DailyNote「末」, command:「始」create「末」, Content:「始${esc}」${body}「末${esc}」<<<[END_TOOL_REQUEST]>>>`});
const index = (...texts) => rag._extractContextDiaryPrefixes(texts.map(t=>receipt(t)));
const keep = (seen,...texts) => rag._filterContextDuplicates(texts.map(text=>({text})),seen).map(x=>x.text);
test('same beginning, opposite conclusion, partial chunk and later update are not copies',()=>{
    assert.deepEqual(keep(index(a),a,b,prefix,a+' then failed'),[b,prefix,a+' then failed']);
    assert.deepEqual(keep(index('short original'), 'short original plus'), ['short original plus']);
    assert.deepEqual(keep(index(a,b),a,b,prefix+'third'),[prefix+'third']);
    assert.equal(index(a,b).size,1,'same prefix retains the same K compensation');
});
test('exact body handles date, writer time and CRLF, not partial or embedded clock changes',()=>{
    const body='[10:30] first sentence\nsecond sentence';
    const seen=rag._extractContextDiaryPrefixes([receipt(body,'ESCAPE')]);
    const changed=body.replace('10:30','10:31');
    assert.deepEqual(keep(seen,'[2026-12-24] - Tester\r\n'+body.replace('\n','\r\n'),changed),[changed]);
    assert.deepEqual(keep(index(a),'[2026-12-24] - Tester\n[02:35]\n'+a),[]);
    assert.deepEqual(keep(index(a),a+'\nTag: new'),[a+'\nTag: new']);
    assert.deepEqual(keep(index('hi'),'hi'),['hi']);
    assert.deepEqual(keep(new Set([a.slice(0,80).trim()]),a),[a]);
});
test('query cache separates write contexts even when the prefix matches',()=>{
    const h=Object.create(rag);h.cacheManager={generateKey:o=>JSON.stringify(o)};
    const key=(...texts)=>h._generateCacheKey({userContent:'same query',contextDiaryPrefixes:index(...texts)});
    assert.notEqual(key(a),key(b));assert.notEqual(key(a),key());assert.equal(key(a,b),key(b,a));assert.equal(key(a),key(a,a));
});
test('tail_ephemeral: A+A+B -> A+B; A can return next turn without stale B',()=>{
    const engine=cce.createEngine({config:{schemaVersion:1,mode:'observe',features:{sessionSurface:true,producerAdapters:true},sessionSurface:{enabled:true,ragMode:'tail_ephemeral',freezeRagInToolLoop:true,allowInMemoryPayload:true}}});
    const history=[{role:'system',content:'role'},{role:'user',content:'one'}];
    const entry=(t,id)=>`* [2026-12-20] - Tester\n${t}\n    [路径: file:///book/${id}.txt]`;
    function turn(rows){
        const meta=JSON.stringify({dbName:'book',diaryNames:['book'],virtualIndex:false,engine:'RiverMemo V5'});
        const tray={role:'user',content:`[系统提示:]\n<!-- VCP_RAG_BLOCK_START ${meta} -->\n${rows.join('\n')}\n[--- 检索结束 ---]\n<!-- VCP_RAG_BLOCK_END -->`};
        const res=engine.projectSessionSurfaceRag({messages:[...history.slice(0,-1),tray,history.at(-1)],anchors:history.map(({role,content},i)=>({messageId:'m'+i,role,contentHash:cce.deterministicContentDigest(content)})),sessionScope:'s',trackScope:'t'});
        assert.equal(res.applied,true);assert.equal(res.mode,'tail_ephemeral');assert.equal(res.stats.replayedCount,0);assert.equal(res.candidateEntries.length,0);
        assert.deepEqual(res.messages.slice(0,-1),history);return res.messages.at(-1).content;
    }
    const one=turn([entry(a,1),entry(a,1),entry(b,2)]);
    assert.equal(one.split(a).length,2);assert.equal(one.split(b).length,2);
    history.push({role:'assistant',content:'ok'},{role:'user',content:'two'});
    const two=turn([entry(a,1)]);assert.equal(two.split(a).length,2);assert.ok(!two.includes(b));
});
