// agent-db.mjs - boethos 的本地经验库（SQLite，node:sqlite）。
// 存：应用注册表（路径/进程/标题）、成功配方、动作事件。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(ROOT, 'boethos.db');
const db = new DatabaseSync(DB_PATH);
export function closeDatabase() { db.close(); }

db.exec(`
CREATE TABLE IF NOT EXISTS apps (
  name TEXT PRIMARY KEY,
  exe TEXT,
  process TEXT,
  title TEXT,
  launch TEXT,
  updated TEXT
);
CREATE TABLE IF NOT EXISTS recipes (
  key TEXT PRIMARY KEY,
  steps TEXT,
  ok_count INTEGER DEFAULT 0,
  updated TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT,
  tool TEXT,
  arg TEXT,
  ok INTEGER,
  note TEXT
);
CREATE TABLE IF NOT EXISTS memories (
  key TEXT PRIMARY KEY,
  value TEXT,
  kind TEXT,
  updated TEXT
);
`);
db.exec('PRAGMA busy_timeout=5000');

const SEED = {
  cloudmusic: {
    exe: 'C:\\Program Files\\NetEase\\CloudMusic\\cloudmusic.exe',
    process: 'cloudmusic',
    title: '网易云',
    launch: 'cloudmusic',
  },
  edge: { exe: 'msedge', process: 'msedge', title: 'Edge', launch: 'msedge' },
  notepad: { exe: 'notepad.exe', process: 'notepad', title: '记事本', launch: 'notepad' },
  explorer: { exe: 'explorer.exe', process: 'explorer', title: '文件资源管理器', launch: 'explorer' },
};
for (const [name, v] of Object.entries(SEED)) {
  const row = db.prepare('SELECT name FROM apps WHERE name = ?').get(name);
  if (!row) {
    db.prepare('INSERT INTO apps (name, exe, process, title, launch, updated) VALUES (?,?,?,?,?,?)')
      .run(name, v.exe, v.process, v.title, v.launch, new Date().toISOString());
  }
}

export function getApp(name) {
  const key = String(name || '').toLowerCase();
  const row = db.prepare('SELECT * FROM apps WHERE name = ? OR process = ?').get(key, key);
  return row || null;
}

export function setApp(name, patch = {}) {
  const key = String(name || '').toLowerCase();
  const cur = getApp(key) || {};
  db.prepare(`INSERT INTO apps (name, exe, process, title, launch, updated)
    VALUES (?,?,?,?,?,?)
    ON CONFLICT(name) DO UPDATE SET exe=excluded.exe, process=excluded.process, title=excluded.title, launch=excluded.launch, updated=excluded.updated`)
    .run(key,
      patch.exe || cur.exe || '',
      patch.process || cur.process || key,
      patch.title || cur.title || '',
      patch.launch || cur.launch || key,
      new Date().toISOString());
}

export function getRecipe(key) {
  const row = db.prepare('SELECT * FROM recipes WHERE key = ?').get(String(key || ''));
  if (!row) return null;
  try { return { key: row.key, steps: JSON.parse(row.steps || '[]'), okCount: row.ok_count || 0 }; } catch { return null; }
}

export function setRecipe(key, steps, ok = true) {
  const k = String(key || '');
  const cur = getRecipe(k);
  const count = (cur ? cur.okCount : 0) + (ok ? 1 : 0);
  db.prepare(`INSERT INTO recipes (key, steps, ok_count, updated)
    VALUES (?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET steps=excluded.steps, ok_count=excluded.ok_count, updated=excluded.updated`)
    .run(k, JSON.stringify(steps || []), count, new Date().toISOString());
}

export function logEvent(tool, arg, ok, note) {
  try {
    db.prepare('INSERT INTO events (at, tool, arg, ok, note) VALUES (?,?,?,?,?)')
      .run(new Date().toISOString(), String(tool || ''), String(arg || '').slice(0, 200), ok ? 1 : 0, String(note || '').slice(0, 300));
  } catch { }
}

export function recentEvents(limit = 20) {
  return db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(Number(limit) || 20);
}

export function setMemory(key, value, kind = 'user') {
  const k = String(key || '').trim().slice(0, 80) || 'note';
  const v = String(value || '').trim().slice(0, 2000);
  if (!v) return null;
  db.prepare(`INSERT INTO memories (key, value, kind, updated) VALUES (?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, kind=excluded.kind, updated=excluded.updated`)
    .run(k, v, kind, new Date().toISOString());
  return { key: k, value: v, kind };
}

export function listMemories(limit = 50) {
  return db.prepare('SELECT * FROM memories ORDER BY updated DESC LIMIT ?').all(Math.max(1, Math.min(200, Number(limit) || 50)));
}

export function searchMemories(query, limit = 6) {
  const rows = db.prepare('SELECT * FROM memories ORDER BY updated DESC LIMIT 300').all();
  if (!rows.length) return [];
  const q = String(query || '');
  const grams = new Set();
  for (const m of q.matchAll(/[A-Za-z0-9]{2,}/g)) grams.add(m[0].toLowerCase());
  for (const seg of q.replace(/[^\u4e00-\u9fa5]+/g, ' ').split(/\s+/).filter(Boolean)) {
    for (let i = 0; i + 2 <= seg.length; i++) grams.add(seg.slice(i, i + 2));
  }
  const scored = rows.map((r) => {
    const hay = (r.key + ' ' + r.value).toLowerCase();
    let sc = 0;
    for (const g of grams) if (hay.includes(g)) sc++;
    return Object.assign({}, r, { _sc: sc });
  }).filter((r) => r._sc > 0)
    .sort((a, b) => b._sc - a._sc || (a.updated < b.updated ? 1 : -1))
    .slice(0, limit);
  return scored.map(({ _sc, ...r }) => r);
}

export function goalKey(goal) {
  return 'goal:' + String(goal || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

export function findGoalRecipe(goal) {
  return getRecipe(goalKey(goal));
}

export function saveGoalRecipe(goal, steps, ok = true) {
  if (Array.isArray(steps) && steps.length) setRecipe(goalKey(goal), steps, ok);
}

export { DB_PATH };
