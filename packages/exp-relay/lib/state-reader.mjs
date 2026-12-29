// Read-only task state loader, grouping, and live disk anchor inspection/rendering.
import fs from 'node:fs';
import path from 'node:path';
import {
  sessionDirOf,
  loadSessionMeta,
  sliceUtf16Safe,
} from './paths.mjs';
import { resolveLineageChain } from './lineage.mjs';
import { noteId } from '../history/evidence.mjs';

export const VALID_STATUSES = ['in_progress', 'done', 'superseded', 'blocked'];

export function readStateEntries(convId, includeLineage = true) {
  const chain = includeLineage
    ? resolveLineageChain(convId)
    : [{ conversationId: convId, window: loadSessionMeta(convId).window || 1, forkAncestors: [] }];
  const all = [];
  const issues = [];
  Object.defineProperty(all, 'issues', { value: issues });

  function load(cid, winNum, maxStepCap, copied) {
    const p = path.join(sessionDirOf(cid), 'state.jsonl');
    if (!fs.existsSync(p)) return;
    const previous = new Set(copied);
    for (const [i, line] of fs.readFileSync(p, 'utf8').split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      copied.add(line);
      if (previous.has(line)) continue;
      try {
        const obj = JSON.parse(line);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !obj.task_id) throw Error('无任务标识');
        if (Number.isFinite(maxStepCap) && (!Number.isInteger(obj.through) || obj.through > maxStepCap)) continue;
        const e = { ...obj, window: obj.window || winNum, convId: cid };
        Object.defineProperty(e, 'stateRef', { value: noteId(cid, e.seq, i + 1, line) });
        all.push(e);
      } catch (err) {
        issues.push({ owner: cid, line: i + 1, reason: err.message });
      }
    }
  }

  for (const node of chain) {
    const copied = new Set();
    for (const cid of [...(node.forkAncestors || [])].reverse()) {
      load(cid, node.window, node.forkBounds[cid], copied);
    }
    load(node.conversationId, node.window, Infinity, copied);
  }
  return all;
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

export function normalizeItemKey(text) {
  return String(text ?? '')
    .trim()
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/[。；;，,！!？?.]+$/u, '')
    .toLowerCase();
}

export function toEntryItems(val) {
  if (val === undefined) return null;
  if (Array.isArray(val)) {
    return val.map((x) => String(x ?? '').trim()).filter(Boolean);
  }
  const s = String(val ?? '').trim();
  return s ? [s] : [];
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

  for (const task of byId.values()) {
    task.origins = {};
    task.mergedLists = {
      confirmed_decisions: [],
      dead_ends: [],
      open_questions: [],
    };
    const closed = (e) => e.status === 'done' || e.status === 'superseded';
    if (closed(task.latest)) continue;

    let cycleStart = 0;
    for (let i = task.entries.length - 1; i >= 0; i--) {
      if (closed(task.entries[i])) {
        cycleStart = i + 1;
        break;
      }
    }

    for (const [field, property] of Object.entries({
      confirmed_decisions: 'confirmedDecisions',
      dead_ends: 'deadEnds',
      open_questions: 'openQuestions',
    })) {
      const merged = new Map();
      let lastOrigin = null;
      for (let i = cycleStart; i < task.entries.length; i++) {
        const e = task.entries[i];
        const items = toEntryItems(e[field]);
        if (items === null) continue;
        if (items.length === 0) {
          merged.clear();
          lastOrigin = null;
          continue;
        }
        const isArr = Array.isArray(e[field]);
        for (const [idx, text] of items.entries()) {
          const key = normalizeItemKey(text);
          if (!key) continue;
          const prev = merged.get(key);
          const itemObj = { text, entry: e, itemIndex: isArr ? idx : null };
          if (!prev) {
            merged.set(key, itemObj);
          } else if (/[#@]/.test(text) && !/[#@]/.test(prev.text)) {
            merged.set(key, itemObj);
          }
        }
        lastOrigin = e;
      }
      const arr = [...merged.values()];
      task.mergedLists[field] = arr;
      if (arr.length > 0 && lastOrigin) {
        task.origins[field] = lastOrigin;
        task[property] = arr.map((x) => x.text);
      }
    }

    for (const [field, property] of Object.entries({
      next_step: 'nextStep',
      done_when: 'doneWhen',
      open_proposals: 'openProposals',
      anchors: 'anchors',
    })) {
      for (let i = task.entries.length - 1; i >= cycleStart; i--) {
        const e = task.entries[i];
        const value = e[field];
        if (value === undefined) continue;
        const isCleared =
          field === 'anchors' || Array.isArray(value)
            ? !Array.isArray(value) || value.length === 0
            : !String(value ?? '').trim();
        if (isCleared) break;
        task.origins[field] = e;
        if (e === task.latest || !['open_proposals', 'next_step'].includes(field)) task[property] = value;
        break;
      }
    }
  }
  return [...byId.values()];
}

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
        const matchLineCount = needle.split('\n').length;
        const from = Math.max(0, startLine0 - 6);
        const to = Math.min(lines.length, startLine0 + matchLineCount + 8);
        const MAX_ANCHOR_LINE_CHARS = 320;
        const numbered = [];
        for (let i = from; i < to; i++) {
          const rawLine = lines[i];
          const shownLine =
            rawLine.length > MAX_ANCHOR_LINE_CHARS
              ? `${sliceUtf16Safe(rawLine, 0, MAX_ANCHOR_LINE_CHARS)} …[单行共 ${rawLine.length} 字符，已截断]`
              : rawLine;
          numbered.push(`${String(i + 1).padStart(4, ' ')} | ${shownLine}`);
        }
        blocks.push(
          [
            `### \`${a.path}\`（行 ${from + 1}–${to}，磁盘实时最新内容，可直接据此编辑）`,
            ...(a.note ? [`- 待改说明：${a.note}`] : []),
            '```',
            ...numbered,
            '```',
          ].join('\n')
        );
      } catch {
        blocks.push(`### \`${a.path}\`（文件当前不可读，请按需核查）`);
      }
    }
  }
  if (blocks.length === 0) return '';
  return ['## 待改位置磁盘实时行号片段', ...blocks].join('\n\n');
}
