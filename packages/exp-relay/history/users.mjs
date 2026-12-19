// Adjacent human turns in a single, explicitly selected branch. No semantic
// inference. Never follow relayedToId: a source can have multiple descendants.
import {core,failure,formatLocalTimestamp,summary} from './source.mjs'
import {readChanges} from './changes.mjs'

const brief=(text,n=164)=>{
  const s=String(text??'').replace(/\s+/gu,' ').trim()
  return s.length>n?s.slice(0,n-Number(/[\uDC00-\uDFFF]/.test(s[n])))+'…':s
}
function anchor(c,obj,args) {
  const explicit=args.chain_end!=null?c.source(args.chain_end).id:null
  if(c.chainOnly&&explicit&&explicit!==c.base)failure('END_CONFLICT','链内以当前会话为终点，不可另指定其他窗口')
  // A relative ref can already have a session_id as its chain anchor.
  const base=explicit||c.base||args.session_id||obj.sid
  const chain=c.chain(base)
  const index=chain.findIndex(n=>n.s.id===obj.sid)
  if(index<0)failure('OUT_OF_CHAIN','出处不属于选定终点的历史分支。请核实当前会话或单独读取源记录。')
  return {base,chain,index}
}
export function changeText(c,changes,item) {
  const marks=changes?.byRef?.get(item.ref)??[]
  return marks.map(x=>'有后续变更'+(x.quote?'（仅原句片段“'+brief(x.quote,68)+'”）':'')+
    (x.byRef?' · 后续原话 ref='+c.short(x.byRef):'')+(x.reason?' · '+brief(x.reason,90):'')).join(' / ')
}
export function changeScope(c,obj,args){
  const scope=anchor(c,obj,args)
  return {...scope,changes:readChanges(scope.base)}
}
// Keep ordinary reads inexpensive. Links to the preceding answer let a short
// reply be checked without copying a whole proposal into each preview.
export function userContext(c,obj,args,scope) {
  const count=args.following??1
  if(!Number.isInteger(count)||count<1||count>3)failure('BAD_FOLLOWING','following 只能为 1 至 3')
  const {base,chain,index,changes}=scope
  const issues=new Set(),books=new Map()
  function page(i){
    if(books.has(i))return books.get(i)
    const node=chain[i],id=node.s.id
    let w
    try{w=c.window(id)}catch(e){
      if(e.code!=='NO_LOG')throw e
      issues.add(node.name+' 原记录不可读，未越过此窗查找')
      books.set(i,null)
      return null
    }
    const cutoff=i===chain.length-1?Infinity:(core.loadSessionMeta(id).relayedAt??Infinity)
    const visible=r=>{
      const t=Date.parse(w.rows.get(r.step)?.entry.created_at)
      return !Number.isFinite(cutoff)||!Number.isFinite(t)||t<=cutoff
    }
    const users=w.parsed.filter(r=>r.isHuman&&visible(r))
    const value={node,w,users,visible}
    books.set(i,value)
    return value
  }
  const home=page(index)
  if(!home||!home.visible(obj))failure('AFTER_RELAY','此记录在交接之后，不用于补充当前分支的原话。可单独读取源会话。')
  const neighbors=[]
  for(const dir of [-1,1]){
    let left=dir<0?1:count
    for(let i=index;i>=0&&i<chain.length&&left;i+=dir){
      const book=page(i)
      if(!book)break
      const {node,w,users}=book
      const lo=i===index&&dir>0?obj.step:-1,hi=i===index&&dir<0?obj.step:Infinity
      const items=users.filter(r=>r.step>lo&&r.step<hi)
      const selected=dir<0?items.slice(-left):items.slice(0,left)
      const min=dir<0&&selected.length?selected[0].step:lo
      const max=dir>0&&selected.length===left?selected.at(-1).step:hi
      const gaps=w.gaps.filter(([a,b])=>b>min&&a<max)
      if(gaps.length||w.issues.length||w.compactOnly)issues.add(node.name+' '+summary({...w,gaps}))
      for(const r of selected)neighbors.push({dir,book,r})
      left-=selected.length
    }
  }
  const heading='前后真人发言 · 截至 '+chain.at(-1).name+'（'+base+'）。相邻仅表示顺序，需核对话题和条件。'
  const lines=[heading]
  if(!c.base&&!args.chain_end&&!args.session_id)lines.push('仅沿源会话及其前史查找。跨窗看后续时，传 chain_end 指定后续会话。')
  for(const issue of issues)lines.push('  范围提示 '+issue)
  function preceding(book,r){
    const prev=book.w.parsedMap.get(r.step-1)
    if(!prev?.isFinalReply||prev.role!=='assistant'||prev.isRelayFarewell||!book.visible(prev))return
    const item=book.w.byStep.get(prev.step)?.find(x=>x.field==='text')
    if(item)lines.push('    前一步助手答复 ref='+c.short(item.ref))
  }
  if(obj.role==='user')preceding(home,obj)
  for(const {dir,book,r} of neighbors){
    const u=book.w.byStep.get(r.step)?.find(x=>x.field==='text'&&x.role==='user')
    if(!u)failure('MISSING_HUMAN','原话缺少可核对的正文出处')
    const warning=changeText(c,changes,u)
    const ts=formatLocalTimestamp(u.time)
    lines.push('  '+(dir<0?'前一条':'后续发言')+' #'+book.node.name+':'+u.step+(ts?' ['+ts+']':'')+' ref='+c.short(u.ref)+' '+brief(u.value))
    if(warning)lines.push('    '+warning)
    preceding(book,r)
  }
  if(!neighbors.some(n=>n.dir>0))lines.push('  已查范围内没有更晚的真人发言。')
  else if(count===1)lines.push('  需要更多后续可传 following=3，或用下一条的 ref 继续。')
  return lines
}
