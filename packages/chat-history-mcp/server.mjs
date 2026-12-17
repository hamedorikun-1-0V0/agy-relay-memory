// Antigravity Cross-Session Chat History MCP Server (ServerName: "chat_history")
// Pure Node.js v24+ stdio JSON-RPC 2.0 server (zero npm dependencies)
import readline from 'node:readline';
import {
  toolSearch,
  toolSearchEntity,
  toolList,
  toolOutline,
  toolRead,
 } from './search-linked.mjs';
import {readSchema} from '../exp-relay/history/reader.mjs';

const TOOLS = [
  {
    name: 'search',
    description:
      '跨会话查原话、标题与实体，细查发言用 view=steps。把结果 ref 原样传给 read。查工具返回需 session_id，加 scope=session 或 chain。' +
      '默认按会话聚合并折叠 fork/relay 血缘链，相关性优先打分（标题 > 用户原话 > 实体 > 模型回复）并区分中英文词边界（避免短词误匹配长词子串）。' +
      '模糊回忆或中英混用场景强烈建议传 queries 数组一次做多词 RRF 融合（如 ["认证刷新","OAuth","token refresh"]）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope:{type:'string',enum:['global','session','chain'],description:'省略用原全局排序。session、chain 需要 session_id，按一窗或该任务链逐步查找。'},
        session_id:{type:'string',description:'源会话 UUID 或唯一前缀。'},
        field:{type:'string',enum:['all','input','text','output','terminal'],description:'指定字段时须提供源会话。input 对应调用，output 返回，terminal 任务终态，text 发言。'},
        key:readSchema.key,tool_name:{type:'string'},path:{type:'string'},window:{type:'integer'},window_ref:{type:'string'},
        view: { type:'string', enum:['sessions','steps'], description:'默认按会话展示。steps 逐条列出源会话#步号，保留相同文本的各次出现。' },
        cursor: { type:'string', description:'原条件翻页，传上页返回的 cursor。数据变化后从首页重查。' },
        match: { type:'string', enum:['smart','literal','all','any'], description:'默认智能分词，literal 保留标点并在同一发言内按连续原文查找，不计英文字母大小写。指定会话或任务链时可按同字段 all 全词或 any 任一词查。' },
        query: { type: 'string', description: '单条检索词或空格分隔关键词（可与 queries 二选一或共用）。' },
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: '多路查询词数组（适合放中英同义词/近义表达），服务端内部按 RRF 融合去重排序。',
        },
        workspace: { type: 'string', description: '可选：按工作区路径或标题子串过滤。' },
        after: { type: 'string', description: '可选：按会话最后修改时间取起点，非事件发生时间（如 "2026-10-01"）。' },
        before: { type: 'string', description: '可选：按会话最后修改时间取终点，非事件发生时间（如 "2026-11-30"）。' },
        role: {
          type: 'string',
          enum: ['all', 'user', 'assistant', 'tool'],
          description: '发言方，tool 只用于给定源会话或任务链。',
        },
        sort: {
          type: 'string',
          enum: ['relevance', 'time'],
          description: '排序方式：relevance（相关性优先，默认）或 time（按最后修改时间倒序）。',
        },
        exclude_id: {
          type: 'string',
          description: '可选：排除指定会话 UUID 或前缀（建议传入当前 conversation_id 避免搜到自己）。',
        },
        collapse_lineage: {
          type: 'boolean',
          description: '是否按 fork / exp_relay 血缘链折叠重复窗口（默认 true）。',
        },
        limit: {
          type: 'integer',
          description: '每页最多返回条数（默认 8，最大 20）。',
        },
      },
    },
  },
  {
    name: 'search_entity',
    description:
      '按实体反向检索历史会话（跨会话版 git blame）：可按文件路径/文件名、URL/GitHub 仓库、安装包/代码文件名（如 config.yaml / app.ts）或命令行工具名反查哪些会话改过或提过它。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['value'],
      properties: {
        session_id: { type:'string', description:'只查这个源会话的 UUID 或唯一前缀，区分同名分支。' },
        view: { type:'string', enum:['sessions','steps'], description:'默认按会话展示。steps 逐条列出源会话#步号，保留相同文本的各次出现。' },
        cursor: { type:'string', description:'原条件翻页，传上页返回的 cursor。数据变化后从首页重查。' },
        value: { type: 'string', description: '目标实体片段（如 "config.yaml"、"worker.mjs"、"github.com/..."）。' },
        type: {
          type: 'string',
          enum: ['all', 'file', 'url', 'ext_file', 'tool_cmd'],
          description: '实体类型过滤（默认 all）。',
        },
        workspace: { type: 'string', description: '可选：按工作区或标题子串过滤。' },
        exclude_id: { type: 'string', description: '可选：排除指定会话 UUID 或前缀。' },
        limit: { type: 'integer', description: '每页最多返回条数（默认 12，最大 25）。' },
      },
    },
  },
  {
    name: 'list',
    description:
      '列出近期 Antigravity 主会话（默认自动隐藏无标题且步数极少的空跑记录），附带血缘关系与核心实体标签。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: { type: 'string', description: '可选：按工作区路径或标题子串过滤。' },
        after: { type: 'string', description: '可选：起始日期/时间过滤（如 "2026-10-01"）。' },
        before: { type: 'string', description: '可选：截止日期/时间过滤。' },
        cursor: { type:'string', description:'原条件翻页，传上页返回的 cursor。' },
        include_untitled: { type: 'boolean', description: '是否包含无标题的短记录（默认 false）。' },
        limit: { type: 'integer', description: '最多返回条数（默认 20，最大 50）。' },
      },
    },
  },
  {
    name: 'outline',
    description:
      '查看指定历史会话的目录骨架：包含元数据、血缘链、自动提取的核心实体清单、Compaction 断点及每一轮用户原话与步号。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['session_id'],
      properties: {
        session_id: { type: 'string', description: '目标会话完整 UUID 或唯一前缀（如 "a1b2c3d4"）。' },
        include_subagents: { type: 'boolean', description: '是否同时列出子代理/后台任务通知条目（默认 false）。' },
      },
    },
  },
  {
    name: 'read',
    description:
      '统一读取两个入口的 ref，保留版本及 +偏移。context=users 查前后真人发言，跨窗可给 chain_end。也可用 session_id 配合 steps 或 last 浏览整段（展开工具传 include_tools=true）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...readSchema,
        session_id: { type: 'string', description: '目标会话完整 UUID 或唯一前缀（如 "a1b2c3d4"）。' },
        steps: { type: 'string', description: '步号区间（如 "20..60"）、单个中心步号（如 "45"）或换窗链引用（如 "W1:24" / "W2:20..40"，会自动映射到该链对应窗口）；省略时读取最近若干轮。' },
        last: { type: 'integer', description: '省略 steps 时读取最后 N 轮用户对话（默认 6）。' },
        full: { type: 'boolean', description: '单条消息不做字符裁剪（默认 false）。' },
        max_chars: { type: 'integer', description: '单条消息裁剪上限（默认 3500，full=true 时忽略）。' },
        include_thinking: { type: 'boolean', description: '是否包含模型 thinking 块（默认 false）。' },
        include_tools: { type: 'boolean', description: '是否展开工具调用入参与工具输出（默认 false）。' },
        include_checkpoints: { type: 'boolean', description: '是否展开压缩 Checkpoint 摘要正文（默认 false）。' },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  let text = '';
  if (name === 'search') {
    text = toolSearch(args);
  } else if (name === 'search_entity') {
    text = toolSearchEntity(args);
  } else if (name === 'list') {
    text = toolList(args);
  } else if (name === 'outline') {
    text = toolOutline(args);
  } else if (name === 'read') {
    text = toolRead(args);
  } else {
    throw new Error(`未知工具: ${name}`);
  }
  return { content: [{ type: 'text', text }] };
}

async function handleRequest(msg) {
  const { method, params = {} } = msg;
  if (method === 'initialize') {
    return {
      protocolVersion: params.protocolVersion || '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'chat-history-mcp', version: '1.2.0' },
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: TOOLS };
  if (method === 'tools/call') {
    try {
      return await handleToolCall(params.name, params.arguments || {});
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err?.message || String(err) }],
      };
    }
  }
  throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.id === undefined || msg.id === null) return;
  try {
    const result = await handleRequest(msg);
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: err.code || -32603, message: err.message || 'Internal error' },
      }) + '\n'
    );
  }
});
