// Cross-platform entity extraction (Windows/POSIX paths, URLs, code/package filenames,
// and structured macOS/Linux/Windows CLI tool commands).
import path from 'node:path';

const WIN_PATH_RE = /(?:file:\/\/\/)?([A-Za-z]:[\\/][^"'`<>\r\n\t|?*()（）\[\]{}，。；：、]{2,160})/g;
const POSIX_PATH_RE = /(?:^|[\s"'`(])(\/(?:Users|home|opt|var|etc|srv|mnt|Volumes)\/[^"'`<>\r\n\t\s|?*()（）\[\]{}，。；：、]{2,160})/g;
const URL_RE = /https?:\/\/[^\s"'`<>)\]]{4,200}/gi;
const EXT_FILE_RE =
  /\b([A-Za-z0-9_.\-]{2,64}\.(?:ipa|apk|exe|msi|dmg|deb|appimage|py|mjs|cjs|js|ts|tsx|jsx|rs|go|java|kt|cs|cpp|h|json|toml|yaml|yml|md|sql|db|sqlite|ps1|sh|bat|vbs|lnk|zip|7z|rar|pdf|epub|html|css))\b/gi;
const CMD_PROG_RE = /(?:^|[\s;&|(])([A-Za-z][A-Za-z0-9_\-]{2,32}\.exe)\b/gi;

const IGNORED_PATH_PARTS = [
  '/.system_generated/steps/',
  '/.system_generated/logs/',
  '/appdata/local/temp/',
  '/node_modules/',
  '/__pycache__/',
];

const IGNORED_URL_HOSTS = new Set([
  'vertexaisearch.cloud.google.com',
  'www.w3.org',
  'schemas.microsoft.com',
  'localhost',
  '127.0.0.1',
]);

const IGNORED_EXT_FILES = new Set([
  'transcript.jsonl',
  'transcript_full.jsonl',
  'output.txt',
  'package.json',
  'tsconfig.json',
  'index.js',
  'index.ts',
  'index.html',
  'readme.md',
  'agents.md',
  'gemini.md',
  'skill.md',
  'hooks.json',
  'mcp_config.json',
  'cmd.exe',
  'powershell.exe',
  'pwsh.exe',
  'python.exe',
  'node.exe',
]);

const SHELL_WRAPPERS = new Set([
  'sudo',
  'doas',
  'env',
  'nohup',
  'time',
  'nice',
  'ionice',
  'command',
  'builtin',
  'exec',
  'call',
  'start',
  'timeout',
  'stdbuf',
]);

const PACKAGE_RUNNERS = new Set(['npx', 'pnpx', 'bunx', 'uvx']);

const IGNORED_SHELL_BUILTINS = new Set([
  'cd',
  'pushd',
  'popd',
  'pwd',
  'echo',
  'printf',
  'ls',
  'dir',
  'cat',
  'type',
  'head',
  'tail',
  'wc',
  'sort',
  'uniq',
  'tr',
  'cut',
  'tee',
  'yes',
  'rm',
  'del',
  'erase',
  'cp',
  'copy',
  'mv',
  'move',
  'mkdir',
  'md',
  'rmdir',
  'rd',
  'touch',
  'chmod',
  'chown',
  'ln',
  'sleep',
  'true',
  'false',
  'exit',
  'return',
  'export',
  'set',
  'unset',
  'alias',
  'which',
  'where',
  'whoami',
  'date',
  'uname',
  'clear',
  'cls',
  'test',
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'cmd',
  'powershell',
  'pwsh',
  'if',
  'then',
  'else',
  'fi',
  'for',
  'do',
  'done',
  'while',
  'case',
  'esac',
]);

export function normalizeWinPath(rawPath) {
  const raw = String(rawPath || '');
  if (/^[A-Za-z]:\\[ntr]/i.test(raw)) return null;
  let p = raw
    .split(/\s+--?[A-Za-z]/)[0]
    .split(/\s{2,}/)[0]
    .trim()
    .replace(/^[`"']+|[`"',.;:)\]}>]+$/g, '')
    .replace(/\\/g, '/');
  p = p.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '').trim();
  const low = p.toLowerCase();
  for (const ign of IGNORED_PATH_PARTS) {
    if (low.includes(ign)) return null;
  }
  if (p.length < 5 || p.length > 180 || /[=$]/.test(p)) return null;
  if (!/^[a-z]:\/[^/]+/i.test(p)) return null;
  return p;
}

export function normalizePosixPath(rawPath) {
  let p = String(rawPath || '')
    .trim()
    .replace(/^[`"']+|[`"',.;:)\]}>]+$/g, '');
  p = p.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '').trim();
  const low = p.toLowerCase();
  for (const ign of IGNORED_PATH_PARTS) {
    if (low.includes(ign)) return null;
  }
  if (p.length < 7 || p.length > 180 || /[=$]/.test(p)) return null;
  if (!/^\/[^/]+\/[^/]+/.test(p)) return null;
  return p;
}

export function normalizeUrl(rawUrl) {
  const u = String(rawUrl || '').replace(/[.,;:!?)\]}>'"]+$/g, '');
  if (u.includes('%7B') || u.includes('%7b') || u.includes('{')) return null;
  try {
    const parsed = new URL(u);
    const host = parsed.hostname.toLowerCase();
    if (IGNORED_URL_HOSTS.has(host)) return null;
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const display = `${parsed.protocol}//${host}${cleanPath}`;
    return display.length > 160 ? display.slice(0, 160) : display;
  } catch {
    return null;
  }
}

export function extractShellCommands(commandLine) {
  const src = String(commandLine || '');
  if (!src.trim()) return [];
  const results = [];
  const seen = new Set();
  const segments = src.split(/(?:&&|\|\||[;|\r\n])+/);
  let searchFrom = 0;

  for (const seg of segments) {
    const segIdx = src.indexOf(seg, searchFrom);
    if (segIdx >= 0) searchFrom = segIdx + seg.length;
    const cleaned = seg.replace(/^[\s(&`]+/, '').trim();
    if (!cleaned || cleaned.startsWith('#')) continue;

    const tokens = cleaned.match(/(?:"[^"]*"|'[^']*'|[^\s"']+)+/g);
    if (!tokens) continue;

    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx].replace(/^['"]|['"]$/g, '');
      // Skip leading VAR=value assignments
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        idx++;
        continue;
      }
      const base = tok.replace(/\\/g, '/').split('/').at(-1) || '';
      const baseLow = base.toLowerCase().replace(/\.exe$/, '');
      if (SHELL_WRAPPERS.has(baseLow)) {
        idx++;
        // Skip flags immediately passed to wrapper (e.g. sudo -A -u root cmd, timeout 10s cmd)
        while (idx < tokens.length && tokens[idx].startsWith('-')) idx++;
        if ((baseLow === 'timeout' || baseLow === 'nice') && idx < tokens.length && /^\d+[smhd]?$/i.test(tokens[idx])) {
          idx++;
        }
        continue;
      }
      if (PACKAGE_RUNNERS.has(baseLow)) {
        idx++;
        while (idx < tokens.length && tokens[idx].startsWith('-')) idx++;
        continue;
      }

      // Normalize package scope if npx @scope/pkg -> pkg, or bare command name
      let candidate = base;
      if (tok.startsWith('@') && tok.includes('/')) {
        candidate = tok.split('/')[1].split('@')[0];
      } else {
        candidate = candidate.split('@')[0];
      }

      const candLow = candidate.toLowerCase();
      const candStem = candLow.replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '');
      if (
        candidate.length >= 2 &&
        candidate.length <= 36 &&
        /^[A-Za-z][A-Za-z0-9_.\-]*$/.test(candidate) &&
        !IGNORED_EXT_FILES.has(candLow) &&
        !IGNORED_SHELL_BUILTINS.has(candStem) &&
        !/\.(?:mjs|cjs|js|ts|py|json|yaml|yml|toml|md|txt|log)$/i.test(candLow)
      ) {
        if (!seen.has(candLow)) {
          seen.add(candLow);
          const at = segIdx >= 0 ? Math.max(0, src.indexOf(candidate, segIdx)) : 0;
          results.push({ display: candidate, index: at });
        }
      }
      break;
    }
  }
  return results;
}

export function extractEntitiesFromText(
  text,
  stepIndex,
  entityMap,
  perChunkSet,
  origin = () => ({}),
  { isCommandField = false } = {}
) {
  if (!text) return;
  const s = String(text);

  const add = (type, display, matchIndex = 0) => {
    if (!display) return;
    const norm = display.toLowerCase();
    const key = `${type}\0${norm}`;
    const occ = { step: stepIndex, display, ...origin({ index: matchIndex }) };
    const existing = entityMap.get(key);
    if (existing) {
      existing.hitCount += 1;
      existing.occurrences.push(occ);
      if (stepIndex < existing.firstStep) existing.firstStep = stepIndex;
    } else if (entityMap.size < 400) {
      entityMap.set(key, {
        type,
        norm,
        display,
        firstStep: stepIndex,
        hitCount: 1,
        occurrences: [occ],
      });
    }
    if (perChunkSet && perChunkSet.size < 80) {
      perChunkSet.add(display);
      if (type === 'file') {
        const base = path.posix.basename(display);
        if (base && base.length >= 3) perChunkSet.add(base);
      }
    }
  };

  WIN_PATH_RE.lastIndex = 0;
  let m;
  let count = 0;
  while ((m = WIN_PATH_RE.exec(s)) !== null && count < 40) {
    const np = normalizeWinPath(m[1]);
    if (np) {
      add('file', np, m.index);
      count++;
    }
  }

  POSIX_PATH_RE.lastIndex = 0;
  count = 0;
  while ((m = POSIX_PATH_RE.exec(s)) !== null && count < 40) {
    const np = normalizePosixPath(m[1]);
    if (np) {
      const innerOffset = m[0].indexOf(m[1]);
      add('file', np, m.index + Math.max(0, innerOffset));
      count++;
    }
  }

  URL_RE.lastIndex = 0;
  count = 0;
  while ((m = URL_RE.exec(s)) !== null && count < 25) {
    const nu = normalizeUrl(m[0]);
    if (nu) {
      add('url', nu, m.index);
      count++;
    }
  }

  EXT_FILE_RE.lastIndex = 0;
  count = 0;
  while ((m = EXT_FILE_RE.exec(s)) !== null && count < 40) {
    const fn = m[1];
    const low = fn.toLowerCase();
    if (!IGNORED_EXT_FILES.has(low) && !/^\d+\.\d+/.test(fn)) {
      add('ext_file', fn, m.index);
      count++;
    }
  }

  CMD_PROG_RE.lastIndex = 0;
  count = 0;
  while ((m = CMD_PROG_RE.exec(s)) !== null && count < 20) {
    const exe = m[1];
    const low = exe.toLowerCase();
    if (!IGNORED_EXT_FILES.has(low)) {
      const innerOffset = m[0].indexOf(exe);
      add('tool_cmd', exe, m.index + Math.max(0, innerOffset));
      count++;
    }
  }

  if (isCommandField) {
    for (const cmd of extractShellCommands(s).slice(0, 20)) {
      add('tool_cmd', cmd.display, cmd.index);
    }
  }
}
