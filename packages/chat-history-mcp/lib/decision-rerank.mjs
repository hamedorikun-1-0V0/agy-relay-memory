// Optional Opt-In Decision-Model Reranker for Antigravity chat_history MCP
// Disabled by default (100% local, zero network requests unless explicitly configured via env or .state/decision-config.json).
// Pure Node.js v24+ (node:sqlite, global fetch), zero npm dependencies, 100% fail-open fallback to local FTS5.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { STATE_DIR } from '../index-linked.mjs';
import { buildQuerySpecs, toCjkBigramText, matchIndex, snippetAt } from './query-plan.mjs';
import { sliceUtf16Safe } from '../../exp-relay/lib/paths.mjs';

const DEFAULT_ENDPOINT = 'https://openrouter.ai/api/v1/decisions';
const DEFAULT_MODEL = 'liquid/d1.3-ultra';
const DEFAULT_TIMEOUT_MS = 4500;
const DEFAULT_POOL_SIZE = 15; // 15 candidates + 1 post-search relevance gate = 16 questions (<= 16 universal cap)
const DEFAULT_CARD_MAX_CHARS = 920;
const DEFAULT_RESCUE_MIN_SCORE = 0.25;
const CACHE_MAX_ENTRIES = 64;
const CACHE_TTL_MS = 15 * 60 * 1000;

const POST_SEARCH_GATE_INSTRUCTIONS =
  'Given the Search Request and the retrieved candidate earlier conversations above, do any of these candidate earlier conversations genuinely contain specific historical context, prior work, or evidence relevant to the Search Request?';

const PROCESS_BOOT_MS = Date.now();
const rerankPageCache = new Map();
let cachedFileConfig = { cfgPath: '', mtimeMs: -1, data: {} };
let cachedGatewayAuth = { dbPath: '', mtimeMs: -1, keys: [], channelModels: new Set() };

function isLoopbackEndpoint(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
  } catch {
    return false;
  }
}

function resolveDecisionConfigPath() {
  if (process.env.AGY_HISTORY_DECISION_CONFIG) {
    return path.resolve(process.env.AGY_HISTORY_DECISION_CONFIG);
  }
  const stateDir = process.env.AGY_HISTORY_STATE_DIR ? path.resolve(process.env.AGY_HISTORY_STATE_DIR) : STATE_DIR;
  return path.join(stateDir, 'decision-config.json');
}

function loadOptionalDecisionConfigFile() {
  const cfgPath = resolveDecisionConfigPath();
  try {
    if (!fs.existsSync(cfgPath)) {
      cachedFileConfig = { cfgPath, mtimeMs: -1, data: {} };
      return {};
    }
    const st = fs.statSync(cfgPath);
    if (cachedFileConfig.cfgPath === cfgPath && st.mtimeMs === cachedFileConfig.mtimeMs) {
      return cachedFileConfig.data;
    }
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    cachedFileConfig = { cfgPath, mtimeMs: st.mtimeMs, data };
    return data;
  } catch {
    return {};
  }
}

function resolveGatewayDbPath(fileCfg, overrides) {
  const raw = overrides?.gatewayDbPath || process.env.AGY_LOCAL_GATEWAY_DB || fileCfg.gatewayDbPath || '';
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const resolved = path.resolve(raw.trim());
  return fs.existsSync(resolved) ? resolved : '';
}

function discoverLocalGatewayKey(targetModel, fileCfg, overrides) {
  const dbPath = resolveGatewayDbPath(fileCfg, overrides);
  if (!dbPath) return { apiKey: '', modelRegistered: false, reason: 'gateway_db_not_configured' };

  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(dbPath).mtimeMs;
    const walPath = dbPath + '-wal';
    if (fs.existsSync(walPath)) {
      mtimeMs = Math.max(mtimeMs, fs.statSync(walPath).mtimeMs);
    }
  } catch {}

  if (cachedGatewayAuth.dbPath !== dbPath || cachedGatewayAuth.mtimeMs !== mtimeMs) {
    const gdb = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    try {
      const keyRow = gdb.prepare("SELECT value FROM settings WHERE key = 'client_api_keys'").get();
      const parsedKeys = JSON.parse(keyRow?.value || '[]');
      const keys = Array.isArray(parsedKeys) ? parsedKeys : [];

      const chRows = gdb.prepare('SELECT * FROM channels WHERE enabled = 1').all();
      const channelModels = new Set();
      for (const ch of chRows) {
        try {
          for (const m of JSON.parse(ch.models_json || '[]')) {
            if (typeof m === 'string' && m.trim()) channelModels.add(m.trim());
          }
        } catch {}
        try {
          const mapping = JSON.parse(ch.model_mapping_json || '{}');
          if (mapping && typeof mapping === 'object') {
            for (const k of Object.keys(mapping)) {
              if (k.trim()) channelModels.add(k.trim());
            }
          }
        } catch {}
      }
      try {
        const routeRows = gdb.prepare('SELECT name FROM routes WHERE enabled = 1').all();
        for (const r of routeRows) {
          if (typeof r?.name === 'string' && r.name.trim()) channelModels.add(r.name.trim());
        }
      } catch {}
      cachedGatewayAuth = { dbPath, mtimeMs, keys, channelModels };
    } finally {
      gdb.close();
    }
  }

  const eligible = [];
  for (const k of cachedGatewayAuth.keys) {
    if (!k || k.enabled === false || typeof k.key !== 'string' || !k.key.trim()) continue;
    const protos = Array.isArray(k.allowed_protocols) && k.allowed_protocols.length ? k.allowed_protocols : null;
    if (protos && !protos.includes('decisions')) continue;

    const routedNames = new Set(
      Array.isArray(k.model_routes) ? k.model_routes.map((r) => String(r?.name || '').trim()).filter(Boolean) : []
    );
    const mode = k.model_mode ?? (Array.isArray(k.models) && k.models.length ? 'selected' : 'follow');
    if (mode === 'selected') {
      const allowedModels = Array.isArray(k.models) ? k.models : [];
      if (!allowedModels.includes(targetModel) && !routedNames.has(targetModel)) continue;
    }
    const modelAvailable = cachedGatewayAuth.channelModels.has(targetModel) || routedNames.has(targetModel);
    eligible.push({
      key: k.key.trim(),
      dedicatedDecisions: Boolean(protos && protos.includes('decisions')),
      metadataOnly: k.body_policy === 'metadata',
      modelAvailable,
    });
  }

  if (!eligible.length) {
    return { apiKey: '', modelRegistered: false, reason: 'no_decisions_client_key' };
  }
  eligible.sort(
    (a, b) =>
      Number(b.modelAvailable) - Number(a.modelAvailable) ||
      Number(b.dedicatedDecisions) - Number(a.dedicatedDecisions) ||
      Number(b.metadataOnly) - Number(a.metadataOnly)
  );
  const chosen = eligible[0];
  if (!chosen.modelAvailable) {
    return { apiKey: '', modelRegistered: false, reason: `model_not_enabled_in_gateway(${targetModel})` };
  }
  return { apiKey: chosen.key, modelRegistered: true, reason: 'ok' };
}

export function resolveDecisionRerankConfig(overrides = {}) {
  const fileCfg = loadOptionalDecisionConfigFile();
  const rawEnabled = overrides.enabled ?? process.env.AGY_HISTORY_DECISION_ENABLED ?? fileCfg.enabled;
  if (rawEnabled !== undefined && rawEnabled !== null) {
    const enabledStr = String(rawEnabled).trim().toLowerCase();
    if (rawEnabled === false || ['0', 'false', 'off', 'no', 'disabled'].includes(enabledStr)) {
      return { enabled: false, reason: 'disabled_by_config' };
    }
  }

  // Strictly opt-in: zero external or loopback network calls unless the user explicitly configured decision settings.
  const hasExplicitOptIn = Boolean(
    overrides.enabled === true ||
      overrides.apiKey ||
      overrides.endpoint ||
      overrides.gatewayDbPath ||
      process.env.AGY_HISTORY_DECISION_ENABLED ||
      process.env.AGY_HISTORY_DECISION_API_KEY ||
      process.env.AGY_HISTORY_DECISION_URL ||
      process.env.AGY_LOCAL_GATEWAY_DB ||
      fileCfg.enabled === true ||
      fileCfg.apiKey ||
      fileCfg.endpoint ||
      fileCfg.gatewayDbPath
  );
  if (!hasExplicitOptIn) {
    return { enabled: false, reason: 'not_configured' };
  }

  const endpoint = String(
    overrides.endpoint ||
      process.env.AGY_HISTORY_DECISION_URL ||
      fileCfg.endpoint ||
      DEFAULT_ENDPOINT
  ).trim();
  const model = String(
    overrides.model ||
      process.env.AGY_HISTORY_DECISION_MODEL ||
      fileCfg.model ||
      DEFAULT_MODEL
  ).trim();
  const timeoutMs = Math.max(
    500,
    Math.min(
      30000,
      Number(
        overrides.timeoutMs ||
          process.env.AGY_HISTORY_DECISION_TIMEOUT_MS ||
          fileCfg.timeoutMs ||
          DEFAULT_TIMEOUT_MS
      ) || DEFAULT_TIMEOUT_MS
    )
  );
  const poolSize = Math.max(
    2,
    Math.min(
      15,
      Number(overrides.poolSize || fileCfg.poolSize || DEFAULT_POOL_SIZE) || DEFAULT_POOL_SIZE
    )
  );

  let apiKey = String(
    overrides.apiKey ||
      process.env.AGY_HISTORY_DECISION_API_KEY ||
      fileCfg.apiKey ||
      ''
  ).trim();

  if (!apiKey && isLoopbackEndpoint(endpoint)) {
    try {
      const discovered = discoverLocalGatewayKey(model, fileCfg, overrides);
      if (!discovered.apiKey) {
        return { enabled: false, endpoint, model, timeoutMs, poolSize, reason: discovered.reason };
      }
      apiKey = discovered.apiKey;
    } catch {
      return { enabled: false, endpoint, model, timeoutMs, poolSize, reason: 'gateway_db_read_failed' };
    }
  }

  if (!apiKey) {
    return { enabled: false, endpoint, model, timeoutMs, poolSize, reason: 'missing_api_key' };
  }

  return {
    enabled: true,
    endpoint,
    model,
    apiKey,
    timeoutMs,
    poolSize,
    cardMaxChars: DEFAULT_CARD_MAX_CHARS,
    rescueMinScore: Number(overrides.rescueMinScore ?? fileCfg.rescueMinScore ?? DEFAULT_RESCUE_MIN_SCORE),
    reason: 'ok',
  };
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function extractNoulScore(ansObj) {
  if (!ansObj || typeof ansObj !== 'object') return null;
  const val = ansObj.noul ?? ansObj.n;
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

const firstChunkReaders = new WeakMap();
const hitChunkReaders = new WeakMap();
const sessionTitleReaders = new WeakMap();

function getSessionDbReaders(db) {
  if (!firstChunkReaders.has(db)) {
    firstChunkReaders.set(
      db,
      db.prepare('SELECT user_body, agent_body, entities_body FROM chunks WHERE session_id = ? ORDER BY chunk_index ASC LIMIT 1')
    );
    hitChunkReaders.set(
      db,
      db.prepare('SELECT user_body, agent_body, entities_body FROM chunks WHERE id = ?')
    );
    sessionTitleReaders.set(
      db,
      db.prepare('SELECT title, entities_summary FROM sessions WHERE session_id = ?')
    );
  }
  return {
    firstChunkStmt: firstChunkReaders.get(db),
    hitChunkStmt: hitChunkReaders.get(db),
    sessionTitleStmt: sessionTitleReaders.get(db),
  };
}

function collectCandidatePoolData(db, poolItems) {
  const { firstChunkStmt, hitChunkStmt, sessionTitleStmt } = getSessionDbReaders(db);
  return poolItems.map((it) => {
    const r = it.bestChunk;
    const titles = [];
    if (r.session_title) titles.push(r.session_title);
    const entitySummaries = [];
    if (r.entities_summary) entitySummaries.push(r.entities_summary);

    if (Array.isArray(it.foldedIds) && it.foldedIds.length) {
      for (const fid of it.foldedIds.slice(0, 6)) {
        const meta = sessionTitleStmt.get(fid);
        if (meta?.title && !titles.includes(meta.title)) titles.push(meta.title);
        if (meta?.entities_summary && !entitySummaries.includes(meta.entities_summary)) {
          entitySummaries.push(meta.entities_summary);
        }
      }
    }

    const firstRow = firstChunkStmt.get(it.sessionId);
    let openingAsk = '';
    let fallbackAssistant = '';
    if (firstRow?.user_body) {
      const firstLine = firstRow.user_body.split('\n').map((s) => s.replace(/\s+/g, ' ').trim()).find(Boolean);
      if (firstLine) openingAsk = firstLine;
    }
    if (firstRow?.agent_body) {
      fallbackAssistant = firstRow.agent_body.replace(/\s+/g, ' ').trim();
    }

    const hitEntries = [...it.hits.values()]
      .sort((a, b) => b.score - a.score || a.row.chunk_index - b.row.chunk_index)
      .slice(0, 6);

    const chunks = [];
    const seenChunkIds = new Set();
    for (const h of hitEntries) {
      const cid = h.row.id;
      if (seenChunkIds.has(cid)) continue;
      seenChunkIds.add(cid);
      const data = h.row.user_body !== undefined ? h.row : hitChunkStmt.get(cid);
      if (data) {
        chunks.push({
          userBody: data.user_body || '',
          entitiesBody: data.entities_body || '',
          agentBody: data.agent_body || '',
        });
      }
    }
    if (!chunks.length && firstRow) {
      chunks.push({
        userBody: firstRow.user_body || '',
        entitiesBody: firstRow.entities_body || '',
        agentBody: firstRow.agent_body || '',
      });
    }

    return {
      item: it,
      sessionId: it.sessionId,
      titles,
      workspace: r.workspace || '-',
      lastModified: String(r.last_modified || '').slice(0, 16),
      stepCount: r.step_count || 0,
      foldedCount: it.foldedCount || 1,
      openingAsk,
      fallbackAssistant,
      entitySummaries,
      chunks,
    };
  });
}

function computePoolQueryTermIdfs(poolData, uniqQueries) {
  const candidateTerms = new Set();
  for (const q of uniqQueries) {
    for (const sp of buildQuerySpecs(q)) {
      const tok = sp.original || sp.raw;
      if (tok && tok.length >= 2 && Array.from(tok).length <= 24) candidateTerms.add(tok);
      if (sp.kind === 'cjk' && Array.from(sp.raw).length >= 3) {
        for (const g of toCjkBigramText(sp.raw).split(' ').filter(Boolean)) {
          candidateTerms.add(g);
        }
      }
    }
  }
  const totalDocs = Math.max(1, poolData.length);
  const termList = [];
  for (const t of candidateTerms) {
    let df = 0;
    for (const doc of poolData) {
      const hitTitle = doc.titles.some((ti) => matchIndex(ti, t) >= 0);
      const hitChunk = doc.chunks.some(
        (c) => matchIndex(c.userBody, t) >= 0 || matchIndex(c.agentBody, t) >= 0 || matchIndex(c.entitiesBody, t) >= 0
      );
      if (hitTitle || hitChunk) df += 1;
    }
    const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
    const lenBonus = Array.from(t).length >= 3 ? 1.35 : 1.0;
    termList.push({ term: t, df, idf, weight: (idf * idf + 0.25) * lenBonus });
  }
  termList.sort((a, b) => b.weight - a.weight || b.term.length - a.term.length);
  return termList;
}

function buildEvidenceCard(doc, weightedTerms, role, maxChars) {
  const scoredHits = [];
  for (const ch of doc.chunks) {
    const sources =
      role === 'user'
        ? [{ label: 'user', body: ch.userBody, roleFactor: 1.2 }]
        : role === 'assistant'
        ? [{ label: 'assistant', body: ch.agentBody, roleFactor: 1.1 }]
        : [
            { label: 'user', body: ch.userBody, roleFactor: 1.2 },
            { label: 'entities', body: ch.entitiesBody, roleFactor: 1.15 },
            { label: 'assistant', body: ch.agentBody, roleFactor: 1.0 },
          ];

    for (const src of sources) {
      if (!src.body) continue;
      let totalWeight = 0;
      let anchorOffset = -1;
      let anchorLen = 0;
      let anchorTermWeight = -1;

      for (const wt of weightedTerms) {
        const at = matchIndex(src.body, wt.term);
        if (at >= 0) {
          totalWeight += wt.weight;
          if (wt.weight > anchorTermWeight) {
            anchorTermWeight = wt.weight;
            anchorOffset = at;
            anchorLen = wt.term.length;
          }
        }
      }
      if (anchorOffset >= 0) {
        scoredHits.push({
          score: totalWeight * src.roleFactor,
          anchorTermWeight,
          label: src.label,
          excerpt: snippetAt(src.body, anchorOffset, anchorLen, 190, 140),
        });
      }
    }
  }

  scoredHits.sort((a, b) => b.score - a.score || b.anchorTermWeight - a.anchorTermWeight);
  const uniqueExcerpts = [];
  for (const h of scoredHits) {
    const probe = h.excerpt.slice(12, Math.min(h.excerpt.length, 56));
    if (!probe || !uniqueExcerpts.some((u) => u.includes(probe))) {
      uniqueExcerpts.push(`[${h.label}] ${h.excerpt}`);
    }
    if (uniqueExcerpts.length >= 3) break;
  }

  const titleLine = doc.titles.length
    ? `Topic: ${sliceUtf16Safe(doc.titles.join(' / '), 0, 120)}`
    : 'Topic: (untitled)';
  const metaLine = `Meta: updated=${doc.lastModified || '-'} | steps=${doc.stepCount}${
    doc.foldedCount > 1 ? ` (${doc.foldedCount} linked windows)` : ''
  } | ws=${sliceUtf16Safe(doc.workspace, 0, 80)}`;
  const firstUser = doc.openingAsk ? `Opening ask: ${sliceUtf16Safe(doc.openingAsk, 0, 180)}` : '';
  const entityLine = doc.entitySummaries.length
    ? `Entities: ${sliceUtf16Safe(doc.entitySummaries.join(', '), 0, 140)}`
    : '';
  const excerptBlock = uniqueExcerpts.length
    ? `Matched excerpts:\n${uniqueExcerpts.join('\n')}`
    : doc.fallbackAssistant
    ? `Summary excerpt: ${sliceUtf16Safe(doc.fallbackAssistant, 0, 320)}`
    : '';

  const combined = [titleLine, metaLine, firstUser, entityLine, excerptBlock].filter(Boolean).join('\n');
  return sliceUtf16Safe(combined, 0, maxChars);
}

// Preserve multi-entity / multi-query coverage in top slots (prevents multi-target crowding without noise injection)
function applyRareFacetCoverageRescue(rankedPool, { uniqQueries, coverage, limit, rescueMinScore }) {
  if (rankedPool.length <= 2) return rankedPool;
  const topWindow = Math.min(5, Math.max(3, limit), rankedPool.length);
  if (rankedPool.length <= topWindow) return rankedPool;

  const sessionCoversSet = (it, idSet) => {
    if (idSet.has(it.sessionId)) return true;
    if (Array.isArray(it.foldedIds)) {
      for (const fid of it.foldedIds) if (idSet.has(fid)) return true;
    }
    return false;
  };

  const facets = [];
  if (uniqQueries.length >= 2) {
    for (const q of uniqQueries) {
      facets.push({
        name: `q:${q}`,
        matches: (it) => it.matchedQueries?.has(q),
      });
    }
  }

  if (coverage && coverage.size >= 2) {
    const terms = [...coverage.entries()]
      .filter(([, grp]) => grp.direct.size >= 1 && grp.direct.size <= 35)
      .sort((a, b) => b[0].length - a[0].length);

    const acceptedTerms = [];
    for (const [term, grp] of terms) {
      const tLow = term.toLowerCase();
      if (acceptedTerms.some((prev) => prev.includes(tLow))) continue;
      const poolHits = rankedPool.filter((it) => sessionCoversSet(it, grp.direct)).length;
      const maxScarceHits = Math.max(3, Math.floor(rankedPool.length * 0.45));
      if (poolHits >= 1 && poolHits <= maxScarceHits) {
        acceptedTerms.push(tLow);
        facets.push({
          name: `term:${term}`,
          matches: (it) => sessionCoversSet(it, grp.direct),
        });
      }
    }
  }

  if (facets.length < 2) return rankedPool;

  const out = [...rankedPool];
  for (const facet of facets) {
    const topSlice = out.slice(0, topWindow);
    if (topSlice.some((it) => facet.matches(it))) continue;

    const rescueIdx = out.findIndex(
      (it, idx) => idx >= topWindow && facet.matches(it) && (it.decisionScore ?? 0) >= rescueMinScore
    );
    if (rescueIdx === -1) continue;

    let targetSlot = -1;
    for (let slot = topWindow - 1; slot >= 1; slot--) {
      const candidateToDisplace = out[slot];
      const breaksSoleCoverage = facets.some((f) => {
        if (!f.matches(candidateToDisplace)) return false;
        return !out.slice(0, topWindow).some((other, idx) => idx !== slot && f.matches(other));
      });
      if (!breaksSoleCoverage) {
        targetSlot = slot;
        break;
      }
    }
    if (targetSlot !== -1) {
      const [rescued] = out.splice(rescueIdx, 1);
      rescued.rescuedFacet = facet.name;
      out.splice(targetSlot, 0, rescued);
    }
  }
  return out;
}

function pruneCache() {
  const now = Date.now();
  for (const [k, v] of rerankPageCache) {
    if (now - v.createdAt > CACHE_TTL_MS) rerankPageCache.delete(k);
  }
  while (rerankPageCache.size > CACHE_MAX_ENTRIES) {
    const oldestKey = rerankPageCache.keys().next().value;
    if (oldestKey === undefined) break;
    rerankPageCache.delete(oldestKey);
  }
}

export function clearDecisionRerankCache() {
  rerankPageCache.clear();
  cachedFileConfig = { cfgPath: '', mtimeMs: -1, data: {} };
  cachedGatewayAuth = { dbPath: '', mtimeMs: -1, keys: [], channelModels: new Set() };
}

export async function rerankSessionItems({
  db,
  items,
  uniqQueries,
  coverage,
  role = 'all',
  workspace = '',
  limit = 8,
  pageKey,
  reqNow,
  hasCursor = false,
  configOverrides = {},
}) {
  const cfg = resolveDecisionRerankConfig(configOverrides);
  if (!cfg.enabled) {
    return { applied: false, items, reason: cfg.reason };
  }
  if (!Array.isArray(items) || items.length < 2) {
    return { applied: false, items, reason: 'too_few_candidates' };
  }

  pruneCache();
  const cacheKey = JSON.stringify([pageKey, reqNow, cfg.model, cfg.poolSize]);
  const cached = rerankPageCache.get(cacheKey);
  if (cached) {
    if (!cached.applied) {
      return { applied: false, fromCache: true, items, reason: cached.reason || 'first_page_fallback' };
    }
    const byId = new Map(items.map((it) => [it.sessionId, it]));
    const restoredTop = [];
    const seen = new Set();
    for (const entry of cached.topEntries) {
      const orig = byId.get(entry.sessionId);
      if (orig) {
        seen.add(entry.sessionId);
        restoredTop.push({
          ...orig,
          ftsScore: orig.ftsScore ?? orig.score,
          decisionScore: entry.decisionScore,
        });
      }
    }
    const tail = items.filter((it) => !seen.has(it.sessionId));
    return {
      applied: true,
      fromCache: true,
      model: cached.model,
      poolCount: restoredTop.length,
      gateScore: cached.gateScore,
      topDecisionScore: cached.topDecisionScore,
      elapsedMs: 0,
      items: [...restoredTop, ...tail],
    };
  }
  if (hasCursor && reqNow >= PROCESS_BOOT_MS) {
    return { applied: false, fromCache: true, items, reason: 'cursor_preserves_fts5_fallback' };
  }

  const poolItems = items.slice(0, cfg.poolSize);
  const tailItems = items.slice(cfg.poolSize);
  const poolData = collectCandidatePoolData(db, poolItems);
  const weightedTerms = computePoolQueryTermIdfs(poolData, uniqQueries);

  const querySig = sha256Hex(JSON.stringify({ uniqQueries, role, workspace }));
  const permuted = poolData
    .map((doc) => ({
      doc,
      orderHash: sha256Hex(`agy-chat-history-rerank:${querySig}:${doc.sessionId}`),
    }))
    .sort((a, b) => a.orderHash.localeCompare(b.orderHash))
    .map((entry, idx) => ({
      cid: 'c' + String(idx + 1).padStart(2, '0'),
      doc: entry.doc,
      card: buildEvidenceCard(entry.doc, weightedTerms, role, cfg.cardMaxChars),
    }));

  const searchDescLines = [
    uniqQueries.length === 1
      ? uniqQueries[0]
      : uniqQueries.map((q, idx) => `${idx + 1}. ${q}`).join('\n'),
  ];
  if (workspace) searchDescLines.push(`(Workspace/title filter: ${workspace})`);
  if (role && role !== 'all') searchDescLines.push(`(Speaker filter: ${role})`);

  const state = [
    'Candidate earlier separate conversations (neutral IDs):',
    ...permuted.map((p) => `--- [${p.cid}] ---\n${p.card}`),
    '',
    `Search Request:\n${searchDescLines.join('\n')}`,
  ].join('\n');

  const questions = {
    inject_retrieved_history: {
      type: 'noul',
      instructions: POST_SEARCH_GATE_INSTRUCTIONS,
    },
  };
  for (const p of permuted) {
    questions[p.cid] = {
      type: 'noul',
      instructions: `Does earlier conversation ${p.cid} contain specific historical context, prior work, or evidence relevant to the Search Request?`,
    };
  }

  const t0 = performance.now();
  try {
    const fetchFn = configOverrides.fetchImpl || globalThis.fetch;
    const res = await fetchFn(cfg.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        state,
        questions,
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    const elapsedMs = Math.round(performance.now() - t0);
    if (!res.ok) {
      return { applied: false, items, reason: `http_${res.status}`, elapsedMs };
    }
    const payload = await res.json();
    const answers = payload?.answers;
    if (!answers || typeof answers !== 'object') {
      return { applied: false, items, reason: 'malformed_answers', elapsedMs };
    }

    const gateScore = extractNoulScore(answers.inject_retrieved_history);
    const scoredPool = [];
    for (const p of permuted) {
      const sc = extractNoulScore(answers[p.cid]);
      if (sc === null) {
        return { applied: false, items, reason: `missing_score_${p.cid}`, elapsedMs };
      }
      const orig = p.doc.item;
      scoredPool.push({
        ...orig,
        ftsScore: orig.score,
        decisionScore: Number(sc.toFixed(6)),
      });
    }

    scoredPool.sort(
      (a, b) =>
        b.decisionScore - a.decisionScore ||
        b.ftsScore - a.ftsScore ||
        b.lastModifiedMs - a.lastModifiedMs ||
        a.sessionId.localeCompare(b.sessionId)
    );

    const rescuedPool = applyRareFacetCoverageRescue(scoredPool, {
      uniqQueries,
      coverage,
      limit,
      rescueMinScore: cfg.rescueMinScore,
    });

    const topDecisionScore = rescuedPool.reduce((mx, x) => Math.max(mx, x.decisionScore ?? 0), 0);
    const normalizedGate = gateScore !== null ? Number(gateScore.toFixed(6)) : topDecisionScore;

    rerankPageCache.set(cacheKey, {
      applied: true,
      createdAt: Date.now(),
      model: payload?.model || cfg.model,
      gateScore: normalizedGate,
      topDecisionScore,
      topEntries: rescuedPool.map((x) => ({
        sessionId: x.sessionId,
        decisionScore: x.decisionScore,
      })),
    });

    return {
      applied: true,
      fromCache: false,
      model: payload?.model || cfg.model,
      poolCount: rescuedPool.length,
      gateScore: normalizedGate,
      topDecisionScore,
      elapsedMs,
      items: [...rescuedPool, ...tailItems],
    };
  } catch (err) {
    const elapsedMs = Math.round(performance.now() - t0);
    const reason = err?.name === 'TimeoutError' ? `timeout_${cfg.timeoutMs}ms` : 'network_unreachable';
    return { applied: false, items, reason, elapsedMs };
  }
}
