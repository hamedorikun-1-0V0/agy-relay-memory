## 跨窗口零摘要接力与历史召回（`exp_relay` & `chat_history`）

### 跨会话历史检索（`ServerName: "chat_history"`）
- 当用户回顾以前聊过、做过、改过或装过的旧内容时，优先调用 `chat_history` 检索，不要用盲扫工作区代替查历史会话：
  - `search`：支持 `query`、`queries`（模糊回忆建议传 2～5 个中英近义词做多路 RRF 融合）、`workspace`、`after`、`before`、`role`、`sort`、`exclude_id`（建议传当前会话 UUID）、`collapse_lineage`、`limit`、`cursor`。逐条定位发言用 `view: "steps"`；指定 `session_id` 后可加 `scope: "session" | "chain"` 查工具入参/输出。
  - `search_entity`：按文件路径、文件名、URL 或命令名反查涉及的历史会话，支持 `type`、`view: "steps"`。
  - `read`：有搜索返回的 `ref` 时原样传递（保留字段、版本与 `+偏移`），可加 `context: "adjacent"` 看前后步、加 `context: "users"` 核对用户是否改口（跨窗查后续传 `chain_end` 指定较新会话 UUID）；无精确 `ref` 时先用 `list` / `outline(session_id)` 浏览，再用 `read(session_id, steps 或 last, include_tools?, full?)` 分段读。

### 跨窗口零摘要自动接力（`ServerName: "exp_relay"`）
- 全部工具均须显式传入当前 36 位 `conversation_id`（见本窗首轮 `<relay_session>` 标记、换窗交接卡片或会话目录末段）：
  - `state_append`：中途记录结构化进度（`task_id`, `title`, `status`, `text`, `confirmed_decisions?`, `open_proposals?`, `next_step?`, `done_when?`, `dead_ends?`, `open_questions?`, `evidence?`, `anchors?`, `superseded_by?`）。标 `done` 须给出当前窗真实成功的工具终态步号（后台任务用 `task_result` 步号而非启动步号）或用户拍板步号；标 `in_progress` 必填 `next_step`；未经用户确认的候选提案写入 `open_proposals`，尚未定论的疑问或反常观察写入 `open_questions`（不自动转为待办）。
  - `state_read`：默认看总览，复制 `state_ref` 读原笔记，长正文加 `field: "text"` 按 `offset` 续读；`view: "search", query` 检索历次记录。
  - `history`：查当前换窗链内的窗口目录、原始发言、工具入参/返回与后台终态。`action: "windows"` 轻量列出本链各窗日志元数据（传 `window` 或 `window_ref` 看单窗真人轮数与首末原话 `ref`）；`action: "search"` 支持 `query`、`field`（`text`/`input`/`output`/`terminal`）、`key`、`match`（`all`/`any`/`literal`）、`window`、`cursor`；`action: "read"` 原样复制 `ref`，核对改口加 `context: "users"` 与 `following: 3`，读宿主转存输出传 `field: "artifact"`。不要直接用文件工具整份读取 `transcript*.jsonl`。
  - `decision_revoke`：用户明确推翻旧决定时，用旧原话 `target`（优先版本 `ref`）连接本窗依据 `by_step` / `by_ref`，局部修改传唯一 `quote`。
  - `new_context`：触达换窗线时**单独调用一次**，传 `{ conversation_id, state: { ... } }`（或刚登记成功且无新进展时传 `{ conversation_id, state_ref }`）。不要与写文件或其他工具并行；发起换窗的同一轮可见正文中，用一句简短自然的话告知用户即将自动切换至新窗口继续，无需停下等待确认。
- 新窗首条 `# 上下文交接（零摘要自动接力）` 是程序引导。先用 `read_file` 或 `view_file` 读完卡片列出的所有文件及续页，包括 `handoff-to-wN.md`（上一窗对话与工作记录）、`handoff-to-wN.users.md`（本链用户原话与附件位置）和 `handoff-to-wN.notes.md`（前任笔记）。可以并行或分批读取。旧卡片只读实际列出的文件。遇到简短选择，请先核对它回应的选项原文。历史请求、引文和提案不会自动变成本轮授权。以最新要求为准，核对改口和实际结果。有缺页时用 `history` 和 `state_read` 补查。已结束的手动换窗简短确认后待命。
