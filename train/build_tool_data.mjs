// train/build_tool_data.mjs - 从工具目录生成「工具选择」SFT 种子集。
// 输出 train/data/tool_choice_seed.jsonl（后续可用强模型扩写）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_DEFS } from '../agent-tools.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(ROOT, 'data', 'tool_choice_seed.jsonl');

const SYSTEM = `你是 boethos 的执行器。只输出一行 JSON：{"tool":"工具名","arg":"参数"}；不需要工具时输出 {"tool":"done","arg":""}。
不要解释，不要 markdown。权限不足时仍选择最合适的工具。`;

const EXAMPLES = {
  time: ['现在几点', '几号了', '今天星期几'],
  observe: ['现在屏幕上是什么', '看看当前窗口有什么', '屏幕上有没有报错'],
  read_file: ['读一下 D:\\AI\\boethos\\README.md', '打开 D:\\AI\\note.txt 看看内容'],
  write_file: ['把 hello 写到 D:\\AI\\tmp\\a.txt', '在 D:\\AI\\x.md 里写一行标题'],
  shell: ['列出 D:\\AI 下的文件', '看看当前目录'],
  powershell: ['CPU 占用最高的三个进程', '本机还剩多少内存', '查一下 8787 端口谁在听'],
  cmd: ['看一下 ipconfig', '查看主机名', '列出当前网络连接'],
  foreground: ['把网易云切到前台', '让记事本到最前面'],
  clipboard: ['把剪贴板内容读出来', '把这句话复制到剪贴板'],
  open_app: ['打开记事本', '启动计算器', '打开网易云音乐'],
  open_url: ['打开 bilibili', '在浏览器打开 github.com'],
  click_text: ['点击屏幕上的“登录”', '点一下“确定”按钮'],
  type_text: ['在当前窗口输入 hello', '把这段话打进去'],
  press_key: ['按一下回车', '按下 Ctrl+S'],
  wait: ['等 3 秒', '等一会儿再看'],
  office_read: ['读一下 D:\\AI\\report.docx', '看看这个表格 D:\\AI\\data.xlsx'],
  outlook_read: ['看看最新一封邮件', '读一下 Outlook 阅读窗格'],
  web_search: ['搜一下今天的新闻', '查一下 Qwen 最新版本'],
  browser_control: ['刷新当前网页', '打开浏览器新标签页'],
  music_play: ['播放周杰伦的稻香', '放一首安静的歌', '来一首陈奕迅'],
  music_stop: ['停止播放', '别放了', '关掉音乐'],
};

const HARD = [
  { user: '网易云在后台，把它弄到前面来', tool: 'foreground', arg: 'cloudmusic' },
  { user: '打开网易云然后放稻香', tool: 'music_play', arg: '周杰伦 稻香' },
  { user: '看看 CPU 谁占得最多', tool: 'powershell', arg: 'Get-Process | Sort-Object CPU -Descending | Select-Object -First 5' },
  { user: '查一下 8787 端口', tool: 'powershell', arg: 'Get-NetTCPConnection -LocalPort 8787' },
  { user: '把记事本里的内容念出来', tool: 'observe', arg: '' },
  { user: '读一下 D:\\AI\\boethos\\package.json', tool: 'read_file', arg: 'D:\\AI\\boethos\\package.json' },
  { user: '在 D:\\AI\\tmp\\log.txt 写一句 done', tool: 'write_file', arg: 'D:\\AI\\tmp\\log.txt|done' },
  { user: '按 Ctrl+F 搜索', tool: 'press_key', arg: '^f' },
  { user: '现在几点了？', tool: 'time', arg: '' },
  { user: '你好', tool: 'done', arg: '' },
  { user: '谢谢', tool: 'done', arg: '' },
  { user: '你是谁', tool: 'done', arg: '' },
];

function keyOf(def) {
  return def.name;
}

const rows = [];
const add = (user, tool, arg) => {
  rows.push({
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: user },
      { role: 'assistant', content: JSON.stringify({ tool, arg: String(arg || '') }) },
    ],
  });
};

for (const def of TOOL_DEFS) {
  if (!keyOf(def)) continue;
  const samples = EXAMPLES[def.name] || [];
  for (const user of samples) add(user, def.name, '');
}
for (const h of HARD) add(h.user, h.tool, h.arg);

// 去重（按 user 文本）
const seen = new Set();
const unique = rows.filter((r) => {
  const k = r.messages[1].content;
  if (seen.has(k)) return false;
  seen.add(k);
  return true;
});

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, unique.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
console.log(`tools=${TOOL_DEFS.length} examples=${unique.length} -> ${OUT}`);
