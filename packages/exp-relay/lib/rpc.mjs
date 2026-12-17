// Local Antigravity LanguageServerService RPC client, session eligibility probe,
// and adaptive 5h model quota guard.
import fs from 'node:fs';
import path from 'node:path';
import {
  DAEMON_DIR,
  loadConfig,
  loadSessionMeta,
  saveSessionMeta,
} from './paths.mjs';

const MCP_RECHECK_MS = 5 * 60 * 1000;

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
    let hasMcp = true;
    if (execMetas.length > 0) {
      const custs = execMetas.at(-1)?.loadedCustomizations?.customizations || [];
      if (custs.length > 0) {
        hasMcp = custs.some(
          (c) => c.type === 'REFRESH_CUSTOMIZATION_TYPE_MCP' && c.name === 'exp_relay' && c.status === 'STATUS_ENABLED'
        );
      }
    }
    saveSessionMeta(convId, { isSubagent: isSub, hasExpRelayMcp: hasMcp, mcpCheckedAt: Date.now() });
    return { isSubagent: isSub, hasExpRelayMcp: hasMcp };
  } catch {
    return { isSubagent: false, hasExpRelayMcp: true };
  }
}

export function matchQuotaPct(configs, modelName) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const hint = norm(modelName);
  if (!hint || hint === 'auto' || !Array.isArray(configs)) return null;
  const names = (m) => [m.modelId, m.modelOrAlias?.model, m.label].map(norm);
  const matches = configs.filter((m) => names(m).includes(hint));
  const family = hint.match(/carbon|neon|hydrogen|gemini|opus|sonnet|haiku|pro|flash|gpt/)?.[0];
  const group = matches.length ? matches : family ? configs.filter((m) => names(m).some((n) => n.includes(family))) : [];
  const values = group.map((m) => m.quotaInfo?.remainingFraction);
  if (!values.length || values.some((v) => !Number.isFinite(v) || v < 0 || v > 1 || v !== values[0])) return null;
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

export async function evaluateRelayBudgetGuard(
  convId,
  config = loadConfig(),
  explicitModelName = '',
  { manual = false, getQuota = null } = {}
) {
  const meta = loadSessionMeta(convId);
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
  const effectiveMinPct = nextConsecutive > 1 ? Number(config.minQuotaRemainingPct ?? 5) : 0.5;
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
  } catch {
    /* unavailable */
  }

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
    return {
      ok: false,
      unknown: true,
      quotaPct: null,
      effectiveMinPct,
      nextConsecutive,
      reason:
        '当前模型配额未知，保留原窗口，不自动开新窗。稍后再检查额度（若当前账号无配额统计，可在 config.json 设置 quotaGuardMode 为 "skip-unknown" 或 "off"）。',
    };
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
