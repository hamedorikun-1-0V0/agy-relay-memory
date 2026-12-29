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

    // Cold-tier catalog integration & surviving brain transcript anti-deletion guard
    const SID_COLD_W1 = 'aaaaaaaa-1111-4111-8111-111111111111';
    const SID_COLD_SUB = 'bbbbbbbb-2222-4222-8222-222222222222';
    for (const [cid, reqText] of [
      [SID_COLD_W1, '拆解 Favilla 上下文压缩与 selectOptimalPrefixCut 前缀缓存公式'],
      [SID_COLD_SUB, 'subagent internal worker noise should never enter main index'],
    ]) {
      const cLogs = path.join(agyHome, 'brain', cid, '.system_generated', 'logs');
      fs.mkdirSync(cLogs, { recursive: true });
      fs.writeFileSync(
        path.join(cLogs, 'transcript.jsonl'),
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-16T03:15:00Z', content: `<USER_REQUEST>\n${reqText}\n</USER_REQUEST>` }),
          JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-16T03:16:00Z', content: `已完成 ${reqText} 分析` }),
        ].join('\n') + '\n',
        'utf8'
      );
    }
    const archDir = path.join(agyHome, 'conversations_archive');
    fs.mkdirSync(archDir, { recursive: true });
    fs.writeFileSync(
      path.join(archDir, 'tier-cold-catalog.json'),
      JSON.stringify({
        schema: 1,
        updatedAt: '2026-12-23T00:00:00Z',
        entries: {
          [SID_COLD_W1]: {
            id: SID_COLD_W1,
            isSubagent: false,
            nestingDepth: 0,
            title: 'Favilla Terminal AI Agent',
            stepCount: 2,
            updatedMs: Date.parse('2026-11-16T03:16:00Z'),
            lastModifiedTime: '2026-11-16 03:16:00+00:00',
            workspaceUris: JSON.stringify(['file:///workspace/favilla']),
            relayedToId: SID_XPLAT,
          },
          [SID_COLD_SUB]: {
            id: SID_COLD_SUB,
            isSubagent: true,
            nestingDepth: 1,
            title: '',
            stepCount: 2,
            updatedMs: Date.parse('2026-11-16T03:16:00Z'),
          },
        },
      }),
      'utf8'
    );
    idxMod.syncIndex({ force: true });
    const coldHit = searchMod.toolSearch({ query: 'selectOptimalPrefixCut' });
    assert.match(coldHit, new RegExp(SID_COLD_W1), 'Cold-tiered main conversation must remain searchable');
    const subNoiseHit = searchMod.toolSearch({ query: 'subagent internal worker noise' });
    assert.doesNotMatch(subNoiseHit, new RegExp(SID_COLD_SUB), 'Cold-tiered subagent must remain excluded');
    const coldOutline = searchMod.toolOutline({ session_id: SID_COLD_W1 });
    assert.match(coldOutline, /Favilla Terminal AI Agent/);

    // Even if a session disappears from both summary DB and catalogs while brain transcript still exists, do not delete it
    fs.unlinkSync(path.join(archDir, 'tier-cold-catalog.json'));
    idxMod.syncIndex({ force: true });
    const survivingHit = searchMod.toolSearch({ query: 'selectOptimalPrefixCut' });
    assert.match(survivingHit, new RegExp(SID_COLD_W1), 'Surviving brain transcript must prevent accidental index deletion');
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

    // W26 Regression A: GENERIC step storing launch notice in `content` (with no `output`, source='MODEL')
    // + `schedule` one-shot TimerCondition="any" silent host cancellation upon another task's SYSTEM_MESSAGE
    const nowIso = new Date().toISOString();
    const w26LiveSteps = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: nowIso, content: '<USER_REQUEST>\nAudit workflow\n</USER_REQUEST>' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        created_at: nowIso,
        tool_calls: [{ name: 'run_workflow', args: { Description: 'Audit 1' } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        source: 'MODEL',
        created_at: nowIso,
        content: `Created At: ${nowIso}\nTool is running as a background task with task id: ${LOCK_CONV}/task-244\nTask Description: Audit 1`,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        created_at: nowIso,
        tool_calls: [
          { name: 'run_workflow', args: { Description: 'Audit 2' } },
          { name: 'schedule', args: { DurationSeconds: '240', Prompt: '"Wait for audits"', TimerCondition: '"any"' } },
        ],
      },
      {
        step_index: 4,
        type: 'GENERIC',
        source: 'MODEL',
        created_at: nowIso,
        content: `Created At: ${nowIso}\nTool is running as a background task with task id: ${LOCK_CONV}/task-256\nTask Description: Audit 2`,
      },
      {
        step_index: 5,
        type: 'GENERIC',
        source: 'MODEL',
        created_at: nowIso,
        content: `Created At: ${nowIso}\nTool is running as a background task with task id: ${LOCK_CONV}/task-258\nTask Description: Timer: 4m`,
      },
      // task-244 finishes (host silently cancels TimerCondition="any" task-258 without emitting a cancelled SYSTEM_MESSAGE)
      {
        step_index: 6,
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        created_at: nowIso,
        content: `[Message] timestamp=${nowIso} sender=${LOCK_CONV}/task-244 priority=MESSAGE_PRIORITY_HIGH content=Task id "${LOCK_CONV}/task-244" finished with result:\nDone 1`,
      },
    ];
    const w26MidCheck = core.detectBlockingLiveActivities(LOCK_CONV, w26LiveSteps);
    assert.equal(w26MidCheck.blocked, true, 'GENERIC s.content background workflow task-256 must block relay');
    assert.ok(w26MidCheck.reason.includes(`${LOCK_CONV}/task-256`), 'Blocking reason must report active task-256');
    assert.ok(!w26MidCheck.reason.includes('task-258'), 'TimerCondition="any" timer must auto-retire once task-244 message arrives');

    const w26After256Done = [
      ...w26LiveSteps,
      {
        step_index: 7,
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        created_at: nowIso,
        content: `[Message] timestamp=${nowIso} sender=${LOCK_CONV}/task-256 priority=MESSAGE_PRIORITY_HIGH content=Task id "${LOCK_CONV}/task-256" finished with result:\nDone 2`,
      },
    ];
    assert.equal(
      core.detectBlockingLiveActivities(LOCK_CONV, w26After256Done).blocked,
      false,
      'Once task-256 finishes and TimerCondition="any" timer already retired, relay must unblock'
    );

    // One-shot schedule timer with TimerCondition="never" must block while pending, then unblock when its own [Message] fires
    const timerNeverSteps = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: nowIso, content: '<USER_REQUEST>\nWait 60s\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: nowIso, tool_calls: [{ name: 'schedule', args: { DurationSeconds: '60', Prompt: '"Check status"', TimerCondition: '"never"' } }] },
      { step_index: 2, type: 'GENERIC', source: 'MODEL', created_at: nowIso, content: `Created At: ${nowIso}\nTool is running as a background task with task id: ${LOCK_CONV}/task-90\n` },
    ];
    assert.equal(core.detectBlockingLiveActivities(LOCK_CONV, timerNeverSteps).blocked, true, 'Active TimerCondition="never" timer must block');
    const timerFiredSteps = [
      ...timerNeverSteps,
      { step_index: 3, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', created_at: nowIso, content: `[Message] timestamp=${nowIso} sender=${LOCK_CONV}/task-90 priority=MESSAGE_PRIORITY_HIGH content=Check status` },
    ];
    assert.equal(core.detectBlockingLiveActivities(LOCK_CONV, timerFiredSteps).blocked, false, 'Fired one-shot timer [Message] must retire timer');

    // W26 Regression B: PostInvocation 99-lock vs late background task_result arrival race (zero dual-side stall & zero double-window)
    {
      const hookMod = await importMod(relayDir, 'relay-hook-impl.mjs');
      const workerMod = await importMod(relayDir, 'relay-worker.mjs');
      const RACE_CONV = 'deadbeef-dead-4eef-8eef-deadbeef0026';
      const raceLogDir = path.join(process.env.AGY_HOME, 'brain', RACE_CONV, '.system_generated', 'logs');
      fs.mkdirSync(raceLogDir, { recursive: true });
      const baseRaceSteps = [
        { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: nowIso, content: '<USER_REQUEST>\nRun audit\n</USER_REQUEST>' },
        { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: nowIso, tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.txt' } }] },
        { step_index: 2, type: 'GENERIC', source: 'MODEL', created_at: nowIso, content: 'Showing lines 1-1 of 1\n1: ok' },
      ];
      fs.writeFileSync(
        path.join(raceLogDir, 'transcript_full.jsonl'),
        baseRaceSteps.map((s) => JSON.stringify(s)).join('\n') + '\n',
        'utf8'
      );
      core.saveSessionMeta(RACE_CONV, {
        window: 1,
        isSubagent: false,
        hasExpRelayMcp: true,
        mcpCheckedAt: Date.now(),
        lastHumanStepSeen: 0,
        nudgeCountInWindow: 1,
      });
      const savedEntry = core.validateAndAppendState(
        RACE_CONV,
        {
          task_id: 'race-test',
          title: 'Race test state',
          status: 'in_progress',
          text: 'Saved before late task completion',
          next_step: 'Continue in W2',
        },
        { reuse: true }
      );
      const armedPath = path.join(core.STATE_ROOT, `relay-armed-${RACE_CONV}.json`);
      fs.writeFileSync(
        armedPath,
        JSON.stringify({ convId: RACE_CONV, fromWindow: 1, toWindow: 2, armedAt: Date.now(), stateRef: savedEntry.stateRef }),
        'utf8'
      );

      // Step 1: PostInvocation consumes arm and locks nudgeCountInWindow = 99
      const postOut = await hookMod.run({ hookEventName: 'PostInvocation', conversationId: RACE_CONV });
      assert.equal(postOut.terminationBehavior, 'terminate');
      assert.equal(core.loadSessionMeta(RACE_CONV).nudgeCountInWindow, 99);

      // Step 2: Without any new transcript activity, PreInvocation keeps terminating
      const preIdle = await hookMod.run({ hookEventName: 'PreInvocation', conversationId: RACE_CONV, workspacePaths: [] });
      assert.equal(preIdle.terminationBehavior, 'terminate', '99-lock must hold when no post-save activity arrived');

      // Step 3: Late background task_result arrives 140ms later BEFORE worker creates/delivers new window!
      const lateRaceSteps = [
        ...baseRaceSteps,
        {
          step_index: 3,
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          created_at: nowIso,
          content: `[Message] timestamp=${nowIso} sender=${RACE_CONV}/task-999 priority=MESSAGE_PRIORITY_HIGH content=Task id "${RACE_CONV}/task-999" finished with result:\nLate audit report`,
        },
      ];
      fs.writeFileSync(
        path.join(raceLogDir, 'transcript_full.jsonl'),
        lateRaceSteps.map((s) => JSON.stringify(s)).join('\n') + '\n',
        'utf8'
      );

      const preAfterLate = await hookMod.run({ hookEventName: 'PreInvocation', conversationId: RACE_CONV, workspacePaths: [] });
      assert.notEqual(
        preAfterLate.terminationBehavior,
        'terminate',
        'PreInvocation must unlock 99-lock and let model process late task_result instead of deadlocking'
      );
      assert.ok(core.loadSessionMeta(RACE_CONV).nudgeCountInWindow < 90, 'Unlocked session must not stay at 99 or 90');

      // Step 4: Concurrent/delayed relay-worker must abort cleanly without calling StartCascade / SendUserCascadeMessage and without re-locking to 90
      let rpcSentSeed = false;
      await assert.rejects(
        () =>
          workerMod.runRelay(RACE_CONV, 'model', {
            stateRef: savedEntry.stateRef,
            getQuota: async () => ({ quotaPct: 80 }),
            focus: async () => ({ switched: 0 }),
            callLsRpc: async (method) => {
              if (method === 'GetCascadeTrajectory') {
                return {
                  status: 'CASCADE_RUN_STATUS_IDLE',
                  trajectory: {
                    metadata: { workspaceUris: ['file:///workspace/test'] },
                    executorMetadatas: [{ requestOverrideConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M37' } } }],
                  },
                };
              }
              if (method === 'SendUserCascadeMessage') rpcSentSeed = true;
              return { cascadeId: 'deadbeef-dead-4eef-8eef-deadbeef0027' };
            },
          }),
        /源窗口已因新消息恢复运行|登记后出现新的发言、工具结果或历史改写/
      );
      assert.equal(rpcSentSeed, false, 'Aborted worker must never deliver seed message to a duplicate window');
      const finalRaceMeta = core.loadSessionMeta(RACE_CONV);
      assert.equal(finalRaceMeta.pendingRelayId ?? null, null, 'Aborted worker must not leave dangling pendingRelayId');
      assert.equal(finalRaceMeta.relayedToId ?? null, null, 'Aborted worker must not mark source window relayed');
      assert.ok((finalRaceMeta.nudgeCountInWindow || 0) < 90, 'Recoverable worker abort must not silence window with nudgeCount=90');

      // Interleaving 2: Worker catches frontier drift FIRST (downgrading 99 -> 1) before PreInvocation runs
      core.saveSessionMeta(RACE_CONV, { nudgeCountInWindow: 99, postRelayLockedAt: Date.now(), postRelayUnlockedAt: null });
      await assert.rejects(
        () =>
          workerMod.runRelay(RACE_CONV, 'model', {
            stateRef: savedEntry.stateRef,
            getQuota: async () => ({ quotaPct: 80 }),
            focus: async () => ({ switched: 0 }),
            callLsRpc: async () => ({
              status: 'CASCADE_RUN_STATUS_IDLE',
              trajectory: {
                metadata: { workspaceUris: ['file:///workspace/test'] },
                executorMetadatas: [{ requestOverrideConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M37' } } }],
              },
            }),
          }),
        /登记后出现新的发言、工具结果或历史改写/
      );
      assert.equal(core.loadSessionMeta(RACE_CONV).nudgeCountInWindow, 1, 'Worker-first recoverable abort must reset 99 -> 1 instead of 90');
      const preAfterWorkerAbort = await hookMod.run({ hookEventName: 'PreInvocation', conversationId: RACE_CONV, workspacePaths: [] });
      assert.notEqual(preAfterWorkerAbort.terminationBehavior, 'terminate', 'Subsequent PreInvocation must resume normally after worker-first abort');

      // Interleaving 3: Once worker has claimed pendingRelayId / relayedToId, late PreInvocation MUST terminate (no split-brain)
      core.saveSessionMeta(RACE_CONV, {
        nudgeCountInWindow: 99,
        postRelayLockedAt: Date.now(),
        pendingRelayId: 'deadbeef-dead-4eef-8eef-deadbeef0028',
      });
      const preAfterClaimed = await hookMod.run({ hookEventName: 'PreInvocation', conversationId: RACE_CONV, workspacePaths: [] });
      assert.equal(preAfterClaimed.terminationBehavior, 'terminate', 'Claimed relay target must strictly terminate late source invocations');
    }

    // Local timestamp rendering in handoff documents and exp_relay/history (with ADDITIONAL_METADATA fallback & graceful degradation)
    assert.equal(core.formatLocalTimestamp(''), '');
    assert.equal(core.formatLocalTimestamp('not-a-date'), '');
    const TS_CONV = 'deadbeef-dead-4eef-8eef-deadbeef0002';
    const tsLogDir = path.join(process.env.AGY_HOME, 'brain', TS_CONV, '.system_generated', 'logs');
    fs.mkdirSync(tsLogDir, { recursive: true });
    const t0Iso = '2026-12-16T08:15:00Z';
    const t2Iso = '2026-12-16T10:30:00Z';
    const t4Iso = '2026-12-17T14:45:00+08:00';
    const t6Iso = '2026-12-18T14:20:00Z';
    const tsSteps = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER', created_at: t0Iso, content: '<USER_REQUEST>\nOrigin requirement alpha\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', created_at: '2026-12-16T08:16:00Z', content: 'Acknowledged alpha.', tool_calls: [] },
      { step_index: 2, type: 'USER_INPUT', source: 'USER', created_at: t2Iso, content: '<USER_REQUEST>\nEarlier trail message beta\n</USER_REQUEST>' },
      { step_index: 3, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', created_at: '2026-12-16T10:31:00Z', content: 'Acknowledged beta.', tool_calls: [] },
      // Missing created_at on USER_INPUT must fall back to ADDITIONAL_METADATA local time
      {
        step_index: 4,
        type: 'USER_INPUT',
        source: 'USER',
        content: `<USER_REQUEST>\nFallback metadata turn gamma\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${t4Iso}.\n</ADDITIONAL_METADATA>`,
      },
      { step_index: 5, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', created_at: '2026-12-17T06:46:00Z', content: 'Acknowledged gamma.', tool_calls: [] },
      // Missing timestamp altogether must degrade cleanly without empty brackets
      { step_index: 6, type: 'USER_INPUT', source: 'USER', content: '<USER_REQUEST>\nTimeless turn delta\n</USER_REQUEST>' },
      { step_index: 7, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', content: 'Acknowledged delta.', tool_calls: [] },
      { step_index: 8, type: 'USER_INPUT', source: 'USER', created_at: t6Iso, content: '<USER_REQUEST>\nLatest turn epsilon\n</USER_REQUEST>' },
      { step_index: 9, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', created_at: '2026-12-18T14:21:00Z', content: 'Acknowledged epsilon.', tool_calls: [] },
    ];
    fs.writeFileSync(
      path.join(tsLogDir, 'transcript.jsonl'),
      tsSteps.map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8'
    );
    const docs = core.prepareRelayDocuments(TS_CONV, {
      isMidTurn: true,
      config: { ...core.loadConfig(), recentDialogueTurns: 3 },
      nextConvId: 'deadbeef-dead-4eef-8eef-deadbeef0003',
    });
    const seedText = docs.seed({ handoffPath: '/tmp/handoff-to-w2.md', notesPaths: ['/tmp/handoff-to-w2.notes.md'] });
    const f0 = core.formatLocalTimestamp(t0Iso);
    const f2 = core.formatLocalTimestamp(t2Iso);
    const f4 = core.formatLocalTimestamp(t4Iso);
    const f6 = core.formatLocalTimestamp(t6Iso);
    assert.ok(seedText.includes(`\`#W1:8\` · ${f6}`), 'Seed card latest turn must include local timestamp');
    assert.ok(docs.handoffText.includes(`### 👤 用户（\`#W1:4\` · ${f4}）`), 'Dialogue window must render ADDITIONAL_METADATA fallback timestamp');
    assert.ok(docs.handoffText.includes(`### 👤 用户（\`#W1:6\`）`), 'Timeless turn must degrade cleanly without empty separator');
    assert.ok(!docs.handoffText.includes('`#W1:6` · '), 'Timeless turn must not emit dangling separator');
    assert.ok(docs.handoffText.includes(`\`#W1:2\` · ${f2}`) && docs.handoffText.includes('Earlier trail message beta'), 'Earlier dialogue keeps the complete message and local time');
    assert.ok(docs.usersText.includes(`#W1:2 ${f2} ref=`) && docs.usersText.includes('Earlier trail message beta'), 'User chronology must include the same timestamp and message');
    assert.ok(docs.handoffText.includes(`\`#W1:0\` · ${f0}`), 'Origin section must include local timestamp');

    const legacyHandoff = core.assembleHandoff(TS_CONV, {config:{ ...core.loadConfig(), recentDialogueTurns:3 }});
    assert.ok(legacyHandoff.includes(`- \`#W1:2\` [${f2}] Earlier trail message beta`), 'Legacy single-document trail still includes time');

    const chainMod = await importMod(relayDir, path.join('history', 'chain.mjs'));
    const histSearch = chainMod.history(TS_CONV, { action: 'search', query: 'gamma' });
    assert.ok(histSearch.includes(`[${f4}]`), 'history search must include formatted timestamp');
    const histReadUsers = chainMod.history(TS_CONV, { action: 'read', ref: 'W1:4', context: 'users' });
    assert.ok(histReadUsers.includes(`| ${f4} |`), 'history read header must include formatted timestamp');
    assert.ok(histReadUsers.includes(`前一条 #W1:2 [${f2}]`), 'context=users previous human turn must include timestamp');
    assert.ok(histReadUsers.includes('后续发言 #W1:6 ref='), 'context=users timeless turn must degrade cleanly');
    const histReadAdj = chainMod.history(TS_CONV, { action: 'read', ref: 'W1:8', context: 'adjacent' });
    assert.ok(histReadAdj.includes(`相邻 #9 [${core.formatLocalTimestamp('2026-12-18T14:21:00Z')}]`), 'context=adjacent must include timestamp');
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

  // 11. Opt-In Decision Reranker: Zero-Network Default, Rerank + Scarce-Facet Rescue, Cursor Cache & Fail-Open Fallback
  {
    const idxMod = await importMod(historyDir, 'index-linked.mjs');
    const searchMod = await importMod(historyDir, 'search-linked.mjs');
    const rerankMod = await importMod(historyDir, 'lib/decision-rerank.mjs');

    const memDb = idxMod.createIndex(':memory:');
    const writeParsed = idxMod.prepareChunkWriter(memDb);
    const insSession = memDb.prepare(`
      INSERT INTO sessions (
        session_id, title, workspace, step_count, last_modified, last_modified_ms,
        nesting_depth, fork_parent_id, relay_parent_id, lineage_root_id, first_user_hash,
        has_transcript, transcript_mtime_ms, transcript_size, user_turns, entities_summary, indexed_at_ms
      ) VALUES (?, ?, '/workspace/synth', 6, '2026-12-18 12:00:00', ?, 0, '', '', ?, ?, 1, ?, 0, 2, '', ?)
    `);

    const seedSessions = [
      { id: '10000000-0000-4000-8000-000000000001', title: 'Alpha Noise 1', text: 'harness benchmark alpha alpha alpha' },
      { id: '10000000-0000-4000-8000-000000000002', title: 'Alpha Noise 2', text: 'harness benchmark alpha alpha' },
      { id: '10000000-0000-4000-8000-000000000003', title: 'Alpha Noise 3', text: 'harness benchmark alpha' },
      { id: '10000000-0000-4000-8000-000000000004', title: 'True Target', text: 'harness migration true_answer_marker' },
      { id: '10000000-0000-4000-8000-000000000005', title: 'Scarce Beta Target', text: 'rare_beta_component harness integration' },
    ];
    for (let i = 0; i < seedSessions.length; i++) {
      const s = seedSessions[i];
      const ts = 1766000000000 + i * 1000;
      const parsed = idxMod.assembleEntries(s.title, [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-18T12:00:00Z', content: `<USER_REQUEST>\n${s.text}\n</USER_REQUEST>` },
        { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-18T12:00:05Z', content: `Reply for ${s.text}` },
      ]);
      writeParsed({ sessionId: s.id, title: s.title }, parsed);
      insSession.run(s.id, s.title, ts, s.id, parsed.firstUserHash, ts, ts);
    }

    try {
      // (a) Default unconfigured state: zero fetch calls, pure local FTS5
      rerankMod.clearDecisionRerankCache();
      const defaultCfg = rerankMod.resolveDecisionRerankConfig();
      assert.equal(defaultCfg.enabled, false);
      let unconfiguredFetches = 0;
      const defaultOut = await searchMod.toolSearchAsync(
        { query: 'harness', limit: 3 },
        memDb,
        { fetchImpl: async () => { unconfiguredFetches += 1; throw new Error('must not call fetch when unconfigured'); } }
      );
      assert.equal(unconfiguredFetches, 0, 'Unconfigured decision reranker must never issue network calls');
      assert.doesNotMatch(defaultOut, /decision=/);

      // (b) Non-loopback URL must never attempt local gateway SQLite key discovery
      const remoteNoKey = rerankMod.resolveDecisionRerankConfig({
        endpoint: 'https://openrouter.ai/api/v1/decisions',
        gatewayDbPath: path.join(sandbox, 'nonexistent-gw.db'),
      });
      assert.equal(remoteNoKey.enabled, false);
      assert.equal(remoteNoKey.reason, 'missing_api_key');

      // (c) Opt-in mock decision API: boosts True Target (#04 -> 0.96), rescues scarce facet (#05 -> 0.42 into Top-3), and caches cursor page 2
      let mockFetchCalls = 0;
      const mockFetch = async (_url, init) => {
        mockFetchCalls += 1;
        const body = JSON.parse(init.body);
        const answers = { inject_retrieved_history: { noul: 0.92 } };
        for (const k of Object.keys(body.questions)) {
          if (k === 'inject_retrieved_history') continue;
          const blockRe = new RegExp(`--- \\[${k}\\] ---\\n([\\s\\S]*?)(?=\\n--- \\[c|\\n\\nSearch Request:)`);
          const card = blockRe.exec(body.state)?.[1] || '';
          if (card.includes('True Target')) answers[k] = { noul: 0.96 };
          else if (card.includes('Scarce Beta Target')) answers[k] = { noul: 0.42 };
          else answers[k] = { noul: 0.75 };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ model: 'liquid/d1.3-ultra', answers }),
        };
      };

      const optInCfg = {
        enabled: true,
        endpoint: 'https://openrouter.ai/api/v1/decisions',
        apiKey: 'sk-synth-test',
        model: 'liquid/d1.3-ultra',
        fetchImpl: mockFetch,
      };
      const page1 = await searchMod.toolSearchAsync(
        { queries: ['harness alpha', 'rare_beta_component'], limit: 3 },
        memDb,
        optInCfg
      );
      assert.equal(mockFetchCalls, 1);
      assert.match(page1, /1\.\s+\[[^\]]+\]\s+10000000-0000-4000-8000-000000000004\s+\|\s+score=[0-9.]+\s+\|\s+decision=0\.960/);
      assert.match(page1, /10000000-0000-4000-8000-000000000005/, 'Scarce facet target must be rescued into Top-3');

      const cur = /后续 cursor=([0-9]+\.[0-9]+\.[a-f0-9]{24})/.exec(page1)?.[1];
      assert.ok(cur, 'Expected pagination cursor on page 1');
      const page2 = await searchMod.toolSearchAsync(
        { queries: ['harness alpha', 'rare_beta_component'], limit: 3, cursor: cur },
        memDb,
        optInCfg
      );
      assert.equal(mockFetchCalls, 1, 'Cursor page 2 must reuse in-memory rerank cache without extra HTTP calls');
      assert.match(page2, /缓存）/);

      // (d) Upstream 503 failure: 100% fail-open fallback to FTS5 without throwing
      rerankMod.clearDecisionRerankCache();
      const failOpenOut = await searchMod.toolSearchAsync(
        { query: 'harness', rerank: true, limit: 3 },
        memDb,
        {
          enabled: true,
          endpoint: 'https://openrouter.ai/api/v1/decisions',
          apiKey: 'sk-synth-test',
          fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
        }
      );
      assert.match(failOpenOut, /已自动回退本地 FTS5 词法排序/);
      assert.match(failOpenOut, /10000000-0000-4000-8000-000000000003/);
      assert.doesNotMatch(failOpenOut, /decision=/);
    } finally {
      rerankMod.clearDecisionRerankCache();
      memDb.close();
    }
  }

  // 13. toolRead(last=N) preserves early human turns across >100 tool steps & exp_relay history(action="windows")
  {
    const idxMod = await importMod(historyDir, 'index-linked.mjs');
    const searchMod = await importMod(historyDir, 'search-linked.mjs');
    const memDb = idxMod.createIndex(':memory:');
    try {
      const longTurnSid = '30000000-0000-4000-8000-000000000001';
      memDb.prepare('INSERT INTO sessions(session_id, title, has_transcript) VALUES (?, ?, 1)').run(longTurnSid, 'Long Tool Turn');
      const logDir = path.join(process.env.AGY_HOME, 'brain', longTurnSid, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const rows = Array.from({ length: 160 }, (_, i) =>
        i === 0
          ? { step_index: 0, created_at: '2026-12-20T00:00:00Z', type: 'USER_INPUT', content: '<USER_REQUEST>\nearly-human-turn-0\n</USER_REQUEST>' }
          : { step_index: i, created_at: '2026-12-20T00:00:01Z', type: 'GENERIC', source: 'TOOL', output: `tool-out-${i}` }
      );
      fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
      const readLast6 = searchMod.toolRead({ session_id: longTurnSid, last: 6 }, memDb);
      assert.ok(readLast6.includes('early-human-turn-0'), 'toolRead(last=6) must not drop human turn before 159 tool steps');

      if (mode === 'full') {
        const relayMcp = await importMod(relayDir, 'relay-mcp.mjs');
        const winListRes = await relayMcp.handleToolCall('history', { conversation_id: longTurnSid, action: 'windows' });
        const winListObj = JSON.parse(winListRes.content[0].text);
        assert.equal(winListObj.total, 1);
        assert.equal(winListObj.windows[0].session_id, longTurnSid);
        assert.equal(winListObj.windows[0].log, 'compact');
        const winDetailRes = await relayMcp.handleToolCall('history', { conversation_id: longTurnSid, action: 'windows', window_ref: 'W1' });
        const winDetailObj = JSON.parse(winDetailRes.content[0].text);
        assert.equal(winDetailObj.detail.human_turns, 1);
        assert.ok(winDetailObj.detail.first_user_ref?.includes('#0/text@'));
      }
    } finally {
      memDb.close();
    }
  }

  // 14. Cross-session entity evolution signpost (both modes) & structured array merging / open_questions / CJK chain IDF (full mode)
  {
    const idxMod = await importMod(historyDir, 'index-linked.mjs');
    const searchMod = await importMod(historyDir, 'search-linked.mjs');
    const memDb = idxMod.createIndex(':memory:');
    try {
      const writeParsed = idxMod.prepareChunkWriter(memDb);
      const ins = memDb.prepare(`
        INSERT INTO sessions (
          session_id, title, workspace, step_count, last_modified, last_modified_ms,
          lineage_root_id, has_transcript, user_turns, entities_summary
        ) VALUES (?, ?, '/ws/evo', 2, ?, ?, ?, 1, 1, ?)
      `);
      const sOld = '41000000-0000-4000-8000-000000000001';
      const sNew = '41000000-0000-4000-8000-000000000002';
      for (const [sid, title, dt, ms, body] of [
        [sOld, 'Old Spec V1', '2026-12-01 09:00:00', 1764579600000, 'legacy_spec_v1_token'],
        [sNew, 'New Spec V2', '2026-12-25 09:00:00', 1766653200000, 'revised_spec_v2_token'],
      ]) {
        const p = idxMod.assembleEntries(title, [
          { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T00:00:00Z', content: `<USER_REQUEST>\n${body}\n</USER_REQUEST>` },
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-01T00:00:05Z',
            content: 'edited core_pipeline.mjs',
            tool_calls: [{ name: 'edit_file', args: { Path: '/ws/evo/src/core_pipeline.mjs' } }],
          },
        ]);
        writeParsed({ sessionId: sid, title }, p);
        ins.run(sid, title, dt, ms, sid, p.entitiesSummary);
      }
      const resOld = searchMod.toolSearch({ query: 'legacy_spec_v1_token' }, memDb);
      assert.ok(resOld.includes('↳ 后续关联：同核心文件 core_pipeline.mjs') && resOld.includes('New Spec V2'));
    } finally {
      memDb.close();
    }
  }

  console.log('[PASS] regressions: acyclic DAG, history-only isolation, 64-bit protobuf bounds, Linux/macOS tool_cmd, GENERIC output read, multilingual/UTF-16 offsets, Corpus LRU reuse, MCP stdio framing, stale lock recovery, installer mode-switch symmetry, opt-in decision rerank, last=N turn preservation & windows directory');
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
