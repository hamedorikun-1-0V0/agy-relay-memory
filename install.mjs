#!/usr/bin/env node
// Deterministic, idempotent, rollback-safe installer for agy-relay-memory
// Zero npm dependencies; requires Node.js v24+ (or v22.13+ with built-in node:sqlite)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = '1.0.0';
const FENCE_BEGIN_RE = /<!--\s*agy-relay-memory:begin\b[^>]*-->/;
const FENCE_BLOCK_RE = /\n?<!--\s*agy-relay-memory:begin\b[^>]*-->[\s\S]*?<!--\s*agy-relay-memory:end\s*-->\n?/g;
const DEFAULT_AGENT_NAME = 'agy-relay-default';
const HOOK_KEY = 'exp-context-relay';
const BOOL_FLAGS = new Set([
  'json',
  'dry-run',
  'purge-state',
  'skip-prompt',
  'workflow-self-guard',
  'help',
]);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      positionals.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    if (eq !== -1) {
      const k = a.slice(2, eq);
      const v = a.slice(eq + 1);
      flags[k] = BOOL_FLAGS.has(k) ? !['false', '0', 'no'].includes(v.toLowerCase()) : v;
    } else {
      const k = a.slice(2);
      if (BOOL_FLAGS.has(k)) {
        flags[k] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[k] = next;
        i++;
      } else {
        flags[k] = true;
      }
    }
  }
  return { command: positionals[0] || 'help', positionals, flags };
}

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function toAgentFrontmatterPath(absPath) {
  const norm = toPosix(path.resolve(absPath));
  if (process.platform === 'win32' && /^[Cc]:\//.test(norm)) {
    return norm.slice(2);
  }
  return norm;
}

function fromAgentFrontmatterPath(rawPath) {
  const trimmed = String(rawPath || '').trim().replace(/^["']|["']$/g, '');
  if (!trimmed) return '';
  if (process.platform === 'win32' && trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    const drive = path.parse(os.homedir()).root.replace(/\\$/, '') || 'C:';
    return path.resolve(`${drive}${trimmed}`);
  }
  return path.resolve(trimmed);
}

function formatHookCmd(nodeExe, scriptPath) {
  const safeSimple = (s) => /^[A-Za-z0-9_./:-]+$/.test(s);
  if (process.platform === 'win32') {
    const nPosix = toPosix(nodeExe);
    const sPosix = toPosix(scriptPath);
    if (safeSimple(nPosix) && safeSimple(sPosix)) {
      return `${nPosix} --no-warnings ${sPosix}`;
    }
    // Windows cmd.exe /c strips outer quotes when a command starts and ends with '"'
    // (e.g. "C:\Program Files\nodejs\node.exe" ... "C:\Users\John Doe\...").
    // Prefixing `call ` with native backslashes guarantees safe execution under both `cmd /c` and `cmd /s /c`.
    const nWin = path.resolve(nodeExe).replace(/"/g, '""');
    const sWin = path.resolve(scriptPath).replace(/"/g, '""');
    return `call "${nWin}" --no-warnings "${sWin}"`;
  }
  const shQuote = (p) => {
    const s = String(p || '');
    return safeSimple(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
  };
  return `${shQuote(nodeExe)} --no-warnings ${shQuote(scriptPath)}`;
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function readJsonStrictForMerge(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Root JSON value must be an object.');
    }
    return parsed;
  } catch (err) {
    throw new Error(
      `Refusing to overwrite malformed JSON file "${filePath}" (${err.message}). Fix the syntax error first and re-run.`
    );
  }
}

function writeTextAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function writeJsonAtomic(filePath, obj) {
  writeTextAtomic(filePath, JSON.stringify(obj, null, 2) + '\n');
}

function resolvePaths(flags) {
  // If run directly from an installed copy (e.g. `node /custom/dir/install.mjs verify|uninstall`),
  // auto-discover its sibling install-manifest.json unless overridden explicitly by flags.
  const localManifestPath = path.join(__dirname, 'install-manifest.json');
  const localManifest = !flags['install-dir'] && fs.existsSync(localManifestPath)
    ? readJsonSafe(localManifestPath, null)
    : null;

  const geminiDir = path.resolve(
    String(flags['gemini-dir'] || process.env.AGY_GEMINI_DIR || localManifest?.geminiDir || path.join(os.homedir(), '.gemini'))
  );
  const agyDir = path.resolve(
    String(flags['agy-dir'] || process.env.AGY_HOME || path.join(geminiDir, 'antigravity'))
  );
  const configDir = path.join(geminiDir, 'config');
  const installDir = path.resolve(
    String(flags['install-dir'] || (localManifest ? __dirname : path.join(configDir, 'agy-relay-memory')))
  );
  const mcpConfigPath = path.join(configDir, 'mcp_config.json');
  const agentsDir = path.join(configDir, 'agents');
  const geminiMdPath = path.join(geminiDir, 'GEMINI.md');
  const manifestPath = path.join(installDir, 'install-manifest.json');
  return { geminiDir, agyDir, configDir, installDir, mcpConfigPath, agentsDir, geminiMdPath, manifestPath };
}

function resolveCdpPortFile() {
  if (process.env.AGY_CDP_PORT_FILE) return path.resolve(process.env.AGY_CDP_PORT_FILE);
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Antigravity', 'DevToolsActivePort');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdgConfig, 'Antigravity', 'DevToolsActivePort');
}

async function checkSqliteSupport() {
  try {
    const mod = await import('node:sqlite');
    return typeof mod.DatabaseSync === 'function';
  } catch {
    return false;
  }
}

function discoverCandidateNodes() {
  const home = os.homedir();
  const candidates = new Set();
  const addIfExists = (p) => {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) candidates.add(path.resolve(p));
    } catch {}
  };
  const scanVersionDirs = (root, subBin) => {
    try {
      if (!root || !fs.existsSync(root)) return;
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const m = /^v?(\d+)\./.exec(ent.name);
        if (m && Number(m[1]) >= 22) {
          addIfExists(path.join(root, ent.name, ...subBin));
        }
      }
    } catch {}
  };

  if (process.platform === 'win32') {
    addIfExists('C:\\nvm4w\\nodejs\\node.exe');
    addIfExists('C:\\Program Files\\nodejs\\node.exe');
    addIfExists(path.join(home, 'scoop', 'apps', 'nodejs', 'current', 'node.exe'));
    addIfExists(path.join(home, 'scoop', 'apps', 'nodejs-lts', 'current', 'node.exe'));
    addIfExists(path.join(home, '.volta', 'bin', 'node.exe'));
    if (process.env.NVM_HOME) scanVersionDirs(process.env.NVM_HOME, ['node.exe']);
    if (process.env.APPDATA) scanVersionDirs(path.join(process.env.APPDATA, 'nvm'), ['node.exe']);
    if (process.env.LOCALAPPDATA) scanVersionDirs(path.join(process.env.LOCALAPPDATA, 'fnm', 'node-versions'), ['installation', 'node.exe']);
  } else {
    addIfExists('/opt/homebrew/bin/node');
    addIfExists('/usr/local/bin/node');
    addIfExists('/usr/bin/node');
    addIfExists(path.join(home, '.volta', 'bin', 'node'));
    scanVersionDirs(path.join(home, '.nvm', 'versions', 'node'), ['bin', 'node']);
    scanVersionDirs(path.join(home, '.fnm', 'node-versions'), ['installation', 'bin', 'node']);
    scanVersionDirs(path.join(home, '.local', 'share', 'fnm', 'node-versions'), ['installation', 'bin', 'node']);
  }
  candidates.delete(path.resolve(process.execPath));
  return [...candidates].sort();
}

function verifyNodeCandidatesForSqlite(candidates) {
  const verified = [];
  for (const bin of candidates) {
    try {
      const out = execFileSync(
        bin,
        ['--no-warnings', '-e', "import('node:sqlite').then(m=>{if(typeof m.DatabaseSync==='function')console.log(process.version);else process.exit(1)}).catch(()=>process.exit(1))"],
        { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
      if (out) verified.push({ path: bin, version: out });
    } catch {}
  }
  return verified;
}

function parseAgentFrontmatter(raw) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!m) return { hasFrontmatter: false, body: raw, name: '', hooks: [], excludeDefaultComponents: false };
  const fm = m[1];
  const name = (fm.match(/^name:\s*(.+)$/m)?.[1] || '').trim().replace(/^["']|["']$/g, '');
  const excludeDefaultComponents = /^excludeDefaultComponents:\s*true\b/m.test(fm);
  const hooks = [];
  const hm = /^hooks:\s*\r?\n((?:[ \t]+-[ \t]+.+\r?\n?)*)/m.exec(fm);
  if (hm) {
    for (const line of hm[1].split(/\r?\n/)) {
      const lm = /^[ \t]+-[ \t]+(.+)$/.exec(line);
      if (lm) hooks.push(lm[1].trim().replace(/^["']|["']$/g, ''));
    }
  }
  return { hasFrontmatter: true, fmRaw: fm, fmFull: m[0], name, hooks, excludeDefaultComponents };
}

function scanCustomAgents(agentsDir) {
  if (!fs.existsSync(agentsDir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(agentsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const agentMdPath = path.join(agentsDir, ent.name, 'agent.md');
    if (!fs.existsSync(agentMdPath)) continue;
    const raw = fs.readFileSync(agentMdPath, 'utf8');
    const parsed = parseAgentFrontmatter(raw);
    const resolvedHooks = parsed.hooks.map(fromAgentFrontmatterPath).filter(Boolean);
    const defaultHooksPath = path.join(agentsDir, ent.name, 'hooks.json');
    out.push({
      dirName: ent.name,
      name: parsed.name || ent.name,
      agentMdPath,
      hooksPaths: resolvedHooks,
      primaryHooksPath: resolvedHooks[0] || defaultHooksPath,
      hasHooksField: parsed.hooks.length > 0,
      hasRelayFence: FENCE_BEGIN_RE.test(raw),
      excludeDefaultComponents: parsed.excludeDefaultComponents,
    });
  }
  return out.sort((a, b) => a.dirName.localeCompare(b.dirName));
}

function resolvePackageSourceDir() {
  // Works both from the cloned repo root (./packages/...) and from an installed copy (<installDir>/...)
  if (fs.existsSync(path.join(__dirname, 'packages', 'exp-relay', 'core.mjs'))) {
    return {
      isRepoRoot: true,
      relaySrc: path.join(__dirname, 'packages', 'exp-relay'),
      historySrc: path.join(__dirname, 'packages', 'chat-history-mcp'),
      promptsSrc: path.join(__dirname, 'prompts'),
      testsSrc: path.join(__dirname, 'tests'),
    };
  }
  return {
    isRepoRoot: false,
    relaySrc: path.join(__dirname, 'exp-relay'),
    historySrc: path.join(__dirname, 'chat-history-mcp'),
    promptsSrc: path.join(__dirname, 'prompts'),
    testsSrc: path.join(__dirname, 'tests'),
  };
}

function copyTreeClean(srcDir, dstDir) {
  const isProtected = (name) => name === '.state' || name.startsWith('.backup') || name === 'node_modules';
  fs.mkdirSync(dstDir, { recursive: true });
  const srcEntries = fs.readdirSync(srcDir, { withFileTypes: true }).filter((e) => !isProtected(e.name));
  const keepNames = new Set(srcEntries.map((e) => e.name));

  for (const existing of fs.readdirSync(dstDir, { withFileTypes: true })) {
    if (isProtected(existing.name) || keepNames.has(existing.name)) continue;
    fs.rmSync(path.join(dstDir, existing.name), { recursive: true, force: true });
  }

  for (const ent of srcEntries) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) copyTreeClean(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}

function upsertFencedPrompt(existingText, snippetBody, mode, lang) {
  const block = `<!-- agy-relay-memory:begin v=${VERSION} mode=${mode} lang=${lang} -->\n${snippetBody.trim()}\n<!-- agy-relay-memory:end -->`;
  const normalized = String(existingText || '');
  if (FENCE_BLOCK_RE.test(normalized)) {
    FENCE_BLOCK_RE.lastIndex = 0;
    return normalized.replace(FENCE_BLOCK_RE, `\n${block}\n`).replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
  }
  if (!normalized.trim()) return block + '\n';
  return normalized.trimEnd() + '\n\n' + block + '\n';
}

function stripFencedPrompt(existingText) {
  const normalized = String(existingText || '');
  if (!FENCE_BLOCK_RE.test(normalized)) return { changed: false, text: normalized };
  FENCE_BLOCK_RE.lastIndex = 0;
  const cleaned = normalized.replace(FENCE_BLOCK_RE, '\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  return { changed: true, text: cleaned ? cleaned + '\n' : '' };
}

function ensureFrontmatterHooks(agentMdText, hooksPath) {
  const parsed = parseAgentFrontmatter(agentMdText);
  const fmPath = toAgentFrontmatterPath(hooksPath);
  if (!parsed.hasFrontmatter) {
    return `---\nhooks:\n  - ${fmPath}\n---\n${agentMdText}`;
  }
  if (parsed.hooks.some((h) => toPosix(fromAgentFrontmatterPath(h)).toLowerCase() === toPosix(path.resolve(hooksPath)).toLowerCase())) {
    return agentMdText;
  }
  const nl = agentMdText.includes('\r\n') ? '\r\n' : '\n';
  if (/^hooks:\s*$/m.test(parsed.fmRaw)) {
    const nextFm = parsed.fmRaw.replace(/^hooks:\s*$/m, `hooks:${nl}  - ${fmPath}`);
    return agentMdText.replace(parsed.fmFull, `---${nl}${nextFm}${nl}---`);
  }
  const nextFm = `${parsed.fmRaw.trimEnd()}${nl}hooks:${nl}  - ${fmPath}`;
  return agentMdText.replace(parsed.fmFull, `---${nl}${nextFm}${nl}---`);
}

function removeFrontmatterHook(agentMdText, hooksPath) {
  const parsed = parseAgentFrontmatter(agentMdText);
  if (!parsed.hasFrontmatter || parsed.hooks.length === 0) return { changed: false, text: agentMdText };
  const targetNorm = toPosix(path.resolve(hooksPath)).toLowerCase();
  const nl = agentMdText.includes('\r\n') ? '\r\n' : '\n';
  const lines = parsed.fmRaw.split(/\r?\n/);
  const out = [];
  let inHooks = false;
  let hooksHeaderIdx = -1;
  let remainingHooks = 0;
  let removed = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inHooks && /^hooks:\s*$/.test(line)) {
      inHooks = true;
      hooksHeaderIdx = out.length;
      out.push(line);
      continue;
    }
    if (inHooks) {
      const m = /^[ \t]+-[ \t]+(.+)$/.exec(line);
      if (m) {
        const resolved = toPosix(fromAgentFrontmatterPath(m[1])).toLowerCase();
        if (resolved === targetNorm) {
          removed = true;
          continue;
        }
        remainingHooks++;
        out.push(line);
        continue;
      }
      inHooks = false;
    }
    out.push(line);
  }
  if (!removed) return { changed: false, text: agentMdText };
  if (remainingHooks === 0 && hooksHeaderIdx >= 0) {
    out.splice(hooksHeaderIdx, 1);
  }
  const nextFm = out.join(nl).trimEnd();
  const nextText = agentMdText.replace(parsed.fmFull, `---${nl}${nextFm}${nl}---`);
  return { changed: true, text: nextText };
}

function buildHookEntry(nodePath, relayHookScript) {
  const cmd = formatHookCmd(nodePath, relayHookScript);
  return {
    PreInvocation: [{ type: 'command', command: cmd, timeout: 5 }],
    PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: cmd, timeout: 5 }] }],
    PostInvocation: [{ type: 'command', command: cmd, timeout: 5 }],
  };
}

function buildDefaultAgentMd(hooksPath, promptSnippet, lang) {
  const fmPath = toAgentFrontmatterPath(hooksPath);
  const desc = lang === 'en'
    ? 'Antigravity default agent with zero-summary window relay and cross-session history recall.'
    : 'Antigravity 原厂增强壳：完整继承官方工具，并挂载跨窗口零摘要自动接力与跨会话历史召回。';
  const header = [
    '---',
    `name: ${DEFAULT_AGENT_NAME}`,
    `description: ${desc}`,
    'mainAgent: true',
    'subagent: false',
    'excludeDefaultComponents: false',
    'inheritCustomizations: true',
    'inheritMcp: true',
    'hooks:',
    `  - ${fmPath}`,
    '---',
    '',
  ].join('\n');
  return upsertFencedPrompt(header, promptSnippet, 'full', lang);
}

async function runDoctor(flags) {
  const p = resolvePaths(flags);
  const sqliteOk = await checkSqliteSupport();
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const summaryDbExists = fs.existsSync(path.join(p.agyDir, 'conversation_summaries.db'));
  const daemonDir = path.join(p.agyDir, 'daemon');
  const daemonCount = fs.existsSync(daemonDir)
    ? fs.readdirSync(daemonDir).filter((f) => f.startsWith('hub_') && f.endsWith('.json')).length
    : 0;
  const cdpFile = resolveCdpPortFile();
  const cdpAvailable = fs.existsSync(cdpFile);
  const mcpRawExists = fs.existsSync(p.mcpConfigPath);
  let mcpParseError = null;
  let mcpConfig = null;
  if (mcpRawExists) {
    try {
      mcpConfig = readJsonStrictForMerge(p.mcpConfigPath);
    } catch (err) {
      mcpParseError = err.message;
    }
  }
  const existingMcp = {
    exists: mcpRawExists,
    malformed: Boolean(mcpParseError),
    hasExpRelay: Boolean(mcpConfig?.mcpServers?.exp_relay),
    expRelayArgs: mcpConfig?.mcpServers?.exp_relay?.args || null,
    hasChatHistory: Boolean(mcpConfig?.mcpServers?.chat_history),
    chatHistoryArgs: mcpConfig?.mcpServers?.chat_history?.args || null,
  };
  const customAgents = scanCustomAgents(p.agentsDir);
  const existingManifest = readJsonSafe(p.manifestPath, null);
  const candidateNodes = discoverCandidateNodes();
  const verifiedCandidateNodes = sqliteOk ? [] : verifyNodeCandidatesForSqlite(candidateNodes);

  const blockers = [];
  const warnings = [];
  if (mcpParseError) {
    blockers.push(mcpParseError);
  }
  if (!sqliteOk) {
    const hint = verifiedCandidateNodes.length > 0
      ? ` Verified compatible Node binary: ${verifiedCandidateNodes.map((c) => `${c.path} (${c.version})`).join(', ')}. Re-run with: "${verifiedCandidateNodes[0].path}" install.mjs doctor`
      : ' Please install or run with Node.js v24+ (or v22.13+).';
    blockers.push(`Current Node.js (${process.version}) lacks built-in node:sqlite.${hint}`);
  } else if (nodeMajor < 24) {
    warnings.push(`Node.js ${process.version} has node:sqlite, but Node.js v24+ is recommended.`);
  }
  if (!fs.existsSync(p.agyDir)) {
    warnings.push(`Antigravity data directory not found at ${p.agyDir}. Make sure Antigravity Desktop has been launched at least once.`);
  }
  if (!cdpAvailable) {
    warnings.push('DevToolsActivePort not found: automatic foreground tab focus after relay will be skipped gracefully (relay itself still works).');
  }

  let recommendedCommand = 'node install.mjs install --mode=full --agent=new --dry-run';
  if (customAgents.length === 1) {
    recommendedCommand = `node install.mjs install --mode=full --agent=${customAgents[0].dirName} --dry-run`;
  } else if (customAgents.length > 1) {
    recommendedCommand = `node install.mjs install --mode=full --agent=<choose_from:${customAgents.map((a) => a.dirName).join('|')}|new> --dry-run`;
  }

  const report = {
    ok: blockers.length === 0,
    version: VERSION,
    platform: process.platform,
    nodeVersion: process.version,
    nodePath: process.execPath,
    sqliteOk,
    candidateNodes,
    verifiedCandidateNodes,
    paths: {
      geminiDir: p.geminiDir,
      agyDir: p.agyDir,
      installDir: p.installDir,
      mcpConfigPath: p.mcpConfigPath,
      geminiMdPath: p.geminiMdPath,
    },
    antigravity: {
      dataDirExists: fs.existsSync(p.agyDir),
      summaryDbExists,
      activeDaemonCount: daemonCount,
      cdpAutoFocusAvailable: cdpAvailable,
    },
    existingMcp,
    customAgents: customAgents.map((a) => ({
      dirName: a.dirName,
      name: a.name,
      hasHooksField: a.hasHooksField,
      hasRelayFence: a.hasRelayFence,
      excludeDefaultComponents: a.excludeDefaultComponents,
    })),
    existingInstall: existingManifest
      ? {
          version: existingManifest.version,
          mode: existingManifest.mode,
          installedAt: existingManifest.installedAt,
          agentDirName: existingManifest.agent?.dirName || null,
        }
      : null,
    blockers,
    warnings,
    recommendedCommand,
  };

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`=== agy-relay-memory doctor (v${VERSION}) ===`);
    console.log(`Node.js     : ${report.nodeVersion} (${report.nodePath}) | node:sqlite=${sqliteOk ? 'OK' : 'MISSING'}`);
    console.log(`Platform    : ${report.platform}`);
    console.log(`Antigravity : dir=${report.antigravity.dataDirExists} | summaryDB=${summaryDbExists} | daemons=${daemonCount} | cdpAutoFocus=${cdpAvailable}`);
    console.log(`Install Dir : ${p.installDir}`);
    console.log(`Existing MCP: exp_relay=${existingMcp.hasExpRelay} | chat_history=${existingMcp.hasChatHistory}`);
    console.log(`CustomAgents: ${customAgents.length ? customAgents.map((a) => `${a.dirName}${a.excludeDefaultComponents ? '(custom-tools)' : ''}`).join(', ') : '(none)'}`);
    if (report.existingInstall) {
      console.log(`Installed   : v${report.existingInstall.version} (mode=${report.existingInstall.mode}, agent=${report.existingInstall.agentDirName || 'none'})`);
    }
    for (const b of blockers) console.log(`[BLOCKER] ${b}`);
    for (const w of warnings) console.log(`[WARN]    ${w}`);
    console.log(`Next step   : ${recommendedCommand}`);
  }
  if (!report.ok) process.exitCode = 1;
}

function loadPromptSnippet(promptsSrc, mode, lang) {
  const file = path.join(promptsSrc, `${mode}.${lang}.md`);
  if (!fs.existsSync(file)) throw new Error(`Prompt template not found: ${file}`);
  return fs.readFileSync(file, 'utf8');
}

function backupFile(filePath, backupRoot, geminiDir, backedUp) {
  if (!fs.existsSync(filePath)) return;
  const rel = path.relative(geminiDir, filePath).replace(/^(\.\.[\\/])+/, '_ext_/');
  const dst = path.join(backupRoot, rel);
  if (backedUp.has(filePath)) return;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(filePath, dst);
  backedUp.add(filePath);
}

async function runInstall(flags) {
  const p = resolvePaths(flags);
  const src = resolvePackageSourceDir();
  if (!src.isRepoRoot) {
    throw new Error('install must be run from the cloned repository root containing packages/ and prompts/.');
  }
  const sqliteOk = await checkSqliteSupport();
  if (!sqliteOk) {
    throw new Error(`Current Node.js (${process.version}) does not support node:sqlite. Run with Node.js v24+.`);
  }

  const customAgents = scanCustomAgents(p.agentsDir);
  const existingManifest = readJsonSafe(p.manifestPath, null);

  // On upgrade / reinstall, inherit previously recorded mode, lang, and skip-prompt unless explicitly overridden.
  const mode = String(flags.mode ?? existingManifest?.mode ?? 'full').trim().toLowerCase();
  if (!['full', 'history-only'].includes(mode)) {
    throw new Error(`Invalid --mode "${mode}". Expected "full" or "history-only".`);
  }
  const lang = String(flags.lang ?? existingManifest?.lang ?? 'zh').trim().toLowerCase();
  if (!['zh', 'en'].includes(lang)) {
    throw new Error(`Invalid --lang "${lang}". Expected "zh" or "en".`);
  }
  const skipPrompt = flags['skip-prompt'] !== undefined
    ? Boolean(flags['skip-prompt'])
    : Boolean(existingManifest && existingManifest.promptTargetPath === null);
  const quotaGuardMode = flags['quota-guard'] !== undefined ? String(flags['quota-guard']).trim().toLowerCase() : null;
  if (quotaGuardMode !== null && !['auto', 'strict', 'skip-unknown', 'off'].includes(quotaGuardMode)) {
    throw new Error(`Invalid --quota-guard "${quotaGuardMode}". Expected auto, strict, skip-unknown, or off.`);
  }
  const dryRun = Boolean(flags['dry-run']);
  const nodePath = path.resolve(String(flags['node-path'] || process.execPath));
  const thresholdTokens = flags.threshold !== undefined ? Number(flags.threshold) : null;
  const hardThresholdTokens = flags['hard-threshold'] !== undefined ? Number(flags['hard-threshold']) : null;
  if (thresholdTokens !== null && (!Number.isInteger(thresholdTokens) || thresholdTokens < 50000)) {
    throw new Error('--threshold must be an integer >= 50000');
  }
  if (hardThresholdTokens !== null && (!Number.isInteger(hardThresholdTokens) || hardThresholdTokens < 60000)) {
    throw new Error('--hard-threshold must be an integer >= 60000');
  }
  const existingRelayCfg = readJsonSafe(path.join(p.installDir, 'exp-relay', '.state', 'config.json'), null);
  const effThreshold = thresholdTokens ?? existingRelayCfg?.thresholdTokens ?? 400000;
  const effHardThreshold = hardThresholdTokens ?? existingRelayCfg?.hardThresholdTokens ?? 435000;
  if (effThreshold > effHardThreshold) {
    throw new Error(
      `--threshold (${effThreshold}) cannot exceed --hard-threshold (${effHardThreshold}). Pass both or adjust the values.`
    );
  }

  let agentArg = flags.agent !== undefined ? String(flags.agent).trim() : '';

  // Determine agent / prompt target safely
  let targetAgent = null; // { action: 'create'|'patch'|'none', dirName, agentMdPath, hooksPath, existedBefore, hooksExistedBefore }
  let promptTargetPath = null;

  if (mode === 'full') {
    if (!agentArg) {
      if (existingManifest?.agent?.dirName) {
        agentArg = existingManifest.agent.dirName;
      } else if (customAgents.length === 0) {
        agentArg = 'new';
      } else {
        throw new Error(
          `Found ${customAgents.length} existing custom agent(s): ${customAgents.map((a) => a.dirName).join(', ')}. ` +
          `Pass --agent=<dirName> to attach hooks/prompt into an existing agent, --agent=new to create "${DEFAULT_AGENT_NAME}", or --agent=none to install MCP only.`
        );
      }
    }

    if (agentArg === 'none') {
      targetAgent = { action: 'none' };
      promptTargetPath = skipPrompt ? null : p.geminiMdPath;
    } else if (agentArg === 'new' || agentArg === DEFAULT_AGENT_NAME) {
      const existingDefault = customAgents.find((a) => a.dirName === DEFAULT_AGENT_NAME);
      if (existingDefault) {
        targetAgent = {
          action: 'patch',
          dirName: existingDefault.dirName,
          agentMdPath: existingDefault.agentMdPath,
          hooksPath: existingDefault.primaryHooksPath,
          existedBefore: true,
          hooksExistedBefore: fs.existsSync(existingDefault.primaryHooksPath),
          excludeDefaultComponents: existingDefault.excludeDefaultComponents,
        };
      } else {
        const dir = path.join(p.agentsDir, DEFAULT_AGENT_NAME);
        targetAgent = {
          action: 'create',
          dirName: DEFAULT_AGENT_NAME,
          agentDir: dir,
          agentMdPath: path.join(dir, 'agent.md'),
          hooksPath: path.join(dir, 'hooks.json'),
          existedBefore: false,
          hooksExistedBefore: false,
          excludeDefaultComponents: false,
        };
      }
      promptTargetPath = skipPrompt ? null : targetAgent.agentMdPath;
    } else {
      const found = customAgents.find((a) => a.dirName === agentArg || a.name === agentArg);
      if (!found) {
        throw new Error(
          `Custom agent "${agentArg}" not found under ${p.agentsDir}. Available: ${customAgents.map((a) => a.dirName).join(', ') || '(none)'}`
        );
      }
      targetAgent = {
        action: 'patch',
        dirName: found.dirName,
        agentMdPath: found.agentMdPath,
        hooksPath: found.primaryHooksPath,
        existedBefore: true,
        hooksExistedBefore: fs.existsSync(found.primaryHooksPath),
        excludeDefaultComponents: found.excludeDefaultComponents,
      };
      promptTargetPath = skipPrompt ? null : found.agentMdPath;
    }
  } else {
    // history-only mode: zero hooks, inject recall-only prompt into specified agent or GEMINI.md
    targetAgent = { action: 'none' };
    if (!skipPrompt) {
      if (agentArg && agentArg !== 'none') {
        const found = customAgents.find((a) => a.dirName === agentArg || a.name === agentArg);
        if (!found) throw new Error(`Custom agent "${agentArg}" not found.`);
        promptTargetPath = found.agentMdPath;
      } else {
        promptTargetPath = p.geminiMdPath;
      }
    }
  }

  // Validate existing JSON targets strictly BEFORE dry-run / backup / write so malformed configs are never clobbered.
  const preloadedMcpObj = readJsonStrictForMerge(p.mcpConfigPath);
  const preloadedHooksObj = targetAgent.action === 'patch' ? readJsonStrictForMerge(targetAgent.hooksPath) : null;

  const relayInstallDir = path.join(p.installDir, 'exp-relay');
  const historyInstallDir = path.join(p.installDir, 'chat-history-mcp');
  const relayMcpPath = path.join(relayInstallDir, 'relay-mcp.mjs');
  const relayHookPath = path.join(relayInstallDir, 'relay-hook.mjs');
  const historyMcpPath = path.join(historyInstallDir, 'server.mjs');
  const relayConfigPath = path.join(relayInstallDir, '.state', 'config.json');

  const mcpServersToAdd = {
    chat_history: { command: nodePath, args: ['--no-warnings', historyMcpPath] },
    ...(mode === 'full' ? { exp_relay: { command: nodePath, args: ['--no-warnings', relayMcpPath] } } : {}),
  };

  const switchingAwayFromPrevAgent =
    Boolean(existingManifest?.agent) &&
    (targetAgent.action === 'none' || existingManifest.agent.dirName !== targetAgent.dirName);
  const switchingAwayFromPrevPrompt =
    Boolean(existingManifest?.promptTargetPath) && existingManifest.promptTargetPath !== promptTargetPath;
  const mcpServersRemoved = [];
  if (existingManifest?.mcpServers && preloadedMcpObj?.mcpServers) {
    for (const [prevKey, prevExpected] of Object.entries(existingManifest.mcpServers)) {
      if (Object.hasOwn(mcpServersToAdd, prevKey)) continue;
      const cur = preloadedMcpObj.mcpServers[prevKey];
      if (!cur) continue;
      const curScript = toPosix(String(cur.args?.at(-1) || '')).toLowerCase();
      const expScript = toPosix(String(prevExpected?.args?.at(-1) || '')).toLowerCase();
      if (curScript === expScript) mcpServersRemoved.push(prevKey);
    }
  }
  const detached =
    mcpServersRemoved.length > 0 || switchingAwayFromPrevAgent || switchingAwayFromPrevPrompt
      ? {
          mcpServersRemoved,
          agent: switchingAwayFromPrevAgent ? existingManifest.agent.dirName : null,
          promptTargetPath: switchingAwayFromPrevPrompt ? existingManifest.promptTargetPath : null,
        }
      : null;

  const plan = {
    dryRun,
    version: VERSION,
    mode,
    lang,
    nodePath,
    installDir: p.installDir,
    mcpConfigPath: p.mcpConfigPath,
    mcpServersAdded: Object.keys(mcpServersToAdd),
    agent: targetAgent.action === 'none'
      ? { action: 'none' }
      : {
          action: targetAgent.action,
          dirName: targetAgent.dirName,
          agentMdPath: targetAgent.agentMdPath,
          hooksPath: targetAgent.hooksPath,
          hookKey: HOOK_KEY,
        },
    promptTargetPath,
    detached,
    workflowSelfGuard: Boolean(flags['workflow-self-guard']),
    thresholds: {
      thresholdTokens: effThreshold,
      hardThresholdTokens: effHardThreshold,
    },
  };

  if (dryRun) {
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, plan }, null, 2));
    } else {
      console.log(`=== agy-relay-memory install --dry-run (v${VERSION}) ===`);
      console.log(`Mode         : ${mode} (lang=${lang})`);
      console.log(`Install Dir  : ${p.installDir}`);
      console.log(`Node Binary  : ${nodePath}`);
      console.log(`MCP Merge    : ${p.mcpConfigPath} -> [${plan.mcpServersAdded.join(', ')}] (existing servers preserved)`);
      if (targetAgent.action !== 'none') {
        console.log(`Agent Hooks  : ${targetAgent.action} ${targetAgent.dirName} -> ${targetAgent.hooksPath} (key: ${HOOK_KEY})`);
      } else {
        console.log(`Agent Hooks  : none`);
      }
      console.log(`Prompt Fence : ${promptTargetPath || '(skipped)'}`);
      if (detached) {
        const parts = [];
        if (detached.mcpServersRemoved.length) parts.push(`mcp=[${detached.mcpServersRemoved.join(', ')}]`);
        if (detached.agent) parts.push(`agent=${detached.agent}`);
        if (detached.promptTargetPath) parts.push(`prompt=${detached.promptTargetPath}`);
        console.log(`Detach Prev  : ${parts.join(' | ')}`);
      }
      console.log('No files were modified (dry-run). Re-run without --dry-run to apply.');
    }
    return;
  }

  // Backup every existing config/prompt file we will touch (including prior manifest targets on mode/agent switch)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupRoot = path.join(p.configDir, '.backups', `agy-relay-memory-${stamp}`);
  const backedUp = new Set();

  backupFile(p.mcpConfigPath, backupRoot, p.geminiDir, backedUp);
  if (switchingAwayFromPrevAgent && !existingManifest.agent.createdAgentDir) {
    backupFile(existingManifest.agent.agentMdPath, backupRoot, p.geminiDir, backedUp);
    backupFile(existingManifest.agent.hooksPath, backupRoot, p.geminiDir, backedUp);
  }
  if (switchingAwayFromPrevPrompt) {
    backupFile(existingManifest.promptTargetPath, backupRoot, p.geminiDir, backedUp);
  }
  if (targetAgent.action === 'patch') {
    backupFile(targetAgent.agentMdPath, backupRoot, p.geminiDir, backedUp);
    backupFile(targetAgent.hooksPath, backupRoot, p.geminiDir, backedUp);
  }
  if (promptTargetPath && promptTargetPath !== targetAgent.agentMdPath) {
    backupFile(promptTargetPath, backupRoot, p.geminiDir, backedUp);
  }

  // Detach previously owned agent hooks & fenced prompt when switching modes (e.g. full -> history-only) or switching agents
  if (switchingAwayFromPrevAgent) {
    detachManifestAgent(existingManifest.agent, false, []);
  }
  if (switchingAwayFromPrevPrompt && fs.existsSync(existingManifest.promptTargetPath)) {
    const prevPromptRaw = fs.readFileSync(existingManifest.promptTargetPath, 'utf8');
    const strippedPrev = stripFencedPrompt(prevPromptRaw);
    if (strippedPrev.changed) {
      writeTextAtomic(existingManifest.promptTargetPath, strippedPrev.text);
    }
  }

  // 1. Copy runtime packages + self-contained installer & synthetic test suite
  fs.mkdirSync(p.installDir, { recursive: true });
  copyTreeClean(src.relaySrc, relayInstallDir);
  copyTreeClean(src.historySrc, historyInstallDir);
  copyTreeClean(src.promptsSrc, path.join(p.installDir, 'prompts'));
  copyTreeClean(src.testsSrc, path.join(p.installDir, 'tests'));
  fs.copyFileSync(path.join(__dirname, 'install.mjs'), path.join(p.installDir, 'install.mjs'));

  // 2. Write or gently update exp-relay config.json (never clobber user customizations on upgrade)
  if (mode === 'full') {
    const existingCfg = readJsonSafe(relayConfigPath, null);
    const nextCfg = existingCfg ? { ...existingCfg } : {
      thresholdTokens: 400000,
      hardThresholdTokens: 435000,
      cooldownSteps: 60,
      minDeltaTokensAfterSeed: 12000,
      maxConsecutiveRelays: 4,
      minQuotaRemainingPct: 5,
      quotaGuardMode: 'auto',
      maxUnloggedStepsGate: 20,
      minToolStepsAfterHuman: 12,
      autoFocusNewWindow: true,
      enableWorkflowSelfGuard: false,
    };
    if (thresholdTokens !== null) nextCfg.thresholdTokens = thresholdTokens;
    if (hardThresholdTokens !== null) nextCfg.hardThresholdTokens = hardThresholdTokens;
    if (quotaGuardMode !== null) nextCfg.quotaGuardMode = quotaGuardMode;
    if (flags['workflow-self-guard'] !== undefined) {
      nextCfg.enableWorkflowSelfGuard = Boolean(flags['workflow-self-guard']);
    }
    writeJsonAtomic(relayConfigPath, nextCfg);
  }

  // 3. Incrementally merge mcp_config.json (removing previously owned MCP servers dropped on mode downgrade)
  const mcpObj = preloadedMcpObj;
  if (!mcpObj.mcpServers || typeof mcpObj.mcpServers !== 'object') mcpObj.mcpServers = {};
  if (existingManifest?.mcpServers) {
    for (const [prevKey, prevExpected] of Object.entries(existingManifest.mcpServers)) {
      if (Object.hasOwn(mcpServersToAdd, prevKey)) continue;
      const cur = mcpObj.mcpServers[prevKey];
      if (!cur) continue;
      const curScript = toPosix(String(cur.args?.at(-1) || '')).toLowerCase();
      const expScript = toPosix(String(prevExpected?.args?.at(-1) || '')).toLowerCase();
      if (curScript === expScript) {
        delete mcpObj.mcpServers[prevKey];
      }
    }
  }
  for (const [k, v] of Object.entries(mcpServersToAdd)) {
    mcpObj.mcpServers[k] = v;
  }
  writeJsonAtomic(p.mcpConfigPath, mcpObj);

  // 4. Configure agent hooks + fenced prompt snippet
  const snippet = loadPromptSnippet(src.promptsSrc, mode, lang);
  let createdAgentDir = false;
  let addedHooksField = false;

  if (targetAgent.action === 'create') {
    fs.mkdirSync(targetAgent.agentDir, { recursive: true });
    writeJsonAtomic(targetAgent.hooksPath, { [HOOK_KEY]: buildHookEntry(nodePath, relayHookPath) });
    writeTextAtomic(targetAgent.agentMdPath, buildDefaultAgentMd(targetAgent.hooksPath, snippet, lang));
    createdAgentDir = true;
  } else if (targetAgent.action === 'patch') {
    const hooksObj = preloadedHooksObj || {};
    hooksObj[HOOK_KEY] = buildHookEntry(nodePath, relayHookPath);
    writeJsonAtomic(targetAgent.hooksPath, hooksObj);

    const oldMd = fs.readFileSync(targetAgent.agentMdPath, 'utf8');
    let nextMd = ensureFrontmatterHooks(oldMd, targetAgent.hooksPath);
    addedHooksField = nextMd !== oldMd;
    if (promptTargetPath === targetAgent.agentMdPath) {
      nextMd = upsertFencedPrompt(nextMd, snippet, mode, lang);
    }
    writeTextAtomic(targetAgent.agentMdPath, nextMd);
  }

  if (promptTargetPath && promptTargetPath !== targetAgent.agentMdPath) {
    const oldText = fs.existsSync(promptTargetPath) ? fs.readFileSync(promptTargetPath, 'utf8') : '';
    writeTextAtomic(promptTargetPath, upsertFencedPrompt(oldText, snippet, mode, lang));
  }

  // 5. Persist install manifest for clean upgrades & deterministic uninstall
  const manifest = {
    version: VERSION,
    installedAt: new Date().toISOString(),
    mode,
    lang,
    nodePath,
    geminiDir: p.geminiDir,
    installDir: p.installDir,
    backupRoot: backedUp.size > 0 ? backupRoot : null,
    mcpConfigPath: p.mcpConfigPath,
    mcpServers: mcpServersToAdd,
    agent: targetAgent.action === 'none'
      ? null
      : {
          dirName: targetAgent.dirName,
          agentMdPath: targetAgent.agentMdPath,
          hooksPath: targetAgent.hooksPath,
          hookKey: HOOK_KEY,
          createdAgentDir: existingManifest?.agent?.dirName === targetAgent.dirName
            ? Boolean(existingManifest.agent.createdAgentDir)
            : createdAgentDir,
          hooksExistedBefore: existingManifest?.agent?.hooksPath === targetAgent.hooksPath
            ? Boolean(existingManifest.agent.hooksExistedBefore)
            : Boolean(targetAgent.hooksExistedBefore),
          addedHooksField: existingManifest?.agent?.agentMdPath === targetAgent.agentMdPath
            ? Boolean(existingManifest.agent.addedHooksField || addedHooksField)
            : addedHooksField,
        },
    promptTargetPath,
  };
  writeJsonAtomic(p.manifestPath, manifest);

  const summary = {
    ok: true,
    version: VERSION,
    mode,
    installDir: p.installDir,
    backupRoot: manifest.backupRoot,
    mcpServersInstalled: Object.keys(mcpServersToAdd),
    agent: manifest.agent ? { dirName: manifest.agent.dirName, created: manifest.agent.createdAgentDir } : null,
    promptTargetPath,
    nextSteps: [
      `Run verification: node "${toPosix(path.join(p.installDir, 'install.mjs'))}" verify`,
      'Reload MCP servers in Antigravity (or restart Antigravity Desktop) so the newly registered MCP servers start.',
      ...(manifest.agent?.createdAgentDir
        ? [`Switch to custom agent "${manifest.agent.dirName}" when starting a conversation to enable automatic window relay.`]
        : []),
    ],
  };

  if (flags.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`=== agy-relay-memory installed (v${VERSION}, mode=${mode}) ===`);
    console.log(`Installed to : ${p.installDir}`);
    if (manifest.backupRoot) console.log(`Backup saved : ${manifest.backupRoot}`);
    console.log(`MCP servers  : ${summary.mcpServersInstalled.join(', ')}`);
    if (manifest.agent) console.log(`Agent hooks  : ${manifest.agent.dirName} (${manifest.agent.hooksPath})`);
    if (promptTargetPath) console.log(`Prompt block : ${promptTargetPath}`);
    console.log('\nNext steps:');
    for (const s of summary.nextSteps) console.log(`- ${s}`);
  }
}

async function probeMcpHandshake(nodePath, serverScript, expectedName, expectedTools) {
  return await new Promise((resolve, reject) => {
    const child = spawn(nodePath, ['--no-warnings', serverScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`MCP handshake timeout for ${serverScript}: ${stderr.slice(0, 300)}`));
    }, 8000);

    const rl = readline.createInterface({ input: child.stdout });
    const responses = new Map();
    rl.on('line', (line) => {
      const t = line.trim();
      if (!t) return;
      try {
        const msg = JSON.parse(t);
        if (msg.id != null) responses.set(msg.id, msg);
      } catch {}
      if (responses.has(1) && responses.has(2)) {
        clearTimeout(timer);
        try { child.stdin.end(); child.kill(); } catch {}
        const init = responses.get(1)?.result;
        const tools = (responses.get(2)?.result?.tools || []).map((x) => x.name);
        if (init?.serverInfo?.name !== expectedName) {
          return reject(new Error(`Unexpected serverInfo.name=${init?.serverInfo?.name}, expected ${expectedName}`));
        }
        for (const reqTool of expectedTools) {
          if (!tools.includes(reqTool)) {
            return reject(new Error(`Missing tool "${reqTool}" in ${expectedName}: got [${tools.join(', ')}]`));
          }
        }
        resolve({ server: init.serverInfo, tools });
      }
    });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  });
}

async function runVerify(flags) {
  const p = resolvePaths(flags);
  const manifest = readJsonSafe(p.manifestPath, null);
  const installDir = manifest?.installDir || p.installDir;
  const mode = manifest?.mode || 'full';
  const nodePath = manifest?.nodePath || process.execPath;
  const relayDir = path.join(installDir, 'exp-relay');
  const historyDir = path.join(installDir, 'chat-history-mcp');
  const testScript = fs.existsSync(path.join(installDir, 'tests', 'test-synthetic.mjs'))
    ? path.join(installDir, 'tests', 'test-synthetic.mjs')
    : path.join(__dirname, 'tests', 'test-synthetic.mjs');

  const checks = [];
  if (!fs.existsSync(path.join(historyDir, 'server.mjs'))) {
    throw new Error(`chat-history-mcp not installed at ${historyDir}`);
  }
  const histProbe = await probeMcpHandshake(
    nodePath,
    path.join(historyDir, 'server.mjs'),
    'chat-history-mcp',
    ['search', 'search_entity', 'list', 'outline', 'read']
  );
  checks.push({ name: 'mcp_handshake_chat_history', ok: true, tools: histProbe.tools });

  if (mode === 'full') {
    if (!fs.existsSync(path.join(relayDir, 'relay-mcp.mjs'))) {
      throw new Error(`exp-relay not installed at ${relayDir}`);
    }
    const relayProbe = await probeMcpHandshake(
      nodePath,
      path.join(relayDir, 'relay-mcp.mjs'),
      'exp-relay',
      ['state_append', 'state_read', 'history', 'decision_revoke', 'new_context']
    );
    checks.push({ name: 'mcp_handshake_exp_relay', ok: true, tools: relayProbe.tools });
  }

  // Run zero-pollution synthetic end-to-end suite against the installed copy
  const syntheticResult = await new Promise((resolve, reject) => {
    const child = spawn(
      nodePath,
      ['--no-warnings', testScript, `--relay-dir=${relayDir}`, `--history-dir=${historyDir}`, `--mode=${mode}`],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`Synthetic test failed (exit ${code}):\n${out}\n${err}`));
      else resolve(out.trim());
    });
  });
  checks.push({ name: 'synthetic_sandbox_suite', ok: true });

  const result = { ok: true, mode, installDir, checks, syntheticOutput: syntheticResult };
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`=== agy-relay-memory verify PASSED (mode=${mode}) ===`);
    for (const c of checks) {
      console.log(`[PASS] ${c.name}${c.tools ? ` (${c.tools.join(', ')})` : ''}`);
    }
    console.log('\n' + syntheticResult);
  }
}

function detachManifestAgent(agentManifest, dryRun, actions) {
  if (!agentManifest) return;
  if (agentManifest.createdAgentDir) {
    const agentDir = path.dirname(agentManifest.agentMdPath);
    if (fs.existsSync(agentDir)) {
      actions.push(`Remove generated default agent directory ${agentDir}`);
      if (!dryRun) fs.rmSync(agentDir, { recursive: true, force: true });
    }
    return;
  }
  const hooksObj = readJsonSafe(agentManifest.hooksPath, null);
  if (hooksObj && Object.hasOwn(hooksObj, agentManifest.hookKey)) {
    actions.push(`Remove hook "${agentManifest.hookKey}" from ${agentManifest.hooksPath}`);
    if (!dryRun) {
      delete hooksObj[agentManifest.hookKey];
      if (Object.keys(hooksObj).length === 0 && !agentManifest.hooksExistedBefore) {
        fs.rmSync(agentManifest.hooksPath, { force: true });
      } else {
        writeJsonAtomic(agentManifest.hooksPath, hooksObj);
      }
    }
  }
  if (agentManifest.addedHooksField && !agentManifest.hooksExistedBefore && fs.existsSync(agentManifest.agentMdPath)) {
    const mdRaw = fs.readFileSync(agentManifest.agentMdPath, 'utf8');
    const cleaned = removeFrontmatterHook(mdRaw, agentManifest.hooksPath);
    if (cleaned.changed) {
      actions.push(`Remove injected hooks frontmatter entry from ${agentManifest.agentMdPath}`);
      if (!dryRun) writeTextAtomic(agentManifest.agentMdPath, cleaned.text);
    }
  }
}

async function runUninstall(flags) {
  const p = resolvePaths(flags);
  const manifest = readJsonSafe(p.manifestPath, null);
  if (!manifest) {
    throw new Error(`No install-manifest.json found at ${p.manifestPath}. Nothing to uninstall.`);
  }
  const dryRun = Boolean(flags['dry-run']);
  const purgeState = Boolean(flags['purge-state']);
  const actions = [];

  // 1. Remove registered MCP entries if they still point to our installDir
  const mcpObj = readJsonSafe(manifest.mcpConfigPath, null);
  if (mcpObj?.mcpServers) {
    let mcpChanged = false;
    for (const [k, expected] of Object.entries(manifest.mcpServers || {})) {
      const cur = mcpObj.mcpServers[k];
      if (!cur) continue;
      const curScript = toPosix(String(cur.args?.at(-1) || '')).toLowerCase();
      const expScript = toPosix(String(expected.args?.at(-1) || '')).toLowerCase();
      if (curScript === expScript) {
        actions.push(`Remove MCP server "${k}" from ${manifest.mcpConfigPath}`);
        if (!dryRun) {
          delete mcpObj.mcpServers[k];
          mcpChanged = true;
        }
      } else {
        actions.push(`Skip MCP server "${k}" (now points to custom path ${curScript})`);
      }
    }
    if (!dryRun && mcpChanged) writeJsonAtomic(manifest.mcpConfigPath, mcpObj);
  }

  // 2. Remove hooks & agent files
  detachManifestAgent(manifest.agent, dryRun, actions);

  // 3. Strip fenced prompt block from agent.md / GEMINI.md (if not already deleted with createdAgentDir)
  if (manifest.promptTargetPath && fs.existsSync(manifest.promptTargetPath)) {
    const raw = fs.readFileSync(manifest.promptTargetPath, 'utf8');
    const stripped = stripFencedPrompt(raw);
    if (stripped.changed) {
      actions.push(`Strip fenced prompt block from ${manifest.promptTargetPath}`);
      if (!dryRun) writeTextAtomic(manifest.promptTargetPath, stripped.text);
    }
  }

  // 4. Clean install directory (preserve .state by default unless --purge-state)
  if (fs.existsSync(manifest.installDir)) {
    if (purgeState) {
      actions.push(`Remove entire install directory including .state: ${manifest.installDir}`);
      if (!dryRun) fs.rmSync(manifest.installDir, { recursive: true, force: true });
    } else {
      actions.push(`Remove runtime code in ${manifest.installDir} (preserving .state/ history & notes)`);
      if (!dryRun) {
        const pruneExceptState = (dir) => {
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, ent.name);
            if (ent.name === '.state') continue;
            if (ent.isDirectory()) {
              pruneExceptState(full);
              try {
                if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
              } catch {}
            } else {
              fs.rmSync(full, { force: true });
            }
          }
        };
        pruneExceptState(manifest.installDir);
        try {
          if (fs.readdirSync(manifest.installDir).length === 0) fs.rmdirSync(manifest.installDir);
        } catch {}
      }
    }
  }

  const out = { ok: true, dryRun, purgeState, actions };
  if (flags.json) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log(`=== agy-relay-memory uninstall${dryRun ? ' --dry-run' : ''} ===`);
    for (const a of actions) console.log(`- ${a}`);
    if (!purgeState && !dryRun) {
      console.log('Note: .state/ directories were preserved. Pass --purge-state to delete saved notes & index files.');
    }
  }
}

function printHelp() {
  console.log(`agy-relay-memory installer v${VERSION}

Usage:
  node install.mjs doctor [--json] [--gemini-dir=<path>]
  node install.mjs install [--mode=full|history-only] [--lang=zh|en]
                           [--agent=<existingDir|new|none>]
                           [--threshold=400000] [--hard-threshold=435000]
                           [--quota-guard=auto|strict|skip-unknown|off]
                           [--workflow-self-guard] [--skip-prompt]
                           [--install-dir=<path>] [--dry-run] [--json]
  node install.mjs upgrade [--dry-run] [--json]
  node install.mjs verify [--json] [--gemini-dir=<path>] [--install-dir=<path>]
  node install.mjs uninstall [--purge-state] [--dry-run] [--json]
`);
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (command === 'doctor') return await runDoctor(flags);
  if (command === 'install' || command === 'upgrade') return await runInstall(flags);
  if (command === 'verify') return await runVerify(flags);
  if (command === 'uninstall') return await runUninstall(flags);
  printHelp();
}

export {
  parseArgs,
  formatHookCmd,
  upsertFencedPrompt,
  stripFencedPrompt,
  ensureFrontmatterHooks,
  removeFrontmatterHook,
  runDoctor,
  runInstall,
  runVerify,
  runUninstall,
  main,
};

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[ERROR] ${err?.message || err}`);
    process.exitCode = 1;
  });
}
