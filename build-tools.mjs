// build-tools.mjs — Toolchain V1 模块 C：项目检测 / 受控构建与测试 / 错误解析 / 日志与进程管理。
//
// 安全边界：
// 1. 可执行命令只来自服务端环境变量（BOETHOS_BUILD_CMD / TEST / LINT / TYPECHECK）、项目根 `boethos.build.json`
//    或本模块内置自动检测（优先级：环境变量 → boethos.build.json → 自动检测，与 docs/TOOLCHAIN.md 一致）；
//    绝不接受模型传入的命令字符串（run_* 只接受 timeoutMs）。
// 2. 首参数必须在白名单内；字符串含 shell 元字符或参数含控制字符 / 引号 / 重定向符一律拒绝；spawn 一律 shell:false。
// 3. Windows 下 npm/npx 优先解析为 `node <npm-cli.js|npx-cli.js>`（不需要 cmd.exe，也没有注入面）。
//    只有当白名单工具仅以 .cmd/.bat 形式存在（例如全局安装的 eslint/tsc）时才经 ComSpec 启动：
//    命令串只由白名单配置参数拼装（受控配置，不是模型输入），每个参数双引号包裹，且此前已拒绝全部 cmd 元字符。
// 4. 子进程环境剥除 *TOKEN* / *SECRET* / *KEY* / *PASSWORD* 与 NODE_OPTIONS / NODE_PATH / NODE_TEST_CONTEXT。
// 5. 每次执行记录 job 与日志：<root>/.boethos-logs/<id>.log；项目根不可写时回退到 os.tmpdir()/boethos-logs。
// 6. 取消 / 超时只终止本实例托管的子进程树（Windows: taskkill /PID <child.pid> /T /F），不触碰无关进程。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { WORKSPACE } from './boethos-config.mjs';

const LIMIT = 6000;
const CONFIG_FILE = 'boethos.build.json';
const LOG_DIR = '.boethos-logs';
const DEFAULT_TIMEOUT = 120000;
const MIN_TIMEOUT = 1000;
const MAX_TIMEOUT = 300000;
const MAX_ERRORS = 40;
const MAX_TEXT_INPUT = 4000;
const KINDS = ['build', 'test', 'lint', 'typecheck'];
const ENV_KEYS = {
  build: 'BOETHOS_BUILD_CMD',
  test: 'BOETHOS_TEST_CMD',
  lint: 'BOETHOS_LINT_CMD',
  typecheck: 'BOETHOS_TYPECHECK_CMD',
};
const WHITELIST = new Set([
  'node', 'npm', 'npx', 'python', 'python3', 'py', 'pytest', 'dotnet', 'cmake', 'msbuild',
  'go', 'cargo', 'tsc', 'eslint', 'ruff', 'mypy', 'prettier', 'black',
]);
const WIN_SHIMS = new Set(['npm', 'npx', 'tsc', 'eslint', 'prettier']);
// 字符串形式命令中的 shell 元字符（引号除外，用于简单分组）
const META_CHARS = /[&|;<>`$()%^!\r\n]/;
// 校验后的单个参数不允许的字符（含双引号、控制字符与所有 cmd 元字符）
const BAD_ARG_CHARS = /[\x00-\x1f"&|<>^%!`$()]/;
const REJECT_ENV_KEY = /TOKEN|SECRET|KEY|PASSWORD/i;
const REJECT_ENV_EXACT = /^(?:NODE_OPTIONS|NODE_PATH|NODE_TEST_CONTEXT)$/i;

const INFO = {
  build: { label: '构建', tool: 'run_build_managed' },
  test: { label: '测试', tool: 'run_tests_managed' },
  lint: { label: '静态检查', tool: 'run_lint' },
  typecheck: { label: '类型检查', tool: 'run_typecheck' },
};

export const defs = [
  {
    name: 'detect_project',
    desc: '检测项目类型（node/python/dotnet/cmake/go/rust/unity/unreal）、可用命令建议，以及是否配置了 boethos.build.json',
    arg: '{}',
    perm: 'read',
    risky: false,
    pack: 'build',
  },
  {
    name: 'run_build_managed',
    desc: '执行受控构建（BOETHOS_BUILD_CMD / boethos.build.json build / 自动检测，环境变量优先），先确认，记录 job 与日志，默认超时 120s',
    arg: '{"timeoutMs":120000} 仅可选超时 1000–300000',
    perm: 'exec',
    risky: true,
    pack: 'build',
  },
  {
    name: 'run_tests_managed',
    desc: '执行受控测试（BOETHOS_TEST_CMD / test 配置 / 自动检测，环境变量优先），先确认，记录 job 与日志',
    arg: '{"timeoutMs":120000} 仅可选超时 1000–300000',
    perm: 'exec',
    risky: true,
    pack: 'build',
  },
  {
    name: 'run_lint',
    desc: '执行受控静态检查（BOETHOS_LINT_CMD / lint 配置 / 自动检测 eslint 或 ruff，环境变量优先），先确认',
    arg: '{"timeoutMs":120000} 仅可选超时 1000–300000',
    perm: 'exec',
    risky: true,
    pack: 'build',
  },
  {
    name: 'run_typecheck',
    desc: '执行受控类型检查（BOETHOS_TYPECHECK_CMD / typecheck 配置 / 自动检测 tsc 或 mypy，环境变量优先），先确认',
    arg: '{"timeoutMs":120000} 仅可选超时 1000–300000',
    perm: 'exec',
    risky: true,
    pack: 'build',
  },
  {
    name: 'parse_errors',
    desc: '解析 Node/Python/C#/MSBuild/C/C++/TypeScript 常见错误为结构化列表（≤40 条、去重）',
    arg: '{"text":"任意错误文本（≤4000 字符）"} 或 {"jobId":"任务 ID"}',
    perm: 'read',
    risky: false,
    pack: 'build',
  },
  {
    name: 'read_build_log',
    desc: '分页读取任务日志（每页 ≤6000 字符）',
    arg: '{"jobId":"任务 ID","offset":0}',
    perm: 'read',
    risky: false,
    pack: 'build',
  },
  {
    name: 'get_process_status',
    desc: '无 jobId 列出本实例全部任务（id/status/command/started/duration），有 jobId 返回详情与日志末尾',
    arg: '{} 或 {"jobId":"任务 ID"}',
    perm: 'read',
    risky: false,
    pack: 'build',
  },
  {
    name: 'cancel_build',
    desc: '终止本实例托管的构建/测试子进程树（只终止本实例记录的 PID 树，不删除日志）',
    arg: '{"jobId":"任务 ID"}',
    perm: 'read',
    risky: false,
    pack: 'build',
  },
];

const inside = (root, p) => {
  const rel = path.relative(root, p);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
};

function cap(text) {
  const s = String(text ?? '');
  if (s.length <= LIMIT) return s;
  const note = '\n…（输出过长，已截断）';
  return s.slice(0, LIMIT - note.length) + note;
}

function clipText(text, budget) {
  const s = String(text ?? '');
  if (budget <= 0) return '';
  if (s.length <= budget) return s;
  const marker = '\n…（已截断）…\n';
  if (budget <= marker.length + 20) return s.slice(0, budget);
  const avail = budget - marker.length;
  const head = Math.floor(avail * 0.4);
  return s.slice(0, head) + marker + s.slice(-(avail - head));
}

function displayCommand(argv) {
  return argv.map((a) => (/[\s"]/.test(a) ? `"${String(a).replace(/"/g, '\\"')}"` : a)).join(' ');
}

function commandBase(token) {
  return path.win32.basename(String(token)).toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/i, '');
}

function normalizeErrorFile(file) {
  let s = String(file || '').trim();
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '');
    try { s = decodeURIComponent(s); } catch { /* keep as-is */ }
    if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
  }
  if (/^[A-Za-z]:[\\/]/.test(s) || s.includes('\\')) {
    const norm = path.win32.normalize(s);
    return norm.startsWith('.\\') ? norm.slice(2) : norm;
  }
  const norm = path.posix.normalize(s);
  return norm.startsWith('./') ? norm.slice(2) : norm;
}

function splitQuoted(input) {
  const out = [];
  let cur = '';
  let quote = null;
  let started = false;
  for (const ch of input) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (cur.length || started) {
        out.push(cur);
        cur = '';
        started = false;
      }
    } else {
      cur += ch;
    }
  }
  if (quote) throw new Error('命令字符串引号未闭合');
  if (cur.length || started) out.push(cur);
  return out;
}

function checkArgv(argv, label) {
  if (!Array.isArray(argv) || !argv.length) throw new Error(`${label} 命令为空`);
  if (argv.length > 64) throw new Error(`${label} 参数过多（>64）`);
  for (const a of argv) {
    if (typeof a !== 'string' || !a.length) throw new Error(`${label} 含空参数或非字符串参数`);
    if (BAD_ARG_CHARS.test(a)) throw new Error(`${label} 参数含不允许的字符：${a.slice(0, 40)}`);
  }
  const base = commandBase(argv[0]);
  if (!WHITELIST.has(base)) {
    throw new Error(`${label} 首参数不在白名单：${argv[0]}（允许：${[...WHITELIST].join(', ')}）`);
  }
  return argv;
}

function parseCommandValue(value, label) {
  if (Array.isArray(value)) {
    return checkArgv([...value], label);
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) throw new Error(`${label} 命令为空`);
    if (META_CHARS.test(s) || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s)) {
      throw new Error(`${label} 含不允许的元字符（& | ; < > $ ( ) % ^ ! 等）`);
    }
    if (s.length > 2000) throw new Error(`${label} 命令过长`);
    return checkArgv(splitQuoted(s), label);
  }
  throw new Error(`${label} 必须是字符串或字符串数组`);
}

function parseTimeout(value) {
  if (value === undefined || value === null) return DEFAULT_TIMEOUT;
  if (!Number.isSafeInteger(value) || value < MIN_TIMEOUT || value > MAX_TIMEOUT) {
    throw new Error(`timeoutMs 需为 ${MIN_TIMEOUT} 至 ${MAX_TIMEOUT} 的整数`);
  }
  return value;
}

function onlyKeys(arg, allowed, tool) {
  const extra = Object.keys(arg).filter((k) => !allowed.includes(k));
  if (extra.length) {
    throw new Error(`${tool} 不接受参数：${extra.join(', ')}（命令只能来自 boethos.build.json、环境变量或自动检测，不能由模型传入）`);
  }
}

function parseArg(name, rawArg) {
  const s = rawArg === undefined || rawArg === null ? '' : String(rawArg).trim();
  if (name === 'parse_errors') {
    if (!s) return {};
    if (s.startsWith('{')) {
      try {
        const v = JSON.parse(s);
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          if ('text' in v || 'jobId' in v) return v;
          if (Object.keys(v).length === 0) return {};
        }
      } catch { /* 按原始文本解析 */ }
    }
    return { text: s };
  }
  if (!s) return {};
  if (s.startsWith('{')) {
    let v;
    try { v = JSON.parse(s); } catch (e) { throw new Error('参数 JSON 无效：' + e.message); }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('需要 JSON 对象参数');
    return v;
  }
  if (['read_build_log', 'get_process_status', 'cancel_build'].includes(name)) return { jobId: s };
  throw new Error('需要 JSON 对象参数');
}

function findNpmCli(base) {
  const nodeDir = path.dirname(process.execPath);
  const cliName = base === 'npx' ? 'npx-cli.js' : 'npm-cli.js';
  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', cliName),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', cliName),
  ];
  for (const p of candidates) {
    try { if (fs.statSync(p).isFile()) return fs.realpathSync(p); } catch { /* next */ }
  }
  return null;
}

function cmdQuote(arg) {
  // 参数已通过 BAD_ARG_CHARS（无 " % ! & | < > ^ 等），这里再双引号包裹防空格拆分。
  return `"${String(arg).replace(/"/g, '""')}"`;
}

function resolveSpawn(argv) {
  const [first, ...rest] = argv;
  const base = commandBase(first);
  if (process.platform === 'win32') {
    if (base === 'npm' || base === 'npx') {
      const cli = findNpmCli(base);
      if (cli) return { file: process.execPath, args: [cli, ...rest] };
      // 兜底：仅拼接已通过白名单与元字符校验的受控配置参数（不是模型输入），每个参数双引号包裹。
      if (!/[\\/]/.test(first) || /\.(?:cmd|bat)$/i.test(first)) {
        const line = [first, ...rest].map(cmdQuote).join(' ');
        return {
          file: process.env.ComSpec || 'cmd.exe',
          args: ['/d', '/s', '/c', `"${line}"`],
          windowsVerbatimArguments: true,
        };
      }
    }
    if (/\.(?:cmd|bat)$/i.test(first) || (!/[\\/]/.test(first) && WIN_SHIMS.has(base))) {
      const line = [first, ...rest].map(cmdQuote).join(' ');
      return {
        file: process.env.ComSpec || 'cmd.exe',
        args: ['/d', '/s', '/c', `"${line}"`],
        windowsVerbatimArguments: true,
      };
    }
  }
  return { file: first, args: rest };
}

function buildChildEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (REJECT_ENV_KEY.test(k)) continue;
    if (REJECT_ENV_EXACT.test(k)) continue;
    env[k] = v;
  }
  return env;
}

export function createTools({ root, workspace = WORKSPACE } = {}) {
  const base = fs.realpathSync(workspace);
  const project = fs.realpathSync(root ?? workspace);
  if (!inside(base, project)) throw new Error('项目必须在工作区内');
  if (!fs.statSync(project).isDirectory()) throw new Error('项目根必须是目录');
  if (path.relative(base, project).split(path.sep).some((s) => /^\.secrets$/i.test(s))) {
    throw new Error('不能使用受保护目录作为项目根');
  }

  const jobs = new Map();
  let logDir = null;

  function readProjectText(name, maxBytes = 1024 * 1024) {
    const p = path.join(project, name);
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`${name} 不是普通文件`);
    if (st.size > maxBytes) throw new Error(`${name} 过大（>${Math.round(maxBytes / 1024)}KiB）`);
    const real = fs.realpathSync(p);
    if (!inside(project, real)) throw new Error(`${name} 指向项目外`);
    return fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
  }

  function readConfig() {
    const p = path.join(project, CONFIG_FILE);
    let st;
    try { st = fs.lstatSync(p); } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw new Error(`无法读取 ${CONFIG_FILE}：${e.message}`);
    }
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`${CONFIG_FILE} 必须是项目根下的普通文件`);
    if (st.size > 64 * 1024) throw new Error(`${CONFIG_FILE} 过大（>64KiB）`);
    const real = fs.realpathSync(p);
    if (!inside(project, real)) throw new Error(`${CONFIG_FILE} 指向项目外`);
    let raw;
    try { raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''); } catch (e) { throw new Error(`无法读取 ${CONFIG_FILE}：${e.message}`); }
    let cfg;
    try { cfg = JSON.parse(raw); } catch (e) { throw new Error(`${CONFIG_FILE} 不是有效 JSON：${e.message}`); }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error(`${CONFIG_FILE} 必须是 JSON 对象`);
    return cfg;
  }

  function inspectProject() {
    let entries;
    try { entries = fs.readdirSync(project, { withFileTypes: true }); }
    catch (e) { throw new Error('无法读取项目根目录：' + e.message); }
    const fileNames = entries.filter((e) => e.isFile()).map((e) => e.name);
    const dirNames = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    const lowerFiles = new Map(fileNames.map((n) => [n.toLowerCase(), n]));
    const lowerDirs = new Map(dirNames.map((n) => [n.toLowerCase(), n]));
    const has = (name) => lowerFiles.has(name.toLowerCase());
    const hasDir = (name) => lowerDirs.has(name.toLowerCase());
    const actual = (name) => lowerFiles.get(name.toLowerCase()) || name;
    const findFiles = (re) => fileNames.filter((n) => re.test(n));

    const info = {
      fileNames,
      dirNames,
      has,
      hasDir,
      types: [],
      primary: null,
      signals: {},
      hasPackageJson: false,
      packageJson: null,
      packageJsonError: null,
      scripts: {},
      dotnetFiles: [],
      uprojectFiles: [],
      pythonFiles: [],
    };

    if (has('package.json')) {
      info.hasPackageJson = true;
      info.types.push('node');
      info.signals.node = ['package.json'];
      try {
        const text = readProjectText(actual('package.json'), 512 * 1024);
        let pkg;
        try { pkg = JSON.parse(text); } catch (e) { throw new Error('package.json 不是有效 JSON：' + e.message); }
        if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('package.json 必须是 JSON 对象');
        info.packageJson = pkg;
        if (pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)) info.scripts = pkg.scripts;
      } catch (e) {
        info.packageJsonError = e.message;
      }
    }

    info.pythonFiles = ['pyproject.toml', 'pytest.ini', 'requirements.txt', 'setup.py', 'setup.cfg']
      .filter((n) => has(n))
      .map((n) => actual(n));
    if (info.pythonFiles.length) {
      info.types.push('python');
      const sig = [...info.pythonFiles];
      if (hasDir('tests')) sig.push('tests/');
      info.signals.python = sig;
    }

    info.dotnetFiles = findFiles(/\.(?:csproj|sln)$/i);
    if (info.dotnetFiles.length) {
      info.types.push('dotnet');
      info.signals.dotnet = info.dotnetFiles;
    }
    if (has('CMakeLists.txt')) {
      info.types.push('cmake');
      info.signals.cmake = ['CMakeLists.txt'];
    }
    if (has('go.mod')) {
      info.types.push('go');
      info.signals.go = ['go.mod'];
    }
    if (has('Cargo.toml')) {
      info.types.push('rust');
      info.signals.rust = ['Cargo.toml'];
    }
    if (hasDir('ProjectSettings')) {
      info.types.push('unity');
      info.signals.unity = ['ProjectSettings/'];
    }
    info.uprojectFiles = findFiles(/\.uproject$/i);
    if (info.uprojectFiles.length) {
      info.types.push('unreal');
      info.signals.unreal = info.uprojectFiles;
    }
    info.primary = info.types[0] || null;
    return info;
  }

  function autoPlan(kind, info) {
    if (info.packageJsonError) throw new Error('package.json 解析失败：' + info.packageJsonError);
    const script = (name) => typeof info.scripts?.[name] === 'string' && info.scripts[name].trim();
    const pyTestSignal = info.types.includes('python')
      && (info.hasDir('tests') || info.has('pytest.ini') || info.has('pyproject.toml'));

    if (kind === 'build') {
      if (script('build')) return { argv: ['npm', 'run', 'build'], source: '自动检测：package.json scripts.build → npm run build' };
      if (info.dotnetFiles.length) return { argv: ['dotnet', 'build'], source: `自动检测：${info.dotnetFiles[0]} → dotnet build` };
      if (info.has('CMakeLists.txt')) return { argv: ['cmake', '--build', 'build'], source: '自动检测：CMakeLists.txt → cmake --build build' };
      if (info.types.includes('python')) throw new Error('Python 项目没有默认构建命令，请在 boethos.build.json 设置 build 或设置 BOETHOS_BUILD_CMD');
      throw new Error('无法自动检测构建命令：请在项目根 boethos.build.json 设置 build 或设置 BOETHOS_BUILD_CMD');
    }
    if (kind === 'test') {
      if (script('test')) return { argv: ['npm', 'test'], source: '自动检测：package.json scripts.test → npm test' };
      if (pyTestSignal) return { argv: ['python', '-m', 'pytest', '-q'], source: '自动检测：Python 项目（tests/pytest.ini/pyproject）→ python -m pytest -q' };
      if (info.dotnetFiles.length) return { argv: ['dotnet', 'test'], source: `自动检测：${info.dotnetFiles[0]} → dotnet test` };
      throw new Error('无法自动检测测试命令：请在 boethos.build.json 设置 test 或设置 BOETHOS_TEST_CMD');
    }
    if (kind === 'lint') {
      if (script('lint')) return { argv: ['npm', 'run', 'lint'], source: '自动检测：package.json scripts.lint → npm run lint' };
      if (info.types.includes('node')) {
        // npx --no-install 在 npm 11 会映射为 --yes=false：不会联网安装依赖，缺 eslint 时直接失败。
        return { argv: ['npx', '--no-install', 'eslint', '.'], source: '自动检测：Node 项目 → npx --no-install eslint .' };
      }
      if (info.types.includes('python')) return { argv: ['python', '-m', 'ruff', 'check', '.'], source: '自动检测：Python 项目 → python -m ruff check .' };
      throw new Error('无法自动检测 lint 命令：请在 boethos.build.json 设置 lint 或设置 BOETHOS_LINT_CMD');
    }
    if (kind === 'typecheck') {
      if (script('typecheck')) return { argv: ['npm', 'run', 'typecheck'], source: '自动检测：package.json scripts.typecheck → npm run typecheck' };
      if (info.has('tsconfig.json')) {
        return { argv: ['npx', '--no-install', 'tsc', '--noEmit'], source: '自动检测：tsconfig.json → npx --no-install tsc --noEmit' };
      }
      if (info.types.includes('python')) return { argv: ['python', '-m', 'mypy', '.'], source: '自动检测：Python 项目 → python -m mypy .' };
      throw new Error('无法自动检测 typecheck 命令：请在 boethos.build.json 设置 typecheck 或设置 BOETHOS_TYPECHECK_CMD');
    }
    throw new Error('未知检查类型：' + kind);
  }

  function resolvePlan(kind, info = inspectProject()) {
    // 优先级与 docs/TOOLCHAIN.md 一致：环境变量 → 项目根 boethos.build.json → 自动检测。
    const envKey = ENV_KEYS[kind];
    const envVal = process.env[envKey];
    if (typeof envVal === 'string' && envVal.trim() !== '') {
      return { argv: parseCommandValue(envVal, `环境变量 ${envKey}`), source: `环境变量 ${envKey}` };
    }
    const cfg = readConfig();
    if (cfg && cfg[kind] !== undefined) {
      return { argv: parseCommandValue(cfg[kind], `${CONFIG_FILE} 的 ${kind}`), source: `${CONFIG_FILE}:${kind}` };
    }
    return autoPlan(kind, info);
  }

  function getLogDir() {
    if (logDir) {
      try { if (fs.existsSync(logDir)) return logDir; } catch { /* re-create */ }
    }
    const local = path.join(project, LOG_DIR);
    const tmp = path.join(os.tmpdir(), 'boethos-logs');
    for (const dir of [local, tmp]) {
      try {
        let exists = false;
        try { fs.lstatSync(dir); exists = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
        if (!exists) fs.mkdirSync(dir, { recursive: true });
        const st = fs.lstatSync(dir);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        const real = fs.realpathSync(dir);
        if (dir === local && !inside(project, real)) continue;
        fs.accessSync(dir, fs.constants.W_OK);
        const probe = path.join(dir, `.probe-${process.pid}-${randomBytes(3).toString('hex')}`);
        fs.writeFileSync(probe, '');
        fs.rmSync(probe, { force: true });
        logDir = dir;
        return dir;
      } catch { /* 尝试下一个目录 */ }
    }
    throw new Error('无法创建日志目录（项目根与系统临时目录均不可写）');
  }

  function createJob({ tool, argv, source, timeoutMs }) {
    const dir = getLogDir();
    let id = null;
    let logPath = null;
    for (let i = 0; i < 6; i++) {
      const candidate = randomBytes(4).toString('hex');
      if (jobs.has(candidate)) continue;
      const lp = path.join(dir, `${candidate}.log`);
      try {
        fs.writeFileSync(lp, '', { flag: 'wx', mode: 0o600 });
        id = candidate;
        logPath = lp;
        break;
      } catch (e) {
        if (e.code === 'EEXIST') continue;
        throw new Error('无法创建日志文件：' + e.message);
      }
    }
    if (!id) throw new Error('无法生成唯一任务 ID');
    const job = {
      id,
      tool,
      argv: [...argv],
      command: displayCommand(argv),
      source,
      cwd: project,
      status: 'running',
      startedAt: Date.now(),
      endedAt: null,
      durationMs: 0,
      exitCode: null,
      signal: null,
      timeoutMs,
      timedOut: false,
      cancelRequested: false,
      spawnError: null,
      logError: null,
      logPath,
      chars: 0,
      headBuf: '',
      tailBuf: '',
      child: null,
      timer: null,
    };
    jobs.set(id, job);
    return job;
  }

  function appendLog(job, chunk) {
    if (chunk === undefined || chunk === null) return;
    const s = String(chunk);
    if (!s) return;
    job.chars += s.length;
    if (job.headBuf.length < 8192) job.headBuf += s.slice(0, 8192 - job.headBuf.length);
    job.tailBuf = (job.tailBuf + s).slice(-32768);
    try { fs.appendFileSync(job.logPath, s, 'utf8'); } catch (e) { job.logError ||= e.message; }
  }

  function killTree(job) {
    const child = job.child;
    if (!child) return;
    if (process.platform === 'win32') {
      if (child.pid) {
        try {
          const r = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
          if (r.error || r.status !== 0) {
            try { child.kill('SIGKILL'); } catch { /* already gone */ }
          }
        } catch {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }
      } else {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
      return;
    }
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    const t = setTimeout(() => {
      if (job.status === 'running' || job.status === 'cancelled' || job.status === 'timeout') {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }, 500);
    t.unref?.();
  }

  function launchJob(job, spawnSpec, timeoutMs, signal) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let onAbort = null;
      const finish = (status) => {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (job.timer === timer) job.timer = null;
        job.timer = null;
        if (job.status === 'running') job.status = status;
        if (!job.endedAt) job.endedAt = Date.now();
        job.durationMs = Math.max(0, job.endedAt - job.startedAt);
        job.child = null;
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        resolve(job);
      };

      let child;
      try {
        child = spawn(spawnSpec.file, spawnSpec.args, {
          cwd: project,
          env: buildChildEnv(),
          windowsHide: true,
          shell: false,
          windowsVerbatimArguments: !!spawnSpec.windowsVerbatimArguments,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        job.spawnError = e.message;
        appendLog(job, `\n[boethos] 启动失败：${e.message}\n`);
        finish('failed');
        return;
      }
      job.child = child;

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d) => appendLog(job, d));
      child.stderr.on('data', (d) => appendLog(job, d));

      timer = setTimeout(() => {
        if (job.status !== 'running') return;
        job.timedOut = true;
        job.status = 'timeout';
        appendLog(job, `\n[boethos] 执行超时（${timeoutMs}ms），终止子进程树。\n`);
        killTree(job);
      }, timeoutMs);
      job.timer = timer;

      onAbort = () => {
        if (job.status !== 'running') return;
        job.cancelRequested = true;
        job.status = 'cancelled';
        if (!job.endedAt) job.endedAt = Date.now();
        if (timer) { clearTimeout(timer); timer = null; }
        job.timer = null;
        appendLog(job, '\n[boethos] 收到中止信号，终止子进程树。\n');
        killTree(job);
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }

      child.on('error', (e) => {
        job.spawnError = e.message;
        appendLog(job, `\n[boethos] 进程错误：${e.message}\n`);
        if (job.status === 'running') job.status = 'failed';
        finish(job.status);
      });

      child.on('close', (code, sig) => {
        job.exitCode = code ?? null;
        job.signal = sig || null;
        let status;
        if (job.status === 'timeout') status = 'timeout';
        else if (job.status === 'cancelled' || job.cancelRequested) status = 'cancelled';
        else status = code === 0 ? 'ok' : 'failed';
        finish(status);
      });
    });
  }

  function summaryOutput(job, budget) {
    if (job.chars <= 8192) return clipText(job.headBuf, budget);
    const marker = '\n…（中间省略，完整日志见日志文件）…\n';
    if (budget <= marker.length + 40) return clipText(job.headBuf + '\n…\n' + job.tailBuf, budget);
    const avail = budget - marker.length;
    const headLen = Math.floor(avail * 0.35);
    const tailLen = avail - headLen;
    return job.headBuf.slice(0, headLen) + marker + job.tailBuf.slice(-tailLen);
  }

  async function runManaged(kind, arg, ctx) {
    const info = INFO[kind];
    onlyKeys(arg, ['timeoutMs'], info.tool);
    const timeoutMs = parseTimeout(arg.timeoutMs);
    const plan = resolvePlan(kind);
    const preview = [
      `将执行${info.label}命令：${displayCommand(plan.argv)}`,
      `工作目录：${project}`,
      `超时：${timeoutMs}ms`,
      `来源：${plan.source}`,
      '说明：命令只来自服务端环境变量、项目根的 boethos.build.json 或内置自动检测（白名单 + shell:false），不接受模型传入的命令。',
    ].join('\n');
    if (typeof ctx?.confirm !== 'function') return { ok: false, text: '用户拒绝执行或后台无法确认' };
    const approved = await ctx.confirm(info.tool, preview, `即将在项目目录执行受控${info.label}命令（来源：${plan.source}）。构建/测试脚本会运行本机代码，请确认。`);
    ctx?.signal?.throwIfAborted?.();
    if (!approved) return { ok: false, text: '用户拒绝执行或后台无法确认' };

    const job = createJob({ tool: info.tool, argv: plan.argv, source: plan.source, timeoutMs });
    appendLog(job, `[boethos] tool=${info.tool} | source=${plan.source} | command=${job.command} | cwd=${project} | timeoutMs=${timeoutMs} | started=${new Date(job.startedAt).toISOString()}\n`);
    const spawnSpec = resolveSpawn(plan.argv);
    await launchJob(job, spawnSpec, timeoutMs, ctx?.signal);
    if (ctx?.signal?.aborted) {
      const err = new Error('已中止');
      err.name = 'AbortError';
      throw err;
    }

    const success = job.status === 'ok';
    let verdict;
    if (success) verdict = `${info.label}成功`;
    else if (job.status === 'timeout') verdict = `失败：${info.label}超时`;
    else if (job.status === 'cancelled') verdict = `失败：${info.label}已取消`;
    else verdict = `失败：${info.label}未通过`;

    const headerLines = [
      `${verdict} | jobId=${job.id} | 状态=${job.status} | exit=${job.exitCode ?? 'null'} | 耗时=${job.durationMs}ms`,
      `来源：${job.source}`,
      `命令：${job.command}`,
      `目录：${job.cwd}`,
      `日志：${job.logPath}`,
    ];
    if (job.spawnError) headerLines.push(`启动错误：${job.spawnError}`);
    if (job.logError) headerLines.push(`日志写入错误：${job.logError}`);
    const header = headerLines.join('\n') + '\n输出摘要：\n';
    const budget = Math.max(200, LIMIT - header.length - 20);
    const text = cap(header + summaryOutput(job, budget));
    const extra = {
      jobId: job.id,
      status: job.status,
      exitCode: job.exitCode,
      durationMs: job.durationMs,
      source: job.source,
      command: job.command,
      argv: [...job.argv],
      logPath: job.logPath,
    };
    return { ok: success, text, ...extra };
  }

  function detectProjectTool(arg) {
    onlyKeys(arg, [], 'detect_project');
    const info = inspectProject();
    let cfg = null;
    let cfgError = null;
    try { cfg = readConfig(); } catch (e) { cfgError = e.message; }
    const suggestions = {};
    for (const kind of KINDS) {
      try {
        const plan = resolvePlan(kind, info);
        suggestions[kind] = { argv: [...plan.argv], command: displayCommand(plan.argv), source: plan.source };
      } catch (e) {
        suggestions[kind] = { error: e.message };
      }
    }
    const hasConfig = cfg !== null && !cfgError;
    const configKeys = cfg ? Object.keys(cfg) : [];
    const envOverrides = KINDS.filter((k) => {
      const v = process.env[ENV_KEYS[k]];
      return typeof v === 'string' && v.trim() !== '';
    }).map((k) => ENV_KEYS[k]);

    const lines = [];
    lines.push(`项目根：${project}`);
    const primary = info.primary || 'unknown';
    lines.push(`项目类型：${primary}${info.types.length > 1 ? `（也检测到：${info.types.filter((t) => t !== primary).join(', ')}）` : ''}`);
    lines.push('检测信号：');
    if (info.types.length) {
      for (const t of info.types) lines.push(`- ${t}: ${(info.signals[t] || []).join(', ')}`);
    } else {
      lines.push('- 无已识别项目标记');
    }
    if (info.packageJsonError) lines.push(`注意：package.json 解析失败（${info.packageJsonError}）`);
    if (cfgError) lines.push(`boethos.build.json：解析失败（${cfgError}）`);
    else if (hasConfig) lines.push(`boethos.build.json：已配置（字段：${configKeys.length ? configKeys.join(', ') : '空对象'}）`);
    else lines.push('boethos.build.json：未配置');
    lines.push(`环境变量命令覆盖：${envOverrides.length ? envOverrides.join(', ') : '无'}`);
    lines.push('可用命令建议：');
    for (const kind of KINDS) {
      const s = suggestions[kind];
      if (s.error) lines.push(`- ${kind}: 无（${s.error}）`);
      else lines.push(`- ${kind}: ${s.command}（来源：${s.source}）`);
    }
    return {
      ok: true,
      text: cap(lines.join('\n')),
      project,
      type: primary,
      primary,
      types: info.types,
      signals: info.signals,
      hasConfig,
      configKeys,
      configError: cfgError,
      envOverrides,
      suggestions,
    };
  }

  function requireJob(jobId, tool) {
    if (typeof jobId !== 'string' || !jobId.trim()) throw new Error('缺少 jobId');
    const job = jobs.get(jobId);
    if (!job) throw new Error(`未找到任务：${jobId}（${tool} 只能访问本实例创建的任务）`);
    return job;
  }

  function readBuildLog(arg) {
    onlyKeys(arg, ['jobId', 'offset'], 'read_build_log');
    const job = requireJob(arg.jobId, 'read_build_log');
    const rawOffset = arg.offset === undefined || arg.offset === null ? 0 : arg.offset;
    if (typeof rawOffset !== 'number' || !Number.isSafeInteger(rawOffset) || rawOffset < 0) {
      throw new Error('offset 需为 ≥0 的整数');
    }
    let content;
    try { content = fs.readFileSync(job.logPath, 'utf8'); }
    catch (e) { throw new Error('无法读取日志文件：' + e.message); }
    const total = content.length;
    if (rawOffset > total) throw new Error(`offset ${rawOffset} 超出日志长度（共 ${total} 字符）`);
    const budget = LIMIT - 200;
    const page = content.slice(rawOffset, rawOffset + budget);
    const next = rawOffset + page.length;
    const hasMore = next < total;
    const header = `job ${job.id} | 状态=${job.status} | 日志偏移 ${rawOffset} | 总计 ${total} 字符${hasMore ? ` | 下一页 offset=${next}` : ' | 已到日志末尾'}\n`;
    const text = cap(header + page);
    return {
      ok: true,
      text,
      jobId: job.id,
      offset: rawOffset,
      nextOffset: next,
      total,
      hasMore,
      status: job.status,
    };
  }

  function jobSummary(job) {
    return {
      id: job.id,
      tool: job.tool,
      status: job.status,
      command: job.command,
      source: job.source,
      started: new Date(job.startedAt).toISOString(),
      startedAt: job.startedAt,
      durationMs: Math.max(0, (job.endedAt ?? Date.now()) - job.startedAt),
      exitCode: job.exitCode,
      logPath: job.logPath,
    };
  }

  function logTail(job, max) {
    try {
      const s = fs.readFileSync(job.logPath, 'utf8');
      return s.length <= max ? s : s.slice(-max);
    } catch {
      const s = job.tailBuf;
      return s.length <= max ? s : s.slice(-max);
    }
  }

  function getProcessStatus(arg) {
    onlyKeys(arg, ['jobId'], 'get_process_status');
    if (arg.jobId === undefined || arg.jobId === null || arg.jobId === '') {
      if (!jobs.size) return { ok: true, text: '本实例暂无任务。', jobs: [] };
      const list = [...jobs.values()].map(jobSummary);
      const lines = [`本实例任务（${list.length} 个）：`];
      for (const s of list) {
        lines.push(`${s.id} | ${s.status} | 命令=${s.command} | 开始=${s.started} | 耗时=${s.durationMs}ms | 工具=${s.tool} | 日志=${s.logPath}`);
      }
      return { ok: true, text: cap(lines.join('\n')), jobs: list };
    }
    if (typeof arg.jobId !== 'string') throw new Error('jobId 需为字符串');
    const job = requireJob(arg.jobId, 'get_process_status');
    const s = jobSummary(job);
    const lines = [
      `任务 ${job.id}`,
      `状态：${job.status}`,
      `工具：${job.tool}`,
      `命令：${job.command}`,
      `来源：${job.source}`,
      `工作目录：${job.cwd}`,
      `开始：${s.started}`,
      `耗时：${s.durationMs}ms`,
      `退出码：${job.exitCode ?? 'null'}`,
      `信号：${job.signal ?? 'null'}`,
      `超时：${job.timedOut ? '是' : '否'}`,
      `日志：${job.logPath}（${job.chars} 字符）`,
    ];
    if (job.spawnError) lines.push(`启动错误：${job.spawnError}`);
    if (job.logError) lines.push(`日志写入错误：${job.logError}`);
    const head = lines.join('\n') + '\n日志末尾：\n';
    const room = Math.max(200, LIMIT - head.length - 20);
    const text = cap(head + logTail(job, room));
    return {
      ok: true,
      text,
      job: s,
      jobId: job.id,
      status: job.status,
      exitCode: job.exitCode,
      durationMs: s.durationMs,
      logPath: job.logPath,
      command: job.command,
      source: job.source,
      tool: job.tool,
      started: s.started,
    };
  }

  function cancelBuild(arg) {
    onlyKeys(arg, ['jobId'], 'cancel_build');
    const job = requireJob(arg.jobId, 'cancel_build');
    if (job.status !== 'running') {
      return {
        ok: false,
        text: `失败：任务 ${job.id} 已结束（状态=${job.status}），无需取消`,
        jobId: job.id,
        status: job.status,
      };
    }
    job.cancelRequested = true;
    job.status = 'cancelled';
    if (!job.endedAt) job.endedAt = Date.now();
    job.durationMs = Math.max(0, job.endedAt - job.startedAt);
    if (job.timer) { clearTimeout(job.timer); job.timer = null; }
    appendLog(job, '\n[boethos] 收到取消请求，终止子进程树。\n');
    killTree(job);
    return {
      ok: true,
      text: `已取消任务 ${job.id}（状态=cancelled，子进程树已终止）`,
      jobId: job.id,
      status: 'cancelled',
    };
  }

  // ---------- 错误解析 ----------

  function parseStandaloneLocation(line) {
    const s = line.trim();
    if (!s || s.length > 400) return null;
    const m = s.match(/^(.+?):(\d+)(?::(\d+))?$/);
    if (!m) return null;
    const rawFile = m[1].trim();
    if (!rawFile || !/[.\\/]/.test(rawFile)) return null;
    if (/^(?:https?|ftp|node|data|webpack|vite):/i.test(rawFile)) return null;
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rawFile) && !/^file:\/\//i.test(rawFile)) return null;
    if (/\s/.test(rawFile) && !/^(?:[A-Za-z]:[\\/]|file:\/\/|\/)/i.test(rawFile)) return null;
    if (/^(?:at|if|for|while|return|throw|case|else|switch|catch)\b/.test(rawFile)) return null;
    const file = normalizeErrorFile(rawFile);
    if (!file || /^[A-Za-z][\w+.-]*:$/.test(file)) return null;
    return { file, line: Number(m[2]), column: m[3] ? Number(m[3]) : null };
  }

  function parseErrorText(input) {
    const rawText = String(input ?? '').replace(/\r\n?/g, '\n');
    const lines = rawText.split('\n');
    const errors = [];
    const seen = new Set();
    let uniqueCount = 0;

    function record(e) {
      const item = {
        kind: e.kind || 'error',
        severity: e.severity === 'warning' ? 'warning' : 'error',
        type: e.type || '',
        code: e.code || '',
        file: e.file ? normalizeErrorFile(e.file) : '',
        line: Number.isFinite(e.line) && e.line > 0 ? Math.trunc(e.line) : null,
        column: Number.isFinite(e.column) && e.column > 0 ? Math.trunc(e.column) : null,
        message: String(e.message ?? '').replace(/\s+/g, ' ').trim().slice(0, 400),
      };
      if (!item.file && !item.message) return null;
      const sig = [
        item.kind,
        item.file.toLowerCase().replace(/\\/g, '/'),
        item.line ?? '',
        item.column ?? '',
        item.code,
        item.type,
        item.message,
      ].join('|');
      if (seen.has(sig)) return null;
      seen.add(sig);
      uniqueCount++;
      if (errors.length < MAX_ERRORS) {
        errors.push(item);
        return item;
      }
      return null;
    }

    let pyFrames = [];
    let inPy = false;
    let pendingNode = null;
    let pendingLoc = null;

    const flushNode = () => {
      if (!pendingNode) return;
      const node = pendingNode;
      pendingNode = null;
      record(node);
    };

    const attachFrame = (line) => {
      if (!pendingNode) return;
      const m = line.match(/^\s*at\s+(?:async\s+)?(?:(.+?)\s+\()?([^()\s]+):(\d+):(\d+)\)?\s*$/);
      if (!m) return;
      const rawFile = m[2];
      if (/^(?:node:|internal\/)/i.test(rawFile)) return;
      if (!pendingNode.file || pendingNode.column == null) {
        pendingNode.file = normalizeErrorFile(rawFile);
        pendingNode.line = Number(m[3]);
        pendingNode.column = Number(m[4]);
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      const line = rawLine.replace(/\s+$/, '');
      if (!line.trim()) continue;

      // Node 栈帧：只挂在尚未落库的 node 错误上
      if (pendingNode && /^\s*at\s+/.test(line)) {
        attachFrame(line);
        continue;
      }

      if (/^\s*Traceback \(most recent call last\):\s*$/.test(line)) {
        flushNode();
        pyFrames = [];
        inPy = true;
        pendingLoc = null;
        continue;
      }

      const pyf = line.match(/^\s*File "([^"]+)", line (\d+)(?:, in (.+))?\s*$/);
      if (pyf) {
        flushNode();
        if (!inPy) { pyFrames = []; inPy = true; }
        pyFrames.push({ file: pyf[1], line: Number(pyf[2]), function: (pyf[3] || '').trim() });
        pendingLoc = null;
        continue;
      }

      if (inPy) {
        const pye = line.match(/^((?:[A-Za-z_][\w.]*)?(?:Error|Exception|Warning|Interrupt|Exit|Iteration))(?::\s*(.*))?$/);
        if (pye) {
          flushNode();
          const frame = pyFrames[pyFrames.length - 1] || null;
          const detail = (pye[2] || '').trim();
          record({
            kind: 'python',
            type: pye[1],
            code: '',
            file: frame?.file || '',
            line: frame?.line ?? null,
            column: null,
            severity: 'error',
            message: detail || pye[1],
          });
          pyFrames = [];
          inPy = false;
          pendingLoc = null;
          continue;
        }
        if (/^(?:During handling of the above exception|The above exception was the direct cause)/.test(line)) continue;
      }

      if (pendingNode) flushNode();

      // C# / MSBuild / TypeScript: file(line,col): error CSxxxx/TSxxxx: message
      const ms = line.match(/^\s*(.+?)\((\d+)(?:,(\d+))?\):\s*(error|warning)\s+(?:([A-Za-z]{1,5}\d+)\s*:\s*)?(.*)$/);
      if (ms) {
        const file = ms[1].trim();
        if (/[\\/.]/.test(file)) {
          const code = ms[5] || '';
          const ext = path.extname(file).toLowerCase();
          let kind = 'msbuild';
          if (/^TS/i.test(code)) kind = 'typescript';
          else if (/^CS/i.test(code)) kind = 'csharp';
          else if (['.c', '.h'].includes(ext)) kind = 'c';
          else if (['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx'].includes(ext)) kind = 'cpp';
          const message = (ms[6] || '').replace(/\s+\[[^\]]*\.(?:csproj|sln|vbproj|fsproj)\]\s*$/i, '').trim();
          record({
            kind,
            type: '',
            code,
            file,
            line: Number(ms[2]),
            column: ms[3] ? Number(ms[3]) : null,
            severity: ms[4] === 'warning' ? 'warning' : 'error',
            message,
          });
          pendingLoc = null;
          continue;
        }
      }

      // C/C++: file:line[:col]: error: message
      const cc = line.match(/^\s*(.+?):(\d+)(?::(\d+))?:\s*(fatal error|error):\s*(.*)$/);
      if (cc) {
        const file = cc[1].trim();
        if (/[\\/.]/.test(file)) {
          const ext = path.extname(file).toLowerCase();
          const kind = ['.c', '.h'].includes(ext) ? 'c' : 'cpp';
          record({
            kind,
            type: '',
            code: '',
            file,
            line: Number(cc[2]),
            column: cc[3] ? Number(cc[3]) : null,
            severity: 'error',
            message: (cc[5] || '').trim(),
          });
          pendingLoc = null;
          continue;
        }
      }

      // 单行 Node 错误: file:line:col: Error: message
      const ni = line.match(/^(.+?):(\d+):(\d+):\s*((?:[A-Z][\w$]*)?(?:Error|Exception))(?:\s*\[([A-Z0-9_]+)\])?:\s*(.*)$/);
      if (ni) {
        record({
          kind: 'node',
          type: ni[4],
          code: ni[5] || '',
          file: ni[1].trim(),
          line: Number(ni[2]),
          column: Number(ni[3]),
          severity: 'error',
          message: (ni[6] || '').trim(),
        });
        pendingLoc = null;
        continue;
      }

      // Node 错误头: SyntaxError: ... / TypeError [ERR_...]: ...
      const ne = line.match(/^(?:Uncaught\s+)?((?:[A-Z][\w$]*)?(?:Error|Exception))(?:\s*\[([A-Z0-9_]+)\])?:\s*(.*)$/);
      if (ne) {
        const baseLoc = pendingLoc && (i - pendingLoc.at) <= 10 ? pendingLoc : null;
        pendingLoc = null;
        pendingNode = {
          kind: 'node',
          type: ne[1],
          code: ne[2] || '',
          file: baseLoc?.file || '',
          line: baseLoc?.line ?? null,
          column: baseLoc?.column ?? null,
          severity: 'error',
          message: (ne[3] || '').trim(),
        };
        continue;
      }

      // 独立位置行（V8 错误头行，如 D:\proj\app.mjs:3 或 file:///...:3:11）
      const loc = parseStandaloneLocation(line);
      if (loc) pendingLoc = { ...loc, at: i };
    }
    flushNode();
    return { errors, total: uniqueCount };
  }

  function formatParsed(parsed, sourceLabel) {
    const { errors, total } = parsed;
    if (!errors.length) {
      return {
        text: `未解析到常见错误格式（支持 Node / Python / C# / MSBuild / C++ / TypeScript）${sourceLabel ? '；来源：' + sourceLabel : ''}`,
        errors: [],
        total: 0,
      };
    }
    const header = `解析到 ${total} 条错误${total > errors.length ? `（仅返回前 ${errors.length} 条）` : ''}${sourceLabel ? '；来源：' + sourceLabel : ''}\n`;
    let text = header;
    let shown = 0;
    for (let i = 0; i < errors.length; i++) {
      const e = errors[i];
      const loc = e.file
        ? `${e.file}${e.line != null ? ':' + e.line : ''}${e.column != null ? ':' + e.column : ''}`
        : '(未知位置)';
      const head = [e.type, e.code].filter(Boolean).join(' ');
      let desc = e.message || '';
      if (head && desc && desc !== head && !desc.startsWith(head + ':')) desc = `${head}: ${desc}`;
      else if (head && (!desc || desc === e.type)) desc = head;
      const row = `${i + 1}. [${e.kind}] ${loc} — ${e.severity === 'warning' ? 'warning ' : ''}${desc}\n`;
      if (text.length + row.length > LIMIT - 60) break;
      text += row;
      shown++;
    }
    if (shown < errors.length) text += `…其余 ${errors.length - shown} 条见 errors 字段\n`;
    return { text: cap(text), errors, total };
  }

  function parseErrorsTool(arg) {
    onlyKeys(arg, ['text', 'jobId'], 'parse_errors');
    let sourceText;
    let label;
    if (arg.text !== undefined) {
      if (typeof arg.text !== 'string') throw new Error('text 需为字符串');
      if (arg.text.length > MAX_TEXT_INPUT) {
        throw new Error(`text 最长 ${MAX_TEXT_INPUT} 字符（当前 ${arg.text.length}）`);
      }
      sourceText = arg.text;
      label = 'text';
    } else if (arg.jobId !== undefined) {
      if (typeof arg.jobId !== 'string' || !arg.jobId.trim()) throw new Error('jobId 需为非空字符串');
      const job = requireJob(arg.jobId, 'parse_errors');
      try { sourceText = fs.readFileSync(job.logPath, 'utf8'); }
      catch (e) { throw new Error('无法读取任务日志：' + e.message); }
      label = `job ${job.id}`;
    } else {
      throw new Error('需要 text 或 jobId');
    }
    if (!sourceText.trim()) {
      return { ok: true, text: '没有可解析的错误文本（输入为空）', errors: [], total: 0 };
    }
    const parsed = parseErrorText(sourceText);
    const formatted = formatParsed(parsed, label);
    return { ok: true, text: formatted.text, errors: formatted.errors, total: formatted.total };
  }

  async function execute(name, rawArg, ctx = {}) {
    try {
      ctx?.signal?.throwIfAborted?.();
      if (!defs.some((d) => d.name === name)) throw new Error('未注册的构建工具：' + name);
      const arg = parseArg(name, rawArg);
      switch (name) {
        case 'detect_project':
          return detectProjectTool(arg);
        case 'run_build_managed':
          return await runManaged('build', arg, ctx);
        case 'run_tests_managed':
          return await runManaged('test', arg, ctx);
        case 'run_lint':
          return await runManaged('lint', arg, ctx);
        case 'run_typecheck':
          return await runManaged('typecheck', arg, ctx);
        case 'parse_errors':
          return parseErrorsTool(arg);
        case 'read_build_log':
          return readBuildLog(arg);
        case 'get_process_status':
          return getProcessStatus(arg);
        case 'cancel_build':
          return cancelBuild(arg);
        default:
          throw new Error('未注册的构建工具：' + name);
      }
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      const msg = String((e && e.message) || e);
      return { ok: false, text: cap(msg.startsWith('失败：') ? msg : '失败：' + msg) };
    }
  }

  return { defs, execute, project };
}
