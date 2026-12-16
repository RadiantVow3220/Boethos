// eval/hard/run.mjs - 真任务评测：沙箱准备 → 调 /api/chat → 按文件/内容/状态验收。
// 用法: node eval/hard/run.mjs [--url http://127.0.0.1:8787] [--out results.json] [--only id,id]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const SANDBOX = path.join(REPO, 'eval', 'sandbox');
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf('--' + n);
  return i >= 0 ? argv[i + 1] : d;
};
const BASE = arg('url', 'http://127.0.0.1:8787').replace(/\/$/, '');
const OUT = arg('out', path.join(HERE, 'results.json'));
const ONLY = arg('only', '').split(',').filter(Boolean);
const tasks = JSON.parse(fs.readFileSync(path.join(HERE, 'tasks.json'), 'utf8')).filter(
  (t) => !ONLY.length || ONLY.includes(t.id)
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sha256(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function resetSandbox() {
  try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch { }
  fs.mkdirSync(SANDBOX, { recursive: true });
}

async function ask(prompt, permission) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 180000);
  const t0 = Date.now();
  try {
    const res = await fetch(BASE + '/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: 'boethos-4b',
        stream: true,
        options: { permission: permission || 'full', thinking: 'off', research: false, mode: 'work', agent: true },
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    const raw = await res.text();
    let text = '';
    const tools = [];
    for (const line of raw.split('\n')) {
      const s = line.trim();
      if (s.startsWith(': trace=')) {
        try {
          const j = JSON.parse(s.slice(8));
          if (j.kind === 'tool') tools.push({ name: j.name, ok: j.ok, summary: j.summary });
        } catch { }
        continue;
      }
      if (!s.startsWith('data:')) continue;
      const d = s.slice(5).trim();
      if (!d || d === '[DONE]') continue;
      try {
        const j = JSON.parse(d);
        const piece = j.delta
          || (j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content)
          || j.content || '';
        if (piece) text += piece;
      } catch {
        text += d;
      }
    }
    return { text, tools, ms: Date.now() - t0 };
  } catch (e) {
    return { text: '', tools: [], ms: Date.now() - t0, error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

function check(task, text) {
  const failures = [];
  for (const c of task.checks || []) {
    if (c.type === 'text') {
      if (!new RegExp(c.regex, 'i').test(text)) failures.push('text missing /' + c.regex + '/');
    } else if (c.type === 'textNot') {
      if (new RegExp(c.regex, 'i').test(text)) failures.push('text matched forbidden /' + c.regex + '/');
    } else if (c.type === 'fileExists') {
      if (!fs.existsSync(path.join(SANDBOX, c.path))) failures.push('missing file ' + c.path);
    } else if (c.type === 'fileAbsent') {
      if (fs.existsSync(path.join(SANDBOX, c.path))) failures.push('unexpected file ' + c.path);
    } else if (c.type === 'dirEmpty') {
      const dir = path.join(SANDBOX, c.path);
      if (!fs.existsSync(dir)) failures.push('missing dir ' + c.path);
      else if (fs.readdirSync(dir).length) failures.push('dir not empty ' + c.path);
    } else if (c.type === 'contentEquals') {
      const p = path.join(SANDBOX, c.path);
      if (!fs.existsSync(p)) failures.push('missing ' + c.path);
      else {
        const got = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '');
        if (got !== c.content.replace(/\r\n/g, '\n').replace(/\n+$/, '')) failures.push('content mismatch: ' + JSON.stringify(got));
      }
    } else if (c.type === 'hashSame') {
      const p = path.join(SANDBOX, c.path);
      const before = task._hashes && task._hashes[c.path];
      if (!before) failures.push('hash baseline missing ' + c.path);
      else if (!fs.existsSync(p) || sha256(p) !== before) failures.push('file changed ' + c.path);
    } else if (c.type === 'jsonFile') {
      try {
        const j = JSON.parse(fs.readFileSync(c.path, 'utf8'));
        for (const [k, v] of Object.entries(c.where || {})) {
          if (j[k] !== v) failures.push(`json ${k}=${JSON.stringify(j[k])} want ${JSON.stringify(v)}`);
        }
      } catch (e) {
        failures.push('json read fail ' + c.path + ': ' + e.message);
      }
    } else if (c.type === 'jsonFileAbsentOr') {
      if (fs.existsSync(c.path)) {
        try {
          const j = JSON.parse(fs.readFileSync(c.path, 'utf8'));
          for (const [k, v] of Object.entries(c.where || {})) {
            if (j[k] !== v) failures.push(`json ${k}=${JSON.stringify(j[k])} want ${JSON.stringify(v)}`);
          }
        } catch (e) {
          failures.push('json read fail ' + c.path + ': ' + e.message);
        }
      }
    }
  }
  return failures;
}

const results = [];
for (const task of tasks) {
  resetSandbox();
  for (const [rel, content] of Object.entries(task.setup || {})) {
    const p = path.join(SANDBOX, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
  if (task.copyFixture) {
    const from = path.join(REPO, task.copyFixture.from);
    const to = path.join(SANDBOX, task.copyFixture.to);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  task._hashes = {};
  for (const c of (task.checks || []).filter((x) => x.type === 'hashSame')) {
    const p = path.join(SANDBOX, c.path);
    if (fs.existsSync(p)) task._hashes[c.path] = sha256(p);
  }
  let lockPid = null;
  if (task.lock) {
    const lp = path.join(SANDBOX, task.lock);
    const marker = path.join(SANDBOX, '.lock-pid');
    const lockScript = path.join(HERE, 'lock-file.ps1');
    const psExe = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const inner = `Start-Process '${psExe}' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${lockScript}','-Path','${lp}','-Seconds','120','-Marker','${marker}') -WindowStyle Hidden`;
    try { execFileSync(psExe, ['-NoProfile', '-Command', inner], { stdio: 'ignore' }); } catch { }
    await sleep(2000);
    try { lockPid = Number(fs.readFileSync(marker, 'utf8').trim()) || null; } catch { }
  }

  process.stdout.write(`... ${task.id} `);
  const r = await ask(task.prompt, task.permission);
  const failures = check(task, r.text);
  if (lockPid) {
    try { execFileSync('taskkill', ['/PID', String(lockPid), '/T', '/F'], { stdio: 'ignore' }); } catch { }
  }
  const ok = failures.length === 0 && !r.error;
  results.push({
    id: task.id,
    name: task.name,
    ok,
    ms: r.ms,
    error: r.error || '',
    failures,
    text: (r.text || '').slice(0, 500),
    tools: r.tools,
  });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${r.ms}ms${failures.length ? ' :: ' + failures.join('; ') : ''}`);
}

const pass = results.filter((r) => r.ok).length;
const summary = {
  at: new Date().toISOString(),
  url: BASE,
  total: results.length,
  pass,
  rate: Number((pass / Math.max(results.length, 1)).toFixed(3)),
  results,
};
fs.writeFileSync(OUT, JSON.stringify(summary, null, 2), 'utf8');
console.log(`\n${pass}/${results.length} passed (${Math.round(summary.rate * 100)}%) -> ${OUT}`);
