import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readAttachments } from '../attachments.mjs';

const file = (name, bytes) => ({ name, data: Buffer.from(bytes).toString('base64') });
const png = { name: '示例.png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZfkAAAAASUVORK5CYII=' };

// 只在内存里构造小型 OOXML 样本；不依赖 Office 或第三方 Python 包。
function archive(name, entries) {
  const program = `
import io, json, sys, zipfile
out = io.BytesIO()
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for key, text in json.load(sys.stdin.buffer).items():
        z.writestr(key, text)
sys.stdout.buffer.write(out.getvalue())`;
  const result = spawnSync('python', ['-I', '-B', '-c', program], {
    input: JSON.stringify(entries), windowsHide: true, timeout: 10000,
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr.toString());
  return file(name, result.stdout);
}

test('附件：UTF-8 正文按原顺序拼接，忽略 BOM，不把原始数据放入元信息', async () => {
  const files = [file('项目.MD', '﻿# 计划'), file('demo.py', 'print(1)'), file('表.csv', 'a,b'), file('x.json', '{}')];
  const { text, items } = await readAttachments(files);
  assert.match(text, /项目\.MD[^]*# 计划[^]*demo\.py[^]*print\(1\)[^]*表\.csv[^]*a,b[^]*x\.json[^]*\{\}/);
  assert.ok(!text.includes('﻿'));
  assert.deepEqual(items, files.map(({ name }, i) => ({ name, chars: [4, 8, 3, 2][i], truncated: false })));
});

test('附件：总预算包含文件名和分隔符，短文件剩余额度平分，不能截断代理对', async () => {
  const long = '🌱'.repeat(5000);
  const { text, items } = await readAttachments([file('a.txt', long), file('b.js', long), file('c.txt', '短文')]);
  assert.ok(text.length <= 6000 && text.isWellFormed());
  assert.ok(items[0].chars > 2850 && Math.abs(items[0].chars - items[1].chars) <= 2);
  assert.deepEqual(items.map(i => i.truncated), [true, true, false]);
  assert.match(text, /短文/);
});

test('附件：先验证整批数量、单件和总字节数，再调用解析器', async () => {
  const full = file('a.txt', Buffer.alloc(4 * 1024 * 1024, 97));
  await assert.rejects(readAttachments([]), /附件/);
  await assert.rejects(readAttachments(Array(9).fill(png)), /8/);
  await assert.rejects(readAttachments([file('x.txt', Buffer.alloc(4 * 1024 * 1024 + 1))]), /4/);
  let calls = 0;
  await assert.rejects(readAttachments([png, full, full], { vision: () => { calls++; } }), /8/);
  assert.equal(calls, 0);
  const r = await readAttachments([full, { ...full, name: 'b.txt' }]);
  assert.equal(r.items.length, 2);
});

test('附件：格式、编码、空内容和文件名无效时不静默忽略', async () => {
  for (const bad of [null, {}, file('../x.txt', 'x'), file('x\ny.txt', 'x'), file('a.bin', 'x'),
    file('a.txt', ''), file('x.md', [0xff]), file('y.js', 'a\0b'), file('bad.png', 'image'),
    { ...png, name: 'x.webp' }, { name: 'x.txt', data: 'eH==' }, { name: 'x.txt', data: 'YWJj!!!!' },
    { name: 'x.txt', data: 'data:text/plain;base64,YWJj' }]) {
    await assert.rejects(readAttachments([file('ok.txt', 'x'), bad]), /附件/);
  }
});

test('附件：仅把已识别的图片交给视觉回调；模型不可用、空结果或取消时不假装成功', async () => {
  const ctrl = new AbortController();
  const result = await readAttachments([png], { signal: ctrl.signal, vision: async input => {
    assert.deepEqual(input, { ...png, mime: 'image/png', signal: ctrl.signal });
    return '图片描述';
  } });
  assert.match(result.text, /图片描述/);
  await assert.rejects(readAttachments([png]), /视觉/);
  await assert.rejects(readAttachments([png], { vision: async () => '' }), /视觉/);
  await assert.rejects(readAttachments([png], { vision: async () => { throw Error(png.data); } }), e => /视觉/.test(e.message) && !e.message.includes(png.data));
  ctrl.abort();
  await assert.rejects(readAttachments([png], { signal: ctrl.signal }), { name: 'AbortError' });
});

test('附件：JPEG 和 WebP 传递正确 MIME，测试使用内存中的单像素样本', async () => {
  const samples = [
    { name: 'a.JPG', data: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQgJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJ/AB//Z' },
    { name: 'b.webp', data: 'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v02aAA=' },
  ];
  const result = await readAttachments(samples, { vision: async ({ mime }) => mime });
  assert.match(result.text, /image\/jpeg[^]*image\/webp/);
});

test('附件：读取 Word 段落和表格、Excel 共享字符串与内联单元格、幻灯片正文', async () => {
  const word = archive('报告.docx', {
    'word/document.xml': '<w:document xmlns:w="urn:word"><w:body><w:p><w:r><w:t>中文 &amp; </w:t></w:r><w:r><w:t>正文</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>表格</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
  });
  const excel = archive('数据.xlsx', {
    'xl/sharedStrings.xml': '<sst><si><t>金额</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="inlineStr"><is><t>合计</t></is></c><c><v>42</v></c></row></sheetData></worksheet>',
  });
  const slides = archive('介绍.pptx', {
    'ppt/slides/slide10.xml': '<sld><p><t>末页</t></p></sld>',
    'ppt/slides/slide2.xml': '<sld><p><t>次页</t></p></sld>',
  });
  const { text, items } = await readAttachments([word, excel, slides]);
  assert.match(text, /中文 & 正文[^]*表格[^]*金额[^]*合计[^]*42[^]*次页[^]*末页/);
  assert.ok(items.every(i => !i.truncated));
});

test('附件：按工作簿关系表排序、保留空单元格，不计算公式或加载外部文件', async () => {
  const excel = archive('数据.xlsx', {
    'xl/workbook.xml': '<workbook xmlns:r="urn:rels"><sheets><sheet name="一月" r:id="b"/><sheet name="二月" r:id="a"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="a" Target="worksheets/sheet1.xml"/><Relationship Id="b" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c r="A1"><f>SUM(A2:A4)</f></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row><c r="A1"><v>123</v></c><c r="C1"><v>321</v></c></row></sheetData></worksheet>',
  });
  const result = await readAttachments([excel]);
  assert.match(result.text, /一月\n123\t\t321\n工作表：二月\n=SUM\(A2:A4\)/);
});

test('附件：无效 Office、类型不匹配或没有正文时返回明确错误', async () => {
  await assert.rejects(readAttachments([file('坏文件.docx', 'not a zip')]), /坏文件\.docx/);
  await assert.rejects(readAttachments([archive('空.xlsx', { 'word/document.xml': '<document/>' })]), /空\.xlsx/);
  await assert.rejects(readAttachments([archive('空.docx', { 'word/document.xml': '<document><p/></document>' })]), /空\.docx/);
});
