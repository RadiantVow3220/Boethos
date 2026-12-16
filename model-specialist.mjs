// 单个 Ollama 工作槽。仅请求本机模型，不拉取权重，不停止任何其他进程。
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { registry } from './model-router.mjs';

const exec = promisify(execFile);
const cfg = registry.deep;
const bounded = (key, fallback, min, max) => {
  const n = Number(process.env[key]);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};
const layers = bounded('BOETHOS_QWEN4_GPU_LAYERS', 30, 0, 41);
const reserve = bounded('BOETHOS_GPU_RESERVE_MB', 4096, 1024, 65536);
// 本机 32K 上下文、30 层实测总增量约 16.4 GiB（大于 size_vram）。
const estimate = bounded('BOETHOS_QWEN4_LOAD_MB', layers === 30 ? 16700 : 2500 + layers * 525, 1024, 131072);
const keepAlive = bounded('BOETHOS_QWEN4_IDLE_MIN', 5, 1, 30) + 'm';

async function freeMiB() {
  const { stdout } = await exec('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits', '-i', '0'], { timeout: 4000, windowsHide: true });
  const n = Number(stdout.trim());
  if (!Number.isFinite(n)) throw new Error('无法读取 GPU 0');
  return n;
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

export function createSpecialist({ freeMemory = freeMiB, request = fetch } = {}) {
  let active = null;
  async function get(path) {
    const r = await request(cfg.url + path, {signal:AbortSignal.timeout(3000), redirect:'error'});
    if (!r.ok) throw new Error('Ollama HTTP ' + r.status);
    return (await r.json()).models?.find(m => m.name === cfg.model || m.model === cfg.model);
  }
  async function status() {
    if (!cfg.enabled) return {state:'disabled', model:cfg.model};
    const free = await freeMemory().catch(() => null);
    const base = {model:cfg.model, freeMiB:free, reserveMiB:reserve, layers, loadMiB:estimate, busy:!!active};
    try {
      const [resident, installed] = await Promise.all([get('/api/ps'), get('/api/tags')]);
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
      const state = await status();
      signal.throwIfAborted();
      if (state.state === 'disabled') throw new Error('专业附脑已关闭');
      if (state.state === 'offline') throw new Error('本地 Ollama 未就绪，请启动 Start-Qwen4.cmd');
      if (state.state === 'missing') throw new Error('当前 Ollama 没有模型 ' + cfg.model + '，请检查模型目录和端口');
      const resident = state.state === 'loaded' && state.context === 32768;
      if (state.freeMiB == null) throw new Error('无法读取 GPU 显存，暂停重载请求');
      if (state.freeMiB < reserve + (resident ? 0 : estimate)) {
        throw new Error(`显存不足：余 ${state.freeMiB} MiB，需 ${reserve + (resident ? 0 : estimate)} MiB（含预留）；等待 v3 休眠或释放显存后重试`);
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
