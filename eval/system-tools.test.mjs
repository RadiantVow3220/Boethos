import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runTool } from '../agent-tools.mjs';
import { runAgent } from '../agent-core.mjs';
import { createProjectToolchain } from '../tool-registry.mjs';
import { WORKSPACE } from '../boethos-config.mjs';

function shellSteps(steps) {
  let i = 0;
  return async () => JSON.stringify(steps[Math.min(i++, steps.length - 1)]);
}

test('日常 run_command：确认后才执行任意 PowerShell/CMD，未确认不执行', async () => {
  const only = { permission: 'full', mode: 'work', maxSteps: 2 };
  const denied = await runAgent({
    messages: [{ role: 'user', content: '执行命令' }],
    options: only,
    decide: shellSteps([
      { tool: 'run_command', arg: JSON.stringify({ shell: 'powershell', command: 'Write-Output denied-should-not-run' }) },
      { tool: 'done', arg: '' },
    ]),
    requestConfirm: async () => false,
    emit: () => { },
  });
  assert.equal(denied.calls[0].ok, false);
  assert.match(denied.calls[0].text, /拒绝执行/);

  const allowed = await runAgent({
    messages: [{ role: 'user', content: '执行命令' }],
    options: only,
    decide: shellSteps([
      { tool: 'run_command', arg: JSON.stringify({ shell: 'powershell', command: 'Write-Output confirmed-ok' }) },
      { tool: 'done', arg: '' },
    ]),
    requestConfirm: async () => true,
    emit: () => { },
  });
  assert.equal(allowed.calls[0].ok, true, allowed.calls[0].text);
  assert.match(allowed.calls[0].text, /confirmed-ok/);

  const cmd = await runTool('run_command', JSON.stringify({ shell: 'cmd', command: 'echo cmd-ok' }), { permission: 'full' });
  assert.equal(cmd.ok, true, cmd.text);
  assert.match(cmd.text, /cmd-ok/);

  // 只读权限仍拒绝 exec 工具
  const ro = await runTool('run_command', JSON.stringify({ command: 'Write-Output nope' }), { permission: 'read' });
  assert.equal(ro.ok, false);
});

test('日常 open_folder：打开已存在目录，拒绝缺失与 .secrets', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boethos-open-'));
  const old = process.env.BOETHOS_EXPLORER;
  process.env.BOETHOS_EXPLORER = process.env.ComSpec || 'cmd.exe';
  try {
    const ok = await runTool('open_folder', tmp, { permission: 'full' });
    assert.equal(ok.ok, true, ok.text);
    assert.match(ok.text, /资源管理器/);
    const miss = await runTool('open_folder', path.join(tmp, 'no-such-folder-xyz'), { permission: 'full' });
    assert.equal(miss.ok, false);
    const secrets = await runTool('open_folder', path.join(tmp, '.secrets'), { permission: 'full' });
    assert.equal(secrets.ok, false);
  } finally {
    if (old === undefined) delete process.env.BOETHOS_EXPLORER; else process.env.BOETHOS_EXPLORER = old;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('35B 工具链：powershell/cmd 任意命令需确认，open_folder 可用', async () => {
  const base = path.join(WORKSPACE, 'tmp');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'boethos-sys-'));
  const signal = new AbortController().signal;
  try {
    const tc = await createProjectToolchain({ root, packs: ['coding'] });
    const names = tc.defs.map((d) => d.name);
    for (const n of ['powershell', 'cmd', 'open_folder']) assert.ok(names.includes(n), 'missing ' + n);

    const denied = await tc.execute('powershell', JSON.stringify({ command: 'Write-Output should-not-run' }), { signal, confirm: async () => false });
    assert.equal(denied.ok, false);
    assert.match(denied.text, /拒绝|无法确认/);

    const ps = await tc.execute('powershell', JSON.stringify({ command: "Write-Output 'tc-ps-ok'" }), { signal, confirm: async () => true });
    assert.equal(ps.ok, true, ps.text);
    assert.match(ps.text, /tc-ps-ok/);

    const cmd = await tc.execute('cmd', JSON.stringify({ command: 'echo tc-cmd-ok' }), { signal, confirm: async () => true });
    assert.equal(cmd.ok, true, cmd.text);
    assert.match(cmd.text, /tc-cmd-ok/);

    // 超时会被终止（1s 下限）
    const slow = await tc.execute('powershell', JSON.stringify({ command: 'Start-Sleep -Seconds 5', timeoutMs: 1000 }), { signal, confirm: async () => true });
    assert.equal(slow.ok, false);
    assert.match(slow.text, /超时/);

    const old = process.env.BOETHOS_EXPLORER;
    process.env.BOETHOS_EXPLORER = process.env.ComSpec || 'cmd.exe';
    try {
      const opened = await tc.execute('open_folder', JSON.stringify({ path: root }), { signal });
      assert.equal(opened.ok, true, opened.text);
      const miss = await tc.execute('open_folder', JSON.stringify({ path: 'no-such-folder-xyz' }), { signal });
      assert.equal(miss.ok, false);
    } finally {
      if (old === undefined) delete process.env.BOETHOS_EXPLORER; else process.env.BOETHOS_EXPLORER = old;
    }
    await tc.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
