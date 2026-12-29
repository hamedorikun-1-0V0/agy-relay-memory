// Read-only views of one explicit relay chain. No global search or index sync.
import fs from 'node:fs'
import { loadSessionMeta } from '../lib/paths.mjs'
import { digest, failure, filesFor, summary } from './source.mjs'

function checkKeys(args, allowed) {
  const extra = Object.keys(args).filter(k => !['action','conversation_id',...allowed].includes(k))
  if (extra.length) failure('CONFLICT', '当前视图不接受这些条件 ' + extra.join(', '))
}

function describe(c, node, expand) {
  const id=node.s.id
  const row={window_ref:node.name, session_id:id}
  try {
    const files=filesFor(id)
    const file=files.full??files.compact
    if(!file)return {...row,log:'missing'}
    const st=fs.statSync(file)
    row.log=files.full?'full':'compact'
    row.log_bytes=st.size
    row.log_mtime=st.mtime.toISOString()
    const seen=loadSessionMeta(id).lastHumanStepSeen
    if (Number.isSafeInteger(seen) && seen>=0) row.last_human_step_hint=seen
    if (expand) {
      const win=c.window(id)
      if (win.stamp!==files.stamp) failure('CHANGING_LOG','日志正在更新')
      const humans=win.steps.flatMap(e=>win.byStep.get(e.step_index).filter(x=>x.role==='user' && x.field==='text'))
      row.record_count=win.steps.length
      row.human_turns=humans.length
      row.first_user_ref=humans[0]?.ref??null
      row.last_user_ref=humans.at(-1)?.ref??null
      row.first_step=win.steps.at(0)?.step_index??null
      row.last_step=win.steps.at(-1)?.step_index??null
      const issue=summary(win)
      if(issue)row.notice=issue
    }
    return row
  } catch(e) {
    if(!['EACCES','EPERM','ENOENT','NO_LOG','CHANGING_LOG','OUT_OF_SCOPE','ERR_ENCODING_INVALID_ENCODED_DATA'].includes(e.code))throw e
    return {window_ref:node.name,session_id:id,log:'unavailable',reason:e.code}
  }
}

export function windowList(c, args) {
  checkKeys(args,['limit','cursor','window','window_ref'])
  const nodes=[...c.chain(c.base)].reverse()
  const one=args.window!=null||args.window_ref!=null
  if(one){
    if((args.window!=null&&args.window_ref!=null)||args.cursor!=null||args.limit!=null)
      failure('CONFLICT','查看单窗详情只需 window 或 window_ref，不能同时传翻页参数')
    const ref=String(args.window_ref??args.window).toUpperCase().replace(/^(\d+)$/,'W$1')
    const target=nodes.find(n=>n.name===ref)
    if(!target)failure('WINDOW_NOT_IN_CHAIN','不在当前任务链，请核对窗口号和分支前缀')
    return {base:c.base,detail:describe(c,target,true)}
  }
  const limit=args.limit??16
  if(!Number.isSafeInteger(limit)||limit<1||limit>50)failure('BAD_LIMIT','每页支持 1 到 50 个窗口')
  const sig=digest(JSON.stringify([c.base,nodes.map(n=>[n.name,n.s.id])])).slice(0,24)
  let from=0
  if(args.cursor!=null) {
    const m=/^w1\.(\d{1,6})\.([a-f0-9]{24})$/.exec(args.cursor)
    if(!m||m[2]!==sig||+m[1]<1||+m[1]>=nodes.length)failure('INVALID_CURSOR','无效的窗口游标或链已变化，请重新取首页')
    from=+m[1]
  }
  const windows=nodes.slice(from,from+limit).map(n=>describe(c,n,false))
  const next=from+windows.length
  return {base:c.base,total:nodes.length,order:'newest_first',windows,
    next_cursor:next<nodes.length?'w1.'+next+'.'+sig:null}
}
