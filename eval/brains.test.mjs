import test from 'node:test';
import assert from 'node:assert/strict';
import { route, dialogue, registry, batchParts, distribute, exactBatch } from '../model-router.mjs';
import { createSpecialist, parseOllama } from '../model-specialist.mjs';

const user = content => ({ role: 'user', content });
const assistant = (content, brain) => ({ role: 'assistant', content, brain });
const choose = (text, options, model) => route([user(text)], options, model).brain;

test('按任务形态选择，不因 work 或数字多就调用 35B', () => {
  for (const text of ['你好', '现在几点', '移动文件到 D:\\abc', '记住：我的代码目录是 D:\\AI']) assert.equal(choose(text, { mode: 'work' }), 'normal');
  for (const text of ['统计 5000 个文件', '整合这些报告', '合并 Excel', '批量提取标签', '将 300 篇文章分类']) assert.equal(choose(text), 'swarm');
  for (const text of ['编写一个 Python 函数', '写个脚本统计文件', '分析编译错误', '帮我规划项目', '深度思考这个问题', '重构这段代码', '多轮完成这个任务']) assert.equal(choose(text), 'deep');
});

test('显式档位、旧 model、全局关闭和回滚', () => {
  assert.equal(choose('写程序', { brain: 'normal' }), 'normal');
  assert.equal(choose('分析', {}, 'multiagent'), 'swarm');
  assert.equal(choose('分析', {}, 'specialist'), 'deep');
  assert.equal(choose('用 35B 处理这件事'), 'deep');
  assert.equal(choose('用4B写代码'), 'normal');
  assert.equal(route([user('写代码')], {}, '', false).brain, 'normal');
  assert.equal(registry.actor.url.includes(':11714/'), true);
  assert.equal(registry.brain.url.includes(':11711/'), true);
});

test('自动档按行精确指令优先于资料里的编程、追问关键词，保留手动选择', () => {
  const history = [user('写代码'), assistant('函数 alpha', 'deep')];
  for (const [input, answer] of [
    ['合并去重\n代码\n代码\n上海', '代码\n上海'],
    ['请统计非空行数：\r\n项目规划\r\n\r\n继续刚才的任务', '非空行数：2'],
    ['请计算以下数字的总和\n1\n-0.1', '共 2 项，合计：0.9'],
  ]) {
    assert.equal(route([...history, user(input)], {brain:'auto'}).brain, 'swarm');
    assert.equal(exactBatch(input), answer);
    assert.equal(choose(input, {brain:'normal'}), 'normal');
    assert.equal(choose(input, {brain:'deep'}), 'deep');
    assert.equal(choose(input, {}, 'specialist'), 'deep');
    assert.equal(route([user(input)], {}, '', false).brain, 'normal');
  }
  assert.equal(choose('写代码实现合并去重\n上海\n上海'), 'deep');
  assert.equal(choose('求和\n1\n请写代码'), 'deep');
  assert.equal(exactBatch('求和\n1\n请写代码'), null);
});

test('重载追问延续，日常插话不进入专业上下文', () => {
  const first = [user('写代码'), assistant('函数 alpha', 'deep')];
  const unrelated = [...first, user('现在几点？')];
  assert.equal(route(unrelated).brain, 'normal');
  const follow = [...unrelated, assistant('日常答案', 'normal'), user('继续刚才的任务，增加负数处理')];
  assert.equal(route(follow).brain, 'deep');
  assert.deepEqual(dialogue(follow, 'deep').map(m => m.content), ['写代码','函数 alpha',follow.at(-1).content]);
  assert.equal(route([user('继续')]).brain, 'normal');
});

test('批量任务分片不漏数据，限制并发、保持顺序，失败不冒充完整结果', async () => {
  const input = Array.from({length: 1400}, (_, i) => `记录${i}\n`).join('');
  const parts = batchParts(input);
  assert.ok(parts.length > 3);
  assert.equal(parts.join(''), input);
  let live = 0, peak = 0;
  const result = await distribute(parts, 2, async (v, i) => {
    peak = Math.max(peak, ++live);
    await new Promise(r => setTimeout(r, i === 0 ? 10 : 1));
    live--;
    return v;
  });
  assert.equal(result.join(''), input);
  assert.equal(peak, 2);
  await assert.rejects(distribute(parts, 2, async () => { throw new Error('worker offline'); }), /worker offline/);
});

test('程序精确处理定点数与按行去重，混合文本不猜测数字', () => {
  assert.equal(exactBatch('求和：\n-0.20\n0.1\n3'), '共 3 项，合计：2.90');
  assert.equal(exactBatch('合并去重\n上海\n广州\n上海'), '上海\n广州');
  assert.equal(exactBatch('统计非空行数\nA\n\nB'), '非空行数：2');
  assert.equal(exactBatch('求和\n数量 10\n日期 12'), null);
});

function fakeManager(free = 26000) {
  const requests = [];
  const manager = createSpecialist({ backend: 'ollama', freeMemory: async () => free, request: async (url, init) => {
    if (url.endsWith('/api/ps')) return Response.json({models:[]});
    if (url.endsWith('/api/tags')) return Response.json({models:[{name:registry.deep.model}]});
    requests.push(JSON.parse(init.body));
    return Response.json({message:{content:'你好', thinking:'irrelevant'},done:true,done_reason:'stop'});
  }});
  return { manager, requests };
}

test('重载低显存：默认专家在内存，小显存也能通过准入', async () => {
  const { manager } = fakeManager(4200);
  const s = await manager.status();
  assert.equal(s.cpuMoe, true);
  assert.equal(s.layers, 30);
  assert.ok(s.loadMiB <= 2500, `load MiB=${s.loadMiB}`);
  assert.ok(s.reserveMiB + s.loadMiB <= 4200, `需 ${s.reserveMiB + s.loadMiB} MiB`);
  const session = await manager.open();
  session.close();
});

test('显存不足前置拦截，busy 期间不接受第二个会话，取消可释放', async () => {
  const low = fakeManager(500);
  await assert.rejects(low.manager.open(), /显存/);
  assert.equal(low.requests.length, 0);
  const { manager, requests } = fakeManager();
  const ctrl = new AbortController();
  const session = await manager.open(ctrl.signal);
  try {
    await assert.rejects(manager.open(), /忙/);
    assert.equal(await session.chat([user('测试')]), '你好');
    assert.equal(requests[0].model, registry.deep.model);
    assert.equal(requests[0].options.num_ctx, 32768);
    assert.equal(requests[0].keep_alive, '5m');
    ctrl.abort();
    await assert.rejects(session.chat([user('取消')]), /abort/i);
  } finally { session.close(); }
  const next = await manager.open();
  assert.notEqual(session.id, next.id);
  next.close();
});

test('原生流按 UTF-8 解码，只返回正文；截断或缺少终止帧报错', async () => {
  const text = '{"message":{"thinking":"ignored"}}\n{"message":{"content":"中文"},"done":true}\n';
  const bytes = Buffer.from(text);
  const stream = new ReadableStream({start(c) { for (const b of bytes) c.enqueue(Uint8Array.of(b)); c.close(); }});
  let delta = '';
  assert.equal(await parseOllama(stream, s => { delta += s; }), '中文');
  assert.equal(delta, '中文');
  await assert.rejects(parseOllama(new Response('{"message":{"content":"half"}}').body), /中断/);
  await assert.rejects(parseOllama(new Response('{"done":true,"done_reason":"length"}').body), /截断/);
});
