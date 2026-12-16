// checkpoint-tools.mjs - Toolchain V1 模块 D：Git 历史查看 + 检查点辅助。
// 全部工具 perm=read：不写文件、不执行用户命令；只读取项目根 .boethos-history/*.json，以及调用只读 git show。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WORKSPACE } from './boethos-config.mjs';

const exec = promisify(execFile);

const HISTORY_DIR = '.boethos-history';
const MAX_TEXT = 6000;
const MAX_READ = 1024 * 1024;             // 当前文件读取上限（与 coding-tools 的 resolve/load 一致）
const MAX_CHECKPOINT = 7 * MAX_READ;      // 检查点 JSON 上限（与 coding-tools 的 restore 校验一致）
const GIT_TIMEOUT_MS = 20000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const HEX64 = /^[0-9a-f]{64}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REF = /^[A-Za-z0-9._\/-]{1,80}$/;
// 与 coding-tools 创建检查点时 resolve() 的 skip 规则保持一致：检查点只可能来自这些安全路径。
const CHECKPOINT_SKIP = /^(?:\.|node_modules$|dist$|build$|tmp$|temp$|library$|bin$|obj$|intermediate$|saved$|binaries$|jobs$|shots$|vendor$|coverage$|out-|secrets?$|credentials?\b|playbooks\.json$|(?:api[-_]?)?keys?\b)/i;
const FORBIDDEN_GIT_PART = /^(?:\.git|\.secrets|node_modules)$/i;

export const defs = [
  {
    name: 'checkpoint_list',
    desc: '列出项目根 .boethos-history/*.json 检查点（按修改时间新→旧，跳过损坏文件），返回 id、时间、path 与 change 大小；只读，不修改文件。',
    arg: '{"limit":20} 可选，默认 20，最大 100',
    perm: 'read',
    risky: false,
    pack: 'git',
  },
  {
    name: 'checkpoint_compare',
    desc: '读取检查点并与当前文件比较（sha256）：当前是否等于 after/before、当前行数/大小相对 before 的变化、是否可用 coding-tools 的 restore_checkpoint 安全恢复；只读，不修改文件。',
    arg: '{"id":"检查点 UUID"} 必填，标准小写 UUID',
    perm: 'read',
    risky: false,
    pack: 'git',
  },
  {
    name: 'checkpoint_diff',
    desc: '返回检查点保存的 diff（超过 6000 字符截断并提示）；只读，不修改文件。',
    arg: '{"id":"检查点 UUID"} 必填，标准小写 UUID',
    perm: 'read',
    risky: false,
    pack: 'git',
  },
  {
    name: 'git_show',
    desc: '在项目根执行只读 git --no-pager show（--no-color --no-ext-diff --no-textconv），查看提交及补丁；超时 20 秒、输出截断 6000 字符；不执行任何写入型 git 命令。',
    arg: '{"ref":"HEAD","path":"相对路径"} ref 可选，默认 HEAD；path 可选，须为项目内相对路径',
    perm: 'read',
    risky: false,
    pack: 'git',
  },
];

const ARG_KEYS = {
  checkpoint_list: ['limit'],
  checkpoint_compare: ['id'],
  checkpoint_diff: ['id'],
  git_show: ['ref', 'path'],
};

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const requireThat = (test, message) => { if (!test) throw new Error(message); };

function inside(root, p) {
  const rel = path.relative(root, p);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

// 截断到 max 字符以内，并在末尾说明原文长度；保证返回值长度 ≤ max。
function clip(text, max = MAX_TEXT, what = '') {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const note = `\n…（${what}已截断，原文共 ${s.length} 字符）`;
  const keep = Math.max(0, max - note.length);
  return s.slice(0, keep) + note;
}

const ok = (text, extra) => ({ ok: true, text: clip(text, MAX_TEXT), ...extra });
const fail = message => ({ ok: false, text: clip('失败：' + message, MAX_TEXT) });

function countLines(text) {
  if (!text) return 0;
  const n = text.split('\n').length;
  return text.endsWith('\n') ? n - 1 : n;
}
const signed = n => (n > 0 ? '+' + n : String(n));
// 列表/错误里用于单行展示，去掉可能破坏排版的控制字符。
const inline = s => String(s).replace(/[\x00-\x1f\x7f]+/g, ' ');

function parseArg(raw, tool) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  let s;
  if (raw === undefined || raw === null) s = '';
  else if (typeof raw === 'string') s = raw.trim();
  else throw new Error('参数需要 JSON 对象字符串');
  if (!s) return {};
  if (s.startsWith('{')) {
    let parsed;
    try { parsed = JSON.parse(s); } catch (e) { throw new Error('参数 JSON 解析失败：' + (e && e.message ? e.message : e)); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('需要 JSON 对象');
    return parsed;
  }
  if (s.startsWith('[')) throw new Error('需要 JSON 对象');
  // 非 JSON 简写：compare/diff 当 id，git_show 当 ref，list 当数字 limit。
  if (tool === 'checkpoint_compare' || tool === 'checkpoint_diff') return { id: s };
  if (tool === 'checkpoint_list') {
    if (/^\d+$/.test(s)) return { limit: Number(s) };
    throw new Error('需要 JSON 对象，例如 {"limit":20}');
  }
  if (tool === 'git_show') return { ref: s };
  throw new Error('需要 JSON 对象');
}

function diffStats(diff) {
  let added = 0;
  let removed = 0;
  for (const line of String(diff).split(/\r?\n/)) {
    if (line.startsWith('+ ')) added++;
    else if (line.startsWith('- ')) removed++;
  }
  return { added, removed };
}

export function createTools({ root, workspace = WORKSPACE } = {}) {
  const base = fs.realpathSync(workspace);
  const project = fs.realpathSync(root || workspace);
  requireThat(inside(base, project), '项目必须在工作区内');
  requireThat(fs.statSync(project).isDirectory(), '项目根必须是目录');
  requireThat(!path.relative(base, project).split(path.sep).some(part => /^\.secrets$/i.test(part)), '项目不能位于 .secrets 内');

  // ---------- 检查点读取 ----------

  function historyDir({ mustExist = false } = {}) {
    const dir = path.join(project, HISTORY_DIR);
    let st;
    try { st = fs.lstatSync(dir); } catch (e) {
      if (e.code === 'ENOENT') {
        if (mustExist) throw new Error(`未找到检查点（${HISTORY_DIR} 不存在）`);
        return null;
      }
      throw e;
    }
    requireThat(!st.isSymbolicLink() && st.isDirectory(), '检查点目录无效（不是普通目录）');
    requireThat(inside(project, fs.realpathSync(dir)), '检查点目录越界');
    return dir;
  }

  function parseCheckpointObject(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const { path: relPath, before, beforeHash, after, diff } = raw;
    if (typeof relPath !== 'string' || !relPath || relPath.length > 1024) return null;
    if (typeof before !== 'string' || typeof diff !== 'string') return null;
    if (typeof beforeHash !== 'string' || !HEX64.test(beforeHash)) return null;
    if (typeof after !== 'string' || !HEX64.test(after)) return null;
    return { path: relPath, before, beforeHash: beforeHash.toLowerCase(), after: after.toLowerCase(), diff };
  }

  function normalizeId(id) {
    requireThat(typeof id === 'string' && UUID.test(id), '检查点编号错误：需要标准小写 UUID');
    return id;
  }

  function readCheckpoint(id) {
    normalizeId(id);
    const dir = historyDir({ mustExist: true });
    const file = path.join(dir, id + '.json');
    let st;
    try { st = fs.lstatSync(file); } catch (e) {
      if (e.code === 'ENOENT') throw new Error('未找到检查点 ' + id);
      throw e;
    }
    requireThat(!st.isSymbolicLink() && st.isFile(), '检查点文件无效（不是普通文件）');
    requireThat(st.size < MAX_CHECKPOINT, '检查点文件过大');
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
    catch { throw new Error('检查点文件已损坏（JSON 无法解析）'); }
    const cp = parseCheckpointObject(parsed);
    requireThat(cp, '检查点文件已损坏（格式无效）');
    return { id, cp, mtimeMs: st.mtimeMs, size: st.size };
  }

  // 校验检查点记录的 path 在项目内、安全、非链接；返回存在状态与最终 lstat 结果。
  function resolveCheckpointTarget(relPath) {
    requireThat(typeof relPath === 'string' && relPath.length > 0 && relPath.length <= 1024 && !/[\x00-\x1f\x7f]/.test(relPath), '检查点记录的路径无效');
    requireThat(!path.isAbsolute(relPath) && !/^[A-Za-z]:/.test(relPath), '检查点记录的路径必须是项目内相对路径');
    const parts = [];
    for (const part of relPath.split(/[\\/]+/)) {
      requireThat(part !== '' && part !== '.', '检查点记录的路径无效');
      requireThat(part !== '..', '检查点记录的路径不能包含 ..');
      requireThat(!CHECKPOINT_SKIP.test(part) && !/[:*?<>|"\\/]|[. ]$/.test(part), '检查点目标路径不受支持：' + inline(part));
      parts.push(part);
    }
    requireThat(parts.length > 0, '检查点记录的路径无效');
    const abs = path.resolve(project, ...parts);
    requireThat(inside(project, abs), '检查点目标超出项目目录');
    let current = project;
    let exists = true;
    let stat = null;
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      let st;
      try { st = fs.lstatSync(current); } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') { exists = false; break; }
        throw e;
      }
      requireThat(!st.isSymbolicLink() && inside(project, fs.realpathSync(current)), '检查点目标不能跟随符号链接或越界：' + parts[i]);
      if (i < parts.length - 1) {
        if (!st.isDirectory()) { exists = false; break; }
      } else stat = st;
    }
    return { abs, rel: parts.join('/'), exists, stat };
  }

  function listCheckpoints(arg) {
    const rawLimit = arg.limit ?? 20;
    requireThat(Number.isSafeInteger(rawLimit) && rawLimit >= 1, 'limit 需要 1–100 的整数');
    const limit = Math.min(rawLimit, 100);
    const dir = historyDir();
    if (!dir) return ok(`尚无检查点（${HISTORY_DIR} 不存在）`, { entries: [], limit, total: 0, skipped: 0 });
    const rows = [];
    let skipped = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/.exec(entry.name);
      if (!m) continue;
      try {
        if (!entry.isFile()) { skipped++; continue; }
        const file = path.join(dir, entry.name);
        const st = fs.lstatSync(file);
        if (st.isSymbolicLink() || !st.isFile() || st.size >= MAX_CHECKPOINT) { skipped++; continue; }
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        const cp = parseCheckpointObject(parsed);
        if (!cp) { skipped++; continue; }
        const { added, removed } = diffStats(cp.diff);
        rows.push({ id: m[1], mtimeMs: st.mtimeMs, cp, added, removed });
      } catch { skipped++; }
    }
    rows.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    if (!rows.length) {
      return ok(`尚无可用检查点（${skipped ? '跳过 ' + skipped + ' 个损坏文件' : '目录为空'}）`, { entries: [], limit, total: 0, skipped });
    }
    const picked = rows.slice(0, limit);
    const header = `检查点 ${rows.length} 个，按修改时间新→旧显示 ${picked.length} 个（limit=${limit}）` + (skipped ? `；跳过 ${skipped} 个损坏文件` : '');
    const lines = [];
    let used = header.length;
    for (const row of picked) {
      let p = inline(row.cp.path);
      if (p.length > 200) p = p.slice(0, 199) + '…';
      const line = `${lines.length + 1}. ${new Date(row.mtimeMs).toISOString()} | ${row.id} | ${p} | change +${row.added}/-${row.removed} 行 · diff ${row.cp.diff.length} 字符`;
      if (used + 1 + line.length > MAX_TEXT - 160) break; // 给页脚留余量
      lines.push(line);
      used += 1 + line.length;
    }
    let out = header + '\n' + lines.join('\n');
    if (lines.length < picked.length) {
      out += `\n…（输出接近 6000 字符上限，仅显示前 ${lines.length} 条，共 ${rows.length} 条；可调小 limit）`;
    }
    const entries = picked.map(row => ({
      id: row.id,
      time: new Date(row.mtimeMs).toISOString(),
      path: row.cp.path,
      mtimeMs: row.mtimeMs,
      diffChars: row.cp.diff.length,
      added: row.added,
      removed: row.removed,
    }));
    return ok(out, { entries, limit, total: rows.length, skipped, shown: lines.length });
  }

  function compareCheckpoint(arg) {
    const { id, cp, mtimeMs } = readCheckpoint(arg.id);
    requireThat(hash(cp.before) === cp.beforeHash, '检查点文件已损坏（beforeHash 与 before 内容不一致）');
    const target = resolveCheckpointTarget(cp.path);
    const beforeSize = Buffer.byteLength(cp.before, 'utf8');
    const beforeLines = countLines(cp.before);
    const time = new Date(mtimeMs).toISOString();
    const head = [
      `检查点 ${id}`,
      `路径: ${cp.path} | 时间: ${time}`,
      `检查点 after:  ${cp.after}`,
      `检查点 before: ${cp.beforeHash}（${beforeSize} bytes，${beforeLines} 行）`,
    ];
    if (!target.exists) {
      const text = [
        ...head,
        '当前文件: 不存在（已删除或移动）',
        '当前 == after: 否',
        '当前 == before: 否',
        `相对 before: 文件缺失（before 为 ${beforeSize} bytes、${beforeLines} 行）`,
        '可安全 restore: 否（当前文件不存在，coding-tools 的 restore_checkpoint 无法恢复）',
      ].join('\n');
      return ok(text, {
        id, path: target.rel, exists: false, currentHash: null,
        after: cp.after, beforeHash: cp.beforeHash,
        equalsAfter: false, equalsBefore: false, canRestore: false,
        currentSize: null, currentLines: null, beforeSize, beforeLines, sizeDelta: null, lineDelta: null,
        checkpointTime: time,
      });
    }
    requireThat(target.stat.isFile(), '当前路径不是普通文件：' + target.rel);
    requireThat(target.stat.size <= MAX_READ, '当前文件大于 1 MiB，超出比较/restore 限制');
    const buf = fs.readFileSync(target.abs);
    const currentHash = hash(buf);
    let fileText = null;
    if (!buf.includes(0)) {
      try { fileText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf); } catch { fileText = null; }
    }
    const currentSize = buf.length;
    const currentLines = fileText === null ? null : countLines(fileText);
    const equalsAfter = currentHash === cp.after;
    const equalsBefore = currentHash === cp.beforeHash;
    const blockers = [];
    if (fileText === null) blockers.push('当前文件不是 UTF-8 文本（restore_checkpoint 会拒绝）');
    if (target.stat.nlink !== 1) blockers.push('当前文件硬链接数不为 1（restore_checkpoint 会拒绝）');
    const canRestore = equalsAfter && blockers.length === 0;
    const sizeDelta = currentSize - beforeSize;
    const lineDelta = currentLines === null ? null : currentLines - beforeLines;
    const currentDesc = `存在 | ${currentSize} bytes | ${currentLines === null ? '非 UTF-8 文本' : currentLines + ' 行'} | sha256 ${currentHash}`;
    const relativeDesc = lineDelta === null
      ? `大小 ${signed(sizeDelta)} bytes；行数不可用（非 UTF-8 文本）`
      : `大小 ${signed(sizeDelta)} bytes，行数 ${signed(lineDelta)}`;
    let restoreDesc;
    if (canRestore) restoreDesc = `是（当前内容等于 after，可用 coding-tools 的 restore_checkpoint {"id":"${id}"} 恢复）`;
    else if (equalsAfter) restoreDesc = `否（当前内容等于 after，但${blockers.join('；')}）`;
    else if (equalsBefore) restoreDesc = '否（当前内容等于 before，尚未应用或已手动回退；restore_checkpoint 要求当前 == after）';
    else restoreDesc = '否（当前内容与 after、before 都不一致；restore_checkpoint 会拒绝）';
    const text = [
      ...head,
      `当前文件: ${currentDesc}`,
      `当前 == after: ${equalsAfter ? '是' : '否'}`,
      `当前 == before: ${equalsBefore ? '是' : '否'}`,
      `相对 before: ${relativeDesc}`,
      `可安全 restore: ${restoreDesc}`,
    ].join('\n');
    return ok(text, {
      id, path: target.rel, exists: true, currentHash,
      after: cp.after, beforeHash: cp.beforeHash,
      equalsAfter, equalsBefore, canRestore,
      currentSize, currentLines, beforeSize, beforeLines, sizeDelta, lineDelta,
      checkpointTime: time,
    });
  }

  function diffCheckpoint(arg) {
    const { id, cp, mtimeMs } = readCheckpoint(arg.id);
    const header = `检查点 ${id} | ${cp.path} | ${new Date(mtimeMs).toISOString()}\n`;
    const body = cp.diff === '' ? '（该检查点没有保存 diff 内容）' : cp.diff;
    const full = header + body;
    return ok(clip(full, MAX_TEXT, 'diff '), { id, path: cp.path, diffLength: cp.diff.length, truncated: full.length > MAX_TEXT });
  }

  // ---------- 只读 git show ----------

  function resolveGitPath(input) {
    requireThat(typeof input === 'string' && input.length > 0 && input.length <= 1024 && !/[\x00-\x1f\x7f]/.test(input), 'path 无效');
    const norm = input.replace(/\\/g, '/');
    requireThat(!norm.startsWith('/') && !/^[A-Za-z]:/.test(norm), 'path 必须是项目内相对路径（不能是绝对路径）');
    const parts = [];
    for (const part of norm.split('/')) {
      if (part === '' || part === '.') continue;
      requireThat(part !== '..', 'path 不能包含 ..');
      requireThat(!FORBIDDEN_GIT_PART.test(part), 'path 不能访问 .git / .secrets / node_modules');
      requireThat(!part.includes(':'), 'path 不能包含冒号');
      requireThat(!/[. ]$/.test(part), 'path 不能以点或空格结尾'); // Windows 会归一化这类名字，避免别名绕过
      parts.push(part);
    }
    requireThat(parts.length > 0, 'path 无效');
    const rel = parts.join('/');
    const abs = path.resolve(project, ...parts);
    requireThat(inside(project, abs), 'path 超出项目目录');
    let current = project;
    for (const part of parts) {
      current = path.join(current, part);
      let st;
      try { st = fs.lstatSync(current); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') break; throw e; }
      requireThat(!st.isSymbolicLink() && inside(project, fs.realpathSync(current)), 'path 不能跟随符号链接或越界：' + part);
      if (current !== abs && !st.isDirectory()) break;
    }
    return rel;
  }

  async function gitShow(arg, signal) {
    const ref = arg.ref === undefined ? 'HEAD' : arg.ref;
    requireThat(typeof ref === 'string' && REF.test(ref) && !ref.startsWith('-'), 'ref 无效：仅允许 1–80 位字母、数字、点、下划线、斜杠或连字符，且不能以 - 开头');
    const relPath = arg.path === undefined ? null : resolveGitPath(arg.path);
    const args = ['--no-pager', '--literal-pathspecs', 'show', '--no-color', '--no-ext-diff', '--no-textconv', ref];
    if (relPath) args.push('--', relPath);
    const env = {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_PAGER: 'cat',
      GIT_LITERAL_PATHSPECS: '1',
    };
    for (const key of Object.keys(env)) {
      if (/^(?:NODE_OPTIONS|NODE_PATH|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_NAMESPACE|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT)$/i.test(key)
        || /(?:TOKEN|SECRET|API_KEY|PASSWORD)$/i.test(key)) delete env[key];
    }
    try {
      const { stdout, stderr } = await exec('git', args, {
        cwd: project,
        shell: false,
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        env,
        encoding: 'utf8',
        signal,
      });
      signal?.throwIfAborted();
      // 正常成功时 stderr 通常为空；有内容（如 warning）就附在后面，一起截断到 6000。
      const body = [stdout, stderr].filter(Boolean).join(stdout && stderr ? '\n' : '');
      const truncated = (stdout || '').length + (stderr || '').length > MAX_TEXT;
      return ok(clip(body || '（无输出）', MAX_TEXT, '输出'), { ref, path: relPath, truncated });
    } catch (e) {
      signal?.throwIfAborted();
      if (e && e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        const partial = [e.stdout, e.stderr].filter(Boolean).join('\n');
        return ok(clip(partial || '（输出为空）', MAX_TEXT, '输出'), { ref, path: relPath, truncated: true });
      }
      if (e && e.code === 'ENOENT') return fail('找不到 git 命令，请确认已安装 Git 并在 PATH 中');
      if (e && (e.killed || e.signal || e.code === 'ETIMEDOUT')) return fail('git show 超时（20 秒）或已被终止');
      const detail = [e && e.stderr, e && e.stdout].filter(Boolean).join('\n').trim();
      if (/not a git repository/i.test(detail)) return fail('当前项目不是 Git 仓库（或不在 Git 工作区内）' + (detail ? '：' + detail : ''));
      if (/unknown revision|ambiguous argument|bad revision|invalid object name|not a valid object name|Needed a single revision|unknown revision or path/i.test(detail)) {
        return fail('无法显示引用 ' + ref + '：' + detail);
      }
      const code = e && e.code !== undefined && e.code !== null ? e.code : '未知';
      return fail('git show 失败（exit=' + code + '）' + (detail ? '：' + detail : ''));
    }
  }

  // ---------- 统一入口 ----------

  async function execute(name, rawArg, ctx = {}) {
    const signal = ctx && ctx.signal;
    signal?.throwIfAborted();
    try {
      const def = defs.find(d => d.name === name);
      requireThat(def, '未注册的检查点/Git 工具：' + String(name));
      const arg = parseArg(rawArg, def.name);
      const allowed = ARG_KEYS[def.name];
      const extra = Object.keys(arg).filter(key => !allowed.includes(key));
      requireThat(!extra.length, '参数不在预设范围内：' + extra.join(', '));
      if (def.name === 'checkpoint_list') return listCheckpoints(arg);
      if (def.name === 'checkpoint_compare') return compareCheckpoint(arg);
      if (def.name === 'checkpoint_diff') return diffCheckpoint(arg);
      if (def.name === 'git_show') return await gitShow(arg, signal);
      return fail('未实现的工具：' + def.name);
    } catch (e) {
      signal?.throwIfAborted();
      return fail(e && e.message ? e.message : String(e));
    }
  }

  return { project, defs, execute };
}
