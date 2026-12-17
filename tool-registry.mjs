// tool-registry.mjs - Boethos Toolchain V1：统一工具注册中心 + 工具包 + 权限元数据。
// 设计：每个工具模块导出的 defs 统一归一化为 {name,desc,arg,perm,risky,pack}；
// 执行前由 agent-core 的 Permission Gate（allowed()/planOnly/judge）把关，写/执行工具自己再要求 confirm。
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, WORKSPACE, getWorkspace } from './boethos-config.mjs';
import { codingDefs, createCodingPack } from './coding-tools.mjs';

export const PACK_INFO = {
  coding: { name: 'coding', desc: '项目检索 / 代码分析 / 精确编辑 / Git 与检查点 / 构建测试', models: ['deep'] },
  web: { name: 'web', desc: '网页预览、截图、控制台、布局、交互与视觉验收', models: ['deep'] },
  mcp: { name: 'mcp', desc: 'MCP 动态工具（mcp-servers.json 配置）', models: ['deep'] },
  blender: { name: 'blender', desc: 'Blender MCP 工具包（MCP server 配置 packs 标记）', models: ['deep'] },
  unreal: { name: 'unreal', desc: 'Unreal Engine MCP 工具包（MCP server 配置 packs 标记）', models: ['deep'] },
  unity: { name: 'unity', desc: 'Unity MCP 工具包（MCP server 配置 packs 标记）', models: ['deep'] },
  daily: { name: 'daily', desc: '4B 日常工具包（agent-tools.mjs，不经此注册中心重建）', models: ['normal', 'swarm'] },
};

// 依据目标与显式选项挑选工具包；默认只加载 coding，网页类任务才加载 web，mcp 需显式或配置 packs 命中。
export function pickPacks(goal, options = {}) {
  const raw = options.toolPacks ?? options.toolPack;
  let list = [];
  if (Array.isArray(raw)) list = raw.map(String);
  else if (typeof raw === 'string' && raw.trim()) list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length && process.env.BOETHOS_TOOLPACK) list = String(process.env.BOETHOS_TOOLPACK).split(',').map((s) => s.trim()).filter(Boolean);
  if (list.length) return [...new Set(list)];
  const text = String(goal || '');
  const packs = ['coding'];
  if (/web|html|css|网页|页面|前端|浏览器|截图|视觉|控制台|布局|交互|验收|ui\b/i.test(text)) packs.push('web');
  if (/\bmcp\b/i.test(text)) packs.push('mcp');
  if (/blender|三维|建模/i.test(text)) packs.push('blender');
  if (/unreal|ue5|虚幻/i.test(text)) packs.push('unreal');
  if (/unity/i.test(text)) packs.push('unity');
  return [...new Set(packs)];
}

// 从目标中解析项目根：options.projectRoot/project > 目标中的绝对目录 > BOETHOS_PROJECT_ROOT > boethos 根。
export function resolveProjectRoot({ goal = '', options = {}, fallback = ROOT } = {}) {
  if (options.projectRoot && typeof options.projectRoot === 'string') return options.projectRoot;
  if (options.project && typeof options.project === 'string') return options.project;
  const text = String(goal || '');
  const matches = [...text.matchAll(/[A-Za-z]:\\[^\s"'“”‘’<>|?*，。；、)）\]]+/g)].map((m) => m[0].replace(/[.,;:]+$/, ''));
  for (const p of matches) {
    try { if (fs.existsSync(p) && fs.statSync(p).isDirectory()) return p; } catch { }
  }
  if (process.env.BOETHOS_PROJECT_ROOT) return process.env.BOETHOS_PROJECT_ROOT;
  // 默认项目根：仓库根在默认工作区 D:\AI 内，继续沿用 boethos 仓库；
  // 用户把工作区切到别处时，项目根默认就是该工作区（否则 coding pack 会因“项目必须在工作区内”不可用）。
  const ws = path.resolve(getWorkspace());
  const insideWs = (p) => {
    try {
      const a = path.resolve(p).toLowerCase();
      const b = ws.toLowerCase();
      return a === b || a.startsWith(b + path.sep);
    } catch { return false; }
  };
  if (fallback && insideWs(fallback)) return fallback;
  const repo = path.resolve(ROOT);
  if (insideWs(repo)) return repo;
  return ws;
}

const CHECK_RE = /^(?:run_lint|run_typecheck|run_build_managed|run_tests_managed|validate_syntax|run_tests|run_build)$/;
const PACK_NAMES = new Set(['project', 'edit', 'git', 'check', 'build', 'web', 'mcp', 'system', 'blender', 'unreal', 'unity', 'daily']);

function normalizeDef(def, kind) {
  if (!def || typeof def.name !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(def.name)) return null;
  let perm = String(def.perm || 'read');
  if (!['read', 'write', 'exec', 'input'].includes(perm)) perm = 'read';
  let pack = String(def.pack || '');
  const name = def.name;
  if (kind === 'build') {
    pack = CHECK_RE.test(name) ? 'check' : 'build';
  } else if (kind === 'code-analysis') {
    pack = 'project';
  } else if (kind === 'checkpoint') {
    pack = 'git';
  } else if (kind === 'web') {
    pack = 'web';
  } else if (kind === 'mcp') {
    pack = 'mcp';
  } else if (kind === 'system') {
    pack = 'system';
  } else if (!pack || !PACK_NAMES.has(pack)) {
    pack = 'project';
  }
  return {
    name,
    desc: String(def.desc || ''),
    arg: String(def.arg || ''),
    perm,
    risky: typeof def.risky === 'boolean' ? def.risky : perm !== 'read',
    pack,
    ...(Array.isArray(def.packs) ? { packs: def.packs.map(String) } : {}),
    ...(def.server ? { server: String(def.server), tool: String(def.tool || '') } : {}),
  };
}

async function loadModule(spec) {
  try { return await import(spec); } catch (e) {
    return { __error: String((e && e.message) || e) };
  }
}

/**
 * 为一个项目装配统一工具链。
 * @param {{root?:string, workspace?:string, goal?:string, packs?:string[]}} opts
 * @returns {Promise<{project:string, defs:object[], packs:string[], execute:Function, close:Function, missing:string[], modules:string[]}>}
 */
export async function createProjectToolchain({ root, workspace = WORKSPACE, goal = '', packs } = {}) {
  const activePacks = Array.isArray(packs) && packs.length ? [...new Set(packs)] : pickPacks(goal, {});
  const coding = activePacks.includes('coding');
  const wantWeb = activePacks.includes('web');
  const wantMcp = activePacks.some((p) => ['mcp', 'blender', 'unreal', 'unity'].includes(p));

  // 核心 coding pack：校验项目根并负责快照/确认/检查点/Git/基础构建。
  const pack = createCodingPack({ root, workspace });
  const owners = new Map();
  const defs = [];
  const missing = [];
  const modules = [];
  const closers = [];

  function add(kind, moduleName, list, execute) {
    let added = 0;
    for (const raw of list || []) {
      const d = normalizeDef(raw, kind);
      if (!d) continue;
      if (owners.has(d.name)) continue; // 先到先得，避免同名冲突
      owners.set(d.name, { execute });
      defs.push(d);
      added++;
    }
    modules.push(`${moduleName}(${added})`);
  }

  add('coding', 'coding-pack', codingDefs, (name, arg, ctx) => pack.execute(name, arg, ctx));

  if (coding) {
    const a = await loadModule('./code-analysis.mjs');
    if (a.__error) missing.push('code-analysis: ' + a.__error);
    else if (typeof a.createTools === 'function') {
      const t = a.createTools({ root: pack.project, workspace });
      add('code-analysis', 'code-analysis', t.defs, (name, arg, ctx) => t.execute(name, arg, ctx));
    } else missing.push('code-analysis: 缺少 createTools');

    const b = await loadModule('./build-tools.mjs');
    if (b.__error) missing.push('build-tools: ' + b.__error);
    else if (typeof b.createTools === 'function') {
      const t = b.createTools({ root: pack.project, workspace });
      add('build', 'build-tools', t.defs, (name, arg, ctx) => t.execute(name, arg, ctx));
    } else missing.push('build-tools: 缺少 createTools');

    const c = await loadModule('./checkpoint-tools.mjs');
    if (c.__error) missing.push('checkpoint-tools: ' + c.__error);
    else if (typeof c.createTools === 'function') {
      const t = c.createTools({ root: pack.project, workspace });
      add('checkpoint', 'checkpoint-tools', t.defs, (name, arg, ctx) => t.execute(name, arg, ctx));
    } else missing.push('checkpoint-tools: 缺少 createTools');

    const s = await loadModule('./system-tools.mjs');
    if (s.__error) missing.push('system-tools: ' + s.__error);
    else if (typeof s.createTools === 'function') {
      const t = s.createTools({ root: pack.project, workspace });
      add('system', 'system-tools', t.defs, (name, arg, ctx) => t.execute(name, arg, ctx));
    } else missing.push('system-tools: 缺少 createTools');
  }

  if (wantWeb) {
    const w = await loadModule('./web-tools.mjs');
    if (w.__error) missing.push('web-tools: ' + w.__error);
    else if (typeof w.createTools === 'function') {
      const t = w.createTools({ root: pack.project, workspace });
      add('web', 'web-tools', t.defs, (name, arg, ctx) => t.execute(name, arg, ctx));
    } else missing.push('web-tools: 缺少 createTools');
  }

  // MCP：配置文件存在才拉起；按 server.packs 过滤；任一工具定义命中 activePacks 才暴露（避免默认塞进无关工具）。
  let mcpManager = null;
  if (process.env.BOETHOS_MCP !== '0') {
    const m = await loadModule('./mcp-client.mjs');
    if (m.__error) {
      if (wantMcp) missing.push('mcp-client: ' + m.__error);
    } else if (typeof m.createMcpManager === 'function') {
      try {
        const mgr = await m.createMcpManager();
        mcpManager = mgr;
        const allowedMcp = (mgr.defs || []).filter((d) => {
          const dp = Array.isArray(d.packs) ? d.packs : ['mcp'];
          if (activePacks.includes('mcp')) return true;
          return dp.some((p) => activePacks.includes(p));
        });
        if (allowedMcp.length) add('mcp', 'mcp', allowedMcp, (name, arg, ctx) => mgr.execute(name, arg, ctx));
        closers.push(() => mgr.close && mgr.close());
      } catch (e) {
        missing.push('mcp: ' + String((e && e.message) || e));
      }
    }
  }

  async function execute(name, rawArg, ctx = {}) {
    const owner = owners.get(String(name || ''));
    if (!owner) return { ok: false, text: '失败：未注册的工具 ' + name };
    try {
      const r = await owner.execute(name, rawArg, ctx);
      if (!r || typeof r.text !== 'string') return { ok: false, text: '失败：工具返回异常' };
      return r;
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      return { ok: false, text: '失败：' + String((e && e.message) || e) };
    }
  }

  async function close() {
    for (const fn of closers) { try { await fn(); } catch { } }
  }

  return {
    project: pack.project,
    defs,
    packs: activePacks,
    execute,
    close,
    missing,
    modules,
  };
}

export function packSummary() {
  return Object.values(PACK_INFO);
}
