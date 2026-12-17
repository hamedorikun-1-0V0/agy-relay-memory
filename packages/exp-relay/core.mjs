// Experimental Context Auto-Relay Core Library for Antigravity 2.37+
// Pure Node.js v24+ (zero npm dependencies; uses node:sqlite, fs, path)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { loadWindow, shortener, directoryIds } from './history/source.mjs';
import { idOf } from './history/records.mjs';
import { saveTracked, unresolvedSave } from './progress.mjs';
import { home, stateDetails } from './history/notes.mjs';
export { stateDetails };
import { appendChange, readChanges } from './history/changes.mjs';
import { appendLine, noteId, sourceBook, warnings } from './history/evidence.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROTO_ROOT = __dirname;
export const STATE_ROOT = process.env.AGY_RELAY_STATE_DIR ? path.resolve(process.env.AGY_RELAY_STATE_DIR) : path.join(__dirname, '.state');
export const SESSIONS_DIR = path.join(STATE_ROOT, 'sessions');

const HOME = os.homedir();
export const AGY_ROOT = process.env.AGY_HOME ? path.resolve(process.env.AGY_HOME) : path.join(HOME, '.gemini', 'antigravity');
export const BRAIN_DIR = path.join(AGY_ROOT, 'brain');
export const CONV_DIR = path.join(AGY_ROOT, 'conversations');
export const DAEMON_DIR = path.join(AGY_ROOT, 'daemon');
export const SUMMARY_DB_PATH = path.join(AGY_ROOT, 'conversation_summaries.db');

const MAX_LINEAGE_DEPTH = 256;
const FORK_NOTICE_RE = /This conversation was branched from a previous conversation \(ID:\s*([0-9a-fA-F-]{36})\)/;
const forkParentCache = new Map();

export const DEFAULT_CONFIG = {
  thresholdTokens: 400000,         // 400k regular line: triggers once a turn runs >= minToolStepsAfterHuman tool steps
  hardThresholdTokens: 435000,     // 435k anti-compaction guard: triggers even on plain chat (<12 tool steps) before ~448k-512k native compaction
  cooldownSteps: 60,               // Minimum trajectory steps in a fresh window before allowing another switch
  minDeltaTokensAfterSeed: 12000,  // Minimum token growth after initial handoff seed
  maxConsecutiveRelays: 4,         // Max unattended window relays without a new human prompt
  minQuotaRemainingPct: 5,         // Stop unattended consecutive auto-relay if active model 5h quota < 5% (first interactive hop only stops at <=0.5%)
  quotaGuardMode: 'auto',          // 'auto' (enforce when quotaInfo exists; allow quota-less accounts) | 'strict' | 'skip-unknown' | 'off'
  maxUnloggedStepsGate: 20,        // Max tool steps allowed after last state_append before new_context soft-gates
  minToolStepsAfterHuman: 12,      // Between 400k and 435k, let short Q&A finish in-place unless >= 12 non-relay tool steps ran
  autoFocusNewWindow: true,        // Switch foreground UI onto the new window automatically via CDP SPA navigation
  enableWorkflowSelfGuard: false,  // Optional guard for custom agents with excludeDefaultComponents: true
  handoffMaxTokens: 15000,
  handoffMaxBytes: 40000,          // Keep below read_file 46,080-byte single-call ceiling so 1 read_file call reads 100% of handoff.md
  handoffMaxLines: 720,            // Keep below read_file 800-line single-call ceiling
  recentDialogueTurns: 5,          // Verbatim multi-turn human/assistant sliding window preserved with original formatting
  recentActionsLimit: 12,
  recentFilesLimit: 15,
  recentReadFilesLimit: 12,
  requestTrailLimit: 30,
};

export const SELF_REFERENTIAL_MCP_TOOLS = new Set([
  'state_append',
  'state_read',
  'history',
  'new_context',
  'decision_revoke',
]);

export function ensureDirs() {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

export function loadConfig() {
  ensureDirs();
  const cfgPath = path.join(STATE_ROOT, 'config.json');
  try {
    if (fs.existsSync(cfgPath)) {
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      return { ...DEFAULT_CONFIG, ...raw };
    }
  } catch {}
  return { ...DEFAULT_CONFIG };
}

export function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function sessionDirOf(convId) {
  const safe = String(convId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!safe) throw new Error('无效的会话 ID');
  return path.join(SESSIONS_DIR, safe);
}

export function loadSessionMeta(convId) {
  const metaPath = path.join(sessionDirOf(convId), 'meta.json');
  const def = {
    conversationId: convId,
    window: 1,
    parentId: null,
    isSubagent: undefined,
    consecutiveAutoRelays: 0,
    lastHumanStepSeen: -1,
    seedTokensBaseline: 0,
    nudgedAtStep: null,
    nudgeCountInWindow: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const loaded = readJsonSafe(metaPath, null);
  return loaded ? { ...def, ...loaded } : def;
}

export function saveSessionMeta(convId, patch) {
  const cur = loadSessionMeta(convId);
  const next = { ...cur, ...patch, conversationId: convId, updatedAt: Date.now() };
  writeJsonAtomic(path.join(sessionDirOf(convId), 'meta.json'), next);
  return next;
}

export function recordActiveSession(convId, workspacePaths = []) {
  ensureDirs();
  const now = Date.now();
  writeJsonAtomic(path.join(STATE_ROOT, 'active-session.json'), {
    conversationId: convId,
    workspacePaths,
    updatedAt: now,
  });
  if (Array.isArray(workspacePaths) && workspacePaths.length > 0) {
    const mapPath = path.join(STATE_ROOT, 'active-sessions-by-ws.json');
    const wsMap = readJsonSafe(mapPath, {}) || {};
    for (const wp of workspacePaths) {
      const norm = String(wp || '').replace(/\\/g, '/').toLowerCase();
      if (norm) wsMap[norm] = { conversationId: convId, updatedAt: now };
    }
    writeJsonAtomic(mapPath, wsMap);
  }
}

export function resolveActiveConversationId(explicitId = '') {
  const clean = String(explicitId || '').trim();
  if (/^[0-9a-fA-F-]{36}$/.test(clean)) return clean.toLowerCase();
  if (process.env.ANTIGRAVITY_CONVERSATION_ID && /^[0-9a-fA-F-]{36}$/.test(process.env.ANTIGRAVITY_CONVERSATION_ID)) {
    return process.env.ANTIGRAVITY_CONVERSATION_ID.toLowerCase();
  }
  const cwdNorm = process.cwd().replace(/\\/g, '/').toLowerCase();
  const wsMap = readJsonSafe(path.join(STATE_ROOT, 'active-sessions-by-ws.json'), {}) || {};
  if (wsMap[cwdNorm]?.conversationId && /^[0-9a-fA-F-]{36}$/.test(wsMap[cwdNorm].conversationId)) {
    return wsMap[cwdNorm].conversationId.toLowerCase();
  }
  const active = readJsonSafe(path.join(STATE_ROOT, 'active-session.json'), null);
  if (active?.conversationId && /^[0-9a-fA-F-]{36}$/.test(active.conversationId)) {
    return active.conversationId.toLowerCase();
  }
  throw new Error('未能解析当前活跃会话 ID，请在参数中传入 36 位 conversation_id（见本窗首轮 <relay_session>、交接卡片或会话目录末段）');
}

// Detect whether a conversation is a subagent OR a pre-existing legacy session created before exp_relay MCP was enabled
// isSubagent never changes, and hasExpRelayMcp=true is kept; hasExpRelayMcp=false is re-checked after 5 min so a session
// that loads the MCP after a reload becomes eligible again.
const MCP_RECHECK_MS = 5 * 60 * 1000;
export async function detectSessionEligibility(convId) {
  const meta = loadSessionMeta(convId);
  if (meta.isSubagent === true) {
    return { isSubagent: true, hasExpRelayMcp: meta.hasExpRelayMcp !== false };
  }
  if (
    typeof meta.isSubagent === 'boolean' &&
    typeof meta.hasExpRelayMcp === 'boolean' &&
    (meta.hasExpRelayMcp || Date.now() - (Number(meta.mcpCheckedAt) || 0) < MCP_RECHECK_MS)
  ) {
    return { isSubagent: meta.isSubagent, hasExpRelayMcp: meta.hasExpRelayMcp };
  }
  try {
    const trajObj = await callLsRpc('GetCascadeTrajectory', { cascadeId: convId }, 2500);
    const m = trajObj?.trajectory?.metadata || {};
    const rootId = String(m.rootConversationId || '').trim().toLowerCase();
    const isSub =
      (Boolean(rootId) && rootId !== convId.toLowerCase()) ||
      m.agentScript?.mainAgent === false;

    const execMetas = trajObj?.trajectory?.executorMetadatas || [];
    let hasMcp = true; // For brand-new 0-step sessions (execMetas empty), global mcp_config already has exp_relay enabled
    if (execMetas.length > 0) {
      const custs = execMetas.at(-1)?.loadedCustomizations?.customizations || [];
      if (custs.length > 0) {
        hasMcp = custs.some((c) => c.type === 'REFRESH_CUSTOMIZATION_TYPE_MCP' && c.name === 'exp_relay' && c.status === 'STATUS_ENABLED');
      }
    }
    saveSessionMeta(convId, { isSubagent: isSub, hasExpRelayMcp: hasMcp, mcpCheckedAt: Date.now() });
    return { isSubagent: isSub, hasExpRelayMcp: hasMcp };
  } catch {
    return { isSubagent: false, hasExpRelayMcp: true };
  }
}

export function lookupNativeForkParentId(convId) {
  const cid = String(convId || '').trim().toLowerCase();
  if (!cid) return '';
  if (forkParentCache.has(cid)) return forkParentCache.get(cid);

  let parentId = '';
  if (fs.existsSync(SUMMARY_DB_PATH)) {
    let db;
    try {
      db = new DatabaseSync(SUMMARY_DB_PATH, { open: true, readOnly: true });
      const row = db
        .prepare('SELECT parent_conversation_id, raw_summary FROM conversation_summaries WHERE conversation_id = ?')
        .get(cid);
      // AGY stores the native fork UUID in trajectory summary field 24. The SQL
      // parent column alone can be empty (or refer to a worker's owning session).
      const raw = row?.raw_summary && parseProtoFields(Buffer.from(row.raw_summary)).get(24);
      const fork = Buffer.isBuffer(raw) ? raw.toString('ascii').toLowerCase() : '';
      parentId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(fork)
        ? fork : String(row?.parent_conversation_id || '').trim().toLowerCase();
    } catch {} finally {
      try { db?.close(); } catch {}
    }
  }

  if (!parentId) {
    const tp = getTranscriptPath(cid, false);
    if (tp) {
      let fd = null;
      try {
        const st = fs.statSync(tp);
        const headLen = Math.min(st.size, 163840);
        if (headLen > 0) {
          fd = fs.openSync(tp, 'r');
          const buf = Buffer.allocUnsafe(headLen);
          const br = fs.readSync(fd, buf, 0, headLen, 0);
          const m = buf.subarray(0, br).toString('utf8').match(FORK_NOTICE_RE);
          if (m) parentId = m[1].toLowerCase();
        }
      } catch {} finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch {}
        }
      }
    }
  }

  if (parentId === cid) parentId = '';
  if (parentId) forkParentCache.set(cid, parentId);
  return parentId;
}

// A branch can grow far beyond the divergence point. Never use its current
// length as a cap for another branch's state. Compare visible records only.
export function commonForkStep(child, parent, explicit) {
  const bound = Number.isInteger(explicit) ? explicit : Infinity;
  const source = loadCanonicalSteps(parent);
  const fork = loadCanonicalSteps(child);
  const signature = (r, id) => JSON.stringify([r.step_index, r.type, r.content, r.output, r.tool_calls, r.error]).replaceAll(id, '<self>');
  let through = -1;
  for (let i = 0; i < Math.min(source.length, fork.length); i++) {
    if (fork[i].step_index > bound || signature(fork[i], child) !== signature(source[i], parent)) break;
    through = fork[i].step_index;
  }
  return through;
}

// Resolve full lineage chain from oldest Window -> current Window (capped at MAX_LINEAGE_DEPTH, preserving real window numbers & fork relay ancestors)
export function resolveLineageChain(convId) {
  const chain = [];
  const visited = new Set();
  let cur = String(convId || '').trim().toLowerCase();
  while (cur && !visited.has(cur) && chain.length < MAX_LINEAGE_DEPTH) {
    visited.add(cur);
    const meta = loadSessionMeta(cur);
    let nextParent = meta.parentId ? String(meta.parentId).trim().toLowerCase() : '';
    const forkAncestors = [];
    let inheritedWindow = Number(meta.window) || 0;

    let legacyPrefix = '';
    const forkBounds = {};
    if (!nextParent || meta.forkedFromId) {
      let fCur = meta.forkedFromId || lookupNativeForkParentId(cur);
      let child = cur;
      const seenForks = new Set([cur]);
      while (fCur && !seenForks.has(fCur) && seenForks.size < 16) {
        seenForks.add(fCur);
        forkAncestors.push(fCur);
        const branch = child, ancestor = fCur;
        let cached;
        Object.defineProperty(forkBounds, ancestor, { get() {
          return cached ??= Math.min(forkBounds[branch] ?? Infinity, commonForkStep(branch, ancestor, loadSessionMeta(branch).forkedAtStep));
        } });
        const fMeta = loadSessionMeta(fCur);
        if (!inheritedWindow && Number(fMeta.window) > 1) {
          inheritedWindow = Number(fMeta.window);
        }
        if (fMeta.parentId) {
          const previous = String(fMeta.parentId).trim().toLowerCase();
          if (!nextParent && inheritedWindow === 1 && !meta.forkedFromId &&
              (meta.relayedToId || fs.existsSync(path.join(sessionDirOf(cur), 'state.jsonl')))) {
            // Already published as W1. Moving these numbers invalidates all old references.
            legacyPrefix = previous;
          } else nextParent = nextParent || previous;
          break;
        }
        child = fCur;
        fCur = fMeta.forkedFromId || lookupNativeForkParentId(fCur);
      }
    }

    chain.push({
      conversationId: cur,
      window: inheritedWindow || 1,
      parentId: nextParent || null,
      forkAncestors,
      forkBounds,
      legacyPrefix,
      meta,
    });
    cur = nextParent;
  }

  const truncated = Boolean(cur) && !visited.has(cur) && chain.length >= MAX_LINEAGE_DEPTH;
  chain.reverse();
  if (!truncated) {
    for (let i = 0; i < chain.length; i++) {
      chain[i].window = i + 1;
    }
  } else {
    const tailWin = Math.max(chain.length, Number(chain[chain.length - 1]?.window) || chain.length);
    for (let i = 0; i < chain.length; i++) {
      chain[i].window = Math.max(1, tailWin - (chain.length - 1 - i));
    }
  }
  return chain;
}

// F1W2:150 refers to a window before an archived numbering reset. Ordinary W
// references keep their historical meaning. A common-prefix branch is not
// replayed twice: its inherited transcript is already in the child.
export function resolveHistoryChain(convId) {
  const chain = resolveLineageChain(convId);
  const seen = new Set(chain.map(n => n.conversationId));
  let prefix = chain[0]?.legacyPrefix;
  for (let depth = 1; prefix && !seen.has(prefix) && depth <= 16; depth++) {
    const older = resolveLineageChain(prefix).filter(n => !seen.has(n.conversationId));
    for (const n of older) { seen.add(n.conversationId); n.scope = `F${depth}`; }
    chain.unshift(...older);
    prefix = older[0]?.legacyPrefix;
  }
  return chain;
}

// Only new, unnumbered forks get a new binding. Existing archives are immutable.
export function bindNewFork(convId) {
  const meta = loadSessionMeta(convId);
  if (meta.parentId || meta.forkedFromId || meta.relayedToId ||
      fs.existsSync(path.join(sessionDirOf(convId), 'state.jsonl'))) return meta;
  const parent = lookupNativeForkParentId(convId);
  if (!parent) return meta;
  const through = commonForkStep(convId, parent);
  if (through < 0) return meta;
  const node = resolveLineageChain(parent).at(-1);
  if (!node) return meta;
  return saveSessionMeta(convId, { window: node.window, parentId: node.parentId,
    forkedFromId: parent, forkedAtStep: through });
}

export function estimateTokens(text) {
  const s = String(text || '');
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) < 128) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 4) + other;
}

export function clip(text, limit) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

// --- Transcript & SQLite Telemetry Readers ---
const USER_REQ_RE = /<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/;
const HANDOFF_HEADER_MARKER = '# 上下文交接（零摘要自动接力）';

export function extractCleanUserText(rawContent) {
  const raw = String(rawContent || '');
  if (!raw) return { text: '', isHuman: false, isHandoffSeed: false };
  const m = USER_REQ_RE.exec(raw);
  const body = m ? m[1].trim() : raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
  const isHandoffSeed = body.startsWith(HANDOFF_HEADER_MARKER);
  const isHuman = Boolean(m) && !isHandoffSeed && body !== '/compact';
  return { text: body, isHuman, isHandoffSeed };
}

export function getTranscriptPath(convId, preferFull = true) {
  const logsDir = path.join(BRAIN_DIR, convId, '.system_generated', 'logs');
  const full = path.join(logsDir, 'transcript_full.jsonl');
  const compact = path.join(logsDir, 'transcript.jsonl');
  if (preferFull && fs.existsSync(full)) return full;
  if (fs.existsSync(compact)) return compact;
  return null;
}

export function loadCanonicalSteps(convId) {
  const tp = getTranscriptPath(convId, true);
  if (!tp) return [];
  const rawText = fs.readFileSync(tp, 'utf8');
  const activeMap = new Map();
  let fallbackSeq = -1;
  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const rawIdx = obj.step_index;
    if (rawIdx === undefined || rawIdx === null) {
      activeMap.set(fallbackSeq--, obj);
      continue;
    }
    const idx = Number(rawIdx);
    if (obj.type === 'USER_INPUT' || activeMap.has(idx)) {
      for (const k of [...activeMap.keys()]) {
        if (k >= idx) activeMap.delete(k);
      }
    }
    activeMap.set(idx, obj);
  }
  return [...activeMap.entries()]
    .filter(([k]) => k >= 0)
    .sort((a, b) => a[0] - b[0])
    .map(([idx, obj]) => ({ ...obj, step_index: idx }));
}

function readVarint(buf, offset) {
  let val = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: Number(val), next: pos };
    shift += 7n;
    if (shift > 63n) return null;
  }
  return null;
}

function parseProtoFields(buf) {
  const out = new Map();
  let p = 0;
  while (p < buf.length) {
    const tag = readVarint(buf, p);
    if (!tag || tag.value === 0) break;
    p = tag.next;
    const fieldNo = tag.value >>> 3;
    const wireType = tag.value & 7;
    if (wireType === 0) {
      const v = readVarint(buf, p);
      if (!v) break;
      p = v.next;
      out.set(fieldNo, v.value);
    } else if (wireType === 2) {
      const len = readVarint(buf, p);
      if (!len || len.value < 0 || len.next + len.value > buf.length) break;
      out.set(fieldNo, buf.subarray(len.next, len.next + len.value));
      p = len.next + len.value;
    } else if (wireType === 5) p += 4;
    else if (wireType === 1) p += 8;
    else break;
  }
  return out;
}

function parseStepModelUsage(blob) {
  if (!blob) return null;
  const buf = Buffer.isBuffer(blob) ? Buffer.from(blob) : Buffer.from(blob);
  const top = parseProtoFields(buf);
  const muBuf = top.get(9);
  if (!Buffer.isBuffer(muBuf)) return null;
  const mu = parseProtoFields(muBuf);
  const inputTokens = Number(mu.get(2) || 0);
  const outputTokens = Number(mu.get(3) || 0);
  const cacheReadTokens = Number(mu.get(5) || 0);
  if (inputTokens <= 0 && outputTokens <= 0 && cacheReadTokens <= 0) return null;
  return { inputTokens, outputTokens, cacheReadTokens, totalTokens: inputTokens + cacheReadTokens + outputTokens };
}

export function readConversationTokens(convId) {
  const dbPath = path.join(CONV_DIR, `${convId}.db`);
  let totalTokens = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let lastStepIndex = 0;
  let usageStep = -1;

  if (fs.existsSync(dbPath)) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      const head = db.prepare('SELECT idx FROM steps ORDER BY idx DESC LIMIT 1').get();
      lastStepIndex = Number(head?.idx ?? 0);
      const rows = db
        .prepare('SELECT idx, step_type, metadata FROM steps WHERE step_type = 15 AND status = 3 AND metadata IS NOT NULL ORDER BY idx DESC LIMIT 5')
        .all();
      for (const r of rows) {
        const mu = parseStepModelUsage(r.metadata);
        if (mu) {
          usageStep = Number(r.idx);
          totalTokens = mu.totalTokens;
          inputTokens = mu.inputTokens;
          cacheReadTokens = mu.cacheReadTokens;
          outputTokens = mu.outputTokens;
          break;
        }
      }
    } catch {} finally {
      try { db?.close(); } catch {}
    }
  }

  if (totalTokens === 0) {
    const tp = getTranscriptPath(convId, false);
    if (tp) {
      try {
        const tail = fs.readFileSync(tp, 'utf8').slice(-16000);
        const matches = [...tail.matchAll(/"type":"PLANNER_RESPONSE"[^\r\n]*/g)];
        if (matches.length > 0) {
          const last = matches[matches.length - 1][0];
          const inTok = Number(last.match(/"input_tokens":(\d+)/)?.[1] || 0);
          const crTok = Number(last.match(/"cache_read_tokens":(\d+)/)?.[1] || 0);
          const outTok = Number(last.match(/"output_tokens":(\d+)/)?.[1] || 0);
          totalTokens = inTok + crTok + outTok;
          inputTokens = inTok;
          cacheReadTokens = crTok;
          outputTokens = outTok;
        }
        const stepMatches = [...tail.matchAll(/"step_index":(\d+)/g)];
        if (stepMatches.length > 0) {
          lastStepIndex = Math.max(lastStepIndex, Number(stepMatches[stepMatches.length - 1][1]));
        }
      } catch {}
    }
  }

  return { totalTokens, inputTokens, cacheReadTokens, outputTokens, lastStepIndex, usageStep };
}

// PreInvocation sees the last billed generation. Include only newer tool returns
// and new requests. Do not count the previous model output or cross a checkpoint.
export function projectWindowUsage(tok, steps) {
  if (!tok.totalTokens || !steps.length) return { projected: tok.totalTokens, pending: 0 };
  const idx = tok.usageStep >= 0
    ? steps.findLastIndex(s => s.step_index === tok.usageStep && s.type === 'PLANNER_RESPONSE')
    : steps.findLastIndex(s => s.type === 'PLANNER_RESPONSE' && (s.input_tokens || s.cache_read_tokens));
  const recent = steps.slice(idx + 1);
  if (idx < 0 || recent.some(s => s.type === 'CHECKPOINT' || s.type === 'PLANNER_RESPONSE')) {
    return { projected: tok.totalTokens, pending: 0 };
  }
  let pending = 0;
  for (const s of recent) {
    if (s.type !== 'GENERIC' && s.source !== 'TOOL' && s.type !== 'USER_INPUT' &&
        !(s.type === 'SYSTEM_MESSAGE' && /content=Task id "/.test(s.content || ''))) continue;
    const text = String(s.output ?? s.content ?? '');
    pending += Math.max(estimateTokens(text), Math.ceil(Buffer.byteLength(text) / 3));
  }
  return { projected: tok.totalTokens + pending, pending };
}

function unwrapStepArgValue(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {}
  }
  return val;
}

function isTruthyDaemonFlag(val) {
  const unwrapped = unwrapStepArgValue(val);
  if (unwrapped === true || unwrapped === 1) return true;
  if (typeof unwrapped === 'string') {
    const low = unwrapped.trim().toLowerCase();
    return low === 'true' || low === '1';
  }
  return false;
}

// --- Check for session-bound live background tasks or active Swarm that must finish before switching windows ---
export function detectBlockingLiveActivities(convId, preloadedSteps = null) {
  const steps = Array.isArray(preloadedSteps) ? preloadedSteps : loadCanonicalSteps(convId);
  if (steps.length === 0) return { blocked: false, reason: '' };

  // Inspect recent steps after the latest CHECKPOINT (within last 80 steps and <= 45 min old) so long builds stay protected while ancient orphaned strings expire
  let cpBoundary = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].type === 'CHECKPOINT') {
      cpBoundary = i + 1;
      break;
    }
  }
  const startIdx = Math.max(cpBoundary, steps.length - 80);
  const scanStart = Math.max(cpBoundary, startIdx - 12);

  const staleCutoffMs = Date.now() - 45 * 60 * 1000;
  const runningTasks = new Set();
  const pendingCalls = [];
  const liveBusinessWorkers = new Set();
  let sawNamedBusinessWorker = false;
  let activeSwarm = false;

  for (let i = scanStart; i < steps.length; i++) {
    const s = steps[i];
    if (s.type === 'USER_INPUT') {
      pendingCalls.length = 0;
    }
    const stepTimeMs = s.created_at ? Date.parse(s.created_at) : NaN;
    const isFresh = !Number.isFinite(stepTimeMs) || stepTimeMs >= staleCutoffMs;
    const textBlob = `${s.content || ''}\n${s.output || ''}`;
    const pairedCall = s.type === 'GENERIC' ? (pendingCalls.shift() || null) : null;

    if (i >= startIdx) {
      if (isFresh && !pairedCall?.isDaemon) {
        for (const m of textBlob.matchAll(/^Tool is running as a background task with task id:\s*([A-Za-z0-9_./:-]+)\r?$/gm)) {
          runningTasks.add(m[1].trim());
        }
      }
      for (const m of textBlob.matchAll(/Task id "([^"]+)"\s+(?:finished|failed|was\s+cancel(?:l)?ed|was\s+killed|was\s+stopped|was\s+terminated)\b/gi)) {
        runningTasks.delete(m[1].trim());
      }
    }

    if (Array.isArray(s.tool_calls)) {
      for (const tc of s.tool_calls) {
        const tName = String(tc?.name || '');
        const rawArgs = typeof tc?.args === 'string' ? (() => { try { return JSON.parse(tc.args); } catch { return {}; } })() : (tc?.args || {});
        const isDaemonCall = (tName === 'run_command' || tName === 'schedule') && isTruthyDaemonFlag(rawArgs?.IsDaemon);
        pendingCalls.push({ toolName: tName, isDaemon: isDaemonCall });

        if (i >= startIdx) {
          const actionVal = String(unwrapStepArgValue(rawArgs?.Action ?? rawArgs?.action) || '').trim().toLowerCase();
          const taskIdVal = String(unwrapStepArgValue(rawArgs?.TaskId ?? rawArgs?.task_id) || '').trim();
          if (tName === 'manage_task' && actionVal === 'kill' && taskIdVal) {
            runningTasks.delete(taskIdVal);
          }
          const isSwarmManage = tName === 'swarm' || tName.includes('swarm_manage');
          if (isSwarmManage) {
            const memberName = String(unwrapStepArgValue(rawArgs?.name ?? rawArgs?.Name) || '').trim().toLowerCase();
            const isAuxRole = /^(?:narrator|monitor)(?:-\d+)?$/.test(memberName);
            if (isFresh && (actionVal === 'add' || actionVal === 'spawn' || actionVal === 'create')) {
              if (!memberName || !isAuxRole) {
                activeSwarm = true;
              }
              if (memberName && !isAuxRole) {
                sawNamedBusinessWorker = true;
                let tasksArr = Array.isArray(rawArgs?.tasks) ? rawArgs.tasks : null;
                if (!tasksArr && typeof rawArgs?.tasks === 'string') {
                  try {
                    const parsedTasks = JSON.parse(rawArgs.tasks);
                    if (Array.isArray(parsedTasks)) tasksArr = parsedTasks;
                  } catch {}
                }
                const rawN = Number(unwrapStepArgValue(rawArgs?.n));
                const countN = tasksArr && tasksArr.length > 0
                  ? tasksArr.length
                  : (Number.isInteger(rawN) && rawN > 1 ? rawN : 1);
                if (countN > 1) {
                  for (let k = 1; k <= Math.min(countN, 64); k++) {
                    liveBusinessWorkers.add(`${memberName}-${k}`);
                  }
                } else {
                  liveBusinessWorkers.add(memberName);
                }
              }
            } else if (actionVal === 'kill_all') {
              activeSwarm = false;
              liveBusinessWorkers.clear();
              sawNamedBusinessWorker = false;
            } else if (actionVal === 'kill' && memberName) {
              liveBusinessWorkers.delete(memberName);
              for (const w of [...liveBusinessWorkers]) {
                if (w.startsWith(`${memberName}-`) && /^\d+$/.test(w.slice(memberName.length + 1))) {
                  liveBusinessWorkers.delete(w);
                }
              }
              if (sawNamedBusinessWorker && liveBusinessWorkers.size === 0) {
                activeSwarm = false;
                sawNamedBusinessWorker = false;
              }
            }
          }
          const isSwarmPost = tName === 'post_message' || tName.includes('swarm_post_message');
          if (isSwarmPost) {
            const msg = String(unwrapStepArgValue(rawArgs?.text ?? rawArgs?.message ?? rawArgs?.content) || '').trim();
            const isClosingDone =
              /^\s*(?:@(?:all|monitor(?:-\d+)?)\s+)?\[done\](?:\s|$|:|—|-|，|。|！)/i.test(msg) ||
              (!/@[a-z0-9_-]+/i.test(msg) && /\[done\]/i.test(msg));
            if (isClosingDone) {
              activeSwarm = false;
              liveBusinessWorkers.clear();
              sawNamedBusinessWorker = false;
            }
          }
        }
      }
    }
  }

  if (runningTasks.size > 0) {
    return {
      blocked: true,
      reason: `当前窗口最近步骤存在尚未完成的后台任务（${[...runningTasks].join(', ')}），换窗将导致完成通知断联；请先等待后台任务返回结果后再换窗。`,
    };
  }
  if (activeSwarm) {
    return {
      blocked: true,
      reason: '当前窗口最近步骤存在尚未发送 [done] 收尾的活跃 Swarm 蜂群看板；请等待本轮蜂群收尾后再换窗。',
    };
  }
  return { blocked: false, reason: '' };
}

// --- Normalized Event Rows per Window ---
export function isSelfReferentialToolCall(toolName, argsObj) {
  if (toolName === 'call_mcp_tool') {
    const server = String(argsObj?.ServerName || '');
    const subTool = String(argsObj?.ToolName || '');
    if (server === 'exp_relay' || SELF_REFERENTIAL_MCP_TOOLS.has(subTool)) return true;
  }
  return SELF_REFERENTIAL_MCP_TOOLS.has(toolName);
}

export function summarizeToolInput(toolName, argsObj) {
  if (!argsObj || typeof argsObj !== 'object') return '';
  if (toolName === 'call_mcp_tool') {
    const s = argsObj.ServerName || '';
    const t = argsObj.ToolName || '';
    const inner = summarizeToolInput(t, argsObj.Arguments || {});
    return clip(`${s}/${t}${inner ? ` ${inner}` : ''}`, 140);
  }
  for (const key of ['Path', 'file_path', 'path', 'CommandLine', 'command', 'pattern', 'query', 'Url', 'intention']) {
    if (typeof argsObj[key] === 'string' && argsObj[key].trim()) {
      return clip(argsObj[key], 140);
    }
  }
  const first = Object.entries(argsObj).find(([, v]) => typeof v === 'string' && v.trim());
  return first ? clip(`${first[0]}=${first[1]}`, 140) : '';
}

export function extractReadPathsFromCall(toolName, argsObj) {
  if (!argsObj || typeof argsObj !== 'object') return [];
  const candidates = [];
  if (toolName === 'read_file' || toolName === 'view_file') {
    if (typeof argsObj.Path === 'string' && argsObj.Path.trim()) candidates.push(argsObj.Path.trim());
    if (typeof argsObj.AbsolutePath === 'string' && argsObj.AbsolutePath.trim()) candidates.push(argsObj.AbsolutePath.trim());
  } else if (toolName === 'call_mcp_tool' && argsObj.ServerName === 'fastctx' && argsObj.ToolName === 'inspect_local_file') {
    const inner = argsObj.Arguments || {};
    if (typeof inner.file_path === 'string' && inner.file_path.trim()) candidates.push(inner.file_path.trim());
    if (Array.isArray(inner.files)) {
      for (const f of inner.files) {
        if (typeof f?.path === 'string' && f.path.trim()) candidates.push(f.path.trim());
      }
    }
  }
  return candidates.filter((p) => {
    const norm = p.replace(/\\/g, '/').toLowerCase();
    if (norm.includes('/.gemini/antigravity/brain/')) return false;
    if (norm.includes('/exp-relay/.state/') && norm.endsWith('.md')) return false;
    if (/\.(?:png|jpg|jpeg|webp|gif|bmp)$/i.test(norm)) return false;
    return true;
  });
}

export function extractWrittenPathsFromCall(toolName, argsObj) {
  if (!argsObj || typeof argsObj !== 'object') return [];
  const out = [];
  if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'write_to_file' || toolName === 'replace_file_content' || toolName === 'multi_replace_file_content') {
    if (typeof argsObj.Path === 'string' && argsObj.Path.trim()) out.push(argsObj.Path.trim());
    if (typeof argsObj.TargetFile === 'string' && argsObj.TargetFile.trim()) out.push(argsObj.TargetFile.trim());
  } else if (toolName === 'call_mcp_tool' && argsObj.ServerName === 'fastctx' && argsObj.ToolName === 'replace') {
    const p = argsObj.Arguments?.path;
    if (typeof p === 'string' && p.trim() && !argsObj.Arguments?.dry_run) out.push(p.trim());
  }
  return out;
}

// Terminal events are SYSTEM notifications. Do not consume a FIFO slot, forward
// unrelated system text, or inflate the step counts used by the relay hooks.
function historyTaskResult(step, convId, window, launches) {
  if (!['SYSTEM', 'SYSTEM_SDK'].includes(step.source)) return null;
  const raw = String(step.content || '');
  const m = /(?:^|\bcontent=)Task id "([^"\r\n]+)"\s+(finished|failed|was\s+(?:cancelled|canceled|killed|stopped|terminated))\b/i.exec(raw);
  if (!m) return null;
  const id = m[1];
  const launch = launches.get(id);
  const text = raw.slice(m.index + m[0].indexOf('Task id "')).replace(/\r?\n<\/SYSTEM_MESSAGE>\s*$/, '');
  return {
    window, convId, step: step.step_index, role: 'tool', tool: 'task_result', taskId: id,
    brief: `${id}${launch ? `（启动 #W${window}:${launch.step} · ${launch.tool}）` : ''}`,
    text, argsRaw: launch?.argsRaw || '', launchStep: launch?.step,
    isError: m[2].toLowerCase() !== 'finished' || /^Command exited with code (?!0\b)-?\d+/m.test(text),
    isSelfReferential: false, writtenPaths: [], readPaths: [],
  };
}

export function parseWindowRows(convId, windowNum, { includeTaskResults = false, steps = loadCanonicalSteps(convId) } = {}) {
  const rows = [];
  const pendingCalls = [];
  const launches = new Map();

  for (const step of steps) {
    const idx = step.step_index;
    if (includeTaskResults && step.type === 'SYSTEM_MESSAGE') {
      const task = historyTaskResult(step, convId, windowNum, launches);
      if (task) rows.push(task);
      continue;
    }
    if (step.type === 'USER_INPUT') {
      // Clear any orphaned tool calls interrupted by user cancel/edit in a prior turn
      pendingCalls.length = 0;
      const parsed = extractCleanUserText(step.content);
      if (!parsed.text) continue;
      rows.push({
        window: windowNum,
        convId,
        step: idx,
        role: 'user',
        isHuman: parsed.isHuman,
        isHandoffSeed: parsed.isHandoffSeed,
        rawContent: String(step.content || ''),
        text: parsed.text,
      });
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      const respText = String(step.content || '').trim();
      const tcs = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      const isRelayFarewell = tcs.some((tc) => {
        const tName = String(tc?.name || '');
        let pArgs = tc?.args ?? tc?.arguments ?? {};
        if (typeof pArgs === 'string') {
          try { pArgs = JSON.parse(pArgs); } catch {}
        }
        return tName === 'call_mcp_tool' && pArgs?.ServerName === 'exp_relay' && (pArgs?.ToolName === 'new_context' || pArgs?.ToolName === 'state_append');
      });
      const isFinalReply = tcs.length === 0;
      if (respText) {
        rows.push({
          window: windowNum,
          convId,
          step: idx,
          role: 'assistant',
          isFinalReply,
          isRelayFarewell,
          text: respText,
        });
      }
      for (const tc of tcs) {
        const tName = String(tc?.name || '');
        let parsedArgs = tc?.args ?? tc?.arguments ?? {};
        if (typeof parsedArgs === 'string') {
          try { parsedArgs = JSON.parse(parsedArgs); } catch {}
        }
        pendingCalls.push({
          plannerStep: idx,
          name: tName,
          argsObj: parsedArgs,
          argsRaw: typeof tc?.args === 'string' ? tc.args : JSON.stringify(parsedArgs ?? {}),
          brief: summarizeToolInput(tName, parsedArgs),
          writtenPaths: extractWrittenPathsFromCall(tName, parsedArgs),
          readPaths: extractReadPathsFromCall(tName, parsedArgs),
          isSelfReferential: isSelfReferentialToolCall(tName, parsedArgs),
        });
      }
      continue;
    }

    if (step.source === 'TOOL' || (step.type && !['USER_INPUT', 'PLANNER_RESPONSE', 'EPHEMERAL_MESSAGE', 'SYSTEM_MESSAGE', 'CHECKPOINT', 'ERROR_MESSAGE'].includes(step.type))) {
      const rawOut = String(step.output ?? step.content ?? '');
      const isError =
        Boolean(step.error) ||
        /^Command exited with code [1-9]\d*/m.test(rawOut) ||
        /^(?:(?:Created|Completed) At:[^\r\n]*\r?\n)*Encountered error in (?:tool|step) execution:/i.test(rawOut.trimStart());
      let matchedCall = null;
      const explicitName = String(step.tool_name || step.name || '').toLowerCase();
      if (explicitName) {
        const hitIdx = pendingCalls.findIndex((c) => c.name.toLowerCase() === explicitName);
        matchedCall = hitIdx !== -1 ? pendingCalls.splice(hitIdx, 1)[0] : (pendingCalls.shift() || null);
      } else if (pendingCalls.length > 0) {
        matchedCall = pendingCalls.shift();
      }

      const toolLabel = matchedCall?.name || explicitName || String(step.type || 'tool').toLowerCase();
      rows.push({
        window: windowNum,
        convId,
        step: idx,
        role: 'tool',
        tool: toolLabel,
        plannerStep: matchedCall?.plannerStep,
        brief: matchedCall?.brief || '',
        argsRaw: matchedCall?.argsRaw || '',
        writtenPaths: isError ? [] : (matchedCall?.writtenPaths || []),
        readPaths: isError ? [] : (matchedCall?.readPaths || []),
        isError,
        isSelfReferential: Boolean(matchedCall?.isSelfReferential),
        text: step.error ? `${step.error}\n${rawOut}`.trim() : rawOut,
      });
      if (includeTaskResults) {
        const task = /Tool is running as a background task with task id:\s*([^\s"]+)/.exec(rawOut);
        if (task && !launches.has(task[1])) launches.set(task[1], rows.at(-1));
      }
    }
  }
  return rows;
}

// --- Cross-Window Media / Image Path Indexer (preserves uploaded screenshots & setting images across relays) ---
export function extractMediaPathsAcrossLineage(chain, maxItems = 25) {
  const seen = new Set();
  const list = [];
  const imgRe = /(?:([A-Za-z]:[/\\][^"\r\n<>|?*]+?\.(?:png|jpg|jpeg|webp|gif|bmp))|(?<![A-Za-z0-9_:])(\/(?:Users|home|tmp|var|opt|mnt|Volumes)\/[^"\s\r\n<>|?*]+?\.(?:png|jpg|jpeg|webp|gif|bmp)))/gi;

  for (const node of chain) {
    const userUploadDir = path.join(BRAIN_DIR, node.conversationId, '.user_uploaded');
    if (fs.existsSync(userUploadDir)) {
      try {
        for (const f of fs.readdirSync(userUploadDir)) {
          if (/\.(?:png|jpg|jpeg|webp|gif|bmp)$/i.test(f)) {
            const full = path.join(userUploadDir, f).replace(/\\/g, '/');
            const key = full.toLowerCase();
            if (!seen.has(key) && fs.existsSync(full)) {
              seen.add(key);
              list.push({ window: node.window, path: full });
            }
          }
        }
      } catch {}
    }

    const rows = parseWindowRows(node.conversationId, node.window);
    for (const r of rows) {
      const hay = `${r.rawContent || ''}\n${r.argsRaw || ''}`;
      for (const m of hay.matchAll(imgRe)) {
        const rawPath = m[1] || m[2] || '';
        const clean = rawPath.replace(/\\\\/g, '/').replace(/\\/g, '/');
        const key = clean.toLowerCase();
        if (clean && !seen.has(key) && fs.existsSync(clean)) {
          seen.add(key);
          list.push({ window: node.window, path: clean });
        }
      }
    }
  }

  if (list.length === 0) return '';
  const recent = list.slice(-maxItems);
  return [
    '## 跨窗口涉及的图片原件路径索引（需要核对画面细节时必须用文件读取工具如 read_file / view_file 重读原图，切勿凭印象猜测）',
    ...recent.map((item) => `- \`[W${item.window}]\` \`${item.path}\``),
  ].join('\n');
}

// --- Cross-Window Decision Revoke Wrappers (backed by history/changes.mjs) ---
export function readRevokes(convId) {
  return readChanges(convId);
}

export function appendDecisionRevoke(convId, args) {
  return appendChange(convId, args);
}

// --- Task State Store (state.jsonl — Dual-Mode Evidence: Tool Result OR User Input) ---
export const VALID_STATUSES = ['in_progress', 'done', 'superseded', 'blocked'];
export function readStateEntries(convId, includeLineage = true) {
  const chain = includeLineage
    ? resolveLineageChain(convId)
    : [{ conversationId: convId, window: loadSessionMeta(convId).window || 1, forkAncestors: [] }];
  const all = [];
  const issues = [];
  Object.defineProperty(all, 'issues', {value:issues});
  function load(cid, winNum, maxStepCap, copied) {
    const p=path.join(sessionDirOf(cid),'state.jsonl');
    if(!fs.existsSync(p))return;
    const previous=new Set(copied);
    for(const [i,line] of fs.readFileSync(p,'utf8').split(/\r?\n/).entries()){
      if(!line.trim())continue;
      // Older HUD forks copied parent rows. A copied line past the split must
      // not re-enter as a local note; keep every occurrence in the original files.
      copied.add(line);
      if(previous.has(line))continue;
      try{
        const obj=JSON.parse(line);
        if(!obj||typeof obj!=='object'||Array.isArray(obj)||!obj.task_id)throw Error('无任务标识');
        if(Number.isFinite(maxStepCap)&&(!Number.isInteger(obj.through)||obj.through>maxStepCap))continue;
        const e={...obj,window:obj.window||winNum,convId:cid};
        Object.defineProperty(e,'stateRef',{value:noteId(cid,e.seq,i+1,line)});
        all.push(e);
      }catch(err){issues.push({owner:cid,line:i+1,reason:err.message})}
    }
  }
  for(const node of chain){
    const copied=new Set();
    for(const cid of [...(node.forkAncestors||[])].reverse())load(cid,node.window,node.forkBounds[cid],copied);
    load(node.conversationId,node.window,Infinity,copied);
  }
  return all;
}

function appendStateEntry(convId,entry) {
  fs.mkdirSync(sessionDirOf(convId), {recursive:true});
  appendLine(path.join(sessionDirOf(convId),'state.jsonl'),entry);
}

export function checkAnchorOnDisk(anchor) {
  let content;
  try {
    content = fs.readFileSync(anchor.path, 'utf8');
  } catch {
    return 'missing-file';
  }
  const hay = content.replace(/\r\n/g, '\n');
  const needle = String(anchor.match || '').replace(/\r\n/g, '\n');
  if (!needle.trim()) return 'no-match';
  const first = hay.indexOf(needle);
  if (first === -1) return 'no-match';
  return hay.indexOf(needle, first + 1) === -1 ? 'ok' : 'ambiguous';
}

export function groupTasks(entries) {
  const byId = new Map();
  for (const entry of entries) {
    const cur = byId.get(entry.task_id);
    if (!cur) {
      byId.set(entry.task_id, {
        taskId: entry.task_id,
        title: entry.title,
        status: entry.status,
        latest: entry,
        entries: [entry],
      });
    } else {
      cur.entries.push(entry);
      cur.title = entry.title;
      cur.status = entry.status;
      cur.latest = entry;
    }
  }

  for(const task of byId.values()){
    task.origins={};
    const closed=e=>e.status==='done'||e.status==='superseded';
    if(closed(task.latest))continue;
    for(const [field,property] of Object.entries({next_step:'nextStep',done_when:'doneWhen',dead_ends:'deadEnds',
          confirmed_decisions:'confirmedDecisions',open_proposals:'openProposals',anchors:'anchors'})){
      for(let i=task.entries.length-1;i>=0;i--){
        const e=task.entries[i];
        if(closed(e))break;
        const value=e[field];
        if(value===undefined)continue;
        if(field==='anchors'?!Array.isArray(value)||!value.length:!String(value??'').trim())break;
        task.origins[field]=e;
        // Do not make an omission a renewed request. Keep a locator for the old text.
        if(e===task.latest||!['open_proposals','next_step'].includes(field))task[property]=value;
        break;
      }
    }
  }
  return [...byId.values()];
}

function normalizeNoteField(val) {
  if (val === undefined) return undefined;
  if (Array.isArray(val)) {
    return val.map((x) => String(x ?? '').trim()).filter(Boolean).join('；');
  }
  return String(val ?? '').trim();
}

export function validateAndAppendState(convId, input, options) {
  return saveTracked(convId,input,appendValidated,options);
}

function appendValidated(convId, input) {
  if (!input || typeof input !== 'object') {
    throw new Error('state_append 参数必须是对象，包含 task_id、title、status、text');
  }
  const problems = [];
  const taskId = String(input.task_id || '').trim();
  if (!/^[\w.-]{1,64}$/.test(taskId)) {
    problems.push('task_id 仅限字母、数字、下划线、点与短横线（1-64 字符）');
  }
  const title = String(input.title || '').trim();
  if (!title || title.length > 200) {
    problems.push('title 不能为空且不超过 200 字符');
  }
  const status = String(input.status || '');
  if (!VALID_STATUSES.includes(status)) {
    problems.push(`status 必须是 ${VALID_STATUSES.join(' / ')} 之一`);
  }
  const text = typeof input.text==='string'?input.text:'';
  if (!text.trim())problems.push('text 必须是非空的进度原文');

  const allEntries = readStateEntries(convId, true);
  const existingTask = groupTasks(allEntries).find((t) => t.taskId === taskId);

  if (status === 'in_progress') {
    const nextStep = input.next_step !== undefined ? String(input.next_step).trim() : (existingTask?.origins.next_step?.next_step || '');
    if (!nextStep) {
      problems.push('status 为 in_progress 时必须填写 next_step（换窗后紧接着要执行的下一步）');
    }
  }

  if (status === 'superseded') {
    const by = String(input.superseded_by || '').trim();
    if (!by || by === taskId) {
      problems.push('status 为 superseded 时必须填写取代它的另一个 task_id（superseded_by）');
    }
  }

  const meta = loadSessionMeta(convId);
  const currentRows = parseWindowRows(convId, meta.window, { includeTaskResults: true });
  const rowByStep = new Map(currentRows.map((r) => [r.step, r]));

  if (status === 'done') {
    const ev = Array.isArray(input.evidence) ? input.evidence : [];
    if(ev.some(v=>!Number.isSafeInteger(v)||v<0))problems.push('evidence 必须使用当前窗的整数步号');
    if (ev.length === 0) {
      problems.push('status 为 done 时必须在 evidence 数组中提供至少一个当前窗口真实步号（成功的工具步号，或用户亲口拍板的 USER_INPUT 步号）');
    } else {
      for (const s of ev) {
        const row = rowByStep.get(s);
        if (!row) {
          problems.push(`evidence 步号 #${s} 在当前窗口日志中不存在（可用 history search 查询真实步号）`);
        } else if ((row.role === 'user' && !row.isHuman) || row.isSelfReferential) {
          problems.push(`evidence 步号 #${s} 是接力或系统记录，不能作为任务完成证据`);
        } else if (row.role === 'assistant') {
          problems.push(`evidence 步号 #${s} 是模型回复而非客观工具结果或用户拍板原话`);
        } else if (row.role === 'tool' && row.isError) {
          problems.push(`evidence 步号 #${s} 是一次报错的工具结果，不能作为完成证据`);
        }
      }
    }
  }

  // An optional editor hint must never invalidate otherwise valid progress.
  // Only verified, unambiguous anchors may be used to load live file contents.
  let validAnchors;
  const anchorWarnings = [];
  if (input.anchors !== undefined) {
    validAnchors = [];
    if (!Array.isArray(input.anchors)) {
      anchorWarnings.push('anchors 不是数组');
    } else {
      if (input.anchors.length > 8) anchorWarnings.push('仅校验前 8 个锚点');
      input.anchors.slice(0, 8).forEach((a, idx) => {
        const p = typeof a?.path === 'string' ? a.path.trim() : '';
        const m = typeof a?.match === 'string' ? a.match : '';
        const n = String(a?.note || '').trim();
        if (!p || !m.trim()) {
          anchorWarnings.push(`锚点 ${idx + 1} 缺少 path 或 match`);
          return;
        }
        const chk = checkAnchorOnDisk({ path: p, match: m });
        if (chk !== 'ok') anchorWarnings.push(`锚点 ${idx + 1} ${chk}`);
        else validAnchors.push({ path: p, match: m, note: n });
      });
    }
  }

  if (problems.length > 0) {
    throw new Error(`状态记录未通过校验：\n- ${problems.join('\n- ')}`);
  }

  const maxStepNow = currentRows.length > 0 ? currentRows[currentRows.length - 1].step : 0;
  const seq = allEntries.reduce((mx, e) => Math.max(mx, Number(e.seq) || 0), 0) + 1;
  const confirmedDecisions = normalizeNoteField(input.confirmed_decisions);
  const openProposals = normalizeNoteField(input.open_proposals);
  const deadEndsNorm = normalizeNoteField(input.dead_ends);
  const entry = {
    seq,
    ts: Date.now(),
    window: meta.window,
    task_id: taskId,
    title,
    status,
    text,
    through: maxStepNow,
    ...(input.next_step !== undefined ? { next_step: String(input.next_step) } : {}),
    ...(input.done_when !== undefined ? { done_when: String(input.done_when) } : {}),
    ...(deadEndsNorm !== undefined ? { dead_ends: deadEndsNorm } : {}),
    ...(confirmedDecisions !== undefined ? { confirmed_decisions: confirmedDecisions } : {}),
    ...(openProposals !== undefined ? { open_proposals: openProposals } : {}),
    ...(input.superseded_by !== undefined ? { superseded_by: String(input.superseded_by).trim() } : {}),
    ...(Array.isArray(input.evidence) ? { evidence: input.evidence.map(Number).filter(Number.isInteger) } : {}),
    ...(validAnchors !== undefined ? { anchors: validAnchors } : {}),
    ...(anchorWarnings.length ? { anchor_warnings: anchorWarnings, submitted_anchors: input.anchors } : {}),
  };
  entry.provenance=sourceBook().inspect(convId,entry,{write:true});
  const notes=warnings(entry.provenance,entry);
  if(status==='in_progress'&&input.next_step===undefined)notes.push('没有重写下一步，上次计划只保留历史入口');
  if(notes.length)entry.source_warnings=notes;
  if(status==='done'){
    const bad=entry.provenance.items.filter(i=>i.field==='evidence'&&
      (i.problem||i.failed||i.launch||!['user','tool'].includes(i.role)));
    if(bad.length)throw Error('无法用作完成证据，请核对用户原话或成功的工具终态 '+bad.map(i=>i.token+' '+(i.problem||(i.launch?'仅发起':'未成功'))).join('、'));
  }
  appendStateEntry(convId,entry);
  return entry;
}

export function writeAutoSnapshot(convId) {
  const meta = loadSessionMeta(convId);
  const localEntries = readStateEntries(convId, false);
  const allEntries = readStateEntries(convId, true);
  const rows = parseWindowRows(convId, meta.window);
  const lastCovered = localEntries.reduce((mx, e) => Math.max(mx, Number(e.through) || -1), -1);
  const unlogged = rows.filter((r) => r.role === 'tool' && !r.isSelfReferential && r.step > lastCovered);
  if (unlogged.length === 0) return null;

  const shown = unlogged.slice(-6).map((r) => `- \`#W${meta.window}:${r.step}\` **${r.tool}** ${r.brief}${r.isError ? '（失败）' : ''}`);
  const omitted = unlogged.length - shown.length;
  const maxStep = rows[rows.length - 1]?.step ?? lastCovered;
  const seq = allEntries.reduce((mx, e) => Math.max(mx, Number(e.seq) || 0), 0) + 1;
  const snap = {
    seq,
    ts: Date.now(),
    window: meta.window,
    kind: 'auto',
    task_id: 'auto-snapshot',
    title: `换窗前系统自动快照（第 ${meta.window} 窗口）`,
    status: 'in_progress',
    through: maxStep,
    text: [
      `换窗前最后 ${unlogged.length} 个工具步骤尚未手动登记，其执行结果以交接单「最近的动作」段与 history 回查为准，请勿重复执行已成功步骤：`,
      ...shown,
      ...(omitted > 0 ? [`- （另有更早 ${omitted} 个未登记工具步，按需用 history search 回查）`] : []),
    ].join('\n'),
    next_step: '结合上方进行中任务的下一步与最近动作继续推进',
  };
  snap.provenance=sourceBook().inspect(convId,snap,{write:true});
  appendStateEntry(convId,snap);
  return snap;
}

export function checkSwitchGate(convId, config = loadConfig()) {
  const meta = loadSessionMeta(convId);
  if (meta.isSubagent) {
    return { ok: false, hardBlock: true, reason: '当前会话为子代理实例，无需执行顶层换窗，请直接完成被委派任务后向父代理返回结果。' };
  }
  if (meta.relayedToId) {
    return { ok: false, hardBlock: true, reason: `当前旧窗口早已换窗至 ${meta.relayedToId}，本窗口仅作普通对话归档，不再重复发起换窗，请直接回复用户。` };
  }
  if (meta.pendingRelayId || fs.existsSync(path.join(STATE_ROOT, `relay-inflight-${convId}.lock`)) ||
      fs.existsSync(path.join(STATE_ROOT, `relay-armed-${convId}.json`))) {
    return { ok: false, hardBlock: true, reason: '换窗已在处理或等待核实，请勿重复发起。若上次发送超时，请检查左侧会话列表或 .state/relay-worker.log 核实目标窗口。' };
  }

  const liveBlock = detectBlockingLiveActivities(convId);
  if (liveBlock.blocked) {
    return { ok: false, hardBlock: false, reason: liveBlock.reason };
  }

  const rows = parseWindowRows(convId, meta.window);
  const toolAndUserSteps = rows.filter((r) => !r.isSelfReferential);
  if (toolAndUserSteps.length < 2) {
    return { ok: false, hardBlock: true, reason: '当前窗口刚启动尚无实质历史，无需换窗，请直接继续当前工作。' };
  }

  const localEntries = readStateEntries(convId, false);
  const humanRows = rows.filter((r) => r.role === 'user' && r.isHuman);
  const lastCovered = localEntries.reduce((mx, e) => Math.max(mx, Number(e.through) || -1), -1);

  const failedState=unresolvedSave(convId,rows,localEntries);
  if(failedState)return {ok:false,hardBlock:false,reason:failedState};
  if (humanRows.length > 0 && localEntries.length === 0) {
    return {
      ok: false,
      hardBlock: false,
      reason: '本窗口尚未写入任何任务状态记录。请单独调用 new_context，传当前会话 ID 和 state 本次进度。',
    };
  }

  const lateWrites = [];
  for (const r of rows) {
    if (r.role === 'tool' && r.step > lastCovered && r.writtenPaths?.length > 0) {
      for (const p of r.writtenPaths) lateWrites.push(`${p}（#W${meta.window}:${r.step}）`);
    }
  }
  if (lateWrites.length > 0) {
    return {
      ok: false,
      hardBlock: false,
      reason: `最近一次状态记录之后又修改了文件：${[...new Set(lateWrites)].join('、')}。请在 new_context 的 state 中登记最新改动及下一步。`,
    };
  }

  const unloggedTools = rows.filter((r) => r.role === 'tool' && !r.isSelfReferential && r.step > lastCovered);
  if (unloggedTools.length > config.maxUnloggedStepsGate) {
    return {
      ok: false,
      hardBlock: false,
      reason: `距离上一条状态记录已有 ${unloggedTools.length} 个工具步骤未登记。请在 new_context 的 state 中登记阶段进展和下一步。`,
    };
  }

  return { ok: true };
}

// --- Live Disk Anchor Snippets ---
export function renderAnchorSnippets(tasks) {
  const blocks = [];
  const seen = new Set();
  for (const t of tasks) {
    if ((t.status !== 'in_progress' && t.status !== 'blocked') || !Array.isArray(t.anchors)) continue;
    for (const a of t.anchors) {
      const key = `${a.path}::${a.match}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const raw = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n');
        const needle = String(a.match).replace(/\r\n/g, '\n');
        const idx = raw.indexOf(needle);
        if (!needle.trim() || idx === -1 || raw.indexOf(needle, idx + 1) !== -1) {
          blocks.push(`### \`${a.path}\`（锚点原文已变动，修改前请用 read_file / view_file 局部重读）\n- 备注：${a.note || '无'}`);
          continue;
        }
        const lines = raw.split('\n');
        const startLine0 = raw.slice(0, idx).split('\n').length - 1;
        const matchLineCount = String(a.match).replace(/\r\n/g, '\n').split('\n').length;
        const from = Math.max(0, startLine0 - 6);
        const to = Math.min(lines.length, startLine0 + matchLineCount + 8);
        const numbered = [];
        for (let i = from; i < to; i++) {
          numbered.push(`${String(i + 1).padStart(4, ' ')} | ${lines[i]}`);
        }
        blocks.push([
          `### \`${a.path}\`（行 ${from + 1}–${to}，磁盘实时最新内容，可直接据此编辑）`,
          ...(a.note ? [`- 待改说明：${a.note}`] : []),
          '```',
          ...numbered,
          '```',
        ].join('\n'));
      } catch {
        blocks.push(`### \`${a.path}\`（文件当前不可读，请按需核查）`);
      }
    }
  }
  if (blocks.length === 0) return '';
  return ['## 待改位置磁盘实时行号片段', ...blocks].join('\n\n');
}

export function renderTaskStateHome(convId, includeSnippets = true, options = {}) {
  return home(convId,includeSnippets,options);
}

export function extractIdentifierHints(chain, latestRequestText) {
  if (!latestRequestText || chain.length < 2) return '';
  const tokens = new Set();
  for (const m of latestRequestText.matchAll(/[A-Za-z_][A-Za-z0-9_.-]{3,40}/g)) {
    const w = m[0];
    if (!/^(https?|file|true|false|null|void|this|that|with|from|into|json|markdown)$/i.test(w)) {
      tokens.add(w);
    }
  }
  if (tokens.size === 0) return '';

  const hits = new Map();
  for (let i = 0; i < chain.length - 1; i++) {
    const node = chain[i];
    const rows = parseWindowRows(node.conversationId, node.window);
    for (const row of rows) {
      const hay = `${row.text || ''} ${row.brief || ''}`;
      for (const tok of tokens) {
        if (hay.includes(tok)) {
          if (!hits.has(tok)) hits.set(tok, []);
          const arr = hits.get(tok);
          const ref = `#W${node.window}:${row.step}`;
          if (arr.length < 3 && !arr.includes(ref)) arr.push(ref);
        }
      }
    }
  }
  if (hits.size === 0) return '';
  const lines = ['## 请求词条跨旧窗定位指针（可用 history read 直接查原文）'];
  for (const [tok, refs] of [...hits.entries()].slice(0, 10)) {
    lines.push(`- \`${tok}\`：${refs.map((r) => `\`${r}\``).join('、')}`);
  }
  return lines.join('\n');
}

// Cut a multiline verbatim block while preserving original paragraph/list structure, and explicitly note offset for continuation
function cutMultilineWithNote(text, maxChars, maxLines, ref) {
  const clean = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!clean) return '';
  let sliced = clean;
  let truncated = false;
  if (sliced.length > maxChars) {
    sliced = sliced.slice(0, maxChars);
    truncated = true;
  }
  const lines = sliced.split('\n');
  if (lines.length > maxLines) {
    sliced = lines.slice(0, maxLines).join('\n');
    truncated = true;
  }
  if (!truncated) return sliced;
  return `${sliced}\n\n> （以上已截断：原文共 ${clean.length} 字，此处显示前 ${sliced.length} 字；续读完整原文请调用 \`exp_relay/history\` \`action: "read", ref: "${ref}", offset: ${sliced.length}\`）`;
}

function collectLineageArtifacts(convId) {
  const chain = resolveLineageChain(convId);
  const { revokeList } = readRevokes(convId);
  const revokeReasonByKey = new Map();
  const shorten=shortener(directoryIds());
  for(const r of revokeList){
    const msg=(r.quote?'仅涉及“'+r.quote+'” · ':'')+(r.reason||'请检查后续原话')+' · ref='+shorten(r.byRef);
    revokeReasonByKey.set(r.target,[revokeReasonByKey.get(r.target),msg].filter(Boolean).join(' / '));
  }
  const sourceIssues=[];

  const allTurns = [];
  const writtenFilesMap = new Map();
  const readFilesMap = new Map();
  let currentWindowActions = [];
  let curTurn = null;

  for (let i = 0; i < chain.length; i++) {
    const node = chain[i];
    let source;
    try{
      source=loadWindow({id:node.conversationId,window:'W'+node.window});
      if(source.issues.length||source.gaps.length||source.compactOnly)
        sourceIssues.push('W'+node.window+' · '+(source.compactOnly?'仅简版 · ':'')+source.issues.length+' 处解析提示，'+source.gaps.length+' 段空号。可按源会话复查。');
    }catch(e){
      sourceIssues.push('W'+node.window+' · 无法固定版本 '+e.message);
    }
    const rows=source?.parsed??parseWindowRows(node.conversationId,node.window);
    for(const r of rows){
      const field=r.role!=='tool'?'text':r.tool==='task_result'?'terminal':'output';
      const stable=source?shorten(idOf(node.conversationId,r.step,field,source.rows.get(r.step).rev)):null;
      if (r.role === 'user' && r.isHuman) {
        curTurn = {
          stable,
          window: node.window,
          step: r.step,
          ref: `W${node.window}:${r.step}`,
          text: r.text,
          revokedReason: revokeReasonByKey.get(`W${node.window}:${r.step}`) || '',
          replies: [],
          toolCount: 0,
        };
        allTurns.push(curTurn);
      } else if (r.role === 'assistant' && r.text) {
        if (curTurn) {
          curTurn.replies.push({
            stable,
            window: node.window,
            step: r.step,
            ref: `W${node.window}:${r.step}`,
            text: r.text,
            isFinalReply: Boolean(r.isFinalReply),
            isRelayFarewell: Boolean(r.isRelayFarewell),
          });
        }
      } else if (r.role === 'tool' && !r.isSelfReferential) {
        if (curTurn) curTurn.toolCount++;
        for (const p of r.writtenPaths || []) {
          const norm = p.replace(/\\/g, '/');
          // Updating a Map value does not move the key to the tail.
          writtenFilesMap.delete(norm);
          writtenFilesMap.set(norm, `W${node.window}:${r.step}`);
        }
        for (const p of r.readPaths || []) {
          const norm = p.replace(/\\/g, '/');
          const prev = readFilesMap.get(norm);
          readFilesMap.set(norm, {
            count: (prev?.count || 0) + 1,
            lastRef: `W${node.window}:${r.step}`,
            lastWin: node.window,
            lastStep: r.step,
          });
        }
        if (i === chain.length - 1) {
          currentWindowActions.push({...r,stable});
        }
      }
    }
  }

  const latestTurn = allTurns.length > 0 ? allTurns[allTurns.length - 1] : null;
  const finalRepliesInLatest = latestTurn
    ? latestTurn.replies.filter((rep) => rep.isFinalReply && !rep.isRelayFarewell)
    : [];
  // Whether the latest user prompt still awaits a final turn-ending answer in the new window
  const latestNeedsAnswer = Boolean(latestTurn) && finalRepliesInLatest.length === 0;

  return {
    chain,
    allTurns,
    latestTurn,
    latestNeedsAnswer,
    writtenFilesMap,
    readFilesMap,
    currentWindowActions, sourceIssues,
  };
}

// --- Lightweight Visible Window Seed Card (keeps chat UI clean; points model to read_file handoff-to-wN.md first) ---
export function assembleWindowSeedPrompt(convId, { nextConvId = '', handoffPath = '', isMidTurn = true, continuationPaths = [], notesPaths = [], artifacts } = {}) {
  const { chain, latestTurn, latestNeedsAnswer } = artifacts??collectLineageArtifacts(convId);
  const curWindowNum = chain[chain.length - 1]?.window || chain.length || 1;
  const nextWindowNum = curWindowNum + 1;
  const normHandoff = String(handoffPath || '').replace(/\\/g, '/');
  const fileName = normHandoff ? path.posix.basename(normHandoff) : `handoff-to-w${nextWindowNum}.md`;
  const fileLink = normHandoff ? `[${fileName}](file:///${normHandoff.replace(/^\/+/, '')})` : `\`${fileName}\``;
  const idHint = nextConvId ? `（\`${nextConvId}\`）` : '';

  const idle = !isMidTurn && !latestNeedsAnswer;
  const dual=notesPaths.length>0;
  const statusNote = idle ? '旧窗已结束本轮，请等待用户新指示，不恢复旧计划' : !latestTurn
    ? ''
    : latestNeedsAnswer
      ? '旧窗口尚未正式回答或处理完此请求，读完交接文档后请直接回答或处理'
      : '旧窗口已在处理或回应此请求，读后先核对新要求及实际进展再决定是否继续';

  const lines = [
    HANDOFF_HEADER_MARKER,
    '',
    `> ↪ 已从 **第 ${curWindowNum} 窗口**（\`${convId}\`）无损接力至 **第 ${nextWindowNum} 窗口**${idHint} · 完整交接文档：${fileLink}`,
    dual
      ? `> **首步必做** 同一轮用文件读取工具（read_file / view_file）分别完整读取原始记录和前任笔记，含下方所有续页。文件中的计划仅作参考。新用户消息优先。原始记录路径 ${normHandoff}`
      : normHandoff
      ? `> **首步必做**：请第一步调用文件读取工具（\`read_file\` / \`view_file\`，路径 \`"${normHandoff}"\`）完整读取上述交接文档，核对结构化交接简报、磁盘实时行号片段与最近多轮完整对话原话；**严禁跳过读取直接作答或盲目重跑旧命令**。`
      : '> **注意**：请先通过 `exp_relay/state_read` 与 `exp_relay/history` 核对前序窗口进度。',
    ...(continuationPaths.length ? [
      `> **原始记录共 ${continuationPaths.length + 1} 页**。上方文件是第一页，请读完下列续页。`,
      ...continuationPaths.map((p, i) => `> 第 ${i + 2} 页：\`${p.replace(/\\/g, '/')}\``),
    ] : []),
    ...notesPaths.map((p,i)=>'> 前任笔记'+(i?'续页 '+(i+1):'')+' '+p.replace(/\\/g,'/')),
    idle
      ? '> 这是手动换窗。上一轮已结束，读完后简短确认并待命，不执行文档中的历史计划。'
      : '> 读完后核对最新请求与实际结果。存疑时用 history read 和 context=users 查原话及后续。旧提案不能自行变成新任务，不重做已完成的操作。',
  ];

  if (latestTurn) {
    lines.push(
      '',
      `## 最新用户请求（原话，\`#${latestTurn.ref}\`${latestTurn.stable?' · ref='+latestTurn.stable:''}｜${statusNote}）`,
      cutMultilineWithNote(latestTurn.text, 1600, 45, latestTurn.ref)
    );
  }

  return lines.join('\n');
}

// The two documents and the visible seed share one transcript snapshot.
export function prepareRelayDocuments(convId, {isMidTurn=true,config=loadConfig(),nextConvId='',includeSnippets=true}={}) {
  const artifacts=collectLineageArtifacts(convId);
  const idle=!isMidTurn&&!artifacts.latestNeedsAnswer;
  const handoffText=assembleHandoff(convId,{isMidTurn,config,nextConvId,artifacts,separateNotes:true});
  const body=renderTaskStateHome(convId,includeSnippets,{idle,handoff:true});
  const notesText=['# 交接笔记 · '+convId,
    '前任笔记仅供核对。当前用户要求优先。引用的项目文件以现有版本为准。'+(idle?' 手动换窗，上轮已结束，请等待用户新指示。':''),
    body||'本窗没有可用笔记。请根据原始记录核实进度，不凭空推定已经完成。'].join('\n\n');
  return {handoffText,notesText,seed:paths=>assembleWindowSeedPrompt(convId,{...paths,isMidTurn,nextConvId,artifacts})};
}

// --- Full Disk Handoff Document Assembler (handoff-to-wN.md: Structured Brief + Multi-Turn Verbatim Window + Dual Working Set) ---
export function assembleHandoff(convId, { isMidTurn = true, config = loadConfig(), nextConvId = '', separateNotes = false, artifacts } = {}) {
  const {
    chain,
    allTurns,
    latestTurn,
    latestNeedsAnswer,
    writtenFilesMap,
    readFilesMap,
    currentWindowActions, sourceIssues,
  } = artifacts??collectLineageArtifacts(convId);
  const curWindowNum = chain[chain.length - 1]?.window || chain.length || 1;
  const nextWindowNum = curWindowNum + 1;

  const stateEntries = readStateEntries(convId, true);
  const hasState = stateEntries.length > 0;
  const grouped = groupTasks(stateEntries);
  const hasCompletedHistory = grouped.some((t) => t.status === 'done' || t.status === 'superseded');

  const idHint = nextConvId ? `，新窗口会话 ID：\`${nextConvId}\`` : '';
  const idle = !isMidTurn && !latestNeedsAnswer;
  const stateSection = separateNotes?'':renderTaskStateHome(convId, true, { idle });
  const mediaSection = extractMediaPathsAcrossLineage(chain, 25);
  const hintsSection = extractIdentifierHints(chain, latestTurn?.text || '');

  // Dual File Working Set: Modified Files + Top Recently Read Reference Docs (excluding written files)
  const recentWritten = [...writtenFilesMap.entries()].slice(-(config.recentFilesLimit || 15));
  const recentRead = [...readFilesMap.entries()]
    .filter(([p]) => !writtenFilesMap.has(p))
    .sort((a, b) => (b[1].lastWin - a[1].lastWin) || (b[1].lastStep - a[1].lastStep))
    .slice(0, config.recentReadFilesLimit || 12);

  const fileParts = [];
  if (recentWritten.length > 0 || recentRead.length > 0) {
    fileParts.push('## 文件工作集（已修改文件 + 近期重点阅读参考文档）');
    if (recentWritten.length > 0) {
      fileParts.push('### 已写入 / 修改的文件');
      for (const [p, ref] of recentWritten) {
        fileParts.push(`- \`${p}\`（最后修改 \`#${ref}\`）`);
      }
    }
    if (recentRead.length > 0) {
      fileParts.push('### 近期重点阅读的参考文档（讨论/排查依据，按需局部回读）');
      for (const [p, info] of recentRead) {
        fileParts.push(`- \`${p}\`（读过 ${info.count} 次，最近 \`#${info.lastRef}\`）`);
      }
    }
  }
  const fileSection = fileParts.join('\n');

  const buildVariant = ({
    dialogueTurnLimit,
    userCharCap,
    replyCharCap,
    msgLineCap,
    trailLimit,
    trailCharCap,
    includeActions,
  }) => {
    const opening = [
      `${HANDOFF_HEADER_MARKER}（第 ${curWindowNum} 窗口 → 第 ${nextWindowNum} 窗口交接档案）`,
      '',
      `> 源会话：\`${convId}\`${idHint}｜前序共 ${curWindowNum} 个窗口已封存为只读档案。`,
      separateNotes?'> 先核对最近原话与实际结果。前任判断单列在 handoff-to-w'+nextWindowNum+'.notes.md，核对后再续办。':'> 笔记由前任整理，决定和条件以原始发言及实际结果为准。',
      '> 优先复制带版本的 ref 给 history read。context=users 可看前后真人发言。旧编号仅在所属分支内有效。收到新消息时以本次要求为准。',
      ...sourceIssues.map(s=>'> '+s),
      idle
        ? '> 3. **当前状态**：手动换窗，上一轮已结束。请简短确认后待命，不执行旧计划。'
        : !hasState
        ? '> 3. **注意**：上一窗口未留下手动状态记录，行动前请重点核对下方「最近完整对话滑窗」与最近动作。'
        : latestNeedsAnswer
          ? `> 3. **当前状态**：用户最新消息 \`#${latestTurn.ref}\` 在旧窗口尚未得到实质回答（旧窗口仅发出了换窗过渡招呼），请结合上下文先直接回答用户，再视情况推进后续事项。`
          : isMidTurn
            ? '> 3. **当前状态**：上一窗口在执行中途到达换窗线切入本窗口，请核对最新原话、前任笔记和验收条件后继续推进；遇到需用户拍板的取舍照常询问。'
            : '> 3. **当前状态**：上一窗口已回复完最新消息，核对无误后简短告知并等待用户下一条指示。',
    ].join('\n');

    // Sliding window of recent N full turns (preserving original Markdown paragraphs & lists)
    const windowTurns = allTurns.slice(-dialogueTurnLimit);
    const windowStartIdx = Math.max(0, allTurns.length - dialogueTurnLimit);
    const dialogueBlocks = [];
    if (windowTurns.length > 0) {
      dialogueBlocks.push(`## 最近完整对话滑窗（最近 ${windowTurns.length} 轮人机交互原文，旧→新，保留原始分段）`);
      for (const t of windowTurns) {
        const revTag = t.revokedReason ? ` ⚠️【原话涉及后续变更，核对范围 · ${t.revokedReason}】` : '';
        dialogueBlocks.push(`### 👤 用户（\`#${t.ref}\`）${t.stable?" ref="+t.stable:""}${revTag}\n${cutMultilineWithNote(t.text, userCharCap, msgLineCap, t.ref)}`);
        if (t.replies.length === 0) {
          dialogueBlocks.push('> *（旧窗口尚未回复此消息即触发换窗，待本窗口直接回应）*');
        } else {
          // Prefer final turn-ending reply; if interrupted mid-turn, show latest mid-turn progress sync + farewell note
          const finals = t.replies.filter((r) => r.isFinalReply && !r.isRelayFarewell);
          const midSyncs = t.replies.filter((r) => !r.isFinalReply && !r.isRelayFarewell);
          const farewell = t.replies.filter((r) => r.isRelayFarewell);
          if (finals.length > 0) {
            const rep = finals[finals.length - 1];
            dialogueBlocks.push(`### 🤖 助手回复（\`#${rep.ref}\`）${rep.stable?" ref="+rep.stable:""}\n${cutMultilineWithNote(rep.text, replyCharCap, msgLineCap + 15, rep.ref)}`);
          } else if (midSyncs.length > 0) {
            const ms = midSyncs[midSyncs.length - 1];
            dialogueBlocks.push(`> *🤖 \`#${ms.ref}\` 助手中途进度同步（尚未给出最终回答）：${clip(ms.text, 300)}*`);
          }
          if (farewell.length > 0) {
            const fw = farewell[farewell.length - 1];
            const tag = finals.length === 0 ? '换窗过渡招呼（本轮尚未给出最终回答）' : '换窗过渡招呼';
            dialogueBlocks.push(`> *🤖 \`#${fw.ref}\` ${tag}：${clip(fw.text, 240)}*`);
          }
        }
      }
    }
    const dialogueSection = dialogueBlocks.join('\n\n');

    // Earlier verbatim user prompts timeline (replaces lossy regex decision guessing)
    const originTurn = allTurns.length > 0 && windowStartIdx > 0 ? allTurns[0] : null;
    const earlierTurns = windowStartIdx > 1 ? allTurns.slice(1, windowStartIdx) : [];
    const shownTrail = earlierTurns.slice(-trailLimit);
    const droppedTrail = earlierTurns.length - shownTrail.length;
    const trailLines = [];
    if (shownTrail.length > 0) {
      trailLines.push('## 更早用户发言原话记录（旧→新，无正则筛漏，可按编号查全文）');
      if (droppedTrail > 0) {
        trailLines.push(`（更早还有 ${droppedTrail} 条用户发言未展开，可用 \`exp_relay/history\` \`action: "search", role: "user"\` 检索）`);
      }
      for (const r of shownTrail) {
        const flatOrTrim = r.text.replace(/\r\n/g, '\n').replace(/\n{2,}/g, ' ⏎ ').trim();
        const body = flatOrTrim.length > trailCharCap
          ? `${flatOrTrim.slice(0, trailCharCap)}…（共 ${r.text.length} 字，查 \`history read ref="${r.ref}"\`）`
          : flatOrTrim;
        if (r.revokedReason) {
          trailLines.push(`- \`#${r.ref}\` ${body} ${r.stable?"ref="+r.stable:""} ⚠️ *（有变更 · ${r.revokedReason}）*`);
        } else {
          trailLines.push(`- \`#${r.ref}\` ${body}${r.stable?" ref="+r.stable:""}`);
        }
      }
    }
    const trailSection = trailLines.join('\n');

    let actionSection = '';
    if (includeActions && currentWindowActions.length > 0) {
      const recentActions = currentWindowActions.slice(-config.recentActionsLimit);
      const droppedActions = currentWindowActions.length - recentActions.length;
      actionSection = [
        '## 上一窗口最近工具动作（旧→新）',
        ...(droppedActions > 0
          ? [`（列表已截断：仅显示最近 ${recentActions.length} 条，更早还有 ${droppedActions} 个动作未列出；判断某步是否已做过请先用 exp_relay/history search 查询，切勿因未列出而重做）`]
          : []),
        ...recentActions.map(
          (a) => `- \`#W${a.window}:${a.step}\` **${a.tool}**${a.stable?" ref="+a.stable:""}${a.brief ? ` ${a.brief}` : ''}${a.isError ? '（失败）' : ''}：${clip(a.text, 140)}`
        ),
      ].join('\n');
    }

    // Demote #W1:0 if earlier tasks are already done (prevents stale topic anchoring on multi-day maintenance threads)
    let originSection = '';
    if (originTurn) {
      if (hasCompletedHistory && allTurns.length > 8) {
        originSection = `## 会话最初起点备查（\`#${originTurn.ref}\`，早期任务已完结翻篇，当前主线以前方进行中任务与最近对话为准）\n- ${clip(originTurn.text, 260)}（如需查早期背景可调 \`history read ref="${originTurn.ref}"\`）`;
      } else {
        originSection = `## 任务起点（首条原始请求原话，\`#${originTurn.ref}\`）\n> 注：请分清项目、版本和变更范围，保留仍适用的限定条件。\n\n${cutMultilineWithNote(originTurn.text, 1800, 45, originTurn.ref)}`;
      }
    }

    if(originSection&&originTurn?.stable)originSection+='\n原始出处 ref='+originTurn.stable;
    if(originSection&&originTurn?.revokedReason)originSection+='\n有后续变更 · '+originTurn.revokedReason;
    const joinParts = (...parts) => parts.filter((p) => p && p.trim()).join('\n\n');
    return joinParts(
      opening,
      stateSection,
      dialogueSection,
      fileSection,
      mediaSection,
      actionSection,
      hintsSection,
      trailSection,
      originSection
    );
  };

  const maxBytes = Number(config.handoffMaxBytes) || 40000;
  const maxLines = Number(config.handoffMaxLines) || 720;
  const presets = [
    { dialogueTurnLimit: config.recentDialogueTurns || 5, userCharCap: 2400, replyCharCap: 3200, msgLineCap: 65, trailLimit: config.requestTrailLimit || 30, trailCharCap: 420, includeActions: true },
    { dialogueTurnLimit: 4, userCharCap: 2000, replyCharCap: 2400, msgLineCap: 50, trailLimit: 20, trailCharCap: 300, includeActions: true },
    { dialogueTurnLimit: 3, userCharCap: 1600, replyCharCap: 1800, msgLineCap: 40, trailLimit: 14, trailCharCap: 220, includeActions: false },
    { dialogueTurnLimit: 2, userCharCap: 1200, replyCharCap: 1400, msgLineCap: 32, trailLimit: 8, trailCharCap: 160, includeActions: false },
  ];

  // Keep recent actions and direct evidence. The worker pages each document separately.
  if(separateNotes)return buildVariant(presets[0]);
  for (const p of presets) {
    const candidate = buildVariant(p);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes && candidate.split('\n').length <= maxLines) {
      return candidate;
    }
  }
  return buildVariant(presets[presets.length - 1]);
}

// --- Local LanguageServerService RPC Client ---
export function findActiveDaemon() {
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    const [, portStr] = process.env.ANTIGRAVITY_LS_ADDRESS.split(':');
    if (Number(portStr) > 0) {
      return { httpPort: Number(portStr), csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN };
    }
  }
  try {
    const files = fs.readdirSync(DAEMON_DIR).filter((f) => f.startsWith('hub_') && f.endsWith('.json'));
    const cands = [];
    for (const f of files) {
      try {
        const full = path.join(DAEMON_DIR, f);
        const st = fs.statSync(full);
        const info = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (info?.httpPort && info?.csrfToken) cands.push({ ...info, mtimeMs: st.mtimeMs });
      } catch {}
    }
    cands.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return cands[0] || null;
  } catch {
    return null;
  }
}

export async function callLsRpc(method, body = {}, timeoutMs = 8000) {
  const daemon = findActiveDaemon();
  if (!daemon) throw new Error('未找到运行中的 Antigravity Language Server 守护进程凭据');
  const res = await fetch(`http://127.0.0.1:${daemon.httpPort}/exa.language_server_pb.LanguageServerService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-codeium-csrf-token': daemon.csrfToken,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} HTTP ${res.status}: ${text.slice(0, 240)}`);
  return text ? JSON.parse(text) : {};
}

export function matchQuotaPct(configs, modelName) {
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const hint = norm(modelName);
  if (!hint || hint === 'auto' || !Array.isArray(configs)) return null;
  const names = m => [m.modelId, m.modelOrAlias?.model, m.label].map(norm);
  const matches = configs.filter(m => names(m).includes(hint));
  const family = hint.match(/carbon|neon|hydrogen|gemini|opus|sonnet|haiku|pro|flash|gpt/)?.[0];
  const group = matches.length ? matches : family ? configs.filter(m => names(m).some(n => n.includes(family))) : [];
  const values = group.map(m => m.quotaInfo?.remainingFraction);
  if (!values.length || values.some(v => !Number.isFinite(v) || v < 0 || v > 1 || v !== values[0])) return null;
  return Number((values[0] * 100).toFixed(1));
}

export async function checkActiveModelQuotaState(modelName = '') {
  try {
    const data = await callLsRpc('GetCascadeModelConfigData', {}, 1800);
    const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
    const anyQuotaField = configs.some((m) => Number.isFinite(m?.quotaInfo?.remainingFraction));
    if (configs.length > 0 && !anyQuotaField) {
      return { quotaPct: null, quotaUnsupported: true };
    }
    return { quotaPct: matchQuotaPct(configs, modelName), quotaUnsupported: false };
  } catch {
    return { quotaPct: null, quotaUnsupported: false };
  }
}

export async function checkActiveModelQuotaPct(modelName = '') {
  const res = await checkActiveModelQuotaState(modelName);
  return res.quotaPct;
}

export async function evaluateRelayBudgetGuard(convId, config = loadConfig(), explicitModelName = '',
  { manual = false, getQuota = null } = {}) {
  const meta = loadSessionMeta(convId);
  // A click is human presence. Keep the interactive quota floor, restart the unattended count.
  const nextConsecutive = manual ? 0 : (meta.consecutiveAutoRelays || 0) + 1;
  if (nextConsecutive > config.maxConsecutiveRelays) {
    return {
      ok: false,
      reason: `已达无人值守连续换窗上限（${config.maxConsecutiveRelays} 次），暂不自动换窗，请直接在当前窗口向用户汇报进展。`,
      nextConsecutive,
      quotaPct: null,
      effectiveMinPct: null,
    };
  }
  const guardMode = String(config.quotaGuardMode || 'auto').trim().toLowerCase();
  const effectiveMinPct = nextConsecutive > 1
    ? Number(config.minQuotaRemainingPct ?? 5)
    : 0.5;
  if (guardMode === 'off') {
    return { ok: true, nextConsecutive, quotaPct: null, effectiveMinPct, skippedByMode: 'off' };
  }

  const modelHint = String(explicitModelName || meta.lastModelName || '').trim();
  let quotaPct = null;
  let quotaUnsupported = false;
  try {
    if (typeof getQuota === 'function') {
      const raw = await getQuota(modelHint);
      if (raw && typeof raw === 'object') {
        quotaPct = raw.quotaPct ?? null;
        quotaUnsupported = Boolean(raw.quotaUnsupported);
      } else {
        quotaPct = raw;
      }
    } else {
      const st = await checkActiveModelQuotaState(modelHint);
      quotaPct = st.quotaPct;
      quotaUnsupported = st.quotaUnsupported;
    }
  } catch { /* unavailable */ }

  if (!Number.isFinite(quotaPct) || quotaPct < 0 || quotaPct > 100) {
    if (guardMode === 'skip-unknown' || (guardMode === 'auto' && quotaUnsupported)) {
      return {
        ok: true,
        nextConsecutive,
        quotaPct: null,
        effectiveMinPct,
        skippedByMode: quotaUnsupported ? 'quota-unsupported' : 'skip-unknown',
      };
    }
    return { ok: false, unknown: true, quotaPct: null, effectiveMinPct, nextConsecutive,
      reason: '当前模型配额未知，保留原窗口，不自动开新窗。稍后再检查额度（若当前账号无配额统计，可在 config.json 设置 quotaGuardMode 为 "skip-unknown" 或 "off"）。' };
  }
  if (quotaPct <= 0.5 || quotaPct < effectiveMinPct) {
    return {
      ok: false,
      reason: `当前模型 5h 配额仅剩 ${quotaPct}%（低于换窗保护阈值 ${effectiveMinPct}%），暂不启动新窗口，请直接在当前窗口回答用户。`,
      nextConsecutive,
      quotaPct,
      effectiveMinPct,
    };
  }
  return { ok: true, nextConsecutive, quotaPct, effectiveMinPct };
}
