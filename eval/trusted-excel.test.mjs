// 聊天接口回归：上传 xlsx 的精确合计/计数直接由程序回答，不调用模型猜数字。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { startServer } from './server-fixture.mjs';

function workbook(tables) {
  const entries = {}, sheets = [], rels = [];
  for (const [i, [name, rows]] of Object.entries(tables).entries()) {
    sheets.push(`<sheet name="${name}" r:id="s${i}"/>`);
    rels.push(`<Relationship Id="s${i}" Target="worksheets/sheet${i+1}.xml"/>`);
    const body = rows.map(([n, ...values]) => `<row r="${n}">` + values.map((value, col) => {
      const addr = String.fromCharCode(65 + col) + n;
      if (value === null) return '';
      if (typeof value === 'number') return `<c r="${addr}"><v>${value}</v></c>`;
      return `<c r="${addr}" t="inlineStr"><is><t>${value}</t></is></c>`;
    }).join('') + '</row>').join('');
    entries[`xl/worksheets/sheet${i + 1}.xml`] = `<worksheet><sheetData>${body}</sheetData></worksheet>`;
  }
  entries['xl/workbook.xml'] = `<workbook xmlns:r="urn:id"><sheets>${sheets.join('')}</sheets></workbook>`;
  entries['xl/_rels/workbook.xml.rels'] = `<Relationships>${rels.join('')}</Relationships>`;
  const zip = spawnSync('python', ['-I', '-B', '-S', '-c', `
import io,json,sys,zipfile
buf=io.BytesIO()
with zipfile.ZipFile(buf,'w',zipfile.ZIP_DEFLATED) as z:
    for k,v in json.load(sys.stdin.buffer).items(): z.writestr(k,v)
sys.stdout.buffer.write(buf.getvalue())`], { input: JSON.stringify(entries), timeout: 10000, windowsHide: true });
  assert.equal(zip.status, 0, zip.stderr?.toString());
  return { name: '统计.xlsx', data: zip.stdout.toString('base64') };
}

async function chat(s, content, attachments) {
  const res = await s.post('/api/chat', { messages: [{ role: 'user', content }], options: { brain: 'normal', agent: false }, attachments });
  const out = { answer: '', trace: [] };
  let buf = '';
  for await (const piece of res.body.pipeThrough(new TextDecoderStream())) {
    const lines = (buf + piece).split('\n'); buf = lines.pop();
    for (const line of lines) {
      if (line.startsWith(': trace=')) out.trace.push(JSON.parse(line.slice(8)));
      else if (line.startsWith('data: {')) out.answer += JSON.parse(line.slice(6)).delta || '';
    }
  }
  return out;
}

const headers = [1, '品名', '数量', '状态'];
const receipt = [headers, [2, '蓝盒', 17, '合格'], [3, '黄盒', 8, '合格'], [4, '蓝盒', 6, '退回'], [5, '蓝盒', 23, '合格']];
const file = workbook({ 计划: [headers, [2, '蓝盒', 630, '合格']], 实收: receipt });
const question = '只用“实收”表，蓝盒且合格的数量合计是多少？仅输出合计的整数。';

test('聊天：表格精确计算直接返回程序结果，不调用模型', async t => {
  const s = await startServer(t);
  const r = await chat(s, question, [file]);
  assert.equal(s.requests.length, 0, '精确计算不应请求模型');
  assert.equal(r.answer, '40');
  assert.ok(r.trace.some(e => e.name === '表格精确计算' && e.ok === true && /实收/.test(e.summary || '')));
});

test('聊天：无法唯一确定的表格问题明确拒绝，不让模型猜数字', async t => {
  const s = await startServer(t);
  const r = await chat(s, '实收表，蓝盒或黄盒的数量合计是多少？', [file]);
  assert.equal(s.requests.length, 0, '有歧义的表格计算不应交给模型');
  assert.match(r.answer, /无法精确计算/);
  assert.ok(r.trace.some(e => e.name === '表格精确计算' && e.ok === false));
});

test('聊天：非计算类附件问题仍交给模型分析', async t => {
  const s = await startServer(t);
  const r = await chat(s, '请概括这个工作簿。', [file]);
  assert.equal(s.requests.length, 1);
  assert.match(r.answer, /完成/);
  assert.ok(!r.trace.some(e => e.name === '表格精确计算'));
});
