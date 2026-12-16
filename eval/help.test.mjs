import {test} from 'node:test';
import assert from 'node:assert/strict';
import { finishPrimary, readPrimary } from '../model-help.mjs';
import { route } from '../model-router.mjs';

function fixture(overrides = {}) {
  const messages = [{role:'user',content:'解释两种做法的区别'}];
  const events = [], answers = [], questions = [];
  const run = () => finishPrimary({messages, selected:route(messages), options:{brain:'auto'},
    result:{calls:[]}, emit:e => events.push(e), send:s => answers.push(s), signal:new AbortController().signal,
    primary:async () => '抱歉，我暂时无法回答这个问题。',
    consult:async input => { questions.push(input); return '专业解释'; }, ...overrides});
  return {run,events,answers,questions};
}

test('答不出或空回答只求助一次，单次交付；成功回答不经过 35B', async () => {
  for (const reply of ['我不知道。','', '[[NEED_HELP]]']) {
    const f = fixture({primary:async () => reply});
    assert.equal((await f.run()).brain,'deep');
    assert.equal(f.questions.length,1);
    assert.deepEqual(f.answers,['专业解释']);
    assert.equal(f.events.at(-1).brain,'deep');
  }
  const f = fixture({primary:async ()=>'这是完整答案'});
  assert.equal((await f.run()).answer,'这是完整答案');
  assert.equal(f.questions.length,0);
});

test('保留原目标、操作记录与失败状态，求助不重放工具', async () => {
  const calls = [{tool:'read_file',ok:true,text:'first result'}, {tool:'time',ok:false,text:'error'}, {tool:'time',ok:false,text:'error'}];
  const f = fixture({result:{calls},primary:async()=>assert.fail('已有失败证据应直接求助')});
  const r = await f.run();
  assert.match(JSON.stringify(f.questions),/first result/);
  assert.match(JSON.stringify(f.questions),/解释两种/);
  assert.equal(r.calls,calls);
  assert.equal(r.failed,true);
});

test('拒绝授权、指定 4B、停用求助、需要澄清时不升级', async () => {
  for (const overrides of [
    {result:{calls:[{tool:'write_file',ok:false,text:'用户拒绝执行'}]}},
    {options:{brain:'normal'}}, {options:{autoHelp:false}},
    {selected:route([{role:'user',content:'用4B分析'}])},
    {primary:async()=> '请提供文件路径。'}, {primary:async()=> '我无法访问网络。'},
  ]) {
    const f=fixture(overrides); await f.run(); assert.equal(f.questions.length,0);
  }
});

test('35B 忙时保留回答并说明原因，取消不回退或重复尝试', async () => {
  const f=fixture({consult:async()=>{throw Error('Qwen4 正忙');}});
  const r=await f.run(); assert.match(r.answer,/无法回答/); assert.match(r.answer,/正忙/); assert.equal(r.failed,true);
  const cancelled=fixture({signal:AbortSignal.abort()});
  await assert.rejects(cancelled.run(),/abort/i); assert.equal(cancelled.questions.length,0);
});

test('4B SSE 分包还原 UTF-8；没有半截弱回答或思考片段发给前端', async () => {
  const body = ['我不','知道。'].map(content=>'data: '+JSON.stringify({choices:[{delta:{content, reasoning_content:'ignored'}}]})+'\n\n').join('')+'data: [DONE]\n\n';
  const bytes = Buffer.from(body);
  const f = fixture({primary:async send => readPrimary(new ReadableStream({start(c){ for(const b of bytes)c.enqueue(Uint8Array.of(b)); c.close(); }}),send)});
  await f.run(); assert.deepEqual(f.answers,['专业解释']);
});
