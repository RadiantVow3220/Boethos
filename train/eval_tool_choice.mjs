// train/eval_tool_choice.mjs - 工具选择准确率评测（base vs tuned）。
// 用法: node eval_tool_choice.mjs --data data/tool_choice_val.jsonl --url http://127.0.0.1:11711
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf('--' + n);
  return i >= 0 ? argv[i + 1] : d;
};
const URL_ = arg('url', 'http://127.0.0.1:11711').replace(/\/$/, '');
const dataPath = arg('data', path.join(ROOT, 'data', 'tool_choice_val.jsonl'));
const limit = Number(arg('limit', '0')) || Infinity;

const rows = fs.readFileSync(dataPath, 'utf8').split('\n').filter(Boolean).map(JSON.parse).slice(0, limit);

function expectedTool(row) {
  try {
    return JSON.parse(row.messages[row.messages.length - 1].content).tool;
  } catch {
    return null;
  }
}

async function ask(messages) {
  const r = await fetch(URL_ + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'local',
      temperature: 0,
      max_tokens: 120,
      chat_template_kwargs: { enable_thinking: false },
      messages,
    }),
  });
  const j = await r.json();
  return j.choices?.[0]?.message?.content || '';
}

function extractJsonTool(text) {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)).tool; } catch { return null; }
      }
    }
  }
  return null;
}

let pass = 0;
let n = 0;
const fails = [];
for (const row of rows) {
  const want = expectedTool(row);
  const text = await ask(row.messages.slice(0, -1));
  const got = extractJsonTool(text);
  n++;
  if (got === want) pass++;
  else fails.push({ want, got, text: text.slice(0, 120) });
}
console.log(`${pass}/${n} correct (${Math.round((pass / Math.max(n, 1)) * 100)}%)`);
for (const f of fails.slice(0, 10)) console.log('FAIL want=', f.want, 'got=', f.got, JSON.stringify(f.text));
process.exit(pass / Math.max(n, 1) >= 0.8 ? 0 : 1);
