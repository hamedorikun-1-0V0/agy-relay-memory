// Spec-compliant Model Context Protocol (MCP) JSON-RPC 2.0 stdio transport.
// Guarantees sequential in-order request handling, clean stdin EOF draining,
// JSON-RPC -32700 / -32600 / -32601 / -32602 protocol error codes, and tool isError separation.
import readline from 'node:readline';

export function protocolError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function createMcpStdioServer({
  name,
  version,
  tools,
  handleToolCall,
  defaultProtocolVersion = '2025-03-26',
}) {
  const knownTools = new Set(tools.map((t) => t.name));

  async function handleRequest(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      throw protocolError(-32600, 'Invalid Request: expected JSON-RPC 2.0 object');
    }
    const { jsonrpc, method, params } = msg;
    if (jsonrpc !== undefined && jsonrpc !== '2.0') {
      throw protocolError(-32600, 'Invalid Request: jsonrpc must be "2.0"');
    }
    if (typeof method !== 'string' || !method.trim()) {
      throw protocolError(-32600, 'Invalid Request: method must be a non-empty string');
    }
    if (params !== undefined && params !== null && (typeof params !== 'object' || Array.isArray(params))) {
      throw protocolError(-32602, 'Invalid params: params must be an object');
    }
    const safeParams = params || {};

    if (method === 'initialize') {
      return {
        protocolVersion:
          typeof safeParams.protocolVersion === 'string' && safeParams.protocolVersion.trim()
            ? safeParams.protocolVersion
            : defaultProtocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name, version },
      };
    }
    if (method === 'ping') return {};
    if (method === 'tools/list') return { tools };
    if (method === 'tools/call') {
      const toolName = safeParams.name;
      if (typeof toolName !== 'string' || !knownTools.has(toolName)) {
        throw protocolError(-32602, `Unknown tool: ${String(toolName ?? '')}`);
      }
      const toolArgs = safeParams.arguments ?? {};
      if (typeof toolArgs !== 'object' || toolArgs === null || Array.isArray(toolArgs)) {
        throw protocolError(-32602, `Invalid arguments for tool "${toolName}": expected object`);
      }
      try {
        return await handleToolCall(toolName, toolArgs);
      } catch (err) {
        if (typeof err?.code === 'number' && err.code <= -32000 && err.code >= -32768) {
          throw err;
        }
        return {
          isError: true,
          content: [{ type: 'text', text: err?.message || String(err) }],
        };
      }
    }
    throw protocolError(-32601, `Method not found: ${method}`);
  }

  function startStdioServer({ input = process.stdin, output = process.stdout } = {}) {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    let queue = Promise.resolve();

    const writePayload = (payload) => {
      output.write(JSON.stringify(payload) + '\n');
    };

    const processLine = async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        writePayload({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
        return;
      }

      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        writePayload({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }

      const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
      if (!hasId) {
        // JSON-RPC 2.0 Notification (e.g. notifications/initialized, notifications/cancelled): no response allowed.
        return;
      }

      try {
        const result = await handleRequest(msg);
        writePayload({ jsonrpc: '2.0', id: msg.id, result });
      } catch (err) {
        writePayload({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: typeof err?.code === 'number' ? err.code : -32603,
            message: err?.message || 'Internal error',
          },
        });
      }
    };

    rl.on('line', (line) => {
      queue = queue.then(() => processLine(line)).catch(() => {});
    });

    const closed = new Promise((resolve) => {
      rl.once('close', () => {
        queue.finally(resolve);
      });
    });

    return { rl, closed };
  }

  return { handleRequest, startStdioServer };
}
