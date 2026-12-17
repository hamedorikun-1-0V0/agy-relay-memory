// A change is a link between two human messages. A quote narrows its
// scope without deleting the rest of the source or rewriting another note.
import fs from 'node:fs'
import {join} from 'node:path'
import {core,failure} from './source.mjs'
import {appendLine,sourceBook} from './evidence.mjs'
const file=id=>join(core.sessionDirOf(id),'revokes.jsonl')
function human(book,owner,token,legacy){
  if(!token||String(token).includes('/')&&!/\/text@[a-f0-9]{20}(?:\+\d+)?$/.test(token))
    failure('HUMAN_REQUIRED','需要用户发言的编号或原话 ref')
  const x=book.resolve(owner,token,{legacy})
  if(x.item.role!=='user')failure('HUMAN_REQUIRED','引用不是用户原话。先用 history 的 context=users 核对。')
  if(x.revised&&!x.pinned&&!legacy)failure('VERSION_REQUIRED','已编辑过这一步，请传有效原话的版本 ref')
  return x
}
function verify(book,id,input,write=false){
  const target=human(book,id,input.targetRef||input.target,!write&&!input.targetRef)
  let by=input.byRef??input.byStep
  if(write&&by==null){
    const latest=book.window(id).parsed.findLast(r=>r.isHuman)
    if(!latest)failure('NO_CHANGE_SOURCE','本窗没有可以确认改变的真人发言')
    by=latest.step
  }
  if(by==null)failure('NO_CHANGE_SOURCE','缺少改变依据')
  const newer=human(book,id,String(by),!write&&!input.byRef)
  if(newer.item.sid!==id||target.item.sid===id&&newer.item.step<=target.item.step)
    failure('BAD_ORDER','依据必须是本窗口内、晚于原决定的真人发言')
  if(input.byStep!=null&&input.byStep!==newer.item.step)failure('BAD_ORDER','by_step 和依据 ref 不一致')
  const quote=input.quote
  if(quote!=null){
    if(typeof quote!=='string'||!quote.trim())failure('BAD_QUOTE','局部变更需提供非空目标原文')
    const start=target.item.value.indexOf(quote)
    if(start<0||start!==target.item.value.lastIndexOf(quote))failure('BAD_QUOTE','目标片段需要在原话中原样出现且只出现一次')
  }
  return {target,newer}
}
export function appendChange(id,args){
  const book=sourceBook()
  const byStep=args.by_step
  if(byStep!=null&&(!Number.isSafeInteger(byStep)||byStep<0))failure('BAD_STEP','by_step 应为当前窗口的非负步号')
  const {target,newer}=verify(book,id,{target:args.target,byRef:args.by_ref,byStep,quote:args.quote},true)
  const rec={version:1,owner:id,target:target.alias,targetRef:target.item.ref,
    byStep:newer.item.step,byRef:newer.item.ref,reason:String(args.reason??'').trim(),
    ...(args.quote!=null?{quote:args.quote}:{}),ts:Date.now()}
  fs.mkdirSync(core.sessionDirOf(id),{recursive:true})
  appendLine(file(id),rec)
  return rec
}
// Only the verified shared prefix can represent the same event in a child.
// Full refs remain those of the author even when its printed W number changed.
function equivalents(book,nodes,item){
  const matches=new Map([[item.ref,{sid:item.sid,step:item.step}]])
  for(const node of nodes){
    const id=node.s.id
    const bound=from=>from===id?Infinity:node.bounds?.[from]??-1
    if(bound(item.sid)<item.step)continue
    for(const other of [id,...node.ancestors]){
      if(other===item.sid||bound(other)<item.step)continue
      try{
        const alt=book.resolve(other,String(item.step)).item
        if(alt.role==='user'&&alt.value===item.value&&Number.isFinite(item.time)&&alt.time===item.time)
          matches.set(alt.ref,{sid:other,step:alt.step})
      }catch{ /* no verified alias */ }
    }
  }
  return matches
}
export function readChanges(id){
  const byRef=new Map(),revokeList=[],revokedKeys=new Set(),unresolved=[]
  const rawChain=core.resolveHistoryChain(id)
  const nodes=rawChain.map(n=>({s:{id:n.conversationId},name:(n.scope||'')+'W'+n.window,
    window:n.window,ancestors:n.forkAncestors||[],bounds:n.forkBounds}))
  let book
  for(const node of nodes){
    const copied=new Set()
    for(const owner of [...node.ancestors].reverse().concat(node.s.id)){
      const path=file(owner)
      if(!fs.existsSync(path))continue
      const prior=new Set(copied)
      const limit=owner===node.s.id?Infinity:node.bounds[owner]
      const raw=fs.readFileSync(path,'utf8').split(/\r?\n/)
      for(const [i,line] of raw.entries()){
        if(!line.trim()||prior.has(line.trim()))continue
        copied.add(line.trim())
        try{
          const rec=JSON.parse(line)
          if(owner!==node.s.id&&(!Number.isInteger(rec.byStep)||rec.byStep>limit))continue
          if(rec.owner&&rec.owner!==owner)failure('OWNER_MISMATCH','撤销依据的源窗口不一致')
          if(rec.version===1&&(!rec.targetRef||!rec.byRef))failure('MISSING_REF','撤销记录缺少版本')
          book??=sourceBook()
          const {target,newer}=verify(book,owner,rec)
          const map=equivalents(book,nodes,target.item)
          const match=nodes.find(n=>[...map.values()].some(t=>t.sid===n.s.id))
          const alias=match?match.name+':'+target.item.step:null
          const value={...rec,target:alias??target.item.ref,targetRef:target.item.ref,byRef:newer.item.ref,
            owner,ownerWindow:node.window,line:i+1,legacy:!rec.targetRef}
          revokeList.push(value)
          if(alias&&!rec.quote)revokedKeys.add(alias)
          for(const ref of map.keys()){
            if(!byRef.has(ref))byRef.set(ref,[])
            byRef.get(ref).push(value)
          }
        }catch(e){unresolved.push({owner,line:i+1,issue:e.code??'INVALID',reason:e.message})}
      }
    }
  }
  return {byRef,revokeList,revokedKeys,unresolved}
}
