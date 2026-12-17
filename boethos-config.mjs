// boethos-config.mjs - 集中配置（环境变量可覆盖），减少硬编码。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WORKSPACE = 'D:\\AI';

// 工作区可以由设置页选择并持久化到 <repo>\tmp\workspace.json。
// 优先级：显式 BOETHOS_WORKSPACE 环境变量 > 持久化设置 > 默认 D:\AI。
// 环境变量优先保证测试/脚本可用显式覆盖；普通启动（未设环境变量）沿用上次选择。
const WORKSPACE_STATE_FILE = process.env.BOETHOS_WORKSPACE_STATE || path.join(ROOT, 'tmp', 'workspace.json');

export function validateWorkspace(input) {
  const raw = String(input == null ? '' : input).trim().replace(/^["']|["']$/g, '');
  if (!raw) throw new Error('工作区路径为空');
  if (!path.win32.isAbsolute(raw)) throw new Error('工作区必须是绝对路径：' + raw);
  let real;
  try { real = fs.realpathSync.native(raw); } catch { throw new Error('工作区文件夹不存在：' + raw); }
  if (!fs.statSync(real).isDirectory()) throw new Error('工作区不是文件夹：' + real);
  const low = real.toLowerCase();
  const root = String(path.win32.parse(real).root || '').toLowerCase();
  if (root && low === root) throw new Error('不能把磁盘根目录设为工作区：' + real);
  const systemDirs = []
    .concat(process.env.SystemRoot || 'C:\\Windows')
    .concat(process.env.ProgramFiles || 'C:\\Program Files')
    .concat(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)')
    .map((p) => String(p || '').toLowerCase().replace(/\\+$/, ''))
    .filter(Boolean);
  for (const dir of systemDirs) {
    if (low === dir || low.startsWith(dir + '\\')) throw new Error('不能选择系统目录作为工作区：' + real);
  }
  if (real.split(/[\\/]+/).some((seg) => seg.toLowerCase() === '.secrets')) {
    throw new Error('不能选择 .secrets 目录或其内部作为工作区');
  }
  return real;
}

function readPersistedWorkspace() {
  try {
    const j = JSON.parse(fs.readFileSync(WORKSPACE_STATE_FILE, 'utf8'));
    if (!j || typeof j.workspace !== 'string') return '';
    return validateWorkspace(j.workspace);
  } catch { return ''; }
}

function initialWorkspace() {
  const env = process.env.BOETHOS_WORKSPACE;
  const candidates = env ? [env] : [readPersistedWorkspace()];
  candidates.push(DEFAULT_WORKSPACE);
  for (const c of candidates) {
    if (!c) continue;
    try { return validateWorkspace(c); } catch { }
  }
  return DEFAULT_WORKSPACE;
}

export let WORKSPACE = initialWorkspace();
// 子进程（boethos-ps.ps1、powershell 等）靠环境变量获知当前工作区。
process.env.BOETHOS_WORKSPACE = WORKSPACE;

export function getWorkspace() { return WORKSPACE; }
export function workspaceStateFile() { return WORKSPACE_STATE_FILE; }

export function setWorkspace(input, { persist = true } = {}) {
  const real = validateWorkspace(input);
  if (persist) {
    try {
      fs.mkdirSync(path.dirname(WORKSPACE_STATE_FILE), { recursive: true });
      fs.writeFileSync(WORKSPACE_STATE_FILE, JSON.stringify({ workspace: real, updatedAt: new Date().toISOString() }, null, 2) + '\n');
    } catch (e) {
      throw new Error('保存工作区设置失败：' + (e && e.message || e));
    }
  }
  WORKSPACE = real;
  process.env.BOETHOS_WORKSPACE = real;
  return real;
}

export const BASE_UPSTREAM = process.env.BOETHOS_UPSTREAM || 'http://127.0.0.1:11711/v1/chat/completions';
export const TUNED_UPSTREAM = process.env.BOETHOS_TUNED_UPSTREAM || 'http://127.0.0.1:11714/v1/chat/completions';
export const HANDS_URL = process.env.BOETHOS_HANDS_URL || 'http://127.0.0.1:11710/v1/chat/completions';
export const VL_URL = process.env.BOETHOS_VL_URL || 'http://127.0.0.1:11716/v1/chat/completions';
export const ROUTING = process.env.BOETHOS_ROUTING !== '0';
// 重载后端：auto（有 Basalt 就用它，否则 Ollama）/ basalt / ollama。
export const QWEN4_BACKEND = process.env.BOETHOS_QWEN4_BACKEND || 'auto';
export const BASALT_URL = (process.env.BOETHOS_BASALT_URL || 'http://127.0.0.1:8091').replace(/\/+$/, '');
export const BASALT_MODEL = process.env.BOETHOS_BASALT_MODEL || 'qwen4';
