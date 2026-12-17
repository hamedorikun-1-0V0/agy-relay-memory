// Core Query Engine for Antigravity chat_history MCP
// Features: Dual FTS5 (unicode61 + CJK 2-gram + trigram fallback), Multi-Query RRF,
// Field-weighted BM25, Gentle Recency Boost, Session & Lineage Folding, Entity Reverse Index
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {
  BRAIN_DIR,
  EXP_RELAY_SESSIONS_DIR,
  openIndexDb,
  syncIndex,
  toCjkBigramText,
  parseTimestampMs,
  extractUserText,
  getTranscriptPaths,
  loadCanonicalEntries,
  loadFullStepsByIndex,
  sameRevision,
} from './index-linked.mjs';
import {Corpus,idOf} from '../exp-relay/history/records.mjs'
import {changeText} from '../exp-relay/history/users.mjs'
import {core,directoryIds,shortener} from '../exp-relay/history/source.mjs'
import {readByRef,openRef} from '../exp-relay/history/reader.mjs'
import {searchChain} from '../exp-relay/history/chain.mjs'
import {anchor,extraPositions} from '../exp-relay/history/positions.mjs'

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const ASCII_TOKEN_RE = /[A-Za-z0-9]+/g;
const FORK_NOTICE_RE = /<fork_notice>\s*This conversation was branched from a previous conversation \(ID:\s*([0-9a-fA-F-]{36})\)/;

function escapeFtsPhrase(s) {
  return `"${String(s).replace(/"/g, '""')}"`;
}

// Column weights: title (6.0), user_body (3.0), entities_body (2.0), agent_body (1.0)
function roleWeights(role) {
  if (role === 'user') return [5.0, 4.0, 0.01, 0.01];
  if (role === 'assistant') return [3.0, 0.01, 1.5, 3.0];
  return [6.0, 3.0, 2.0, 1.0];
}

function buildQuerySpecs(rawQuery) {
  const cleaned = String(rawQuery || '').trim();
  if (!cleaned) return [];
  const rawTerms = cleaned.split(/\s+/).filter(Boolean);
  const specs = [];
  for (const raw of rawTerms) {
    const hasCjk = CJK_RE.test(raw);
    if (hasCjk) {
      // Split mixed CJK + ASCII tokens (e.g. "iPhone签名" -> cjk:"签名", ascii:["iphone"])
      const cjkRuns = raw.match(CJK_RUN_RE) || [];
      const asciiTokens = raw.match(ASCII_TOKEN_RE) || [];
      for (const run of cjkRuns) {
        specs.push({ kind: 'cjk', raw: run });
      }
      for (const tok of asciiTokens) {
        specs.push({ kind: 'ascii', raw: tok, original: tok });
      }
    } else {
      // Pure ASCII / symbols (e.g. "config.yaml", "OAuth", "jwt", "v2.4.1")
      const tokens = raw.match(ASCII_TOKEN_RE) || [];
      if (tokens.length > 0) {
        specs.push({ kind: 'ascii', raw: tokens.join(' '), original: raw, tokens });
      }
    }
  }
  return specs;
}

// Push explicit scope into every retrieval route. Paging belongs to the final
// result, not to an arbitrary global prefix of unverified FTS hits.
function checkDates(args,afterMs,beforeMs) {
  if ((args.after && !Number.isFinite(Date.parse(String(args.after)))) ||
      (args.before && !Number.isFinite(Date.parse(String(args.before)))) ||
      (args.after && args.before && afterMs>beforeMs)) throw Error('请检查会话时间范围');
}

function scopePredicate({workspace='', afterMs=null, beforeMs=null, excludeId='', sessionId=''}) {
  const clauses=[], params=[];
  if (sessionId) {clauses.push('s.session_id = ?'); params.push(sessionId)}
  if (excludeId) {clauses.push('instr(s.session_id, ?) != 1'); params.push(excludeId)}
  if (workspace) {
    clauses.push('(instr(history_lower(s.workspace),?)>0 OR instr(history_lower(s.title),?)>0)');
    params.push(workspace.toLowerCase(),workspace.toLowerCase());
  }
  if (afterMs!=null) {clauses.push('s.last_modified_ms >= ?');params.push(afterMs)}
  if (beforeMs!=null) {clauses.push('s.last_modified_ms <= ?');params.push(beforeMs)}
  return {sql:clauses.map(t=>' AND '+t).join(''),params};
}

function indexNotes(db,options) {
  const filter=scopePredicate(options);
  const rows=db.prepare("SELECT session_id,unresolved,source_issues,has_transcript FROM sessions s WHERE "+
    (options.sessionId?"1=1":"(unresolved<>'[]' OR source_issues<>'[]')")+filter.sql).all(...filter.params);
  const info=[];
  if(options.sessionId && rows.length && !rows[0].has_transcript)info.push('此源会话没有可检索的主日志。');
  const incomplete=rows.filter(r=>r.unresolved!=='[]'||r.source_issues!=='[]');
  if(!incomplete.length)return info;
  const detail=options.sessionId||options.workspace;
  info.push('有 '+incomplete.length+' 个会话的日志未完全核对，空结果不能排除原文存在。'+
    (detail?'':'可按 session_id 查看详情。'));
  if(detail)for(const r of incomplete.slice(0,4)) {
    const gaps=JSON.parse(r.unresolved),errors=JSON.parse(r.source_issues);
    info.push('  '+r.session_id+' '+(gaps.length?'仅有简版的步号 '+gaps.join('、')+' ':'')+
      (errors.length?'无法解析 '+errors.map(x=>x.file+' 第 '+x.line+' 行').join('、'):''));
  }
  if(detail&&incomplete.length>4)info.push('其余 '+(incomplete.length-4)+' 个会话可用 list 查看。');
  return info;
}

// Rank by small identifiers first. Read long fields only for selected, fuzzy or literal hits.
const bodyReaders = new WeakMap();
function readChunk(db,row) {
  if (row.locations !== undefined) return row;
  if(!bodyReaders.has(db)) bodyReaders.set(db,db.prepare(
    'SELECT user_body,agent_body,entities_body,locations FROM chunks WHERE id=?'));
  const data=bodyReaders.get(db).get(row.id);
  if(!data)throw Error('索引已变化，请重新查找');
  return Object.assign(row,data);
}

function bodyOf(row,role) {
  return role==='user' ? row.user_body : row.agent_body;
}

function matchIndex(text, raw, literal=false) {
  const token=raw.toLowerCase();
  if(!literal && /^[\x20-\x7e]+$/.test(token)) {
    const parts=token.match(/[a-z0-9]+/g)||[];
    if(parts.length>1) {
      const direct=text.toLowerCase().indexOf(token);
      if(direct>=0)return direct;
      return text.search(new RegExp('(?<![a-z0-9])'+parts.join('[^a-z0-9]+')+'(?![a-z0-9])','i'));
    }
  }
  if (!literal && token.length<=4 && /^[a-z0-9]+$/.test(token)) {
    return text.search(new RegExp('(?<![a-z0-9])'+token+'(?![a-z0-9])','i'));
  }
  return text.toLowerCase().indexOf(token);
}

function searchable(row,role) {
  return role==='all' ? [row.title,row.user_body,row.agent_body,row.entities_body] : [bodyOf(row,role)];
}

export function runSingleQueryChunks(db, rawQuery, options = {}) {
  const {role='all'}=options;
  if (!['all','assistant','user'].includes(role)) throw Error('未知发言角色');
  const literal=options.match==='literal';
  const specs=literal ? [{kind:'literal',raw:rawQuery}] : buildQuerySpecs(rawQuery);
  if(!specs.length) return [];
  const filter=scopePredicate(options);
  const checked=test=>filter.sql ?
    ' AND CASE WHEN (1=1'+filter.sql+') THEN ('+test+') ELSE 0 END' : ' AND ('+test+')';
  const label=sp=>sp.original||sp.raw;
  const coverage=options.coverage;
  if(coverage)for(const sp of specs) {
    if(!coverage.has(label(sp)))coverage.set(label(sp),{direct:new Set(),partial:new Set()});
  }
  const cols='c.id, c.session_id, c.chunk_index, c.step_from,c.step_to,c.title,'+
    's.title AS session_title,s.workspace,s.step_count,'+
    's.last_modified,s.last_modified_ms,s.lineage_root_id,s.fork_parent_id,s.relay_parent_id,'+
    's.first_user_hash,s.entities_summary,s.unresolved';
  const candidateMap=new Map();
  function use(row, delta, tokens, soft=false) {
    const item=candidateMap.get(row.id) || {score:0, terms:new Set(), hints:new Set(), soft:new Set(), row};
    item.score+=delta;
    item.terms.add(current);
    if(coverage) {
      const term=label(current);
      const all=coverage.get(term);
      (soft?all.partial:all.direct).add(row.session_id);
    }
    for(const text of tokens) (soft ? item.soft : item.hints).add(text);
    candidateMap.set(row.id,item);
  }
  const statements=new Map();
  const fields=role==='all'?['user_body','agent_body','title','entities_body']:[role==='user'?'user_body':'agent_body'];
  const contains=fields.map(k=>'instr(c.'+k+',?)>0').join(' OR ');
  function fts(kind,expression,verify='') {
    const table='chunks_fts_'+kind;
    const suffix=kind==='cjk'?'_cjk':'_body';
    const col=role==='user'?'user':role==='assistant'?'agent':'';
    const scopedExpr=col?col+suffix+' : ('+expression+')':expression;
    const key=kind+(verify?'_checked':'');
    if(!statements.has(key)) {
      const query='SELECT '+cols+', bm25('+table+','+roleWeights(role).join(',')+') AS bm FROM '+table+
        ' JOIN chunks c ON c.id='+table+'.rowid JOIN sessions s ON s.session_id=c.session_id WHERE '+
        table+' MATCH ?'+(verify?checked(contains):filter.sql)+' ORDER BY bm,c.session_id,c.chunk_index';
      statements.set(key,db.prepare(query));
    }
    return statements.get(key).iterate(scopedExpr,...filter.params,...(verify?fields.map(()=>verify):[]));
  }
  function scanField(needle) {
    const test=CJK_RE.test(needle)&&needle.length===1?contains:fields.map(k=>'instr(history_lower(c.'+k+'),?)>0').join(' OR ');
    const stmt=db.prepare('SELECT '+cols+' FROM chunks c JOIN sessions s ON s.session_id=c.session_id WHERE 1=1'+
      checked(test)+' ORDER BY c.session_id,c.chunk_index');
    return stmt.iterate(...filter.params,...fields.map(()=>needle.toLowerCase()));
  }
  let current;
  for(const sp of specs) {
    current=sp;
    if(sp.kind==='literal') {
      const it=Array.from(sp.raw).length>=3?fts('trigram',escapeFtsPhrase(sp.raw)):scanField(sp.raw);
      for(const row of it) {
        // Don't join two adjacent user messages into a single verbatim match.
        readChunk(db,row);
        const inText=JSON.parse(row.locations).some(loc=>(role==='all'||loc.role===role) &&
          matchIndex(bodyOf(row,loc.role).slice(loc.from,loc.to),sp.raw,true)>=0);
        const other=role==='all'&&[row.title,row.entities_body].some(v=>matchIndex(v,sp.raw,true)>=0);
        if(inText||other)use(row,1+Math.max(0,-(row.bm||0)),[sp.raw]);
      }
      continue;
    }
    if(sp.kind==='ascii') {
      let n=0;
      for(const row of fts('word',escapeFtsPhrase(sp.raw))) {
        const tokens=[sp.tokens?.length===1?sp.raw:sp.original];
        use(row, Math.max(0.5,-row.bm)*1.35+1/(10+n++),tokens);
      }
      if(sp.original.length>=5 && n<15) {
        for(const row of fts('trigram',escapeFtsPhrase(sp.original))) {
          if(searchable(readChunk(db,row),role).some(t=>matchIndex(t,sp.original)>=0))
            use(row,Math.max(0.2,-row.bm)*0.45,[sp.original]);
        }
      }
      continue;
    }
    const run=sp.raw;
    if(run.length===1) {
      for(const row of scanField(run))use(row,1,[run]);
      continue;
    }
    const grams=toCjkBigramText(run).split(' ').filter(Boolean);
    const exact=new Set();
    for(const row of fts('cjk',escapeFtsPhrase(grams.join(' ')),run)) {
      use(row,Math.max(0.8,-row.bm)*1.5+2/(10+exact.size),[run]);
      exact.add(row.id);
    }
    if(run.length>=4 && exact.size<12) {
      const unique=[...new Set(grams)];
      for(const row of fts('cjk',unique.map(escapeFtsPhrase).join(' OR '))) {
        if(exact.has(row.id)) continue;
        const fields=searchable(readChunk(db,row),role);
        const matched=unique.filter(w=>fields.some(t=>t.includes(w)));
        const coverage=matched.length/unique.length;
        if(coverage>=0.4) use(row,Math.max(0.2,-row.bm)*0.55*coverage,matched,true);
      }
    }
  }
  const result=[...candidateMap.values()];
  for(const hit of result)hit.literal=literal;
  if(specs.length>1) for (const item of result) {
    item.score *= 0.4+0.9*(item.terms.size/specs.length);
    if(item.terms.size===specs.length) item.score *= 1.35;
  }
  return result.sort((a,b)=>b.score-a.score || a.row.session_id.localeCompare(b.row.session_id) ||
      a.row.chunk_index-b.row.chunk_index);
}

// Offset is valid only for this query and result snapshot. Freeze the recency clock
// for the duration of the walk, reject a cursor if anything relevant has changed.
function pageRequest(cursor) {
  if(!cursor) return {now:Date.now(),start:0};
  const [time,off,sig,...rest]=String(cursor).split('.');
  if(rest.length || !/^[a-f0-9]{24}$/.test(sig||'') || !/^\d{1,16}$/.test(time) || !/^\d{1,9}$/.test(off))
    throw Error('无效游标，请从第一页重新查找');
  return {now:Number(time),start:Number(off),sig};
}

function page(items,req,limit,key,identity) {
  const digest=createHash('sha256').update(JSON.stringify([key,req.now]));
  for(const x of items) digest.update(JSON.stringify(identity(x)));
  const sig=digest.digest('hex').slice(0,24);
  if(req.sig && (sig!==req.sig||req.start>=items.length)) throw Error('检索条件或结果已变化，请从第一页重新查找');
  const last=Math.min(items.length,req.start+limit);
  const hintAt=count=>req.start+count<items.length?'后续 cursor='+[req.now,req.start+count,sig].join('.'):'已到末页';
  return {shown:items.slice(req.start,last),hint:hintAt(last-req.start),hintAt};
}

// The host can replace a long reply with a path. Keep the ranked rows first,
// then shrink previews, and only then shorten the page with an exact cursor.
export const PAGE_BYTES=8192;
function shortText(text,bytes) {
  if(Buffer.byteLength(text)<=bytes)return text;
  let n=3,out='';
  for(const ch of text) {
    n+=Buffer.byteLength(ch);
    if(n>bytes)break;
    out+=ch;
  }
  return out+'…';
}

function formatPage(paging,title,notes,entries) {
  const render=(hint,info,body)=>[title(hint),...info,...body].join('\n');
  const full=render(paging.hint,notes,entries.map(e=>e.full));
  if(Buffer.byteLength(full)<=PAGE_BYTES)return full;
  const advice='预览已缩短。原样复制 ref 给 read，或缩小查询范围。';
  const info=[shortText(notes.join('\n'),1600),advice].filter(Boolean);
  const compact=entries.map(e=>e.brief);
  for(let n=compact.length;n>0;n--) {
    const text=render(paging.hintAt(n),info,compact.slice(0,n));
    if(Buffer.byteLength(text)<=PAGE_BYTES)return text;
  }
  if(!entries.length)return render(paging.hint,info,[]);
  // Each entry starts with its readable source and step.
  return render(paging.hintAt(1),info,[shortText(compact[0],5600)]);
}


function rememberHit(item,hit) {
  const k=hit.row.id;
  if(!item.hits.has(k)) item.hits.set(k,{row:hit.row,score:hit.score,literal:hit.literal,hints:new Set(),soft:new Set()});
  const keep=item.hits.get(k);
  keep.score=Math.max(keep.score,hit.score);
  for(const t of hit.hints)keep.hints.add(t);
  for(const t of hit.soft)keep.soft.add(t);
}

// Reconstruct excerpts within the originating message, never across authors.
function locate(db,item,role) {
  const result=[];
  const hits=[...item.hits.values()].sort((a,b)=>b.score-a.score || a.row.chunk_index-b.row.chunk_index);
  for(const hit of hits) {
    const r=readChunk(db,hit.row);
    const terms=[...hit.hints].sort((a,b)=>b.length-a.length);
    for(const part of JSON.parse(r.locations)) {
      if(role!=='all' && role!==part.role)continue;
      const body=bodyOf(r,part.role).slice(part.from,part.to);
      let matched=terms.find(t=>matchIndex(body,t,hit.literal)>=0);
      const fuzzy=!matched;
      if(!matched)matched=[...hit.soft].find(t=>matchIndex(body,t)>=0);
      if(!matched)continue;
      const at=matchIndex(body,matched,hit.literal);
      const excerpt=snippetAt(body,at,matched.length);
      result.push({sid:r.session_id,step:part.step,role:part.role,partial:part.partial,
        matched,fuzzy,rev:part.rev,at:at>85?at-85:0,body,terms:fuzzy?[matched]:terms,excerpt,brief:snippetAt(body,at,matched.length,30,45),chunk:r.id});
    }
  }
  return result.sort((a,b)=>Number(a.fuzzy)-Number(b.fuzzy));
}

function readHint(x,short) {
  const ref=idOf(x.sid,x.step,'text',x.rev)
  // An unscoped global result has no unique descendant. Only display
  // changes recorded in its own source. An explicit chain uses searchChain.
  let mark=''
  if(x.role==='user'&&fs.existsSync(path.join(core.sessionDirOf(x.sid),'revokes.jsonl'))){
    mark=changeText({short},core.readRevokes(x.sid),{ref})
  }
  const item={value:x.body,ref}
  const pointer=anchor(item,x.terms)
  if(!pointer.covered.length)pointer.offset=x.at
  const positions=[pointer,...extraPositions(item,pointer,x.terms)]
  return positions.map(p=>'ref='+openRef({short},p)).join(' ')+' ['+x.role+']'+(x.fuzzy?' [部分词匹配]':'')+
    (x.partial?' [仅简版，完整正文未核对]':'')+(mark?' ['+mark+']':'')
}
function entityPointer(sid,occ,short){
  return 'ref='+openRef({short},{ref:idOf(sid,occ.step,occ.field,occ.rev),offset:occ.offset})
}

function entityHit(db,it,short) {
  const terms=new Set()
  for(const hit of it.hits.values())for(const word of hit.hints)terms.add(word)
  const rows=db.prepare('SELECT entity_display,occurrences FROM entity_refs WHERE session_id=? ORDER BY hit_count DESC, id')
  for(const row of rows.iterate(it.sessionId)){
    if(![...terms].some(word=>matchIndex(row.entity_display,word,true)>=0))continue
    const first=JSON.parse(row.occurrences)[0]
    if(first)return entityPointer(it.sessionId,first,short)+' [实体] '+shortText(first.display,120)
  }
  return ''
}

function syncedDb() {
  syncIndex();
  return openIndexDb();
}

function showSteps(db,items,role,limit,req,key,notes,short) {
  const hits=items.flatMap(x=>locate(db,x,role));
  const paging=page(hits,req,limit,key,x=>[x.sid,x.step,x.chunk,x.matched,x.excerpt]);
  const intro=[...notes,'原样复制含偏移的 ref 给 read。context="adjacent" 看前后各一步，context="window" 看前 2 后 6 步，context="users" 查前后真人发言。'];
  if(!paging.shown.length)intro.push('未命中可定位的发言。标题或实体请用会话视图，工具返回请查对应历史。');
  return formatPage(paging,hint=>'=== chat_history.search · 正文定位 '+hits.length+' 步 · '+hint+' ===',
    intro,paging.shown.map((x,i)=>{
      const prefix=(i+req.start+1)+'. '+readHint(x,short)+' ';
      return {full:prefix+x.excerpt,brief:prefix+x.brief};
    }));
}

function snippetAt(body, offset, length, radius=85, maxMatch=140) {
  let from=Math.max(0,offset-radius), to=Math.min(body.length,offset+Math.min(length,maxMatch)+radius);
  if(from>0 && /[\uDC00-\uDFFF]/.test(body[from]))from--;
  if(to<body.length && /[\uDC00-\uDFFF]/.test(body[to]))to++;
  return (from>0?'…':'')+body.slice(from,to).replace(/\s+/g,' ')+(to<body.length?'…':'');
}

function resolveSessionIdPrefix(db, rawId) {
  const target = String(rawId || '').trim().toLowerCase();
  if (!target) throw new Error('必须提供 session_id');
  const uuidMatch = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(target);
  if (uuidMatch && db.prepare('SELECT 1 FROM sessions WHERE session_id=?').get(target)) return target;
  if (!/^[a-f0-9-]+$/.test(target)) throw Error('请使用 UUID 或其唯一前缀');
  const rows = db
    .prepare('SELECT session_id, title FROM sessions WHERE session_id LIKE ? ORDER BY last_modified_ms DESC LIMIT 8')
    .all(`${target}%`);
  if (rows.length === 1) return rows[0].session_id;
  if (rows.length > 1) {
    const list = rows.map((r) => `${r.session_id.slice(0, 12)} (${r.title || 'untitled'})`).join(', ');
    throw new Error(`session_id 前缀 '${rawId}' 匹配多个会话: ${list}`);
  }
  throw new Error(`未找到匹配 '${rawId}' 的会话`);
}

function getLineageMembers(db, sessionMeta) {
  if (!sessionMeta) return [];
  const rows = [];
  const seen = new Set();
  const addAll = (list) => {
    for (const r of list) {
      if (!seen.has(r.session_id)) {
        seen.add(r.session_id);
        rows.push(r);
      }
    }
  };
  if (sessionMeta.lineage_root_id) {
    addAll(
      db
        .prepare('SELECT session_id, title, last_modified, last_modified_ms, step_count FROM sessions WHERE lineage_root_id = ?')
        .all(sessionMeta.lineage_root_id)
    );
  }
  if (sessionMeta.first_user_hash) {
    addAll(
      db
        .prepare('SELECT session_id, title, last_modified, last_modified_ms, step_count FROM sessions WHERE first_user_hash = ? AND LOWER(workspace) = LOWER(?)')
        .all(sessionMeta.first_user_hash, sessionMeta.workspace || '')
    );
  }
  rows.sort((a, b) => (a.last_modified_ms || 0) - (b.last_modified_ms || 0));
  return rows;
}

// --- Public Tool Implementations ---

export function toolSearch(args={},db) {
  if(args.scope!=null&&!['global','chain','session'].includes(args.scope))throw Error('未知搜索范围')
  const scoped=args.scope==='session'||args.scope==='chain'||args.field&&args.field!=='all'||
    args.role==='tool'||args.key!=null||args.window!=null||args.window_ref!=null||args.tool_name!=null||args.path!=null||
    args.match==='all'||args.match==='any'
  if(scoped){
    if(!args.session_id||args.scope==='global')throw Error('工具字段与任务链查询需给 session_id，指定 scope=chain 或 session')
    if(args.queries?.length||args.workspace||args.after||args.before||args.exclude_id||args.sort||args.collapse_lineage!=null||args.view==='sessions')
      throw Error('链内或指定会话字段查询请只给 query 和相应的字段条件，不混用全局聚合条件')
    const base=new Corpus().source(args.session_id).id
    const c=new Corpus({base,chainOnly:true})
    return searchChain(c,{...args,scope:args.scope??(args.window!=null||args.window_ref!=null?'chain':'session')})
  }
  if(args.scope==='global'&&args.session_id)throw Error('global 不能同时指定单个会话')
  db??=syncedDb()


  const queries = [];
  if (typeof args.query === 'string' && args.query.trim()) {
    queries.push(args.query.trim());
  }
  if (Array.isArray(args.queries)) {
    for (const q of args.queries) {
      if (typeof q === 'string' && q.trim()) queries.push(q.trim());
    }
  }
  const uniqQueries = [...new Set(queries)];
  if (uniqQueries.length === 0) {
    throw new Error('search 需要提供 query 字符串或 queries 非空数组');
  }

  const role = args.role || 'all';
  const sort = args.sort || 'relevance';
  const workspace = String(args.workspace || '').trim();
  const afterMs = args.after ? parseTimestampMs(args.after) : null;
  const beforeMs = args.before ? parseTimestampMs(args.before) : null;
  const excludeId = String(args.exclude_id || '').trim().toLowerCase();
  const collapseLineage = args.collapse_lineage !== false;
  const limit = Math.max(1, Math.min(20, Number(args.limit || 8)));

  const sessionId=args.session_id ? resolveSessionIdPrefix(db,args.session_id) : '';
  const view=args.view||'sessions';
  if(!['sessions','steps'].includes(view))throw Error('view 只支持 sessions 和 steps');
  const req=pageRequest(args.cursor);
  const match=args.match||'smart';
  if(!['smart','literal'].includes(match))throw Error('match 只支持 smart 和 literal');
  checkDates(args,afterMs,beforeMs);
  const options={role, workspace, afterMs, beforeMs, excludeId, sessionId, match};
  const pageKey=['search',view,sort,collapseLineage,uniqQueries,options];
  const queryHits=new Map();
  const coverage=new Map();

  // Run each query -> aggregate at session level -> fuse via RRF across queries
  const sessionAgg = new Map(); // session_id -> { rrf, rawBest, matchedQueries: Set, bestChunk, matchedChunkCount, meta }
  const RRF_K = 20;

  for (const q of uniqQueries) {
    const chunkHits = runSingleQueryChunks(db, q, {...options,coverage});
    // Deduplicate to per-session best rank for this query
    const perSession = new Map();
    for (const hit of chunkHits) {
      const sid = hit.row.session_id;
      if(!queryHits.has(sid))queryHits.set(sid,{hits:new Map()});
      rememberHit(queryHits.get(sid),hit);
      const cur = perSession.get(sid);
      if (!cur) {
        perSession.set(sid, { bestScore: hit.score, bestRow: hit.row, chunkCount: 1 });
      } else {
        cur.chunkCount += 1;
        if (hit.score > cur.bestScore) {
          cur.bestScore = hit.score;
          cur.bestRow = hit.row;
        }
      }
    }

    const ranked = [...perSession.entries()].sort((a, b) => b[1].bestScore - a[1].bestScore);
    for (let rank = 0; rank < ranked.length; rank++) {
      const [sid, info] = ranked[rank];
      const rrfDelta = 1.0 / (RRF_K + rank + 1);
      const cur = sessionAgg.get(sid);
      if (!cur) {
        sessionAgg.set(sid, {
          sessionId: sid,
          rrf: rrfDelta,
          rawScore: info.bestScore,
          matchedQueries: new Set([q]),
          bestChunk: info.bestRow,
          bestChunkScore: info.bestScore,
          matchedChunkIds: new Set([info.bestRow.id]),
          matchedChunkTotal: info.chunkCount,
        });
      } else {
        cur.rrf += rrfDelta;
        cur.rawScore = Math.max(cur.rawScore, info.bestScore);
        cur.matchedQueries.add(q);
        cur.matchedChunkIds.add(info.bestRow.id);
        cur.matchedChunkTotal = Math.max(cur.matchedChunkTotal, info.chunkCount);
        if (info.bestScore > cur.bestChunkScore) {
          cur.bestChunk = info.bestRow;
          cur.bestChunkScore = info.bestScore;
        }
      }
    }
  }

  const short=shortener(directoryIds());
  const notes=indexNotes(db,options);
  const detail=coverage.size>1 || [...coverage.values()].some(x=>x.partial.size);
  if(detail) {
    const counts=[];
    for(const [name,group] of coverage) {
      const extra=[...group.partial].filter(id=>!group.direct.has(id)).length;
      counts.push(name+'='+group.direct.size+(extra?'（另有 '+extra+' 个仅部分匹配）':''));
    }
    notes.push((match==='literal'?'连续原文':'分词')+'命中的源会话数（折叠前，可分布在不同发言） '+counts.join('、'));
  }
  if(!coverage.size)notes.push('未识别出可检索的词，请尝试 match="literal" 保留标点及其他字符。');
  const nowMs = req.now;
  const HALF_LIFE_MS = 90 * 24 * 3600 * 1000; // gentle 90-day half-life

  let items = [...sessionAgg.values()].map((item) => {
    const r = item.bestChunk;
    const ageMs = Math.max(0, nowMs - (r.last_modified_ms || 0));
    const recencyFactor = 0.88 + 0.24 * Math.exp(-ageMs / HALF_LIFE_MS); // [0.88, 1.12]
    // Slightly demote brand-new 1-2 step sessions unless exact match
    const tinyPenalty = r.step_count <= 2 && ageMs < 600_000 ? 0.55 : 1.0;
    const multiQueryBoost = 1 + 0.22 * (item.matchedQueries.size - 1);
    const titleBonus = (() => {
      const tLow = (r.session_title || '').toLowerCase();
      for (const q of item.matchedQueries) {
        for (const sp of buildQuerySpecs(q)) {
          const tok = (sp.original || sp.raw).toLowerCase();
          if (tok.length >= 2 && tLow.includes(tok)) return 1.25;
        }
      }
      return 1.0;
    })();
    const combinedScore =
      (item.rrf * 35 + Math.log1p(item.rawScore) * 0.45) * multiQueryBoost * titleBonus * recencyFactor * tinyPenalty;

    return {
      ...item,
      hits:queryHits.get(item.sessionId).hits,
      score: combinedScore,
      lineageRootId: r.lineage_root_id || item.sessionId,
      firstUserHash: r.first_user_hash || '',
      workspaceKey: (r.workspace || '').toLowerCase(),
      lastModifiedMs: r.last_modified_ms || 0,
    };
  });

  // Fold lineage (fork / exp_relay chains) AND cloned duplicates (identical first user turn in same workspace)
  if (collapseLineage && view==='sessions') {
    const multiNodeRoots = new Set(
      db
        .prepare("SELECT DISTINCT lineage_root_id FROM sessions WHERE lineage_root_id != '' AND lineage_root_id != session_id")
        .all()
        .map((x) => x.lineage_root_id)
    );
    const dupToFoldKey = new Map();
    const lineageMap = new Map();
    for (const it of items) {
      const inMultiChain = it.lineageRootId && (it.lineageRootId !== it.sessionId || multiNodeRoots.has(it.lineageRootId));
      const dupKey = it.firstUserHash ? `dup:${it.workspaceKey}:${it.firstUserHash}` : '';
      let foldKey = inMultiChain
        ? `lin:${it.lineageRootId}`
        : dupKey || `sid:${it.sessionId}`;
      if (dupKey && dupToFoldKey.has(dupKey)) {
        foldKey = dupToFoldKey.get(dupKey);
      } else if (dupKey) {
        dupToFoldKey.set(dupKey, foldKey);
      }
      const cur = lineageMap.get(foldKey);
      if (!cur) {
        lineageMap.set(foldKey, { primary: it, siblings: [it.sessionId] });
      } else {
        cur.siblings.push(it.sessionId);
        // Merge matched queries across lineage
        for (const mq of it.matchedQueries) cur.primary.matchedQueries.add(mq);
        // Pick higher score; within 6% band prefer the newer session (e.g. migrated/newer fork)
        const pickNew =
          it.score > cur.primary.score * 1.06 ||
          (Math.abs(it.score - cur.primary.score) <= cur.primary.score * 0.06 && it.lastModifiedMs > cur.primary.lastModifiedMs);
        if (pickNew) {
          it.matchedQueries = cur.primary.matchedQueries;
          cur.primary = it;
        }
      }
    }
    items = [...lineageMap.values()].map((g) => ({
      ...g.primary,
      foldedCount: g.siblings.length,
      foldedIds: g.siblings.filter((id) => id !== g.primary.sessionId),
    }));
  }

  if (sort === 'time') {
    items.sort((a,b) => b.lastModifiedMs-a.lastModifiedMs || b.score-a.score || a.sessionId.localeCompare(b.sessionId));
  } else {
    items.sort((a,b) => b.score-a.score || b.lastModifiedMs-a.lastModifiedMs || a.sessionId.localeCompare(b.sessionId));
  }

  if (view==='steps')return showSteps(db,items,role,limit,req,pageKey,notes,short);
  const paging=page(items,req,limit,pageKey,x=>[x.sessionId,x.lastModifiedMs,[...x.hits.keys()],x.foldedIds]);
  const {shown}=paging;
  const titleLine=hint=>'=== chat_history.search · 命中 '+items.length+' 组 · '+hint+' ===';
  const cards=[];

  if (shown.length === 0)notes.push('未找到匹配的历史会话。可放宽范围，换关键词，或使用 search_entity 反查名称。');
  for (let i = 0; i < shown.length; i++) {
    const lines=[];
    const it = shown[i];
    const r = it.bestChunk;
    const title = r.session_title || '(untitled)';
    const ws = r.workspace || '-';
    const matched=[];
    if(detail)for(const [name,group] of coverage) {
      if(group.direct.has(it.sessionId))matched.push(name);
      else if(group.partial.has(it.sessionId))matched.push(name+'（部分）');
    }
    const qTags=matched.length?' | 本窗匹配=['+matched.join(', ')+']':'';
    const foldTag = it.foldedCount > 1 ? ` | 血缘折叠 ${it.foldedCount} 个窗口 (含 ${it.foldedIds.map((x) => x.slice(0, 8)).join(',')})` : '';
    const chunkTag=it.hits.size>1?' (另 '+(it.hits.size-1)+' 个片段)':'';
    lines.push(
      `\n${req.start+i+1}. [${r.last_modified}] ${it.sessionId} | score=${it.score.toFixed(2)} | steps ${r.step_from}..${r.step_to}/${r.step_count}${chunkTag} | ws=${ws}`
    );
    lines.push(`   标题: ${title}${qTags}${foldTag}`);

    const steps=locate(db,it,role);
    const entity=!steps.length&&role==='all'?entityHit(db,it,short):'';
    if(steps.length) {
      const shownRoles=new Set();
      for (const x of steps) {
        if(shownRoles.has(x.role))continue;
        shownRoles.add(x.role);
        lines.push('   '+readHint(x,short)+' '+x.excerpt);
      }
      if (steps.length>shownRoles.size) lines.push('   命中步号 '+steps.slice(0,8).map(x=>x.step).join('、')+
        (steps.length>8?' 等共 '+steps.length+' 步':'')+'，可用 view="steps" 和 session_id 逐步查看。');
    } else {
      lines.push(entity?'   '+entity:'   仅有标题或分词线索，可对本会话使用 outline。');
    }
    if (r.unresolved && r.unresolved!=='[]')lines.push('   仅有简版的步号 '+r.unresolved);
    if (r.entities_summary && role==='all') lines.push('   实体 '+r.entities_summary);
    const top=steps[0];
    const desc=top?' '+readHint(top,short):entity?' '+entity:' [标题或分词，按会话查 outline]';
    const group=it.foldedCount>1?'（折叠 '+it.foldedCount+' 窗）':'';
    const brief=(req.start+i+1)+'. ['+r.last_modified.slice(0,10)+'] '+it.sessionId+desc+' '+
      shortText(title,69)+group+(top?' '+shortText(top.brief,205):'');
    cards.push({full:lines.join('\n'),brief});
  }
  if(cards.length)notes.push('原样复制 ref 给 read。context=users 查前后原话，跨窗指定 chain_end。context=window 看前 2 后 6 步。');
  return formatPage(paging,titleLine,notes,cards);
}

export function toolSearchEntity(args = {}, db = syncedDb()) {

  const rawVal = String(args.value || '').trim();
  if (!rawVal) throw new Error('search_entity 需要提供 value（文件路径、文件名、软件名或 URL 片段）');
  const normVal = rawVal.replace(/\\/g, '/').toLowerCase();
  const entType = args.type || 'all';
  const workspace = String(args.workspace || '').trim().toLowerCase();
  const excludeId = String(args.exclude_id || '').trim().toLowerCase();
  const limit = Math.max(1, Math.min(25, Number(args.limit || 12)));

  const clauses = ['instr(e.entity_norm, ?) > 0'];
  const params = [normVal];
  if (entType !== 'all') {
    clauses.push('e.entity_type = ?');
    params.push(entType);
  }
  const sessionId=args.session_id ? resolveSessionIdPrefix(db,args.session_id) : '';
  if(args.view && !['sessions','steps'].includes(args.view))throw Error('view 只支持 sessions 和 steps');
  const filter=scopePredicate({workspace,excludeId,sessionId});
  const short=shortener(directoryIds());
  const notes=indexNotes(db,{workspace,excludeId,sessionId});
  const req=pageRequest(args.cursor);
  const pageKey=['entities',normVal,entType,workspace,excludeId,sessionId,args.view||'sessions'];
  const rows=db.prepare(
    'SELECT e.id,e.session_id,e.entity_type,e.entity_norm,e.entity_display,e.first_step,e.hit_count,e.occurrences,'+
    's.title,s.workspace,s.step_count,s.last_modified,s.last_modified_ms,s.lineage_root_id,s.first_user_hash '+
    'FROM entity_refs e JOIN sessions s ON s.session_id=e.session_id WHERE '+clauses.join(' AND ')+filter.sql+
    ' ORDER BY e.hit_count DESC, s.last_modified_ms DESC, e.session_id, e.entity_norm, e.entity_type'
  ).all(...params,...filter.params);
  if (args.view==='steps') {
    const found=rows.flatMap(row=>JSON.parse(row.occurrences).map(item=>({
      ref:entityPointer(row.session_id,item,short),name:item.display, type:row.entity_type, id:row.id
    })));
    const paging=page(found,req,limit,pageKey,x=>[x.ref,x.name,x.id]);
    return formatPage(paging,hint=>'=== chat_history.search_entity · '+found.length+' 个出处 · '+hint+' ===',
      notes,paging.shown.map(x=>{
        const prefix=x.ref+' ['+x.type+'] ';
        return {full:prefix+x.name,brief:prefix+shortText(x.name,190)};
      }));
  }

  // Aggregate per lineage/session
  const multiNodeRoots = new Set(
    db
      .prepare("SELECT DISTINCT lineage_root_id FROM sessions WHERE lineage_root_id != '' AND lineage_root_id != session_id")
      .all()
      .map((x) => x.lineage_root_id)
  );
  const dupToRootKey = new Map();
  const byGroup = new Map();
  for (const r of rows) {
    const exactMatch = r.entity_norm === normVal || r.entity_norm.endsWith(`/${normVal}`) ? 2.0 : 1.0;
    const score = exactMatch * (1 + Math.log1p(r.hit_count));
    const inMultiChain = r.lineage_root_id && (r.lineage_root_id !== r.session_id || multiNodeRoots.has(r.lineage_root_id));
    const dupKey = r.first_user_hash ? `dup:${(r.workspace || '').toLowerCase()}:${r.first_user_hash}` : '';
    let root = inMultiChain
      ? `lin:${r.lineage_root_id}`
      : dupKey || `sid:${r.session_id}`;
    if (dupKey && dupToRootKey.has(dupKey)) {
      root = dupToRootKey.get(dupKey);
    } else if (dupKey) {
      dupToRootKey.set(dupKey, root);
    }
    const cur = byGroup.get(root);
    if (!cur) {
      byGroup.set(root, {
        sessionId: r.session_id,
        title: r.title || '(untitled)',
        workspace: r.workspace || '-',
        lastModified: r.last_modified,
        lastModifiedMs: r.last_modified_ms,
        stepCount: r.step_count,
        score,
        matches: [r],
      });
    } else {
      cur.score = Math.max(cur.score, score);
      if (r.last_modified_ms > cur.lastModifiedMs) {
        cur.sessionId = r.session_id;
        cur.title = r.title || cur.title;
        cur.lastModified = r.last_modified;
        cur.lastModifiedMs = r.last_modified_ms;
      }
      cur.matches.push(r);
    }
  }
  const ranked=[...byGroup.values()].sort((a,b)=>b.score-a.score || b.lastModifiedMs-a.lastModifiedMs || a.sessionId.localeCompare(b.sessionId));
  const paging=page(ranked,req,limit,pageKey,x=>[x.sessionId,x.matches.map(m=>m.id)]);
  if(!paging.shown.length)notes.push('未在历史会话实体表中找到匹配项。可用 search 检索正文。');
  const cards=paging.shown.map((it,i)=>{
    const mStr=it.matches.slice(0,4).map(m=>'['+m.entity_type+'] '+m.entity_display+' ('+entityPointer(m.session_id,JSON.parse(m.occurrences)[0],short)+' ×'+m.hit_count+')').join(' / ');
    const head=(req.start+i+1)+'. ['+it.lastModified+'] '+it.sessionId;
    const lead=it.matches[0];
    const extra=it.matches.length>1||lead.hit_count>1;
    const hint='展开所有出现位置可用 view="steps"';
    const full=['\n'+head+' | steps='+it.stepCount+' | ws='+it.workspace,'   标题 '+it.title,'   命中 '+mStr];
    if (it.matches.length>4 || it.matches.some(m=>m.hit_count>1))full.push('   '+hint);
    const brief=head+' '+entityPointer(lead.session_id,JSON.parse(lead.occurrences)[0],short)+' '+shortText(lead.entity_display,140)+(extra?' · '+hint:'');
    return {full:full.join('\n'),brief};
  });
  return formatPage(paging,hint=>'=== chat_history.search_entity · '+ranked.length+' 组 · '+hint+' ===',notes,cards);
}

export function toolList(args = {}, db = syncedDb()) {

  const workspace = String(args.workspace || '').trim().toLowerCase();
  const afterMs = args.after ? parseTimestampMs(args.after) : null;
  const beforeMs = args.before ? parseTimestampMs(args.before) : null;
  const includeUntitled = Boolean(args.include_untitled);
  const limit = Math.max(1, Math.min(50, Number(args.limit || 20)));

  checkDates(args,afterMs,beforeMs);
  const filter=scopePredicate({workspace,afterMs,beforeMs});
  const rows=db.prepare(
    'SELECT session_id,title,workspace,step_count,user_turns,last_modified,'+
    'fork_parent_id,relay_parent_id,has_transcript,entities_summary,indexed_at_ms,unresolved,source_issues FROM sessions s '+
    'WHERE s.nesting_depth=0'+(includeUntitled?'':" AND s.title != ''")+filter.sql+
    ' ORDER BY s.last_modified_ms DESC,s.session_id'
  ).all(...filter.params);
  const paging=page(rows,pageRequest(args.cursor),limit,['list',workspace,afterMs,beforeMs,includeUntitled],
    r=>[r.session_id,r.indexed_at_ms,r.last_modified,r.title,r.workspace,r.fork_parent_id,r.relay_parent_id]);
  const cards=paging.shown.map(r=>{
    const tags = [];
    if(r.relay_parent_id)tags.push('relay←'+r.relay_parent_id.slice(0,8));
    if(r.fork_parent_id)tags.push('fork←'+r.fork_parent_id.slice(0,8));
    if(!r.has_transcript)tags.push('no-log');
    if(r.unresolved!=='[]'||r.source_issues!=='[]')tags.push('日志未完全核对');
    const tag=tags.length?' ['+tags.join(', ')+']':'';
    const prefix='- ['+r.last_modified+'] '+r.session_id;
    const title=r.title||'(untitled)';
    const full=prefix+' | steps='+r.step_count+' turns='+r.user_turns+' | ws='+(r.workspace||'-')+' | '+
      title+tag+(r.entities_summary?' | 实体 '+r.entities_summary:'');
    return {full,brief:prefix+' '+shortText(title,72)+tag};
  });
  return formatPage(paging,hint=>'=== chat_history.list · '+rows.length+' 条 · '+hint+
    (includeUntitled?'，含无标题记录':'，仅有标题记录')+' ===',[],cards);
}

export function toolOutline(args = {}, db = syncedDb()) {
  const sid = resolveSessionIdPrefix(db, args.session_id);
  const includeSubagents = Boolean(args.include_subagents);

  const meta = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sid);
  const { compact, full } = getTranscriptPaths(sid);
  const primaryLog = fs.existsSync(compact) ? compact : (fs.existsSync(full) ? full : null);
  if (!primaryLog) {
    throw new Error(`会话 ${sid} 本地不存在 transcript.jsonl 或 transcript_full.jsonl (${compact})`);
  }

  const canonical = loadCanonicalEntries(primaryLog, false);
  const lineage = getLineageMembers(db, meta);

  const lines = [];
  lines.push(`=== chat_history.outline: ${sid} | ${meta?.title || '(local)'} ===`);
  lines.push(`工作区: ${meta?.workspace || '-'} | 最后修改: ${meta?.last_modified || '-'} | 总步数: ${meta?.step_count ?? canonical.length}`);
  lines.push(...indexNotes(db,{sessionId:sid}));
  if (lineage.length > 1) {
    lines.push(`血缘链 (${lineage.length} 窗口): ${lineage.map((x) => `${x.session_id.slice(0, 8)}(${x.last_modified.slice(0, 10)})`).join(' -> ')}`);
  }
  if (meta?.entities_summary) {
    lines.push(`核心实体: ${meta.entities_summary}`);
  }
  lines.push('');

  let turnNo = 0;
  for (const obj of canonical) {
    const step = obj.step_index;
    const ts = String(obj.created_at || '').slice(0, 19);
    const t = obj.type;
    if (t === 'CHECKPOINT') {
      lines.push(`  --- [Step ${step} | ${ts} | CHECKPOINT (Context Compaction)] ---`);
    } else if (t === 'SYSTEM_MESSAGE') {
      const fm = FORK_NOTICE_RE.exec(obj.content || '');
      if (fm) lines.push(`  --- [Step ${step} | ${ts} | FORKED FROM ${fm[1]}] ---`);
    } else if (t === 'USER_INPUT') {
      const { text, isUser, isHandoffSeed } = extractUserText(obj.content || '');
      if (isHandoffSeed) {
        lines.push(`  --- [Step ${step} | ${ts} | RELAY HANDOFF SEED] ---`);
        continue;
      }
      if (!isUser && !includeSubagents) continue;
      turnNo += 1;
      const flat = text.replace(/\s+/g, ' ').trim();
      const preview = flat.length > 140 ? `${flat.slice(0, 140)}…` : flat;
      const mediaCnt = Array.isArray(obj.media) ? obj.media.length : 0;
      const mediaTag = mediaCnt > 0 ? ` [+${mediaCnt} media]` : '';
      const roleTag = isUser ? `Turn #${turnNo}` : 'Subagent/Task';
      lines.push(`[${roleTag.padEnd(10)} | Step ${String(step).padEnd(4)} | ${ts}]${mediaTag} ${preview}`);
    }
  }
  lines.push(`=== 共 ${canonical.length} 条记录，用户发言 ${turnNo} 轮 ===`);
  return lines.join('\n');
}

const RELAY_SESSIONS_DIR = EXP_RELAY_SESSIONS_DIR;

function resolveRelayWindowSessionId(baseSid, targetWinNum) {
  if (!fs.existsSync(RELAY_SESSIONS_DIR)) return null;
  const loadMeta = (id) => {
    try {
      const p = path.join(RELAY_SESSIONS_DIR, id, 'meta.json');
      return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
    } catch {
      return null;
    }
  };

  // Walk up to root
  const chainUp = [];
  const seen = new Set();
  let cur = String(baseSid || '').toLowerCase();
  while (cur && !seen.has(cur) && chainUp.length < 256) {
    seen.add(cur);
    const m = loadMeta(cur);
    chainUp.push({ id: cur, meta: m });
    cur = m?.parentId ? String(m.parentId).toLowerCase() : '';
  }
  chainUp.reverse();
  // Also walk forward via relayedToId from the tail in case baseSid is an earlier window (e.g. W1) and caller asks for W3
  let fwd = chainUp[chainUp.length - 1]?.meta?.relayedToId
    ? String(chainUp[chainUp.length - 1].meta.relayedToId).toLowerCase()
    : '';
  while (fwd && !seen.has(fwd) && chainUp.length < 256) {
    seen.add(fwd);
    const m = loadMeta(fwd);
    chainUp.push({ id: fwd, meta: m });
    fwd = m?.relayedToId ? String(m.relayedToId).toLowerCase() : '';
  }

  for (let i = 0; i < chainUp.length; i++) {
    const win = Number(chainUp[i].meta?.window) || (i + 1);
    if (win === targetWinNum) return chainUp[i].id;
  }
  if (targetWinNum >= 1 && targetWinNum <= chainUp.length) {
    return chainUp[targetWinNum - 1].id;
  }
  return null;
}

function parseStepRange(spec) {
  if (!spec && spec !== 0) return [null, null];
  const s = String(spec).trim().replace(/^#/, '');
  const m = /^(\d+)\s*(?:\.\.|-|:|,)\s*(\d+)$/.exec(s);
  if (m) {
    const a = Number.parseInt(m[1], 10);
    const b = Number.parseInt(m[2], 10);
    return [Math.min(a, b), Math.max(a, b)];
  }
  if (/^\d+$/.test(s)) {
    const n = Number.parseInt(s, 10);
    return [Math.max(0, n - 2), n + 6];
  }
  throw new Error(`无效的 steps 格式 '${spec}'，请传如 "120..180"、单步号 "150" 或跨窗引用 "W1:24"`);
}

export function toolRead(args={},db) {
  if(args.ref!=null) {
    if(args.steps!=null||args.last!=null)throw Error('ref 和 steps、last 不能同时指定')
    const c=new Corpus()
    const session_id=args.session_id?c.source(args.session_id).id:undefined
    return readByRef({...args,session_id})
  }
  if(args.chain_end!=null||args.following!=null||args.context!=null||args.field!=null||args.offset!=null||args.key!=null||args.length!=null||args.ordinal!=null)
    throw Error('context、following、chain_end、field、key、ordinal、offset 和 length 请配合 ref 使用')
  db??=syncedDb()
  let sid=resolveSessionIdPrefix(db,args.session_id)
  let stepsSpec=args.steps
  if(typeof stepsSpec==='string'){
    const wm=/^#?((?:F\d+)?W(\d+)):(.+)$/i.exec(stepsSpec.trim())
    if(wm) {
      const c=new Corpus()
      const target=c.chain(sid).find(x=>x.name===wm[1].toUpperCase())
      // Older callers can address a descendant from a numbered ancestor.
      // A missing F prefix target must never fall back to the current branch.
      const mapped=target?.s.id??(/^W/i.test(wm[1])?resolveRelayWindowSessionId(sid,+wm[2]):null)
      if(!mapped)throw Error('此任务链没有窗口 '+wm[1])
      sid=mapped
      stepsSpec=wm[3].trim()
    }
  }

  const meta = db.prepare('SELECT title, workspace, last_modified FROM sessions WHERE session_id = ?').get(sid);

  const { compact, full } = getTranscriptPaths(sid);
  const primaryLog = fs.existsSync(compact) ? compact : (fs.existsSync(full) ? full : null);
  if (!primaryLog) {
    throw new Error(`会话 ${sid} 本地不存在 transcript.jsonl 或 transcript_full.jsonl (${compact})`);
  }

  const [sMin, sMax] = parseStepRange(stepsSpec);
  const issues=[];
  const entries = loadCanonicalEntries(primaryLog, true, issues);

  const userPositions = [];
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].type === 'USER_INPUT') {
      const { isUser } = extractUserText(entries[i].content || '');
      if (isUser) userPositions.push(i);
    }
  }

  let selected;
  if (sMin !== null && sMax !== null) {
    selected = entries.filter((e) => {
      const idx = Number.parseInt(String(e.step_index ?? -1), 10);
      return idx >= sMin && idx <= sMax;
    });
  } else {
    const lastN = Math.max(1, Number(args.last || 6));
    if (userPositions.length > lastN) {
      selected = entries.slice(userPositions[userPositions.length - lastN]);
    } else {
      selected = entries.slice(-100);
    }
  }

  const wantFull = Boolean(args.full);
  const includeThinking = Boolean(args.include_thinking);
  const includeTools = Boolean(args.include_tools);
  const includeCheckpoints = Boolean(args.include_checkpoints);
  const maxChars = wantFull ? null : Math.max(400, Number(args.max_chars || 3500));
  const MAX_TOTAL_OUTPUT = 26000;

  // Auto-restore truncated fields from transcript_full.jsonl (skip if primaryLog is already full)
  const needFull = new Set();
  if (primaryLog !== full) {
    for (const e of selected) {
      const t = e.type;
      const trunc = Array.isArray(e.truncated_fields) ? e.truncated_fields : [];
      const idx = Number.parseInt(String(e.step_index ?? -1), 10);
      if ((t === 'USER_INPUT' || t === 'PLANNER_RESPONSE') && (trunc.includes('content') || (includeThinking && trunc.includes('thinking')) || wantFull)) {
        needFull.add(idx);
      } else if (includeTools && (t === 'GENERIC' || t === 'PLANNER_RESPONSE') && trunc.length > 0 && wantFull) {
        needFull.add(idx);
      }
    }
  }
  const fullMap = loadFullStepsByIndex(full, needFull, issues);

  const clipText = (txt, stepNo) => {
    if (maxChars === null || txt.length <= maxChars) return txt;
    return `${txt.slice(0, maxChars)}\n... [已截断于 ${maxChars} 字符；如需原文请传 steps="${stepNo}..${stepNo}", full=true]`;
  };

  const out = [];
  let totalChars = 0;
  let stoppedAtStep = null;
  let foldedTools = [];

  const pushLine = (s) => {
    out.push(s);
    totalChars += s.length + 1;
  };

  const flushFolded = () => {
    if (foldedTools.length > 0) {
      pushLine(`  [Tools executed: ${foldedTools.join(', ')}]`);
      foldedTools = [];
    }
  };

  pushLine(`=== chat_history.read: ${sid} | ${meta?.title || '(local)'} ===`);
  if (meta?.workspace) pushLine(`工作区: ${meta.workspace} | 最后修改: ${meta.last_modified}`);

  if(issues.length)pushLine('未能解析 '+issues.map(x=>x.file+' 第 '+x.line+' 行').join('、'));
  if(!selected.length && sMin!==null)pushLine('该区间没有可用记录。请检查源会话和步号。');
  for (const orig of selected) {
    const step = orig.step_index;
    const idx = Number.parseInt(String(step ?? -1), 10);
    if (totalChars >= MAX_TOTAL_OUTPUT) {
      stoppedAtStep = idx;
      break;
    }

    const restored=fullMap.get(idx);
    const accept=restored && sameRevision(orig,restored);
    const e=accept ? restored : orig;
    if(!accept && (orig.truncated_fields||[]).includes('content') && (wantFull||orig.type==='PLANNER_RESPONSE'||orig.type==='USER_INPUT')) {
      pushLine('[Step '+idx+' 仅有简版，完整记录缺失或与当前版本不符]');
    }
    const t = e.type;
    const ts = String(e.created_at || '').slice(0, 19);

    if (t === 'CHECKPOINT') {
      flushFolded();
      pushLine(`\n========== [Step ${step} | ${ts} | CHECKPOINT] ==========`);
      if (includeCheckpoints) pushLine(clipText(String(e.content || '').trim(), step));
      continue;
    }

    if (t === 'SYSTEM_MESSAGE') {
      const fm = FORK_NOTICE_RE.exec(e.content || '');
      if (fm) {
        flushFolded();
        pushLine(`\n========== [Step ${step} | ${ts} | FORKED FROM ${fm[1]}] ==========`);
        if (!includeTools) continue;
      }
    }

    if (t === 'USER_INPUT') {
      flushFolded();
      const { text, isUser, isHandoffSeed } = extractUserText(e.content || '');
      const roleLabel = isHandoffSeed ? 'RELAY_HANDOFF' : isUser ? 'USER' : 'SUBAGENT/TASK';
      pushLine(`\n[Step ${step} | ${ts} | ${roleLabel}]`);
      const media = Array.isArray(e.media) ? e.media : [];
      for (const m of media) {
        pushLine(`  [Media: ${m.mime_type || ''} -> ${m.uri || ''}]`);
      }
      pushLine(clipText(text, step));
      continue;
    }

    if (t === 'PLANNER_RESPONSE') {
      const content = String(e.content || '').trim();
      const thinking = String(e.thinking || '').trim();
      const tcalls = Array.isArray(e.tool_calls) ? e.tool_calls : [];

      if (!content && !(includeThinking && thinking) && !includeTools) {
        for (const tc of tcalls) foldedTools.push(`${tc?.name || '?'}@${step}`);
        continue;
      }

      flushFolded();
      pushLine(`\n[Step ${step} | ${ts} | MODEL]`);
      if (includeThinking && thinking) {
        pushLine(`<thinking>\n${clipText(thinking, step)}\n</thinking>`);
      }
      if (content) {
        pushLine(clipText(content, step));
      }
      if (tcalls.length > 0) {
        if (includeTools) {
          for (const tc of tcalls) {
            pushLine(`  -> tool_call ${tc?.name}: ${clipText(JSON.stringify(tc?.args || {}), step)}`);
          }
        } else {
          pushLine(`  [+ tool_calls: ${tcalls.map((tc) => tc?.name || '?').join(', ')}]`);
        }
      }
      continue;
    }

    if (!includeTools && sMin===sMax && sMin!==null && (t==='GENERIC'||t==='ERROR_MESSAGE'||t==='SYSTEM_MESSAGE')) {
      pushLine('[Step '+step+' 为工具或系统记录，用 include_tools=true 展开]');
    }
    if (includeTools && (t === 'GENERIC' || t === 'ERROR_MESSAGE' || t === 'SYSTEM_MESSAGE')) {
      flushFolded();
      pushLine(`\n[Step ${step} | ${ts} | ${t}]`);
      pushLine(clipText(String(e.content || e.error || '').trim(), step));
    }
  }

  flushFolded();

  if (stoppedAtStep !== null) {
    const lastStepInSel = Number.parseInt(String(selected[selected.length - 1]?.step_index ?? stoppedAtStep), 10);
    pushLine(`\n... [已达单次输出保护上限 ${MAX_TOTAL_OUTPUT} 字符；请续传 steps="${stoppedAtStep}..${lastStepInSel}" 继续读取]`);
  }

  return out.join('\n');
}
