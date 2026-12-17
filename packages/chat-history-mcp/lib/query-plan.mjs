// Multilingual Unicode query tokenization, surrogate-safe CJK 2-gram generation,
// UTF-16 offset-preserving literal/word matching, and byte-bounded cursor pagination.
import { createHash } from 'node:crypto';
import { isInsideSurrogatePair } from '../../exp-relay/lib/paths.mjs';

export const HAN_CHAR_RE = /\p{Script=Han}/u;
const HAN_RUN_RE = /\p{Script=Han}+/gu;
const NON_HAN_WORD_RE = /[\p{L}\p{N}]+/gu;
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;

export function escapeRegExp(s) {
  return String(s).replace(REGEX_META_RE, '\\$&');
}

export function toCjkBigramText(text) {
  if (!text) return '';
  const runs = String(text).match(HAN_RUN_RE);
  if (!runs) return '';
  const out = [];
  for (const run of runs) {
    const cps = Array.from(run);
    if (cps.length === 1) {
      out.push(cps[0]);
    } else {
      for (let i = 0; i < cps.length - 1; i++) {
        out.push(cps[i] + cps[i + 1]);
      }
    }
  }
  return out.join(' ');
}

export function escapeFtsPhrase(s) {
  return `"${String(s).replace(/"/g, '""')}"`;
}

// Column weights: title (6.0), user_body (3.0), entities_body (2.0), agent_body (1.0)
export function roleWeights(role) {
  if (role === 'user') return [5.0, 4.0, 0.01, 0.01];
  if (role === 'assistant') return [3.0, 0.01, 1.5, 3.0];
  return [6.0, 3.0, 2.0, 1.0];
}

export function buildQuerySpecs(rawQuery) {
  const cleaned = String(rawQuery || '').trim();
  if (!cleaned) return [];
  const rawTerms = cleaned.split(/\s+/).filter(Boolean);
  const specs = [];
  for (const raw of rawTerms) {
    if (HAN_CHAR_RE.test(raw)) {
      const cjkRuns = raw.match(HAN_RUN_RE) || [];
      const nonHanWords = raw.replace(HAN_RUN_RE, ' ').match(NON_HAN_WORD_RE) || [];
      for (const run of cjkRuns) {
        specs.push({ kind: 'cjk', raw: run });
      }
      for (const tok of nonHanWords) {
        specs.push({ kind: 'ascii', raw: tok, original: tok, tokens: [tok] });
      }
    } else {
      const tokens = raw.match(NON_HAN_WORD_RE) || [];
      if (tokens.length > 0) {
        specs.push({ kind: 'ascii', raw: tokens.join(' '), original: raw, tokens });
      }
    }
  }
  return specs;
}

// Match against original UTF-16 text via case-insensitive RegExp so characters whose
// .toLowerCase() changes UTF-16 length (e.g. U+0130 'İ') never shift slice offsets.
function indexOfCaseInsensitive(text, needle) {
  if (!needle) return 0;
  // Fast ASCII path when neither text nor needle contains non-ASCII characters
  let nonAscii = false;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 128) {
      nonAscii = true;
      break;
    }
  }
  if (!nonAscii) {
    for (let i = 0; i < needle.length; i++) {
      if (needle.charCodeAt(i) >= 128) {
        nonAscii = true;
        break;
      }
    }
  }
  if (!nonAscii) {
    return text.toLowerCase().indexOf(needle.toLowerCase());
  }
  const m = new RegExp(escapeRegExp(needle), 'iu').exec(text);
  return m ? m.index : -1;
}

export function matchIndex(text, raw, literal = false) {
  const s = String(text ?? '');
  const needle = String(raw ?? '');
  if (!needle) return -1;
  if (!literal && /^[\x20-\x7e]+$/.test(needle)) {
    const parts = needle.toLowerCase().match(/[a-z0-9]+/g) || [];
    if (parts.length > 1) {
      const direct = indexOfCaseInsensitive(s, needle);
      if (direct >= 0) return direct;
      return s.search(new RegExp('(?<![a-z0-9])' + parts.map(escapeRegExp).join('[^a-z0-9]+') + '(?![a-z0-9])', 'i'));
    }
    if (needle.length <= 4 && /^[a-z0-9]+$/i.test(needle)) {
      return s.search(new RegExp('(?<![a-z0-9])' + escapeRegExp(needle) + '(?![a-z0-9])', 'i'));
    }
  }
  return indexOfCaseInsensitive(s, needle);
}

export function snippetAt(body, offset, length, radius = 85, maxMatch = 140) {
  let from = Math.max(0, offset - radius);
  let to = Math.min(body.length, offset + Math.min(length, maxMatch) + radius);
  if (isInsideSurrogatePair(body, from)) from--;
  if (isInsideSurrogatePair(body, to)) to++;
  return (from > 0 ? '…' : '') + body.slice(from, to).replace(/\s+/g, ' ') + (to < body.length ? '…' : '');
}

export const PAGE_BYTES = 8192;

export function shortText(text, bytes) {
  if (Buffer.byteLength(text) <= bytes) return text;
  let n = 3;
  let out = '';
  for (const ch of text) {
    n += Buffer.byteLength(ch);
    if (n > bytes) break;
    out += ch;
  }
  return out + '…';
}

export function pageRequest(cursor) {
  if (!cursor) return { now: Date.now(), start: 0 };
  const [time, off, sig, ...rest] = String(cursor).split('.');
  if (rest.length || !/^[a-f0-9]{24}$/.test(sig || '') || !/^\d{1,16}$/.test(time) || !/^\d{1,9}$/.test(off)) {
    throw Error('无效游标，请从第一页重新查找');
  }
  return { now: Number(time), start: Number(off), sig };
}

export function page(items, req, limit, key, identity) {
  const digest = createHash('sha256').update(JSON.stringify([key, req.now]));
  for (const x of items) digest.update(JSON.stringify(identity(x)));
  const sig = digest.digest('hex').slice(0, 24);
  if (req.sig && (sig !== req.sig || req.start >= items.length)) {
    throw Error('检索条件或结果已变化，请从第一页重新查找');
  }
  const last = Math.min(items.length, req.start + limit);
  const hintAt = (count) =>
    req.start + count < items.length ? '后续 cursor=' + [req.now, req.start + count, sig].join('.') : '已到末页';
  return { shown: items.slice(req.start, last), hint: hintAt(last - req.start), hintAt };
}

export function formatPage(paging, title, notes, entries) {
  const render = (hint, info, body) => [title(hint), ...info, ...body].join('\n');
  const full = render(paging.hint, notes, entries.map((e) => e.full));
  if (Buffer.byteLength(full) <= PAGE_BYTES) return full;
  const advice = '预览已缩短。原样复制 ref 给 read，或缩小查询范围。';
  const info = [shortText(notes.join('\n'), 1600), advice].filter(Boolean);
  const compact = entries.map((e) => e.brief);
  for (let n = compact.length; n > 0; n--) {
    const text = render(paging.hintAt(n), info, compact.slice(0, n));
    if (Buffer.byteLength(text) <= PAGE_BYTES) return text;
  }
  if (!entries.length) return render(paging.hint, info, []);
  return render(paging.hintAt(1), info, [shortText(compact[0], 5600)]);
}
