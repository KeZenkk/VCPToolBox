'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const rag=require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin');
const moment='2026-12-24T16:22:00Z';
const day='2026-12-24', scope='Manuals';
const stamp=(title,clock='19_34_35',date=day)=>`${scope}/${date}-${clock}-${title}.txt`;
const deploy=stamp('Atlas四项修复生产切换与首跳验收');
const build=stamp('Atlas先红后绿与构建闭环','19_22_02');
const before=stamp('Atlas升级试验','01_02_03');
const obs={text:'Atlas 早期故障',sourceFile:stamp('早期历史','02_00_00','2026-12-10'),source:'rag',score:.99,chunkId:1};
const other={...obs,text:'另一篇早期历史',chunkId:2,score:.96,sourceFile:'Tester/other.txt'};
const key='::Time::Group::RiverMemo:0.8::DatedEvent';
function setup(t,{paths=[build,deploy,before],raw=[obs,other],denied=false,invalid=false,duplicate=false}={}){
 t.mock.timers.enable({apis:['Date'],now:Date.parse(moment)});
 const h=Object.create(rag);h.queryCacheEnabled=false;h.ragParams={};h.ragConfig={};h.rerankConfig={multiplier:2};h.pushVcpInfo=()=>{};h.semanticGroups={detectAndActivateGroups:()=>new Set()};
 h.read=[];h.vectorDBManager={config:{nativeRiverQueryEnabled:true},executeNativeRiverQuery:async()=>({results:raw}),getDiaryDateIndex:async n=>n===scope?paths.map(relativePath=>({relativePath,date:day})):[],getFileIdsByDiaries:async()=>denied?[]:[11,12],getChunksByFilePaths:async ps=>{h.read.push(...ps);return ps.flatMap(p=>{const a={text:'[2026-12-24] - Tester\n[19:34] Atlas '+(p===build?'构建验证':'修复版上线')+'\nTag: Atlas, 测试',sourceFile:p,fullPath:p,diaryName:scope,chunkId:3,fileId:invalid?99:11,vector:new Float32Array([1,0])};return duplicate?[a,{...a,chunkId:4}]:[a]})},deduplicateResults:async(xs,v,o)=>{h.final=xs;return xs}};
 h.run=(userContent,opts={})=>h._processRAGPlaceholder({dbName:['Tester',scope],userContent,queryVector:[1,0],aiContent:'',dynamicK:2,kMultiplierApplied:true,modifiers:key,timeRanges:h.timeParser.parse(userContent),...opts});return h;
}
for(const [q,expected] of [['ok,然后我们晚上的atlas的更新更新了什么来着',deploy],['昨晚 Atlas 升级了什么？',deploy],['昨天晚上 Atlas 构建怎么样？',build],['昨夜 Atlas 上线了啥',deploy]])test('event: '+q,async t=>{
 const h=setup(t); const msg=await h.run(q);assert.ok(msg.includes(expected));assert.deepEqual(h.read,[expected]);assert.equal(h.final.length,2);assert.equal(h.final.filter(x=>x.source==='time').length,1);assert.ok(msg.includes(obs.text));
});
test('event: no new reads on non-events, ambiguous dates, plans or substring collisions',async t=>{const h=setup(t);for(const q of ['晚上Atlas要升级什么？','明天晚上Atlas更新什么','昨晚 AtlasPro 上线了吗','明晚 Atlas 更新计划','昨晚 Atlas 跟 Beacon 都升级了什么','昨天与前天 Atlas升级了什么','每天晚上Atlas更新什么','昨晚不要查Atlas升级记录','昨晚 Atlas 0.7 升级了什么','Atlas升了什么','昨晚 Atlas 升级失败原因','昨晚 Atlas 更新和构建做了什么','昨天晚上 Atlas 升级吗？明天上线吗？'])await h.run(q);assert.deepEqual(h.read,[])});
for(const [name,params] of Object.entries({denied:{denied:true},foreignId:{invalid:true},split:{duplicate:true},ambiguous:{paths:[deploy,stamp('Atlas生产上线','22_10_02')]},wrongPath:{paths:[deploy.replace(scope,'Other')]}}))test('event: skip '+name,async t=>{const h=setup(t,params);const text=await h.run('昨晚Atlas更新了什么');assert.ok(!text.includes('修复版上线'));assert.equal(h.final.length,2);if(['foreignId','split'].includes(name))assert.equal(h.read.length,1)});
test('event: no change to raw, irrelevant scopes or missing opt-in',async t=>{const h=setup(t);for(const o of [{returnRawResults:true},{dbName:'Tester'},{modifiers:'::Time::RiverMemo'},{modifiers:'::DatedEvent'},{allowTimeAndGroup:false},{manualLookup:true}])await h.run('昨晚 Atlas 上线了什么？',o);assert.equal(h.read.length,0)});
test('event: use existing time slot, no second read, Windows path and slot count retained',async t=>{const a={...obs,source:'time',sourceFile:before,chunkId:3,text:'凌晨记录'},b={...obs,source:'time',sourceFile:deploy.replaceAll('/','\\'),chunkId:4,score:.3,text:'[2026-12-24] - Tester\n[19:34] Atlas 晚间修复上线'};const h=setup(t,{raw:[obs,a,b]});await h.run('昨天晚上 Atlas 上线了什么？');assert.equal(h.read.length,0);assert.equal(h.final.length,2);assert.equal(h.final[1].chunkId,4);assert.equal(h.final.length,2)});
test('event: context duplicates remain suppressed',async t=>{const h=setup(t);const filter=h._filterContextDuplicates.bind(h);let checked=false;h._filterContextDuplicates=(xs,p)=>filter(xs,p).filter(x=>{if(x.chunkId!==3)return true;checked=true;return false});const text=await h.run('昨晚 Atlas 更新了什么？');assert.ok(checked);assert.ok(!text.includes('修复版上线'))});

test('event: distinguish compact title version from different project by exact body',async t=>{
 const p=stamp('Atlas084打包与构建验证'); const h=setup(t,{paths:[p]});assert.ok((await h.run('昨晚 Atlas 构建怎么样？')).includes(p));
 const fn=h.vectorDBManager.getChunksByFilePaths;h.vectorDBManager.getChunksByFilePaths=async ps=>(await fn(ps)).map(x=>({...x,text:x.text.replaceAll('Atlas','Atlas084')}));assert.ok(!(await h.run('昨晚 Atlas 构建怎么样？')).includes(p));
});
test('event: untitled rows require both canonical tags, exact local evidence and unique match',async t=>{
 const paths=['19_34_35','20_35_56'].map(time=>scope+'/'+day+'-'+time+'.txt');const h=setup(t,{paths});const fn=h.vectorDBManager.getChunksByFilePaths;
 let both=false;h.vectorDBManager.getChunksByFilePaths=async ps=>(await fn(ps)).map((x,i)=>({...x,chunkId:10+i,text:'[2026-12-24] - Tester\n[19:34] Atlas 异地灾备完成\nTag: Atlas, '+((i||both)?'异地灾备':'其他')}));
 assert.ok((await h.run('昨晚Atlas灾备进度？')).includes(paths[1]));both=true;const text=await h.run('昨晚Atlas灾备进度？');assert.ok(!paths.some(p=>text.includes(p)));
});
test('event: no untitled scan beyond cap, no unscoped lookup',async t=>{const paths=Array.from({length:12},(_,i)=>scope+'/'+day+'-19_34_'+(10+i)+'.txt');const h=setup(t,{paths});await h.run('昨晚Atlas灾备进度？');assert.equal(h.read.length,0)});
test('event: date inference respects local midnight, 04:00 cutoff and year rollover',()=>{
 const {intent}=require('../Plugin/RAGDiaryPlugin/DatedEvent');const q='晚上的Atlas更新了什么来着';const now=new Date('2026-12-31T16:02:00Z');assert.equal(intent(q,[],'Asia/Shanghai',now)?.date,'2026-12-31');assert.equal(intent(q,[],'UTC',now),null);assert.equal(intent(q,[],'Asia/Shanghai',new Date('2026-12-31T20:00:00Z')),null);
});
