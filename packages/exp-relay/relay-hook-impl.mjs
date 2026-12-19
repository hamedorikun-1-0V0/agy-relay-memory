// Experimental Context Auto-Relay Lifecycle Hook — logic (PreInvocation / PreToolUse / PostInvocation)
// Loaded by the thin shell relay-hook.mjs, which fails open (allow / {}) on any load error, exception or timeout.
// Runs on every step inside unattended multi-step loops; auto-exempts subagents & sessions without exp_relay MCP, defers during live tasks/Swarms.
// PreToolUse takes a zero-SQLite fast path on normal turns, loading core/progress modules lazily only when needed.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  STATE_ROOT,
  SESSIONS_DIR,
  resolveCdpPortFile,
  readJsonSafe as readJsonFast,
} from './lib/paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(__dirname, 'relay-worker.mjs');
const DIAG_LOG = path.join(STATE_ROOT, 'relay-hook.diag.jsonl');
const MCP_RECHECK_MS = 5 * 60 * 1000;
const BG_LAUNCH_RE = /^(?:(?:Created|Completed) At:[^\r\n]*\r?\n)*Tool is running as a background task with task id:/i;

let _coreMod = null;
let _progressMod = null;
async function getCore() {
  return (_coreMod ??= await import('./core.mjs'));
}
async function getProgress() {
  return (_progressMod ??= await import('./progress.mjs'));
}

function readMetaFast(convId) {
  return readJsonFast(path.join(SESSIONS_DIR, convId, 'meta.json'), null);
}

function writeDiag(event, data = {}) {
  try {
    fs.mkdirSync(STATE_ROOT, { recursive: true });
    fs.appendFileSync(DIAG_LOG, JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + '\n', 'utf8');
  } catch {}
}

function passThrough(hookEvent) {
  return hookEvent === 'PreToolUse' ? { decision: 'allow' } : {};
}

function buildRefHints(hintRows) {
  const completedLaunches = new Set();
  for (const r of hintRows) {
    if (r.role === 'tool' && r.tool === 'task_result' && Number.isInteger(r.launchStep)) {
      completedLaunches.add(r.launchStep);
    }
  }
  return hintRows
    .filter((r) => {
      if (r.role === 'user' && r.isHuman) return true;
      if (r.role !== 'tool' || r.isError || r.isSelfReferential) return false;
      // Exclude bare background-task launch rows (use their terminal task_result step as completion evidence instead).
      if (r.tool !== 'task_result' && (completedLaunches.has(r.step) || BG_LAUNCH_RE.test(r.text || ''))) {
        return false;
      }
      return true;
    })
    .slice(-6)
    .map((r) => `#${r.step}(${r.role === 'user' ? 'user' : r.tool}${r.brief ? ':' + r.brief.slice(0, 28) : ''})`)
    .join('、');
}

function formatK(tokens) {
  const n = Number(tokens) || 0;
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function buildThresholdNudgeText(convId, hintRows, hasExistingState, isHardGuard = false, usage = null, failHint = '', opts = {}) {
  const refHints = buildRefHints(hintRows);
  const softLabel = formatK(opts.thresholdTokens ?? 400000);
  const hardLabel = formatK(opts.hardThresholdTokens ?? 435000);
  const canAutoFocus = opts.autoFocusAvailable !== false;

  const reasonLine = isHardGuard
    ? `当前上下文窗口（conversation_id: "${convId}"）已逼近原生强制压缩线（>=${hardLabel}），为避免摘要失忆，需先无损切换至新窗口再继续回答或处理。`
    : `当前上下文窗口（conversation_id: "${convId}"）已到达自动换窗线（>=${softLabel}）。`;

  const navHint = canAutoFocus
    ? '界面会自动跳转'
    : '新窗口将在后台自动启动并出现在左侧会话列表';

  return [
    '<context_relay_notice>',
    usage?.pending ? `当前窗口（conversation_id: "${convId}"）上次实测 ${usage.projected - usage.pending} tokens，含新增资料估计 ${usage.projected}，请提前交接。` : reasonLine,
    '进度正文 text 原样保存，长文可分段读。anchors 可省略，锚点问题不阻止登记。',
    `用户可能正在屏幕前看着：请在发起换窗工具调用的同一轮可见正文中，用一句简短自然的话跟用户打声招呼（告知上下文将满、正切去新窗口继续处理或回答刚才的问题，${navHint}），切勿一声不吭黑盒切走；但也无需停下等待用户确认是否换窗，打招呼的同时单独发起一次换窗请求即可。`,
    refHints ? `本窗口最近客观步骤编号参考（供 evidence 直接引用，后台命令已过滤纯启动步并保留终态 task_result 步号）：${refHints}` : '',
    '原始记录和前任笔记将分开交接。决定附用户原话 ref 或 #W1:24。存疑可用 history read 加 context=users。候选和下一步只写本次仍适用的内容，注明版本、条件或未决点。',
    '单独调用 exp_relay/new_context，传 {conversation_id:"'+convId+'",state:{task_id,title,status,text,next_step}}。只填一次会话 ID。进行中填 next_step，完成时给出当前窗真实成功的 evidence 步号。不要和写文件、state_append 或其他工具并发。',
    failHint||(hasExistingState?'若刚才已成功登记且进度未变，可改用 {conversation_id:"'+convId+'",state_ref:"刚保存的完整回执"}。无需重复登记。':''),
    '</context_relay_notice>',
  ]
    .filter(Boolean)
    .join('\n');
}

function spawnHardFallbackRelay(convId) {
  const child = spawn(process.execPath, ['--no-warnings', WORKER_PATH, convId, 'hard-fallback'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

// Returns the hook output object; the shell serializes it. Any throw here is turned into allow / {} by the shell.
export async function run(input = {},{fallback=spawnHardFallbackRelay}={}) {
  const hookEvent = String(input.hookEventName || '');
  const convId = String(input.conversationId || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(convId)) {
    return passThrough(hookEvent);
  }

  // Fast path for PreToolUse: avoid loading core.mjs / history/* / node:sqlite on 99% of routine tool calls.
  if (hookEvent === 'PreToolUse') {
    const toolName = String(input.toolCall?.name || '');
    const toolArgs = input.toolCall?.args || {};
    const fastMeta = readMetaFast(convId);

    const eligCached =
      fastMeta &&
      (fastMeta.isSubagent === true ||
        (typeof fastMeta.isSubagent === 'boolean' &&
          typeof fastMeta.hasExpRelayMcp === 'boolean' &&
          (fastMeta.hasExpRelayMcp || Date.now() - (Number(fastMeta.mcpCheckedAt) || 0) < MCP_RECHECK_MS)));

    if (eligCached && (fastMeta.isSubagent || !fastMeta.hasExpRelayMcp)) {
      return { decision: 'allow' };
    }

    if (toolName === 'run_workflow' && typeof toolArgs?.Script === 'string') {
      const wfScript = toolArgs.Script;
      const cfgFast = readJsonFast(path.join(STATE_ROOT, 'config.json'), null);
      if (
        cfgFast?.enableWorkflowSelfGuard === true &&
        /\bagent\s*\(/.test(wfScript) &&
        (!/\btype_name\s*=/.test(wfScript) || /type_name\s*=\s*["']self["']/.test(wfScript))
      ) {
        if (!eligCached) {
          const core = await getCore();
          const elig = await core.detectSessionEligibility(convId);
          if (elig.isSubagent || !elig.hasExpRelayMcp) return { decision: 'allow' };
        }
        writeDiag('PreToolUse_WorkflowSelfGuard', { convId });
        return {
          decision: 'deny',
          reason:
            '当前自定义 Agent 启用了 excludeDefaultComponents: true，禁用了默认子代理别名 "self"。请在 run_workflow 脚本的所有 agent(...) 调用中显式传入 type_name="worker"（需读文件/搜代码/跑命令时）或 type_name="inline-worker"（纯内存文本结构化分析时），然后重新调用 run_workflow。',
        };
      }
    }

    const isRelayMcp = toolName === 'call_mcp_tool' && toolArgs?.ServerName === 'exp_relay';
    if (
      eligCached &&
      (fastMeta.relayedToId ||
        fastMeta.pendingRelayId ||
        isRelayMcp ||
        (fastMeta.nudgeCountInWindow || 0) < 2 ||
        (fastMeta.nudgeCountInWindow || 0) >= 90)
    ) {
      return { decision: 'allow' };
    }

    const core = await getCore();
    const elig = await core.detectSessionEligibility(convId);
    if (elig.isSubagent || !elig.hasExpRelayMcp) {
      return { decision: 'allow' };
    }
    const meta = core.loadSessionMeta(convId);
    if (!meta.relayedToId && !meta.pendingRelayId && !isRelayMcp && (meta.nudgeCountInWindow || 0) >= 2 && (meta.nudgeCountInWindow || 0) < 90) {
      const liveBlock = core.detectBlockingLiveActivities(convId);
      if (!liveBlock.blocked) {
        writeDiag('PreToolUse_DenyGate', { convId, toolName, nudgeCount: meta.nudgeCountInWindow });
        return {
          decision: 'deny',
          reason:
            `当前上下文窗口已超过自动换窗线，本次常规操作未执行。先等同批工具返回，再单独调用 exp_relay/new_context，传 {conversation_id:"${convId}",state:{task_id,title,status,text,next_step}}。已保存时可用本窗 state_ref 替代 state。被拦截的写入可凭原始入参复查，勿直接重放。`,
        };
      }
    }
    return { decision: 'allow' };
  }

  // Exempt subagents (worker, inline-worker, workflow/swarm children) and sessions that have not loaded the exp_relay MCP
  // (they cannot call state_append / new_context, so nudging or deny-gating them only deadlocks the session)
  const core = await getCore();
  const elig = await core.detectSessionEligibility(convId);
  if (elig.isSubagent || !elig.hasExpRelayMcp) {
    return passThrough(hookEvent);
  }

  const config = core.loadConfig();
  let meta = core.loadSessionMeta(convId);

  if (hookEvent === 'PreInvocation') {
    if (meta.window === 1 && !meta.parentId && !meta.forkedFromId && !meta.relayedToId &&
        Date.now() - Number(meta.forkCheckedAt || 0) > 60000) {
      meta = core.bindNewFork(convId);
      if (!meta.forkedFromId) meta = core.saveSessionMeta(convId, { forkCheckedAt: Date.now() });
    }
    core.recordActiveSession(convId, Array.isArray(input.workspacePaths) ? input.workspacePaths : []);
    if (typeof input.modelName === 'string' && input.modelName.trim() && input.modelName !== 'auto') {
      meta = core.saveSessionMeta(convId, { lastModelName: input.modelName.trim() });
    }

    const steps = core.loadCanonicalSteps(convId);
    const rows = core.parseWindowRows(convId, meta.window, { steps });
    const humanRows = rows.filter((r) => r.role === 'user' && r.isHuman);
    const latestHumanStep = humanRows.length > 0 ? humanRows[humanRows.length - 1].step : -1;
    if (latestHumanStep > (meta.lastHumanStepSeen ?? -1)) {
      meta = core.saveSessionMeta(convId, {
        lastHumanStepSeen: latestHumanStep,
        consecutiveAutoRelays: 0,
        nudgeCountInWindow: 0,
        nudgedAtStep: null,
        postRelayUnlockedAt: Date.now(),
      });
    } else if ((meta.nudgeCountInWindow || 0) >= 99) {
      const armedStillPending = fs.existsSync(path.join(STATE_ROOT, `relay-armed-${convId}.json`));
      let unlockedMeta = null;
      if (!meta.relayedToId && !meta.pendingRelayId && !armedStillPending) {
        const { hasPostSaveActivity, exclusive } = await getProgress();
        if (hasPostSaveActivity(convId)) {
          unlockedMeta = exclusive(convId, () => {
            const fresh = core.loadSessionMeta(convId);
            if (fresh.relayedToId || fresh.pendingRelayId) return null;
            return core.saveSessionMeta(convId, {
              nudgeCountInWindow: 0,
              nudgedAtStep: null,
              postRelayUnlockedAt: Date.now(),
            });
          });
        }
      }
      if (unlockedMeta) {
        meta = unlockedMeta;
        writeDiag('PreInvocation_UnlockPostArmActivity', { convId });
      } else {
        writeDiag('PreInvocation_TerminatePostRelay', { convId });
        return { terminationBehavior: 'terminate' };
      }
    }

    // A window that already relayed stays an ordinary conversation if the user comes back and talks in it:
    // never nudge it again, otherwise the same source spawns a second "next window".
    if (meta.relayedToId || meta.pendingRelayId) {
      return {};
    }

    const tok = core.readConversationTokens(convId);
    if (meta.window > 1 && (!meta.seedTokensBaseline || meta.seedTokensBaseline <= 0) && tok.totalTokens > 0) {
      meta = core.saveSessionMeta(convId, { seedTokensBaseline: tok.totalTokens });
    }

    const hardLimit = Number.isFinite(Number(config.hardThresholdTokens))
      ? Number(config.hardThresholdTokens)
      : config.thresholdTokens + 35000;
    const usage = core.projectWindowUsage(tok, steps);
    const atThreshold = usage.projected >= config.thresholdTokens;
    const atHardThreshold = usage.projected >= hardLimit;
    const deltaOk = meta.window === 1 || (tok.totalTokens - (meta.seedTokensBaseline || 0)) >= config.minDeltaTokensAfterSeed;
    const stepOk = tok.lastStepIndex >= config.cooldownSteps;
    // Between 400k and 435k, let short Q&A finish in-place unless >= minToolStepsAfterHuman tool steps ran;
    // once >= 435k (hardThresholdTokens), relay even on plain chat so pure-discussion threads never hit ~448k-512k native compaction.
    const toolStepsSinceHuman = latestHumanStep < 0
      ? null
      : rows.filter((r) => r.role === 'tool' && !r.isSelfReferential && r.step > latestHumanStep).length;
    const minToolSteps = Number.isFinite(Number(config.minToolStepsAfterHuman)) ? Number(config.minToolStepsAfterHuman) : 12;
    const humanTurnOk = atHardThreshold || toolStepsSinceHuman === null || toolStepsSinceHuman >= minToolSteps;
    const liveBlock = atThreshold && humanTurnOk ? core.detectBlockingLiveActivities(convId, steps) : { blocked: false };

    writeDiag('PreInvocation', {
      convId,
      window: meta.window,
      totalTokens: tok.totalTokens,
      pendingEstimate: usage.pending,
      projectedTokens: usage.projected,
      lastStepIndex: tok.lastStepIndex,
      threshold: config.thresholdTokens,
      hardThreshold: hardLimit,
      atThreshold,
      atHardThreshold,
      deltaOk,
      stepOk,
      toolStepsSinceHuman,
      humanTurnOk,
      liveBlocked: liveBlock.blocked,
      nudgeCount: meta.nudgeCountInWindow,
    });

    if (atThreshold && deltaOk && stepOk && humanTurnOk && !liveBlock.blocked && (meta.nudgeCountInWindow || 0) < 3) {
      if ((meta.nudgeCountInWindow || 0) === 0) {
        if (Date.now() < (meta.quotaRetryAfter || 0)) return {};
        const budget = await core.evaluateRelayBudgetGuard(convId, config, meta.lastModelName);
        if (!budget.ok) {
          core.saveSessionMeta(convId, budget.unknown ? {
            nudgeCountInWindow: 0, quotaRetryAfter: Date.now() + 30000,
            relayFailure: { at: Date.now(), message: budget.reason },
          } : { nudgeCountInWindow: 90, quotaRetryAfter: null });
          writeDiag('PreInvocation_SkipByBudgetGuard', {
            convId,
            quotaPct: budget.quotaPct,
            effectiveMinPct: budget.effectiveMinPct,
            nextConsecutive: budget.nextConsecutive,
          });
          return {};
        }
      }
      const nextCount = (meta.nudgeCountInWindow || 0) + 1;
      core.saveSessionMeta(convId, {
        nudgedAtStep: meta.nudgedAtStep ?? tok.lastStepIndex,
        nudgeCountInWindow: nextCount,
        idAnnounced: true,
      });
      const hasExistingState = core.readStateEntries(convId, false).length > 0;
      const hintRows = core.parseWindowRows(convId, meta.window, { steps, includeTaskResults: true });
      const { failureReason } = await getProgress();
      const autoFocusAvailable = config.autoFocusNewWindow !== false && fs.existsSync(resolveCdpPortFile());
      // Note: Do NOT attach metadata.user_markdown inside jsonhook systemMessage —
      // verified on 2.38.0 trajectory DBs (W2..W6 vs W7/W9) that jsonhook drops the entire response when metadata is present.
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: buildThresholdNudgeText(
                convId,
                hintRows,
                hasExistingState,
                atHardThreshold,
                usage,
                failureReason(convId),
                {
                  thresholdTokens: config.thresholdTokens,
                  hardThresholdTokens: hardLimit,
                  autoFocusAvailable,
                }
              ),
            },
          },
        ],
      };
    }

    // Announce the current conversation_id once per window so agents without custom workspace-context hooks
    // can reliably call exp_relay/* and chat_history(exclude_id) even before reaching the relay threshold.
    if (!meta.idAnnounced) {
      core.saveSessionMeta(convId, { idAnnounced: true });
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: `<relay_session conversation_id="${convId}" window="W${meta.window}" />`,
            },
          },
        ],
      };
    }

    return {};
  }

  if (hookEvent === 'PostInvocation') {
    const armedPath = path.join(STATE_ROOT, `relay-armed-${convId}.json`);
    const armed = core.readJsonSafe(armedPath, null);
    if (armed) {
      const { verifyDelivery } = await getProgress();
      try { verifyDelivery(convId, 'model', armed.stateRef); }
      catch (err) {
        // The worker also rechecks the saved version after waiting for this hook.
        try { fs.rmSync(armedPath, { force: true }); } catch {}
        core.saveSessionMeta(convId, { nudgeCountInWindow: 1, relayFailure: { at: Date.now(), message: err.message } });
        writeDiag('PostInvocation_StaleReceipt', { convId });
        return {};
      }
      try { fs.rmSync(armedPath, { force: true }); } catch {}
      // If the background worker already recorded a failure after this arm was published, do not silently lock into 99/terminate.
      const latestMeta = core.loadSessionMeta(convId);
      if (!latestMeta.relayedToId && Number(latestMeta.relayFailure?.at || 0) >= Number(armed.armedAt || 0)) {
        writeDiag('PostInvocation_SkipTerminateOnWorkerFailure', { convId, error: latestMeta.relayFailure?.message });
        return {};
      }
      core.saveSessionMeta(convId, { nudgeCountInWindow: 99, postRelayLockedAt: Date.now(), postRelayUnlockedAt: null });
      writeDiag('PostInvocation_TerminateOnArmed', { convId, toWindow: armed.toWindow });
      return {
        terminationBehavior: 'terminate',
      };
    }

    if (!meta.relayedToId && !meta.pendingRelayId && (meta.nudgeCountInWindow || 0) === 3 && !core.detectBlockingLiveActivities(convId).blocked) {
      const { verifyDelivery, alreadyMoving } = await getProgress();
      if (alreadyMoving(convId)) return {};
      try { verifyDelivery(convId, 'hard-fallback'); }
      catch (err) {
        core.saveSessionMeta(convId, { nudgeCountInWindow: 1, relayFailure: { at: Date.now(), message: err.message } });
        writeDiag('PostInvocation_UnconfirmedSave', { convId });
        return {};
      }
      const chain = core.resolveLineageChain(convId);
      const curWin = chain[chain.length - 1]?.window || chain.length || 1;
      const nextWin = curWin + 1;
      try { core.writeAutoSnapshot(convId); } catch {}
      core.saveSessionMeta(convId, { nudgeCountInWindow: 99, postRelayLockedAt: Date.now(), postRelayUnlockedAt: null });
      fallback(convId);
      writeDiag('PostInvocation_HardFallbackRelay', { convId, toWindow: nextWin });
      return {
        terminationBehavior: 'terminate',
      };
    }

    return {};
  }

  return {};
}
