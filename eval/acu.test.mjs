import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgent } from '../agent-core.mjs';
import { TOOL_DEFS } from '../agent-tools.mjs';

function fakeDecider(steps) {
  const prompts = [];
  const schemas = [];
  let i = 0;
  return {
    prompts,
    schemas,
    decide: async (prompt, maxTokens, schema) => {
      prompts.push(prompt);
      if (schema) schemas.push(schema);
      return JSON.stringify(steps[Math.min(i++, steps.length - 1)]);
    },
  };
}

test('ACU 关闭：键鼠工具不暴露，提示词声明未开启', async () => {
  const d = fakeDecider([{ tool: 'done', arg: '' }]);
  await runAgent({
    messages: [{ role: 'user', content: '打开记事本输入 hello' }],
    options: { permission: 'full', mode: 'work', autoComputerUse: false },
    decide: d.decide,
    requestConfirm: async () => true,
    emit: () => { },
  });
  const prompt = d.prompts[0];
  assert.match(prompt, /Auto Computer Use \(Beta\) 未开启/);
  for (const n of ['click_text', 'type_text', 'press_key', 'computer_click', 'computer_plan', 'scroll']) {
    assert.ok(!prompt.includes('- ' + n + '（'), n + ' 应被隐藏');
    assert.ok(!d.schemas[0].properties.tool.enum.includes(n), n + ' 不应在 schema 中');
  }
});

test('ACU 开启：工具与 schema 暴露，提示词说明能力与自主判断', async () => {
  const d = fakeDecider([{ tool: 'done', arg: '' }]);
  await runAgent({
    messages: [{ role: 'user', content: '帮我在微信里给张三发消息' }],
    options: { permission: 'full', mode: 'work', autoComputerUse: true },
    decide: d.decide,
    requestConfirm: async () => true,
    emit: () => { },
  });
  const prompt = d.prompts[0];
  const enumList = d.schemas[0].properties.tool.enum;
  assert.match(prompt, /Auto Computer Use \(Beta\) 已开启/);
  assert.match(prompt, /自主判断/);
  for (const n of ['click_text', 'type_text', 'press_key', 'computer_click', 'computer_plan', 'scroll']) {
    assert.ok(enumList.includes(n), n + ' 应在 schema 中');
    assert.ok(prompt.includes('- ' + n + '（'), n + ' 应在工具列表');
  }
});

test('专业附脑非 coding 会话：开启 ACU 才获得键鼠工具，关闭时没有', async () => {
  for (const on of [true, false]) {
    const d = fakeDecider([{ tool: 'done', arg: '' }]);
    await runAgent({
      messages: [{ role: 'user', content: '读一下文件' }],
      options: { permission: 'full', mode: 'work', autoComputerUse: on },
      specialist: true,
      coding: false,
      decide: d.decide,
      requestConfirm: async () => true,
      emit: () => { },
    });
    const enumList = d.schemas[0].properties.tool.enum;
    for (const n of ['click_text', 'type_text', 'press_key', 'computer_click', 'computer_plan', 'scroll']) {
      assert.equal(enumList.includes(n), on, n + (on ? ' 应在开启 ACU 时暴露' : ' 不应在关闭 ACU 时暴露'));
    }
  }
});

test('只读权限下 ACU 点击被权限门拒绝，不触发任何 GUI 动作', async () => {
  const d = fakeDecider([
    { tool: 'computer_click', arg: JSON.stringify({ x: 10, y: 10 }) },
    { tool: 'done', arg: '' },
  ]);
  const result = await runAgent({
    messages: [{ role: 'user', content: '点击左上角' }],
    options: { permission: 'read', mode: 'work', autoComputerUse: true },
    decide: d.decide,
    requestConfirm: async () => true,
    emit: () => { },
  });
  const call = result.calls.find((c) => c.tool === 'computer_click');
  assert.ok(call, '应有调用记录');
  assert.equal(call.ok, false);
  assert.match(call.text, /权限不允许/);
});

test('computer_click 参数为空时返回失败而不是抛错', async () => {
  const d = fakeDecider([
    { tool: 'computer_click', arg: '{}' },
    { tool: 'done', arg: '' },
  ]);
  const result = await runAgent({
    messages: [{ role: 'user', content: '点击一下' }],
    options: { permission: 'full', mode: 'work', autoComputerUse: true },
    decide: d.decide,
    requestConfirm: async () => true,
    emit: () => { },
  });
  const call = result.calls.find((c) => c.tool === 'computer_click');
  assert.ok(call);
  assert.equal(call.ok, false);
  assert.match(call.text, /text|x\/y/);
});

test('TOOL_DEFS 中键鼠工具标记为 acuOnly', () => {
  const names = ['click_text', 'type_text', 'press_key', 'computer_click', 'computer_plan', 'scroll'];
  for (const n of names) {
    const def = TOOL_DEFS.find((d) => d.name === n);
    assert.ok(def, 'missing ' + n);
    assert.equal(def.acuOnly, true, n + ' 应标记 acuOnly');
  }
});
