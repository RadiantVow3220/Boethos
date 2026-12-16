// hands.mjs - 0.8B hands（llama-server，OpenAI 兼容 /v1/chat/completions）共享池客户端。
//
// 服务端由启动脚本以 `--parallel 3` 运行，只有 3 个并发槽；本模块只负责发请求、
// 限流并发与隔离单项失败，不伪造结果，也不启动/停止服务。
//
// 约定：
// - handsEndpoint() 每次调用都读取 process.env.BOETHOS_HANDS_URL，缺省回落到
//   boethos-config.mjs 的 HANDS_URL（默认 http://127.0.0.1:11710/v1/chat/completions）。
// - askHands / runHands / handsHealth 从不 throw。调用方 signal 取消时返回
//   { ok:false, error:'已取消' }（不抛 AbortError）；超时返回 { ok:false, error:'超时（…ms）' }。
// - 返回 text 为 choices[0].message.content 去掉首尾空白；空文本或
//   finish_reason === 'length' 一律返回 ok:false，不截断、不补全、不编造。
// - runHands 用 worker pool，并发上限为 width（钳制在 1..3），按输入顺序返回；
//   单项失败只影响该项，全部失败也返回同长度数组。结果里的 ms 是该任务实际执行耗时
//   （从 worker 拿到槽位开始计时，不含排队等待）。每项支持两种写法：
//     { messages:[...], maxTokens?, temperature?, timeoutMs? }
//     { system?, prompt, maxTokens?, temperature?, timeoutMs? }
//   同时给出 messages 与 prompt 时优先 messages；prompt 写法会生成 system? + user 消息。
// - handsHealth 的 base 由 endpoint 去掉尾部 /v1/chat/completions 得到，GET {base}/health；
//   仅以 HTTP 2xx 判定健康，返回 { ok:true } 或 { ok:false, error }。

import { HANDS_URL } from './boethos-config.mjs';

const MODEL = 'boethos-hands';
const DEFAULT_MAX_TOKENS = 240;
const DEFAULT_TEMPERATURE = 0.1;
const DEFAULT_TIMEOUT_MS = 20000;
const HEALTH_TIMEOUT_MS = 3000;
const MAX_WIDTH = 3;

export function handsEndpoint() {
  return process.env.BOETHOS_HANDS_URL || HANDS_URL;
}

function num(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function timeoutValue(value, fallback) {
  return Math.max(1, Math.floor(num(value, fallback)));
}

function widthValue(value) {
  return Math.max(1, Math.min(MAX_WIDTH, Math.floor(num(value, MAX_WIDTH))));
}

function shorten(value, limit = 120) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return 'unknown';
  return text.length > limit ? text.slice(0, limit - 3) + '...' : text;
}

function networkError(error) {
  const code = error?.cause?.code || error?.code;
  const message = code ? String(code) : (error?.cause?.message || error?.message || error);
  return `连接失败：${shorten(message)}`;
}

// 组合超时与调用方 signal。AbortSignal.timeout 的计时器由运行时管理（unref），
// 请求结束（finally）时 abort 私有 sentinel，促使组合 signal 完成清理并释放监听。
function combineSignals(timeoutMs, callerSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const sentinel = new AbortController();
  const caller = callerSignal && typeof callerSignal === 'object'
    && typeof callerSignal.aborted === 'boolean'
    && typeof callerSignal.addEventListener === 'function'
    ? callerSignal
    : null;
  const signal = AbortSignal.any(caller ? [caller, timeoutSignal, sentinel.signal] : [timeoutSignal, sentinel.signal]);
  return {
    signal,
    timedOut: () => timeoutSignal.aborted,
    callerAborted: () => Boolean(caller?.aborted),
    dispose: () => { try { sentinel.abort(); } catch {} },
  };
}

async function discardBody(response) {
  try { await response.body?.cancel?.(); } catch {}
}

export async function askHands(messages, { maxTokens = DEFAULT_MAX_TOKENS, temperature = DEFAULT_TEMPERATURE, timeoutMs = DEFAULT_TIMEOUT_MS, signal: callerSignal } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { ok: false, error: 'messages 必须是非空数组' };
  }
  const timeout = timeoutValue(timeoutMs, DEFAULT_TIMEOUT_MS);
  const { signal, timedOut, callerAborted, dispose } = combineSignals(timeout, callerSignal);
  try {
    const response = await fetch(handsEndpoint(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages,
        max_tokens: Math.max(1, Math.floor(num(maxTokens, DEFAULT_MAX_TOKENS))),
        temperature: num(temperature, DEFAULT_TEMPERATURE),
        stream: false,
        chat_template_kwargs: { enable_thinking: false },
      }),
      signal,
    });
    if (!response.ok) {
      await discardBody(response);
      return { ok: false, error: `HTTP ${response.status}` };
    }
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      if (callerAborted()) return { ok: false, error: '已取消' };
      if (timedOut() || error?.name === 'TimeoutError') return { ok: false, error: `超时（${timeout}ms）` };
      return { ok: false, error: `响应无法解析：${shorten(error?.message || error)}` };
    }
    const choice = payload?.choices?.[0];
    if (!choice) return { ok: false, error: '响应缺少 choices[0]' };
    if (choice.finish_reason === 'length') return { ok: false, error: '输出被截断（finish_reason=length）' };
    const content = choice?.message?.content;
    const text = typeof content === 'string' ? content.trim() : '';
    if (!text) return { ok: false, error: '空响应' };
    return { ok: true, text };
  } catch (error) {
    if (callerAborted()) return { ok: false, error: '已取消' };
    if (timedOut() || error?.name === 'TimeoutError') return { ok: false, error: `超时（${timeout}ms）` };
    if (error?.name === 'AbortError') return { ok: false, error: '已取消' };
    return { ok: false, error: networkError(error) };
  } finally {
    dispose();
  }
}

function taskMessages(task) {
  if (Array.isArray(task.messages) && task.messages.length > 0) return task.messages;
  if (typeof task.prompt === 'string') {
    const messages = [];
    if (task.system !== undefined && task.system !== null && String(task.system).trim() !== '') {
      messages.push({ role: 'system', content: String(task.system) });
    }
    messages.push({ role: 'user', content: task.prompt });
    return messages;
  }
  return null;
}

export async function runHands(tasks, { width = MAX_WIDTH, signal, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) return [];
  const limit = widthValue(width);
  const defaultTimeout = timeoutValue(timeoutMs, DEFAULT_TIMEOUT_MS);
  const results = new Array(tasks.length);
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= tasks.length) return;
      const started = Date.now();
      let attempt;
      try {
        const task = tasks[index] && typeof tasks[index] === 'object' ? tasks[index] : null;
        const messages = task ? taskMessages(task) : null;
        if (!messages) {
          attempt = { ok: false, error: task ? '缺少 messages 或 prompt' : '任务必须是对象' };
        } else {
          attempt = await askHands(messages, {
            maxTokens: task.maxTokens ?? DEFAULT_MAX_TOKENS,
            temperature: task.temperature ?? DEFAULT_TEMPERATURE,
            timeoutMs: task.timeoutMs ?? defaultTimeout,
            signal,
          });
        }
      } catch (error) {
        attempt = { ok: false, error: `内部错误：${shorten(error?.message || error)}` };
      }
      results[index] = { ...attempt, ms: Date.now() - started };
    }
  };

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function healthUrlFromEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    url.pathname = url.pathname.replace(/\/v1\/chat\/completions\/?$/i, '') || '/';
    url.search = '';
    url.hash = '';
    return `${url.toString().replace(/\/+$/, '')}/health`;
  } catch {
    const base = String(endpoint)
      .replace(/\/v1\/chat\/completions\/?$/i, '')
      .replace(/\/+$/, '');
    return `${base}/health`;
  }
}

export async function handsHealth({ timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
  const timeout = timeoutValue(timeoutMs, HEALTH_TIMEOUT_MS);
  const { signal, timedOut, dispose } = combineSignals(timeout, undefined);
  try {
    const response = await fetch(healthUrlFromEndpoint(handsEndpoint()), { method: 'GET', signal });
    if (!response.ok) {
      await discardBody(response);
      return { ok: false, error: `HTTP ${response.status}` };
    }
    try { await response.text(); } catch {}
    return { ok: true };
  } catch (error) {
    if (timedOut() || error?.name === 'TimeoutError') return { ok: false, error: `超时（${timeout}ms）` };
    if (error?.name === 'AbortError') return { ok: false, error: '已取消' };
    return { ok: false, error: networkError(error) };
  } finally {
    dispose();
  }
}
