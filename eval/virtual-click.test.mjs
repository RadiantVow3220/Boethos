import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, statSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// boethos-virtual-click.ps1 的自动化契约测试：
// 只用 -NoClick -NoOverlay（截图/协议），绝不真实点击桌面，避免干扰用户鼠标。
// 真实验证（覆盖层可见性、真实点击）由 Lead 手动完成。

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'boethos-virtual-click.ps1');

function runVirtualClick(args, timeout = 30000) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, ...args],
      { timeout, encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        let code = 0;
        if (err) code = typeof err.code === 'number' ? err.code : 1;
        resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || ''), err });
      }
    );
  });
}

function parseOneJsonLine(stdout) {
  const lines = String(stdout).replace(/^\uFEFF/, '').trim().split(/\r?\n/).filter((l) => l.trim());
  assert.equal(lines.length, 1, 'stdout 应只有一行 JSON，实际为：' + JSON.stringify(stdout));
  return JSON.parse(lines[0].replace(/^\uFEFF/, ''));
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test('virtual_click: -NoClick -NoOverlay 返回协议 JSON 并生成 >5KB 的前后截图', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'boethos-vc-'));
  try {
    const before = path.join(dir, 'before.png');
    const after = path.join(dir, 'after.png');
    const r = await runVirtualClick([
      '-NoClick', '-X', '300', '-Y', '300',
      '-Before', before, '-After', after,
      '-MoveMs', '80', '-HoldMs', '30', '-NoOverlay'
    ]);
    assert.equal(r.code, 0, '退出码应为 0；stderr=' + r.stderr);
    const j = parseOneJsonLine(r.stdout);
    assert.equal(j.ok, true, 'ok 应为 true；error=' + j.error);
    assert.equal(j.x, 300);
    assert.equal(j.y, 300);
    assert.equal(j.clicked, false, '-NoClick 时 clicked 应为 false');
    assert.equal(j.error, '');
    assert.equal(j.label, '');
    assert.ok(path.resolve(j.before).toLowerCase() === path.resolve(before).toLowerCase(), 'before 应与传入路径一致');
    assert.ok(path.resolve(j.after).toLowerCase() === path.resolve(after).toLowerCase(), 'after 应与传入路径一致');

    for (const f of [before, after]) {
      assert.ok(existsSync(f), '截图应存在：' + f);
      assert.ok(statSync(f).size > 5 * 1024, '截图应大于 5KB：' + f + ' 实际 ' + statSync(f).size);
      assert.deepEqual(readFileSync(f).subarray(0, 8), PNG_MAGIC, '截图应为 PNG：' + f);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('virtual_click: 非法坐标 x=-1 返回 ok:false + error，不崩溃也不点击', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'boethos-vc-bad-'));
  try {
    const before = path.join(dir, 'bad-before.png');
    const after = path.join(dir, 'bad-after.png');
    const r = await runVirtualClick([
      '-NoClick', '-NoOverlay', '-X', '-1', '-Y', '300',
      '-Before', before, '-After', after
    ]);
    assert.equal(r.code, 0, '非法坐标也不应以非 0 退出；stderr=' + r.stderr);
    const j = parseOneJsonLine(r.stdout);
    assert.equal(j.ok, false, '越界坐标应返回 ok:false');
    assert.equal(j.clicked, false);
    assert.equal(j.x, -1);
    assert.ok(typeof j.error === 'string' && j.error.length > 0, '应返回非空 error');
    assert.equal(existsSync(before), false, '非法坐标不应生成 before 截图');
    assert.equal(existsSync(after), false, '非法坐标不应生成 after 截图');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('virtual_click: 中文/空格 label 原样回显（stdout UTF-8 协议）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'boethos-vc-label-'));
  try {
    const label = '测试 按钮 Click';
    const r = await runVirtualClick([
      '-NoClick', '-NoOverlay', '-X', '300', '-Y', '300',
      '-Before', path.join(dir, 'before.png'),
      '-After', path.join(dir, 'after.png'),
      '-Label', label,
      '-MoveMs', '80', '-HoldMs', '30'
    ]);
    assert.equal(r.code, 0, '退出码应为 0；stderr=' + r.stderr);
    const j = parseOneJsonLine(r.stdout);
    assert.equal(j.ok, true, 'error=' + j.error);
    assert.equal(j.label, label, 'label 应原样回显（含中文与空格）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
