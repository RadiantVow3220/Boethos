import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 全部走本机 127.0.0.1 随机端口 mock，绝不依赖真实的 0.8B hands 服务。
const root = fileURLToPath(new URL('../', import.meta.url));
const hands = await import(pathToFileURL(path.join(root, 'hands.mjs')).href);

const NORMAL_DELAY_MS = 110; // 落在要求的 100–150ms 内
const SLOW_DELAY_MS = 500;   // 超时测试用

const mock = { active: 0, peak: 0, requests: [], healthPaths: [] };
const savedEnv = process.env.BOETHOS_HANDS_URL;
let server;
let port;

function resetMock() {
  // active 由请求的 finish/close 事件自然归零；这里只重置测量值，避免与在途请求竞争。
  mock.peak = 0;
  mock.requests = [];
}

function delayOrClose(res, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    res.once('close', () => { clearTimeout(timer); resolve(); });
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

async function handle(req, res) {
  res.on('error', () => {});
  const url = new URL(req.url, 'http://127.0.0.1');

  if (req.method === 'GET' && url.pathname === '/health') {
    mock.healthPaths.push(url.pathname);
    sendJson(res, 200, { status: 'ok' });
    return;
  }
  if (req.method !== 'POST' || url.pathname !== '/v1/chat/completions') {
    sendJson(res, 404, { error: 'not found' });
    return;
  }

  mock.active++;
  mock.peak = Math.max(mock.peak, mock.active);
  let released = false;
  const release = () => { if (!released) { released = true; mock.active--; } };
  res.once('finish', release);
  res.once('close', release);

  try {
    const raw = await readBody(req);
    let body;
    try { body = JSON.parse(raw); } catch { sendJson(res, 400, { error: 'bad json' }); return; }
    mock.requests.push(body);

    const messages = Array.isArray(body.messages) ? body.messages : [];
    const lastUser = [...messages].reverse().find((m) => m?.role === 'user');
    const prompt = typeof lastUser?.content === 'string' ? lastUser.content : '';
    const delay = prompt.includes('[slow]') ? SLOW_DELAY_MS : NORMAL_DELAY_MS;
    await delayOrClose(res, delay);
    if (res.destroyed || res.writableEnded) return;

    if (prompt.includes('[500]')) {
      sendJson(res, 500, { error: { message: 'mock 500' } });
      return;
    }
    if (prompt.includes('[empty]')) {
      sendJson(res, 200, { choices: [{ message: { role: 'assistant', content: '   \n' }, finish_reason: 'stop' }] });
      return;
    }
    if (prompt.includes('[length]')) {
      sendJson(res, 200, { choices: [{ message: { role: 'assistant', content: '被截断的半截' }, finish_reason: 'length' }] });
      return;
    }
    // 首尾带空白，验证 askHands 会 trim。
    sendJson(res, 200, { choices: [{ message: { role: 'assistant', content: `  ECHO:${prompt}  ` }, finish_reason: 'stop' }] });
  } catch {
    if (!res.headersSent && !res.destroyed && !res.writableEnded) {
      try { sendJson(res, 500, { error: { message: 'mock error' } }); } catch {}
    }
  } finally {
    release();
  }
}

function closeServer() {
  return new Promise((resolve) => {
    if (!server || !server.listening) return resolve();
    const closing = server;
    server = null;
    closing.once('close', () => resolve());
    closing.close(() => {});
    closing.closeAllConnections?.();
  });
}

before(async () => {
  server = http.createServer((req, res) => {
    handle(req, res).catch(() => { try { res.destroy(); } catch {} });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  port = server.address().port;
  process.env.BOETHOS_HANDS_URL = `http://127.0.0.1:${port}/v1/chat/completions`;
});

after(async () => {
  await closeServer();
  if (savedEnv === undefined) delete process.env.BOETHOS_HANDS_URL;
  else process.env.BOETHOS_HANDS_URL = savedEnv;
});

test('handsEndpoint 每次调用读取 BOETHOS_HANDS_URL，空值时回落到配置 HANDS_URL', async () => {
  const current = process.env.BOETHOS_HANDS_URL;
  const { HANDS_URL } = await import(pathToFileURL(path.join(root, 'boethos-config.mjs')).href);
  try {
    assert.equal(hands.handsEndpoint(), current);
    process.env.BOETHOS_HANDS_URL = 'http://127.0.0.1:1/v1/chat/completions';
    assert.equal(hands.handsEndpoint(), 'http://127.0.0.1:1/v1/chat/completions');
    process.env.BOETHOS_HANDS_URL = 'http://127.0.0.1:2/v1/chat/completions';
    assert.equal(hands.handsEndpoint(), 'http://127.0.0.1:2/v1/chat/completions');
    delete process.env.BOETHOS_HANDS_URL;
    assert.equal(hands.handsEndpoint(), HANDS_URL);
  } finally {
    process.env.BOETHOS_HANDS_URL = current;
  }
});

test('runHands：3 个任务峰值并发 === 3，兼容两种格式并保持输入顺序', async () => {
  resetMock();
  const tasks = [
    { system: '只回显', prompt: '任务甲' },
    { messages: [{ role: 'system', content: '规则乙' }, { role: 'user', content: '任务乙' }] },
    { messages: [{ role: 'user', content: '任务丙' }], maxTokens: 64, temperature: 0.3 },
  ];
  const results = await hands.runHands(tasks, { timeoutMs: 5000 });

  assert.equal(results.length, 3);
  assert.deepEqual(results.map((r) => r.ok), [true, true, true]);
  assert.deepEqual(results.map((r) => r.text), ['ECHO:任务甲', 'ECHO:任务乙', 'ECHO:任务丙']);
  assert.ok(results.every((r) => Number.isFinite(r.ms) && r.ms >= 0));
  assert.equal(mock.peak, 3, `峰值并发应为 3，实际 ${mock.peak}`);
  assert.equal(mock.requests.length, 3);

  for (const body of mock.requests) {
    assert.equal(body.model, 'boethos-hands');
    assert.equal(body.stream, false);
    assert.equal(body.chat_template_kwargs?.enable_thinking, false);
    assert.ok(Array.isArray(body.messages) && body.messages.length > 0);
  }
  const byPrompt = (p) => mock.requests.find((body) => body.messages.some((m) => m.content === p));
  const first = byPrompt('任务甲');
  assert.deepEqual(first.messages, [
    { role: 'system', content: '只回显' },
    { role: 'user', content: '任务甲' },
  ]);
  assert.equal(first.max_tokens, 240);
  assert.equal(first.temperature, 0.1);
  const third = byPrompt('任务丙');
  assert.deepEqual(third.messages, [{ role: 'user', content: '任务丙' }]);
  assert.equal(third.max_tokens, 64);
  assert.equal(third.temperature, 0.3);
});

test('runHands：5 个任务 width=3 峰值 ≤ 3 且保持顺序；width 超过 3 被钳制', async () => {
  resetMock();
  const tasks = Array.from({ length: 5 }, (_, i) => ({ prompt: `批-${i + 1}` }));
  const results = await hands.runHands(tasks, { width: 3, timeoutMs: 5000 });

  assert.equal(results.length, 5);
  assert.deepEqual(results.map((r) => r.ok), [true, true, true, true, true]);
  assert.deepEqual(results.map((r) => r.text), tasks.map((t) => `ECHO:${t.prompt}`));
  assert.equal(mock.requests.length, 5);
  assert.ok(mock.peak <= 3, `峰值并发应 ≤ 3，实际 ${mock.peak}`);

  resetMock();
  const capped = await hands.runHands(
    Array.from({ length: 4 }, (_, i) => ({ prompt: `超额-${i + 1}` })),
    { width: 10, timeoutMs: 5000 },
  );
  assert.equal(capped.length, 4);
  assert.ok(capped.every((r) => r.ok));
  assert.ok(mock.peak <= 3, `width=10 时峰值并发应 ≤ 3，实际 ${mock.peak}`);
});

test('runHands：HTTP 500 / 空内容 / finish_reason=length 只让该项失败；全失败也不 throw', async () => {
  resetMock();
  const tasks = [
    { prompt: '正常-A' },
    { prompt: '[500] 错误项' },
    { prompt: '[empty] 空内容' },
    { prompt: '[length] 截断' },
    { messages: [{ role: 'user', content: '正常-B' }] },
  ];
  const results = await hands.runHands(tasks, { width: 3, timeoutMs: 5000 });

  assert.equal(results.length, 5);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].text, 'ECHO:正常-A');
  assert.equal(results[4].ok, true);
  assert.equal(results[4].text, 'ECHO:正常-B');
  for (const i of [1, 2, 3]) {
    assert.equal(results[i].ok, false, `items[${i}] 应失败`);
    assert.equal(typeof results[i].error, 'string');
    assert.ok(results[i].error.length > 0);
    assert.equal(results[i].text, undefined);
    assert.ok(Number.isFinite(results[i].ms));
  }
  assert.match(results[1].error, /500/);
  assert.match(results[2].error, /空|empty/i);
  assert.match(results[3].error, /截断|length/i);

  resetMock();
  const failed = await hands.runHands([
    { prompt: '[500] 全败-1' },
    { prompt: '[empty] 全败-2' },
    { prompt: '[length] 全败-3' },
  ], { timeoutMs: 5000 });
  assert.equal(failed.length, 3);
  assert.deepEqual(failed.map((r) => r.ok), [false, false, false]);
  assert.ok(failed.every((r) => typeof r.error === 'string' && r.error.length > 0 && Number.isFinite(r.ms)));
});

test('askHands：超时返回 ok:false 且不悬挂；调用方 signal 取消返回 ok:false 而不 throw', async () => {
  resetMock();
  const started = Date.now();
  const timedOut = await hands.askHands([{ role: 'user', content: '[slow] 超时测试' }], { timeoutMs: 50 });
  const elapsed = Date.now() - started;
  assert.equal(timedOut.ok, false);
  assert.match(String(timedOut.error), /超时|timeout/i);
  assert.ok(elapsed < 450, `应在 ~50ms 超时后返回，实际耗时 ${elapsed}ms`);

  const controller = new AbortController();
  const pending = hands.askHands([{ role: 'user', content: '[slow] 取消测试' }], { timeoutMs: 5000, signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  const cancelled = await pending;
  assert.equal(cancelled.ok, false);
  assert.match(String(cancelled.error), /取消|abort/i);

  const already = new AbortController();
  already.abort();
  const immediate = await hands.askHands([{ role: 'user', content: '已取消' }], { timeoutMs: 5000, signal: already.signal });
  assert.equal(immediate.ok, false);
  assert.match(String(immediate.error), /取消|cancel|abort/i);
});

test('handsHealth：/health 正常返回 ok:true；服务关闭后返回 ok:false 且不 throw', async () => {
  mock.healthPaths = [];
  const normal = await hands.handsHealth({ timeoutMs: 2000 });
  assert.equal(normal.ok, true);
  assert.equal(normal.error, undefined);
  assert.deepEqual(mock.healthPaths, ['/health']);

  await closeServer();
  const started = Date.now();
  const closed = await hands.handsHealth({ timeoutMs: 2000 });
  const elapsed = Date.now() - started;
  assert.equal(closed.ok, false);
  assert.equal(typeof closed.error, 'string');
  assert.ok(closed.error.length > 0);
  assert.ok(elapsed < 1500, `服务关闭后应快速失败，实际耗时 ${elapsed}ms`);

  // 连接失败时 askHands 同样返回 ok:false，不 throw。
  const post = await hands.askHands([{ role: 'user', content: '服务关闭后的调用' }], { timeoutMs: 2000 });
  assert.equal(post.ok, false);
  assert.match(String(post.error), /连接失败/);
});
