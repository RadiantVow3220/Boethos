// 单个 Qwen4 重载工作槽。支持 Ollama（默认/回退）与可选 Basalt（Blackwell 上的 OpenAI 兼容本地引擎）。
// 仅请求本机模型，不拉取权重，不停止任何其他进程。
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { registry } from './model-router.mjs';
import { BASALT_URL, BASALT_MODEL, QWEN4_BACKEND } from './boethos-config.mjs';

const exec = promisify(execFile);
const cfg = registry.deep;
// 低显存模式（默认）：MoE 专家权重留在系统内存，显存只放注意力/共享层与 KV。
// 由 boethos-services.ps1 通过 LLAMA_ARG_CPU_MOE=1 传给 Ollama runner；BOETHOS_QWEN4_CPU_MOE=0 可关闭。
const cpuMoe = process.env.BOETHOS_QWEN4_CPU_MOE !== '0';
const bounded = (key, fallback, min, max) => {
  const n = Number(process.env[key]);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};
const layers = bounded('BOETHOS_QWEN4_GPU_LAYERS', 30, 0, 41);
const reserve = bounded('BOETHOS_GPU_RESERVE_MB', cpuMoe ? 1024 : 4096, 256, 65536);
// 低显存：30 层 + 所有专家在 CPU 实测 size_vram 约 1.7GB，按层数给 2.25GB 估算（含 KV/余量）。
// 高显存旧模式（CPU_MOE=0）：30 层全放显存实测约 16.4GiB。
const loadEstimate = cpuMoe ? Math.max(1024, Math.round(900 + layers * 45)) : (layers === 30 ? 16700 : 2500 + layers * 525);
const estimate = bounded('BOETHOS_QWEN4_LOAD_MB', loadEstimate, 1024, 131072);
const keepAlive = bounded('BOETHOS_QWEN4_IDLE_MIN', 5, 1, 30) + 'm';

// Basalt 后端：OpenAI 兼容的 /v1/chat/completions；默认 base URL / 模型名见 boethos-config.mjs。
const basaltBase = BASALT_URL.replace(/\/(?:v1(?:\/chat\/completions)?)?$/, '');
const basaltModel = BASALT_MODEL || 'qwen4';
const backendPref = String(QWEN4_BACKEND || 'auto').toLowerCase();

function probeSignal(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function gpuMemory(signal) {
  const { stdout } = await exec('nvidia-smi', ['--query-gpu=memory.free,memory.total', '--format=csv,noheader,nounits', '-i', '0'], { signal, timeout: 4000, windowsHide: true });
  const [freeMiB,totalMiB] = stdout.trim().split(',').map(s => Number.parseInt(s,10));
  if (!Number.isFinite(freeMiB)) throw new Error('无法读取 GPU 0');
  return {freeMiB,totalMiB};
}

// 兼容原有只返回空闲 MiB 数字的探测器，以及同时返回总量的采样器。
async function probeMemory(freeMemory, signal) {
  let sample;
  try { sample = await freeMemory(signal); } catch { /* 按各后端的不可测策略处理。 */ }
  signal?.throwIfAborted();
  const free = typeof sample === 'number' ? sample : sample?.freeMiB;
  const freeMiB = Number.isFinite(free) && free >= 0 ? free : null;
  const totalMiB = Number.isFinite(sample?.totalMiB) && sample.totalMiB > 0 ? sample.totalMiB : null;
  return {freeMiB, totalMiB};
}

function checkFrame(frame) {
  if (frame.error) throw new Error(String(frame.error).slice(0, 200));
  if (frame.done_reason === 'length') throw new Error('Qwen4 输出被截断，请缩小任务范围');
}

export async function parseOllama(body, send = () => {}) {
  let pending = '', text = '', done = false;
  function consume(line) {
    if (!line.trim()) return;
    const frame = JSON.parse(line);
    checkFrame(frame);
    if (frame.message?.content) {
      text += frame.message.content;
      send(frame.message.content);
    }
    if (frame.done) done = true;
  }
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) consume(line);
  }
  consume(pending);
  if (!done) throw new Error('Qwen4 响应中断');
  if (!text.trim()) throw new Error('Qwen4 未返回正文');
  return text;
}

// Basalt 的 SSE：OpenAI chat.completion.chunk 帧；忽略 keep-alive 注释和 reasoning_content，只取最终正文。
export async function parseBasalt(body, send = () => {}) {
  let pending = '', text = '', done = false;
  function consume(line) {
    const clean = line.replace(/\r$/, '');
    if (!clean.startsWith('data:')) return;
    const data = clean.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') { done = true; return; }
    let frame;
    try { frame = JSON.parse(data); } catch { throw new Error('Qwen4 返回异常'); }
    if (frame.error) throw new Error(String(frame.error).slice(0, 200));
    const choice = frame.choices?.[0];
    if (choice?.finish_reason === 'length') throw new Error('Qwen4 输出被截断，请缩小任务范围');
    const part = choice?.delta?.content;
    if (typeof part === 'string' && part) {
      text += part;
      send(part);
    }
    if (choice?.finish_reason) done = true;
  }
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) consume(line);
  }
  consume(pending);
  if (!done) throw new Error('Qwen4 响应中断');
  if (!text.trim()) throw new Error('Qwen4 未返回正文');
  return text;
}

function createOllamaSpecialist({ freeMemory = gpuMemory, request = fetch } = {}) {
  let active = null;
  async function get(path, signal) {
    const r = await request(cfg.url + path, {signal:probeSignal(signal, 3000), redirect:'error'});
    if (!r.ok) throw new Error('Ollama HTTP ' + r.status);
    return (await r.json()).models?.find(m => m.name === cfg.model || m.model === cfg.model);
  }
  async function status(signal) {
    if (!cfg.enabled) return {backend:'ollama', state:'disabled', model:cfg.model};
    const {freeMiB} = await probeMemory(freeMemory, signal);
    const base = {backend:'ollama', model:cfg.model, freeMiB, reserveMiB:reserve, layers, loadMiB:estimate, cpuMoe, busy:!!active};
    try {
      const [resident, installed] = await Promise.all([get('/api/ps', signal), get('/api/tags', signal)]);
      const state = !installed ? 'missing' : resident ? 'loaded' : 'sleep';
      return {...base, state, vramMiB: Math.round((resident?.size_vram || 0) / 1048576), context:resident?.context_length};
    } catch { return {...base, state:'offline'}; }
  }
  async function open(signal = new AbortController().signal) {
    if (active) throw new Error('Qwen4 正忙，单个重载任务完成后再试');
    const id = randomUUID();
    active = id;
    const close = () => { if (active === id) active = null; };
    try {
      const state = await status(signal);
      signal.throwIfAborted();
      if (state.state === 'disabled') throw new Error('专业附脑已关闭');
      if (state.state === 'offline') throw new Error('本地 Ollama 未就绪，请启动 Start-Qwen4.cmd');
      if (state.state === 'missing') throw new Error('当前 Ollama 没有模型 ' + cfg.model + '，请检查模型目录和端口');
      const resident = state.state === 'loaded' && state.context === 32768;
      if (state.freeMiB == null) throw new Error('无法读取 GPU 显存，暂停重载请求');
      if (state.freeMiB < reserve + (resident ? 0 : estimate)) {
        throw new Error(`显存不足：余 ${state.freeMiB} MiB，需 ${reserve + (resident ? 0 : estimate)} MiB（含预留）；等待 v3 休眠或释放显存后重试` + (cpuMoe ? '；低显存模式已把专家权重放内存，可设 BOETHOS_GPU_RESERVE_MB 降低预留或 BOETHOS_QWEN4_GPU_LAYERS 减少显存层数' : ''));
      }
      async function chat(messages, {schema, maxTokens = 4096, send, think = false} = {}) {
        signal.throwIfAborted();
        if (active !== id) throw new Error('专业会话已结束');
        const r = await request(cfg.url + '/api/chat', {
          method:'POST', redirect:'error', headers:{'content-type':'application/json'},
          signal:AbortSignal.any([signal, AbortSignal.timeout(600000)]),
          body:JSON.stringify({model:cfg.model, messages, stream:!!send, keep_alive:keepAlive,
            think: schema ? false : think, format:schema,
            options:{num_ctx:32768, num_gpu:layers, num_predict:maxTokens, temperature:schema ? 0 : 0.3}}),
        });
        if (!r.ok) throw new Error('Qwen4 HTTP ' + r.status + '：' + (await r.text()).slice(0, 180));
        if (send) return parseOllama(r.body, send);
        const frame = await r.json();
        checkFrame(frame);
        if (!frame.done || !frame.message?.content?.trim()) throw new Error('Qwen4 未返回完整正文');
        return frame.message.content;
      }
      return { id, chat, close };
    } catch (e) { close(); throw e; }
  }
  return { open, status, get busy() { return !!active; } };
}

export function createBasaltSpecialist({ freeMemory = gpuMemory, request = fetch } = {}) {
  let active = null, waitingForMemory = false;
  const minFree = bounded('BOETHOS_BASALT_MIN_FREE_MB', null, 0, 131072);
  const coldWaitMs = bounded('BOETHOS_BASALT_WAIT_MS', 25000, 0, 120000);

  async function memory(signal) {
    const {freeMiB,totalMiB} = await probeMemory(freeMemory, signal);
    // 5090 冷载峰值增量约 21000 MiB，另留 1 GiB。小卡由引擎卸载专家，
    // 允许桌面与常驻服务占到 10 GiB，但至少保留整卡 1/4 的可用空间。
    const coldMinFreeMiB = minFree ?? (totalMiB == null ? null
      : Math.min(21000 + 1024, Math.max(Math.ceil(totalMiB / 4), totalMiB - 10240)));
    const coldReady = coldMinFreeMiB === 0 ? true
      : coldMinFreeMiB == null || freeMiB == null ? null : freeMiB >= coldMinFreeMiB;
    return {freeMiB, totalMiB, coldMinFreeMiB, coldReady, coldWaitMs, waitingForMemory};
  }
  async function health(signal) {
    const r = await request(basaltBase + '/health', { signal: probeSignal(signal, 2500), redirect: 'error' });
    if (!r.ok) throw new Error('Basalt HTTP ' + r.status);
    const j = await r.json();
    if (!j || j.service !== 'basalt') throw new Error('不是 Basalt 服务');
    return j;
  }
  async function status(signal) {
    if (!cfg.enabled) return { backend:'basalt', state:'disabled', model:basaltModel };
    const base = { backend:'basalt', model:basaltModel, ...await memory(signal), reserveMiB:0, layers:0, loadMiB:0, cpuMoe:false, busy:!!active };
    try {
      const h = await health(signal);
      return { ...base, state: h.loaded ? 'loaded' : (h.loading ? 'loading' : 'sleep'), context: h.max_context || null };
    } catch { return { ...base, state:'offline' }; }
  }
  async function requireHealth(signal) {
    try { return await health(signal); } catch {
      signal.throwIfAborted();
      throw new Error('本地 Basalt 未就绪（' + basaltBase + '），请启动 Basalt 或检查 BOETHOS_BASALT_URL');
    }
  }
  async function admitColdLoad(signal, onWait) {
    const h = await requireHealth(signal);
    if (h.loaded || h.loading || minFree === 0) return;
    let mem = await memory(signal);
    if (mem.coldReady === null && minFree === null) {
      onWait?.('GPU 0 显存信息不可用，交由 Basalt 自行分配');
      return;
    }
    if (mem.coldReady) return;
    const describe = () => mem.freeMiB == null ? '无法读取 GPU 0 显存' : `显存不足：余 ${mem.freeMiB} MiB，需 ${mem.coldMinFreeMiB} MiB`;
    if (coldWaitMs && mem.coldReady === false) {
      waitingForMemory = true;
      const deadline = AbortSignal.timeout(coldWaitMs);
      const poll = AbortSignal.any([signal,deadline]);
      try {
        onWait?.(`${describe()}，等待 v3 休眠或释放显存（最多 ${coldWaitMs/1000} 秒）`);
        while (true) {
          await delay(1000, undefined, {signal:poll});
          const current = await requireHealth(poll);
          if (current.loaded || current.loading) return;
          const next = await memory(poll);
          if (next.coldReady) return;
          if (next.coldReady !== null) mem = next;
        }
      } catch (e) {
        signal.throwIfAborted();
        if (!deadline.aborted) throw e;
      } finally { waitingForMemory = false; }
    }
    throw new Error(`Basalt 冷加载暂停，${describe()}；请释放显存后重试或检查 BOETHOS_BASALT_MIN_FREE_MB`);
  }
  async function open(signal = new AbortController().signal, onWait) {
    if (active) throw new Error('Qwen4 正忙，单个重载任务完成后再试');
    const id = randomUUID();
    active = id;
    const close = () => { if (active === id) active = null; };
    try {
      if (!cfg.enabled) throw new Error('专业附脑已关闭');
      signal.throwIfAborted();
      await admitColdLoad(signal, onWait);
      signal.throwIfAborted();
      async function chat(messages, {schema, maxTokens = 4096, send, think = false} = {}) {
        signal.throwIfAborted();
        if (active !== id) throw new Error('专业会话已结束');
        const body = {
          model: basaltModel,
          messages,
          max_tokens: maxTokens,
          stream: !!send,
          temperature: schema ? 0 : 0.3,
          reasoning_effort: schema ? 'none' : (think ? 'high' : 'none'),
        };
        if (schema) body.response_format = { type: 'json_schema', json_schema: { name: 'boethos', schema } };
        const r = await request(basaltBase + '/v1/chat/completions', {
          method:'POST', redirect:'error', headers:{'content-type':'application/json'},
          signal:AbortSignal.any([signal, AbortSignal.timeout(600000)]),
          body: JSON.stringify(body),
        });
        if (!r.ok) throw new Error('Basalt HTTP ' + r.status + '：' + (await r.text()).slice(0, 180));
        if (send) return parseBasalt(r.body, send);
        const frame = await r.json();
        const choice = frame.choices?.[0];
        if (choice?.finish_reason === 'length') throw new Error('Qwen4 输出被截断，请缩小任务范围');
        const text = choice?.message?.content;
        if (!text || !text.trim()) throw new Error('Qwen4 未返回完整正文');
        return text;
      }
      return { id, chat, close };
    } catch (e) { close(); throw e; }
  }
  return { open, status, get busy() { return !!active; } };
}

export function createSpecialist({ freeMemory, request = fetch, backend } = {}) {
  const pref = String(backend || backendPref || 'auto').toLowerCase();
  const ollama = createOllamaSpecialist({ freeMemory, request });
  const basalt = createBasaltSpecialist({ freeMemory, request });
  let slot = null;
  async function pick(signal) {
    if (pref === 'ollama') return 'ollama';
    if (pref === 'basalt') return 'basalt';
    // auto：Basalt 服务可达时优先用它，否则回退 Ollama（低显存模式）。
    try {
      const st = await basalt.status(signal);
      return st.state !== 'offline' && st.state !== 'disabled' ? 'basalt' : 'ollama';
    } catch { return 'ollama'; }
  }
  return {
    async status() {
      const kind = slot?.backend || await pick();
      const st = await (kind === 'basalt' ? basalt.status() : ollama.status());
      return { ...st, backend: kind, busy: !!slot };
    },
    async open(signal = new AbortController().signal, onWait) {
      signal.throwIfAborted();
      if (slot) throw new Error('Qwen4 正忙，单个重载任务完成后再试');
      // 在首次 await 前占槽；探测期间后端可能上下线，不能分别依赖两个后端的 busy。
      const owner = { backend: null };
      slot = owner;
      let session;
      const close = () => {
        if (slot !== owner) return;
        signal.removeEventListener('abort', close);
        session?.close();
        slot = null;
      };
      try {
        owner.backend = await pick(signal);
        signal.throwIfAborted();
        session = await (owner.backend === 'basalt' ? basalt : ollama).open(signal, onWait);
        signal.throwIfAborted();
        signal.addEventListener('abort', close, {once:true});
        return { ...session, close };
      } catch (e) { close(); throw e; }
    },
    get busy() { return !!slot; },
  };
}
