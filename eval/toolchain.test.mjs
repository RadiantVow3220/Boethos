import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runAgent } from '../agent-core.mjs';
import { createProjectToolchain, pickPacks, resolveProjectRoot } from '../tool-registry.mjs';
import { WORKSPACE } from '../boethos-config.mjs';

function project() {
  const base = path.join(WORKSPACE, 'tmp');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'boethos-tc-'));
  fs.writeFileSync(path.join(root, 'calc.mjs'), '// 中文\nexport const twice = n => n + 2;\n');
  fs.writeFileSync(
    path.join(root, 'calc.test.mjs'),
    "import assert from 'node:assert/strict';import { twice } from './calc.mjs';assert.equal(twice(3), 6);assert.equal(twice(-1), -2);\n"
  );
  return root;
}
function cleanup(root) {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { }
}
function scripted(steps) {
  let i = 0;
  return async () => JSON.stringify(steps[Math.min(i++, steps.length - 1)]);
}

test('工具包选择与项目根解析', () => {
  assert.deepEqual(pickPacks('修复 calc.mjs 的 bug', {}), ['coding']);
  assert.ok(pickPacks('开发一个网页并截图验收', {}).includes('web'));
  assert.ok(pickPacks('用 blender 做个模型', {}).includes('blender'));
  assert.ok(pickPacks('用 mcp 工具处理', {}).includes('mcp'));
  assert.deepEqual(pickPacks('随便', { toolPack: 'coding,web' }), ['coding', 'web']);
  const root = project();
  try {
    assert.equal(resolveProjectRoot({ goal: `修复 ${root} 里的代码`, options: {} }), root);
    assert.equal(resolveProjectRoot({ goal: '', options: { projectRoot: root } }), root);
  } finally { cleanup(root); }
});

test('统一注册中心装配 V1 工具包', async () => {
  const root = project();
  try {
    const tc = await createProjectToolchain({ root, packs: ['coding', 'web'] });
    assert.equal(tc.project, fs.realpathSync(root));
    const names = tc.defs.map((d) => d.name);
    const expected = [
      'project_tree', 'search_code', 'read_range', 'preview_diff', 'apply_patch', 'run_tests', 'run_build',
      'list_directory', 'glob_files', 'search_regex', 'read_many', 'file_info', 'create_directory',
      'get_symbols', 'find_symbol', 'find_references', 'dependency_graph', 'project_summary',
      'edit_file', 'multi_edit', 'insert_lines', 'replace_range', 'apply_patch_text', 'format_code',
      'detect_project', 'run_lint', 'run_typecheck', 'parse_errors', 'read_build_log', 'get_process_status',
      'cancel_build', 'run_build_managed', 'run_tests_managed',
      'checkpoint_list', 'checkpoint_compare', 'checkpoint_diff', 'git_show',
      'powershell', 'cmd', 'open_folder',
      'preview_web', 'capture_screenshot', 'check_console', 'inspect_layout', 'test_interaction',
      'visual_review', 'compare_screenshot',
    ];
    const missingTools = expected.filter((n) => !names.includes(n));
    assert.deepEqual(missingTools, [], '缺失工具：' + missingTools.join(', '));
    assert.deepEqual(tc.missing, [], '模块缺失：' + tc.missing.join('; '));
    assert.equal(names.filter((n, i) => names.indexOf(n) !== i).length, 0, '工具名重复');
    const r = await tc.execute('read_range', JSON.stringify({ path: 'calc.mjs', start: 1, end: 5 }), { signal: new AbortController().signal });
    assert.equal(r.ok, true);
    assert.match(r.text, /twice/);
    for (const d of tc.defs) {
      assert.ok(['read', 'write', 'exec', 'input'].includes(d.perm), d.name + ' perm');
      assert.equal(typeof d.pack, 'string');
    }
    await tc.close();
  } finally { cleanup(root); }
});

test('35B coding 流程：定位→读取→修改→测试→done', async () => {
  const root = project();
  try {
    const steps = [
      { tool: 'project_tree', arg: '{}' },
      { tool: 'read_range', arg: JSON.stringify({ path: 'calc.mjs', start: 1, end: 20 }) },
      { tool: 'apply_patch', arg: JSON.stringify({ path: 'calc.mjs', edits: [{ old: 'n + 2', new: 'n * 2' }] }) },
      { tool: 'run_tests', arg: JSON.stringify({ path: 'calc.test.mjs' }) },
      { tool: 'done', arg: '' },
    ];
    const result = await runAgent({
      messages: [{ role: 'user', content: `修复 calc.mjs 让测试通过。项目在 ${root}` }],
      options: { permission: 'full', mode: 'work', projectRoot: root, maxSteps: 8 },
      specialist: true,
      coding: true,
      decide: scripted(steps),
      requestConfirm: async () => true,
      emit: () => { },
    });
    const tools = result.calls.map((c) => c.tool + ':' + (c.ok ? 'ok' : 'fail'));
    assert.ok(tools.includes('read_range:ok'), tools.join(','));
    assert.ok(tools.includes('apply_patch:ok'), tools.join(','));
    assert.ok(tools.includes('run_tests:ok'), tools.join(','));
    assert.match(fs.readFileSync(path.join(root, 'calc.mjs'), 'utf8'), /n \* 2/);
    assert.equal(result.verdict.done, true);
  } finally { cleanup(root); }
});

test('只读权限与 planOnly 拒绝写入', async () => {
  const cases = [
    { permission: 'read', goal: '修复 calc.mjs' },
    { permission: 'full', goal: '只给方案，不要修改，修复 calc.mjs' },
  ];
  for (const opts of cases) {
    const root = project();
    try {
      const before = fs.readFileSync(path.join(root, 'calc.mjs'), 'utf8');
      const steps = [
        { tool: 'read_range', arg: JSON.stringify({ path: 'calc.mjs', start: 1, end: 20 }) },
        { tool: 'apply_patch', arg: JSON.stringify({ path: 'calc.mjs', edits: [{ old: 'n + 2', new: 'n * 2' }] }) },
        { tool: 'done', arg: '' },
      ];
      const result = await runAgent({
        messages: [{ role: 'user', content: opts.goal }],
        options: { permission: opts.permission, mode: 'work', projectRoot: root, maxSteps: 4 },
        specialist: true,
        coding: true,
        decide: scripted(steps),
        requestConfirm: async () => true,
        emit: () => { },
      });
      assert.equal(fs.readFileSync(path.join(root, 'calc.mjs'), 'utf8'), before);
      assert.ok(result.calls.some((c) => c.tool === 'apply_patch' && c.ok === false), '写入应被拒绝');
      assert.equal(result.verdict.done, false);
    } finally { cleanup(root); }
  }
});

test('非 coding 专业会话仍只暴露 3 个基础工具', async () => {
  const root = project();
  try {
    const steps = [{ tool: 'project_tree', arg: '{}' }, { tool: 'done', arg: '' }];
    await assert.rejects(
      () => runAgent({
        messages: [{ role: 'user', content: '读一下文件' }],
        options: { permission: 'standard', mode: 'work', projectRoot: root },
        specialist: true,
        coding: false,
        decide: scripted(steps),
        requestConfirm: async () => true,
        emit: () => { },
      }),
      /专业附脑返回无效工具指令/
    );
  } finally { cleanup(root); }
});
