// eval/run.mjs - 通过 /api/chat 跑一组真实任务，输出通过率。
// 用法：node eval/run.mjs [--url http://127.0.0.1:8787] [--tasks eval/tasks.json] [--out eval/results.json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 ? argv[i + 1] : def;
};

const BASE = arg('url', 'http://127.0.0.1:8787').replace(/\/$/, '');
const tasksPath = arg('tasks', path.join(ROOT, 'tasks.json'));
const outPath = arg('out', path.join(ROOT, 'results.json'));
const tasks = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));

async function runOne(t) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), t.timeout || 90000);
  const t0 = Date.now();
  try {
    const res = await fetch(BASE + '/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: 'boethos-4b',
        stream: true,
        options: {
          permission: t.permission || 'full',
          thinking: 'off',
          compress: false,
          research: false,
          mode: 'chat',
          agent: true,
        },
        messages: [{ role: 'user', content: t.prompt }],
      }),
    });
    if (!res.ok) return { id: t.id, name: t.name, ok: false, ms: Date.now() - t0, error: 'HTTP ' + res.status };
    const raw = await res.text();
    let text = '';
    for (const line of raw.split('\n')) {
      const s = line.trim();
      if (!s.startsWith('data:')) continue;
      const d = s.slice(5).trim();
      if (!d || d === '[DONE]') continue;
      try {
        const j = JSON.parse(d);
        const piece = j.delta
          || (j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content)
          || j.content
          || '';
        if (piece) text += piece;
      } catch {
        text += d;
      }
    }
    const ok = new RegExp(t.expect, 'i').test(text);
    return { id: t.id, name: t.name, ok, ms: Date.now() - t0, text: text.slice(0, 400) };
  } catch (e) {
    return { id: t.id, name: t.name, ok: false, ms: Date.now() - t0, error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

const results = [];
for (const t of tasks) {
  const r = await runOne(t);
  results.push(r);
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.id.padEnd(16)} ${String(r.ms).padStart(6)}ms ${r.error || ''}`);
}

const pass = results.filter((r) => r.ok).length;
const summary = {
  at: new Date().toISOString(),
  url: BASE,
  total: results.length,
  pass,
  rate: Number((pass / results.length).toFixed(3)),
  results,
};
fs.writeFileSync(outPath, JSON.stringify(summary, null, 2), 'utf8');
console.log(`\n${pass}/${results.length} passed (${Math.round(summary.rate * 100)}%) -> ${outPath}`);
process.exit(summary.rate >= 0.6 ? 0 : 1);
