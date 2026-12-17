## Cross-Session History Recall (`ServerName: "chat_history"`)

- Whenever the user refers to earlier chats, past decisions, tools, or files from other conversations, query `chat_history` first instead of scanning the workspace:
  - `search`: supports `query`, `queries` (pass 2–5 synonyms for multi-query RRF fusion on fuzzy recall), `workspace`, `after`, `before`, `role`, `sort`, `exclude_id` (pass the current conversation UUID), `collapse_lineage`, `limit`, `cursor`. Use `view: "steps"` for per-step hits; pass `session_id` with `scope: "session" | "chain"` to search tool inputs/outputs.
  - `search_entity`: reverse-lookup conversations by file path, filename, URL, or CLI command (`type`, `view: "steps"`).
  - `read`: pass any returned `ref` verbatim (including field, revision hash, and `+offset`). Add `context: "adjacent"` for neighbors or `context: "users"` to check later user overrides. Without a `ref`, browse via `list` / `outline(session_id)` and read ranges via `read(session_id, steps or last, include_tools?, full?)`.
