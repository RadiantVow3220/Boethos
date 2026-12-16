// train/build_agent_data.mjs - 把工具选择样本放进真实 agent 执行器上下文（计划/历史/观察），
// 同时清洗对话数据。输出 v3 训练集。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_DEFS } from '../agent-tools.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(ROOT, 'data');

const toolList = TOOL_DEFS.map((t) => `- ${t.name}: ${String(t.desc).slice(0, 70)}`).join('\n');

function agentSystem(plan, obs, history, permission = '完全') {
  return '你是 boethos 的执行器。只输出一行 JSON，不要解释。\n'
    + '格式：{"tool":"工具名","arg":"参数"}；能直接回答时输出 {"tool":"done","arg":""}。\n'
    + '权限：' + permission + '（只读/标准/完全）。\n'
    + '可用工具：\n' + toolList + '\n'
    + '计划：\n' + plan.map((s, i) => `${i + 1}. [${s.status}] ${s.title}`).join('\n') + '\n'
    + '最近屏幕观察（OCR/窗口）：\n' + obs + '\n\n'
    + '规则：每次打开/点击后系统会把屏幕 OCR 附在上面；必须先看观察再决定下一步。不确定就调用 observe；不要输出你无法执行的命令当作执行结果，只有工具返回才算执行，不要只给命令代码块。放歌用 music_play，失败不要重复。\n\n'
    + '最近对话：\nuser: （见当前任务）\n\n已执行：\n' + history;
}

const readJsonl = (p) => fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map(JSON.parse);

const toolRows = readJsonl(path.join(DATA, 'tool_choice_train.jsonl'));
const toolValRows = readJsonl(path.join(DATA, 'tool_choice_val.jsonl'));

const plans = [
  [{ title: '理解请求', status: 'done' }, { title: '选择并调用工具', status: 'pending' }],
  [{ title: '确认目标', status: 'done' }, { title: '执行下一步', status: 'in_progress' }, { title: '验证结果', status: 'pending' }],
];
const observations = [
  '（还没观察；可调用 observe 查看屏幕）',
  '屏幕文字（OCR 14 行）：网易云音乐 搜索 我的音乐 云盘 推荐',
  '屏幕文字（OCR 9 行）：记事本 文件 编辑 查看 行 1，列 1',
];
const histories = [
  '',
  '调用 open_app（cloudmusic）→ 已打开并切到前台\n调用 observe → 屏幕文字（OCR 12 行）',
];

function makeRow(row, i) {
  const user = row.messages[1].content;
  const assistant = row.messages[2].content;
  const plan = plans[i % plans.length];
  const obs = observations[i % observations.length];
  const hist = histories[i % histories.length];
  return {
    messages: [
      { role: 'system', content: agentSystem(plan, obs, hist) },
      { role: 'user', content: user },
      { role: 'assistant', content: assistant },
    ],
  };
}

const agentTrain = [];
toolRows.forEach((r, i) => {
  agentTrain.push(makeRow(r, i));
  agentTrain.push(makeRow(r, i + 1));
});
const agentVal = toolValRows.map((r, i) => makeRow(r, i));

const write = (name, rows) => fs.writeFileSync(path.join(DATA, name), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
write('agent_tool_train.jsonl', agentTrain);
write('agent_tool_val.jsonl', agentVal);

// 对话清洗：去掉天气等无工具证据的事实陈述
const BAD = /(检索显示|查询到|已获取|显示今天|今天多云|今天晴|今天有雨|度，|℃，)/;
const dialogRows = readJsonl(path.join(DATA, 'dialogues_clean.jsonl'))
  .filter((r) => !BAD.test(r.assistant))
  .map((r) => ({
    messages: [
      { role: 'system', content: '你是 boethos，本地 Windows 工作助理。回答简洁、直接、可执行，不要客套，不要编造没有验证的结果。' },
      { role: 'user', content: r.user },
      { role: 'assistant', content: r.assistant },
    ],
  }));
write('dialogues_train_v3.jsonl', dialogRows);

console.log(JSON.stringify({ agentTrain: agentTrain.length, agentVal: agentVal.length, dialogues: dialogRows.length }, null, 2));
