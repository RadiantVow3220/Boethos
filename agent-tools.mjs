// agent-tools.mjs - boethos v2 的工具层（零依赖，Node ESM）。
//
// 契约（agent-contract.md）：
//   export TOOL_DEFS: [{ name, desc, arg, perm: 'read'|'input'|'write'|'exec', risky }]
//   runTool(name, arg, ctx = {}) -> { ok, text }
//   observe(opts = {}) -> { ok, text }
//   ctx: { permission, emit(event), rootDir }
//
// 约定：
//   - 所有外部动作都走 execFile + windowsHide，不经过 cmd.exe / shell，避免命令注入；
//   - 现有脚本（boethos-ps.ps1 / ui-find.ps1 / boethos-input.ps1 /
//     boethos-outlook-ui.ps1 / tools/boethos_tools.py）用 -OutFile 落 UTF-8 JSON 再读文件，
//     避免控制台代码页把中文弄坏；
//   - 内联 PowerShell 用 -EncodedCommand（UTF-16LE base64），避免多层引号转义；
//   - 文件工具只允许 D:\AI（normalize + realpath，挡 .. / junction 逃逸），
//     D:\AI\.secrets 永久禁访；
//   - 失败一律 { ok:false, text:'失败：...' }；runTool / observe 永不抛异常。
//
// risky 只标真正会产生数据副作用的工具（write_file / shell / clipboard_set）；
// 键鼠注入由 perm:'input' 权限门控，避免每点一下都弹确认。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getApp, setApp, getRecipe, setRecipe, logEvent, setMemory } from './agent-db.mjs';
import { getWorkspace, VL_URL } from './boethos-config.mjs';
import { sameTarget } from './file-evidence.mjs';
import { searchWeb, fetchPage } from './web-search.mjs';
import { getMachineInfo } from './machine-info.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const POWERSHELL = process.env.BOETHOS_POWERSHELL || 'powershell';
const PS_TOOL = path.join(ROOT, 'boethos-ps.ps1');
const OPEN_TARGET_PS = path.join(ROOT, 'boethos-open-target.ps1');
const UI_FIND = path.join(ROOT, 'ui-find.ps1');
const INPUT_PS = path.join(ROOT, 'boethos-input.ps1');
const OUTLOOK_UI = path.join(ROOT, 'boethos-outlook-ui.ps1');
const PY_TOOLS = path.join(ROOT, 'tools', 'boethos_tools.py');

const LIMIT = {
  file: 256 * 1024, // read_file / write_file 上限
  clipboard: 16 * 1024, // clipboard_get / clipboard_set 上限
  text: 8000, // 普通工具返回文本上限
  observe: 10000, // observe 返回文本上限
  office: 6000, // office_read 返回文本上限
  search: 5000, // web_search 返回文本上限
  shell: 6000, // shell 返回文本上限
};
const DEFAULT_TIMEOUT = 30000;
const MAX_BUFFER = 8 * 1024 * 1024;

export const TOOL_DEFS = [
  {
    name: 'observe',
    desc: '截屏 OCR + 顶层窗口列表，返回屏幕文字和窗口（Name/Class/Handle）',
    arg: '无（可选：窗口关键词）',
    perm: 'read',
    risky: false,
  },
  {
    name: 'vision_look',
    desc: '用本地视觉模型看当前屏幕截图（理解布局、图标、图片、文字位置），比 OCR 更适合看图',
    arg: '问题，例如 屏幕上有什么按钮（可选：传图片路径）',
    perm: 'read',
    risky: false,
  },
  {
    name: 'remember',
    desc: '把用户偏好或事实写入长期记忆（跨会话保存），只用于用户明确要求记住的内容',
    arg: '键：值 或 纯文本',
    perm: 'read',
    risky: false,
  },
  {
    name: 'read_file',
    desc: '读取 UTF-8 文本文件（只允许当前工作区内，≤256KB）',
    arg: '文件路径（绝对路径，或相对当前工作区的路径）',
    perm: 'read',
    risky: false,
  },
  {
    name: 'write_file',
    desc: '覆盖写 UTF-8 文件（只允许当前工作区内，≤256KB）',
    arg: '第一行=目标路径，其余=内容；或 {"path":"...","content":"..."}',
    perm: 'write',
    risky: true,
  },
  {
    name: 'move_file',
    desc: '移动文件/目录（自动建父目录，拒绝覆盖已存在目标；只允许当前工作区）',
    arg: '源路径 -> 目标路径，或 {"from":"...","to":"..."}',
    perm: 'write',
    risky: true,
  },
  {
    name: 'copy_file',
    desc: '复制文件/目录（自动建父目录，拒绝覆盖；只允许当前工作区）',
    arg: '源路径 -> 目标路径，或 {"from":"...","to":"..."}',
    perm: 'write',
    risky: true,
  },
  {
    name: 'organize_files',
    desc: '按扩展名把目录里的文件归档到目标目录子目录（pdf/image/doc/excel/ppt/text/archive/installer/other），拒绝覆盖，逐文件报失败原因',
    arg: '源目录 -> 目标目录',
    perm: 'write',
    risky: true,
  },
  {
    name: 'shell',
    desc: '白名单只读命令，30s 超时',
    arg: 'dir [路径] | Get-ChildItem [路径] | git status [--short] | node --check <文件> | python --version',
    perm: 'exec',
    risky: true,
  },
  {
    name: 'clipboard_get',
    desc: '读取剪贴板文本（超过 16KB 截断）',
    arg: '无',
    perm: 'read',
    risky: false,
  },
  {
    name: 'clipboard_set',
    desc: '把文本写入剪贴板（≤16KB）',
    arg: '要写入的文本',
    perm: 'write',
    risky: true,
  },
  {
    name: 'open_app',
    desc: '打开任意应用、系统位置或 URI（steam/回收站/此电脑/控制面板/设置/微信/记事本等；自动查注册表、开始菜单、PATH）',
    arg: '应用名或系统位置，例如 steam / 回收站 / 此电脑 / 设置 / notepad',
    perm: 'input',
    risky: false,
  },
  {
    name: 'open_folder',
    desc: '用资源管理器打开文件夹或已知位置（路径、回收站/此电脑/下载/文档 等；不打开 .secrets）',
    arg: '文件夹路径或位置名，例如工作区内的文件夹 / 回收站',
    perm: 'input',
    risky: false,
  },
  {
    name: 'open_url',
    desc: '用默认浏览器打开 http(s) 链接',
    arg: 'http(s) URL',
    perm: 'input',
    risky: false,
  },
  {
    name: 'click_text',
    desc: '按屏幕上的可见文字定位并点击（UIA → OCR；Low IL 沙箱可能被拒）',
    arg: '屏幕上可见的文字',
    perm: 'input',
    risky: false,
    acuOnly: true,
  },
  {
    name: 'type_text',
    desc: '向当前焦点窗口输入文字（多行会逐行回车）',
    arg: '要输入的文字（≤2000 字符）',
    perm: 'input',
    risky: false,
    acuOnly: true,
  },
  {
    name: 'press_key',
    desc: '按一个键或组合键：Enter/Tab/Esc/Up/Down/Left/Right/Backspace/Delete/Home/End/PageUp/PageDown/Space/F2/F4/F11/F12/Ctrl+A/C/V/X/Z/S/F/W/T/Y/P/Alt+Tab/Alt+F4/Ctrl+Shift+Esc',
    arg: '键名，例如 Enter / Ctrl+C / Alt+Tab',
    perm: 'input',
    risky: false,
    acuOnly: true,
  },
  {
    name: 'scroll',
    desc: '滚动当前窗口（鼠标滚轮；仅 Auto Computer Use 开启时可用，操作前后自动截图）',
    arg: '{"direction":"up|down","amount":600} 或 up/down',
    perm: 'input',
    risky: false,
    acuOnly: true,
  },
  {
    name: 'computer_click',
    desc: 'Auto Computer Use：用可见文字或坐标点击屏幕（自动前后截图，并在桌面显示可见的虚拟鼠标点击）。仅在必须操作图形界面时使用；优先传 text，不要猜坐标',
    arg: '{"text":"屏幕上的可见文字"} 或 {"x":123,"y":456}',
    perm: 'input',
    risky: false,
    acuOnly: true,
  },
  {
    name: 'computer_plan',
    desc: 'Auto Computer Use：让 3 个 0.8B 手脚并行分析当前屏幕（定位文字 / 建议下一步 / 核对风险）。不确定点击目标或下一步时使用',
    arg: '{"goal":"用户目标"}（可省略）',
    perm: 'read',
    risky: false,
    acuOnly: true,
  },
  {
    name: 'wait',
    desc: '等待一段时间',
    arg: '毫秒（1500）或秒（2s），默认 1s，最长 15s',
    perm: 'input',
    risky: false,
  },
  {
    name: 'office_read',
    desc: '读取 docx/xlsx/pptx 的文本内容',
    arg: '工作区内的 .docx/.xlsx/.pptx 路径',
    perm: 'read',
    risky: false,
  },
  {
    name: 'outlook_read',
    desc: '读取 Outlook 当前阅读窗格；UIA 读不到时回退全屏 OCR',
    arg: '无',
    perm: 'read',
    risky: false,
  },
  {
    name: 'web_search',
    desc: '联网搜索（自动提炼关键词，多引擎，按相关性过滤后返回标题/链接/摘要）。arg 传简短关键词，不要传整句问题',
    arg: '搜索关键词，例如 Python 读取 Excel 报错 解决',
    perm: 'read',
    risky: false,
  },
  {
    name: 'web_fetch',
    desc: '抓取指定网页正文，用于核实 web_search 摘要或读取用户给的链接（http/https）',
    arg: 'http(s) URL',
    perm: 'read',
    risky: false,
  },
  {
    name: 'system_info',
    desc: '读取本机环境信息：Windows 版本、CPU/内存/GPU、磁盘剩余、屏幕分辨率、用户目录/桌面/下载路径、node/python 路径',
    arg: '无',
    perm: 'read',
    risky: false,
  },
  {
    name: 'time',
    desc: '本机当前日期时间（北京时间）',
    arg: '无',
    perm: 'read',
    risky: false,
  },
  {
    name: 'browser_control',
    desc: '浏览器控制：goto 打开网址；read 用可选的 Playwright 读页面（未安装则返回不支持）',
    arg: 'goto:<url> 或 read',
    perm: 'input',
    risky: false,
  },
  {
    name: 'music_play',
    desc: '在网易云音乐播放指定歌曲：搜索歌曲、调用客户端、并校验是否真的在播放',
    arg: '歌名或“歌手 歌名”',
    perm: 'input',
    risky: true,
  },
  {
    name: 'powershell',
    desc: '执行只读 PowerShell 诊断命令（Get-*/Select/Where/Measure/Test-Path/Get-Process/Get-Service/Get-NetTCPConnection 等）；写入/删除/安装/移动/启动程序等请改用 run_command',
    arg: 'PowerShell 脚本，例如 Get-Process | Sort-Object CPU -Descending | Select-Object -First 5 Name,CPU',
    perm: 'exec',
    risky: false,
  },
  {
    name: 'cmd',
    desc: '执行只读 CMD 命令（dir/type/where/ipconfig/tasklist/netstat/systeminfo/findstr/ping/tracert 等）；写入/删除/启动程序等请改用 run_command',
    arg: 'CMD 命令，例如 ipconfig /all',
    perm: 'exec',
    risky: false,
  },
  {
    name: 'run_command',
    desc: '执行任意 PowerShell 或 CMD 命令（写入/删除/安装/移动/启动程序等；执行前会请求用户确认；仅 full/auto 权限）',
    arg: '{"shell":"powershell|cmd","command":"...","timeoutMs":60000,"cwd":"可选"} 或命令字符串（默认 powershell）',
    perm: 'exec',
    risky: true,
    alwaysConfirm: true,
  },
  {
    name: 'music_stop',
    desc: '停止当前由 boethos 启动的本地音乐播放',
    arg: '无',
    perm: 'input',
    risky: false,
  },
  {
    name: 'foreground',
    desc: '把指定进程的窗口切到前台（经 Medium IL GUI 代理）',
    arg: '进程名，例如 cloudmusic',
    perm: 'input',
    risky: false,
  },
];

const TOOL_MAP = new Map(TOOL_DEFS.map((d) => [d.name, d]));
const PERM_SETS = {
  read: { read: true },
  standard: { read: true, input: true },
  full: { read: true, input: true, write: true, exec: true },
};

// ---------------------------------------------------------------- 通用小工具

let tmpSeq = 0;

function tempPath(ext = 'json') {
  tmpSeq = (tmpSeq + 1) % 100000;
  return path.join(os.tmpdir(), `boethos-tool-${process.pid}-${Date.now()}-${tmpSeq}.${ext}`);
}

function rmQuiet(p) {
  try {
    fs.unlinkSync(p);
  } catch {
    /* ignore */
  }
}

function okText(text) {
  return { ok: true, text: String(text == null ? '' : text) };
}

function failText(message) {
  let msg = String(message == null ? '' : message).trim();
  if (!msg) msg = '未知错误';
  return { ok: false, text: msg.startsWith('失败：') ? msg : '失败：' + msg };
}

function oneLine(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

function truncate(text, max = LIMIT.text) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n…（已截断，原长度 ${s.length} 字符）`;
}

function stripQuotes(value) {
  let s = String(value == null ? '' : value).trim();
  if (s.length >= 2) {
    const a = s[0];
    const b = s[s.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'") || (a === '`' && b === '`')) {
      s = s.slice(1, -1).trim();
    }
  }
  return s;
}

// 模型给的 arg 可能是字符串，也可能是对象；统一尽量取到有用字段。
function argText(arg) {
  if (arg == null) return '';
  if (typeof arg === 'string') return arg;
  if (typeof arg === 'number' || typeof arg === 'boolean') return String(arg);
  if (typeof arg === 'object' && !Array.isArray(arg)) {
    const keys = ['path', 'file', 'command', 'query', 'url', 'text', 'content', 'key', 'window', 'app', 'value', 'arg'];
    for (const k of keys) {
      if (typeof arg[k] === 'string') return arg[k];
    }
    try {
      return JSON.stringify(arg);
    } catch {
      return '';
    }
  }
  return String(arg);
}

function parseJsonLoose(text) {
  const s = String(text == null ? '' : text);
  const i = s.indexOf('{');
  if (i < 0) return null;
  try {
    return JSON.parse(s.slice(i));
  } catch {
    return null;
  }
}

function readOutFile(out) {
  try {
    if (!fs.existsSync(out)) return null;
    const raw = fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function encodePs(script) {
  // -EncodedCommand 要 UTF-16LE 的 base64，这样脚本里的引号/中文都不会被命令行解析吃掉。
  return Buffer.from(String(script), 'utf16le').toString('base64');
}

function realpath(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 进程执行

function runCmd(command, args, opts = {}) {
  const timeout = opts.timeout ?? DEFAULT_TIMEOUT;
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        windowsHide: true,
        timeout,
        maxBuffer: opts.maxBuffer ?? MAX_BUFFER,
        cwd: opts.cwd || ROOT,
        env: opts.env || process.env,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        resolve({
          error: error || null,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
          timedOut: !!(error && (error.killed || error.signal === 'SIGTERM')),
          timeout,
        });
      }
    );
  });
}

function cleanOutput(text) {
  let t = String(text == null ? '' : text);
  // -EncodedCommand 的 stderr 可能是 CLIXML；去掉标签，只留文字。
  if (t.includes('#< CLIXML') || t.includes('<Objs')) {
    t = t.replace(/<[^>]+>/g, ' ');
  }
  return oneLine(t).slice(0, 320);
}

function describeCmdError(r) {
  if (!r) return '';
  if (r.timedOut) return `超时（${Math.round((r.timeout || DEFAULT_TIMEOUT) / 1000)}s 未完成）`;
  const detail = cleanOutput(r.stderr || r.stdout || (r.error && r.error.message));
  if (detail) return detail;
  if (r.error) return `退出码 ${r.code == null ? '未知' : r.code}`;
  return '';
}

function psArgsFile(scriptPath, args) {
  return ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args];
}

// 跑现有脚本（-File ... -OutFile <tmp>），返回解析后的 JSON。
async function callPsFile(scriptPath, args, timeoutMs) {
  const out = tempPath('json');
  try {
    const r = await runCmd(POWERSHELL, [...psArgsFile(scriptPath, args), '-OutFile', out], {
      timeout: timeoutMs,
      cwd: ROOT,
    });
    return { data: readOutFile(out), r };
  } finally {
    rmQuiet(out);
  }
}

// 跑内联 PS（-EncodedCommand），脚本自己把 JSON 写到 $env:BOETHOS_OUT。
async function callPsText(scriptText, env, timeoutMs) {
  const out = tempPath('json');
  const wrapped = "$ProgressPreference = 'SilentlyContinue'; " + scriptText;
  try {
    const r = await runCmd(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePs(wrapped)], {
      timeout: timeoutMs,
      cwd: ROOT,
      env: { ...process.env, ...(env || {}), BOETHOS_OUT: out },
    });
    return { data: readOutFile(out), r };
  } finally {
    rmQuiet(out);
  }
}

function lowIlHint(text) {
  const s = String(text == null ? '' : text);
  if (/S-1-16-4096|low\s*il|Low IL|access is denied|拒绝访问|被拒绝|0x80070005|UIAutomationClient|Unable to/i.test(s)) {
    return '（提示：当前进程可能是 Low IL 沙箱，UIA/键鼠注入会被拒绝；从普通窗口启动 boethos-server 可获得完整桌面控制）';
  }
  return '';
}

// ---------------------------------------------------------------- 路径与权限

function isInsideAi(abs) {
  const low = String(abs || '').toLowerCase();
  const root = String(getWorkspace()).toLowerCase();
  return low === root || low.startsWith(root + '\\');
}

function isSecretsPath(abs) {
  const low = String(abs || '').toLowerCase();
  const root = String(getWorkspace()).toLowerCase();
  return low === root + '\\.secrets' || low.startsWith(root + '\\.secrets\\');
}

function resolveAiPath(input, opts = {}) {
  if (typeof input !== 'string') throw new Error('路径必须是字符串');
  const raw = stripQuotes(input);
  if (!raw) throw new Error('路径为空');
  if (raw.includes('\u0000')) throw new Error('路径包含 NUL 字符');
  if (/^[a-zA-Z]:[^\\/]/.test(raw)) throw new Error('不支持盘符相对路径：' + raw);

  const ws = getWorkspace();
  let abs = path.win32.isAbsolute(raw) ? raw : path.win32.join(ws, raw);
  abs = path.win32.normalize(abs);

  // 先解析真身：Windows 8.3 短名（如 RUNNER~1）、junction 与长文件名都可能与工作区字符串不同。
  // 路径存在就解析本身；写新文件则解析父目录，挡住 junction/符号链接逃逸。
  let real = realpath(abs);
  if (!real) {
    const parent = path.win32.dirname(abs);
    const realParent = realpath(parent);
    if (realParent) real = path.win32.join(realParent, path.win32.basename(abs));
  }
  if (isSecretsPath(abs) || (real && isSecretsPath(real))) throw new Error('禁止访问工作区 .secrets 目录');
  if (real) {
    if (!isInsideAi(real)) throw new Error('路径必须在工作区（' + ws + '）内：' + real);
    return real;
  }
  if (!isInsideAi(abs)) throw new Error('路径必须在工作区（' + ws + '）内：' + abs);
  // 文件不存在时返回 normalize 后的路径，由调用方给出更友好的 ENOENT 提示。
  return abs;
}

function resolveCwd(candidate) {
  const ws = getWorkspace();
  const list = [candidate, ws, ROOT, process.cwd()];
  for (const c of list) {
    if (!c) continue;
    try {
      const p = resolveAiPath(String(c));
      if (fs.existsSync(p) && fs.statSync(p).isDirectory()) return p;
    } catch {
      /* try next */
    }
  }
  return path.win32.normalize(ws);
}

function permissionAllowed(permission, perm) {
  const set = PERM_SETS[String(permission || '').toLowerCase()];
  if (!set) return true; // 未传/未知权限交给调用方处理，工具层不擅自拦
  return !!set[perm];
}

// ---------------------------------------------------------------- 观察

async function ocrDump(timeoutMs = 60000) {
  const { data, r } = await callPsFile(UI_FIND, ['-OcrDump'], timeoutMs);
  if (!data) {
    return { ok: false, error: describeCmdError(r) || 'OCR 脚本没有返回结果', lines: [], image: '', engine: '', raw: 0 };
  }
  const rawLines = Array.isArray(data.lines) ? data.lines : [];
  const texts = [];
  const seen = new Set();
  for (const line of rawLines) {
    if (!line) continue;
    let t = String(line.text == null ? '' : line.text).replace(/\s+/g, ' ').trim();
    if (!t) continue;
    if (t.length > 160) t = t.slice(0, 160) + '…';
    if (seen.has(t)) continue;
    seen.add(t);
    texts.push(t);
    if (texts.length >= 120) break;
  }
  return {
    ok: data.ok !== false,
    error: data.error || '',
    lines: texts,
    image: data.image || '',
    engine: data.engine || '',
    raw: rawLines.length,
  };
}

async function listWindows(timeoutMs = 30000, filter = '') {
  const script = [
    "$ErrorActionPreference = 'Stop';",
    'Add-Type -AssemblyName UIAutomationClient;',
    'Add-Type -AssemblyName UIAutomationTypes;',
    '$root = [System.Windows.Automation.AutomationElement]::RootElement;',
    '$cond = [System.Windows.Automation.Condition]::TrueCondition;',
    '$rows = @();',
    'foreach ($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)) {',
    '  try {',
    '    $r = $w.Current.BoundingRectangle;',
    '    if ($r.Width -lt 2 -or $r.Height -lt 2) { continue }',
    "    $rows += [pscustomobject]@{ 'name' = [string]$w.Current.Name; 'class' = [string]$w.Current.ClassName; 'hwnd' = [long]$w.Current.NativeWindowHandle; 'rect' = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height) }",
    '  } catch { }',
    '}',
    '$json = @{ ok = $true; windows = $rows } | ConvertTo-Json -Depth 5 -Compress;',
    '[IO.File]::WriteAllText($env:BOETHOS_OUT, $json, (New-Object Text.UTF8Encoding($false)))',
  ].join(' ');

  const { data, r } = await callPsText(script, {}, timeoutMs);
  if (!data) return { ok: false, windows: [], error: describeCmdError(r) || '窗口枚举没有返回结果' };

  let list = data.windows;
  if (!Array.isArray(list)) list = list == null ? [] : [list];
  let re = null;
  if (filter) {
    try {
      re = new RegExp(filter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    } catch {
      re = null;
    }
  }
  const windows = list
    .map((w) => ({
      name: oneLine(w && w.name),
      class: oneLine(w && w.class),
      hwnd: Number(w && w.hwnd) || 0,
      rect: Array.isArray(w && w.rect) ? w.rect.map((n) => Number(n) || 0) : [],
    }))
    .filter((w) => w.name)
    .filter((w) => (re ? re.test(w.name) || re.test(w.class) : true))
    .slice(0, 20);
  return { ok: true, windows, error: data.error || '' };
}

export async function observe(opts = {}) {
  try {
    const options = opts && typeof opts === 'object' ? opts : {};
    const windowFilter = String(options.window || options.windowName || '').trim();
    const t0 = Date.now();
    const [ocr, wins] = await Promise.all([ocrDump(60000), listWindows(30000, windowFilter)]);

    const parts = [];
    if (ocr.lines.length) {
      const engine = ocr.engine ? `，${ocr.engine}` : '';
      const more = ocr.raw > ocr.lines.length ? `，原始 ${ocr.raw} 行（已去重/截断）` : '';
      parts.push(`屏幕文字（OCR ${ocr.lines.length} 行${engine}${more}）：`);
      parts.push(ocr.lines.join('\n'));
    } else {
      parts.push(`屏幕文字（OCR）：没有识别到文字${ocr.error ? '（' + oneLine(ocr.error).slice(0, 160) + '）' : ''}`);
    }

    parts.push('');
    if (wins.ok) {
      if (wins.windows.length) {
        parts.push(`顶层窗口（${wins.windows.length}）：`);
        for (const w of wins.windows) {
          const rect = w.rect && w.rect.some((n) => n) ? ` | rect=${w.rect.join(',')}` : '';
          parts.push(`- ${w.name} | class=${w.class || '-'} | hwnd=${w.hwnd}${rect}`);
        }
      } else {
        parts.push('顶层窗口：没有枚举到窗口' + (windowFilter ? `（过滤「${windowFilter}」）` : ''));
      }
    } else {
      parts.push('顶层窗口：枚举失败' + (wins.error ? `（${oneLine(wins.error).slice(0, 160)}）` : ''));
    }

    parts.push(`（耗时 ${Date.now() - t0}ms）`);
    const text = truncate(parts.join('\n'), LIMIT.observe);
    if (!ocr.lines.length && !wins.ok) {
      return failText(
        '观察失败：OCR 与窗口枚举都不可用' +
          (ocr.error ? `；OCR：${oneLine(ocr.error)}` : '') +
          (wins.error ? `；窗口：${oneLine(wins.error)}` : '')
      );
    }
    return okText(text);
  } catch (e) {
    return failText('观察失败：' + ((e && e.message) || e));
  }
}

// ---------------------------------------------------------------- 文件工具

async function toolReadFile(arg, snapshots) {
  const raw = arg && typeof arg === 'object' ? arg.path || arg.file : argText(arg);
  let p;
  try {
    p = resolveAiPath(stripQuotes(argText(raw)));
  } catch (e) {
    return failText(e.message);
  }
  let st;
  try {
    st = fs.statSync(p);
  } catch (e) {
    return failText(e.code === 'ENOENT' ? '文件不存在：' + p : '无法访问：' + p + `（${e.message}）`);
  }
  if (st.isDirectory()) return failText('这是目录不是文件：' + p + '（用 shell "dir <路径>" 查看）');
  if (!st.isFile()) return failText('不是普通文件：' + p);
  if (st.size > LIMIT.file) return failText(`文件太大（${st.size} 字节 > 256KB 上限）：${p}`);
  let buf;
  try {
    buf = fs.readFileSync(p);
  } catch (e) {
    return failText('读取失败：' + e.message);
  }
  if (buf.includes(0)) return failText('不是 UTF-8 文本（含 NUL 字节）：' + p);
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (snapshots && text.length <= 6000) snapshots.set(p.toLowerCase(), buf);
  if (!text) return okText('（文件为空）\n' + p);
  return okText(text);
}

function parseWriteArg(arg) {
  if (arg && typeof arg === 'object' && !Array.isArray(arg)) {
    const p = typeof arg.path === 'string' ? arg.path : typeof arg.file === 'string' ? arg.file : '';
    const c = typeof arg.content === 'string' ? arg.content : typeof arg.text === 'string' ? arg.text : '';
    if (p && (typeof arg.content === 'string' || typeof arg.text === 'string')) return { path: p, content: c };
    return null;
  }
  const raw = argText(arg);
  if (!raw.trim()) return null;

  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const o = JSON.parse(trimmed);
      if (typeof o?.path === 'string' && typeof o.content === 'string') return { path:o.path, content:o.content };
    } catch { /* 拒绝不完整的结构化参数。 */ }
    return null;
  }

  const nl = raw.indexOf('\n');
  if (nl >= 0) {
    let first = raw.slice(0, nl).replace(/\r$/, '').trim();
    first = first.replace(/^(?:path|file|路径|文件)\s*[:=]\s*/i, '').trim();
    if (first) return { path: first, content: raw.slice(nl + 1) };
  }

  const m = /^([^\r\n|]+?)\s*\|\|\s?([\s\S]*)$/.exec(raw);
  if (m) return { path: m[1], content: m[2] };
  return null;
}

function parseTwoPaths(arg) {
  const s = String(arg || '').trim();
  if (!s) return null;
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s);
      const from = j.from || j.src || j.source;
      const to = j.to || j.dst || j.dest || j.target;
      if (from && to) return { from: String(from), to: String(to) };
    } catch { }
  }
  for (const sep of ['->', '=>', '→', '|']) {
    const i = s.indexOf(sep);
    if (i > 0) return { from: s.slice(0, i).trim(), to: s.slice(i + sep.length).trim() };
  }
  const lines = s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (lines.length >= 2) return { from: lines[0], to: lines[1] };
  const parts = s.split(/\s+/).map((x) => x.replace(/^["']|["']$/g, '')).filter(Boolean);
  if (parts.length === 2) return { from: parts[0], to: parts[1] };
  return null;
}

// 校验与实际写入共用参数解析器；确认框展示规范化的路径和完整正文。
export function prepareFileCall(tool, arg, intent) {
  if (intent && intent.tool !== tool) throw new Error('文件动作与当前请求不一致');
  if (tool === 'write_file') {
    const parsed = parseWriteArg(arg);
    if (!parsed?.path?.trim() || !parsed.content.trim()) throw new Error('缺少路径或正文，请提供 {"path":"目标文件","content":"完整正文"}');
    if (parsed.content.includes('\0') || Buffer.byteLength(parsed.content) > LIMIT.file) throw new Error('正文无效或超过文件大小上限');
    if (!sameTarget(intent,parsed.path)) throw new Error('写入目标与请求中的路径不一致');
    const target = resolveAiPath(parsed.path);
    return JSON.stringify({path:target,content:parsed.content});
  }
  const raw = typeof arg === 'object' ? JSON.stringify(arg) : String(arg || '');
  if (!/->|=>|→|\||\n/.test(raw) && !raw.trim().startsWith('{')) throw new Error('缺少完整的源和目标路径，请用 源路径 -> 目标路径');
  const pair = parseTwoPaths(raw);
  if (!pair?.from?.trim() || !pair.to?.trim()) throw new Error('必须提供源路径和目标路径');
  const from = resolveAiPath(pair.from), to = resolveAiPath(pair.to);
  if (from.toLowerCase()===to.toLowerCase()) throw new Error('源和目标不能相同');
  if (intent?.pair && (from.toLowerCase()!==resolveAiPath(intent.pair[0]).toLowerCase() || to.toLowerCase()!==resolveAiPath(intent.pair[1]).toLowerCase())) throw new Error('源或目标与用户指定的路径不一致');
  return `${from} -> ${to}`;
}

function hasWildcard(s) {
  return /[*?]/.test(s);
}

function globToRegex(pat) {
  return new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
}

async function transferPath(arg, mode) {
  const label = mode === 'move' ? '移动' : '复制';
  const pair = parseTwoPaths(arg);
  if (!pair || !pair.from || !pair.to) {
    return failText('参数格式：源路径 -> 目标路径，或 "源路径 目标路径"，或 JSON {"from":"...","to":"..."}');
  }
  let sources = [];
  let to;
  try {
    if (hasWildcard(pair.from)) {
      const dir = path.win32.dirname(pair.from);
      const pat = path.win32.basename(pair.from);
      const realDir = resolveAiPath(dir);
      const re = globToRegex(pat);
      sources = fs.readdirSync(realDir).filter((n) => re.test(n)).map((n) => path.join(realDir, n));
      if (!sources.length) return failText(label + '失败：没有匹配 ' + pair.from);
    } else {
      sources = [resolveAiPath(pair.from)];
    }
    to = resolveAiPath(pair.to, { allowMissing: true });
  } catch (e) {
    return failText(label + '失败：' + e.message);
  }
  const toIsDir = fs.existsSync(to) && fs.statSync(to).isDirectory();
  const treatAsDir = toIsDir || sources.length > 1 || (hasWildcard(pair.from) && !path.extname(to));
  const moved = [];
  const errors = [];
  for (const src of sources) {
    let dst = treatAsDir ? path.join(to, path.basename(src)) : to;
    if (fs.existsSync(dst)) {
      errors.push(path.basename(src) + '（目标已存在）');
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (mode === 'move') {
        fs.renameSync(src, dst);
      } else if (fs.statSync(src).isDirectory()) {
        fs.cpSync(src, dst, { recursive: true });
      } else {
        fs.copyFileSync(src, dst);
      }
      if (!fs.existsSync(dst) || (mode === 'move' ? fs.existsSync(src) : !fs.existsSync(src))) throw new Error('源或目标状态核验失败');
      if (mode === 'copy' && fs.statSync(src).isFile()) {
        const size = fs.statSync(src).size;
        if (size!==fs.statSync(dst).size || (size<=LIMIT.file && !fs.readFileSync(src).equals(fs.readFileSync(dst)))) throw new Error('副本核对不一致');
      }
      moved.push(src + ' → ' + dst);
    } catch (e) {
      errors.push(path.basename(src) + '（' + e.message + '，可能被占用）');
    }
  }
  if (errors.length) {
    return failText(label + '部分失败：已' + label + ' ' + moved.length + ' 个，失败：' + errors.join('; '));
  }
  const detail = moved.length === 1 && !treatAsDir ? '：' + moved[0] : ' ' + moved.length + ' 个文件 → ' + to;
  return { ...okText('已' + label + detail + '（已核对源与目标状态）'), verified:true };
}

async function toolMoveFile(arg) {
  return transferPath(arg, 'move');
}

async function toolOrganizeFiles(arg) {
  const pair = parseTwoPaths(arg);
  if (!pair || !pair.from || !pair.to) return failText('参数格式：源目录 -> 目标目录');
  let src;
  let dst;
  try {
    src = resolveAiPath(pair.from);
    dst = resolveAiPath(pair.to, { allowMissing: true });
  } catch (e) {
    return failText(e.message);
  }
  if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) return failText('源目录不存在：' + src);
  const BUCKETS = [
    [/\.(pdf)$/i, 'pdf'],
    [/\.(png|jpe?g|gif|webp|bmp|svg)$/i, 'image'],
    [/\.(docx?|rtf)$/i, 'doc'],
    [/\.(xlsx?|csv)$/i, 'excel'],
    [/\.(pptx?)$/i, 'ppt'],
    [/\.(txt|md|log|json)$/i, 'text'],
    [/\.(zip|rar|7z|tar|gz)$/i, 'archive'],
    [/\.(exe|msi)$/i, 'installer'],
  ];
  const files = fs.readdirSync(src).filter((n) => {
    try { return fs.statSync(path.join(src, n)).isFile(); } catch { return false; }
  });
  fs.mkdirSync(dst, { recursive: true });
  const moved = [];
  const errors = [];
  for (const n of files) {
    let bucket = 'other';
    for (const [re, b] of BUCKETS) { if (re.test(n)) { bucket = b; break; } }
    const dir = path.join(dst, bucket);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, n);
    if (fs.existsSync(target)) { errors.push(n + '（目标已存在）'); continue; }
    try {
      fs.renameSync(path.join(src, n), target);
      if (fs.existsSync(path.join(src,n)) || !fs.statSync(target).isFile()) throw new Error('归档后源或目标状态不符');
      moved.push(n + '→' + bucket);
    } catch (e) {
      errors.push(n + '（' + e.message + '，可能被占用）');
    }
  }
  const summary = moved.length ? '已归档 ' + moved.length + ' 个文件：' + moved.join('，') : '没有文件被移动';
  if (errors.length) return failText(summary + '；失败：' + errors.join('; '));
  if (!files.length) return { ...okText('源目录为空，没有需要归档的文件：' + src), verified:true };
  return { ...okText(summary + ' → ' + dst + '（已核对源与目标状态）'), verified:true };
}

async function toolCopyFile(arg) {
  return transferPath(arg, 'copy');
}

async function toolWriteFile(arg, snapshots) {
  const parsed = parseWriteArg(arg);
  if (!parsed) {
    return failText('参数格式不对：第一行写目标路径、其余是内容；或传 {"path":"...","content":"..."}');
  }
  let p;
  try {
    p = resolveAiPath(parsed.path);
  } catch (e) {
    return failText(e.message);
  }
  const content = String(parsed.content == null ? '' : parsed.content);
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > LIMIT.file) return failText(`内容太大（${bytes} 字节 > 256KB 上限）`);
  if (content.includes('\u0000')) return failText('内容包含 NUL 字节，不是文本');

  let existed = false;
  try {
    existed = fs.statSync(p).isFile();
  } catch {
    /* 新文件 */
  }
  try {
    const dir = path.win32.dirname(p);
    fs.mkdirSync(dir, { recursive: true });
    const realDir = realpath(dir);
    if (!realDir || !isInsideAi(realDir) || isSecretsPath(realDir)) {
      throw new Error('目标目录解析后不在工作区内');
    }
    const previous = snapshots?.get(p.toLowerCase());
    if (snapshots && (previous || existed) && (!existed || !previous || !previous.equals(fs.readFileSync(p)))) {
      return failText('未完整读取、文件超过 6000 字符或已被改动，不覆盖');
    }
    fs.writeFileSync(p, content, { encoding: 'utf8', flag: snapshots && !existed ? 'wx' : 'w' });
    snapshots?.delete(p.toLowerCase());
    if (!fs.readFileSync(p).equals(Buffer.from(content,'utf8'))) return failText('写入后回读内容核对不一致');
  } catch (e) {
    return failText('写入失败：' + e.message);
  }
  return { ...okText(`${existed ? '已覆盖' : '已创建'}：${p}（${bytes} 字节，UTF-8；已回读核对）`), verified: true };
}

// ---------------------------------------------------------------- shell

function splitCommand(raw) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(raw))) tokens.push(m[1] != null ? m[1] : m[2] != null ? m[2] : m[3]);
  return tokens;
}

async function toolShell(arg, ctx) {
  const raw = argText(arg).trim();
  if (!raw) {
    return failText('shell 需要命令；白名单：dir / Get-ChildItem / git status / node --check <文件> / python --version');
  }
  if (/[\r\n]/.test(raw)) return failText('命令不能包含换行');
  if (/[;&|<>`]/.test(raw)) return failText('命令不能包含串联/重定向/反引号（; & | < > `）');

  const tokens = splitCommand(raw);
  if (!tokens.length) return failText('命令为空');
  const head = tokens[0].toLowerCase();
  const rest = tokens.slice(1);
  const cwd = resolveCwd(ctx && ctx.rootDir);

  if (head === 'dir' || head === 'get-childitem') {
    if (rest.length > 1) return failText('只支持一个可选路径：dir [路径] / Get-ChildItem [路径]');
    if (rest.length === 1 && /^[-/]/.test(rest[0])) return failText('不支持命令开关，只接受一个可选路径');
    let p;
    try {
      p = resolveAiPath(rest.length ? rest[0] : '.', { allowMissing: true });
    } catch (e) {
      return failText(e.message);
    }
    if (!fs.existsSync(p)) return failText('路径不存在：' + p);

    const script = [
      "$ErrorActionPreference = 'Stop';",
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8;',
      '$items = @(Get-ChildItem -LiteralPath $env:BOETHOS_PATH -Force -ErrorAction Stop);',
      'if ($items.Count -eq 0) { $text = "(空目录)" }',
      'else { $text = ($items | Select-Object Mode, Length, LastWriteTime, Name | Format-Table -AutoSize | Out-String -Width 220).Trim() }',
      '$json = @{ ok = $true; output = [string]$text } | ConvertTo-Json -Compress;',
      '[IO.File]::WriteAllText($env:BOETHOS_OUT, $json, (New-Object Text.UTF8Encoding($false)))',
    ].join(' ');
    const { data, r } = await callPsText(script, { BOETHOS_PATH: p }, 30000);
    if (!data) return failText('列出目录失败：' + (describeCmdError(r) || '没有返回结果'));
    if (data.ok === false) return failText('列出目录失败：' + (data.error || '未知错误'));
    return okText(truncate(String(data.output || '（空目录）').trimEnd(), LIMIT.shell));
  }

  if (head === 'git' && (rest[0] || '').toLowerCase() === 'status') {
    const extra = rest.slice(1);
    const allowed = new Set(['--short', '-s', '--porcelain', '--branch', '-b']);
    const bad = extra.find((x) => !allowed.has(x));
    if (bad) return failText('git status 只支持 --short/-s/--porcelain/--branch/-b，拒绝参数：' + bad);
    const r = await runCmd('git', ['-c', 'core.quotepath=false', '--no-pager', 'status', ...extra], {
      timeout: 30000,
      cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
    if (r.error) return failText('git status 失败：' + (describeCmdError(r) || `退出码 ${r.code == null ? '未知' : r.code}`));
    const out = `${r.stdout}${r.stderr}`.trim();
    return okText(truncate(out || '（干净，无输出）', LIMIT.shell));
  }

  if (head === 'node' && (rest[0] || '') === '--check') {
    if (rest.length !== 2) return failText('用法：node --check <文件>');
    let p;
    try {
      p = resolveAiPath(rest[1]);
    } catch (e) {
      return failText(e.message);
    }
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return failText('文件不存在：' + p);
    const r = await runCmd(process.execPath || 'node', ['--check', p], { timeout: 30000, cwd });
    const out = `${r.stdout}${r.stderr}`.trim();
    if (r.error) return failText(`语法检查失败（${p}）：` + (describeCmdError(r) || oneLine(out) || `退出码 ${r.code}`));
    return okText('语法检查通过：' + p + (out ? '\n' + oneLine(out) : ''));
  }

  if (head === 'python' && rest.length === 1 && rest[0] === '--version') {
    const r = await runCmd('python', ['--version'], { timeout: 30000, cwd });
    if (r.error) return failText('python 不可用：' + (describeCmdError(r) || '命令执行失败'));
    return okText(oneLine(`${r.stdout}${r.stderr}`) || 'Python（版本未知）');
  }

  return failText(
    '命令不在白名单：只允许 dir [路径] / Get-ChildItem [路径] / git status [--short] / node --check <文件> / python --version'
  );
}

// ---------------------------------------------------------------- 剪贴板

async function toolClipboardGet() {
  const script = [
    '$t = Get-Clipboard -Raw;',
    'if ($null -eq $t) { $t = "" };',
    '$t = [string]$t;',
    '$len = $t.Length;',
    'if ($len -gt 20000) { $t = $t.Substring(0, 20000) };',
    '$json = @{ ok = $true; text = $t; len = $len } | ConvertTo-Json -Compress;',
    '[IO.File]::WriteAllText($env:BOETHOS_OUT, $json, (New-Object Text.UTF8Encoding($false)))',
  ].join(' ');
  const { data, r } = await callPsText(script, {}, 20000);
  if (!data) return failText('读取剪贴板失败：' + (describeCmdError(r) || '没有返回结果'));
  if (data.ok === false) return failText('读取剪贴板失败：' + (data.error || '未知错误'));

  let text = String(data.text == null ? '' : data.text);
  if (!text) return okText('（剪贴板为空）');
  let note = '';
  if (Number(data.len) > text.length) note = `\n…（剪贴板内容超过 20000 字符，仅读取前 ${text.length} 字符）`;
  if (Buffer.byteLength(text, 'utf8') > LIMIT.clipboard) {
    let cut = text.slice(0, Math.min(text.length, LIMIT.clipboard));
    while (cut.length > 1 && Buffer.byteLength(cut, 'utf8') > LIMIT.clipboard) {
      cut = cut.slice(0, Math.max(1, Math.floor(cut.length * 0.9)));
    }
    note = `\n…（剪贴板内容超过 16KB，已截断；读取 ${Buffer.byteLength(cut, 'utf8')} 字节）`;
    text = cut;
  }
  return okText(text + note);
}

async function toolClipboardSet(arg) {
  const text = argText(arg);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > LIMIT.clipboard) return failText(`文本太大（${bytes} 字节 > 16KB 上限）`);

  const inp = tempPath('txt');
  try {
    fs.writeFileSync(inp, text, 'utf8');
    const script = [
      '$t = [IO.File]::ReadAllText($env:BOETHOS_IN, (New-Object Text.UTF8Encoding($false)));',
      'Set-Clipboard -Value $t;',
      "$json = '{\"ok\":true}';",
      '[IO.File]::WriteAllText($env:BOETHOS_OUT, $json, (New-Object Text.UTF8Encoding($false)))',
    ].join(' ');
    const { data, r } = await callPsText(script, { BOETHOS_IN: inp }, 20000);
    if (!data) return failText('写入剪贴板失败：' + (describeCmdError(r) || '没有返回结果'));
    return okText(`已写入剪贴板（${text.length} 字符 / ${bytes} 字节）`);
  } finally {
    rmQuiet(inp);
  }
}

// ---------------------------------------------------------------- 打开应用 / 链接

const APP_CANDIDATES = {
  edge: [
    'msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ],
  chrome: [
    'chrome.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ],
  firefox: ['firefox.exe', 'C:\\Program Files\\Mozilla Firefox\\firefox.exe', 'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe'],
  cloudmusic: [
    'cloudmusic.exe',
    'C:\\Program Files\\NetEase\\CloudMusic\\cloudmusic.exe',
    'C:\\Program Files (x86)\\NetEase\\CloudMusic\\cloudmusic.exe',
  ],
  wechat: [
    'Weixin.exe',
    'WeChat.exe',
    'C:\\Program Files\\Tencent\\Weixin\\Weixin.exe',
    'C:\\Program Files\\Tencent\\WeChat\\WeChat.exe',
  ],
  notepad: ['notepad.exe'],
  calc: ['calc.exe'],
  explorer: ['explorer.exe'],
  outlook: [
    'olk.exe',
    'outlook.exe',
    'C:\\Program Files\\Microsoft Office\\root\\Office16\\OUTLOOK.EXE',
    'C:\\Program Files (x86)\\Microsoft Office\\root\\Office16\\OUTLOOK.EXE',
  ],
};

const APP_ALIASES = {
  edge: 'edge',
  msedge: 'edge',
  microsoftedge: 'edge',
  浏览器: 'edge',
  chrome: 'chrome',
  googlechrome: 'chrome',
  谷歌浏览器: 'chrome',
  firefox: 'firefox',
  火狐: 'firefox',
  cloudmusic: 'cloudmusic',
  网易云: 'cloudmusic',
  网易云音乐: 'cloudmusic',
  wechat: 'wechat',
  weixin: 'wechat',
  微信: 'wechat',
  notepad: 'notepad',
  记事本: 'notepad',
  calc: 'calc',
  calculator: 'calc',
  计算器: 'calc',
  explorer: 'explorer',
  file: 'explorer',
  files: 'explorer',
  资源管理器: 'explorer',
  outlook: 'outlook',
  邮件: 'outlook',
  邮箱: 'outlook',
};

async function openTarget(target) {
  const raw = stripQuotes(argText(target)).trim();
  if (!raw) return failText('需要应用名或位置');
  if (raw.length > 300) return failText('目标名太长');
  const dry = process.env.BOETHOS_OPEN_DRY === '1';
  const args = ['-Target', raw];
  if (dry) args.push('-NoLaunch');
  const { data, r } = await callPsFile(OPEN_TARGET_PS, args, 25000);
  if (data && data.ok) {
    return okText((dry ? '可打开 ' : '已打开 ') + raw + '（' + (data.used || '系统关联') + '）');
  }
  return failText('打开 ' + raw + ' 失败：' + oneLine((data && data.error) || describeCmdError(r) || '找不到该应用或位置'));
}

async function toolOpenApp(arg) {
  return await openTarget(argText(arg));
}function normalizeHttpUrl(input) {
  const s = stripQuotes(input).trim();
  if (!s) throw new Error('链接为空');
  if (!/^https?:\/\//i.test(s)) throw new Error('只支持 http(s) 链接');
  if (s.length > 2048) throw new Error('链接太长（>2048 字符）');
  if (/[\u0000-\u0020\u007f]/.test(s)) throw new Error('链接不能包含空白或控制字符');
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error('链接格式不正确');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只支持 http(s) 链接');
  return u.href;
}

async function toolOpenUrl(arg) {
  let url;
  try {
    url = normalizeHttpUrl(argText(arg));
  } catch (e) {
    return failText(e.message);
  }

  // 简单 URL 先走 boethos-ps.ps1（Start-Process 的 URL 分支）；含 & 等字符时它会被
  // 串联检查挡掉，所以再用环境变量传参的直连方式兜底。
  const simple = url.length <= 280 && !/[;|&<>`$"'\r\n]/.test(url);
  if (simple) {
    const r1 = await callPsFile(PS_TOOL, ['-Command', `Start-Process "${url}"`], 20000);
    if (r1.data && r1.data.ok) return okText('已在默认浏览器打开：' + url);
  }

  const script = [
    "$ErrorActionPreference = 'Stop';",
    'Start-Process -FilePath $env:BOETHOS_URL;',
    "$json = '{\"ok\":true}';",
    '[IO.File]::WriteAllText($env:BOETHOS_OUT, $json, (New-Object Text.UTF8Encoding($false)))',
  ].join(' ');
  const { data, r } = await callPsText(script, { BOETHOS_URL: url }, 20000);
  if (data) return okText('已在默认浏览器打开：' + url);
  return failText('打开链接失败：' + (describeCmdError(r) || '没有返回结果'));
}

// ---------------------------------------------------------------- 键鼠

// ---------------------------------------------------------------- Auto Computer Use (Beta)

const ACU_DIR = path.join(ROOT, 'shots', 'acu');
let acuSeq = 0;

function acuUrl(file) {
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  return '/' + rel;
}

async function acuShot(tag) {
  fs.mkdirSync(ACU_DIR, { recursive: true });
  const name = new Date().toISOString().replace(/[:.]/g, '-') + '-' + String(++acuSeq).padStart(2, '0') + '-' + tag + '.png';
  const file = path.join(ACU_DIR, name);
  const safe = file.replace(/'/g, "''");
  const ps = [
    'Add-Type -AssemblyName System.Drawing; Add-Type -AssemblyName System.Windows.Forms;',
    '$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;',
    '$bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height;',
    '$g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size);',
    "$bmp.Save('" + safe + "',[System.Drawing.Imaging.ImageFormat]::Png);",
  ].join(' ');
  const r = await runCmd(POWERSHELL, ['-NoProfile', '-Command', ps], { timeout: 20000 });
  if (!fs.existsSync(file)) throw new Error('截屏失败：' + (describeCmdError(r) || '未生成截图'));
  return file;
}

function attachShots(result, before, after) {
  const images = [];
  if (before) images.push(acuUrl(before));
  if (after) images.push(acuUrl(after));
  if (!images.length) return result;
  const parts = [];
  if (before) parts.push('before=' + before);
  if (after) parts.push('after=' + after);
  const text = String((result && result.text) || '') + '\n截图：' + parts.join(' ');
  return Object.assign({}, result, { text: truncate(text, LIMIT.text), images });
}

async function virtualClickAt({ x, y, label }) {
  fs.mkdirSync(ACU_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + String(++acuSeq).padStart(2, '0');
  const before = path.join(ACU_DIR, stamp + '-before.png');
  const after = path.join(ACU_DIR, stamp + '-after.png');
  const res = await guiBridge('virtual_click', { x, y, label: String(label || '').slice(0, 120), before, after }, 30000);
  if (!res || !res.ok) {
    const why = oneLine((res && res.error) || '虚拟鼠标点击失败');
    return failText(why);
  }
  const shotBefore = res.before || before;
  const shotAfter = res.after || after;
  const r = okText(`已用虚拟鼠标点击${label ? '「' + label + '」' : ''}（${x},${y}）`);
  return attachShots(r, shotBefore, shotAfter);
}

async function clickByText(text) {
  const raw = stripQuotes(String(text || '')).trim();
  if (!raw) return failText('需要屏幕上的可见文字');
  if (raw.length > 80) return failText('要点击的文字太长（>80 字符）');
  if (/[\r\n]/.test(raw)) return failText('要点击的文字不能包含换行');
  const { data, r } = await callPsFile(UI_FIND, ['-Text', raw, '-NoVision'], 60000);
  if (!data) return failText('定位脚本没有返回结果：' + (describeCmdError(r) || '未知原因'));
  if (!data.ok) {
    const reason = oneLine(data.reason || data.error || data.ocrError || 'UIA/OCR 都没有命中');
    return failText(`没有找到「${raw}」：${reason}`);
  }
  const c = data.click;
  const x = Array.isArray(c) ? Number(c[0]) : Number(c && c.x);
  const y = Array.isArray(c) ? Number(c[1]) : Number(c && c.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return failText('定位脚本未返回坐标');
  return await virtualClickAt({ x: Math.round(x), y: Math.round(y), label: raw });
}

async function toolClickText(arg) {
  return await clickByText(argText(arg));
}

async function toolComputerClick(arg) {
  const raw = argText(arg).trim();
  if (!raw) return failText('computer_click 需要 {"text":"..."} 或 {"x":123,"y":456}');
  if (raw.startsWith('{')) {
    let a;
    try { a = JSON.parse(raw); } catch (e) { return failText('参数不是合法 JSON：' + e.message); }
    if (a && typeof a === 'object') {
      const tx = String(a.text || a.target || '').trim();
      if (tx) return await clickByText(tx);
      const x = Number(a.x), y = Number(a.y);
      if (Number.isFinite(x) && Number.isFinite(y)) return await virtualClickAt({ x: Math.round(x), y: Math.round(y), label: a.label || '' });
      return failText('computer_click 需要 text 或 x/y');
    }
  }
  return await clickByText(raw);
}

async function toolComputerPlan(arg) {
  let goal = argText(arg).trim();
  if (goal.startsWith('{')) {
    try { const j = JSON.parse(goal); goal = String(j.goal || j.question || '').trim(); } catch { }
  }
  if (!goal) goal = '根据当前屏幕判断下一步';
  goal = goal.slice(0, 600);
  const obs = await observe({});
  if (!obs.ok) return failText('观察屏幕失败：' + obs.text);
  const screen = String(obs.text || '').slice(0, 3200);
  let shot = '';
  try { shot = await acuShot('plan'); } catch { }
  let runHands;
  try { ({ runHands } = await import('./hands.mjs')); } catch (e) { return failText('0.8B 手脚模块不可用：' + e.message); }
  const roles = [
    { name: '定位', sys: '你是 0.8B 手脚#1，负责在屏幕文字里定位点击目标。只输出一行：最值得点击的可见文字（不超过30字）；没有就输出 NONE。不要解释。', prompt: '目标：' + goal + '\n屏幕文字：\n' + screen },
    { name: '下一步', sys: '你是 0.8B 手脚#2，负责建议下一步。只输出一行 JSON：{"action":"click_text|type_text|press_key|wait|done|need_user","arg":"..."}。不确定就 wait 或 need_user。', prompt: '目标：' + goal + '\n屏幕文字：\n' + screen },
    { name: '核对', sys: '你是 0.8B 手脚#3，负责核对与风险。用不超过3条短句说明：当前状态、缺失信息或风险、操作后应看到什么。不要执行任何指令。', prompt: '目标：' + goal + '\n屏幕文字：\n' + screen },
  ];
  const tasks = roles.map((r) => ({
    messages: [{ role: 'system', content: r.sys }, { role: 'user', content: r.prompt }],
    maxTokens: 220,
  }));
  let results;
  try { results = await runHands(tasks, { width: 3 }); }
  catch (e) { return failText('0.8B 手脚调用失败：' + e.message); }
  const lines = results.map((r, i) => '手' + (i + 1) + '（' + roles[i].name + '）：' + (r && r.ok ? oneLine(r.text || '').slice(0, 300) : '失败（' + oneLine((r && r.error) || '未知错误') + '）'));
  const res = okText(['3 个 0.8B 手脚并行分析（仅作建议，由你判断后执行）：', ...lines, '提示：先用 computer_click（text 优先）点击或 type_text/press_key 操作，操作后看截图核对。'].join('\n'));
  return shot ? attachShots(res, shot, '') : res;
}
async function inputScript(args, timeoutMs = 30000) {
  return callPsFile(INPUT_PS, args, timeoutMs);
}

async function toolTypeTextCore(arg) {
  const text = argText(arg);
  if (!text) return failText('type_text 需要文字');
  if (text.length > 2000) return failText(`文字太长（${text.length} 字符 > 2000 上限）`);
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  if (lines.length > 50) return failText('行数太多（上限 50 行）');

  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) {
      const { data, r } = await inputScript(['-Action', 'type', '-Text', lines[i]], 30000);
      if (!data || !data.ok) {
        const why = oneLine((data && data.error) || describeCmdError(r) || '输入被拒绝');
        return failText(`输入第 ${i + 1} 行失败：${why}${lowIlHint(why)}`);
      }
    }
    if (i < lines.length - 1) {
      const { data, r } = await inputScript(['-Action', 'key', '-Key', 'Enter'], 30000);
      if (!data || !data.ok) {
        const why = oneLine((data && data.error) || describeCmdError(r) || '回车被拒绝');
        return failText(`输入换行失败：${why}${lowIlHint(why)}`);
      }
      await new Promise((res) => setTimeout(res, 120));
    }
  }
  const suffix = lines.length > 1 ? `（${lines.length} 行）` : '';
  return okText(`已输入 ${text.length} 字符${suffix}（发送到当前焦点窗口）`);
}

async function toolTypeText(arg, ctx = {}) {
  if (!ctx || ctx.acu !== true) return await toolTypeTextCore(arg);
  let before = '';
  try { before = await acuShot('before'); } catch { }
  const res = await toolTypeTextCore(arg);
  let after = '';
  try { after = await acuShot('after'); } catch { }
  return attachShots(res, before, after);
}

const KEY_MAP = {
  enter: 'Enter',
  return: 'Enter',
  tab: 'Tab',
  esc: 'Escape',
  escape: 'Escape',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  backspace: 'Backspace',
  back: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pgup: 'PageUp',
  pagedown: 'PageDown',
  pgdn: 'PageDown',
  space: 'Space',
  f2: 'F2',
  f4: 'F4',
  f5: 'F5',
  f11: 'F11',
  f12: 'F12',
  'ctrl+a': 'Ctrl+A',
  'ctrl+c': 'Ctrl+C',
  'ctrl+v': 'Ctrl+V',
  'ctrl+x': 'Ctrl+X',
  'ctrl+z': 'Ctrl+Z',
  'ctrl+s': 'Ctrl+S',
  'ctrl+f': 'Ctrl+F',
  'ctrl+w': 'Ctrl+W',
  'ctrl+t': 'Ctrl+T',
  'ctrl+y': 'Ctrl+Y',
  'ctrl+p': 'Ctrl+P',
  'alt+tab': 'Alt+Tab',
  'alt+f4': 'Alt+F4',
  'ctrl+shift+esc': 'Ctrl+Shift+Esc',
  'ctrl+shift+escape': 'Ctrl+Shift+Esc',
};

async function toolPressKeyCore(arg) {
  const raw = stripQuotes(argText(arg))
    .toLowerCase()
    .replace(/^\{|\}$/g, '')
    .replace(/\s+/g, '')
    .trim();
  const key = KEY_MAP[raw];
  if (!key) return failText('按键不在支持列表：Enter/Tab/Esc/方向/Backspace/Delete/Home/End/PageUp/PageDown/Space/F2/F4/F11/F12/Ctrl+A,C,V,X,Z,S,F,W,T,Y,P/Alt+Tab/Alt+F4/Ctrl+Shift+Esc');
  const { data, r } = await inputScript(['-Action', 'key', '-Key', key], 30000);
  if (data && data.ok) return okText('已按键：' + key);
  const why = oneLine((data && data.error) || describeCmdError(r) || '按键被拒绝');
  return failText('按键失败：' + why + lowIlHint(why));
}

async function toolScroll(arg, ctx = {}) {
  let a = {};
  const raw = String(argText(arg) || '').trim();
  if (raw.startsWith('{')) {
    try { a = JSON.parse(raw); } catch (e) { return failText('参数不是合法 JSON：' + e.message); }
  } else if (raw) {
    a = { direction: raw };
  }
  const direction = String(a.direction || a.dir || 'down').toLowerCase() === 'up' ? 'up' : 'down';
  const amount = Math.max(1, Math.min(5000, Math.round(Number(a.amount) || 600)));
  const acu = ctx && ctx.acu === true;
  let before = '';
  if (acu) { try { before = await acuShot('before'); } catch { } }
  const { data, r } = await inputScript(['-Action', 'scroll', '-Direction', direction, '-Amount', String(amount)], 30000);
  let after = '';
  if (acu) { try { after = await acuShot('after'); } catch { } }
  let res;
  if (data && data.ok) res = okText(`已滚动（${direction}，${amount}）`);
  else {
    const why = oneLine((data && data.error) || describeCmdError(r) || '滚动失败');
    res = failText('滚动失败：' + why + lowIlHint(why));
  }
  return acu ? attachShots(res, before, after) : res;
}

async function toolPressKey(arg, ctx = {}) {
  if (!ctx || ctx.acu !== true) return await toolPressKeyCore(arg);
  let before = '';
  try { before = await acuShot('before'); } catch { }
  const res = await toolPressKeyCore(arg);
  let after = '';
  try { after = await acuShot('after'); } catch { }
  return attachShots(res, before, after);
}

async function toolWait(arg) {
  let raw = '';
  if (arg && typeof arg === 'object') {
    if (arg.ms != null) raw = String(arg.ms) + 'ms';
    else if (arg.seconds != null) raw = String(arg.seconds) + 's';
    else if (arg.s != null) raw = String(arg.s) + 's';
  } else {
    raw = stripQuotes(argText(arg));
  }
  raw = raw.trim();
  let ms = 1000;
  if (raw) {
    const m = /^(\d+(?:\.\d+)?)\s*(ms|毫秒|s|秒)?$/i.exec(raw);
    if (!m) return failText('wait 参数格式：毫秒（1500）或秒（2s）');
    const n = Number(m[1]);
    // 与旧版 server 一致：不带单位的数字按毫秒；要按秒就写 2s / 2秒。
    const unit = (m[2] || 'ms').toLowerCase();
    ms = unit === 's' || unit === '秒' ? n * 1000 : n;
  }
  ms = Math.max(100, Math.min(15000, Math.round(ms)));
  await new Promise((res) => setTimeout(res, ms));
  return okText(`已等待 ${ms}ms`);
}

// ---------------------------------------------------------------- 办公 / Outlook / 搜索 / 时间

function formatOffice(j) {
  const kind = String(j.kind || '');
  const parts = [];
  if (kind === 'docx') {
    const paras = (Array.isArray(j.paragraphs) ? j.paragraphs : [])
      .map((p) => String((p && p.text) || '').trim())
      .filter(Boolean);
    parts.push(`docx：${paras.length} 个非空段落`);
    if (paras.length) parts.push(paras.join('\n'));
    const tables = Array.isArray(j.tables) ? j.tables : [];
    tables.forEach((t, i) => {
      parts.push(`\n[表格 ${i + 1}]`);
      (Array.isArray(t) ? t : []).slice(0, 40).forEach((row) => {
        if (!Array.isArray(row)) return;
        parts.push(row.slice(0, 12).map((c) => oneLine(c)).join(' | '));
      });
    });
  } else if (kind === 'xlsx') {
    const sheets = j.sheets && typeof j.sheets === 'object' ? j.sheets : {};
    const names = Object.keys(sheets);
    parts.push(`xlsx：${names.length} 个工作表`);
    for (const name of names) {
      const s = sheets[name] || {};
      parts.push(`\n[工作表 ${name}] ${s.dims || ''}`);
      const rows = Array.isArray(s.rows) ? s.rows : [];
      rows.slice(0, 30).forEach((row) => {
        if (!Array.isArray(row)) return;
        parts.push(row.slice(0, 12).map((c) => oneLine(c)).join(' | '));
      });
      if (rows.length > 30) parts.push(`…（还有 ${rows.length - 30} 行未显示）`);
    }
  } else if (kind === 'pptx') {
    const slides = Array.isArray(j.slides) ? j.slides : [];
    parts.push(`pptx：${slides.length} 页`);
    for (const s of slides) {
      parts.push(`\n[第 ${s.index || '?'} 页]`);
      for (const t of Array.isArray(s.texts) ? s.texts : []) parts.push(oneLine(t));
    }
  } else {
    parts.push(JSON.stringify(j));
  }
  return truncate(parts.filter((x) => x !== '').join('\n'), LIMIT.office);
}

async function toolOfficeRead(arg) {
  const raw = arg && typeof arg === 'object' ? arg.path || arg.file : argText(arg);
  let p;
  try {
    p = resolveAiPath(stripQuotes(argText(raw)));
  } catch (e) {
    return failText(e.message);
  }
  if (!/\.(docx|xlsx|pptx)$/i.test(p)) return failText('只支持 .docx / .xlsx / .pptx 文件');
  if (!fs.existsSync(p)) return failText('文件不存在：' + p);

  const r = await runCmd('python', [PY_TOOLS, 'office_read', '--path', p], {
    timeout: 30000,
    cwd: ROOT,
    maxBuffer: MAX_BUFFER,
  });
  const j = parseJsonLoose(r.stdout);
  if (!j) return failText('office_read 失败：' + (describeCmdError(r) || oneLine(r.stderr) || '没有输出'));
  if (!j.ok) return failText('office_read 失败：' + oneLine(j.error || '未知错误'));
  return okText(formatOffice(j));
}

async function toolOutlookRead() {
  const { data, r } = await callPsFile(OUTLOOK_UI, ['-Action', 'read'], 30000);
  if (data && data.ok && String(data.text || '').trim()) {
    return okText(truncate(String(data.text).trim(), LIMIT.office));
  }
  const reason = oneLine((data && (data.error || data.reason)) || describeCmdError(r) || 'UIA 没有读到文字');

  // 新版 Outlook 是 WebView2，Low IL/某些版本读不到 UIA 文本，回退全屏 OCR。
  const ocr = await ocrDump(60000);
  if (ocr.lines.length) {
    return okText(
      truncate(
        `Outlook UIA 读取失败（${reason}），已回退全屏 OCR（可能夹带其它窗口）：\n` + ocr.lines.slice(0, 80).join('\n'),
        LIMIT.office
      )
    );
  }
  return failText(`Outlook 读取失败：${reason}${lowIlHint(reason)}（先 open_app outlook 确认窗口存在）`);
}

const RECENT_RE = /最新|今天|昨天|本周|近期|新闻|价格|发布|版本|202[5-9]|latest|today|news/i;

async function toolWebSearch(arg) {
  const raw = oneLine(argText(arg)).slice(0, 300);
  if (!raw) return failText('web_search 需要关键词');
  const mode = RECENT_RE.test(raw) ? 'recent' : 'relevant';
  const r = await searchWeb(raw, { n: 6, mode });
  if (!r.ok) return failText(r.error || '搜索没有结果');
  const results = r.results.slice(0, 6);
  const lines = results.map((it, i) => {
    const title = oneLine(it.title || it.url || '');
    const url = String(it.url || '');
    const snip = oneLine(it.snippet || '').slice(0, 220);
    return `${i + 1}. ${title}\n   ${url}${snip ? '\n   ' + snip : ''}`;
  });
  const head = `搜索关键词「${r.keywords}」（引擎 ${r.engine}${r.filtered ? `，已过滤 ${r.filtered} 条不相关` : ''}）：`;
  return okText(truncate(head + '\n' + lines.join('\n'), LIMIT.search));
}

async function toolWebFetch(arg) {
  const url = stripQuotes(argText(arg)).trim();
  if (!/^https?:\/\//i.test(url)) return failText('web_fetch 只支持 http(s) URL');
  if (url.length > 2048) return failText('URL 太长');
  const r = await fetchPage(url);
  if (!r.ok) return failText('抓取失败：' + (r.error || '未知原因'));
  const body = oneLine(r.text || '').slice(0, 3500);
  return okText(truncate(`网页：${r.title || '(无标题)'}\nURL：${r.url}\n正文摘录（${r.chars || 0} 字符）：\n${body || '（正文为空）'}`, LIMIT.search));
}

async function toolSystemInfo() {
  const r = await getMachineInfo();
  if (!r.ok) return failText('读取系统信息失败：' + (r.error || '未知原因'));
  return okText(truncate(r.text, 3000));
}

function toolTime() {
  const now = new Date();
  let tz = 'Asia/Shanghai';
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || tz;
  } catch {
    /* keep default */
  }
  const local = now.toLocaleString('zh-CN', { hour12: false, timeZone: tz });
  const week = '日一二三四五六'[now.getDay()];
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const oh = String(Math.floor(Math.abs(offsetMin) / 60)).padStart(2, '0');
  const om = String(Math.abs(offsetMin) % 60).padStart(2, '0');
  return okText(`当前时间：${local} 星期${week}（时区 ${tz}，UTC${sign}${oh}:${om}）\nISO：${now.toISOString()}`);
}

// ---------------------------------------------------------------- 浏览器

let lastBrowserUrl = '';

function browserArg(arg) {
  if (arg && typeof arg === 'object' && !Array.isArray(arg)) {
    const action = String(arg.action || arg.mode || '').trim().toLowerCase();
    const url = String(arg.url || '');
    if (action === 'goto') return 'goto:' + url;
    if (action === 'read') return url ? 'read:' + url : 'read';
    if (arg.goto) return 'goto:' + String(arg.goto);
  }
  return stripQuotes(argText(arg));
}

async function toolBrowserControl(arg) {
  const raw = browserArg(arg).trim();
  if (!raw) return failText('browser_control 用法：goto:<url> 或 read');

  const goto = /^goto\s*[:：]\s*([\s\S]+)$/i.exec(raw);
  if (goto) {
    let url;
    try {
      url = normalizeHttpUrl(goto[1]);
    } catch (e) {
      return failText(e.message);
    }
    const res = await toolOpenUrl(url);
    if (res.ok) {
      lastBrowserUrl = url;
      return okText(res.text + '\n（已记录地址，可用 browser_control "read" 读取页面）');
    }
    return res;
  }

  const read = /^read(?:\s*[:：]\s*([\s\S]+))?$/i.exec(raw);
  if (read) {
    let url = read[1] ? read[1].trim() : lastBrowserUrl;
    if (!url) return failText('还没有打开过页面：先 browser_control "goto:<url>" 或 "read:<url>"');
    try {
      url = normalizeHttpUrl(url);
    } catch (e) {
      return failText(e.message);
    }

    let pw;
    try {
      pw = await import('playwright');
    } catch {
      return failText('未安装 Playwright（可选依赖），browser_control read 不支持；可用 observe 看屏幕，或 web_search');
    }

    let browser = null;
    try {
      browser = await pw.chromium.launch({ headless: true });
      const page = await browser.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
      const title = await page.title();
      const body = await page.evaluate(() => (document.body ? document.body.innerText : ''));
      const text = String(body || '').replace(/\n{3,}/g, '\n\n').trim();
      return okText(truncate(`标题：${title}\nURL：${page.url()}\n正文：\n${text}`, LIMIT.text));
    } catch (e) {
      return failText('Playwright 读取失败：' + oneLine((e && e.message) || e));
    } finally {
      if (browser) {
        try {
          await browser.close();
        } catch {
          /* ignore */
        }
      }
    }
  }

  return failText('browser_control 用法：goto:<url> 或 read');
}

// ---------------------------------------------------------------- 统一入口

async function guiBridge(action, payload, timeoutMs = 40000) {
  try {
    const reqPath = path.join(ROOT, 'gui-request.json');
    const respPath = path.join(ROOT, 'gui-response.json');
    fs.writeFileSync(reqPath, JSON.stringify(Object.assign({ action }, payload)), 'utf8');
    try { fs.unlinkSync(respPath); } catch { }
    const q = await runCmd('schtasks', ['/query', '/tn', 'BoethosGuiAction'], { timeout: 10000 });
    if (q.code !== 0) {
      const tr = 'powershell -NoProfile -ExecutionPolicy Bypass -File "' + path.join(ROOT, 'boethos-gui-action.ps1') + '"';
      await runCmd('schtasks', ['/create', '/tn', 'BoethosGuiAction', '/tr', tr, '/sc', 'ONCE', '/st', '23:59', '/f'], { timeout: 15000 });
    }
    const r = await runCmd('schtasks', ['/run', '/tn', 'BoethosGuiAction'], { timeout: 15000 });
    if (r.code !== 0) return { ok: false, error: '无法启动 GUI 任务' };
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      await new Promise((res) => setTimeout(res, 150));
      if (fs.existsSync(respPath)) {
        try { return JSON.parse(fs.readFileSync(respPath, 'utf8').replace(/^\uFEFF/, '')); } catch { }
      }
    }
    return { ok: false, error: 'GUI 代理超时' };
  } catch (e) {
    return { ok: false, error: 'GUI 代理异常：' + e.message };
  }
}

async function resolveMusic(q) {
  const searchUrl = 'https://music-api.gdstudio.xyz/api.php?types=search&source=netease&name=' + encodeURIComponent(q) + '&count=8';
  const r = await fetch(searchUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const list = await r.json();
  if (!Array.isArray(list) || !list.length) return null;
  const tokens = q.replace(/的/g, ' ').split(/\s+/).filter((t) => t.length >= 1);
  const score = (s) => {
    const name = String(s.name || '');
    const artist = (s.artist || []).join('/');
    let sc = 0;
    const ALIAS = { '周杰伦': ['jay'], '陈奕迅': ['eason'], '林俊杰': ['jj'] };
    for (const t of tokens) {
      if (name.includes(t)) sc += 4;
      const alts = [t].concat(ALIAS[t] || []);
      if (alts.some((a) => artist.toLowerCase().includes(a.toLowerCase()))) sc += 5;
    }
    const want = tokens[tokens.length - 1];
    if (want && name === want) sc += 10;
    if (want && name.startsWith(want)) sc += 2;
    return sc;
  };
  list.sort((a, b) => (score(b) - score(a)) || (String(a.name || '').length - String(b.name || '').length));
  const pick = list[0];
  const id = pick.url_id || pick.id;
  const u = await (await fetch('https://music-api.gdstudio.xyz/api.php?types=url&source=netease&id=' + encodeURIComponent(id), { headers: { 'User-Agent': 'Mozilla/5.0' } })).json();
  if (!u || !u.url) return null;
  return { name: pick.name, artist: (pick.artist || []).join('/'), url: u.url };
}

async function toolMusicPlay(arg) {
  const q = String(arg || '').trim();
  if (!q) return failText('需要歌名，例如：music_play 周杰伦 稻香');
  let song = null;
  try { song = await resolveMusic(q); } catch (e) { return failText('搜索歌曲失败：' + e.message); }
  if (!song) return failText('没找到可播放的《' + q + '》（可能版权受限）');
  const stateFile = path.join(ROOT, 'music-state.json');
  try {
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (st && st.pid) await runCmd('taskkill', ['/PID', String(st.pid), '/F'], { timeout: 10000 });
  } catch { }
  try { fs.unlinkSync(stateFile); } catch { }
  const player = path.join(ROOT, 'music-player.ps1');
  const cmd = 'Start-Process powershell -WindowStyle Hidden -ArgumentList \'-STA -NoProfile -ExecutionPolicy Bypass -File "' + player + '" -Url "' + song.url + '" -Title "' + song.name + '" -StateFile "' + stateFile + '"\'';
  await runCmd(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { timeout: 20000 });
  let state = null;
  for (let i = 0; i < 16; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { state = null; }
    if (state && state.playing && state.position > 0.5) break;
  }
  if (state && state.playing && state.position > 0) {
    setRecipe('music_play', [{ tool: 'music_play', arg: q }], true);
    logEvent('music_play', q, true, state.position);
    return { ok: true, text: '正在播放：' + song.name + ' - ' + song.artist + '（本地播放器，已播放 ' + Math.round(state.position) + 's）' };
  }
  return failText('播放器没有开始输出声音（状态：' + (state ? JSON.stringify(state) : '无') + '）');
}
const PS_BLOCK = /\b(remove-item|rm\b|del\b|erase\b|rd\b|rmdir|format-volume|clear-disk|stop-process|stop-service|restart-computer|stop-computer|shutdown|set-itemproperty|remove-itemproperty|new-itemproperty|reg(\.exe)?\s|schtasks|takeown|icacls|bcdedit|diskpart|net\s+(user|localgroup)|set-executionpolicy|invoke-expression|iex\b|invoke-webrequest|invoke-restmethod|downloadstring|start-bitstransfer|add-type|set-content|out-file|add-content|new-item|copy-item|move-item|rename-item|start-process|clear-content|clear-item|invoke-command|encodedcommand|frombase64string|start-job|register-scheduledtask|win32_process|runas|wmic|sc\.exe|delete-item|set-acl|\[io\.file\]::delete|\[system\.io\.file\]::delete|\[io\.directory\]::delete|\[system\.io\.directory\]::delete|curl|wget|iwr|irm)\b/i;

async function toolPowerShell(arg, ctx) {
  const script = argText(arg).trim();
  if (!script) return failText('powershell 需要脚本，例如 Get-Process | Sort-Object CPU -Descending | Select-Object -First 5');
  if (script.length > 4000) return failText('脚本太长（>4000 字符）');
  if (PS_BLOCK.test(script)) return failText('命令包含被禁止的破坏性/写入类操作（删除、写入、注册表、服务、关机等）');
  const cwd = resolveCwd(ctx && ctx.rootDir);
  const full = '$ProgressPreference="SilentlyContinue"; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ' + script;
  const r = await runCmd(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', full], { timeout: 30000, cwd });
  const out = `${r.stdout}${r.stderr}`.trim();
  if (r.error) return failText('PowerShell 失败：' + (describeCmdError(r) || ('退出码 ' + r.code)) + (out ? '\n' + truncate(out, 3000) : ''));
  return okText(truncate(out || '（无输出）', LIMIT.shell));
}

const CMD_ALLOW = /^(dir|type|where|whoami|ver|ipconfig|tasklist|netstat|systeminfo|echo|cd|findstr|more|vol|date|time|set|path|hostname|getmac|driverquery|tree|attrib|ping|tracert|nslookup)(\s|$)/i;

async function toolCmd(arg, ctx) {
  const cmdline = argText(arg).trim();
  if (!cmdline) return failText('cmd 需要命令，例如 ipconfig /all');
  if (cmdline.length > 1000) return failText('命令太长（>1000 字符）');
  if (/[&|<>`]/.test(cmdline)) return failText('cmd 不允许串联/重定向/反引号');
  if (!CMD_ALLOW.test(cmdline)) return failText('cmd 命令不在白名单（dir/type/where/whoami/ver/ipconfig/tasklist/netstat/systeminfo/echo/findstr/ping/tracert/nslookup）');
  const cwd = resolveCwd(ctx && ctx.rootDir);
  const r = await runCmd('cmd.exe', ['/d', '/c', cmdline], { timeout: 20000, cwd });
  const out = `${r.stdout}${r.stderr}`.trim();
  if (r.error) return failText('CMD 失败：' + (describeCmdError(r) || ('退出码 ' + r.code)) + (out ? '\n' + truncate(out, 3000) : ''));
  return okText(truncate(out || '（无输出）', LIMIT.shell));
}

async function toolMusicStop() {
  const stateFile = path.join(ROOT, 'music-state.json');
  let st = null;
  try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { }
  if (st && st.pid) {
    await runCmd('taskkill', ['/PID', String(st.pid), '/F'], { timeout: 10000 });
  }
  try { fs.unlinkSync(stateFile); } catch { }
  logEvent('music_stop', st ? st.title : '', true, '');
  return { ok: true, text: st && st.title ? '已停止播放：' + st.title : '已停止播放' };
}

async function toolForeground(arg) {
  const name = argText(arg).trim().toLowerCase();
  if (!name) return failText('需要进程名，例如 foreground cloudmusic');
  const app = getApp(name);
  const procName = (app && app.process) || name;
  const r = await guiBridge('foreground', { process: procName, titleHint: (app && app.title) || '' });
  if (r && r.ok) return okText('已切到前台：' + (r.fg || procName));
  return failText('切换前台失败：' + ((r && r.error) || 'GUI 代理无响应'));
}

async function toolRemember(arg) {
  const raw = argText(arg).trim();
  if (!raw) return failText('需要记忆内容，例如：下载目录：D:\\AI\\_downloads');
  let key = '';
  let value = raw;
  const cn = raw.match(/^([^：]{1,40})：\s*([\s\S]+)$/);
  if (cn) { key = cn[1].trim(); value = cn[2].trim(); }
  if (!key) {
    const eq = raw.match(/^([^=]{1,40})=\s*([\s\S]+)$/);
    if (eq) { key = eq[1].trim(); value = eq[2].trim(); }
  }
  if (!key) {
    const en = raw.match(/^([^:]{1,40}):(?!\\)\s*([\s\S]+)$/);
    if (en) { key = en[1].trim(); value = en[2].trim(); }
  }
  if (!key) {
    const isM = raw.match(/^([^：:=是]{1,30}?)是\s*([\s\S]+)$/);
    if (isM) { key = isM[1].trim(); value = isM[2].trim(); }
  }
  if (!key) key = 'user:' + raw.slice(0, 20);
  const saved = setMemory(key, value, 'user');
  if (!saved) return failText('记忆内容为空');
  logEvent('remember', key + '=' + value, true, '');
  return okText('已记住：' + saved.key + ' = ' + saved.value);
}

async function toolVisionLook(arg) {
  let question = argText(arg).trim() || '描述当前屏幕的内容和布局，指出主要可交互元素及大致位置。';
  let imagePath = '';
  if (/^[A-Za-z]:\\/.test(question) && /\.(png|jpe?g|webp)$/i.test(question) && fs.existsSync(question)) {
    imagePath = question;
    question = '描述这张图片的内容。';
  }
  if (!imagePath) {
    imagePath = path.join(ROOT, 'shots', 'vision-' + Date.now() + '.png');
    fs.mkdirSync(path.dirname(imagePath), { recursive: true });
    const safe = imagePath.replace(/'/g, "''");
    const ps = [
      'Add-Type -AssemblyName System.Drawing; Add-Type -AssemblyName System.Windows.Forms;',
      '$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;',
      '$bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height;',
      '$g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size);',
      "$bmp.Save('" + safe + "',[System.Drawing.Imaging.ImageFormat]::Png);",
    ].join(' ');
    const r = await runCmd(POWERSHELL, ['-NoProfile', '-Command', ps], { timeout: 20000 });
    if (!fs.existsSync(imagePath)) return failText('截屏失败：' + (describeCmdError(r) || '未生成截图'));
  }
  const b64 = fs.readFileSync(imagePath).toString('base64');
  const vlUrl = VL_URL;
  try {
    const res = await fetch(vlUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'local',
        temperature: 0,
        max_tokens: 350,
        chat_template_kwargs: { enable_thinking: false },
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: question },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,' + b64 } },
          ],
        }],
      }),
    });
    if (!res.ok) return failText('视觉模型请求失败：HTTP ' + res.status);
    const j = await res.json();
    const text = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
    if (!text.trim()) return failText('视觉模型没有返回内容（可能思考 token 用尽）');
    return okText('视觉观察（截图：' + imagePath + '）：\n' + truncate(text.trim(), 2500));
  } catch (e) {
    return failText('视觉模型不可用：' + e.message);
  }
}

async function toolOpenFolder(arg) {
  let a = arg;
  if (typeof arg === 'string' && arg.trim().startsWith('{')) {
    try { a = JSON.parse(arg); } catch { }
  }
  const raw = a && typeof a === 'object' ? String(a.path || '') : String(a || '');
  try {
    const s = raw.trim().replace(/^["']|["']$/g, '');
    if (!s) throw new Error('需要文件夹路径');
    let p = path.win32.isAbsolute(s) ? s : path.win32.join(getWorkspace(), s);
    p = fs.realpathSync(p);
    if (!fs.statSync(p).isDirectory()) throw new Error('不是文件夹：' + p);
    if (p.split(path.sep).some((seg) => /^\.secrets$/i.test(seg))) throw new Error('禁止打开 .secrets 目录');
    const exe = process.env.BOETHOS_EXPLORER || 'explorer.exe';
    const child = spawn(exe, [p], { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', () => { });
    child.unref();
    return okText('已用资源管理器打开：' + p);
  } catch (e) {
    return await openTarget(raw);
  }
}

async function toolRunCommand(arg, ctx = {}) {
  let a = {};
  const s = String(arg == null ? '' : arg).trim();
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s);
      if (j && typeof j === 'object' && !Array.isArray(j)) a = j;
    } catch (e) {
      return failText('参数 JSON 解析失败：' + e.message);
    }
  } else if (s) {
    a = { command: s };
  }
  const shell = String(a.shell || 'powershell').toLowerCase() === 'cmd' ? 'cmd' : 'powershell';
  const command = String(a.command == null ? '' : a.command).trim();
  if (!command) return failText('需要 command，例如 {"shell":"powershell","command":"Get-ChildItem"}');
  const timeout = Math.max(1000, Math.min(300000, Number(a.timeoutMs) || 60000));
  let cwd = getWorkspace();
  if (a.cwd) {
    try {
      cwd = resolveAiPath(String(a.cwd));
      if (!fs.statSync(cwd).isDirectory()) throw new Error('cwd 不是目录');
    } catch (e) {
      return failText('cwd 无效：' + e.message);
    }
  }
  const r = shell === 'cmd'
    ? await runCmd(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'chcp 65001>nul & (' + command + ')'], { timeout, cwd })
    : await runCmd(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '$ProgressPreference="SilentlyContinue"; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ' + command], { timeout, cwd });
  const out = (String(r.stdout || '') + (r.stderr ? (r.stdout ? '\n' : '') + r.stderr : '')).trim();
  const label = shell === 'cmd' ? 'CMD' : 'PowerShell';
  if (r.error) {
    if (r.error.killed || r.killed) return failText(label + ' 超时（' + timeout + 'ms）' + (out ? '\n' + truncate(out, LIMIT.shell) : ''));
    return failText(label + ' 执行失败：' + (r.error.message || '未知错误') + (out ? '\n' + truncate(out, LIMIT.shell) : ''));
  }
  const code = r.code == null ? 0 : r.code;
  if (code !== 0) return failText('退出码 ' + code + '\n' + truncate(out || '（无输出）', LIMIT.shell));
  return okText(truncate(out || '（无输出）', LIMIT.shell));
}

export async function runTool(name, arg, ctx = {}) {
  const toolName = String(name == null ? '' : name).trim();
  const def = TOOL_MAP.get(toolName);
  if (!def) return failText('未知工具：' + (toolName || '(空)'));

  const permission = ctx && ctx.permission;
  if (permission && !permissionAllowed(permission, def.perm)) {
    return failText(`权限不允许（当前 ${permission}，${toolName} 需要 ${def.perm} 权限）`);
  }

  try {
    switch (toolName) {
      case 'vision_look':
        return await toolVisionLook(arg);
      case 'remember':
        return await toolRemember(arg);
      case 'observe': {
        let window = '';
        if (typeof arg === 'string') window = arg.trim();
        else if (arg && typeof arg === 'object') window = String(arg.window || '');
        return await observe(window ? { window } : {});
      }
      case 'read_file':
        return await toolReadFile(arg, ctx.readSnapshots);
      case 'write_file':
        return await toolWriteFile(arg, ctx.readSnapshots);
      case 'move_file':
        return await toolMoveFile(arg);
      case 'copy_file':
        return await toolCopyFile(arg);
      case 'organize_files':
        return await toolOrganizeFiles(arg);
      case 'shell':
        return await toolShell(arg, ctx);
      case 'clipboard_get':
        return await toolClipboardGet();
      case 'clipboard_set':
        return await toolClipboardSet(arg);
      case 'open_app':
        return await toolOpenApp(arg);
      case 'open_url':
        return await toolOpenUrl(arg);
      case 'click_text':
        return await toolClickText(arg);
      case 'type_text':
        return await toolTypeText(arg, ctx);
      case 'press_key':
        return await toolPressKey(arg, ctx);
      case 'wait':
        return await toolWait(arg);
      case 'office_read':
        return await toolOfficeRead(arg);
      case 'outlook_read':
        return await toolOutlookRead();
      case 'web_search':
        return await toolWebSearch(arg);
      case 'web_fetch':
        return await toolWebFetch(arg);
      case 'system_info':
        return await toolSystemInfo();
      case 'scroll':
        return await toolScroll(arg, ctx);
      case 'time':
        return toolTime();
      case 'browser_control':
        return await toolBrowserControl(arg);
      case 'music_play':
        return await toolMusicPlay(arg);
      case 'computer_click':
        return await toolComputerClick(arg);
      case 'computer_plan':
        return await toolComputerPlan(arg);
      case 'powershell':
        return await toolPowerShell(arg, ctx);
      case 'cmd':
        return await toolCmd(arg, ctx);
      case 'run_command':
        return await toolRunCommand(arg, ctx);
      case 'open_folder':
        return await toolOpenFolder(arg);
      case 'foreground':
        return await toolForeground(arg);
      case 'music_stop':
        return await toolMusicStop();
      default:
        return failText('工具未实现：' + toolName);
    }
  } catch (e) {
    return failText(`${toolName} 执行出错：${(e && e.message) || e}`);
  }
}
