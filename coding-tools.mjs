// 每个专业任务独享读取快照。路径、构建配置和实际执行权限都由服务端控制。
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT, WORKSPACE } from './boethos-config.mjs';

const exec = promisify(execFile);
const source = /\.(?:[cm]?[jt]sx?|py|css|html?|vue|svelte|rs|go|java|cpp|cc|c|hpp|h|cs|csproj|sln|md|json|toml|ya?ml|xml|txt|sql|php|rb|swift|kt|lua|gd|shader|ps1)$/i;
const skip = /^(?:\.|node_modules$|dist$|build$|tmp$|temp$|library$|bin$|obj$|intermediate$|saved$|binaries$|jobs$|shots$|vendor$|coverage$|out-|secrets?$|credentials?\b|playbooks\.json$|(?:api[-_]?)?keys?\b)/i;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = message => ({ok:false, text:'失败：' + message});
const ok = (text, extra) => ({ok:true, text, ...extra});
const historyDir = '.boethos-history';
const limit = 1024 * 1024;
const read = 'read', write = 'write';
const packs = {
  project: [
    ['project_tree',read,'{"path":".","offset":0} 目录树，分页'],
    ['search_code',read,'{"query":"函数名","path":".","offset":0} 字面量检索，可选子目录或具体文件'],
    ['read_range',read,'{"path":"相对路径","start":1,"end":80} 带行号读取，编辑前必用'],
    ['file_hash',read,'{"path":"相对路径"} SHA256 与大小'],
  ],
  edit: [
    ['preview_diff',read,'{"path":"...","edits":[{"old":"唯一原文","new":"新文"}]} 单文件差异预览，不落盘'],
    ['apply_patch',write,'参数同 preview_diff，单文件多处唯一替换，改动前确认并留检查点'],
    ['create_file',write,'{"path":"...","content":"..."} 仅新建文件，父目录必须存在'],
    ['restore_checkpoint',write,'{"id":"检查点 UUID"} 恢复未再被修改的文件'],
    ['edit_file',write,'{"path":"...","old":"唯一原文","new":"新文"} 单处唯一替换，先 read_range'],
    ['multi_edit',write,'{"path":"...","edits":[{"old":"唯一原文","new":"新文"}]} 1–12 处不重叠唯一替换'],
    ['insert_lines',write,'{"path":"...","afterLine":1,"lines":["新行"]} 在已读行后插入；也可用 text 字段'],
    ['replace_range',write,'{"path":"...","start":1,"end":2,"text":"新内容"} 替换已读行范围'],
    ['apply_patch_text',write,'{"path":"...","patch":"--- a/x\\n+++ b/x\\n@@ -1,2 +1,2 @@\\n 上下文"} 应用单文件 unified diff'],
  ],
  git: [
    ['git_status',read,'{} 已跟踪的修改与新增源码'],
    ['git_diff',read,'{"path":"..."} 单个源码文件的未暂存差异'],
    ['git_log',read,'{} 最近 10 次提交'],
  ],
  check: [
    ['validate_syntax','exec','{"path":"..."} 检查 JS 或 JSON 语法'],
    ['run_tests','exec','{"path":"...test.mjs"} 单个 Node 测试；{} 运行项目预设测试'],
    ['run_build','exec','{} 仅运行管理员在启动环境预设的构建入口'],
    ['format_code','exec','{"path":"..."} 用项目 boethos.build.json 的 format 或 BOETHOS_FORMAT_CMD 格式化，先 read_range'],
  ],
};
export const codingDefs = Object.entries(packs).flatMap(([pack, rows]) => rows.map(([name,perm,arg]) => ({pack,name,perm,arg,risky:perm!==read})));
export const wantsCoding = text => /代码|编程|重构|调试|项目(?:目录|结构|构建)|源码|编译|运行测试|跑测试|修复测试|修复.{0,10}bug|脚本|局部编辑|补丁|检查点|语法检查|检查语法|git\s+(?:diff|status|log)|powershell|命令行|终端|资源管理器|explorer|打开.{0,6}(?:文件夹|目录|位置)|系统命令|\bshell\b|\bcmd\b|\b(?:build project|run tests|implement|debug|refactor|coding)\b|\.(?:[cm]?[jt]sx?|py|cs|cpp|html?)\b/i.test(text);

function inside(root, p) {
  const rel = path.relative(root,p);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}
function requireThat(test, message) { if (!test) throw new Error(message); }
function clip(s) { return s.length <= 5400 ? s : s.slice(0,2500) + '\n…中间已省略…\n' + s.slice(-2700); }
function parse(raw) {
  const s = String(raw || '').trim();
  if (!s) return {};
  const arg = s.startsWith('{') ? JSON.parse(s) : {path:s};
  requireThat(arg && typeof arg === 'object' && !Array.isArray(arg), '需要 JSON 对象');
  return arg;
}
function number(n, low, high) {
  requireThat(Number.isSafeInteger(n) && n >= low && n <= high, `需要 ${low} 至 ${high} 的整数`);
  return n;
}
function only(arg, keys) {
  requireThat(Object.keys(arg).every(k=>keys.includes(k)), '参数不在预设范围内');
}
function boundedDiff(s, max = 16000) {
  if (s.length <= max) return s;
  const mark = '\n…差异过长…\n';
  return s.slice(0, max - mark.length) + mark;
}
function lineModel(text) {
  const lines = text.split('\n');
  const starts = [];
  let at = 0;
  for (const line of lines) { starts.push(at); at += line.length + 1; }
  return {lines, starts, count: lines.length, eol: text.includes('\r\n') ? '\r\n' : '\n'};
}
const formatters = new Set(['node','npx','prettier','black','ruff','gofmt','rustfmt','dotnet','tsc','eslint','biome','deno']);

export function createCodingPack({root = process.env.BOETHOS_PROJECT_ROOT || ROOT, workspace = WORKSPACE} = {}) {
  const base = fs.realpathSync(workspace);
  const project = fs.realpathSync(root);
  requireThat(inside(base,project) && fs.statSync(project).isDirectory() && !path.relative(base,project).split(path.sep).some(s=>/^\.secrets$/i.test(s)), '项目必须在工作区内');
  const seen = new Map();
  const rel = p => path.relative(project,p).split(path.sep).join('/');
  function resolve(input, dir = false, creating = false) {
    requireThat(typeof input === 'string' && input.length > 0 && !/[\x00-\x1f]/.test(input), '缺少有效路径');
    const p = path.resolve(project, input);
    requireThat(inside(project,p), '超出本次项目目录');
    const parts = path.relative(project,p).split(path.sep).filter(Boolean);
    let current = project;
    for (const part of parts) {
      requireThat(!skip.test(part) && !/[:*?<>|"\\/]|[. ]$/.test(part), '不支持该目录或文件名');
      current = path.join(current,part);
      if (creating && current === p) continue;
      const stat = fs.lstatSync(current);
      requireThat(!stat.isSymbolicLink() && inside(project,fs.realpathSync(current)), '不跟随链接');
    }
    if (dir) { requireThat(fs.statSync(p).isDirectory(), '需要目录'); return p; }
    requireThat(source.test(p), '仅支持源码与文本文件');
    if (!creating) {
      const st=fs.statSync(p);
      requireThat(st.isFile() && st.nlink === 1 && st.size <= limit, '非普通单链接文件或大于 1 MiB');
    }
    return p;
  }
  function load(p) {
    const buf=fs.readFileSync(p);
    requireThat(!buf.includes(0),'不是 UTF-8 文本');
    const text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(buf);
    return {text, sha:hash(buf)};
  }
  function* files(dir) {
    const dirs=[dir];
    let count=0;
    while (dirs.length) {
      const at=dirs.pop();
      for (const entry of fs.readdirSync(at,{withFileTypes:true})) {
        if (entry.isSymbolicLink() || skip.test(entry.name)) continue;
        if (++count > 5000) throw new Error('目录过大，请指定更小的子目录');
        const p=path.join(at,entry.name);
        if (entry.isDirectory()) dirs.push(p);
        else if (entry.isFile() && source.test(entry.name)) yield p;
      }
    }
  }
  function scan(tool, arg) {
    const search=tool==='search_code';
    if (search) requireThat(typeof arg.query === 'string' && arg.query.trim() && arg.query.length<=256,'需要 1–256 字符的 query');
    const offset=number(arg.offset ?? 0,0,1000000);
    const target=arg.path || '.';
    const single = search && source.test(target) && !fs.statSync(resolve(target)).isDirectory();
    const entries=single ? [resolve(target)] : files(resolve(target,true));
    const hits=[];
    let bytes=0, index=0, skipped=0;
    for (const file of entries) {
      if (!search) {
        if (index++>=offset) hits.push(rel(file));
      } else {
        let text;
        try { text=load(resolve(file)).text; } catch { skipped++; continue; }
        bytes+=text.length;
        requireThat(bytes <= 16000000, '检索范围超过 1600 万字符，请缩小目录');
        const lines=text.split(/\r?\n/);
        for (let i=0;i<lines.length;i++) {
          const pos=lines[i].indexOf(arg.query);
          if (pos<0 || index++<offset) continue;
          hits.push(`${rel(file)}:${i+1}: ${lines[i].slice(Math.max(0,pos-60),pos+140)}`);
          if (hits.length>=20) break;
        }
      }
      if (hits.length >= (search ? 20 : 80)) return ok(clip(hits.join('\n')) + `\n下一页 offset=${index}，已跳过 ${skipped}`);
    }
    return ok((hits.length ? clip(hits.join('\n')) : '无匹配') + `\n跳过 ${skipped} 个不可读文件`);
  }
  function readRange(p, arg) {
    const {text,sha}=load(p);
    const lines=text.split('\n');
    const start=number(arg.start ?? 1,1,lines.length);
    const end=Math.min(number(arg.end ?? start+79,start,start+199),lines.length);
    const output=[];
    let size=0;
    for (let i=start-1;i<end;i++) {
      if (size+lines[i].length>5000) break;
      size+=lines[i].length;
      output.push(`${i+1}: ${lines[i].replace(/\r$/,'')}`);
    }
    requireThat(output.length,'单行超过 5000 字符，不能安全展示');
    const from=lines.slice(0,start-1).reduce((n,s)=>n+s.length+1,0);
    const to=Math.min(text.length,from+size+output.length);
    const ranges=seen.get(p)?.sha===sha ? seen.get(p).ranges : [];
    ranges.push([from,to]);
    seen.set(p,{sha,ranges});
    return ok(`${rel(p)} | ${start}–${start+output.length-1}/${lines.length}\n${output.join('\n')}`);
  }
  function patch(arg) {
    const p=resolve(arg.path);
    const {text,sha}=load(p);
    const snapshot=seen.get(p);
    requireThat(snapshot?.sha===sha,'请先用 read_range 读取当前版本');
    requireThat(Array.isArray(arg.edits) && arg.edits.length && arg.edits.length<=12,'需要 1–12 处修改');
    const eol=text.includes('\r\n')?'\r\n':'\n';
    const edits=arg.edits.map(e=>{
      requireThat(typeof e.old==='string' && e.old.length && typeof e.new==='string' && !e.new.includes('\0'),'无效替换内容');
      const old=e.old.replace(/\r?\n/g,eol), next=e.new.replace(/\r?\n/g,eol);
      const i=text.indexOf(old);
      requireThat(i>=0 && text.lastIndexOf(old)===i,'原文必须唯一匹配');
      requireThat(snapshot.ranges.some(([a,b])=>a<=i && b>=i+old.length),'修改超出已读行范围');
      return {i,old,next};
    }).sort((a,b)=>a.i-b.i);
    let pos=0, after='', diff=rel(p);
    for (const {i,old,next} of edits) {
      requireThat(i>=pos,'多处替换发生重叠');
      after+=text.slice(pos,i)+next;
      pos=i+old.length;
      diff+=`\n@@ 行 ${text.slice(0,i).split('\n').length} @@\n- ${old.replace(/\r?\n/g,'\n- ')}\n+ ${next.replace(/\r?\n/g,'\n+ ')}`;
    }
    after+=text.slice(pos);
    requireThat(after!==text && Buffer.byteLength(after)<=limit && diff.length<=16000, '内容未变化或单次修改过大');
    return {p,text,sha,after,diff};
  }
  function snapshotOf(p, sha) {
    const snapshot=seen.get(p);
    requireThat(snapshot?.sha===sha,'请先用 read_range 读取当前版本');
    return snapshot;
  }
  function insertLines(arg) {
    only(arg,['path','afterLine','lines','text']);
    const p=resolve(arg.path);
    const {text,sha}=load(p);
    const snapshot=snapshotOf(p,sha);
    const m=lineModel(text);
    const afterLine=number(arg.afterLine,1,m.count);
    const hasLines=Object.prototype.hasOwnProperty.call(arg,'lines');
    const hasText=Object.prototype.hasOwnProperty.call(arg,'text');
    requireThat(hasLines!==hasText,'需要 lines 数组或 text 字符串，二选一');
    let inserted=[];
    if (hasLines) {
      requireThat(Array.isArray(arg.lines) && arg.lines.length>0 && arg.lines.length<=10000 && arg.lines.every(s=>typeof s==='string' && !s.includes('\0')),'lines 需为 1–10000 个不含空字符的文本行');
      for (const s of arg.lines) inserted.push(...s.replace(/\r\n?/g,'\n').split('\n'));
    } else {
      requireThat(typeof arg.text==='string' && arg.text.length>0 && arg.text.length<=limit && !arg.text.includes('\0'),'text 需为非空文本');
      const block=arg.text.replace(/\r\n?/g,'\n');
      inserted=block.split('\n');
      if (block.endsWith('\n')) inserted.pop();
    }
    requireThat(Buffer.byteLength(inserted.join('\n'))<=limit,'插入内容过大');
    const from=m.starts[afterLine-1];
    const to=afterLine<m.count?m.starts[afterLine]:text.length;
    requireThat(snapshot.ranges.some(([a,b])=>a<=from && b>=to),'插入位置超出已读行范围');
    const cr=m.eol==='\r\n'?'\r':'';
    const lines=[...m.lines.slice(0,afterLine),...inserted.map(s=>s+cr),...m.lines.slice(afterLine)];
    const after=lines.join('\n');
    requireThat(after!==text,'内容未变化');
    requireThat(Buffer.byteLength(after)<=limit,'插入后文件超过 1 MiB');
    let diff=`${rel(p)}\n@@ 在行 ${afterLine} 后插入 ${inserted.length} 行 @@`;
    for (const line of inserted) diff+=`\n+ ${line}`;
    return {p,text,sha,after,diff:boundedDiff(diff)};
  }
  function replaceRange(arg) {
    only(arg,['path','start','end','text']);
    const p=resolve(arg.path);
    const {text,sha}=load(p);
    const snapshot=snapshotOf(p,sha);
    const m=lineModel(text);
    requireThat(Number.isSafeInteger(arg.start) && Number.isSafeInteger(arg.end) && arg.start>=1 && arg.end>=arg.start && arg.end<=m.count,`行范围无效，需要 1 ≤ start ≤ end ≤ ${m.count}`);
    requireThat(typeof arg.text==='string' && arg.text.length<=limit && !arg.text.includes('\0'),'需要不含空字符的文本内容');
    const from=m.starts[arg.start-1];
    const to=arg.end<m.count?m.starts[arg.end]:text.length;
    requireThat(snapshot.ranges.some(([a,b])=>a<=from && b>=to),'替换范围超出已读行范围');
    const eol=m.eol;
    let repl=arg.text.replace(/\r?\n/g,eol);
    const cutFrom=from===0 && text.charCodeAt(0)===0xFEFF?1:from;
    const removed=text.slice(cutFrom,to);
    if (repl && removed.endsWith('\n') && !repl.endsWith('\n')) repl+=eol;
    const after=text.slice(0,cutFrom)+repl+text.slice(to);
    requireThat(after!==text,'内容未变化');
    requireThat(Buffer.byteLength(after)<=limit,'修改后文件超过 1 MiB');
    const oldLines=m.lines.slice(arg.start-1,arg.end).map(s=>s.replace(/\r$/,''));
    const newLines=repl?repl.replace(/\r?\n/g,'\n').split('\n'):[];
    if (newLines.length && newLines[newLines.length-1]==='' && repl.endsWith('\n')) newLines.pop();
    let diff=`${rel(p)}\n@@ 行 ${arg.start}–${arg.end} @@`;
    for (const line of oldLines) diff+=`\n- ${line}`;
    for (const line of newLines) diff+=`\n+ ${line}`;
    return {p,text,sha,after,diff:boundedDiff(diff)};
  }
  function applyPatchText(arg) {
    only(arg,['path','patch']);
    const p=resolve(arg.path);
    const {text,sha}=load(p);
    snapshotOf(p,sha);
    requireThat(typeof arg.patch==='string' && arg.patch.length>0 && arg.patch.length<=limit,'需要 1 MiB 内的补丁文本');
    const target=rel(p);
    const pl=arg.patch.replace(/\r\n/g,'\n').split('\n');
    const norm=s=>s.replace(/\r$/,'');
    const headerPath=line=>{
      const raw=line.slice(4).split('\t')[0].trim();
      if (!raw || raw==='/dev/null') return null;
      return raw.replace(/\\/g,'/').replace(/^\.\//,'').replace(/^[ab]\//,'');
    };
    const hunks=[];
    let i=0, sawMinus=false, sawPlus=false, gitHeaders=0;
    while (i<pl.length) {
      const line=pl[i];
      if (line.startsWith('@@')) {
        const h=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(line);
        requireThat(h,'补丁 hunk 标题格式无效：'+line.slice(0,60));
        const oldStart=Number(h[1]), oldCount=h[2]===undefined?1:Number(h[2]);
        const newStart=Number(h[3]), newCount=h[4]===undefined?1:Number(h[4]);
        requireThat(oldStart<=100000 && oldCount<=20000 && newStart<=100000 && newCount<=20000,'hunk 行号或行数过大');
        const num=hunks.length+1;
        let oi=oldCount, ni=newCount, ops=[], j=i+1;
        while (oi>0 || ni>0) {
          requireThat(j<pl.length,`第 ${num} 个 hunk 行数不足`);
          const l=pl[j];
          if (l[0]===' ') {
            requireThat(oi>0 && ni>0,`第 ${num} 个 hunk 上下文与计数不符`);
            ops.push({type:' ',text:norm(l.slice(1))}); oi--; ni--; j++;
          } else if (l[0]==='-') {
            requireThat(oi>0,`第 ${num} 个 hunk 删除行与计数不符`);
            ops.push({type:'-',text:norm(l.slice(1))}); oi--; j++;
          } else if (l[0]==='+') {
            requireThat(ni>0,`第 ${num} 个 hunk 新增行与计数不符`);
            ops.push({type:'+',text:norm(l.slice(1))}); ni--; j++;
          } else if (l==='') {
            requireThat(oi>0 && ni>0,`第 ${num} 个 hunk 上下文与计数不符`);
            ops.push({type:' ',text:''}); oi--; ni--; j++;
          } else if (l[0]==='\\') {
            j++;
          } else {
            throw new Error(`第 ${num} 个 hunk 行格式无效`);
          }
        }
        while (j<pl.length && pl[j][0]==='\\') j++;
        hunks.push({oldStart,oldCount,newStart,newCount,ops,index:num});
        i=j;
        continue;
      }
      if (line.startsWith('--- ')) {
        requireThat(!sawMinus,'仅支持单文件补丁');
        sawMinus=true;
        const hp=headerPath(line);
        requireThat(hp===target,`补丁 --- 文件路径与 path 不一致：${hp ?? '/dev/null'}`);
        i++; continue;
      }
      if (line.startsWith('+++ ')) {
        requireThat(!sawPlus,'仅支持单文件补丁');
        sawPlus=true;
        const hp=headerPath(line);
        requireThat(hp===target,`补丁 +++ 文件路径与 path 不一致：${hp ?? '/dev/null'}`);
        i++; continue;
      }
      if (line.startsWith('diff --git ')) {
        gitHeaders++;
        requireThat(gitHeaders<=1,'仅支持单文件补丁');
        i++; continue;
      }
      if (/^(?:index [0-9a-f]+|new file mode |deleted file mode |similarity index |dissimilarity index |rename from |rename to |old mode |new mode )/.test(line) || line.startsWith('\\')) { i++; continue; }
      if (line==='') { i++; continue; }
      throw new Error('补丁格式无效：'+line.slice(0,60));
    }
    requireThat(hunks.length,'补丁没有任何 hunk');
    const bom=text.charCodeAt(0)===0xFEFF?'\ufeff':'';
    const body=text.slice(bom.length);
    const trailing=body.endsWith('\n');
    let raw=[];
    if (body!=='') { raw=body.split('\n'); if (trailing) raw.pop(); }
    const cr=body.includes('\r\n')?'\r':'';
    const strip=s=>s.endsWith('\r')?s.slice(0,-1):s;
    let cursor=0;
    const out=[];
    for (const h of hunks) {
      requireThat(h.oldCount===0 ? h.oldStart>=0 : h.oldStart>=1,`第 ${h.index} 个 hunk 起始行无效`);
      const start=h.oldCount===0 ? h.oldStart : h.oldStart-1;
      requireThat(start>=cursor,`第 ${h.index} 个 hunk 重叠或顺序错误`);
      requireThat(start+h.oldCount<=raw.length,`第 ${h.index} 个 hunk 超出行数`);
      out.push(...raw.slice(cursor,start));
      let idx=start, oldUsed=0, newUsed=0;
      for (const op of h.ops) {
        if (op.type===' ') {
          requireThat(idx<raw.length && strip(raw[idx])===op.text,`第 ${h.index} 个 hunk 上下文不匹配：行 ${idx+1}`);
          out.push(raw[idx]); idx++; oldUsed++; newUsed++;
        } else if (op.type==='-') {
          requireThat(idx<raw.length && strip(raw[idx])===op.text,`第 ${h.index} 个 hunk 删除行不匹配：行 ${idx+1}`);
          idx++; oldUsed++;
        } else {
          out.push(op.text+cr); newUsed++;
        }
      }
      requireThat(oldUsed===h.oldCount && newUsed===h.newCount,`第 ${h.index} 个 hunk 行数与标题不符`);
      cursor=idx;
    }
    out.push(...raw.slice(cursor));
    const bodyAfter=out.length ? out.join('\n')+(trailing?'\n':'') : '';
    const after=bom+bodyAfter;
    requireThat(after!==text,'补丁未改变文件内容');
    requireThat(Buffer.byteLength(after)<=limit,'修改后文件超过 1 MiB');
    const diff=boundedDiff(`${target}\n`+arg.patch.replace(/\r\n/g,'\n'));
    return {p,text,sha,after,diff};
  }
  function formatSpec(p) {
    let spec=null, from='';
    const cfgPath=path.join(project,'boethos.build.json');
    if (fs.existsSync(cfgPath)) {
      const st=fs.lstatSync(cfgPath);
      requireThat(st.isFile() && !st.isSymbolicLink() && st.size<=limit,'boethos.build.json 无效或过大');
      let cfg;
      try { cfg=JSON.parse(load(cfgPath).text.replace(/^\ufeff/,'')); }
      catch (e) { throw new Error('boethos.build.json 解析失败：'+(e?.message||e)); }
      requireThat(cfg && typeof cfg==='object' && !Array.isArray(cfg),'boethos.build.json 需为对象');
      if (Object.prototype.hasOwnProperty.call(cfg,'format') && cfg.format!==null && cfg.format!==undefined) {
        spec=cfg.format; from='boethos.build.json 的 format';
      }
    }
    if (spec===null && typeof process.env.BOETHOS_FORMAT_CMD==='string' && process.env.BOETHOS_FORMAT_CMD.trim()) {
      spec=process.env.BOETHOS_FORMAT_CMD; from='环境变量 BOETHOS_FORMAT_CMD';
    }
    requireThat(spec!==null,'未配置格式化器：请在项目根 boethos.build.json 设置 format，或设置环境变量 BOETHOS_FORMAT_CMD');
    let argv;
    if (typeof spec==='string') argv=spec.trim().split(/\s+/).filter(Boolean);
    else if (Array.isArray(spec)) {
      requireThat(spec.length>0 && spec.every(s=>typeof s==='string' && s.length>0 && !s.includes('\0')),'format 需为非空字符串数组');
      argv=spec.slice();
    } else throw new Error('format 需为字符串或字符串数组');
    requireThat(argv.length>0 && !argv[0].includes('\0') && !argv[0].includes('{file}'),'格式化程序名无效');
    const base=path.basename(argv[0].replace(/\\/g,'/')).toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/,'');
    requireThat(formatters.has(base),'格式化器不在白名单：'+base);
    requireThat(argv.slice(1).some(a=>a.includes('{file}')),'格式化命令参数需包含 {file} 占位符');
    requireThat(argv.length<=64,'格式化命令参数过多');
    const target=rel(p);
    const args=argv.slice(1).map(a=>a.split('{file}').join(target));
    requireThat(args.every(a=>!a.includes('\0')),'格式化参数无效');
    return {program:argv[0],args,from};
  }
  function formatDiff(p, before, after) {
    const a=before.replace(/\r\n/g,'\n').split('\n'), b=after.replace(/\r\n/g,'\n').split('\n');
    let pre=0;
    while (pre<a.length && pre<b.length && a[pre]===b[pre]) pre++;
    let suf=0;
    while (suf<a.length-pre && suf<b.length-pre && a[a.length-1-suf]===b[b.length-1-suf]) suf++;
    const gone=a.slice(pre,a.length-suf), came=b.slice(pre,b.length-suf);
    const rows=[`${rel(p)} 格式化差异：行 ${pre+1}–${a.length-suf} → 行 ${pre+1}–${b.length-suf}，-${gone.length} +${came.length}`];
    for (const line of gone.slice(0,80)) rows.push('- '+line);
    if (gone.length>80) rows.push(`…其余 ${gone.length-80} 行省略`);
    for (const line of came.slice(0,80)) rows.push('+ '+line);
    if (came.length>80) rows.push(`…其余 ${came.length-80} 行省略`);
    return boundedDiff(rows.join('\n'));
  }
  function checkpointPath(id, create = false) {
    requireThat(typeof id==='string' && /^[a-f0-9-]{36}$/.test(id),'检查点编号错误');
    const dir=path.join(project,historyDir);
    if (create && !fs.existsSync(dir)) fs.mkdirSync(dir,{mode:0o700});
    requireThat(!fs.lstatSync(dir).isSymbolicLink() && inside(project,fs.realpathSync(dir)), '检查点目录无效');
    return path.join(dir,id+'.json');
  }
  function restore(id) {
    const f=checkpointPath(id);
    const st=fs.lstatSync(f);
    requireThat(st.isFile() && st.size<7*limit, '检查点无效');
    const cp=JSON.parse(fs.readFileSync(f,'utf8'));
    const p=resolve(cp.path);
    const current=load(p);
    requireThat(current.sha===cp.after && typeof cp.before==='string' && hash(cp.before)===cp.beforeHash,'当前内容已变化，不能恢复');
    return {p,...current,after:cp.before,diff:`恢复 ${rel(p)} 到 ${id}\n${cp.diff}`};
  }
  function commit({p,text,sha,after,diff}) {
    const id=randomUUID();
    const cp={path:rel(p),before:text,beforeHash:sha,after:hash(after),diff};
    fs.writeFileSync(checkpointPath(id,true),JSON.stringify(cp),{flag:'wx',mode:0o600});
    requireThat(load(resolve(p)).sha===sha,'内容在确认后已变化，未覆盖');
    fs.writeFileSync(p,after,'utf8');
    seen.delete(p);
    requireThat(load(p).sha===cp.after,'写后校验失败，检查点 '+id);
    return ok(`已核对 ${rel(p)}，检查点 ${id}`,{checkpoint:id});
  }
  function buildCommand(name,arg) {
    if (name==='git_status') return ['git',['--no-optional-locks','-c','core.fsmonitor=false','status','--short','--untracked-files=normal','--','.']];
    if (name==='git_log') return ['git',['log','-10','--oneline','--no-decorate','--','.']];
    if (name==='git_diff') return ['git',['--no-optional-locks','--literal-pathspecs','diff','--no-ext-diff','--no-textconv','--',rel(resolve(arg.path))]];
    only(arg, name==='run_build'?[]:['path']);
    if (name==='validate_syntax') {
      const p=resolve(arg.path);
      requireThat(/\.[cm]?js$/i.test(p),'仅支持 JS/CJS/MJS 和 JSON');
      return [process.execPath,['--check',p]];
    }
    if (name==='run_tests' && arg.path) {
      const p=resolve(arg.path);
      requireThat(/\.(?:test|spec)\.[cm]?js$/i.test(p),'需要 Node .test 或 .spec 测试文件');
      return [process.execPath,['--test',p]];
    }
    const configured = name==='run_tests' ? process.env.BOETHOS_TEST_ENTRY : process.env.BOETHOS_BUILD_ENTRY;
    requireThat(configured,'未配置 '+(name==='run_tests'?'BOETHOS_TEST_ENTRY':'BOETHOS_BUILD_ENTRY'));
    const p=resolve(configured);
    requireThat(/\.[cm]?js$/i.test(p),'预设入口须为项目内 Node 脚本');
    return [process.execPath,[p]];
  }
  async function invoke(name,arg,signal) {
    if (name==='validate_syntax' && /\.json$/i.test(arg.path)) {
      JSON.parse(load(resolve(arg.path)).text.replace(/^﻿/,''));
      return ok('JSON 解析通过');
    }
    const [file,args]=buildCommand(name,arg);
    const env={...process.env,GIT_TERMINAL_PROMPT:'0',GIT_PAGER:'cat'};
    delete env.NODE_TEST_CONTEXT;
    for (const key of Object.keys(env)) if (/^(NODE_OPTIONS|NODE_PATH|GIT_DIR|GIT_WORK_TREE)$|(?:TOKEN|SECRET|API_KEY|PASSWORD)$/i.test(key)) delete env[key];
    try {
      const {stdout,stderr}=await exec(file,args,{cwd:project,windowsHide:true,timeout:60000,signal,maxBuffer:512*1024,env});
      const log=stdout+'\n'+stderr;
      if (name==='run_tests' && /(?:^|\n)[#ℹ ]*tests 0\b/.test(log)) return fail('未运行任何测试');
      return ok('exit=0\n'+clip(log));
    } catch(e) {
      signal?.throwIfAborted();
      return fail(`exit=${e.code ?? 'timeout'}\n`+clip([e.stderr,e.stdout].filter(Boolean).join('\n') || e.message));
    }
  }
  async function execute(name,raw,{signal,confirm} = {}) {
    signal?.throwIfAborted();
    try {
      const def=codingDefs.find(d=>d.name===name);
      requireThat(def,'未注册的开发工具');
      const arg=parse(raw);
      if (name==='project_tree' || name==='search_code') return scan(name,arg);
      if (name==='read_range') return readRange(resolve(arg.path),arg);
      if (name==='file_hash') {
        const p=resolve(arg.path), {sha,text}=load(p);
        return ok(`${sha}  ${rel(p)} ${Buffer.byteLength(text)} bytes`);
      }
      async function approve(preview) {
        if (!confirm || !(await confirm(name,preview,'项目：'+project+'。请核对差异或即将运行的本机程序。'))) throw new Error('用户拒绝执行或后台无法确认');
        signal?.throwIfAborted();
      }
      if (name==='create_file') {
        const p=resolve(arg.path,false,true);
        requireThat(typeof arg.content==='string' && arg.content.length>0 && arg.content.length<=16000 && !arg.content.includes('\0'),'文件内容应为 1–16000 字符的文本');
        requireThat(!fs.existsSync(p),'已存在，请改用 apply_patch');
        await approve(`新建 ${rel(p)}\n${arg.content}`);
        fs.writeFileSync(resolve(p,false,true),arg.content,{flag:'wx'});
        requireThat(load(resolve(p)).text===arg.content,'新文件回读不一致');
        return ok(`已新建并核对 ${rel(p)}`);
      }
      if (name==='format_code') {
        only(arg,['path']);
        const p=resolve(arg.path);
        const {text,sha}=load(p);
        const {program,args,from}=formatSpec(p);
        snapshotOf(p,sha);
        const shown=[program,...args].join(' ');
        await approve(`${shown}\n格式化 ${rel(p)}（cwd=${project}；配置来源：${from}）\n仅对信任的项目运行；格式化器可能执行本机代码并改写文件。`);
        requireThat(load(resolve(p)).sha===sha,'内容在确认后已变化，未覆盖');
        const env={...process.env,GIT_TERMINAL_PROMPT:'0',GIT_PAGER:'cat'};
        delete env.NODE_TEST_CONTEXT;
        for (const key of Object.keys(env)) if (/^(NODE_OPTIONS|NODE_PATH|GIT_DIR|GIT_WORK_TREE)$|(?:TOKEN|SECRET|API_KEY|PASSWORD)$/i.test(key)) delete env[key];
        let stdout='', stderr='';
        try {
          const result=await exec(program,args,{cwd:project,shell:false,windowsHide:true,timeout:60000,signal,maxBuffer:512*1024,env});
          stdout=result.stdout||''; stderr=result.stderr||'';
        } catch (e) {
          signal?.throwIfAborted();
          let note='';
          try {
            const cur=load(resolve(p));
            if (cur.sha!==sha) {
              const id=randomUUID();
              fs.writeFileSync(checkpointPath(id,true),JSON.stringify({path:rel(p),before:text,beforeHash:sha,after:cur.sha,diff:formatDiff(p,text,cur.text)}),{flag:'wx',mode:0o600});
              seen.delete(p);
              note=`；文件已被部分改写，已保存检查点 ${id}`;
            }
          } catch {}
          return fail(`格式化器执行失败 exit=${e?.code ?? 'timeout'}${note}\n`+clip([e?.stderr,e?.stdout].filter(Boolean).join('\n')||e?.message||''));
        }
        const next=load(resolve(p));
        const log=clip((stdout+'\n'+stderr).trim());
        if (next.sha===sha) return ok(`已运行格式化 ${rel(p)}，内容未变化（exit=0）`+(log?`\n${log}`:''),{changed:false});
        requireThat(Buffer.byteLength(next.text)<=limit,'格式化后文件超过 1 MiB');
        const id=randomUUID();
        const diff=formatDiff(p,text,next.text);
        fs.writeFileSync(checkpointPath(id,true),JSON.stringify({path:rel(p),before:text,beforeHash:sha,after:next.sha,diff}),{flag:'wx',mode:0o600});
        seen.delete(p);
        requireThat(load(resolve(p)).sha===next.sha,'格式化后校验失败，检查点 '+id);
        const short=diff.length>1200?diff.slice(0,1200)+'\n…':diff;
        const tail=log.length>1200?log.slice(0,1200)+'…':log;
        return ok(`已格式化并核对 ${rel(p)}，检查点 ${id}\n${short}`+(tail?`\n${tail}`:''),{checkpoint:id,changed:true});
      }
      if (def.pack==='edit') {
        let change;
        if (name==='restore_checkpoint') change=restore(arg.id);
        else if (name==='preview_diff' || name==='apply_patch') change=patch(arg);
        else if (name==='edit_file') {
          only(arg,['path','old','new']);
          change=patch({path:arg.path,edits:[{old:arg.old,new:arg.new}]});
        } else if (name==='multi_edit') {
          only(arg,['path','edits']);
          change=patch({path:arg.path,edits:arg.edits});
        } else if (name==='insert_lines') change=insertLines(arg);
        else if (name==='replace_range') change=replaceRange(arg);
        else if (name==='apply_patch_text') change=applyPatchText(arg);
        else throw new Error('未注册的编辑工具');
        if (name==='preview_diff') return ok(change.diff);
        await approve(change.diff);
        return commit(change);
      }
      if (def.perm==='exec') {
        const preview=name==='validate_syntax' && /\.json$/i.test(arg.path) ? ['JSON.parse',arg.path] : buildCommand(name,arg).flat();
        await approve(preview.join(' ')+'\n仅对信任的项目运行；测试和构建脚本可执行本机代码。');
      }
      return await invoke(name,arg,signal);
    } catch (e) { signal?.throwIfAborted(); return fail(e?.message || String(e)); }
  }
  return {project,execute};
}
