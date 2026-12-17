#!/usr/bin/env node
// Deepened Architecture, Protocol, Edge-Case & Installer Lifecycle Regression Suite.
// Runs in an isolated os.tmpdir() sandbox without touching ~/.gemini.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootCandidate = path.resolve(__dirname, '..');

function resolveDefaultDirs() {
  const repoRelay = path.join(rootCandidate, 'packages', 'exp-relay');
  if (fs.existsSync(path.join(repoRelay, 'core.mjs'))) {
    return {
      relayDir: repoRelay,
      historyDir: path.join(rootCandidate, 'packages', 'chat-history-mcp'),
      isRepoRoot: true,
    };
  }
  return {
    relayDir: path.join(rootCandidate, 'exp-relay'),
    historyDir: path.join(rootCandidate, 'chat-history-mcp'),
    isRepoRoot: false,
  };
}

function walkMjsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.state' || ent.name === 'node_modules' || ent.name.startsWith('.backup')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkMjsFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function parseLocalImports(filePath) {
  const src = fs.readFileSync(filePath, 'utf8');
  const deps = [];
  const importRe = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+\.mjs)['"]/g;
  let m;
  while ((m = importRe.exec(src)) !== null) {
    deps.push(path.resolve(path.dirname(filePath), m[1]));
  }
  return deps;
}

export async function runRegressions({ relayDir, historyDir, mode = 'full', sandbox }) {
  const importMod = (dir, rel) => import(pathToFileURL(path.join(dir, rel)).href);

  // 1. Static Acyclic Module Graph & history-only Read-Only Isolation Check
  {
    const allFiles = [...walkMjsFiles(relayDir), ...walkMjsFiles(historyDir)];
    const adj = new Map();
    for (const f of allFiles) {
      adj.set(f, parseLocalImports(f));
    }

    const state = new Map(); // 0=unvisited, 1=visiting, 2=done
    const stack = [];
    const dfs = (u) => {
      state.set(u, 1);
      stack.push(u);
      for (const v of adj.get(u) || []) {
        if (!adj.has(v)) {
          throw new Error(`Broken relative import: ${u} -> ${v}`);
        }
        const st = state.get(v) || 0;
        if (st === 1) {
          const cycle = [...stack.slice(stack.indexOf(v)), v].map((p) => path.relative(rootCandidate, p));
          throw new Error(`Circular ESM dependency detected: ${cycle.join(' -> ')}`);
        }
        if (st === 0) dfs(v);
      }
      stack.pop();
      state.set(u, 2);
    };
    for (const f of allFiles) {
      if (!state.get(f)) dfs(f);
    }

    // Verify chat-history-mcp/server.mjs transitive closure never loads exp-relay RPC/write/handoff layers
    const historyServer = path.join(historyDir, 'server.mjs');
    const reachable = new Set();
    const queue = [historyServer];
    while (queue.length) {
      const cur = queue.shift();
      if (reachable.has(cur)) continue;
      reachable.add(cur);
      for (const nxt of adj.get(cur) || []) queue.push(nxt);
    }
    const forbiddenInHistoryOnly = [
      path.join(relayDir, 'core.mjs'),
      path.join(relayDir, 'progress.mjs'),
      path.join(relayDir, 'lib', 'rpc.mjs'),
      path.join(relayDir, 'lib', 'state-store.mjs'),
      path.join(relayDir, 'lib', 'handoff.mjs'),
      path.join(relayDir, 'history', 'notes.mjs'),
    ];
    for (const forbidden of forbiddenInHistoryOnly) {
      assert.equal(
        reachable.has(forbidden),
        false,
        `history-only server.mjs must not transitively import ${path.basename(forbidden)}`
      );
    }
  }

  // 2. Protobuf 64-bit / Corrupt Varint Bounds Safety (No 32-bit Signed Overflow or Infinite Loop)
  {
    const proto = await importMod(relayDir, 'lib/protobuf.mjs');
    const parentUuid = '12345678-1234-4234-8234-123456789abc';
    // Valid field 24 (tag = (24 << 3) | 2 = 194 -> varint [0xc2, 0x01]), len = 36 (0x24)
    const validBlob = Buffer.concat([Buffer.from([0xc2, 0x01, 0x24]), Buffer.from(parentUuid, 'ascii')]);
    assert.equal(proto.extractForkParentFromRawSummary(validBlob), parentUuid);

    // Malicious / corrupt varint length that overflows 32-bit signed bitwise shift into negative (< 0)
    // Field 1 wireType 2 (0x0a), followed by 5-byte varint with bit 31 set (0x80,0x80,0x80,0x80,0x08 -> 2^31)
    const overflowLenBlob = Buffer.from([0x0a, 0x80, 0x80, 0x80, 0x80, 0x08, 0x01, 0x02]);
    assert.equal(proto.extractForkParentFromRawSummary(overflowLenBlob), '');
    assert.equal(proto.parseProtoFields(overflowLenBlob).size, 0);

    // 11-byte runaway varint (> 63 bits) and truncated wireType 1 / 5
    const runawayBlob = Buffer.from([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
    assert.equal(proto.parseProtoFields(runawayBlob).size, 0);
    assert.equal(proto.parseProtoFields(Buffer.from([0x0d, 0x01, 0x02])).size, 0); // truncated wireType 5
    assert.equal(proto.parseProtoFields(Buffer.from([0x09, 0x01, 0x02, 0x03])).size, 0); // truncated wireType 1
  }

  // 3. Cross-Platform CLI Command Entity Extraction, GENERIC e.output Read & Multilingual/UTF-16 Drift-Free Search
  {
    const idxMod = await importMod(historyDir, 'index-linked.mjs');
    const searchMod = await importMod(historyDir, 'search-linked.mjs');
    const queryPlan = await importMod(historyDir, 'lib/query-plan.mjs');
    const pathsMod = await importMod(relayDir, 'lib/paths.mjs');

    // UTF-16 case-folding length expansion test ('İ' -> 'i\u0307' in .toLowerCase())
    const trickyText = 'İstanbul İZMİR prefix before TargetToken_42 and emoji 🚀🔥 end';
    const expectedIdx = trickyText.indexOf('TargetToken_42');
    assert.equal(queryPlan.matchIndex(trickyText, 'targettoken_42', false), expectedIdx);
    assert.equal(queryPlan.matchIndex(trickyText, 'TARGETTOKEN_42', true), expectedIdx);

    // UTF-16 surrogate pair safe slicing ('🚀' is at UTF-16 indices [2..4))
    const emojiStr = 'ab🚀cd';
    const safeCut = pathsMod.sliceUtf16Safe(emojiStr, 0, 3);
    assert.equal(safeCut, 'ab');
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(safeCut), false);

    // Multilingual query specs: Japanese Kana, Korean Hangul, accented Latin, Supplementary Han (Ext B)
    assert.ok(queryPlan.buildQuerySpecs('カタカナ 한국어 résumé').length >= 3);
    const extBHan = '𠀀𠀁𠀂';
    assert.equal(queryPlan.toCjkBigramText(extBHan), '𠀀𠀁 𠀁𠀂');

    // Dedicated session testing Linux/macOS tool_cmd extraction + GENERIC e.output restoration in toolRead
    const agyHome = process.env.AGY_HOME;
    const SID_XPLAT = '99999999-8888-4777-8666-555555555555';
    const logsDir = path.join(agyHome, 'brain', SID_XPLAT, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    const longToolOut = 'BUILD_HEADER_OK' + 'x'.repeat(600) + 'CARGO_NEXTEST_ALL_GREEN_TAIL';
    const shortTruncOut =
      'BUILD_HEADER_OK\n' +
      `<truncated ${Buffer.byteLength('x'.repeat(600))} bytes>\n` +
      'CARGO_NEXTEST_ALL_GREEN_TAIL';

    const fullSteps = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-17T10:00:00Z',
        content: '<USER_REQUEST>\n用 ffmpeg 转码并用 cargo 跑测试，记录カタカナ与 한국어 备注\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-17T10:00:05Z',
        content: '正在执行跨平台命令与多语种校验（カタカナ / 한국어 / İstanbul）。',
        tool_calls: [
          {
            name: 'run_command',
            args: {
              CommandLine: 'RUST_LOG=info sudo -A cargo nextest run && /usr/local/bin/ffmpeg -i demo.mp4 demo.webm | npx vitest',
            },
          },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        source: 'TOOL',
        created_at: '2026-12-17T10:00:08Z',
        output: longToolOut,
      },
    ];
    const compactSteps = [
      fullSteps[0],
      fullSteps[1],
      {
        ...fullSteps[2],
        output: shortTruncOut,
        truncated_fields: ['output'],
      },
    ];
    fs.writeFileSync(
      path.join(logsDir, 'transcript_full.jsonl'),
      fullSteps.map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      compactSteps.map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8'
    );

    const sumDb = new DatabaseSync(path.join(agyHome, 'conversation_summaries.db'));
    sumDb
      .prepare(
        `INSERT OR REPLACE INTO conversation_summaries
         (conversation_id, title, step_count, last_modified_time, workspace_uris, nesting_depth, parent_conversation_id, raw_summary)
         VALUES (?, ?, ?, ?, ?, 0, '', NULL)`
      )
      .run(SID_XPLAT, 'Cross-platform CLI & multilingual test', 3, '2026-12-17T10:01:00Z', JSON.stringify(['file:///workspace/xplat']));
    sumDb.close();

    // Verify per-DB sync throttle isolation (separate in-memory DB syncs immediately even right after openIndexDb sync)
    const isolatedDb = idxMod.createIndex(':memory:');
    const isolatedSync = idxMod.syncIndex({ database: isolatedDb });
    assert.equal(isolatedSync.skipped, false);
    isolatedDb.close();

    idxMod.syncIndex({ force: true });

    // Non-.exe tool_cmd entity recall on Linux/macOS/Windows
    const cmdFfmpeg = searchMod.toolSearchEntity({ value: 'ffmpeg', type: 'tool_cmd' });
    assert.match(cmdFfmpeg, new RegExp(SID_XPLAT));
    const cmdCargo = searchMod.toolSearchEntity({ value: 'cargo', type: 'tool_cmd', view: 'steps' });
    assert.match(cmdCargo, /input\.1\.CommandLine@/);
    const cmdVitest = searchMod.toolSearchEntity({ value: 'vitest', type: 'tool_cmd' });
    assert.match(cmdVitest, new RegExp(SID_XPLAT));

    // Multilingual Kana & Hangul search recall
    const kanaHit = searchMod.toolSearch({ query: 'カタカナ' });
    assert.match(kanaHit, new RegExp(SID_XPLAT));
    const hangulHit = searchMod.toolSearch({ query: '한국어' });
    assert.match(hangulHit, new RegExp(SID_XPLAT));

    // GENERIC step e.output display & full-log restoration in chat_history.read(include_tools: true)
    const readWithTools = searchMod.toolRead({ session_id: SID_XPLAT, steps: '0..2', include_tools: true, full: true });
    assert.match(readWithTools, /BUILD_HEADER_OK/);
    assert.match(readWithTools, /CARGO_NEXTEST_ALL_GREEN_TAIL/);
    assert.doesNotMatch(readWithTools, /<truncated /);
  }

  // 4. Corpus Branch-Neutral LRU Cache Hit & Missing Attachment Domain Error
  {
    const recordsMod = await importMod(relayDir, 'history/records.mjs');
    const readerMod = await importMod(relayDir, 'history/reader.mjs');
    const SID_XPLAT = '99999999-8888-4777-8666-555555555555';

    const globalCorpus = new recordsMod.Corpus();
    const scopedCorpus = new recordsMod.Corpus({ base: SID_XPLAT, chainOnly: true });
    const winGlobal = globalCorpus.window(SID_XPLAT);
    const winScoped = scopedCorpus.window(SID_XPLAT);
    assert.equal(
      Object.is(winGlobal, winScoped),
      true,
      'Corpus LRU cache must not thrash between global (unscoped) and chain-scoped calls'
    );
    const globalRendered = readerMod.renderRead(globalCorpus, { ref: `${SID_XPLAT}#0` });
    const scopedRendered = readerMod.renderRead(scopedCorpus, { ref: 'W1:0' });
    assert.match(globalRendered, /Step 0/);
    assert.match(scopedRendered, /#W1:0/);
  }

  // 5. MCP JSON-RPC 2.0 Stdio Framing, Error Codes (-32700 / -32600 / -32601 / -32602), Notifications & Sequential Queueing
  {
    const mcpStdio = await importMod(relayDir, 'lib/mcp-stdio.mjs');
    // Also verify importing chat-history-mcp/server.mjs does not attach process.stdin listeners
    const beforeListeners = process.stdin.listenerCount('data');
    const historyServerMod = await importMod(historyDir, 'server.mjs');
    assert.equal(process.stdin.listenerCount('data'), beforeListeners);
    assert.ok(Array.isArray(historyServerMod.TOOLS) && historyServerMod.TOOLS.length === 5);

    const orderLog = [];
    const srv = mcpStdio.createMcpStdioServer({
      name: 'test-mcp',
      version: '1.0.0',
      tools: [{ name: 'slow_echo', description: 'test', inputSchema: { type: 'object' } }],
      async handleToolCall(name, args) {
        if (args.failDomain) throw new Error('domain validation failed');
        const delay = Number(args.delay || 0);
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        orderLog.push(args.seq);
        return { content: [{ type: 'text', text: `echo:${args.seq}` }] };
      },
    });

    const input = new PassThrough();
    const output = new PassThrough();
    let rawOut = '';
    output.on('data', (chunk) => {
      rawOut += chunk.toString('utf8');
    });

    const { closed } = srv.startStdioServer({ input, output });
    const lines = [
      '{broken_json',                                                                                 // -32700 Parse error
      JSON.stringify(['not_an_object']),                                                              // -32600 Invalid Request
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),                        // Notification -> no response
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'slow_echo', arguments: { seq: 'first', delay: 35 } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'slow_echo', arguments: { seq: 'second', delay: 1 } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nonexistent_tool', arguments: {} } }), // -32602
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'slow_echo', arguments: { failDomain: true } } }), // isError: true
      JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'resources/list' }),                            // -32601 Method not found
    ];
    for (const l of lines) input.write(l + '\n');
    input.end();
    await closed;

    const responses = rawOut
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));

    assert.equal(responses.length, 8, 'Notification must not emit a response while all 8 requests/errors respond');
    assert.equal(responses[0].error.code, -32700);
    assert.equal(responses[1].error.code, -32600);
    assert.equal(responses[2].id, 1);
    assert.equal(responses[2].result.serverInfo.name, 'test-mcp');
    // Strict FIFO ordering even though request id=2 slept 35ms and id=3 slept 1ms!
    assert.deepEqual(orderLog, ['first', 'second']);
    assert.equal(responses[3].id, 2);
    assert.equal(responses[4].id, 3);
    assert.equal(responses[5].id, 4);
    assert.equal(responses[5].error.code, -32602);
    assert.equal(responses[6].id, 5);
    assert.equal(responses[6].result.isError, true);
    assert.equal(responses[7].id, 6);
    assert.equal(responses[7].error.code, -32601);
  }

  // 6. Crash-Resilient Inflight Lock Self-Healing & core.mjs Full Public Export Compatibility
  if (mode === 'full') {
    const core = await importMod(relayDir, 'core.mjs');
    const requiredExports = [
      'PROTO_ROOT', 'STATE_ROOT', 'SESSIONS_DIR', 'AGY_ROOT', 'BRAIN_DIR', 'CONV_DIR', 'DAEMON_DIR',
      'SUMMARY_DB_PATH', 'DEFAULT_CONFIG', 'SELF_REFERENTIAL_MCP_TOOLS', 'stateDetails', 'ensureDirs',
      'loadConfig', 'writeJsonAtomic', 'readJsonSafe', 'sessionDirOf', 'loadSessionMeta', 'saveSessionMeta',
      'recordActiveSession', 'resolveActiveConversationId', 'detectSessionEligibility', 'lookupNativeForkParentId',
      'commonForkStep', 'resolveLineageChain', 'resolveHistoryChain', 'bindNewFork', 'estimateTokens', 'clip',
      'extractCleanUserText', 'getTranscriptPath', 'loadCanonicalSteps', 'readVarint', 'parseProtoFields',
      'parseStepModelUsage', 'readConversationTokens', 'projectWindowUsage', 'detectBlockingLiveActivities',
      'isSelfReferentialToolCall', 'summarizeToolInput', 'extractReadPathsFromCall', 'extractWrittenPathsFromCall',
      'parseWindowRows', 'extractMediaPathsAcrossLineage', 'VALID_STATUSES', 'readRevokes', 'appendDecisionRevoke',
      'readStateEntries', 'checkAnchorOnDisk', 'groupTasks', 'validateAndAppendState', 'writeAutoSnapshot',
      'checkSwitchGate', 'renderAnchorSnippets', 'extractIdentifierHints', 'assembleWindowSeedPrompt',
      'prepareRelayDocuments', 'assembleHandoff', 'renderTaskStateHome', 'findActiveDaemon', 'callLsRpc',
      'matchQuotaPct', 'checkActiveModelQuotaState', 'checkActiveModelQuotaPct', 'evaluateRelayBudgetGuard',
    ];
    for (const sym of requiredExports) {
      assert.notEqual(core[sym], undefined, `core.mjs missing backward-compatible export: ${sym}`);
    }

    const LOCK_CONV = 'deadbeef-dead-4eef-8eef-deadbeef0001';
    const lockFile = core.inflightLockPath(LOCK_CONV);
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    // Simulate crashed worker leaving dead PID 99999999 or expired timestamp
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: 99999999, startedAt: Date.now() - 20 * 60 * 1000, token: 'crashed' }),
      'utf8'
    );
    assert.equal(core.hasActiveInflightLock(LOCK_CONV), false, 'Stale inflight lock must auto-heal');
    assert.equal(fs.existsSync(lockFile), false);

    const liveLock = core.acquireInflightLock(LOCK_CONV);
    assert.equal(liveLock.acquired, true);
    assert.equal(core.hasActiveInflightLock(LOCK_CONV), true);
    const secondTry = core.acquireInflightLock(LOCK_CONV);
    assert.equal(secondTry.acquired, false);
    liveLock.release();
    assert.equal(core.hasActiveInflightLock(LOCK_CONV), false);

    // Brand-new empty / partial lock file (<5s grace window) must NOT be deleted as stale
    fs.writeFileSync(lockFile, '', 'utf8');
    assert.equal(core.hasActiveInflightLock(LOCK_CONV), true, 'Fresh empty lock file within grace window must be treated as active');
    assert.equal(fs.existsSync(lockFile), true);
    // Once older than 5s grace period, an empty/corrupt lock file must self-heal
    const oldTime = new Date(Date.now() - 10000);
    fs.utimesSync(lockFile, oldTime, oldTime);
    assert.equal(core.hasActiveInflightLock(LOCK_CONV), false, 'Expired empty lock file must self-heal');
    assert.equal(fs.existsSync(lockFile), false);

    // detectBlockingLiveActivities must ignore quoted background-task examples in read_file / assistant prose,
    // while still blocking genuine top-anchored tool launches until SYSTEM_MESSAGE terminal arrival
    const fakeQuoteSteps = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER', content: '<USER_REQUEST>\nReview docs\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', content: 'Tool is running as a background task with task id: fake/task-0', tool_calls: [{ name: 'read_file', args: { Path: '/tmp/doc.md' } }] },
      { step_index: 2, type: 'GENERIC', source: 'TOOL', output: 'Showing lines 1-5 of 5\n1: Tool is running as a background task with task id: fake/task-2\n' },
    ];
    assert.equal(core.detectBlockingLiveActivities(LOCK_CONV, fakeQuoteSteps).blocked, false, 'Quoted text in prose or read_file must never trigger false live-task block');

    const realBgSteps = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER', content: '<USER_REQUEST>\nRun build\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run build' } }] },
      { step_index: 2, type: 'GENERIC', source: 'TOOL', output: `Created At: 2026-12-17T10:00:00Z\nTool is running as a background task with task id: ${LOCK_CONV}/task-2\n` },
    ];
    assert.equal(core.detectBlockingLiveActivities(LOCK_CONV, realBgSteps).blocked, true, 'Real top-anchored background command launch must block relay');
    const realBgDoneSteps = [
      ...realBgSteps,
      { step_index: 3, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: `Task id "${LOCK_CONV}/task-2" finished with result:\nCommand exited with code 0.` },
    ];
    assert.equal(core.detectBlockingLiveActivities(LOCK_CONV, realBgDoneSteps).blocked, false, 'Terminal SYSTEM_MESSAGE must unblock relay');
  }

  // 7. End-to-End Installer Lifecycle, Threshold Validation & Symmetric Mode-Switch Test (Repo Root Only)
  const installerPath = path.join(rootCandidate, 'install.mjs');
  const isRepoLayout = fs.existsSync(path.join(rootCandidate, 'packages', 'exp-relay', 'core.mjs'));
  if (isRepoLayout && fs.existsSync(installerPath) && !process.env.AGY_SKIP_INSTALLER_TEST) {
    const installer = await import(pathToFileURL(installerPath).href);
    const instSandbox = fs.mkdtempSync(path.join(sandbox || os.tmpdir(), 'agy-inst-'));
    try {
      const geminiDir = path.join(instSandbox, '.gemini');
      const installDir = path.join(geminiDir, 'config', 'agy-relay-memory');
      const mcpConfigPath = path.join(geminiDir, 'config', 'mcp_config.json');
      const geminiMdPath = path.join(geminiDir, 'GEMINI.md');
      fs.mkdirSync(path.dirname(mcpConfigPath), { recursive: true });
      fs.writeFileSync(
        mcpConfigPath,
        JSON.stringify({ mcpServers: { third_party: { command: 'node', args: ['other.mjs'] } } }, null, 2),
        'utf8'
      );
      fs.writeFileSync(geminiMdPath, '# Existing User Instructions\nKeep this untouched.\n', 'utf8');

      // Threshold > Hard-Threshold must fail closed
      await assert.rejects(
        () =>
          installer.runInstall({
            'gemini-dir': geminiDir,
            'install-dir': installDir,
            mode: 'full',
            agent: 'new',
            threshold: '450000',
            'hard-threshold': '435000',
            json: true,
          }),
        /cannot exceed --hard-threshold/
      );

      // Silence console.log during programmatic installer checks
      const origLog = console.log;
      console.log = () => {};
      try {
        // Install full mode with generated default agent
        await installer.runInstall({
          'gemini-dir': geminiDir,
          'install-dir': installDir,
          mode: 'full',
          agent: 'new',
          json: true,
        });

        const mcpAfterFull = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
        assert.ok(mcpAfterFull.mcpServers.third_party);
        assert.ok(mcpAfterFull.mcpServers.chat_history);
        assert.ok(mcpAfterFull.mcpServers.exp_relay);
        const generatedAgentDir = path.join(geminiDir, 'config', 'agents', 'agy-relay-default');
        assert.equal(fs.existsSync(path.join(generatedAgentDir, 'hooks.json')), true);

        // Create a dummy stale .mjs file inside installed exp-relay/ to verify upgrade prunes stale code while keeping .state
        const staleFile = path.join(installDir, 'exp-relay', 'obsolete-legacy.mjs');
        const stateMarker = path.join(installDir, 'exp-relay', '.state', 'keep.json');
        fs.writeFileSync(staleFile, '// obsolete\n', 'utf8');
        fs.mkdirSync(path.dirname(stateMarker), { recursive: true });
        fs.writeFileSync(stateMarker, '{"ok":true}\n', 'utf8');

        // Preview downgrade with --dry-run: plan.detached must transparently list removed MCP / agent / old prompt
        let dryJson = '';
        console.log = (s) => { dryJson += String(s); };
        await installer.runInstall({
          'gemini-dir': geminiDir,
          'install-dir': installDir,
          mode: 'history-only',
          'dry-run': true,
          json: true,
        });
        console.log = () => {};
        const dryPlan = JSON.parse(dryJson).plan;
        assert.deepEqual(dryPlan.detached?.mcpServersRemoved, ['exp_relay']);
        assert.equal(dryPlan.detached?.agent, 'agy-relay-default');
        assert.ok(dryPlan.detached?.promptTargetPath?.endsWith('agent.md'));

        // Switch from full -> history-only: must symmetrically remove exp_relay MCP & generated agent hooks, prune stale file, preserve .state
        await installer.runInstall({
          'gemini-dir': geminiDir,
          'install-dir': installDir,
          mode: 'history-only',
          json: true,
        });

        const mcpAfterDowngrade = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
        assert.ok(mcpAfterDowngrade.mcpServers.third_party, 'Third-party MCP must remain untouched');
        assert.ok(mcpAfterDowngrade.mcpServers.chat_history, 'chat_history MCP must remain active');
        assert.equal(mcpAfterDowngrade.mcpServers.exp_relay, undefined, 'exp_relay MCP must be removed on history-only switch');
        assert.equal(fs.existsSync(generatedAgentDir), false, 'Generated default agent dir must be removed on history-only switch');
        assert.equal(fs.existsSync(staleFile), false, 'Stale .mjs files in installDir must be pruned on sync');
        assert.equal(fs.existsSync(stateMarker), true, '.state directory must be preserved across sync');
        assert.match(fs.readFileSync(geminiMdPath, 'utf8'), /agy-relay-memory:begin/);

        // Uninstall with --purge-state: must restore GEMINI.md & mcp_config.json to exact user baseline
        await installer.runUninstall({
          'gemini-dir': geminiDir,
          'install-dir': installDir,
          'purge-state': true,
          json: true,
        });
      } finally {
        console.log = origLog;
      }

      const mcpAfterUninstall = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
      assert.deepEqual(Object.keys(mcpAfterUninstall.mcpServers), ['third_party']);
      const geminiMdFinal = fs.readFileSync(geminiMdPath, 'utf8');
      assert.equal(geminiMdFinal, '# Existing User Instructions\nKeep this untouched.\n');
      assert.equal(fs.existsSync(installDir), false);
    } finally {
      try { fs.rmSync(instSandbox, { recursive: true, force: true }); } catch {}
    }
  }

  console.log('[PASS] regressions: acyclic DAG, history-only isolation, 64-bit protobuf bounds, Linux/macOS tool_cmd, GENERIC output read, multilingual/UTF-16 offsets, Corpus LRU reuse, MCP stdio framing, stale lock recovery, installer mode-switch symmetry');
}

if (import.meta.main) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-relay-reg-'));
  process.env.AGY_HOME = path.join(tmp, 'antigravity');
  process.env.AGY_RELAY_STATE_DIR = path.join(tmp, 'relay-state');
  process.env.AGY_HISTORY_STATE_DIR = path.join(tmp, 'history-state');
  fs.mkdirSync(path.join(process.env.AGY_HOME, 'brain'), { recursive: true });
  const sumDb = new DatabaseSync(path.join(process.env.AGY_HOME, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      nesting_depth INTEGER DEFAULT 0,
      parent_conversation_id TEXT,
      raw_summary BLOB
    );
  `);
  sumDb.close();

  const { relayDir, historyDir } = resolveDefaultDirs();
  runRegressions({ relayDir, historyDir, mode: 'full', sandbox: tmp })
    .catch((err) => {
      console.error('[FAIL]', err);
      process.exitCode = 1;
    })
    .finally(() => {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    });
}
