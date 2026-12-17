import fs from 'node:fs'
import {join} from 'node:path'
import {alreadyMoving,exclusive,requireSaved,mixedBatch} from './progress.mjs'
import {
  STATE_ROOT,resolveLineageChain,loadConfig,checkSwitchGate,readJsonSafe,
  saveSessionMeta,evaluateRelayBudgetGuard,validateAndAppendState
} from './core.mjs'

export function message(text,isError=false){
  return {content:[{type:'text',text}],...(isError?{isError:true}:{})}
}
export function savedInfo(entry){
  const lines=[(entry.reused?'已复用':'已保存')+'本窗进度 #S'+entry.seq+' · 覆盖到 #'+entry.through,'state_ref='+entry.stateRef]
  if(entry.anchor_warnings?.length)lines.push('锚点问题已保留，不必重填。'+entry.anchor_warnings.join('，'))
  if(entry.source_warnings?.length)lines.push('已保留原记录。'+entry.source_warnings.join('。'))
  return lines.join('\n')
}
export async function submitRelay(id,args,{getQuota,spawnWorker}){
  const moving=alreadyMoving(id)
  if(moving)return message(moving)
  const inline=Object.hasOwn(args,'state'),verified=Object.hasOwn(args,'state_ref')
  if(inline===verified)return message('未提交换窗。单独调用 new_context，填 state 或本窗刚保存的 state_ref，两者选一。不再根据旧进度推测本次登记成功。',true)
  if(mixedBatch(id))return message('未提交换窗。请等本批其他工具的真实结果，再单独调用 new_context。',true)
  const entry=inline?validateAndAppendState(id,args.state,{reuse:true}):requireSaved(id,args.state_ref,{legacy:true})
  const info=savedInfo(entry),ref=entry.stateRef
  const pause=(why,err=true)=>message(info+'\n暂未提交换窗。'+why+'\n进度未变时可只传 conversation_id 和上述 state_ref 重试。',err)
  try{
    const config=loadConfig()
    const gate=checkSwitchGate(id,config)
    if(!gate.ok)return pause(gate.reason,!gate.hardBlock)
    const budget=await evaluateRelayBudgetGuard(id,config,'',{getQuota})
    if(!budget.ok){
      saveSessionMeta(id,budget.unknown?{
        nudgeCountInWindow:0,quotaRetryAfter:Date.now()+30000,relayFailure:{at:Date.now(),message:budget.reason}
      }:{nudgeCountInWindow:90,quotaRetryAfter:null})
      return pause(budget.reason,false)
    }
    const armedPath=join(STATE_ROOT,'relay-armed-'+id+'.json')
    // Quota checking yields control. Before publishing the arm, verify that
    // the same state is still current, under the same lock as the writer.
    const result=exclusive(id,()=>{
      const busy=alreadyMoving(id)
      if(busy)return {busy}
      requireSaved(id,ref,{legacy:true})
      const gate=checkSwitchGate(id,config)
      if(!gate.ok)return {problem:gate.reason}
      const cur=resolveLineageChain(id).at(-1)?.window||1
      const arm={convId:id,fromWindow:cur,toWindow:cur+1,armedAt:Date.now(),stateRef:ref}
      fs.writeFileSync(armedPath,JSON.stringify(arm),{flag:'wx'})
      return arm
    })
    if(result.busy)return message(info+'\n'+result.busy)
    if(result.problem)return pause(result.problem)
    try{await spawnWorker(id,'model',ref)}
    catch(err){
      if(readJsonSafe(armedPath)?.stateRef===ref)fs.rmSync(armedPath,{force:true})
      saveSessionMeta(id,{nudgeCountInWindow:90})
      return pause('启动接力进程失败。'+err.message)
    }
    return message(info+'\n已提交换窗请求（W'+result.fromWindow+' → W'+result.toWindow+'），等待新窗口接收。请勿重复提交。')
  }catch(err){return pause(err.message)}
}
