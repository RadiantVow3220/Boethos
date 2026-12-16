import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createTools, defs } from '../checkpoint-tools.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');

function tmpDir(t, prefix = 'boethos-cp-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 清理失败不影响测试结论 */ }
  });
  return dir;
}

// 临时项目：src/a.txt 当前内容 == after；.boethos-history 按 coding-tools 真实格式写入。
function checkpointFixture(t) {
  const root = tmpDir(t);
  fs.mkdirSync(path.join(root, 'src'));
  const target = path.join(root, 'src', 'a.txt');
  const before = 'line1\nline2\n';
  const after = 'line1\nline2 changed\nline3\n';
  fs.writeFileSync(target, after);
  const history = path.join(root, '.boethos-history');
  fs.mkdirSync(history);
  const tools = createTools({ root, workspace: root });
  const defaultDiff = 'src/a.txt\n@@ 行 2 @@\n- line2\n+ line2 changed\n+ line3';
  function writeCheckpoint(options = {}) {
    const id = options.id ?? randomUUID();
    const rel = options.rel ?? 'src/a.txt';
    const beforeText = options.beforeText ?? before;
    const afterText = options.afterText ?? after;
    const diff = options.diff ?? defaultDiff;
    const file = path.join(history, id + '.json');
    if (options.rawText !== undefined) {
      fs.writeFileSync(file, options.rawText);
    } else {
      const cp = options.cp ?? { path: rel, before: beforeText, beforeHash: sha(beforeText), after: sha(afterText), diff };
      fs.writeFileSync(file, JSON.stringify(cp));
    }
    if (options.mtimeMs !== undefined) {
      const d = new Date(options.mtimeMs);
      fs.utimesSync(file, d, d);
    }
    return { id, file, beforeText, afterText, diff };
  }
  const run = (name, arg, ctx = {}) => tools.execute(name, typeof arg === 'string' ? arg : JSON.stringify(arg ?? {}), ctx);
  return { root, target, history, before, after, tools, writeCheckpoint, run };
}

test('defs：4 个只读检查点/Git 工具；未知工具、坏 JSON、越界参数返回失败而不抛出', async (t) => {
  assert.deepEqual(defs.map(d => d.name), ['checkpoint_list', 'checkpoint_compare', 'checkpoint_diff', 'git_show']);
  for (const d of defs) {
    assert.equal(d.perm, 'read');
    assert.equal(d.risky, false);
    assert.equal(d.pack, 'git');
    assert.equal(typeof d.desc, 'string');
    assert.equal(typeof d.arg, 'string');
  }
  const f = checkpointFixture(t);
  const unknown = await f.run('checkpoint_delete', {});
  assert.equal(unknown.ok, false);
  assert.match(unknown.text, /^失败：/);
  const badJson = await f.run('checkpoint_list', '{bad json');
  assert.equal(badJson.ok, false);
  assert.match(badJson.text, /JSON/);
  const extra = await f.run('checkpoint_list', { limit: 5, path: 'x' });
  assert.equal(extra.ok, false);
  assert.match(extra.text, /预设范围/);
});

test('createTools：拒绝工作区外或 .secrets 内的项目根', (t) => {
  const a = tmpDir(t, 'boethos-cp-a-');
  const b = tmpDir(t, 'boethos-cp-b-');
  assert.throws(() => createTools({ root: b, workspace: a }), /项目必须在工作区内/);
  const secrets = path.join(a, '.secrets');
  fs.mkdirSync(secrets);
  assert.throws(() => createTools({ root: secrets, workspace: a }), /\.secrets/);
});

test('checkpoint_list：按 mtime 新→旧，跳过损坏文件，默认 20/最大 100', async (t) => {
  const f = checkpointFixture(t);
  const ids = [];
  const base = Date.now();
  for (let i = 0; i < 25; i++) {
    const id = randomUUID();
    ids.push(id);
    f.writeCheckpoint({
      id,
      mtimeMs: base - i * 2000,
      diff: `src/a.txt\n@@ 行 2 @@\n- line1\n+ line1 changed\n+ extra${i}`,
    });
  }
  // 损坏：坏 JSON、缺字段、UUID 命名的目录各算 1 个；非 UUID 的 notes.json 直接忽略。
  fs.writeFileSync(path.join(f.history, randomUUID() + '.json'), '{oops');
  fs.writeFileSync(path.join(f.history, randomUUID() + '.json'), JSON.stringify({ path: 'src/a.txt', before: 'x' }));
  fs.writeFileSync(path.join(f.history, 'notes.json'), '{}');
  fs.mkdirSync(path.join(f.history, randomUUID() + '.json'));

  const dflt = await f.run('checkpoint_list', {});
  assert.equal(dflt.ok, true, dflt.text);
  assert.equal(dflt.limit, 20);
  assert.equal(dflt.total, 25);
  assert.equal(dflt.skipped, 3);
  assert.equal(dflt.entries.length, 20);
  assert.deepEqual(dflt.entries.map(e => e.id), ids.slice(0, 20));
  assert.equal(dflt.entries[0].time, new Date(base).toISOString());
  assert.ok(dflt.text.indexOf(ids[0]) < dflt.text.indexOf(ids[1]));
  assert.match(dflt.text, /按修改时间新→旧/);
  assert.match(dflt.text, /src\/a\.txt/);
  assert.match(dflt.text, /change \+2\/-1 行/);
  assert.match(dflt.text, /跳过 3 个损坏文件/);
  assert.ok(dflt.text.length <= 6000);

  const two = await f.run('checkpoint_list', { limit: 2 });
  assert.equal(two.ok, true, two.text);
  assert.equal(two.limit, 2);
  assert.deepEqual(two.entries.map(e => e.id), ids.slice(0, 2));

  const big = await f.run('checkpoint_list', { limit: 500 });
  assert.equal(big.ok, true, big.text);
  assert.equal(big.limit, 100);
  assert.equal(big.entries.length, 25); // 全量 25 条；limit 被压到 100 上限

  for (const badLimit of [0, -1, 1.5, '10']) {
    const r = await f.run('checkpoint_list', { limit: badLimit });
    assert.equal(r.ok, false, `limit=${badLimit} 应被拒绝`);
  }
  const shorthand = await f.tools.execute('checkpoint_list', '2', {});
  assert.equal(shorthand.ok, true, shorthand.text);
  assert.equal(shorthand.entries.length, 2);
});

test('checkpoint_compare：等于 after 才可安全 restore；被修改、回退到 before、文件缺失如实报告且不改文件', async (t) => {
  const f = checkpointFixture(t);
  const { id, file } = f.writeCheckpoint();
  const snapshot = () => ({
    entries: fs.readdirSync(f.root, { recursive: true }).sort(),
    target: fs.readFileSync(f.target, 'utf8'),
    history: fs.readFileSync(file, 'utf8'),
  });
  const beforeSnap = snapshot();

  const r1 = await f.run('checkpoint_compare', { id });
  assert.equal(r1.ok, true, r1.text);
  assert.equal(r1.exists, true);
  assert.equal(r1.equalsAfter, true);
  assert.equal(r1.equalsBefore, false);
  assert.equal(r1.canRestore, true);
  assert.equal(r1.currentSize, 26);
  assert.equal(r1.currentLines, 3);
  assert.equal(r1.beforeSize, 12);
  assert.equal(r1.beforeLines, 2);
  assert.equal(r1.sizeDelta, 14);
  assert.equal(r1.lineDelta, 1);
  assert.match(r1.text, /当前 == after: 是/);
  assert.match(r1.text, /当前 == before: 否/);
  assert.match(r1.text, /相对 before: 大小 \+14 bytes，行数 \+1/);
  assert.match(r1.text, /可安全 restore: 是/);
  assert.match(r1.text, /restore_checkpoint/);
  assert.deepEqual(snapshot(), beforeSnap); // 只读：文件、历史目录、检查点 JSON 均未变

  fs.writeFileSync(f.target, 'changed by user\n');
  const r2 = await f.run('checkpoint_compare', JSON.stringify({ id }));
  assert.equal(r2.ok, true, r2.text);
  assert.equal(r2.equalsAfter, false);
  assert.equal(r2.equalsBefore, false);
  assert.equal(r2.canRestore, false);
  assert.match(r2.text, /当前 == after: 否/);
  assert.match(r2.text, /当前 == before: 否/);
  assert.match(r2.text, /可安全 restore: 否/);
  assert.equal(fs.readFileSync(f.target, 'utf8'), 'changed by user\n');

  fs.writeFileSync(f.target, f.before);
  const r3 = await f.run('checkpoint_compare', { id });
  assert.equal(r3.ok, true, r3.text);
  assert.equal(r3.equalsAfter, false);
  assert.equal(r3.equalsBefore, true);
  assert.equal(r3.canRestore, false);
  assert.match(r3.text, /当前 == after: 否/);
  assert.match(r3.text, /当前 == before: 是/);
  assert.match(r3.text, /restore_checkpoint 要求当前 == after/);

  fs.rmSync(f.target);
  const r4 = await f.run('checkpoint_compare', { id });
  assert.equal(r4.ok, true, r4.text);
  assert.equal(r4.exists, false);
  assert.equal(r4.equalsAfter, false);
  assert.equal(r4.canRestore, false);
  assert.match(r4.text, /不存在/);
  assert.match(r4.text, /可安全 restore: 否/);
});

test('checkpoint_compare/diff：非法 id、损坏检查点与越界/敏感路径被拒，符号链接越界被拒', async (t) => {
  const f = checkpointFixture(t);
  const { id } = f.writeCheckpoint();

  for (const badId of ['not-a-uuid', '../src/a.txt', '123E4567-E89B-12D3-A456-426614174000', id.slice(0, -1), id + '.json', '', 42, null]) {
    for (const tool of ['checkpoint_compare', 'checkpoint_diff']) {
      const r = await f.run(tool, { id: badId });
      assert.equal(r.ok, false, `${tool} id=${String(badId)} 应被拒绝`);
      assert.match(r.text, /^失败：/);
    }
  }
  assert.match((await f.run('checkpoint_compare', {})).text, /^失败：/);
  assert.match((await f.run('checkpoint_diff', { id: randomUUID() })).text, /未找到检查点/);

  const brokenId = randomUUID();
  fs.writeFileSync(path.join(f.history, brokenId + '.json'), '{broken');
  assert.match((await f.run('checkpoint_compare', { id: brokenId })).text, /损坏/);
  assert.match((await f.run('checkpoint_diff', { id: brokenId })).text, /损坏/);

  const badShapeId = randomUUID();
  fs.writeFileSync(path.join(f.history, badShapeId + '.json'), JSON.stringify({ path: 'src/a.txt', before: 'x' }));
  assert.match((await f.run('checkpoint_compare', { id: badShapeId })).text, /损坏/);

  // beforeHash 与 before 内容不一致：检查点自身损坏，compare 拒绝
  const badHashCp = f.writeCheckpoint({ cp: { path: 'src/a.txt', before: f.before, beforeHash: '0'.repeat(64), after: sha(f.after), diff: '' } });
  const badHash = await f.run('checkpoint_compare', { id: badHashCp.id });
  assert.equal(badHash.ok, false);
  assert.match(badHash.text, /beforeHash/);

  for (const rel of ['../outside.txt', '/etc/passwd', 'C:\\Windows\\win.ini', '.secrets/key.txt', '.git/config', 'node_modules/x.js', 'src/../a.txt', 'src/.env']) {
    const cp = f.writeCheckpoint({ rel });
    const r = await f.run('checkpoint_compare', { id: cp.id });
    assert.equal(r.ok, false, `path=${rel} 应被拒绝`);
    assert.match(r.text, /^失败：/);
    assert.ok(!fs.readFileSync(f.target, 'utf8').includes('outside'));
  }

  // 目录联接/符号链接越界（Windows junction 无需管理员权限；创建失败则跳过该断言）
  const outside = tmpDir(t, 'boethos-outside-');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside\n');
  let linked = false;
  try { fs.symlinkSync(outside, path.join(f.root, 'linkdir'), 'junction'); linked = true; } catch { linked = false; }
  if (linked) {
    const cp = f.writeCheckpoint({ rel: 'linkdir/secret.txt', beforeText: 'outside\n', afterText: 'outside\n', diff: '' });
    const r = await f.run('checkpoint_compare', { id: cp.id });
    assert.equal(r.ok, false);
    assert.match(r.text, /符号链接|越界/);
    const d = await f.run('checkpoint_diff', { id: cp.id });
    assert.equal(d.ok, true, d.text); // diff 只读检查点，不解析目标路径
  }
});

test('checkpoint_diff：返回保存的 diff；超 6000 字符截断并提示；不改文件', async (t) => {
  const f = checkpointFixture(t);
  const saved = 'src/a.txt\n@@ 行 2 @@\n- old line\n+ new line';
  const { id, file } = f.writeCheckpoint({ diff: saved });
  const historyBefore = fs.readFileSync(file, 'utf8');
  const r = await f.run('checkpoint_diff', { id });
  assert.equal(r.ok, true, r.text);
  assert.equal(r.diffLength, saved.length);
  assert.equal(r.truncated, false);
  assert.ok(r.text.includes(saved));
  assert.ok(r.text.includes(id));
  assert.equal(fs.readFileSync(file, 'utf8'), historyBefore);

  const longDiff = 'src/a.txt\n' + Array.from({ length: 600 }, (_, i) => `- line ${i}\n+ changed ${i}`).join('\n');
  assert.ok(longDiff.length > 6000);
  const long = f.writeCheckpoint({ diff: longDiff });
  const rl = await f.run('checkpoint_diff', { id: long.id });
  assert.equal(rl.ok, true, rl.text);
  assert.equal(rl.truncated, true);
  assert.equal(rl.diffLength, longDiff.length);
  assert.ok(rl.text.length <= 6000, `截断后长度 ${rl.text.length}`);
  assert.match(rl.text, /diff 已截断/);
  assert.match(rl.text, /原文共 \d+ 字符/);

  // 非 JSON 简写：直接把 id 当参数
  const shorthand = await f.tools.execute('checkpoint_diff', id, {});
  assert.equal(shorthand.ok, true, shorthand.text);
  assert.ok(shorthand.text.includes(saved));
});

// ---------- git_show ----------

let gitProblem = '';
try {
  execFileSync('git', ['--version'], { stdio: 'ignore' });
} catch (e) {
  gitProblem = String((e && e.message) || e);
}
const gitSkip = gitProblem ? '系统 git 不可用：' + gitProblem : false;

test('git_show：显示 HEAD 与 path 限定补丁，截断 6000，非法 ref/路径/参数被拒', { skip: gitSkip }, async (t) => {
  const root = tmpDir(t, 'boethos-git-');
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' };
  const git = (args, options = {}) => execFileSync('git', args, {
    cwd: root, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options,
  });
  git(['init', '-q', '-b', 'main']);
  // 仅本地仓库级别配置身份，不触碰全局 git 配置
  git(['config', 'user.name', 'Boethos Test']);
  git(['config', 'user.email', 'boethos-test@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'core.autocrlf', 'false']);

  fs.writeFileSync(path.join(root, 'file'), 'version one\n');
  fs.writeFileSync(path.join(root, 'other.txt'), 'other\n');
  git(['add', 'file', 'other.txt']);
  git(['commit', '-q', '-m', 'first commit']);
  fs.writeFileSync(path.join(root, 'file'), 'version two\n');
  git(['add', 'file']);
  git(['commit', '-q', '-m', 'second commit']);

  const tools = createTools({ root, workspace: root });
  const run = (name, arg) => tools.execute(name, JSON.stringify(arg ?? {}), {});

  const head = await run('git_show', { ref: 'HEAD' });
  assert.equal(head.ok, true, head.text);
  assert.equal(head.ref, 'HEAD');
  assert.equal(head.truncated, false);
  assert.match(head.text, /second commit/);
  assert.match(head.text, /\+version two/);
  assert.match(head.text, /-version one/);
  assert.ok(head.text.length <= 6000);

  const one = await run('git_show', { ref: 'HEAD', path: 'file' });
  assert.equal(one.ok, true, one.text);
  assert.equal(one.path, 'file');
  assert.match(one.text, /\+version two/);
  assert.match(one.text, /-version one/);
  assert.ok(!one.text.includes('other.txt'));

  const dflt = await run('git_show', { path: 'file' });
  assert.equal(dflt.ok, true, dflt.text);
  assert.equal(dflt.ref, 'HEAD');
  assert.match(dflt.text, /\+version two/);

  const dfltAll = await run('git_show', {});
  assert.equal(dfltAll.ok, true, dfltAll.text);
  assert.match(dfltAll.text, /second commit/);

  for (const badRef of ['--exec=evil', '-p', 'HEAD;echo pwn', 'HEAD~1', '', 'a b', 'x'.repeat(81), 'HEAD:file']) {
    const r = await run('git_show', { ref: badRef });
    assert.equal(r.ok, false, `ref=${JSON.stringify(badRef)} 应被拒绝`);
    assert.match(r.text, /ref 无效/);
  }
  for (const badPath of ['../outside.txt', '/etc/passwd', 'C:\\Windows\\win.ini', '.git/config', '.secrets/key.txt', 'node_modules/x.js', 'a/../../b', 'foo:bar', '.git./config', '.secrets /key.txt']) {
    const r = await run('git_show', { ref: 'HEAD', path: badPath });
    assert.equal(r.ok, false, `path=${badPath} 应被拒绝`);
    assert.match(r.text, /^失败：/);
  }
  const extraArg = await run('git_show', { ref: 'HEAD', command: 'status' });
  assert.equal(extraArg.ok, false);
  assert.match(extraArg.text, /预设范围/);

  const badRefName = await run('git_show', { ref: 'no-such-ref' });
  assert.equal(badRefName.ok, false);
  assert.match(badRefName.text, /^失败：/);
  assert.match(badRefName.text, /无法显示引用 no-such-ref/);

  // 大提交：输出超过 6000 字符时截断并提示
  const big = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n') + '\n';
  fs.writeFileSync(path.join(root, 'big.txt'), big);
  git(['add', 'big.txt']);
  git(['commit', '-q', '-m', 'big commit']);
  const bigShow = await run('git_show', { ref: 'HEAD' });
  assert.equal(bigShow.ok, true, bigShow.text);
  assert.equal(bigShow.truncated, true);
  assert.ok(bigShow.text.length <= 6000, `截断后长度 ${bigShow.text.length}`);
  assert.match(bigShow.text, /已截断/);
});

test('git_show：非 Git 仓库返回清晰失败', { skip: gitSkip }, async (t) => {
  const plain = tmpDir(t, 'boethos-nogit-');
  let insideRepo = false;
  try {
    const out = execFileSync('git', ['-C', plain, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    insideRepo = out.trim() === 'true';
  } catch { insideRepo = false; }
  if (insideRepo) { t.skip('临时目录恰好位于某个 Git 仓库内，跳过非仓库断言'); return; }
  const tools = createTools({ root: plain, workspace: plain });
  const r = await tools.execute('git_show', '{}', {});
  assert.equal(r.ok, false);
  assert.match(r.text, /^失败：/);
  assert.match(r.text, /Git 仓库/);
});
