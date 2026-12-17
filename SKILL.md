---
name: agy-relay-memory
description: Install, upgrade, diagnose, verify, or uninstall agy-relay-memory (zero-summary window relay via exp_relay and cross-session history recall via chat_history) for Antigravity Desktop using the deterministic zero-dependency install.mjs CLI.
---

# `agy-relay-memory` Lifecycle Skill

Use this skill whenever the user wants to install, configure, verify, upgrade, troubleshoot, or uninstall **agy-relay-memory** (`exp_relay` + `chat_history`) on Antigravity Desktop.

## Authoritative Reference

Read `AGENT_INSTALL.md` (located alongside this `SKILL.md`) before making any configuration changes, and read `COMPATIBILITY.md` if the user asks about local Antigravity contracts, platform support, or security boundaries.

## Standard Workflow

1. **Diagnose first**:
   ```bash
   node install.mjs doctor --json
   ```
   - Confirm `sqliteOk === true` (Node.js v24+ recommended; if false, check `candidateNodes` in the JSON output).
   - Inspect `customAgents` and `existingMcp` so you never silently overwrite existing custom setups.
2. **Choose mode & target with the user**:
   - `--mode=full`: automatic zero-summary window relay (`exp_relay` MCP + 3.5s fail-open lifecycle hooks) **plus** cross-session recall (`chat_history` MCP).
     - If no custom agents exist: `--agent=new` creates `agy-relay-default` (full default-tool inheritance).
     - If custom agents exist: ask whether to attach to `--agent=<dirName>` or create a separate `--agent=new`.
   - `--mode=history-only`: installs only `chat_history` MCP (read-only over Antigravity logs, zero hooks, zero automatic window creation).
   - Match `--lang=zh` or `--lang=en` to the user's conversation language.
3. **Preview with `--dry-run`**:
   ```bash
   node install.mjs install --mode=<full|history-only> --agent=<new|dirName|none> --lang=<zh|en> --dry-run --json
   ```
   Show the plan (install directory, MCP merge keys, hooks target, fenced prompt target) and confirm with the user before writing.
4. **Apply & Verify**:
   ```bash
   node install.mjs install --mode=<full|history-only> --agent=<new|dirName|none> --lang=<zh|en> --json
   node install.mjs verify --json
   ```
   Confirm both the real MCP stdio handshakes and the isolated synthetic sandbox suite pass (`"ok": true`).
5. **Post-install reminder**:
   - Ask the user to reload MCP servers / restart Antigravity Desktop.
   - If `agy-relay-default` was created, remind them to select it for conversations needing automatic relay.
   - Share the backup directory path and uninstall command (`node ~/.gemini/config/agy-relay-memory/install.mjs uninstall`).

## Hard Constraints

- Do **not** manually rewrite `~/.gemini/config/mcp_config.json`, `hooks.json`, or `agent.md`; always drive mutations through `install.mjs`.
- Do **not** run `verify` or ad-hoc tests against the user's real `~/.gemini/antigravity` transcripts for write tests; `tests/test-synthetic.mjs` runs exclusively inside `os.tmpdir()`.
- Do **not** pass `--purge-state` during `uninstall` unless the user explicitly asks to delete saved `.state/` notes and SQLite indexes.
