// train/ingest.mjs - 合并 35B 合成数据 + 种子，校验、去重、切分训练/验证集。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_DEFS } from '../agent-tools.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const GEN = path.join(ROOT, 'gen');
const DATA = path.join(ROOT, 'data');
const TOOL_SYSTEM = `你是 boethos 的执行器。只输出一行 JSON：{"tool":"工具名","arg":"参数"}；不需要工具时输出 {"tool":"done","arg":""}。
不要解释，不要 markdown。权限不足时仍选择最合适的工具。`;
const DIALOG_SYSTEM = '你是 boethos，本地 Windows 工作助理。回答简洁、直接、可执行，不要客套，不要编造没有验证的结果。';

const validTools = new Set(TOOL_DEFS.map((t) => t.name).concat(['done']));

function readJsonl(p) {
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
function readArray(p) {
  if (!fs.existsSync(p)) return [];
  try {
    const a = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
}

const toolRows = [];
const seenUser = new Set();
const badTools = new Set();
for (const f of fs.readdirSync(GEN).filter((x) => /^(?:r\d+-)?tool-\d+-out\.txt$/.test(x)).sort()) {
  for (const o of readArray(path.join(GEN, f))) {
    const user = String(o.user || '').trim();
    const tool = String(o.tool || '').trim();
    const arg = String(o.arg || '').trim();
    if (!user || !tool) continue;
    if (!validTools.has(tool)) { badTools.add(tool); continue; }
    if (seenUser.has(user)) continue;
    seenUser.add(user);
    toolRows.push({ user, tool, arg });
  }
}
// 种子（build_tool_data 生成）
for (const row of readJsonl(path.join(DATA, 'tool_choice_seed.jsonl'))) {
  const user = row.messages[1].content;
  if (seenUser.has(user)) continue;
  const a = JSON.parse(row.messages[2].content);
  seenUser.add(user);
  toolRows.push({ user, tool: a.tool, arg: a.arg || '' });
}

const dialogRows = readJsonl(path.join(DATA, 'dialogues_clean.jsonl')).map((r) => ({
  user: r.user,
  assistant: r.assistant,
}));

function shuffle(a, seed = 42) {
  let s = seed;
  const rnd = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
shuffle(toolRows);
shuffle(dialogRows);

const TOOL_VAL = Math.min(200, Math.max(20, Math.floor(toolRows.length * 0.1)));
const DIALOG_VAL = Math.min(100, Math.max(10, Math.floor(dialogRows.length * 0.1)));
const toolVal = toolRows.slice(0, TOOL_VAL);
const toolTrain = toolRows.slice(TOOL_VAL);
const dialogVal = dialogRows.slice(0, DIALOG_VAL);
const dialogTrain = dialogRows.slice(DIALOG_VAL);

const toTool = (r) => ({
  messages: [
    { role: 'system', content: TOOL_SYSTEM },
    { role: 'user', content: r.user },
    { role: 'assistant', content: JSON.stringify({ tool: r.tool, arg: r.arg }) },
  ],
});
const toDialog = (r) => ({
  messages: [
    { role: 'system', content: DIALOG_SYSTEM },
    { role: 'user', content: r.user },
    { role: 'assistant', content: r.assistant },
  ],
});

const write = (name, rows) => fs.writeFileSync(path.join(DATA, name), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
write('tool_choice_train.jsonl', toolTrain.map(toTool));
write('tool_choice_val.jsonl', toolVal.map(toTool));
write('dialogues_train.jsonl', dialogTrain.map(toDialog));
write('dialogues_val.jsonl', dialogVal.map(toDialog));

console.log(JSON.stringify({
  tools: toolRows.length, toolTrain: toolTrain.length, toolVal: toolVal.length,
  dialogues: dialogRows.length, dialogTrain: dialogTrain.length, dialogVal: dialogVal.length,
  badToolNames: [...badTools].slice(0, 10),
}, null, 2));
