import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {startServer, waitUntil} from './server-fixture.mjs';

function fixture(t, actions = []) {
  return startServer(t, {respond(body,res,url) {
    if (url === '/health') return false;
    const content = body.response_format ? JSON.stringify(actions.shift() || {tool:'done',arg:''}) : '已写回，任务完成。编号 FAKE-999';
    if (body.stream) res.end('data: '+JSON.stringify({choices:[{delta:{content}}]})+'\n\ndata: [DONE]\n\n');
    else res.end(JSON.stringify({choices:[{message:{content},finish_reason:'stop'}]}));
    return true;
  }});
}
async function ask(s,goal,options={},approve=()=>false,attachments) {
  const res = await s.post('/api/chat',{messages:[{role:'user',content:goal}],options:{brain:'normal',mode:'work',permission:'full',autoHelp:false,...options},attachments});
  const out = {answer:'',trace:[],asked:[]};
  let buf = '';
  for await (const piece of res.body.pipeThrough(new TextDecoderStream())) {
    const lines = (buf+piece).split('\n'); buf = lines.pop();
    for (const line of lines) {
      if (line.startsWith(': confirm=')) {
        const event = JSON.parse(line.slice(10)); out.asked.push(event);
        assert.equal((await s.post('/api/confirm',{id:event.id,allow:approve(event)})).status,200);
      } else if (line.startsWith(': trace=')) out.trace.push(JSON.parse(line.slice(8)));
      else if (line.startsWith('data: {')) out.answer += JSON.parse(line.slice(6)).delta || '';
    }
  }
  return out;
}
const read = arg=>({tool:'read_file',arg});
const write = arg=>({tool:'write_file',arg});
const receipt = r => r.trace.findLast(e=>e.name==='交付');

test('读后提前 done：仅对明确、唯一、同文件的替换请求补写，确认、回读并保留 BOM 和 CRLF', async t => {
  const s = await fixture(t,[read('note.txt')]);
  const p = path.join(s.a,'note.txt'); fs.writeFileSync(p,'﻿旧版票据：AC-301\r\n第二行\r\n');
  const r = await ask(s,`先读取 ${p}，再将其中的“旧版”替换成“新版”，其他字符不变，写回原文件。`,{},e=>e.tool==='write_file');
  assert.equal(r.asked.length,1); assert.match(r.asked[0].arg,/新版票据/);
  assert.equal(fs.readFileSync(p,'utf8'),'﻿新版票据：AC-301\r\n第二行\r\n');
  assert.equal(receipt(r).ok,true); assert.match(r.answer,/回读/); assert.doesNotMatch(r.answer,/FAKE/);
});

test('缺少写入证据时不相信模型的成功答复，也不替换多处不明确的文字', async t => {
  const s = await fixture(t,[read('a.txt')]);
  fs.writeFileSync(path.join(s.a,'a.txt'),'旧版 旧版');
  const r = await ask(s,'先读取 a.txt，把“旧版”换成“新版”，写回原文件。');
  assert.equal(r.asked.length,0); assert.equal(receipt(r).ok,false);
  assert.match(r.answer,/未完成|未写入/); assert.doesNotMatch(r.answer,/已写回|FAKE/);
});

test('只读、拒绝、确认时文件改变、仅规划均不写入', async t => {
  const s = await fixture(t); const f=path.join(s.a,'sample.txt');
  for (const scenario of ['readonly','deny','edit','plan']) {
    fs.writeFileSync(f,'旧版内容');
    const r=await ask(s,`读取 ${f}，把“旧版”替换为“新版”，写回原文件。`+(scenario==='plan'?'只给方案，不要执行。':''),
      {permission:scenario==='readonly'?'read':'full'},()=>{if(scenario==='edit')fs.writeFileSync(f,'他人修改');return scenario!=='deny';});
    assert.equal(fs.readFileSync(f,'utf8'),scenario==='edit'?'他人修改':'旧版内容');
    assert.equal(r.asked.length,['readonly','plan'].includes(scenario)?0:1);
    if (scenario!=='plan') {assert.equal(receipt(r).ok,false);assert.doesNotMatch(r.answer,/已写回|FAKE/);}
  }
});

test('日常：错误写入参数先重试，缺正文不能请求确认，也不能截空文件',async t=>{
  const s=await fixture(t,[write('{"path":"src.txt"}'),write('src.txt'),write('src.txt')]);
  const p=path.join(s.a,'src.txt'); fs.writeFileSync(p,'原稿');
  const r=await ask(s,'在 src.txt 写入新的总结。',{brain:'normal'},()=>true);
  assert.equal(r.asked.length,0);assert.equal(fs.readFileSync(p,'utf8'),'原稿');
  assert.equal(receipt(r).ok,false);assert.doesNotMatch(r.answer,/FAKE|已写回/);
});

test('缺参数重试后仅确认完整写入一次，后续不再重复执行',async t=>{
  const s=await fixture(t,[write('new.txt'),write('new.txt\nalpha'),write('new.txt\nalpha')]);
  const r=await ask(s,'请在 new.txt 写入 alpha。',{brain:'normal'},()=>true);
  assert.equal(r.asked.length,1);assert.match(r.asked[0].arg,/alpha/);
  assert.equal(receipt(r).ok,true);assert.equal(fs.readFileSync(path.join(s.a,'new.txt'),'utf8'),'alpha');
});

test('日常：源目标从用户明确指定的路径核对，拒绝残缺或错误的目标',async t=>{
  const s=await fixture(t,[{tool:'copy_file',arg:'src.txt'},{tool:'move_file',arg:'src.txt -> wrong.txt'}]);
  const src=path.join(s.a,'src.txt'),dst=path.join(s.a,'new.txt');fs.writeFileSync(src,'A-307');
  const r=await ask(s,`将文件 ${src} 复制到 ${dst}，保留原文件。`,{brain:'normal'},e=>e.tool==='copy_file'&&e.arg.includes(dst));
  assert.equal(r.asked.length,1);assert.equal(fs.readFileSync(dst,'utf8'),'A-307');assert.ok(fs.existsSync(src));assert.equal(receipt(r).ok,true);
  assert.ok(!fs.existsSync(path.join(s.a,'wrong.txt')));
});

test('日常读编号直接交付文件证据，不让草稿代替实际读取',async t=>{
  const s=await fixture(t,[read('report.txt')]);fs.writeFileSync(path.join(s.a,'report.txt'),'订单 QL-77，封签 RB-6081，数量34。');
  const r=await ask(s,'读取 report.txt，只返回封签编号。',{brain:'normal',permission:'read'});
  assert.equal(r.answer,'RB-6081'); assert.equal(receipt(r).ok,true);
});

test('后台无确认人：写入被阻塞而非显示成功',async t=>{
  const s=await fixture(t,[write('a.txt\nA')]);
  const {task}=await (await s.post('/api/tasks',{goal:'向 a.txt 写入 A。',options:{brain:'normal',mode:'work',permission:'full'}})).json();
  const end=await waitUntil(async()=>{const {task:v}=await s.get('/api/tasks/'+task.id);return !['running','queued'].includes(v.status)&&v;});
  assert.equal(end.status,'blocked');assert.doesNotMatch(end.result.answer,/已写回|FAKE/);assert.equal(fs.existsSync(path.join(s.a,'a.txt')),false);
});

test('自适应思考仅对适用任务开启，用户显式 off 仍然生效',async t=>{
  const s=await fixture(t);
  for(const [thinking,prompt,effort] of [['auto','按条件求和并核对总金额','high'],['off','按条件求和并核对总金额','none'],['auto','你好','none']]){
    await ask(s,prompt,{agent:false,mode:'chat',thinking});
    const q = s.requests.at(-1);
    const actual = q.reasoning_effort ?? (q.chat_template_kwargs?.enable_thinking ? 'high' : 'none');
    assert.equal(actual,effort);
  }
});
