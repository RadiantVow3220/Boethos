// eval/web-tools.test.mjs — 模块 F（web-tools.mjs）的 Node 测试。
// 浏览器相关用例在 Edge 不可用/启动失败时 t.skip 并明确报告，不伪造通过。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { defs, createTools } from '../web-tools.mjs';
import { ROOT as BOETHOS_ROOT, WORKSPACE } from '../boethos-config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, 'fixtures', 'web-tools-sample.html');
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const edgeExists = (() => { try { return fs.statSync(EDGE).isFile(); } catch { return false; } })();

function cleanupDir(dir) {
  if (!dir) return;
  for (let i = 0; i < 3; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); return; } catch { /* retry */ }
  }
}

// 临时工作区 base：root = base/project（含 fixture 副本），workspace = base。
function makeProject() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'boethos-web-'));
  const root = path.join(base, 'project');
  fs.mkdirSync(root);
  fs.copyFileSync(FIXTURE, path.join(root, 'sample.html'));
  const html = fs.readFileSync(FIXTURE, 'utf8');
  const errorHtml = html.replace('</head>', '<script>window.__FORCE_ERROR__ = true;</script>\n</head>');
  assert.ok(errorHtml.includes('window.__FORCE_ERROR__ = true'), '错误开关注入失败');
  fs.writeFileSync(path.join(root, 'error.html'), errorHtml);
  const tools = createTools({ root, workspace: base });
  const run = (name, arg, ctx = {}) => tools.execute(name, typeof arg === 'string' ? arg : JSON.stringify(arg), { signal: new AbortController().signal, ...ctx });
  return { base, root, tools, run };
}

// 浏览器不可用（Edge 不存在/启动失败/web-verify 未就绪）时，允许跳过并报告原因。
function browserUnavailable(r) {
  if (!r || r.ok) return false;
  return /浏览器不可用|未找到 Edge|Edge 启动失败|Edge 提前退出|CDP 未就绪|浏览器启动失败|web-verify\.js 不存在|web-verify 执行失败|web-verify 输出无法解析/.test(String(r.text || ''));
}

function skipBrowser(t, r) {
  return t.skip('浏览器测试跳过（Edge 启动失败/不可用，未伪造通过）：' + String((r && r.text) || '').replace(/\s+/g, ' ').slice(0, 220));
}

function pngBuffer(width, height, salt = 0) {
  // 最小 PNG 头：签名(8) + IHDR 长度(4) + 'IHDR'(4) + 宽(4) + 高(4) + 16 字节载荷
  const buf = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  for (let i = 24; i < buf.length; i++) buf[i] = (salt * 31 + i * 7) & 0xff;
  return buf;
}

async function closedPort() {
  const srv = net.createServer();
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function startMockVl(t, handler) {
  return new Promise((resolve, reject) => {
    const calls = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { /* ignore */ }
        calls.push({ method: req.method, url: req.url, body: parsed });
        try { handler(req, res, parsed, calls.length); } catch { res.statusCode = 500; res.end('mock error'); }
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      t.after(() => new Promise((done) => {
        try { server.closeAllConnections?.(); } catch { /* ignore */ }
        server.close(() => done());
      }));
      resolve({ url: `http://127.0.0.1:${port}/v1/chat/completions`, calls, server });
    });
  });
}

function vlRespond(res, content) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ id: 'mock-vl', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
}

async function withVlEnv(url, timeoutMs, fn) {
  const oldUrl = process.env.BOETHOS_VL_URL;
  const oldTimeout = process.env.BOETHOS_VL_TIMEOUT_MS;
  process.env.BOETHOS_VL_URL = url;
  if (timeoutMs !== undefined) process.env.BOETHOS_VL_TIMEOUT_MS = String(timeoutMs);
  else delete process.env.BOETHOS_VL_TIMEOUT_MS;
  try { return await fn(); } finally {
    if (oldUrl === undefined) delete process.env.BOETHOS_VL_URL; else process.env.BOETHOS_VL_URL = oldUrl;
    if (oldTimeout === undefined) delete process.env.BOETHOS_VL_TIMEOUT_MS; else process.env.BOETHOS_VL_TIMEOUT_MS = oldTimeout;
  }
}

// ---------------------------------------------------------------------------

test('defs 元数据符合 Toolchain 契约', () => {
  const names = defs.map((d) => d.name);
  assert.deepEqual(names, [
    'preview_web', 'capture_screenshot', 'check_console', 'inspect_layout',
    'test_interaction', 'visual_review', 'compare_screenshot',
  ]);
  for (const d of defs) {
    assert.equal(d.perm, 'read', d.name);
    assert.equal(d.risky, false, d.name);
    assert.equal(d.pack, 'web', d.name);
    assert.equal(typeof d.desc, 'string');
    assert.ok(d.desc.length > 0, d.name);
    assert.equal(typeof d.arg, 'string');
    assert.ok(d.arg.length > 0, d.name);
  }
});

test('preview_web：加载样例页面提取 title，页面正常 ok:true；异常页面 ok:false 并说明', async (t) => {
  const { base, run } = makeProject();
  t.after(() => cleanupDir(base));
  if (!edgeExists) return t.skip('浏览器测试跳过：未找到 Edge（' + EDGE + '）');
  const r = await run('preview_web', { target: 'sample.html', wait: 250, width: 900, height: 600 });
  if (browserUnavailable(r)) return skipBrowser(t, r);
  assert.equal(r.ok, true, r.text);
  assert.equal(r.title, 'Boethos Web Tools Sample');
  assert.match(r.text, /Boethos Web Tools Sample/);
  assert.match(r.url, /^file:\/\//);
  assert.deepEqual(r.exceptions, []);
  assert.deepEqual(r.consoleErrors, []);
  assert.equal(r.overlayError, null);
  assert.ok(r.text.length <= 6000);

  const bad = await run('preview_web', { target: 'error.html', wait: 400, width: 900, height: 600 });
  assert.equal(bad.ok, false, bad.text);
  assert.match(bad.text, /异常/);
  assert.match(bad.text, /forced console error/);
  assert.ok(bad.consoleErrors.some((e) => /forced console error/.test(e)), JSON.stringify(bad.consoleErrors));
  assert.ok(bad.text.length <= 6000);
});

test('capture_screenshot：输出到 shots，返回绝对路径且文件非空；越界 out 被拒', async (t) => {
  const { base, run } = makeProject();
  t.after(() => cleanupDir(base));
  if (!edgeExists) return t.skip('浏览器测试跳过：未找到 Edge（' + EDGE + '）');
  const escapeName = 'boethos-web-escape-' + path.basename(base) + '.png';
  const escapePath = path.join(path.dirname(base), escapeName);
  assert.ok(!fs.existsSync(escapePath));
  const r = await run('capture_screenshot', { target: 'sample.html', out: 'shots/web-tools-test.png', wait: 250, width: 900, height: 600 });
  if (browserUnavailable(r)) return skipBrowser(t, r);
  assert.equal(r.ok, true, r.text);
  const expected = path.join(base, 'shots', 'web-tools-test.png');
  assert.equal(r.screenshot, expected);
  assert.ok(path.isAbsolute(r.screenshot));
  assert.ok(fs.existsSync(expected), '截图文件应存在');
  assert.ok(fs.statSync(expected).size > 0, '截图文件应非空');
  assert.equal(r.bytes, fs.statSync(expected).size);
  assert.match(r.text, /consoleErrors：无/);

  const evil = await run('capture_screenshot', { target: 'sample.html', out: '../' + escapeName, wait: 100 });
  assert.equal(evil.ok, false, evil.text);
  assert.match(evil.text, /不允许包含 \.\.|超出 workspace|路径/);
  assert.ok(!fs.existsSync(escapePath), '越界 out 不得产生文件');
  const evilAbs = await run('capture_screenshot', { target: 'sample.html', out: escapePath.replace(/\.png$/, '-abs.png'), wait: 100 });
  assert.equal(evilAbs.ok, false, evilAbs.text);
  assert.ok(!fs.existsSync(escapePath.replace(/\.png$/, '-abs.png')));
});

test('capture_screenshot：默认输出到 boethos/shots/web-<ts>.png，测试后清理', async (t) => {
  if (!edgeExists) return t.skip('浏览器测试跳过：未找到 Edge（' + EDGE + '）');
  let wsReal, rootReal;
  try {
    wsReal = fs.realpathSync(WORKSPACE);
    rootReal = fs.realpathSync(BOETHOS_ROOT);
  } catch {
    return t.skip('跳过默认 shots 断言：WORKSPACE/BOETHOS_ROOT 不存在');
  }
  const rel = path.relative(wsReal, rootReal);
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) {
    return t.skip('跳过默认 shots 断言：BOETHOS_WORKSPACE 不包含 boethos 根');
  }
  const shotsDir = path.join(rootReal, 'shots');
  if (!fs.existsSync(shotsDir)) return t.skip('跳过默认 shots 断言：shots 目录不存在');
  const tools = createTools({ root: rootReal, workspace: wsReal });
  const r = await tools.execute('capture_screenshot', JSON.stringify({ target: 'eval/fixtures/web-tools-sample.html', wait: 250, width: 800, height: 500 }), { signal: new AbortController().signal });
  if (r && r.screenshot) {
    const shot = r.screenshot;
    t.after(() => { try { fs.rmSync(shot, { force: true }); } catch { /* ignore */ } });
  }
  if (browserUnavailable(r)) return skipBrowser(t, r);
  assert.equal(r.ok, true, r.text);
  assert.equal(path.dirname(r.screenshot), fs.realpathSync(shotsDir));
  assert.match(path.basename(r.screenshot), /^web-\d{8}-\d{6}-\d{3}\.png$/);
  assert.ok(fs.existsSync(r.screenshot));
  assert.ok(fs.statSync(r.screenshot).size > 0);
});

test('check_console：无错 ok:true 并明确说明；有 console.error 时 ok:false 并列出', async (t) => {
  const { base, run } = makeProject();
  t.after(() => cleanupDir(base));
  if (!edgeExists) return t.skip('浏览器测试跳过：未找到 Edge（' + EDGE + '）');
  const clean = await run('check_console', { target: 'sample.html', wait: 250 });
  if (browserUnavailable(clean)) return skipBrowser(t, clean);
  assert.equal(clean.ok, true, clean.text);
  assert.match(clean.text, /OK/);
  assert.match(clean.text, /未发现/);
  assert.deepEqual(clean.consoleErrors, []);
  assert.deepEqual(clean.exceptions, []);
  assert.equal(clean.overlayError, null);

  const bad = await run('check_console', { target: 'error.html', wait: 400 });
  assert.equal(bad.ok, false, bad.text);
  assert.match(bad.text, /forced console error/);
  assert.ok(bad.consoleErrors.some((e) => /forced console error/.test(e)), JSON.stringify(bad.consoleErrors));

  const missing = await run('check_console', { target: 'missing.html' });
  assert.equal(missing.ok, false, missing.text);
});

test('inspect_layout：selector 有宽高与文本；未给 selector 返回 headings/buttons/inputs 概览', async (t) => {
  const { base, run } = makeProject();
  t.after(() => cleanupDir(base));
  if (!edgeExists) return t.skip('浏览器测试跳过：未找到 Edge（' + EDGE + '）');
  const r = await run('inspect_layout', { target: 'sample.html', selectors: ['#box', '#missing'], wait: 250, width: 1000, height: 700 });
  if (browserUnavailable(r)) return skipBrowser(t, r);
  assert.equal(r.ok, true, r.text);
  const box = r.layout.selectors[0];
  assert.equal(box.exists, true);
  assert.ok(box.w > 0 && box.h > 0, 'selector 应有宽高：' + JSON.stringify(box));
  assert.equal(box.w, 240);
  assert.equal(box.h, 72);
  assert.match(box.text, /固定尺寸卡片/);
  assert.equal(r.layout.selectors[1].exists, false);
  assert.ok(r.layout.viewport.width > 0 && r.layout.viewport.height > 0);
  assert.ok(r.layout.document.scrollWidth >= r.layout.viewport.width);
  assert.ok(r.layout.body.scrollHeight > 0);
  assert.match(r.text, /#box/);
  assert.ok(r.text.length <= 6000);

  const ov = await run('inspect_layout', { target: 'sample.html', wait: 250, width: 1000, height: 700 });
  assert.equal(ov.ok, true, ov.text);
  assert.ok(ov.layout.overview, '应返回 overview');
  assert.ok(ov.layout.overview.headings.items.some((h) => /Boethos 网页验收样例/.test(h.text)), JSON.stringify(ov.layout.overview.headings));
  assert.ok(ov.layout.overview.buttons.items.some((b) => /生成问候/.test(b.text)), JSON.stringify(ov.layout.overview.buttons));
  assert.ok(ov.layout.overview.inputs.items.some((i) => i.id === 'name'), JSON.stringify(ov.layout.overview.inputs));
  for (const k of ['headings', 'buttons', 'inputs']) assert.ok(ov.layout.overview[k].items.length <= 20);
  assert.ok(ov.text.length <= 6000);
});

test('test_interaction：输入→点击→等待→expectText→eval→按键；失败即停；eval 触发控制台错误', async (t) => {
  const { base, run } = makeProject();
  t.after(() => cleanupDir(base));
  if (!edgeExists) return t.skip('浏览器测试跳过：未找到 Edge（' + EDGE + '）');
  const steps = [
    { action: 'type', selector: '#name', text: 'Boethos' },
    { action: 'click', selector: '#btn' },
    { action: 'wait', ms: 60 },
    { action: 'expectText', text: '你好，Boethos！' },
    { action: 'eval', script: "document.querySelector('#out').textContent", expect: '你好，Boethos！' },
    { action: 'key', key: 'Enter' },
    { action: 'expectText', selector: '#keyOut', text: 'key:Enter' },
  ];
  const r = await run('test_interaction', { target: 'sample.html', steps, wait: 250, width: 900, height: 600 });
  if (browserUnavailable(r)) return skipBrowser(t, r);
  assert.equal(r.ok, true, r.text);
  assert.equal(r.steps.length, 7);
  assert.ok(r.steps.every((s) => s.ok), JSON.stringify(r.steps));
  assert.match(r.finalText, /你好，Boethos！/);
  assert.match(r.finalText, /key:Enter/);
  assert.match(r.text, /通过/);
  assert.ok(r.text.length <= 6000);

  // 失败步骤：expectText 未命中后立即停止，第 3 步不执行
  const failSteps = [
    { action: 'click', selector: '#btn' },
    { action: 'expectText', text: '这段文本不存在' },
    { action: 'click', selector: '#resetBtn' },
  ];
  const f = await run('test_interaction', { target: 'sample.html', steps: failSteps, wait: 250 });
  assert.equal(f.ok, false, f.text);
  assert.equal(f.steps.length, 2);
  assert.equal(f.steps[0].ok, true);
  assert.equal(f.steps[1].ok, false);
  assert.equal(f.stoppedAt, 1);
  assert.match(f.steps[1].error, /期望文本未出现/);
  assert.match(f.text, /失败/);

  // 元素不存在
  const miss = await run('test_interaction', { target: 'sample.html', steps: [{ action: 'click', selector: '#nope' }], wait: 200 });
  assert.equal(miss.ok, false);
  assert.match(miss.steps[0].error, /未找到元素/);

  // eval 返回值不符合 expect
  const ev = await run('test_interaction', { target: 'sample.html', steps: [{ action: 'eval', script: 'document.title', expect: '不匹配的标题' }], wait: 200 });
  assert.equal(ev.ok, false);
  assert.match(ev.steps[0].error, /expect/);

  // eval 触发 console.error：步骤本身成功，但页面异常使整体 ok:false 并列出 consoleErrors
  const errR = await run('test_interaction', {
    target: 'sample.html',
    steps: [{ action: 'eval', script: 'window.__triggerError()' }, { action: 'wait', ms: 120 }],
    wait: 250,
  });
  assert.equal(errR.steps.length, 2);
  assert.equal(errR.steps[0].ok, true, JSON.stringify(errR.steps));
  assert.equal(errR.ok, false, errR.text);
  assert.ok(errR.consoleErrors.some((e) => /triggerError called/.test(e)), JSON.stringify(errR.consoleErrors));
  assert.match(errR.text, /页面异常/);
});

test('越权 target/out/image 路径与协议被拒绝', async (t) => {
  const { base, run } = makeProject();
  t.after(() => cleanupDir(base));
  const outsideRoot = path.join(base, 'outside.html');
  fs.writeFileSync(outsideRoot, '<!doctype html><title>outside root</title>');
  const outsideBase = path.join(path.dirname(base), 'boethos-evil-' + path.basename(base) + '.html');
  fs.writeFileSync(outsideBase, '<!doctype html><title>outside workspace</title>');
  t.after(() => { try { fs.rmSync(outsideBase, { force: true }); } catch { /* ignore */ } });

  const cases = [
    { target: '../outside.html' },
    { target: outsideRoot },
    { target: outsideBase },
    { target: 'file:///' + outsideBase.replace(/\\/g, '/') },
    { target: 'javascript:alert(1)' },
    { target: 'data:text/html,<h1>x</h1>' },
    { target: 'ftp://example.com/x.html' },
    { target: 'sub/../sample.html' },
    { target: 'C:/Windows/win.ini' },
    { target: 'missing.html' },
    { target: '.secrets/x.html' },
    { target: '.git/hooks/x.html' },
  ];
  for (const c of cases) {
    const r = await run('preview_web', JSON.stringify(c));
    assert.equal(r.ok, false, '应拒绝: ' + JSON.stringify(c) + ' → ' + r.text);
    assert.match(r.text, /^失败：/);
    assert.ok(r.text.length <= 6000);
  }
  // 单路径字符串参数同样经过校验
  assert.equal((await run('preview_web', '../outside.html')).ok, false);
  assert.equal((await run('check_console', { target: '../outside.html' })).ok, false);
  assert.equal((await run('inspect_layout', { target: '../outside.html', selectors: ['body'] })).ok, false);
  assert.equal((await run('test_interaction', { target: '../outside.html', steps: [{ action: 'wait', ms: 0 }] })).ok, false);

  // out 越界
  const outEscape = await run('capture_screenshot', { target: 'sample.html', out: outsideBase.replace(/\.html$/, '.png') });
  assert.equal(outEscape.ok, false, outEscape.text);
  assert.match(outEscape.text, /失败：/);
  assert.ok(!fs.existsSync(outsideBase.replace(/\.html$/, '.png')));
  const outDotDot = await run('capture_screenshot', { target: 'sample.html', out: '../escape.png' });
  assert.equal(outDotDot.ok, false);

  // 读图越界
  assert.equal((await run('visual_review', { image: outsideBase })).ok, false);
  assert.equal((await run('visual_review', { image: '../outside.html' })).ok, false);
  assert.equal((await run('compare_screenshot', { before: outsideBase, after: outsideBase })).ok, false);
  assert.equal((await run('compare_screenshot', { before: 'a.png', after: '../a.png' })).ok, false);
  // 未知工具 / 参数不在白名单
  assert.equal((await run('not_a_tool', {})).ok, false);
  assert.equal((await run('preview_web', { target: 'sample.html', command: 'whoami' })).ok, false);
});

async function setupPngs(base) {
  const a = pngBuffer(120, 80, 1);
  const a2 = pngBuffer(120, 80, 2);
  const big = pngBuffer(200, 100, 3);
  const d = Buffer.concat([a, Buffer.from([1, 2, 3])]);
  fs.writeFileSync(path.join(base, 'a.png'), a);
  fs.writeFileSync(path.join(base, 'a-copy.png'), Buffer.from(a));
  fs.writeFileSync(path.join(base, 'b.png'), a2);
  fs.writeFileSync(path.join(base, 'c.png'), big);
  fs.writeFileSync(path.join(base, 'd.png'), d);
  return { a, a2, big, d };
}

test('compare_screenshot：哈希/大小/尺寸分支、缺文件失败、非 PNG 尺寸未知', async (t) => {
  const { base, run } = makeProject();
  t.after(() => cleanupDir(base));
  const { a, a2 } = await setupPngs(base);
  const port = await closedPort();
  const vlUrl = `http://127.0.0.1:${port}/v1/chat/completions`;

  await withVlEnv(vlUrl, undefined, async () => {
    // 相同文件：一致分支，不请求 VL
    const same = await run('compare_screenshot', { before: 'a.png', after: 'a-copy.png' });
    assert.equal(same.ok, true, same.text);
    assert.equal(same.same, true);
    assert.equal(same.before.sha256, createHash('sha256').update(a).digest('hex'));
    assert.equal(same.after.sha256, same.before.sha256);
    assert.equal(same.before.bytes, 40);
    assert.equal(same.before.width, 120);
    assert.equal(same.before.height, 80);
    assert.equal(same.sameDims, true);
    assert.equal(same.vlUsed, false);
    assert.match(same.text, /相同/);
    assert.match(same.text, /120x80/);
    assert.match(same.text, new RegExp(same.before.sha256));
    assert.ok(same.text.length <= 3000);

    // 不同但同尺寸：VL 离线 → 结构化对比仍 ok:true，并明确说明未生成差异描述
    const diff = await run('compare_screenshot', { before: 'a.png', after: 'b.png' });
    assert.equal(diff.ok, true, diff.text);
    assert.equal(diff.same, false);
    assert.equal(diff.sameSize, true);
    assert.equal(diff.sameDims, true);
    assert.equal(diff.vlUsed, false);
    assert.ok(diff.vlError);
    assert.match(diff.text, /视觉模型不可用/);
    assert.match(diff.text, /120x80/);
    assert.ok(diff.text.length <= 3000);

    // 不同尺寸
    const big = await run('compare_screenshot', { before: 'a.png', after: 'c.png' });
    assert.equal(big.ok, true, big.text);
    assert.equal(big.same, false);
    assert.equal(big.sameDims, false);
    assert.notEqual(big.before.sha256, big.after.sha256);
    assert.equal(big.before.width, 120);
    assert.equal(big.after.width, 200);
    assert.equal(big.after.height, 100);
    assert.match(big.text, /200x100/);

    // 字节大小不同
    const sz = await run('compare_screenshot', { before: 'a.png', after: 'd.png' });
    assert.equal(sz.ok, true, sz.text);
    assert.equal(sz.sameSize, false);
    assert.match(sz.text, /相差 \+3 字节/);

    // 非 PNG：尺寸未知
    fs.writeFileSync(path.join(base, 'notpng.bin'), Buffer.from('hello not a png'));
    const np = await run('compare_screenshot', { before: 'a.png', after: 'notpng.bin' });
    assert.equal(np.ok, true, np.text);
    assert.equal(np.sameDims, null);
    assert.equal(np.after.width, null);
    assert.equal(np.after.height, null);
    assert.match(np.text, /无法比较|未知/);

    // 缺文件失败
    const miss = await run('compare_screenshot', { before: 'a.png', after: 'nope.png' });
    assert.equal(miss.ok, false, miss.text);
    assert.match(miss.text, /^失败：/);
    assert.match(miss.text, /不存在/);
    const miss2 = await run('compare_screenshot', { before: 'nope.png', after: 'a.png' });
    assert.equal(miss2.ok, false, miss2.text);
  });
  void a2;
});

test('compare_screenshot：不同时请求 VL 描述差异（本地 Mock VL 验证请求体）', async (t) => {
  const { base, run } = makeProject();
  t.after(() => cleanupDir(base));
  const { a, a2 } = await setupPngs(base);
  const mock = await startMockVl(t, (req, res) => vlRespond(res, '差异：按钮颜色由蓝变绿，布局基本一致。'));
  await withVlEnv(mock.url, 5000, async () => {
    const r = await run('compare_screenshot', { before: 'a.png', after: 'b.png', question: '按钮有什么变化？' });
    assert.equal(r.ok, true, r.text);
    assert.equal(r.same, false);
    assert.equal(r.vlUsed, true);
    assert.match(r.text, /差异：按钮颜色由蓝变绿/);
    assert.ok(r.text.length <= 3000);
    assert.equal(mock.calls.length, 1);
    const body = mock.calls[0].body;
    assert.equal(body.chat_template_kwargs.enable_thinking, false);
    assert.equal(body.max_tokens, 400);
    assert.equal(body.temperature, 0);
    const content = body.messages[0].content;
    assert.equal(content.length, 3);
    assert.equal(content[0].type, 'text');
    assert.equal(content[0].text, '按钮有什么变化？');
    assert.equal(content[1].type, 'image_url');
    assert.ok(content[1].image_url.url.startsWith('data:image/png;base64,'));
    assert.ok(Buffer.from(content[1].image_url.url.slice('data:image/png;base64,'.length), 'base64').equals(a));
    assert.ok(content[2].image_url.url.startsWith('data:image/png;base64,'));
    assert.ok(Buffer.from(content[2].image_url.url.slice('data:image/png;base64,'.length), 'base64').equals(a2));
  });
});

test('visual_review：VL 离线/超时返回明确失败，不伪造描述', async (t) => {
  const { base, run } = makeProject();
  t.after(() => cleanupDir(base));
  fs.writeFileSync(path.join(base, 'tiny.png'), pngBuffer(64, 48, 9));
  fs.writeFileSync(path.join(base, 'not-image.txt'), 'plain text');
  const port = await closedPort();
  const vlUrl = `http://127.0.0.1:${port}/v1/chat/completions`;

  await withVlEnv(vlUrl, 2000, async () => {
    const r = await run('visual_review', { image: 'tiny.png' });
    assert.equal(r.ok, false, r.text);
    assert.match(r.text, /^失败：视觉模型不可用/);
    assert.equal(r.description, undefined);
    assert.equal(r.image, fs.realpathSync(path.join(base, 'tiny.png')));
    assert.match(r.text, /ECONNREFUSED|无法连接/);
  });

  // 非图片文件
  await withVlEnv(vlUrl, 2000, async () => {
    const r = await run('visual_review', { image: 'not-image.txt' });
    assert.equal(r.ok, false, r.text);
    assert.match(r.text, /图片|image/);
  });

  // 超时分支：Mock 服务不响应，300ms 超时
  const blackhole = await startMockVl(t, () => { /* 故意不响应 */ });
  await withVlEnv(blackhole.url, 300, async () => {
    const r = await run('visual_review', { image: 'tiny.png' });
    assert.equal(r.ok, false, r.text);
    assert.match(r.text, /^失败：视觉模型不可用/);
    assert.match(r.text, /超时/);
  });
});

test('visual_review：Mock VL 请求体、默认问题与描述 ≤3000 截断', async (t) => {
  const { base, run } = makeProject();
  t.after(() => cleanupDir(base));
  const png = pngBuffer(64, 48, 5);
  fs.writeFileSync(path.join(base, 'tiny.png'), png);
  let reply = '模拟视觉描述：页面有标题、输入框和按钮。';
  const mock = await startMockVl(t, (req, res) => vlRespond(res, reply));
  await withVlEnv(mock.url, 5000, async () => {
    const r = await run('visual_review', { image: 'tiny.png', question: '页面布局如何？' });
    assert.equal(r.ok, true, r.text);
    assert.equal(r.text, reply);
    assert.equal(r.description, reply);
    assert.equal(mock.calls.length, 1);
    const body = mock.calls[0].body;
    assert.equal(body.chat_template_kwargs.enable_thinking, false);
    assert.equal(body.max_tokens, 400);
    assert.equal(body.temperature, 0);
    const content = body.messages[0].content;
    assert.equal(content.length, 2);
    assert.equal(content[0].type, 'text');
    assert.equal(content[0].text, '页面布局如何？');
    assert.equal(content[1].type, 'image_url');
    assert.ok(content[1].image_url.url.startsWith('data:image/png;base64,'));
    assert.ok(Buffer.from(content[1].image_url.url.slice('data:image/png;base64,'.length), 'base64').equals(png));

    // 默认问题 + 超长回复截断
    reply = '长'.repeat(3500);
    const long = await run('visual_review', { image: 'tiny.png' });
    assert.equal(long.ok, true, long.text);
    assert.ok(long.text.length <= 3000, '描述应 ≤3000，实际 ' + long.text.length);
    assert.equal(mock.calls.length, 2);
    const defText = mock.calls[1].body.messages[0].content[0].text;
    assert.match(defText, /^检查这个网页截图/);
  });
});

test('visual_review：给 target 时先截图再请求 VL（需 Edge）', async (t) => {
  const { base, run } = makeProject();
  t.after(() => cleanupDir(base));
  if (!edgeExists) return t.skip('浏览器测试跳过：未找到 Edge（' + EDGE + '）');
  const mock = await startMockVl(t, (req, res) => vlRespond(res, '样例截图描述：页面有标题、输入框、两个按钮和固定尺寸卡片。'));
  await withVlEnv(mock.url, 5000, async () => {
    const r = await run('visual_review', { target: 'sample.html', question: '这张截图里有什么？', wait: 250, width: 800, height: 600 });
    if (browserUnavailable(r)) return skipBrowser(t, r);
    assert.equal(r.ok, true, r.text);
    assert.match(r.text, /样例截图描述/);
    assert.ok(r.screenshot && fs.existsSync(r.screenshot), '应先产出截图：' + JSON.stringify(r));
    assert.equal(path.dirname(r.screenshot), path.join(base, 'shots'));
    assert.match(path.basename(r.screenshot), /^web-.*\.png$/);
    assert.ok(fs.statSync(r.screenshot).size > 0);
    assert.equal(r.pageOk, true);
    assert.equal(mock.calls.length, 1);
    const content = mock.calls[0].body.messages[0].content;
    assert.equal(content[0].text, '这张截图里有什么？');
    assert.ok(content[1].image_url.url.startsWith('data:image/png;base64,'));
    const sent = Buffer.from(content[1].image_url.url.slice('data:image/png;base64,'.length), 'base64');
    assert.ok(sent.length > 0);
    assert.ok(sent.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), '发送给 VL 的应是 PNG 截图');
  });
});
