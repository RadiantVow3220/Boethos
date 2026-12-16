// 界面生命周期测试：通过 boethos-open.ps1 启动的服务（BOETHOS_LIFECYCLE=1）在最后一个界面断开后
// 等待宽限期自动停止自己与记录的附属进程；刷新/重连应取消关机；手动启动（未启用生命周期）保持常驻。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 8000, stepMs = 100) {
  const end = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await sleep(stepMs);
  }
  throw lastErr || new Error('waitFor timeout');
}

function stateFile() {
  return path.join(os.tmpdir(), `boethos-lifecycle-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
}

async function startServer({ port, env = {} }) {
  const proc = spawn(process.execPath, ['boethos-server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, BOETHOS_PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let logs = '';
  proc.stdout.on('data', (d) => { logs += d; });
  proc.stderr.on('data', (d) => { logs += d; });
  const exited = new Promise((resolve) => proc.once('exit', (code, signal) => resolve({ code, signal })));
  await waitFor(async () => {
    if (proc.exitCode !== null) throw new Error('server exited early: ' + logs.slice(-500));
    const r = await fetch(`http://127.0.0.1:${port}/api/health`);
    return r.ok;
  }, 10000);
  return { proc, exited, logs: () => logs };
}

function killTree(proc) {
  if (proc && proc.exitCode === null) {
    try { proc.kill(); } catch { }
  }
}

function connectSse(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/ui/lifetime', headers: { accept: 'text/event-stream' } }, (res) => {
      res.once('data', () => resolve({ req, res }));
      res.on('error', () => { });
    });
    req.on('error', reject);
    req.setTimeout(4000, () => req.destroy(new Error('SSE connect timeout')));
  });
}

async function uiStatus(port) {
  const r = await fetch(`http://127.0.0.1:${port}/api/ui/status`);
  if (!r.ok) throw new Error('ui status ' + r.status);
  return r.json();
}

test('lifecycle: closing the last UI connection stops the server and owned processes after grace', { timeout: 20000 }, async () => {
  const port = 19000 + Math.floor(Math.random() * 500);
  const state = stateFile();
  // 模拟 boethos-open.ps1 记录的附属服务（用它代替真实 llama-server / Ollama）
  const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  await sleep(200);
  fs.writeFileSync(state, JSON.stringify({ owned: [{ pid: dummy.pid, name: 'node' }] }));
  let server;
  let sse;
  try {
    server = await startServer({ port, env: { BOETHOS_LIFECYCLE: '1', BOETHOS_LIFECYCLE_STATE: state, BOETHOS_LIFECYCLE_GRACE_MS: '700' } });
    sse = await connectSse(port);
    await waitFor(async () => (await uiStatus(port)).active === 1, 3000);
    const st = await uiStatus(port);
    assert.equal(st.lifecycle, true);
    assert.equal(st.everConnected, true);

    sse.req.destroy();
    await waitFor(async () => (await uiStatus(port)).active === 0, 3000);

    // 宽限期后：服务端退出、记录的子进程被停止、状态文件被清理
    const result = await Promise.race([server.exited, sleep(8000).then(() => ({ timeout: true }))]);
    assert.notEqual(result.timeout, true, 'lifecycle server should exit after last UI disconnects');
    assert.equal(result.code, 0);
    await waitFor(() => dummy.exitCode !== null || dummy.signalCode !== null, 5000);
    assert.equal(fs.existsSync(state), false, 'state file should be removed');
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`).then(() => true, () => false)), false);
  } finally {
    killTree(dummy);
    if (sse) { try { sse.req.destroy(); } catch { } }
    if (server) killTree(server.proc);
    try { fs.unlinkSync(state); } catch { }
  }
});

test('lifecycle: a reconnect within grace (page reload) cancels shutdown', { timeout: 20000 }, async () => {
  const port = 19500 + Math.floor(Math.random() * 400);
  const state = path.join(os.tmpdir(), `boethos-lifecycle-none-${process.pid}-${Date.now()}.json`);
  let server;
  let sse1;
  let sse2;
  try {
    server = await startServer({ port, env: { BOETHOS_LIFECYCLE: '1', BOETHOS_LIFECYCLE_STATE: state, BOETHOS_LIFECYCLE_GRACE_MS: '1200' } });
    sse1 = await connectSse(port);
    await waitFor(async () => (await uiStatus(port)).active === 1, 3000);
    sse1.req.destroy();
    await waitFor(async () => (await uiStatus(port)).active === 0, 3000);
    // 重新连接（等价于刷新页面/打开新窗口）
    sse2 = await connectSse(port);
    await waitFor(async () => (await uiStatus(port)).active === 1, 3000);
    await sleep(1800); // 超过 grace，但重连应已取消关机
    assert.equal(server.proc.exitCode, null, 'server must stay alive when a UI reconnects within grace: ' + server.logs().slice(-400));
    assert.equal((await uiStatus(port)).active, 1);
    // 再次断开，宽限期后正常退出
    sse2.req.destroy();
    const result = await Promise.race([server.exited, sleep(8000).then(() => ({ timeout: true }))]);
    assert.notEqual(result.timeout, true, 'server should exit after the final disconnect');
    assert.equal(result.code, 0);
  } finally {
    if (sse1) { try { sse1.req.destroy(); } catch { } }
    if (sse2) { try { sse2.req.destroy(); } catch { } }
    if (server) killTree(server.proc);
    try { fs.unlinkSync(state); } catch { }
  }
});

test('manual server (lifecycle disabled) stays alive after UI closes', { timeout: 20000 }, async () => {
  const port = 19950 + Math.floor(Math.random() * 40);
  let server;
  let sse;
  try {
    server = await startServer({ port, env: { BOETHOS_LIFECYCLE: '', BOETHOS_LIFECYCLE_GRACE_MS: '500' } });
    sse = await connectSse(port);
    await waitFor(async () => (await uiStatus(port)).active === 1, 3000);
    assert.equal((await uiStatus(port)).lifecycle, false);
    sse.req.destroy();
    await waitFor(async () => (await uiStatus(port)).active === 0, 3000);
    await sleep(1200);
    assert.equal(server.proc.exitCode, null, 'manually started server must remain running');
    assert.equal((await uiStatus(port)).lifecycle, false);
  } finally {
    if (sse) { try { sse.req.destroy(); } catch { } }
    if (server) killTree(server.proc);
  }
});
