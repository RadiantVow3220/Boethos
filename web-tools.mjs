// web-tools.mjs — Toolchain V1 模块 F：浏览器 / 视觉验收工具（全部 read；仅截图写入 workspace）。
//
// 实现要点：
// - preview_web / capture_screenshot / check_console / inspect_layout 调用 D:\AI\tools\web-verify.js
//   （外部只读工具，零依赖 CDP）加载页面；inspect_layout 用它的 --state 在页面内取值。
// - 实测 web-verify.js 的 --state 走 Runtime.evaluate({awaitPromise:true})，支持 await Promise，
//   也能在一条表达式里做 JS 交互；但 CLI 没有独立的 click/type/key 步骤，也不便逐步返回结果。
//   因此 test_interaction 使用本模块内置的精简 CDP 会话（固定参数 spawn Edge，无 shell；WS 连
//   Page/Runtime/Log/Input，逐步执行并收集 console/exception）。
// - visual_review / compare_screenshot 的视觉请求走 boethos-config 的 VL_URL（OpenAI 兼容）；
//   VL 离线 / 超时 / 出错一律返回 {ok:false,text:'失败：视觉模型不可用…'}，不伪造描述。
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT as BOETHOS_ROOT, WORKSPACE, VL_URL } from './boethos-config.mjs';

const MAX_TEXT = 6000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const DEFAULT_SHOTS = path.join(BOETHOS_ROOT, 'shots');
const BLOCKED_DIR = /^(?:\.secrets|\.git|node_modules)$/i;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_QUESTION = '检查这个网页截图：描述整体布局与可见内容，并指出明显的错位、遮挡、溢出、不可读或缺失等问题。';
const DIFF_QUESTION = '这是同一网页的两个版本截图：第一张是修改前（before），第二张是修改后（after）。请用中文简述两者的视觉差异，重点说明布局、颜色、元素位置或增减、可读性问题。';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const defs = [
  {
    name: 'preview_web',
    desc: '无头加载网页并预览：返回 title/url/未捕获异常/consoleErrors/overlayError；页面有异常时 ok:false 并说明',
    arg: '{"target":"相对 root 的 .html 文件或 http(s) URL","wait":2500,"width":1440,"height":900}',
    perm: 'read', risky: false, pack: 'web',
  },
  {
    name: 'capture_screenshot',
    desc: '无头截图到 workspace 内 PNG（默认 boethos/shots/web-<ts>.png）；返回绝对路径与页面/控制台摘要',
    arg: '{"target":"相对 root 的 .html 或 http(s) URL","out":"shots/page.png（相对 workspace 或绝对，必须在 workspace 内，可选）","wait":2500,"width":1440,"height":900}',
    perm: 'read', risky: false, pack: 'web',
  },
  {
    name: 'check_console',
    desc: '加载网页并专门检查 consoleErrors / 未捕获异常 / overlayError；都没有时 ok:true 并明确说明',
    arg: '{"target":"相对 root 的 .html 或 http(s) URL","wait":2500,"width":1440,"height":900}',
    perm: 'read', risky: false, pack: 'web',
  },
  {
    name: 'inspect_layout',
    desc: '用 CDP/--state 读取 viewport、document/body 滚动尺寸、每个 selector 的 getBoundingClientRect 与前 80 字文本；未给 selectors 时返回 headings/buttons/inputs 概览（各最多 20）',
    arg: '{"target":"相对 root 的 .html 或 http(s) URL","selectors":["#box",".card"],"wait":2500,"width":1440,"height":900}',
    perm: 'read', risky: false, pack: 'web',
  },
  {
    name: 'test_interaction',
    desc: '内置精简 CDP 会话按顺序执行交互步骤（click/type/key/wait/expectText/eval）；每步返回 ok/结果，任一步失败立即停止并 ok:false',
    arg: '{"target":"相对 root 的 .html 或 http(s) URL","steps":[{"action":"type","selector":"#name","text":"Boethos"},{"action":"click","selector":"#btn"},{"action":"wait","ms":50},{"action":"expectText","text":"你好，Boethos！"},{"action":"eval","script":"document.title","expect":"Sample"},{"action":"key","key":"Enter"}],"wait":2500}',
    perm: 'read', risky: false, pack: 'web',
  },
  {
    name: 'visual_review',
    desc: '视觉模型看截图：可给 target 先截图或给 workspace 内 image；返回描述 ≤3000 字符；VL 离线/超时返回明确失败',
    arg: '{"image":"shots/page.png（与 target 二选一）","target":"可选：先截图","question":"检查这个网页截图：...","wait":2500,"width":1440,"height":900}',
    perm: 'read', risky: false, pack: 'web',
  },
  {
    name: 'compare_screenshot',
    desc: '比较两张 workspace 内图片的 SHA-256 / 大小 / PNG 尺寸；不同且 VL 可用时附视觉差异描述；结构化文本 ≤3000 字符',
    arg: '{"before":"shots/before.png","after":"shots/after.png","question":"可选：视觉差异问题"}',
    perm: 'read', risky: false, pack: 'web',
  },
];

// ---------------------------------------------------------------------------
// 基础工具函数
// ---------------------------------------------------------------------------

function clipText(s, max = MAX_TEXT) {
  const str = String(s == null ? '' : s);
  if (str.length <= max) return str;
  const marker = '\n…（已截断）…\n';
  const keep = max - marker.length;
  const head = Math.ceil(keep * 0.65);
  return str.slice(0, head) + marker + str.slice(str.length - (keep - head));
}

function abortError() {
  const e = new Error('已取消');
  e.name = 'AbortError';
  return e;
}

function throwIfAborted(signal) {
  if (!signal) return;
  if (signal.aborted) {
    if (signal.reason && signal.reason.name === 'AbortError') throw signal.reason;
    throw abortError();
  }
}

function oneLine(s, max = 500) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
}

function inside(base, p) {
  const rel = path.relative(base, p);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

function containsDotDot(s) {
  return s.split(/[\\/]+/).some((seg) => seg === '..');
}

function checkRawPathText(s, label) {
  if (typeof s !== 'string' || !s.trim()) throw new Error('缺少 ' + label);
  const raw = s.trim();
  if (/[\x00-\x1f\x7f]/.test(raw)) throw new Error(label + ' 含控制字符');
  if (containsDotDot(raw)) throw new Error(label + ' 不允许包含 ..');
  const rest = /^[A-Za-z]:/.test(raw) ? raw.slice(2) : raw;
  if (rest.includes(':')) throw new Error(label + ' 含非法字符 :');
  if (/[<>"|?*]/.test(rest)) throw new Error(label + ' 含非法字符');
  return raw;
}

// 从 base 到 p 逐段检查：不经过符号链接，不进入 .secrets / .git / node_modules。
function checkBlockedAndLinks(base, p) {
  if (!inside(base, p)) throw new Error('路径超出允许范围');
  const rel = path.relative(base, p);
  if (rel === '') return;
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) throw new Error('路径超出允许范围');
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = base;
  for (const part of parts) {
    if (BLOCKED_DIR.test(part)) throw new Error('路径包含受保护目录：' + part);
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); } catch (e) {
      if (e && e.code === 'ENOENT') continue;
      throw e;
    }
    if (st.isSymbolicLink()) throw new Error('路径不允许经过符号链接');
  }
}

function ensureDirInside(base, dir) {
  if (!inside(base, dir)) throw new Error('输出目录超出 workspace');
  checkBlockedAndLinks(base, dir);
  const rel = path.relative(base, dir);
  let cur = base;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
      fs.mkdirSync(cur);
      st = fs.lstatSync(cur);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('输出目录无效：' + cur);
  }
  const real = fs.realpathSync(dir);
  if (!inside(base, real)) throw new Error('输出目录超出 workspace');
  return real;
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  const s = typeof raw === 'string' ? raw.trim() : (raw == null ? '' : String(raw).trim());
  if (!s) return {};
  if (s.startsWith('{')) {
    let obj;
    try { obj = JSON.parse(s); } catch (e) { throw new Error('参数 JSON 解析失败：' + e.message); }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('参数需要 JSON 对象');
    return obj;
  }
  if (s.startsWith('[') || s.startsWith('"')) throw new Error('参数需要 JSON 对象');
  return { __plain: s };
}

function rejectUnknown(arg, allowed) {
  for (const key of Object.keys(arg)) {
    if (key === '__plain') continue;
    if (!allowed.includes(key)) throw new Error('参数不在预设范围内：' + key);
  }
}

function intArg(value, name, min, max, def) {
  if (value === undefined || value === null || value === '') return def;
  const n = typeof value === 'string' ? Number(value) : value;
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} 需要 ${min}–${max} 的整数`);
  return n;
}

function loadOpts(arg) {
  // 调用方已各自用 rejectUnknown 校验参数白名单
  return {
    wait: intArg(arg.wait, 'wait', 0, 30000, 2500),
    width: intArg(arg.width, 'width', 320, 3840, 1440),
    height: intArg(arg.height, 'height', 240, 2160, 900),
  };
}

// ---------------------------------------------------------------------------
// 路径解析与校验
// ---------------------------------------------------------------------------

function resolveTarget(input, rootReal) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('缺少 target');
  const s = input.trim();
  if (/[\x00-\x1f\x7f]/.test(s)) throw new Error('target 含控制字符');
  if (/^https?:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch { throw new Error('无效的 http(s) URL'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只允许 http(s) URL');
    return { kind: 'url', url: u.href, pass: u.href };
  }
  // 只有 http(s) 协议或 Windows 盘符绝对路径/相对路径允许；file://、javascript:、data: 等一律拒绝
  if (!/^[A-Za-z]:[\\/]/.test(s) && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
    throw new Error('只允许 root 内 .html 文件或 http(s) URL；拒绝该协议或路径');
  }
  if (/^[A-Za-z]:/.test(s) && !/^[A-Za-z]:[\\/]/.test(s)) throw new Error('target 路径格式无效');
  const raw = checkRawPathText(s, 'target');
  if (!/\.html?$/i.test(raw)) throw new Error('target 文件必须是 .html / .htm');
  const p = path.resolve(rootReal, raw);
  if (!inside(rootReal, p)) throw new Error('target 超出项目根目录（root）');
  checkBlockedAndLinks(rootReal, p);
  let st;
  try { st = fs.statSync(p); } catch { throw new Error('target 文件不存在：' + raw); }
  if (!st.isFile()) throw new Error('target 不是普通文件');
  const real = fs.realpathSync(p);
  if (!inside(rootReal, real)) throw new Error('target 符号链接超出项目根目录');
  return { kind: 'file', url: pathToFileURL(real).href, pass: real };
}

function resolveInWorkspace(input, label, workspaceReal, { mustExist = true } = {}) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('缺少 ' + label);
  const s = input.trim();
  if (/[\x00-\x1f\x7f]/.test(s)) throw new Error(label + ' 含控制字符');
  if (!/^[A-Za-z]:[\\/]/.test(s) && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) throw new Error(label + ' 只允许 workspace 内路径');
  if (/^[A-Za-z]:/.test(s) && !/^[A-Za-z]:[\\/]/.test(s)) throw new Error(label + ' 路径格式无效');
  const raw = checkRawPathText(s, label);
  const p = path.resolve(workspaceReal, raw);
  if (!inside(workspaceReal, p)) throw new Error(label + ' 超出 workspace');
  checkBlockedAndLinks(workspaceReal, p);
  if (mustExist) {
    let st;
    try { st = fs.statSync(p); } catch { throw new Error(label + ' 文件不存在：' + raw); }
    if (!st.isFile()) throw new Error(label + ' 不是普通文件');
    const real = fs.realpathSync(p);
    if (!inside(workspaceReal, real)) throw new Error(label + ' 符号链接超出 workspace');
    return { path: p, real, size: st.size };
  }
  return { path: p };
}

function stamp() {
  const d = new Date();
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

function prepareOut(rawOut, workspaceReal, rootReal) {
  if (rawOut === undefined || rawOut === null || (typeof rawOut === 'string' && !rawOut.trim())) {
    // 默认 D:\AI\boethos\shots；若自定义 workspace 不包含它，则退回 <workspace>/shots（仍在 workspace 内）。
    let dir = DEFAULT_SHOTS;
    if (!inside(workspaceReal, dir) || !inside(workspaceReal, BOETHOS_ROOT)) dir = path.join(workspaceReal, 'shots');
    const realDir = ensureDirInside(workspaceReal, dir);
    return path.join(realDir, `web-${stamp()}.png`);
  }
  if (typeof rawOut !== 'string') throw new Error('out 需要路径字符串');
  const s = rawOut.trim();
  if (!/\.png$/i.test(s)) throw new Error('out 必须是 .png 文件路径');
  const resolved = resolveInWorkspace(s, 'out', workspaceReal, { mustExist: false });
  const realDir = ensureDirInside(workspaceReal, path.dirname(resolved.path));
  const finalPath = path.join(realDir, path.basename(resolved.path));
  checkBlockedAndLinks(workspaceReal, finalPath);
  let st = null;
  try { st = fs.lstatSync(finalPath); } catch { /* 不存在则新建 */ }
  if (st) {
    if (st.isSymbolicLink()) throw new Error('out 不允许是符号链接');
    if (st.isDirectory()) throw new Error('out 不能是目录');
    if (!st.isFile()) throw new Error('out 不是普通文件');
  }
  return finalPath;
}

// ---------------------------------------------------------------------------
// web-verify.js 调用（preview / screenshot / console / layout）
// ---------------------------------------------------------------------------

function edgePath() {
  return process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
}

function webVerifyPath() {
  return process.env.BOETHOS_WEB_VERIFY || 'D:\\AI\\tools\\web-verify.js';
}

function parseVerifyJson(stdout) {
  const s = String(stdout || '').trim();
  if (!s) return null;
  try {
    const obj = JSON.parse(s);
    if (obj && typeof obj === 'object') return obj;
  } catch { /* 尝试截取 JSON */ }
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try {
      const obj = JSON.parse(s.slice(a, b + 1));
      if (obj && typeof obj === 'object') return obj;
    } catch { /* ignore */ }
  }
  return null;
}

function runWebVerify(targetPass, opts, signal) {
  return new Promise((resolve, reject) => {
    const verify = webVerifyPath();
    const edge = edgePath();
    if (!fs.existsSync(verify)) return reject(new Error('web-verify.js 不存在：' + verify));
    if (!fs.existsSync(edge)) return reject(new Error('未找到 Edge 浏览器：' + edge));
    const args = [verify, targetPass, '--wait', String(opts.wait), '--width', String(opts.width), '--height', String(opts.height), '--json'];
    if (opts.out) args.push('--out', opts.out);
    if (opts.state) args.push('--state', opts.state);
    const env = { ...process.env, EDGE_PATH: edge };
    delete env.NODE_TEST_CONTEXT;
    let done = false;
    const finish = (fn, value) => { if (done) return; done = true; fn(value); };
    try {
      execFile(process.execPath, args, {
        shell: false,
        windowsHide: true,
        timeout: Math.max(30000, opts.wait + 30000),
        maxBuffer: 8 * 1024 * 1024,
        env,
        signal,
      }, (err, stdout, stderr) => {
        if (signal && signal.aborted) return finish(reject, abortError());
        const parsed = parseVerifyJson(stdout);
        if (parsed) {
          return finish(resolve, { raw: parsed, stderr: String(stderr || ''), exitError: err ? (err.killed ? 'timeout' : (err.code ?? err.message)) : null });
        }
        if (err) {
          if (err.name === 'AbortError') return finish(reject, abortError());
          const msg = String(stderr || '').trim() || String(err.message || '无输出');
          return finish(reject, new Error('web-verify 执行失败：' + msg.slice(0, 400)));
        }
        return finish(reject, new Error('web-verify 输出无法解析：' + String(stdout || '').slice(0, 400)));
      });
    } catch (e) {
      finish(reject, e);
    }
  });
}

function normalizeVerify(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    ok: r.ok === true,
    title: r.title == null ? null : String(r.title),
    url: r.url == null ? null : String(r.url),
    exceptions: Array.isArray(r.exceptions) ? r.exceptions.map((x) => String(x).slice(0, 600)) : [],
    consoleErrors: Array.isArray(r.consoleErrors) ? r.consoleErrors.map((x) => String(x).slice(0, 600)) : [],
    overlayError: r.overlayError == null ? null : String(r.overlayError).slice(0, 600),
    state: r.state,
    screenshot: r.screenshot == null ? null : String(r.screenshot),
  };
}

function pageLoadFailed(v) {
  return v.title == null && v.state === undefined && !v.screenshot && v.exceptions.some((e) => /^verify 失败/.test(e));
}

async function verifyPage(target, opts, extra, signal) {
  throwIfAborted(signal);
  const { raw } = await runWebVerify(target.pass, { ...opts, ...extra }, signal);
  const v = normalizeVerify(raw);
  if (pageLoadFailed(v)) throw new Error('浏览器不可用或页面加载失败：' + (v.exceptions[0] || 'web-verify 未返回页面信息'));
  return v;
}

function pageHealthy(v) {
  return v.exceptions.length === 0 && v.consoleErrors.length === 0 && !v.overlayError;
}

function appendVerifyErrors(lines, v) {
  if (v.exceptions.length) {
    lines.push(`未捕获异常 exceptions（${v.exceptions.length}）：`);
    for (const e of v.exceptions.slice(0, 12)) lines.push('  - ' + oneLine(e, 600));
    if (v.exceptions.length > 12) lines.push(`  …其余 ${v.exceptions.length - 12} 条已省略`);
  } else {
    lines.push('未捕获异常 exceptions：无');
  }
  if (v.consoleErrors.length) {
    lines.push(`consoleErrors（${v.consoleErrors.length}）：`);
    for (const e of v.consoleErrors.slice(0, 12)) lines.push('  - ' + oneLine(e, 600));
    if (v.consoleErrors.length > 12) lines.push(`  …其余 ${v.consoleErrors.length - 12} 条已省略`);
  } else {
    lines.push('consoleErrors：无');
  }
  lines.push('overlayError：' + (v.overlayError ? oneLine(v.overlayError, 600) : '无'));
}

function previewWeb(arg, rootReal, workspaceReal, signal) {
  rejectUnknown(arg, ['target', 'wait', 'width', 'height']);
  const target = resolveTarget(arg.target !== undefined ? arg.target : arg.__plain, rootReal);
  const opts = loadOpts(arg);
  return verifyPage(target, opts, {}, signal).then((v) => {
    const ok = pageHealthy(v);
    const lines = [];
    if (!ok) {
      const problems = [];
      if (v.exceptions.length) problems.push(`exceptions=${v.exceptions.length}`);
      if (v.consoleErrors.length) problems.push(`consoleErrors=${v.consoleErrors.length}`);
      if (v.overlayError) problems.push('overlayError=有');
      lines.push('preview_web：页面存在异常（' + problems.join('，') + '）');
    } else {
      lines.push('preview_web：页面加载正常，未发现异常');
    }
    lines.push('title: ' + (v.title == null || v.title === '' ? '(空)' : v.title));
    lines.push('url: ' + (v.url || '(未知)'));
    appendVerifyErrors(lines, v);
    if (!ok) lines.push('结论：页面有异常，ok=false；请先修复上述问题再验收。');
    return {
      ok,
      text: clipText(lines.join('\n'), MAX_TEXT),
      title: v.title,
      url: v.url,
      exceptions: v.exceptions,
      consoleErrors: v.consoleErrors,
      overlayError: v.overlayError,
    };
  });
}

async function captureTo(target, opts, out, signal) {
  throwIfAborted(signal);
  let v;
  try {
    v = await verifyPage(target, opts, { out }, signal);
  } catch (e) {
    throw e;
  }
  let st = null;
  try { st = fs.statSync(out); } catch { /* handled below */ }
  if (!st || !st.isFile() || st.size <= 0) {
    const detail = v.exceptions.length ? '；' + oneLine(v.exceptions[0], 200) : '';
    throw new Error('截图失败：未生成有效截图文件' + detail);
  }
  return { v, bytes: st.size };
}

async function captureScreenshot(arg, rootReal, workspaceReal, signal) {
  rejectUnknown(arg, ['target', 'out', 'wait', 'width', 'height']);
  const target = resolveTarget(arg.target !== undefined ? arg.target : arg.__plain, rootReal);
  const opts = loadOpts(arg);
  const out = prepareOut(arg.out, workspaceReal, rootReal);
  const { v, bytes } = await captureTo(target, opts, out, signal);
  const ok = pageHealthy(v);
  const lines = [];
  lines.push(ok ? 'capture_screenshot：截图成功，页面正常' : 'capture_screenshot：截图已保存，但页面存在异常');
  lines.push('screenshot: ' + out);
  lines.push(`大小: ${bytes} 字节`);
  lines.push('title: ' + (v.title == null || v.title === '' ? '(空)' : v.title));
  lines.push('url: ' + (v.url || '(未知)'));
  appendVerifyErrors(lines, v);
  return {
    ok,
    text: clipText(lines.join('\n'), MAX_TEXT),
    screenshot: out,
    path: out,
    bytes,
    title: v.title,
    url: v.url,
    exceptions: v.exceptions,
    consoleErrors: v.consoleErrors,
    overlayError: v.overlayError,
  };
}

async function checkConsole(arg, rootReal, signal) {
  rejectUnknown(arg, ['target', 'wait', 'width', 'height']);
  const target = resolveTarget(arg.target !== undefined ? arg.target : arg.__plain, rootReal);
  const opts = loadOpts(arg);
  const v = await verifyPage(target, opts, {}, signal);
  const ok = pageHealthy(v);
  const lines = [];
  if (ok) {
    lines.push('check_console：OK，未发现 consoleErrors、未捕获异常或遮罩错误。');
  } else {
    const problems = [];
    if (v.consoleErrors.length) problems.push(`consoleErrors=${v.consoleErrors.length}`);
    if (v.exceptions.length) problems.push(`exceptions=${v.exceptions.length}`);
    if (v.overlayError) problems.push('overlayError=有');
    lines.push('check_console：发现问题（' + problems.join('，') + '）');
  }
  lines.push('title: ' + (v.title == null || v.title === '' ? '(空)' : v.title));
  lines.push('url: ' + (v.url || '(未知)'));
  appendVerifyErrors(lines, v);
  return {
    ok,
    text: clipText(lines.join('\n'), MAX_TEXT),
    title: v.title,
    url: v.url,
    exceptions: v.exceptions,
    consoleErrors: v.consoleErrors,
    overlayError: v.overlayError,
  };
}

function buildLayoutScript(selectors) {
  return `(function () {
    var selectors = ${JSON.stringify(selectors)};
    var norm = function (v) { return String(v == null ? '' : v).replace(/\\s+/g, ' ').trim(); };
    var r2 = function (n) { return Math.round(Number(n) * 100) / 100; };
    var root = document.documentElement;
    var body = document.body;
    var out = {
      viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 },
      document: root ? { scrollWidth: root.scrollWidth, scrollHeight: root.scrollHeight, clientWidth: root.clientWidth, clientHeight: root.clientHeight } : null,
      body: body ? { scrollWidth: body.scrollWidth, scrollHeight: body.scrollHeight, clientWidth: body.clientWidth, clientHeight: body.clientHeight } : null
    };
    if (selectors.length) {
      out.selectors = selectors.map(function (sel) {
        var el = null;
        try { el = document.querySelector(sel); } catch (e) { return { selector: sel, exists: false, error: '无效选择器：' + e.message }; }
        if (!el) return { selector: sel, exists: false };
        var rect = el.getBoundingClientRect();
        var style = window.getComputedStyle(el);
        var tag = el.tagName;
        var text = (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') ? norm(el.value) : norm(el.innerText !== undefined ? el.innerText : el.textContent);
        return {
          selector: sel, exists: true, tag: tag.toLowerCase(), id: el.id || '',
          text: text.slice(0, 80),
          x: r2(rect.x), y: r2(rect.y), w: r2(rect.width), h: r2(rect.height),
          display: style.display, visibility: style.visibility
        };
      });
    } else {
      var pick = function (query) {
        var nodes = [];
        try { nodes = document.querySelectorAll(query); } catch (e) { nodes = []; }
        var items = [];
        for (var i = 0; i < nodes.length && items.length < 20; i++) {
          var el = nodes[i];
          var tag = el.tagName;
          var raw = (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')
            ? (el.placeholder || el.value || el.type || '')
            : (el.innerText !== undefined ? el.innerText : el.textContent);
          items.push({
            tag: tag.toLowerCase(), id: el.id || '',
            cls: typeof el.className === 'string' ? el.className.slice(0, 60) : '',
            text: norm(raw).slice(0, 80)
          });
        }
        return { count: nodes.length, items: items };
      };
      out.overview = {
        headings: pick('h1,h2,h3,h4,h5,h6'),
        buttons: pick('button, [role="button"], input[type="button"], input[type="submit"], input[type="reset"]'),
        inputs: pick('input, textarea, select')
      };
    }
    return out;
  })()`;
}

function fmtOverviewItem(item) {
  const sel = item.tag + (item.id ? '#' + item.id : '') + (item.cls ? '.' + item.cls.trim().split(/\s+/).join('.') : '');
  return '[' + sel + '] "' + (item.text || '') + '"';
}

async function inspectLayout(arg, rootReal, signal) {
  rejectUnknown(arg, ['target', 'selectors', 'wait', 'width', 'height']);
  const target = resolveTarget(arg.target !== undefined ? arg.target : arg.__plain, rootReal);
  const opts = loadOpts(arg);
  let selectors = [];
  if (arg.selectors !== undefined) {
    if (!Array.isArray(arg.selectors)) throw new Error('selectors 需要字符串数组');
    if (arg.selectors.length > 20) throw new Error('selectors 最多 20 个');
    for (const s of arg.selectors) {
      if (typeof s !== 'string' || !s.trim() || s.length > 200 || /[\x00-\x1f\x7f]/.test(s)) throw new Error('selector 需要 1–200 字符的非空字符串');
    }
    selectors = arg.selectors.map((s) => s.trim());
  }
  const stateExpr = buildLayoutScript(selectors);
  const v = await verifyPage(target, opts, { state: stateExpr }, signal);
  const L = v.state;
  if (!L || typeof L !== 'object') {
    const why = v.exceptions.length ? oneLine(v.exceptions[0], 300) : '页面未返回布局数据';
    throw new Error('inspect_layout 未取到布局数据：' + why);
  }
  if (L.__error) throw new Error('布局脚本在页面内执行失败：' + oneLine(L.__error, 300));
  const pageOk = pageHealthy(v);
  let layoutOk = true;
  const lines = [];
  lines.push('inspect_layout：' + (pageOk ? '布局数据已获取' : '布局数据已获取，但页面存在异常'));
  lines.push('title: ' + (v.title == null || v.title === '' ? '(空)' : v.title) + ' | url: ' + (v.url || '(未知)'));
  if (L.viewport) lines.push(`viewport: ${L.viewport.width}x${L.viewport.height}` + (L.viewport.dpr && L.viewport.dpr !== 1 ? ` @${L.viewport.dpr}x` : ''));
  if (L.document) lines.push(`document: scrollWidth=${L.document.scrollWidth} scrollHeight=${L.document.scrollHeight} clientWidth=${L.document.clientWidth} clientHeight=${L.document.clientHeight}`);
  if (L.body) lines.push(`body: scrollWidth=${L.body.scrollWidth} scrollHeight=${L.body.scrollHeight} clientWidth=${L.body.clientWidth} clientHeight=${L.body.clientHeight}`);
  if (Array.isArray(L.selectors)) {
    lines.push('selectors:');
    for (const s of L.selectors) {
      if (!s.exists) {
        lines.push(`  - ${s.selector}: 不存在` + (s.error ? `（${oneLine(s.error, 120)}）` : ''));
      } else {
        lines.push(`  - ${s.selector}: 存在 tag=${s.tag}${s.id ? '#' + s.id : ''} rect=(x=${s.x}, y=${s.y}) 尺寸=${s.w}x${s.h} text="${s.text}" display=${s.display} visibility=${s.visibility}`);
      }
    }
  } else if (L.overview) {
    lines.push('overview（未给 selectors，最多展示 20 项/类）:');
    for (const [key, title] of [['headings', 'headings'], ['buttons', 'buttons'], ['inputs', 'inputs']]) {
      const o = L.overview[key] || { count: 0, items: [] };
      const list = o.items && o.items.length ? o.items.map(fmtOverviewItem).join('; ') : '无';
      lines.push(`  ${title}（总数 ${o.count}，展示 ${o.items ? o.items.length : 0}）: ${list}`);
    }
  }
  if (!pageOk) {
    lines.push('页面异常：');
    appendVerifyErrors(lines, v);
  }
  if (v.exceptions.length || v.consoleErrors.length || v.overlayError) layoutOk = layoutOk && pageOk;
  return {
    ok: layoutOk && pageOk,
    text: clipText(lines.join('\n'), MAX_TEXT),
    title: v.title,
    url: v.url,
    layout: L,
    exceptions: v.exceptions,
    consoleErrors: v.consoleErrors,
    overlayError: v.overlayError,
  };
}

// ---------------------------------------------------------------------------
// test_interaction：内置精简 CDP 会话（不修改、不依赖 web-verify.js 的交互能力）
// ---------------------------------------------------------------------------

function httpGetJson(url, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => { if (settled) return; settled = true; fn(value); };
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        d += c;
        if (d.length > 2 * 1024 * 1024) req.destroy(new Error('response too large'));
      });
      res.on('end', () => { try { done(resolve, JSON.parse(d)); } catch (e) { done(reject, e); } });
      res.on('error', (e) => done(reject, e));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => done(reject, e));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function jsLit(value) {
  return JSON.stringify(String(value ?? '')).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function safeValue(v, max = 300) {
  if (v === undefined) return null;
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.length > max ? v.slice(0, max) + '…' : v;
  try {
    const s = JSON.stringify(v);
    if (s === undefined) return String(v).slice(0, max);
    return s.length > max ? s.slice(0, max) + '…' : JSON.parse(s);
  } catch (e) {
    return String(v).slice(0, max);
  }
}

function shortValue(v, max = 200) {
  let s;
  try { s = v === undefined ? 'undefined' : JSON.stringify(v); } catch { s = String(v); }
  if (s === undefined) s = String(v);
  return s.length > max ? s.slice(0, max) + '…' : s;
}

async function openCdpSession({ signal, width, height, targetPass, wait }) {
  const edge = edgePath();
  if (!fs.existsSync(edge)) throw new Error('未找到 Edge 浏览器：' + edge);
  const port = await freePort();
  const profile = path.join(os.tmpdir(), 'boethos-web-cdp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
  const proc = spawn(edge, [
    '--headless=new', '--no-sandbox', '--disable-crash-reporter',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
    '--remote-debugging-port=' + port, '--user-data-dir=' + profile,
    '--window-size=' + width + ',' + height, '--hide-scrollbars', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let spawnError = null;
  let exited = null;
  proc.once('error', (e) => { spawnError = e; });
  proc.once('exit', (code, sig) => { exited = { code, sig }; });

  let ws = null;
  const exceptions = [];
  const consoleErrors = [];
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try { if (ws) ws.close(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
    await sleep(250);
    for (let i = 0; i < 6; i++) {
      try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(150); }
    }
  };

  try {
    let targets = null;
    for (let i = 0; i < 60; i++) {
      if (spawnError) throw new Error('Edge 启动失败：' + spawnError.message);
      if (exited) throw new Error('Edge 提前退出（浏览器启动失败，exit=' + exited.code + '）');
      throwIfAborted(signal);
      await sleep(200);
      try {
        targets = await httpGetJson('http://127.0.0.1:' + port + '/json/list', 1000);
        if (Array.isArray(targets) && targets.length) break;
      } catch { /* 还没就绪 */ }
    }
    if (!Array.isArray(targets) || !targets.length) throw new Error('Edge 无头 CDP 未就绪（浏览器启动失败）');
    const page = targets.find((t) => t.type === 'page') || targets[0];
    if (!page || !page.webSocketDebuggerUrl) throw new Error('未找到可调试的页面目标');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    let idc = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id && pending.has(m.id)) {
        const fn = pending.get(m.id);
        pending.delete(m.id);
        fn(m);
        return;
      }
      if (m.method === 'Runtime.exceptionThrown') {
        const d = (m.params && m.params.exceptionDetails) || {};
        const desc = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'exception';
        exceptions.push(String(desc).slice(0, 600));
      }
      if (m.method === 'Log.entryAdded' && m.params && m.params.entry && m.params.entry.level === 'error') {
        consoleErrors.push(String(m.params.entry.text || '').slice(0, 600));
      }
      if (m.method === 'Runtime.consoleAPICalled' && m.params && m.params.type === 'error') {
        const msg = (m.params.args || []).map((a) => (a.value !== undefined ? a.value : (a.description || ''))).join(' ');
        consoleErrors.push(String(msg).slice(0, 600));
      }
    };
    const send = (method, params = {}, timeoutMs = 15000) => new Promise((resolve, reject) => {
      if (!ws) return reject(new Error('CDP 连接已关闭'));
      const id = ++idc;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('CDP 调用超时：' + method));
      }, timeoutMs);
      pending.set(id, (m) => {
        clearTimeout(timer);
        if (m.error) reject(new Error('CDP 错误（' + method + '）：' + (m.error.message || JSON.stringify(m.error))));
        else resolve(m.result);
      });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(e);
      }
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时（浏览器启动失败）')), 8000);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('CDP WebSocket 连接失败（浏览器启动失败）')); };
    });
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Page.enable');

    const evaluate = async (expression, { awaitPromise = true, timeoutMs = 15000 } = {}) => {
      const r = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise,
        userGesture: true,
      }, timeoutMs);
      if (r && r.exceptionDetails) {
        const d = r.exceptionDetails;
        const msg = (d.exception && (d.exception.description || d.exception.value)) || d.text || '页面脚本异常';
        throw new Error(String(msg).slice(0, 600));
      }
      return r && r.result ? r.result.value : undefined;
    };

    throwIfAborted(signal);
    const nav = await send('Page.navigate', { url: targetPass }, 15000);
    if (nav && nav.errorText) throw new Error('页面导航失败：' + nav.errorText);
    const deadline = Date.now() + 12000;
    let ready = false;
    while (Date.now() < deadline) {
      throwIfAborted(signal);
      try {
        const rs = await evaluate('document.readyState', { awaitPromise: false, timeoutMs: 3000 });
        if (rs === 'complete') { ready = true; break; }
      } catch { /* 页面切换中 */ }
      await sleep(100);
    }
    if (!ready) throw new Error('页面加载超时（document.readyState 未到 complete）');
    await sleep(wait);
    throwIfAborted(signal);

    return {
      evaluate,
      send,
      exceptions,
      consoleErrors,
      cleanup,
      sleep,
      title: async () => {
        try { return await evaluate('document.title', { awaitPromise: false, timeoutMs: 3000 }); } catch { return null; }
      },
    };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

function keyDescriptor(key) {
  if (typeof key !== 'string' || !key) throw new Error('key 不能为空');
  if (key.length > 20) throw new Error('key 过长');
  const special = {
    Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
    Tab: { key: 'Tab', code: 'Tab', vk: 9 },
    Escape: { key: 'Escape', code: 'Escape', vk: 27 },
    Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
    Delete: { key: 'Delete', code: 'Delete', vk: 46 },
    Insert: { key: 'Insert', code: 'Insert', vk: 45 },
    Home: { key: 'Home', code: 'Home', vk: 36 },
    End: { key: 'End', code: 'End', vk: 35 },
    PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
    PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
    ' ': { key: ' ', code: 'Space', vk: 32, text: ' ' },
    Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  };
  if (special[key]) return special[key];
  if (key.length === 1) {
    const upper = key.toUpperCase();
    if (/[A-Z]/.test(upper) && upper.charCodeAt(0) <= 90) {
      return { key, code: 'Key' + upper, vk: upper.charCodeAt(0), text: key };
    }
    if (/[0-9]/.test(key)) return { key, code: 'Digit' + key, vk: key.charCodeAt(0), text: key };
    return { key, code: '', vk: key.charCodeAt(0), text: key };
  }
  const fn = /^F([1-9]|1[0-2])$/.exec(key);
  if (fn) return { key, code: key, vk: 111 + Number(fn[1]) };
  throw new Error('不支持的 key：' + key + '（可用单个字符或 Enter/Tab/Escape/Backspace/Delete/方向键/PageUp/PageDown/Home/End/F1–F12）');
}

function validateSteps(steps) {
  if (!Array.isArray(steps) || steps.length < 1) throw new Error('steps 需要 1–20 个步骤对象');
  if (steps.length > 20) throw new Error('steps 最多 20 个步骤');
  const actions = new Set(['click', 'type', 'key', 'wait', 'expectText', 'eval']);
  return steps.map((st, i) => {
    if (!st || typeof st !== 'object' || Array.isArray(st)) throw new Error(`第 ${i + 1} 步需要对象`);
    const label = `第 ${i + 1} 步`;
    if (!actions.has(st.action)) throw new Error(`${label} action 不支持：` + String(st.action));
    const reqStr = (v, field, max) => {
      if (typeof v !== 'string' || !v.length) throw new Error(`${label} 缺少 ${field}`);
      if (v.length > max) throw new Error(`${label} ${field} 超过 ${max} 字符`);
      return v;
    };
    const out = { action: st.action };
    if (st.action === 'click') {
      out.selector = reqStr(st.selector, 'selector', 300);
    } else if (st.action === 'type') {
      out.selector = reqStr(st.selector, 'selector', 300);
      if (typeof st.text !== 'string') throw new Error(`${label} type 需要字符串 text`);
      if (st.text.length > 2000) throw new Error(`${label} text 超过 2000 字符`);
      out.text = st.text;
    } else if (st.action === 'key') {
      out.key = reqStr(st.key, 'key', 20);
      keyDescriptor(out.key);
    } else if (st.action === 'wait') {
      const ms = st.ms === undefined ? 0 : Number(st.ms);
      if (!Number.isInteger(ms) || ms < 0 || ms > 30000) throw new Error(`${label} ms 需要 0–30000 的整数`);
      out.ms = ms;
    } else if (st.action === 'expectText') {
      out.text = reqStr(st.text !== undefined ? st.text : st.expect, 'text', 1000);
      if (st.selector !== undefined) out.selector = reqStr(st.selector, 'selector', 300);
    } else if (st.action === 'eval') {
      out.script = reqStr(st.script, 'script', 8000);
      if (st.expect !== undefined) {
        if (typeof st.expect === 'string' && st.expect.length > 1000) throw new Error(`${label} expect 超过 1000 字符`);
        if (st.expect !== null && typeof st.expect === 'object') {
          let j;
          try { j = JSON.stringify(st.expect); } catch { throw new Error(`${label} expect 无法序列化`); }
          if (j.length > 2000) throw new Error(`${label} expect 过大`);
        }
        out.expect = st.expect;
      }
    }
    return out;
  });
}

function selectorLookupPrefix(selector) {
  return `var sel = ${jsLit(selector)}; var el = null; try { el = document.querySelector(sel); } catch (e) { return { __error: '无效选择器：' + e.message }; }`;
}

async function runStep(session, step) {
  if (step.action === 'click') {
    const expr = `(() => { ${selectorLookupPrefix(step.selector)} if (!el) return { __missing: true }; if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center' }); if (typeof el.focus === 'function') el.focus(); el.click(); return { tag: el.tagName.toLowerCase(), text: String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80) }; })()`;
    const res = await session.evaluate(expr);
    if (res && res.__error) throw new Error(res.__error);
    if (!res || res.__missing) throw new Error('未找到元素：' + step.selector);
    await session.sleep(60);
    return { ok: true, result: { selector: step.selector, tag: res.tag, text: res.text }, summary: `点击 ${step.selector} 成功（${res.tag}${res.text ? '：' + res.text : ''}）` };
  }
  if (step.action === 'type') {
    const expr = `(() => { ${selectorLookupPrefix(step.selector)} if (!el) return { __missing: true }; var value = ${jsLit(step.text)}; if (typeof el.focus === 'function') el.focus(); if (el.isContentEditable) { el.textContent = value; el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value })); el.dispatchEvent(new Event('change', { bubbles: true })); } else if ('value' in el) { var tag = el.tagName; var proto = tag === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : (tag === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype); var desc = Object.getOwnPropertyDescriptor(proto, 'value'); if (desc && desc.set) desc.set.call(el, value); else el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); } else { return { __error: '元素不支持输入：' + el.tagName.toLowerCase() }; } return { tag: el.tagName.toLowerCase(), value: String(el.value !== undefined ? el.value : el.textContent).slice(0, 120) }; })()`;
    const res = await session.evaluate(expr);
    if (res && res.__error) throw new Error(res.__error);
    if (!res || res.__missing) throw new Error('未找到元素：' + step.selector);
    await session.sleep(30);
    return { ok: true, result: { selector: step.selector, chars: step.text.length, value: res.value }, summary: `向 ${step.selector} 输入 ${step.text.length} 字符（当前值："${res.value}"）` };
  }
  if (step.action === 'key') {
    const d = keyDescriptor(step.key);
    const base = { key: d.key, code: d.code, windowsVirtualKeyCode: d.vk, nativeVirtualKeyCode: d.vk };
    await session.send('Input.dispatchKeyEvent', Object.assign({ type: d.text !== undefined ? 'keyDown' : 'rawKeyDown' }, base, d.text !== undefined ? { text: d.text, unmodifiedText: d.text } : {}));
    await session.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base));
    await session.sleep(40);
    return { ok: true, result: { key: d.key, code: d.code }, summary: `按键 ${d.key}` };
  }
  if (step.action === 'wait') {
    if (step.ms > 0) await session.sleep(step.ms);
    return { ok: true, result: { waitedMs: step.ms }, summary: `等待 ${step.ms}ms` };
  }
  if (step.action === 'expectText') {
    const selLit = step.selector === undefined ? 'null' : jsLit(step.selector);
    const expr = `(() => { var want = ${jsLit(step.text)}; var sel = ${selLit}; var target = null; if (sel !== null) { try { target = document.querySelector(sel); } catch (e) { return { __error: '无效选择器：' + e.message }; } if (!target) return { __missing: true }; } var src = target || document.body; var raw = String(src ? (src.innerText !== undefined ? src.innerText : (src.textContent || '')) : ''); var text = raw.replace(/\\s+/g, ' ').trim(); return { found: text.indexOf(want) !== -1, excerpt: text.slice(0, 200), length: text.length }; })()`;
    const res = await session.evaluate(expr);
    if (res && res.__error) throw new Error(res.__error);
    if (!res || res.__missing) throw new Error('未找到元素：' + step.selector);
    if (!res.found) throw new Error(`期望文本未出现：「${step.text.slice(0, 80)}」；实际摘录：${res.excerpt || '(空)'}`);
    return { ok: true, result: { text: step.text.slice(0, 120), in: step.selector || 'body' }, summary: `文本命中「${step.text.slice(0, 80)}」` };
  }
  if (step.action === 'eval') {
    let value;
    try {
      value = await session.evaluate(step.script, { awaitPromise: true, timeoutMs: 20000 });
    } catch (e) {
      const msg = String((e && e.message) || e);
      throw new Error(msg);
    }
    if (step.expect !== undefined) {
      const exp = step.expect;
      let matched;
      if (typeof exp === 'boolean') matched = Boolean(value) === exp;
      else if (typeof exp === 'string') matched = String(value == null ? '' : value).includes(exp);
      else matched = JSON.stringify(value) === JSON.stringify(exp);
      if (!matched) throw new Error('eval 返回值不符合 expect；实际=' + shortValue(value, 200));
    }
    return { ok: true, result: { value: safeValue(value) }, summary: 'eval 返回 ' + shortValue(value, 120) + (step.expect !== undefined ? '（符合 expect）' : '') };
  }
  throw new Error('不支持的步骤动作：' + String(step.action));
}

function stepSummary(r) {
  if (r.ok) return r.summary || '成功';
  return '失败：' + (r.error || '未知错误');
}

async function testInteraction(arg, rootReal, signal) {
  rejectUnknown(arg, ['target', 'steps', 'wait', 'width', 'height']);
  const target = resolveTarget(arg.target !== undefined ? arg.target : arg.__plain, rootReal);
  const opts = loadOpts(arg);
  const steps = validateSteps(arg.steps);
  throwIfAborted(signal);
  const session = await openCdpSession({ signal, width: opts.width, height: opts.height, targetPass: target.pass, wait: opts.wait });
  let results = [];
  let stepsOk = true;
  let stoppedAt = null;
  let finalText = '';
  let title = null;
  try {
    for (let i = 0; i < steps.length; i++) {
      throwIfAborted(signal);
      const step = steps[i];
      try {
        const outcome = await runStep(session, step);
        results.push({ index: i, action: step.action, ok: true, result: outcome.result, summary: outcome.summary });
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        results.push({ index: i, action: step.action, ok: false, error: String((e && e.message) || e).slice(0, 400) });
        stepsOk = false;
        stoppedAt = i;
        break;
      }
    }
    title = await session.title();
    try {
      finalText = await session.evaluate(`(() => { var b = document.body; return b ? String(b.innerText !== undefined ? b.innerText : (b.textContent || '')).replace(/\\s+/g, ' ').trim() : ''; })()`, { awaitPromise: false, timeoutMs: 5000 });
    } catch { finalText = ''; }
    finalText = String(finalText == null ? '' : finalText);
    const exceptions = [...session.exceptions];
    const consoleErrors = [...session.consoleErrors];
    const pageOk = exceptions.length === 0 && consoleErrors.length === 0;
    const ok = stepsOk && pageOk;
    const excerptFull = finalText.length > 600 ? finalText.slice(0, 600) + '…' : finalText;
    const lines = [];
    if (ok) lines.push('test_interaction：通过');
    else if (!stepsOk) lines.push('test_interaction：失败（步骤未通过）');
    else lines.push('test_interaction：步骤全部通过，但页面存在异常');
    lines.push('title: ' + (title == null || title === '' ? '(空)' : title) + ' | url: ' + target.url);
    lines.push(`步骤：${results.filter((r) => r.ok).length}/${steps.length} 通过` + (stoppedAt !== null ? `，第 ${stoppedAt + 1} 步失败后停止` : ''));
    for (const r of results) lines.push(`  ${r.index + 1}. [${r.action}] ${stepSummary(r)}`);
    if (!pageOk) {
      lines.push(`页面异常：exceptions=${exceptions.length}，consoleErrors=${consoleErrors.length}`);
      for (const e of exceptions.slice(0, 8)) lines.push('  [exception] ' + oneLine(e, 400));
      for (const e of consoleErrors.slice(0, 8)) lines.push('  [console] ' + oneLine(e, 400));
    } else {
      lines.push('页面异常：无（exceptions=0，consoleErrors=0）');
    }
    lines.push('最终页面文本摘录：');
    lines.push(excerptFull || '(空)');
    return {
      ok,
      text: clipText(lines.join('\n'), MAX_TEXT),
      steps: results,
      finalText: excerptFull,
      finalTextLength: finalText.length,
      stoppedAt,
      stepsOk,
      pageOk,
      title,
      url: target.url,
      exceptions,
      consoleErrors,
    };
  } finally {
    await session.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 图片 / 视觉模型
// ---------------------------------------------------------------------------

function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  return null;
}

function pngDims(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  if (buf.subarray(12, 16).toString('latin1') !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width > 0 && height > 0 && width < 100000 && height < 100000) return { width, height };
  return null;
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function loadImage(input, label, workspaceReal) {
  const info = resolveInWorkspace(input, label, workspaceReal, { mustExist: true });
  if (info.size <= 0) throw new Error(label + ' 图片是空文件');
  if (info.size > MAX_IMAGE_BYTES) throw new Error(label + ' 图片超过 20 MiB 上限');
  const buf = fs.readFileSync(info.real);
  return {
    path: info.path,
    real: info.real,
    bytes: info.size,
    buf,
    sha256: sha256(buf),
    mime: detectImageMime(buf),
    dims: pngDims(buf),
  };
}

function vlTimeoutMs() {
  const n = Number(process.env.BOETHOS_VL_TIMEOUT_MS);
  if (Number.isInteger(n) && n >= 100 && n <= 120000) return n;
  return 30000;
}

function vlUrl() {
  return process.env.BOETHOS_VL_URL || VL_URL;
}

async function vlChat({ images, question, signal }) {
  const timeoutMs = vlTimeoutMs();
  const content = [{ type: 'text', text: question }];
  for (const img of images) {
    content.push({ type: 'image_url', image_url: { url: 'data:' + (img.mime || 'image/png') + ';base64,' + img.b64 } });
  }
  const body = {
    model: process.env.BOETHOS_VL_MODEL || 'local',
    temperature: 0,
    max_tokens: 400,
    chat_template_kwargs: { enable_thinking: false },
    messages: [{ role: 'user', content }],
  };
  const timer = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([timer, signal]) : timer;
  let res;
  try {
    res = await fetch(vlUrl(), {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: combined,
    });
  } catch (e) {
    if (signal && signal.aborted) throw abortError();
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return { ok: false, error: `超时（${timeoutMs}ms 未响应）` };
    const code = e && e.cause && e.cause.code ? e.cause.code : (e && e.code) || '';
    return { ok: false, error: '无法连接' + (code ? '（' + code + '）' : '：' + String((e && e.message) || e).slice(0, 120)) };
  }
  let raw = '';
  try { raw = await res.text(); } catch (e) {
    if (signal && signal.aborted) throw abortError();
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return { ok: false, error: `读取响应超时（${timeoutMs}ms）` };
    return { ok: false, error: '读取响应失败：' + String((e && e.message) || e).slice(0, 120) };
  }
  if (!res.ok) return { ok: false, error: 'HTTP ' + res.status + (raw ? '：' + oneLine(raw, 160) : '') };
  let data;
  try { data = JSON.parse(raw); } catch { return { ok: false, error: '响应不是 JSON' }; }
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
  let text = choice && choice.message ? choice.message.content : '';
  if (Array.isArray(text)) text = text.map((p) => (typeof p === 'string' ? p : (p && (p.text || p.content)) || '')).join('');
  text = String(text == null ? '' : text).trim();
  if (!text) return { ok: false, error: '模型返回为空（可能思考 token 用尽或服务未加载模型）' };
  return { ok: true, text };
}

async function visualReview(arg, rootReal, workspaceReal, signal) {
  rejectUnknown(arg, ['image', 'target', 'question', 'wait', 'width', 'height']);
  let question = DEFAULT_QUESTION;
  if (arg.question !== undefined) {
    if (typeof arg.question !== 'string') throw new Error('question 需要字符串');
    if (arg.question.length > 2000) throw new Error('question 超过 2000 字符');
    if (arg.question.trim()) question = arg.question.trim();
  }
  let imageAbs;
  let screenshot = null;
  let shotInfo = null;
  if (arg.target !== undefined) {
    const target = resolveTarget(arg.target, rootReal);
    const opts = loadOpts({ target: arg.target, wait: arg.wait, width: arg.width, height: arg.height });
    const out = prepareOut(undefined, workspaceReal, rootReal);
    const { v, bytes } = await captureTo(target, opts, out, signal);
    imageAbs = out;
    screenshot = out;
    shotInfo = { pageOk: pageHealthy(v), exceptions: v.exceptions, consoleErrors: v.consoleErrors, overlayError: v.overlayError, bytes, url: v.url, title: v.title };
  } else {
    const src = arg.image !== undefined ? arg.image : arg.__plain;
    if (src === undefined) throw new Error('visual_review 需要 image 或 target');
    const img = loadImage(src, 'image', workspaceReal);
    imageAbs = img.real;
  }
  throwIfAborted(signal);
  const img = loadImage(imageAbs, 'image', workspaceReal);
  if (!img.mime) throw new Error('image 不是可识别的图片文件（支持 PNG/JPEG/WEBP/GIF/BMP）：' + imageAbs);
  const r = await vlChat({ images: [{ mime: img.mime, b64: img.buf.toString('base64') }], question, signal });
  const extra = { image: imageAbs, ...(screenshot ? { screenshot } : {}), ...(shotInfo ? { pageOk: shotInfo.pageOk, exceptions: shotInfo.exceptions, consoleErrors: shotInfo.consoleErrors, overlayError: shotInfo.overlayError } : {}) };
  if (!r.ok) {
    return { ok: false, text: clipText('失败：视觉模型不可用（' + r.error + '）', 3000), error: r.error, ...extra };
  }
  let desc = r.text;
  if (shotInfo && !shotInfo.pageOk) {
    desc += `\n（注意：截图时页面存在异常：exceptions=${shotInfo.exceptions.length}，consoleErrors=${shotInfo.consoleErrors.length}，overlayError=${shotInfo.overlayError ? '有' : '无'}）`;
  }
  desc = desc.slice(0, 3000);
  return { ok: true, text: clipText(desc, 3000), description: desc, ...extra };
}

async function compareScreenshot(arg, rootReal, workspaceReal, signal) {
  rejectUnknown(arg, ['before', 'after', 'question']);
  if (arg.__plain !== undefined) throw new Error('compare_screenshot 需要 JSON 参数 {"before":"...","after":"..."}');
  let question = DIFF_QUESTION;
  if (arg.question !== undefined) {
    if (typeof arg.question !== 'string') throw new Error('question 需要字符串');
    if (arg.question.length > 2000) throw new Error('question 超过 2000 字符');
    if (arg.question.trim()) question = arg.question.trim();
  }
  if (arg.before === undefined || arg.after === undefined) throw new Error('compare_screenshot 需要 before 与 after 两个图片路径');
  throwIfAborted(signal);
  const b = loadImage(arg.before, 'before', workspaceReal);
  const a = loadImage(arg.after, 'after', workspaceReal);
  const sameHash = b.sha256 === a.sha256;
  const sameSize = b.bytes === a.bytes;
  const dimsKnown = !!(b.dims && a.dims);
  const sameDims = dimsKnown ? (b.dims.width === a.dims.width && b.dims.height === a.dims.height) : null;
  const dimsText = (img) => (img.dims ? `${img.dims.width}x${img.dims.height}` : '未知（非 PNG 或 IHDR 不可读）');
  const lines = [];
  lines.push('compare_screenshot：' + (sameHash ? '两张图片完全相同（SHA-256 一致）' : '两张图片不同'));
  lines.push(`before: ${b.real}`);
  lines.push(`  bytes=${b.bytes} | 尺寸=${dimsText(b)} | sha256=${b.sha256}`);
  lines.push(`after: ${a.real}`);
  lines.push(`  bytes=${a.bytes} | 尺寸=${dimsText(a)} | sha256=${a.sha256}`);
  lines.push('对比：');
  lines.push('  SHA-256：' + (sameHash ? '一致' : '不一致'));
  lines.push('  字节大小：' + (sameSize ? `相同（${b.bytes} 字节）` : `不同（before ${b.bytes}，after ${a.bytes}，相差 ${a.bytes - b.bytes >= 0 ? '+' : ''}${a.bytes - b.bytes} 字节）`));
  lines.push('  尺寸：' + (dimsKnown ? (sameDims ? `一致（${dimsText(b)}）` : `不同（before ${dimsText(b)}，after ${dimsText(a)}）`) : '无法比较（至少一张不是可读 IHDR 的 PNG）'));
  let vlUsed = false;
  let description = null;
  let vlError = null;
  if (!sameHash) {
    if (!b.mime || !a.mime) {
      vlError = '至少一张不是可识别的图片文件，未调用视觉模型';
    } else {
      const r = await vlChat({
        images: [
          { mime: b.mime, b64: b.buf.toString('base64') },
          { mime: a.mime, b64: a.buf.toString('base64') },
        ],
        question,
        signal,
      });
      if (r.ok) {
        vlUsed = true;
        description = r.text.slice(0, 1500);
      } else {
        vlError = r.error;
      }
    }
    if (vlUsed) {
      lines.push('');
      lines.push('视觉差异描述（VL）：');
      lines.push(description);
    } else {
      lines.push('');
      lines.push('视觉模型不可用（' + vlError + '），未生成差异描述；以上哈希/大小/尺寸对比仍然有效。');
    }
  }
  return {
    ok: true,
    text: clipText(lines.join('\n'), 3000),
    same: sameHash,
    before: { path: b.real, bytes: b.bytes, sha256: b.sha256, width: b.dims ? b.dims.width : null, height: b.dims ? b.dims.height : null, mime: b.mime },
    after: { path: a.real, bytes: a.bytes, sha256: a.sha256, width: a.dims ? a.dims.width : null, height: a.dims ? a.dims.height : null, mime: a.mime },
    sameSize,
    sameDims,
    vlUsed,
    description,
    vlError,
  };
}

// ---------------------------------------------------------------------------
// 工厂
// ---------------------------------------------------------------------------

export function createTools({ root = BOETHOS_ROOT, workspace = WORKSPACE } = {}) {
  const workspaceReal = fs.realpathSync(workspace);
  if (!fs.statSync(workspaceReal).isDirectory()) throw new Error('workspace 需要目录');
  const rootReal = fs.realpathSync(root);
  if (!fs.statSync(rootReal).isDirectory()) throw new Error('root 需要目录');
  if (!inside(workspaceReal, rootReal)) throw new Error('root 必须在 workspace 内');
  checkBlockedAndLinks(workspaceReal, rootReal);

  async function execute(name, rawArg, ctx = {}) {
    const signal = ctx && ctx.signal;
    try {
      throwIfAborted(signal);
      const def = defs.find((d) => d.name === name);
      if (!def) throw new Error('未注册的网页工具：' + name);
      const arg = parseArgs(rawArg);
      if (name === 'preview_web') return await previewWeb(arg, rootReal, workspaceReal, signal);
      if (name === 'capture_screenshot') return await captureScreenshot(arg, rootReal, workspaceReal, signal);
      if (name === 'check_console') return await checkConsole(arg, rootReal, signal);
      if (name === 'inspect_layout') return await inspectLayout(arg, rootReal, signal);
      if (name === 'test_interaction') return await testInteraction(arg, rootReal, signal);
      if (name === 'visual_review') return await visualReview(arg, rootReal, workspaceReal, signal);
      if (name === 'compare_screenshot') return await compareScreenshot(arg, rootReal, workspaceReal, signal);
      throw new Error('未注册的网页工具：' + name);
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      if (signal && signal.aborted && signal.reason && signal.reason.name === 'AbortError') throw signal.reason;
      return { ok: false, text: clipText('失败：' + String((e && e.message) || e), MAX_TEXT) };
    }
  }

  return { defs, execute };
}
