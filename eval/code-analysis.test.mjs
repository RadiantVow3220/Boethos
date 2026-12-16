import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { defs, createTools } from '../code-analysis.mjs';

function write(root, relPath, content) {
  const full = path.join(root, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function tempProject(map = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'boethos-ca-'));
  for (const [relPath, content] of Object.entries(map)) write(root, relPath, content);
  const tools = createTools({ root, workspace: root });
  const signal = new AbortController().signal;
  const run = (tool, arg = {}, ctx = {}) => tools.execute(tool, typeof arg === 'string' ? arg : JSON.stringify(arg), { signal, ...ctx });
  return { root, tools, signal, run, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'boethos-ca-'));
  const files = {};
  files.packageJson = write(root, 'package.json', JSON.stringify({
    name: 'demo-app', version: '1.0.0', type: 'module',
    scripts: { start: 'node src/app.js', test: 'node --test' },
    dependencies: { 'left-pad': '1.0.0' },
  }, null, 2));
  files.pyproject = write(root, 'pyproject.toml', [
    '[project]', 'name = "demo-py"', 'version = "0.2.0"', 'requires-python = ">=3.10"',
    'dependencies = [', '  "requests>=2",', '  "rich",', ']', '',
  ].join('\n'));
  files.csproj = write(root, 'src/Demo.csproj', [
    '<Project Sdk="Microsoft.NET.Sdk">', '  <PropertyGroup>',
    '    <TargetFramework>net8.0</TargetFramework>', '    <OutputType>Exe</OutputType>',
    '  </PropertyGroup>', '  <ItemGroup>',
    '    <PackageReference Include="Newtonsoft.Json" Version="13.0.0" />',
    '  </ItemGroup>', '</Project>', '',
  ].join('\n'));
  files.app = write(root, 'src/app.js', [
    '// app entry',
    "import fs from 'node:fs';",
    "import { format } from './lib/helper.js';",
    "import './util.js';",
    "const path = require('node:path');",
    "const legacy = require('./legacy.cjs');",
    "import('./lazy.js');",
    '',
    'export function main(value) {',
    '  return format(value);',
    '}',
    '',
    'export class App {',
    '  run() {',
    "    return main('x');",
    '  }',
    '}',
    '',
    "export const VERSION = '1.0.0';",
    '',
  ].join('\n'));
  files.util = write(root, 'src/util.js', [
    'export function helper() {',
    '  return 42;',
    '}',
    '',
    'export function helperExtra() {',
    '  return helper();',
    '}',
    '',
    'export class Widget {',
    '  constructor(name) { this.name = name; }',
    '  render() { return helper(); }',
    '}',
    '',
    "export const makeWidget = () => new Widget('x');",
    "export const DEFAULT_NAME = 'demo';",
    '',
  ].join('\n'));
  files.helperJs = write(root, 'src/lib/helper.js', [
    "import { helper } from '../util.js';",
    '',
    'export function format(value) {',
    '  return helper() + String(value);',
    '}',
    '',
    'export const formatUpper = (value) => format(value).toUpperCase();',
    '',
  ].join('\n'));
  files.legacy = write(root, 'src/legacy.cjs', 'module.exports.run = function run() { return 1; };\n');
  files.lazy = write(root, 'src/lazy.js', 'export default function lazy() { return 1; }\n');
  files.types = write(root, 'src/types.ts', [
    'export interface User {',
    '  id: number;',
    '  name: string;',
    '}',
    '',
    'export type UserId = number | string;',
    '',
    'export enum Role { Admin, Guest }',
    '',
    'export function greetUser(user: User): string {',
    '  return `hi ${user.name}`;',
    '}',
    '',
    'export abstract class BaseService {',
    '  abstract run(): void;',
    '}',
    '',
  ].join('\n'));
  files.pyApp = write(root, 'py/app.py', [
    'from .helper_py import greet',
    'from . import util as pyutil',
    'import json',
    'from .pkg.mod import VALUE',
    '',
    'def run():',
    '    return greet(VALUE)',
    '',
    'class Runner:',
    '    def execute(self):',
    '        return run()',
    '',
  ].join('\n'));
  files.pyHelper = write(root, 'py/helper_py.py', [
    'def greet(name):',
    '    return "hi " + name',
    '',
  ].join('\n'));
  files.pyUtil = write(root, 'py/util.py', [
    'def helper():',
    '    return 1',
    '',
  ].join('\n'));
  files.pyPkgInit = write(root, 'py/pkg/__init__.py', '');
  files.pyPkgMod = write(root, 'py/pkg/mod.py', [
    'VALUE = 1', '', '', 'def sub():', '    return VALUE', '',
  ].join('\n'));
  files.cs = write(root, 'src/Program.cs', [
    'using System;',
    '',
    'namespace Demo',
    '{',
    '    public interface IGreeter',
    '    {',
    '        string Greet(string name);',
    '    }',
    '',
    '    public class Greeter : IGreeter',
    '    {',
    '        public string Greet(string name) { return "hi " + name; }',
    '    }',
    '',
    '    public enum Mode { Fast, Slow }',
    '}',
    '',
  ].join('\n'));
  files.cpp = write(root, 'src/main.cpp', [
    '#include <iostream>',
    '',
    'class Engine {',
    'public:',
    '    int start(int value);',
    '};',
    '',
    'int Engine::start(int value) {',
    '    return value + 1;',
    '}',
    '',
    'int main() {',
    '    Engine engine;',
    '    return engine.start(1);',
    '}',
    '',
  ].join('\n'));
  // 应被跳过的目录/文件
  write(root, 'node_modules/left-pad/index.js', "module.exports = 'left-pad';\n");
  write(root, 'dist/bundle.js', 'function helper() { return 0; }\n');
  write(root, 'build/out.js', 'function helper() { return 0; }\n');
  write(root, '.git/config', '[core]\n');
  write(root, '.secrets/token.txt', 'TOP-SECRET-TOKEN\n');
  write(root, 'src/.env', 'SECRET=1\n');
  files.binary = write(root, 'data.bin', Buffer.from([0x00, 0x01, 0x02, 0x41, 0x00, 0xff]));
  files.bom = write(root, 'bom.txt', '');
  fs.writeFileSync(files.bom, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('alpha\nbeta\n')]));
  files.gbk = write(root, 'legacy.dat', Buffer.from([0xB2, 0xE2, 0xCA, 0xD4]));
  files.long = write(root, 'long.txt', Array.from({ length: 150 }, (_, i) => `line-${i + 1}`).join('\n') + '\n');
  files.many = write(root, 'many.txt', Array.from({ length: 40 }, () => 'needle here').join('\n') + '\n');
  // 工作区外目录 + 指向它的目录联接（无权限时跳过相关断言）
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'boethos-ca-out-'));
  fs.writeFileSync(path.join(outside, 'outside.js'), 'export function secret() {}\n');
  let junction = null;
  try {
    junction = path.join(root, 'linkout');
    fs.symlinkSync(outside, junction, 'junction');
  } catch { junction = null; }
  const tools = createTools({ root, workspace: root });
  const signal = new AbortController().signal;
  const run = (tool, arg = {}, ctx = {}) => tools.execute(tool, typeof arg === 'string' ? arg : JSON.stringify(arg), { signal, ...ctx });
  const cleanup = () => {
    if (junction) { try { fs.unlinkSync(junction); } catch { try { fs.rmdirSync(junction); } catch { /* ignore */ } } }
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  };
  return { root, outside, files, junction, tools, signal, run, cleanup };
}

test('导出接口：11 个工具定义、权限与 pack 符合契约', () => {
  const names = ['list_directory', 'glob_files', 'search_regex', 'read_many', 'file_info', 'create_directory', 'get_symbols', 'find_symbol', 'find_references', 'project_summary', 'dependency_graph'];
  assert.deepEqual(defs.map(d => d.name), names);
  for (const d of defs) {
    assert.ok(['read', 'write', 'exec', 'input'].includes(d.perm), d.name);
    assert.equal(typeof d.desc, 'string');
    assert.ok(d.desc.length > 0);
    assert.equal(typeof d.arg, 'string');
    assert.equal(typeof d.risky, 'boolean');
    assert.ok(['project', 'edit', 'git', 'check', 'build', 'web', 'mcp'].includes(d.pack), d.name);
    if (d.name === 'create_directory') { assert.equal(d.perm, 'write'); assert.equal(d.risky, true); }
    else { assert.equal(d.perm, 'read', d.name); assert.equal(d.risky, false, d.name); }
  }
  const fx = tempProject();
  try {
    assert.equal(fx.tools.defs, defs);
    assert.equal(typeof fx.tools.execute, 'function');
  } finally { fx.cleanup(); }
});

test('list_directory：列出类型/大小/名称，跳过排除目录与联接，限制 200 项', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const res = await fx.run('list_directory', {});
  assert.equal(res.ok, true, res.text);
  assert.match(res.text, /\[DIR\]\s+src\//);
  assert.match(res.text, /\[DIR\]\s+py\//);
  assert.match(res.text, /\[FILE\] \d+ B\s+package\.json/);
  assert.match(res.text, /\[FILE\] \d+ B\s+bom\.txt/);
  for (const hidden of ['node_modules', 'dist/', 'build/', '.git', '.secrets', 'src/.env']) {
    assert.ok(!res.text.includes(hidden), `不应出现 ${hidden}`);
  }
  if (fx.junction) assert.ok(!res.text.includes('linkout'), '不应列出目录联接');
  const sub = await fx.run('list_directory', { path: 'src' });
  assert.equal(sub.ok, true, sub.text);
  assert.match(sub.text, /Program\.cs/);
  assert.match(sub.text, /lib\//);

  const big = tempProject();
  t.after(() => big.cleanup());
  const many = path.join(big.root, 'many');
  fs.mkdirSync(many);
  for (let i = 0; i < 205; i++) fs.writeFileSync(path.join(many, `f${String(i).padStart(3, '0')}.txt`), 'x');
  const limited = await big.run('list_directory', { path: 'many' });
  assert.equal(limited.ok, true, limited.text);
  assert.match(limited.text, /共 205 项/);
  assert.match(limited.text, /仅显示前 200 项/);
  assert.equal(limited.text.split('\n').filter(l => l.startsWith('[FILE]')).length, 200);
  assert.ok(limited.text.length <= 6000);
});

test('glob_files：支持 * ? **，限定文本文件，跳过排除目录，拒绝越界 pattern', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const all = await fx.run('glob_files', { pattern: '**/*.js' });
  assert.equal(all.ok, true, all.text);
  for (const expected of ['src/app.js', 'src/util.js', 'src/lib/helper.js', 'src/lazy.js']) assert.ok(all.text.includes(expected), expected);
  assert.ok(!all.text.includes('node_modules'));
  assert.ok(!all.text.includes('dist/'));
  assert.ok(!all.text.includes('build/'));
  assert.ok(!all.text.includes('legacy.cjs'));
  assert.ok(!all.text.includes('.secrets'));

  const py = await fx.run('glob_files', { pattern: '*.py', path: 'py' });
  assert.equal(py.ok, true, py.text);
  assert.ok(py.text.includes('py/app.py'));
  assert.ok(py.text.includes('py/util.py'));
  assert.ok(!py.text.includes('py/pkg/mod.py'), '无 / 的 pattern 只匹配基准目录的直接文件');

  const deepPy = await fx.run('glob_files', { pattern: '**/*.py', path: 'py' });
  assert.equal(deepPy.ok, true, deepPy.text);
  assert.ok(deepPy.text.includes('py/pkg/mod.py'));

  const q = await fx.run('glob_files', { pattern: 'src/???.js' });
  assert.equal(q.ok, true, q.text);
  assert.ok(q.text.includes('src/app.js'));
  assert.ok(!q.text.includes('src/util.js'));

  const ts = await fx.run('glob_files', { pattern: '**/*.ts' });
  assert.equal(ts.ok, true, ts.text);
  assert.ok(ts.text.includes('src/types.ts'));

  for (const bad of [{ pattern: '../**/*.js' }, { pattern: '**/*.js', path: 'node_modules' }, { pattern: '/abs/*.js' }, { pattern: 'src//*.js' }]) {
    const r = await fx.run('glob_files', bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
});

test('search_regex：输出 文件:行: 片段，跳过排除目录与二进制，非法正则报错，30 条上限', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const res = await fx.run('search_regex', { pattern: 'greet\\(' });
  assert.equal(res.ok, true, res.text);
  assert.match(res.text, /py\/helper_py\.py:1: def greet\(name\):/);
  assert.match(res.text, /py\/app\.py:7:.*greet\(VALUE\)/);
  assert.ok(res.text.length <= 6000);

  const helper = await fx.run('search_regex', { pattern: 'helper' });
  assert.equal(helper.ok, true);
  assert.match(helper.text, /src\/util\.js:1:/);
  assert.ok(!helper.text.includes('node_modules'));
  assert.ok(!helper.text.includes('dist/'));
  assert.ok(!helper.text.includes('build/'));
  assert.ok(!helper.text.includes('.secrets'));
  assert.ok(!helper.text.includes('.env'));

  const secret = await fx.run('search_regex', { pattern: 'TOP-SECRET-TOKEN' });
  assert.equal(secret.ok, true);
  assert.match(secret.text, /无匹配/);

  const illegal = await fx.run('search_regex', { pattern: '([' });
  assert.equal(illegal.ok, false);
  assert.match(illegal.text, /非法正则/);

  const limited = await fx.run('search_regex', { pattern: 'needle', path: 'many.txt' });
  assert.equal(limited.ok, true, limited.text);
  assert.match(limited.text, /30 条/);
  assert.match(limited.text, /上限/);
  assert.equal(limited.text.split('\n').filter(l => /^many\.txt:\d+:/.test(l)).length, 30);

  const pyOnly = await fx.run('search_regex', { pattern: 'greet', path: 'py/helper_py.py' });
  assert.equal(pyOnly.ok, true, pyOnly.text);
  assert.match(pyOnly.text, /py\/helper_py\.py:1:/);

  const binary = await fx.run('search_regex', { pattern: 'A', path: 'data.bin' });
  assert.equal(binary.ok, false);
  assert.match(binary.text, /UTF-8|NUL/);
});

test('search_regex：超过 1 MiB 报错；超长输出截断到 6000 字符内', async (t) => {
  const fx = tempProject({
    'big.txt': 'a'.repeat(1024 * 1024 + 10),
    'noisy-file-with-a-rather-long-name-for-clipping.txt': Array.from({ length: 40 }, (_, i) => `needle ${'x'.repeat(200)} ${i}`).join('\n') + '\n',
  });
  t.after(() => fx.cleanup());
  const single = await fx.run('search_regex', { pattern: 'a', path: 'big.txt' });
  assert.equal(single.ok, false);
  assert.match(single.text, /1 MiB/);
  const whole = await fx.run('search_regex', { pattern: 'needle', path: '.' });
  assert.equal(whole.ok, false, '目录内超限文本文件也应报错');
  assert.match(whole.text, /1 MiB/);

  fs.unlinkSync(path.join(fx.root, 'big.txt'));
  const noisy = await fx.run('search_regex', { pattern: 'needle', path: '.' });
  assert.equal(noisy.ok, true, noisy.text);
  assert.ok(noisy.text.length <= 6000, `length=${noisy.text.length}`);
  assert.match(noisy.text, /已截断/);
  assert.ok(noisy.text.endsWith('…（已截断）'));
});

test('read_many：最多 8 个文件、每文件最多 120 行与 5000 字符、带行号、BOM 不泄漏', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const two = await fx.run('read_many', { paths: ['src/util.js', 'py/app.py'], start: 1, end: 5 });
  assert.equal(two.ok, true, two.text);
  assert.match(two.text, /=== src\/util\.js（1–5\/15） ===/);
  assert.match(two.text, /^1: export function helper\(\) \{$/m);
  assert.match(two.text, /=== py\/app\.py（1–5\/11） ===/);
  assert.match(two.text, /^1: from \.helper_py import greet$/m);
  assert.ok(two.text.length <= 6000);

  const long = await fx.run('read_many', { paths: ['long.txt'], start: 1 });
  assert.equal(long.ok, true, long.text);
  assert.match(long.text, /^120: line-120$/m);
  assert.ok(!/^121:/m.test(long.text), '不应超过 120 行');
  assert.match(long.text, /最多显示 120 行/);

  const bom = await fx.run('read_many', { paths: ['bom.txt'] });
  assert.equal(bom.ok, true, bom.text);
  assert.match(bom.text, /1: alpha/);
  assert.match(bom.text, /2: beta/);
  assert.ok(!bom.text.includes('\uFEFF'));

  const rawArray = await fx.tools.execute('read_many', JSON.stringify(['src/util.js']), { signal: fx.signal });
  assert.equal(rawArray.ok, true, rawArray.text);

  const tooMany = await fx.run('read_many', { paths: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js', 'g.js', 'h.js', 'i.js'] });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.text, /1–8/);
  assert.equal((await fx.run('read_many', { paths: [] })).ok, false);
  assert.equal((await fx.run('read_many', { paths: ['../outside.js'] })).ok, false);
  assert.equal((await fx.run('read_many', { paths: ['.secrets/token.txt'] })).ok, false);
  assert.equal((await fx.run('read_many', { paths: ['data.bin'] })).ok, false);
  const beyond = await fx.run('read_many', { paths: ['long.txt'], start: 200 });
  assert.equal(beyond.ok, false);
  assert.match(beyond.text, /起始行/);

  // 5000 字符上限（每行 ~100 字符，120 行会超 5000 字符）
  const wide = tempProject({ 'wide.txt': Array.from({ length: 150 }, (_, i) => `w${i}-`.padEnd(100, 'x')).join('\n') + '\n' });
  t.after(() => wide.cleanup());
  const w = await wide.run('read_many', { paths: ['wide.txt'], start: 1, end: 150 });
  assert.equal(w.ok, true);
  assert.match(w.text, /达到 5000 字符上限/);
  assert.ok(w.text.length <= 6000);
  assert.ok(w.text.split('=== wide.txt')[1].length <= 5100);
});

test('file_info：大小、修改时间、编码/NUL、行数、sha256', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const full = path.join(fx.root, 'src', 'util.js');
  const buf = fs.readFileSync(full);
  const sha = createHash('sha256').update(buf).digest('hex');
  const res = await fx.run('file_info', { path: 'src/util.js' });
  assert.equal(res.ok, true, res.text);
  assert.match(res.text, new RegExp(`大小：${buf.length} 字节`));
  assert.match(res.text, /修改时间：\d{4}-\d{2}-\d{2}T/);
  assert.match(res.text, /编码：utf-8\n/);
  assert.match(res.text, /含 NUL：否/);
  assert.match(res.text, /行数：15/);
  assert.match(res.text, new RegExp(`SHA256：${sha}`));

  const bom = await fx.run('file_info', { path: 'bom.txt' });
  assert.equal(bom.ok, true, bom.text);
  assert.match(bom.text, /编码：utf-8 \(BOM\)/);
  assert.match(bom.text, /含 NUL：否/);
  assert.match(bom.text, /行数：2/);

  const bin = await fx.run('file_info', { path: 'data.bin' });
  assert.equal(bin.ok, true, bin.text);
  assert.match(bin.text, /编码：二进制\/含 NUL/);
  assert.match(bin.text, /含 NUL：是/);
  assert.match(bin.text, /行数：不适用/);

  const gbk = await fx.run('file_info', { path: 'legacy.dat' });
  assert.equal(gbk.ok, true, gbk.text);
  assert.match(gbk.text, /编码：非 UTF-8 文本/);
  assert.match(gbk.text, /含 NUL：否/);

  assert.equal((await fx.run('file_info', { path: 'src' })).ok, false);
  assert.equal((await fx.run('file_info', { path: 'missing.js' })).ok, false);

  const big = tempProject({ 'big.txt': 'b'.repeat(1024 * 1024 + 1) });
  t.after(() => big.cleanup());
  const over = await big.run('file_info', { path: 'big.txt' });
  assert.equal(over.ok, false);
  assert.match(over.text, /1 MiB/);
});

test('create_directory：必须 confirm，拒绝时不创建；确认后创建；已存在/越界报错', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const calls = [];
  const ctx = approve => ({
    confirm: async (name, preview, reason) => {
      calls.push({ name, preview, reason });
      return approve;
    },
  });
  const denied = await fx.run('create_directory', { path: 'newdir/sub' }, ctx(false));
  assert.equal(denied.ok, false);
  assert.equal(denied.text, '用户拒绝执行或后台无法确认');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'create_directory');
  assert.match(calls[0].preview, /newdir\/sub/);
  assert.equal(typeof calls[0].reason, 'string');
  assert.ok(calls[0].reason.length > 0);
  assert.equal(fs.existsSync(path.join(fx.root, 'newdir')), false, 'confirm=false 时不得创建目录');

  const noConfirm = await fx.run('create_directory', { path: 'newdir/sub' });
  assert.equal(noConfirm.ok, false);
  assert.equal(noConfirm.text, '用户拒绝执行或后台无法确认');
  assert.equal(fs.existsSync(path.join(fx.root, 'newdir')), false);

  const success = await fx.run('create_directory', { path: 'newdir/sub' }, ctx(true));
  assert.equal(success.ok, true, success.text);
  assert.ok(fs.statSync(path.join(fx.root, 'newdir', 'sub')).isDirectory());
  assert.equal(calls.length, 2);
  assert.match(success.text, /newdir\/sub/);

  const again = await fx.run('create_directory', { path: 'newdir/sub' }, ctx(true));
  assert.equal(again.ok, false);
  assert.match(again.text, /已存在/);
  assert.equal(calls.length, 2, '已存在时不应再请求确认');

  const escape = await fx.run('create_directory', { path: '../escape-dir' }, ctx(true));
  assert.equal(escape.ok, false);
  assert.equal(calls.length, 2, '越权路径不应请求确认');
  assert.equal(fs.existsSync(path.join(fx.root, '..', 'escape-dir')), false);

  const hidden = await fx.run('create_directory', { path: '.secrets/newdir' }, ctx(true));
  assert.equal(hidden.ok, false);
  assert.equal(calls.length, 2);
  const dotdot = await fx.run('create_directory', { path: 'src/../x' }, ctx(true));
  assert.equal(dotdot.ok, false);
  assert.equal(calls.length, 2);
});

test('越权路径被拒：..、绝对越界、.git/.secrets/node_modules、目录联接', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const outsideAbs = path.join(fx.outside, 'outside.js');
  const cases = [
    ['file_info', { path: '../outside.js' }],
    ['file_info', { path: outsideAbs }],
    ['file_info', { path: 'src/../../outside.js' }],
    ['file_info', { path: '.secrets/token.txt' }],
    ['file_info', { path: '.git/config' }],
    ['file_info', { path: 'node_modules/left-pad/index.js' }],
    ['get_symbols', { path: '.secrets/token.txt' }],
    ['list_directory', { path: '.git' }],
    ['list_directory', { path: '.secrets' }],
    ['list_directory', { path: '../' }],
    ['search_regex', { pattern: 'helper', path: 'node_modules' }],
    ['search_regex', { pattern: 'helper', path: '../' }],
    ['find_symbol', { name: 'helper', path: 'dist' }],
    ['find_references', { name: 'helper', path: '.secrets' }],
    ['project_summary', { path: 'build' }],
    ['dependency_graph', { path: 'node_modules' }],
    ['read_many', { paths: ['../outside.js'] }],
    ['glob_files', { pattern: '../**/*.js' }],
    ['glob_files', { pattern: '**/*.js', path: 'node_modules' }],
  ];
  for (const [tool, arg] of cases) {
    const res = await fx.run(tool, arg);
    assert.equal(res.ok, false, `${tool} ${JSON.stringify(arg)} 应被拒绝，实际：${res.text}`);
    assert.ok(res.text.startsWith('失败：'), res.text);
    assert.ok(res.text.length <= 6000);
  }
  assert.match((await fx.run('list_directory', { path: '.git' })).text, /不支持该路径组件/);
  assert.match((await fx.run('file_info', { path: '../outside.js' })).text, /不允许包含 \.\./);
  assert.match((await fx.run('file_info', { path: outsideAbs })).text, /超出项目目录/);

  if (fx.junction) {
    const throughDir = await fx.run('list_directory', { path: 'linkout' });
    assert.equal(throughDir.ok, false);
    assert.match(throughDir.text, /符号链接|联接/);
    const throughFile = await fx.run('file_info', { path: 'linkout/outside.js' });
    assert.equal(throughFile.ok, false);
    const listed = await fx.run('list_directory', {});
    assert.ok(!listed.text.includes('linkout'));
    const searched = await fx.run('search_regex', { pattern: 'secret', path: '.' });
    assert.equal(searched.ok, true);
    assert.ok(!searched.text.includes('outside.js'));
    const refs = await fx.run('find_references', { name: 'secret', path: '.' });
    assert.equal(refs.ok, true);
    assert.ok(!refs.text.includes('outside.js'));
  }
});

test('get_symbols：JS/TS/Python/C#/C++ 启发式符号与行号；不支持类型报错', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const js = await fx.run('get_symbols', { path: 'src/util.js' });
  assert.equal(js.ok, true, js.text);
  assert.match(js.text, /^1: export function helper$/m);
  assert.match(js.text, /^5: export function helperExtra$/m);
  assert.match(js.text, /^9: export class Widget$/m);
  assert.match(js.text, /^10: constructor constructor$/m);
  assert.match(js.text, /^11: method render$/m);
  assert.match(js.text, /^14: export function makeWidget$/m);
  assert.match(js.text, /^15: export const DEFAULT_NAME$/m);

  const app = await fx.run('get_symbols', { path: 'src/app.js' });
  assert.equal(app.ok, true, app.text);
  assert.match(app.text, /^9: export function main$/m);
  assert.match(app.text, /^13: export class App$/m);
  assert.match(app.text, /^14: method run$/m);
  assert.match(app.text, /^19: export const VERSION$/m);

  const ts = await fx.run('get_symbols', { path: 'src/types.ts' });
  assert.equal(ts.ok, true, ts.text);
  assert.match(ts.text, /^1: export interface User$/m);
  assert.match(ts.text, /^6: export type UserId$/m);
  assert.match(ts.text, /^8: export enum Role$/m);
  assert.match(ts.text, /^10: export function greetUser$/m);
  assert.match(ts.text, /^14: export class BaseService$/m);

  const py = await fx.run('get_symbols', { path: 'py/app.py' });
  assert.equal(py.ok, true, py.text);
  assert.match(py.text, /^6: function run$/m);
  assert.match(py.text, /^9: class Runner$/m);
  assert.match(py.text, /^10: method execute$/m);

  const cs = await fx.run('get_symbols', { path: 'src/Program.cs' });
  assert.equal(cs.ok, true, cs.text);
  assert.match(cs.text, /^5: interface IGreeter$/m);
  assert.match(cs.text, /^10: class Greeter$/m);
  assert.match(cs.text, /^12: method Greet$/m);
  assert.match(cs.text, /^15: enum Mode$/m);

  const cpp = await fx.run('get_symbols', { path: 'src/main.cpp' });
  assert.equal(cpp.ok, true, cpp.text);
  assert.match(cpp.text, /^3: type Engine$/m);
  assert.match(cpp.text, /^12: function main$/m);

  const unsupported = await fx.run('get_symbols', { path: 'package.json' });
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.text, /仅支持/);
  assert.equal((await fx.run('get_symbols', { path: 'src' })).ok, false);
});

test('find_symbol：查找定义位置，区分同名子串，支持 path 限定，最多 40 条', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const helper = await fx.run('find_symbol', { name: 'helper' });
  assert.equal(helper.ok, true, helper.text);
  assert.match(helper.text, /src\/util\.js:1: export function helper/);
  assert.match(helper.text, /py\/util\.py:1: function helper/);
  assert.ok(!helper.text.includes('helperExtra'));
  assert.ok(!helper.text.includes('node_modules'));

  const scoped = await fx.run('find_symbol', { name: 'helper', path: 'py' });
  assert.equal(scoped.ok, true, scoped.text);
  assert.match(scoped.text, /py\/util\.py:1/);
  assert.ok(!scoped.text.includes('src/util.js'));

  const main = await fx.run('find_symbol', { name: 'main' });
  assert.equal(main.ok, true, main.text);
  assert.match(main.text, /src\/app\.js:9: export function main/);
  assert.match(main.text, /src\/main\.cpp:12: function main/);

  const run = await fx.run('find_symbol', { name: 'run' });
  assert.equal(run.ok, true, run.text);
  assert.match(run.text, /src\/app\.js:14: method run/);
  assert.match(run.text, /py\/app\.py:6: function run/);
  assert.match(run.text, /src\/legacy\.cjs:1: export run/);

  const none = await fx.run('find_symbol', { name: 'noSuchSymbol' });
  assert.equal(none.ok, true);
  assert.match(none.text, /未找到/);
  assert.equal((await fx.run('find_symbol', { name: 'a b' })).ok, false);
  assert.equal((await fx.run('find_symbol', {})).ok, false);

  // 40 条上限
  const many = tempProject();
  t.after(() => many.cleanup());
  for (let i = 0; i < 45; i++) write(many.root, `f${i}.js`, `export function dup() { return ${i}; }\n`);
  const capped = await many.run('find_symbol', { name: 'dup' });
  assert.equal(capped.ok, true, capped.text);
  assert.match(capped.text, /40 条/);
  assert.match(capped.text, /上限/);
  assert.equal(capped.text.split('\n').filter(l => /: export function dup$/.test(l)).length, 40);
});

test('find_references：全项目出现位置（词边界），最多 40 条并截断到 6000 字符内', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const res = await fx.run('find_references', { name: 'helper' });
  assert.equal(res.ok, true, res.text);
  assert.match(res.text, /src\/util\.js:1: export function helper\(\) \{/);
  assert.match(res.text, /src\/util\.js:6:   return helper\(\);/);
  assert.match(res.text, /py\/util\.py:1: def helper\(\):/);
  assert.ok(!res.text.includes('src/util.js:5:'), 'helperExtra 不应命中词边界');
  assert.ok(!res.text.includes('node_modules'));
  assert.ok(!res.text.includes('dist/'));
  assert.ok(!res.text.includes('.secrets'));

  const scoped = await fx.run('find_references', { name: 'helper', path: 'py' });
  assert.equal(scoped.ok, true, scoped.text);
  assert.match(scoped.text, /py\/util\.py:1/);
  assert.ok(!scoped.text.includes('src/util.js'));

  const none = await fx.run('find_references', { name: 'zzzNeverThere' });
  assert.equal(none.ok, true);
  assert.match(none.text, /未找到/);

  const many = tempProject();
  t.after(() => many.cleanup());
  for (let i = 0; i < 45; i++) {
    write(many.root, `very-long-file-name-for-references-${String(i).padStart(2, '0')}.js`,
      `const pad = '${'y'.repeat(80)}'; const dup = ${i}; const tail = '${'z'.repeat(80)}';\n`);
  }
  const capped = await many.run('find_references', { name: 'dup' });
  assert.equal(capped.ok, true, capped.text);
  assert.match(capped.text, /40 条/);
  assert.match(capped.text, /上限/);
  assert.ok(capped.text.length <= 6000, `length=${capped.text.length}`);
  assert.ok(capped.text.endsWith('…（已截断）'));
});

test('project_summary：扩展名统计、顶层目录、配置检测与摘录，输出 ≤6000 字符', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const res = await fx.run('project_summary', {});
  assert.equal(res.ok, true, res.text);
  assert.ok(res.text.length <= 6000, `length=${res.text.length}`);
  assert.match(res.text, /文件：\d+ 个，共 [\d.]+ (?:B|KB|MB)/);
  assert.match(res.text, /\.js: 4 个/);
  assert.match(res.text, /\.py: 5 个/);
  assert.match(res.text, /顶层目录：py, src/);
  assert.ok(!res.text.includes('node_modules'));
  assert.ok(!res.text.includes('.secrets'));
  assert.ok(!res.text.includes('linkout'));
  assert.match(res.text, /package\.json：.*name=demo-app/);
  assert.match(res.text, /version=1\.0\.0/);
  assert.match(res.text, /scripts\(2\)=start,test/);
  assert.match(res.text, /pyproject\.toml：.*name=demo-py/);
  assert.match(res.text, /requires-python=>=3\.10/);
  assert.match(res.text, /dependencies=2/);
  assert.match(res.text, /src\/Demo\.csproj：.*Sdk=Microsoft\.NET\.Sdk/);
  assert.match(res.text, /TargetFramework=net8\.0/);
  assert.match(res.text, /PackageReference\(1\)=Newtonsoft\.Json/);

  const sub = await fx.run('project_summary', { path: 'py' });
  assert.equal(sub.ok, true, sub.text);
  assert.match(sub.text, /项目摘要：py/);
  assert.match(sub.text, /顶层目录：pkg/);
  assert.match(sub.text, /未检测到 package\.json/);
});

test('dependency_graph：解析 JS/TS/Python 内部依赖边并忽略外部包/排除目录', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const res = await fx.run('dependency_graph', {});
  assert.equal(res.ok, true, res.text);
  assert.ok(res.text.length <= 6000);
  for (const edge of [
    'src/app.js -> src/lib/helper.js',
    'src/app.js -> src/util.js',
    'src/app.js -> src/legacy.cjs',
    'src/app.js -> src/lazy.js',
    'src/lib/helper.js -> src/util.js',
    'py/app.py -> py/helper_py.py',
    'py/app.py -> py/util.py',
    'py/app.py -> py/pkg/mod.py',
  ]) assert.ok(res.text.includes(edge), `缺少边：${edge}\n${res.text}`);
  for (const unwanted of ['node:fs', 'node:path', 'left-pad', 'json', 'node_modules', 'dist/', 'build/', 'outside.js']) {
    assert.ok(!res.text.includes(unwanted), `不应出现：${unwanted}`);
  }
  assert.match(res.text, /内部依赖边 8 条/);

  const single = await fx.run('dependency_graph', { path: 'src/app.js' });
  assert.equal(single.ok, true, single.text);
  assert.match(single.text, /src\/app\.js -> src\/lib\/helper\.js/);
  assert.ok(!single.text.includes('src/lib/helper.js -> src/util.js'));

  const pyOnly = await fx.run('dependency_graph', { path: 'py' });
  assert.equal(pyOnly.ok, true, pyOnly.text);
  assert.match(pyOnly.text, /py\/app\.py -> py\/pkg\/mod\.py/);
  assert.ok(!pyOnly.text.includes('src/'));

  assert.equal((await fx.run('dependency_graph', { path: 'src/Program.cs' })).ok, false);
  assert.equal((await fx.run('dependency_graph', { path: 'package.json' })).ok, false);
});

test('上限：search_regex 超 16M 字符报错，dependency_graph 最多 200 条边', async (t) => {
  const files = {};
  for (let i = 0; i < 17; i++) files[`seg${i}.txt`] = 'a'.repeat(1_000_000);
  const fx = tempProject(files);
  t.after(() => fx.cleanup());
  const over = await fx.run('search_regex', { pattern: 'zzz', path: '.' });
  assert.equal(over.ok, false);
  assert.match(over.text, /1600 万字符/);

  const graph = tempProject({});
  t.after(() => graph.cleanup());
  const lines = [];
  for (let i = 0; i < 210; i++) {
    write(graph.root, `targets/t${i}.js`, `export const t${i} = ${i};\n`);
    lines.push(`import { t${i} } from './targets/t${i}.js';`);
  }
  write(graph.root, 'hub.js', lines.join('\n') + '\n');
  const edges = await graph.run('dependency_graph', {});
  assert.equal(edges.ok, true, edges.text);
  assert.match(edges.text, /200 条/);
  assert.match(edges.text, /200 条上限/);
  assert.equal(edges.text.split('\n').filter(l => l.includes('hub.js -> targets/')).length, 200);
  assert.ok(edges.text.length <= 6000);
});

test('rawArg 支持 JSON 字符串/单路径/单查询/数组，坏 JSON 与未知工具返回 ok:false', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const viaPath = await fx.tools.execute('file_info', 'src/util.js', { signal: fx.signal });
  assert.equal(viaPath.ok, true, viaPath.text);
  assert.match(viaPath.text, /SHA256/);

  const viaPattern = await fx.tools.execute('search_regex', 'greet\\(', { signal: fx.signal });
  assert.equal(viaPattern.ok, true, viaPattern.text);
  assert.match(viaPattern.text, /py\/helper_py\.py:1:/);

  const viaName = await fx.tools.execute('find_symbol', 'main', { signal: fx.signal });
  assert.equal(viaName.ok, true, viaName.text);
  assert.match(viaName.text, /src\/app\.js:9: export function main/);

  const badJson = await fx.tools.execute('file_info', '{bad', { signal: fx.signal });
  assert.equal(badJson.ok, false);
  assert.match(badJson.text, /^失败：/);
  assert.match(badJson.text, /JSON/);

  const badType = await fx.tools.execute('list_directory', '"src"', { signal: fx.signal });
  assert.equal(badType.ok, false);

  const unknown = await fx.tools.execute('no_such_tool', '{}', { signal: fx.signal });
  assert.equal(unknown.ok, false);
  assert.match(unknown.text, /^失败：/);
  assert.match(unknown.text, /未注册/);

  const empty = await fx.tools.execute('list_directory', '', { signal: fx.signal });
  assert.equal(empty.ok, true, empty.text);
  assert.match(empty.text, /package\.json/);
});

test('AbortError 向外抛出而不是被吞成 ok:false', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    fx.tools.execute('list_directory', '{}', { signal: ac.signal }),
    e => e && e.name === 'AbortError',
  );
});

test('所有成功返回 text ≤6000 字符且为字符串', async (t) => {
  const fx = fixture();
  t.after(() => fx.cleanup());
  const calls = [
    ['list_directory', {}],
    ['glob_files', { pattern: '**/*.js' }],
    ['search_regex', { pattern: 'helper' }],
    ['read_many', { paths: ['src/util.js', 'src/app.js', 'py/app.py', 'src/lib/helper.js', 'src/types.ts', 'py/pkg/mod.py', 'src/Program.cs', 'src/main.cpp'] }],
    ['file_info', { path: 'src/util.js' }],
    ['get_symbols', { path: 'src/util.js' }],
    ['find_symbol', { name: 'helper' }],
    ['find_references', { name: 'helper' }],
    ['project_summary', {}],
    ['dependency_graph', {}],
  ];
  for (const [tool, arg] of calls) {
    const res = await fx.run(tool, arg);
    assert.equal(res.ok, true, `${tool}: ${res.text}`);
    assert.equal(typeof res.text, 'string');
    assert.ok(res.text.length <= 6000, `${tool} length=${res.text.length}`);
  }
});
