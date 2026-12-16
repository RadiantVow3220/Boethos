// train/gen_local.mjs - 用本地 35B-A3B 合成训练数据（无需外部 API）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const GEN = path.join(ROOT, 'gen');
const URL_ = process.argv.includes('--url')
  ? process.argv[process.argv.indexOf('--url') + 1]
  : 'http://127.0.0.1:11712/v1/chat/completions';

const files = fs.readdirSync(GEN)
  .filter((f) => /^(?:r\d+-)?(tool|dialog)-\d+\.txt$/.test(f))
  .sort();

function extractArray(text) {
  const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start < 0 || end <= start) return null;
  const raw = cleaned.slice(start, end + 1);
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : null;
  } catch {
    return null;
  }
}

async function ask(prompt) {
  const r = await fetch(URL_, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'local',
      temperature: 0.7,
      max_tokens: 3500,
      chat_template_kwargs: { enable_thinking: false },
      messages: [
        { role: 'system', content: '你是数据集作者，严格执行用户要求，只输出 JSON 数组，不要解释。' },
        { role: 'user', content: prompt + '\n\n注意：本次只生成 25 条样本，输出必须完整、可被 JSON.parse。' },
      ],
    }),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  return j.choices?.[0]?.message?.content || '';
}

let total = 0;
for (const f of files) {
  const base = f.replace(/\.txt$/, '');
  const outPath = path.join(GEN, base + '-out.txt');
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) {
    console.log('skip', base);
    continue;
  }
  const prompt = fs.readFileSync(path.join(GEN, f), 'utf8');
  const t0 = Date.now();
  let text = '';
  let arr = null;
  for (let attempt = 0; attempt < 2 && !arr; attempt++) {
    text = await ask(prompt);
    arr = extractArray(text);
    if (!arr) {
      text = await ask(prompt + '\n\n上次输出不是合法 JSON 数组。只输出一个 JSON 数组，每个元素严格符合格式，25 条以内。');
      arr = extractArray(text);
    }
  }
  if (arr) {
    fs.writeFileSync(outPath, JSON.stringify(arr, null, 0), 'utf8');
    total += arr.length;
    console.log(base, 'ok', arr.length, Math.round((Date.now() - t0) / 1000) + 's');
  } else {
    fs.writeFileSync(path.join(GEN, base + '-raw.txt'), text, 'utf8');
    console.log(base, 'FAILED', Math.round((Date.now() - t0) / 1000) + 's');
  }
}
console.log('total generated:', total);
