// train/clean_dialogues.mjs - 过滤“无工具证据却声称正在/已经执行”的对话样本。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const GEN = path.join(ROOT, 'gen');
const DATA = path.join(ROOT, 'data');

const BAD_PREFIX = /^(正在|已|已经|马上|立刻|这就)/;
const BAD_TEXT = /(正在检索|正在尝试|正在打开|正在执行|请稍等|已经为您|已为您)/;

const seen = new Set();
const rows = [];

function add(user, assistant) {
  user = String(user || '').trim();
  assistant = String(assistant || '').trim();
  if (!user || !assistant || seen.has(user)) return;
  if (BAD_PREFIX.test(assistant) || BAD_TEXT.test(assistant)) return;
  seen.add(user);
  rows.push({ user, assistant });
}

for (const f of fs.readdirSync(GEN).filter((x) => /^(?:r\d+-)?dialog-\d+-out\.txt$/.test(x)).sort()) {
  try {
    const arr = JSON.parse(fs.readFileSync(path.join(GEN, f), 'utf8'));
    for (const o of arr) add(o.user, o.assistant || o.answer);
  } catch { }
}
// 种子
const seedPath = path.join(DATA, 'dialogues_seed.jsonl');
if (fs.existsSync(seedPath)) {
  for (const line of fs.readFileSync(seedPath, 'utf8').split('\n').filter(Boolean)) {
    const j = JSON.parse(line);
    add(j.messages[1].content, j.messages[2].content);
  }
}

fs.writeFileSync(
  path.join(DATA, 'dialogues_clean.jsonl'),
  rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
  'utf8'
);
console.log(JSON.stringify({ clean: rows.length }, null, 2));
