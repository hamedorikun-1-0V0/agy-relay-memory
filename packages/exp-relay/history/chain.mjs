// Chain search keeps the installed matcher and ordering by default. The
// explicit field modes address individual calls instead of synthesized rows.
import {Corpus} from './records.mjs'
import {windowList} from './overview.mjs'
import {digest,summary,failure,formatLocalTimestamp} from './source.mjs'
import {anchor,extraPositions,navigation} from './positions.mjs'
import {changeText} from './users.mjs'
import {readChanges} from './changes.mjs'
import {openRef,renderRead} from './reader.mjs'
const flat=s=>String(s??'').replace(/\s+/gu,' ').trim()
const lower=s=>String(s??'').toLowerCase()
const normalize=s=>lower(s).replace(/\\+/g,'/')
const charClip=(s,n)=>{s=flat(s);return s.length>n?s.slice(0,n-Number(/[\uDC00-\uDFFF]/.test(s[n])))+'…':s}
const selfRE=/exp_relay|chat_history|handoff-to-w|state_append|state_read|new_context|decision_revoke|换窗记录|交接单|交接文档/i
const HAN_RUN_RE=/\p{Script=Han}+/gu
const NON_HAN_SEG_RE=/[^\s\p{Script=Han}]+/gu
export const PAGE_BYTES=8192

function cjkBigrams(run) {
  const cps=Array.from(run)
  if(cps.length<2)return cps
  const out=[]
  for(let i=0;i<cps.length-1;i++)out.push(cps[i]+cps[i+1])
  return [...new Set(out)]
}

function buildSearchSpecs(query,match) {
  const q=lower(query)
  if(!q)return []
  if(match==='literal')return [{raw:q,grams:null}]
  if(match==='all')return [...new Set(q.split(/\s+/).filter(Boolean))].map(w=>({raw:w,grams:null}))
  const seen=new Set(),specs=[]
  const add=(raw,grams=null)=>{
    if(!raw||seen.has(raw))return
    seen.add(raw)
    specs.push({raw,grams,df:0,fuzzyDf:0,n:0,examples:[]})
  }
  for(const chunk of q.split(/\s+/).filter(Boolean)){
    if(!/\p{Script=Han}/u.test(chunk)){
      add(chunk,null)
      continue
    }
    for(const m of chunk.matchAll(NON_HAN_SEG_RE)){
      const cleaned=m[0].replace(/^[^\p{L}\p{N}_./#@:-]+|[^\p{L}\p{N}_./#@:-]+$/gu,'')
      if(cleaned)add(cleaned,null)
    }
    for(const m of chunk.matchAll(HAN_RUN_RE)){
      const run=m[0]
      const len=Array.from(run).length
      add(run,len>=3?cjkBigrams(run):null)
    }
  }
  return specs.length?specs:[{raw:q,grams:null,df:0,fuzzyDf:0,n:0,examples:[]}]
}

export function pageToken(cursor) {
  if(!cursor)return {start:0}
  const parts=/^h1\.(\d{1,15})\.(\d{1,12})\.([a-f0-9]{24})$/.exec(cursor)
  if(!parts)failure('INVALID_CURSOR','请原样复制 cursor，或从第一页重新查找')
  return {through:Number(parts[1])-1,start:Number(parts[2]),sig:parts[3]}
}
export function pack(hits,{request,limit,through=0,identity,title,notes=[],format}) {
  const sig=digest(JSON.stringify(identity)).slice(0,24)
  const {start}=request
  if(request.sig&&(sig!==request.sig||start>=hits.length))failure('STALE_CURSOR','条件或结果已变化，请重新查第一页')
  const intro=notes.filter(Boolean).map(s=>charClip(s,420))
  const rows=hits.slice(start,start+limit).map((h,i)=>format(h,start+i))
  const display=(n,brief)=>{
    const next=start+n<hits.length?' · cursor=h1.'+(through+1)+'.'+(start+n)+'.'+sig:''
    const lines=[title(n,start,hits.length)+next,...intro]
    if(brief)lines.push('预览已缩短。复制 ref 读取相应原文。')
    return [...lines,...rows.slice(0,n).map(r=>brief?r.brief:r.full)].join('\n')
  }
  const all=display(rows.length,false)
  if(Buffer.byteLength(all)<=PAGE_BYTES)return all
  for(let n=rows.length;n>0;n--){
    const page=display(n,true)
    if(Buffer.byteLength(page)<=PAGE_BYTES)return page
  }
  // Never truncate a ref or a cursor. The first destination is always resolvable.
  if(!rows.length)return all
  const first=rows[0]
  const next=start+1<hits.length?' · cursor=h1.'+(through+1)+'.'+(start+1)+'.'+sig:''
  return [title(1,start,hits.length)+next,first.minimum??first.brief,'预览过长，更多位置可按字段分别搜索。'].join('\n')
}

function hitCard(c,x,query,changes) {
  const {item,input,brief,source,words,surfaceWords,partialTag,indirect}=x
  const anchorWords=surfaceWords?.length?surfaceWords:words
  const ts=formatLocalTimestamp(item.time)
  const caption='- `#'+source+'` ['+item.role+(item.tool?':'+charClip(item.tool,42):'')+']'+(ts?' ['+ts+']':'')
  const nav=x.explicit?null:navigation({resolve:ref=>({item:ref===item.ref?item:input})},item,query)
  const first=nav?.primary[0]??anchor(item,anchorWords)
  const target=first.ref===item.ref?item:input
  const entries=nav?.primary.length?nav.primary:[first]
  const extra=nav?.extra?.length?nav.extra:extraPositions(item,first,anchorWords)
  const links=entries.concat(extra).map(p=>'ref='+openRef(c,p))
  const flags=[item.role==='user'?changeText(c,changes,item):'',item.isError?'失败':'',item.taskStatus?item.taskStatus+(item.exitCode!=null?' rc='+item.exitCode:''):'',
    item.browserOk===false?'浏览器操作失败':'',partialTag||'',indirect?'回查或接力':'',
    nav?.mode==='split'?'跨字段分词，分别核对':nav?.mode==='tool-name'?'命中工具名':'',
    target.ordinal?'命中入参 '+target.field:'',target.field==='terminal'?'终态':'',
    item.file?'有独立文件':'',extra.length?'多处命中':''].filter(Boolean)
  const label=caption+(flags.length?' ['+flags.join(' · ')+']':'')
  const before=first.start??0
  let from=Math.max(0,before-70)
  if(/[\uDC00-\uDFFF]/.test(target.value.charAt(from)))from--
  const excerpt=target.value.slice(from)
  return {
    full:label+(brief?' '+charClip(brief,145):'')+' '+charClip(excerpt,180)+'\n  '+links.join(' '),
    brief:label+' '+charClip(excerpt,78)+' '+links.join(' '),
    minimum:label+' '+links[0]
  }
}

function owned(chain,window) {
  if(window==null||window==='')return chain
  const sel=String(window).toUpperCase().replace(/^(\d+)$/,'W$1')
  const chosen=chain.filter(n=>n.name===sel)
  if(!chosen.length)failure('WINDOW_NOT_IN_CHAIN','该窗口不在这条任务链，保留原范围。旧分支可用 F1W2 形式的 window_ref。')
  return chosen
}

export function searchChain(c,args) {
  const request=pageToken(args.cursor)
  const query=String(args.query??'').trim()
  const role=args.role??'all', field=args.field??'all', match=args.match??'smart'
  const specs=buildSearchSpecs(query,match).map(sp=>({df:0,fuzzyDf:0,n:0,examples:[],...sp}))
  const path=normalize(args.path).trim(), tool=lower(args.tool_name).trim()
  const limit=Math.max(1,Math.min(Number(args.limit)||20,80))
  if(!Number.isInteger(limit))failure('BAD_LIMIT','limit 需要整数')
  if(!['all','user','assistant','tool'].includes(role))failure('BAD_ROLE','不支持的发言角色')
  if(!['all','text','input','output','terminal'].includes(field))failure('BAD_FIELD','搜索字段仅支持 all、text、input、output、terminal')
  if(!['smart','literal','all','any'].includes(match))failure('BAD_MATCH','未知匹配规则')
  if(![undefined,'sources','recent'].includes(args.order))failure('BAD_ORDER','未知排序方式')
  if(role!=='all'&&role!=='tool'&&(['input','output','terminal'].includes(field)||tool)||
      field==='text'&&(tool||role==='tool'))failure('CONFLICT','角色与字段条件冲突')
  if(args.key!=null&&(field!=='input'||!/^[A-Za-z_][A-Za-z0-9_]*$/.test(args.key)))failure('BAD_KEY','查单一参数需指定 field=input 和原始字段名')
  if(args.window!=null&&args.window_ref!=null)failure('CONFLICT','请指定 window 或 window_ref 中的一个')
  const mode=field!=='all'||match!=='smart'
  const prefer=args.order!=='recent'&&!selfRE.test([query,tool,path].join(' '))
  const base=c.base
  if(!['session','chain'].includes(args.scope??'chain'))failure('BAD_SCOPE','跨任务请用 chat_history.search')
  const nodes=args.scope==='session'?[{s:c.source(base),name:'本窗'}]:c.chain(base)
  if(args.scope==='session'&&(args.window!=null||args.window_ref!=null))failure('CONFLICT','限定源会话后请勿再指定相对窗口')
  const selected=owned(nodes,args.window_ref??args.window)
  const candidates=[],notes=[],problems=[]
  let totalDocs=0,candidateSeq=0
  let through=request.through??-1
  const logIssues=(name,msg)=>problems.push(name+' '+msg)
  for(const node of [...selected].reverse()){
    let w
    try{w=c.window(node.s.id)}catch(e){
      if(e.code==='NO_LOG'){logIssues(node.name,'无日志');continue}
      throw e
    }
    const note=summary(w)
    if(note)logIssues(node.name,note)
    if(node.s.id===base&&request.through==null)through=w.steps.at(-1)?.step_index??-1
    function offer(item,r,input,explicit) {
      if(!item)return
      if(tool&&!lower(item.tool).includes(tool))return
      if(path){
        const hay=[r?.brief,r?.argsRaw,...(r?.writtenPaths??[]),...(r?.readPaths??[])]
        if(explicit&&item.ordinal)hay.push(item.value,item.path)
        if(!normalize(hay.join(' ')).includes(path))return
      }
      totalDocs++
      const source=node.name==='本窗'?item.sid+'#'+item.step:node.name+':'+item.step
      const indirect=!!r?.isSelfReferential||/^chat_history\//.test(r?.brief??'')||
        (r?.role==='tool'&&/(?:^|[\\/])handoff-to-w\d+(?:\.(?:notes|users))?(?:\.part-\d+)?\.md\b/i.test(r.brief||''))
      const body=explicit?item.value:[item.value,input?.value??'',item.tool??''].join('\n')
      const hay=lower(body)
      const words=[],surfaceWords=[],matchedSpecs=[]
      let exactCount=0
      for(const sp of specs){
        if(hay.includes(sp.raw)){
          sp.df++
          sp.n++
          if(sp.examples.length<2)sp.examples.push(source)
          words.push(sp.raw)
          surfaceWords.push(sp.raw)
          matchedSpecs.push({sp,quality:1})
          exactCount++
        }else if((match==='smart'||match==='any')&&sp.grams){
          const hitGrams=sp.grams.filter(g=>hay.includes(g))
          if(hitGrams.length>=2&&hitGrams.length/sp.grams.length>=0.6){
            sp.fuzzyDf++
            sp.n++
            if(sp.examples.length<2)sp.examples.push(source)
            words.push(sp.raw)
            surfaceWords.push(...hitGrams)
            matchedSpecs.push({sp,quality:0.78*(hitGrams.length/sp.grams.length)})
          }
        }
      }
      if(specs.length&&!matchedSpecs.length)return
      if((match==='literal'||match==='all')&&exactCount!==specs.length)return
      candidates.push({
        item,input,source,words,surfaceWords,matchedSpecs,exactCount,
        explicit,indirect,brief:r?.brief,seqOrder:candidateSeq++
      })
    }
    if(!mode){
      for(let j=w.parsed.length-1;j>=0;j--){
        const r=w.parsed[j]
        if(node.s.id===base&&r.step>through||r.isHandoffSeed||role!=='all'&&r.role!==role)continue
        const item=w.byStep.get(r.step).find(o=>!o.ordinal)
        const link=item?.links.find(l=>l.kind==='input')
        const input=link?w.fields.get(link.ref):null
        // A later exact task-id link across a gap is useful at read time.
        // Do not let the inferred extra field displace the original search hit.
        offer(item,r,input?.value===r.argsRaw?input:null,false)
      }
    }else{
      for(let j=w.steps.length-1;j>=0;j--){
        const step=w.steps[j].step_index
        if(node.s.id===base&&step>through)continue
        const list=w.byStep.get(step)
        for(let item of list){
          if(item.role==='metadata'||item.role==='relay')continue
          if(role!=='all'&&role!==item.role)continue
          if(field!=='all'&&field!==(item.ordinal?'input':item.field))continue
          const out=item.ordinal?item.links.find(l=>l.kind==='output'):null
          const r=item.ordinal?(out?w.parsedMap.get(w.fields.get(out.ref).step):null):w.parsedMap.get(step)
          if(args.key!=null){
            try{item=c.argument(item,args.key)}
            catch(e){if(e.code==='NOT_STRING')continue;throw e}
          }
          offer(item,r,null,true)
        }
      }
    }
  }
  const N=Math.max(1,totalDocs)
  for(const sp of specs)sp.idf=Math.log(1+(N+1)/(sp.df+0.5*sp.fuzzyDf+0.5))
  const totalIdf=specs.reduce((s,sp)=>s+sp.idf,0)||1
  const hits=[]
  if(!specs.length||match==='literal'||match==='all'){
    const primary=[],secondary=[]
    for(const r of candidates)(prefer&&r.indirect?secondary:primary).push(r)
    hits.push(...primary,...secondary)
  }else if(match==='any'){
    for(const r of candidates)r.idfScore=r.matchedSpecs.reduce((s,m)=>s+m.sp.idf*m.quality,0)
    candidates.sort((a,b)=>
      (prefer?Number(a.indirect)-Number(b.indirect):0)||
      (Math.abs(b.idfScore-a.idfScore)>1e-6?b.idfScore-a.idfScore:0)||
      (a.seqOrder-b.seqOrder)
    )
    hits.push(...candidates)
  }else{
    const tier1=[],tier2=[]
    for(const r of candidates){
      r.idfScore=r.matchedSpecs.reduce((s,m)=>s+m.sp.idf*m.quality,0)
      if(r.matchedSpecs.length===specs.length){
        tier1.push(r)
      }else if(specs.length>=2){
        const cov=r.idfScore/totalIdf
        if(cov>=0.6||(specs.length>=3&&r.matchedSpecs.length>=specs.length-1&&cov>=0.48)){
          r.partialTag=`部分匹配 ${r.matchedSpecs.length}/${specs.length}`
          tier2.push(r)
        }
      }
    }
    tier1.sort((a,b)=>
      (prefer?Number(a.indirect)-Number(b.indirect):0)||
      ((b.exactCount===specs.length?1:0)-(a.exactCount===specs.length?1:0))||
      (a.seqOrder-b.seqOrder)
    )
    tier2.sort((a,b)=>
      (prefer?Number(a.indirect)-Number(b.indirect):0)||
      (Math.abs(b.idfScore-a.idfScore)>1e-6?b.idfScore-a.idfScore:0)||
      (a.seqOrder-b.seqOrder)
    )
    if(!tier1.length&&tier2.length){
      notes.push('无全词同条命中，已按稀有词 IDF 权重返回高相关部分匹配。')
      hits.push(...tier2)
    }else{
      hits.push(...tier1,...tier2.slice(0,Math.max(5,limit-tier1.length)))
    }
  }
  if(problems.length)notes.push('记录缺口 '+problems.slice(0,3).join('，')+(problems.length>3?' 等共 '+problems.length+' 窗':''))
  if(!hits.length){
    notes.push('未找到匹配项。未自动放宽条件。跨任务可用 chat_history.search。')
    if(specs.length>1)notes.push('同范围各词命中 '+specs.map(s=>s.raw+'='+s.n+(s.examples.length?' ('+s.examples.join('、')+')':'')).join('，')+'。可用 match=any 分开查。')
  } else notes.push('原样复制 ref 给 history(action="read") 或 chat_history.read。不同字段分别核对。')
  const changes=hits.some(x=>x.item.role==='user')?readChanges(base):null
  if(changes)notes.push('核对用户是否改口可在 read 加 context="users"。')
  const title=selected.length===1?selected[0].name:selected[0].name+'..'+selected.at(-1).name
  const identity=[base,selected.map(n=>n.s.id),query,role,tool,path,field,args.key,match,prefer,through,
    hits.map(x=>[x.item.ref,x.input?.ref])]
  return pack(hits,{request,limit,through,identity,notes,
    title:(n,start,total)=>'共返回 '+n+' 条命中（'+title+'，'+(mode?field+' '+match:'同一记录全词')+
      '，'+(prefer?'原始记录优先':'最新优先')+'，共 '+total+' 条）',
    format:x=>hitCard(c,x,query,changes)})
}

export function history(convId,args) {
  const c=new Corpus({base:convId,chainOnly:true})
  if(args.action==='windows')return JSON.stringify(windowList(c,args))
  if(args.action==='search')return searchChain(c,args)
  if(args.action==='read')return renderRead(c,args)
  failure('BAD_ACTION','history 需要 search、read 或 windows')
}
