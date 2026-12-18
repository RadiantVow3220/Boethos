// 集群（swarm）降级测试：0.8B 空正文/超长截断时不应直接让整个任务失败。
// 这里拦截 fetch，不启动真实模型；先重试 0.8B，仍不完整则由 4B 补位。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boethos-swarm-test-'));
for (const f of fs.readdirSync(root).filter(f => f.endsWith('.mjs'))) {
  fs.copyFileSync(path.join(root, f), path.join(dir, f));
}
process.env.BOETHOS_WORKSPACE = dir;
process.env.BOETHOS_PROJECT_ROOT = dir;
const { runAuxiliary } = await import(pathToFileURL(path.join(dir, 'agent-auxiliary.mjs')).href);

const originalFetch = globalThis.fetch;
let mode = { hand: 'stop', brain: 'stop' };
let calls = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const body = JSON.parse(String(init.body || '{}'));
  const role = u.includes(':11710/') ? 'swarm' : u.includes(':11711/') ? 'brain' : u.includes(':11714/') ? 'actor' : u.includes(':11434/') ? 'deep' : 'other';
  calls.push({ role, max_tokens: body.max_tokens, messages: body.messages });
  const reply = (finish, content) => new Response(JSON.stringify({ choices: [{ finish_reason: finish, message: { content } }] }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  if (role === 'swarm') {
    if (mode.hand === 'length') return reply('length', '0.8B 被截断的摘要');
    if (mode.hand === 'empty') return reply('stop', '');
    return reply('stop', '0.8B 摘要');
  }
  if (role === 'brain') {
    if (mode.brain === 'length') return reply('length', '4B 被截断');
    if (mode.brain === 'empty') return reply('stop', '');
    return reply('stop', '4B 汇总结果');
  }
  throw new Error('unexpected fetch: ' + u);
};

const goal = '批量整理以下销售记录，按产品汇总数量与金额并标出异常：\n' + Array.from({ length: 8 }, (_, i) =>
  `记录 ${i + 1}：产品${'ABCD'[i % 4]} 数量 ${i + 1} 单价 ${(10 + i).toFixed(1)} 元 备注 ${i % 3 === 0 ? '退货' : '正常'}`
).join('\n');

async function runSwarm() {
  const events = [];
  const sent = [];
  const result = await runAuxiliary({
    selected: { brain: 'swarm', name: '集群 · 4B + 0.8B', reason: '测试', automatic: false },
    messages: [{ role: 'user', content: goal }],
    options: { brain: 'swarm', mode: 'chat', permission: 'read', autoHelp: false },
    system: '测试',
    emit: (e) => events.push(e),
    requestConfirm: async () => true,
    judge: () => true,
    decide: async () => '{}',
    signal: new AbortController().signal,
    send: (s) => sent.push(s),
  });
  return { result, events, sent };
}

test('swarm：0.8B 超长截断时重试并由 4B 补位，任务仍完成', async () => {
  mode = { hand: 'length', brain: 'stop' };
  calls = [];
  const { result, events, sent } = await runSwarm();
  assert.match(result.answer, /4B 汇总结果/);
  assert.match(sent.join(''), /4B 汇总结果/);
  const hands = calls.filter(c => c.role === 'swarm');
  assert.equal(hands.length, 4); // 单分片 2 个视角，各重试 1 次
  assert.deepEqual(hands.map(c => c.max_tokens).sort((a, b) => a - b), [768, 768, 1024, 1024]);
  assert.equal(calls.filter(c => c.role === 'brain').length, 3); // 2 个视角 4B 补位 + 最终汇总
  assert.ok(events.some(e => e.kind === 'status' && /0\.8B 重试 2 份 · 4B 补位 2 份/.test(e.summary || '')), '应记录 0.8B 重试与 4B 补位轨迹');
  assert.equal(calls.some(c => c.role === 'swarm' && c.max_tokens === 384), false, '不应再使用 384 的低预算');
});

test('swarm：0.8B 正常返回时走原流程，不触发降级', async () => {
  mode = { hand: 'stop', brain: 'stop' };
  calls = [];
  const { result, events } = await runSwarm();
  assert.match(result.answer, /4B 汇总结果/);
  assert.equal(calls.filter(c => c.role === 'swarm').length, 2);
  assert.equal(calls.filter(c => c.role === 'brain').length, 1);
  assert.equal(events.some(e => e.kind === 'status' && /集群降级/.test(e.name || '')), false);
});

test('swarm：0.8B 返回空正文时也由 4B 补位', async () => {
  mode = { hand: 'empty', brain: 'stop' };
  calls = [];
  const { result, events } = await runSwarm();
  assert.match(result.answer, /4B 汇总结果/);
  assert.equal(calls.filter(c => c.role === 'swarm').length, 4);
  assert.ok(events.some(e => e.kind === 'status' && /4B 补位 2 份/.test(e.summary || '')));
});

test('swarm：0.8B 与 4B 备份都失败时给出明确的分片错误', async () => {
  mode = { hand: 'length', brain: 'length' };
  calls = [];
  await assert.rejects(runSwarm(), (e) => {
    assert.match(e.message, /集群第 \d\/2 份分析失败/);
    assert.match(e.message, /0\.8B/);
    assert.match(e.message, /4B 备份/);
    return true;
  });
});

after(async () => {
  globalThis.fetch = originalFetch;
  (await import(pathToFileURL(path.join(dir, 'agent-db.mjs')).href)).closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
