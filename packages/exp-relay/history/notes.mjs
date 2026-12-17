// The state view is a derived reading aid. Never assign user authority to a
// model note, replay proposals from an omitted field, or overwrite older text.
import {clip} from '../lib/paths.mjs'
import {readStateEntries,groupTasks,renderAnchorSnippets} from '../lib/state-reader.mjs'
import {readChanges} from './changes.mjs'
import {sourceBook,actor,names} from './evidence.mjs'
import {failureReason} from '../progress.mjs'
import {changeText} from './users.mjs'

const textFields=['text','confirmed_decisions','open_proposals','dead_ends','next_step','done_when']
const closed=e=>e.status==='done'||e.status==='superseded'
const labels={in_progress:'进行中',blocked:'受阻',done:'记为完成',superseded:'已取代'}
function session(id,entries) {
  const book=sourceBook(),changes=readChanges(id)
  const aliases=new Map(book.chain(id).map(n=>[n.s.id,n.name]))
  const snapshots=new Map()
  function checks(e){
    if(!snapshots.has(e))snapshots.set(e,book.inspect(e.convId,e).items)
    return snapshots.get(e)
  }
  const proof=(e,f)=>checks(e).filter(x=>x.field===f)
  const changed=v=>!!(v.ref&&changes.byRef.has(v.ref))
  const outdated=v=>!!v.problem||changed(v)
  const name=e=>(aliases.get(e.convId)||'分叉父会话 '+e.convId)+' · S'+e.seq
  const key=e=>'['+name(e)+'] state_ref='+e.stateRef
  function showSource(v){
    if(v.problem)return '⚠ '+v.token+' '+v.problem+(v.originalRef?' · 原 ref='+v.originalRef:'')
    const outside=!aliases.has(v.ref.split('#')[0])
    const mark=changeText(book.c,changes,v)
    return (actor[v.role]||v.role)+(v.failed?'（工具有失败标记）':v.launch?'（仅启动）':'')+
      (outside?' · 用 chat_history.read':'')+' ref='+book.short(v.ref)+(mark?' · '+mark:'')
  }
  function links(e,f){
    const citations=proof(e,f)
    if(!citations.length)return []
    const rows=[]
    for(const v of citations){
      const label=f==='evidence'?'':v.token+' → '
      rows.push(label+showSource(v))
    }
    return ['  - '+names[f]+'出处'+(!e.provenance?'（旧笔记未存版本，按原会话复查）':'')+' · '+rows.join(' / ')]
  }
  const notes=[]
  const unsaved=failureReason(id)
  if(unsaved)notes.push('⚠ '+unsaved+' 下方仅供历史核对。')
  for(const x of entries.issues??[])notes.push('⚠ 状态文件 '+x.owner+' L'+x.line+' 无法解析，原行保留。')
  for(const x of changes.unresolved)notes.push('⚠ 撤销文件 '+x.owner+' L'+x.line+' 无法确认，未套用。'+x.reason)
  const status=groupTasks(entries)
  return {id,book,changes,checks,proof,changed,outdated,name,key,links,showSource,notes,status,aliases,unsaved}
}
function description(ctx,e,f) {
  const cites=ctx.proof(e,f)
  const modified=cites.some(ctx.changed)
  if(modified)return names[f]+'中有引用发生变更，仅核对涉及部分'
  if(cites.some(v=>v.problem))return names[f]+'有未核实出处'
  if(f==='confirmed_decisions'){
    return cites.some(v=>v.role==='user')?'前任记录的决定，按原话核对':'前任判断，未定位到真人原话'
  }
  if(f==='dead_ends')return '前任记录的否决或失败条件'
  return names[f]
}
function addWitness(out,ctx,e) {
  const origin=ctx.proof(e,'through')[0]
  if(origin?.problem)out.push('  - ⚠ 笔记覆盖点无法核实，可能已回退。'+ctx.showSource(origin))
  const proof=ctx.proof(e,'evidence')
  if(proof.length){
    if(proof.some(v=>ctx.outdated(v)||v.failed||v.launch||!['user','tool'].includes(v.role)))
      out.push('  - ⚠ 原完成依据有变化、未核实或仅证明发起。请回查结果，不自动重做。')
    out.push(...ctx.links(e,'evidence'))
  }
}
function header(e,ctx){
  return ctx.key(e)+' · '+e.task_id+' · '+e.title+' · '+(labels[e.status]||e.status)+' · 本条写到第 '+(e.through??'?')+' 步'
}
function sourceInfo(ctx,e){
  const {book,changes}=ctx
  const viewed=ctx.proof(e,'through')[0]
  const coverage=viewed?.problem||!viewed&&e.provenance
  return {coverage,
    affected:f=>ctx.proof(e,f).some(v=>changes.byRef.has(v.ref)),
    changedAfter:()=>{
      try{return book.window(e.convId).parsed.filter(x=>x.isHuman&&x.step>e.through).map(x=>x.step)}
      catch{return null}
    }}
}
// Offsets use JS string units, like history.read. Never split a surrogate pair.
const inside=(text,n)=>n>0&&n<text.length&&/[\uD800-\uDBFF]/.test(text[n-1])&&/[\uDC00-\uDFFF]/.test(text[n])
function summaryText(entry,limit=2400){
  const full=String(entry.text??'')
  if(full.length<=limit)return full
  let start=Math.floor(limit*2/3),end=full.length-limit+start
  if(inside(full,start))start--
  if(inside(full,end))end++
  return full.slice(0,start)+'\n  … 中段 '+(end-start)+' 个 UTF-16 码元未展开，原文已完整保存。用 state_read 传 state_ref='+entry.stateRef+
    ' 和 field="text" 从头读取，或 offset='+start+' 继续。\n  '+full.slice(end)
}
export function notePage(entries,args){
  if(!args.state_ref||args.query||args.view==='search')throw Error('笔记正文需要单条 state_ref，不与搜索混用。')
  const e=entries.find(x=>x.stateRef===args.state_ref)
  if(!e)throw Error('未找到该版本的原笔记，请核对当前分支或重新读取目录。')
  const text=String(e.text??'')
  const offset=args.offset??0,length=args.length??4500
  if(!Number.isSafeInteger(offset)||offset<0||offset>text.length||inside(text,offset))
    throw Error('offset 超出笔记范围或位于字符中间，请使用上页给出的续读位置。')
  if(!Number.isSafeInteger(length)||length<1||length>20000)throw Error('length 需要 1 至 20000 的整数。')
  let end=Math.min(text.length,offset+length)
  if(inside(text,end))end+=end===offset+1?1:-1
  return '原笔记 state_ref='+e.stateRef+' field="text" · '+offset+'..'+end+' / '+text.length+
    (end<text.length?' · 续读 offset='+end:' · 已读完')+'\n--- 原记录 ---\n'+text.slice(offset,end)
}
export function stateDetails(id,entries,args={}){
  if(args.field!=null||args.offset!=null||args.length!=null){
    if(args.field!=null&&args.field!=='text')throw Error('单条笔记分段只支持 field="text"。')
    return notePage(entries,args)
  }
  const ctx=session(id,entries)
  const q=String(args.query??'').trim().toLowerCase()
  if(args.view==='search'&&!q)throw Error('search 视图需要 query')
  const selected=entries.filter(e=>(!args.state_ref||e.stateRef===args.state_ref)&&(!q||
    [e.title,e.task_id,...textFields.map(f=>e[f])].some(s=>String(s??'').toLowerCase().includes(q))))
  if(args.state_ref&&!selected.length)throw Error('未找到该版本的笔记，请核对当前分支、state_ref 和查询条件。')
  const out=['历史笔记，逐条保留写入时的内容。候选、计划与判断均需核对原话及现状。',...ctx.notes]
  if(!selected.length)out.push('未找到匹配的状态记录。')
  for(const e of selected){
    const latest=ctx.status.find(t=>t.taskId===e.task_id)?.latest
    out.push('- '+header(e,ctx)+(latest!==e?' · 后有更新 '+ctx.key(latest):''))
    addWitness(out,ctx,e)
    for(const field of textFields){
      if(e[field]===undefined)continue
      const tag=field==='open_proposals'?'历史候选，未授权':field==='next_step'?'登记时的计划':description(ctx,e,field)
      out.push('  - '+tag+' · '+(field==='text'?summaryText(e,args.state_ref?4500:2400):(String(e[field])||'（显式清空）')),...ctx.links(e,field))
    }
    if(e.superseded_by)out.push('  - 取代者 '+e.superseded_by)
    for(const a of e.anchors??[])out.push('  - 已记文件锚点 '+JSON.stringify(a))
    for(const v of e.anchor_warnings??[])out.push('  - 锚点提醒 '+v)
  }
  return out.join('\n')
}
export function home(id,includeSnippets=true,{idle=false,handoff=false}={}){
  const entries=readStateEntries(id,true)
  const ctx=session(id,entries)
  if(!entries.length&&!ctx.notes.length&&!ctx.changes.revokeList.length)return ''
  const local=entries.filter(e=>e.convId===id)
  const snap=local.at(-1)?.kind==='auto'?local.at(-1):null
  const tasks=ctx.status
  const active=tasks.filter(t=>!closed(t.latest)&&t.taskId!=='auto-snapshot')
  const chain=ctx.book.chain(id)
  const chainIdx=new Map(chain.map((n,i)=>[n.s.id,i]))
  const curIdx=Math.max(0,chain.length-1)
  const curWin=chain.at(-1)?.window||chain.length||1
  const STALE_ACTIVE_WINDOW_GAP=3
  const data=new Map()
  for(const task of active){
    const e=task.latest,info=sourceInfo(ctx,e)
    const local=e.convId===id,later=local?info.changedAfter():[]
    const revoked=['confirmed_decisions','next_step','done_when'].some(f=>{
      const src=task.origins[f]
      return src&&ctx.proof(src,f).some(ctx.changed)
    })
    const ready=!idle&&!snap&&!ctx.unsaved&&local&&e.status==='in_progress'&&!!task.nextStep&&!info.coverage&&
      !info.affected('next_step')&&!ctx.proof(e,'next_step').some(v=>v.problem)&&later?.length===0
    const idx=chainIdx.get(e.convId)
    const winDist=idx!=null?curIdx-idx:(Number.isInteger(e.window)?Math.max(0,curWin-e.window):Infinity)
    data.set(task,{later,ready,revoked,winDist})
  }
  const out=['## 前任工作笔记与任务状态',
    '这些是前任的记录。先看本次用户请求和实际结果。state_ref 交给 state_read，ref 交给 history read。核对变更可传 context=users。',
    ...ctx.notes]
  if(ctx.changes.revokeList.length){
    out.push('### 已登记的变更，原始记录保留')
    for(const x of ctx.changes.revokeList){
      out.push('- 原话 ref='+ctx.book.short(x.targetRef)+' → 后续 ref='+ctx.book.short(x.byRef)+
        (x.quote?' · 仅涉及“'+x.quote+'”':'')+(x.reason?' · '+x.reason:'')+(x.legacy?' · 旧记录未固定版本':''))
    }
  }
  out.push('### 进行中 / 受阻任务')
  const ordered=active.toSorted((a,b)=>Number(data.get(b).ready)-Number(data.get(a).ready)||b.latest.ts-a.latest.ts)
  const newestNonAutoTs=tasks.filter(t=>t.latest.kind!=='auto').reduce((mx,t)=>Math.max(mx,Number(t.latest.ts)||0),0)
  const freshActive=[],staleActive=[]
  for(const [i,task] of ordered.entries()){
    const info=data.get(task)
    const hasNewerTask=newestNonAutoTs>(Number(task.latest.ts)||0)
    if(!info.ready&&task.latest.convId!==id&&info.winDist>STALE_ACTIVE_WINDOW_GAP&&(i>0||hasNewerTask))staleActive.push(task)
    else freshActive.push(task)
  }
  if(!freshActive.length)out.push('- 无')
  for(const task of freshActive){
    const e=task.latest,{later,ready,revoked}=data.get(task)
    out.push('- '+header(e,ctx)+(ready?'':' · 历史状态，需核实'))
    if(later==null)out.push('  - 无法确认笔记之后的发言，先查本窗原话。')
    else if(later.length)out.push('  - 登记之后用户另有发言，先看本窗第 '+later.join('、')+' 步。')
    if(revoked)out.push('  - 所引原话有变更。核对受影响的部分，其他事项分别判断。')
    for(const n of task.entries.slice(-4)){
      out.push('  - '+(n===e?'本次记录':('历史记录 '+ctx.key(n)))+' · '+summaryText(n),...ctx.links(n,'text'))
    }
    addWitness(out,ctx,e)
    for(const f of ['confirmed_decisions','open_proposals','dead_ends','next_step','done_when']){
      const n=task.origins[f]
      if(!n)continue
      if((f==='open_proposals'||f==='next_step')&&n!==e){
        out.push('  - 早期'+names[f]+'未重申，仅留历史入口 '+ctx.key(n))
        continue
      }
      const label=f==='next_step'?ready?(revoked?'核对相关变更后再考虑的下一步':'紧接下一步'):'旧计划，仅供核对，不可直接执行':
        f==='open_proposals'?(ready?'本次候选，尚未授权':'历史候选，尚未授权'):description(ctx,n,f)
      out.push('  - '+label+(n!==e?'（沿用自 '+ctx.key(n)+'）':'')+' · '+n[f],...ctx.links(n,f))
    }
    if(e.anchor_warnings?.length)out.push('  - 部分文件锚点未验证，编辑前先核对当前文件。')
  }
  if(staleActive.length){
    out.push('### 较早窗口未关闭的历史任务（已折叠，如需续办或补标完成用 state_read 展开）')
    for(const task of staleActive){
      const e=task.latest,{winDist}=data.get(task)
      const gapNote=Number.isFinite(winDist)?' · 已隔 '+winDist+' 窗未更新':''
      out.push('- '+ctx.key(e)+' · '+e.task_id+' · '+e.title+' · '+(labels[e.status]||e.status)+gapNote)
      if(!ctx.aliases.has(e.convId))out.push(...ctx.links(e,'evidence'))
    }
  }
  if(snap)out.push('### 换窗前未登记步骤快照',ctx.key(snap),snap.text)
  for(const [status,limit,title] of [['superseded',8,'已取代任务'],['done',12,'前任记为完成的任务，避免重复执行']]){
    const selected=tasks.filter(t=>t.status===status)
    if(!selected.length)continue
    out.push('### '+title)
    if(selected.length>limit)out.push('另有 '+(selected.length-limit)+' 项可用 state_read 查询。')
    const shown=selected.slice(-limit)
    if(handoff&&shown.some(t=>t.latest.convId!==id))
      out.push('较早窗口里已结束的任务只列标题与入口。用 state_read 和 state_ref 查原笔记与证据。分支外的证据另列。')
    for(const {latest:e} of shown){
      if(handoff&&e.convId!==id){
        const warn=ctx.proof(e,'evidence').some(v=>ctx.outdated(v)||v.failed||v.launch||!['user','tool'].includes(v.role))||
          ctx.proof(e,'through').some(v=>v.problem)
        out.push('- '+ctx.key(e)+' · '+e.title+(e.superseded_by?' → '+e.superseded_by:'')+(warn?' · 原依据需复核':''))
        // Fork parents may have no valid relative W number in this branch.
        // Keep their direct links even in the short directory.
        if(!ctx.aliases.has(e.convId))out.push(...ctx.links(e,'evidence'))
        continue
      }
      out.push('- '+header(e,ctx)+(status==='superseded'?' · 取代者 '+e.superseded_by:'')+' · '+(e.text?.length>2400?summaryText(e,300):clip(e.text,240)))
      addWitness(out,ctx,e)
      // No resurrection of fields cleared at close. Earlier versions remain searchable.
      for(const f of ['confirmed_decisions','dead_ends'])if(e[f]){
        out.push('  - '+description(ctx,e,f)+' · '+clip(e[f],260),...ctx.links(e,f))
      }
    }
  }
  const snippets=includeSnippets?renderAnchorSnippets(ordered.filter(t=>data.get(t).ready&&!data.get(t).revoked)):''
  return out.join('\n')+(snippets?'\n\n'+snippets:'')
}
