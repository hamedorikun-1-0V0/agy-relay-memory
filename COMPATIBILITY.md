# Compatibility & Safety Contract

## Runtime Requirements

- **Node.js**: v24.0+ recommended (uses built-in `node:sqlite`, `fs`, `crypto`, `fetch`, `WebSocket`; zero npm dependencies).
- **Antigravity Desktop**: Verified on Antigravity `2.37` – `2.43.1`.
- **Operating Systems**: Windows 10/11 (primary production validation), macOS and Linux (cross-platform path support for Antigravity config, CDP port discovery, `file:///` attachment URIs, and POSIX entity paths).

## Local Antigravity Contracts Used

This project runs 100% locally and never modifies Antigravity binaries. It interacts with the following local Antigravity files and loopback interfaces:

1. **Read-only local state**
   - `~/.gemini/antigravity/conversation_summaries.db` (SQLite summary index, read-only)
   - `~/.gemini/antigravity/conversations/<uuid>.db` (SQLite step token telemetry, read-only)
   - `~/.gemini/antigravity/brain/<uuid>/.system_generated/logs/transcript_full.jsonl` & `transcript.jsonl` (canonical transcript logs, read-only)
   - `~/.gemini/antigravity/annotations/<uuid>.pbtxt` (title/pin/star inheritance, read-only)
2. **Loopback Language Server RPC** (discovered via `~/.gemini/antigravity/daemon/hub_*.json` or `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`)
   - `GetCascadeTrajectory`, `GetCascadeModelConfigData`, `GetAgentScripts`
   - `StartCascade`, `SendUserCascadeMessage`, `UpdateConversationAnnotations` (used only when initiating a window relay in `full` mode)
3. **Optional Foreground Tab Auto-Focus (CDP)**
   - Reads `DevToolsActivePort` (`%APPDATA%/Antigravity` on Windows, `~/Library/Application Support/Antigravity` on macOS, `$XDG_CONFIG_HOME/Antigravity` or `~/.config/Antigravity` on Linux) and uses `history.pushState` to switch the active tab onto the newly relayed window (on Windows, if an `Antigravity.exe` renderer working set reaches `rendererHardReloadThresholdMb`, default `1400` MB, it switches once via `location.replace` during relay to reclaim accumulated Blink/Wasm memory; set `0` in `.state/config.json` to disable).
   - If Antigravity is launched without remote debugging enabled, auto-focus is skipped gracefully without affecting relay delivery (the new window still starts autonomously and appears in the conversation sidebar; the relay prompt wording automatically adapts so the model does not tell the user the UI will jump).

## Safety Guarantees

- **Fail-Open Hook Shell**: `relay-hook.mjs` enforces a 3.5s deadline (under the 5s hook timeout). Any load error, exception, or timeout falls back to `allow` / `{}` so a relay defect never locks out agent tools.
- **Zero-Write History Mode (`--mode=history-only`)**: Only registers `chat_history` MCP (read-only over Antigravity logs; writes only its own SQLite index inside the install directory). Zero hooks, zero RPC calls, zero window creation. Note: the installer still copies the sibling `exp-relay/` directory because `chat-history-mcp` imports the shared read-only versioned-reference library under `exp-relay/history/`, but `exp_relay` is neither registered in `mcp_config.json` nor attached to any hooks.
- **Non-Destructive Install, Malformed-JSON Guard & Rollback**: `install.mjs` strictly validates existing `mcp_config.json` / `hooks.json` before touching anything (refusing to overwrite malformed JSON), snapshots every modified file before writing, merges JSON keys incrementally, wraps injected prompt instructions inside fenced markers (`<!-- agy-relay-memory:begin -->` ... `<!-- agy-relay-memory:end -->`), and records an `install-manifest.json` for deterministic symmetrical uninstallation.
- **Adaptive Quota Guard (`quotaGuardMode`)**: Defaults to `"auto"` — enforces the 0.5% (interactive first hop) / 5% (unattended consecutive hops) floor when `GetCascadeModelConfigData` exposes `quotaInfo.remainingFraction`, and automatically allows relays on accounts/environments where no models expose quota telemetry. Configurable in `.state/config.json` or via `--quota-guard=auto|strict|skip-unknown|off`.
- **Self-Contained Session ID Discovery**: In `full` mode, `PreInvocation` injects a single-line `<relay_session conversation_id="..." window="W1" />` once per window so agents work out of the box without any external workspace-context hook.
- **No Network Exfiltration by Default**: Zero external HTTP requests by default, zero telemetry, zero third-party packages. Network requests occur strictly opt-in only if the user explicitly configures an external or local `/v1/decisions` reranking endpoint via `chat-history-mcp/.state/decision-config.json` or `AGY_HISTORY_DECISION_*` environment variables (falling back automatically to local SQLite FTS5 whenever unconfigured or unreachable).

## Known Limitations

- **Global `chat_history.search` scope**: Indexes user/assistant dialogue and extracted entities (paths, URLs, filenames, CLI commands). Raw tool outputs and stack traces are searchable within a known session or relay chain via `scope: "session" | "chain"` (or `exp_relay/history`), not across unindexed global sessions.
- **Default Main Agent & Hooks**: Antigravity attaches custom lifecycle hooks via custom agent definitions (`~/.gemini/config/agents/<name>/agent.md` + `hooks.json`). In `full` mode, users without an existing custom agent can use the generated `agy-relay-default` agent (which inherits all built-in tools and customizations).
- **Handoff format.** The existing dialogue and notes paths remain valid. New full-mode handoffs also list `handoff-to-wN.users.md` and any `.part-N.md` continuations. Follow the seed's paths, including for old relays that predate the user file. Text and attachment descriptors stay local until those documents are read into a model context. This adds context usage and may bring older user data into the next model request. The history-only install does not start relays.
- **Runtime language.** `--lang=en` sets the installed prompt and generated agent description. Internal handoff documents, MCP tool descriptions and runtime diagnostics remain in Chinese.
