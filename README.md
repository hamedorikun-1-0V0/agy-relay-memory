# agy-relay-memory

**Antigravity Desktop 零摘要跨窗口自动接力 + 确定性跨会话历史召回**  
**Zero-Summary Window Relay & Deterministic Cross-Session History Recall for Antigravity Desktop**

零 npm 依赖 · 纯 Node.js 24+ 内置 `node:sqlite` · 100% 本地运行 · 零客户端二进制改动 · 面向 AI Agent 确定性安装与一键对称回滚。

> 想了解每一项机制“怎么做的”以及“为什么这样设计”，请直接阅读 **[ARCHITECTURE.md](./ARCHITECTURE.md)**；查看本地接口契约与安全边界见 **[COMPATIBILITY.md](./COMPATIBILITY.md)**。

---

## 让你的 Antigravity Agent 自动安装（推荐）

无需手动修改任何 JSON 或提示词。把下面任意一段发给你的 Antigravity Agent 即可（它会先跑环境体检与 `--dry-run` 变更预览，经你确认后再安装并跑通端到端自检）：

**中文指令：**
```text
请克隆 https://github.com/hamedorikun-1-0V0/agy-relay-memory.git 并严格按照仓库内的 AGENT_INSTALL.md 为我安装 agy-relay-memory。
先运行 doctor 和 --dry-run 展示安装计划让我确认（如果我想先只试用历史检索，请告诉我 --mode=history-only 选项），安装完成后运行 verify 验证通过。
```

**English Prompt:**
```text
Clone https://github.com/hamedorikun-1-0V0/agy-relay-memory.git and follow AGENT_INSTALL.md inside the repo to install agy-relay-memory for me.
Run doctor and --dry-run first so I can review the plan before applying changes, then run verify to confirm everything passes.
```

---

## 核心能力与关键设计取舍

详细原理解析见 [ARCHITECTURE.md](./ARCHITECTURE.md)，这里先概括最核心的设计点与原因：

1. **零摘要自动换窗（`exp_relay`）**
   - **双阈值 + 增量预估**：长工具循环 `400k` tokens 触发，纯聊天 `435k` tokens 强制防压缩（赶在 ~448k–512k 原生 Compaction 之前）；同时估算上次计费后新返回的大段工具输出，避免骤增撞线；自动避让未完成的后台异步任务和活跃 Swarm。
   - **交接保留用户原话和上一窗对话。** `handoff-to-wN.users.md` 按顺序保存当前接力链的用户消息、附件位置与改口指向（含纯附件空文本步）。`handoff-to-wN.md` 保留上一窗可见对话、跨窗长回复末尾选项上下文、中英稀有专名跨窗指针和近期工具记录。前任判断单列在 `handoff-to-wN.notes.md`：`confirmed_decisions`、`dead_ends` 与 `open_questions`（未解疑问栏）按原生 JSON 数组跨窗增量去重合并，超长条目由纯代码自动折叠早期 `state_ref` 入口。三份材料独立分页，卡片会列出每一页。
   - **链内窗口目录与软降级检索**：`exp_relay.history` 支持 `action: "windows"` 免解析大日志秒列全链各窗轮数与首末真人 `ref`，链内 `action: "search"` 支持 CJK 2-gram 与内存级 IDF 两梯队软降级。
   - **事务防双胞胎窗**：用 SQLite `BEGIN IMMEDIATE` 排他锁 + 轨迹前沿 SHA-256 校验防止并发漂移；`StartCascade` 后先落盘 `pendingRelayId` 再发交接消息，超时先验真不盲目重开；`done` 证据强制校验后台任务终态（`task_result`）而非启动步；DenyGate 拦下未执行的写入时自动把原入参导出为惰性草稿（兼容 `write_file` / `edit_file` / `write_to_file` / `replace_file_content` / `multi_replace_file_content`）。
   - **3.5s Fail-Open + 零私有钩子依赖**：钩子薄壳超时或报错自动放行，永不卡死工具；`PreToolUse` 99% 常规调用走零 SQLite 快路径；新窗口首轮注入一次单行 `<relay_session conversation_id="..." />`，无需额外上下文脚本。
2. **确定性跨会话召回（`chat_history`）**
   - **为什么不用向量库**：采用单份本地 SQLite（`history-linked-v7.db`），结合 `unicode61` 英文词边界（防短词误命中长词子串）+ CJK 2-gram + 长标识符 `trigram` 回退 + 多路 `queries` RRF 融合 + 四栏加权 BM25 + 256 层血缘折叠。
   - **可选决策模型精排（Opt-In，默认关闭）**：默认 100% 纯本地运行、零网络请求；进阶用户可按需在 `chat-history-mcp/.state/decision-config.json`（或环境变量 `AGY_HISTORY_DECISION_*`）接入 `/v1/decisions` 协议端点（如 OpenRouter `liquid/d1.3-ultra`、`perplexity/pplx-decider-v1.3:free` 或本地兼容网关），对 FTS5 召回的 Top-15 候选做单次同窗概率精排与多专名覆盖保护（实测跨会话 `MRR` 从 `0.649` 升至 `0.864`，单次约 `500–600 ms`、每千次约 `$0.44`；离线或报错时 100% 自动回退本地 5ms FTS5）。
   - **实体反查、跨帖演进路标与冷归档防误删**：支持按 Windows/POSIX 文件路径、文件名、URL、命令反查历史会话（`search_entity`）；当命中的早期会话与更晚的独立会话操作过同一高区分度核心项目文件时，自动在结果卡片下附带客观后续关联路标；当外部归档工具（如 Prism 或 `conversations_archive/*cold-catalog.json`）移出非活跃会话摘要但 `brain/<uuid>` 原始日志仍在磁盘上时，自动保护全文索引不被误删并跨冷热目录缝合接力血缘。
   - **统一防篡改坐标协议**：`exp_relay/history` 与 `chat_history.read` 共用 `sid#step/field@sha256_20+offset` 内容哈希坐标，旧步骤被覆盖编辑后明确报 `REPLACED`；支持 `context: "users"` 跨窗查改口与 `field: "artifact"` 双验读取宿主转存的大输出文件。

---

## 两种安装模式

| 模式 | 注册内容 | 适用场景 |
| :--- | :--- | :--- |
| `--mode=full`（默认） | `exp_relay` MCP + `chat_history` MCP + 生命周期 Hooks + 围栏提示词 | 完整体验自动换窗接力与跨会话召回 |
| `--mode=history-only` | 仅 `chat_history` MCP + 最小召回提示词（**零 Hooks、零建窗、对原始日志纯只读**） | 先低侵入试用跨会话历史检索 |

> 说明：`history-only` 模式下安装目录内仍会保留共享的 `exp-relay/` 目录，因为 `chat-history-mcp` 直接复用了其中的只读版本化坐标库 `exp-relay/history/`；但不会注册 `exp_relay` MCP，也不会挂载任何生命周期钩子。

---

## 手动命令行用法

要求：**Node.js v24+**（或支持内置 `node:sqlite` 的 v22.13+），无须 `npm install`。

```bash
# 1. 环境体检（检查 Node、Antigravity 本地数据、已有 MCP、自定义 Agent 与已验真的备用 Node 路径）
node install.mjs doctor

# 2. 预览变更计划（不写入任何文件；若现有 mcp_config.json / hooks.json 语法损坏会直接报错中止）
#    - 没有自定义 Agent 时：--agent=new 会自动生成全量继承官方工具的 agy-relay-default
#    - 已有自定义 Agent 时：传入 --agent=<目录名> 增量挂载，或用 --agent=new 新建独立 Agent
node install.mjs install --mode=full --agent=new --lang=zh --dry-run

# 3. 执行安装（自动备份所有将修改的文件到 ~/.gemini/config/.backups/）
node install.mjs install --mode=full --agent=new --lang=zh

# 4. 装后自检（真实 MCP stdio 握手 + 临时沙盒合成端到端测试，不触碰真实聊天记录）
node install.mjs verify

# 5. 升级（自动继承上次安装的 mode/lang/agent，保留 .state/ 笔记与 config.json 自定义项）
node install.mjs upgrade

# 6. 对称卸载（按 install-manifest.json 精确还原，默认保留 .state/ 历史笔记）
node ~/.gemini/config/agy-relay-memory/install.mjs uninstall
# 如需连同本地索引与交接笔记一并清空，再显式加 --purge-state
```

全部子命令均支持 `--json` 机器可读输出；另支持 `--lang=en`、`--threshold=<tokens>`、`--hard-threshold=<tokens>`、`--quota-guard=auto|strict|skip-unknown|off`、`--skip-prompt`、`--node-path=<absPath>`、`--install-dir=<absPath>`。

安装完成后：
1. 在 Antigravity 中重载 MCP 服务器（或重启 Antigravity Desktop）。
2. 若使用了 `--agent=new`，新建对话时选择自定义 Agent **`agy-relay-default`** 即可启用自动换窗钩子。

---

## 仓库结构

```text
agy-relay-memory/
├── README.md                    # 项目总览与快速入口
├── ARCHITECTURE.md              # 完整架构图、核心机制与各项设计原因说明
├── AGENT_INSTALL.md             # 面向 AI Agent 的确定性安装/升级/卸载 SOP
├── SKILL.md                     # 标准 Antigravity Skill 入口
├── COMPATIBILITY.md             # 本地接口契约、平台支持、语言范围与安全边界
├── install.mjs                  # 零依赖确定性安装器（doctor / install / upgrade / verify / uninstall）
├── prompts/                     # 围栏式最小协议提示词（full / history-only × zh / en）
├── packages/
│   ├── exp-relay/               # 跨窗口零摘要接力引擎（MCP + Fail-Open Hook + Worker + 证据链）
│   └── chat-history-mcp/        # 跨会话检索与实体反查引擎（SQLite FTS5 + 血缘折叠）
└── tests/
    ├── test-synthetic.mjs       # 隔离临时目录的零污染合成端到端验收套件
    ├── test-regressions.mjs     # 架构边界、安装器幂等性、冷归档与召回回归套件
    └── *.test.mjs               # 三文件分页交接、JSON 数组状态合并、轮次回读与窗口目录单测
```

---

## 可选：接入决策模型精排（Opt-In Decision Reranking）

默认安装下 `chat_history.search` **不会发起任何网络请求**。如果你希望在口语化模糊回忆场景下进一步提升前排排序精度，可在安装目录 `~/.gemini/config/agy-relay-memory/chat-history-mcp/.state/decision-config.json` 创建配置（`install.mjs upgrade` 升级时会自动保留 `.state/` 目录）：

```json
{
  "enabled": true,
  "endpoint": "https://openrouter.ai/api/v1/decisions",
  "apiKey": "sk-or-v1-...",
  "model": "liquid/d1.3-ultra"
}
```

（亦支持环境变量 `AGY_HISTORY_DECISION_URL`、`AGY_HISTORY_DECISION_API_KEY`、`AGY_HISTORY_DECISION_MODEL`、`AGY_HISTORY_DECISION_ENABLED=off`，或对接本机 `127.0.0.1` 兼容网关；单次搜索传 `rerank: false` 可跳过精排。注：部分上游模型如 `google/gemini-decision-2`、`typesafe/jev-1.16` 在香港等地区出口受 `HTTP 403` 地域限制，`liquid/d1.3-ultra`、`nace-ai/drex-max-v2` 与免费的 `perplexity/pplx-decider-v1.3:free` 实测无此限制。）

---

## 隐私、兼容性与语言说明

完整说明见 [COMPATIBILITY.md](./COMPATIBILITY.md)：
- **默认 100% 本地运行**：未显式配置可选决策端点时无任何外部网络请求、无遥测、零第三方 npm 依赖（配置后遇离线或超时亦自动回退本地 FTS5）。
- **非破坏式增量修改**：`mcp_config.json` 与 `hooks.json` 严格解析后仅做键级合并（原文件有语法错误时拒绝覆盖）；提示词包裹在围栏内，不改写用户原有规则或人设；每次写入前自动备份原件。
- **跨平台与无配额账号适配**：支持 Windows（含 `Program Files` 及用户名带空格路径的 `cmd /c` 安全转义）、macOS 与 Linux；未开启 CDP 远程调试时自动跳过前台跳页并动态调整提示措辞；默认 `quotaGuardMode: "auto"` 对无配额字段的账号自动放行。
- **关于 `--lang=en`**：`--lang=en` 切换注入的系统提示词与默认 Agent 描述为英文；内部生成的交接档案与 MCP 工具描述目前默认使用中文（主流模型可直接读懂执行）。

## License

[MIT](./LICENSE)
