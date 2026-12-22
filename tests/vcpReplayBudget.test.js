'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const {Readable}=require('node:stream');
const {withNativeToolDebug,resolveNativeVcpTools}=require('../modules/nativeToolDebug');
const {createIntraTurnGuard}=require('../modules/vcpLoop/intraTurnGuard');
const {loadPageRecord}=require('../modules/vcpLoop/loopPageStore');
const raw='probe-line '.repeat(4000)+'unabridged-end';
function isolated(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vcp-guard-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
test('page IO failure must not lose the original, explicit histories and full results bypass',t=>{
 const dir=isolated(t),file=path.join(dir,'not-a-dir');fs.writeFileSync(file,'x');const group={name:'Demo',parts:[{type:'text',text:raw}]};
 const g=createIntraTurnGuard({enabled:true,pageDir:dir});for(const opts of [{markHistory:true},{delivery:'full'}])assert.equal(g.guardGroups([group],{calls:[{name:'Demo',...opts}]})[0].parts[0].text,raw);
 const broken=createIntraTurnGuard({enabled:true,pageDir:file});assert.equal(broken.guardGroups([group],{calls:[{name:'Demo'}]})[0].parts[0].text,raw);
});
for(const stream of [true,false])test('real handler '+(stream?'stream':'nonstream')+' pages >28k, ability to recover, no raw text upstream',async t=>{
 const dir=isolated(t);const orig={...process.env};Object.assign(process.env,{VCP_LOOP_PAGE_DIR:dir,IntraTurnGuard:'on',VCP_LOOP_PAGE_THRESHOLD_CHARS:'28000'});t.after(()=>{for(const key of ['VCP_LOOP_PAGE_DIR','IntraTurnGuard','VCP_LOOP_PAGE_THRESHOLD_CHARS']){if(orig[key]===undefined)delete process.env[key];else process.env[key]=orig[key]}});
 const Handler=require('../modules/handlers/'+(stream?'streamHandler':'nonStreamHandler'));
 const fc=resolveNativeVcpTools(withNativeToolDebug({model:'gemini-4-carbon',stream,messages:[{role:'user',content:'x'}]},'true'),{hostedNativeFc:'vcptools-v1'},false,'false');
 const response=(message,finish)=>{const ch={index:0,finish_reason:finish,[stream?'delta':'message']:{role:'assistant',...message}};const json=JSON.stringify({choices:[ch]});return {ok:true,status:200,headers:new Headers({'content-type':stream?'text/event-stream':'application/json'}),text:async()=>json,arrayBuffer:async()=>new TextEncoder().encode(json).buffer,body:Readable.from([Buffer.from(stream?'data: '+json+'\n\ndata: [DONE]\n\n':json)])}};
 const first=response({tool_calls:[{index:0,id:'call_1',type:'function',function:{name:'vcptools',arguments:JSON.stringify({tool_name:'Demo'})}}]},'tool_calls');const requests=[],writes=[];
 const ctx={originalBody:fc.body,pluginManager:{getPlugin:name=>name==='Demo'?{name}:null,messagePreprocessors:new Map()},abortController:new AbortController(),ownsNativeVcpTools:fc.owned,explicitlyHostedNativeFc:fc.explicitlyHosted,ToolCallParser:{parse:()=>[],separate:calls=>({normal:calls,archery:[]})},toolExecutor:{executeAll:async calls=>calls.map(()=>({success:true,raw:'ok',content:[{type:'text',text:raw}]}))},isToolResultError:()=>false,fetchWithRetry:async(u,o)=>{requests.push(JSON.parse(o.body));return response({content:'done'},'stop')}};
 const res={writableEnded:false,destroyed:false,write(v,cb){writes.push(String(v));cb?.()},end(v){if(v)writes.push(String(v));this.writableEnded=true},send(v){this.end(v)},setHeader(){},status(){return this}};
 const result=await new Handler(ctx).handle({},res,first);assert.equal(result.completed,true);assert.equal(requests.length,1);const tool=requests[0].messages.find(x=>x.role==='tool');assert.equal(tool.tool_call_id,'call_1');assert.ok(tool.content.length<4000);assert.ok(!JSON.stringify(requests).includes('archive_content'));const id=tool.content.match(/page-[a-f0-9]{32}/)?.[0];assert.ok(id);assert.equal(loadPageRecord(id,dir).raw,raw);
 if(stream){const deltas=writes.join('').split('\n').filter(x=>x.startsWith('data: {')).map(x=>JSON.parse(x.slice(6)).choices?.[0]);assert.equal(deltas.filter(x=>x?.finish_reason==='stop').length,1);const saved=deltas.find(x=>x?.delta?.vcp_tool_results)?.delta.vcp_tool_results[0];assert.equal(saved.content,tool.content);assert.ok(saved.archive_content===raw);}
});

test('guard off and exemption controls; same input changes only with guard enabled',t=>{
 const dir=isolated(t);const g=createIntraTurnGuard({enabled:false,pageDir:dir});const groups=[{name:'Demo',parts:[{type:'text',text:raw}]}];assert.equal(g.guardGroups(groups),groups);assert.deepEqual(fs.readdirSync(dir),[]);
 const a=createIntraTurnGuard({enabled:true,pageDir:dir,pageThresholdChars:28000});const cases=[['ToolCallRecordQuery',{}],['ProjectForge',{command:'Query'}],['ServerFileOperator',{command:'ReadFile',lines:'1-50'}]];for(const [name,args] of cases){const res=a.guardGroups([{name,parts:groups[0].parts}],{calls:[{name,args}]});assert.ok(res[0].parts[0].text===raw)}
 assert.equal(fs.readdirSync(dir).length,0);
 const b=a.guardGroups(groups);assert.match(b[0].parts[0].text,/VCP-LOOP-PAGE/);assert.ok(groups[0].parts[0].text===raw);
});
