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

test('auto 后端切换时从探测开始只允许一个会话，旧 close 不释放新会话', async () => {
  let probes = 0;
  const request = async url => {
    if (url.endsWith('/health')) {
      if (++probes === 1) throw new Error('Basalt 正在启动');
      return Response.json({service:'basalt', loaded:true});
    }
    if (url.endsWith('/api/ps')) return Response.json({models:[]});
    if (url.endsWith('/api/tags')) return Response.json({models:[{name:registry.deep.model}]});
    throw new Error('unexpected ' + url);
  };
  const sp = createSpecialist({backend:'auto', freeMemory:async () => 30000, request});
  const first = sp.open();
  const reserved = sp.busy;
  const [a, b] = await Promise.allSettled([first, sp.open()]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.status, 'rejected');
  assert.match(b.reason.message, /正忙/);
  assert.equal(reserved, true);
  assert.equal(probes, 1);
  const active = await sp.status();
  assert.equal(active.busy, true);
  assert.equal(active.backend, 'ollama');
  a.value.close();
  const next = await sp.open();
  a.value.close();
  await assert.rejects(sp.open(), /正忙/);
  next.close();
  assert.equal(sp.busy, false);
});

test('打开失败、探测中取消与会话中取消均可回收工作槽', async () => {
  const ctrl = new AbortController();
  let probes = 0;
  const request = async url => {
    assert.ok(url.endsWith('/health'));
    if (++probes === 1) throw new Error('offline');
    if (probes === 2) ctrl.abort();
    return Response.json({service:'basalt', loaded:true});
  };
  const sp = createSpecialist({backend:'basalt', request});
  await assert.rejects(sp.open(), /Basalt 未就绪/);
  assert.equal(sp.busy, false);
  await assert.rejects(sp.open(ctrl.signal), /abort/i);
  assert.equal(sp.busy, false);
  const running = new AbortController();
  const previous = await sp.open(running.signal);
  running.abort();
  assert.equal(sp.busy, false);
  const current = await sp.open();
  previous.close();
  assert.equal(sp.busy, true);
  current.close();
  assert.equal(sp.busy, false);
});

test('auto 探测时取消传给健康请求，不再尝试另一个后端', async () => {
  const ctrl = new AbortController();
  const paths = [];
  let probeSignal;
  const request = async (url, init) => {
    paths.push(new URL(url).pathname);
    probeSignal = init.signal;
    ctrl.abort();
    throw new Error('cancelled');
  };
  const sp = createSpecialist({backend:'auto', freeMemory:async () => 30000, request});
  await assert.rejects(sp.open(ctrl.signal), /abort/i);
  assert.equal(probeSignal.aborted, true);
  assert.deepEqual(paths, ['/health']);
  assert.equal(sp.busy, false);
});

function coldManager(freeMemory, { health = () => ({}), minFree, waitMs } = {}) {
  const keys = ['BOETHOS_BASALT_MIN_FREE_MB', 'BOETHOS_BASALT_WAIT_MS'];
  const before = keys.map(k => process.env[k]);
  const set = (key, value) => {
    if (value == null) delete process.env[key];
    else process.env[key] = String(value);
  };
  try {
    set(keys[0], minFree);
    set(keys[1], waitMs);
    return createSpecialist({backend:'basalt', freeMemory, request:async url => {
      assert.ok(url.endsWith('/health'), '准入期间不应发送生成请求');
      return Response.json({service:'basalt', loaded:false, ...health()});
    }});
  } finally { keys.forEach((k,i) => set(k,before[i])); }
}

test('Basalt：大卡默认等待 v3 休眠，释放显存后准入，等待期间工作槽保持独占', async () => {
  let freeMiB = 21036;
  const sp = coldManager(async () => ({freeMiB, totalMiB:32607}));
  const st = await sp.status();
  assert.equal(st.totalMiB,32607);
  assert.equal(st.coldMinFreeMiB,22024);
  assert.equal(st.coldReady,false);
  assert.equal(st.coldWaitMs,25000);
  const events = [];
  const pending = sp.open(undefined, summary => {
    events.push(summary);
    freeMiB = 24293;
  });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(sp.open(), /正忙/);
  assert.equal((await sp.status()).waitingForMemory,true);
  const session = await pending;
  assert.equal(events.length,1);
  assert.match(events[0], /21036.*22024/);
  assert.equal((await sp.status()).waitingForMemory,false);
  session.close();
  assert.equal(sp.busy,false);
});

test('Basalt：小卡按总量下调冷加载阈值，显式阈值优先，等待有上限', async () => {
  const sample = async () => ({freeMiB:6000,totalMiB:8192});
  const small = coldManager(sample, {waitMs:0});
  const st = await small.status();
  assert.ok(st.coldMinFreeMiB > 0 && st.coldMinFreeMiB <= 6000);
  assert.equal(st.coldReady,true);
  (await small.open()).close();
  for (const waitMs of [0,20]) {
    const limited = coldManager(sample, {minFree:6400,waitMs});
    const events = [];
    await assert.rejects(limited.open(undefined, msg=>events.push(msg)), /显存不足.*6000.*6400/);
    assert.equal(events.length,waitMs ? 1 : 0);
    assert.equal(limited.busy,false);
  }
  const disabled = coldManager(async () => ({freeMiB:128,totalMiB:8192}), {minFree:0});
  (await disabled.open()).close();
});

test('Basalt：取消显存等待会立即释放槽，不会取消下一次会话', async () => {
  const ctrl = new AbortController();
  let freeMiB = 1000;
  const sp = coldManager(async () => ({freeMiB,totalMiB:32607}));
  await assert.rejects(sp.open(ctrl.signal, () => ctrl.abort()), {name:'AbortError'});
  assert.equal(sp.busy,false);
  assert.equal((await sp.status()).waitingForMemory,false);
  freeMiB = 26000;
  (await sp.open()).close();
});

test('Basalt：已加载或加载中的引擎不重复预留，硬件不可测时自动策略交由引擎分配', async () => {
  for (const health of [{loaded:true},{loading:true}]) {
    let probes = 0;
    const sp = coldManager(async () => { probes++; return 1; }, {minFree:20000,waitMs:0,health:()=>health});
    (await sp.open()).close();
    assert.equal(probes,0);
  }
  const unknown = async () => { throw new Error('no nvidia-smi'); };
  const auto = coldManager(unknown);
  assert.equal((await auto.status()).coldReady,null);
  (await auto.open()).close();
  const explicit = coldManager(unknown,{minFree:6200,waitMs:0});
  await assert.rejects(explicit.open(),/无法读取.*显存/);
  assert.equal(explicit.busy,false);
});

test('自动回退 Ollama 时同一显存采样仍按 Ollama 的预留量判断', async () => {
  const request = async url => {
    if (url.endsWith('/health')) throw new Error('offline');
    return Response.json({models:url.endsWith('/api/ps') ? [] : [{name:registry.deep.model}]});
  };
  const sp = createSpecialist({backend:'auto', request, freeMemory:async () => ({freeMiB:500,totalMiB:32607})});
  await assert.rejects(sp.open(),/显存不足：余 500/);
  assert.equal(sp.busy,false);
});

test('Basalt 离线时 open 给出明确错误', async () => {
  const request = async () => { throw new Error('ECONNREFUSED'); };
  const sp = createBasaltSpecialist({ request });
  await assert.rejects(sp.open(), /Basalt 未就绪/);
});
