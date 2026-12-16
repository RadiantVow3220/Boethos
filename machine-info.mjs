// machine-info.mjs - 收集本机基础信息（OS / 硬件 / 磁盘 / 屏幕 / 工具路径），给 4B 模型看的精简中文摘要。
// 不读注册表密钥、不读取/打印环境变量值、不访问 .secrets。
// 结果缓存 60 秒；refresh:true 或 clearMachineInfoCache() 可刷新。
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { WORKSPACE } from './boethos-config.mjs';

const CACHE_TTL_MS = 60_000;
const MAX_TEXT_LEN = 1500;

let cache = null; // { at, result }
let inflight = null;

// 一次 PowerShell 调用取回 Windows 侧信息（失败时降级为只用 os 模块的信息）。
const PS_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }",
  '$out = [ordered]@{}',
  '$osInfo = Get-CimInstance Win32_OperatingSystem',
  'if ($osInfo) { $out.winCaption = [string]$osInfo.Caption; $out.winVersion = [string]$osInfo.Version }',
  '$gpuList = @(Get-CimInstance Win32_VideoController | Where-Object { $_.Name } | Select-Object -First 2 -ExpandProperty Name)',
  '$out.gpus = @($gpuList)',
  '$diskList = @()',
  'foreach ($d in @(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3")) {',
  '  if ($d.DeviceID -and $d.Size) {',
  '    $diskList += [pscustomobject]@{ drive = [string]$d.DeviceID; totalGB = [math]::Round([double]$d.Size / 1GB, 1); freeGB = [math]::Round([double]$d.FreeSpace / 1GB, 1) }',
  '  }',
  '}',
  '$out.disks = @($diskList)',
  'try {',
  '  Add-Type -AssemblyName System.Windows.Forms',
  '  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
  '  if ($b) { $out.screen = [pscustomobject]@{ width = [int]$b.Width; height = [int]$b.Height } }',
  '} catch { }',
  'try { $n = Get-Command node -ErrorAction Stop; $out.node = [string]$n.Source } catch { }',
  'try { $p = Get-Command python -ErrorAction Stop; $out.python = [string]$p.Source } catch { }',
  '$out | ConvertTo-Json -Compress -Depth 5',
].join('\n');

function runPowerShell(timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    let child = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const ms = Math.max(200, Number(timeoutMs) || 8000);
    const softTimer = setTimeout(() => {
      try { if (child) child.kill(); } catch { }
      finish({ ok: false, error: 'timeout' });
    }, ms + 150);
    if (softTimer.unref) softTimer.unref();
    timer = softTimer;
    try {
      child = execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_SCRIPT],
        { timeout: ms, windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'utf8' },
        (err, stdout) => {
          if (err) {
            finish({ ok: false, error: err.killed ? 'timeout' : String(err.message || err) });
            return;
          }
          const raw = String(stdout || '').replace(/^\uFEFF/, '').trim();
          if (!raw) {
            finish({ ok: false, error: 'empty output' });
            return;
          }
          try {
            const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
            const jsonText = lines[lines.length - 1];
            const parsed = JSON.parse(jsonText);
            if (!parsed || typeof parsed !== 'object') {
              finish({ ok: false, error: 'invalid payload' });
              return;
            }
            finish({ ok: true, data: parsed });
          } catch (e) {
            finish({ ok: false, error: 'bad json: ' + String(e && e.message || e) });
          }
        }
      );
    } catch (e) {
      finish({ ok: false, error: String(e && e.message || e) });
    }
  });
}

function asArray(v) {
  if (Array.isArray(v)) return v;
  if (v == null || v === '') return [];
  return [v];
}

function cleanStrings(v) {
  return asArray(v)
    .map((x) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}

function buildInfo(ps) {
  const psOk = !!(ps && ps.ok);
  const psData = psOk ? (ps.data || {}) : {};

  let username = '';
  try { username = os.userInfo().username || ''; } catch { }
  const homedir = os.homedir();
  const hostname = os.hostname();
  const cpus = os.cpus() || [];
  const cpuModel = String((cpus[0] && cpus[0].model) || '未知').replace(/\s+/g, ' ').trim();
  const cpuCores = cpus.length;
  const totalMemRaw = os.totalmem() / (1024 * 1024 * 1024);
  const totalMemGB = round1(totalMemRaw);
  const memText = totalMemRaw >= 8 ? String(Math.round(totalMemRaw)) : totalMemRaw.toFixed(1);

  const winCaptionRaw = String(psData.winCaption || '').trim();
  const winCaption = winCaptionRaw.replace(/^Microsoft\s+/i, '').trim();
  const winVersion = String(psData.winVersion || (os.platform() === 'win32' ? os.release() : os.version())).trim();
  const winName = winCaption || (os.platform() === 'win32' ? 'Windows' : os.type());

  const gpus = cleanStrings(psData.gpus).slice(0, 2);

  const disks = [];
  for (const d of asArray(psData.disks)) {
    if (!d || typeof d !== 'object') continue;
    const drive = String(d.drive || '').trim();
    const totalGB = round1(d.totalGB);
    const freeGB = round1(d.freeGB);
    if (!drive || !Number.isFinite(totalGB) || totalGB <= 0) continue;
    disks.push({ drive, totalGB, freeGB: Number.isFinite(freeGB) ? freeGB : 0 });
  }

  let screen = null;
  if (psData.screen && typeof psData.screen === 'object') {
    const w = Number(psData.screen.width);
    const h = Number(psData.screen.height);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) screen = { width: w, height: h };
  }

  const nodePath = String(psData.node || process.execPath || '').trim();
  const pythonPath = String(psData.python || '').trim();

  const desktop = path.join(homedir, 'Desktop');
  const downloads = path.join(homedir, 'Downloads');

  const data = {
    os: {
      platform: os.platform(),
      type: os.type(),
      release: os.release(),
      version: os.version(),
      arch: os.arch(),
      hostname,
      username,
      homedir,
      cpuModel,
      cpuCores,
      totalMemGB,
      uptimeSec: Math.round(os.uptime()),
      windows: {
        caption: winCaptionRaw,
        name: winCaption,
        version: winVersion,
      },
    },
    workspace: WORKSPACE,
    gpus,
    disks,
    screen,
    tools: {
      node: nodePath,
      python: pythonPath,
    },
    shortcuts: { desktop, downloads },
    powerShell: { ok: psOk, error: psOk ? '' : String((ps && ps.error) || 'failed') },
    collectedAt: new Date().toISOString(),
    cached: false,
  };

  const lines = [];
  lines.push(`本机：${winName} (${winVersion}) · 用户 ${username || '未知'} · 主机 ${hostname} · 主目录 ${homedir} · 工作区 ${WORKSPACE}`);
  lines.push(`CPU：${cpuModel} (${cpuCores} 核) · 内存 ${memText} GB`);
  lines.push(`GPU：${gpus.length ? gpus.join('、') : '未知'}`);
  const diskText = disks.length
    ? disks.map((d) => `${d.drive} 可用 ${d.freeGB}/${d.totalGB} GB`).join('；')
    : '未知';
  lines.push(`磁盘：${diskText}`);
  lines.push(`屏幕：${screen ? `${screen.width}x${screen.height}` : '未知'}`);
  lines.push(`常用：桌面 ${desktop}、下载 ${downloads}`);
  lines.push(`工具：node=${nodePath || '未找到'} python=${pythonPath || '未找到'}`);

  let text = lines.join('\n');
  if (text.length > MAX_TEXT_LEN) text = text.slice(0, MAX_TEXT_LEN - 1) + '…';

  return { ok: true, text, data };
}

function cloneCached(result) {
  return {
    ok: true,
    text: result.text,
    data: { ...result.data, cached: true },
  };
}

async function collect(timeoutMs) {
  let ps;
  try {
    ps = await runPowerShell(timeoutMs);
  } catch (e) {
    ps = { ok: false, error: String(e && e.message || e) };
  }
  return buildInfo(ps);
}

export function clearMachineInfoCache() {
  cache = null;
  inflight = null;
}

export async function getMachineInfo({ refresh = false, timeoutMs = 8000 } = {}) {
  try {
    const now = Date.now();
    if (!refresh && cache && now - cache.at < CACHE_TTL_MS) {
      return cloneCached(cache.result);
    }
    if (!refresh && inflight) return cloneCached(await inflight);

    const job = collect(timeoutMs)
      .then((result) => {
        cache = { at: Date.now(), result };
        return result;
      })
      .finally(() => {
        if (inflight === job) inflight = null;
      });
    inflight = job;
    const result = await job;
    return { ok: true, text: result.text, data: result.data };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e), text: '' };
  }
}
