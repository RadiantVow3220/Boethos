// agent-jobs.mjs - boethos v2 后台任务的持久化存储（零依赖 Node ESM）。
//
// 契约（agent-contract.md）：
//   createJob({ title, prompt, options }) -> job
//   getJob(id) -> job|null
//   listJobs(limit=20) -> job[]
//   updateJob(id, patch) -> job|null
//   appendEvent(id, evt) -> void
//   cancelJob(id) -> boolean
//   isCancelled(id) -> boolean
//
// 落盘：boethos/jobs/<id>.json；写盘先写 "<id>.json.tmp"，再 rename 覆盖，保证原子性。
// 单进程内用 Map 缓存；读盘遇到损坏/不合规的 JSON 一律跳过并返回 null，不抛异常。
// events 最多保留 500 条，超出丢弃最旧的。

import { promises as fsp, existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const JOBS_DIR = path.join(ROOT, 'jobs');
const MAX_EVENTS = 500;
const STATUSES = new Set(['running', 'done', 'failed', 'cancelled']);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const cache = new Map(); // id -> job，进程内唯一真值；对外返回副本
const loadPending = new Map(); // id -> Promise<job|null>，并发读盘去重
const writeChains = new Map(); // id -> Promise，同一任务串行写，避免争用同一个 .tmp
let dirReady = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function jobPath(id) {
  return path.join(JOBS_DIR, `${id}.json`);
}

function isSafeId(id) {
  return typeof id === 'string' && ID_RE.test(id) && !id.includes('..');
}

function toMillis(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const t = Date.parse(value);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

function clone(value) {
  try {
    return structuredClone(value);
  } catch {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return value;
    }
  }
}

function textOf(value) {
  if (typeof value === 'string') return value;
  return value == null ? '' : String(value);
}

function objectOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return clone(value);
}

// 校验并规范化从磁盘读到的任务；任何不合规都视为损坏，返回 null。
function normalizeJob(raw, expectedId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' && raw.id ? raw.id : expectedId;
  if (!id || id !== expectedId || !isSafeId(id)) return null;
  if (!STATUSES.has(raw.status)) return null;

  const createdAt = toMillis(raw.createdAt);
  const updatedAt = toMillis(raw.updatedAt);
  if (createdAt === null || updatedAt === null) return null;
  if (!Array.isArray(raw.events)) return null;

  const events = raw.events;
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);

  return {
    id,
    title: typeof raw.title === 'string' ? raw.title : '',
    prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
    options:
      raw.options && typeof raw.options === 'object' && !Array.isArray(raw.options)
        ? raw.options
        : {},
    status: raw.status,
    createdAt,
    updatedAt,
    events,
    result: raw.result || null,
    error: textOf(raw.error),
  };
}

function ensureDir() {
  if (!dirReady) {
    dirReady = fsp.mkdir(JOBS_DIR, { recursive: true }).catch((err) => {
      dirReady = null;
      throw err;
    });
  }
  return dirReady;
}

async function readJobFromDisk(id) {
  try {
    const text = await fsp.readFile(jobPath(id), 'utf8');
    return normalizeJob(JSON.parse(text), id);
  } catch {
    // 文件不存在、无权限、JSON 损坏、字段不合规：都按“没有这个任务”处理。
    return null;
  }
}

async function loadJob(id) {
  if (!isSafeId(id)) return null;
  const hit = cache.get(id);
  if (hit) return hit;

  const pending = loadPending.get(id);
  if (pending) return pending;

  const task = readJobFromDisk(id).then((job) => {
    if (job) cache.set(id, job);
    return job;
  });
  loadPending.set(id, task);
  try {
    return await task;
  } finally {
    if (loadPending.get(id) === task) loadPending.delete(id);
  }
}

const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);

// 原子写：<id>.json.tmp -> rename <id>.json。
async function atomicWrite(job) {
  await ensureDir();
  const file = jobPath(job.id);
  const tmp = `${file}.tmp`;
  const data = `${JSON.stringify(job, null, 2)}\n`;
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fsp.writeFile(tmp, data, 'utf8');
      await fsp.rename(tmp, file);
      return;
    } catch (err) {
      lastErr = err;
      // Windows 上杀毒/索引可能短暂锁住文件，这类错误重试；其它错误立即抛出。
      if (!RETRYABLE.has(err.code)) throw err;
      await sleep(10 * (attempt + 1));
    }
  }
  throw lastErr;
}

// 同一 id 的写按顺序排队（固定使用 <id>.json.tmp，不能并发写同一临时文件）。
function persist(job) {
  const prev = writeChains.get(job.id) || Promise.resolve();
  const run = prev.then(() => atomicWrite(job));
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  writeChains.set(job.id, tail);
  tail.then(() => {
    if (writeChains.get(job.id) === tail) writeChains.delete(job.id);
  });
  return run;
}

function makeId(now) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const id = `job-${now}-${randomBytes(3).toString('hex')}`;
    if (!cache.has(id) && !existsSync(jobPath(id))) return id;
  }
  throw new Error('createJob: 无法分配唯一的任务 id');
}

export async function createJob(input = {}) {
  const { title = '', prompt = '', options = {} } = input || {};
  const now = Date.now();
  const job = {
    id: makeId(now),
    title: textOf(title),
    prompt: textOf(prompt),
    options: objectOf(options),
    status: 'running',
    createdAt: now,
    updatedAt: now,
    events: [],
  };

  cache.set(job.id, job);
  try {
    await persist(job);
  } catch (err) {
    cache.delete(job.id);
    throw err;
  }
  return clone(job);
}

export async function getJob(id) {
  const job = await loadJob(id);
  return job ? clone(job) : null;
}

export async function listJobs(limit = 20) {
  const n = Number(limit);
  const count = Number.isFinite(n) && n > 0 ? Math.floor(n) : 20;

  let names;
  try {
    names = await fsp.readdir(JOBS_DIR);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }

  const ids = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    if (isSafeId(id)) ids.push(id);
  }

  const jobs = (await Promise.all(ids.map((id) => loadJob(id)))).filter(Boolean);
  jobs.sort(
    (a, b) =>
      b.updatedAt - a.updatedAt ||
      b.createdAt - a.createdAt ||
      String(a.id).localeCompare(String(b.id)),
  );
  return jobs.slice(0, count).map((job) => clone(job));
}

export async function updateJob(id, patch) {
  const job = await loadJob(id);
  if (!job) return null;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return clone(job);

  if (job.status === 'cancelled') return clone(job);
  let changed = false;
  if ('result' in patch) { job.result = clone(patch.result); changed = true; }
  if ('error' in patch) { job.error = textOf(patch.error); changed = true; }
  if ('title' in patch) {
    job.title = textOf(patch.title);
    changed = true;
  }
  if ('prompt' in patch) {
    job.prompt = textOf(patch.prompt);
    changed = true;
  }
  if ('options' in patch) {
    job.options = objectOf(patch.options);
    changed = true;
  }
  if ('status' in patch) {
    if (!STATUSES.has(patch.status)) {
      throw new RangeError(
        `updateJob: 非法 status "${patch.status}"，只能是 ${[...STATUSES].join(' / ')}`,
      );
    }
    if (job.status !== patch.status) {
      job.status = patch.status;
      changed = true;
    }
  }

  if (!changed) return clone(job);
  job.updatedAt = Date.now();
  try {
    await persist(job);
  } catch (err) {
    cache.delete(job.id);
    throw err;
  }
  return clone(job);
}

export async function appendEvent(id, evt) {
  const job = await loadJob(id);
  if (!job) return;

  job.events.push(clone(evt === undefined ? null : evt));
  if (job.events.length > MAX_EVENTS) {
    job.events.splice(0, job.events.length - MAX_EVENTS);
  }
  job.updatedAt = Date.now();

  try {
    await persist(job);
  } catch (err) {
    cache.delete(job.id);
    throw err;
  }
}

export async function cancelJob(id) {
  const job = await loadJob(id);
  if (!job) return false;
  if (job.status === 'cancelled') return true;
  if (job.status !== 'running') return false;

  job.status = 'cancelled';
  job.updatedAt = Date.now();
  try {
    await persist(job);
  } catch (err) {
    cache.delete(job.id);
    throw err;
  }
  return true;
}

// 同步查询：先看内存缓存，未命中再同步读盘（进程重启后 cancel 标记依然有效）。
export function isCancelled(id) {
  if (!isSafeId(id)) return false;

  const cached = cache.get(id);
  if (cached) return cached.status === 'cancelled';

  try {
    const text = readFileSync(jobPath(id), 'utf8');
    const job = normalizeJob(JSON.parse(text), id);
    if (!job) return false;
    cache.set(id, job);
    return job.status === 'cancelled';
  } catch {
    return false;
  }
}
