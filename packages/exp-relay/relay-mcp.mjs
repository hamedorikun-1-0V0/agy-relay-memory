// Experimental Context Auto-Relay MCP Server (ServerName: "exp_relay")
// Pure Node.js v24+ stdio JSON-RPC 2.0 server
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  SESSIONS_DIR,
  resolveActiveConversationId,
  resolveLineageChain,
  validateAndAppendState,
  readStateEntries,
  stateDetails,
  renderTaskStateHome,
  appendDecisionRevoke,
  readJsonSafe,
} from './core.mjs';
import {history} from './history/chain.mjs';
import {message,savedInfo,submitRelay} from './submit.mjs';
import {readSchema,searchSchema} from './history/reader.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(__dirname, 'relay-worker.mjs');

const TOOLS = [
  {
    name: 'state_append',
    description:
      '向跨窗口任务状态表追加一条结构化交接记录。用于中途登记。临近换窗优先一次调用 new_context 并附 state。分开调用请等保存成功，再复制返回的 state_ref。' +
      'status 为 done 时必须在 evidence 中给出真实成功的工具步号或用户拍板步号；status 为 in_progress 时必须写明 next_step（紧接下一步）。' +
      '需要时在 confirmed_decisions 附用户原话 ref 或 #W1:24，候选与限制按本次范围分开记。省略 open_proposals 或 next_step 时仅保留旧入口。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['conversation_id', 'task_id', 'title', 'status', 'text'],
      properties: {
        conversation_id: { type: 'string', description: '当前会话 36 位 UUID（必填，见本窗首轮 <relay_session>、交接卡片或会话目录末段）。' },
        task_id: { type: 'string', description: '短且稳定的任务标识（如 impl-parser 或 worldbuilding-magic），同一任务续记沿用同一 id。' },
        title: { type: 'string', description: '一句话任务或议题标题。' },
        status: { type: 'string', enum: ['in_progress', 'done', 'superseded', 'blocked'] },
        text: { type: 'string', description: '完整保存进度笔记原文。长文在总览中提供首尾预览和按位置续读入口。' },
        confirmed_decisions: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: '决定的适用范围与出处。优先附用户原话 ref，兼容 #W1:24 或本窗 #步号。工具结果和猜测只写进展。',
        },
        open_proposals: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: '尚在讨论权衡、未经用户拍板的候选提案或脑暴点子（提醒新窗口勿当成既定事实）。',
        },
        next_step: { type: 'string', description: '进行中的任务写本次建议的下一步。旧步骤不自动变成本次待办。' },
        done_when: { type: 'string', description: '一句可判定的验收完成条件（满足什么才算彻底做完）。' },
        dead_ends: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: '附适用范围和出处。区分暂缓、已否决、某个版本试过失败。',
        },
        superseded_by: { type: 'string', description: '当 status=superseded 时必填：取代它的新 task_id。' },
        evidence: { type: 'array', items: { type: 'integer' }, description: '当 status=done 时必填：当前窗口内证明已完成的真实步号数组（工具步号或用户拍板步号，如 [14, 18]）。' },
        anchors: {
          type: 'array',
          description: '可选。前 8 项按 {path, match, note} 校验。仅唯一匹配会生成片段，无效锚点保留为备注，不影响进度登记。',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['path', 'match', 'note'],
            properties: {
              path: { type: 'string', description: '文件绝对路径。' },
              match: { type: 'string', description: '文件内唯一出现的一小段原文。' },
              note: { type: 'string', description: '此处拟做什么修改。' },
            },
          },
        },
      },
    },
  },
  {
    name: 'state_read',
    description: '读取前任笔记。默认 home，current 看历次记录，search 按关键词检索，复制 state_ref 查原条目。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['conversation_id'],
      properties: {
        conversation_id: { type: 'string', description: '当前会话 36 位 UUID（必填，见本窗首轮 <relay_session>、交接卡片或会话目录末段）。' },
        view: { type: 'string', enum: ['home', 'current', 'search'] },
        state_ref:{ type:'string', description:'原样复制带来源、行号和版本的 state_ref。' },
        field:{type:'string',enum:['text'],description:'配合 state_ref 分段读原笔记，保留空格和换行。'},
        offset:{type:'integer',minimum:0,description:'原文起点，按返回的 UTF-16 偏移续读。'},
        length:{type:'integer',minimum:1,maximum:20000,description:'正文单段长度，默认 4500。'},
        query: { type: 'string' },
      },
    },
  },
  {
    name: 'history',
    description:
      '显式给当前 conversation_id。查本任务链的发言、工具调用、返回或任务终态。核查后续改口用 read 和 context=users。搜索有 ref 就原样传给 read，含 +偏移。' +
      '默认同一记录内多词全含，可跨入参与返回。指定 field 只查该字段，match=literal 查连续原文，any 查任一词。独立任务请用 chat_history。',
    inputSchema: {
      type:'object',additionalProperties:false,required:['conversation_id','action'],
      properties: {
        conversation_id:{type:'string',description:'当前窗口完整 UUID。'},
        action:{type:'string',enum:['search','read']},
        query:{type:'string'},role:{type:'string',enum:['all','user','assistant','tool']},
        order:{type:'string',enum:['sources','recent'],description:'默认原始记录优先，recent 按时间混排。'},
        scope:{type:'string',enum:['chain','session'],description:'默认当前链，session 限当前窗口。'},
        window:{type:'integer'},window_ref:{type:'string',description:'搜索旧分支可用 F1W2，与 window 二选一。'},
        tool_name:{type:'string'},path:{type:'string'},step:{type:'integer'},limit:{type:'integer'},
        ...searchSchema,...readSchema,
        field:{type:'string',enum:['all','text','input','output','terminal','artifact','body','calls','record'],
          description:'搜索可选 all、text 发言、input 入参、output 返回、terminal 终态。读旧步号默认正文，input 取对应入参，artifact 仅显式读取另存文件。'},
      },
    },
  },
  {
    name: 'decision_revoke',
    description: '用户明确改口时连接旧原话与后续原话，保留原文。局部变更用 quote 选原句，不能按话题相邻猜测撤销。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['conversation_id', 'target'],
      properties: {
        conversation_id: { type: 'string', description: '当前会话 36 位 UUID（必填，见本窗首轮 <relay_session>、交接卡片或会话目录末段）。' },
        target: { type: 'string', description: '原用户消息 ref、W1:12、F1W2:150 或当前窗步号。' },
        by_step: { type: 'integer', description: '当前窗改变决定的真人步号，省略时取本窗最近一次真人发言。' },
        by_ref: { type:'string', description:'后续真人原话 ref。同号编辑过时请用带版本的 ref。' },
        quote: { type:'string', description:'局部变化时给出在旧消息里仅出现一次的原文片段。' },
        reason: { type: 'string', description: '简述改为何种新决定。' },
      },
    },
  },
  {
    name: 'new_context',
    description:
      '单独调用一次。conversation_id 只填外层，同时传 state 本次完整进度，或 state_ref 本窗刚保存的回执。先保存再申请换窗。暂缓可用原回执重试。不要与其他工具并行。调用时简短告知用户。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['conversation_id'],
      properties: {
        conversation_id: { type: 'string', description: '当前会话 36 位 UUID（必填，见本窗首轮 <relay_session>、交接卡片或会话目录末段）。' },
      },
    },
  },
];
const progressSchema=TOOLS.find(t=>t.name==='state_append').inputSchema;
const {conversation_id:unusedSessionField,...progressFields}=progressSchema.properties;
const relaySchema=TOOLS.find(t=>t.name==='new_context').inputSchema;
Object.assign(relaySchema.properties,{
  state:{type:'object',additionalProperties:false,description:'本次进度。无需重复 conversation_id，完整字段与 state_append 一致。',
    properties:progressFields,required:progressSchema.required.filter(k=>k!=='conversation_id')},
  state_ref:{type:'string',description:'仅在本窗已成功登记时复制最新 state_ref。与 state 二选一。'}
});

async function spawnRelayWorker(convId, trigger, stateRef) {
  const child = spawn(process.execPath, ['--no-warnings', WORKER_PATH, convId, trigger, stateRef], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
}

const MUTATING_TOOLS = new Set(['state_append', 'decision_revoke', 'new_context']);
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function findRecentConcurrentSessions(windowMs = 15 * 60 * 1000) {
  const cutoff = Date.now() - windowMs;
  const activeRoots = new Map(); // rootOrSelf -> convId
  try {
    if (!fs.existsSync(SESSIONS_DIR)) return [];
    for (const dir of fs.readdirSync(SESSIONS_DIR)) {
      if (!UUID_RE.test(dir)) continue;
      const meta = readJsonSafe(path.join(SESSIONS_DIR, dir, 'meta.json'), null);
      if (!meta || meta.isSubagent || meta.relayedToId) continue;
      if ((Number(meta.updatedAt) || 0) < cutoff) continue;
      const chain = resolveLineageChain(dir);
      const rootId = chain[0]?.conversationId || dir.toLowerCase();
      activeRoots.set(rootId, dir.toLowerCase());
    }
  } catch {}
  return [...activeRoots.values()];
}

export async function handleToolCall(name, args = {}, {getQuota,spawnWorker=spawnRelayWorker}={}) {
  const explicit = String(args.conversation_id || '').trim();
  if (MUTATING_TOOLS.has(name)) {
    if (!UUID_RE.test(explicit)) {
      throw new Error(`${name} 必须显式传入合法的 36 位 conversation_id（见本窗首轮 <relay_session>、交接卡片或会话目录末段），以防同工作区多会话串台。`);
    }
  } else if (explicit && !UUID_RE.test(explicit)) {
    throw new Error(`无效的 conversation_id "${explicit}"，请传入 36 位会话 UUID（见本窗首轮 <relay_session>、交接卡片或会话目录末段）。`);
  }

  let inferredBanner = '';
  if (!explicit) {
    const concurrent = findRecentConcurrentSessions();
    if (concurrent.length > 1) {
      throw new Error(
        `检测到最近有多个并发活跃会话（${concurrent.join(', ')}），调用 ${name} 时必须显式传入当前窗口的 36 位 conversation_id（见本窗首轮 <relay_session>、交接卡片或会话目录末段），以防读取串台。`
      );
    }
  }
  const convId = resolveActiveConversationId(explicit);
  if (!explicit) {
    const chain = resolveLineageChain(convId);
    const curWin = chain[chain.length - 1]?.window || 1;
    inferredBanner = `[未显式传 conversation_id，当前回退绑定会话: ${convId} (W${curWin})]\n`;
  }

  if (name === 'state_append')return message(savedInfo(validateAndAppendState(convId,args)));

  if (name === 'state_read') {
    const view = args.view || 'home';
    const entries = readStateEntries(convId, true);
    if (args.state_ref!=null&&!(typeof args.state_ref==='string'&&args.state_ref.trim()))
      throw Error('state_ref 必须是非空的笔记出处');
    if(args.state_ref||args.field!=null||args.offset!=null||args.length!=null||view==='search'||view==='current'||String(args.query||'').trim()){
      return {content:[{type:'text',text:inferredBanner+stateDetails(convId, entries, args)}]};
    }
    if (entries.length === 0 && !entries.issues?.length) {
      const rendered=renderTaskStateHome(convId,false);
      return {content:[{type:'text',text:inferredBanner+(rendered||'状态表当前为空。')}]};
    }
    return { content: [{ type: 'text', text: `${inferredBanner}${renderTaskStateHome(convId, true)}` }] };
  }

  if (name === 'history') {
    const text=history(convId,args);
    return {content:[{type:'text',text:inferredBanner+text}]};
  }

  if (name === 'decision_revoke') {
    const rec = appendDecisionRevoke(convId, args);
    return { content: [{ type: 'text', text: `已登记${rec.quote?'局部':''}变更 [${rec.target}] 原话 ref=${rec.targetRef} 后续 ref=${rec.byRef}${rec.reason ? `（原因：${rec.reason}）` : ''}。` }] };
  }

  if (name === 'new_context')return submitRelay(convId,args,{getQuota,spawnWorker});

  throw new Error(`未知工具: ${name}`);
}

async function handleRequest(msg) {
  const { method, params = {} } = msg;
  if (method === 'initialize') {
    return {
      protocolVersion: params.protocolVersion || '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'exp-relay', version: '0.5.0' },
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

if(import.meta.main){
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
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
}
