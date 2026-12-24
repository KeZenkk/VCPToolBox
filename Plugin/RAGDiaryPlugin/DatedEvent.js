'use strict';
// Local evidence for a *single* historical event. This is not a general change
// to TimeExpressionParser: avoid inventing a date in conversation or planning.
const dayjs = require('dayjs');
dayjs.extend(require('dayjs/plugin/utc'));
dayjs.extend(require('dayjs/plugin/timezone'));
const actions = [
    [/更新|升级|部署|上线|发布|生产切换/, /更新|升级|部署|上线|发布|生产切换|生产热更/],
    [/构建|打包|编译/, /构建|打包|编译/],
    [/灾备|备份|恢复/, /灾备|备份|恢复/]
];
function intent(text, ranges, zone, clock = new Date()) {
    if (typeof text !== 'string' || text.length>110 || ranges?.length>1 || !/昨晚|昨夜|晚上|昨天|前天|前晚/.test(text)) return null;
    if (/计划|准备|要不|将要|明天|明晚|下周|每天|每晚|今晚|今天|以后|上周|上次|不要|别查|取消|不查|不是|失败|报错|回滚|如果|假设|定时|提醒|打算|\d+月|\d+日|\d+号|\d+点|\d+:\d|\d+\.\d+/.test(text)) return null;
    const words = new Set((text.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g)||[]));
    const hits = actions.filter(([q])=>q.test(text));
    if (words.size!==1 || hits.length!==1) return null;
    const [entity]=words;
    const dates=text.match(/昨天晚上|前天晚上|昨天|前天|昨晚|昨夜|前晚|晚上/g);
    if (dates.length!==1) return null;
    const [when]=dates, now=dayjs(clock).tz(zone);
    // Bare 晚上 is ambiguous; only infer the previous evening for a past-tense
    // recollection during the first four hours after midnight.
    if (when==='晚上' && (now.hour()>=4 || !/来着|了什么|了啥|做了哪些|改了哪些/.test(text) || /要|会|想|能否|可以/.test(text))) return null;
    const date=now.subtract(when.startsWith('前')?2:1,'day').format('YYYY-MM-DD');
    if (ranges?.length && [ranges[0].start,ranges[0].end].some(t=>!t||dayjs(t).tz(zone).format('YYYY-MM-DD')!==date)) return null;
    const project=new RegExp('(?:^|[^a-z0-9])'+entity+'(?![a-z0-9])','i');
    const titleProject=new RegExp('(?:^|[^a-z0-9])'+entity+'(?:[0-9]{2,4})?(?![a-z0-9])','i');
    return {date,entity,project,titleProject,title:hits[0][1],evening:/晚|夜/.test(when)};
}
const clean=s=>String(s||'').replaceAll('\\','/');
function target(metas, names, plan) {
    const unique = new Set(), unnamed = new Set();
    for(const {date,relativePath} of metas){
        if(date!==plan.date)continue;
        const parts=clean(relativePath).split('/');
        if(parts.length!==2 || !names.includes(parts[0]))continue;
        const m=/^(\d{4}-\d{2}-\d{2})-([01]\d|2[0-3])_[0-5]\d_[0-5]\d(?:-(.+))?\.(?:txt|md)$/i.exec(parts[1]);
        if(!m || m[1]!==date || (plan.evening&&Number(m[2])<18))continue;
        if(!m[3]){unnamed.add(clean(relativePath));continue;}
        if(plan.titleProject.test(m[3]) && plan.title.test(m[3]) && !/未上线|未部署|待上线|仅计划|取消|回滚|失败|拟升级|预案/.test(m[3]))unique.add(clean(relativePath));
    }
    if(unique.size) return unique.size===1 ? {paths:[...unique],named:true} : null;
    if(plan.evening && unnamed.size && unnamed.size<=8)return {paths:[...unnamed],named:false};
    return null;
}
const file=x=>clean(x.fullPath||x.sourceFile);
// Only inspect a trusted diary index, never paths derived from user input.
// No generic search, foreign scopes, raw reads, external reranking or K+N.
async function protect(host, {plan,names,cache,prefixes,ranked,selected,batch,vector,k}){
    const kb=host.vectorDBManager;
    if(!plan || k<2 || !batch || !selected.length || typeof kb.getDiaryDateIndex!=='function') return null;
    const groups=await Promise.all(names.map(n=>host._getDiaryDateIndexCached(n,cache)));
    const offer=target(groups.flat(),names,plan);
    if(!offer || selected.some(x=>offer.paths.includes(file(x))))return null;
    const {paths,named}=offer;
    const existing=ranked.filter(x=>paths.includes(file(x)));
    const missing=paths.filter(p=>!batch.some(x=>file(x)===p));
    let fresh=[];
    if(missing.length){
        // One bounded local batch, scoped to the same authorized notebooks.
        if(!kb.getFileIdsByDiaries || !kb.getChunksByFilePaths)return null;
        const allowed=await kb.getFileIdsByDiaries(names);
        if(!allowed.length)return null;
        const chunks=await host._getChunksByFilePathsCached(missing,cache);
        if(chunks.length!==missing.length || new Set(chunks.map(file)).size!==missing.length)return null;
        for(const x of chunks){
            const p=file(x);
            if(!missing.includes(p) || x.diaryName!==p.split('/')[0] || !Number.isSafeInteger(x.fileId) || !allowed.includes(x.fileId)
                || !x.vector || x.vector.length!==vector.length)return null;
        }
        fresh=host._filterContextDuplicates(chunks,prefixes);
    }
    const hits=[...existing,...fresh].filter(x=>{
        const text=String(x.text||'').trimEnd();
        if(!text.startsWith('['+plan.date+']') || !plan.project.test(text))return false;
        if(named)return true;
        const last=text.slice(text.lastIndexOf('\n')+1);
        if(!/^Tag:\s*/i.test(last))return false;
        const tags=last.slice(4).toLowerCase().split(/[,，]/).map(v=>v.trim());
        const intro=text.slice(0,text.lastIndexOf('\n')).slice(0,256);
        return tags.includes(plan.entity) && tags.some(t=>plan.title.test(t))
            && plan.project.test(intro) && plan.title.test(intro);
    });
    if(hits.length!==1)return null;
    let row=hits[0];
    const reused=existing.includes(row);
    if(!reused){
        const score=host.cosineSimilarity(vector,row.vector);
        if(!Number.isFinite(score))return null;
        row={...row,score};
    }
    const rows=selected.slice();
    const slot=rows.findLastIndex(x=>x.source==='time');
    const pos=slot>=0 ? slot : Math.min(k-1,rows.length);
    rows[pos]={...row,source:'time',date:plan.date};
    return {rows,reused};
}
module.exports={intent,target,protect};
