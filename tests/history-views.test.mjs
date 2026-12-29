// Run with node tests/history-views.test.mjs. All logs and DBs are synthetic.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const pkgBase=fs.existsSync(fileURLToPath(new URL('../packages/exp-relay/relay-mcp.mjs',import.meta.url)))
  ? '../packages'
  : '..'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'agy-views-test-'))
const state=path.join(home,'state')
process.env.AGY_HOME=home
process.env.AGY_RELAY_STATE_DIR=state
process.env.AGY_HISTORY_STATE_DIR=path.join(home,'history')
process.env.AGY_HISTORY_DECISION_ENABLED='off'
const mcp=await import(`${pkgBase}/exp-relay/relay-mcp.mjs`)
const call=async (conversation_id,action,rest={})=>{
  const result=await mcp.handleToolCall('history',{conversation_id,action,...rest})
  return JSON.parse(result.content[0].text)
}
test.after(()=>{
  if(path.dirname(home)===path.resolve(os.tmpdir()) && path.basename(home).startsWith('agy-views-test-'))
    fs.rmSync(home,{recursive:true,force:true})
})
const ask=(n)=>({type:'USER_INPUT',content:'<USER_REQUEST>\nfixture-private-'+n+'\n</USER_REQUEST>'})
const billed={type:'PLANNER_RESPONSE',input_tokens:45,output_tokens:5,cache_read_tokens:10,content:'ok'}
const meta=(id,parentId,window=1)=>{
  const dir=path.join(state,'sessions',id)
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dir,'meta.json'),JSON.stringify({conversationId:id,window,parentId}))
}
function fixture(entries=[],full=true) {
  const id=randomUUID(), dir=path.join(home,'brain',id,'.system_generated','logs')
  fs.mkdirSync(dir,{recursive:true})
  if(entries.length)fs.writeFileSync(path.join(dir,full?'transcript_full.jsonl':'transcript.jsonl'),
    entries.map((e,i)=>JSON.stringify({step_index:i,created_at:'2025-12-01T00:00:00Z',...e})).join('\n')+'\n')
  return id
}
test('MCP exposes search, read, and windows without budget or extra top-level tools',async()=>{
  const {tools}=await mcp.handleRequest({method:'tools/list'})
  const names=tools.find(t=>t.name==='history').inputSchema.properties.action.enum
  assert.deepEqual(names,['search','read','windows'])
  await assert.rejects(call(undefined,'windows'),/conversation_id/)
  const id=fixture([ask(0),billed])
  await assert.rejects(call(id,'budget'),{code:'BAD_ACTION'})
})
test('list is paged, scoped, and includes compact-only and missing windows',async()=>{
  const a=fixture([ask(0)],false), b=fixture(), c=fixture([ask(0),billed,ask(2)])
  meta(a,null);meta(b,a,2);meta(c,b,3)
  const delegate=fs.readFileSync
  let p,q
  try {
    fs.readFileSync=function(file,...rest) {
      if(/transcript(_full)?\.jsonl$/.test(String(file)))throw Error('unexpected whole-log read')
      return delegate.call(this,file,...rest)
    }
    p=await call(c,'windows',{limit:2})
    q=await call(c,'windows',{limit:2,cursor:p.next_cursor})
  } finally { fs.readFileSync=delegate }
  const all=p.windows.concat(q.windows)
  assert.deepEqual(all.map(x=>x.session_id),[c,b,a])
  assert.deepEqual(all.map(x=>x.log),['full','missing','compact'])
  assert.equal(p.total,3)
  assert.equal(q.next_cursor,null)
  assert(!JSON.stringify(all).includes('fixture-private'))
  await assert.rejects(call(a,'windows',{cursor:p.next_cursor}),{code:'INVALID_CURSOR'})
  await assert.rejects(call(c,'windows',{window_ref:'F1W2'}),{code:'WINDOW_NOT_IN_CHAIN'})
  await assert.rejects(call(c,'windows',{cursor:p.next_cursor,window:1}),{code:'CONFLICT'})
  await assert.rejects(call(c,'windows',{limit:0}),{code:'BAD_LIMIT'})
  await assert.rejects(call(c,'windows',{query:'ignored'}),{code:'CONFLICT'})
  assert.equal((await call(c,'windows',{window:2})).detail.log,'missing')
  meta(c,a,2)
  await assert.rejects(call(c,'windows',{cursor:p.next_cursor}),{code:'INVALID_CURSOR'})
})
test('first and last human refs can be read, and no text appears in metadata',async()=>{
  const id=fixture([{type:'USER_INPUT',content:'notification'},ask(1),billed,ask(3)])
  const {detail:d}=await call(id,'windows',{window_ref:'W1'})
  assert.equal(d.human_turns,2)
  assert.equal(d.record_count,4)
  assert(!JSON.stringify(d).includes('fixture-private'))
  for (const [key,n] of [['first_user_ref',1],['last_user_ref',3]]) {
    const r=await mcp.handleToolCall('history',{conversation_id:id,action:'read',ref:d[key]})
    assert(r.content[0].text.includes('fixture-private-'+n))
  }
})
