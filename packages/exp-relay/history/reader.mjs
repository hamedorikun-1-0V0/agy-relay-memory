import {Corpus} from './records.mjs'
import {mediaLines} from '../lib/transcript.mjs'
import {failure,formatLocalTimestamp} from './source.mjs'
import {changeScope,changeText,userContext} from './users.mjs'

export const readSchema={
  ref:{type:'string',description:'原样复制搜索项的 ref，含字段、版本和可选 +偏移。也可用源 UUID#步号。相对 Wn:步号 或 F1Wn:步号 需指定所属会话。'},
  field:{type:'string',enum:['text','body','input','output','terminal','calls','record','artifact'],description:'默认按出处。input 看调用入参，artifact 仅显式开宿主指向的独立输出。'},
  ordinal:{type:'integer',description:'读取发起步的第几条调用，从 1 开始，配合 field=input。'},
  key:{type:'string',description:'调用参数的原始字符串字段，如 CommandLine、Path。'},
  offset:{type:'integer',description:'在当前字段内续读的 UTF-16 偏移，优先直接复制续读 ref。'},
  length:{type:'integer',description:'单段长度，默认 4500，最多 20000。'},
  context:{type:'string',enum:['step','adjacent','window','users'],description:'step 原步，adjacent 前后各一步，window 前 2 后 6 步，users 前后真人发言与助手提案入口。'},
  following:{type:'integer',minimum:1,maximum:3,description:'context=users 时附后续几次真人发言，默认一次。'},
  chain_end:{type:'string',description:'全局读取旧出处时，指定后续会话 UUID 作为回查终点。链内自动取当前会话。'}
}
export const fieldSchema={type:'string',enum:['all','text','input','output','terminal'],description:'搜索范围。text 发言、input 调用入参、output 工具返回、terminal 后台终态。'}
export const searchSchema={
  match:{type:'string',enum:['all','any','literal'],description:'指定明确匹配时，按同一字段内全词、任一词或连续原文检索。省略保留原搜索逻辑。'},
  cursor:{type:'string',description:'保持原查询条件，复制上一页的 cursor 继续。'}
}
export function openRef(c,x) {
  return c.short(x.ref)+(x.offset?'+'+x.offset:'')
}
const fieldNames={text:'发言',output:'工具返回',terminal:'任务终态',calls:'调用清单',input:'调用入参',record:'位置',artifact:'另存输出'}
const relation={input:'入参',output:'返回',member:'本步调用',within:'所属发言或调用清单',launch:'启动',terminal:'终态',previous:'前一记录',next:'后一记录',arguments:'全部入参',preview:'原预览'}
function caption(c,l){
  const reason=[]
  if(l.via)reason.push('经 '+c.short(l.via))
  if(l.basis==='task-id')reason.push('任务号一致')
  if(l.basis?.association){
    reason.push(l.basis.groupSize>1?'同批 '+l.basis.groupSize+' 条，按顺序推定':'按调用队列推定')
    if(l.basis.pathHint==='mentions-this')reason.push('提及同一路径')
  }
  return (relation[l.kind]||l.kind)+' ref='+c.short(l.ref)+(reason.length?'（'+reason.join('，')+'）':'')
}
function shortContext(c,obj,context) {
  if(!context||context==='step')return []
  if(!['adjacent','window'].includes(context))failure('INVALID_CONTEXT','context 只支持 step、adjacent 和 window')
  const rows=c.window(obj.sid).byStep
  const lines=[]
  for(let step=Math.max(0,obj.step-(context==='adjacent'?1:2));step<=obj.step+(context==='adjacent'?1:6);step++){
    if(step===obj.step)continue
    const row=rows.get(step)?.find(x=>!x.ordinal)
    if(!row)continue
    const excerpt=Array.from(row.value.slice(0,320).replace(/\s+/g,' ')).slice(0,148).join('')
    const ts=formatLocalTimestamp(row.time)
    lines.push('  相邻 #'+step+(ts?' ['+ts+']':'')+' '+row.role+' ref='+c.short(row.ref)+' '+excerpt+(row.value.length>148?'…':''))
  }
  return lines
}
export function readObject(c,args) {
  let ref=String(args.ref??'').trim()
  const base=args.conversation_id||args.session_id||c.base
  if(!ref&&args.step!=null)ref=String(args.step)
  if(/^#?\d+$/.test(ref)){
    if(!base)failure('BASE_REQUIRED','单独的步号需要所属会话')
    const step=ref.replace(/^#/,'')
    ref=args.window!=null?'W'+args.window+':'+step:base+'#'+step
  }
  if(!ref)failure('REF_REQUIRED','请提供 ref 或步号')
  const combined=/^(.+)\+(\d+)$/.exec(ref)
  if(combined&&args.offset!=null&&Number(args.offset)!==+combined[2])
    failure('OFFSET_CONFLICT','出现两个不同的起点，请只传完整 ref')
  if(combined)ref=combined[1]
  const offset=combined?Number(combined[2]):Number(args.offset??0)
  const supplied=Number(args.length??args.max_chars??4500)
  if(!Number.isSafeInteger(supplied)||supplied<=0)failure('INVALID_LENGTH','length 应为正整数')
  const length=Math.max(2,Math.min(20000,supplied))
  let field=args.field, ordinal=args.ordinal
  const bound=c.bind(ref,base)
  if(args.session_id&&ref.includes('#')&&!/^#?(?:F\d+)?W/i.test(ref)&&c.source(args.session_id).id!==bound.s.id)
    failure('SOURCE_CONFLICT','来源编号与 session_id 不同，请只传搜索返回的完整 ref')
  if(bound.field){
    if(field==='artifact'&&['output','terminal'].includes(bound.field)){
      c.resolve(ref,{base})
      if(offset)failure('OFFSET_CONFLICT','日志偏移不能作为文件偏移，请用原步从头打开 artifact')
      ref=bound.s.id+'#'+bound.step
    } else if(field==='input'&&['output','terminal'].includes(bound.field)){
      if(offset)failure('OFFSET_CONFLICT','请使用入参本身的 ref，不要沿用返回正文的偏移')
      c.resolve(ref,{base})
      ref=bound.s.id+'#'+bound.step
    } else if(field===bound.field||field==='body'||field==='input'&&bound.field.startsWith('input.'))field=undefined
  } else if(field==='text'&&args.action==='read')field='body' // pre-existing history API
  if(args.key!=null){
    if(combined)failure('FIELD_CONFLICT','选择单一参数时请从入参本身开始，不能沿用另一个字段的偏移')
    const resolved=c.resolve(ref,{base,field:bound.field?field:field??'input',ordinal}).item
    ref=c.argument(resolved,args.key).ref
    field=undefined; ordinal=undefined
  }
  const obj=c.read(ref,{base,field,ordinal,offset,length})
  if(args.full===true&&obj.next&&obj.field!=='artifact') {
    const part=c.resolve(obj.ref).item
    const all=part.field==='calls'?JSON.stringify(c.window(part.sid).rows.get(part.step).entry.tool_calls):part.value
    obj.body=all.slice(offset);obj.end=all.length;obj.next=null
  }
  return obj
}
export function renderRead(c,args) {
  if(args.following!=null&&args.context!=='users')failure('BAD_FOLLOWING','following 需配合 context=users')
  const obj=readObject(c,args)
  const where=obj.window?'#'+obj.window+':'+obj.step:'Step '+obj.step
  const alias=obj.window?c.chain(c.base).filter(n=>n.scope&&n.window===Number(obj.window.slice(1))).map(n=>n.name+':'+obj.step):[]
  const kind=fieldNames[obj.field.split('.')[0]]??obj.field
  const ts=formatLocalTimestamp(obj.time)
  const head=[where+' ['+obj.role+(obj.tool?':'+obj.tool:'')+'] '+kind,
    ...(ts?[ts]:[]),
    'ref='+c.short(obj.ref),'源 '+obj.sid+' '+obj.filename+' L'+obj.line,
    '共 '+obj.total+' 字符（显示 '+obj.offset+'..'+obj.end+'）']
  if(obj.next)head.push('续读 ref='+openRef(c,obj.next)+' 或原 ref 去掉 +偏移后传 offset: '+obj.end)
  else head.push('已读完')
  const lines=[head.join(' | ')]
  if(obj.notice)lines.push('日志提示 '+obj.notice)
  if(obj.reason==='USER_WITHOUT_TEXT'||(obj.role==='user'&&!obj.total))lines.push('用户消息正文为空。')
  if(obj.media?.length)lines.push(...mediaLines(obj.media,where))
  if(alias.length)lines.push('当前分支。分叉前同号 '+alias.join('、'))
  if(obj.hasPriorRevision)lines.push('该步有历史版本，显示当前有效记录。')
  if(obj.origin)lines.push('由 '+c.short(obj.origin)+' 追到 '+caption(c,obj.link))
  if(obj.taskStatus)lines.push('任务状态 '+obj.taskStatus+'，退出码 '+(obj.exitCode??'未记录'))
  if(obj.taskId&&obj.field==='output')lines.push('后台启动 '+obj.taskId+(obj.links.some(l=>l.kind==='terminal')?'':'，本窗尚未定位终态'))
  if(obj.interveningGaps?.length)lines.push('跨空号 '+obj.interveningGaps.join('、')+' 按同一任务编号核对。')
  if(obj.isError)lines.push('工具记录标记为失败，请核对原文。')
  if(obj.browserOk!=null)lines.push('浏览器返回 ok='+obj.browserOk+' '+(obj.browserErrorCode||''))
  if(obj.browserIncomplete)lines.push('浏览器返回未完整解析。')
  if(obj.reason==='CALLS_ONLY')lines.push('纯工具调用，仅证明发起。结果见相应返回。')
  if(obj.reason==='NO_DIALOGUE_OR_TOOL_FIELD')lines.push(obj.type+' 没有可用的对话或任务结果。')
  if(obj.reason&&/UNPAIRED|UNLINKED|MULTIPLE/.test(obj.reason))lines.push('关联未确认 '+obj.reason)
  if(obj.file)lines.push('另存原文 steps/'+obj.file.step+'/output.txt。读取时用 ref='+c.short(obj.ref)+' 和 field=artifact。')
  if(obj.field==='artifact')lines.push('独立文件 steps/'+obj.ownerStep+'/output.txt，'+
    (obj.verification==='location-only'?'原日志仅有位置，未比对旧内容':'已核对预览首尾和字节数'))
  for(const l of obj.links)lines.push('  '+caption(c,l))
  const scope=obj.role==='user'||args.context==='users'||args.chain_end!=null?changeScope(c,obj,args):null
  if(obj.role==='user'){
    const mark=changeText(c,scope.changes,obj)
    if(mark)lines.push(mark)
  }
  if(args.context==='users')lines.push(...userContext(c,obj,args,scope))
  else lines.push(...shortContext(c,obj,args.context))
  if(obj.body)lines.push('--- 原记录 ---',obj.body)
  return lines.join('\n')
}
export function readByRef(args) {
  return renderRead(new Corpus(),args)
}
