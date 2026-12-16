// code-analysis.mjs — Toolchain V1 模块 A：代码分析工具。
// 除 create_directory（write，必须 ctx.confirm）外全部只读；不执行任何命令。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ROOT, WORKSPACE } from './boethos-config.mjs';

const MAX_BYTES = 1024 * 1024;
const MAX_CHARS = 16_000_000;
const MAX_TEXT = 6000;
const MAX_WALK_ENTRIES = 10_000;

// 与 coding-tools 保持一致的“不可见/生成物”过滤；任何以 . 开头的名字都拒绝/跳过。
const skip = /^(?:\.|node_modules$|dist$|build$|out$|coverage$|vendor$|bin$|obj$|target$|tmp$|temp$|__pycache__$|venv$|secrets?$|credentials?\b|(?:api[-_]?)?keys?\b)/i;
// 关键词检索/符号扫描时跳过的生成型锁文件（它们不是源码）。
const lockFile = /^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|go\.sum|composer\.lock|Gemfile\.lock|Pipfile\.lock)$/i;

const textExt = /\.(?:[cm]?[jt]sx?|py|pyi|pyw|css|scss|sass|less|styl|html?|vue|svelte|astro|jsonc?|md|mdx|txt|toml|ya?ml|xml|svg|csv|tsv|sql|graphql|gql|proto|php|rb|swift|kt|kts|scala|groovy|gradle|go|rs|java|c|h|cc|cpp|cxx|hpp|hh|hxx|ipp|inl|cs|fs|fsx|vb|lua|gd|shader|glsl|hlsl|wgsl|sh|bash|zsh|ps1|psm1|psd1|bat|cmd|ini|cfg|conf|properties|dockerfile|makefile|cmake|mk|lock|csproj|fsproj|vbproj|sln|slnx|uproject|uplugin)$/i;
const specialText = /^(?:dockerfile|containerfile|makefile|gnumakefile|readme|license|licence|changelog|gemfile|rakefile|procfile|cmakelists\.txt|jenkinsfile|vagrantfile|justfile)$/i;
const isTextName = name => textExt.test(name) || specialText.test(name);
const isScanText = name => isTextName(name) && !lockFile.test(name);

const jsExt = /\.(?:[cm]?[jt]sx?)$/i;
const pyExt = /\.(?:py|pyi|pyw)$/i;
const csExt = /\.cs$/i;
const cppExt = /\.(?:c|h|cc|cpp|cxx|hpp|hh|hxx|ipp|inl)$/i;

const manifestNames = /^(?:package\.json|pyproject\.toml|setup\.py|setup\.cfg|requirements(?:[-_.\w]*)?\.txt|Pipfile|Cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|CMakeLists\.txt|Makefile|Dockerfile|composer\.json|Gemfile|tsconfig\.json|.*\.(?:csproj|fsproj|vbproj|sln|slnx|uproject|uplugin))$/i;

export const defs = [
  { name: 'list_directory', desc: '列出目录项（类型/大小/名称），跳过 .git、node_modules、dist、build、.secrets 等，最多 200 项', arg: '{"path":"."}', perm: 'read', risky: false, pack: 'project' },
  { name: 'glob_files', desc: '按通配符（* ? **）递归查找源码/文本文件，最多 100 条', arg: '{"pattern":"**/*.js","path":"."}', perm: 'read', risky: false, pack: 'project' },
  { name: 'search_regex', desc: '正则检索文本，输出 文件:行: 片段，最多 30 条；单文件 ≤1 MiB、总字符 ≤16M，超出报错', arg: '{"pattern":"foo\\s+bar","path":"."}', perm: 'read', risky: false, pack: 'project' },
  { name: 'read_many', desc: '一次读取最多 8 个文件，每个最多 120 行且 5000 字符，带行号', arg: '{"paths":["a.js","b.py"],"start":1,"end":120}', perm: 'read', risky: false, pack: 'project' },
  { name: 'file_info', desc: '文件大小、修改时间、编码/是否含 NUL、行数、sha256', arg: '{"path":"src/index.js"}', perm: 'read', risky: false, pack: 'project' },
  { name: 'create_directory', desc: '在项目内新建目录（已存在报错；需用户确认）', arg: '{"path":"newdir"}', perm: 'write', risky: true, pack: 'edit' },
  { name: 'get_symbols', desc: '启发式提取函数/类/接口/类型/导出（JS/TS/Python/C#/C++），输出行号与名称', arg: '{"path":"src/index.js"}', perm: 'read', risky: false, pack: 'project' },
  { name: 'find_symbol', desc: '按名称查找符号定义位置（class/function/def/interface/type 等），最多 40 条', arg: '{"name":"foo","path":"."}', perm: 'read', risky: false, pack: 'project' },
  { name: 'find_references', desc: '全项目查找名称出现位置，最多 40 条', arg: '{"name":"foo","path":"."}', perm: 'read', risky: false, pack: 'project' },
  { name: 'project_summary', desc: '按扩展名统计文件数/大小、顶层目录、检测 package.json/pyproject/csproj/go.mod 等并摘录关键信息', arg: '{"path":"."}', perm: 'read', risky: false, pack: 'project' },
  { name: 'dependency_graph', desc: '解析 JS/TS/Python 的 import/require/from 内部依赖边（最多 200 条），输出 a -> b', arg: '{"path":"."}', perm: 'read', risky: false, pack: 'project' },
];

// ---------- 通用纯函数 ----------
const inside = (root, p) => {
  const r = path.relative(root, p);
  return r === '' || (!path.isAbsolute(r) && r !== '..' && !r.startsWith('..' + path.sep));
};
function requireThat(test, message) { if (!test) throw new Error(message); }
const fail = message => ({ ok: false, text: clip('失败：' + message) });
const ok = text => ({ ok: true, text: clip(String(text)) });
const deny = () => ({ ok: false, text: '用户拒绝执行或后台无法确认' });
function clip(s, max = MAX_TEXT) {
  s = String(s);
  if (s.length <= max) return s;
  const note = '\n…（已截断）';
  return s.slice(0, max - note.length) + note;
}
const escapeRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fmtBytes = n => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`;
const short = (s, n = 160) => {
  s = String(s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
function splitLines(text) {
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}
function decodeUtf8(buf) {
  return new TextDecoder('utf-8', { fatal: true }).decode(buf);
}

function globToRegExp(pattern) {
  requireThat(typeof pattern === 'string' && pattern.length > 0 && pattern.length <= 256, '需要 1–256 字符的 pattern');
  requireThat(!/[\x00-\x1f]/.test(pattern), 'pattern 含控制字符');
  let g = pattern.replace(/\\/g, '/');
  if (g.startsWith('./')) g = g.slice(2);
  requireThat(!g.startsWith('/') && !/^[A-Za-z]:/.test(g), 'pattern 需要相对路径');
  requireThat(!g.split('/').some(part => part === '..' || part === ''), 'pattern 不允许包含 .. 或空段');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') { i++; re += '(?:[^/]+/)*'; }
        else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if ('\\^$.|+()[]{}'.includes(c)) re += '\\' + c;
    else re += c;
  }
  return new RegExp('^' + re + '$');
}

// ---------- 符号启发式提取 ----------
const JS_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'else', 'do', 'try', 'return', 'function', 'new', 'await', 'typeof', 'with', 'throw', 'delete', 'void', 'yield', 'case', 'default', 'super', 'this', 'import', 'export', 'class', 'const', 'let', 'var', 'for']);
const CS_KEYWORDS = new Set(['return', 'if', 'for', 'foreach', 'while', 'switch', 'catch', 'using', 'lock', 'throw', 'new', 'await', 'yield', 'else', 'do', 'try', 'fixed', 'checked', 'unchecked', 'var', 'when']);
const CPP_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'else', 'do', 'try', 'return', 'sizeof', 'new', 'delete', 'throw', 'using', 'typedef', 'namespace', 'template', 'static_assert', 'goto', 'case', 'default', 'co_return', 'co_await', 'co_yield', 'operator']);

function langOf(file) {
  if (jsExt.test(file)) return 'js';
  if (pyExt.test(file)) return 'py';
  if (csExt.test(file)) return 'cs';
  if (cppExt.test(file)) return 'cpp';
  return null;
}

function extractSymbols(text, lang) {
  const out = [];
  const seen = new Set();
  const add = (line, kind, name) => {
    const key = `${line}:${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ line, kind, name });
  };
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (!t) continue;
    const ln = i + 1;
    let m;
    if (lang === 'js') {
      if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) continue;
      const exported = /^export\s+/.test(t);
      if ((m = t.match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*\(/))) { add(ln, exported ? 'export function' : 'function', m[1]); continue; }
      if ((m = t.match(/^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/))) { add(ln, exported ? 'export class' : 'class', m[1]); continue; }
      if ((m = t.match(/^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/))) { add(ln, exported ? 'export interface' : 'interface', m[1]); continue; }
      if ((m = t.match(/^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^=]*>)?\s*=/))) { add(ln, exported ? 'export type' : 'type', m[1]); continue; }
      if ((m = t.match(/^(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/))) { add(ln, exported ? 'export enum' : 'enum', m[1]); continue; }
      if ((m = t.match(/^(?:export\s+)?(?:declare\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/))) {
        const rest = t.slice(m[0].length - 1);
        const isFn = /^=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/.test(rest);
        add(ln, (exported ? 'export ' : '') + (isFn ? 'function' : m[1]), m[2]);
        continue;
      }
      if ((m = t.match(/^(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/))) { add(ln, 'export', m[1]); continue; }
      if (raw.length > t.length && !t.startsWith('.')) {
        const mm = t.match(/^(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?#?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^={]+)?\{/);
        if (mm && mm[1] === 'constructor') add(ln, 'constructor', 'constructor');
        else if (mm && !JS_KEYWORDS.has(mm[1])) add(ln, 'method', mm[1]);
      }
    } else if (lang === 'py') {
      if (t.startsWith('#')) continue;
      if ((m = t.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/))) { add(ln, raw.length > t.length ? 'method' : 'function', m[1]); continue; }
      if ((m = t.match(/^class\s+([A-Za-z_]\w*)/))) { add(ln, 'class', m[1]); continue; }
    } else if (lang === 'cs') {
      if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) continue;
      if ((m = t.match(/^(?:(?:public|private|protected|internal|static|abstract|sealed|partial|readonly|unsafe|new|file)\s+)*(class|interface|struct|enum|record(?:\s+(?:struct|class))?)\s+([A-Za-z_]\w*)/))) {
        add(ln, m[1].replace(/\s+/g, ' '), m[2]);
        continue;
      }
      if ((m = t.match(/^(?:(?:public|private|protected|internal|static|virtual|override|async|sealed|abstract|extern|unsafe|new|partial)\s+)+(?:[\w<>\[\],.?]+\s+)+([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?:\{|=>)/))) {
        if (!CS_KEYWORDS.has(m[1])) add(ln, 'method', m[1]);
        continue;
      }
    } else if (lang === 'cpp') {
      if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) continue;
      if ((m = t.match(/^(?:class|struct|enum(?:\s+class)?|union)\s+([A-Za-z_]\w*)/))) { add(ln, 'type', m[1]); continue; }
      if ((m = t.match(/^(?:template\s*<[^>]*>\s*)?(?:[\w:<>,*&~]+\s+)+([A-Za-z_~]\w*)\s*\([^;{}]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?:final\s*)?(?:\{|;)/))) {
        if (!CPP_KEYWORDS.has(m[1])) add(ln, 'function', m[1]);
      }
    }
  }
  return out;
}

// ---------- 配置摘要 ----------
function readManifestText(full) {
  try {
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const buf = fs.readFileSync(full);
    if (buf.includes(0)) return null;
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch { return null; }
}

function summarizeManifest(full, name) {
  const base = name.toLowerCase();
  const text = readManifestText(full);
  if (text === null) return '（无法读取或超过 1 MiB）';
  const t = text.replace(/^\uFEFF/, '');
  try {
    if (base === 'package.json' || base === 'composer.json') {
      const pkg = JSON.parse(t);
      if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return '（JSON 不是对象）';
      const bits = [];
      for (const k of ['name', 'version', 'type', 'main', 'packageManager']) {
        if (pkg[k] !== undefined && pkg[k] !== null && typeof pkg[k] !== 'object') bits.push(`${k}=${short(pkg[k], 40)}`);
      }
      if (pkg.scripts && typeof pkg.scripts === 'object') {
        const keys = Object.keys(pkg.scripts);
        if (keys.length) bits.push(`scripts(${keys.length})=${keys.slice(0, 10).join(',')}${keys.length > 10 ? '…' : ''}`);
      }
      for (const k of ['dependencies', 'devDependencies', 'require', 'require-dev']) {
        if (pkg[k] && typeof pkg[k] === 'object') {
          const keys = Object.keys(pkg[k]);
          if (keys.length) bits.push(`${k}(${keys.length})=${keys.slice(0, 8).join(',')}${keys.length > 8 ? '…' : ''}`);
        }
      }
      return bits.join('；') || '已检测';
    }
    if (base.endsWith('.csproj') || base.endsWith('.fsproj') || base.endsWith('.vbproj')) {
      const bits = [];
      const sdk = t.match(/<Project[^>]*\bSdk="([^"]+)"/);
      if (sdk) bits.push(`Sdk=${sdk[1]}`);
      for (const tag of ['TargetFramework', 'TargetFrameworks', 'OutputType', 'RootNamespace', 'AssemblyName']) {
        const m = t.match(new RegExp(`<${tag}>\\s*([^<]+?)\\s*</${tag}>`));
        if (m) bits.push(`${tag}=${short(m[1], 60)}`);
      }
      const refs = [...t.matchAll(/<PackageReference\s+Include="([^"]+)"/g)].map(m => m[1]);
      if (refs.length) bits.push(`PackageReference(${refs.length})=${refs.slice(0, 6).join(',')}${refs.length > 6 ? '…' : ''}`);
      return bits.join('；') || '已检测';
    }
    if (base === 'pyproject.toml') {
      const info = {};
      let section = '';
      let inDeps = false;
      let depCount = 0;
      for (const raw of t.split(/\r?\n/)) {
        const line = raw.trim();
        const sec = line.match(/^\[([^\]]+)\]/);
        if (sec) { section = sec[1].trim(); inDeps = false; continue; }
        if (section === 'project' || section === 'tool.poetry') {
          const kv = line.match(/^(name|version|requires-python)\s*=\s*["']([^"']*)["']/);
          if (kv && info[kv[1]] === undefined) info[kv[1]] = kv[2];
        }
        if (section === 'build-system') {
          const b = line.match(/^build-backend\s*=\s*["']([^"']+)["']/);
          if (b) info.backend = b[1];
        }
        if (section === 'project') {
          if (/^dependencies\s*=\s*\[/.test(line)) inDeps = true;
          if (inDeps) {
            depCount += (line.replace(/^dependencies\s*=\s*\[/, '[').match(/["'][^"']+["']/g) || []).length;
            if (line.includes(']')) inDeps = false;
          }
        }
      }
      const bits = [];
      if (info.name) bits.push(`name=${info.name}`);
      if (info.version) bits.push(`version=${info.version}`);
      if (info['requires-python']) bits.push(`requires-python=${info['requires-python']}`);
      if (info.backend) bits.push(`build-backend=${info.backend}`);
      if (depCount) bits.push(`dependencies=${depCount}`);
      return bits.join('；') || '已检测';
    }
    if (base === 'go.mod') {
      const mod = t.match(/^\s*module\s+(\S+)/m);
      const go = t.match(/^\s*go\s+(\S+)/m);
      let reqs = 0;
      let inBlock = false;
      for (const line of t.split(/\r?\n/)) {
        const s = line.trim();
        if (/^require\s*\($/.test(s)) { inBlock = true; continue; }
        if (inBlock) {
          if (s === ')') { inBlock = false; continue; }
          if (s && !s.startsWith('//')) reqs++;
          continue;
        }
        if (/^require\s+\S+\s+v/.test(s)) reqs++;
      }
      const bits = [];
      if (mod) bits.push(`module=${mod[1]}`);
      if (go) bits.push(`go=${go[1]}`);
      if (reqs) bits.push(`requires=${reqs}`);
      return bits.join('；') || '已检测';
    }
    if (base === 'cargo.toml') {
      const info = {};
      let section = '';
      let deps = 0;
      for (const raw of t.split(/\r?\n/)) {
        const line = raw.trim();
        const sec = line.match(/^\[([^\]]+)\]/);
        if (sec) { section = sec[1].trim(); continue; }
        if (section === 'package') {
          const kv = line.match(/^(name|version|edition)\s*=\s*["']([^"']*)["']/);
          if (kv && info[kv[1]] === undefined) info[kv[1]] = kv[2];
        }
        if (section === 'dependencies' || section === 'dev-dependencies') {
          if (/^[A-Za-z0-9_-]+\s*=/.test(line)) deps++;
        }
      }
      const bits = [];
      if (info.name) bits.push(`name=${info.name}`);
      if (info.version) bits.push(`version=${info.version}`);
      if (info.edition) bits.push(`edition=${info.edition}`);
      if (deps) bits.push(`dependencies=${deps}`);
      return bits.join('；') || '已检测';
    }
    if (base === 'pom.xml') {
      const bits = [];
      const g = t.match(/<groupId>\s*([^<]+?)\s*<\/groupId>/);
      const a = t.match(/<artifactId>\s*([^<]+?)\s*<\/artifactId>/);
      const v = t.match(/<version>\s*([^<]+?)\s*<\/version>/);
      if (g) bits.push(`groupId=${g[1]}`);
      if (a) bits.push(`artifactId=${a[1]}`);
      if (v) bits.push(`version=${v[1]}`);
      const deps = (t.match(/<dependency>/g) || []).length;
      if (deps) bits.push(`dependencies=${deps}`);
      return bits.join('；') || '已检测';
    }
    if (/^requirements(?:[-_.\w]*)?\.txt$/i.test(base)) {
      const lines = t.split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#') && !s.startsWith('-'));
      const names = lines.map(l => l.split(/[<>=!~;\s\[]/)[0]).filter(Boolean);
      return `依赖 ${names.length} 个${names.length ? '：' + names.slice(0, 8).join(', ') + (names.length > 8 ? '…' : '') : ''}`;
    }
    if (base === 'setup.py' || base === 'setup.cfg') {
      const name = t.match(/\bname\s*=\s*["']([^"']+)["']/);
      const version = t.match(/\bversion\s*=\s*["']([^"']+)["']/);
      const bits = [];
      if (name) bits.push(`name=${name[1]}`);
      if (version) bits.push(`version=${version[1]}`);
      return bits.join('；') || '已检测';
    }
    if (base === 'tsconfig.json') {
      const bits = [];
      const target = t.match(/"target"\s*:\s*"([^"]+)"/);
      const mod = t.match(/"module"\s*:\s*"([^"]+)"/);
      if (target) bits.push(`target=${target[1]}`);
      if (mod) bits.push(`module=${mod[1]}`);
      return bits.join('；') || '已检测';
    }
    if (base.endsWith('.uproject') || base.endsWith('.uplugin')) {
      try {
        const u = JSON.parse(t);
        const bits = [];
        if (u.EngineAssociation) bits.push(`EngineAssociation=${u.EngineAssociation}`);
        if (Array.isArray(u.Modules)) bits.push(`Modules=${u.Modules.map(m => m && m.Name).filter(Boolean).slice(0, 6).join(',')}`);
        if (Array.isArray(u.Plugins)) bits.push(`Plugins=${u.Plugins.length}`);
        return bits.join('；') || '已检测';
      } catch { return '（JSON 解析失败）'; }
    }
    if (base.endsWith('.sln') || base.endsWith('.slnx')) {
      const n = (t.match(/^Project\(/gm) || []).length;
      return n ? `Project 条目 ${n}` : '已检测';
    }
    if (base === 'cmakelists.txt') {
      const m = t.match(/\bproject\s*\(\s*([A-Za-z0-9_.-]+)/i);
      return m ? `project=${m[1]}` : '已检测';
    }
    if (base === 'gemfile') {
      const n = (t.match(/^\s*gem\s+/gm) || []).length;
      return n ? `gem ${n} 个` : '已检测';
    }
    return '已检测';
  } catch {
    return '（解析失败）';
  }
}

// ---------- defs 创建 ----------
export function createTools({ root = process.env.BOETHOS_PROJECT_ROOT || ROOT, workspace = WORKSPACE } = {}) {
  requireThat(typeof root === 'string' && root.trim().length > 0, '缺少项目根目录');
  let project;
  try { project = fs.realpathSync(root); } catch { throw new Error('项目根目录不存在：' + root); }
  requireThat(fs.statSync(project).isDirectory(), '项目根目录不是目录');
  requireThat(!project.split(path.sep).some(part => /^\.(?:secrets|git)$/i.test(part)), '项目根目录不能位于 .git 或 .secrets 内');
  void workspace; // 契约兼容：保留参数，路径边界以 realpath 后的 root 为准。

  const rel = p => path.relative(project, p).split(path.sep).join('/') || '.';

  function resolve(input, kind = 'any') {
    requireThat(typeof input === 'string' && input.length > 0 && input.length <= 2000, '缺少有效路径');
    requireThat(!/[\x00-\x1f]/.test(input), '路径含控制字符');
    requireThat(!input.split(/[\\/]+/).includes('..'), '路径不允许包含 ..');
    const p = path.resolve(project, input);
    requireThat(inside(project, p), '路径超出项目目录');
    const parts = path.relative(project, p).split(path.sep).filter(Boolean);
    let current = project;
    for (const part of parts) {
      requireThat(!skip.test(part) && !/[:*?<>|"\\/]|[. ]$/.test(part), `不支持该路径组件：${part}`);
      current = path.join(current, part);
      let st;
      try { st = fs.lstatSync(current); } catch (e) {
        if (kind === 'create' && e.code === 'ENOENT') continue;
        if (kind === 'create' && e.code === 'ENOTDIR') throw new Error(`父级不是目录：${rel(path.dirname(current))}`);
        throw new Error(`路径不存在：${rel(p)}`);
      }
      requireThat(!st.isSymbolicLink(), '不跟随符号链接或目录联接');
      requireThat(inside(project, fs.realpathSync(current)), '路径越出项目目录');
    }
    if (kind === 'create') return p;
    const st = fs.lstatSync(p);
    requireThat(!st.isSymbolicLink(), '不跟随符号链接或目录联接');
    if (kind === 'dir') requireThat(st.isDirectory(), `需要目录：${rel(p)}`);
    if (kind === 'file') requireThat(st.isFile(), `需要文件：${rel(p)}`);
    return p;
  }

  // 递归遍历（跳过符号链接/联接与排除目录）；按名排序保证输出稳定。
  function* walk(dir) {
    const stack = [dir];
    let count = 0;
    while (stack.length) {
      const at = stack.pop();
      let entries;
      try { entries = fs.readdirSync(at, { withFileTypes: true }); } catch { continue; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const dirs = [];
      for (const entry of entries) {
        if (entry.isSymbolicLink() || skip.test(entry.name)) continue;
        if (++count > MAX_WALK_ENTRIES) throw new Error(`目录项超过 ${MAX_WALK_ENTRIES} 个，请缩小范围或指定子目录`);
        const full = path.join(at, entry.name);
        if (entry.isDirectory()) dirs.push(full);
        else if (entry.isFile()) yield { path: full, name: entry.name, dir: at };
      }
      // 反向压栈，保证弹出时按目录名升序深度优先遍历。
      for (let i = dirs.length - 1; i >= 0; i--) stack.push(dirs[i]);
    }
  }

  function readSource(full) {
    const st = fs.lstatSync(full);
    requireThat(st.isFile() && !st.isSymbolicLink(), '需要普通文件');
    requireThat(st.size <= MAX_BYTES, `文件超过 1 MiB（${st.size} 字节）`);
    const buf = fs.readFileSync(full);
    requireThat(!buf.includes(0), '不是 UTF-8 文本（含 NUL 字节）');
    let text;
    try { text = decodeUtf8(buf); } catch { throw new Error('不是有效的 UTF-8 文本'); }
    return { text, size: buf.length };
  }

  function* scanText(base) {
    const st = fs.lstatSync(base);
    if (st.isFile()) { yield { path: base, name: path.basename(base), dir: path.dirname(base) }; return; }
    for (const f of walk(base)) if (isScanText(f.name)) yield f;
  }

  function toInt(v, low, high, name) {
    requireThat(typeof v === 'number' && Number.isSafeInteger(v) && v >= low && v <= high, `${name} 需要 ${low}–${high} 的整数`);
    return v;
  }

  // ---------- 1) list_directory ----------
  function listDirectory(arg) {
    const p = resolve(arg.path ?? '.', 'dir');
    const entries = fs.readdirSync(p, { withFileTypes: true })
      .filter(e => !e.isSymbolicLink() && !skip.test(e.name))
      .sort((a, b) => (Number(b.isDirectory()) - Number(a.isDirectory())) || a.name.localeCompare(b.name));
    const total = entries.length;
    const shown = entries.slice(0, 200);
    const lines = [`目录：${rel(p)}（共 ${total} 项${total > 200 ? '，仅显示前 200 项' : ''}）`];
    for (const e of shown) {
      if (e.isDirectory()) lines.push(`[DIR]  ${e.name}/`);
      else if (e.isFile()) {
        let size = 0;
        try { size = fs.lstatSync(path.join(p, e.name)).size; } catch { /* 忽略单个 stat 失败 */ }
        lines.push(`[FILE] ${size} B  ${e.name}`);
      } else lines.push(`[OTHER] ${e.name}`);
    }
    if (!shown.length) lines.push('（空目录）');
    return ok(lines.join('\n'));
  }

  // ---------- 2) glob_files ----------
  function globFiles(arg) {
    const re = globToRegExp(arg.pattern);
    const base = resolve(arg.path ?? '.', 'dir');
    const matches = [];
    for (const f of walk(base)) {
      if (!isTextName(f.name)) continue;
      const sub = path.relative(base, f.path).split(path.sep).join('/');
      if (re.test(sub)) {
        matches.push(rel(f.path));
        if (matches.length > 100) break;
      }
    }
    matches.sort();
    const truncated = matches.length > 100;
    const shown = matches.slice(0, 100);
    const label = `pattern=${arg.pattern}，基准=${rel(base)}`;
    if (!shown.length) return ok(`无匹配文件（${label}）`);
    return ok(`通配符匹配 ${shown.length} 条${truncated ? '（已达 100 条上限）' : ''}（${label}）：\n` + shown.join('\n'));
  }

  // ---------- 3) search_regex ----------
  function searchRegex(arg) {
    requireThat(typeof arg.pattern === 'string' && arg.pattern.length > 0 && arg.pattern.length <= 512, '需要 1–512 字符的 pattern');
    let re;
    try { re = new RegExp(arg.pattern); } catch (e) { throw new Error('非法正则表达式：' + e.message); }
    const base = resolve(arg.path ?? '.', 'any');
    const isSingle = fs.lstatSync(base).isFile();
    const hits = [];
    let chars = 0, skipped = 0, truncated = false;
    for (const f of scanText(base)) {
      let text;
      try { text = readSource(f.path).text; } catch (e) {
        if (isSingle || /超过 1 MiB/.test(e.message)) throw e;
        skipped++;
        continue;
      }
      chars += text.length;
      requireThat(chars <= MAX_CHARS, '检索范围超过 1600 万字符，请缩小目录');
      const lines = splitLines(text);
      for (let i = 0; i < lines.length; i++) {
        const m = re.exec(lines[i]);
        if (!m) continue;
        const start = Math.max(0, m.index - 60);
        hits.push(`${rel(f.path)}:${i + 1}: ${lines[i].slice(start, start + 180)}`);
        if (hits.length >= 30) { truncated = true; break; }
      }
      if (truncated) break;
    }
    const info = skipped ? `（跳过 ${skipped} 个二进制/非 UTF-8 文件）` : '';
    if (!hits.length) return ok(`无匹配${info}`);
    return ok(`命中 ${hits.length} 条${truncated ? '（已达 30 条上限，可能不完整）' : ''}${info}：\n` + hits.join('\n'));
  }

  // ---------- 4) read_many ----------
  function readMany(arg) {
    requireThat(Array.isArray(arg.paths) && arg.paths.length >= 1 && arg.paths.length <= 8, '需要 1–8 个 paths');
    const start = arg.start === undefined ? 1 : toInt(arg.start, 1, 10_000_000, 'start');
    const end = arg.end === undefined ? start + 119 : toInt(arg.end, start, 10_000_000, 'end');
    const targets = arg.paths.map(p => resolve(p, 'file'));
    const sections = [];
    for (const full of targets) {
      const { text } = readSource(full);
      const lines = splitLines(text);
      const n = lines.length;
      const target = rel(full);
      if (!n) { sections.push(`=== ${target}（空文件）===`); continue; }
      if (start > n) throw new Error(`起始行 ${start} 超过 ${target} 的行数 ${n}`);
      const last = Math.min(end, n, start + 119);
      let joined = '';
      let shown = 0;
      let cut = false;
      for (let i = start - 1; i < last; i++) {
        const row = `${i + 1}: ${lines[i]}`;
        const next = joined ? joined + '\n' + row : row;
        if (next.length > 5000) {
          const remain = 5000 - (joined ? joined.length + 1 : 0);
          if (remain > 12) {
            joined += (joined ? '\n' : '') + row.slice(0, remain - 1) + '…';
            shown++;
          }
          cut = true;
          break;
        }
        joined = next;
        shown++;
      }
      const notes = [];
      if (n > start + 119 && last === start + 119) notes.push('最多显示 120 行');
      if (cut) notes.push('达到 5000 字符上限');
      const range = shown ? `${start}–${start + shown - 1}/${n}` : `空`;
      sections.push(`=== ${target}（${range}）${notes.length ? ' [' + notes.join('；') + ']' : ''} ===\n${joined}`);
    }
    return ok(sections.join('\n\n'));
  }

  // ---------- 5) file_info ----------
  function fileInfo(arg) {
    const full = resolve(arg.path, 'file');
    const st = fs.lstatSync(full);
    requireThat(st.size <= MAX_BYTES, `文件超过 1 MiB（${st.size} 字节）`);
    const buf = fs.readFileSync(full);
    const sha = createHash('sha256').update(buf).digest('hex');
    const hasNul = buf.includes(0);
    let encoding = 'utf-8';
    let text = null;
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      encoding = 'utf-8 (BOM)';
      try { text = decodeUtf8(buf); } catch { encoding = '非 UTF-8 文本'; }
    } else if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      encoding = 'utf-16le';
      try { text = new TextDecoder('utf-16le', { fatal: true }).decode(buf); } catch { /* 保持 encoding */ }
    } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
      encoding = 'utf-16be';
      try { text = new TextDecoder('utf-16be', { fatal: true }).decode(buf); } catch { /* 保持 encoding */ }
    } else if (hasNul) {
      encoding = '二进制/含 NUL';
    } else {
      try { text = decodeUtf8(buf); } catch { encoding = '非 UTF-8 文本'; }
    }
    const lines = text === null ? null : splitLines(text).length;
    return ok([
      `文件：${rel(full)}`,
      `大小：${st.size} 字节（${fmtBytes(st.size)}）`,
      `修改时间：${st.mtime.toISOString()}`,
      `编码：${encoding}`,
      `含 NUL：${hasNul ? '是' : '否'}`,
      `行数：${lines === null ? '不适用（非 UTF-8/二进制）' : lines}`,
      `SHA256：${sha}`,
    ].join('\n'));
  }

  // ---------- 6) create_directory ----------
  async function createDirectory(arg, ctx) {
    const p = resolve(arg.path, 'create');
    requireThat(!fs.existsSync(p), '目录已存在');
    const target = rel(p);
    const { confirm, signal } = ctx;
    if (typeof confirm !== 'function') return deny();
    if (!confirm) return deny();
    const approved = await confirm('create_directory', `新建目录：${target}`, `仅在项目目录 ${project} 内创建空目录 ${target}，不写入任何文件。`);
    if (!approved) return deny();
    signal?.throwIfAborted();
    requireThat(!fs.existsSync(p), '目录已存在');
    fs.mkdirSync(p, { recursive: true });
    const st = fs.lstatSync(p);
    requireThat(st.isDirectory() && !st.isSymbolicLink(), '创建后校验失败');
    requireThat(inside(project, fs.realpathSync(p)), '创建后校验越界');
    return ok(`已创建目录 ${target}`);
  }

  // ---------- 7) get_symbols ----------
  function getSymbols(arg) {
    const full = resolve(arg.path, 'file');
    const lang = langOf(full);
    requireThat(lang, `仅支持 JS/TS、Python、C#、C++ 源码文件：${rel(full)}`);
    const { text } = readSource(full);
    const symbols = extractSymbols(text, lang);
    const label = rel(full);
    if (!symbols.length) return ok(`未提取到符号：${label}`);
    const total = symbols.length;
    const shown = symbols.slice(0, 500);
    const rows = shown.map(s => `${s.line}: ${s.kind} ${s.name}`);
    const suffix = total > shown.length ? `\n…仅显示前 ${shown.length} 个（共 ${total} 个）` : '';
    return ok(`符号（${total} 个）：${label}\n` + rows.join('\n') + suffix);
  }

  // ---------- 8) find_symbol ----------
  function findSymbol(arg) {
    const name = arg.name;
    requireThat(typeof name === 'string' && name.length > 0 && name.length <= 128 && /^[A-Za-z_$][\w$]*$/.test(name), 'name 需要 1–128 字符的标识符（字母/数字/_/$）');
    const base = resolve(arg.path ?? '.', 'any');
    const hits = [];
    let chars = 0, skipped = 0, truncated = false;
    for (const f of scanText(base)) {
      const lang = langOf(f.name);
      if (!lang) continue;
      let text;
      try { text = readSource(f.path).text; } catch { skipped++; continue; }
      chars += text.length;
      requireThat(chars <= MAX_CHARS, '检索范围超过 1600 万字符，请缩小目录');
      for (const s of extractSymbols(text, lang)) {
        if (s.name !== name) continue;
        hits.push(`${rel(f.path)}:${s.line}: ${s.kind} ${s.name}`);
        if (hits.length >= 40) { truncated = true; break; }
      }
      if (truncated) break;
    }
    const info = skipped ? `（跳过 ${skipped} 个不可读/超限文件）` : '';
    if (!hits.length) return ok(`未找到符号“${name}”的定义${info}`);
    return ok(`定义位置 ${hits.length} 条${truncated ? '（已达 40 条上限，可能不完整）' : ''}${info}：\n` + hits.join('\n'));
  }

  // ---------- 9) find_references ----------
  function findReferences(arg) {
    const name = arg.name;
    requireThat(typeof name === 'string' && name.length > 0 && name.length <= 200 && !/[\x00-\x1f]/.test(name), '需要 1–200 字符的 name');
    const isIdent = /^[A-Za-z_$][\w$]*$/.test(name);
    const re = new RegExp(isIdent ? `(?<![A-Za-z0-9_$])${escapeRe(name)}(?![A-Za-z0-9_$])` : escapeRe(name));
    const base = resolve(arg.path ?? '.', 'any');
    const isSingle = fs.lstatSync(base).isFile();
    const hits = [];
    let chars = 0, skipped = 0, truncated = false;
    for (const f of scanText(base)) {
      let text;
      try { text = readSource(f.path).text; } catch (e) {
        if (isSingle) throw e;
        skipped++;
        continue;
      }
      chars += text.length;
      requireThat(chars <= MAX_CHARS, '检索范围超过 1600 万字符，请缩小目录');
      const lines = splitLines(text);
      for (let i = 0; i < lines.length; i++) {
        const m = re.exec(lines[i]);
        if (!m) continue;
        const from = Math.max(0, m.index - 50);
        hits.push(`${rel(f.path)}:${i + 1}: ${lines[i].slice(from, m.index + m[0].length + 90)}`);
        if (hits.length >= 40) { truncated = true; break; }
      }
      if (truncated) break;
    }
    const info = skipped ? `（跳过 ${skipped} 个不可读/超限文件）` : '';
    if (!hits.length) return ok(`未找到“${name}”的引用${info}`);
    return ok(`引用位置 ${hits.length} 条${truncated ? '（已达 40 条上限，可能不完整）' : ''}${info}：\n` + hits.join('\n'));
  }

  // ---------- 10) project_summary ----------
  function projectSummary(arg) {
    const base = resolve(arg.path ?? '.', 'dir');
    const files = [];
    const byExt = new Map();
    const manifests = [];
    let totalBytes = 0;
    let truncated = false;
    for (const f of walk(base)) {
      if (files.length >= 5000) { truncated = true; break; }
      let size = 0;
      try { size = fs.lstatSync(f.path).size; } catch { /* 忽略 */ }
      files.push(f);
      totalBytes += size;
      const ext = path.extname(f.name).toLowerCase() || '(无扩展名)';
      const row = byExt.get(ext) || { count: 0, bytes: 0 };
      row.count++; row.bytes += size;
      byExt.set(ext, row);
      if (manifestNames.test(f.name) && !lockFile.test(f.name)) manifests.push(f);
    }
    manifests.sort((a, b) => {
      const da = rel(a.path).split('/').length;
      const db = rel(b.path).split('/').length;
      return da - db || rel(a.path).localeCompare(rel(b.path));
    });
    const topDirs = fs.readdirSync(base, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.isSymbolicLink() && !skip.test(e.name))
      .map(e => e.name)
      .sort((a, b) => a.localeCompare(b));
    const lines = [];
    lines.push(`项目摘要：${rel(base)}`);
    lines.push(`文件：${files.length}${truncated ? '+' : ''} 个，共 ${fmtBytes(totalBytes)}`);
    const extRows = [...byExt.entries()].sort((a, b) => b[1].bytes - a[1].bytes || a[0].localeCompare(b[0])).slice(0, 15);
    lines.push('按扩展名（按大小排序，前 15）：');
    if (!extRows.length) lines.push('  （无文件）');
    for (const [ext, st] of extRows) lines.push(`  ${ext}: ${st.count} 个 / ${fmtBytes(st.bytes)}`);
    lines.push(`顶层目录：${topDirs.length ? topDirs.slice(0, 40).join(', ') + (topDirs.length > 40 ? '…' : '') : '（无）'}`);
    lines.push('项目配置：');
    if (!manifests.length) lines.push('  （未检测到 package.json / pyproject.toml / *.csproj / go.mod 等）');
    for (const m of manifests.slice(0, 12)) lines.push(`  ${rel(m.path)}：${short(summarizeManifest(m.path, m.name), 320)}`);
    if (manifests.length > 12) lines.push(`  …还有 ${manifests.length - 12} 个配置文件未展示`);
    if (truncated) lines.push('（文件数超过 5000，仅统计前 5000 个）');
    return ok(lines.join('\n'));
  }

  // ---------- 11) dependency_graph ----------
  function existingProjectFile(abs) {
    if (!inside(project, abs)) return null;
    try {
      const st = fs.lstatSync(abs);
      if (!st.isFile() || st.isSymbolicLink()) return null;
      const real = fs.realpathSync(abs);
      return inside(project, real) ? real : null;
    } catch { return null; }
  }
  function resolveJsImport(fromFile, spec) {
    const clean = spec.split(/[?#]/)[0];
    if (!clean || (!clean.startsWith('./') && !clean.startsWith('../'))) return null;
    const target = path.resolve(path.dirname(fromFile), clean);
    if (!inside(project, target)) return null;
    const exts = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.json'];
    const candidates = [];
    const ext = path.extname(target);
    if (ext) {
      candidates.push(target);
      if (/^\.(?:js|jsx|mjs|cjs)$/i.test(ext)) {
        const stem = target.slice(0, -ext.length);
        candidates.push(stem + '.ts', stem + '.tsx', stem + '.mts', stem + '.cts');
      }
    } else {
      for (const e of exts) candidates.push(target + e);
      for (const e of ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json']) candidates.push(path.join(target, 'index' + e));
    }
    for (const c of candidates) {
      const found = existingProjectFile(c);
      if (found) return found;
    }
    return null;
  }
  function pyCandidates(baseDir, parts) {
    const target = path.resolve(baseDir, ...parts);
    if (!inside(project, target)) return [];
    return [target + '.py', path.join(target, '__init__.py')];
  }
  function resolvePyFrom(fromFile, level, module, names) {
    let base = path.dirname(fromFile);
    if (level > 0) {
      for (let i = 1; i < level; i++) base = path.dirname(base);
      if (!inside(project, base)) return [];
    }
    const bases = level > 0 ? [base] : [project, path.dirname(fromFile)];
    const parts = module ? module.split('.').filter(Boolean) : [];
    const found = [];
    const pushFirst = cands => {
      for (const c of cands) {
        const f = existingProjectFile(c);
        if (f) { found.push(f); return true; }
      }
      return false;
    };
    for (const b of bases) {
      if (parts.length) {
        if (pushFirst(pyCandidates(b, parts))) break;
        if (names.length) {
          let any = false;
          for (const nm of names) if (pushFirst(pyCandidates(b, [...parts, nm]))) any = true;
          if (any) break;
        }
      } else {
        let any = false;
        for (const nm of names) if (pushFirst(pyCandidates(b, [nm]))) any = true;
        if (any) break;
      }
    }
    return found;
  }

  function dependencyGraph(arg) {
    const base = resolve(arg.path ?? '.', 'any');
    const isSingle = fs.lstatSync(base).isFile();
    const edges = new Map();
    let chars = 0, skipped = 0, truncated = false;
    const addEdge = (from, to) => {
      if (from === to) return;
      const key = from + '\u0000' + to;
      if (edges.has(key)) return;
      if (edges.size >= 200) { truncated = true; return; }
      edges.set(key, `${from} -> ${to}`);
    };
    let files;
    if (isSingle) {
      const lang = langOf(base);
      if (!(jsExt.test(base) && (lang === 'js')) && !pyExt.test(base)) throw new Error(`仅支持 JS/TS 或 Python 文件：${rel(base)}`);
      files = [{ path: base, name: path.basename(base) }];
    } else files = null;
    const iter = files || (function* () {
      for (const f of walk(base)) if (jsExt.test(f.name) || pyExt.test(f.name)) yield f;
    })();
    for (const f of iter) {
      let text;
      try { text = readSource(f.path).text; } catch { skipped++; continue; }
      chars += text.length;
      requireThat(chars <= MAX_CHARS, '检索范围超过 1600 万字符，请缩小目录');
      const fromRel = rel(f.path);
      if (jsExt.test(f.name)) {
        const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        const re = /(?:^|[^\w$.])(?:import\s+(?:[^'";]*?\s+from\s+)?|export\s+(?:\*|\{[^}]*\}|\*\s+as\s+[\w$]+)\s+from\s+|require\s*\(\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;
        let m;
        while ((m = re.exec(stripped))) {
          const target = resolveJsImport(f.path, m[1]);
          if (target) addEdge(fromRel, rel(target));
          if (truncated) break;
        }
      } else if (pyExt.test(f.name)) {
        const lines = splitLines(text);
        for (let i = 0; i < lines.length && !truncated; i++) {
          const line = lines[i];
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          let m = line.match(/^\s*from\s+(\.*)([A-Za-z_][\w.]*)?\s+import\s+(.+)$/);
          if (m) {
            const dots = m[1] || '';
            const module = m[2] || '';
            if (!dots && !module) continue;
            const namesPart = m[3].replace(/#.*$/, '');
            const names = namesPart.replace(/[()\\]/g, ' ').split(',')
              .map(x => x.trim().split(/\s+as\s+/)[0].trim())
              .filter(x => /^[A-Za-z_]\w*$/.test(x));
            for (const t of resolvePyFrom(f.path, dots.length, module, names)) {
              addEdge(fromRel, rel(t));
              if (truncated) break;
            }
            continue;
          }
          m = line.match(/^\s*import\s+(.+)$/);
          if (m) {
            const namesPart = m[1].replace(/#.*$/, '');
            for (const piece of namesPart.split(',')) {
              const mod = piece.trim().split(/\s+as\s+/)[0].trim();
              if (!/^[A-Za-z_][\w.]*$/.test(mod)) continue;
              for (const t of resolvePyFrom(f.path, 0, mod, [])) {
                addEdge(fromRel, rel(t));
                if (truncated) break;
              }
              if (truncated) break;
            }
          }
        }
      }
      if (truncated) break;
    }
    const list = [...edges.values()].sort();
    const info = skipped ? `（跳过 ${skipped} 个不可读/超限文件）` : '';
    if (!list.length) return ok(`未发现内部依赖边${info}`);
    return ok(`内部依赖边 ${list.length} 条${truncated ? '（已达 200 条上限，已截断）' : ''}${info}：\n` + list.join('\n'));
  }

  // ---------- 参数解析 ----------
  function parseArg(name, raw) {
    if (raw !== null && typeof raw === 'object') {
      if (Array.isArray(raw)) {
        if (name === 'read_many') return { paths: raw };
        throw new Error('参数需要 JSON 对象');
      }
      return raw;
    }
    const s = raw == null ? '' : String(raw).trim();
    if (!s) return {};
    if (s.startsWith('{') || s.startsWith('[')) {
      let parsed;
      try { parsed = JSON.parse(s); } catch { throw new Error('参数不是有效的 JSON'); }
      if (Array.isArray(parsed)) {
        if (name === 'read_many') return { paths: parsed };
        throw new Error('参数需要 JSON 对象');
      }
      requireThat(parsed && typeof parsed === 'object', '参数需要 JSON 对象');
      return parsed;
    }
    switch (name) {
      case 'search_regex': return { pattern: s };
      case 'glob_files': return { pattern: s };
      case 'find_symbol':
      case 'find_references': return { name: s };
      case 'read_many': return { paths: [s] };
      default: return { path: s };
    }
  }

  async function execute(name, rawArg, ctx = {}) {
    const { signal } = ctx || {};
    signal?.throwIfAborted();
    try {
      const def = defs.find(d => d.name === name);
      requireThat(def, `未注册的工具：${name}`);
      const arg = parseArg(name, rawArg);
      switch (name) {
        case 'list_directory': return listDirectory(arg);
        case 'glob_files': return globFiles(arg);
        case 'search_regex': return searchRegex(arg);
        case 'read_many': return readMany(arg);
        case 'file_info': return fileInfo(arg);
        case 'create_directory': return await createDirectory(arg, ctx || {});
        case 'get_symbols': return getSymbols(arg);
        case 'find_symbol': return findSymbol(arg);
        case 'find_references': return findReferences(arg);
        case 'project_summary': return projectSummary(arg);
        case 'dependency_graph': return dependencyGraph(arg);
        default: throw new Error(`未实现的工具：${name}`);
      }
    } catch (e) {
      if (signal?.aborted) signal.throwIfAborted();
      if (e?.name === 'AbortError') throw e;
      return fail(e?.message ?? String(e));
    }
  }

  return { defs, execute };
}
