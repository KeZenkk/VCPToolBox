'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const rag = require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin');
const Manager = require('../Plugin/RAGDiaryPlugin/ContextVectorManager');
const {findLastRealUserMessage} = require('../modules/messageProcessor');
const msg = content => ({role:'user', content});
const status = '[本轮工具调用摘要:]\nDailyNote 调用成功；ProjectForge 调用失败 (记录ID: abc-123)。\n[本轮工具调用摘要结束]';
const textPart = text => ({type:'text',text});
const fixtures = [msg(status), msg([textPart(status)]), msg(status.replace(/成功/g,'超时').replace(/失败/g,'拒绝').replaceAll('\n','\r\n'))];
const mixed = [msg(status+'\n我想问原因'), msg([textPart(status),{type:'image_url',image_url:{url:'data:'}}]), msg(status.replace('调用成功','note')), msg('引用：'+status)];
test('memory: only pure status envelopes are ignored, opt-in only',()=>{
    for (const receipt of fixtures) {
        const xs=[msg('my question'),receipt];
        assert.equal(findLastRealUserMessage(xs,{skipToolStatus:true}).index,0);
        assert.equal(findLastRealUserMessage(xs).index,1);
    }
    for (const x of mixed) assert.equal(findLastRealUserMessage([msg('my question'),x],{skipToolStatus:true}).index,1);
});
test('memory: receipts cannot displace last user, invoke embeddings or make segments',async()=>{
    const h = Object.create(rag), calls=[];
    h._getEmbeddingFromCacheOnly=()=>null;
    h.getSingleEmbeddingCached=async input=>{calls.push(input);return new Float32Array([1,0]);};
    const m=new Manager(h), xs=[msg('old content'), ...fixtures,msg('current question'),fixtures[0]];
    const before=JSON.stringify(xs);
    const out=await m.updateContext(xs,{allowApi:true});
    assert.deepEqual(calls,['old content']);
    assert.equal(out.historyUserVectors.length,1);
    const segments=m.segmentContext(xs,0.7,out.snapshotVectorByHash);
    assert.equal(segments.length,1);
    assert.deepEqual(segments[0].range,[0,0]);
    assert.equal(JSON.stringify(xs),before);
    for(const x of mixed) assert.equal(m._isVirtualSystemUser(x),false);
});
