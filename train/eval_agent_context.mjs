// train/eval_agent_context.mjs - 用 agent 执行器上下文评测工具选择（服务端）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf('--' + n);
  return i >= 0 ? argv[i + 1] : d;
};
const URL_ = arg('url', 'http://127.0.0.1:11714').replace(/\/$/, '');
const dataPath = arg('data', path.join(ROOT, 'data', 'agent_tool_val.jsonl'));

const rows = fs.readFileSync(dataPath, 'utf8').split('\n').filter(Boolean).map(JSON.parse);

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
const fails = [];
for (const row of rows) {
  const want = JSON.parse(row.messages[row.messages.length - 1].content).tool;
  const r = await fetch(URL_ + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'local',
      temperature: 0,
      max_tokens: 120,
      chat_template_kwargs: { enable_thinking: false },
      messages: row.messages.slice(0, -1),
    }),
  });
  const j = await r.json();
  const text = j.choices?.[0]?.message?.content || '';
  const got = extractJsonTool(text);
  if (got === want) pass++;
  else fails.push({ want, got, text: text.slice(0, 120) });
}
console.log(`${pass}/${rows.length} correct (${Math.round((pass / rows.length) * 100)}%)`);
for (const f of fails.slice(0, 8)) console.log('FAIL want=', f.want, 'got=', f.got, JSON.stringify(f.text));
