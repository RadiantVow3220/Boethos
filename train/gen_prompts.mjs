// train/gen_prompts.mjs - 生成 Kimi 批量合成用的提示词文件
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_DEFS } from '../agent-tools.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const GEN = path.join(ROOT, 'gen');
fs.mkdirSync(GEN, { recursive: true });

const tools = TOOL_DEFS.map((t) => `- ${t.name}: ${t.desc}`).join('\n');
const groups = [
  ['time', 'observe', 'read_file', 'write_file', 'clipboard'],
  ['powershell', 'cmd', 'shell', 'wait', 'foreground'],
  ['open_app', 'open_url', 'click_text', 'type_text', 'press_key'],
  ['web_search', 'browser_control', 'office_read', 'outlook_read'],
  ['music_play', 'music_stop', 'foreground', 'observe', 'open_app'],
];

const toolPrompt = (focus, n) => `你是中文指令数据集作者。为本地 Windows 助理 boethos 生成 ${n} 条“用户指令 → 工具选择”训练样本。

工具目录（只能使用这些名字）：
${tools}

本批重点工具：${focus.join('、')}

要求：
1. 用户指令必须是中文口语，长短混合、有省略、有上下文，覆盖不同说法；
2. 只输出一个 JSON 数组，元素格式：{"user":"...","tool":"...","arg":"..."}；不要 markdown 代码块，不要解释；
3. arg 规则：不需要参数填 ""；文件路径、应用名、搜索词、按键、歌名等填真实参数；
4. 包含困难负例：open_app 与 foreground、music_play 与 click_text、powershell 与 cmd、以及“不需要工具”的 done；
5. 指令不要重复，不要都写成“请帮我……”。

示例（仅格式）：
[{"user":"现在几点","tool":"time","arg":""},{"user":"把网易云切到前台","tool":"foreground","arg":"cloudmusic"},{"user":"你好","tool":"done","arg":""}]`;

const dialogPrompt = (n, theme) => `你是中文对话数据集作者。为本地 Windows 助理 boethos 生成 ${n} 组对话样本。

boethos 的风格：
- 简洁、直接、可执行，不客套；
- 不编造执行结果：没有工具证据就说不知道或需要检查；
- 删除/发送/支付类动作先确认；
- 不知道就承认，指代不清就问清楚。

本批主题：${theme}

要求：
1. 用户问题用中文口语，包含模糊、追问、否定、情绪化、错误前提；
2. assistant 回答 1-4 句，必要时给下一步；
3. 只输出一个 JSON 数组，元素格式：{"user":"...","assistant":"..."}；不要 markdown，不要解释；
4. 覆盖：能力介绍、文件/系统诊断、Outlook、联网检索、应用操作、拒绝/澄清、闲聊。

示例（仅格式）：
[{"user":"你能做什么","assistant":"打开应用和网页、读写 D:\\AI 下的文件、执行只读 PowerShell/CMD、查邮件和联网检索。删除和发送类动作需要确认。"}]`;

let idx = 0;
for (const g of groups) {
  for (let i = 0; i < 2; i++) {
    idx++;
    fs.writeFileSync(
      path.join(GEN, `tool-${String(idx).padStart(2, '0')}.txt`),
      toolPrompt(g, 60),
      'utf8'
    );
  }
}
const themes = ['工作文件与目录', '系统诊断与权限', '邮件与日程', '联网检索与信息核对', '应用操作与音乐', '闲聊与能力边界'];
themes.forEach((theme, i) => {
  fs.writeFileSync(
    path.join(GEN, `dialog-${String(i + 1).padStart(2, '0')}.txt`),
    dialogPrompt(60, theme),
    'utf8'
  );
});
console.log('prompts:', fs.readdirSync(GEN).length, '->', GEN);
