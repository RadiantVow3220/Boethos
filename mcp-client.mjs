// mcp-client.mjs — Toolchain V1：MCP Client 总线（stdio + newline-delimited JSON-RPC 2.0）。
// boethos 按 mcp-servers.json 启动本机 MCP server（Serena / Blender / UE 等），完成
// initialize 握手、tools/list 分页发现、tools/call 代理，并把动态工具定义交给统一工具中心。
// 本模块不读任何 secret/凭据文件；server.env 只来自配置文件。
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from './boethos-config.mjs';

const DEFAULT_CONFIG = path.join(ROOT, 'mcp-servers.json');
const DEFAULT_TIMEOUT = 20000;
const MAX_ARG = 4000;
const MAX_TEXT = 6000;
const MAX_STDERR = 2000;
const MAX_PAGES = 5;
const NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
const PROTOCOL_VERSION = '2024-11-05';
const CLIENT_INFO = { name: 'boethos', version: '1.0.0' };
const KILL_WAIT_MS = 1500;

const errMsg = (e) => (e && typeof e === 'object' && typeof e.message === 'string' ? e.message : String(e));
const clip = (s, n) => (typeof s === 'string' && s.length > n ? s.slice(0, n) : s);

// 带分类的错误：connection/timeout 决定是否自动重启重试；rpc 是服务端明确返回的业务错误。
function taggedError(kind, message) {
  const e = new Error(message);
  e.mcpKind = kind;
  return e;
}
const connError = (m) => taggedError('connection', m);
const timeoutError = (m) => taggedError('timeout', m);
const rpcError = (m) => taggedError('rpc', m);
const abortError = (m) => taggedError('abort', m);

const fail = (message) => ({ ok: false, text: clip('失败：' + String(message ?? ''), MAX_TEXT) });

// ---------------------------------------------------------------------------
// 子进程兜底清理：即使调用方忘记 close()，进程退出时也只终止我们启动的子进程。
// ---------------------------------------------------------------------------
const liveChildren = new Set();
let exitHookInstalled = false;
function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const child of liveChildren) {
      try { child.stdin?.destroy(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    }
    liveChildren.clear();
  });
}

function waitForExit(child, timeoutMs = KILL_WAIT_MS) {
  if (!child) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', done);
      child.removeListener('close', done);
      resolve();
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      done();
    }, timeoutMs);
    child.once('exit', done);
    child.once('close', done);
    if (child.exitCode !== null || child.signalCode !== null) done();
  });
}

// ---------------------------------------------------------------------------
// 配置加载
// ---------------------------------------------------------------------------
function resolveConfigPath(configPath) {
  const chosen = typeof configPath === 'string' && configPath.trim()
    ? configPath
    : (process.env.BOETHOS_MCP_CONFIG || DEFAULT_CONFIG);
  return path.resolve(chosen);
}

function normalizeServer(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.enabled === false) return null;
  const name = typeof raw.name === 'string' ? raw.name : '';
  if (!NAME_RE.test(name)) return null;
  const command = typeof raw.command === 'string' ? raw.command.trim() : '';
  if (!command) return null;
  const args = Array.isArray(raw.args) ? raw.args.map((a) => String(a)) : [];
  const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? path.resolve(ROOT, raw.cwd) : ROOT;
  const env = {};
  if (raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) {
    for (const [k, v] of Object.entries(raw.env)) {
      if (v === undefined || v === null) continue;
      env[k] = String(v);
    }
  }
  const permission = raw.permission === 'write' ? 'write' : 'read';
  const packs = Array.isArray(raw.packs)
    ? [...new Set(raw.packs.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim()))]
    : [];
  let timeoutMs = Number(raw.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) timeoutMs = DEFAULT_TIMEOUT;
  timeoutMs = Math.floor(timeoutMs);
  return { name, command, args, cwd, env, enabled: true, permission, packs, timeoutMs };
}

/**
 * 读取 MCP 配置。文件不存在 → {servers: []}；非法 JSON / 结构错误会抛错。
 * @param {string} [configPath] 未提供时使用 BOETHOS_MCP_CONFIG 或 <boethos>/mcp-servers.json
 * @returns {Promise<{servers: object[]}>}
 */
export async function loadMcpConfig(configPath) {
  const file = resolveConfigPath(configPath);
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { servers: [] };
    throw new Error('无法读取 MCP 配置 ' + file + '：' + errMsg(e));
  }
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error('MCP 配置不是有效 JSON（' + file + '）：' + errMsg(e));
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.servers)) {
    throw new Error('MCP 配置格式错误：需要 {"servers":[...]}');
  }
  const servers = [];
  const seen = new Set();
  for (const raw of data.servers) {
    const server = normalizeServer(raw);
    if (!server || seen.has(server.name)) continue;
    seen.add(server.name);
    servers.push(server);
  }
  return { servers };
}

// ---------------------------------------------------------------------------
// 单个 MCP server 的连接（spawn + 握手 + 工具发现 + tools/call）
// ---------------------------------------------------------------------------
class McpConnection {
  constructor(server) {
    this.server = server;
    this.timeoutMs = Number.isFinite(server.timeoutMs) && server.timeoutMs > 0 ? server.timeoutMs : DEFAULT_TIMEOUT;
    this.child = null;
    this.ready = false;
    this.closed = false;
    this.nextId = 0;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
    this.tools = [];
    this.startPromise = null;
  }

  _stderrTail() {
    const tail = this.stderr.trim();
    return tail ? '；stderr: ' + tail : '';
  }

  _spawn() {
    const { command, args, cwd, env } = this.server;
    // 不使用 shell，参数逐项传给 CreateProcess/execve，避免 shell 拼接注入。
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...(env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    installExitHook();
    liveChildren.add(child);
    this.child = child;
    this.ready = false;
    this.buffer = '';
    this.stderr = '';

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      if (this.child !== child) return;
      this.buffer += chunk;
      this._drain();
    });
    child.stderr.on('data', (chunk) => {
      if (this.child !== child) return;
      // 只保留最后 2000 字符用于错误信息。
      this.stderr = (this.stderr + String(chunk)).slice(-MAX_STDERR);
    });
    child.stdin.on('error', (e) => {
      if (this.child !== child) return;
      this._abortChild(child, connError('MCP 输入流错误：' + errMsg(e) + this._stderrTail()));
    });
    child.on('error', (e) => {
      this._abortChild(child, connError('MCP 进程启动/运行失败：' + errMsg(e) + this._stderrTail()));
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      const message = `MCP 进程已退出（code=${code}${signal ? '，signal=' + signal : ''}）` + this._stderrTail();
      // 等一小段时间让 stdout 的残余数据先被读完；'close' 到达会更早处理。
      const timer = setTimeout(() => {
        if (this.child !== child) return;
        this._drain();
        this._abortChild(child, connError(message));
      }, 20);
      if (typeof timer.unref === 'function') timer.unref();
    });
    child.on('close', () => {
      if (this.child !== child) return;
      this._drain();
      const message = 'MCP 进程已关闭' + this._stderrTail();
      this._abortChild(child, connError(message));
    });
    return child;
  }

  _abortChild(child, error) {
    if (this.child !== child) return;
    this.child = null;
    this.ready = false;
    liveChildren.delete(child);
    this._rejectPending(error);
    try { child.stdin?.end(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
  }

  _killChild(reason = '关闭') {
    const child = this.child;
    this.ready = false;
    this.child = null;
    if (child) liveChildren.delete(child);
    const error = connError('MCP 连接已中断（' + reason + '）' + this._stderrTail());
    this._rejectPending(error);
    if (child) {
      try { child.stdin?.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    }
    return child;
  }

  _rejectPending(error) {
    if (!this.pending.size) return;
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      this._finishEntry(entry);
      entry.reject(error);
    }
  }

  _finishEntry(entry) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.detach) {
      try { entry.detach(); } catch { /* ignore */ }
      entry.detach = null;
    }
  }

  _drain() {
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      let line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this._onLine(line);
    }
  }

  _onLine(line) {
    const s = line.trim();
    if (!s) return;
    let msg;
    try { msg = JSON.parse(s); } catch { return; } // 忽略非 JSON 日志行
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    this._onMessage(msg);
  }

  _onMessage(msg) {
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && (msg.result !== undefined || msg.error !== undefined)) {
      const entry = this.pending.get(msg.id);
      if (!entry) return; // 超时/已取消请求的迟到响应
      this.pending.delete(msg.id);
      this._finishEntry(entry);
      if (msg.error) {
        const code = msg.error.code !== undefined ? '（code ' + msg.error.code + '）' : '';
        const message = typeof msg.error.message === 'string' ? msg.error.message : JSON.stringify(msg.error);
        entry.reject(rpcError('MCP 错误：' + message + code));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === 'string') {
      if (hasId) {
        // 服务端发起的请求（如 sampling/roots）：本客户端不实现，返回 method not found。
        try {
          this._writeRaw({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: 'Method not found: ' + msg.method },
          });
        } catch { /* 连接已断开则忽略 */ }
      }
      // 无 id 的通知（notifications/message 等）直接忽略。
      return;
    }
    if (hasId && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      this._finishEntry(entry);
      entry.reject(rpcError('MCP 响应格式错误：缺少 result/error'));
    }
  }

  _writeRaw(obj) {
    const child = this.child;
    if (!child || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
      throw connError('MCP 进程不可用' + this._stderrTail());
    }
    try {
      child.stdin.write(JSON.stringify(obj) + '\n');
    } catch (e) {
      throw connError('MCP 写入失败：' + errMsg(e) + this._stderrTail());
    }
  }

  _notify(method, params) {
    const msg = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    this._writeRaw(msg);
  }

  _request(method, params, options = {}) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(abortError('MCP 客户端已关闭'));
      if (!this.child) return reject(connError('MCP 进程未启动'));
      if (options.signal && options.signal.aborted) return reject(abortError('请求已取消'));
      const id = ++this.nextId;
      const timeoutMs = this.timeoutMs;
      const entry = { id, method, resolve, reject, timer: null, detach: null };

      entry.timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this._finishEntry(entry);
        // 超时即清理：杀掉该 server 的子进程，下一次请求会重新拉起并握手。
        this._killChild('请求超时');
        reject(timeoutError(`MCP 请求超时（${timeoutMs}ms）：${method}`));
      }, timeoutMs);

      if (options.signal) {
        const signal = options.signal;
        const onAbort = () => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          this._finishEntry(entry);
          this._killChild('请求已取消');
          reject(abortError('请求已取消'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.detach = () => { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } };
      }

      this.pending.set(id, entry);
      const msg = { jsonrpc: '2.0', id, method };
      if (params !== undefined) msg.params = params;
      try {
        this._writeRaw(msg);
      } catch (e) {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          this._finishEntry(entry);
          reject(e);
        }
      }
    });
  }

  async _listTools() {
    const tools = [];
    const seenNames = new Set();
    const seenCursors = new Set();
    let cursor;
    let pages = 0;
    while (pages < MAX_PAGES) {
      const params = cursor ? { cursor } : {};
      const res = await this._request('tools/list', params);
      pages++;
      const pageTools = Array.isArray(res) ? res : (res && Array.isArray(res.tools) ? res.tools : []);
      for (const tool of pageTools) {
        if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name.trim()) continue;
        if (seenNames.has(tool.name)) continue; // 同名工具去重（先出现者保留）
        seenNames.add(tool.name);
        tools.push(tool);
      }
      const nextCursor = res && typeof res.nextCursor === 'string' && res.nextCursor ? res.nextCursor : undefined;
      if (!nextCursor) break;
      if (seenCursors.has(nextCursor)) break; // 防御游标死循环
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return tools;
  }

  async _startSession() {
    if (this.closed) throw abortError('MCP 客户端已关闭');
    this._killChild('重新启动');
    this.tools = [];
    const child = this._spawn();
    try {
      await this._request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      });
      if (this.closed) throw abortError('MCP 客户端已关闭');
      this._notify('notifications/initialized');
      this.ready = true;
      this.tools = await this._listTools();
      return this;
    } catch (e) {
      if (this.child === child) this._killChild('握手失败');
      throw e;
    }
  }

  ensureSession() {
    if (this.closed) return Promise.reject(abortError('MCP 客户端已关闭'));
    if (this.child && this.ready && this.child.exitCode === null && this.child.signalCode === null) {
      return Promise.resolve(this);
    }
    if (this.startPromise) return this.startPromise;
    const p = this._startSession();
    this.startPromise = p;
    const clear = () => { if (this.startPromise === p) this.startPromise = null; };
    p.then(clear, clear);
    return p;
  }

  async discover() {
    try {
      await this.ensureSession();
      return this.tools;
    } catch (e) {
      if (e && e.mcpKind === 'connection' && !this.closed) {
        this._killChild('重启发现');
        await this.ensureSession();
        return this.tools;
      }
      throw e;
    }
  }

  async callTool(toolName, args, options = {}) {
    if (this.closed) throw abortError('MCP 客户端已关闭');
    const run = async () => {
      await this.ensureSession();
      if (this.closed) throw abortError('MCP 客户端已关闭');
      return this._request('tools/call', { name: toolName, arguments: args }, options);
    };
    try {
      return await run();
    } catch (e) {
      // 子进程退出/输入流错误：自动重启 + 重新握手，只重试一次。
      if (e && e.mcpKind === 'connection' && !this.closed) {
        this._killChild('重启重试');
        return await run();
      }
      throw e;
    }
  }

  async close() {
    if (this.closed) {
      const child = this.child;
      if (child) await waitForExit(child);
      return;
    }
    this.closed = true;
    this.ready = false;
    this.startPromise = null;
    this._rejectPending(abortError('MCP 客户端已关闭'));
    const child = this.child;
    this.child = null;
    if (!child) return;
    liveChildren.delete(child);
    try { child.stdin?.end(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    await waitForExit(child);
  }

  killSync() {
    this.closed = true;
    this.ready = false;
    const child = this.child;
    this.child = null;
    if (!child) return;
    liveChildren.delete(child);
    try { child.stdin?.destroy(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// defs 构建
// ---------------------------------------------------------------------------
function buildDefs(connections) {
  const defs = [];
  const owner = new Map();
  for (const conn of connections) {
    const server = conn.server;
    for (const tool of conn.tools || []) {
      const rawTool = typeof tool.name === 'string' ? tool.name.trim() : '';
      if (!rawTool) continue;
      const safeTool = rawTool.replace(/[^A-Za-z0-9_]/g, '_');
      let name = `mcp__${server.name}__${safeTool}`;
      // 清洗后撞名时追加后缀，保证定义名唯一；真正的同名工具在发现阶段已去重。
      let suffix = 2;
      while (owner.has(name)) name = `mcp__${server.name}__${safeTool}_${suffix++}`;
      const perm = server.permission === 'write' ? 'write' : 'read';
      const schema = tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object' };
      let arg;
      try { arg = JSON.stringify(schema); } catch { arg = undefined; }
      if (typeof arg !== 'string' || !arg) arg = '{"type":"object"}';
      if (arg.length > MAX_ARG) arg = arg.slice(0, MAX_ARG);
      const desc = '[MCP ' + server.name + '] ' + (typeof tool.description === 'string' ? tool.description : '');
      const packs = ['mcp', ...(Array.isArray(server.packs) ? server.packs : [])]
        .filter((p, i, arr) => typeof p === 'string' && p && arr.indexOf(p) === i);
      const def = {
        name,
        desc,
        arg,
        perm,
        risky: perm === 'write',
        pack: 'mcp',
        packs,
        server: server.name,
        tool: rawTool,
      };
      defs.push(def);
      owner.set(name, { def, conn });
    }
  }
  return { defs, owner };
}

function resultText(result) {
  if (result === undefined || result === null) return '';
  if (typeof result === 'string') return result;
  if (typeof result !== 'object') return String(result);
  const parts = [];
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      } else if (item.type === 'resource' && item.resource && typeof item.resource === 'object') {
        if (typeof item.resource.text === 'string') parts.push(item.resource.text);
        else if (typeof item.resource.uri === 'string') parts.push('[resource] ' + item.resource.uri);
      } else if (item.type) {
        try { parts.push('[' + item.type + '] ' + JSON.stringify(item)); } catch { parts.push('[' + item.type + ']'); }
      }
    }
  }
  if (parts.length) return parts.join('\n');
  if (result.structuredContent !== undefined) {
    try { return JSON.stringify(result.structuredContent); } catch { /* fallthrough */ }
  }
  try { return JSON.stringify(result); } catch { return ''; }
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------
/**
 * 创建 MCP 管理器（非单例，由调用方决定生命周期）。
 * @param {{configPath?: string}} [options]
 * @returns {Promise<{servers: object[], defs: object[], execute: Function, close: Function, refresh: Function}>}
 */
export async function createMcpManager({ configPath } = {}) {
  const resolvedPath = resolveConfigPath(configPath);
  const state = {
    closed: false,
    connections: [],
    owner: new Map(),
    defs: [],
    servers: [],
  };
  let refreshChain = Promise.resolve();
  let closePromise = null;

  async function doRefresh() {
    if (state.closed) throw new Error('MCP 客户端已关闭');
    const config = await loadMcpConfig(resolvedPath);
    if (state.closed) throw new Error('MCP 客户端已关闭');

    const old = state.connections;
    state.connections = [];
    state.owner = new Map();
    state.defs.length = 0;
    await Promise.allSettled(old.map((c) => c.close()));
    if (state.closed) throw new Error('MCP 客户端已关闭');

    const connections = config.servers.map((s) => new McpConnection(s));
    state.connections = connections;
    const results = await Promise.allSettled(connections.map((c) => c.discover()));
    if (state.closed) {
      await Promise.allSettled(connections.map((c) => c.close()));
      throw new Error('MCP 客户端已关闭');
    }

    const { defs, owner } = buildDefs(connections);
    state.defs.length = 0;
    state.defs.push(...defs);
    state.owner = owner;
    state.servers.length = 0;
    connections.forEach((conn, i) => {
      const r = results[i];
      const ok = r.status === 'fulfilled';
      state.servers.push({
        name: conn.server.name,
        permission: conn.server.permission,
        packs: conn.server.packs.slice(),
        timeoutMs: conn.timeoutMs,
        ok,
        ...(ok ? {} : { error: '失败：' + errMsg(r.reason) }),
        tools: (conn.tools || []).map((t) => t.name),
      });
    });
  }

  function refresh() {
    const run = refreshChain.then(() => doRefresh());
    refreshChain = run.then(() => {}, () => {});
    return run;
  }

  async function execute(name, rawArg, ctx = {}) {
    try {
      if (state.closed) return fail('MCP 客户端已关闭');
      const toolName = String(name ?? '');
      const entry = state.owner.get(toolName);
      if (!entry) return fail('未知工具 ' + toolName);
      const { def, conn } = entry;
      const context = ctx && typeof ctx === 'object' ? ctx : {};

      let args;
      if (rawArg === undefined || rawArg === null) {
        args = {};
      } else if (typeof rawArg === 'string') {
        const s = rawArg.trim();
        if (!s) args = {};
        else {
          try { args = JSON.parse(s); }
          catch (e) { return fail('参数不是有效 JSON：' + errMsg(e)); }
        }
      } else if (typeof rawArg === 'object') {
        args = rawArg;
      } else {
        return fail('参数必须是 JSON 对象');
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return fail('参数必须是 JSON 对象');
      }

      const signal = context.signal;
      if (signal && signal.aborted) return fail('已取消');

      if (def.perm === 'write') {
        // 写权限工具必须先经统一确认门；没有 confirm 函数视为无法确认（拒绝）。
        if (typeof context.confirm !== 'function') return fail('用户拒绝执行或后台无法确认');
        let preview;
        try { preview = JSON.stringify(args).slice(0, 300); } catch { preview = '{}'; }
        let allowed;
        try {
          allowed = await context.confirm(toolName, preview, 'MCP 工具 ' + toolName);
        } catch (e) {
          return fail('确认失败：' + errMsg(e));
        }
        if (!allowed) return fail('用户拒绝执行或后台无法确认');
        if (signal && signal.aborted) return fail('已取消');
      }

      let result;
      try {
        result = await conn.callTool(def.tool, args, { signal });
      } catch (e) {
        return fail(errMsg(e));
      }
      const isError = !!(result && typeof result === 'object' && result.isError === true);
      return { ok: !isError, text: clip(resultText(result), MAX_TEXT) };
    } catch (e) {
      return fail(errMsg(e));
    }
  }

  async function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      state.closed = true;
      const conns = [...state.connections];
      state.connections = [];
      state.owner = new Map();
      await Promise.allSettled(conns.map((c) => c.close()));
    })();
    return closePromise;
  }

  const manager = {
    get servers() { return state.servers; },
    get defs() { return state.defs; },
    execute,
    close,
    refresh,
  };

  await refresh();
  return manager;
}
