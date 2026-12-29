// Validated task state mutations, automatic pre-switch snapshots, switch gate checks,
// and decision revoke facade.
import fs from 'node:fs';
import path from 'node:path';
import {
  STATE_ROOT,
  loadConfig,
  sessionDirOf,
  loadSessionMeta,
  hasActiveInflightLock,
} from './paths.mjs';
import {
  detectBlockingLiveActivities,
  parseWindowRows,
} from './transcript.mjs';
import {
  VALID_STATUSES,
  readStateEntries,
  checkAnchorOnDisk,
  groupTasks,
} from './state-reader.mjs';
import { saveTracked, unresolvedSave } from '../progress.mjs';
import { appendLine, sourceBook, warnings } from '../history/evidence.mjs';
import { readChanges, appendChange } from '../history/changes.mjs';
import { home } from '../history/notes.mjs';

export function readRevokes(convId) {
  return readChanges(convId);
}

export function appendDecisionRevoke(convId, args) {
  return appendChange(convId, args);
}

function appendStateEntry(convId, entry) {
  fs.mkdirSync(sessionDirOf(convId), { recursive: true });
  appendLine(path.join(sessionDirOf(convId), 'state.jsonl'), entry);
}

function normalizeNoteList(val) {
  if (val === undefined) return undefined;
  if (Array.isArray(val)) {
    return val.map((x) => String(x ?? '').trim()).filter(Boolean);
  }
  const s = String(val ?? '').trim();
  return s ? [s] : [];
}

export function validateAndAppendState(convId, input, options) {
  return saveTracked(convId, input, appendValidated, options);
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
  const text = typeof input.text === 'string' ? input.text : '';
  if (!text.trim()) problems.push('text 必须是非空的进度原文');

  const allEntries = readStateEntries(convId, true);
  const existingTask = groupTasks(allEntries).find((t) => t.taskId === taskId);

  if (status === 'in_progress') {
    const nextStep =
      input.next_step !== undefined ? String(input.next_step).trim() : existingTask?.origins.next_step?.next_step || '';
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
    if (ev.some((v) => !Number.isSafeInteger(v) || v < 0)) {
      problems.push('evidence 必须使用当前窗的整数步号');
    }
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
  const confirmedDecisions = normalizeNoteList(input.confirmed_decisions);
  const openProposals = normalizeNoteList(input.open_proposals);
  const deadEndsNorm = normalizeNoteList(input.dead_ends);
  const openQuestionsNorm = normalizeNoteList(input.open_questions);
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
    ...(openQuestionsNorm !== undefined ? { open_questions: openQuestionsNorm } : {}),
    ...(input.superseded_by !== undefined ? { superseded_by: String(input.superseded_by).trim() } : {}),
    ...(Array.isArray(input.evidence) ? { evidence: input.evidence.map(Number).filter(Number.isInteger) } : {}),
    ...(validAnchors !== undefined ? { anchors: validAnchors } : {}),
    ...(anchorWarnings.length ? { anchor_warnings: anchorWarnings, submitted_anchors: input.anchors } : {}),
  };
  entry.provenance = sourceBook().inspect(convId, entry, { write: true });
  const notes = warnings(entry.provenance, entry);
  if (status === 'in_progress' && input.next_step === undefined) {
    notes.push('没有重写下一步，上次计划只保留历史入口');
  }
  if (notes.length) entry.source_warnings = notes;
  if (status === 'done') {
    const bad = entry.provenance.items.filter(
      (i) => i.field === 'evidence' && (i.problem || i.failed || i.launch || !['user', 'tool'].includes(i.role))
    );
    if (bad.length) {
      throw Error(
        '无法用作完成证据，请核对用户原话或成功的工具终态 ' +
          bad.map((i) => i.token + ' ' + (i.problem || (i.launch ? '仅发起' : '未成功'))).join('、')
      );
    }
  }
  appendStateEntry(convId, entry);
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

  const shown = unlogged
    .slice(-6)
    .map((r) => `- \`#W${meta.window}:${r.step}\` **${r.tool}** ${r.brief}${r.isError ? '（失败）' : ''}`);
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
  snap.provenance = sourceBook().inspect(convId, snap, { write: true });
  appendStateEntry(convId, snap);
  return snap;
}

export function checkSwitchGate(convId, config = loadConfig()) {
  const meta = loadSessionMeta(convId);
  if (meta.isSubagent) {
    return {
      ok: false,
      hardBlock: true,
      reason: '当前会话为子代理实例，无需执行顶层换窗，请直接完成被委派任务后向父代理返回结果。',
    };
  }
  if (meta.relayedToId) {
    return {
      ok: false,
      hardBlock: true,
      reason: `当前旧窗口早已换窗至 ${meta.relayedToId}，本窗口仅作普通对话归档，不再重复发起换窗，请直接回复用户。`,
    };
  }
  if (
    meta.pendingRelayId ||
    hasActiveInflightLock(convId) ||
    fs.existsSync(path.join(STATE_ROOT, `relay-armed-${convId}.json`))
  ) {
    return {
      ok: false,
      hardBlock: true,
      reason: '换窗已在处理或等待核实，请勿重复发起。若上次发送超时，请检查左侧会话列表或 .state/relay-worker.log 核实目标窗口。',
    };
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

  const failedState = unresolvedSave(convId, rows, localEntries);
  if (failedState) return { ok: false, hardBlock: false, reason: failedState };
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

export function renderTaskStateHome(convId, includeSnippets = true, options = {}) {
  return home(convId, includeSnippets, options);
}
