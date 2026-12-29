// Zero-summary relay handoff & visible window seed card assembler.
// Reuses the Corpus LRU window cache so lineage transcripts are parsed once per relay.
import fs from 'node:fs';
import path from 'node:path';
import {
  BRAIN_DIR,
  loadConfig,
  clip,
  sliceUtf16Safe,
  formatLocalTimestamp,
} from './paths.mjs';
import {
  HANDOFF_HEADER_MARKER,
  originalRequestBody,
  parseWindowRows,
} from './transcript.mjs';
import { resolveLineageChain } from './lineage.mjs';
import { readStateEntries, groupTasks } from './state-reader.mjs';
import { readRevokes, renderTaskStateHome } from './state-store.mjs';
import { cachedDirectoryShortener } from '../history/source.mjs';
import { Corpus, idOf } from '../history/records.mjs';
import { userChronology, renderDialogue, requestPreview } from './handoff-records.mjs';

function readCachedRowsForNode(corpus, node) {
  try {
    return corpus.window(node.conversationId).parsed;
  } catch {
    return parseWindowRows(node.conversationId, node.window);
  }
}

export function extractMediaPathsAcrossLineage(chain, maxItems = 25, corpus = null) {
  const seen = new Set();
  const list = [];
  const imgRe =
    /(?:([A-Za-z]:[/\\][^"\r\n<>|?*]+?\.(?:png|jpg|jpeg|webp|gif|bmp))|(?<![A-Za-z0-9_:])(\/(?:Users|home|tmp|var|opt|mnt|Volumes)\/[^"\s\r\n<>|?*]+?\.(?:png|jpg|jpeg|webp|gif|bmp)))/gi;

  for (const node of chain) {
    const userUploadDir = path.join(BRAIN_DIR, node.conversationId, '.user_uploaded');
    if (fs.existsSync(userUploadDir)) {
      try {
        for (const f of fs.readdirSync(userUploadDir)) {
          if (/\.(?:png|jpg|jpeg|webp|gif|bmp)$/i.test(f)) {
            const full = path.join(userUploadDir, f).replace(/\\/g, '/');
            const key = full.toLowerCase();
            if (!seen.has(key) && fs.existsSync(full)) {
              seen.add(key);
              list.push({ window: node.window, path: full });
            }
          }
        }
      } catch {}
    }

    const rows = corpus ? readCachedRowsForNode(corpus, node) : parseWindowRows(node.conversationId, node.window);
    for (const r of rows) {
      const hay = `${r.rawContent || ''}\n${r.argsRaw || ''}`;
      for (const m of hay.matchAll(imgRe)) {
        const rawPath = m[1] || m[2] || '';
        const clean = rawPath.replace(/\\\\/g, '/').replace(/\\/g, '/');
        const key = clean.toLowerCase();
        if (clean && !seen.has(key) && fs.existsSync(clean)) {
          seen.add(key);
          list.push({ window: node.window, path: clean });
        }
      }
    }
  }

  if (list.length === 0) return '';
  const recent = list.slice(-maxItems);
  return [
    '## 跨窗口涉及的图片原件路径索引（需要核对画面细节时必须用文件读取工具如 read_file / view_file 重读原图，切勿凭印象猜测）',
    ...recent.map((item) => `- \`[W${item.window}]\` \`${item.path}\``),
  ].join('\n');
}

const CJK_HINT_STOP = new Set([
  '我们', '你们', '他们', '咱们', '什么', '怎么', '怎样', '为何', '为什么', '那个', '这个', '哪些', '哪个',
  '以前', '之前', '以后', '之后', '刚才', '最近', '现在', '目前', '当时', '今天', '昨天', '前天',
  '是不是', '能不能', '有没有', '可不可', '会不会', '可以', '觉得', '感觉', '其实', '如果', '或者', '还是',
  '但是', '不过', '因为', '所以', '而且', '然后', '已经', '需要', '应该', '可能', '大概', '好像', '似乎',
  '一下', '一点', '一些', '看看', '说说', '想想', '查查', '记得', '讨论', '问题', '情况', '东西', '方面',
  '时候', '地方', '部分', '内容', '结果', '方法', '方案', '改动', '修改', '文件', '代码', '功能', '机制',
  '系统', '模型', '窗口', '会话', '历史', '继续', '处理', '直接', '顺便', '来着',
]);
const CJK_EDGE_PARTICLE_RE = /^[的了吗呢吧啊呀哦嘛着过把被让给在从向对跟和与或及也很都又再还就才只]|(?:[的了吗呢吧啊呀哦嘛着过])$/u;

export function extractIdentifierHints(chain, latestRequestText, corpus = null) {
  if (!latestRequestText || chain.length < 2) return '';
  const asciiTokens = new Set();
  for (const m of latestRequestText.matchAll(/[A-Za-z_][A-Za-z0-9_.-]{3,40}/g)) {
    const w = m[0];
    if (!/^(https?|file|true|false|null|void|this|that|with|from|into|json|markdown)$/i.test(w)) {
      asciiTokens.add(w);
    }
  }

  const quotedCjk = new Set();
  for (const m of latestRequestText.matchAll(/[“"「『《【]([^”"」』》】\r\n]{2,24})[”"」』》】]/gu)) {
    const q = m[1].trim();
    if (q && /\p{Script=Han}/u.test(q) && !CJK_HINT_STOP.has(q)) quotedCjk.add(q);
  }

  const hanRuns = /\p{Script=Han}/u.test(latestRequestText)
    ? [...latestRequestText.matchAll(/\p{Script=Han}{2,24}/gu)].map((m) => m[0])
    : [];

  if (asciiTokens.size === 0 && quotedCjk.size === 0 && hanRuns.length === 0) return '';

  const priorRows = [];
  for (let i = 0; i < chain.length - 1; i++) {
    const node = chain[i];
    const rows = corpus ? readCachedRowsForNode(corpus, node) : parseWindowRows(node.conversationId, node.window);
    for (const row of rows) {
      if (row.isHandoffSeed) continue;
      const hay = `${row.text || ''} ${row.brief || ''}`;
      if (hay.trim()) priorRows.push({ win: node.window, step: row.step, role: row.role, hay });
    }
  }
  if (priorRows.length === 0) return '';

  const probeCache = new Map();
  const probe = (term) => {
    if (probeCache.has(term)) return probeCache.get(term);
    let df = 0;
    let nonUserDf = 0;
    const refs = [];
    for (const r of priorRows) {
      if (r.hay.includes(term)) {
        df++;
        if (r.role !== 'user') nonUserDf++;
        const ref = `#W${r.win}:${r.step}`;
        if (refs.length < 3 && !refs.includes(ref)) refs.push(ref);
      }
    }
    const res = { df, nonUserDf, refs };
    probeCache.set(term, res);
    return res;
  };

  const candidates = [];
  const seenTerms = new Set();
  const pushCandidate = (term, info, priority) => {
    if (!term || seenTerms.has(term) || info.df === 0) return;
    seenTerms.add(term);
    candidates.push({ term, refs: info.refs, df: info.df, nonUserDf: info.nonUserDf, priority });
  };

  for (const q of quotedCjk) {
    const info = probe(q);
    if (info.df >= 1 && info.df <= 12) pushCandidate(q, info, 1);
  }

  for (const tok of asciiTokens) {
    const info = probe(tok);
    if (info.df >= 1) pushCandidate(tok, info, info.df <= 20 ? 2 : 4);
  }

  for (const run of hanRuns) {
    const cps = Array.from(run);
    const spans = [];
    for (let len = Math.min(4, cps.length); len >= 2; len--) {
      for (let s = 0; s + len <= cps.length; s++) {
        const term = cps.slice(s, s + len).join('');
        if (CJK_HINT_STOP.has(term) || CJK_EDGE_PARTICLE_RE.test(term)) continue;
        const info = probe(term);
        if (info.df >= 1 && info.df <= 5) {
          spans.push({ start: s, end: s + len, term, info });
        }
      }
    }
    if (!spans.length) continue;
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    const merged = [];
    for (const sp of spans) {
      let absorbed = false;
      for (const cur of merged) {
        if (sp.start >= cur.start && sp.end <= cur.end) {
          absorbed = true;
          break;
        }
        if (sp.start < cur.end && sp.end > cur.end && sp.end - cur.start <= 12) {
          const extTerm = cps.slice(cur.start, sp.end).join('');
          if (!CJK_EDGE_PARTICLE_RE.test(extTerm)) {
            const extInfo = probe(extTerm);
            if (extInfo.df >= 1 && extInfo.df <= 5) {
              cur.end = sp.end;
              cur.term = extTerm;
              cur.info = extInfo;
              absorbed = true;
              break;
            }
          }
        }
      }
      if (!absorbed) merged.push({ ...sp });
    }
    for (const m of merged) {
      if (CJK_HINT_STOP.has(m.term)) continue;
      // Prefer rare proper nouns that appeared in prior assistant/tool records (not already listed in .users.md)
      const prio = m.info.nonUserDf > 0 ? 3 : 5;
      pushCandidate(m.term, m.info, prio);
    }
  }

  if (candidates.length === 0) return '';
  candidates.sort(
    (a, b) =>
      a.priority - b.priority ||
      Array.from(b.term).length - Array.from(a.term).length ||
      a.df - b.df
  );

  const lines = ['## 请求词条跨旧窗定位指针（可用 history read 直接查原文）'];
  for (const c of candidates.slice(0, 10)) {
    lines.push(`- \`${c.term}\`：${c.refs.map((r) => `\`${r}\``).join('、')}`);
  }
  return lines.join('\n');
}

function cutMultilineWithNote(text, maxChars, maxLines, ref) {
  const clean = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!clean) return '';
  let sliced = clean;
  let truncated = false;
  if (sliced.length > maxChars) {
    sliced = sliceUtf16Safe(sliced, 0, maxChars);
    truncated = true;
  }
  const lines = sliced.split('\n');
  if (lines.length > maxLines) {
    sliced = lines.slice(0, maxLines).join('\n');
    truncated = true;
  }
  if (!truncated) return sliced;
  return `${sliced}\n\n> （以上已截断：原文共 ${clean.length} 字，此处显示前 ${sliced.length} 字；续读完整原文请调用 \`exp_relay/history\` \`action: "read", ref: "${ref}", offset: ${sliced.length}\`）`;
}

function collectLineageArtifacts(convId) {
  const chain = resolveLineageChain(convId);
  const corpus = new Corpus({ base: convId });
  const { revokeList } = readRevokes(convId);
  const revokeReasonByKey = new Map();
  const shorten = cachedDirectoryShortener();
  for (const r of revokeList) {
    const msg = (r.quote ? '仅涉及“' + r.quote + '” · ' : '') + (r.reason || '请检查后续原话') + ' · ref=' + shorten(r.byRef);
    revokeReasonByKey.set(r.target, [revokeReasonByKey.get(r.target), msg].filter(Boolean).join(' / '));
  }
  const sourceIssues = [];
  if (chain[0]?.parentId) sourceIssues.push('主链上游未全部展开，请核对更早窗口和所属分支。');
  if (chain[0]?.legacyPrefix) sourceIssues.push('这里只列当前接力链。旧分支可用 history windows 单独核对。');

  const allTurns = [];
  const visible = [];
  const writtenFilesMap = new Map();
  const readFilesMap = new Map();
  const currentWindowActions = [];
  let curTurn = null;

  for (let i = 0; i < chain.length; i++) {
    const node = chain[i];
    let source;
    try {
      source = corpus.window(node.conversationId);
      if (source.issues.length || source.gaps.length || source.compactOnly) {
        sourceIssues.push(
          'W' +
            node.window +
            ' · ' +
            (source.compactOnly ? '仅简版 · ' : '') +
            source.issues.length +
            ' 处解析提示，' +
            source.gaps.length +
            ' 段空号。可按源会话复查。'
        );
      }
    } catch (e) {
      if (e.code === 'CHANGING_LOG') throw e;
      sourceIssues.push('W' + node.window + ' · 无法固定版本 ' + e.message);
      if (e.code === 'OUT_OF_SCOPE') throw e;
    }
    const rows = source?.parsed ?? parseWindowRows(node.conversationId, node.window);
    for (const r of rows) {
      const field = r.role !== 'tool' ? 'text' : r.tool === 'task_result' ? 'terminal' : 'output';
      const stable = source ? shorten(idOf(node.conversationId, r.step, field, source.rows.get(r.step).rev)) : null;
      if (r.role === 'user' && r.isHuman) {
        curTurn = {
          kind: 'user',
          body: originalRequestBody(r.rawContent) ?? r.text,
          media: r.media,
          stable,
          window: node.window,
          step: r.step,
          ref: `W${node.window}:${r.step}`,
          createdAt: r.createdAt || '',
          text: r.text,
          revokedReason: revokeReasonByKey.get(`W${node.window}:${r.step}`) || '',
          replies: [],
          toolCount: 0,
        };
        allTurns.push(curTurn);
        visible.push(curTurn);
      } else if (r.role === 'assistant' && r.text) {
        const reply = {
          kind: 'assistant',
          stable,
          window: node.window,
          step: r.step,
          ref: `W${node.window}:${r.step}`,
          createdAt: r.createdAt || '',
          text: r.text,
          body: r.visibleContent ?? r.text,
          isFinalReply: Boolean(r.isFinalReply),
          isRelayFarewell: Boolean(r.isRelayFarewell),
        };
        visible.push(reply);
        if (curTurn) curTurn.replies.push(reply);
      } else if (r.role === 'tool' && !r.isSelfReferential) {
        if (curTurn) curTurn.toolCount++;
        for (const p of r.writtenPaths || []) {
          const norm = p.replace(/\\/g, '/');
          writtenFilesMap.delete(norm);
          writtenFilesMap.set(norm, `W${node.window}:${r.step}`);
        }
        for (const p of r.readPaths || []) {
          const norm = p.replace(/\\/g, '/');
          const prev = readFilesMap.get(norm);
          readFilesMap.set(norm, {
            count: (prev?.count || 0) + 1,
            lastRef: `W${node.window}:${r.step}`,
            lastWin: node.window,
            lastStep: r.step,
          });
        }
        if (i === chain.length - 1) {
          currentWindowActions.push({ ...r, window: node.window, stable });
        }
      }
    }
  }

  const latestTurn = allTurns.length > 0 ? allTurns[allTurns.length - 1] : null;
  const finalRepliesInLatest = latestTurn
    ? latestTurn.replies.filter((rep) => rep.isFinalReply && !rep.isRelayFarewell)
    : [];
  const latestNeedsAnswer = Boolean(latestTurn) && finalRepliesInLatest.length === 0;

  return {
    chain,
    corpus,
    allTurns,
    visible,
    latestTurn,
    latestNeedsAnswer,
    writtenFilesMap,
    readFilesMap,
    currentWindowActions,
    sourceIssues,
  };
}

export function assembleWindowSeedPrompt(
  convId,
  { nextConvId = '', handoffPath = '', isMidTurn = true, continuationPaths = [], userPaths = [], notesPaths = [], artifacts } = {}
) {
  const { chain, latestTurn, latestNeedsAnswer } = artifacts ?? collectLineageArtifacts(convId);
  const curWindowNum = chain[chain.length - 1]?.window || chain.length || 1;
  const nextWindowNum = curWindowNum + 1;
  const normHandoff = String(handoffPath || '').replace(/\\/g, '/');
  const fileName = normHandoff ? path.posix.basename(normHandoff) : `handoff-to-w${nextWindowNum}.md`;
  const fileLink = normHandoff ? `[${fileName}](file:///${normHandoff.replace(/^\/+/, '')})` : `\`${fileName}\``;
  const idHint = nextConvId ? `（\`${nextConvId}\`）` : '';

  const idle = !isMidTurn && !latestNeedsAnswer;
  const dual = notesPaths.length > 0;
  const statusNote = idle
    ? '旧窗已结束本轮，请等待用户新指示，不恢复旧计划'
    : !latestTurn
      ? ''
      : latestNeedsAnswer
        ? '旧窗口尚未正式回答或处理完此请求，读完交接文档后请直接回答或处理'
        : '旧窗口已在处理或回应此请求，读后先核对新要求及实际进展再决定是否继续';

  const lines = [
    HANDOFF_HEADER_MARKER,
    '',
    `> ↪ 已从 **第 ${curWindowNum} 窗口**（\`${convId}\`）接力至 **第 ${nextWindowNum} 窗口**${idHint} · 交接文档 ${fileLink}`,
    userPaths.length
      ? `> **首步必做** 用 read_file 或 view_file 读完对话记录、用户原话和前任笔记及各自续页。可并行，超出调用数时分批。以新用户消息为准，旧计划不能自行授权。对话第 1 页：\`${normHandoff}\``
      : dual
      ? `> **首步必做** 同一轮用文件读取工具（read_file / view_file）分别完整读取原始记录和前任笔记，含下方所有续页。文件中的计划仅作参考。新用户消息优先。原始记录路径 ${normHandoff}`
      : normHandoff
        ? `> **首步必做**：请第一步调用文件读取工具（\`read_file\` / \`view_file\`，路径 \`"${normHandoff}"\`）完整读取上述交接文档，核对结构化交接简报、磁盘实时行号片段与最近多轮完整对话原话；**严禁跳过读取直接作答或盲目重跑旧命令**。`
        : '> **注意**：请先通过 `exp_relay/state_read` 与 `exp_relay/history` 核对前序窗口进度。',
    ...(continuationPaths.length
      ? [
          userPaths.length
            ? `> **对话与工作记录共 ${continuationPaths.length + 1} 页**（第 1 页见上，请一并读完下列续页）：`
            : `> **原始记录共 ${continuationPaths.length + 1} 页**。上方文件是第一页，请读完下列续页。`,
          ...continuationPaths.map((p, i) => `> ${userPaths.length ? '对话' : ''}第 ${i + 2} 页：\`${p.replace(/\\/g, '/')}\``),
        ]
      : []),
    ...userPaths.map((p, i) => `> 用户原话第 ${i + 1} 页：\`${p.replace(/\\/g, '/')}\``),
    ...notesPaths.map((p, i) =>
      userPaths.length
        ? `> 前任笔记第 ${i + 1} 页：\`${p.replace(/\\/g, '/')}\``
        : '> 前任笔记' + (i ? '续页 ' + (i + 1) : '') + ' ' + p.replace(/\\/g, '/')
    ),
    idle
      ? '> 这是手动换窗。上一轮已结束，读完后简短确认并待命，不执行文档中的历史计划。'
      : '> 读完后核对最新请求与实际结果。存疑时用 history read 和 context=users 查原话及后续。旧提案不能自行变成新任务，不重做已完成的操作。',
  ];

  if (latestTurn) {
    const latestTs = formatLocalTimestamp(latestTurn.createdAt);
    lines.push(
      '',
      `## 最新用户请求（原话，\`#${latestTurn.ref}\`${latestTs ? ' · ' + latestTs : ''}${latestTurn.stable ? ' · ref=' + latestTurn.stable : ''}｜${statusNote}）`,
      userPaths.length ? requestPreview(latestTurn) : cutMultilineWithNote(latestTurn.text, 1600, 45, latestTurn.ref)
    );
  }

  return lines.join('\n');
}

export function prepareRelayDocuments(
  convId,
  { isMidTurn = true, config = loadConfig(), nextConvId = '', includeSnippets = true } = {}
) {
  const artifacts = collectLineageArtifacts(convId);
  const idle = !isMidTurn && !artifacts.latestNeedsAnswer;
  const handoffText = assembleHandoff(convId, { isMidTurn, config, nextConvId, artifacts, separateNotes: true });
  const body = renderTaskStateHome(convId, includeSnippets, { idle, handoff: true });
  const notesText = [
    '# 交接笔记 · ' + convId,
    '前任笔记仅供核对。当前用户要求优先。引用的项目文件以现有版本为准。' +
      (idle ? ' 手动换窗，上轮已结束，请等待用户新指示。' : ''),
    body || '本窗没有可用笔记。请根据原始记录核实进度，不凭空推定已经完成。',
  ].join('\n\n');
  return {
    handoffText,
    usersText: userChronology(artifacts),
    notesText,
    seed: (paths) => assembleWindowSeedPrompt(convId, { ...paths, isMidTurn, nextConvId, artifacts }),
  };
}

export function assembleHandoff(
  convId,
  { isMidTurn = true, config = loadConfig(), nextConvId = '', separateNotes = false, artifacts } = {}
) {
  const material = artifacts ?? collectLineageArtifacts(convId);
  const {
    chain,
    corpus,
    allTurns,
    latestTurn,
    latestNeedsAnswer,
    writtenFilesMap,
    readFilesMap,
    currentWindowActions,
    sourceIssues,
  } = material;
  const curWindowNum = chain[chain.length - 1]?.window || chain.length || 1;
  const nextWindowNum = curWindowNum + 1;

  const stateEntries = readStateEntries(convId, true);
  const hasState = stateEntries.length > 0;
  const grouped = groupTasks(stateEntries);
  const hasCompletedHistory = grouped.some((t) => t.status === 'done' || t.status === 'superseded');

  const idHint = nextConvId ? `，新窗口会话 ID：\`${nextConvId}\`` : '';
  const idle = !isMidTurn && !latestNeedsAnswer;
  const stateSection = separateNotes ? '' : renderTaskStateHome(convId, true, { idle });
  const mediaSection = extractMediaPathsAcrossLineage(chain, 25, corpus);
  const hintsSection = extractIdentifierHints(chain, latestTurn?.text || '', corpus);

  const recentWritten = [...writtenFilesMap.entries()].slice(-(config.recentFilesLimit || 15));
  const recentRead = [...readFilesMap.entries()]
    .filter(([p]) => !writtenFilesMap.has(p))
    .sort((a, b) => b[1].lastWin - a[1].lastWin || b[1].lastStep - a[1].lastStep)
    .slice(0, config.recentReadFilesLimit || 12);

  const fileParts = [];
  if (recentWritten.length > 0 || recentRead.length > 0) {
    fileParts.push('## 文件工作集（已修改文件 + 近期重点阅读参考文档）');
    if (recentWritten.length > 0) {
      fileParts.push('### 已写入 / 修改的文件');
      for (const [p, ref] of recentWritten) {
        fileParts.push(`- \`${p}\`（最后修改 \`#${ref}\`）`);
      }
    }
    if (recentRead.length > 0) {
      fileParts.push('### 近期重点阅读的参考文档（讨论/排查依据，按需局部回读）');
      for (const [p, info] of recentRead) {
        fileParts.push(`- \`${p}\`（读过 ${info.count} 次，最近 \`#${info.lastRef}\`）`);
      }
    }
  }
  const fileSection = fileParts.join('\n');

  const buildVariant = ({
    dialogueTurnLimit,
    userCharCap,
    replyCharCap,
    msgLineCap,
    trailLimit,
    trailCharCap,
    includeActions,
  }) => {
    const opening = [
      `${HANDOFF_HEADER_MARKER}（第 ${curWindowNum} 窗口 → 第 ${nextWindowNum} 窗口交接档案）`,
      '',
      `> 源会话：\`${convId}\`${idHint}｜前序共 ${curWindowNum} 个窗口已封存为只读档案。`,
      separateNotes
        ? '> 全链用户原话见 handoff-to-w' + nextWindowNum + '.users.md，前任判断见 handoff-to-w' + nextWindowNum + '.notes.md。请按引导核对全部续页和最新要求。'
        : '> 笔记由前任整理，决定和条件以原始发言及实际结果为准。',
      '> 优先复制带版本的 ref 给 history read。context=users 可看前后真人发言。旧编号仅在所属分支内有效。收到新消息时以本次要求为准。',
      ...sourceIssues.map((s) => '> ' + s),
      idle
        ? '> 3. **当前状态**：手动换窗，上一轮已结束。请简短确认后待命，不执行旧计划。'
        : !hasState
          ? '> 3. **注意**：上一窗口未留下手动状态记录，行动前请重点核对下方对话与最近动作。'
          : latestNeedsAnswer
            ? `> 3. **当前状态**：用户最新消息 \`#${latestTurn.ref}\` 在旧窗口尚无正式答复。先核对进展和已完成的工具操作，再处理尚未完成的部分。`
            : isMidTurn
              ? '> 3. **当前状态**：上一窗口在执行中途到达换窗线切入本窗口，请核对最新原话、前任笔记和验收条件后继续推进；遇到需用户拍板的取舍照常询问。'
              : '> 3. **当前状态**：上一窗口已回复完最新消息，核对无误后简短告知并等待用户下一条指示。',
    ].join('\n');

    const windowTurns = allTurns.slice(-dialogueTurnLimit);
    const windowStartIdx = Math.max(0, allTurns.length - dialogueTurnLimit);
    const dialogueBlocks = [];
    if (!separateNotes && windowTurns.length > 0) {
      dialogueBlocks.push(`## 最近完整对话滑窗（最近 ${windowTurns.length} 轮人机交互原文，旧→新，保留原始分段）`);
      for (const t of windowTurns) {
        const revTag = t.revokedReason ? ` ⚠️【原话涉及后续变更，核对范围 · ${t.revokedReason}】` : '';
        const turnTs = formatLocalTimestamp(t.createdAt);
        dialogueBlocks.push(
          `### 👤 用户（\`#${t.ref}\`${turnTs ? ' · ' + turnTs : ''}）${t.stable ? ' ref=' + t.stable : ''}${revTag}\n${cutMultilineWithNote(
            t.text,
            userCharCap,
            msgLineCap,
            t.ref
          )}`
        );
        if (t.replies.length === 0) {
          dialogueBlocks.push('> *（旧窗口尚未回复此消息即触发换窗，待本窗口直接回应）*');
        } else {
          const finals = t.replies.filter((r) => r.isFinalReply && !r.isRelayFarewell);
          const midSyncs = t.replies.filter((r) => !r.isFinalReply && !r.isRelayFarewell);
          const farewell = t.replies.filter((r) => r.isRelayFarewell);
          if (finals.length > 0) {
            const rep = finals[finals.length - 1];
            const repTs = formatLocalTimestamp(rep.createdAt);
            dialogueBlocks.push(
              `### 🤖 助手回复（\`#${rep.ref}\`${repTs ? ' · ' + repTs : ''}）${rep.stable ? ' ref=' + rep.stable : ''}\n${cutMultilineWithNote(
                rep.text,
                replyCharCap,
                msgLineCap + 15,
                rep.ref
              )}`
            );
          } else if (midSyncs.length > 0) {
            const ms = midSyncs[midSyncs.length - 1];
            const msTs = formatLocalTimestamp(ms.createdAt);
            dialogueBlocks.push(`> *🤖 \`#${ms.ref}\`${msTs ? ' · ' + msTs : ''} 助手中途进度同步（尚未给出最终回答）：${clip(ms.text, 300)}*`);
          }
          if (farewell.length > 0) {
            const fw = farewell[farewell.length - 1];
            const fwTs = formatLocalTimestamp(fw.createdAt);
            const tag = finals.length === 0 ? '换窗过渡招呼（本轮尚未给出最终回答）' : '换窗过渡招呼';
            dialogueBlocks.push(`> *🤖 \`#${fw.ref}\`${fwTs ? ' · ' + fwTs : ''} ${tag}：${clip(fw.text, 240)}*`);
          }
        }
      }
    }
    const dialogueSection = separateNotes
      ? renderDialogue(material, dialogueTurnLimit)
      : dialogueBlocks.join('\n\n');

    // The legacy single-document interface keeps its compact trail.
    // The worker sends the complete, separately paged user chronology.
    const originTurn = !separateNotes && allTurns.length > 0 && windowStartIdx > 0 ? allTurns[0] : null;
    const earlierTurns = !separateNotes && windowStartIdx > 1 ? allTurns.slice(1, windowStartIdx) : [];
    const shownTrail = earlierTurns.slice(-trailLimit);
    const droppedTrail = earlierTurns.length - shownTrail.length;
    const trailLines = [];
    if (shownTrail.length > 0) {
      trailLines.push('## 更早用户发言原话记录（旧→新，无正则筛漏，可按编号查全文）');
      if (droppedTrail > 0) {
        trailLines.push(`（更早还有 ${droppedTrail} 条用户发言未展开，可用 \`exp_relay/history\` \`action: "search", role: "user"\` 检索）`);
      }
      for (const r of shownTrail) {
        const flatOrTrim = r.text.replace(/\r\n/g, '\n').replace(/\n{2,}/g, ' ⏎ ').trim();
        const body =
          flatOrTrim.length > trailCharCap
            ? `${sliceUtf16Safe(flatOrTrim, 0, trailCharCap)}…（共 ${r.text.length} 字，查 \`history read ref="${r.ref}"\`）`
            : flatOrTrim;
        const rTs = formatLocalTimestamp(r.createdAt);
        const tsTag = rTs ? ` [${rTs}]` : '';
        if (r.revokedReason) {
          trailLines.push(`- \`#${r.ref}\`${tsTag} ${body} ${r.stable ? 'ref=' + r.stable : ''} ⚠️ *（有变更 · ${r.revokedReason}）*`);
        } else {
          trailLines.push(`- \`#${r.ref}\`${tsTag} ${body}${r.stable ? ' ref=' + r.stable : ''}`);
        }
      }
    }
    const trailSection = trailLines.join('\n');

    let actionSection = '';
    if (includeActions && currentWindowActions.length > 0) {
      const recentActions = currentWindowActions.slice(-config.recentActionsLimit);
      const droppedActions = currentWindowActions.length - recentActions.length;
      actionSection = [
        '## 上一窗口最近工具动作（旧→新）',
        ...(droppedActions > 0
          ? [
              `（列表已截断：仅显示最近 ${recentActions.length} 条，更早还有 ${droppedActions} 个动作未列出；判断某步是否已做过请先用 exp_relay/history search 查询，切勿因未列出而重做）`,
            ]
          : []),
        ...recentActions.map(
          (a) =>
            `- \`#W${a.window}:${a.step}\` **${a.tool}**${a.stable ? ' ref=' + a.stable : ''}${a.brief ? ` ${a.brief}` : ''}${
              a.isError ? '（失败）' : ''
            }：${clip(a.text, 140)}`
        ),
      ].join('\n');
    }

    let originSection = '';
    if (originTurn) {
      const originTs = formatLocalTimestamp(originTurn.createdAt);
      const originMeta = `\`#${originTurn.ref}\`${originTs ? ' · ' + originTs : ''}`;
      if (hasCompletedHistory && allTurns.length > 8) {
        originSection = `## 会话最初起点备查（${originMeta}，早期任务已完结翻篇，当前主线以前方进行中任务与最近对话为准）\n- ${clip(
          originTurn.text,
          260
        )}（如需查早期背景可调 \`history read ref="${originTurn.ref}"\`）`;
      } else {
        originSection = `## 任务起点（首条原始请求原话，${originMeta}）\n> 注：请分清项目、版本和变更范围，保留仍适用的限定条件。\n\n${cutMultilineWithNote(
          originTurn.text,
          1800,
          45,
          originTurn.ref
        )}`;
      }
    }

    if (originSection && originTurn?.stable) originSection += '\n原始出处 ref=' + originTurn.stable;
    if (originSection && originTurn?.revokedReason) originSection += '\n有后续变更 · ' + originTurn.revokedReason;
    const joinParts = (...parts) => parts.filter((p) => p && p.trim()).join('\n\n');
    return joinParts(
      opening,
      stateSection,
      dialogueSection,
      fileSection,
      mediaSection,
      actionSection,
      hintsSection,
      trailSection,
      originSection
    );
  };

  const maxBytes = Number(config.handoffMaxBytes) || 40000;
  const maxLines = Number(config.handoffMaxLines) || 720;
  const presets = [
    {
      dialogueTurnLimit: config.recentDialogueTurns || 5,
      userCharCap: 2400,
      replyCharCap: 3200,
      msgLineCap: 65,
      trailLimit: config.requestTrailLimit || 30,
      trailCharCap: 420,
      includeActions: true,
    },
    {
      dialogueTurnLimit: 4,
      userCharCap: 2000,
      replyCharCap: 2400,
      msgLineCap: 50,
      trailLimit: 20,
      trailCharCap: 300,
      includeActions: true,
    },
    {
      dialogueTurnLimit: 3,
      userCharCap: 1600,
      replyCharCap: 1800,
      msgLineCap: 40,
      trailLimit: 14,
      trailCharCap: 220,
      includeActions: false,
    },
    {
      dialogueTurnLimit: 2,
      userCharCap: 1200,
      replyCharCap: 1400,
      msgLineCap: 32,
      trailLimit: 8,
      trailCharCap: 160,
      includeActions: false,
    },
  ];

  if (separateNotes) return buildVariant(presets[0]);
  for (const p of presets) {
    const candidate = buildVariant(p);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes && candidate.split('\n').length <= maxLines) {
      return candidate;
    }
  }
  return buildVariant(presets[presets.length - 1]);
}
