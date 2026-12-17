// Antigravity Pure-Local Read-Only History Indexer
// Zero npm dependencies; requires Node.js v24+ (node:sqlite)
import fs from 'node:fs';
import {filesFor,trajectory,UUID} from '../exp-relay/history/source.mjs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MCP_ROOT = __dirname;
export const STATE_DIR = process.env.AGY_HISTORY_STATE_DIR ? path.resolve(process.env.AGY_HISTORY_STATE_DIR) : path.join(MCP_ROOT, '.state');
export const INDEX_DB_PATH = path.join(STATE_DIR, 'history-linked-v7.db');

const HOME = os.homedir();
export const AGY_ROOT = process.env.AGY_HOME ? path.resolve(process.env.AGY_HOME) : path.join(HOME, '.gemini', 'antigravity');
export const BRAIN_DIR = path.join(AGY_ROOT, 'brain');
export const SUMMARY_DB_PATH = path.join(AGY_ROOT, 'conversation_summaries.db');
const RELAY_STATE_DIR = process.env.AGY_RELAY_STATE_DIR
  ? path.resolve(process.env.AGY_RELAY_STATE_DIR)
  : path.resolve(__dirname, '..', 'exp-relay', '.state');
export const EXP_RELAY_SESSIONS_DIR = path.join(RELAY_STATE_DIR, 'sessions');

const SCHEMA_VERSION = '7';

const USER_REQ_RE = /<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/;
const HANDOFF_HEADER_MARKER = '# 上下文交接（零摘要自动接力）';
const FORK_NOTICE_RE = /<fork_notice>\s*This conversation was branched from a previous conversation \(ID:\s*([0-9a-fA-F-]{36})\)/;

// --- CJK Bigram & Text Helpers ---
const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;

export function toCjkBigramText(text) {
  if (!text) return '';
  const runs = String(text).match(CJK_RUN_RE);
  if (!runs) return '';
  const out = [];
  for (const run of runs) {
    if (run.length === 1) {
      out.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        out.push(run.slice(i, i + 2));
      }
    }
  }
  return out.join(' ');
}

export function extractForkParentFromRawSummary(blob) {
  if (!blob || blob.length === 0) return '';
  const data = blob instanceof Uint8Array ? blob : Buffer.from(blob);
  let p = 0;
  const n = data.length;
  while (p < n) {
    let tag = 0;
    let shift = 0;
    while (p < n) {
      const b = data[p++];
      tag |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    if (tag === 0) break;
    const fieldNo = tag >>> 3;
    const wireType = tag & 7;
    if (wireType === 0) {
      while (p < n && (data[p] & 0x80)) p++;
      p++;
    } else if (wireType === 1) {
      p += 8;
    } else if (wireType === 5) {
      p += 4;
    } else if (wireType === 2) {
      let len = 0;
      let s = 0;
      while (p < n) {
        const b = data[p++];
        len |= (b & 0x7f) << s;
        if ((b & 0x80) === 0) break;
        s += 7;
      }
      if (p + len > n) break;
      if (fieldNo === 24 && len === 36) {
        try {
          const id = Buffer.from(data.subarray(p, p + len)).toString('ascii').toLowerCase();
          if (/^[0-9a-f-]{36}$/.test(id)) return id;
        } catch {
          return '';
        }
      }
      p += len;
    } else {
      break;
    }
  }
  return '';
}

export function cleanWorkspaceUris(rawUris) {
  if (!rawUris) return '';
  try {
    const arr = JSON.parse(rawUris);
    if (Array.isArray(arr)) {
      return arr
        .map((u) => decodeURIComponentSafe(String(u)).replace(/^file:\/\/\/?/i, ''))
        .filter(Boolean)
        .join(', ');
    }
  } catch {}
  return decodeURIComponentSafe(String(rawUris)).replace(/^file:\/\/\/?/i, '');
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function parseTimestampMs(ts) {
  if (!ts) return 0;
  const s = String(ts).trim();
  const normalized = s.includes('T') ? s : s.replace(' ', 'T');
  const d = Date.parse(normalized);
  if (!Number.isNaN(d)) return d;
  const d2 = Date.parse(normalized.replace(/\.\d+/, ''));
  return Number.isNaN(d2) ? 0 : d2;
}

export function extractUserText(rawContent) {
  const raw = String(rawContent || '');
  if (!raw) return { text: '', isUser: false, isHandoffSeed: false };
  const m = USER_REQ_RE.exec(raw);
  if (m) {
    const body = m[1].trim();
    const isHandoffSeed = body.startsWith(HANDOFF_HEADER_MARKER);
    return { text: body, isUser: !isHandoffSeed, isHandoffSeed };
  }
  const stripped = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
  const isHandoffSeed = stripped.startsWith(HANDOFF_HEADER_MARKER);
  return { text: stripped, isUser: false, isHandoffSeed };
}

export function getTranscriptPaths(sessionId) {
  const dir = path.join(BRAIN_DIR, sessionId, '.system_generated', 'logs');
  return {
    dir,
    compact: path.join(dir, 'transcript.jsonl'),
    full: path.join(dir, 'transcript_full.jsonl'),
  };
}

export function loadCanonicalEntries(jsonlPath, skipEphemeral = false, issues = []) {
  if (!fs.existsSync(jsonlPath)) return [];
  const raw = fs.readFileSync(jsonlPath, 'utf8');
  const activeMap = new Map();
  let fallbackSeq = -1;
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      issues.push({file:path.basename(jsonlPath),line:i+1,reason:'invalid_json',nulPrefix:line.match(/^\x00+/)?.[0].length||0});
      continue;
    }
    if(!obj || Array.isArray(obj) || typeof obj!=='object') {
      issues.push({file:path.basename(jsonlPath),line:i+1,reason:'non_object'});
      continue;
    }
    const rawIdx = obj.step_index;
    if (rawIdx === undefined || rawIdx === null) {
      fallbackSeq -= 1;
      activeMap.set(fallbackSeq, obj);
      continue;
    }
    const idx = Number.parseInt(String(rawIdx), 10);
    if (Number.isNaN(idx)) {
      issues.push({file:path.basename(jsonlPath),line:i+1,reason:'bad_step'});
      continue;
    }
    if (obj.type === 'USER_INPUT' || activeMap.has(idx)) {
      for (const k of activeMap.keys()) {
        if (k >= idx) activeMap.delete(k);
      }
    }
    activeMap.set(idx, obj);
  }
  const ordered = [...activeMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);
  return skipEphemeral ? ordered.filter((e) => e.type !== 'EPHEMERAL_MESSAGE') : ordered;
}

// Keep compact and full logs separate. Only join entries from the same effective revision.
export function sameRevision(short, full) {
  if (!short || !full || Number(short.step_index) !== Number(full.step_index) ||
      short.type !== full.type || short.source !== full.source ||
      !short.created_at || short.created_at !== full.created_at) return false;
  const a = String(short.content ?? ''), b = String(full.content ?? '');
  if (full.truncated_fields?.includes('content')) return false;
  if (!short.truncated_fields?.includes('content')) return a === b;
  // A matching timestamp and the first few words are not enough. AGY names
  // the omitted UTF-8 byte count between the two verbatim halves.
  const markers = [...a.matchAll(/\n<truncated (\d+) bytes>\n/g)];
  if (markers.length!==1 || !b) return false;
  const marker=markers[0], before=a.slice(0,marker.index), after=a.slice(marker.index+marker[0].length);
  const bytes=Number(marker[1]);
  return bytes>0 && before.length>0 && after.length>0 && b.startsWith(before) &&
    b.endsWith(after) && Buffer.byteLength(b)-Buffer.byteLength(before)-Buffer.byteLength(after)===bytes;
}

export function loadFullStepsByIndex(fullPath, stepIndices, issues = []) {
  const found = new Map();
  if (!stepIndices?.size || !fs.existsSync(fullPath)) return found;
  for (const obj of loadCanonicalEntries(fullPath, true, issues)) {
    const idx = Number(obj.step_index);
    if (stepIndices.has(idx)) found.set(idx, obj);
  }
  return found;
}

function forIndex(compact, fullPath, issues) {
  const need = new Set(compact.filter(e =>
    (e.type === 'PLANNER_RESPONSE' || e.type === 'USER_INPUT') &&
    e.truncated_fields?.includes('content')).map(e => Number(e.step_index)));
  const full = loadFullStepsByIndex(fullPath, need, issues);
  const gaps = [], restored = [];
  const entries = compact.map(e => {
    const step = Number(e.step_index);
    if (!need.has(step)) return e;
    const match = full.get(step);
    if (!sameRevision(e, match)) {
      gaps.push(step);
      return e;
    }
    restored.push(step);
    // Do not change call arguments, tool payloads, hidden fields or role metadata.
    return {...e, content: match.content};
  });
  return {entries, gaps, restored};
}

// --- Entity Extraction (Pure Regex, Fast & Clean) ---
const WIN_PATH_RE = /(?:file:\/\/\/)?([A-Za-z]:[\\/][^"'`<>\r\n\t|?*()（）\[\]{}，。；：、]{2,160})/g;
const POSIX_PATH_RE = /(?:^|[\s"'`(])(\/(?:Users|home|opt|var|etc|srv|mnt|Volumes)\/[^"'`<>\r\n\t\s|?*()（）\[\]{}，。；：、]{2,160})/g;
const URL_RE = /https?:\/\/[^\s"'`<>)\]]{4,200}/gi;
const EXT_FILE_RE = /\b([A-Za-z0-9_.\-]{2,64}\.(?:ipa|apk|exe|msi|dmg|deb|appimage|py|mjs|cjs|js|ts|tsx|jsx|rs|go|java|kt|cs|cpp|h|json|toml|yaml|yml|md|sql|db|sqlite|ps1|sh|bat|vbs|lnk|zip|7z|rar|pdf|epub|html|css))\b/gi;
const CMD_PROG_RE = /(?:^|[\s;&|(])([A-Za-z][A-Za-z0-9_\-]{2,32}\.exe)\b/gi;

const IGNORED_PATH_PARTS = [
  '/.system_generated/steps/',
  '/.system_generated/logs/',
  '/appdata/local/temp/',
  '/node_modules/',
  '/__pycache__/',
];

const IGNORED_URL_HOSTS = new Set([
  'vertexaisearch.cloud.google.com',
  'www.w3.org',
  'schemas.microsoft.com',
  'localhost',
  '127.0.0.1',
]);

const IGNORED_EXT_FILES = new Set([
  'transcript.jsonl',
  'transcript_full.jsonl',
  'output.txt',
  'package.json',
  'tsconfig.json',
  'index.js',
  'index.ts',
  'index.html',
  'readme.md',
  'agents.md',
  'gemini.md',
  'skill.md',
  'hooks.json',
  'mcp_config.json',
  'cmd.exe',
  'powershell.exe',
  'pwsh.exe',
  'python.exe',
  'node.exe',
]);

function normalizeWinPath(rawPath) {
  let raw = String(rawPath || '');
  // Reject JSON-escaped literals like "f:\n  txt = ..." or "c:\t..."
  if (/^[A-Za-z]:\\[ntr]/i.test(raw)) return null;
  let p = raw
    .split(/\s+--?[A-Za-z]/)[0]
    .split(/\s{2,}/)[0]
    .trim()
    .replace(/^[`"']+|[`"',.;:)\]}>]+$/g, '')
    .replace(/\\/g, '/');
  // Trim trailing line anchor like #L120 or :12
  p = p.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '').trim();
  const low = p.toLowerCase();
  for (const ign of IGNORED_PATH_PARTS) {
    if (low.includes(ign)) return null;
  }
  if (p.length < 5 || p.length > 180) return null;
  if (/[=$]/.test(p)) return null;
  // Must have at least one path segment after drive
  if (!/^[a-z]:\/[^/]+/i.test(p)) return null;
  return p;
}

function normalizePosixPath(rawPath) {
  let p = String(rawPath || '')
    .trim()
    .replace(/^[`"']+|[`"',.;:)\]}>]+$/g, '');
  p = p.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '').trim();
  const low = p.toLowerCase();
  for (const ign of IGNORED_PATH_PARTS) {
    if (low.includes(ign)) return null;
  }
  if (p.length < 7 || p.length > 180 || /[=$]/.test(p)) return null;
  if (!/^\/[^/]+\/[^/]+/.test(p)) return null;
  return p;
}

function normalizeUrl(rawUrl) {
  let u = String(rawUrl || '').replace(/[.,;:!?)\]}>'"]+$/g, '');
  if (u.includes('%7B') || u.includes('%7b') || u.includes('{')) return null;
  try {
    const parsed = new URL(u);
    const host = parsed.hostname.toLowerCase();
    if (IGNORED_URL_HOSTS.has(host)) return null;
    // Compact GitHub / general URLs without tracking query strings
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const display = `${parsed.protocol}//${host}${cleanPath}`;
    if (display.length > 160) return display.slice(0, 160);
    return display;
  } catch {
    return null;
  }
}

export function extractEntitiesFromText(text, stepIndex, entityMap, perChunkSet, origin=()=>({})) {
  if (!text) return;
  const s = String(text);

  const add = (type, display) => {
    if (!display) return;
    const norm = display.toLowerCase();
    const key = `${type}\0${norm}`;
    const existing = entityMap.get(key);
    if (existing) {
      existing.hitCount += 1;
      existing.occurrences.push({step:stepIndex,display,...origin(m)});
      if (stepIndex < existing.firstStep) existing.firstStep = stepIndex;
    } else if (entityMap.size < 400) {
      entityMap.set(key, { type, norm, display, firstStep: stepIndex, hitCount: 1, occurrences:[{step:stepIndex,display,...origin(m)}] });
    }
    if (perChunkSet && perChunkSet.size < 80) {
      perChunkSet.add(display);
      // For file paths, also add basename so FTS easily hits basename
      if (type === 'file') {
        const base = path.posix.basename(display);
        if (base && base.length >= 3) perChunkSet.add(base);
      }
    }
  };

  WIN_PATH_RE.lastIndex = 0;
  let m;
  let count = 0;
  while ((m = WIN_PATH_RE.exec(s)) !== null && count < 40) {
    const np = normalizeWinPath(m[1]);
    if (np) {
      add('file', np);
      count++;
    }
  }

  POSIX_PATH_RE.lastIndex = 0;
  count = 0;
  while ((m = POSIX_PATH_RE.exec(s)) !== null && count < 40) {
    const np = normalizePosixPath(m[1]);
    if (np) {
      add('file', np);
      count++;
    }
  }

  URL_RE.lastIndex = 0;
  count = 0;
  while ((m = URL_RE.exec(s)) !== null && count < 25) {
    const nu = normalizeUrl(m[0]);
    if (nu) {
      add('url', nu);
      count++;
    }
  }

  EXT_FILE_RE.lastIndex = 0;
  count = 0;
  while ((m = EXT_FILE_RE.exec(s)) !== null && count < 40) {
    const fn = m[1];
    const low = fn.toLowerCase();
    if (!IGNORED_EXT_FILES.has(low) && !/^\d+\.\d+/.test(fn)) {
      add('ext_file', fn);
      count++;
    }
  }

  CMD_PROG_RE.lastIndex = 0;
  count = 0;
  while ((m = CMD_PROG_RE.exec(s)) !== null && count < 20) {
    const exe = m[1];
    const low = exe.toLowerCase();
    if (!IGNORED_EXT_FILES.has(low)) {
      add('tool_cmd', exe);
      count++;
    }
  }
}

// --- Database Lifecycle & Schema ---
let _cachedDb = null;

export function openIndexDb() {
  if (_cachedDb) return _cachedDb;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  _cachedDb = createIndex(INDEX_DB_PATH);
  return _cachedDb;
}

// Keep the pre-upgrade compact ranking corpus isolated from full-text recovery.
// They are updated atomically, and the original v4 database remains untouched.
function chunkSchema(prefix='') {
  const ddl=`    CREATE TABLE IF NOT EXISTS chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      step_from INTEGER NOT NULL,
      step_to INTEGER NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      user_body TEXT NOT NULL DEFAULT '',
      entities_body TEXT NOT NULL DEFAULT '',
      agent_body TEXT NOT NULL DEFAULT '',
      locations TEXT NOT NULL DEFAULT '[]',
      title_cjk TEXT NOT NULL DEFAULT '',
      user_cjk TEXT NOT NULL DEFAULT '',
      entities_cjk TEXT NOT NULL DEFAULT '',
      agent_cjk TEXT NOT NULL DEFAULT '',
      UNIQUE(session_id, chunk_index)
    );

    -- ASCII/Unicode exact word boundary index (e.g. ipa matches ios.ipa, NOT Participant)
    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts_word USING fts5(
      title,
      user_body,
      entities_body,
      agent_body,
      content='chunks',
      content_rowid='id',
      tokenize="unicode61"
    );

    -- CJK 2-gram index (supports 2+ char Chinese queries with native BM25)
    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts_cjk USING fts5(
      title_cjk,
      user_cjk,
      entities_cjk,
      agent_cjk,
      content='chunks',
      content_rowid='id',
      tokenize="unicode61"
    );

    -- Trigram fallback for >=4 char camelCase/identifier substring search
    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts_trigram USING fts5(
      title,
      user_body,
      entities_body,
      agent_body,
      content='chunks',
      content_rowid='id',
      tokenize="trigram"
    );

    CREATE TRIGGER IF NOT EXISTS trg_chunks_ai AFTER INSERT ON chunks BEGIN
      INSERT INTO chunks_fts_word(rowid, title, user_body, entities_body, agent_body)
        VALUES (new.id, new.title, new.user_body, new.entities_body, new.agent_body);
      INSERT INTO chunks_fts_cjk(rowid, title_cjk, user_cjk, entities_cjk, agent_cjk)
        VALUES (new.id, new.title_cjk, new.user_cjk, new.entities_cjk, new.agent_cjk);
      INSERT INTO chunks_fts_trigram(rowid, title, user_body, entities_body, agent_body)
        VALUES (new.id, new.title, new.user_body, new.entities_body, new.agent_body);
    END;

    CREATE TRIGGER IF NOT EXISTS trg_chunks_ad AFTER DELETE ON chunks BEGIN
      INSERT INTO chunks_fts_word(chunks_fts_word, rowid, title, user_body, entities_body, agent_body)
        VALUES ('delete', old.id, old.title, old.user_body, old.entities_body, old.agent_body);
      INSERT INTO chunks_fts_cjk(chunks_fts_cjk, rowid, title_cjk, user_cjk, entities_cjk, agent_cjk)
        VALUES ('delete', old.id, old.title_cjk, old.user_cjk, old.entities_cjk, old.agent_cjk);
      INSERT INTO chunks_fts_trigram(chunks_fts_trigram, rowid, title, user_body, entities_body, agent_body)
        VALUES ('delete', old.id, old.title, old.user_body, old.entities_body, old.agent_body);
    END;

`
  return prefix?ddl.replaceAll('chunks',prefix+'chunks'):ddl
}

export function createIndex(filename = ':memory:') {
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA busy_timeout=15000')
  db.function('history_lower',{deterministic:true},value => String(value??'').toLowerCase());
  // Never clear an existing database from another schema, even if a caller
  // accidentally supplies the live index filename.
  const populated=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
  if(populated) {
    let version;
    try {version=db.prepare("SELECT v FROM meta_kv WHERE k='schema_version'").get()?.v} catch {}
    if(version!==SCHEMA_VERSION) {
      db.close();
      throw Error('目标库已有其他结构，请提供独立的实验库路径');
    }
  }

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA busy_timeout = 5000;
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta_kv (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      workspace TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified TEXT NOT NULL DEFAULT '',
      last_modified_ms INTEGER NOT NULL DEFAULT 0,
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      fork_parent_id TEXT NOT NULL DEFAULT '',
      relay_parent_id TEXT NOT NULL DEFAULT '',
      lineage_root_id TEXT NOT NULL DEFAULT '',
      first_user_hash TEXT NOT NULL DEFAULT '',
      has_transcript INTEGER NOT NULL DEFAULT 0,
      transcript_mtime_ms INTEGER NOT NULL DEFAULT 0,
      transcript_size INTEGER NOT NULL DEFAULT 0,
      full_stamp TEXT NOT NULL DEFAULT '',
      unresolved TEXT NOT NULL DEFAULT '[]',
      source_issues TEXT NOT NULL DEFAULT '[]',
      user_turns INTEGER NOT NULL DEFAULT 0,
      entities_summary TEXT NOT NULL DEFAULT '',
      indexed_at_ms INTEGER NOT NULL DEFAULT 0
    );

    ${chunkSchema()}
    CREATE TABLE IF NOT EXISTS entity_refs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_norm TEXT NOT NULL,
      entity_display TEXT NOT NULL,
      first_step INTEGER NOT NULL DEFAULT 0,
      hit_count INTEGER NOT NULL DEFAULT 1,
      occurrences TEXT NOT NULL DEFAULT '[]',
      UNIQUE(session_id, entity_type, entity_norm)
    );

    CREATE INDEX IF NOT EXISTS idx_entity_norm ON entity_refs(entity_norm);
    CREATE INDEX IF NOT EXISTS idx_entity_type_norm ON entity_refs(entity_type, entity_norm);
    CREATE INDEX IF NOT EXISTS idx_entity_session ON entity_refs(session_id);
    CREATE INDEX IF NOT EXISTS idx_chunks_session ON chunks(session_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_mtime ON sessions(last_modified_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_lineage ON sessions(lineage_root_id);
  `);

  db.prepare("INSERT OR REPLACE INTO meta_kv(k, v) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
  return db;
}

function loadExpRelayMeta() {
  const parentMap = new Map();
  const subagentSet = new Set();
  if (!fs.existsSync(EXP_RELAY_SESSIONS_DIR)) return { parentMap, subagentSet };
  let entries;
  try {
    entries = fs.readdirSync(EXP_RELAY_SESSIONS_DIR, { withFileTypes: true });
  } catch {
    return { parentMap, subagentSet };
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const metaPath = path.join(EXP_RELAY_SESSIONS_DIR, ent.name, 'meta.json');
    try {
      if (!fs.existsSync(metaPath)) continue;
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const cid = String(meta.conversationId || ent.name).toLowerCase();
      if (!cid) continue;
      if (meta.isSubagent === true) subagentSet.add(cid);
      const pid = meta.parentId ? String(meta.parentId).toLowerCase() : '';
      if (pid && cid !== pid) {
        parentMap.set(cid, pid);
      }
    } catch {}
  }
  return { parentMap, subagentSet };
}

function hasMultipleHumanTurns(jsonlPath) {
  try {
    const raw = fs.readFileSync(jsonlPath, 'utf8');
    const seenSteps = new Set();
    for (const line of raw.split(/\r?\n/)) {
      if (!line.includes('"USER_INPUT"')) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj?.type !== 'USER_INPUT') continue;
      const { isUser } = extractUserText(obj.content || '');
      if (!isUser) continue;
      const idx = Number.parseInt(String(obj.step_index ?? -1), 10);
      seenSteps.add(Number.isNaN(idx) ? `anon_${seenSteps.size}` : idx);
      if (seenSteps.size >= 2) return true;
    }
  } catch {}
  return false;
}

export function buildChunksAndEntitiesForSession(sessionId, title) {
  const files = filesFor(sessionId);
  const data = trajectory({ id: sessionId }, files);
  const entries = data.steps.filter((e) => e.type !== 'EPHEMERAL_MESSAGE');
  const gaps = data.compactOnly ? entries.filter((e) => e.truncated_fields?.includes('content')).map((e) => e.step_index) : [];
  return assembleEntries(title, entries, { gaps, issues: data.issues, rows: data.rows });
}

export function assembleEntries(title,entries,{gaps=[],restored=[],issues=[],rows=new Map()}={}) {
  const unresolved = new Set(gaps);
  function originFor(step,field,value,base=0) {
    const rev=rows.get(step)?.rev;
    return match=>{
      let offset=Math.max(0,base+(match?.index||0)-85)
      if(/[\uDC00-\uDFFF]/.test(value.charAt(offset)))offset--
      return {field,rev,offset}
    }
  }
  const chunks = [];
  const entityMap = new Map();

  // One item per original message. Never sever the tail of a long answer.
  // Offsets count UTF-16 code units in the corresponding, newline-joined field.
  const append = (role, step, text) => {
    const parts = role === 'user' ? curUserParts : curAgentParts;
    const from = offsets[role];
    const to = from + text.length;
    locations.push({step, role, from, to, rev:rows.get(step)?.rev, partial:unresolved.has(step)});
    parts.push(text);
    offsets[role] = to + 1;
    curChars += text.length;
    extractEntitiesFromText(text, step, entityMap, curEntities,originFor(step,'text',text));
  };
  let locations = [], offsets = { user:0, assistant:0 };
  let curUserParts = [];
  let curAgentParts = [];
  let curEntities = new Set();
  let curStepFrom = null;
  let curStepTo = 0;
  let curChars = 0;
  let curTurns = 0;
  let totalUserTurns = 0;
  let firstUserHash = '';

  const flushChunk = () => {
    if (curUserParts.length === 0 && curAgentParts.length === 0 && curEntities.size === 0) return;
    const userBody = curUserParts.join('\n').trim();
    const agentBody = curAgentParts.join('\n').trim();
    const entitiesBody = [...curEntities].join(' ').trim();
    chunks.push({
      chunkIndex: chunks.length,
      stepFrom: curStepFrom ?? 0,
      stepTo: curStepTo,
      title,
      userBody,
      entitiesBody,
      agentBody,
      locations,
    });
    locations = [];
    offsets = { user:0, assistant:0 };
    curUserParts = [];
    curAgentParts = [];
    curEntities = new Set();
    curStepFrom = null;
    curChars = 0;
    curTurns = 0;
  };

  for (const obj of entries) {
    const step = Number.parseInt(String(obj.step_index ?? 0), 10) || 0;
    const type = obj.type;

    if (type === 'CHECKPOINT') {
      flushChunk();
      continue;
    }

    if (type === 'USER_INPUT') {
      const { text, isUser, isHandoffSeed } = extractUserText(obj.content || '');
      if (isHandoffSeed) continue;
      if (!text) continue;
      if (isUser) {
        totalUserTurns += 1;
        if (!firstUserHash) {
          const normFirst = text.replace(/\s+/g, '').slice(0, 160).toLowerCase();
          if (normFirst.length >= 10) {
            firstUserHash = crypto.createHash('sha1').update(normFirst).digest('hex').slice(0, 12);
          }
        }
        if (curTurns >= 4 || curChars >= 6500) {
          flushChunk();
        }
        curTurns += 1;
        if (curStepFrom === null) curStepFrom = step;
        curStepTo = step;
        append('user', step, text);
      }
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const content = String(obj.content || '').trim();
      const tcalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];

      if (content) {
        if (curStepFrom === null) curStepFrom = step;
        curStepTo = step;
        append('assistant', step, content);
      }

      if (tcalls.length > 0) {
        if (curStepFrom === null) curStepFrom = step;
        curStepTo = step;
        for (const [i,tc] of tcalls.entries()) {
          const args = tc?.args;
          if (!args || typeof args !== 'object') continue;
          // Only extract entities from compact path/url/command/query keys to avoid bloated file contents
          for (const key of ['Path', 'path', 'file_path', 'AbsolutePath', 'CommandLine', 'Url', 'url', 'query', 'TargetFile', 'SearchPath']) {
            const val = args[key];
            if (typeof val === 'string' && val.length > 0 && val.length <= 2000) {
              extractEntitiesFromText(val, step, entityMap, curEntities,originFor(step,'input.'+(i+1)+'.'+key,val));
            }
          }
          if (Array.isArray(args.urls)) {
            const raw=JSON.stringify(args)
            let start=raw.indexOf('"urls":[')
            for (const u of args.urls.slice(0, 10)) {
              if(typeof u!=='string')continue
              const index=raw.indexOf(JSON.stringify(u),start)
              extractEntitiesFromText(u,step,entityMap,curEntities,originFor(step,'input.'+(i+1),raw,Math.max(0,index+1)))
              if(index>=0)start=index+JSON.stringify(u).length
            }
          }
        }
      }

      if (curChars >= 10000) {
        flushChunk();
      }
    }
  }

  flushChunk();

  // Summarize top entities for fast overview in list/outline
  const sortedEntities = [...entityMap.values()].sort((a, b) => {
    const typeRank = (t) => (t === 'ext_file' ? 4 : t === 'tool_cmd' ? 3 : t === 'url' ? 2 : 1);
    return (b.hitCount * 2 + typeRank(b.type)) - (a.hitCount * 2 + typeRank(a.type));
  });
  const topNames = [];
  const seenBase = new Set();
  for (const e of sortedEntities) {
    const label = e.type === 'file' ? path.posix.basename(e.display) : e.display;
    const key = label.toLowerCase();
    if (seenBase.has(key)) continue;
    seenBase.add(key);
    topNames.push(label);
    if (topNames.length >= 8) break;
  }

  return {
    chunks, gaps, restored, issues,
    entities: [...entityMap.values()],
    userTurns: totalUserTurns,
    firstUserHash,
    entitiesSummary: topNames.join(', '),
  };
}

export function prepareChunkWriter(db) {
  const insChunk = db.prepare(`
    INSERT INTO chunks (
      session_id, chunk_index, step_from, step_to,
      title, user_body, entities_body, agent_body,
      title_cjk, user_cjk, entities_cjk, agent_cjk, locations
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insEntity = db.prepare(`
    INSERT OR REPLACE INTO entity_refs (
      session_id, entity_type, entity_norm, entity_display, first_step, hit_count, occurrences
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  return (m, parsed) => {
    const titleCjk = toCjkBigramText(m.title);
    for (const ch of parsed.chunks) {
      insChunk.run(
        m.sessionId,
        ch.chunkIndex,
        ch.stepFrom,
        ch.stepTo,
        ch.title,
        ch.userBody,
        ch.entitiesBody,
        ch.agentBody,
        titleCjk,
        toCjkBigramText(ch.userBody),
        toCjkBigramText(ch.entitiesBody),
        toCjkBigramText(ch.agentBody),
        JSON.stringify(ch.locations ?? [])
      );
    }

    for (const ent of parsed.entities) {
      insEntity.run(m.sessionId, ent.type, ent.norm, ent.display, ent.firstStep, ent.hitCount, JSON.stringify(ent.occurrences));
    }
  };
}

let _lastSyncMs = 0;

export function syncIndex({ force = false, throttleMs = 2000, database } = {}) {
  const now = Date.now();
  if (!force && _lastSyncMs > 0 && now - _lastSyncMs < throttleMs) {
    return { skipped: true };
  }

  const db = database??openIndexDb();
  if (!fs.existsSync(SUMMARY_DB_PATH)) {
    throw new Error(`未找到 Antigravity 会话摘要库: ${SUMMARY_DB_PATH}`);
  }

  const agyDb = new DatabaseSync(SUMMARY_DB_PATH, { readOnly: true });
  let agyRows = [];
  try {
    agyDb.exec('PRAGMA busy_timeout = 3000;');
    agyRows = agyDb
      .prepare(
        `SELECT conversation_id, title, step_count, last_modified_time, workspace_uris, nesting_depth, raw_summary
         FROM conversation_summaries
         WHERE nesting_depth = 0`
      )
      .all();
  } finally {
    agyDb.close();
  }

  const { parentMap: relayParentMap, subagentSet } = loadExpRelayMeta();

  // Build parent graph to compute lineage_root_id for all sessions
  const parentOf = new Map();
  const parsedMeta = [];
  for (const r of agyRows) {
    const sid = String(r.conversation_id || '').toLowerCase();
    if (!UUID.test(sid)) continue;
    const forkParent = extractForkParentFromRawSummary(r.raw_summary);
    const relayParent = relayParentMap.get(sid) || '';
    if (relayParent) parentOf.set(sid, relayParent);
    else if (forkParent) parentOf.set(sid, forkParent);

    parsedMeta.push({
      sessionId: sid,
      title: String(r.title || '').replace(/\s+/g, ' ').trim(),
      workspace: cleanWorkspaceUris(r.workspace_uris),
      stepCount: Number(r.step_count || 0),
      lastModified: String(r.last_modified_time || '').slice(0, 19),
      lastModifiedMs: parseTimestampMs(r.last_modified_time),
      nestingDepth: Number(r.nesting_depth || 0),
      forkParentId: forkParent,
      relayParentId: relayParent,
    });
  }

  const resolveRoot = (sid) => {
    let cur = sid;
    const visited = new Set([cur]);
    for (let depth = 0; depth < 256; depth++) {
      const p = parentOf.get(cur);
      if (!p || visited.has(p)) break;
      visited.add(p);
      cur = p;
    }
    return cur;
  };

  // Load existing indexed state
  const existingMap = new Map();
  for (const row of db.prepare('SELECT session_id, title, step_count, last_modified, lineage_root_id, workspace, fork_parent_id, relay_parent_id, transcript_mtime_ms, transcript_size, full_stamp, indexed_at_ms FROM sessions').all()) {
    existingMap.set(row.session_id, row);
  }

  const upsertSession = db.prepare(`
    INSERT INTO sessions (
      session_id, title, workspace, step_count, last_modified, last_modified_ms,
      nesting_depth, fork_parent_id, relay_parent_id, lineage_root_id, first_user_hash,
      has_transcript, transcript_mtime_ms, transcript_size, user_turns, entities_summary, indexed_at_ms, full_stamp, unresolved, source_issues
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      title=excluded.title,
      workspace=excluded.workspace,
      step_count=excluded.step_count,
      last_modified=excluded.last_modified,
      last_modified_ms=excluded.last_modified_ms,
      nesting_depth=excluded.nesting_depth,
      fork_parent_id=excluded.fork_parent_id,
      relay_parent_id=excluded.relay_parent_id,
      lineage_root_id=excluded.lineage_root_id,
      first_user_hash=excluded.first_user_hash,
      has_transcript=excluded.has_transcript,
      transcript_mtime_ms=excluded.transcript_mtime_ms,
      transcript_size=excluded.transcript_size,
      full_stamp=excluded.full_stamp,
      unresolved=excluded.unresolved,
      source_issues=excluded.source_issues,
      user_turns=excluded.user_turns,
      entities_summary=excluded.entities_summary,
      indexed_at_ms=excluded.indexed_at_ms
  `);

  const updateMetaOnly = db.prepare(`
    UPDATE sessions
    SET title=?, workspace=?, step_count=?, last_modified=?, last_modified_ms=?,
        fork_parent_id=?, relay_parent_id=?, lineage_root_id=?
    WHERE session_id=?
  `);

  const delChunks = db.prepare('DELETE FROM chunks WHERE session_id=?');
  const delEntities = db.prepare('DELETE FROM entity_refs WHERE session_id = ?');
  const insertParsed = prepareChunkWriter(db);

  let updatedContent = 0;
  const deferred=[];
  let updatedMeta = 0;
  let skippedNoise = 0;
  const activeSids = new Set();

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const m of parsedMeta) {
      activeSids.add(m.sessionId);
      const lineageRoot = resolveRoot(m.sessionId);
      const prev = existingMap.get(m.sessionId);

      // Full-text index titled main conversations AND untitled multi-turn human conversations (>=2 user turns);
      // skip single-turn automated/workflow subagent runs to avoid polluting global recall.
      const isUntitled = !m.title;
      const skipSubagentOrTiny = isUntitled && (subagentSet.has(m.sessionId) || m.stepCount < 4);
      const { compact, full } = getTranscriptPaths(m.sessionId);
      const primaryLog = fs.existsSync(compact) ? compact : (fs.existsSync(full) ? full : null);
      let fullStamp = '';
      let hasLogFile = false;
      let mtimeMs = 0;
      let size = 0;
      if (!skipSubagentOrTiny && primaryLog) {
        try {
          const st = fs.statSync(primaryLog);
          hasLogFile = true;
          mtimeMs = Math.floor(st.mtimeMs);
          size = st.size;
          if (fs.existsSync(full)) {
            const fullStat = fs.statSync(full);
            fullStamp = [st.mtimeMs, st.ctimeMs, fullStat.mtimeMs, fullStat.ctimeMs, fullStat.size].join('/');
          }
        } catch {}
      }

      const contentUnchanged =
        !force &&
        prev &&
        prev.transcript_mtime_ms === mtimeMs &&
        prev.transcript_size === size &&
        prev.full_stamp === fullStamp &&
        prev.title === m.title &&
        (prev.indexed_at_ms > 0 || !hasLogFile);

      if (contentUnchanged) {
        if (
          prev.step_count !== m.stepCount ||
          prev.workspace !== m.workspace || prev.fork_parent_id !== m.forkParentId ||
          prev.relay_parent_id !== m.relayParentId ||
          prev.last_modified !== m.lastModified ||
          prev.lineage_root_id !== lineageRoot
        ) {
          updateMetaOnly.run(
            m.title,
            m.workspace,
            m.stepCount,
            m.lastModified,
            m.lastModifiedMs,
            m.forkParentId,
            m.relayParentId,
            lineageRoot,
            m.sessionId
          );
          updatedMeta++;
        }
        continue;
      }

      const shouldIndex = hasLogFile && (!isUntitled || hasMultipleHumanTurns(primaryLog));
      if (!shouldIndex) {
        if (isUntitled) skippedNoise++;
        delChunks.run(m.sessionId);
        delEntities.run(m.sessionId);
        upsertSession.run(
          m.sessionId,
          m.title,
          m.workspace,
          m.stepCount,
          m.lastModified,
          m.lastModifiedMs,
          m.nestingDepth,
          m.forkParentId,
          m.relayParentId,
          lineageRoot,
          '',
          0,
          mtimeMs,
          size,
          0,
          '',
          now, fullStamp, '[]', '[]'
        );
        updatedMeta++;
        continue;
      }

      let parsed
      try{parsed=buildChunksAndEntitiesForSession(m.sessionId,m.title)}
      catch(e){
        // A live write, missing peer, or damaged session cannot prevent the rest
        // of the update. Retain existing rows, mark and retry on the next sync.
        const reason={reason:e.code||'READ_ERROR',line:0}
        deferred.push({id:m.sessionId,...reason})
        if(prev)db.prepare("UPDATE sessions SET indexed_at_ms=0,source_issues=? WHERE session_id=?")
          .run(JSON.stringify([reason]),m.sessionId)
        else upsertSession.run(m.sessionId,m.title,m.workspace,m.stepCount,m.lastModified,m.lastModifiedMs,
          m.nestingDepth,m.forkParentId,m.relayParentId,lineageRoot,'',1,0,0,0,'',0,'','[]',JSON.stringify([reason]))
        continue
      }
      delChunks.run(m.sessionId);
      delEntities.run(m.sessionId);

      insertParsed(m, parsed);

      upsertSession.run(
        m.sessionId,
        m.title,
        m.workspace,
        m.stepCount,
        m.lastModified,
        m.lastModifiedMs,
        m.nestingDepth,
        m.forkParentId,
        m.relayParentId,
        lineageRoot,
        parsed.firstUserHash,
        1,
        mtimeMs,
        size,
        parsed.userTurns,
        parsed.entitiesSummary,
        now, fullStamp, JSON.stringify(parsed.gaps), JSON.stringify(parsed.issues)
      );
      updatedContent++;
    }

    // Prune deleted sessions
    for (const oldSid of existingMap.keys()) {
      if (!activeSids.has(oldSid)) {
        delChunks.run(oldSid);
        delEntities.run(oldSid);
        db.prepare('DELETE FROM sessions WHERE session_id = ?').run(oldSid);
      }
    }

    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }

  _lastSyncMs = Date.now();
  return {
    skipped: false,
    totalSessions: parsedMeta.length,
    updatedContent,
    deferred,
    updatedMeta,
    skippedNoise,
    elapsedMs: _lastSyncMs - now,
  };
}
