// Basalt 可选重载后端测试：OpenAI 兼容 SSE、JSON schema 响应格式、auto 选择与 Ollama 回退。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSpecialist, createBasaltSpecialist, parseBasalt } from '../model-specialist.mjs';
import { registry } from '../model-router.mjs';

const sse = (...frames) => new Response(frames.join(''));
const chunk = (obj) => 'data: ' + JSON.stringify(obj) + '\n\n';

test('parseBasalt：解析 OpenAI SSE 增量，忽略 keep-alive/reasoning，截断与中断报错', async () => {
  const sent = [];
  const body = sse(
    chunk({ choices: [{ index: 0, delta: { reasoning_content: '内部思考' }, finish_reason: null }] }),
    ': keep-alive\n\n',
    chunk({ choices: [{ index: 0, delta: { content: '你' }, finish_reason: null }] }),
    chunk({ choices: [{ index: 0, delta: { content: '好' }, finish_reason: 'stop' }] }),
    'data: [DONE]\n\n',
  ).body;
  assert.equal(await parseBasalt(body, (s) => sent.push(s)), '你好');
  assert.deepEqual(sent, ['你', '好']);
  await assert.rejects(parseBasalt(sse(chunk({ choices: [{ delta: { content: 'x' }, finish_reason: 'length' }] })).body), /截断/);
  await assert.rejects(parseBasalt(sse(chunk({ choices: [{ delta: { content: 'x' } }] })).body), /中断/);
});

test('Basalt 重载：health 状态、JSON schema 请求体、流式发送', async () => {
  const calls = [];
  const request = async (url, init = {}) => {
    if (url.endsWith('/health')) return Response.json({ service: 'basalt', loaded: true, loading: false, max_context: 32768 });
    calls.push({ url, body: JSON.parse(init.body) });
    if (calls.length === 1) return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] });
    return sse(
      chunk({ choices: [{ delta: { content: '流式' }, finish_reason: null }] }),
      chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    );
  };
  const sp = createBasaltSpecialist({ freeMemory: async () => 1234, request });
  const st = await sp.status();
  assert.equal(st.backend, 'basalt');
  assert.equal(st.state, 'loaded');
  assert.equal(st.model, 'qwen4');
  assert.equal(st.freeMiB, 1234);

  const session = await sp.open();
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
  assert.equal(await session.chat([{ role: 'user', content: 'hi' }], { schema, maxTokens: 77 }), '{"ok":true}');
  const c0 = calls[0];
  assert.equal(c0.url.endsWith('/v1/chat/completions'), true);
  assert.equal(c0.body.model, 'qwen4');
  assert.equal(c0.body.max_tokens, 77);
  assert.equal(c0.body.stream, false);
  assert.equal(c0.body.temperature, 0);
  assert.equal(c0.body.reasoning_effort, 'none');
  assert.deepEqual(c0.body.response_format, { type: 'json_schema', json_schema: { name: 'boethos', schema } });

  const sent = [];
  assert.equal(await session.chat([{ role: 'user', content: 'hi' }], { send: (s) => sent.push(s) }), '流式');
  assert.deepEqual(sent, ['流式']);
  assert.equal(calls[1].body.stream, true);
  assert.equal(calls[1].body.reasoning_effort, 'none');
  session.close();
});

test('auto 后端：Basalt 可达时优先，离线时回退 Ollama', async () => {
  const model = registry.deep.model;
  const ollama = async (url) => {
    if (url.endsWith('/health')) throw new Error('connection refused');
    if (url.endsWith('/api/ps')) return Response.json({ models: [] });
    if (url.endsWith('/api/tags')) return Response.json({ models: [{ name: model }] });
    throw new Error('unexpected ' + url);
  };
  const fallback = createSpecialist({ backend: 'auto', freeMemory: async () => 30000, request: ollama });
  const st1 = await fallback.status();
  assert.equal(st1.backend, 'ollama');
  assert.equal(st1.state, 'sleep');

  const basalt = async (url) => {
    if (url.endsWith('/health')) return Response.json({ service: 'basalt', loaded: true, loading: false, max_context: 32768 });
    throw new Error('unexpected ' + url);
  };
  const preferred = createSpecialist({ backend: 'auto', freeMemory: async () => 30000, request: basalt });
  const st2 = await preferred.status();
  assert.equal(st2.backend, 'basalt');
  assert.equal(st2.state, 'loaded');
});

test('Basalt 离线时 open 给出明确错误', async () => {
  const request = async () => { throw new Error('ECONNREFUSED'); };
  const sp = createBasaltSpecialist({ request });
  await assert.rejects(sp.open(), /Basalt 未就绪/);
});
