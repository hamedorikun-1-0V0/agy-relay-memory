# 架构与设计原理（`ARCHITECTURE.md`）

本文档说明 `agy-relay-memory` 每一项核心设计的**具体做法**以及**为什么这样设计（解决什么真实故障、规避了哪些替代方案的缺陷）**。

---

## 1. 总体架构与数据流

```text
Antigravity Desktop (主会话 / 侧栏 / 本地 Language Server)
   │
   ├── 生命周期 Hooks（仅 full 模式）
   │     └─ relay-hook.mjs (3.5s Fail-Open 薄壳)
   │          └─ relay-hook-impl.mjs
   │               ├─ PreInvocation : 首轮注入 <relay_session>；读取 token & 预估待计费输出；到达阈值注入 <context_relay_notice>
   │               ├─ PreToolUse    : 99% 常规调用走零 SQLite 快路径；连续提醒未换窗时启用 DenyGate 拦常规工具
   │               └─ PostInvocation: 消费 relay-armed 标记并终止旧窗本轮，避免旧窗与新窗同时跑
   │
   ├── MCP Server 1: exp_relay（仅 full 模式）
   │     └─ relay-mcp.mjs (共享 lib/mcp-stdio.mjs 顺序队列 JSON-RPC 2.0 传输层)
   │          ├─ progress.mjs (SQLite 排他锁 + 轨迹前沿哈希 + 崩溃死锁探活自愈)
   │          ├─ lib/{state-reader,state-store,handoff,rpc,telemetry}.mjs (core.mjs 稳定门面)
   │          └─ submit.mjs ──► spawn detached relay-worker.mjs
   │                               ├─ 读取原窗模型/工作区/Agent/标签
   │                               ├─ 生成双文件 handoff-to-wN.md + handoff-to-wN.notes.md
   │                               ├─ StartCascade ──► 落盘 pendingRelayId ──► SendUserCascadeMessage
   │                               └─ (可选) 通过 CDP DevToolsActivePort SPA 跳转前台标签
   │
   └── MCP Server 2: chat_history（full 与 history-only 模式均有，纯只读模块闭包）
         └─ server.mjs (共享 lib/mcp-stdio.mjs)
              ├─ index-linked.mjs + lib/entities.mjs (只读日志单遍解析，跨平台路径/URL/CLI 命令提取)
              ├─ search-linked.mjs + lib/query-plan.mjs (多语种 FTS5 + CJK 2-gram + RRF + 血缘折叠)
              ├─ lib/decision-rerank.mjs (可选 Opt-In /v1/decisions Top-15 精排、专名覆盖保护与游标缓存，默认关闭)
              └─ 仅复用 ../exp-relay/lib/{paths,protobuf,transcript,lineage}.mjs 与 ../exp-relay/history/*.mjs
```

所有运行状态均隔离在 `~/.gemini/config/agy-relay-memory/` 内部的 `.state/` 目录中，对 `~/.gemini/antigravity/` 下的原生日志与数据库保持只读（换窗时仅调用官方回环 RPC `StartCascade` / `SendUserCascadeMessage` / `UpdateConversationAnnotations`）。

---

## 2. 为什么做“零摘要自动换窗”，而不是依赖原生 Compaction？

* **实际痛点**：长任务在接近窗口上限时，原生 Compaction 会用模型把前几百步压成一段摘要。一旦同一条任务连续压过 2 次以上，细节（精确代码行、用户中途改口、被否决过的旧方案、尚未核实的猜测）就会逐步蒸发，模型在新一轮里容易把否决过的废案重新端出来，或者遗漏关键约束。
* **做法**：在触达原生压缩线之前，把旧窗口封存为只读历史档案，直接拉起一个干净的新窗口，把最近多轮**原文**对话、文件修改/阅读工作集、工具动作列表和前任结构化笔记写成磁盘 Markdown，让新窗口首轮按需读取原文并借助确定性历史工具回查任意旧步骤。
* **为什么更稳**：旧窗口的完整原始记录永久保留在磁盘上，新窗口拿到的是“原文滑窗 + 精确回查坐标”，不存在摘要套摘要导致的逐代信息衰减。

---

## 3. 为什么采用“双文件权威隔离”与僵尸任务自动折叠？

* **位置**：`packages/exp-relay/lib/handoff.mjs`（经 `core.mjs` 导出 `prepareRelayDocuments`）、`packages/exp-relay/history/notes.mjs`
* **双文件拆分**：
  - `handoff-to-wN.md`（**客观原始记录**）：只放不可篡改的客观事实——最近多轮用户与助手原话滑窗、更早用户原话时间线、文件读写工作集、图片路径索引、上一窗最近工具动作、以及被拦截写入的原始入参草稿目录。
  - `handoff-to-wN.notes.md`（**前任主观笔记**）：放前任模型通过 `state_append` / `new_context(state)` 提交的进度说明、候选提案、下一步建议与磁盘实时行号锚点片段。
* **为什么拆分**：如果把前任模型的脑暴和待办混在客观对话记录里，新窗口很容易把“前任随口提过但用户没同意的方案”误当成“用户已下达的命令”。拆开后，交接卡片明确规定“客观记录优先、前任笔记仅供核对、候选未授权”，并在前任更新任务时，如果省略了旧的 `open_proposals` 或 `next_step`，系统**只保留历史定位入口 `state_ref`，不把旧计划重新抬到当前待办里**。
* **为什么做陈旧 `in_progress` 自动折叠**：在跨十几甚至三十多个窗口的长任务链里，模型经常开一个新的 `task_id` 结案，却忘了关掉十几个窗口前的旧 `in_progress` 任务。如果不处理，僵尸任务每次换窗都会原样铺开、吃掉三分之一笔记篇幅并误导新窗注意力。`notes.mjs` 对**距当前窗超过 3 窗未更新且非本窗**的未关闭任务，只要链中存在更新的非自动状态记录，就自动折叠为单行目录（保留完整 `state_ref`，需要时仍可用 `state_read` 展开）；若全链没有更新记录则完整保留，防止误伤长期挂起的单线任务。
* **为什么做自动分页（40 KB / 720 行）**：Antigravity 的文件读取工具单次上限为 800 行 / 46,080 字节。分页预算卡在 720 行 / 40,000 字节以下，确保绝大多数交接档 1 次读取就能拿全，超长时按行边界无损拆成 `.part-2.md` 并在交接卡片中列明所有续页路径。

---

## 4. 为什么设置两道阈值、`projectWindowUsage` 预估、防截胡与 `quotaGuardMode`？

* **位置**：`packages/exp-relay/relay-hook-impl.mjs`、`packages/exp-relay/lib/{telemetry,transcript,rpc}.mjs`（经 `core.mjs` 统一导出）
* **两道阈值（默认 `400k` / `435k`）**：
  - `thresholdTokens: 400000`（常规线）：在 `400k–435k` 区间，只有本轮用户发言后执行了 `>= minToolStepsAfterHuman`（默认 12 步）非接力工具时才触发换窗。**原因**：如果你在 405k 时只是顺口问一个两句话能答完的短问题，直接原窗答完体验更好，不必为了短问答强行切窗。
  - `hardThresholdTokens: 435000`（防压缩线）：一旦到达 `435k`，哪怕是纯聊天（工具步数 `< 12`）也会立即触发换窗。**原因**：赶在 ~448k–512k 原生强制 Compaction 之前稳稳切走，确保纯讨论长对话也不会撞上压缩失忆。
* **为什么要做 `projectWindowUsage` 预估**：`conversations/<uuid>.db` 记录的是**上一次模型调用**已经计费的 token 数。如果上一轮模型刚并行读了几个超大文件或日志（还没进入下一次模型计费），账面 token 可能还是 360k，但实际下一次请求会直接飙到 460k 撞上原生压缩。`projectWindowUsage` 扫描最近一次 `PLANNER_RESPONSE` 之后尚未计费的新工具返回与用户输入，按字符与 UTF-8 字节估算增量并叠加，提前截住骤增。
* **为什么做后台任务 / Swarm 防截胡**：`detectBlockingLiveActivities` 扫描最近步骤中尚未收到终态的异步后台任务（自动豁免 `IsDaemon: true` 的常驻开发服务）和尚未发送 `[done]` 的活跃 Swarm。**原因**：异步后台任务的完成通知绑定在发起它的原窗口 ID 上，中途切走会导致完成回调断联、新窗口永远等不到结果。
* **为什么做分档配额守护与 `quotaGuardMode: "auto"`**：
  - 正常交互首跳只要剩余配额 `> 0.5%` 就允许换窗，避免用户看着对话因为余量偏低直接撞原生压缩；连续无人值守自动连跳默认最多 4 次且要求剩余配额 `>= 5%`，防止夜间无人看管时死循环烧干额度。
  - **为什么默认用 `quotaGuardMode: "auto"`**：并非所有用户的 Antigravity 账号都返回 `quotaInfo.remainingFraction`（例如无配额统计字段的企业版或自定义计费环境）。如果遇到未知就一刀切拒绝，这类用户会永久无法换窗。`auto` 模式下：只要客户端模型配置列表存在配额字段就严格守卫；若所有模型均无配额字段则自动识别为无配额统计环境并放行；同时提供 `strict` / `skip-unknown` / `off` 可按需覆写。

---

## 5. 为什么钩子做成“薄壳 Fail-Open + 懒加载快路径 + 首轮 `<relay_session>`”？

* **位置**：`packages/exp-relay/relay-hook.mjs`、`packages/exp-relay/relay-hook-impl.mjs`、`packages/exp-relay/drafts.mjs`
* **3.5s Fail-Open 薄壳**：`hooks.json` 给单次钩子的超时是 5 秒。`relay-hook.mjs` 独立做成极简入口，内部设 3.5 秒硬超时并用 `import()` 动态加载业务逻辑。哪怕未来某次改动把 `core.mjs` 改出语法错误、或者磁盘短暂卡顿，薄壳也会写一条 `HookFailOpen` 诊断日志并立即返回 `allow` / `{}`，**保证换窗系统的任何故障都绝不锁死 Agent 的正常工具调用**。
* **`PreToolUse` 零 SQLite 快路径**：`PreToolUse` 会在每一次工具调用前执行。如果每次都加载 `core.mjs`、`history/*` 和 `node:sqlite`，会给正常开发带来可感知的延迟。实装中，`PreToolUse` 仅读取极小的 `meta.json`：99% 未触发换窗提醒的常规步骤直接放行，完全不加载重模块。
* **为什么每窗首轮注入一次 `<relay_session conversation_id="..." window="W1" />`**：Antigravity 原厂 Agent 默认不把当前会话的 36 位 UUID 暴露在系统提示词里，但为了防止同一工作区同时开多个会话时状态写入串台，`exp_relay` 的写入类工具要求显式传 `conversation_id`。首轮注入一条 ~18 tokens 的单行标签并记录 `idAnnounced: true`（同窗后续不再重复注入），既零依赖私人自定义上下文钩子，又让任意陌生用户的 Agent 从第 1 轮就能准确拿到自己的会话 UUID。
* **两阶段 DenyGate 与 `drafts.mjs` 草稿隔离导出**：到达换窗线时，第 1 次提醒给模型机会收尾并自行调用 `new_context`；若模型忽略提醒继续狂调常规工具，第 2 次提醒后 `PreToolUse` 会拦下常规工具（仅放行 `exp_relay` 工具）逼停漂移；若被拦截的是文件写入/编辑工具（兼容 `write_file` / `edit_file`（含 `Edits` 数组）/ `write_to_file` / `replace_file_content` / `multi_replace_file_content`），`drafts.mjs` 会将原始入参原样落盘为惰性 JSON 副本并附在交接档末尾，**既不丢失模型已经写好的长段代码，又绝不自动重放覆盖磁盘文件**。

---

## 6. 为什么需要 SQLite 排他锁、轨迹前沿校验与两阶段 `pendingRelayId`？

* **位置**：`packages/exp-relay/progress.mjs`、`packages/exp-relay/submit.mjs`、`packages/exp-relay/relay-worker.mjs`
* **要防的四种真实并发事故**：
  1. **并发写入与未返回批次**：模型有时把 `edit_file` 和 `new_context` 塞在同一批并行工具调用里，导致文件还没改完就先切窗。`mixedBatch` 会拒绝同一批里夹带其他未返回工具的 `new_context` 调用；`exclusive()` 借助 Node 内置 `node:sqlite` 的 `BEGIN IMMEDIATE` 获取操作系统级排他锁（进程崩溃自动释放，不留死锁文件）。
  2. **保存后轨迹漂移**：`saveTracked` 在写入笔记前后计算本窗所有真人发言与工具结果的 SHA-256 前沿摘要 `frontier()`；`new_context` 签发 `relay-armed` 前及 `relay-worker` 发送种子前会反复核验，只要登记后又出现了新发言、新工具返回或日志改写，就拒绝沿用旧回执。
  3. **RPC 超时开出“双胞胎窗口”**：`relay-worker` 在 `StartCascade` 成功拿到新窗口 UUID 后、调用 `SendUserCascadeMessage` **之前**，立刻把 `pendingRelayId` 写进源窗 `meta.json`。如果 `SendUserCascadeMessage` 网络超时或异常，系统先用 `receivedSeed()` 核查目标窗日志是否已收到交接卡片——已收到则直接确认完成，绝不盲目再开第二个新窗；且一旦标为 `relayedToId`，已封存的源窗永久拒绝再次换窗或晚写状态。
  4. **写日志瞬态冲突**：换窗瞬间宿主可能正在向 `transcript_full.jsonl` 刷盘触发 `CHANGING_LOG`（文件 inode/size/mtime 前后不一致）或本地守护进程瞬时连接重置。`relay-worker` 对这两类可安全重试的瞬态错误做短退避重试（350ms / 900ms），避免偶发失败。

---

## 7. 为什么 `done` 证据严格区分后台任务“启动步”与“终态步”？

* **位置**：`packages/exp-relay/lib/{transcript,state-store}.mjs`、`packages/exp-relay/history/evidence.mjs`、`packages/exp-relay/relay-hook-impl.mjs`
* **真实故障**：模型执行耗时命令（如跑测试或构建）时，工具步本身只返回 `Tool is running as a background task with task id: ...`，命令其实刚启动、还没出退出码；真正的结果是在稍后的 `SYSTEM_MESSAGE`（`Task id "..." finished with result: Command exited with code 0`）里到达。如果允许拿启动步当完成证据，模型很容易在测试其实失败（exit 1）的情况下把任务标成 `done`。
* **做法**：`evidence.mjs` 会追踪 `launch` 与 `task_result` 终态关联，强制拒绝把纯启动步或非零退出码步骤用作 `done` 证据；同时换窗提醒里的 `refHints` 会主动过滤掉纯后台启动步、直接把终态 `task_result` 步号列出来供模型引用。

---

## 8. 为什么跨会话召回放弃向量检索，采用单 SQLite 多路确定性检索？

* **位置**：`packages/chat-history-mcp/index-linked.mjs`、`packages/chat-history-mcp/search-linked.mjs`、`packages/chat-history-mcp/lib/{entities,query-plan}.mjs`
* **为什么不用 Embedding / 向量库**：开发和研究对话里充满精确标识符（文件名、函数名、报错码、UUID、CLI 参数、中英混排术语）。向量检索既依赖外部模型/本地重运行时，又经常在精确标识符上召回“语义相近但完全不是那个文件”的噪声，且无法提供可验证的覆盖范围说明。
* **做法（单库 `history-linked-v7.db`）**：
  - **混合分词**：`unicode61` 负责精确英文词边界（避免搜 `ipa` 误命中 `Participant`），CJK 2-gram 负责中文检索，长标识符自动回退 `trigram` 子串匹配。
  - **多路 RRF + 四栏加权 BM25**：`search` 支持一次传 2～5 个中英近义词（`queries`）在服务端做 RRF 融合去重；标题（6.0）> 用户原话（3.0）> 实体（2.0）> 助手回复（1.0）。
  - **256 层血缘折叠**：同一条跨多窗任务链（或 fork 分支）默认按根会话折叠成一条结果展示，避免搜索首页被同一任务的 W1–W34 刷屏；深度上限与 `exp-relay` 统一为 256 层。
  - **实体反查（`search_entity`）**：同步提取 Windows 与 POSIX 绝对路径、URL、源码/安装包文件名和可执行命令名，实现跨会话版 `git blame`。
  - **无标题多轮对话召回 + 子代理噪音屏蔽**：Antigravity 中部分真实长对话可能没有生成标题，而工作流/蜂群产生的临时子代理同样无标题。索引器用 `user_turns >= 2` 且非子代理标记（`isSubagent !== true`、无 `parent_conversation_id`）精准区分，把无标题真人多轮长对话纳入索引，同时把单轮自动化子代理继续屏蔽在外。
  - **为什么可选精排采用“本地 FTS5 Top-15 + 单次决策模型同窗精排”，而非无向量全目录扫描**：在长达数百步的开发会话语料上，每条会话 200 字的短目录卡无法覆盖会话中后段才出现的专名或论文/工具名，全目录分块扫描不仅首轮召回率下降，端到端延迟还会上升至 5 秒以上；而本地双 FTS5 + 实体索引在 5 毫秒内即可完成高召回初筛，再由可选的 `/v1/decisions` 决策模型（如 `liquid/d1.3-ultra`）对 Top-15 高密度 IDF 证据卡做单次 `noul` 概率重排与稀缺专名席位保护（配合游标翻页内存缓存与离线 Fail-Open 回退），既守住了默认零网络的纯本地边界，又能在开启时将模糊口语回溯的前排 `MRR` 从 `0.649` 提升至 `0.864`。

---

## 9. 为什么两套 MCP 共享防篡改版本化坐标协议（`sid#step/field@sha256_20+offset`）？

* **位置**：`packages/exp-relay/history/source.mjs`、`records.mjs`、`reader.mjs`、`users.mjs`、`attachment.mjs`
* **做法**：`exp_relay/history`（查当前任务链）与 `chat_history.read`（跨全库查历史）共用同一套只读 `history/` 引擎。每一条搜索结果和引用都会签发带内容哈希的坐标 `sid#step/field@sha256_20+offset`。
* **解决什么问题**：
  1. **防历史回退张冠李戴**：用户在对话里编辑旧消息并重跑后，同一个 `step_index` 会被新内容覆盖。旧坐标再读时会因哈希不匹配明确报 `REPLACED`（并指明原行号），绝不静默返回覆盖后的新内容。
  2. **跨窗核对改口**：传 `context: "users"`（可配 `chain_end` 指向最新窗口）可沿着换窗链查看该条原话前后的所有真人发言，快速核查用户后来有没有推翻或缩小先前的决定。
  3. **外部大输出安全校验**：宿主把超长工具输出转存到 `steps/<N>/output.txt` 时，`attachment.mjs`（传 `field: "artifact"` 读取）不仅校验文件真实路径位于当前会话 `brain` 目录内（防越界与符号链接穿越），还会核对截断预览的首尾片段和总字节数，确认磁盘文件未被改动才返回全文。
  4. **精确到单条入参字段**：同一步并行调用多个工具时，可精确指向 `input.2.CommandLine` 这样的独立字符串参数。

---

## 10. 为什么做成“Agent-First 确定性安装器 `install.mjs`”？

* **位置**：`install.mjs`、`AGENT_INSTALL.md`、`SKILL.md`
* **为什么不让陌生 Agent 手改配置，也不发临时 `npx` CLI**：
  1. 让大模型手编辑 `mcp_config.json`、`hooks.json` 和 `agent.md` 极易发生 JSON 语法错误、整文件覆写丢掉用户原有 MCP，或弄错 frontmatter 路径格式。
  2. `npx` 的临时缓存目录随时会被清理，如果 `mcp_config.json` 指向临时缓存，重启后 MCP 就会失联；而独立仓库 + `install.mjs` 会把代码复制到固定的 `~/.gemini/config/agy-relay-memory/` 后再注册路径，原克隆目录事后可任意移动或删除。
* **安装器的关键安全设计**：
  - **损坏 JSON 拒覆盖**：修改 `mcp_config.json` / `hooks.json` 前严格解析，遇语法损坏直接报错退出，绝不当空对象覆盖清空原配置。
  - **写前自动快照 + `install-manifest.json` 对称回滚**：每次写入前把受影响原件备份至 `~/.gemini/config/.backups/`；卸载时按清单只摘除指向自身安装目录的 MCP 项、`exp-context-relay` 钩子键、注入的 frontmatter 行（若同时删除了新建的 `hooks.json`）以及围栏块 `<!-- agy-relay-memory:begin ... -->` ... `<!-- agy-relay-memory:end -->`，默认保留 `.state/` 历史数据。
  - **原厂继承壳 `agy-relay-default`**：Antigravity 的自定义生命周期钩子绑定在自定义 Agent 上。绝大多数用户没有自定义 Agent，因此安装器在 `full` 模式且未发现自定义 Agent 时，自动生成一个 `excludeDefaultComponents: false`、`inheritCustomizations: true`、`inheritMcp: true` 的最小继承壳，原样保留全部官方工具，只外挂钩子和围栏提示词。
  - **Windows `cmd /c` 带空格路径转义**：Antigravity 在 Windows 上通过 `cmd.exe /c <command>` 执行钩子；官方 Node 默认装在带空格的 `C:\Program Files\nodejs\node.exe`，若用户目录也带空格，两端双引号会被 `cmd /c` 剥除导致失败。`formatHookCmd` 在 Windows 遇含空格/特殊字符路径时自动改用反斜杠并前缀 `call `（`call "C:\...\node.exe" --no-warnings "C:\...\relay-hook.mjs"`），在 `cmd /c` 与 `cmd /s /c` 下均稳定通过。
  - **升级继承原配置**：`upgrade` 自动从 `install-manifest.json` 继承上次安装的 `mode`、`lang` 与 `skip-prompt` 选择，不会把 `history-only` 或英文用户静默改回默认配置。
  - **为什么 `history-only` 安装目录里仍有 `exp-relay/` 文件夹**：因为 `chat-history-mcp` 共享其只读基础层（`../exp-relay/lib/{paths,protobuf,transcript,lineage,mcp-stdio}.mjs` 与 `../exp-relay/history/*.mjs`）以提供统一版本化坐标读取协议。通过单向无环模块边界隔离，`history-only` 运行时不会加载任何 RPC、状态写入或建窗交接代码，也不会注册 `exp_relay` MCP 或 Hooks。
  - **零污染合成自检**：`verify` 既拉起真实 stdio 进程做 MCP `initialize` / `tools/list` 握手，又通过环境变量覆盖（`AGY_HOME` / `AGY_RELAY_STATE_DIR` / `AGY_HISTORY_STATE_DIR`）在 `os.tmpdir()` 临时沙盒里跑完全链路合成测试，不触碰用户真实 `~/.gemini` 数据。

---

## 11. 刻意不纳入核心的边界

* **不修改 Antigravity 客户端二进制**：全部功能基于本地只读文件与官方回环 RPC，版本升级时不会破坏客户端签名或引发启动崩溃。
* **不强绑 CDP 与前端 HUD/侧栏注入**：无 `DevToolsActivePort` 时换窗照常在后台完成并出现在左侧会话列表，仅优雅跳过自动前台跳页；提醒文案也会根据本机是否存在 `DevToolsActivePort` 动态调整，不误导用户等待不会发生的自动跳转。
* **不做多余的小额度模型阈值分档**：默认阈值围绕高上下文主力模型（`400k / 435k`）设定，有定制需求的用户可通过 `--threshold` / `--hard-threshold` 或直接编辑 `.state/config.json` 调整。
