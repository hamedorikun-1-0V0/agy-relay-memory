// Detached Relay Worker — Spawns a Clean Cascade Window & Seeds Zero-Summary Handoff
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { blockedDrafts, draftDirectory } from './drafts.mjs';
import { verifyDelivery, exclusive } from './progress.mjs';
import {
  AGY_ROOT,
  STATE_ROOT,
  resolveCdpPortFile,
  acquireInflightLock,
  loadConfig,
  loadSessionMeta,
  saveSessionMeta,
  resolveLineageChain,
  prepareRelayDocuments,
  writeAutoSnapshot,
  callLsRpc as hostRpc,
  evaluateRelayBudgetGuard,
  detectBlockingLiveActivities,
  parseWindowRows,
  writeJsonAtomic,
} from './core.mjs';

const LOG_FILE = path.join(STATE_ROOT, 'relay-worker.log');

function log(msg, extra = null) {
  const line = `[${new Date().toISOString()}] ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}\n`;
  try {
    fs.mkdirSync(STATE_ROOT, { recursive: true });
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isChangingLogError(err) {
  return err?.code === 'CHANGING_LOG' || /日志正在更新/.test(String(err?.message || err));
}

function isRecoverableProgressAbort(err) {
  const msg = String(err?.message || err);
  return /登记后出现新的发言、工具结果或历史改写|写入时轨迹有更新|源窗口已因新消息恢复运行|尚未完成的后台任务|活跃 Swarm|换窗登记或并行操作尚未确认/.test(msg);
}

function isConnectRefusedOrReset(err) {
  const s = `${err?.code || ''} ${err?.cause?.code || ''} ${err?.message || err}`;
  return /ECONNREFUSED|ECONNRESET|UND_ERR_CONNECT_TIMEOUT|fetch failed/i.test(s) && !/TimeoutError|AbortError|timed out/i.test(s);
}

async function retryShort(label, fn, shouldRetry, delays = [350, 900]) {
  let lastErr;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= delays.length || !shouldRetry(err)) throw err;
      const waitMs = delays[attempt];
      log(`RETRY ${label}`, { attempt: attempt + 1, waitMs, error: String(err?.message || err).slice(0, 160) });
      await sleep(waitMs);
    }
  }
  throw lastErr;
}

function probeMaxRendererWorkingSetMb() {
  if (process.platform !== 'win32') return 0;
  try {
    const csv = execFileSync(
      'tasklist.exe',
      ['/FI', 'IMAGENAME eq Antigravity.exe', '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 1200 }
    );
    let maxKb = 0;
    for (const line of String(csv || '').trim().split(/\r?\n/)) {
      const m = line.match(/"([^"]+)"\s*$/);
      if (m) {
        const kb = Number(m[1].replace(/[^0-9]/g, '')) || 0;
        if (kb > maxKb) maxKb = kb;
      }
    }
    return Number((maxKb / 1024).toFixed(1));
  } catch {
    return 0;
  }
}

// Switch any Electron renderer window currently viewing `/c/<sourceConvId>` onto `/c/<newCascadeId>` via SPA router (zero white-screen reload),
// or fall back to `location.replace` hard navigation when long-running SPA Blink/Wasm memory exceeds threshold (default 1400 MB) to recycle the renderer process.
async function focusNewWindowViaCdp(sourceConvId, newCascadeId, projectId = '', config = {}) {
  const cdpPortFile = resolveCdpPortFile();
  if (!fs.existsSync(cdpPortFile)) return { switched: 0, reason: 'no_devtools_port_file' };
  const port = Number(fs.readFileSync(cdpPortFile, 'utf8').split(/\r?\n/)[0]);
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) return { switched: 0, reason: 'invalid_port' };

  const targets = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(1500),
  }).then((r) => (r.ok ? r.json() : []));

  const thresholdMb = Number(config?.rendererHardReloadThresholdMb ?? 1400);
  const maxRendererMb = thresholdMb > 0 ? probeMaxRendererWorkingSetMb() : 0;
  const forceHardReload = thresholdMb > 0 && maxRendererMb >= thresholdMb;

  let switched = 0;
  let navMode = forceHardReload ? 'hard_replace_gc' : 'spa_pushstate';
  for (const t of targets) {
    if (t.type !== 'page' || !t.webSocketDebuggerUrl) continue;
    const urlStr = String(t.url || '');
    if (!urlStr.toLowerCase().includes(`/c/${sourceConvId.toLowerCase()}`)) continue;

    const u = new URL(urlStr);
    u.pathname = `/c/${newCascadeId}`;
    u.searchParams.delete('project');
    const nextRelative = u.pathname + u.search + u.hash;
    const nextHref = u.toString();

    await new Promise((resolve) => {
      const ws = new WebSocket(t.webSocketDebuggerUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        resolve();
      }, 2200);

      ws.addEventListener('open', () => {
        const expr = forceHardReload
          ? `(() => { location.replace(${JSON.stringify(nextHref)}); return 'hard_replace_gc'; })()`
          : `(() => {
          try {
            history.pushState(null, '', ${JSON.stringify(nextRelative)});
            return 'spa_pushstate';
          } catch {
            location.assign(${JSON.stringify(nextHref)});
            return 'fallback_assign';
          }
        })()`;
        ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
      });

      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id === 1) {
            navMode = msg?.result?.result?.value || navMode;
            switched++;
            clearTimeout(timer);
            try { ws.close(); } catch {}
            resolve();
          }
        } catch {}
      });

      ws.addEventListener('error', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  return { switched, navMode, maxRendererMb, thresholdMb };
}

function readSourceWindowAnnotationInfo(convId) {
  let title = '';
  let pinned = false;
  let starred = false;
  try {
    const annPath = path.join(AGY_ROOT, 'annotations', `${convId}.pbtxt`);
    if (fs.existsSync(annPath)) {
      const raw = fs.readFileSync(annPath, 'utf8');
      const tm = raw.match(/\btitle:\s*"((?:[^"\\]|\\.)*)"/);
      if (tm) title = tm[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
      pinned = /\bpinned:\s*true\b/.test(raw);
      starred = /\bstarred:\s*true\b/.test(raw);
    }
  } catch {}
  return { title, pinned, starred };
}

// The narrowest handoff preset can still overflow if task notes or live snippets are large.
// Split only as a last resort, on line boundaries when possible. Joining pages is lossless.
export function handoffPages(text, config) {
  const maxBytes = Number(config.handoffMaxBytes) || 40000;
  const maxLines = Number(config.handoffMaxLines) || 720;
  if (maxBytes < 4 || maxLines < 2) throw new Error('交接分页预算不足');
  const pages = [];
  let page = '', bytes = 0, lines = 1;
  function push(chunk) {
    const size = Buffer.byteLength(chunk);
    const extra = chunk.endsWith('\n') ? 1 : 0;
    if (page && (bytes + size > maxBytes || lines + extra > maxLines)) {
      pages.push(page);
      page = ''; bytes = 0; lines = 1;
    }
    page += chunk;
    bytes += size;
    lines += extra;
  }
  for (const line of text.split(/(?<=\n)/u)) {
    if (Buffer.byteLength(line) <= maxBytes) push(line);
    else for (const cp of line) push(cp);
  }
  if (page) pages.push(page);
  return pages;
}

// Build both files first. Only publish a seed after every referenced page exists.
export function saveRelayDocuments(sourceConvId,nextWindow,documents,config) {
  if(!/^[a-f0-9-]{36}$/i.test(sourceConvId)||!Number.isSafeInteger(nextWindow)||nextWindow<1)throw Error('交接来源或窗口号无效');
  const dir=path.join(STATE_ROOT,'sessions',sourceConvId);
  fs.mkdirSync(dir,{recursive:true});
  const make=(kind,text)=>handoffPages(text,config).map((body,i)=>({
    path:path.join(dir,'handoff-to-w'+nextWindow+kind+(i?'.part-'+(i+1):'')+'.md'),body
  }));
  const draftIndex=draftDirectory(dir,blockedDrafts(sourceConvId));
  const transcript=make('',documents.handoffText+(draftIndex?'\n\n'+draftIndex:''));
  const users=documents.usersText==null?[]:make('.users',documents.usersText);
  const notes=make('.notes',documents.notesText);
  if(!transcript.length||!notes.length||(documents.usersText!=null&&!users.length))
    throw Error('交接材料为空，未发送');
  const pages=[...transcript,...users,...notes];
  const handoffArchivePath=transcript[0].path;
  const userPaths=users.map(n=>n.path);
  const notesPaths=notes.map(n=>n.path);
  const backups=[];
  let seedPromptText;
  try {
    for(const p of pages.toReversed()){
      const suffix=crypto.randomUUID(),temp=p.path+'.tmp-'+suffix,backup=p.path+'.before-'+suffix;
      const fd=fs.openSync(temp,'wx',0o600);
      try{
        try { fs.writeFileSync(fd,p.body,'utf8'); } finally { fs.closeSync(fd); }
        const existed=fs.existsSync(p.path);
        if(existed){
          fs.copyFileSync(p.path,backup,fs.constants.COPYFILE_EXCL);
          backups.push({target:p.path,backup});
        }
        fs.renameSync(temp,p.path);
        // Register only pages created by this write. Never delete a page
        // merely because it was listed in the new handoff.
        if(!existed)backups.push({target:p.path,backup:null});
      }finally{if(fs.existsSync(temp))fs.unlinkSync(temp)}
    }
    seedPromptText=documents.seed({
      handoffPath:handoffArchivePath,continuationPaths:transcript.slice(1).map(n=>n.path),userPaths,notesPaths,
    });
    if(!seedPromptText?.trim())throw Error('交接引导为空，未发送');
  } catch (err) {
    const failures=[];
    for(const b of backups.toReversed()){
      try{
        if(b.backup)fs.renameSync(b.backup,b.target);
        else if(fs.existsSync(b.target))fs.unlinkSync(b.target);
      }catch(failure){failures.push(failure)}
    }
    if(failures.length)throw new AggregateError([err,...failures],
      '交接写入失败，部分页面未能回滚。'+failures.map(x=>x.message).join('，'));
    throw err;
  }
  for(const b of backups) {
    if(b.backup)try { fs.unlinkSync(b.backup); } catch {}
  }
  return {handoffArchivePath,userPaths,notesPaths,seedPromptText,pages};
}

function receivedSeed(id, source) {
  return parseWindowRows(id, 1).some(r => r.isHandoffSeed && r.text.includes(source) && r.text.includes(id));
}

export async function runRelay(source, trigger = 'model', { callLsRpc = hostRpc, getQuota, focus = focusNewWindowViaCdp, stateRef } = {}) {
  const sourceConvId = String(source || '').trim().toLowerCase();
  const manual = trigger === 'manual-hud';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(sourceConvId)) {
    throw new Error('无效的源会话 ID');
  }

  const lock = acquireInflightLock(sourceConvId);
  if (!lock.acquired) {
    log('SKIP: relay already in flight for sourceConvId', { sourceConvId });
    return;
  }

  try {
    const config = loadConfig();
    const srcMeta = loadSessionMeta(sourceConvId);
    if (srcMeta.relayedToId) return srcMeta.relayedToId;
    if (srcMeta.isSubagent) throw new Error('子代理不能换窗');
    const chain = resolveLineageChain(sourceConvId);
    const curWindow = chain[chain.length - 1]?.window || chain.length || 1;
    const nextWindow = curWindow + 1;

    log('START relay worker', { sourceConvId, trigger, currentWindow: curWindow, nextWindow });
    const confirmDelivery = (id) => {
      saveSessionMeta(sourceConvId, { relayedToId: id, relayedAt: Date.now(), pendingRelayId: null, relayFailure: null });
      try {
        writeJsonAtomic(path.join(STATE_ROOT, 'latest-relay.json'), {
          fromId: sourceConvId, toId: id, window: nextWindow, trigger, at: Date.now(),
        });
      } catch (err) { log('WARN latest-relay index', { error: String(err) }); }
    };
    // An RPC timeout is ambiguous. Never create another target or send a second seed blindly.
    const pending = srcMeta.pendingRelayId;
    if (pending) {
      if (receivedSeed(pending, sourceConvId)) {
        confirmDelivery(pending);
        log('RECOVERED delivered seed', { sourceConvId, newCascadeId: pending });
        return pending;
      }
      const check = await callLsRpc('GetCascadeTrajectory', { cascadeId: pending }, 5000);
      if (!manual || !Array.isArray(check?.trajectory?.steps) || check.trajectory.steps.length ||
          check.status === 'CASCADE_RUN_STATUS_RUNNING' || loadSessionMeta(pending).parentId !== sourceConvId) {
        throw new Error(`上次交接待核实，请查看目标窗 ${pending}，未重复发送`);
      }
    }

    verifyDelivery(sourceConvId,trigger,stateRef);
    // Wait until PostInvocation consumes relay-armed-<id>.json AND source trajectory flushes executorMetadatas
    const armedPath = path.join(STATE_ROOT, `relay-armed-${sourceConvId}.json`);
    const armDeadline = Date.now() + 3500;
    while (fs.existsSync(armedPath) && Date.now() < armDeadline) {
      await sleep(120);
    }

    let trajObj = null;
    const flushDeadline = Date.now() + 4500;
    while (Date.now() < flushDeadline) {
      trajObj = await callLsRpc('GetCascadeTrajectory', { cascadeId: sourceConvId }, 6000).catch(() => null);
      if ((trajObj?.trajectory?.executorMetadatas || []).length > 0) break;
      await sleep(250);
    }
    if (!trajObj) {
      trajObj = await callLsRpc('GetCascadeTrajectory', { cascadeId: sourceConvId }, 8000);
    }

    if (manual && trajObj.status === 'CASCADE_RUN_STATUS_RUNNING') throw new Error('当前对话仍在生成，请稍后再试');
    const live = detectBlockingLiveActivities(sourceConvId);
    if (live.blocked) throw new Error(live.reason);

    const refreshedMeta = loadSessionMeta(sourceConvId);
    const trajMeta = trajObj?.trajectory?.metadata || {};
    const workspaceUris =
      trajMeta.workspaceUris?.length > 0
        ? trajMeta.workspaceUris
        : (trajMeta.workspaces || []).map((w) => w.workspaceFolderAbsoluteUri).filter(Boolean);
    const execMeta = (trajObj?.trajectory?.executorMetadatas || []).at(-1) || {};

    let resolvedPlanModel =
      execMeta.requestOverrideConfig?.plannerConfig?.planModel ||
      execMeta.cascadeConfig?.plannerConfig?.planModel ||
      '';
    const rawModelHint =
      resolvedPlanModel ||
      execMeta.cascadeConfig?.plannerConfig?.modelName ||
      refreshedMeta.lastModelName ||
      '';

    if (!resolvedPlanModel && rawModelHint) {
      try {
        const modelData = await callLsRpc('GetCascadeModelConfigData', {}, 4500);
        const configs = modelData.clientModelConfigs || [];
        const matched = configs.find(
          (m) =>
            m.modelId === rawModelHint ||
            m.modelOrAlias?.model === rawModelHint ||
            (m.label || '').toLowerCase() === rawModelHint.toLowerCase()
        );
        resolvedPlanModel = matched?.modelOrAlias?.model || matched?.modelId || '';
      } catch (err) {
        log('WARN model lookup error', { error: String(err) });
      }
    }

    if (!resolvedPlanModel) {
      throw new Error('无法确认原窗口模型，已停止换窗');
    }

    const baseOverride = execMeta.requestOverrideConfig || {};
    const cascadeConfig = {
      ...baseOverride,
      plannerConfig: {
        useAiCredits: false,
        supportsLatexRendering: true,
        ...(baseOverride.plannerConfig || {}),
        planModel: resolvedPlanModel,
        // toolConfig (incl. command auto-execution policy) is inherited from the source window as-is via the spread above;
        // no EAGER default is injected, so a relay never loosens command approval.
      },
      executorConfig: {
        useCoreDirect: true,
        ...(baseOverride.executorConfig || {}),
      },
    };
    const activeModelName = resolvedPlanModel;
    const srcAgentName = trajMeta?.agentScript?.name || '';

    const budget = await evaluateRelayBudgetGuard(sourceConvId, config, activeModelName, { manual, getQuota });
    if (!budget.ok) throw new Error(budget.reason);
    const nextConsecutive = budget.nextConsecutive;
    const requestedId = pending || crypto.randomUUID();
    verifyDelivery(sourceConvId,trigger,stateRef);
    writeAutoSnapshot(sourceConvId);

    let agentScriptItem = trajMeta.agentScript || null;
    if (srcAgentName) {
      try {
        const scriptsObj = await callLsRpc('GetAgentScripts', { workspaceUris }, 5000);
        const found =
          (scriptsObj.agentCustomizations || []).find((c) => c.agent?.name === srcAgentName)?.agent ||
          (scriptsObj.agentScripts || []).find((a) => a?.name === srcAgentName);
        if (found) agentScriptItem = found;
      } catch (err) {
        log('WARN GetAgentScripts fallback to trajectory agentScript', { error: String(err) });
      }
    }

    const srcProjectId = String(trajMeta?.projectId || '').trim();
    const startPayload = {
      cascadeId: requestedId,
      source: 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT',
      ...(srcProjectId
        ? { projectEnvConfig: { projectId: srcProjectId, defaultProjectEnvironment: {} } }
        : { workspaceUris }),
      ...(agentScriptItem ? { agentScriptItem } : {}),
    };
    exclusive(sourceConvId, () => {
      const cur = loadSessionMeta(sourceConvId);
      if (cur.relayedToId) throw new Error(`源窗口已经完成换窗。目标 ${cur.relayedToId}`);
      const wasUnlockedAfterLock =
        !manual &&
        Number(cur.postRelayLockedAt || 0) > 0 &&
        (Number(cur.postRelayUnlockedAt || 0) >= Number(cur.postRelayLockedAt || 0) || (cur.nudgeCountInWindow || 0) < 99);
      if (wasUnlockedAfterLock) {
        throw new Error('源窗口已因新消息恢复运行，取消本次后台换窗。');
      }
      verifyDelivery(sourceConvId, trigger, stateRef);
    });
    const startRes = pending
      ? { cascadeId: pending }
      : await retryShort('StartCascade', () => callLsRpc('StartCascade', startPayload, 10000), isConnectRefusedOrReset);
    const newCascadeId = String(startRes?.cascadeId || requestedId).toLowerCase();
    log('StartCascade succeeded', { newCascadeId, srcAgentName, srcProjectId });

    const { documents, handoffArchivePath, userPaths, notesPaths, seedPromptText, pages } = await retryShort(
      'prepareAndSaveRelayDocuments',
      () => {
        const docs = prepareRelayDocuments(sourceConvId, { isMidTurn: !manual, config, nextConvId: newCascadeId });
        const saved = saveRelayDocuments(sourceConvId, nextWindow, docs, config);
        return { documents: docs, ...saved };
      },
      isChangingLogError
    );

    // Atomically claim delivery right before SendUserCascadeMessage under the same SQLite lock
    // used by PreInvocation unlock, guaranteeing zero double-window race and zero deadlocked 99-lock.
    exclusive(sourceConvId, () => {
      const cur = loadSessionMeta(sourceConvId);
      if (cur.relayedToId) throw new Error(`源窗口已经完成换窗。目标 ${cur.relayedToId}`);
      const wasUnlockedAfterLock =
        !manual &&
        Number(cur.postRelayLockedAt || 0) > 0 &&
        (Number(cur.postRelayUnlockedAt || 0) >= Number(cur.postRelayLockedAt || 0) || (cur.nudgeCountInWindow || 0) < 99);
      if (wasUnlockedAfterLock) {
        throw new Error('源窗口已因新消息恢复运行，取消本次后台换窗。');
      }
      verifyDelivery(sourceConvId, trigger, stateRef);
      saveSessionMeta(sourceConvId, { pendingRelayId: newCascadeId });
      saveSessionMeta(newCascadeId, {
        window: nextWindow,
        parentId: sourceConvId,
        isSubagent: false,
        consecutiveAutoRelays: nextConsecutive,
        lastHumanStepSeen: -1,
        seedTokensBaseline: 0,
        nudgedAtStep: null,
        nudgeCountInWindow: 0,
      });
    });
    try {
      await callLsRpc('SendUserCascadeMessage', {
        cascadeId: newCascadeId, items: [{ text: seedPromptText }], cascadeConfig,
      }, 12000);
    } catch (err) {
      if (!receivedSeed(newCascadeId, sourceConvId)) throw err;
      log('RECOVERED seed after RPC error', { newCascadeId });
    }
    confirmDelivery(newCascadeId);
    log('SendUserCascadeMessage succeeded — autonomous continuation live!', {
      newCascadeId,
      seedChars: seedPromptText.length,
      handoffChars: documents.handoffText.length,
      usersChars: documents.usersText.length,
      userPaths,
      notesChars: documents.notesText.length,
      notesPaths,
      handoffPages: pages.length,
      handoffArchivePath,
    });

    // Inherit clean window title with [W<N>] suffix & transfer pin/star from sealed parent window if pinned
    try {
      const srcAnn = readSourceWindowAnnotationInfo(sourceConvId);
      const baseTitle = (srcAnn.title || String(trajObj?.trajectory?.title || '').trim())
        .replace(/\s*\[W\d+\]\s*$/i, '')
        .trim();
      const newAnn = {};
      if (baseTitle) newAnn.title = `${baseTitle} [W${nextWindow}]`.slice(0, 120);
      if (srcAnn.pinned || srcAnn.starred) {
        newAnn.pinned = true;
        newAnn.starred = true;
      }
      if (Object.keys(newAnn).length > 0) {
        await callLsRpc(
          'UpdateConversationAnnotations',
          { cascadeId: newCascadeId, annotations: newAnn, mergeAnnotations: true },
          4000
        );
      }
      if (srcAnn.pinned || srcAnn.starred) {
        await callLsRpc(
          'UpdateConversationAnnotations',
          { cascadeId: sourceConvId, annotations: { pinned: false, starred: false }, mergeAnnotations: true },
          4000
        );
      }
    } catch (err) {
      log('WARN inherit annotations error', { error: String(err) });
    }

    // Navigate foreground UI after SendUserCascadeMessage so sidebar entry & title exist for smooth SPA click
    if (config.autoFocusNewWindow !== false) {
      try {
        const navRes = await focus(sourceConvId, newCascadeId, trajMeta?.projectId || '', config);
        log('focusNewWindowViaCdp completed', { newCascadeId, ...navRes });
      } catch (err) {
        log('WARN focusNewWindowViaCdp error', { error: String(err) });
      }
    } else {
      log('SKIP focusNewWindowViaCdp (autoFocusNewWindow=false)', { newCascadeId });
    }
    return newCascadeId;
  } catch (err) {
    const recoverable = isRecoverableProgressAbort(err);
    exclusive(sourceConvId, () => {
      const meta = loadSessionMeta(sourceConvId);
      if (!meta.relayedToId) {
        const baseMsg = String(err?.message || err).split(/\r?\n/)[0].slice(0, 170);
        const hint = !manual && !recoverable ? '（可查看 .state/relay-worker.log 排查，或稍后重新触发换窗）' : '';
        const message = `${baseMsg}${hint}`.slice(0, 200);
        const curNudge = meta.nudgeCountInWindow || 0;
        const nextNudge = recoverable ? (curNudge >= 90 ? 1 : curNudge) : 90;
        saveSessionMeta(sourceConvId, {
          nudgeCountInWindow: nextNudge,
          relayFailure: { at: Date.now(), message, pending: meta.pendingRelayId || null },
        });
      }
    });
    log('FAILED relay worker', { sourceConvId, trigger, error: err?.stack || String(err) });
    throw err;
  } finally {
    lock.release();
  }
}

if (import.meta.main) {
  runRelay(process.argv[2], process.argv[3] || 'model',{stateRef:process.argv[4]}).catch(() => { process.exitCode = 1; });
}
