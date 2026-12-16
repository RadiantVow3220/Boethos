import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// boethos-input.ps1 键映射契约测试：只用 -DryRun（只校验键名、不真正发送按键），
// 不会向当前窗口发送任何输入。真实按键可用性由 Lead 手动验证。

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'boethos-input.ps1');

const EXISTING_KEYS = {
  Enter: 'Enter',
  Tab: 'Tab',
  Escape: 'Escape',
  Up: 'Up',
  Down: 'Down',
  Left: 'Left',
  Right: 'Right',
  Backspace: 'Backspace',
  F5: 'F5',
};

const NEW_SINGLE_KEYS = {
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Space: 'Space',
  F2: 'F2',
  F4: 'F4',
  F11: 'F11',
  F12: 'F12',
};

const NEW_COMBO_KEYS = {
  'Ctrl+A': 'Ctrl+A',
  'Ctrl+C': 'Ctrl+C',
  'Ctrl+V': 'Ctrl+V',
  'Ctrl+X': 'Ctrl+X',
  'Ctrl+Z': 'Ctrl+Z',
  'Ctrl+S': 'Ctrl+S',
  'Ctrl+F': 'Ctrl+F',
  'Ctrl+W': 'Ctrl+W',
  'Ctrl+T': 'Ctrl+T',
  'Ctrl+Y': 'Ctrl+Y',
  'Ctrl+P': 'Ctrl+P',
  'Alt+Tab': 'Alt+Tab',
  'Alt+F4': 'Alt+F4',
  'Ctrl+Shift+Esc': 'Ctrl+Shift+Esc',
};

const ALL_KEYS = { ...EXISTING_KEYS, ...NEW_SINGLE_KEYS, ...NEW_COMBO_KEYS };

function runPowerShell(args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      args,
      { timeout, encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        let code = 0;
        if (err) code = typeof err.code === 'number' ? err.code : 1;
        resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || ''), err });
      }
    );
  });
}

async function runKeyDry(key, outFile) {
  return await runPowerShell([
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
    '-Action', 'key', '-Key', key, '-DryRun', '-OutFile', outFile,
  ]);
}

function parseJsonOutput(raw, label) {
  const cleaned = String(raw || '').replace(/^\uFEFF/, '').trim();
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim());
  assert.equal(lines.length, 1, `${label} 应只有一行 JSON，实际：${JSON.stringify(raw)}`);
  return JSON.parse(lines[0].replace(/^\uFEFF/, ''));
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

test('input_keys: boethos-input.ps1 保持 UTF-8 BOM，并通过 Windows PowerShell 5.1 语法解析', async () => {
  const buf = readFileSync(SCRIPT);
  assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'boethos-input.ps1 必须以 UTF-8 BOM 开头');
  const text = buf.toString('utf8');
  assert.match(text, /\[switch\]\$DryRun/, '脚本应声明 [switch]$DryRun');

  const escaped = SCRIPT.replace(/'/g, "''");
  const check = [
    '$ErrorActionPreference = "Stop"',
    `$t = $null; $e = $null`,
    `[System.Management.Automation.Language.Parser]::ParseFile('${escaped}', [ref]$t, [ref]$e) | Out-Null`,
    'if ($e.Count -gt 0) { $e | ForEach-Object { $_.Message }; exit 1 }',
    'if ($PSVersionTable.PSVersion.Major -ne 5) { "UNEXPECTED_PS=" + $PSVersionTable.PSVersion.ToString(); exit 2 }',
    '"PARSE_OK PS=" + $PSVersionTable.PSVersion.ToString()',
  ].join('; ');
  const r = await runPowerShell(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', check]);
  assert.equal(r.code, 0, 'PowerShell 5.1 解析失败：' + r.stdout + ' ' + r.stderr);
  assert.match(r.stdout, /PARSE_OK/);
});

test('input_keys: 现有键、新单键与组合键在 -DryRun 下全部 ok:true 且 OutFile 与 stdout 一致', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'boethos-keys-'));
  try {
    const inputs = Object.keys(ALL_KEYS);
    const results = await mapLimit(inputs, 4, async (input, i) => {
      const outFile = path.join(dir, `key-${i}.json`);
      const r = await runKeyDry(input, outFile);
      return { input, outFile, r };
    });

    for (const { input, outFile, r } of results) {
      const expected = ALL_KEYS[input];
      assert.equal(r.code, 0, `${input}: 退出码应为 0；stderr=${r.stderr}`);
      const stdoutJson = parseJsonOutput(r.stdout, `${input} stdout`);
      assert.equal(stdoutJson.ok, true, `${input}: ok 应为 true；error=${stdoutJson.error}`);
      assert.equal(stdoutJson.action, 'key', `${input}: action 应为 key`);
      assert.equal(stdoutJson.key, expected, `${input}: 规范化键名应为 ${expected}`);
      assert.equal(typeof stdoutJson.error, 'undefined', `${input}: 成功时不应带 error`);

      assert.ok(existsSync(outFile), `${input}: 应生成 OutFile`);
      const fileJson = parseJsonOutput(readFileSync(outFile, 'utf8'), `${input} OutFile`);
      assert.deepEqual(fileJson, stdoutJson, `${input}: OutFile 与 stdout JSON 应一致`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('input_keys: 键名不区分大小写且允许空格（ctrl+c / Ctrl + C / page up 等）', async () => {
  const variants = [
    ['ctrl+c', 'Ctrl+C'],
    ['CTRL + C', 'Ctrl+C'],
    [' ctrl + shift + esc ', 'Ctrl+Shift+Esc'],
    ['delete', 'Delete'],
    ['page up', 'PageUp'],
    ['PAGE  DOWN', 'PageDown'],
    ['alt + tab', 'Alt+Tab'],
    ['f12', 'F12'],
  ];
  const dir = mkdtempSync(path.join(tmpdir(), 'boethos-keys-var-'));
  try {
    const results = await mapLimit(variants, 4, async ([input, expected], i) => {
      const outFile = path.join(dir, `var-${i}.json`);
      const r = await runKeyDry(input, outFile);
      return { input, expected, outFile, r };
    });
    for (const { input, expected, outFile, r } of results) {
      assert.equal(r.code, 0, `${JSON.stringify(input)}: 退出码应为 0；stderr=${r.stderr}`);
      const j = parseJsonOutput(r.stdout, JSON.stringify(input));
      assert.equal(j.ok, true, `${JSON.stringify(input)}: ok 应为 true；error=${j.error}`);
      assert.equal(j.action, 'key');
      assert.equal(j.key, expected, `${JSON.stringify(input)}: 规范化键名应为 ${expected}`);
      const fileJson = parseJsonOutput(readFileSync(outFile, 'utf8'), JSON.stringify(input) + ' OutFile');
      assert.deepEqual(fileJson, j);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('input_keys: 未知键返回 ok:false + error，不崩溃也不发送按键', async () => {
  const badKeys = ['BogusKey', 'Ctrl+Q', 'F13', 'Ctrl+Alt+Delete'];
  const dir = mkdtempSync(path.join(tmpdir(), 'boethos-keys-bad-'));
  try {
    const results = await mapLimit(badKeys, 2, async (input, i) => {
      const outFile = path.join(dir, `bad-${i}.json`);
      const r = await runKeyDry(input, outFile);
      return { input, outFile, r };
    });
    for (const { input, outFile, r } of results) {
      assert.equal(r.code, 0, `${input}: 非法键也不应以非 0 退出；stderr=${r.stderr}`);
      const j = parseJsonOutput(r.stdout, `${input} stdout`);
      assert.equal(j.ok, false, `${input}: 未知键应返回 ok:false`);
      assert.equal(j.action, 'key');
      assert.ok(typeof j.error === 'string' && j.error.length > 0, `${input}: 应返回非空 error`);
      assert.match(j.error, /key not allowed/i, `${input}: 错误应说明 key not allowed`);
      const fileJson = parseJsonOutput(readFileSync(outFile, 'utf8'), `${input} OutFile`);
      assert.deepEqual(fileJson, j);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
