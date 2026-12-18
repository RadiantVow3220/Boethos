// 仅从本轮用户指令确定文件目标。工具输出只用来核对内容，不提供额外操作授权。
import path from 'node:path';
import { getWorkspace } from './boethos-config.mjs';
import { exactBatch } from './model-router.mjs';

export const mutations = new Set(['write_file','copy_file','move_file','organize_files']);
const unquote = s => s.trim().replace(/^["“`']|["”`']$/g,'');
const key = s => path.win32.resolve(getWorkspace(), unquote(s)).toLowerCase();
const filePattern = /(?:^|(?<=[\s'"“`，：]))(?:\.\.?[\\/])?[^\s'"“”`，。；、：？！<>|*?]+?\.[a-z0-9]{1,10}(?=[\s，。；、：？！'"”`]|$)/ig;
const absolute = /[a-z]:[\\/][^\s'"“”`，。；、：？！<>|*?]+/ig;

function pathsIn(text) {
  const quoted = [...text.matchAll(/[“"`]([^”"`\r\n]+)[”"`]/g)].map(m=>m[1]).filter(v=>path.win32.isAbsolute(v)||/\.[a-z0-9]{1,10}$/i.test(v));
  if (quoted.length && quoted.some(f=>/\s/.test(f))) return quoted;
  return [...text.matchAll(absolute)].map(m=>m[0]);
}

export function fileIntent(goal, planOnly = false) {
  if (planOnly || !goal || /(?:请勿|不要|禁止|无需|不必|别)(?:再|实际|真的)?(?:写|覆盖|复制|移动|归档|修改|替换|执行)|只读(?:检查|分析)|(?:怎么|如何|能否|是否|能不能).{0,12}(?:写入|修改|移动|复制|替换)/.test(goal)) return null;
  const paths = pathsIn(goal);
  const files = paths.length ? paths : [...goal.matchAll(filePattern)].map(m=>m[0]);
  const file = files.length===1 ? files[0] : null;
  const mutating = /写回|写入|保存到|覆盖|替换成|替换为|修改|新建|归档|复制|移动|重命名|改成|改为|换成/.test(goal);
  if (!files.length && !/文件|目录|写回|写入|归档|write_file|copy_file|move_file/.test(goal)) return null;
  if (mutating) {
    const tool = /归档/.test(goal) ? 'organize_files' : /复制/.test(goal) ? 'copy_file' : /移动/.test(goal) ? 'move_file' : 'write_file';
    const intent = {tool, file, write:true};
    if (tool!=='write_file') {
      const pair = files.length === 2 && goal.slice(goal.indexOf(files[0])+files[0].length,goal.lastIndexOf(files[1]));
      if (pair && /到|至|->|→/.test(pair) && !/如果|先确认|除外|除了|然后|并且|再把|再将|是否/.test(goal)) intent.pair=files;
      return intent;
    }
    const changes = [...goal.matchAll(/[“"`]([^”"`\r\n]+)[”"`]\s*(?:替换[为成]|改[为成]|换成)\s*[“"`]([^”"`\r\n]*)[”"`]/g)];
    if (file && changes.length===1 && !/如果|若|除外|然后|追加|另存|另写|并且|所有|第[一二三\d]+处|只改第/.test(goal)) {
      intent.replace={before:changes[0][1],after:changes[0][2]};
    }
    const lines = goal.match(/第一行(?:是|为|[：:])\s*([^\r\n，。；]+?)\s*[，；\n]\s*第二行(?:是|为|[：:])\s*([^\r\n。；]+?)(?:[。；]|$)/);
    if (file && lines && /写入两行/.test(goal) && !/第三行|追加|如果|若/.test(goal)) intent.content=lines[1]+'\n'+lines[2];
    return intent;
  }
  if (file && /读取|读一下|查看|提取/.test(goal) && /\.(?:txt|csv|tsv|md|json|log|ini|xml|yaml|yml)$/i.test(file)) return {tool:'read_file',file,write:false};
  return null;
}

export function sameTarget(intent, file) {
  return !intent?.file || (typeof file==='string' && key(intent.file)===key(file));
}

// 明确的单文件替换必须由实际读取的字节生成，不能使用模型回忆或猜测的旧值。
export function replacement(intent, snapshot) {
  if (!snapshot) throw new Error('未取得完整原文快照，不能替换。');
  const source = snapshot.toString('utf8');
  if (!Buffer.from(source).equals(snapshot)) throw new Error('原文不是有效 UTF-8，不能替换。');
  const {before,after} = intent.replace;
  const pos = source.indexOf(before);
  if (pos < 0 || pos !== source.lastIndexOf(before)) throw new Error('原文没有唯一匹配，请指明要替换的位置。');
  if (before===after) throw new Error('新旧文字相同，没有需要写回的更改。');
  return source.slice(0,pos)+after+source.slice(pos+before.length);
}

export function plannedCall(intent, snapshots) {
  if (!intent) return null;
  if (intent.pair) return {tool:intent.tool,arg:intent.pair.join(' -> ')};
  if (!intent.file) return null;
  if (!intent.write) return {tool:'read_file',arg:intent.file};
  if (intent.replace) {
    const snapshot=snapshots.get(key(intent.file));
    if (!snapshot) return {tool:'read_file',arg:intent.file};
    return {tool:'write_file',arg:JSON.stringify({path:intent.file,content:replacement(intent,snapshot)})};
  }
  if (intent.content) return {tool:'write_file',arg:JSON.stringify({path:intent.file,content:intent.content})};
  return null;
}

// 仅处理没有引号、嵌入分隔符或空字段的简单分组表；复杂 CSV 不能做猜测式汇总。
function simpleGroupSum(goal,text) {
  if (!/相加|求和|合计/.test(goal) || !/只(?:输出|返回)|仅(?:输出|返回)/.test(goal) || /["\t]/.test(text)) return null;
  const rows=text.trim().split(/\r?\n/).map(line=>line.split(',').map(s=>s.trim()));
  if (rows.length<2 || rows.some(r=>r.length!==2||r.some(s=>!s))) return null;
  const [,column]=rows.shift();
  const groups=[...new Set(rows.map(r=>r[0]))].filter(s=>goal.includes(s));
  if (groups.length!==1 || !goal.includes(column) || /除|不含|之外|大于|小于|前\d|后\d|第\d/.test(goal)) return null;
  const sum=exactBatch('求和\n'+rows.filter(r=>r[0]===groups[0]).map(r=>r[1]).join('\n'));
  return sum?.split('合计：')[1] || null;
}

export function readEvidence(goal, text, file) {
  if (/摘要|总结|分析|翻译|解释一下|并且|分别|所有编号/.test(goal)) return null;
  if (/\.csv$/i.test(file)) return simpleGroupSum(goal,text);
  const label=goal.match(/(封签|订单|批次|物流|快递|工单|发货|合同|票据|设备|商品|项目)(?:编号|单号|号|编码|代码)/)?.[1];
  if (label && !/以及|和|同时|多个|第[一二三\d]+个/.test(goal)) {
    const matches=[...text.matchAll(new RegExp(label+'(?:编号|单号|号|编码|代码)?[：: \\t]+([A-Za-z0-9][A-Za-z0-9_.-]*)','g'))];
    if (matches.length===1) return matches[0][1].replace(/\.$/,'');
  }
  if (/(?:告诉我|只返回|仅输出|查看|读出)(?:它的|文件的)?第一行(?:内容)?[，。！？\s]*$/.test(goal)) return text.split(/\r?\n/)[0] || null;
  return null;
}

export function fileResult({intent,goal,calls,stalled}) {
  const effects=calls.filter(c=>mutations.has(c.tool));
  const last=effects.at(-1);
  const read=calls.findLast(c=>c.tool==='read_file');
  const fail = reason => ({failed:true,answer:'任务未完成：'+reason,verdict:{done:false,reason}});
  const pass = (answer,reason) => ({failed:false,answer,verdict:{done:true,reason}});
  if (intent?.write || last) {
    if (stalled) return fail(stalled);
    if (last && !last.ok) return fail(last.text);
    if (intent?.write && !effects.some(c=>c.tool===intent.tool && c.ok && c.verified)) {
      return fail((read && !read.ok ? read.text+'；' : '')+'没有可核验的 '+intent.tool+' 成功记录，无法确认文件已修改。');
    }
    if (!last?.verified || effects.some(c=>!c.ok || !c.verified)) return fail('文件操作未全部核验，请检查操作记录。');
    return pass(effects.map(c=>c.text).join('\n'),'文件操作已核验');
  }
  if (intent?.tool==='read_file') {
    if (!read?.ok) return fail(read?.text || stalled || '没有读取到目标文件。');
    if (!sameTarget(intent,read.arg)) return fail('读取的不是请求中的文件。');
    const answer=readEvidence(goal,read.text,intent.file);
    if (answer) return pass(answer,'已从文件原文提取并核对');
  }
  return null;
}
