// Resolve every shorthand relative to the note's author. Persist full typed,
// versioned addresses. This module never follows a descendant or a guessed user.
import fs from 'node:fs'
import {Corpus} from './records.mjs'
import {core,digest,failure} from './source.mjs'

export const names={text:'记录',confirmed_decisions:'决定',open_proposals:'候选',dead_ends:'排除项',
  open_questions:'未解疑问',next_step:'下一步',done_when:'验收条件',evidence:'完成证据',through:'覆盖点'}
export const actor={user:'用户原话',assistant:'助手',tool:'工具',relay:'交接引导',metadata:'系统记录',other_input:'其他输入'}
export const noteId=(id,seq,line,raw)=>id+'#S'+seq+'.'+line+'@'+digest(raw).slice(0,20)
export function appendLine(path,obj){
  // Never round-trip existing JSONL, including old schema, blank or malformed lines.
  const fd=fs.openSync(path,'a+')
  try{
    const size=fs.fstatSync(fd).size,tail=Buffer.alloc(1)
    if(size)fs.readSync(fd,tail,0,1,size-1)
    fs.appendFileSync(fd,(size&&tail[0]!==10?'\n':'')+JSON.stringify(obj)+'\n','utf8')
  }finally{fs.closeSync(fd)}
}
export function references(e){
  const tokens=[]
  for(const field of Object.keys(names)){
    if(field==='through'||field==='evidence')continue
    // A GitHub issue such as #690 in a general progress note isn't a user
    // citation. Retain legacy bare numbers in the decision field only.
    const re=/(?<![\w-])(?:[0-9a-f-]{8,36}#\d+\/(?:text|output|terminal|record|calls|input\.[1-9]\d*(?:\.[a-z_]\w*)?)@[0-9a-f]{20}(?:\+\d+)?|#(?:F\d+)?W\d+:(?:\d+|user)|#\d+)(?![\w/@])/gi
    const val=e[field]
    if(Array.isArray(val)){
      for(const [itemIndex,part] of val.entries()){
        for(const m of String(part??'').matchAll(re)){
          if(/^#\d+$/.test(m[0])&&field!=='confirmed_decisions')continue
          tokens.push({field,itemIndex,offset:m.index,token:m[0]})
        }
      }
    }else{
      for(const m of String(val??'').matchAll(re)){
        if(/^#\d+$/.test(m[0])&&field!=='confirmed_decisions')continue
        tokens.push({field,offset:m.index,token:m[0]})
      }
    }
  }
  for(const [offset,step] of (Array.isArray(e.evidence)?e.evidence:[]).entries()){
    tokens.push({field:'evidence',offset,token:'#'+step})
  }
  return tokens
}
export function sourceBook(){
  const c=new Corpus()
  const chain=id=>c.chain(id)
  const windows=new Map()
  function window(id) {
    if(!windows.has(id))windows.set(id,c.window(id))
    return windows.get(id)
  }
  function resolve(owner,raw,{through,legacy=false}={}){
    const token=String(raw??'').trim().replace(/\+\d+$/,'')
    const ref=/^#?\d+$/.test(token)?owner+'#'+token.replace(/^#/,''):token
    if(/:user$/i.test(ref))failure('NO_NUMBER','缺少具体步号')
    const {s,step,field}=c.bind(ref,owner)
    if(!chain(owner).some(n=>n.s.id===s.id))failure('OUT_OF_CHAIN','原位置不在写入者的分支')
    if(s.id===owner&&Number.isInteger(through)&&step>through)failure('AFTER_NOTE','原位置晚于记录覆盖点')
    const w=window(s.id)
    const row=w.rows.get(step)
    const revised=w.past.some(r=>r.step===step)
    if(legacy&&revised&&!field)failure('UNPINNED_EDIT','旧笔记没有版本，同号记录已经改写')
    // Use the same resolver as both public read tools, including REPLACED.
    const item=c.resolve(ref,{base:owner}).item
    if(row?.rev!==item.rev)failure('CHANGING_LOG','日志在核对期间变化，请重试')
    const node=chain(owner).find(n=>n.s.id===s.id)
    const until=node.s.id===owner?Infinity:core.loadSessionMeta(s.id).relayedAt
    if(Number.isFinite(until)&&item.time>until)failure('AFTER_RELAY','该步骤在父窗交接之后')
    return {item,revised,pinned:!!field,alias:node.name+':'+step}
  }
  // The author id and the exact token location bind each occurrence, even
  // when the same step appears twice, or when two fields use the same source.
  function inspect(owner,e,{write=false}={}){
    const saved=e.provenance
    const legacy=!write&&!saved
    const sourceOK=!saved||saved.version===1&&saved.owner===owner
    const raw=references(e)
    if(Number.isInteger(e.through))raw.push({field:'through',offset:0,token:'#'+e.through})
    const items=raw.map((token,i)=>{
      const old=saved?.items?.[i]
      try{
        if(!sourceOK)failure('OWNER_MISMATCH','写入来源与当前文件不符')
        if(saved&&(!old||old.token!==token.token||old.field!==token.field||old.offset!==token.offset||(old.itemIndex??null)!==(token.itemIndex??null)))
          failure('NOTE_CHANGED','笔记内容或引用位置发生变化')
        if(old&&!old.ref)failure(old.code??'UNRESOLVED',old.problem||'登记时未定位')
        const {item}=resolve(owner,old?.ref??token.token,{through:e.through,legacy})
        if(old&&item.ref!==old.ref)failure('VERSION_CONFLICT','原出处与现在不一致')
        return {...token,ref:item.ref,line:item.line,role:item.role,fieldName:item.field,
          ...(item.isError||item.browserOk===false||item.exitCode!=null&&item.exitCode!==0?{failed:true}:{}),
          ...(item.taskId&&item.field==='output'?{launch:true}:{})}
      }catch(err){
        return {...token,...(old?.ref?{originalRef:old.ref}:{}),code:err.code||'UNRESOLVED',problem:err.message}
      }
    })
    return {version:1,owner,items}
  }
  return {c,window,chain,resolve,inspect,short:r=>c.short(r)}
}
export function warnings(info,e){
  const values=[]
  const hasDecisions=Array.isArray(e.confirmed_decisions)?e.confirmed_decisions.length>0:Boolean(String(e.confirmed_decisions??'').trim())
  if(hasDecisions&&!info.items.some(i=>i.field==='confirmed_decisions'&&i.role==='user'))
    values.push('决定栏未定位到真人原话，保留为待核对的前任笔记')
  for(const v of info.items){
    if(v.problem)values.push(names[v.field]+' '+v.token+' '+v.problem)
    else if(v.field==='confirmed_decisions'&&v.role!=='user')
      values.push(v.token+' 指向'+(actor[v.role]||v.role)+'，仅能作线索。用 history read 的 context=users 查前后原话')
  }
  return values
}
