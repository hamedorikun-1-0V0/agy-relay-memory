## 跨会话历史召回（`ServerName: "chat_history"`）

- 当用户回顾以前聊过、做过、改过或装过的旧内容时，优先调用 `chat_history` 检索，不要用盲扫工作区代替查历史会话：
  - `search`：支持 `query`、`queries`（模糊回忆建议传 2～5 个中英近义词做多路 RRF 融合）、`workspace`、`after`、`before`、`role`、`sort`、`exclude_id`（建议传当前会话 UUID）、`collapse_lineage`、`limit`、`cursor`。逐条定位发言用 `view: "steps"`；指定 `session_id` 后可加 `scope: "session" | "chain"` 查工具入参/输出。
  - `search_entity`：按文件路径、文件名、URL 或命令名反查涉及的历史会话，支持 `type`、`view: "steps"`。
  - `read`：有搜索返回的 `ref` 时原样传递（保留字段、版本与 `+偏移`），可加 `context: "adjacent"` 看前后步、加 `context: "users"` 核对用户是否改口（跨窗查后续传 `chain_end` 指定较新会话 UUID）；无精确 `ref` 时先用 `list` / `outline(session_id)` 浏览，再用 `read(session_id, steps 或 last, include_tools?, full?)` 分段读。
