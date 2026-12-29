// Antigravity Pure-Local Read-Only History Indexer (Schema v7)
// Zero npm dependencies; requires Node.js v24+ (node:sqlite)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { filesFor, trajectory, UUID } from '../exp-relay/history/source.mjs';
import { extractForkParentFromRawSummary } from '../exp-relay/lib/protobuf.mjs';
import {
  FORK_NOTICE_RE,
  extractCleanUserText,
  getTranscriptPaths,
  loadCanonicalEntries,
  sameRevision,
  loadFullStepsByIndex,
} from '../exp-relay/lib/transcript.mjs';
import { extractEntitiesFromText } from './lib/entities.mjs';
import { toCjkBigramText } from './lib/query-plan.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MCP_ROOT = __dirname;
export const STATE_DIR = process.env.AGY_HISTORY_STATE_DIR
  ? path.resolve(process.env.AGY_HISTORY_STATE_DIR)
  : path.join(MCP_ROOT, '.state');
export const INDEX_DB_PATH = path.join(STATE_DIR, 'history-linked-v7.db');

const HOME = os.homedir();
export const AGY_ROOT = process.env.AGY_HOME
  ? path.resolve(process.env.AGY_HOME)
  : path.join(HOME, '.gemini', 'antigravity');
export const BRAIN_DIR = path.join(AGY_ROOT, 'brain');
export const SUMMARY_DB_PATH = path.join(AGY_ROOT, 'conversation_summaries.db');
export const ARCHIVE_DIR = path.join(AGY_ROOT, 'conversations_archive');
export const COLD_CATALOG_PATH = path.join(ARCHIVE_DIR, 'cold-catalog.json');
export const PRISM_CATALOG_PATH = path.join(ARCHIVE_DIR, '.last-catalog-index.json');
export const ANNOTATIONS_DIR = path.join(AGY_ROOT, 'annotations');
const RELAY_STATE_DIR = process.env.AGY_RELAY_STATE_DIR
  ? path.resolve(process.env.AGY_RELAY_STATE_DIR)
  : path.resolve(__dirname, '..', 'exp-relay', '.state');
export const EXP_RELAY_SESSIONS_DIR = path.join(RELAY_STATE_DIR, 'sessions');

const SCHEMA_VERSION = '7';
const COMMAND_KEYS = new Set(['CommandLine', 'command']);

export {
  toCjkBigramText,
  extractForkParentFromRawSummary,
  getTranscriptPaths,
  loadCanonicalEntries,
  sameRevision,
  loadFullStepsByIndex,
  extractEntitiesFromText,
};

export function extractUserText(rawContent) {
  const { text, isUser, isHandoffSeed } = extractCleanUserText(rawContent);
  return { text, isUser, isHandoffSeed };
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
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

export function parseTimestampMs(ts) {
  if (!ts) return 0;
  const s = String(ts).trim();
  const normalized = s.includes('T') ? s : s.replace(' ', 'T');
  const d = Date.parse(normalized);
  if (!Number.isNaN(d)) return d;
  const d2 = Date.parse(normalized.replace(/\.\d+/, ''));
  return Number.isNaN(d2) ? 0 : d2;
}

function formatUtcTimestamp(ms) {
  const n = Number(ms || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n).toISOString().replace('T', ' ').slice(0, 19);
}

function decodePbtxtString(rawStr) {
  let hasByteEscape = false;
  const bytes = [];
  for (let i = 0; i < rawStr.length; i++) {
    const ch = rawStr[i];
    if (ch === '\\' && i + 1 < rawStr.length) {
      const next = rawStr[i + 1];
      if (next >= '0' && next <= '7') {
        hasByteEscape = true;
        let oct = next;
        let step = 1;
        while (step < 3 && i + 1 + step < rawStr.length && rawStr[i + 1 + step] >= '0' && rawStr[i + 1 + step] <= '7') {
          oct += rawStr[i + 1 + step];
          step++;
        }
        bytes.push(Number.parseInt(oct, 8));
        i += step;
        continue;
      }
      if (next === 'x' && i + 3 < rawStr.length && /^[0-9a-fA-F]{2}$/.test(rawStr.slice(i + 2, i + 4))) {
        hasByteEscape = true;
        bytes.push(Number.parseInt(rawStr.slice(i + 2, i + 4), 16));
        i += 3;
        continue;
      }
      i++;
      if (next === 'n') bytes.push(10);
      else if (next === 'r') bytes.push(13);
      else if (next === 't') bytes.push(9);
      else if (next === '"') bytes.push(34);
      else if (next === '\\') bytes.push(92);
      else bytes.push(...Buffer.from(next, 'utf8'));
    } else {
      bytes.push(...Buffer.from(ch, 'utf8'));
    }
  }
  return hasByteEscape
    ? Buffer.from(bytes).toString('utf8')
    : rawStr.replace(/\\"/g, '"').replace(/\\n/g, ' ').replace(/\\\\/g, '\\');
}

function readAnnotationTitle(sid) {
  try {
    const fp = path.join(ANNOTATIONS_DIR, `${sid}.pbtxt`);
    if (!fs.existsSync(fp)) return '';
    const raw = fs.readFileSync(fp, 'utf8');
    const tm = raw.match(/\btitle:\s*"((?:[^"\\]|\\.)*)"/);
    return tm ? decodePbtxtString(tm[1]).replace(/\s+/g, ' ').trim() : '';
  } catch {
    return '';
  }
}

function extractForkParentFromLogHead(sid) {
  try {
    const { compact, full } = getTranscriptPaths(sid);
    const tp = fs.existsSync(compact) ? compact : fs.existsSync(full) ? full : null;
    if (!tp) return '';
    const st = fs.statSync(tp);
    const len = Math.min(st.size, 65536);
    if (len <= 0) return '';
    const fd = fs.openSync(tp, 'r');
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, 0);
      const fm = FORK_NOTICE_RE.exec(buf.toString('utf8'));
      const pid = fm ? fm[1].toLowerCase() : '';
      return UUID.test(pid) && pid !== sid ? pid : '';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function loadArchiveCatalogEntries() {
  const coldCatalogEntries = {};
  let prismEntries = {};
  const coldStoreDirs = [];
  try {
    if (fs.existsSync(ARCHIVE_DIR)) {
      const ents = fs.readdirSync(ARCHIVE_DIR, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of ents) {
        const lowerName = ent.name.toLowerCase();
        if (ent.isFile() && lowerName.endsWith('cold-catalog.json')) {
          try {
            const parsed = JSON.parse(fs.readFileSync(path.join(ARCHIVE_DIR, ent.name), 'utf8'));
            if (parsed && typeof parsed.entries === 'object' && parsed.entries) {
              Object.assign(coldCatalogEntries, parsed.entries);
            }
          } catch {}
        } else if (ent.isDirectory() && (lowerName === 'cold-store' || lowerName.endsWith('-cold-store'))) {
          coldStoreDirs.push(path.join(ARCHIVE_DIR, ent.name));
        }
      }
    }
  } catch {}
  try {
    if (fs.existsSync(PRISM_CATALOG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(PRISM_CATALOG_PATH, 'utf8'));
      if (parsed && typeof parsed.entries === 'object' && parsed.entries) {
        prismEntries = parsed.entries;
      }
    }
  } catch {}
  return { coldCatalogEntries, prismEntries, coldStoreDirs };
}

// --- Database Lifecycle & Schema ---
let _cachedDb = null;

export function openIndexDb() {
  if (_cachedDb) return _cachedDb;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  _cachedDb = createIndex(INDEX_DB_PATH);
  return _cachedDb;
}

function chunkSchema(prefix = '') {
  const ddl = `    CREATE TABLE IF NOT EXISTS chunks (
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
`;
  return prefix ? ddl.replaceAll('chunks', prefix + 'chunks') : ddl;
}

export function createIndex(filename = ':memory:') {
  const db = new DatabaseSync(filename, { timeout: 10000 });
  db.exec('PRAGMA busy_timeout = 10000');
  db.function('history_lower', { deterministic: true }, (value) => String(value ?? '').toLowerCase());

  const populated = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1")
    .get();
  if (populated) {
    let version;
    try {
      version = db.prepare("SELECT v FROM meta_kv WHERE k='schema_version'").get()?.v;
    } catch {}
    if (version !== SCHEMA_VERSION) {
      db.close();
      throw Error('目标库已有其他结构，请提供独立的实验库路径');
    }
  }

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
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
  const forkMap = new Map();
  const subagentSet = new Set();
  if (!fs.existsSync(EXP_RELAY_SESSIONS_DIR)) return { parentMap, forkMap, subagentSet };
  let entries;
  try {
    entries = fs.readdirSync(EXP_RELAY_SESSIONS_DIR, { withFileTypes: true });
  } catch {
    return { parentMap, forkMap, subagentSet };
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
      if (pid && cid !== pid) parentMap.set(cid, pid);
      const fid = meta.forkedFromId ? String(meta.forkedFromId).toLowerCase() : '';
      if (fid && cid !== fid) forkMap.set(cid, fid);
    } catch {}
  }
  return { parentMap, forkMap, subagentSet };
}

export function buildChunksAndEntitiesForSession(sessionId, title) {
  const files = filesFor(sessionId);
  const data = trajectory({ id: sessionId }, files);
  const entries = data.steps.filter((e) => e.type !== 'EPHEMERAL_MESSAGE');
  const gaps = data.compactOnly
    ? entries.filter((e) => e.truncated_fields?.includes('content')).map((e) => e.step_index)
    : [];
  return assembleEntries(title, entries, { gaps, issues: data.issues, rows: data.rows });
}

export function assembleEntries(title, entries, { gaps = [], restored = [], issues = [], rows = new Map() } = {}) {
  const unresolved = new Set(gaps);
  function originFor(step, field, value, base = 0) {
    const rev = rows.get(step)?.rev;
    return (match) => {
      let offset = Math.max(0, base + (match?.index || 0) - 85);
      if (/[\uDC00-\uDFFF]/.test(value.charAt(offset))) offset--;
      return { field, rev, offset };
    };
  }
  const chunks = [];
  const entityMap = new Map();

  let locations = [];
  let offsets = { user: 0, assistant: 0 };
  let curUserParts = [];
  let curAgentParts = [];
  let curEntities = new Set();
  let curStepFrom = null;
  let curStepTo = 0;
  let curChars = 0;
  let curTurns = 0;
  let totalUserTurns = 0;
  let firstUserHash = '';

  const append = (role, step, text) => {
    const parts = role === 'user' ? curUserParts : curAgentParts;
    const from = offsets[role];
    const to = from + text.length;
    locations.push({ step, role, from, to, rev: rows.get(step)?.rev, partial: unresolved.has(step) });
    parts.push(text);
    offsets[role] = to + 1;
    curChars += text.length;
    extractEntitiesFromText(text, step, entityMap, curEntities, originFor(step, 'text', text));
  };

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
    offsets = { user: 0, assistant: 0 };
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
      if (isHandoffSeed || !text) continue;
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
        for (const [i, tc] of tcalls.entries()) {
          let args = tc?.args ?? tc?.arguments;
          if (typeof args === 'string') {
            try { args = JSON.parse(args); } catch {}
          }
          if (!args || typeof args !== 'object') continue;
          for (const key of [
            'Path',
            'path',
            'file_path',
            'AbsolutePath',
            'CommandLine',
            'command',
            'Url',
            'url',
            'query',
            'TargetFile',
            'SearchPath',
          ]) {
            const val = args[key];
            if (typeof val === 'string' && val.length > 0 && val.length <= 2000) {
              extractEntitiesFromText(val, step, entityMap, curEntities, originFor(step, 'input.' + (i + 1) + '.' + key, val), {
                isCommandField: COMMAND_KEYS.has(key),
              });
            }
          }
          if (Array.isArray(args.urls)) {
            const raw = JSON.stringify(args);
            let start = raw.indexOf('"urls":[');
            for (const u of args.urls.slice(0, 10)) {
              if (typeof u !== 'string') continue;
              const index = raw.indexOf(JSON.stringify(u), start);
              extractEntitiesFromText(u, step, entityMap, curEntities, originFor(step, 'input.' + (i + 1), raw, Math.max(0, index + 1)));
              if (index >= 0) start = index + JSON.stringify(u).length;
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

  const sortedEntities = [...entityMap.values()].sort((a, b) => {
    const typeRank = (t) => (t === 'ext_file' ? 4 : t === 'tool_cmd' ? 3 : t === 'url' ? 2 : 1);
    return b.hitCount * 2 + typeRank(b.type) - (a.hitCount * 2 + typeRank(a.type));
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
    chunks,
    gaps,
    restored,
    issues,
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
      insEntity.run(
        m.sessionId,
        ent.type,
        ent.norm,
        ent.display,
        ent.firstStep,
        ent.hitCount,
        JSON.stringify(ent.occurrences)
      );
    }
  };
}

const lastSyncByDb = new WeakMap();

export function syncIndex({ force = false, throttleMs = 2000, database } = {}) {
  const db = database ?? openIndexDb();
  const now = Date.now();
  const prevSyncMs = lastSyncByDb.get(db) || 0;
  if (!force && prevSyncMs > 0 && now - prevSyncMs < throttleMs) {
    return { skipped: true };
  }

  if (!fs.existsSync(SUMMARY_DB_PATH)) {
    throw new Error(`未找到 Antigravity 会话摘要库: ${SUMMARY_DB_PATH}`);
  }

  const agyDb = new DatabaseSync(SUMMARY_DB_PATH, { readOnly: true, timeout: 3000 });
  let agyRows = [];
  let agySubRows = [];
  try {
    agyDb.exec('PRAGMA busy_timeout = 3000;');
    agyRows = agyDb
      .prepare('SELECT * FROM conversation_summaries WHERE nesting_depth = 0')
      .all();
    agySubRows = agyDb
      .prepare('SELECT conversation_id FROM conversation_summaries WHERE nesting_depth > 0')
      .all();
  } finally {
    agyDb.close();
  }

  const existingMap = new Map();
  for (const row of db
    .prepare(
      'SELECT session_id, title, step_count, last_modified, lineage_root_id, workspace, fork_parent_id, relay_parent_id, has_transcript, transcript_mtime_ms, transcript_size, full_stamp, indexed_at_ms FROM sessions'
    )
    .all()) {
    existingMap.set(row.session_id, row);
  }

  const { parentMap: relayParentMap, forkMap: relayForkMap, subagentSet } = loadExpRelayMeta();
  const knownSubagentSids = new Set(subagentSet);
  for (const sr of agySubRows) {
    const sid = String(sr.conversation_id || '').toLowerCase();
    if (UUID.test(sid)) knownSubagentSids.add(sid);
  }

  const parsedMetaMap = new Map();
  for (const r of agyRows) {
    const sid = String(r.conversation_id || '').toLowerCase();
    if (!UUID.test(sid)) continue;
    const rawColParent = String(r.parent_conversation_id || '').trim().toLowerCase();
    const colFork = UUID.test(rawColParent) && rawColParent !== sid ? rawColParent : '';
    const forkParent = extractForkParentFromRawSummary(r.raw_summary) || colFork || relayForkMap.get(sid) || '';
    const relayParent = relayParentMap.get(sid) || '';

    parsedMetaMap.set(sid, {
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

  // Merge cold-tiered main conversations (*cold-catalog.json & Prism .last-catalog-index.json)
  // that Antigravity's summary store reconciliation removed from conversation_summaries.db.
  const { coldCatalogEntries, prismEntries, coldStoreDirs } = loadArchiveCatalogEntries();
  for (const [rawKey, entry] of Object.entries(coldCatalogEntries)) {
    if (!entry || typeof entry !== 'object') continue;
    const sid = String(entry.id || rawKey || '').toLowerCase();
    if (!UUID.test(sid)) continue;
    if (entry.isSubagent === true || Number(entry.nestingDepth || 0) > 0 || knownSubagentSids.has(sid)) {
      knownSubagentSids.add(sid);
      continue;
    }
    const rawFork = String(entry.forkParentId || '').trim().toLowerCase();
    const entryFork = UUID.test(rawFork) && rawFork !== sid ? rawFork : '';
    const rawRelay = String(entry.relayParentId || '').trim().toLowerCase();
    const entryRelay = UUID.test(rawRelay) && rawRelay !== sid ? rawRelay : '';
    const existingHot = parsedMetaMap.get(sid);
    if (existingHot) {
      if (!existingHot.workspace && entry.workspaceUris) {
        existingHot.workspace = cleanWorkspaceUris(entry.workspaceUris);
      }
      if (!existingHot.forkParentId && entryFork) existingHot.forkParentId = entryFork;
      if (!existingHot.relayParentId && entryRelay) existingHot.relayParentId = entryRelay;
      if (!existingHot.title && entry.title) {
        existingHot.title = String(entry.title).replace(/\s+/g, ' ').trim();
      }
      continue;
    }
    const { compact, full } = getTranscriptPaths(sid);
    const hasColdDb = coldStoreDirs.some((dir) => fs.existsSync(path.join(dir, `${sid}.db`)));
    if (!fs.existsSync(compact) && !fs.existsSync(full) && !hasColdDb) continue;

    const prev = existingMap.get(sid);
    const forkParent =
      entryFork ||
      relayForkMap.get(sid) ||
      (prev?.fork_parent_id ? String(prev.fork_parent_id).toLowerCase() : '') ||
      extractForkParentFromLogHead(sid) ||
      '';
    const relayParent = entryRelay || relayParentMap.get(sid) || '';
    const lastModifiedMs = Number(entry.updatedMs || 0) || parseTimestampMs(entry.lastModifiedTime);
    const lastModified = entry.lastModifiedTime
      ? String(entry.lastModifiedTime).slice(0, 19)
      : formatUtcTimestamp(lastModifiedMs);
    const title = String(entry.title || prev?.title || readAnnotationTitle(sid) || '')
      .replace(/\s+/g, ' ')
      .trim();

    parsedMetaMap.set(sid, {
      sessionId: sid,
      title,
      workspace: cleanWorkspaceUris(entry.workspaceUris) || prev?.workspace || '',
      stepCount: Number(entry.stepCount || prev?.step_count || 0),
      lastModified,
      lastModifiedMs,
      nestingDepth: 0,
      forkParentId: forkParent,
      relayParentId: relayParent,
    });
  }

  for (const [rawKey, entry] of Object.entries(prismEntries)) {
    if (!entry || typeof entry !== 'object') continue;
    const sid = String(rawKey || '').toLowerCase();
    if (!UUID.test(sid)) continue;
    if (entry.subagent === true || knownSubagentSids.has(sid)) {
      knownSubagentSids.add(sid);
      continue;
    }
    if (parsedMetaMap.has(sid)) continue;
    const { compact, full } = getTranscriptPaths(sid);
    if (!fs.existsSync(compact) && !fs.existsSync(full)) continue;

    const prev = existingMap.get(sid);
    const forkParent =
      relayForkMap.get(sid) ||
      (prev?.fork_parent_id ? String(prev.fork_parent_id).toLowerCase() : '') ||
      extractForkParentFromLogHead(sid) ||
      '';
    const relayParent = relayParentMap.get(sid) || '';
    const lastModifiedMs = Number(entry.lastModifiedMs || 0);
    const lastModified = formatUtcTimestamp(lastModifiedMs) || prev?.last_modified || '';
    const title = String(entry.title || prev?.title || readAnnotationTitle(sid) || '')
      .replace(/\s+/g, ' ')
      .trim();

    parsedMetaMap.set(sid, {
      sessionId: sid,
      title,
      workspace: prev?.workspace || '',
      stepCount: Number(entry.stepCount || prev?.step_count || 0),
      lastModified,
      lastModifiedMs,
      nestingDepth: 0,
      forkParentId: forkParent,
      relayParentId: relayParent,
    });
  }

  const parsedMeta = [...parsedMetaMap.values()];
  const parentOf = new Map();
  for (const m of parsedMeta) {
    if (m.relayParentId) parentOf.set(m.sessionId, m.relayParentId);
    else if (m.forkParentId) parentOf.set(m.sessionId, m.forkParentId);
  }
  for (const [cid, pid] of relayParentMap.entries()) {
    if (!parentOf.has(cid)) parentOf.set(cid, pid);
  }
  for (const [cid, fid] of relayForkMap.entries()) {
    if (!parentOf.has(cid)) parentOf.set(cid, fid);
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
  const deferred = [];
  let updatedMeta = 0;
  let skippedNoise = 0;
  const activeSids = new Set();

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const m of parsedMeta) {
      activeSids.add(m.sessionId);
      const lineageRoot = resolveRoot(m.sessionId);
      const prev = existingMap.get(m.sessionId);

      const isUntitled = !m.title;
      const skipSubagentOrTiny = isUntitled && (subagentSet.has(m.sessionId) || m.stepCount < 4);
      const { compact, full } = getTranscriptPaths(m.sessionId);
      const primaryLog = fs.existsSync(compact) ? compact : fs.existsSync(full) ? full : null;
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

      const becameExcludedSubagent = skipSubagentOrTiny && prev && Number(prev.has_transcript) === 1;
      const contentUnchanged =
        !force &&
        !becameExcludedSubagent &&
        prev &&
        prev.transcript_mtime_ms === mtimeMs &&
        prev.transcript_size === size &&
        prev.full_stamp === fullStamp &&
        prev.title === m.title &&
        (prev.indexed_at_ms > 0 || !hasLogFile);

      if (contentUnchanged) {
        if (
          prev.step_count !== m.stepCount ||
          prev.workspace !== m.workspace ||
          prev.fork_parent_id !== m.forkParentId ||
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

      if (!hasLogFile) {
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
          now,
          fullStamp,
          '[]',
          '[]'
        );
        updatedMeta++;
        continue;
      }

      // Single-pass transcript parse: avoids reading untitled multi-turn transcripts twice from disk.
      let parsed;
      try {
        parsed = buildChunksAndEntitiesForSession(m.sessionId, m.title);
      } catch (e) {
        const reason = { reason: e.code || 'READ_ERROR', line: 0 };
        deferred.push({ id: m.sessionId, ...reason });
        if (prev) {
          db.prepare('UPDATE sessions SET indexed_at_ms=0,source_issues=? WHERE session_id=?').run(
            JSON.stringify([reason]),
            m.sessionId
          );
        } else {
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
            1,
            0,
            0,
            0,
            '',
            0,
            '',
            '[]',
            JSON.stringify([reason])
          );
        }
        continue;
      }

      if (isUntitled && parsed.userTurns < 2) {
        skippedNoise++;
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
          now,
          fullStamp,
          '[]',
          '[]'
        );
        updatedMeta++;
        continue;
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
        now,
        fullStamp,
        JSON.stringify(parsed.gaps),
        JSON.stringify(parsed.issues)
      );
      updatedContent++;
    }

    for (const oldSid of existingMap.keys()) {
      if (!activeSids.has(oldSid)) {
        const { compact, full } = getTranscriptPaths(oldSid);
        const keepSurvivingMainLog =
          !knownSubagentSids.has(oldSid) && (fs.existsSync(compact) || fs.existsSync(full));
        if (!keepSurvivingMainLog) {
          delChunks.run(oldSid);
          delEntities.run(oldSid);
          db.prepare('DELETE FROM sessions WHERE session_id = ?').run(oldSid);
        }
      }
    }

    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }

  const doneAt = Date.now();
  lastSyncByDb.set(db, doneAt);
  return {
    skipped: false,
    totalSessions: parsedMeta.length,
    updatedContent,
    deferred,
    updatedMeta,
    skippedNoise,
    elapsedMs: doneAt - now,
  };
}
