# Agent Installation & Lifecycle Protocol (`AGENT_INSTALL.md`)

> This document is written directly for an **Antigravity (AGY) AI Agent** asked by its user to install, upgrade, diagnose, or uninstall `agy-relay-memory`.
> Follow these steps deterministically. **Never hand-edit `mcp_config.json`, `hooks.json`, or `agent.md` when `install.mjs` can perform the exact atomic operation.**

---

## Safety Rules (Non-Negotiable)

1. **Always preview before modifying user configuration**: run `doctor --json` and `install ... --dry-run --json` first, show the concise plan to the user, and wait for confirmation before removing `--dry-run` (unless the user explicitly said to proceed directly with defaults).
2. **Never overwrite unrelated user configs**: `install.mjs` performs key-level JSON merges, backups to `~/.gemini/config/.backups/agy-relay-memory-<timestamp>/`, and fenced prompt updates (`<!-- agy-relay-memory:begin ... -->` ... `<!-- agy-relay-memory:end -->`). Do not bypass it by rewriting whole files manually.
3. **Never point `mcp_config.json` at a temporary clone directory**: `install.mjs install` copies runtime code into `~/.gemini/config/agy-relay-memory/` and registers stable paths there so the source clone can be moved or deleted safely afterward.
4. **Never touch user chat logs during verification**: `install.mjs verify` runs `tests/test-synthetic.mjs` in an isolated `os.tmpdir()` sandbox via `AGY_HOME` / `AGY_RELAY_STATE_DIR` / `AGY_HISTORY_STATE_DIR` overrides.

---

## Step 1: Clone or Locate the Repository

If the user gave you a Git repository URL, clone it to a temporary or workspace folder (or use the local folder if already present), then run all commands from the repository root:

```bash
git clone <repo-url> agy-relay-memory
cd agy-relay-memory
```

---

## Step 2: Run Environment Diagnostics (`doctor`)

```bash
node install.mjs doctor --json
```

Inspect the JSON output:

- **`ok === false` (`sqliteOk === false`)**:
  - The default `node` on `PATH` lacks built-in `node:sqlite` (requires Node.js v24+, or v22.13+).
  - Check `verifiedCandidateNodes` in the JSON output (each entry has already been live-tested for `node:sqlite`). If present, re-run `doctor` and all subsequent commands using `verifiedCandidateNodes[0].path`.
  - If empty, stop and ask the user to install Node.js 24 LTS first.
- **`existingMcp.malformed === true`**:
  - The user's existing `mcp_config.json` has a JSON syntax error. `install.mjs` intentionally refuses to overwrite malformed JSON. Stop and ask the user whether they want you to fix the syntax error first.
- **`existingMcp.hasExpRelay` or `existingMcp.hasChatHistory` is `true`**:
  - Check whether `existingInstall` is non-null (an existing `agy-relay-memory` installation — safe to upgrade) or points to another custom path (warn the user before replacing those server entries).
- **`customAgents`**:
  - `[]` (empty): default recommendation in `full` mode is `--agent=new`, which creates a minimal inheritance wrapper `~/.gemini/config/agents/agy-relay-default/` (`excludeDefaultComponents: false`, inherits all built-in tools and customizations).
  - 1 or more custom agents found: ask the user which target they prefer:
    - `--agent=<dirName>`: attach hooks and fenced prompt block into that existing custom agent (non-destructive).
    - `--agent=new`: create a separate `agy-relay-default` agent without touching existing custom agents.
    - `--mode=history-only`: install only `chat_history` cross-session recall (zero hooks, zero automatic window relay).
  - Note: if the selected existing custom agent has `excludeDefaultComponents: true` (as reported in `customAgents[].excludeDefaultComponents`), mention that `--workflow-self-guard` is optionally available if they want `PreToolUse` to guard `run_workflow` scripts against missing `type_name`. Leave it off by default.
- **`antigravity.cdpAutoFocusAvailable === false`**:
  - Not a blocker. Relay still creates and seeds the new window autonomously; only automatic foreground tab switching is skipped (the new window appears in the conversation sidebar).

---

## Step 3: Dry-Run Plan & User Confirmation

Run with the chosen options plus `--dry-run --json`:

```bash
# Full mode (auto-relay + cross-session recall)
node install.mjs install --mode=full --agent=new --lang=zh --dry-run --json

# Or attach to an existing custom agent
node install.mjs install --mode=full --agent=<dirName> --lang=zh --dry-run --json

# Or recall-only mode (read-only over Antigravity logs, zero hooks)
node install.mjs install --mode=history-only --lang=zh --dry-run --json
```

Supported flags:
- `--mode=full|history-only` (default: `full`)
- `--lang=zh|en` (default: `zh`, match the user's primary conversation language)
- `--agent=<existingDir|new|none>` (required in `full` mode if existing custom agents are present and no prior manifest exists)
- `--threshold=<int>` (default: `400000`, tool-loop relay threshold in tokens)
- `--hard-threshold=<int>` (default: `435000`, pure-chat pre-compaction threshold in tokens)
- `--quota-guard=auto|strict|skip-unknown|off` (default: `auto`, enforces quota floor when available and allows quota-less accounts)
- `--workflow-self-guard` (optional; default off)
- `--skip-prompt` (skip writing the fenced prompt block to `agent.md` / `GEMINI.md`)
- `--node-path=<absPath>` (override the Node binary recorded in `mcp_config.json` and `hooks.json`)
- `--install-dir=<absPath>` (default: `~/.gemini/config/agy-relay-memory`)

Present a brief summary of `plan` (install directory, MCP servers added, agent/hooks target, prompt target, backup location) and confirm with the user.

---

## Step 4: Execute Installation

Re-run the exact same command without `--dry-run`:

```bash
node install.mjs install --mode=full --agent=new --lang=zh --json
```

Verify `"ok": true` in the JSON output and note `backupRoot` and `nextSteps`.

---

## Step 5: Self-Verification (`verify`)

Run `verify` from the installed copy (or repo root):

```bash
node install.mjs verify --json
```

`verify` checks:
1. Real stdio JSON-RPC MCP `initialize` + `tools/list` handshake for `chat-history-mcp` (and `exp-relay` in `full` mode).
2. Full synthetic sandbox end-to-end suite (`tests/test-synthetic.mjs`):
   - v7 SQLite index, multi-window lineage folding, untitled multi-turn recall, single-turn subagent filtering, Windows + POSIX file path entity extraction, `outline` fallback to `transcript_full.jsonl`.
   - In `full` mode: background `launch` vs terminal `task_result` evidence guard, stale `in_progress` task folding, denied multi-edit `drafts.mjs` capture, cross-MCP versioned `ref` + `context="users"` verification, and `PreToolUse` fast-path / DenyGate subprocess checks.

Confirm `"ok": true` before reporting success.

---

## Step 6: Post-Install Guidance for the User

Tell the user clearly:
1. **Reload MCP servers** in Antigravity (or restart Antigravity Desktop) so `chat_history` (and `exp_relay`) start up.
2. If `agy-relay-default` was created (`agent.created === true`), remind the user to **select `agy-relay-default`** in Antigravity when starting conversations that should have automatic window relay.
3. State the exact backup path (`backupRoot`) and the one-command rollback (`node ~/.gemini/config/agy-relay-memory/install.mjs uninstall`).

---

## Upgrading

From an updated repository checkout:

```bash
node install.mjs upgrade --dry-run --json
node install.mjs upgrade --json
node install.mjs verify --json
```

- Inherits previously installed `mode`, `lang`, `agent`, and `skip-prompt` settings from `install-manifest.json` unless explicitly overridden via flags.
- Preserves existing `.state/` handoff notes, `config.json` custom thresholds, and all unrelated MCP/hook entries.
- Replaces only code files and the fenced prompt block in place.

---

## Uninstalling / Rollback

Preview first, then run:

```bash
node ~/.gemini/config/agy-relay-memory/install.mjs uninstall --dry-run --json
node ~/.gemini/config/agy-relay-memory/install.mjs uninstall --json
```

- Removes only MCP entries still pointing to `installDir`, removes only the `exp-context-relay` hook key (or deletes `agy-relay-default` if created by the installer), removes any injected frontmatter hook line when the generated `hooks.json` is deleted, and strips the fenced prompt block.
- Preserves `.state/` history and handoff notes by default. Add `--purge-state` only if the user explicitly asks to delete saved relay state and search index files.
