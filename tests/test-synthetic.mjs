#!/usr/bin/env node
// Zero-pollution synthetic end-to-end verification suite for agy-relay-memory.
// Creates an isolated temporary sandbox under os.tmpdir() via AGY_HOME / AGY_RELAY_STATE_DIR / AGY_HISTORY_STATE_DIR.
// Never reads or writes the user's real ~/.gemini data.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseFlags(argv) {
  const out = {};
  for (const a of argv) {
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq !== -1) out[a.slice(2, eq)] = a.slice(eq + 1);
    else out[a.slice(2)] = true;
  }
  return out;
}

const defaultRelayRoot = fs.existsSync(path.join(__dirname, '..', 'packages', 'exp-relay', 'core.mjs'))
  ? path.join(__dirname, '..', 'packages', 'exp-relay')
  : path.join(__dirname, '..', 'exp-relay');
const defaultHistoryRoot = fs.existsSync(path.join(__dirname, '..', 'packages', 'chat-history-mcp', 'server.mjs'))
  ? path.join(__dirname, '..', 'packages', 'chat-history-mcp')
  : path.join(__dirname, '..', 'chat-history-mcp');

const flags = parseFlags(process.argv.slice(2));
const mode = flags.mode || 'full';
const relayDir = path.resolve(flags['relay-dir'] || defaultRelayRoot);
const historyDir = path.resolve(flags['history-dir'] || defaultHistoryRoot);

// Must set isolated sandbox env vars BEFORE dynamically importing core / history modules
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-relay-synth-'));
const agyHome = path.join(sandbox, 'antigravity');
const relayState = path.join(sandbox, 'relay-state');
const historyState = path.join(sandbox, 'history-state');
process.env.AGY_HOME = agyHome;
process.env.AGY_RELAY_STATE_DIR = relayState;
process.env.AGY_HISTORY_STATE_DIR = historyState;

function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function writeJsonl(p, rows) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function writeSummaryDb(dbPath, rows) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      nesting_depth INTEGER,
      parent_conversation_id TEXT,
      raw_summary BLOB
    );
  `);
  const ins = db.prepare(`
    INSERT INTO conversation_summaries
    (conversation_id, title, step_count, last_modified_time, workspace_uris, nesting_depth, parent_conversation_id, raw_summary)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    ins.run(r.id, r.title, r.steps, r.mod, JSON.stringify([r.ws]), 0, r.parent || '', null);
  }
  db.close();
}

function userMsg(step, ts, text) {
  return {
    step_index: step,
    type: 'USER_INPUT',
    source: 'USER',
    created_at: ts,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  };
}

async function run() {
  const W1 = '11111111-1111-4111-8111-111111111101';
  const W2 = '11111111-1111-4111-8111-111111111102';
  const W3 = '11111111-1111-4111-8111-111111111103';
  const W4 = '11111111-1111-4111-8111-111111111104';
  const W5 = '11111111-1111-4111-8111-111111111105';
  const UNTITLED_HUMAN = '22222222-2222-4222-8222-222222222201';
  const UNTITLED_SUBAGENT = '22222222-2222-4222-8222-222222222202';

  const wsUri = 'file:///workspace/demo-project';
  const sampleFile = path.join(sandbox, 'demo-config.yaml');
  fs.writeFileSync(sampleFile, 'timeout_ms: 5000\nretry_count: 3\n', 'utf8');

  // Seed 5-window relay chain metadata
  const chainIds = [W1, W2, W3, W4, W5];
  for (let i = 0; i < chainIds.length; i++) {
    writeJson(path.join(relayState, 'sessions', chainIds[i], 'meta.json'), {
      conversationId: chainIds[i],
      window: i + 1,
      parentId: i > 0 ? chainIds[i - 1] : null,
      relayedToId: i < chainIds.length - 1 ? chainIds[i + 1] : null,
      relayedAt: i < chainIds.length - 1 ? Date.parse(`2026-12-10T0${i + 2}:00:00Z`) : null,
      isSubagent: false,
      hasExpRelayMcp: true,
      mcpCheckedAt: Date.now(),
      nudgeCountInWindow: 0,
      lastHumanStepSeen: 0,
    });
  }
  writeJson(path.join(relayState, 'sessions', UNTITLED_SUBAGENT, 'meta.json'), {
    conversationId: UNTITLED_SUBAGENT,
    window: 1,
    isSubagent: true,
    hasExpRelayMcp: false,
  });

  // Seed W1 transcript: user decision + Windows & POSIX path mentions
  writeJsonl(path.join(agyHome, 'brain', W1, '.system_generated', 'logs', 'transcript_full.jsonl'), [
    userMsg(0, '2026-12-10T01:00:00Z', 'We must keep strict lossless verification enabled for OAuth token refresh and update /opt/service/auth/oauth_guard.ts plus C:\\proj\\gateway\\config.yaml.'),
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'ASSISTANT',
      created_at: '2026-12-10T01:00:10Z',
      content: 'Confirmed: strict lossless OAuth refresh check will be preserved in oauth_guard.ts.',
      tool_calls: [],
    },
  ]);

  // Seed W2..W4 minimal transcripts
  for (const [id, win, ts] of [[W2, 2, '2026-12-10T02:10:00Z'], [W3, 3, '2026-12-10T03:10:00Z'], [W4, 4, '2026-12-10T04:10:00Z']]) {
    writeJsonl(path.join(agyHome, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl'), [
      userMsg(0, ts, `# 上下文交接（零摘要自动接力）\nWindow ${win} seed`),
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', created_at: ts, content: `Continuing work in W${win}.`, tool_calls: [] },
    ]);
  }

  // Seed W5 transcript: user override + background task launch (step 2) -> terminal task_result (step 3) + denied multi-edit batch (step 4 -> step 5)
  writeJsonl(path.join(agyHome, 'brain', W5, '.system_generated', 'logs', 'transcript_full.jsonl'), [
    userMsg(0, '2026-12-10T05:00:00Z', 'Switch retry_count policy to 5 retries and run the test suite.'),
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'ASSISTANT',
      created_at: '2026-12-10T05:00:05Z',
      content: 'Running test suite in background.',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      source: 'TOOL',
      created_at: '2026-12-10T05:00:06Z',
      output: `Tool is running as a background task with task id: ${W5}/task-2`,
    },
    {
      step_index: 3,
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      created_at: '2026-12-10T05:00:20Z',
      content: `Task id "${W5}/task-2" finished with result:\nCommand exited with code 0.\nAll 42 tests passed.`,
    },
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      source: 'ASSISTANT',
      created_at: '2026-12-10T05:00:25Z',
      content: '',
      tool_calls: [
        {
          name: 'edit_file',
          args: {
            Path: sampleFile,
            Edits: [
              { Target: 'timeout_ms: 5000', Replacement: 'timeout_ms: 8000' },
              { Target: 'retry_count: 3', Replacement: 'retry_count: 5' },
            ],
          },
        },
      ],
    },
    {
      step_index: 5,
      type: 'GENERIC',
      source: 'TOOL',
      created_at: '2026-12-10T05:00:26Z',
      error: `tool call denied by pre-tool hook: 当前上下文窗口已超过自动换窗线，请调用 exp_relay/new_context`,
      output: '',
    },
    {
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      source: 'ASSISTANT',
      created_at: '2026-12-10T05:00:27Z',
      content: '',
      tool_calls: [
        {
          name: 'replace_file_content',
          args: {
            TargetFile: sampleFile,
            TargetContent: 'retry_count: 3',
            ReplacementContent: 'retry_count: 5',
          },
        },
      ],
    },
    {
      step_index: 7,
      type: 'GENERIC',
      source: 'TOOL',
      created_at: '2026-12-10T05:00:28Z',
      error: `tool call denied by pre-tool hook: 当前上下文窗口已超过自动换窗线，请调用 exp_relay/new_context`,
      output: '',
    },
  ]);

  // Seed untitled multi-turn human conversation (should be indexed!)
  writeJsonl(path.join(agyHome, 'brain', UNTITLED_HUMAN, '.system_generated', 'logs', 'transcript_full.jsonl'), [
    userMsg(0, '2026-12-11T01:00:00Z', 'How do we tune PostgreSQL autovacuum for high-churn telemetry tables?'),
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', created_at: '2026-12-11T01:00:10Z', content: 'Lower autovacuum_vacuum_scale_factor to 0.02 on that table.', tool_calls: [] },
    userMsg(2, '2026-12-11T01:02:00Z', 'Should we also bump autovacuum_naptime or work_mem?'),
    { step_index: 3, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', created_at: '2026-12-11T01:02:10Z', content: 'Increase maintenance_work_mem first to keep index cleanup fast.', tool_calls: [] },
  ]);

  // Seed untitled single-turn subagent run (should be skipped!)
  writeJsonl(path.join(agyHome, 'brain', UNTITLED_SUBAGENT, '.system_generated', 'logs', 'transcript_full.jsonl'), [
    userMsg(0, '2026-12-11T02:00:00Z', 'Subagent prompt: unique_subagent_noise_token_xyz999'),
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', created_at: '2026-12-11T02:00:10Z', content: 'Subagent result unique_subagent_noise_token_xyz999', tool_calls: [] },
    { step_index: 2, type: 'GENERIC', source: 'TOOL', created_at: '2026-12-11T02:00:11Z', output: 'ok' },
    { step_index: 3, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', created_at: '2026-12-11T02:00:12Z', content: 'done', tool_calls: [] },
    { step_index: 4, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', created_at: '2026-12-11T02:00:13Z', content: 'final', tool_calls: [] },
  ]);

  writeSummaryDb(path.join(agyHome, 'conversation_summaries.db'), [
    { id: W1, title: 'OAuth Refresh Architecture', steps: 2, mod: '2026-12-10 01:05:00', ws: wsUri },
    { id: W2, title: 'OAuth Refresh Architecture [W2]', steps: 2, mod: '2026-12-10 02:15:00', ws: wsUri },
    { id: W3, title: 'OAuth Refresh Architecture [W3]', steps: 2, mod: '2026-12-10 03:15:00', ws: wsUri },
    { id: W4, title: 'OAuth Refresh Architecture [W4]', steps: 2, mod: '2026-12-10 04:15:00', ws: wsUri },
    { id: W5, title: 'OAuth Refresh Architecture [W5]', steps: 6, mod: '2026-12-10 05:05:00', ws: wsUri },
    { id: UNTITLED_HUMAN, title: '', steps: 4, mod: '2026-12-11 01:05:00', ws: wsUri },
    { id: UNTITLED_SUBAGENT, title: '', steps: 5, mod: '2026-12-11 02:05:00', ws: wsUri },
  ]);

  // --- Phase 1: Verify chat-history-mcp (both full and history-only modes) ---
  const histIdx = await import(pathToFileURL(path.join(historyDir, 'index-linked.mjs')).href);
  const histSearch = await import(pathToFileURL(path.join(historyDir, 'search-linked.mjs')).href);

  const syncRes = histIdx.syncIndex({ force: true });
  assert.equal(syncRes.skipped, false, 'syncIndex should execute');

  const s1 = histSearch.toolSearch({ queries: ['OAuth refresh', 'oauth_guard'], limit: 5 });
  assert.match(s1, /血缘折叠/, '5-window relay chain must fold under one lineage');

  const s2 = histSearch.toolSearch({ query: 'autovacuum', limit: 5 });
  assert.ok(s2.includes(UNTITLED_HUMAN), 'Untitled multi-turn human conversation must be searchable');

  const s3 = histSearch.toolSearch({ query: 'unique_subagent_noise_token_xyz999', limit: 5 });
  assert.ok(!s3.includes(UNTITLED_SUBAGENT), 'Single-turn subagent run must stay excluded');

  const entPosix = histSearch.toolSearchEntity({ value: 'oauth_guard.ts', type: 'file' });
  assert.ok(entPosix.includes('/opt/service/auth/oauth_guard.ts'), 'POSIX file path entity extraction failed');

  const entWin = histSearch.toolSearchEntity({ value: 'config.yaml', type: 'file' });
  assert.ok(entWin.includes('C:/proj/gateway/config.yaml') || entWin.includes('c:/proj/gateway/config.yaml'), 'Windows file path entity extraction failed');

  const outW5 = histSearch.toolOutline({ session_id: W5 });
  assert.ok(outW5.includes('retry_count'), 'toolOutline fallback to transcript_full.jsonl failed');

  console.log('[PASS] chat-history-mcp: v7 index, lineage folding, untitled multi-turn recall, subagent filter, Windows+POSIX entities, outline fallback');

  if (mode === 'full') {
    // --- Phase 2: Verify exp-relay state, stale folding, evidence validation, drafts, hooks, cross-MCP ref ---
    const relayMcp = await import(pathToFileURL(path.join(relayDir, 'relay-mcp.mjs')).href);
    const core = await import(pathToFileURL(path.join(relayDir, 'core.mjs')).href);
    const drafts = await import(pathToFileURL(path.join(relayDir, 'drafts.mjs')).href);

    // Add an old W1 in_progress task (4 windows behind W5) while W1 is still active, then seal W1 as relayed
    core.saveSessionMeta(W1, { relayedToId: null, relayedAt: null });
    await relayMcp.handleToolCall('state_append', {
      conversation_id: W1,
      task_id: 'old-zombie-task',
      title: 'Legacy exploratory task from W1',
      status: 'in_progress',
      text: 'Old notes from W1 that should be folded when W5 has active progress.',
      next_step: 'Old step from W1',
    });
    core.saveSessionMeta(W1, { relayedToId: W2, relayedAt: Date.parse('2026-12-10T02:00:00Z') });

    // Relayed source window must reject further state_append mutations
    await assert.rejects(
      () => relayMcp.handleToolCall('state_append', {
        conversation_id: W1,
        task_id: 'late-write',
        title: 'Should fail on sealed source window',
        status: 'in_progress',
        text: 'Blocked',
        next_step: 'None',
      }),
      /已经完成换窗/,
      'Sealed relayed window must reject late state_append'
    );

    // Launching step #2 must be rejected as done evidence!
    await assert.rejects(
      () => relayMcp.handleToolCall('state_append', {
        conversation_id: W5,
        task_id: 'retry-upgrade',
        title: 'Retry count upgrade',
        status: 'done',
        text: 'Completed tests.',
        evidence: [2],
      }),
      /仅发起|无法用作完成证据/,
      'Bare background launch step must be rejected as done evidence'
    );

    // Terminal task_result step #3 must pass done evidence!
    const doneRes = await relayMcp.handleToolCall('state_append', {
      conversation_id: W5,
      task_id: 'retry-upgrade',
      title: 'Retry count upgrade',
      status: 'done',
      text: 'Test suite passed with exit code 0.',
      evidence: [3],
    });
    assert.ok(doneRes.content[0].text.includes('state_ref='), 'state_append with terminal step #3 should succeed');

    // Verify W1 zombie task is folded in W5 handoff notes because W5 has newer state
    const homeW5 = core.renderTaskStateHome(W5, true, { idle: false, handoff: true });
    assert.ok(homeW5.includes('较早窗口未关闭的历史任务'), 'Stale W1 task should be folded in W5');
    assert.ok(!homeW5.includes('Old step from W1'), 'Folded stale task body should stay collapsed');

    // Verify drafts.mjs captures both edit_file(Edits) and built-in replace_file_content
    const bundle = drafts.blockedDrafts(W5);
    assert.equal(bundle.drafts.length, 2, 'drafts.mjs must capture edit_file(Edits) and replace_file_content');
    assert.deepEqual(bundle.drafts.map((d) => d.tool), ['edit_file', 'replace_file_content']);

    // Verify attachment.mjs handles normalized triple-slash file:/// URIs on both Windows and POSIX
    const attMod = await import(pathToFileURL(path.join(relayDir, 'history', 'attachment.mjs')).href);
    const outFile = path.join(agyHome, 'brain', W5, '.system_generated', 'steps', '3', 'output.txt');
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, 'full saved output payload\n', 'utf8');
    const expectedUri = 'file:///' + outFile.replace(/\\/g, '/').replace(/^\/+/, '');
    const attRes = attMod.attachment({
      sid: W5,
      field: 'output',
      value: `The output was large and was saved to: ${expectedUri}\n`,
    }, 3);
    assert.deepEqual(attRes, { step: 3, hasPreview: false }, 'attachment.mjs URI normalization check failed');

    // Verify adaptive quotaGuardMode (auto / strict / skip-unknown / off)
    const gAutoUnsupported = await core.evaluateRelayBudgetGuard(W5, { ...core.DEFAULT_CONFIG, quotaGuardMode: 'auto' }, 'unknown-model', {
      getQuota: async () => ({ quotaPct: null, quotaUnsupported: true }),
    });
    assert.equal(gAutoUnsupported.ok, true, 'quotaGuardMode=auto must allow accounts with no quotaInfo telemetry');
    const gStrictUnsupported = await core.evaluateRelayBudgetGuard(W5, { ...core.DEFAULT_CONFIG, quotaGuardMode: 'strict' }, 'unknown-model', {
      getQuota: async () => ({ quotaPct: null, quotaUnsupported: true }),
    });
    assert.equal(gStrictUnsupported.ok, false, 'quotaGuardMode=strict must still block unknown quota');
    const gSkipUnknown = await core.evaluateRelayBudgetGuard(W5, { ...core.DEFAULT_CONFIG, quotaGuardMode: 'skip-unknown' }, 'unknown-model', {
      getQuota: async () => null,
    });
    assert.equal(gSkipUnknown.ok, true, 'quotaGuardMode=skip-unknown must allow unknown quota');
    const gOff = await core.evaluateRelayBudgetGuard(W5, { ...core.DEFAULT_CONFIG, quotaGuardMode: 'off' }, '', {
      getQuota: async () => { throw new Error('should not be called'); },
    });
    assert.equal(gOff.ok, true, 'quotaGuardMode=off must bypass quota lookup');

    // Verify cross-tool versioned ref interoperability: exp_relay history -> chat_history.read
    const histRes = await relayMcp.handleToolCall('history', {
      conversation_id: W5,
      action: 'search',
      query: 'lossless',
    });
    const refMatch = /ref=([a-f0-9-]+#\d+\/text@[a-f0-9]{20})/.exec(histRes.content[0].text);
    assert.ok(refMatch, 'exp_relay/history search must emit versioned ref');
    const crossRead = histSearch.toolRead({ ref: refMatch[1], context: 'users', chain_end: W5 });
    assert.ok(crossRead.includes('OAuth token refresh') && crossRead.includes('Switch retry_count policy'), 'Cross-MCP versioned ref + context=users failed');

    // Verify hook shell subprocess: PreInvocation one-time <relay_session> announcement + PreToolUse fast path + DenyGate
    const hookScript = path.join(relayDir, 'relay-hook.mjs');
    const pre1Raw = execFileSync(process.execPath, ['--no-warnings', hookScript], {
      input: JSON.stringify({ hookEventName: 'PreInvocation', conversationId: W5, workspacePaths: [] }),
      encoding: 'utf8',
      env: process.env,
    });
    const pre1 = JSON.parse(pre1Raw);
    assert.ok(pre1.injectSteps?.[0]?.systemMessage?.systemMessage?.includes(`<relay_session conversation_id="${W5}"`), 'First PreInvocation must announce <relay_session>');
    const pre2Raw = execFileSync(process.execPath, ['--no-warnings', hookScript], {
      input: JSON.stringify({ hookEventName: 'PreInvocation', conversationId: W5, workspacePaths: [] }),
      encoding: 'utf8',
      env: process.env,
    });
    assert.deepEqual(JSON.parse(pre2Raw), {}, 'Second PreInvocation must not repeat <relay_session>');

    const allowRaw = execFileSync(process.execPath, ['--no-warnings', hookScript], {
      input: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: W5, toolCall: { name: 'read_file', args: { Path: sampleFile } } }),
      encoding: 'utf8',
      env: process.env,
    });
    assert.equal(JSON.parse(allowRaw).decision, 'allow');

    // Simulate nudgeCountInWindow=2 -> regular tool denied, exp_relay allowed
    core.saveSessionMeta(W5, { nudgeCountInWindow: 2 });
    const denyRaw = execFileSync(process.execPath, ['--no-warnings', hookScript], {
      input: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: W5, toolCall: { name: 'edit_file', args: { Path: sampleFile } } }),
      encoding: 'utf8',
      env: process.env,
    });
    assert.equal(JSON.parse(denyRaw).decision, 'deny');

    const allowRelayRaw = execFileSync(process.execPath, ['--no-warnings', hookScript], {
      input: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: W5, toolCall: { name: 'call_mcp_tool', args: { ServerName: 'exp_relay', ToolName: 'new_context' } } }),
      encoding: 'utf8',
      env: process.env,
    });
    assert.equal(JSON.parse(allowRelayRaw).decision, 'allow');

    console.log('[PASS] exp-relay: terminal evidence, stale folding, multi-tool drafts, triple-slash attachment, adaptive quotaGuard, one-time <relay_session>, cross-MCP ref+users, hook DenyGate');
  }

  const { runRegressions } = await import(pathToFileURL(path.join(__dirname, 'test-regressions.mjs')).href);
  await runRegressions({ relayDir, historyDir, mode, sandbox });

  console.log('ALL SYNTHETIC SANDBOX TESTS PASSED!');
}

run()
  .catch((err) => {
    console.error('[FAIL]', err);
    process.exitCode = 1;
  })
  .finally(() => {
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch {}
  });
