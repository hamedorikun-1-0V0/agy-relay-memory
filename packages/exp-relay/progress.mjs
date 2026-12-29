// A save receipt is local to one source window. The writer and the relay
// process check the same on-disk result, independent of transcript log flush.
import fs from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {
  STATE_ROOT,
  sessionDirOf,
  writeJsonAtomic,
  readJsonSafe,
  loadSessionMeta,
  hasActiveInflightLock,
} from './lib/paths.mjs'
import {
  parseWindowRows,
  originalRequestBody,
  loadCanonicalSteps,
} from './lib/transcript.mjs'
import {readStateEntries} from './lib/state-reader.mjs'

const checkFile=id=>join(sessionDirOf(id),'progress-check.json')
const hash=s=>createHash('sha256').update(s).digest('hex')
const sortKeys=(k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?
  Object.fromEntries(Object.keys(v).sort().map(n=>[n,v[n]])):v
const signature=input=>{
  if(!input||typeof input!=='object'||Array.isArray(input))return null
  const {conversation_id,...fields}=input
  return hash(JSON.stringify(fields,sortKeys))
}
const status=(id,value)=>writeJsonAtomic(checkFile(id),{version:1,id,ts:Date.now(),...value})
export function receipt(id){
  if(!fs.existsSync(checkFile(id)))return null
  const r=readJsonSafe(checkFile(id))
  if(r?.version!==1||r.id!==id||!['writing','failed','saved'].includes(r.phase)||r.phase==='saved'&&!r.stateRef)
    return {phase:'invalid'}
  return r
}
export function failureReason(id){
  const prev=receipt(id)
  if(prev&&prev.phase!=='saved')return '最近一次进度未确认保存，不能沿用旧状态。请修正后以 new_context 的 state 提交，或先单独保存。'
  return ''
}
// Use an OS-released SQLite write lock only for synchronous per-window changes.
// No network, model or worker wait is performed while the lock is held.
export function exclusive(id,run){
  const dir=sessionDirOf(id)
  fs.mkdirSync(dir,{recursive:true})
  const db=new DatabaseSync(join(dir,'progress-sync.sqlite'),{timeout:3000})
  try{
    db.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE')
    return run()
  }finally{db.close()}
}
export function alreadyMoving(id){
  const meta=loadSessionMeta(id)
  if(meta.isSubagent)return '子代理不能换窗。'
  if(meta.relayedToId)return '源窗口已经完成换窗。目标 '+meta.relayedToId
  if(meta.pendingRelayId)return '此前的交接投递尚待核实，未重复发送。目标 '+meta.pendingRelayId
  if(fs.existsSync(join(STATE_ROOT,'relay-armed-'+id+'.json'))||
     hasActiveInflightLock(id))return '换窗请求已在处理，未重复提交。'
  return ''
}
// Relay messages, history lookups and farewells don't change the work being
// saved. User changes, tool responses and job completions do, even at a reused step.
function frontier(id){
  const rows=parseWindowRows(id,loadSessionMeta(id).window,{includeTaskResults:true})
  const sum=createHash('sha256')
  const requests=createHash('sha256')
  let last=-1
  for(const r of rows){
    if(!r.isHuman&&(r.role!=='tool'||r.isSelfReferential))continue
    sum.update(JSON.stringify([r.step,r.role,r.tool,r.argsRaw,r.isError,r.text]))
    if(r.isHuman)requests.update(JSON.stringify([r.step,originalRequestBody(r.rawContent)??r.text,r.media??[]]))
    last=r.step
  }
  return {last,digest:sum.digest('hex'),requestDigest:requests.digest('hex')}
}
// Receipts saved before this field was added still use the original digest.
// New receipts also notice attachment-only edits and literal whitespace changes.
function moved(saved,current){
  return saved?.digest!==current.digest ||
    (saved.requestDigest!=null && saved.requestDigest!==current.requestDigest)
}
function latest(id){
  const rows=readStateEntries(id,false)
  const e=rows.findLast(x=>x.kind!=='auto')
  if(rows.issues?.some(p=>!e||p.line>Number(e.stateRef.split('@')[0].split('.').at(-1))))
    throw Error('最新状态行无法解析，请核对原件并重新登记。')
  return e
}
export function requireSaved(id,ref,{legacy=false}={}){
  if(typeof ref!=='string'||!ref.trim())throw Error('本次换窗需要内嵌 state 或刚刚保存成功的 state_ref。不要把两次调用并行发出。')
  if(!ref.startsWith(id+'#S'))throw Error('state_ref 不属于当前源窗口。')
  const r=receipt(id)
  if(r&&r.phase!=='saved')throw Error(failureReason(id))
  if(!r&&!legacy)throw Error('缺少本窗保存回执，请用 state 提交当前进度。')
  const entry=latest(id)
  if(!entry||entry.stateRef!==ref||r&&r.stateRef!==ref)
    throw Error('这份笔记不是本窗最新有效记录，或原行已变化。请核对 state_read。')
  const now=frontier(id)
  if(r?moved(r.frontier,now):now.last>entry.through)
    throw Error('登记后出现新的发言、工具结果或历史改写，请按最新进展补记。')
  return entry
}
export function saveTracked(id,input,write,{reuse=false}={}){
  return exclusive(id,()=>{
    const moving=alreadyMoving(id)
    if(moving&&!loadSessionMeta(id).isSubagent)throw Error(moving)
    const old=receipt(id),key=signature(input)
    const ownerMatches=input?.conversation_id==null||String(input.conversation_id).trim().toLowerCase()===id
    if(reuse&&ownerMatches&&key&&old?.phase==='saved'&&old.key===key){
      try{
        const entry=requireSaved(id,old.stateRef)
        return {...entry,stateRef:entry.stateRef,reused:true}
      }catch{ /* Fresh work or a changed record needs a new verified save. */ }
    }
    status(id,{phase:'writing'})
    try{
      const initial=frontier(id)
      if(!input||typeof input!=='object'||Array.isArray(input))throw Error('state 必须是进度对象。')
      if(!ownerMatches)
        throw Error('进度与换窗的会话 ID 不一致，未写入。')
      const written=write(id,input)
      const saved=latest(id)
      if(!saved||saved.ts!==written.ts||saved.seq!==written.seq||saved.task_id!==written.task_id||
        saved.text!==written.text||!saved.stateRef)throw Error('本次状态写入后未能读回，未申请换窗。')
      const after=frontier(id)
      if(moved(initial,after)||after.last>saved.through)throw Error('写入时轨迹有更新，原记录保留。请按最新结果重新登记。')
      status(id,{phase:'saved',key,stateRef:saved.stateRef,frontier:after})
      return {...written,stateRef:saved.stateRef}
    }catch(err){
      status(id,{phase:'failed'})
      throw err
    }
  })
}
// An automatic fallback cannot treat an auto snapshot or a stale successful
// note as a receipt for a rejected save. Also handle older clients and missing ids.
export function unresolvedSave(id,rows,entries){
  const issue=failureReason(id)
  if(issue)return issue
  const covered=entries.filter(e=>e.kind!=='auto').reduce((n,e)=>Math.max(n,e.through??-1),-1)
  const fail=rows.findLast(r=>r.step>covered&&r.role==='tool'&&r.isError&&
    (r.tool==='state_append'||r.brief?.startsWith('exp_relay/state_append')))
  return fail?'最近登记 #'+fail.step+' 失败，旧状态不能替代它。请先修正并保存进度。':''
}
export function verifyDelivery(id,trigger,ref){
  const entries=readStateEntries(id,false)
  const rows=parseWindowRows(id,loadSessionMeta(id).window,{includeTaskResults:true})
  const bad=unresolvedSave(id,rows,entries)
  if(bad)throw Error(bad)
  if(trigger==='model')requireSaved(id,ref,{legacy:true})
  else if(trigger==='hard-fallback'){
    // No receipt is expected for a forced snapshot, but it must not bypass
    // an attempted, unsuccessful save/send or an incompletely returned batch.
    const last=entries.findLast(e=>e.kind!=='auto')
    const failed=rows.findLast(r=>r.step>(last?.through??-1)&&r.isError&&
      (r.tool==='new_context'||r.brief?.startsWith('exp_relay/new_context')))
    if(failed||mixedBatch(id,{anyRequest:true}))throw Error('换窗登记或并行操作尚未确认，请核实后用 state 单独提交。')
  }
}

export function hasPostSaveActivity(id){
  const entries=readStateEntries(id,false)
  const r=receipt(id)
  const latestManual=entries.findLast(x=>x.kind!=='auto')
  if(r?.phase==='saved'&&r.frontier?.digest&&(!latestManual||r.stateRef===latestManual.stateRef)){
    return moved(r.frontier,frontier(id))
  }
  const lastEntry=entries.at(-1)
  if(lastEntry&&Number.isInteger(lastEntry.through)&&lastEntry.through>=0){
    return frontier(id).last>lastEntry.through
  }
  return false
}

export function mixedBatch(id,{anyRequest=false}={}){
  const steps=loadCanonicalSteps(id)
  const last=steps.findLast(r=>r.type==='PLANNER_RESPONSE'||r.type==='USER_INPUT')
  if(!last||last.type!=='PLANNER_RESPONSE'||!Array.isArray(last.tool_calls)||(!anyRequest&&last.tool_calls.length<2))return false
  const isSwitch=last.tool_calls.some(t=>{
    if(t.name==='new_context')return true
    if(t.name!=='call_mcp_tool')return false
    let a=t.args??t.arguments
    if(typeof a==='string'){try{a=JSON.parse(a)}catch{return false}}
    return a?.ServerName==='exp_relay'&&a?.ToolName==='new_context'
  })
  if(!isSwitch)return false
  if(anyRequest)return true
  const returns=steps.filter(r=>r.step_index>last.step_index&&(r.type==='GENERIC'||r.source==='TOOL'))
  return returns.length<last.tool_calls.length
}
