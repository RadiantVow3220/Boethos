#!/usr/bin/env node
// boethos.mjs - boethos 的 agent 入口：观察 -> 决策 -> 执行 -> 再观察。
//
// 组件：
//   - 眼睛：ui-find.ps1 -OcrDump（Windows OCR，全屏文字 + 矩形）
//   - 手脚：qwen3.5-0.8b（127.0.0.1:11710）给候选打类型标签（提示级）
//   - 大脑：qwen3.5-4b（127.0.0.1:11711）输出下一步工具调用 JSON
//   - 执行：click 走 ui-find，type/key/scroll 走 boethos-input.ps1
//
// 默认 dry-run（只规划不执行）；加 --allow-act 才真正操作桌面。
//
// 用法：
//   node boethos.mjs --goal "点击软件更新" --dry-run
//   node boethos.mjs --goal "点击创建文件" --fixture shots\fixture-synthetic.json --dry-run
//   node boethos.mjs --goal "在搜索框输入 hello 并回车" --allow-act
//
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const Shots = path.join(__dirname, 'shots');
fs.mkdirSync(Shots, { recursive: true });
const UiFind = path.join(__dirname, 'ui-find.ps1');
const InputPs = path.join(__dirname, 'boethos-input.ps1');
const PsScript = path.join(__dirname, 'boethos-ps.ps1');
const PyTools = path.join(__dirname, 'tools', 'boethos_tools.py');
const WeeklyScript = path.join(__dirname, 'tools', 'weekly_report.py');
const OutlookScript = path.join(__dirname, 'boethos-outlook.ps1');
const OutlookUi = path.join(__dirname, 'boethos-outlook-ui.ps1');
const FailLog = path.join(__dirname, 'shots', 'failures.jsonl');

function parseArgs(argv) {
  const a = { maxSteps: 5, dryRun: true, json: false, noHands: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--goal') a.goal = next();
    else if (k === '--window') a.window = next();
    else if (k === '--fixture') a.fixture = next();
    else if (k === '--max-steps') a.maxSteps = Number(next());
    else if (k === '--allow-act') a.dryRun = false;
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '--json') a.json = true;
    else if (k === '--brief') a.brief = true;
    else if (k === '--no-hands') a.noHands = true;
    else if (k === '--brain-url') a.brainUrl = next();
    else if (k === '--hands-url') a.handsUrl = next();
    else if (k === '--out') a.out = next();
    else throw new Error('unknown arg: ' + k);
  }
  if (!a.goal) throw new Error('need --goal "<目标>"');
  a.brainUrl = a.brainUrl || 'http://127.0.0.1:11711';
  a.handsUrl = a.handsUrl || 'http://127.0.0.1:11710';
  return a;
}

const A = parseArgs(process.argv.slice(2));
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const TraceFile = A.out || path.join(Shots, `boethos-${stamp}.jsonl`);

function run(cmd, args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => { try { p.kill(); } catch {} reject(new Error(cmd + ' timeout')); }, timeoutMs);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
}

function runPs(script, args, timeoutMs = 120000) {
  return run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], timeoutMs);
}

async function completion(baseUrl, prompt, schema, nPredict) {
  const res = await fetch(baseUrl + '/completion', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ prompt, n_predict: nPredict, temperature: 0, cache_prompt: false, json_schema: schema }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`${baseUrl} HTTP ${res.status}`);
  const j = await res.json();
  return JSON.parse(String(j.content || '').trim());
}

async function observe() {
  if (A.fixture) {
    const j = JSON.parse(fs.readFileSync(A.fixture, 'utf8'));
    return { image: j.image || A.fixture, lines: j.lines || [] };
  }
  const out = path.join(Shots, `obs-${Date.now()}.json`);
  await runPs(UiFind, ['-OcrDump', '-OutFile', out], 60000);
  if (!fs.existsSync(out)) throw new Error('OCR observation failed');
  const j = JSON.parse(fs.readFileSync(out, 'utf8'));
  return { image: j.image, lines: j.lines || [] };
}

function candidatesFrom(lines) {
  const out = [];
  const seen = new Set();
  for (const line of lines) {
    const text = String(line.text || '').trim();
    if (!text || /^\d+$/.test(text) || text.length > 80) continue;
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
    out.push({
      text,
      rect: [Math.round(x0), Math.round(y0), Math.round(x1), Math.round(y1)],
      center: [Math.round((x0 + x1) / 2), Math.round((y0 + y1) / 2)],
    });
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

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = idx++;
      if (i >= items.length) return;
      try { out[i] = await fn(items[i], i); } catch { out[i] = null; }
    }
  });
  await Promise.all(workers);
  return out;
}

async function tagHands(cands) {
  if (A.noHands) return cands.map((c) => ({ ...c, type: 'unknown' }));
  const tags = await mapPool(cands, 6, (c) =>
    completion(A.handsUrl, `判断这行界面文字最可能是什么控件，只输出 JSON：{"type":"button|menu|link|text|other"}\n文字：${c.text}`, HANDS_SCHEMA, 16).then((r) => r.type),
  );
  return cands.map((c, i) => ({ ...c, type: tags[i] || 'unknown' }));
}

const TOOLS = ['time', 'open_app', 'open_url', 'ps_run', 'web_search', 'web_fetch', 'office_read', 'office_stats', 'office_write', 'weekly_report', 'outlook', 'outlook_read', 'outlook_send', 'remember', 'recall', 'click_text', 'type_text', 'press_key', 'scroll', 'wait', 'done', 'fail'];

const BRAIN_SCHEMA = {
  type: 'object',
  properties: {
    tool: { type: 'string', enum: TOOLS },
    arg: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['tool', 'arg', 'reason'],
  additionalProperties: false,
};

function normText(s) {
  return String(s || '').replace(/\s+/g, '').toLowerCase();
}

function goalCore(goal) {
  return normText(goal).replace(/^(请|帮我|麻烦)?(点击|点开|打开|选择|找到|定位|关闭|输入|在)/, '');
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

const TOOL_DESC = {
  time: '- time，参数=空字符串（返回本机当前时间与时间戳）',
  open_app: '- open_app，参数=edge|chrome|firefox|cloudmusic|wechat|notepad|calc|explorer（打开本机应用）',
  open_url: '- open_url，参数=https:// 开头的网址（用默认浏览器打开）',
  ps_run: '- ps_run，参数=PowerShell 命令（只允许 Get-* / Test-Path / Resolve-Path / Copy-Item / Move-Item / Rename-Item / New-Item（路径必须在 D:\\AI 下）/ Start-Process notepad|calc|mspaint|explorer|winver|charmap）',
  web_search: '- web_search，参数=搜索词（联网搜索，返回标题/链接/摘要）',
  web_fetch: '- web_fetch，参数=https:// 开头的网址（抓网页正文）',
  office_read: '- office_read，参数=D:\\AI 下的 .docx/.xlsx/.pptx 路径',
  office_stats: '- office_stats，参数=同上（统计行数/列数/空值/数值范围）',
  office_write: '- office_write，参数=JSON：{"path":"D:\\\\AI\\\\xxx.docx","payload":{...}}（按扩展名生成 Word/Excel/PPT）',
  weekly_report: '- weekly_report，参数=D:\\AI 下的 .docx/.md 路径（按最近 7 天生成周报）',
  outlook: '- outlook：写草稿用顶层字段 to/subject/body（arg 留空），或 {"action":"open"} 打开应用；不会自动发送',
  outlook_read: '- outlook_read，参数=空字符串（读 Outlook 当前阅读窗格的文字）',
  outlook_send: '- outlook_send：用顶层字段 to、subject、body、confirm=true，arg 留空（真的发送！只有用户明确确认过才能用）',
  remember: '- remember，参数=要长期记住的一句话（偏好/路径/项目状态）',
  recall: '- recall，参数=关键词（回忆之前记住的内容）',
  click_text: '- click_text，参数=候选里的文字（必须原样复制）',
  type_text: '- type_text，参数=要输入的文字（会输入到当前焦点）',
  press_key: '- press_key，参数=Enter|Tab|Escape|Up|Down|Left|Right|Backspace|F5',
  scroll: '- scroll，参数=up 或 down 加冒号和像素，例如 down:600（≤2000）',
  wait: '- wait，参数=毫秒 100-5000',
  done: '- done，目标已达成',
  fail: '- fail，做不到',
};

function menuFor(goal) {
  const g = String(goal);
  if (/(搜索|搜一下|查一下|查询|新闻|最新|联网|资料)/.test(g)) {
    return ['web_search', 'web_fetch', 'remember', 'recall', 'done', 'fail'];
  }
  if (/(文档|表格|PPT|Word|Excel|docx|xlsx|pptx|周报|纪要|报告|读一下|写一份|邮件|mail)/i.test(g)) {
    return ['office_read', 'office_stats', 'office_write', 'weekly_report', 'outlook', 'outlook_read', 'outlook_send', 'remember', 'recall', 'done', 'fail'];
  }
  return ['time', 'open_app', 'open_url', 'ps_run', 'web_search', 'web_fetch', 'office_read', 'office_stats', 'office_write', 'weekly_report', 'outlook', 'outlook_read', 'outlook_send', 'remember', 'recall', 'click_text', 'type_text', 'press_key', 'scroll', 'wait', 'done', 'fail'];
}

function brainPrompt(state) {
  const list = state.candidates.map((c, i) => `${i}|${c.text}|${c.type}|${c.center[0]},${c.center[1]}`).join('\n');
  const hist = state.history.length ? state.history.join('；') : '无';
  return `你是 boethos 的 agent 大脑，根据屏幕候选文字决定下一步。
目标：${state.goal}
已执行历史：${hist}
上一步屏幕变化：${state.diff || '初始观察'}
上一步工具输出：${state.output || '无'}
当前候选（编号|文字|类型|中心x,y）：
${list || '(空)'}
可用工具：
${state.menu.map((t) => TOOL_DESC[t]).join('\n')}
规则：
- 能用 PowerShell 程序化完成的目标（查进程/查路径/打开应用等）优先用 ps_run，不要用坐标点击。
- ps_run 里的路径用单反斜杠，原样复制目标路径。
- web_search/web_fetch 完成后，done 的 reason 用一句话说搜到了什么，不要只说"在"。
- 如果上一步工具输出已经回答了目标（例如输出 True/False 或结果列表），直接 done，不要重复执行同一命令。
- 如果上一步输出是 False 或报错，不要 done，应该修正命令或换方法。
- 问时间用 time；打开应用用 open_app；打开网址用 open_url。
- ps_run 命令里的路径必须原样复制目标里的路径，不要截断。
- 发邮件必须用 outlook_send，参数里 confirm 必须是 true；用户没明确说"发"就只用 outlook 写草稿。
- 邮件的 to/subject/body/confirm 要填在顶层字段里（不要塞进 arg）。
- to 是"到/发给"后面的收件人地址，不是"从/发件人"后面的地址。
- outlook_read 读的是 Outlook 当前阅读窗格；读不到就直说。
- 只有必须操作界面、且没法程序化完成时，才用 click_text；click 时 boethos 会优先尝试 UI Automation 调用，失败才用鼠标坐标。
- 一次只做一个动作；需要多步就分多轮，做完会重新观察。
- click_text 的 arg 必须原样来自候选；候选里没有对应目标就 fail，不要猜、不要编造。
说话方式（reason 字段）：
- 像人，不像客服；一句人话，不超 30 字。
- 不用"好的 / 马上 / 为您服务 / 作为 AI"这类话。
- 不确定就说不确定；有更省事的路子就直接说。
- done 时直接说结果本身：存在类问题答"在。/不在。"；搜索/读文档/统计类用一句话说看到了什么，不要只说"在"。
- fail 时说卡在哪（"路径不在 D:\AI 下，没动。"）。
只输出 JSON：{"tool":"...","arg":"...","reason":"一句话"}`;
}

async function decide(state) {
  const schema = {
    type: 'object',
    properties: {
      tool: { type: 'string', enum: state.menu },
      arg: { type: 'string' },
      reason: { type: 'string' },
      to: { type: 'string' },
      subject: { type: 'string' },
      body: { type: 'string' },
      confirm: { type: 'boolean' },
    },
    required: ['tool', 'arg', 'reason'],
    additionalProperties: false,
  };
  return completion(A.brainUrl, brainPrompt(state), schema, 320);
}

function editDistance(a, b) {
  a = String(a || ''); b = String(b || '');
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const prev = new Array(n + 1).fill(0).map((_, j) => j);
  for (let i = 1; i <= m; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[n];
}

function emailFields(decision) {
  const out = { ...decision };
  if (!out.to && out.arg) {
    for (const line of String(out.arg).split(/\r?\n/)) {
      const m = /^\s*(to|from|subject|body|confirm)\s*[:：]\s*(.*)$/i.exec(line);
      if (!m) continue;
      const k = m[1].toLowerCase();
      const v = m[2].trim();
      if (k === 'confirm') out.confirm = /^(true|yes|1)$/i.test(v);
      else out[k] = v;
    }
  }
  return out;
}

function goalRecipient(goal) {
  const g = String(goal);
  const m = /(?:到|发给|收件人[:：]?|给)\s*([^\s，。;；]+@[^\s，。;；]+)/.exec(g);
  if (m) return m[1].toLowerCase();
  const emails = (g.match(/[^\s@，。;；]+@[^\s@，。;；]+\.[^\s@，。;；]+/g) || []).map((x) => x.toLowerCase());
  if (!emails.length) return null;
  if (emails.length === 1) return emails[0];
  // 多个地址时，排除“从/发件人”后面的地址，优先最后一个
  const fromM = /(?:从|发件人[:：]?)\s*([^\s，。;；]+@[^\s，。;；]+)/.exec(g);
  const fromAddr = fromM ? fromM[1].toLowerCase() : null;
  const candidates = emails.filter((e) => e !== fromAddr);
  return candidates.length ? candidates[candidates.length - 1] : emails[emails.length - 1];
}

// 从用户目标里确定性地提取收件人/主题/正文，小模型填空不可靠时兜底。
function extractEmailPlan(goal) {
  const g = String(goal);
  const to = goalRecipient(g);
  let subject = '';
  const sm = /主题\s*[:：]?\s*([^\n，。;；]+)/.exec(g);
  if (sm) subject = sm[1].trim();
  let body = '';
  const bm = /正文\s*[:：]?\s*([\s\S]+)$/.exec(g);
  if (bm) body = bm[1].trim();
  if (!body) {
    const cm = /内容\s*[:：]?\s*([\s\S]+)$/.exec(g);
    if (cm) body = cm[1].trim();
  }
  return { to, subject, body };
}

// 确定性护栏：把不合法/危险的决策改成 fail
function guard(decision, cands, menu) {
  const fail = (why) => ({ tool: 'fail', arg: '', reason: 'guard: ' + why });
  if (menu && !menu.includes(decision.tool)) return fail('当前任务不适用工具 ' + decision.tool);
  if (decision.tool === 'time') {
    return decision;
  }
  if (decision.tool === 'open_app') {
    const app = String(decision.arg || '').trim().toLowerCase().replace(/\.exe$/, '');
    const apps = ['edge', 'chrome', 'firefox', 'cloudmusic', 'wechat', 'notepad', 'calc', 'explorer'];
    if (!apps.includes(app)) return fail('应用不在白名单');
    return { ...decision, arg: app };
  }
  if (decision.tool === 'open_url') {
    const url = String(decision.arg || '').trim();
    if (!/^https?:\/\//i.test(url)) return fail('只允许 http(s) 网址');
    if (/127\.0\.0\.1|localhost/i.test(url)) return fail('不允许打开本机地址');
    return decision;
  }
  if (decision.tool === 'ps_run') {
    const cmd = String(decision.arg || '').trim();
    if (!cmd || cmd.length > 300) return fail('命令为空或过长');
    if (/[;|&><`]/.test(cmd) || cmd.includes('$(')) return fail('不允许管道/串联/重定向');
    if (/\b(remove|set|stop|restart|format|invoke|reg|del|rd|taskkill|shutdown|schtasks|net|sc|icacls|takeown|diskpart|bcdedit|vssadmin|mountvol|wevtutil|powershell)\b/i.test(cmd)) return fail('命令不在白名单');
    const m = /^(Get-[A-Za-z]+|Test-Path|Resolve-Path|Copy-Item|Move-Item|Rename-Item|New-Item|Start-Process)\b(.*)$/.exec(cmd);
    if (!m) return fail('命令不在白名单');
    if (/(copy-item|move-item|rename-item|new-item|get-childitem|get-content)/i.test(cmd)) {
      const paths = cmd.match(/[A-Za-z]:[\\/][^\s'"]+/g) || [];
      if (!paths.length) return fail('文件操作需要 D:\\AI 下的绝对路径');
      for (const p of paths) {
        const norm = p.replace(/\//g, '\\');
        if (!/^d:\\ai(\\|$)/i.test(norm)) return fail('路径必须在 D:\\AI 下');
      }
    }
    if (m[1].toLowerCase() === 'start-process') {
      const raw = m[2].trim().replace(/^"|"$/g, '');
      if (!/^https?:\/\//i.test(raw)) {
        const app = raw.replace(/\.exe$/i, '');
        if (!/^(notepad|calc|mspaint|explorer|winver|charmap|msedge|chrome|firefox|cloudmusic|wechat|qq|code|vlc)$/i.test(app)) return fail('应用不在白名单');
      }
    }
    const pathInGoal = /[A-Za-z]:\\[^\s'"]+/.exec(A.goal);
    if (pathInGoal && !cmd.includes(pathInGoal[0])) return fail('命令里的路径与目标不一致');
    return decision;
  }
  if (decision.tool === 'web_search') {
    const q = String(decision.arg || '').trim();
    if (!q || q.length > 100) return fail('搜索词为空或过长');
    return decision;
  }
  if (decision.tool === 'web_fetch') {
    const u = String(decision.arg || '').trim();
    if (!/^https?:\/\//i.test(u)) return fail('只允许 http(s) 网址');
    if (/127\.0\.0\.1|localhost/i.test(u)) return fail('不允许抓本机地址');
    return decision;
  }
  if (decision.tool === 'office_read' || decision.tool === 'office_stats') {
    const p = String(decision.arg || '').trim();
    if (!/^d:\\ai\\/i.test(p)) return fail('路径必须在 D:\\AI 下');
    if (!/\.(docx|xlsx|pptx)$/i.test(p)) return fail('只支持 docx/xlsx/pptx');
    return decision;
  }
  if (decision.tool === 'weekly_report') {
    const p = String(decision.arg || '').trim();
    if (!/^d:\\ai\\/i.test(p)) return fail('路径必须在 D:\\AI 下');
    if (!/\.(docx|md)$/i.test(p)) return fail('周报只支持 .docx/.md');
    return decision;
  }
  if (decision.tool === 'office_write') {
    let payload;
    try { payload = JSON.parse(String(decision.arg || '')); } catch { return fail('参数不是合法 JSON'); }
    const p = String(payload.path || '');
    if (!/^d:\\ai\\/i.test(p)) return fail('路径必须在 D:\\AI 下');
    if (!/\.(docx|xlsx|pptx)$/i.test(p)) return fail('只支持 docx/xlsx/pptx');
    if (!payload.payload || typeof payload.payload !== 'object') return fail('缺少 payload');
    if (String(decision.arg).length > 20000) return fail('内容太长');
    return decision;
  }
  if (decision.tool === 'remember') {
    const t = String(decision.arg || '').trim();
    if (!t || t.length > 200) return fail('记忆内容为空或过长');
    return decision;
  }
  if (decision.tool === 'recall') {
    const q = String(decision.arg || '').trim();
    if (!q || q.length > 100) return fail('查询词为空或过长');
    return decision;
  }
  if (decision.tool === 'outlook') {
    let p;
    try { p = JSON.parse(String(decision.arg || '')); } catch { return fail('参数不是合法 JSON'); }
    const action = String(p.action || '');
    if (!['draft', 'open'].includes(action)) return fail('action 只能是 draft/open');
    if (action === 'draft') {
      const to = String(p.to || '').trim();
      if (to && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return fail('收件人邮箱格式不对');
      if (String(p.subject || '').length > 200) return fail('主题太长');
      if (String(p.body || '').length > 2000) return fail('正文太长');
    }
    return decision;
  }
  if (decision.tool === 'outlook_read') {
    return decision;
  }
  if (decision.tool === 'outlook_send') {
    const d = emailFields(decision);
    const plan = extractEmailPlan(A.goal);
    // 目标文字是唯一权威：优先用从目标里解析出的收件人，模型填错（常见：填成"从"后面的发件人）直接覆盖
    const to = (plan.to || String(d.to || '').trim().toLowerCase());
    if (!to) return fail('没解析出收件人地址');
    const subject = plan.subject || String(d.subject || '').trim();
    const body = plan.body || String(d.body || '').trim();
    const goalSaysSend = /发送|发一封|发邮件|发到|发给/.test(A.goal);
    const confirmed = d.confirm === true || goalSaysSend;
    if (!confirmed) return fail('发送必须带 confirm:true（用户明确确认过）');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return fail('收件人邮箱格式不对');
    if (!subject) return fail('没解析出主题（在目标里写“主题：…”）');
    if (body.length > 3000) return fail('正文太长');
    return { ...d, to, subject, body, correctedTo: plan.to && d.to && String(d.to).trim().toLowerCase() !== plan.to };
  }
  if (decision.tool === 'click_text') {
    const rawTarget = String(decision.arg || '').trim();
    if (!rawTarget) return fail('target 为空');
    const nt = normText(rawTarget);
    let match = cands.find((c) => c.text === rawTarget);
    // 大脑可能只写关键词而不是整行 OCR 文本：允许规范化的包含匹配，并回填候选原文
    if (!match && nt.length >= 2) match = cands.find((c) => normText(c.text).includes(nt));
    if (!match && nt.length >= 2) match = cands.find((c) => nt.includes(normText(c.text)) && normText(c.text).length >= 2);
    if (!match) return fail('target 不在候选里');
    const overlap = lcsLen(goalCore(A.goal), normText(match.text));
    if (overlap < 2) return fail(`与目标关键词只重合 ${overlap} 字`);
    return { ...decision, arg: match.text, matchedText: true };
  }
  if (decision.tool === 'type_text') {
    const t = String(decision.arg || '');
    if (!t.length || t.length > 200) return fail('输入文字长度不合法');
    return decision;
  }
  if (decision.tool === 'press_key') {
    const ok = ['Enter', 'Tab', 'Escape', 'Up', 'Down', 'Left', 'Right', 'Backspace', 'F5'];
    if (!ok.includes(String(decision.arg || ''))) return fail('按键不在白名单');
    return decision;
  }
  if (decision.tool === 'scroll') {
    const m = /^(up|down):(\d{1,4})$/.exec(String(decision.arg || ''));
    if (!m) return fail('滚动参数格式不对');
    if (Number(m[2]) > 2000) return fail('滚动幅度超过 2000');
    return decision;
  }
  if (decision.tool === 'wait') {
    const ms = Number(decision.arg);
    if (!Number.isFinite(ms) || ms < 100 || ms > 5000) return fail('等待时间不合法');
    return decision;
  }
  return decision;
}

async function runPy(args) {
  const out = path.join(Shots, `py-${Date.now()}.json`);
  const code = await run('python', [PyTools, ...args, '--out', out], 120000);
  const result = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null;
  return { exitCode: code, result };
}

async function execute(decision) {
  if (decision.tool === 'time') {
    const now = new Date();
    return {
      exitCode: 0,
      result: {
        ok: true,
        local: now.toLocaleString('zh-CN', { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
        iso: now.toISOString(),
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        epochMs: now.getTime(),
      },
    };
  }
  if (decision.tool === 'open_app') {
    const map = {
      edge: 'msedge', chrome: 'chrome', firefox: 'firefox', cloudmusic: 'cloudmusic',
      wechat: 'wechat', notepad: 'notepad', calc: 'calc', explorer: 'explorer',
    };
    const out = path.join(Shots, `open-${Date.now()}.json`);
    const code = await runPs(PsScript, ['-Command', 'Start-Process ' + map[decision.arg], '-OutFile', out], 30000);
    const result = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null;
    return { exitCode: code, result };
  }
  if (decision.tool === 'open_url') {
    const out = path.join(Shots, `open-${Date.now()}.json`);
    const code = await runPs(PsScript, ['-Command', 'Start-Process "' + decision.arg + '"', '-OutFile', out], 30000);
    const result = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null;
    return { exitCode: code, result };
  }
  if (decision.tool === 'ps_run') {
    const out = path.join(Shots, `ps-${Date.now()}.json`);
    const code = await runPs(PsScript, ['-Command', decision.arg, '-OutFile', out], 60000);
    const result = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null;
    return { exitCode: code, result };
  }
  if (decision.tool === 'web_search') return runPy(['search', '--query', decision.arg, '--n', '6']);
  if (decision.tool === 'web_fetch') return runPy(['fetch', '--url', decision.arg]);
  if (decision.tool === 'office_read') return runPy(['office_read', '--path', decision.arg]);
  if (decision.tool === 'office_stats') return runPy(['office_stats', '--path', decision.arg]);
  if (decision.tool === 'office_write') {
    const payload = JSON.parse(decision.arg);
    const tmp = path.join(Shots, `payload-${Date.now()}.json`);
    fs.writeFileSync(tmp, JSON.stringify(payload.payload), 'utf8');
    return runPy(['office_write', '--path', payload.path, '--payload', tmp]);
  }
  if (decision.tool === 'weekly_report') {
    const jout = path.join(Shots, `weekly-${Date.now()}.json`);
    const code = await run('python', [WeeklyScript, '--days', '7', '--out', decision.arg, '--json-out', jout], 120000);
    const result = fs.existsSync(jout) ? JSON.parse(fs.readFileSync(jout, 'utf8')) : null;
    return { exitCode: code, result };
  }
  if (decision.tool === 'outlook') {
    const p = JSON.parse(decision.arg);
    const out = path.join(Shots, `outlook-${Date.now()}.json`);
    const args = ['-Action', String(p.action || 'draft'), '-OutFile', out];
    if (p.to) args.push('-To', String(p.to));
    if (p.subject) args.push('-Subject', String(p.subject));
    if (p.body) args.push('-Body', String(p.body));
    const code = await runPs(OutlookScript, args, 60000);
    const result = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null;
    return { exitCode: code, result };
  }
  if (decision.tool === 'outlook_read') {
    const out = path.join(Shots, `outlook-read-${Date.now()}.json`);
    const code = await runPs(OutlookUi, ['-Action', 'read', '-OutFile', out], 60000);
    const result = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null;
    return { exitCode: code, result };
  }
  if (decision.tool === 'outlook_send') {
    const out = path.join(Shots, `outlook-send-${Date.now()}.json`);
    const args = ['-Action', 'send', '-To', String(decision.to), '-Subject', String(decision.subject),
      '-Body', String(decision.body || ''), '-ConfirmText', 'SEND', '-AllowSend', '-OutFile', out];
    const code = await runPs(OutlookUi, args, 180000);
    const result = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null;
    return { exitCode: code, result };
  }
  if (decision.tool === 'outlook' && decision.to) {
    const out = path.join(Shots, `outlook-${Date.now()}.json`);
    const args = ['-Action', 'draft', '-To', String(decision.to), '-Subject', String(decision.subject || ''), '-Body', String(decision.body || ''), '-OutFile', out];
    const code = await runPs(OutlookScript, args, 60000);
    const result = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null;
    return { exitCode: code, result };
  }
  if (decision.tool === 'remember') return runPy(['remember', '--text', decision.arg]);
  if (decision.tool === 'recall') return runPy(['recall', '--query', decision.arg]);
  if (decision.tool === 'click_text') {
    const out = path.join(Shots, `exec-${Date.now()}.json`);
    const args = ['-Text', decision.arg, '-Click', '-OutFile', out];
    if (A.window) args.push('-Window', A.window);
    const code = await runPs(UiFind, args, 120000);
    const result = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null;
    return { exitCode: code, result };
  }
  if (decision.tool === 'type_text' || decision.tool === 'press_key' || decision.tool === 'scroll') {
    const out = path.join(Shots, `input-${Date.now()}.json`);
    const args = ['-Action', decision.tool.replace('_text', '').replace('press_key', 'key'), '-OutFile', out];
    if (decision.tool === 'type_text') args.push('-Text', decision.arg);
    if (decision.tool === 'press_key') args.push('-Key', decision.arg);
    if (decision.tool === 'scroll') {
      const [dir, amt] = decision.arg.split(':');
      args.push('-Direction', dir, '-Amount', amt);
    }
    const code = await runPs(InputPs, args, 60000);
    const result = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null;
    return { exitCode: code, result };
  }
  if (decision.tool === 'wait') {
    await new Promise((r) => setTimeout(r, Number(decision.arg)));
    return { exitCode: 0, result: { ok: true, waited: Number(decision.arg) } };
  }
  return { exitCode: 0, result: null };
}

function shortlist(cands, goal) {
  const core = goalCore(goal);
  if (core.length < 2) return cands.slice(0, 20);
  const scored = cands.map((c) => {
    const t = normText(c.text);
    return { c, s: lcsLen(core, t) + (t.includes(core) ? 2 : 0) };
  });
  const hits = scored.filter((x) => x.s >= 2).sort((a, b) => b.s - a.s).slice(0, 12).map((x) => x.c);
  return hits.length ? hits : cands.slice(0, 20);
}

function diffTexts(before, after) {
  const b = new Set(before.map((c) => c.text));
  const a = new Set(after.map((c) => c.text));
  const added = [...a].filter((x) => !b.has(x)).slice(0, 6);
  const removed = [...b].filter((x) => !a.has(x)).slice(0, 6);
  return { added, removed };
}

function trace(entry) {
  fs.appendFileSync(TraceFile, JSON.stringify(entry) + '\n', 'utf8');
}

function logFailure(kind, detail) {
  try {
    fs.appendFileSync(FailLog, JSON.stringify({ ts: new Date().toISOString(), kind, goal: A.goal, detail }) + '\n', 'utf8');
  } catch { }
}

const INFO_TOOLS = new Set(['time', 'open_app', 'open_url', 'ps_run', 'web_search', 'web_fetch', 'office_read', 'office_stats', 'office_write', 'weekly_report', 'outlook', 'outlook_read', 'outlook_send', 'remember', 'recall']);

function summarizeToolResult(result) {
  if (!result) return null;
  if (result.error) return '出错了：' + String(result.error).slice(0, 160);
  if (result.local) return '现在是 ' + result.local;
  if (result.output !== undefined && String(result.output).trim() === '') return 'ok';
  if (result.out) return '生成了 ' + result.out;
  if (result.launched) return result.launched === 'compose' ? '草稿已打开' : 'Outlook 已打开';
  if (result.action === 'send') return result.ok ? '已发送' : ('发送没完成：' + String(result.error || ''));
  if (result.action === 'read') return String(result.text || '').slice(0, 300) || '没读到文字';
  if (Array.isArray(result.results)) return result.results.slice(0, 4).map((r) => (r.title || '') + ' — ' + (r.url || '')).join(' | ').slice(0, 400);
  if (result.text) return String(result.text).slice(0, 300);
  if (Array.isArray(result.items)) return result.items.map((i) => i.text).join(' | ').slice(0, 300);
  if (Array.isArray(result.paragraphs)) return result.paragraphs.map((p) => p.text).join(' ').slice(0, 300);
  if (Array.isArray(result.slides)) return result.slides.map((s) => (s.texts || []).join(' ')).join(' | ').slice(0, 300);
  if (Array.isArray(result.sheets)) return result.sheets.map((s) => `${s.name}:${s.rows}x${s.cols}`).join(' | ').slice(0, 300);
  if (result.moved !== undefined) return `移了 ${result.moved} 个`;
  if (result.output) return String(result.output).trim().slice(0, 300);
  return JSON.stringify(result).slice(0, 300);
}

async function main() {
  const steps = [];
  const menu = menuFor(A.goal);
  let obs = await observe();
  let cands = shortlist(candidatesFrom(obs.lines), A.goal);
  let diff = null;
  let noProgress = 0;
  let final = null;
  let lastOutput = null;
  let lastKey = null;
  let sentOnce = false;

  for (let step = 1; step <= A.maxSteps; step++) {
    const tagged = await tagHands(cands);
    const rawDecision = await decide({ goal: A.goal, candidates: tagged, history: steps.map((s) => s.summary), diff: diff ? JSON.stringify(diff) : null, output: lastOutput, menu });
    const decision = guard(rawDecision, tagged, menu);
    if (decision.tool === 'fail' && String(decision.reason || '').startsWith('guard:')) {
      logFailure('guard', { raw: rawDecision, reason: decision.reason, candidates: tagged.slice(0, 5).map((c) => c.text) });
    }

    const entry = {
      step,
      at: new Date().toISOString(),
      goal: A.goal,
      raw: rawDecision,
      tool: decision.tool,
      arg: decision.arg,
      reason: decision.reason,
      guarded: decision.reason && decision.reason.startsWith('guard:'),
      candidates: tagged.length,
      handsSample: tagged.slice(0, 6).map((c) => `${c.text}:${c.type}`),
      dryRun: A.dryRun,
    };

    if (decision.tool === 'done' || decision.tool === 'fail') {
      final = decision;
      entry.summary = decision.tool;
      steps.push(entry);
      trace(entry);
      break;
    }

    const actionKey = decision.tool + '|' + decision.arg;
    if (actionKey === lastKey && decision.tool !== 'wait') {
      entry.summary = 'fail (重复同一动作)';
      final = { tool: 'fail', arg: '', reason: '重复同一动作，已停止' };
      steps.push(entry);
      trace(entry);
      break;
    }
    lastKey = actionKey;

    if (decision.tool === 'outlook_send' && sentOnce) {
      entry.summary = 'fail (本次已发送过)';
      final = { tool: 'fail', arg: '', reason: '本次已经发过一封，不再重复发送' };
      steps.push(entry);
      trace(entry);
      break;
    }

    if (A.dryRun) {
      entry.summary = `(dry-run) ${decision.tool} ${decision.arg}`;
      final = decision;
      steps.push(entry);
      trace(entry);
      break;
    }

    const exec = await execute(decision);
    entry.exec = exec;
    const inputOk = exec.result && (exec.result.ok !== false) && (exec.result.clicked !== false);
    const sendDone = decision.tool === 'outlook_send' && inputOk;
    const openDone = (decision.tool === 'open_app' || decision.tool === 'open_url') && inputOk;
    entry.summary = sendDone ? 'outlook_send → 已发送'
      : openDone ? `${decision.tool} ${decision.arg} → 已打开`
      : `${decision.tool} ${decision.arg} → ${inputOk ? 'ok' : '被拒/失败'}`;
    steps.push(entry);
    trace(entry);
    if (!inputOk) { logFailure('exec', { tool: decision.tool, arg: decision.arg, result: exec.result }); final = { tool: 'fail', arg: '', reason: '执行被拒（沙箱/权限）' }; break; }

    // 打开应用/网址是单次动作：成功后立即结束，避免重复打开。
    if (openDone) {
      final = { tool: 'done', arg: '', reason: '打开了' };
      break;
    }

    // 邮件发送是单次动作：一封信确认发出后立即结束，绝不重复发。
    if (decision.tool === 'outlook_send') {
      sentOnce = true;
      final = { tool: 'done', arg: '', reason: '已发送' };
      break;
    }

    if (INFO_TOOLS.has(decision.tool)) {
      lastOutput = summarizeToolResult(exec.result);
      noProgress = 0;
      obs = await observe();
      cands = shortlist(candidatesFrom(obs.lines), A.goal);
      continue;
    }

    const nextObs = await observe();
    diff = diffTexts(cands, candidatesFrom(nextObs.lines));
    noProgress = diff.added.length === 0 && diff.removed.length === 0 ? noProgress + 1 : 0;
    obs = nextObs;
    cands = shortlist(candidatesFrom(obs.lines), A.goal);
    if (noProgress >= 2) { final = { tool: 'fail', arg: '', reason: '连续两步屏幕无变化' }; break; }
  }

  const summary = {
    ok: !!final && final.tool !== 'fail',
    goal: A.goal,
    dryRun: A.dryRun,
    steps: steps.length,
    final,
    trace: TraceFile,
    image: obs.image,
  };
  if (A.json) console.log(JSON.stringify(summary, null, 2));
  else if (A.brief) {
    const text = final
      ? (final.tool === 'fail' ? '没做成：' + String(final.reason || '').replace(/^guard: /, '') : String(final.reason || '好了'))
      : '到步数上限，先停下';
    console.log('boethos: ' + text.slice(0, 60));
    if (final && final.tool !== 'fail' && lastOutput) {
      console.log('  ' + String(lastOutput).replace(/\s+/g, ' ').slice(0, 160));
    }
  }
  else {
    console.log(`boethos  goal: ${A.goal}  (dryRun=${A.dryRun})`);
    for (const s of steps) console.log(`  step ${s.step}: ${s.summary}  reason=${s.reason}`);
    console.log(`trace: ${TraceFile}`);
  }
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
