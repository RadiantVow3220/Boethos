import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createCodingPack } from '../coding-tools.mjs';

function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'boethos-code-'));
  const file=path.join(root,'calc.mjs');
  fs.writeFileSync(file,'﻿// 中文\r\nexport const twice = n => n + 2;\r\n');
  fs.writeFileSync(path.join(root,'calc.test.mjs'), `import assert from 'node:assert/strict';import {twice} from './calc.mjs';assert.equal(twice(3),6);`);
  const pack=createCodingPack({root,workspace:root});
  const run=(tool,arg={})=>pack.execute(tool,JSON.stringify(arg),{signal:new AbortController().signal,confirm:async()=>true});
  return {root,file,pack,run};
}
const change={path:'calc.mjs',edits:[{old:'n + 2',new:'n * 2'},{old:'// 中文',new:'// 翻倍'}]};

test('检索和分页可读，阻止跨工作目录、不支持文件和未读修改',async()=>{
  const {run}=fixture();
  assert.match((await run('project_tree')).text,/calc.mjs/);
  assert.match((await run('search_code',{query:'twice'})).text,/calc.mjs:2/);
  assert.equal((await run('read_range',{path:'../other.js'})).ok,false);
  assert.equal((await run('read_range',{path:'.env'})).ok,false);
  assert.equal((await run('apply_patch',change)).ok,false);
  assert.match((await run('read_range',{path:'calc.mjs',start:2,end:2})).text,/twice/);
  assert.equal((await run('apply_patch',change)).ok,false);
});

test('可预览多处修改，保留 BOM、换行并按当前哈希恢复', async()=>{
  const {file,run}=fixture();
  const before=fs.readFileSync(file);
  await run('read_range',{path:'calc.mjs'});
  const preview=await run('preview_diff',change);
  assert.match(preview.text,/\+.*n \* 2/); assert.deepEqual(fs.readFileSync(file),before);
  const applied=await run('apply_patch',change);
  assert.equal(applied.ok,true,applied.text);
  assert.equal(fs.readFileSync(file,'utf8'),'﻿// 翻倍\r\nexport const twice = n => n * 2;\r\n');
  assert.equal((await run('restore_checkpoint',{id:applied.checkpoint})).ok,true);
  assert.deepEqual(fs.readFileSync(file),before);
});

test('文件被用户改动或替换不唯一时拒绝写入',async()=>{
  const {run,file}=fixture();
  await run('read_range',{path:'calc.mjs'});
  assert.equal((await run('apply_patch',{path:'calc.mjs',edits:[{old:'n',new:'x'}]})).ok,false);
  fs.appendFileSync(file,'// user');
  assert.equal((await run('apply_patch',change)).ok,false);
  assert.match(fs.readFileSync(file,'utf8'),/user$/);
});

test('受控 Node 测试失败 → 局部修改 → 原测试复验；拒绝原始命令', async()=>{
  const {run}=fixture();
  assert.equal((await run('run_tests',{command:'something'})).ok,false);
  const testFile={path:'calc.test.mjs'};
  const fail=await run('run_tests',testFile);
  assert.equal(fail.ok,false);assert.match(fail.text,/AssertionError|ERR_ASSERTION/);
  await run('read_range',{path:'calc.mjs'});
  assert.equal((await run('apply_patch',change)).ok,true);
  assert.equal((await run('run_tests',testFile)).ok,true);
  assert.equal((await run('validate_syntax',{path:'calc.mjs'})).ok,true);
});

function setup(files = {}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'boethos-edit-'));
  for (const [name,content] of Object.entries(files)) fs.writeFileSync(path.join(root,name),content);
  const pack=createCodingPack({root,workspace:root});
  const call=(tool,arg={},confirm=async()=>true)=>pack.execute(tool,JSON.stringify(arg),{signal:new AbortController().signal,confirm});
  const run=(tool,arg={})=>call(tool,arg);
  const at=name=>path.join(root,name);
  return {root,pack,run,call,at};
}

test('edit_file：唯一替换与检查点恢复；未读、越界、非唯一、confirm=false 均失败', async()=>{
  const src='let a = 1;\nlet b = 2;\n';
  const {run,call,at}=setup({'edit.mjs':src});
  const target='edit.mjs';
  let r=await run('edit_file',{path:target,old:'a = 1',new:'a = 9'});
  assert.equal(r.ok,false); assert.match(r.text,/^失败：/); assert.match(r.text,/read_range/);
  await run('read_range',{path:target,start:2,end:2});
  r=await run('edit_file',{path:target,old:'a = 1',new:'a = 9'});
  assert.equal(r.ok,false); assert.match(r.text,/已读行范围/);
  await run('read_range',{path:target});
  r=await run('edit_file',{path:target,old:'let',new:'const'});
  assert.equal(r.ok,false); assert.match(r.text,/唯一/);
  let confirmed=0;
  r=await call('edit_file',{path:target,old:'a = 1',new:'a = 9'},async()=>{confirmed++;return false;});
  assert.equal(r.ok,false); assert.match(r.text,/^失败：/); assert.equal(confirmed,1);
  assert.equal(fs.readFileSync(at(target),'utf8'),src);
  const applied=await run('edit_file',{path:target,old:'a = 1',new:'a = 9'});
  assert.equal(applied.ok,true,applied.text); assert.ok(applied.checkpoint);
  assert.equal(fs.readFileSync(at(target),'utf8'),'let a = 9;\nlet b = 2;\n');
  assert.equal((await run('edit_file',{path:target,old:'b = 2',new:'b = 3'})).ok,false);
  assert.equal((await run('restore_checkpoint',{id:applied.checkpoint})).ok,true);
  assert.equal(fs.readFileSync(at(target),'utf8'),src);
});

test('multi_edit：1–12 处不重叠替换并恢复；未读、非唯一、重叠、超量、拒绝均失败', async()=>{
  const src='const a = 1;\nconst b = 2;\nconst c = 3;\n';
  const {run,call,at}=setup({'multi.mjs':src});
  const target='multi.mjs';
  const edits=[{old:'a = 1',new:'a = 10'},{old:'c = 3',new:'c = 30'}];
  assert.equal((await run('multi_edit',{path:target,edits})).ok,false);
  await run('read_range',{path:target});
  assert.equal((await run('multi_edit',{path:target,edits:[{old:'const',new:'let'}]})).ok,false);
  let r=await run('multi_edit',{path:target,edits:[{old:'const a = 1;',new:'x'},{old:'a = 1',new:'y'}]});
  assert.equal(r.ok,false); assert.match(r.text,/重叠/);
  assert.equal((await run('multi_edit',{path:target,edits:Array.from({length:13},(_,i)=>({old:`a = ${i}`,new:`b = ${i}`}))})).ok,false);
  let confirmed=0;
  r=await call('multi_edit',{path:target,edits},async()=>{confirmed++;return false;});
  assert.equal(r.ok,false); assert.equal(confirmed,1); assert.equal(fs.readFileSync(at(target),'utf8'),src);
  const applied=await run('multi_edit',{path:target,edits});
  assert.equal(applied.ok,true,applied.text); assert.ok(applied.checkpoint);
  assert.equal(fs.readFileSync(at(target),'utf8'),'const a = 10;\nconst b = 2;\nconst c = 30;\n');
  assert.equal((await run('restore_checkpoint',{id:applied.checkpoint})).ok,true);
  assert.equal(fs.readFileSync(at(target),'utf8'),src);
});

test('insert_lines：lines/text 在已读行后插入并恢复；越界、未读、参数冲突、过大、拒绝均失败', async()=>{
  const src='one\ntwo\nthree\n';
  const {run,call,at}=setup({'lines.txt':src});
  const target='lines.txt';
  assert.equal((await run('insert_lines',{path:target,afterLine:1,lines:['x']})).ok,false);
  await run('read_range',{path:target,start:1,end:1});
  let r=await run('insert_lines',{path:target,afterLine:2,lines:['x']});
  assert.equal(r.ok,false); assert.match(r.text,/已读行范围/);
  await run('read_range',{path:target});
  assert.equal((await run('insert_lines',{path:target,afterLine:0,lines:['x']})).ok,false);
  assert.equal((await run('insert_lines',{path:target,afterLine:5,lines:['x']})).ok,false);
  assert.equal((await run('insert_lines',{path:target,afterLine:2,lines:['x'],text:'y'})).ok,false);
  assert.equal((await run('insert_lines',{path:target,afterLine:2})).ok,false);
  assert.equal((await run('insert_lines',{path:target,afterLine:2,lines:[1]})).ok,false);
  r=await run('insert_lines',{path:target,afterLine:2,lines:['x'.repeat(1024*1024)]});
  assert.equal(r.ok,false); assert.match(r.text,/^失败：/);
  let confirmed=0;
  r=await call('insert_lines',{path:target,afterLine:1,lines:['X']},async()=>{confirmed++;return false;});
  assert.equal(r.ok,false); assert.equal(confirmed,1); assert.equal(fs.readFileSync(at(target),'utf8'),src);
  const applied=await run('insert_lines',{path:target,afterLine:1,lines:['one-and-a-half']});
  assert.equal(applied.ok,true,applied.text); assert.ok(applied.checkpoint);
  assert.equal(fs.readFileSync(at(target),'utf8'),'one\none-and-a-half\ntwo\nthree\n');
  assert.equal((await run('restore_checkpoint',{id:applied.checkpoint})).ok,true);
  assert.equal(fs.readFileSync(at(target),'utf8'),src);
  await run('read_range',{path:target});
  const viaText=await run('insert_lines',{path:target,afterLine:3,text:'four\nfive'});
  assert.equal(viaText.ok,true,viaText.text);
  assert.equal(fs.readFileSync(at(target),'utf8'),'one\ntwo\nthree\nfour\nfive\n');
  const crlf=setup({'crlf.mjs':'a\r\nb\r\n'});
  await crlf.run('read_range',{path:'crlf.mjs'});
  const inserted=await crlf.run('insert_lines',{path:'crlf.mjs',afterLine:1,lines:['x']});
  assert.equal(inserted.ok,true,inserted.text);
  assert.equal(fs.readFileSync(crlf.at('crlf.mjs'),'utf8'),'a\r\nx\r\nb\r\n');
});

test('replace_range：替换已读行范围（含 CRLF/BOM）并恢复；越界、未读、非法范围、拒绝均失败', async()=>{
  const src='alpha\nbeta\ngamma\ndelta\n';
  const {run,call,at}=setup({'range.txt':src,'crlf.mjs':'\ufeff// 中文\r\nexport const twice = n => n + 2;\r\n'});
  const target='range.txt';
  assert.equal((await run('replace_range',{path:target,start:2,end:2,text:'BETA'})).ok,false);
  await run('read_range',{path:target,start:1,end:1});
  let r=await run('replace_range',{path:target,start:1,end:2,text:'x'});
  assert.equal(r.ok,false); assert.match(r.text,/已读行范围/);
  await run('read_range',{path:target});
  assert.equal((await run('replace_range',{path:target,start:3,end:2,text:'x'})).ok,false);
  assert.equal((await run('replace_range',{path:target,start:1,end:9,text:'x'})).ok,false);
  assert.equal((await run('replace_range',{path:target,start:0,end:1,text:'x'})).ok,false);
  assert.equal((await run('replace_range',{path:target,start:1,end:1,text:123})).ok,false);
  let confirmed=0;
  r=await call('replace_range',{path:target,start:2,end:2,text:'BETA'},async()=>{confirmed++;return false;});
  assert.equal(r.ok,false); assert.equal(confirmed,1); assert.equal(fs.readFileSync(at(target),'utf8'),src);
  const applied=await run('replace_range',{path:target,start:2,end:3,text:'BETA\nGAMMA!'});
  assert.equal(applied.ok,true,applied.text); assert.ok(applied.checkpoint);
  assert.equal(fs.readFileSync(at(target),'utf8'),'alpha\nBETA\nGAMMA!\ndelta\n');
  assert.equal((await run('restore_checkpoint',{id:applied.checkpoint})).ok,true);
  assert.equal(fs.readFileSync(at(target),'utf8'),src);
  await run('read_range',{path:target});
  const removed=await run('replace_range',{path:target,start:4,end:4,text:''});
  assert.equal(removed.ok,true,removed.text);
  assert.equal(fs.readFileSync(at(target),'utf8'),'alpha\nbeta\ngamma\n');
  await run('read_range',{path:'crlf.mjs'});
  const crlf=await run('replace_range',{path:'crlf.mjs',start:2,end:2,text:'export const twice = n => n * 2;'});
  assert.equal(crlf.ok,true,crlf.text);
  assert.equal(fs.readFileSync(at('crlf.mjs'),'utf8'),'\ufeff// 中文\r\nexport const twice = n => n * 2;\r\n');
});

test('apply_patch_text：多 hunk、原子失败、CRLF 兼容与检查点恢复', async()=>{
  const src='alpha\nbeta\ngamma\ndelta\n';
  const {run,call,at}=setup({'pat.txt':src,'win.txt':'one\r\ntwo\r\nthree\r\n','win2.txt':'a\r\nb\r\n'});
  const target='pat.txt';
  const patch='--- a/pat.txt\n+++ b/pat.txt\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n@@ -4,1 +4,1 @@\n-delta\n+DELTA\n';
  assert.equal((await run('apply_patch_text',{path:target,patch})).ok,false);
  await run('read_range',{path:target});
  const bad='--- a/pat.txt\n+++ b/pat.txt\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n@@ -4,1 +4,1 @@\n-WRONG\n+DELTA\n';
  let r=await run('apply_patch_text',{path:target,patch:bad});
  assert.equal(r.ok,false); assert.match(r.text,/^失败：/); assert.match(r.text,/不匹配/);
  assert.equal(fs.readFileSync(at(target),'utf8'),src);
  assert.equal((await run('apply_patch_text',{path:target,patch:'not a patch'})).ok,false);
  assert.equal((await run('apply_patch_text',{path:target,patch:'@@ -1,1 +1,1 @@\n-nope\n+x\n'})).ok,false);
  assert.equal((await run('apply_patch_text',{path:target,patch:'@@ -1,2 +1,2 @@\n alpha\n'})).ok,false);
  assert.equal((await run('apply_patch_text',{path:target,patch:patch.replace('a/pat.txt','a/other.txt')})).ok,false);
  let confirmed=0;
  r=await call('apply_patch_text',{path:target,patch},async()=>{confirmed++;return false;});
  assert.equal(r.ok,false); assert.equal(confirmed,1); assert.equal(fs.readFileSync(at(target),'utf8'),src);
  const applied=await run('apply_patch_text',{path:target,patch});
  assert.equal(applied.ok,true,applied.text); assert.ok(applied.checkpoint);
  assert.equal(fs.readFileSync(at(target),'utf8'),'alpha\nBETA\ngamma\nDELTA\n');
  assert.equal((await run('restore_checkpoint',{id:applied.checkpoint})).ok,true);
  assert.equal(fs.readFileSync(at(target),'utf8'),src);
  await run('read_range',{path:'win.txt'});
  const wp='--- a/win.txt\n+++ b/win.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n';
  const win=await run('apply_patch_text',{path:'win.txt',patch:wp});
  assert.equal(win.ok,true,win.text);
  assert.equal(fs.readFileSync(at('win.txt'),'utf8'),'one\r\nTWO\r\nthree\r\n');
  await run('read_range',{path:'win2.txt'});
  const wp2='--- a/win2.txt\r\n+++ b/win2.txt\r\n@@ -1,2 +1,2 @@\r\n a\r\n-b\r\n+B\r\n';
  const win2=await run('apply_patch_text',{path:'win2.txt',patch:wp2});
  assert.equal(win2.ok,true,win2.text);
  assert.equal(fs.readFileSync(at('win2.txt'),'utf8'),'a\r\nB\r\n');
});

test('format_code：项目配置/环境变量格式化、检查点可恢复；未配置、非白名单、缺占位、拒绝均失败', async()=>{
  const script="import fs from 'node:fs';\nconst f=process.argv[2];\nconst s=fs.readFileSync(f,'utf8');\nfs.writeFileSync(f,s.replace(/var /g,'const '));\n";
  const src='var x = 1;\n';
  const {run,call,at,root}=setup({
    'style.mjs':src,
    'fmt.mjs':script,
    'boethos.build.json':JSON.stringify({format:['node','fmt.mjs','{file}']}),
  });
  const target='style.mjs';
  const oldEnv=process.env.BOETHOS_FORMAT_CMD;
  delete process.env.BOETHOS_FORMAT_CMD;
  try {
    assert.equal((await run('format_code',{path:target})).ok,false);
    await run('read_range',{path:target});
    let confirmed=0;
    let r=await call('format_code',{path:target},async()=>{confirmed++;return false;});
    assert.equal(r.ok,false); assert.equal(confirmed,1); assert.equal(fs.readFileSync(at(target),'utf8'),src);
    const applied=await run('format_code',{path:target});
    assert.equal(applied.ok,true,applied.text); assert.ok(applied.checkpoint); assert.equal(applied.changed,true);
    assert.equal(fs.readFileSync(at(target),'utf8'),'const x = 1;\n');
    assert.equal((await run('restore_checkpoint',{id:applied.checkpoint})).ok,true);
    assert.equal(fs.readFileSync(at(target),'utf8'),src);
    assert.equal((await run('format_code',{path:target})).ok,false);
    await run('read_range',{path:target});
    const second=await run('format_code',{path:target});
    assert.equal(second.ok,true,second.text); assert.ok(second.checkpoint);
    assert.equal(fs.readFileSync(at(target),'utf8'),'const x = 1;\n');
    await run('read_range',{path:target});
    const idem=await run('format_code',{path:target});
    assert.equal(idem.ok,true,idem.text); assert.equal(idem.changed,false); assert.match(idem.text,/内容未变化/);
    fs.rmSync(at('boethos.build.json'));
    r=await run('format_code',{path:target});
    assert.equal(r.ok,false); assert.match(r.text,/^失败：/); assert.match(r.text,/未配置/);
    process.env.BOETHOS_FORMAT_CMD='node fmt.mjs {file}';
    const viaEnv=await run('format_code',{path:target});
    assert.equal(viaEnv.ok,true,viaEnv.text); assert.equal(viaEnv.changed,false);
    delete process.env.BOETHOS_FORMAT_CMD;
    fs.writeFileSync(at('boethos.build.json'),JSON.stringify({format:'node fmt.mjs {file}'}));
    const viaString=await run('format_code',{path:target});
    assert.equal(viaString.ok,true,viaString.text); assert.equal(viaString.changed,false);
    fs.writeFileSync(at('boethos.build.json'),JSON.stringify({format:['powershell','-Command','echo hi','{file}']}));
    r=await run('format_code',{path:target});
    assert.equal(r.ok,false); assert.match(r.text,/白名单/);
    fs.writeFileSync(at('boethos.build.json'),JSON.stringify({format:'node fmt.mjs'}));
    r=await run('format_code',{path:target});
    assert.equal(r.ok,false); assert.match(r.text,/占位符/);
  } finally {
    if (oldEnv===undefined) delete process.env.BOETHOS_FORMAT_CMD; else process.env.BOETHOS_FORMAT_CMD=oldEnv;
  }
});

test('format_code：配置或格式化器异常时返回失败且不留下破坏', async()=>{
  const {run,at}=setup({'bad.mjs':'var y = 2;\n','fail.mjs':'process.exit(2);\n','boethos.build.json':'{ not json'});
  await run('read_range',{path:'bad.mjs'});
  let r=await run('format_code',{path:'bad.mjs'});
  assert.equal(r.ok,false); assert.match(r.text,/^失败：/);
  fs.writeFileSync(at('boethos.build.json'),JSON.stringify({format:['node','fail.mjs','{file}']}));
  r=await run('format_code',{path:'bad.mjs'});
  assert.equal(r.ok,false); assert.match(r.text,/^失败：/); assert.match(r.text,/exit=2/);
  assert.equal(fs.readFileSync(at('bad.mjs'),'utf8'),'var y = 2;\n');
});
