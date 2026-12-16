import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defs, createTools } from '../build-tools.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeProject(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'boethos-build-'));
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(root, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
  const tools = createTools({ root, workspace: root });
  const run = (name, arg = {}, confirm) => {
    const ctx = {
      signal: new AbortController().signal,
      confirm: confirm ?? (async () => true),
    };
    return tools.execute(name, typeof arg === 'string' ? arg : JSON.stringify(arg), ctx);
  };
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  return { root, tools, run, cleanup };
}

const BASE_FILES = {
  'package.json': JSON.stringify({
    name: 'build-tools-fixture',
    version: '1.0.0',
    private: true,
    type: 'module',
    scripts: { build: 'node build.mjs', test: 'node --test sample.test.mjs' },
  }, null, 2),
  'boethos.build.json': JSON.stringify({
    build: ['node', 'build.mjs'],
    test: ['node', '--test', 'sample.test.mjs'],
  }, null, 2),
  'build.mjs': "console.log('build start');\nconsole.log('build ok');\n",
  'sample.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
test('sample passes', () => { assert.equal(1 + 1, 2); });
`,
};

test('defs 导出 9 个工具及权限元数据', () => {
  const names = defs.map((d) => d.name).sort();
  assert.deepEqual(names, [
    'cancel_build', 'detect_project', 'get_process_status', 'parse_errors',
    'read_build_log', 'run_build_managed', 'run_lint', 'run_tests_managed', 'run_typecheck',
  ]);
  for (const d of defs) {
    assert.equal(typeof d.desc, 'string');
    assert.ok(d.desc.length > 0);
    assert.equal(typeof d.arg, 'string');
    assert.ok(['read', 'exec'].includes(d.perm));
    assert.equal(typeof d.risky, 'boolean');
    assert.equal(typeof d.pack, 'string');
  }
  const byName = Object.fromEntries(defs.map((d) => [d.name, d]));
  for (const n of ['run_build_managed', 'run_tests_managed', 'run_lint', 'run_typecheck']) {
    assert.equal(byName[n].perm, 'exec');
    assert.equal(byName[n].risky, true);
  }
  for (const n of ['detect_project', 'parse_errors', 'read_build_log', 'get_process_status', 'cancel_build']) {
    assert.equal(byName[n].perm, 'read');
    assert.equal(byName[n].risky, false);
  }
});

test('detect_project 检测类型、建议命令与 boethos.build.json 配置状态', async (t) => {
  const fx = makeProject(BASE_FILES);
  t.after(fx.cleanup);
  const r = await fx.run('detect_project', {});
  assert.equal(r.ok, true, r.text);
  assert.ok(r.text.length <= 6000);
  assert.ok(r.types.includes('node'));
  assert.equal(r.type, 'node');
  assert.equal(r.hasConfig, true);
  assert.deepEqual(r.configKeys.sort(), ['build', 'test']);
  assert.match(r.text, /项目类型：node/);
  assert.match(r.text, /boethos\.build\.json：已配置/);
  assert.equal(r.suggestions.build.command, 'node build.mjs');
  assert.equal(r.suggestions.build.source, 'boethos.build.json:build');
  assert.equal(r.suggestions.test.command, 'node --test sample.test.mjs');
  assert.match(r.text, /lint:/);

  // 无配置的 Python 项目：有 pytest 建议、无默认构建、明确未配置
  const py = makeProject({
    'pyproject.toml': '[project]\nname = "demo"\nversion = "0.1.0"\n',
    'tests/test_demo.py': 'def test_ok():\n    assert True\n',
  });
  t.after(py.cleanup);
  const pr = await py.run('detect_project');
  assert.equal(pr.ok, true, pr.text);
  assert.ok(pr.types.includes('python'));
  assert.equal(pr.hasConfig, false);
  assert.match(pr.text, /boethos\.build\.json：未配置/);
  assert.equal(pr.suggestions.test.command, 'python -m pytest -q');
  assert.match(pr.suggestions.build.error, /没有默认构建/);
  assert.equal(pr.suggestions.lint.command, 'python -m ruff check .');
  assert.equal(pr.suggestions.typecheck.command, 'python -m mypy .');

  // 同时覆盖其余项目类型
  const multi = makeProject({
    'package.json': '{}',
    'pyproject.toml': '',
    'App.csproj': '<Project />',
    'CMakeLists.txt': 'cmake_minimum_required(VERSION 3.20)\n',
    'go.mod': 'module demo\n',
    'Cargo.toml': '[package]\nname = "demo"\n',
    'ProjectSettings/ProjectVersion.txt': 'm_EditorVersion: 6000.0.0f1\n',
    'Game.uproject': '{}',
  });
  t.after(multi.cleanup);
  const mr = await multi.run('detect_project');
  assert.equal(mr.ok, true, mr.text);
  for (const type of ['node', 'python', 'dotnet', 'cmake', 'go', 'rust', 'unity', 'unreal']) {
    assert.ok(mr.types.includes(type), `缺少 ${type}: ${mr.types}`);
  }
  assert.ok(mr.text.length <= 6000);
});

test('run_build_managed 成功：确认展示命令与 cwd，日志落盘，状态可查', async (t) => {
  const fx = makeProject(BASE_FILES);
  t.after(fx.cleanup);
  const confirms = [];
  const r = await fx.run('run_build_managed', { timeoutMs: 30000 }, async (name, preview, reason) => {
    confirms.push({ name, preview, reason });
    return true;
  });
  assert.equal(r.ok, true, r.text);
  assert.equal(r.status, 'ok');
  assert.equal(r.exitCode, 0);
  assert.match(r.jobId, /^[a-f0-9]{8}$/);
  assert.match(r.text, /构建成功/);
  assert.match(r.text, /build ok/);
  assert.ok(r.text.length <= 6000);
  assert.equal(confirms.length, 1);
  assert.equal(confirms[0].name, 'run_build_managed');
  assert.match(confirms[0].preview, /node build\.mjs/);
  assert.ok(confirms[0].preview.includes(fx.root));
  assert.ok(confirms[0].reason.length > 0);

  const logPath = path.join(fx.root, '.boethos-logs', `${r.jobId}.log`);
  assert.equal(r.logPath, logPath);
  assert.ok(fs.existsSync(logPath));
  assert.match(fs.readFileSync(logPath, 'utf8'), /build ok/);

  const log = await fx.run('read_build_log', { jobId: r.jobId });
  assert.equal(log.ok, true, log.text);
  assert.match(log.text, /build start/);
  assert.match(log.text, /build ok/);
  assert.equal(log.total, fs.readFileSync(logPath, 'utf8').length);
  assert.equal(log.hasMore, false);
  assert.ok(log.text.length <= 6000);

  const list = await fx.run('get_process_status', {});
  assert.equal(list.ok, true);
  assert.equal(list.jobs.length, 1);
  assert.equal(list.jobs[0].id, r.jobId);
  assert.equal(list.jobs[0].status, 'ok');
  assert.match(list.text, /命令=node build\.mjs/);
  assert.match(list.text, /耗时=\d+ms/);
  assert.ok(list.jobs[0].started);

  const detail = await fx.run('get_process_status', { jobId: r.jobId });
  assert.equal(detail.ok, true, detail.text);
  assert.equal(detail.status, 'ok');
  assert.equal(detail.exitCode, 0);
  assert.match(detail.text, /日志末尾/);
  assert.match(detail.text, /build ok/);
  assert.ok(detail.text.length <= 6000);

  // 未知工具 / 未知任务
  assert.equal((await fx.run('no_such_tool', {})).ok, false);
  assert.equal((await fx.run('get_process_status', { jobId: 'deadbeef' })).ok, false);
});

test('run_build_managed 失败：退出码非 0 → ok:false、jobId、日志摘要与 parse_errors(jobId)', async (t) => {
  const fx = makeProject({
    'boethos.build.json': JSON.stringify({ build: ['node', 'build-fail.mjs'] }),
    'build-fail.mjs': `console.log('compiling...');
console.error("src/app.ts(12,3): error TS2322: Type 'string' is not assignable to type 'number'.");
process.exit(2);
`,
  });
  t.after(fx.cleanup);
  const r = await fx.run('run_build_managed', {});
  assert.equal(r.ok, false, r.text);
  assert.equal(r.status, 'failed');
  assert.equal(r.exitCode, 2);
  assert.match(r.text, /^失败：构建未通过/);
  assert.ok(r.text.includes(r.jobId));
  assert.match(r.text, /TS2322/);
  assert.ok(r.text.length <= 6000);

  const status = await fx.run('get_process_status', { jobId: r.jobId });
  assert.equal(status.ok, true);
  assert.equal(status.status, 'failed');
  assert.equal(status.exitCode, 2);

  const parsed = await fx.run('parse_errors', { jobId: r.jobId });
  assert.equal(parsed.ok, true, parsed.text);
  const err = parsed.errors.find((e) => e.code === 'TS2322');
  assert.ok(err, parsed.text);
  assert.equal(err.kind, 'typescript');
  assert.equal(err.file, 'src/app.ts');
  assert.equal(err.line, 12);
  assert.equal(err.column, 3);
  assert.match(parsed.text, /TS2322/);
  assert.equal(parsed.total, 1);

  // 模型传入命令不被接受，且不触发确认
  let confirmed = false;
  const bad = await fx.run('run_build_managed', { command: 'node -e "evil"' }, async () => { confirmed = true; return true; });
  assert.equal(bad.ok, false);
  assert.match(bad.text, /不接受参数/);
  assert.equal(confirmed, false);
  const badTimeout = await fx.run('run_build_managed', { timeoutMs: 500 }, async () => { confirmed = true; return true; });
  assert.equal(badTimeout.ok, false);
  assert.match(badTimeout.text, /timeoutMs/);
  assert.equal(confirmed, false);
  assert.equal((await fx.run('get_process_status', {})).jobs.length, 1);

  // 无可用命令时明确失败，且不确认、不建任务
  const empty = makeProject({});
  t.after(empty.cleanup);
  let confirmedEmpty = false;
  const none = await empty.run('run_build_managed', {}, async () => { confirmedEmpty = true; return true; });
  assert.equal(none.ok, false);
  assert.match(none.text, /无法自动检测构建命令/);
  assert.equal(confirmedEmpty, false);
  assert.equal((await empty.run('get_process_status', {})).jobs.length, 0);
});

test('run_tests_managed 通过并记录日志', async (t) => {
  const fx = makeProject(BASE_FILES);
  t.after(fx.cleanup);
  const r = await fx.run('run_tests_managed', { timeoutMs: 60000 });
  assert.equal(r.ok, true, r.text);
  assert.equal(r.status, 'ok');
  assert.equal(r.exitCode, 0);
  assert.match(r.text, /测试成功/);
  assert.match(r.text, /sample passes|pass 1/);
  assert.ok(r.text.length <= 6000);
  const log = await fx.run('read_build_log', { jobId: r.jobId });
  assert.equal(log.ok, true);
  assert.match(log.text, /sample passes|pass 1/);
  const detail = await fx.run('get_process_status', { jobId: r.jobId });
  assert.equal(detail.status, 'ok');
  assert.match(detail.text, /run_tests_managed/);
});

test('run_lint / run_typecheck：配置与环境变量覆盖、拒绝元字符、无法自动检测明确失败', async (t) => {
  // 配置文件配置 lint（无环境变量时优先于自动检测）
  const fx = makeProject({
    'boethos.build.json': JSON.stringify({ lint: ['node', 'lint.mjs'] }),
    'lint.mjs': "console.log('lint ok');\n",
  });
  t.after(fx.cleanup);
  const prevLint = process.env.BOETHOS_LINT_CMD;
  const prevType = process.env.BOETHOS_TYPECHECK_CMD;
  t.after(() => {
    if (prevLint === undefined) delete process.env.BOETHOS_LINT_CMD; else process.env.BOETHOS_LINT_CMD = prevLint;
    if (prevType === undefined) delete process.env.BOETHOS_TYPECHECK_CMD; else process.env.BOETHOS_TYPECHECK_CMD = prevType;
  });
  delete process.env.BOETHOS_LINT_CMD;
  delete process.env.BOETHOS_TYPECHECK_CMD;
  const lint = await fx.run('run_lint', {});
  assert.equal(lint.ok, true, lint.text);
  assert.equal(lint.status, 'ok');
  assert.equal(lint.source, 'boethos.build.json:lint');
  assert.match(lint.text, /lint ok/);

  // 环境变量优先于 boethos.build.json
  fs.writeFileSync(path.join(fx.root, 'lint-env.mjs'), "console.log('lint env ok');\n");
  process.env.BOETHOS_LINT_CMD = 'node lint-env.mjs';
  const override = await fx.run('run_lint', {});
  assert.equal(override.ok, true, override.text);
  assert.equal(override.source, '环境变量 BOETHOS_LINT_CMD');
  assert.match(override.text, /lint env ok/);
  delete process.env.BOETHOS_LINT_CMD;

  // 环境变量来源（项目无 boethos.build.json）
  const envFx = makeProject({
    'typecheck.mjs': "console.log('typecheck ok');\n",
    'lint.mjs': "console.log('lint ok');\n",
  });
  t.after(envFx.cleanup);
  process.env.BOETHOS_TYPECHECK_CMD = 'node typecheck.mjs';
  const tc = await envFx.run('run_typecheck', {});
  assert.equal(tc.ok, true, tc.text);
  assert.equal(tc.source, '环境变量 BOETHOS_TYPECHECK_CMD');
  assert.match(tc.text, /typecheck ok/);

  // 字符串形式支持简单引号
  process.env.BOETHOS_LINT_CMD = 'node "lint.mjs"';
  const quoted = await envFx.run('run_lint', {});
  assert.equal(quoted.ok, true, quoted.text);
  assert.match(quoted.text, /lint ok/);

  // 拒绝含元字符的环境变量配置（不执行、不确认）
  process.env.BOETHOS_LINT_CMD = 'node lint.mjs && calc';
  let confirmed = false;
  const evil = await envFx.run('run_lint', {}, async () => { confirmed = true; return true; });
  assert.equal(evil.ok, false);
  assert.match(evil.text, /元字符/);
  assert.equal(confirmed, false);

  // 拒绝非白名单首参数
  process.env.BOETHOS_LINT_CMD = 'powershell -c whoami';
  const notAllowed = await envFx.run('run_lint', {}, async () => { confirmed = true; return true; });
  assert.equal(notAllowed.ok, false);
  assert.match(notAllowed.text, /白名单/);
  assert.equal(confirmed, false);
  delete process.env.BOETHOS_LINT_CMD;
  delete process.env.BOETHOS_TYPECHECK_CMD;

  // 空项目（无配置、无检测信号）：明确失败且不确认
  const bare = makeProject({});
  t.after(bare.cleanup);
  let bareConfirmed = false;
  const noLint = await bare.run('run_lint', {}, async () => { bareConfirmed = true; return true; });
  assert.equal(noLint.ok, false);
  assert.match(noLint.text, /无法自动检测 lint 命令/);
  const noTc = await bare.run('run_typecheck', {}, async () => { bareConfirmed = true; return true; });
  assert.equal(noTc.ok, false);
  assert.match(noTc.text, /无法自动检测 typecheck 命令/);
  assert.equal(bareConfirmed, false);
});

test('parse_errors 解析 JS / Python / C# / C++ / TS，去重并限制 ≤40 条与 4000 字符输入', async (t) => {
  const fx = makeProject({});
  t.after(fx.cleanup);

  const jsSample = `D:\\demo\\app.mjs:3
  const x = ;
            ^

SyntaxError: Unexpected token ';'
    at wrapSafe (node:internal/modules/cjs/loader:1281:20)
    at file:///D:/demo/app.mjs:3:11
Error: boom
    at Object.<anonymous> (D:\\demo\\index.mjs:7:9)
`;
  const pySample = `Traceback (most recent call last):
  File "app.py", line 12, in <module>
    main()
  File "app.py", line 8, in main
    1 / 0
    ~~^~~
ZeroDivisionError: division by zero
`;
  const csSample = "Program.cs(12,5): error CS1002: ; expected [D:\\proj\\proj.csproj]\n";
  const tsSample = "src/app.ts(4,7): error TS2322: Type 'string' is not assignable to type 'number'.\n";
  const cppSample = "src/main.cpp:10:5: error: 'x' was not declared in this scope\n";

  const js = await fx.run('parse_errors', { text: jsSample });
  assert.equal(js.ok, true, js.text);
  const syntax = js.errors.find((e) => e.type === 'SyntaxError');
  assert.ok(syntax, js.text);
  assert.equal(syntax.kind, 'node');
  assert.match(syntax.file, /app\.mjs$/);
  assert.equal(syntax.line, 3);
  assert.equal(syntax.column, 11);
  assert.match(syntax.message, /Unexpected token/);
  const generic = js.errors.find((e) => e.type === 'Error' && e.message === 'boom');
  assert.ok(generic, js.text);
  assert.match(generic.file, /index\.mjs$/);
  assert.equal(generic.line, 7);
  assert.equal(generic.column, 9);
  assert.match(js.text, /\[node\]/);
  assert.match(js.text, /SyntaxError/);

  const py = await fx.run('parse_errors', { text: pySample });
  assert.equal(py.ok, true, py.text);
  assert.equal(py.errors.length, 1, py.text);
  assert.equal(py.errors[0].kind, 'python');
  assert.equal(py.errors[0].type, 'ZeroDivisionError');
  assert.equal(py.errors[0].file, 'app.py');
  assert.equal(py.errors[0].line, 8);
  assert.match(py.errors[0].message, /division by zero/);
  assert.match(py.text, /ZeroDivisionError: division by zero/);

  const cs = await fx.run('parse_errors', { text: csSample });
  assert.equal(cs.ok, true, cs.text);
  assert.equal(cs.errors.length, 1);
  assert.equal(cs.errors[0].kind, 'csharp');
  assert.equal(cs.errors[0].code, 'CS1002');
  assert.equal(cs.errors[0].file, 'Program.cs');
  assert.equal(cs.errors[0].line, 12);
  assert.equal(cs.errors[0].column, 5);
  assert.equal(cs.errors[0].message, '; expected');
  assert.match(cs.text, /CS1002: ; expected/);

  const combined = await fx.run('parse_errors', { text: [tsSample, cppSample, csSample, csSample].join('') });
  assert.equal(combined.ok, true, combined.text);
  assert.equal(combined.total, 3, combined.text); // CS1002 重复行被去重
  const ts = combined.errors.find((e) => e.code === 'TS2322');
  assert.equal(ts.kind, 'typescript');
  assert.equal(ts.file, 'src/app.ts');
  assert.equal(ts.line, 4);
  assert.equal(ts.column, 7);
  const cpp = combined.errors.find((e) => e.kind === 'cpp');
  assert.ok(cpp, combined.text);
  assert.equal(cpp.file, 'src/main.cpp');
  assert.equal(cpp.line, 10);
  assert.equal(cpp.column, 5);
  assert.ok(combined.text.length <= 6000);

  // 纯文本 rawArg（非 JSON）也能解析
  const raw = await fx.run('parse_errors', 'Program.cs(1,1): error CS0103: The name does not exist');
  assert.equal(raw.ok, true, raw.text);
  assert.equal(raw.errors[0].code, 'CS0103');

  // 重复错误去重
  const dupJs = `Error: same\n    at file:///D:/x/dup.mjs:2:3\nError: same\n    at file:///D:/x/dup.mjs:2:3\n`;
  const dup = await fx.run('parse_errors', { text: dupJs });
  assert.equal(dup.ok, true);
  assert.equal(dup.errors.length, 1);
  assert.equal(dup.total, 1);

  // 超过 40 条只返回 40 条，total 记录去重后的数量
  const many = Array.from({ length: 45 }, (_, i) => `File${i}.cs(${i + 1},1): error CS10${String(i).padStart(2, '0')}: msg ${i}`).join('\n');
  const capped = await fx.run('parse_errors', { text: many });
  assert.equal(capped.ok, true, capped.text);
  assert.equal(capped.errors.length, 40);
  assert.equal(capped.total, 45);
  assert.match(capped.text, /仅返回前 40 条/);
  assert.ok(capped.text.length <= 6000);

  // 输入上限 4000 字符 & 无错误文本
  const tooLong = await fx.run('parse_errors', { text: 'x'.repeat(4001) });
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.text, /4000/);
  const none = await fx.run('parse_errors', {});
  assert.equal(none.ok, false);
  const clean = await fx.run('parse_errors', { text: 'hello world\nnothing wrong here' });
  assert.equal(clean.ok, true);
  assert.equal(clean.errors.length, 0);
  assert.match(clean.text, /未解析到/);
});

test('read_build_log 分页每页 ≤6000 字符，offset 边界校验', async (t) => {
  const fx = makeProject({
    'boethos.build.json': JSON.stringify({ build: ['node', 'long.mjs'] }),
    'long.mjs': `let out = '';
for (let i = 0; i < 260; i++) out += 'line-' + String(i).padStart(4, '0') + ' ' + 'x'.repeat(50) + '\\n';
process.stdout.write(out);
`,
  });
  t.after(fx.cleanup);
  const r = await fx.run('run_build_managed', {});
  assert.equal(r.ok, true, r.text);
  let offset = 0;
  let pages = 0;
  let all = '';
  for (;;) {
    const p = await fx.run('read_build_log', { jobId: r.jobId, offset });
    assert.equal(p.ok, true, p.text);
    assert.ok(p.text.length <= 6000, `页面过长 ${p.text.length}`);
    pages++;
    all += p.text;
    if (!p.hasMore) break;
    assert.ok(p.nextOffset > offset);
    offset = p.nextOffset;
    assert.ok(pages < 10, '分页次数异常');
  }
  assert.ok(pages >= 2, `期望多页，实际 ${pages}`);
  assert.match(all, /line-0000/);
  assert.match(all, /line-0259/);
  const badOffset = await fx.run('read_build_log', { jobId: r.jobId, offset: 10_000_000 });
  assert.equal(badOffset.ok, false);
  const negOffset = await fx.run('read_build_log', { jobId: r.jobId, offset: -1 });
  assert.equal(negOffset.ok, false);
  const noJob = await fx.run('read_build_log', { jobId: 'nope' });
  assert.equal(noJob.ok, false);
  const noArg = await fx.run('read_build_log', {});
  assert.equal(noArg.ok, false);
});

test('cancel_build 终止子进程树并标记 cancelled', async (t) => {
  const fx = makeProject({
    'boethos.build.json': JSON.stringify({ build: ['node', 'slow.mjs'] }),
    'slow.mjs': `import fs from 'node:fs';
fs.writeFileSync('pid.txt', String(process.pid) + '\\n');
console.log('slow started');
setTimeout(() => { console.log('slow finished'); }, 5000);
`,
  });
  t.after(fx.cleanup);
  let jobId = null;
  t.after(async () => {
    if (jobId) {
      try { await fx.run('cancel_build', { jobId }); } catch { /* ignore */ }
    }
  });

  const started = Date.now();
  const buildPromise = fx.run('run_build_managed', {}, async () => true);
  let running = null;
  for (let i = 0; i < 100; i++) {
    const list = await fx.run('get_process_status', {});
    if (list.ok) running = list.jobs.find((j) => j.status === 'running');
    if (running && fs.existsSync(path.join(fx.root, 'pid.txt'))) break;
    await sleep(50);
  }
  assert.ok(running, '未观察到 running 任务');
  jobId = running.id;
  assert.match(running.command, /node slow\.mjs/);
  assert.ok(running.started);
  assert.ok(Number.isInteger(running.durationMs) && running.durationMs >= 0);

  const cancel = await fx.run('cancel_build', { jobId });
  assert.equal(cancel.ok, true, cancel.text);
  assert.equal(cancel.status, 'cancelled');
  assert.equal(cancel.jobId, jobId);

  const result = await buildPromise;
  assert.equal(result.ok, false, result.text);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.jobId, jobId);
  assert.match(result.text, /已取消/);
  assert.ok(Date.now() - started < 4500, '取消应快速结束而不是等满 5 秒');

  const status = await fx.run('get_process_status', { jobId });
  assert.equal(status.ok, true, status.text);
  assert.equal(status.status, 'cancelled');
  assert.match(status.text, /状态：cancelled/);

  const log = await fx.run('read_build_log', { jobId });
  assert.equal(log.ok, true);
  assert.match(log.text, /slow started/);
  assert.doesNotMatch(log.text, /slow finished/);

  // 子进程应已退出
  const pid = Number(fs.readFileSync(path.join(fx.root, 'pid.txt'), 'utf8').trim());
  assert.ok(Number.isInteger(pid) && pid > 0);
  let alive = true;
  for (let i = 0; i < 40; i++) {
    try { process.kill(pid, 0); } catch { alive = false; break; }
    await sleep(50);
  }
  assert.equal(alive, false, `子进程 ${pid} 仍在运行`);

  // 已结束的任务再次取消 → 明确失败
  const again = await fx.run('cancel_build', { jobId });
  assert.equal(again.ok, false);
  assert.match(again.text, /已结束/);
  assert.equal((await fx.run('cancel_build', {})).ok, false);
  jobId = null;
});

test('超时：超过 timeoutMs 终止子进程并标记 timeout', async (t) => {
  const fx = makeProject({
    'boethos.build.json': JSON.stringify({ build: ['node', 'slow.mjs'] }),
    'slow.mjs': `import fs from 'node:fs';
fs.writeFileSync('pid.txt', String(process.pid) + '\\n');
console.log('slow started');
setTimeout(() => console.log('slow finished'), 5000);
`,
  });
  t.after(fx.cleanup);
  const t0 = Date.now();
  const r = await fx.run('run_build_managed', { timeoutMs: 1000 });
  assert.equal(r.ok, false, r.text);
  assert.equal(r.status, 'timeout');
  assert.match(r.text, /构建超时/);
  assert.match(r.text, /状态=timeout/);
  assert.ok(Date.now() - t0 < 4500, '超时应在约 1 秒内结束');
  const status = await fx.run('get_process_status', { jobId: r.jobId });
  assert.equal(status.ok, true);
  assert.equal(status.status, 'timeout');
  const pid = Number(fs.readFileSync(path.join(fx.root, 'pid.txt'), 'utf8').trim());
  let alive = true;
  for (let i = 0; i < 40; i++) {
    try { process.kill(pid, 0); } catch { alive = false; break; }
    await sleep(50);
  }
  assert.equal(alive, false, `超时后子进程 ${pid} 仍在运行`);
});

test('npm 自动检测（本机存在 npm-cli.js 时实测，不联网）', async (t) => {
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!fs.existsSync(npmCli)) {
    t.skip('本机未找到 npm-cli.js，跳过 npm 自动检测实测');
    return;
  }
  const fx = makeProject({
    'package.json': JSON.stringify({ name: 'npm-fixture', version: '1.0.0', private: true, scripts: { build: 'node build.mjs' } }),
    'build.mjs': "console.log('npm auto build ok');\n",
  });
  t.after(fx.cleanup);
  const r = await fx.run('run_build_managed', { timeoutMs: 60000 });
  assert.equal(r.ok, true, r.text);
  assert.equal(r.status, 'ok');
  assert.match(r.source, /自动检测：package\.json scripts\.build/);
  assert.match(r.source, /npm run build/);
  assert.match(r.text, /npm auto build ok/);
  const log = await fx.run('read_build_log', { jobId: r.jobId });
  assert.equal(log.ok, true);
  assert.match(log.text, /npm auto build ok/);
});

test('confirm=false 拒绝执行：所有 run_* 返回固定文本且无副作用', async (t) => {
  const files = {
    'boethos.build.json': JSON.stringify({
      build: ['node', 'b.mjs'],
      test: ['node', 't.mjs'],
      lint: ['node', 'l.mjs'],
      typecheck: ['node', 'tc.mjs'],
    }),
    'b.mjs': "import fs from 'node:fs'; fs.writeFileSync('b.ran', '1');\n",
    't.mjs': "import fs from 'node:fs'; fs.writeFileSync('t.ran', '1');\n",
    'l.mjs': "import fs from 'node:fs'; fs.writeFileSync('l.ran', '1');\n",
    'tc.mjs': "import fs from 'node:fs'; fs.writeFileSync('tc.ran', '1');\n",
  };
  const fx = makeProject(files);
  t.after(fx.cleanup);
  const cases = [
    ['run_build_managed', 'b.ran', 'node b.mjs'],
    ['run_tests_managed', 't.ran', 'node t.mjs'],
    ['run_lint', 'l.ran', 'node l.mjs'],
    ['run_typecheck', 'tc.ran', 'node tc.mjs'],
  ];
  for (const [tool, marker, cmd] of cases) {
    const calls = [];
    const r = await fx.run(tool, {}, async (name, preview, reason) => {
      calls.push({ name, preview, reason });
      return false;
    });
    assert.equal(r.ok, false, tool);
    assert.equal(r.text, '用户拒绝执行或后台无法确认', tool);
    assert.equal(calls.length, 1, tool);
    assert.equal(calls[0].name, tool);
    assert.ok(calls[0].preview.includes(cmd), `${tool} preview 缺命令`);
    assert.ok(calls[0].preview.includes(fx.root), `${tool} preview 缺 cwd`);
    assert.ok(calls[0].reason.length > 0);
    assert.equal(fs.existsSync(path.join(fx.root, marker)), false, `${tool} 不应执行`);
  }
  const list = await fx.run('get_process_status', {});
  assert.equal(list.ok, true);
  assert.equal(list.jobs.length, 0);
  assert.equal(fs.existsSync(path.join(fx.root, '.boethos-logs')), false);

  // 没有 confirm 回调（后台无法确认）同样拒绝
  const noConfirm = await fx.tools.execute('run_build_managed', '{}', { signal: new AbortController().signal });
  assert.equal(noConfirm.ok, false);
  assert.equal(noConfirm.text, '用户拒绝执行或后台无法确认');
  assert.equal(fs.existsSync(path.join(fx.root, 'b.ran')), false);
});
