// node tests/handoff-records.test.mjs — local fixtures only, no running AGY needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const pkgBase = fs.existsSync(fileURLToPath(new URL('../packages/exp-relay/core.mjs', import.meta.url)))
  ? '../packages'
  : '..';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-history-pages-'));
process.env.AGY_HOME = path.join(root, 'agy');
process.env.AGY_RELAY_STATE_DIR = path.join(root, 'relay');
process.env.AGY_HISTORY_STATE_DIR = path.join(root, 'history');
process.env.AGY_HISTORY_DECISION_ENABLED = 'off';
const core = await import(`${pkgBase}/exp-relay/core.mjs`);
const { handoffPages, saveRelayDocuments } = await import(`${pkgBase}/exp-relay/relay-worker.mjs`);
const { history } = await import(`${pkgBase}/exp-relay/history/chain.mjs`);
const { Corpus, idOf } = await import(`${pkgBase}/exp-relay/history/records.mjs`);
const { hasPostSaveActivity, requireSaved } = await import(`${pkgBase}/exp-relay/progress.mjs`);

test.after(() => {
  if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('agy-history-pages-'))
    fs.rmSync(root, { recursive: true, force: true });
});
const cfg = { ...core.DEFAULT_CONFIG };
const stamp = '2026-12-21T12:00:00Z';
const ask = (text, media = []) => ({
  type: 'USER_INPUT', source: 'USER_EXPLICIT', media,
  content: '<USER_REQUEST>\n'+text+'\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nprivate-host-data\n</ADDITIONAL_METADATA>',
});
const reply = (content, tool_calls = []) => ({
  type:'PLANNER_RESPONSE', content, tool_calls, thinking:'hidden-fixture',
});
const progress = text => reply(text, [{name:'read_file',args:{Path:'/test.ts'}}]);
const notice = () => ask(core.HANDOFF_HEADER_MARKER+'\nprior-seed-only');
const write = (id, entries) => {
  const logs = core.getTranscriptPaths(id);
  fs.mkdirSync(logs.dir, { recursive:true });
  fs.writeFileSync(logs.full, entries.map((entry, i) =>
    JSON.stringify({step_index:i,created_at:stamp,...entry})).join('\n')+'\n');
};
function windowOf(entries, parentId = null) {
  const id = randomUUID();
  core.saveSessionMeta(id, {window:parentId ? core.loadSessionMeta(parentId).window+1 : 1, parentId});
  write(id, entries);
  return id;
}
const docs = (id, overrides={}) => core.prepareRelayDocuments(id, {
  nextConvId:randomUUID(), config:cfg, includeSnippets:false, ...overrides,
});
function ordered(text, parts) {
  let pos = 0;
  for (const s of parts) {
    const at = text.indexOf(s,pos);
    assert(at>=0,'missing or out of order: '+s.slice(0,40));
    pos = at+s.length;
  }
}
const marker = (id,n) => {
  const w = new Corpus().window(id);
  return idOf(id,n,'text',w.rows.get(n).rev).split('@')[1];
};

test('all user turns, full outgoing dialogue, exact multiline boundaries, and repetitions',()=>{
  const long = '  headline\r\n\n\n\n'+'原话🪶\n'.repeat(202)+'x'.repeat(8200)+'TAIL-END  ';
  const prompts = Array.from({length:41},(_,i)=>ask('user-'+i+'-turn'));
  const id=windowOf([notice(),...prompts,ask('repeat'),ask('repeat'),ask(long),
    progress('work log '+long),reply('  final\n'+long),ask('/compact')]);
  const r=docs(id);
  for (const doc of [r.usersText,r.handoffText]) {
    ordered(doc,['user-0-turn','user-40-turn','repeat','repeat',long]);
    assert.equal(doc.match(/\brepeat\b/g)?.length,2);
    assert(!doc.includes('prior-seed-only')&&!doc.includes('private-host-data'));
    assert(!doc.includes('hidden-fixture')&&!doc.includes('/compact'));
    assert(!doc.includes('以上已截断'));
  }
  assert(!r.usersText.includes('work log'));
  ordered(r.handoffText,['work log '+long,'  final\n'+long]);
  assert(r.usersText.includes(marker(id,44)));
  assert(!r.notesText.includes(long));
});

test('a final choice survives several windows with no new human input',()=>{
  const proposal='first part\n'+'a'.repeat(8400)+'\n1. route 4\n2. route 3';
  const a=windowOf([ask('What next?'), reply(proposal)]);
  const b=windowOf([notice(),ask('Choose 1'),progress('checking plan')],a);
  const c=windowOf([notice(),progress('running test')],b);
  const d=windowOf([notice(),progress('validation-A'),progress('validation-B'),reply('done')],c);
  const r=docs(d,{config:{...cfg,recentDialogueTurns:1}});
  ordered(r.handoffText,[proposal,'Choose 1','validation-A','validation-B','done']);
  assert.equal(r.handoffText.split(proposal).length,2);
  ordered(r.usersText,['What next?','Choose 1']);
  assert(!r.usersText.includes('prior-seed-only'));
  assert.equal(r.usersText.split('Choose 1').length,2);
  assert(r.handoffText.includes(marker(a,1)));
});

test('a file-only turn keeps its own position and can be opened using both the old and new refs',()=>{
  const img={uri:'/workspace/plot.jpg',mime_type:'image/jpeg'};
  const md={uri:'/workspace/choices.md',mime_type:'text/markdown'};
  const a=windowOf([ask('See below'),ask('',[img]),ask('Read both',[md,img]),reply('got it')]);
  const r=docs(a);
  for(const t of [r.usersText,r.handoffText]) {
    ordered(t,['See below','#W1:1',img.uri,'#W1:2',md.uri,img.uri,'Read both']);
    assert(t.includes(marker(a,1)));
  }
  const record=new Corpus().window(a).rows.get(1);
  for(const field of ['record','text']) {
    const ref=idOf(a,1,field,record.rev);
    const result=history(a,{action:'read',ref});
    assert(result.includes(img.uri));
  }
  const b=windowOf([notice(),ask('',[md])],a);
  const next=docs(b);
  assert(next.seed({userPaths:['users.md']}).includes('#W2:1'));
  assert.equal(JSON.parse(history(b,{action:'windows',window:2})).detail.human_turns,1);
});

test('edits, corrections, and parallel branch isolation',()=>{
  const a=windowOf([ask('use old flag and keep logs'),reply('noted')]);
  const b=windowOf([notice(),ask('leave out old flag'),reply('wrong branch')],a);
  const c=windowOf([notice(),ask('discarded body'),reply('discarded answer'),
    {...ask('use new flag'),step_index:1}],a);
  core.appendDecisionRevoke(c,{target:'W1:0',by_ref:c+'#1/text@'+marker(c,1),quote:'old flag',reason:'use new flag'});
  const r=docs(c);
  for(const text of [r.usersText,r.handoffText]) {
    assert(text.includes('use old flag and keep logs'));
    assert(text.includes('old flag') && text.includes(marker(c,1)) && text.includes('后续变更'));
    assert(!text.includes('discarded') && !text.includes('wrong branch') && !text.includes('leave out old flag'));
  }
  assert.notEqual(b,c);
});

test('all three streams paginate losslessly, including giant lines, and the seed names every page',()=>{
  const raw='😺'.repeat(11000)+'\r\n'+'many\n'.repeat(760)+'\n\n 🪶 last paragraph ';
  const a=windowOf([ask(raw),reply(raw)]);
  const r=docs(a,{isMidTurn:false});
  r.notesText+='a'.repeat(46000);
  const out=saveRelayDocuments(a,2,r,cfg);
  const plain=out.pages.filter(p=>!out.userPaths.includes(p.path)&&!out.notesPaths.includes(p.path));
  for(const [paths,original] of [[plain.map(p=>p.path),r.handoffText],[out.userPaths,r.usersText],[out.notesPaths,r.notesText]]) {
    assert(paths.length>=2);
    const pieces=paths.map(p=>fs.readFileSync(p,'utf8'));
    assert.equal(pieces.join(''),original);
    for(const piece of pieces) {
      assert(Buffer.byteLength(piece)<=40000);
      assert(piece.split('\n').length<=720);
      assert(!piece.includes('\ufffd'));
    }
    for(const file of paths)assert(out.seedPromptText.includes(file.replaceAll('\\','/')));
  }
  assert(out.seedPromptText.includes('待命'));
  assert(!out.seedPromptText.includes('last paragraph'));
  assert(out.seedPromptText.includes('只显示开头'));
  assert.equal(handoffPages('a\nb\nc\n', {handoffMaxLines:2,handoffMaxBytes:4}).join(''),'a\nb\nc\n');
});

test('one failed user page rolls back notes and prevents publication',()=>{
  const a=windowOf([ask('before')]);
  const r=docs(a);
  const old=saveRelayDocuments(a,2,r,cfg);
  const rename=fs.renameSync;
  let seedCalled=false;
  fs.renameSync=function(from,to,...rest) {
    if(from.includes('.tmp-')&&to.endsWith('.users.md'))throw Error('synthetic write failure');
    return rename(from,to,...rest);
  };
  try {
    assert.throws(()=>saveRelayDocuments(a,2,{
      ...r,handoffText:'after',usersText:'long'.repeat(14000),notesText:'after notes',
      seed:()=>{seedCalled=true;return 'bad';},
    },cfg),/synthetic write failure/);
  } finally {fs.renameSync=rename}
  assert.equal(seedCalled,false);
  for(const p of old.pages)assert.equal(fs.readFileSync(p.path,'utf8'),p.body);
  assert.deepEqual(fs.readdirSync(core.sessionDirOf(a)).filter(p=>/\.tmp-|\.before-|\.part-/.test(p)),[]);
});

test('a changed attachment on the same step invalidates a stale progress receipt',()=>{
  const id=windowOf([ask('look',[{uri:'file-A.md'}])]);
  const saved=core.validateAndAppendState(id,{task_id:'docs',title:'docs',status:'in_progress',text:'saw input',next_step:'review'});
  requireSaved(id,saved.stateRef);
  write(id,[ask('look',[{uri:'file-B.md'}])]);
  assert(hasPostSaveActivity(id));
  assert.throws(()=>requireSaved(id,saved.stateRef),/补记|历史改写/);
});

test('missing source stays visible, and legacy two-stream callers can still save',()=>{
  const a=windowOf([ask('new')]);
  const log=core.getTranscriptPaths(a);
  fs.renameSync(log.full,log.compact);
  const d=docs(a);
  assert(d.usersText.includes('仅简版'));
  const saved=saveRelayDocuments(a,2,{handoffText:'old',notesText:'notes',seed:()=> 'legacy'},cfg);
  assert.deepEqual(saved.userPaths,[]);
  assert.equal(saved.pages.length,2);
});

test('all prior pages survive a failed replacement, even if the new seed cannot be assembled',()=>{
  const id=windowOf([ask('original')]);
  const previous=docs(id);
  previous.usersText+='🌒'.repeat(22000);
  const baseline=saveRelayDocuments(id,2,previous,cfg);
  assert.equal(baseline.userPaths.length,3);
  const dir=core.sessionDirOf(id);
  const names=fs.readdirSync(dir).sort();
  assert.throws(()=>saveRelayDocuments(id,2,{
    handoffText:'replacement',usersText:'more'.repeat(35000),notesText:'new notes',
    seed:()=>{throw Error('fixture rejected');}
  },cfg),/fixture rejected/);
  assert.deepEqual(fs.readdirSync(dir).sort(),names);
  for(const item of baseline.pages)assert.equal(fs.readFileSync(item.path,'utf8'),item.body);
});

test('blank fields, repeated attachments, edited whitespace and old progress receipts',()=>{
  const media=[{uri:'old.md',mime_type:'text/markdown'},{uri:'old.md',mime_type:'text/markdown'}];
  const id=windowOf([ask('',media),ask('  same text  ')]);
  const r=docs(id);
  assert.equal(r.usersText.split('old.md').length,3);
  const saved=core.validateAndAppendState(id,{task_id:'media',title:'media',status:'in_progress',text:'input recorded',next_step:'verify'});
  const receiptFile=path.join(core.sessionDirOf(id),'progress-check.json');
  const rawReceipt=fs.readFileSync(receiptFile,'utf8');
  const legacy=JSON.parse(rawReceipt);
  delete legacy.frontier.requestDigest;
  fs.writeFileSync(receiptFile,JSON.stringify(legacy));
  requireSaved(id,saved.stateRef);
  fs.writeFileSync(receiptFile,rawReceipt);
  write(id,[ask('',media),ask('same text')]);
  assert(hasPostSaveActivity(id));
  assert.throws(()=>requireSaved(id,saved.stateRef),/补记|历史改写/);
});

test('show unresolvable pages and source gaps without inventing missing messages',()=>{
  const id=windowOf([ask('received'),{...reply('after the gap'),step_index:4}]);
  const child=windowOf([notice(),ask('new')],id);
  const r=docs(child);
  assert(r.usersText.includes('1 段空号'));
  assert(!r.usersText.includes('#W1:3 '));
  assert(r.usersText.includes('received'));
  assert(r.usersText.includes('#W2:1'));
  const missing=windowOf([ask('no longer accessible')]);
  const target=windowOf([notice(),ask('proceed with what is available')],missing);
  fs.unlinkSync(core.getTranscriptPaths(missing).full);
  const partial=docs(target);
  assert(partial.usersText.includes('无法固定版本'));
  assert(partial.usersText.includes('proceed with what is available'));
  assert(!partial.usersText.includes('no longer accessible'));
});
