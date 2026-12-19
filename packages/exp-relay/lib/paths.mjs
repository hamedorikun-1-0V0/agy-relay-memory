// Shared filesystem paths, atomic JSON persistence, UTF-16 surrogate-safe string helpers,
// session metadata store, and crash-resilient PID lock utilities.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROTO_ROOT = path.resolve(__dirname, '..');
export const STATE_ROOT = process.env.AGY_RELAY_STATE_DIR
  ? path.resolve(process.env.AGY_RELAY_STATE_DIR)
  : path.join(PROTO_ROOT, '.state');
export const SESSIONS_DIR = path.join(STATE_ROOT, 'sessions');

const HOME = os.homedir();
export const AGY_ROOT = process.env.AGY_HOME
  ? path.resolve(process.env.AGY_HOME)
  : path.join(HOME, '.gemini', 'antigravity');
export const BRAIN_DIR = path.join(AGY_ROOT, 'brain');
export const CONV_DIR = path.join(AGY_ROOT, 'conversations');
export const DAEMON_DIR = path.join(AGY_ROOT, 'daemon');
export const SUMMARY_DB_PATH = path.join(AGY_ROOT, 'conversation_summaries.db');

export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const INFLIGHT_LOCK_MAX_AGE_MS = 10 * 60 * 1000;
export const INFLIGHT_LOCK_GRACE_MS = 5000;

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

export function resolveCdpPortFile() {
  if (process.env.AGY_CDP_PORT_FILE) return path.resolve(process.env.AGY_CDP_PORT_FILE);
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Antigravity', 'DevToolsActivePort');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdgConfig, 'Antigravity', 'DevToolsActivePort');
}

export function isInsideSurrogatePair(text, index) {
  if (index <= 0 || index >= text.length) return false;
  const hi = text.charCodeAt(index - 1);
  const lo = text.charCodeAt(index);
  return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff;
}

export function sliceUtf16Safe(text, start = 0, end = text.length) {
  const s = String(text ?? '');
  let a = Math.max(0, Math.min(s.length, start));
  let b = Math.max(a, Math.min(s.length, end));
  if (isInsideSurrogatePair(s, a)) a--;
  if (isInsideSurrogatePair(s, b)) b--;
  return s.slice(a, Math.max(a, b));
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
  if (flat.length <= limit) return flat;
  return `${sliceUtf16Safe(flat, 0, limit)}…`;
}

export function formatLocalTimestamp(value) {
  if (value == null || value === '') return '';
  const ms = typeof value === 'number' ? value : Date.parse(String(value).trim());
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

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

export function writeJsonAtomic(filePath, data, { mode = 0o600 } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode });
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
  if (UUID_RE.test(clean)) return clean.toLowerCase();
  if (process.env.ANTIGRAVITY_CONVERSATION_ID && UUID_RE.test(process.env.ANTIGRAVITY_CONVERSATION_ID)) {
    return process.env.ANTIGRAVITY_CONVERSATION_ID.toLowerCase();
  }
  const cwdNorm = process.cwd().replace(/\\/g, '/').toLowerCase();
  const wsMap = readJsonSafe(path.join(STATE_ROOT, 'active-sessions-by-ws.json'), {}) || {};
  if (wsMap[cwdNorm]?.conversationId && UUID_RE.test(wsMap[cwdNorm].conversationId)) {
    return wsMap[cwdNorm].conversationId.toLowerCase();
  }
  const active = readJsonSafe(path.join(STATE_ROOT, 'active-session.json'), null);
  if (active?.conversationId && UUID_RE.test(active.conversationId)) {
    return active.conversationId.toLowerCase();
  }
  throw new Error('未能解析当前活跃会话 ID，请在参数中传入 36 位 conversation_id（见本窗首轮 <relay_session>、交接卡片或会话目录末段）');
}

export function inflightLockPath(convId) {
  const safe = String(convId || '').trim().toLowerCase();
  return path.join(STATE_ROOT, `relay-inflight-${safe}.lock`);
}

export function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function inspectInflightLockFile(lockFile, maxAgeMs = INFLIGHT_LOCK_MAX_AGE_MS) {
  let mtimeMs = 0;
  try {
    const st = fs.statSync(lockFile);
    mtimeMs = st.mtimeMs;
    const raw = fs.readFileSync(lockFile, 'utf8').trim();
    if (!raw) {
      // Newly created lock file whose payload bytes have not been flushed yet: keep a short grace period.
      return { exists: true, alive: Date.now() - mtimeMs <= INFLIGHT_LOCK_GRACE_MS, pid: 0, startedAt: mtimeMs, raw: '' };
    }
    let pid = 0;
    let startedAt = mtimeMs;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw);
      pid = Number(parsed?.pid) || 0;
      if (Number.isFinite(Number(parsed?.startedAt))) startedAt = Number(parsed.startedAt);
    } else {
      pid = Number.parseInt(raw, 10) || 0;
    }
    if (pid <= 0) {
      return { exists: true, alive: Date.now() - mtimeMs <= INFLIGHT_LOCK_GRACE_MS, pid: 0, startedAt, raw };
    }
    const expired = Date.now() - startedAt > maxAgeMs;
    const alive = !expired && isProcessAlive(pid);
    return { exists: true, alive, pid, startedAt, raw };
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, alive: false, pid: 0, startedAt: 0, raw: '' };
    // Treat transient read/parse errors on a brand-new lock file conservatively so concurrent wx writes are never unlinked.
    const withinGrace = mtimeMs > 0 && Date.now() - mtimeMs <= INFLIGHT_LOCK_GRACE_MS;
    return { exists: true, alive: withinGrace, pid: 0, startedAt: mtimeMs, raw: '' };
  }
}

export function hasActiveInflightLock(convId, maxAgeMs = INFLIGHT_LOCK_MAX_AGE_MS) {
  const lockFile = inflightLockPath(convId);
  const info = inspectInflightLockFile(lockFile, maxAgeMs);
  if (!info.exists) return false;
  if (info.alive) return true;
  try { fs.rmSync(lockFile, { force: true }); } catch {}
  return false;
}

export function acquireInflightLock(convId, maxAgeMs = INFLIGHT_LOCK_MAX_AGE_MS) {
  const lockFile = inflightLockPath(convId);
  fs.mkdirSync(STATE_ROOT, { recursive: true });
  const token = crypto.randomUUID();
  const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now(), token });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockFile, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      return {
        acquired: true,
        lockFile,
        release() {
          try {
            const cur = readJsonSafe(lockFile, null);
            if (!cur || cur.token === token || cur.pid === process.pid) {
              fs.rmSync(lockFile, { force: true });
            }
          } catch {}
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (attempt === 0 && !hasActiveInflightLock(convId, maxAgeMs)) {
        continue;
      }
      return { acquired: false, lockFile, release() {} };
    }
  }
  return { acquired: false, lockFile, release() {} };
}
