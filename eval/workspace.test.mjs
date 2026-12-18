// 工作区选择测试：校验规则、实时切换、文件工具边界。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rawTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boethos-workspace-test-'));
// Windows CI 的 %TEMP% 可能带 8.3 短名（RUNNER~1）；配置层会存 realpath，测试路径必须与之一致。
const tmp = fs.realpathSync.native(rawTmp);
const initial = path.join(tmp, 'default-ws');
fs.mkdirSync(initial, { recursive: true });
const oldWorkspace = process.env.BOETHOS_WORKSPACE;
const oldState = process.env.BOETHOS_WORKSPACE_STATE;
const oldProjectRoot = process.env.BOETHOS_PROJECT_ROOT;
delete process.env.BOETHOS_PROJECT_ROOT;
process.env.BOETHOS_WORKSPACE = initial;
process.env.BOETHOS_WORKSPACE_STATE = path.join(tmp, 'workspace-state.json');
// 必须在设置环境变量之后导入配置（模块加载时决定工作区）。
// agent-tools 初始化时会打开 SQLite，始终使用独立的仓库副本。
const root = fileURLToPath(new URL('../', import.meta.url));
for (const f of fs.readdirSync(root).filter(f => f.endsWith('.mjs'))) fs.copyFileSync(path.join(root,f), path.join(tmp,f));
const local = file => pathToFileURL(path.join(tmp,file)).href;
const cfg = await import(local('boethos-config.mjs'));
const tools = await import(local('agent-tools.mjs'));
const { closeDatabase } = await import(local('agent-db.mjs'));

test('validateWorkspace 拒绝磁盘根 / .secrets / 文件，接受普通文件夹', { skip: process.platform !== 'win32' }, () => {
  assert.equal(cfg.validateWorkspace(initial), fs.realpathSync.native(initial));
  assert.throws(() => cfg.validateWorkspace(path.parse(initial).root), /磁盘根/);
  const secrets = path.join(tmp, 'x', '.secrets');
  fs.mkdirSync(secrets, { recursive: true });
  assert.throws(() => cfg.validateWorkspace(secrets), /\.secrets/);
  const file = path.join(tmp, 'file.txt');
  fs.writeFileSync(file, 'x');
  assert.throws(() => cfg.validateWorkspace(file), /不是文件夹/);
  assert.throws(() => cfg.validateWorkspace(path.join(tmp, 'missing')), /不存在/);
});

test('切换工作区立即生效：文件工具跟随新工作区，旧工作区被拒绝', { skip: process.platform !== 'win32' }, async () => {
  try {
    const wsA = path.join(tmp, 'ws-a');
    fs.mkdirSync(wsA, { recursive: true });
    fs.writeFileSync(path.join(wsA, 'hello.txt'), 'hello from A');
    fs.writeFileSync(path.join(initial, 'outside.txt'), 'outside');
    assert.equal(cfg.setWorkspace(wsA, { persist: false }), fs.realpathSync.native(wsA));
    assert.equal(cfg.getWorkspace(), fs.realpathSync.native(wsA));

    const inside = await tools.runTool('read_file', path.join(wsA, 'hello.txt'), { permission: 'read' });
    assert.equal(inside.ok, true, inside.text);
    assert.match(inside.text, /hello from A/);

    const outside = await tools.runTool('read_file', path.join(initial, 'outside.txt'), { permission: 'read' });
    assert.equal(outside.ok, false);
    assert.match(outside.text, /工作区/);
  } finally {
    cfg.setWorkspace(initial, { persist: false });
    assert.equal(cfg.getWorkspace(), fs.realpathSync.native(initial));
  }
});

test('切换工作区后默认项目根跟随工作区', { skip: process.platform !== 'win32' }, async () => {
  try {
    const wsA = path.join(tmp, 'ws-project');
    fs.mkdirSync(wsA, { recursive: true });
    cfg.setWorkspace(wsA, { persist: false });
    const { resolveProjectRoot } = await import(local('tool-registry.mjs'));
    assert.equal(resolveProjectRoot({ goal: '', options: {} }), fs.realpathSync.native(wsA));
  } finally {
    cfg.setWorkspace(initial, { persist: false });
  }
});

test('setWorkspace 按需持久化到状态文件', { skip: process.platform !== 'win32' }, () => {
  const wsB = path.join(tmp, 'ws-b');
  fs.mkdirSync(wsB, { recursive: true });
  cfg.setWorkspace(wsB, { persist: true });
  const state = JSON.parse(fs.readFileSync(process.env.BOETHOS_WORKSPACE_STATE, 'utf8'));
  assert.equal(state.workspace, fs.realpathSync.native(wsB));
  cfg.setWorkspace(initial, { persist: false });
});

after(() => {
  try { cfg.setWorkspace(initial, { persist: false }); } catch { }
  process.env.BOETHOS_WORKSPACE = oldWorkspace || '';
  if (!oldWorkspace) delete process.env.BOETHOS_WORKSPACE;
  if (oldState) process.env.BOETHOS_WORKSPACE_STATE = oldState; else delete process.env.BOETHOS_WORKSPACE_STATE;
  if (oldProjectRoot) process.env.BOETHOS_PROJECT_ROOT = oldProjectRoot; else delete process.env.BOETHOS_PROJECT_ROOT;
  closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});
