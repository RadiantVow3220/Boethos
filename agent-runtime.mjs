// agent-runtime.mjs - boethos 常驻任务运行时：SQLite 持久化任务队列 + 状态机。
// 状态：queued → running → done | failed | blocked | cancelled；服务重启后 running 自动回到 queued。
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(path.join(ROOT, 'boethos.db'));
db.exec('PRAGMA busy_timeout=5000');
db.exec(`
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT,
  goal TEXT,
  options TEXT,
  status TEXT,
  not_before TEXT,
  attempts INTEGER DEFAULT 0,
  created_at TEXT,
  started_at TEXT,
  ended_at TEXT,
  updated_at TEXT,
  error TEXT,
  result TEXT,
  events TEXT
);
`);

const now = () => new Date().toISOString();
const id = () => 't' + Date.now().toString(36) + randomBytes(3).toString('hex');

function parseJSON(s, def) {
  try { return s ? JSON.parse(s) : def; } catch { return def; }
}

function rowToTask(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title || '',
    goal: row.goal || '',
    options: parseJSON(row.options, {}),
    status: row.status,
    notBefore: row.not_before || null,
    attempts: row.attempts || 0,
    createdAt: row.created_at,
    startedAt: row.started_at || null,
    endedAt: row.ended_at || null,
    updatedAt: row.updated_at,
    error: row.error || '',
    result: parseJSON(row.result, null),
    events: parseJSON(row.events, []),
  };
}

export function createTask({ title, goal, options = {}, notBefore = null }) {
  const g = String(goal || '').trim();
  if (!g) throw new Error('missing goal');
  const t = {
    id: id(),
    title: String(title || g).slice(0, 80),
    goal: g,
    options,
    status: 'queued',
    notBefore: notBefore ? new Date(notBefore).toISOString() : null,
  };
  const ts = now();
  db.prepare(`INSERT INTO tasks (id,title,goal,options,status,not_before,attempts,created_at,updated_at,events)
    VALUES (?,?,?,?,?,?,0,?,?,'[]')`).run(
    t.id, t.title, t.goal, JSON.stringify(options), 'queued', t.notBefore, ts, ts
  );
  return getTask(t.id);
}

export function getTask(taskId) {
  return rowToTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(String(taskId || '')));
}

export function listTasks(limit = 30) {
  const n = Math.max(1, Math.min(200, Number(limit) || 30));
  return db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?').all(n).map(rowToTask);
}

export function updateTask(taskId, patch = {}) {
  const map = {
    title: 'title', status: 'status', error: 'error', result: 'result', events: 'events',
    startedAt: 'started_at', endedAt: 'ended_at', notBefore: 'not_before', options: 'options',
  };
  const sets = [];
  const vals = [];
  for (const [k, col] of Object.entries(map)) {
    if (patch[k] === undefined) continue;
    let v = patch[k];
    if (['result', 'events', 'options'].includes(k)) v = JSON.stringify(v);
    if (k === 'notBefore') {
      try { v = v ? new Date(v).toISOString() : null; } catch { v = null; }
    }
    sets.push(col + ' = ?');
    vals.push(v);
  }
  if (!sets.length) return getTask(taskId);
  sets.push('updated_at = ?');
  vals.push(now());
  vals.push(String(taskId || ''));
  db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return getTask(taskId);
}

export function hasReadyTask() {
  return !!db.prepare(`SELECT 1 FROM tasks WHERE status = 'queued' AND (not_before IS NULL OR not_before <= ?) LIMIT 1`).get(now());
}

export function claimNextTask() {
  const ts = now();
  const row = db.prepare(`SELECT * FROM tasks WHERE status = 'queued' AND (not_before IS NULL OR not_before <= ?)
    ORDER BY created_at ASC LIMIT 1`).get(ts);
  if (!row) return null;
  const r = db.prepare(`UPDATE tasks SET status = 'running', started_at = ?, updated_at = ?, attempts = attempts + 1
    WHERE id = ? AND status = 'queued'`).run(ts, ts, row.id);
  if (!r.changes) return null;
  return getTask(row.id);
}

export function cancelTask(taskId) {
  const r = db.prepare(`UPDATE tasks SET status = 'cancelled', ended_at = ?, updated_at = ?
    WHERE id = ? AND status IN ('queued','running','blocked')`).run(now(), now(), String(taskId || ''));
  return r.changes > 0;
}

export function retryTask(taskId) {
  const r = db.prepare(`UPDATE tasks SET status = 'queued', error = '', result = NULL, started_at = NULL, ended_at = NULL, not_before = NULL, updated_at = ?
    WHERE id = ? AND status IN ('failed','cancelled','blocked')`).run(now(), String(taskId || ''));
  return r.changes > 0;
}

export function recover() {
  const r = db.prepare(`UPDATE tasks SET status = 'queued', error = '服务重启，已重新排队', updated_at = ?
    WHERE status = 'running'`).run(now());
  return r.changes || 0;
}

export function appendEvent(taskId, evt) {
  try {
    const row = db.prepare('SELECT events FROM tasks WHERE id = ?').get(String(taskId || ''));
    if (!row) return;
    const arr = parseJSON(row.events, []);
    arr.push(evt);
    while (arr.length > 100) arr.shift();
    db.prepare('UPDATE tasks SET events = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(arr), now(), String(taskId || ''));
  } catch { }
}

export function stats() {
  const rows = db.prepare('SELECT status, COUNT(*) c FROM tasks GROUP BY status').all();
  const out = {};
  for (const r of rows) out[r.status] = r.c;
  return out;
}
