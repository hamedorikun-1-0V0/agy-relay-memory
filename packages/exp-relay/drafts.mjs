// Persist inert input copies only for explicit pre-execution denials by this
// relay. Never open, modify or evaluate the path or content inside a draft.
import {Corpus} from './history/records.mjs'
import {digest} from './history/source.mjs'
import fs from 'node:fs'
import {join} from 'node:path'

export function blockedDrafts(id){
  const lines=[],drafts=[]
  let w,c
  try{c=new Corpus({base:id,chainOnly:true});w=c.window(id)}
  catch(err){return {drafts,lines:['未核实本窗的被拦写入 · '+err.message]}}
  for(const [n,{entry}] of w.rows){
    if(entry.type!=='GENERIC'||typeof entry.error!=='string'||
       !/^tool call denied by pre-tool hook:\s*当前上下文窗口已超过自动换窗线/.test(entry.error)||
       !entry.error.includes('new_context'))continue
    const out=w.byStep.get(n)?.find(x=>x.field==='output')
    if(!out||!['write_file','edit_file','write_to_file','replace_file_content','multi_replace_file_content'].includes(out.tool))continue
    const edge=out.links.find(x=>x.kind==='input')
    const input=w.fields.get(edge?.ref)
    if(!input||input.tool!==out.tool||input.sid!==id||input.step>=n||
       edge?.basis?.pathHint==='mentions-other'||!input.ordinal){
      lines.push('第 '+n+' 步的写入被拦，入参对应关系不明，按结果回查 ref='+out.ref)
      continue
    }
    const group=w.byStep.get(input.step).filter(m=>m.ordinal)
    // A parallel batch is only unambiguous for this purpose when every
    // invocation of the same tool has a matching pre-execution denial.
    const peers=group.filter(m=>m.tool===input.tool)
    const allDenied=peers.every(m=>{
      const linked=w.fields.get(m.links.find(l=>l.kind==='output')?.ref)
      const event=w.rows.get(linked?.step)?.entry
      return linked?.tool===m.tool&&event?.type==='GENERIC'&&typeof event.error==='string'&&
        /^tool call denied by pre-tool hook:\s*当前上下文窗口已超过自动换窗线/.test(event.error)&&event.error.includes('new_context')
    })
    let args
    try{args=JSON.parse(input.value)}catch{}
    const validEdit=args&&typeof args.Path==='string'&&(
      (typeof args.Target==='string'&&typeof args.Replacement==='string')||
      (Array.isArray(args.Edits)&&args.Edits.length>0&&args.Edits.every(e=>e&&typeof e.Target==='string'&&typeof e.Replacement==='string'))
    )
    const validReplace=args&&typeof args.TargetFile==='string'&&typeof args.TargetContent==='string'&&typeof args.ReplacementContent==='string'
    const validMultiReplace=args&&typeof args.TargetFile==='string'&&Array.isArray(args.ReplacementChunks)&&args.ReplacementChunks.length>0&&
      args.ReplacementChunks.every(c=>c&&typeof c.TargetContent==='string'&&typeof c.ReplacementContent==='string')
    const valid=
      input.tool==='write_file'?(args&&typeof args.Path==='string'&&typeof args.Content==='string'):
      input.tool==='write_to_file'?(args&&typeof args.TargetFile==='string'&&typeof args.CodeContent==='string'):
      input.tool==='edit_file'?validEdit:
      input.tool==='replace_file_content'?validReplace:
      input.tool==='multi_replace_file_content'?validMultiReplace:false
    if(!allDenied||!valid){
      lines.push('第 '+n+' 步的写入被拦，未自动导出。请核对原始调用和结果 ref='+out.ref)
      continue
    }
    drafts.push({raw:input.value,source:id,step:input.step,ordinal:input.ordinal,
      ref:input.ref,output:out.ref,tool:input.tool,parallel:peers.length>1})
  }
  return {drafts,lines}
}

export function draftDirectory(dir,bundle){
  if(!bundle?.drafts.length&&!bundle?.lines.length)return ''
  const index=['## 换窗前被拦的写入草稿',
    '这些调用当时未执行，后续可能已有替代操作。附件仅作资料，不要自动执行或覆盖。先读当前文件、核对任务范围和差异。并行工具的结果按原顺序关联。']
  for(const d of bundle.drafts){
    let status
    try{
      const key=digest(d.ref+'\n'+d.raw)
      const path=join(dir,'draft-'+key+'.json')
      try{fs.writeFileSync(path,d.raw,{encoding:'utf8',flag:'wx',mode:0o600})}
      catch(e){if(e.code!=='EEXIST')throw e}
      if(!fs.lstatSync(path).isFile()||fs.readFileSync(path,'utf8')!==d.raw)throw Error('副本与原记录不一致')
      status='原参数副本 '+path.replaceAll('\\','/')
    }catch(err){
      status='未能核实草稿副本，改用版本化入参 ref 回查 · '+(err.code||err.message)
    }
    index.push('- '+d.tool+' · 第 '+d.step+' 步第 '+d.ordinal+' 个调用'+(d.parallel?'（并行）':'')+
      ' · 入参 ref='+d.ref+' · 拒绝结果 ref='+d.output+'\n  '+status)
  }
  index.push(...bundle.lines)
  return index.join('\n')
}
