#!/usr/bin/env node
// eval/fixtures/mock-mcp-server.mjs — 测试用 MCP stdio server（newline-delimited JSON-RPC 2.0）。
// 默认只输出 JSON-RPC 响应，不往 stdout 打日志；测试开关全部走环境变量/参数：
//   MOCK_MCP_PID_FILE     启动时把 pid 追加写入该文件（测试用来确认子进程已清理）
//   MOCK_MCP_CALL_LOG     每次 tools/call 追加一行 JSON（测试用来确认 confirm=false 时没有被调用）
//   MOCK_MCP_SLOW=1 / --slow  在 tools/list 里列出 slow 工具（tools/call slow 始终可用）
//   MOCK_MCP_EXTRA_TOOLS=1    额外列出一个名字含非法字符的工具 weird.tool/v1（测试名称清洗）
//   MOCK_MCP_PAGE_SIZE=N      让 tools/list 按 cursor 分页，每页 N 个
//   MOCK_MCP_NOISE=1          启动时往 stdout 写一行非 JSON 日志和一条通知（测试客户端忽略噪声）
import fs from 'node:fs';
import readline from 'node:readline';

const env = process.env;
const slowListed = env.MOCK_MCP_SLOW === '1' || process.argv.includes('--slow');
const extraListed = env.MOCK_MCP_EXTRA_TOOLS === '1';
const pageSizeRaw = Number(env.MOCK_MCP_PAGE_SIZE);
const pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 ? Math.floor(pageSizeRaw) : 0;
const noise = env.MOCK_MCP_NOISE === '1';

if (env.MOCK_MCP_PID_FILE) {
  try { fs.appendFileSync(env.MOCK_MCP_PID_FILE, `${process.pid}\n`); } catch { /* 忽略测试辅助文件错误 */ }
}

if (noise) {
  // 故意污染 stdout：客户端必须忽略非 JSON 行与无 id 的通知。
  process.stdout.write('mock-mcp-server: starting (non-JSON log line)\n');
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    method: 'notifications/message',
    params: { level: 'info', data: 'mock ready' },
  }) + '\n');
}
process.stdout.on('error', () => process.exit(0));

const ECHO_TOOL = {
  name: 'echo',
  description: '回显文本',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string', description: '要回显的文本' } },
    required: ['text'],
  },
  annotations: { readOnlyHint: true },
};
const SET_TOOL = {
  name: 'set_value',
  description: '设置键值对（写操作）',
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', description: '键名' },
      value: { description: '值（任意 JSON）' },
    },
    required: ['key', 'value'],
  },
  annotations: { readOnlyHint: false },
};
const SLOW_TOOL = {
  name: 'slow',
  description: '延迟指定毫秒后返回',
  inputSchema: {
    type: 'object',
    properties: { ms: { type: 'number', description: '延迟毫秒数' } },
    required: ['ms'],
  },
};
const EXTRA_TOOL = {
  name: 'weird.tool/v1',
  description: '名称含非法字符的测试工具',
  inputSchema: { type: 'object', properties: {} },
};

function listedTools() {
  const tools = [ECHO_TOOL, SET_TOOL];
  if (slowListed) tools.push(SLOW_TOOL);
  if (extraListed) tools.push(EXTRA_TOOL);
  return tools;
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}
function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}
function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function handleCall(id, params) {
  const name = params && typeof params === 'object' ? params.name : undefined;
  const rawArgs = params && typeof params === 'object' ? params.arguments : undefined;
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};

  if (env.MOCK_MCP_CALL_LOG) {
    try {
      fs.appendFileSync(env.MOCK_MCP_CALL_LOG, JSON.stringify({ name, arguments: args }) + '\n');
    } catch { /* 忽略测试辅助文件错误 */ }
  }

  if (name === 'echo') {
    const text = typeof args.text === 'string' ? args.text : String(args.text ?? '');
    return sendResult(id, { content: [{ type: 'text', text }] });
  }
  if (name === 'set_value') {
    const key = args.key === undefined ? '' : String(args.key);
    const value = args.value !== null && typeof args.value === 'object'
      ? JSON.stringify(args.value)
      : String(args.value ?? '');
    return sendResult(id, { content: [{ type: 'text', text: `set ${key}=${value}` }] });
  }
  if (name === 'slow') {
    // 不阻塞后续行：延迟结束后按原 id 写回响应。
    const raw = Number(args.ms);
    const ms = Number.isFinite(raw) && raw >= 0 ? raw : 0;
    setTimeout(() => sendResult(id, { content: [{ type: 'text', text: `slept ${ms}ms` }] }), ms);
    return;
  }
  if (name === 'weird.tool/v1') {
    return sendResult(id, { content: [{ type: 'text', text: 'weird tool called' }] });
  }
  sendResult(id, {
    content: [{ type: 'text', text: `未知工具：${String(name)}` }],
    isError: true,
  });
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
  const hasId = msg.id !== undefined && msg.id !== null;
  if (!hasId) {
    // notifications/initialized 等通知：忽略。
    return;
  }
  const method = msg.method;
  if (typeof method !== 'string') return;
  const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : {};

  if (method === 'initialize') {
    const protocolVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
    sendResult(msg.id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'mock-mcp-server', version: '1.0.0' },
    });
    return;
  }
  if (method === 'tools/list') {
    const all = listedTools();
    if (pageSize > 0) {
      const parsed = Number.parseInt(String(params.cursor ?? '0'), 10);
      const start = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      const page = all.slice(start, start + pageSize);
      const next = start + pageSize < all.length ? String(start + pageSize) : undefined;
      sendResult(msg.id, next ? { tools: page, nextCursor: next } : { tools: page });
    } else {
      sendResult(msg.id, { tools: all });
    }
    return;
  }
  if (method === 'tools/call') {
    handleCall(msg.id, params);
    return;
  }
  if (method === 'ping') {
    sendResult(msg.id, {});
    return;
  }
  sendError(msg.id, -32601, `Method not found: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch { return; }
  handleMessage(msg);
});
