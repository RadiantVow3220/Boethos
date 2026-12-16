#!/usr/bin/env node
// brain-hands.mjs - 4B 大脑 + 0.8B 手脚 + ui-find 执行器的 UI 自动化小循环。
//
// 循环：观察（截图 + Windows OCR）→ 0.8B 给候选打类型标签 → 4B 决定下一步 →
//       ui-find 执行（默认只计划、不点击）→ 再观察，最多 maxSteps 轮。
//
// 用法：
//   node brain-hands.mjs --goal "点击创建文件" --dry-run
//   node brain-hands.mjs --goal "点击创建文件" --fixture shots\fixture-synthetic.json --dry-run
//   node brain-hands.mjs --goal "点击创建文件" --click
//
// 依赖：llama-server 11711（4B 大脑）、11710（0.8B 手脚）、同目录 ui-find.ps1。
// 所有坐标沿用 ui-find 的物理像素约定。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const a = { maxSteps: 3, dryRun: false, json: false, click: false, noHands: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--goal') a.goal = next();
    else if (k === '--window') a.window = next();
    else if (k === '--fixture') a.fixture = next();
    else if (k === '--max-steps') a.maxSteps = Number(next());
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '--click') a.click = true;
    else if (k === '--json') a.json = true;
    else if (k === '--no-hands') a.noHands = true;
    else if (k === '--brain-url') a.brainUrl = next();
    else if (k === '--hands-url') a.handsUrl = next();
    else if (k === '--out') a.out = next();
    else throw new Error('unknown arg: ' + k);
  }
  if (!a.goal) throw new Error('need --goal "<目标>"');
  a.dryRun = a.dryRun || !a.click;
  a.brainUrl = a.brainUrl || 'http://127.0.0.1:11711';
  a.handsUrl = a.handsUrl || 'http://127.0.0.1:11710';
  return a;
}

const A = parseArgs(process.argv.slice(2));
const Shots = path.join(__dirname, 'shots');
fs.mkdirSync(Shots, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const TraceFile = A.out || path.join(Shots, `agent-${stamp}.jsonl`);
const UiFind = path.join(__dirname, 'ui-find.ps1');

function runPs(args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const p = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', UiFind, ...args], {
      stdio: 'ignore', // 沙箱里不能用 pipe，结果一律走 -OutFile
      windowsHide: true,
    });
    const timer = setTimeout(() => { try { p.kill(); } catch {} reject(new Error('ui-find timeout')); }, timeoutMs);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
}

async function completion(baseUrl, prompt, schema, nPredict) {
  const body = {
    prompt,
    n_predict: nPredict,
    temperature: 0,
    cache_prompt: false,
    json_schema: schema,
  };
  const res = await fetch(baseUrl + '/completion', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`${baseUrl} HTTP ${res.status}`);
  const j = await res.json();
  const text = String(j.content || '').trim();
  return JSON.parse(text);
}

async function observe() {
  if (A.fixture) {
    const j = JSON.parse(fs.readFileSync(A.fixture, 'utf8'));
    return { image: j.image || A.fixture, lines: j.lines || [] };
  }
  const out = path.join(Shots, `obs-${stamp}-${Date.now()}.json`);
  const code = await runPs(['-OcrDump', '-OutFile', out], 60000);
  if (!fs.existsSync(out)) throw new Error('OCR observation failed (exit ' + code + ')');
  const j = JSON.parse(fs.readFileSync(out, 'utf8'));
  return { image: j.image, lines: j.lines || [] };
}

function candidatesFrom(lines) {
  const out = [];
  const seen = new Set();
  for (const line of lines) {
    const text = String(line.text || '').trim();
    if (!text) continue;
    if (/^\d+$/.test(text)) continue; // 网格刻度
    if (text.length > 80) continue;
    const words = Array.isArray(line.words) ? line.words : [];
    if (!words.length) continue;
    const x0 = Math.min(...words.map((w) => w.x));
    const y0 = Math.min(...words.map((w) => w.y));
    const x1 = Math.max(...words.map((w) => w.x + w.w));
    const y1 = Math.max(...words.map((w) => w.y + w.h));
    if (x1 - x0 < 8 || y1 - y0 < 8) continue;
    const key = text + '@' + Math.round(x0 / 8) + ',' + Math.round(y0 / 8);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ text, rect: [Math.round(x0), Math.round(y0), Math.round(x1), Math.round(y1)], center: [Math.round((x0 + x1) / 2), Math.round((y0 + y1) / 2)] });
    if (out.length >= 30) break;
  }
  return out;
}

const HANDS_SCHEMA = {
  type: 'object',
  properties: { type: { type: 'string', enum: ['button', 'menu', 'link', 'text', 'other'] } },
  required: ['type'],
  additionalProperties: false,
};

const HANDS_PROMPT = (text) => `判断这行界面文字最可能是什么控件，只输出 JSON：{"type":"button|menu|link|text|other"}\n文字：${text}`;

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = idx++;
      if (i >= items.length) return;
      try { out[i] = await fn(items[i], i); } catch (e) { out[i] = { error: e.message }; }
    }
  });
  await Promise.all(workers);
  return out;
}

async function tagHands(cands) {
  if (A.noHands) return cands.map((c) => ({ ...c, type: 'unknown' }));
  const tags = await mapPool(cands, 6, (c) =>
    completion(A.handsUrl, HANDS_PROMPT(c.text), HANDS_SCHEMA, 16).then((r) => r.type).catch(() => 'unknown'),
  );
  return cands.map((c, i) => ({ ...c, type: tags[i] || 'unknown' }));
}

const BRAIN_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['click', 'done', 'fail'] },
    target: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['action', 'target', 'reason'],
  additionalProperties: false,
};

function brainPrompt(state) {
  const list = state.candidates.map((c, i) => `${i}|${c.text}|${c.type}|${c.center[0]},${c.center[1]}`).join('\n');
  const hist = state.history.length ? state.history.join('；') : '无';
  return `你是 UI 自动化的大脑，根据当前屏幕上的候选文字决定下一步动作。
目标：${state.goal}
已执行历史：${hist}
当前候选（编号|文字|类型|中心x,y）：
${list || '(空)'}
规则：
- 候选里有明显对应目标的控件 → 输出 click，target 必须原样复制候选里的文字
- 只有当候选文字与目标关键词至少有 2 个连续相同汉字时，才算对应
- 目标已经达成或不需要动作 → done
- 候选里找不到对应目标 → fail，不要猜测，不要凭空造候选里的文字
只输出 JSON：{"action":"click|done|fail","target":"候选文字或空字符串","reason":"一句话"}`;
}

function normText(s) {
  return String(s || '').replace(/\s+/g, '').toLowerCase();
}

function goalCore(goal) {
  return normText(goal).replace(/^(请|帮我|麻烦)?(点击|点开|打开|选择|找到|定位|关闭|输入)/, '');
}

function lcsLen(a, b) {
  if (!a || !b) return 0;
  let best = 0;
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = a[i - 1] === b[j - 1] ? diag + 1 : 0;
      if (prev[j] > best) best = prev[j];
      diag = tmp;
    }
  }
  return best;
}

async function decide(state) {
  return completion(A.brainUrl, brainPrompt(state), BRAIN_SCHEMA, 96);
}

async function executeClick(target) {
  const out = path.join(Shots, `exec-${stamp}-${Date.now()}.json`);
  const args = ['-Text', target, '-Click', '-OutFile', out];
  if (A.window) args.push('-Window', A.window);
  const code = await runPs(args, 120000);
  let result = null;
  if (fs.existsSync(out)) result = JSON.parse(fs.readFileSync(out, 'utf8'));
  return { exitCode: code, result };
}

function trace(entry) {
  fs.appendFileSync(TraceFile, JSON.stringify(entry) + '\n', 'utf8');
}

async function main() {
  const steps = [];
  let obs = await observe();
  for (let step = 1; step <= A.maxSteps; step++) {
    const cands = candidatesFrom(obs.lines);
    const tagged = await tagHands(cands);
    const decision = await decide({ goal: A.goal, candidates: tagged, history: steps.map((s) => s.summary) });
    if (decision.action === 'click') {
      const target = String(decision.target || '').trim();
      const inList = tagged.some((c) => c.text === target);
      const overlap = lcsLen(goalCore(A.goal), normText(target));
      if (!inList || overlap < 2) {
        decision.reason = 'guard: ' + (!inList ? 'target 不在候选里' : `与目标关键词只重合 ${overlap} 字`);
        decision.action = 'fail';
        decision.target = '';
      }
    }
    const entry = {
      step,
      at: new Date().toISOString(),
      candidates: tagged.length,
      handsSample: tagged.slice(0, 8).map((c) => `${c.text}:${c.type}`),
      decision,
      dryRun: A.dryRun,
    };

    if (decision.action === 'click' && decision.target && !A.dryRun) {
      const exec = await executeClick(decision.target);
      entry.exec = exec;
      entry.summary = `click ${decision.target} → exit ${exec.exitCode}`;
      steps.push(entry);
      trace(entry);
      if (exec.result && exec.result.clicked === false) {
        entry.summary = `click ${decision.target} → 点击注入被拒（Low IL 沙箱/权限）`;
        break;
      }
      obs = await observe();
      continue;
    }

    if (decision.action === 'done' || decision.action === 'fail' || A.dryRun) {
      if (A.dryRun && decision.action === 'click') {
        entry.summary = `(dry-run) would click ${decision.target}`;
        entry.exec = { exitCode: null, result: { planned: true, target: decision.target } };
      } else {
        entry.summary = `${decision.action}${decision.target ? ' ' + decision.target : ''}`;
      }
      steps.push(entry);
      trace(entry);
      break;
    }
    entry.summary = `${decision.action} ${decision.target || ''}`;
    steps.push(entry);
    trace(entry);
  }

  const last = steps[steps.length - 1] || {};
  const summary = {
    ok: last.decision ? last.decision.action !== 'fail' : false,
    goal: A.goal,
    dryRun: A.dryRun,
    fixture: A.fixture || null,
    steps: steps.length,
    final: last.decision || null,
    trace: TraceFile,
  };
  if (A.json) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(`goal: ${A.goal}  (dryRun=${A.dryRun})`);
    for (const s of steps) console.log(`  step ${s.step}: ${s.summary}  [hands: ${s.handsSample.join(', ')}]`);
    console.log(`trace: ${TraceFile}`);
  }
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
