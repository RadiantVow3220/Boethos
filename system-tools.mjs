// system-tools.mjs - 35B 专业工具包的系统执行能力：任意 PowerShell / CMD（需确认）+ 资源管理器打开文件夹。
// 这里不做内容白名单：权限由 Permission Gate 控制，执行前必须 ctx.confirm（用户批准后才运行）。
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT, WORKSPACE } from './boethos-config.mjs';

const exec = promisify(execFile);
const fail = (m) => ({ ok: false, text: '失败：' + m });
const ok = (text, extra) => ({ ok: true, text, ...extra });
const clip = (s) => (String(s).length <= 6000 ? String(s) : String(s).slice(0, 2800) + '\n…（已截断）…\n' + String(s).slice(-2800));

export const defs = [
  { name: 'powershell', desc: '执行任意 PowerShell 命令（可写文件、安装、删除、移动、运行程序；执行前会请求用户确认）', arg: '{"command":"Get-ChildItem","timeoutMs":60000}', perm: 'exec', risky: true, pack: 'system' },
  { name: 'cmd', desc: '执行任意 CMD 命令（可写文件、删除、启动程序；执行前会请求用户确认）', arg: '{"command":"dir","timeoutMs":60000}', perm: 'exec', risky: true, pack: 'system' },
  { name: 'open_folder', desc: '用资源管理器打开文件夹（不打开 .secrets）', arg: '{"path":"文件夹路径"}', perm: 'input', risky: false, pack: 'system' },
];

function sanitizeEnv() {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/(TOKEN|SECRET|API_KEY|PASSWORD|CREDENTIAL|PASSWD)/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function parseArg(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return {};
  if (s.startsWith('{')) {
    const j = JSON.parse(s);
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('参数需要 JSON 对象');
    return j;
  }
  return { command: s, path: s };
}

function only(arg, keys) {
  const extra = Object.keys(arg).filter((k) => !keys.includes(k));
  if (extra.length) throw new Error('未知参数：' + extra.join(', '));
}

export function createTools({ root = process.env.BOETHOS_PROJECT_ROOT || ROOT, workspace = WORKSPACE } = {}) {
  const base = fs.realpathSync(workspace);
  const project = fs.realpathSync(root);
  if (!fs.statSync(project).isDirectory()) throw new Error('项目根不是目录');
  const rel = path.relative(base, project);
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) throw new Error('项目必须在工作区内');
  if (rel.split(path.sep).some((seg) => /^\.secrets$/i.test(seg))) throw new Error('不允许 .secrets 目录');

  async function runShell(shell, rawArg, ctx = {}) {
    let arg;
    try { arg = parseArg(rawArg); only(arg, ['command', 'timeoutMs']); } catch (e) { return fail(e.message); }
    const command = String(arg.command == null ? '' : arg.command).trim();
    if (!command) return fail('需要 command');
    let timeout = Number(arg.timeoutMs) || 60000;
    if (!Number.isFinite(timeout)) timeout = 60000;
    timeout = Math.max(1000, Math.min(300000, Math.round(timeout)));
    const label = shell === 'cmd' ? 'CMD' : 'PowerShell';
    const preview = `${label}（cwd=${project}）：\n${command.slice(0, 800)}`;
    let approved = false;
    try { approved = ctx && typeof ctx.confirm === 'function' ? !!(await ctx.confirm(shell, preview, '执行任意本机命令（会改变系统/文件）')) : false; } catch { approved = false; }
    if (!approved) return fail('用户拒绝执行或后台无法确认');

    const isCmd = shell === 'cmd';
    const file = isCmd ? (process.env.ComSpec || 'cmd.exe') : (process.env.BOETHOS_POWERSHELL_EXE || 'powershell.exe');
    const args = isCmd
      ? ['/d', '/s', '/c', `chcp 65001>nul & (${command})`]
      : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
        `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`];
    const t0 = Date.now();
    try {
      const { stdout, stderr } = await exec(file, args, {
        cwd: project,
        timeout,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'utf8',
        env: sanitizeEnv(),
        signal: ctx && ctx.signal ? ctx.signal : undefined,
      });
      const out = `${stdout || ''}${stderr ? (stdout ? '\n' : '') + stderr : ''}`.trim();
      return ok(clip(out || '（无输出）') + `\n[${label} 成功 · ${Date.now() - t0}ms]`, { shell, ms: Date.now() - t0 });
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) throw e;
      const out = `${e.stdout || ''}${e.stderr ? (e.stdout ? '\n' : '') + e.stderr : ''}`.trim();
      const timedOut = e.killed || e.signal;
      const text = (timedOut ? `[${label} 超时 ${timeout}ms，已终止]` : `[${label} 退出码 ${e.code == null ? '未知' : e.code}]`) + (out ? '\n' + out : '') + (e.message && !out ? '\n' + e.message : '');
      return { ok: false, text: clip(text), shell, ms: Date.now() - t0 };
    }
  }

  async function execute(name, rawArg, ctx = {}) {
    try {
      if (name === 'powershell') return await runShell('powershell', rawArg, ctx);
      if (name === 'cmd') return await runShell('cmd', rawArg, ctx);
      if (name === 'open_folder') {
        let arg;
        try { arg = parseArg(rawArg); only(arg, ['path']); } catch (e) { return fail(e.message); }
        let p = String(arg.path == null ? '' : arg.path).trim();
        if (!p) return fail('需要文件夹路径');
        if (!path.win32.isAbsolute(p)) p = path.win32.resolve(project, p);
        let real;
        try { real = fs.realpathSync(p); } catch { return fail('文件夹不存在：' + p); }
        if (!fs.statSync(real).isDirectory()) return fail('不是文件夹：' + p);
        if (real.split(path.sep).some((seg) => /^\.secrets$/i.test(seg))) return fail('禁止打开 .secrets 目录');
        try {
          const exe = process.env.BOETHOS_EXPLORER || 'explorer.exe';
          const child = spawn(exe, [real], { detached: true, stdio: 'ignore', windowsHide: false });
          child.on('error', () => { });
          child.unref();
          return ok('已用资源管理器打开：' + real);
        } catch (e) {
          return fail('打开资源管理器失败：' + e.message);
        }
      }
      return fail('未知工具 ' + name);
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) throw e;
      return fail(String((e && e.message) || e));
    }
  }

  return { project, defs, execute };
}
