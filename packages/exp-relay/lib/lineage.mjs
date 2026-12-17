// Fork & relay lineage graph resolution (256-level loop-safe chain + common prefix fork bounds).
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  SUMMARY_DB_PATH,
  sessionDirOf,
  loadSessionMeta,
  saveSessionMeta,
} from './paths.mjs';
import { extractForkParentFromRawSummary } from './protobuf.mjs';
import {
  FORK_NOTICE_RE,
  getTranscriptPath,
  loadCanonicalSteps,
} from './transcript.mjs';

export const MAX_LINEAGE_DEPTH = 256;
const forkParentCache = new Map();

export function lookupNativeForkParentId(convId) {
  const cid = String(convId || '').trim().toLowerCase();
  if (!cid) return '';
  if (forkParentCache.has(cid)) return forkParentCache.get(cid);

  let parentId = '';
  if (fs.existsSync(SUMMARY_DB_PATH)) {
    let db;
    try {
      db = new DatabaseSync(SUMMARY_DB_PATH, { open: true, readOnly: true, timeout: 3000 });
      const row = db
        .prepare('SELECT parent_conversation_id, raw_summary FROM conversation_summaries WHERE conversation_id = ?')
        .get(cid);
      const fork = extractForkParentFromRawSummary(row?.raw_summary);
      parentId = fork || String(row?.parent_conversation_id || '').trim().toLowerCase();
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
  const signature = (r, id) =>
    JSON.stringify([r.step_index, r.type, r.content, r.output, r.tool_calls, r.error]).replaceAll(id, '<self>');
  let through = -1;
  for (let i = 0; i < Math.min(source.length, fork.length); i++) {
    if (fork[i].step_index > bound || signature(fork[i], child) !== signature(source[i], parent)) break;
    through = fork[i].step_index;
  }
  return through;
}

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
        const branch = child;
        const ancestor = fCur;
        let cached;
        Object.defineProperty(forkBounds, ancestor, {
          get() {
            return (cached ??= Math.min(
              forkBounds[branch] ?? Infinity,
              commonForkStep(branch, ancestor, loadSessionMeta(branch).forkedAtStep)
            ));
          },
        });
        const fMeta = loadSessionMeta(fCur);
        if (!inheritedWindow && Number(fMeta.window) > 1) {
          inheritedWindow = Number(fMeta.window);
        }
        if (fMeta.parentId) {
          const previous = String(fMeta.parentId).trim().toLowerCase();
          if (
            !nextParent &&
            inheritedWindow === 1 &&
            !meta.forkedFromId &&
            (meta.relayedToId || fs.existsSync(path.join(sessionDirOf(cur), 'state.jsonl')))
          ) {
            legacyPrefix = previous;
          } else {
            nextParent = nextParent || previous;
          }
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

export function resolveHistoryChain(convId) {
  const chain = resolveLineageChain(convId);
  const seen = new Set(chain.map((n) => n.conversationId));
  let prefix = chain[0]?.legacyPrefix;
  for (let depth = 1; prefix && !seen.has(prefix) && depth <= 16; depth++) {
    const older = resolveLineageChain(prefix).filter((n) => !seen.has(n.conversationId));
    for (const n of older) {
      seen.add(n.conversationId);
      n.scope = `F${depth}`;
    }
    chain.unshift(...older);
    prefix = older[0]?.legacyPrefix;
  }
  return chain;
}

export function bindNewFork(convId) {
  const meta = loadSessionMeta(convId);
  if (
    meta.parentId ||
    meta.forkedFromId ||
    meta.relayedToId ||
    fs.existsSync(path.join(sessionDirOf(convId), 'state.jsonl'))
  ) {
    return meta;
  }
  const parent = lookupNativeForkParentId(convId);
  if (!parent) return meta;
  const through = commonForkStep(convId, parent);
  if (through < 0) return meta;
  const node = resolveLineageChain(parent).at(-1);
  if (!node) return meta;
  return saveSessionMeta(convId, {
    window: node.window,
    parentId: node.parentId,
    forkedFromId: parent,
    forkedAtStep: through,
  });
}
