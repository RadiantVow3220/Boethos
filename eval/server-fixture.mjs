// 启动独立服务副本。测试不能打开用户的 SQLite、恢复真实任务或读取桌面信息。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));

export async function waitUntil(check, timeout = 8000) {
  const end = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(40);
  } while (Date.now() < end);
  throw new Error('等待测试条件超时');
}

export async function startServer(t, { port, env = {}, respond } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'boethos-server-test-')));
  const a = path.join(dir, 'A'), b = path.join(dir, 'B');
  let proc, exited;
  const requests = [];
  const mock = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    requests.push(body);
    if (respond && await respond(body, res, req.url)) return;
    if (req.url === '/health') return res.end(JSON.stringify({ service:'basalt', loaded:true }));
    if (body.stream) return res.end('data: {"choices":[{"delta":{"content":"完成"}}]}\n\ndata: [DONE]\n\n');
    res.end(JSON.stringify({ choices:[{message:{content:'完成'}, finish_reason:'stop'}] }));
  });
  t.after(async () => {
    if (proc && proc.exitCode === null && !proc.signalCode) proc.kill();
    if (exited) await exited;
    mock.closeAllConnections();
    mock.close();
    fs.rmSync(dir, {recursive:true, force:true, maxRetries:5, retryDelay:100});
  });
  for (const d of [a,b]) fs.mkdirSync(d);
  for (const f of fs.readdirSync(root).filter(f => f.endsWith('.mjs') && f !== 'machine-info.mjs')) {
    fs.copyFileSync(path.join(root, f), path.join(dir, f));
  }
  fs.mkdirSync(path.join(dir,'tools'));
  fs.copyFileSync(path.join(root,'tools','boethos_attachments.py'),path.join(dir,'tools','boethos_attachments.py'));
  fs.writeFileSync(path.join(dir,'machine-info.mjs'), 'export async function getMachineInfo() { return null; }');
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const api = `http://127.0.0.1:${mock.address().port}`;
  if (!port) {
    const probe = http.createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
  }
  const base = `http://127.0.0.1:${port}`;
  const endpoint = api + '/v1/chat/completions';
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('BOETHOS_')));
  proc = spawn(process.execPath, [path.join(dir, 'boethos-server.mjs')], {
    cwd:dir, windowsHide:true, stdio:['ignore','pipe','pipe'],
    env:{ ...cleanEnv, BOETHOS_PORT:String(port), BOETHOS_WORKSPACE:a, BOETHOS_UPSTREAM:endpoint,
      BOETHOS_TUNED_UPSTREAM:endpoint, BOETHOS_HANDS_URL:endpoint, BOETHOS_VL_URL:endpoint,
      BOETHOS_QWEN4_BACKEND:'basalt', BOETHOS_BASALT_URL:api, BOETHOS_LIFECYCLE_STATE:path.join(dir,'state.json'), ...env },
  });
  let logs = '';
  proc.stdout.on('data', d => {logs += d;});
  proc.stderr.on('data', d => {logs += d;});
  exited = once(proc, 'exit').then(([code,signal]) => ({code, signal}));
  const post = (url, body = {}) => fetch(base + url, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body)});
  const get = async url => (await fetch(base + url)).json();
  await waitUntil(async () => {
    if (proc.exitCode !== null) throw new Error(logs);
    return logs.includes(base) && (await get('/api/health')).workspace === a;
  });
  return { base, dir, proc, exited, logs:()=>logs, get, post, requests, a, b };
}
