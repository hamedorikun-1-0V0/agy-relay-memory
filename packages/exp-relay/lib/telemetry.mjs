// Read-only Antigravity step token telemetry and unbilled window usage projection.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CONV_DIR, estimateTokens } from './paths.mjs';
import { parseStepModelUsage } from './protobuf.mjs';
import { getTranscriptPath } from './transcript.mjs';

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
      db = new DatabaseSync(dbPath, { open: true, readOnly: true, timeout: 3000 });
      const head = db.prepare('SELECT idx FROM steps ORDER BY idx DESC LIMIT 1').get();
      lastStepIndex = Number(head?.idx ?? 0);
      const rows = db
        .prepare(
          'SELECT idx, step_type, metadata FROM steps WHERE step_type = 15 AND status = 3 AND metadata IS NOT NULL ORDER BY idx DESC LIMIT 5'
        )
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
  const idx =
    tok.usageStep >= 0
      ? steps.findLastIndex((s) => s.step_index === tok.usageStep && s.type === 'PLANNER_RESPONSE')
      : steps.findLastIndex((s) => s.type === 'PLANNER_RESPONSE' && (s.input_tokens || s.cache_read_tokens));
  const recent = steps.slice(idx + 1);
  if (idx < 0 || recent.some((s) => s.type === 'CHECKPOINT' || s.type === 'PLANNER_RESPONSE')) {
    return { projected: tok.totalTokens, pending: 0 };
  }
  let pending = 0;
  for (const s of recent) {
    if (
      s.type !== 'GENERIC' &&
      s.source !== 'TOOL' &&
      s.type !== 'USER_INPUT' &&
      !(s.type === 'SYSTEM_MESSAGE' && /content=Task id "/.test(s.content || ''))
    ) {
      continue;
    }
    const text = String(s.output ?? s.content ?? '');
    pending += Math.max(estimateTokens(text), Math.ceil(Buffer.byteLength(text) / 3));
  }
  return { projected: tok.totalTokens + pending, pending };
}
