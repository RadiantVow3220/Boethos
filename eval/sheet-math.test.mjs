import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readAttachments } from '../attachments.mjs';
import { exactSheetAnswer } from '../sheet-math.mjs';

// 合成 OOXML，包含稀疏行、内联字符串及多个工作表；只在内存读写。
function workbook(tables) {
  const entries = {}, sheets = [], rels = [];
  for (const [i, [name, rows]] of Object.entries(tables).entries()) {
    sheets.push(`<sheet name="${name}" r:id="s${i}"/>`);
    rels.push(`<Relationship Id="s${i}" Target="worksheets/sheet${i+1}.xml"/>`);
    const body = rows.map(([n,...values]) => `<row r="${n}">` + values.map((value,col) => {
      const addr = String.fromCharCode(65+col) + n;
      if (value === null) return '';
      if (typeof value === 'object') return `<c r="${addr}" ${value.attrs || ''}>${value.xml}</c>`;
      if (typeof value === 'number') return `<c r="${addr}"><v>${value}</v></c>`;
      return `<c r="${addr}" t="inlineStr"><is><t>${value}</t></is></c>`;
    }).join('') + '</row>').join('');
    entries[`xl/worksheets/sheet${i+1}.xml`] = `<worksheet><sheetData>${body}</sheetData></worksheet>`;
  }
  entries['xl/workbook.xml'] = `<workbook xmlns:r="urn:id"><sheets>${sheets.join('')}</sheets></workbook>`;
  entries['xl/_rels/workbook.xml.rels'] = `<Relationships>${rels.join('')}</Relationships>`;
  const zip = spawnSync('python', ['-I','-B','-S','-c', `
import io,json,sys,zipfile
buf=io.BytesIO()
with zipfile.ZipFile(buf,'w',zipfile.ZIP_DEFLATED) as z:
    for k,v in json.load(sys.stdin.buffer).items(): z.writestr(k,v)
sys.stdout.buffer.write(buf.getvalue())`], {input:JSON.stringify(entries),timeout:10000,windowsHide:true});
  assert.equal(zip.status,0,zip.stderr?.toString());
  return {name:'统计.xlsx',data:zip.stdout.toString('base64')};
}

const question = '只用“实收”表，蓝盒且合格的数量合计是多少？仅输出合计的整数。';
const headers = [1,'品名','数量','状态'];
const receipt = [headers,[2,'蓝盒',17,'合格'],[3,'黄盒',8,'合格'],[4,'蓝盒',6,'退回'],[5,'蓝盒',23,'合格']];
const file = workbook({计划:[headers,[2,'蓝盒',630,'合格']],实收:receipt});
const parsed = await readAttachments([file]);
const answer = (goal, input = parsed) => exactSheetAnswer(goal,input);

test('复现联调样本：只选实收表的两条记录，输出 40 并保留真实行号', () => {
  const r = answer(question,{...parsed,text:'不应从扁平摘要猜测：蓝盒 9999 合格'});
  assert.equal(r.answer,'40');
  assert.match(r.summary,/实收.*2.*5/);
  assert.match(r.summary,/17.*23.*40/);
  assert.equal(answer('只用“计划”表，蓝盒且合格的数量合计是多少？').answer,'630');
});

test('支持明确表头等值条件、按实际记录计数及无条件合计', () => {
  assert.equal(answer('请统计实收表中，品名=蓝盒且状态为合格的数量总和。').answer,'40');
  assert.equal(answer('实收表，状态为合格的记录数是多少？仅输出数字').answer,'3');
  assert.equal(answer('在“实收”工作表中，品名为蓝盒且状态为合格的有多少行？').answer,'2');
  assert.equal(answer('实收表的数量合计是多少？').answer,'54');
  assert.equal(answer('工作表“实收”，品名=蓝盒，状态=合格，求“数量”列的合计。只返回合计整数。').answer,'40');
  assert.equal(answer('只看“实收”表，所有记录数是多少？').answer,'4');
  assert.equal(answer('只看“实收”表，品名=黄盒且状态=退回的记录数').answer,'0');
});

test('十进制定点求和不丢精度，稀疏行与空单元格不改变列位置', async () => {
  const book = await readAttachments([workbook({账本:[[1,'部门','备注','金额'],[4,'甲',null,'9007199254740993.10'],[18,'甲','换\t行\n内容','-0.03'],[19,'乙','常规',12]]})]);
  const r = answer('部门为甲的金额合计是多少？',book);
  assert.equal(r.answer,'9007199254740993.07');
  assert.match(r.summary,/4.*18/);
  assert.equal(answer('部门为甲的金额求和，仅输出整数',book).failed,true);
});

test('无关问题及非工作簿不抢答；歧义、多问题和不支持的条件不能给部分结果', async () => {
  assert.equal(answer('请概括这个工作簿。'),null);
  assert.equal(answer(question,{items:[{name:'a.txt'}],text:'实收 17 23'}),null);
  for (const q of ['蓝盒且合格的数量合计是多少？','只用“缺失”表，数量求和','实收表，蓝盒或黄盒的数量合计',
    '实收表，数量合计和记录数分别是多少？','实收表，数量合计是多少？再解释原因。','实收表，数量>10的记录数','实收表，颜色为蓝盒的数量合计']) {
    assert.equal(answer(q)?.failed,true,q);
  }
  const duplicate = await readAttachments([workbook({实收:[[1,'品名','品名','数量'],[3,'蓝盒','黄盒',19]]})]);
  assert.equal(answer('品名=蓝盒的数量合计',duplicate).failed,true);
  const ambiguous = await readAttachments([workbook({实收:[[1,'品名','颜色','数量'],[3,'蓝盒','蓝盒',19]]})]);
  assert.equal(answer('蓝盒的数量合计',ambiguous).failed,true);
  assert.equal(answer(question,{...parsed,items:[...parsed.items,...parsed.items]}).failed,true);
});

test('公式即使有缓存值也不使用；缺数、格式化数字和被截断的附件不能静默计入', async () => {
  for (const value of [{xml:'<f>1+1</f><v>2</v>'},{attrs:'s="1"',xml:'<v>45920</v>'},'1,000','12%','暂无',null]) {
    const book = await readAttachments([workbook({实收:[headers,[2,'蓝盒',value,'合格'],[3,'蓝盒',23,'合格']]})]);
    assert.equal(answer(question,book).failed,true,JSON.stringify(value));
  }
  const large = await readAttachments([workbook({实收:[...receipt,[6,'其他'.repeat(4100),56,'合格']]})]);
  assert.equal(large.items[0].truncated,true);
  assert.equal(answer(question,large).failed,true);
});
