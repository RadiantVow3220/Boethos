import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMcpConfig, createMcpManager } from '../mcp-client.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOCK = path.join(ROOT, 'eval', 'fixtures', 'mock-mcp-server.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'boethos-mcp-test-'));
let seq = 0;
const managers = [];
const pidFiles = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makePidFile() {
  const file = path.join(TMP, `pid-${++seq}.txt`);
  pidFiles.push(file);
  return file;
}

function makeConfig(servers) {
  const file = path.join(TMP, `config-${++seq}.json`);
  fs.writeFileSync(file, JSON.stringify({ servers }, null, 2));
  return file;
}

// 默认 command 用项目配置里最常见的 "node"（从 PATH 解析，shell:false）。
function mockServer({
  name = 'mock',
  permission = 'read',
  timeoutMs = 20000,
  env = {},
  cwd = ROOT,
  args = [MOCK],
  packs = ['mcp'],
} = {}) {
  const pidFile = makePidFile();
  return {
    pidFile,
    server: {
      name,
      command: 'node',
      args: [...args],
      cwd,
      env: { MOCK_MCP_PID_FILE: pidFile, ...env },
      enabled: true,
      permission,
      packs: [...packs],
      timeoutMs,
    },
  };
}

async function trackManager(configPath) {
  const mgr = await createMcpManager({ configPath });
  managers.push(mgr);
  return mgr;
}

function readPids(file) {
  try {
    const nums = fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isInteger(n) && n > 0);
    return [...new Set(nums)];
  } catch {
    return [];
  }
}

function readCalls(file) {
  try {
    return fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

async function waitDead(pids, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let alive = pids.filter(isAlive);
  while (alive.length && Date.now() < deadline) {
    await sleep(25);
    alive = pids.filter(isAlive);
  }
  return alive;
}

test('loadMcpConfig：缺文件为空配置，校验 name/enabled/cwd/env/packs，env 路径可覆盖', async () => {
  assert.deepEqual(await loadMcpConfig(path.join(TMP, 'missing.json')), { servers: [] });

  const config = makeConfig([
    { name: 'my.server', command: 'node' }, // 非法 name（点）
    { name: 'x'.repeat(33), command: 'node' }, // 非法 name（超过 32）
    { name: 'off', command: 'node', enabled: false }, // 禁用 → 跳过
    { name: 'nocmd' }, // 缺 command
    {
      name: 'alpha',
      command: 'node',
      args: ['a'],
      env: { A: 1, B: null },
      permission: 'write',
      packs: ['blender', 'mcp', 'blender'],
      timeoutMs: 500,
    },
  ]);
  const cfg = await loadMcpConfig(config);
  assert.equal(cfg.servers.length, 1);
  const s = cfg.servers[0];
  assert.equal(s.name, 'alpha');
  assert.equal(s.cwd, ROOT); // cwd 默认项目根
  assert.equal(s.permission, 'write');
  assert.deepEqual(s.packs, ['blender', 'mcp']);
  assert.equal(s.timeoutMs, 500);
  assert.deepEqual(s.env, { A: '1' });
  assert.deepEqual(s.args, ['a']);

  const prev = process.env.BOETHOS_MCP_CONFIG;
  try {
    process.env.BOETHOS_MCP_CONFIG = config;
    assert.equal((await loadMcpConfig()).servers[0].name, 'alpha');
    // 显式参数优先于环境变量
    assert.deepEqual(await loadMcpConfig(path.join(TMP, 'missing.json')), { servers: [] });
  } finally {
    if (prev === undefined) delete process.env.BOETHOS_MCP_CONFIG;
    else process.env.BOETHOS_MCP_CONFIG = prev;
  }

  const bad = path.join(TMP, `bad-${++seq}.json`);
  fs.writeFileSync(bad, '{oops');
  await assert.rejects(() => loadMcpConfig(bad), /JSON/);

  // 缺配置 → 空 manager，不启动任何进程
  const empty = await createMcpManager({ configPath: path.join(TMP, 'missing.json') });
  managers.push(empty);
  try {
    assert.deepEqual(empty.defs, []);
    assert.deepEqual(empty.servers, []);
  } finally {
    await empty.close();
  }
});

test('发现工具生成 defs，execute 调用 read 工具，refresh 重新发现并替换子进程', async () => {
  const { server, pidFile } = mockServer({ name: 'mockA', packs: ['mcp', 'blender'] });
  const mgr = await trackManager(makeConfig([server]));
  try {
    assert.equal(mgr.servers.length, 1);
    assert.equal(mgr.servers[0].ok, true);
    assert.deepEqual(mgr.servers[0].tools.sort(), ['echo', 'set_value']);

    const byName = Object.fromEntries(mgr.defs.map((d) => [d.name, d]));
    assert.deepEqual(Object.keys(byName).sort(), ['mcp__mockA__echo', 'mcp__mockA__set_value']);

    const echo = byName['mcp__mockA__echo'];
    assert.equal(echo.perm, 'read');
    assert.equal(echo.risky, false);
    assert.equal(echo.pack, 'mcp');
    assert.deepEqual(echo.packs, ['mcp', 'blender']);
    assert.equal(echo.server, 'mockA');
    assert.equal(echo.tool, 'echo');
    assert.match(echo.desc, /^\[MCP mockA\] /);
    assert.ok(echo.desc.includes('回显'));
    assert.ok(echo.arg.length <= 4000);
    const schema = JSON.parse(echo.arg);
    assert.equal(schema.type, 'object');
    assert.ok(schema.properties.text);

    // 权限是 server 级的：read server 上的 set_value 也是 read（不要求确认）
    assert.equal(byName['mcp__mockA__set_value'].perm, 'read');

    let confirms = 0;
    const ctx = { confirm: async () => { confirms++; return true; } };
    const r = await mgr.execute('mcp__mockA__echo', JSON.stringify({ text: '你好，MCP' }), ctx);
    assert.equal(r.ok, true, r.text);
    assert.equal(r.text, '你好，MCP');
    assert.equal(confirms, 0); // read 工具不请求确认

    const empty = await mgr.execute('mcp__mockA__echo', '', ctx);
    assert.equal(empty.ok, true, empty.text);
    assert.equal(empty.text, '');

    const pidsBefore = readPids(pidFile);
    assert.equal(pidsBefore.length, 1);
    await mgr.refresh();
    const pidsAfter = readPids(pidFile);
    assert.equal(pidsAfter.length, 2);
    assert.deepEqual(await waitDead(pidsBefore), []);
    assert.equal(mgr.defs.length, 2);
    const again = await mgr.execute('mcp__mockA__echo', '{"text":"refresh ok"}', ctx);
    assert.equal(again.ok, true, again.text);
    assert.equal(again.text, 'refresh ok');
  } finally {
    await mgr.close();
  }
  assert.deepEqual(await waitDead(readPids(pidFile)), []);
});

test('参数校验与未知工具：返回失败文本而不抛出', async () => {
  const { server, pidFile } = mockServer({ name: 'mockB' });
  const mgr = await trackManager(makeConfig([server]));
  try {
    const ctx = { confirm: async () => true };
    const cases = [
      ['mcp__mockB__does_not_exist', '{}', /未知工具/],
      ['mcp__mockB__echo', '[1,2]', /对象/],
      ['mcp__mockB__echo', '"str"', /对象/],
      ['mcp__mockB__echo', '{bad', /JSON/],
      ['echo', '{}', /未知工具/],
    ];
    for (const [name, raw, re] of cases) {
      const r = await mgr.execute(name, raw, ctx);
      assert.equal(r.ok, false, `${name} ${raw}`);
      assert.match(r.text, /^失败：/);
      assert.match(r.text, re);
      assert.ok(r.text.length <= 6000);
    }
  } finally {
    await mgr.close();
  }
  assert.deepEqual(await waitDead(readPids(pidFile)), []);
});

test('写权限工具必须确认：拒绝不发请求，确认后调用，预览截断 300 字符', async () => {
  const callLog = path.join(TMP, `calls-${++seq}.jsonl`);
  const { server, pidFile } = mockServer({
    name: 'mockW',
    permission: 'write',
    env: { MOCK_MCP_CALL_LOG: callLog },
  });
  const mgr = await trackManager(makeConfig([server]));
  try {
    const setDef = mgr.defs.find((d) => d.name === 'mcp__mockW__set_value');
    assert.equal(setDef.perm, 'write');
    assert.equal(setDef.risky, true);
    assert.equal(mgr.defs.find((d) => d.name === 'mcp__mockW__echo').perm, 'write');

    const confirmations = [];
    const deny = {
      confirm: async (...args) => {
        confirmations.push(args);
        return false;
      },
    };
    const args = { key: 'alpha', value: 7 };
    const denied = await mgr.execute('mcp__mockW__set_value', JSON.stringify(args), deny);
    assert.equal(denied.ok, false);
    assert.match(denied.text, /^失败：/);
    assert.match(denied.text, /拒绝|无法确认/);
    assert.equal(confirmations.length, 1);
    assert.equal(confirmations[0][0], 'mcp__mockW__set_value');
    assert.equal(confirmations[0][1], JSON.stringify(args).slice(0, 300));
    assert.equal(confirmations[0][2], 'MCP 工具 mcp__mockW__set_value');
    assert.equal(readCalls(callLog).length, 0, 'confirm=false 时不应调用 tools/call');

    // 没有 confirm 函数 = 后台无法确认 → 拒绝，也不发请求
    const noConfirm = await mgr.execute('mcp__mockW__set_value', JSON.stringify(args), {});
    assert.equal(noConfirm.ok, false);
    assert.match(noConfirm.text, /拒绝|无法确认/);
    assert.equal(readCalls(callLog).length, 0);

    // 确认通过 → 真正 tools/call
    const okRes = await mgr.execute('mcp__mockW__set_value', JSON.stringify(args), {
      confirm: async () => true,
    });
    assert.equal(okRes.ok, true, okRes.text);
    assert.equal(okRes.text, 'set alpha=7');
    const logged = readCalls(callLog);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].name, 'set_value');
    assert.deepEqual(logged[0].arguments, args);

    // 长参数预览截断到 300
    const longArgs = { key: 'k', value: 'x'.repeat(400) };
    let preview = '';
    const deniedLong = await mgr.execute('mcp__mockW__set_value', JSON.stringify(longArgs), {
      confirm: async (_name, p) => {
        preview = p;
        return false;
      },
    });
    assert.equal(deniedLong.ok, false);
    assert.equal(preview.length, 300);
    assert.equal(preview, JSON.stringify(longArgs).slice(0, 300));
    assert.equal(readCalls(callLog).length, 1);
  } finally {
    await mgr.close();
  }
  assert.deepEqual(await waitDead(readPids(pidFile)), []);
});

test('超时：返回失败并清理子进程，下次请求自动重启并重新握手', async () => {
  const { server, pidFile } = mockServer({
    name: 'mockT',
    timeoutMs: 300,
    env: { MOCK_MCP_SLOW: '1' },
  });
  const mgr = await trackManager(makeConfig([server]));
  try {
    assert.ok(mgr.defs.some((d) => d.name === 'mcp__mockT__slow'));
    const firstPid = readPids(pidFile)[0];
    assert.ok(firstPid > 0);

    const started = Date.now();
    const r = await mgr.execute('mcp__mockT__slow', JSON.stringify({ ms: 1000 }), {});
    const elapsed = Date.now() - started;
    assert.equal(r.ok, false);
    assert.match(r.text, /^失败：/);
    assert.match(r.text, /超时/);
    assert.ok(elapsed >= 250 && elapsed < 1500, `elapsed=${elapsed}`);

    // 超时必须把慢请求的子进程清理掉
    assert.deepEqual(await waitDead([firstPid]), []);

    // 下一次请求自动拉起新进程并重新握手
    const r2 = await mgr.execute('mcp__mockT__echo', JSON.stringify({ text: 'restarted' }), {});
    assert.equal(r2.ok, true, r2.text);
    assert.equal(r2.text, 'restarted');
    const pids = readPids(pidFile);
    assert.equal(pids.length, 2);
    assert.equal(isAlive(pids[0]), false);
    assert.equal(isAlive(pids[1]), true);
  } finally {
    await mgr.close();
  }
  assert.deepEqual(await waitDead(readPids(pidFile)), []);
});

test('请求处理中子进程退出：下一次调用自动重启并重新握手（一次重试）', async () => {
  const { server, pidFile } = mockServer({
    name: 'mockR',
    timeoutMs: 3000,
    env: { MOCK_MCP_SLOW: '1' },
  });
  const mgr = await trackManager(makeConfig([server]));
  try {
    const pid1 = readPids(pidFile)[0];
    assert.ok(pid1 > 0);

    const pending = mgr.execute('mcp__mockR__slow', JSON.stringify({ ms: 300 }), {});
    await sleep(80); // 让 slow 请求确实进入子进程
    process.kill(pid1); // 请求进行中杀掉 mock 子进程

    const r = await pending;
    assert.equal(r.ok, true, r.text);
    assert.equal(r.text, 'slept 300ms');

    const pids = readPids(pidFile);
    assert.equal(pids.length, 2);
    assert.deepEqual(await waitDead([pids[0]]), []);
    assert.equal(isAlive(pids[1]), true);

    const r2 = await mgr.execute('mcp__mockR__echo', '{"text":"ok"}', {});
    assert.equal(r2.ok, true, r2.text);
    assert.equal(r2.text, 'ok');
  } finally {
    await mgr.close();
  }
  assert.deepEqual(await waitDead(readPids(pidFile)), []);
});

test('忽略非 JSON 日志行/通知、工具名清洗、tools/list 分页收集', async () => {
  const { server, pidFile } = mockServer({
    name: 'mockP',
    timeoutMs: 5000,
    env: {
      MOCK_MCP_NOISE: '1',
      MOCK_MCP_PAGE_SIZE: '1',
      MOCK_MCP_SLOW: '1',
      MOCK_MCP_EXTRA_TOOLS: '1',
    },
  });
  const mgr = await trackManager(makeConfig([server]));
  try {
    const names = mgr.defs.map((d) => d.name).sort();
    assert.deepEqual(names, [
      'mcp__mockP__echo',
      'mcp__mockP__set_value',
      'mcp__mockP__slow',
      'mcp__mockP__weird_tool_v1', // 非 [A-Za-z0-9_] 字符替换为 _
    ]);
    const weird = mgr.defs.find((d) => d.name === 'mcp__mockP__weird_tool_v1');
    assert.equal(weird.tool, 'weird.tool/v1');

    const r = await mgr.execute('mcp__mockP__echo', '{"text":"noise ok"}', {});
    assert.equal(r.ok, true, r.text);
    assert.equal(r.text, 'noise ok');
  } finally {
    await mgr.close();
  }
  assert.deepEqual(await waitDead(readPids(pidFile)), []);
});

test('close 结束子进程且不残留，之后 execute 返回失败', async () => {
  const { server, pidFile } = mockServer({ name: 'mockC' });
  const mgr = await trackManager(makeConfig([server]));
  const pid = readPids(pidFile)[0];
  assert.ok(pid > 0);
  assert.equal(isAlive(pid), true);

  const first = mgr.close();
  const second = mgr.close();
  await Promise.all([first, second]);
  assert.deepEqual(await waitDead([pid]), []);

  const r = await mgr.execute('mcp__mockC__echo', '{"text":"x"}', { confirm: async () => true });
  assert.equal(r.ok, false);
  assert.match(r.text, /^失败：/);
  assert.match(r.text, /关闭/);
});

test('单个 server 启动失败不影响其它 server，且失败信息可见', async () => {
  const good = mockServer({ name: 'mockG' });
  const bad = {
    name: 'broken',
    command: 'boethos-no-such-command-xyz',
    args: [],
    cwd: ROOT,
    enabled: true,
    permission: 'read',
    packs: ['mcp'],
    timeoutMs: 800,
  };
  const mgr = await trackManager(makeConfig([bad, good.server]));
  try {
    assert.equal(mgr.servers.length, 2);
    const broken = mgr.servers.find((s) => s.name === 'broken');
    assert.equal(broken.ok, false);
    assert.match(broken.error, /^失败：/);
    assert.deepEqual(broken.tools, []);
    const g = mgr.servers.find((s) => s.name === 'mockG');
    assert.equal(g.ok, true);
    assert.ok(mgr.defs.some((d) => d.name === 'mcp__mockG__echo'));
    assert.equal(mgr.defs.some((d) => d.server === 'broken'), false);

    const r = await mgr.execute('mcp__mockG__echo', '{"text":"still works"}', {});
    assert.equal(r.ok, true, r.text);
    assert.equal(r.text, 'still works');
  } finally {
    await mgr.close();
  }
  assert.deepEqual(await waitDead(readPids(good.pidFile)), []);
});

test('测试结束无残留 mock 子进程', async () => {
  const all = [...new Set(pidFiles.flatMap(readPids))];
  assert.ok(all.length > 0);
  assert.ok(all.length >= 8, `应记录到各测试启动过的全部 mock 进程，实际 ${all.length}`);
  assert.deepEqual(await waitDead(all, 3000), []);
});

after(async () => {
  for (const mgr of managers) {
    try { await mgr.close(); } catch { /* ignore */ }
  }
  try { await waitDead([...new Set(pidFiles.flatMap(readPids))], 2000); } catch { /* ignore */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});
