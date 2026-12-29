// Run with node tests/history-last.test.mjs. No AGY installation required.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const pkgBase = fs.existsSync(fileURLToPath(new URL('../packages/chat-history-mcp/index-linked.mjs', import.meta.url)))
  ? '../packages'
  : '..'
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-last-test-'))
process.env.AGY_HOME = temp
process.env.AGY_RELAY_STATE_DIR = path.join(temp, 'relay')
process.env.AGY_HISTORY_STATE_DIR = path.join(temp, 'history')
process.env.AGY_HISTORY_DECISION_ENABLED = 'off'
const { createIndex } = await import(`${pkgBase}/chat-history-mcp/index-linked.mjs`)
const { toolRead } = await import(`${pkgBase}/chat-history-mcp/search-linked.mjs`)
const db = createIndex()
test.after(() => {
  db.close()
  if (path.dirname(temp)===path.resolve(os.tmpdir()) && path.basename(temp).startsWith('agy-last-test-'))
    fs.rmSync(temp,{recursive:true,force:true})
})
function session(count, users, extra={}) {
  const id = randomUUID()
  db.prepare('INSERT INTO sessions(session_id,title,has_transcript) VALUES(?,?,1)').run(id,'turn-boundary')
  const dir=path.join(temp,'brain',id,'.system_generated','logs')
  fs.mkdirSync(dir,{recursive:true})
  const lines=Array.from({length:count},(_,i)=>JSON.stringify({
    step_index:i,created_at:'2026-01-01T10:00:00Z',...(extra[i]??(users.includes(i)
      ? {type:'USER_INPUT',content:'<USER_REQUEST>\nrequest-'+i+'\n</USER_REQUEST>'}
      : {type:'GENERIC',source:'TOOL',output:'tool-'+i}))
  }))
  fs.writeFileSync(path.join(dir,'transcript.jsonl'), lines.join('\n')+'\n')
  return args=>toolRead({session_id:id,...args},db)
}
const steps=text=>[...text.matchAll(/^\[Step (\d+) \| [^\n]*? \| USER\]$/gm)].map(x=>+x[1])
function collect(read,args) {
  const all=[], pages=new Set()
  while(true) {
    const page=read(args)
    all.push(...steps(page))
    const next=page.match(/请续传 steps="(\d+\.\.\d+)" 继续读取\]\s*$/)?.[1]
    if(!next)return {all,pages:pages.size+1}
    assert.ok(!pages.has(next),'continuation must advance')
    pages.add(next)
    args={steps:next,include_tools:args.include_tools}
  }
}
test('exactly six inputs, a long tool run, and a leading non-human record',()=>{
  const users=[21,86,119,134,140,191]
  const read=session(201,users,{0:{type:'USER_INPUT',content:'system notification'},1:{type:'USER_INPUT',content:'<USER_REQUEST>\n/compact\n</USER_REQUEST>'}})
  for(const last of [1,2,3,4,5,6,7,25])assert.deepEqual(collect(read,{last}).all,users.slice(-last))
  assert.deepEqual(collect(read,{}).all,users)
  assert.deepEqual(collect(read,{steps:'21..86'}).all,[21,86])
  assert.match(read({last:6}),/system notification/)
})
test('a single request remains visible after over a hundred tool steps',()=>{
  for(const count of [99,100,101,260]) assert.deepEqual(steps(session(count,[0])({last:6})),[0])
})
test('page through the existing output limit without losing a request or repeating a turn',()=>{
  const extra={}
  for(let i=1;i<204;i+=3)extra[i]={type:'PLANNER_RESPONSE',content:'x'.repeat(2000)}
  const read=session(206,[0,9,99,198],extra)
  const result=collect(read,{last:6,include_tools:true})
  assert.ok(result.pages>1)
  assert.deepEqual(result.all,[0,9,99,198])
})
test('no human input keeps the bounded fallback; explicit steps still address the prefix',()=>{
  const read=session(202,[])
  const tail=read({last:6,include_tools:true})
  assert.match(tail,/steps="0\.\.101"/)
  assert.doesNotMatch(tail,/\[Step 0 \|/)
  assert.match(tail,/\[Step 102 \|/)
  assert.match(read({steps:'0..0',include_tools:true}),/tool-0/)
})
