// Read-only Antigravity transcript parsers, compact/full revision verifier,
// tool call/output pairing, and session-bound live activity blocker detection.
import fs from 'node:fs';
import path from 'node:path';
import {
  BRAIN_DIR,
  SELF_REFERENTIAL_MCP_TOOLS,
  clip,
} from './paths.mjs';

const USER_REQ_RE = /<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/;
const LOCAL_TIME_META_RE = /The current local time is:\s*([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/i;
export const HANDOFF_HEADER_MARKER = '# 上下文交接（零摘要自动接力）';
export const FORK_NOTICE_RE = /(?:<fork_notice>\s*)?This conversation was branched from a previous conversation \(ID:\s*([0-9a-fA-F-]{36})\)/;

export function extractStepTimestamp(step) {
  const raw = String(step?.created_at || '').trim();
  if (raw && Number.isFinite(Date.parse(raw))) return raw;
  if (step?.type === 'USER_INPUT') {
    const m = LOCAL_TIME_META_RE.exec(String(step.content || ''));
    if (m && Number.isFinite(Date.parse(m[1]))) return m[1];
  }
  return '';
}

export function extractCleanUserText(rawContent) {
  const raw = String(rawContent || '');
  if (!raw) return { text: '', isHuman: false, isUser: false, isHandoffSeed: false };
  const m = USER_REQ_RE.exec(raw);
  const body = m
    ? m[1].trim()
    : raw
        .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
        .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
        .trim();
  const isHandoffSeed = body.startsWith(HANDOFF_HEADER_MARKER);
  const isHuman = Boolean(m) && !isHandoffSeed && body !== '/compact';
  return { text: body, isHuman, isUser: isHuman, isHandoffSeed };
}

// The normalized text used for search has trimmed edges. Handoff pages
// keep the body between the host's delimiters, including blank lines.
export function originalRequestBody(rawContent) {
  return USER_REQ_RE.exec(String(rawContent ?? ''))?.[1];
}

// Attachment descriptors are evidence. Do not open paths or embed inline payloads.
export function mediaLines(media, source) {
  if (!Array.isArray(media)) return [];
  return media.map((m, i) => {
    const uri = typeof m === 'string' ? m : m?.uri ?? m?.path ?? '';
    const entry = {
      mime: m?.mime_type ?? m?.mimeType ?? '',
      name: m?.name ?? m?.file_name ?? '',
      uri: /^data:/i.test(uri) ? '[内嵌附件见原始日志]' : uri,
    };
    return '附件 ' + source + ' [' + (i + 1) + '/' + media.length + '] ' + JSON.stringify(entry);
  });
}

export function getTranscriptPaths(sessionId) {
  const dir = path.join(BRAIN_DIR, sessionId, '.system_generated', 'logs');
  return {
    dir,
    compact: path.join(dir, 'transcript.jsonl'),
    full: path.join(dir, 'transcript_full.jsonl'),
  };
}

export function getTranscriptPath(convId, preferFull = true) {
  const { compact, full } = getTranscriptPaths(convId);
  if (preferFull && fs.existsSync(full)) return full;
  if (fs.existsSync(compact)) return compact;
  if (!preferFull && fs.existsSync(full)) return full;
  return null;
}

export function loadCanonicalEntries(jsonlPath, skipEphemeral = false, issues = []) {
  if (!jsonlPath || !fs.existsSync(jsonlPath)) return [];
  const raw = fs.readFileSync(jsonlPath, 'utf8');
  const activeMap = new Map();
  let fallbackSeq = -1;
  const lines = raw.split(/\r?\n/);
  const baseName = path.basename(jsonlPath);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      issues.push({
        file: baseName,
        line: i + 1,
        reason: 'invalid_json',
        nulPrefix: line.match(/^\x00+/)?.[0].length || 0,
      });
      continue;
    }
    if (!obj || Array.isArray(obj) || typeof obj !== 'object') {
      issues.push({ file: baseName, line: i + 1, reason: 'non_object' });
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
      issues.push({ file: baseName, line: i + 1, reason: 'bad_step' });
      continue;
    }
    if (obj.type === 'USER_INPUT' || activeMap.has(idx)) {
      for (const k of [...activeMap.keys()]) {
        if (k >= idx) activeMap.delete(k);
      }
    }
    activeMap.set(idx, obj);
  }
  const ordered = [...activeMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([k, v]) => (k >= 0 ? { ...v, step_index: k } : v));
  return skipEphemeral ? ordered.filter((e) => e.type !== 'EPHEMERAL_MESSAGE') : ordered;
}

export function loadCanonicalSteps(convId) {
  const tp = getTranscriptPath(convId, true);
  if (!tp) return [];
  return loadCanonicalEntries(tp, false).filter(
    (e) => Number.isInteger(e.step_index) && e.step_index >= 0
  );
}

function verifyTruncatedField(shortVal, fullVal, isShortTruncated, isFullTruncated) {
  const a = String(shortVal ?? '');
  const b = String(fullVal ?? '');
  if (isFullTruncated) return false;
  if (!isShortTruncated) return a === b;
  const markers = [...a.matchAll(/\n<truncated (\d+) bytes>\n/g)];
  if (markers.length !== 1 || !b) return false;
  const marker = markers[0];
  const before = a.slice(0, marker.index);
  const after = a.slice(marker.index + marker[0].length);
  const bytes = Number(marker[1]);
  return (
    bytes > 0 &&
    before.length > 0 &&
    after.length > 0 &&
    b.startsWith(before) &&
    b.endsWith(after) &&
    Buffer.byteLength(b) - Buffer.byteLength(before) - Buffer.byteLength(after) === bytes
  );
}

// Keep compact and full logs separate. Only join entries from the same effective revision.
export function sameRevision(short, full) {
  if (
    !short ||
    !full ||
    Number(short.step_index) !== Number(full.step_index) ||
    short.type !== full.type ||
    short.source !== full.source ||
    !short.created_at ||
    short.created_at !== full.created_at
  ) {
    return false;
  }
  const shortTrunc = Array.isArray(short.truncated_fields) ? short.truncated_fields : [];
  const fullTrunc = Array.isArray(full.truncated_fields) ? full.truncated_fields : [];

  if (!verifyTruncatedField(short.content, full.content, shortTrunc.includes('content'), fullTrunc.includes('content'))) {
    return false;
  }
  if (shortTrunc.includes('output') || fullTrunc.includes('output')) {
    if (!verifyTruncatedField(short.output, full.output, shortTrunc.includes('output'), fullTrunc.includes('output'))) {
      return false;
    }
  }
  if (shortTrunc.includes('thinking') || fullTrunc.includes('thinking')) {
    if (!verifyTruncatedField(short.thinking, full.thinking, shortTrunc.includes('thinking'), fullTrunc.includes('thinking'))) {
      return false;
    }
  }
  return true;
}

export function loadFullStepsByIndex(fullPath, stepIndices, issues = []) {
  const found = new Map();
  if (!stepIndices?.size || !fullPath || !fs.existsSync(fullPath)) return found;
  for (const obj of loadCanonicalEntries(fullPath, true, issues)) {
    const idx = Number(obj.step_index);
    if (stepIndices.has(idx)) found.set(idx, obj);
  }
  return found;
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

export function detectBlockingLiveActivities(convId, preloadedSteps = null) {
  const steps = Array.isArray(preloadedSteps) ? preloadedSteps : loadCanonicalSteps(convId);
  if (steps.length === 0) return { blocked: false, reason: '' };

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
  const activeTimers = new Map();
  const pendingCalls = [];
  const liveBusinessWorkers = new Set();
  let sawNamedBusinessWorker = false;
  let activeSwarm = false;

  for (let i = scanStart; i < steps.length; i++) {
    const s = steps[i];
    if (s.type === 'USER_INPUT') {
      pendingCalls.length = 0;
      if (i >= startIdx && activeTimers.size > 0) {
        for (const [timerId, spec] of [...activeTimers.entries()]) {
          if (spec.conditionLower === 'any') {
            activeTimers.delete(timerId);
            runningTasks.delete(timerId);
          }
        }
      }
    }
    const stepTimeMs = s.created_at ? Date.parse(s.created_at) : NaN;
    const isFresh = !Number.isFinite(stepTimeMs) || stepTimeMs >= staleCutoffMs;
    const isToolOutputStep = s.type === 'GENERIC' || s.source === 'TOOL';
    const isSystemStep = s.type === 'SYSTEM_MESSAGE' || s.source === 'SYSTEM' || s.source === 'SYSTEM_SDK';
    let pairedCall = null;
    if (isToolOutputStep) {
      const explicitName = String(s.tool_name || s.name || '').toLowerCase();
      if (explicitName) {
        const hitIdx = pendingCalls.findIndex((c) => c.toolName.toLowerCase() === explicitName);
        pairedCall = hitIdx !== -1 ? pendingCalls.splice(hitIdx, 1)[0] : pendingCalls.shift() || null;
      } else {
        pairedCall = pendingCalls.shift() || null;
      }
    }

    if (i >= startIdx) {
      // Only match top-anchored host background-launch headers on genuine tool return steps,
      // never quoted examples inside read_file / write_file / sync MCP calls / assistant prose / user messages.
      const nonBgTools = new Set([
        'read_file',
        'view_file',
        'write_file',
        'write_to_file',
        'edit_file',
        'replace_file_content',
        'multi_replace_file_content',
        'call_mcp_tool',
      ]);
      if (isFresh && isToolOutputStep && !pairedCall?.isDaemon && !nonBgTools.has(pairedCall?.toolName || '')) {
        const outText = String(s.output ?? s.content ?? '');
        const m = /^(?:(?:Created|Completed) At:[^\r\n]*\r?\n)*Tool is running as a background task with task id:\s*([A-Za-z0-9_./:-]+)\r?(?:\n|$)/.exec(
          outText
        );
        if (m) {
          const taskId = m[1].trim();
          runningTasks.add(taskId);
          if (pairedCall?.timerSpec) {
            activeTimers.set(taskId, {
              launchedAtMs: stepTimeMs,
              durationSec: pairedCall.timerSpec.durationSec,
              condition: pairedCall.timerSpec.condition,
              conditionLower: pairedCall.timerSpec.condition.toLowerCase(),
            });
          }
        }
      }
      if (isSystemStep) {
        const sysText = String(s.content || '');
        const finishedIds = new Set();
        for (const m of sysText.matchAll(
          /Task id "([^"]+)"\s+(?:finished|failed|was\s+cancel(?:l)?ed|was\s+killed|was\s+stopped|was\s+terminated)\b/gi
        )) {
          const tid = m[1].trim();
          finishedIds.add(tid);
          runningTasks.delete(tid);
          activeTimers.delete(tid);
        }
        if (activeTimers.size > 0 && !sysText.includes('injected by a PreInvocation hook')) {
          const senders = new Set();
          for (const sm of sysText.matchAll(/\bsender=([A-Za-z0-9_./:-]+)/g)) {
            senders.add(sm[1].trim());
          }
          const isAsyncDelivery = senders.size > 0 || finishedIds.size > 0 || /\[Message\]\s+timestamp=/i.test(sysText);
          if (isAsyncDelivery) {
            for (const [timerId, spec] of [...activeTimers.entries()]) {
              if (senders.has(timerId)) {
                activeTimers.delete(timerId);
                runningTasks.delete(timerId);
                continue;
              }
              if (spec.conditionLower === 'any') {
                activeTimers.delete(timerId);
                runningTasks.delete(timerId);
                continue;
              }
              if (spec.condition && spec.conditionLower !== 'never') {
                const cond = spec.condition;
                const matched = [...senders, ...finishedIds].some(
                  (id) => id === cond || id.endsWith('/' + cond)
                );
                if (matched) {
                  activeTimers.delete(timerId);
                  runningTasks.delete(timerId);
                }
              }
            }
          }
        }
      }
    }

    if (Array.isArray(s.tool_calls)) {
      for (const tc of s.tool_calls) {
        const tName = String(tc?.name || '');
        const rawArgs =
          typeof tc?.args === 'string'
            ? (() => {
                try {
                  return JSON.parse(tc.args);
                } catch {
                  return {};
                }
              })()
            : tc?.args || {};
        const isDaemonCall = (tName === 'run_command' || tName === 'schedule') && isTruthyDaemonFlag(rawArgs?.IsDaemon);
        let timerSpec = null;
        if (tName === 'schedule' && !isDaemonCall && !unwrapStepArgValue(rawArgs?.CronExpression)) {
          const rawDur = unwrapStepArgValue(rawArgs?.DurationSeconds);
          const durNum = rawDur !== undefined && rawDur !== null && String(rawDur).trim() !== '' ? Number(rawDur) : NaN;
          if (Number.isFinite(durNum) && durNum >= 0) {
            const condStr = String(unwrapStepArgValue(rawArgs?.TimerCondition) || 'never').trim();
            timerSpec = { durationSec: durNum, condition: condStr };
          }
        }
        pendingCalls.push({ toolName: tName, isDaemon: isDaemonCall, timerSpec });

        if (i >= startIdx) {
          const actionVal = String(unwrapStepArgValue(rawArgs?.Action ?? rawArgs?.action) || '').trim().toLowerCase();
          const taskIdVal = String(unwrapStepArgValue(rawArgs?.TaskId ?? rawArgs?.task_id) || '').trim();
          if (tName === 'manage_task' && actionVal === 'kill' && taskIdVal) {
            runningTasks.delete(taskIdVal);
            activeTimers.delete(taskIdVal);
            for (const tid of [...runningTasks]) {
              if (tid.endsWith('/' + taskIdVal)) {
                runningTasks.delete(tid);
                activeTimers.delete(tid);
              }
            }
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
                const countN =
                  tasksArr && tasksArr.length > 0
                    ? tasksArr.length
                    : Number.isInteger(rawN) && rawN > 1
                      ? rawN
                      : 1;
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

  if (activeTimers.size > 0) {
    const nowMs = Date.now();
    for (const [timerId, spec] of [...activeTimers.entries()]) {
      if (Number.isFinite(spec.launchedAtMs) && nowMs > spec.launchedAtMs + (spec.durationSec + 15) * 1000) {
        activeTimers.delete(timerId);
        runningTasks.delete(timerId);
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
  if (
    toolName === 'write_file' ||
    toolName === 'edit_file' ||
    toolName === 'write_to_file' ||
    toolName === 'replace_file_content' ||
    toolName === 'multi_replace_file_content'
  ) {
    if (typeof argsObj.Path === 'string' && argsObj.Path.trim()) out.push(argsObj.Path.trim());
    if (typeof argsObj.TargetFile === 'string' && argsObj.TargetFile.trim()) out.push(argsObj.TargetFile.trim());
  } else if (toolName === 'call_mcp_tool' && argsObj.ServerName === 'fastctx' && argsObj.ToolName === 'replace') {
    const p = argsObj.Arguments?.path;
    if (typeof p === 'string' && p.trim() && !argsObj.Arguments?.dry_run) out.push(p.trim());
  }
  return out;
}

function historyTaskResult(step, convId, window, launches) {
  if (!['SYSTEM', 'SYSTEM_SDK'].includes(step.source)) return null;
  const raw = String(step.content || '');
  const m = /(?:^|\bcontent=)Task id "([^"\r\n]+)"\s+(finished|failed|was\s+(?:cancelled|canceled|killed|stopped|terminated))\b/i.exec(raw);
  if (!m) return null;
  const id = m[1];
  const launch = launches.get(id);
  const text = raw.slice(m.index + m[0].indexOf('Task id "')).replace(/\r?\n<\/SYSTEM_MESSAGE>\s*$/, '');
  return {
    window,
    convId,
    step: step.step_index,
    role: 'tool',
    tool: 'task_result',
    taskId: id,
    brief: `${id}${launch ? `（启动 #W${window}:${launch.step} · ${launch.tool}）` : ''}`,
    text,
    argsRaw: launch?.argsRaw || '',
    launchStep: launch?.step,
    isError: m[2].toLowerCase() !== 'finished' || /^Command exited with code (?!0\b)-?\d+/m.test(text),
    isSelfReferential: false,
    writtenPaths: [],
    readPaths: [],
    createdAt: extractStepTimestamp(step),
  };
}

export function parseWindowRows(convId, windowNum, { includeTaskResults = false, steps = loadCanonicalSteps(convId) } = {}) {
  const rows = [];
  const pendingCalls = [];
  const launches = new Map();

  for (const step of steps) {
    const idx = step.step_index;
    const stepCreatedAt = extractStepTimestamp(step);
    if (includeTaskResults && step.type === 'SYSTEM_MESSAGE') {
      const task = historyTaskResult(step, convId, windowNum, launches);
      if (task) rows.push(task);
      continue;
    }
    if (step.type === 'USER_INPUT') {
      pendingCalls.length = 0;
      const parsed = extractCleanUserText(step.content);
      // An attachment-only message is a real turn, including when the
      // user sent text and the corresponding screenshot in separate steps.
      if (!parsed.text && !parsed.isHuman) continue;
      rows.push({
        window: windowNum,
        convId,
        step: idx,
        role: 'user',
        isHuman: parsed.isHuman,
        isHandoffSeed: parsed.isHandoffSeed,
        createdAt: stepCreatedAt,
        rawContent: String(step.content || ''),
        media: Array.isArray(step.media) ? step.media : [],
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
          createdAt: stepCreatedAt,
          text: respText,
          visibleContent: String(step.content ?? ''),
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

    if (
      step.source === 'TOOL' ||
      (step.type && !['USER_INPUT', 'PLANNER_RESPONSE', 'EPHEMERAL_MESSAGE', 'SYSTEM_MESSAGE', 'CHECKPOINT', 'ERROR_MESSAGE'].includes(step.type))
    ) {
      const rawOut = String(step.output ?? step.content ?? '');
      const isError =
        Boolean(step.error) ||
        /^Command exited with code [1-9]\d*/m.test(rawOut) ||
        /^(?:(?:Created|Completed) At:[^\r\n]*\r?\n)*Encountered error in (?:tool|step) execution:/i.test(rawOut.trimStart());
      let matchedCall = null;
      const explicitName = String(step.tool_name || step.name || '').toLowerCase();
      if (explicitName) {
        const hitIdx = pendingCalls.findIndex((c) => c.name.toLowerCase() === explicitName);
        matchedCall = hitIdx !== -1 ? pendingCalls.splice(hitIdx, 1)[0] : pendingCalls.shift() || null;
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
        writtenPaths: isError ? [] : matchedCall?.writtenPaths || [],
        readPaths: isError ? [] : matchedCall?.readPaths || [],
        isError,
        isSelfReferential: Boolean(matchedCall?.isSelfReferential),
        createdAt: stepCreatedAt,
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
