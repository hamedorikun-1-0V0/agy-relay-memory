// node --test tests/harnesskg-enhancements.test.mjs — isolated sandbox tests for HarnessKG-inspired 4 modules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const pkgBase = fs.existsSync(fileURLToPath(new URL('../packages/exp-relay/core.mjs', import.meta.url)))
  ? '../packages'
  : '..';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-harnesskg-enh-'));
process.env.AGY_HOME = path.join(root, 'agy');
process.env.AGY_RELAY_STATE_DIR = path.join(root, 'relay');
process.env.AGY_HISTORY_STATE_DIR = path.join(root, 'history');
process.env.AGY_HISTORY_DECISION_ENABLED = 'off';

const core = await import(`${pkgBase}/exp-relay/core.mjs`);
const relayMcp = await import(`${pkgBase}/exp-relay/relay-mcp.mjs`);
const { history } = await import(`${pkgBase}/exp-relay/history/chain.mjs`);
const { Corpus, idOf } = await import(`${pkgBase}/exp-relay/history/records.mjs`);
const idxMod = await import(`${pkgBase}/chat-history-mcp/index-linked.mjs`);
const searchMod = await import(`${pkgBase}/chat-history-mcp/search-linked.mjs`);

test.after(() => {
  if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('agy-harnesskg-enh-')) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const stamp = '2026-12-29T00:00:00Z';
const ask = (text) => ({
  type: 'USER_INPUT',
  source: 'USER_EXPLICIT',
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
});
const reply = (content, tool_calls = []) => ({
  type: 'PLANNER_RESPONSE',
  content,
  tool_calls,
});
const toolOut = (output) => ({
  type: 'GENERIC',
  source: 'TOOL',
  output,
});
const seedNotice = () => ask(`${core.HANDOFF_HEADER_MARKER}\nseed-card`);

function writeWindow(entries, parentId = null) {
  const id = randomUUID();
  const win = parentId ? core.loadSessionMeta(parentId).window + 1 : 1;
  core.saveSessionMeta(id, { window: win, parentId, isSubagent: false, hasExpRelayMcp: true });
  const logs = core.getTranscriptPaths(id);
  fs.mkdirSync(logs.dir, { recursive: true });
  fs.writeFileSync(
    logs.full,
    entries.map((e, step_index) => JSON.stringify({ step_index, created_at: stamp, ...e })).join('\n') + '\n',
    'utf8'
  );
  return id;
}

const textRev = (id, step) => {
  const w = new Corpus().window(id);
  return idOf(id, step, 'text', w.rows.get(step).rev);
};

test('Module 1: state.jsonl array merging, item-level revoke, open_questions, envelope folding & 4 notes.md fixes', async () => {
  const anchorFile = path.join(root, 'giant-anchor.json');
  const giantSingleLine = '{"key":"UNIQUE_ANCHOR_NEEDLE","payload":"' + 'X'.repeat(900) + '"}';
  fs.writeFileSync(anchorFile, `{\n${giantSingleLine}\n}\n`, 'utf8');

  const w1 = writeWindow([
    ask('请保留原文并采用双轨架构。'),
    reply('好的，开始第一阶段。', [{ name: 'read_file', args: { Path: anchorFile } }]),
    toolOut('ok'),
    ask('补充要求：输出统一简体中文。'),
    reply('收到。'),
  ]);

  // Inject a legacy single-string state.jsonl entry first to verify 100% backward compatibility
  const w1StatePath = path.join(core.sessionDirOf(w1), 'state.jsonl');
  fs.mkdirSync(path.dirname(w1StatePath), { recursive: true });
  fs.writeFileSync(
    w1StatePath,
    JSON.stringify({
      seq: 1,
      ts: Date.now() - 5000,
      window: 1,
      task_id: 'mem-arch',
      title: '记忆架构演进',
      status: 'in_progress',
      text: '旧版单字符串笔记',
      through: 2,
      dead_ends: '直接篡改 SQLite step_payload 会破坏偏移（#W1:2）。',
    }) + '\n',
    'utf8'
  );

  // Append structured array items in W1 (including repeated ref in same item & Markdown heading in text & barely-over-2400 text)
  const barelyOver2400 = '## 阶段小结\n1. 第一项\n' + '甲'.repeat(2430); // 2445 chars (< 2400 + 220), must NOT cut a dumb hole!
  await relayMcp.handleToolCall('state_append', {
    conversation_id: w1,
    task_id: 'mem-arch',
    title: '记忆架构演进',
    status: 'in_progress',
    text: barelyOver2400,
    confirmed_decisions: [
      '保留原文并采用双轨架构（#W1:0，复核 #W1:0）。',
      '输出统一使用简体中文（#W1:3）。',
    ],
    dead_ends: [
      '直接篡改 SQLite step_payload 会破坏偏移（#W1:2）', // duplicate without trailing period -> must dedup!
      'active 窗口调 budget 会撞上 log_behind_database（#W1:2）。',
    ],
    open_questions: ['32K 提速 4.5% 但 16K 慢 0.2ms 的反常现象待解释（#W1:2）'],
    next_step: '进入 W2 验证跨窗增量合并',
  });
  core.saveSessionMeta(w1, { relayedToId: 'pending', relayedAt: Date.now() });

  const w2 = writeWindow(
    [
      seedNotice(),
      ask('双轨架构先改成单轨直通吧，其他不变。'),
      reply('已按新指示调整。'),
    ],
    w1
  );
  core.saveSessionMeta(w1, { relayedToId: w2, relayedAt: Date.now() });

  // Revoke W1:0 ("双轨架构") in W2:1; W1:3 ("简体中文") must remain untainted!
  await relayMcp.handleToolCall('decision_revoke', {
    conversation_id: w2,
    target: textRev(w1, 0),
    by_step: 1,
    quote: '采用双轨架构',
    reason: '改为单轨直通',
  });

  // In W2, pass 12 MORE dead_ends (total = 2 from W1 + 12 from W2 = 14 > 12 -> triggers pure-code envelope!)
  // WITHOUT repeating W1's dead_ends or W1's open_questions!
  const manyDeadEnds = Array.from({ length: 12 }, (_, i) => `新排除死胡同 #${i + 1}：方案变体_${i + 1} 实测失败`);
  await relayMcp.handleToolCall('state_append', {
    conversation_id: w2,
    task_id: 'mem-arch',
    title: '记忆架构演进',
    status: 'in_progress',
    text: '## W2 进展\n- 新增排除项并核验包络折叠',
    confirmed_decisions: ['改为单轨直通架构（#W2:1）。'],
    dead_ends: manyDeadEnds,
    open_questions: ['超长帖 100 窗后 .users.md 的注意力稀释拐点在哪？'],
    next_step: '运行完整回归套件',
    anchors: [{ path: anchorFile, match: '"UNIQUE_ANCHOR_NEEDLE"', note: '检查超长单行截断' }],
  });

  const home = core.renderTaskStateHome(w2, true, { idle: false, handoff: true });

  // (1) No `。；` double-punctuation concatenation anywhere!
  assert.ok(!home.includes('。；'), 'Must not flatten arrays with 。； concatenation');

  // (2) Fix #1: 2445-char text (< 2620 threshold) must NOT insert negative-savings truncation notice
  assert.ok(!home.includes('UTF-16 码元未展开'), 'Barely-over-2400 text must not trigger negative-savings middle cut');

  // (3) Fix #2: Markdown headings in `text` must render indented on next line instead of `· ## `
  assert.ok(!home.includes('· ## '), 'Markdown heading in text must not be glued inline after bullet dot');
  assert.ok(home.includes('  - 本次记录：\n    ## W2 进展'), 'Multiline Markdown note must indent cleanly');

  // (4) Fix #3: Duplicate `#W1:0` in first decision item must only emit its ref link once on that line
  const w1Step0Short = textRev(w1, 0).slice(0, 8);
  const linkLinesForW10 = home.split('\n').filter((l) => l.includes('决定出处') && l.includes(`${w1Step0Short}#0`));
  assert.equal(linkLinesForW10.length, 1);
  assert.equal(linkLinesForW10[0].split(`${w1Step0Short}#0`).length - 1, 1, 'Repeated ref in same item must be deduplicated');

  // (5) Item-level revoke accuracy: W1:0 decision flagged as changed, W1:3 & W2:1 decisions NOT flagged as changed!
  const lines = home.split('\n');
  const dec0Line = lines.find((l) => l.includes('保留原文并采用双轨架构'));
  const dec1Line = lines.find((l) => l.includes('输出统一使用简体中文'));
  const dec2Line = lines.find((l) => l.includes('改为单轨直通架构'));
  assert.ok(dec0Line?.includes('引用原话有变更'), 'Revoked item must carry change warning');
  assert.ok(dec1Line && !dec1Line.includes('引用原话有变更'), 'Unrevoked sibling decision from W1 must survive and stay clean');
  assert.ok(dec2Line && !dec2Line.includes('引用原话有变更'), 'New W2 decision must stay clean');

  // (6) Pure-code size envelope: 14 deduplicated dead_ends (> 12) folds earliest 4 and shows latest 10!
  assert.ok(home.includes('前任记录的否决或失败条件（按条目合并，共 14 条）'), 'Must merge 2 W1 + 12 W2 dead_ends without losing W1 or duplicating');
  assert.ok(home.includes('另有较早 4 条已按容量包络折叠'), 'Must fold earliest 4 items via pure-code size envelope');
  assert.ok(home.includes('新排除死胡同 #12'), 'Latest items must remain expanded');

  // (7) open_questions preserved across W1 + W2 without becoming tasks, and explicit `[]` clears them
  assert.ok(home.includes('未解疑问（仅留线索，不自动转为待办，共 2 条）'), 'open_questions must accumulate across W1 and W2');
  assert.ok(home.includes('32K 提速 4.5% 但 16K 慢 0.2ms') && home.includes('注意力稀释拐点'));

  // (8) Fix #4: Giant 900+ char single-line JSON anchor is capped at 320 chars
  assert.ok(home.includes('单行共 ') && home.includes('字符，已截断'), 'Overlong single-line JSON anchor must be width-capped');

  // Explicit clear `open_questions: []` clears the open_questions drawer
  await relayMcp.handleToolCall('state_append', {
    conversation_id: w2,
    task_id: 'mem-arch',
    title: '记忆架构演进',
    status: 'in_progress',
    text: '疑问已解答清空',
    open_questions: [],
    next_step: '收尾',
  });
  const homeAfterClear = core.renderTaskStateHome(w2, false);
  assert.ok(!homeAfterClear.includes('注意力稀释拐点'), 'Explicit empty array [] must clear open_questions');
});

test('Module 2: chain.mjs CJK 2-gram matching & in-memory IDF Tier-1 / Tier-2 soft fallback', () => {
  const w1 = writeWindow([
    ask('我们先看普通配置'),
    reply('在旧窗口里详细推演了「七闪灵装的判定」与钢丝折射轨迹，错误码 E_CUDA_WARP_77。'),
    reply('另一处无关普通配置说明'),
    reply('又一处普通配置说明'),
  ]);
  const w2 = writeWindow(
    [
      seedNotice(),
      ask('继续检查普通配置'),
      reply('普通配置一切正常。'),
    ],
    w1
  );

  // (a) CJK >=3 chars run "七闪灵装判定" matches "七闪灵装的判定" in W1:1 via CJK 2-grams!
  const cjkRes = history(w2, { action: 'search', query: '七闪灵装判定' });
  assert.ok(cjkRes.includes('#W1:1'), 'CJK 2-gram must match across inserted particle 的');

  // (b) Multi-term query where 1 synonym differs ("E_CUDA_WARP_77 钢丝 阈值" -> "阈值" absent, but high-IDF "E_CUDA_WARP_77" & "钢丝" hit!)
  const softRes = history(w2, { action: 'search', query: 'E_CUDA_WARP_77 钢丝 阈值' });
  assert.ok(softRes.includes('#W1:1'), 'Smart search must soft-fallback to high-IDF partial match instead of returning 0 hits');
  assert.ok(softRes.includes('部分匹配 2/3'), 'Soft fallback hit must explicitly badge partial term count');

  // (c) Explicit match="all" remains strictly all-terms (0 hits when "阈值" is absent)
  const strictAll = history(w2, { action: 'search', query: 'E_CUDA_WARP_77 钢丝 阈值', match: 'all' });
  assert.ok(strictAll.includes('未找到匹配项'), 'Explicit match="all" must remain strict');

  // (d) match="any" ranks rare high-IDF hit (W1:1 matching E_CUDA_WARP_77 + 普通配置) above newer low-IDF noise (W2:2 matching only 普通配置)
  const anyRes = history(w2, { action: 'search', query: 'E_CUDA_WARP_77 普通配置', match: 'any' });
  assert.ok(anyRes.indexOf('#W1:1') < anyRes.indexOf('#W2:2'), 'match="any" must rank high-IDF rare match ahead of newer common-word noise');
});

test('Module 3: handoff.mjs extractIdentifierHints extracts quoted & low-df merged Chinese proper nouns', () => {
  const w1 = writeWindow([
    ask('帮我整理第一卷设定'),
    reply('已归档术式细节：其中七闪灵装使用七根钢丝散开控制，而超电磁炮量产型在妹妹篇登场。'),
    reply('补充：七闪灵装对场地的反射角有特殊要求。'),
  ]);
  const w2 = writeWindow(
    [
      seedNotice(),
      ask('把前面聊过的七闪灵装和「超电磁炮量产型」以及 handoff_router.mjs 改一下'),
    ],
    w1
  );

  const docs = core.prepareRelayDocuments(w2, { nextConvId: randomUUID(), includeSnippets: false });
  assert.ok(docs.handoffText.includes('## 请求词条跨旧窗定位指针'), 'Must emit cross-window hint section for Chinese proper nouns');
  assert.ok(docs.handoffText.includes('`超电磁炮量产型`：`#W1:1`'), 'Quoted Chinese proper noun must point to W1:1');
  assert.ok(docs.handoffText.includes('`七闪灵装`：`#W1:1`、`#W1:2`'), 'Unquoted rare Chinese n-grams must merge into full proper noun 七闪灵装');
  assert.ok(!docs.handoffText.includes('`前面`') && !docs.handoffText.includes('`改一下`'), 'Conversational fillers must never pollute hints');
});

test('Module 4: chat_history cross-session same-entity evolution signpost (zero DB schema change)', () => {
  const memDb = idxMod.createIndex(':memory:');
  try {
    const writeParsed = idxMod.prepareChunkWriter(memDb);
    const insSession = memDb.prepare(`
      INSERT INTO sessions (
        session_id, title, workspace, step_count, last_modified, last_modified_ms,
        nesting_depth, fork_parent_id, relay_parent_id, lineage_root_id, first_user_hash,
        has_transcript, transcript_mtime_ms, transcript_size, user_turns, entities_summary, indexed_at_ms
      ) VALUES (?, ?, '/workspace/mem', 4, ?, ?, 0, '', ?, ?, ?, 1, ?, 0, 2, ?, ?)
    `);

    const addSess = ({ id, title, dateStr, ms, relayParent = '', rootId = id, fileTarget, text }) => {
      const parsed = idxMod.assembleEntries(title, [
        { step_index: 0, type: 'USER_INPUT', created_at: stamp, content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: stamp,
          content: `Updated ${fileTarget}`,
          tool_calls: [{ name: 'edit_file', args: { Path: fileTarget } }],
        },
      ]);
      writeParsed({ sessionId: id, title }, parsed);
      insSession.run(id, title, dateStr, ms, relayParent, rootId, parsed.firstUserHash, ms, parsed.entitiesSummary, ms);
    };

    const OLD_INDEP = '40000001-0000-4000-8000-000000000001';
    const NEW_INDEP = '40000002-0000-4000-8000-000000000002';
    const SAME_CHAIN_W2 = '40000003-0000-4000-8000-000000000003';

    // Old independent proposal session touching handoff_engine.mjs & README.md
    addSess({
      id: OLD_INDEP,
      title: 'Early Handoff Draft A',
      dateStr: '2026-12-01 10:00:00',
      ms: Date.parse('2026-12-01T10:00:00Z'),
      fileTarget: 'C:/workspace/mem/src/handoff_engine.mjs',
      text: 'Design early handoff proposal alpha for C:/workspace/mem/README.md',
    });

    // Same-lineage W2 of OLD_INDEP (must NOT trigger cross-session signpost against its own W1!)
    addSess({
      id: SAME_CHAIN_W2,
      title: 'Early Handoff Draft A [W2]',
      dateStr: '2026-12-01 12:00:00',
      ms: Date.parse('2026-12-01T12:00:00Z'),
      relayParent: OLD_INDEP,
      rootId: OLD_INDEP,
      fileTarget: 'C:/workspace/mem/src/only_same_chain.mjs',
      text: 'Continue proposal alpha only_same_chain',
    });

    // Newer INDEPENDENT session touching the same specific core file handoff_engine.mjs + recording a revoke
    const revDir = path.join(process.env.AGY_RELAY_STATE_DIR, 'sessions', NEW_INDEP);
    fs.mkdirSync(revDir, { recursive: true });
    fs.writeFileSync(path.join(revDir, 'revokes.jsonl'), '{"version":1}\n', 'utf8');

    addSess({
      id: NEW_INDEP,
      title: 'Final Handoff Architecture B',
      dateStr: '2026-12-20 15:00:00',
      ms: Date.parse('2026-12-20T15:00:00Z'),
      fileTarget: 'C:/workspace/mem/src/handoff_engine.mjs',
      text: 'Replaced alpha with final architecture beta',
    });

    // Searching for "proposal alpha" surfaces the folded {OLD_INDEP, SAME_CHAIN_W2} family, which MUST carry the evolution signpost pointing to NEW_INDEP!
    const out = searchMod.toolSearch({ query: 'proposal alpha', limit: 5 }, memDb);
    assert.ok(out.includes(OLD_INDEP.slice(0, 8)) || out.includes(SAME_CHAIN_W2), 'Search must return old proposal session family');
    assert.ok(
      out.includes('↳ 后续关联：同核心文件 handoff_engine.mjs 在更晚独立会话 40000002 [2026-12-20 Final Handoff Architecture B]（含变更登记）'),
      `Expected evolution signpost on older session card, got:\n${out}`
    );

    // Searching for NEW_INDEP directly must NOT show a self/older signpost, and README.md boilerplate is ignored
    const outNew = searchMod.toolSearch({ query: 'architecture beta', limit: 5 }, memDb);
    assert.ok(!outNew.includes('↳ 后续关联'), 'Newest session must not show backward signpost');
  } finally {
    memDb.close();
  }
});
