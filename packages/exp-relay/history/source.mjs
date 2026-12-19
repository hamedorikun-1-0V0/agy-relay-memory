// Read the active trajectory. No writes, no RPCs and no dependency on relay write/RPC modules.
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {BRAIN_DIR,sessionDirOf,loadSessionMeta,clip,formatLocalTimestamp} from '../lib/paths.mjs'
import {parseWindowRows} from '../lib/transcript.mjs'
import {resolveHistoryChain} from '../lib/lineage.mjs'

export const core={BRAIN_DIR,sessionDirOf,loadSessionMeta,clip,formatLocalTimestamp,parseWindowRows,resolveHistoryChain}
export {formatLocalTimestamp}
export const digest=raw=>createHash('sha256').update(raw).digest('hex')
export const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const sameRelPath=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b

export function decode(v){
  if(typeof v!=='string')return v
  try{return JSON.parse(v)}catch{return v}
}
export function failure(code,msg){throw Object.assign(Error(msg),{code})}

let _dirCache={dir:'',mtimeNs:-1n,ids:[],shortFn:null}
function refreshDirCache(){
  try{
    const st=fs.statSync(BRAIN_DIR,{bigint:true})
    if(_dirCache.dir===BRAIN_DIR&&_dirCache.mtimeNs===st.mtimeNs)return _dirCache
    const ids=fs.readdirSync(BRAIN_DIR,{withFileTypes:true})
      .filter(x=>x.isDirectory()&&UUID.test(x.name))
      .map(x=>x.name)
    _dirCache={dir:BRAIN_DIR,mtimeNs:st.mtimeNs,ids,shortFn:null}
    return _dirCache
  }catch{
    return {dir:BRAIN_DIR,mtimeNs:-1n,ids:[],shortFn:null}
  }
}

export function shortener(ids) {
  if(ids===_dirCache.ids&&_dirCache.shortFn)return _dirCache.shortFn
  const ordered=[...new Set(ids)].sort()
  const prefixes=new Map()
  for(const [i,id] of ordered.entries()){
    let n=8
    while(n<id.length&&(ordered[i-1]?.startsWith(id.slice(0,n))||ordered[i+1]?.startsWith(id.slice(0,n))))n++
    prefixes.set(id,id.slice(0,n))
  }
  const fn=ref=>{
    const at=ref.indexOf('#')
    return at<0?ref:(prefixes.get(ref.slice(0,at))??ref.slice(0,at))+ref.slice(at)
  }
  if(ids===_dirCache.ids)_dirCache.shortFn=fn
  return fn
}

export function directoryIds(){
  return [...refreshDirCache().ids]
}

export function cachedDirectoryShortener(){
  const c=refreshDirCache()
  return shortener(c.ids)
}

export function filesFor(id){
  if(!UUID.test(id))failure('BAD_SESSION','需要会话 UUID')
  const dir=path.join(BRAIN_DIR,id,'.system_generated','logs')
  const paths=['transcript_full.jsonl','transcript.jsonl'].map(name=>path.join(dir,name))
  const stamps=[]
  for(const p of paths) {
    try {
      const st=fs.statSync(p,{bigint:true})
      const relReal=path.relative(fs.realpathSync(BRAIN_DIR),fs.realpathSync(p))
      const relExpected=path.relative(BRAIN_DIR,p)
      if(!st.isFile()||!sameRelPath(relReal,relExpected))
        failure('OUT_OF_SCOPE','日志位置与源会话不符')
      stamps.push([st.ino,st.size,st.mtimeNs,st.ctimeNs].join(':'))
    } catch(e) {if(e.code!=='ENOENT')throw e; stamps.push('')}
  }
  const full=stamps[0]?paths[0]:null
  const compact=stamps[1]?paths[1]:null
  return {full,compact,stamp:stamps.join('|')}
}
function readText(file){
  return new TextDecoder('utf-8',{fatal:true}).decode(fs.readFileSync(file))
}
export function trajectory(source,files=filesFor(source.id)){
  const file=files.full??files.compact
  if(!file)failure('NO_LOG','此源会话无可读日志 '+source.id)
  const lines=readText(file).split(/\r?\n/)
  const issues=[],past=[],rows=new Map()
  let peer
  for(let i=0;i<lines.length;i++){
    const raw=lines[i]
    if(!raw.trim())continue
    let entry
    try{entry=JSON.parse(raw)}catch{
      // Only accept a NUL-prefixed line if both original tails are identical.
      if(files.full&&files.compact&&/^\x00+/.test(raw)) {
        peer??=readText(files.compact).split(/\r?\n/)
        const text=raw.replace(/^\x00+/,'')
        if(text===peer[i]?.replace(/^\x00+/,'')){
          try{entry=JSON.parse(text);issues.push({line:i+1,reason:'NUL_VERIFIED'})}catch{}
        }
      }
      if(!entry){issues.push({line:i+1,reason:'INVALID_JSON'});continue}
    }
    const step=Number(entry?.step_index)
    if(entry?.step_index==null||!Number.isSafeInteger(step)||step<0){
      issues.push({line:i+1,reason:'NO_STEP'});continue
    }
    entry.step_index=step
    if(entry.type==='USER_INPUT'||rows.has(step)){
      for(const [k,old] of rows)if(k>=step){
        past.push({step:k,line:old.line,rev:old.rev,replacedAt:i+1})
        rows.delete(k)
      }
    }
    rows.set(step,{entry,line:i+1,rev:digest(raw).slice(0,20)})
  }
  const steps=[...rows.values()].map(o=>o.entry).sort((a,b)=>a.step_index-b.step_index)
  // Keep gaps as intervals, including very sparse step numbers.
  const gaps=[],runs=[]
  let prev=-1
  for(const e of steps){
    const n=e.step_index
    if(n>prev+1)gaps.push([prev+1,n-1])
    if(!runs.length||n!==prev+1)runs.push([])
    runs.at(-1).push(e)
    prev=n
  }
  const stamp=filesFor(source.id).stamp
  if(stamp!==files.stamp)failure('CHANGING_LOG','日志正在更新，请重试')
  return {source,filename:path.basename(file),compactOnly:!files.full,issues,gaps,rows,past,steps,runs,stamp,
    size:fs.statSync(file).size}
}
export function loadWindow(source,files){
  const data=trajectory(source,files)
  const win=Number(source.window?.split('W').at(-1))||Number(loadSessionMeta(source.id).window)||1
  const parsed=data.runs.flatMap(steps=>parseWindowRows(source.id,win,{steps,includeTaskResults:true}))
  return {...data,parsed}
}
export function summary(data){
  const notes=[]
  if(data.compactOnly)notes.push('仅有简版日志')
  for(const item of data.issues.slice(0,3))notes.push('L'+item.line+(item.reason==='NUL_VERIFIED'?' 前导空字节，双份尾段一致':' 无法解析记录'))
  if(data.issues.length>3)notes.push('另 '+(data.issues.length-3)+' 行异常')
  if(data.gaps.length)notes.push('空号 '+data.gaps.slice(0,4).map(([a,b])=>a===b?a:a+'..'+b).join('、')+(data.gaps.length>4?' 等':''))
  return notes.join('，')
}
