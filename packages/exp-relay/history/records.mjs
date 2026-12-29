import assert from 'node:assert/strict'
import {core,digest,decode,UUID,shortener,directoryIds,cachedDirectoryShortener,filesFor,loadWindow,failure,summary} from './source.mjs'
import {attachment,readAttachment} from './attachment.mjs'
export function idOf(sid,step,field,rev) {
  const identity=sid+'#'+step+'/'+field
  return identity+'@'+digest(identity+'@'+rev).slice(0,20)
}
const argText=tc=>typeof tc.args==='string'?tc.args:JSON.stringify(tc.args??tc.arguments??{})
const normal=s=>String(s??'').replaceAll('\\','/').toLowerCase()
const roleName=r=>r.role==='user'&&!r.isHuman?(r.isHandoffSeed?'relay':'other_input'):r.role

export function indexWindow(data) {
  const s=data.source
  const fields=new Map(), byStep=new Map(), history=new Map()
  const parsed=new Map(data.parsed.map(r=>[r.step,r]))
  const launches=new Map()
  function add(e,field,role,value,extra={}) {
    const step=e.step_index,{line,rev}=data.rows.get(step)
    const ref=idOf(s.id,step,field,rev)
    assert.ok(!fields.has(ref))
    const rawTime=e.created_at||parsed.get(step)?.createdAt||''
    const item={sid:s.id,window:s.window,chain:s.chain,ref,step,line,rev,field,role,type:e.type,
      time:Date.parse(rawTime),value,links:[],...extra}
    fields.set(ref,item)
    byStep.get(step).push(item)
    return item
  }
  function link(x,y,kind,basis) {
    x.links.push({kind,ref:y.ref,basis})
    y.links.push({kind:kind==='input'?'output':'terminal',ref:x.ref,basis})
  }
  for(const entry of data.past)history.set(entry.step+'@'+entry.rev,entry)
  for(const e of data.steps){
    const step=e.step_index, r=parsed.get(step)
    byStep.set(step,[])
    if(r && r.role!=='tool') {
      add(e,'text',roleName(r),r.text,r.isHuman&&r.media?.length?{media:r.media}:{})
      // Existing /record citations for formerly unlabelled input remain readable.
      if(r.isHuman&&!r.text&&!e.tool_calls?.length)
        add(e,'record','metadata','',{reason:'USER_WITHOUT_TEXT',media:r.media})
    }
    const calls=Array.isArray(e.tool_calls)?e.tool_calls:[]
    for(const [i,tc] of calls.entries()){
      const args=decode(tc.args??tc.arguments)
      add(e,'input.'+(i+1),'tool',argText(tc),{tool:tc.name,ordinal:i+1,parallel:calls.length,
        path:args?.Path??args?.AbsolutePath??args?.TargetFile??''})
    }
    if(calls.length) {
      const individual=byStep.get(step).filter(c=>c.ordinal)
      const group=byStep.get(step).find(c=>c.field==='text')??add(e,'calls','metadata','',{reason:'CALLS_ONLY'})
      group.links=individual.map(c=>({kind:'member',ref:c.ref,basis:'same-record'}))
    }
    if(r?.role==='tool'&&r.tool==='task_result'){
      const task=add(e,'terminal','tool',r.text,{tool:r.tool,taskId:r.taskId,isError:r.isError})
      const same=launches.get(r.taskId)??[]
      const status=/^Task id "[^"\r\n]+" (finished|failed|was\s+(?:cancelled|canceled|killed|stopped|terminated))\b/i.exec(r.text)
      task.taskStatus=status?.[1]??'unknown'
      const code=/^Command exited with code (-?\d+)\b/m.exec(r.text)
      if(code)task.exitCode=Number(code[1])
      if(same.length===1&&status&&r.text.startsWith('Task id "'+r.taskId+'"')&&
         (r.launchStep==null||r.launchStep===same[0].step)){
        const launch=same[0]
        task.interveningGaps=data.gaps.filter(([a,b])=>b>launch.step&&a<step).map(([a,b])=>a===b?a:a+'..'+b)
        link(task,launch,'launch','task-id')
      } else task.reason=same.length>1?'MULTIPLE_LAUNCHES':'UNLINKED_TASK'
    }else if(r?.role==='tool'){
      const output=add(e,'output','tool',r.text,{tool:r.tool,isError:r.isError})
      if(r.tool==='webview_browser'){
        const browser=/^\[Browser Step (\d+)\]\r?\n(\{[^\r\n]*)/m.exec(r.text)
        if(browser&&Number(browser[1])===step){
          try{
            const result=JSON.parse(browser[2])
            if(typeof result.ok==='boolean')output.browserOk=result.ok
            if(typeof result.error?.code==='string')output.browserErrorCode=result.error.code
          }catch{output.browserIncomplete=true}
        }
      }
      const group=(byStep.get(r.plannerStep)??[]).filter(x=>x.ordinal)
      const choices=group.filter(c=>c.tool===r.tool&&c.value===r.argsRaw&&!c.links.length)
      if(choices.length){
        const call=choices[0]
        const paths=group.filter(x=>x.path&&normal(output.value).includes(normal(x.path)))
        const basis=choices.length>1?'repeated-arguments':group.length===1?'single-pending':'parallel-order'
        const edge={association:basis,groupSize:group.length,pathHint:paths.length===1?
          (paths[0]===call?'mentions-this':'mentions-other'):'unknown'}
        link(output,call,'input',edge)
      } else output.reason='UNPAIRED_OUTPUT'
      const task=/Tool is running as a background task with task id:\s*([^\s"]+)/.exec(output.value)
      // A quoted prior command in a file or a history tool is not a new launch.
      const top=/^(?:(?:Created|Completed) At:[^\r\n]*\r?\n)*Tool is running as a background task with task id:/.test(output.value)
      if(task && top && task[1]===s.id+'/task-'+step) {
        output.taskId=task[1]
        if(!launches.has(output.taskId))launches.set(output.taskId,[])
        launches.get(output.taskId).push(output)
      }else if(task)output.mentionedTask=task[1]
    }
    // Preserve an address for every active row, even ones without any exposed text.
    if(!byStep.get(step).length)add(e,'record','metadata','',{reason:'NO_DIALOGUE_OR_TOOL_FIELD'})
  }
  // Terminal notifications may carry no input themselves. Expose the exact
  // original call as a separate reference, via the task id and launch.
  for(const item of fields.values())if(item.field==='terminal') {
    const launch=fields.get(item.links.find(l=>l.kind==='launch')?.ref)
    const cmd=launch?.links.find(l=>l.kind==='input')
    if(cmd)item.links.push({kind:'input',ref:cmd.ref,via:launch.ref,basis:cmd.basis})
  }
  for(const item of fields.values())if(item.ordinal) {
    const group=byStep.get(item.step).find(x=>x.field==='text'||x.field==='calls')
    item.links.push({kind:'within',ref:group.ref,basis:'same-record'})
  }
  for(const x of fields.values())if(x.field==='output'||x.field==='terminal'){
    const step=x.field==='output'?x.step:fields.get(x.links.find(l=>l.kind==='launch')?.ref)?.step
    const file=attachment(x,step)
    if(file)x.file=file
  }
  return {...data,fields,byStep,history,parsedMap:parsed}
}

// Each call gets a fresh registry and branch view. Only unchanged, bounded
// windows may be reused between requests. The row tag is checked on every read.
const hot=new Map()
const MAX_CACHE_BYTES=24*1024*1024
let size=0
export class Corpus {
  constructor({base,chainOnly=false,ids}={}) {
    const defaultIds=ids==null?directoryIds():null
    this.ids=new Set(ids??defaultIds)
    this.short=ids==null?cachedDirectoryShortener():shortener(this.ids)
    this.anchors=new Map()
    this.base=base?.toLowerCase()
    this.chainOnly=chainOnly
    if(chainOnly&&!UUID.test(this.base??''))failure('BASE_REQUIRED','需要明确的当前会话 UUID')
  }
  windowLabel(id) {
    return (this.base&&this.chain(this.base).find(n=>n.s.id===id)?.name)||''
  }
  source(key) {
    const raw=String(key??'').trim().toLowerCase()
    if(!/^[a-f0-9-]{1,36}$/.test(raw))failure('BAD_SESSION','需要会话 UUID 或唯一前缀')
    const matches=UUID.test(raw)?[raw]:[...this.ids].filter(id=>id.startsWith(raw))
    if(!matches.length)failure('NO_SESSION','未找到源会话 '+raw)
    if(matches.length>1)failure('AMBIGUOUS_SOURCE','会话前缀不唯一，请使用完整 UUID')
    const id=matches[0]
    if(!UUID.test(id))failure('BAD_SESSION','无效的源会话 UUID')
    if(this.chainOnly&&!this.chain(this.base).some(n=>n.s.id===id))
      failure('OUT_OF_CHAIN','出处不在当前任务链。跨会话请将同一 ref 传给 chat_history.read')
    return {id}
  }
  chain(key) {
    const base=String(key).toLowerCase()
    if(!UUID.test(base))failure('BAD_SESSION','需要当前会话 UUID')
    if(!this.anchors.has(base)){
      const list=core.resolveHistoryChain(base).map(n=>({name:(n.scope||'')+'W'+n.window,
        s:{id:n.conversationId.toLowerCase()},window:n.window,scope:n.scope||''}))
      if(list.some(n=>!UUID.test(n.s.id))||new Set(list.map(x=>x.name)).size!==list.length)
        failure('AMBIGUOUS_WINDOW','任务链存在不明确的窗口编号，请按源会话读取')
      this.anchors.set(base,list)
    }
    return this.anchors.get(base)
  }
  relative(base,window) {
    const row=this.chain(base).find(n=>n.name===window.toUpperCase())
    if(!row)failure('WINDOW_NOT_IN_CHAIN','窗口不在指定任务链。旧分支请保留 F 前缀')
    return row.s
  }
  window(key) {
    const {id}=this.source(key)
    const files=filesFor(id)
    // Branch-neutral LRU cache keyed strictly by (id, files.stamp).
    // Relative window aliases (Wn / FkWn) depend on this.base and are overlaid at resolve time,
    // preventing cache thrashing between chain-scoped history calls and global sourceBook/read calls.
    if(this.last?.source.id===id&&this.last.stamp===files.stamp)
      return this.last
    const cached=hot.get(id)
    if(cached){
      hot.delete(id)
      size-=cached.size
      if(cached.stamp===files.stamp){
        hot.set(id,cached)
        size+=cached.size
        this.last=cached
        return cached
      }
    }
    const data=indexWindow(loadWindow({id,window:''},files))
    if(data.size<=MAX_CACHE_BYTES) {
      while(hot.size&&(size+data.size>MAX_CACHE_BYTES||hot.size>=128)){
        const first=hot.keys().next().value
        size-=hot.get(first).size
        hot.delete(first)
      }
      hot.set(id,data)
      size+=data.size
    }
    this.last=data
    return data
  }
  // A token inside a JSON string and the decoded value are two different
  // offset spaces. Keyed links always point into the original typed argument.
  argument(item,key) {
    if(!item.ordinal||item.key||!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))failure('BAD_SELECTOR','需要直接的字符串入参名')
    const call=this.window(item.sid).rows.get(item.step).entry.tool_calls[item.ordinal-1]
    const raw=call.args??call.arguments
    if(!raw||typeof raw!=='object'||!Object.hasOwn(raw,key)||typeof raw[key]!=='string')
      failure('NOT_STRING','该调用没有这个独立的字符串字段')
    const field=item.field+'.'+key
    return {...item,ref:idOf(item.sid,item.step,field,item.rev),key,field,value:raw[key],
      links:[{kind:'arguments',ref:item.ref,basis:'same-record'},...item.links]}
  }
  // All persisted citations use full UUIDs. Relative window names need a base.
  bind(raw,base) {
    const ref=String(raw).trim()
    const local=/^#?((?:F\d+)?W\d+):(\d+)$/i.exec(ref)
    if(local) {
      if(!base)failure('BASE_REQUIRED','相对窗口号缺少所属任务链')
      const target=this.relative(base,local[1])
      return {s:target,step:Number(local[2])}
    }
    const global=/^([^#]+)#(\d+)(?:\/(input\.[1-9]\d*(?:\.[A-Za-z_][A-Za-z0-9_]*)?|output|text|terminal|record|calls|artifact)@([0-9a-f]{20}))?$/.exec(ref)
    if(!global)failure('REF_SYNTAX','需要带版本的出处，或源会话#步号，或有起点的 Wn:步号')
    return {s:this.source(global[1]),step:Number(global[2]),field:global[3],rev:global[4]}
  }
  resolve(ref,{base,field,ordinal}={}){
    const bound=this.bind(ref,base), w=this.window(bound.s.id)
    const winName=this.windowLabel(bound.s.id)
    const attachWin=res=>winName&&res.item.window!==winName?{...res,item:{...res.item,window:winName}}:res
    const {step}=bound
    const current=w.rows.get(step)
    if(bound.field==='artifact'||(!bound.field&&field==='artifact')) {
      if((bound.field&&field!=null)||ordinal!=null)failure('FIELD_CONFLICT','外部文件出处和其他字段不能混用')
      const parent=w.byStep.get(step)?.find(x=>x.file)
      if(!parent)failure('NO_ARTIFACT','此步没有符合条件的外部返回，未打开其他文件')
      const {value,hash,bytes,verification,ownerStep}=readAttachment(parent)
      const revision=digest(parent.ref+'@'+hash)
      const absolute=idOf(parent.sid,step,'artifact',revision)
      if(bound.rev&&!absolute.endsWith('@'+bound.rev))failure('REVISION_MISMATCH','输出或所属记录已变化')
      return attachWin({binding:bound.rev?'pinned':'attachment',item:{
        sid:parent.sid,chain:parent.chain,window:winName,line:parent.line,time:parent.time,
        step,field:'artifact',type:parent.type,role:parent.role,tool:parent.tool,
        ref:absolute,rev:revision,hash,bytes,verification,ownerStep,value,
        links:[{kind:'preview',ref:parent.ref,basis:verification}]}})
    }
    const valid=rev=>idOf(bound.s.id,step,bound.field,rev).endsWith('@'+bound.rev)
    if(bound.rev&&(!current||!valid(current.rev))){
      const prev=w.past.find(e=>e.step===step&&valid(e.rev))
      failure(prev?'REPLACED':'REVISION_MISMATCH',prev?'已被替换，原行 '+prev.line:'版本不符，未返回同号的新内容')
    }
    if(!current)failure('MISSING_STEP','该源中没有这一步')
    const parts=w.byStep.get(step)
    if(bound.field){
      if(field!=null||ordinal!=null)failure('FIELD_CONFLICT','精确出处已经指定字段')
      const [kind,idx,key]=bound.field.split('.')
      const found=parts.find(x=>x.field===(key?kind+'.'+idx:bound.field))
      if(!found)failure('MISSING_FIELD','此步没有该字段')
      return attachWin({item:key?this.argument(found,key):found,binding:'pinned'})
    }
    if(ordinal!=null&&(field!=='input'||!Number.isInteger(ordinal)||ordinal<1))
      failure('INVALID_ORDINAL','调用序号从 1 开始且只用于 input')
    const direct=parts.filter(x=>!x.ordinal)
    if(field==='input'){
      const own=parts.filter(x=>x.ordinal!=null)
      if(own.length) {
        if(own.length>1&&ordinal==null)failure('SPECIFY_CALL','同一步有多条调用，请指定序号')
        const item=own.find(x=>x.ordinal===(ordinal??1))
        if(!item)failure('MISSING_CALL','调用序号不存在')
        return attachWin({item,binding:'source-call'})
      }
      if(ordinal!=null)failure('MISSING_CALL','调用序号只能用于发起步')
      const link=direct[0]?.links.find(x=>x.kind==='input')
      if(!link)failure('MISSING_INPUT','此位置没有可以定位的入参')
      return attachWin({item:w.fields.get(link.ref),binding:'via-result',origin:direct[0].ref,link})
    }
    if(field&&!['body','text','output','terminal','record','calls'].includes(field))failure('BAD_FIELD','未知字段')
    const exact=field&&field!=='body'?direct.find(x=>x.field===field):direct[0]
    if(!exact && !field && parts.length===1)return attachWin({item:parts[0],binding:'only-call'})
    if(!exact && field==='body' && !direct.length)failure('NO_BODY','该步仅有调用，请读取明确的 input 序号')
    if(!exact)failure(!field?'SPECIFY_CALL':'MISSING_FIELD','请指定正确的字段或调用序号')
    return attachWin({item:exact,binding:'current'})
  }
  read(ref,{base,field,ordinal,offset=0,length=4500}={}) {
    const {item:sourceItem,binding,link,origin}=this.resolve(ref,{base,field,ordinal})
    const w=this.window(sourceItem.sid)
    const item={...sourceItem,filename:w.filename,notice:summary(w),links:[...sourceItem.links]}
    if(item.field==='calls')item.value=JSON.stringify(w.rows.get(item.step).entry.tool_calls)
    if(item.field==='record'){
      for(const row of [w.parsed.findLast(r=>r.step<item.step),w.parsed.find(r=>r.step>item.step)]){
        if(!row)continue
        const neighbor=w.byStep.get(row.step).find(x=>!x.ordinal)
        if(neighbor)item.links.push({kind:row.step<item.step?'previous':'next',ref:neighbor.ref,basis:'nearby'})
      }
    }
    if(w.past.some(e=>e.step===item.step))item.hasPriorRevision=true
    if(!Number.isSafeInteger(offset)||offset<0||offset>item.value.length||
       !Number.isSafeInteger(length)||length<2||length>20000)failure('BAD_RANGE','偏移或长度不合法')
    if(/[\uDC00-\uDFFF]/.test(item.value.charAt(offset)))failure('SPLIT_CHARACTER','起点落在代理对中间')
    let end=Math.min(offset+length,item.value.length)
    if(/[\uDC00-\uDFFF]/.test(item.value.charAt(end)))end--
    const {value,...evidence}=item
    return {...evidence,binding,origin,link,offset,end,total:value.length,body:value.slice(offset,end),
      next:end<value.length?{ref:item.ref,offset:end,length}:null}
  }
}
