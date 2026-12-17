// Experimental Context Auto-Relay Lifecycle Hook — thin fail-open shell (PreInvocation / PreToolUse / PostInvocation)
// All logic lives in relay-hook-impl.mjs. If it fails to load (e.g. a missing export in core.mjs), throws, or runs past
// the deadline, this shell answers allow / {} so a relay bug can never block the agent's tools.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IMPL_PATH = path.join(__dirname, 'relay-hook-impl.mjs');
const STATE_ROOT = process.env.AGY_RELAY_STATE_DIR ? path.resolve(process.env.AGY_RELAY_STATE_DIR) : path.join(__dirname, '.state');
const DIAG_LOG = path.join(STATE_ROOT, 'relay-hook.diag.jsonl');
const DEADLINE_MS = 3500; // hooks.json gives the hook 5 s

function passThrough(hookEvent) {
  return hookEvent === 'PreToolUse' ? { decision: 'allow' } : {};
}

function finish(out) {
  process.stdout.write(JSON.stringify(out) + '\n', () => process.exit(0));
}

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch {}
let input = {};
try { input = JSON.parse(raw || '{}') || {}; } catch {}
const hookEvent = String(input.hookEventName || '');

let timer;
try {
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`relay hook deadline ${DEADLINE_MS} ms`)), DEADLINE_MS);
  });
  const work = import(pathToFileURL(IMPL_PATH).href).then((mod) => mod.run(input));
  const out = await Promise.race([work, deadline]);
  clearTimeout(timer);
  finish(out && typeof out === 'object' ? out : passThrough(hookEvent));
} catch (err) {
  clearTimeout(timer);
  try {
    fs.mkdirSync(path.dirname(DIAG_LOG), { recursive: true });
    fs.appendFileSync(
      DIAG_LOG,
      JSON.stringify({
        ts: new Date().toISOString(),
        event: 'HookFailOpen',
        hookEvent,
        convId: String(input.conversationId || ''),
        error: String(err?.stack || err).slice(0, 800),
      }) + '\n',
      'utf8'
    );
  } catch {}
  finish(passThrough(hookEvent));
}
