import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer, waitUntil } from './server-fixture.mjs';

const html = fs.readFileSync(new URL('../ui/app.html', import.meta.url), 'utf8');
function uiFunction(name, globals) {
  const start = html.indexOf('function ' + name + '(');
  assert.notEqual(start,-1);
  const prefix = html.slice(start-6,start) === 'async ' ? 'async ' : '';
  return vm.runInNewContext('(' + prefix + html.slice(start,html.indexOf('\n}',start)+2) + ')', globals);
}
const chat = (text, options = {}, extra = {}) => ({messages:[{role:'user',content:text}], options:{brain:'normal',agent:false,...options},...extra});
const file = (name, text) => ({name, data:Buffer.from(text).toString('base64')});

test('内联界面脚本能完整解析；两个启动脚本都使用配置端口', () => {
  for (const [,script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(script);
  for (const path of ['boethos-open.ps1','boethos-services.ps1']) {
    const script = fs.readFileSync(new URL('../'+path, import.meta.url),'utf8');
    assert.match(script,/\$env:BOETHOS_PORT/);
    assert.doesNotMatch(script,/127\.0\.0\.1:8787|\$before\[8787\]/);
  }
});

test('非默认端口使用同源聊天，保留显式端点和文件预览', () => {
  const ctx = {store:{settings:{endpoint:''}}, location:{protocol:'http:', port:'8899'}};
  const endpoint = uiFunction('effectiveEndpoint',ctx);
  assert.equal(endpoint(),'/api/chat');
  ctx.location.protocol = 'file:';
  assert.equal(endpoint(),'');
  ctx.store.settings.endpoint = 'http://localhost:5000/chat';
  assert.equal(endpoint(),ctx.store.settings.endpoint);
});

test('附件只允许发往本机同源聊天端点', () => {
  const location = new URL('http://127.0.0.1:8812/');
  const local = uiFunction('localChatEndpoint',{location, URL});
  assert.equal(local('/api/chat'),true);
  assert.equal(local(location.href+'api/chat'),true);
  assert.equal(local('http://127.0.0.1:8787/api/chat'),false);
  assert.equal(local('https://example.org/api/chat'),false);
  assert.equal(local('/api/test'),false);
});

test('日常模式发出可弹窗的确认事件，拒绝后不再接受重复确认', async t => {
  const s = await startServer(t,{respond(body,res) {
    if (!body.response_format) return false;
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({tool:'run_command',arg:''})}}]}));
    return true;
  }});
  const r = await s.post('/api/chat',chat('确认测试',{permission:'full',agent:true}));
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    let text = '', event;
    while (!event) {
      const {done,value} = await reader.read();
      if (done) break;
      text += value;
      event = text.split('\n').find(line => line.startsWith(': confirm=') || line.includes('"kind":"confirm"'));
    }
    assert.match(event, /^: confirm=/);
    let shown;
    uiFunction('addMetaTag',{showConfirm:c=>{shown=c;}})({},event.slice(2));
    assert.equal(shown.tool,'run_command');
    const answer = () => s.post('/api/confirm',{id:shown.id,allow:false});
    assert.equal((await answer()).status,200);
    assert.equal((await answer()).status,409);
    while (!(await reader.read()).done) { /* consume */ }
  } finally { await reader.cancel(); }
});

test('断开聊天连接会作废确认请求，并允许重新选择工作区', async t => {
  const s = await startServer(t,{respond(body,res) {
    if (!body.response_format) return false;
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({tool:'run_command',arg:''})}}]}));
    return true;
  }});
  const r = await s.post('/api/chat',chat('断开请求',{permission:'full',agent:true}));
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  while (!text.includes(': confirm=') || !text.endsWith('\n\n')) {
    const {done,value} = await reader.read();
    assert.equal(done,false);
    text += value;
  }
  const id = JSON.parse(text.match(/: confirm=(.*)/)[1]).id;
  assert.equal((await s.post('/api/workspace',{path:s.b})).status,409);
  await reader.cancel();
  await waitUntil(async () => (await s.post('/api/workspace',{path:s.b})).ok);
  assert.equal((await s.post('/api/confirm',{id,allow:false})).status,409);
});

test('关闭流式输出后仍处理 TRACE，但只在结束时显示完整回复', async () => {
  const assistant = {content:''}, g = {md:{}};
  const conv = {messages:[{role:'user',content:'问题'}, assistant]};
  const updates = [], events = [];
  const ctx = {gen:g, store:{settings:{stream:false}}, chatOptions:()=>({}), AbortController, TextDecoder,
    addMetaTag:(_,comment)=>events.push(comment),stopTyping(){},finishGen(){},renderMarkdown:s=>{updates.push(s);return s;},
    fetch:async (_,opts) => {
      assert.equal(JSON.parse(opts.body).stream,false);
      return new Response(': trace={}\n\ndata: {"delta":"你"}\n\ndata: {"delta":"好"}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    },
  };
  await uiFunction('streamRemote',ctx)('/api/chat',conv,assistant,g);
  assert.deepEqual(events,['trace={}']);
  assert.deepEqual(updates,['你好']);
  assert.equal(assistant.content,'你好');
});

test('从前端文件读取到本机模型请求：只发送本轮选中的字节，不把附件写回聊天记录', async t => {
  const s = await startServer(t);
  const location = new URL(s.base);
  const assistant = {content:''}, g = {md:{}};
  const upload = new File(['测试编号 ZQ981'], 'sample.txt');
  const conv = {messages:[{role:'user',content:'上一轮',files:['old.txt']},{role:'assistant',content:'收到'},
    {role:'user',content:'编号是什么？',files:[upload.name]},assistant]};
  class FileReader {
    async readAsDataURL(f) {
      this.result = 'data:text/plain;base64,' + Buffer.from(await f.arrayBuffer()).toString('base64');
      this.onload(); this.onloadend();
    }
  }
  const ctx = {gen:g,store:{settings:{stream:false}},chatOptions:()=>({brain:'normal'}),AbortController,TextDecoder,
    addMetaTag(){}, stopTyping(){},finishGen(){},renderMarkdown:s=>s,wsT:s=>s,
    encodeAttachment:uiFunction('encodeAttachment',{FileReader}),
    localChatEndpoint:uiFunction('localChatEndpoint',{location, URL}),
    fetch:(path,opts) => fetch(new URL(path,location),opts),
  };
  await uiFunction('streamRemote',ctx)('/api/chat',conv,assistant,g,[upload]);
  assert.equal(assistant.content,'完成');
  assert.equal(s.requests.length,1);
  const input = JSON.stringify(s.requests[0].messages);
  assert.match(input,/ZQ981/);
  assert.doesNotMatch(input,/old\.txt/);
  assert.doesNotMatch(JSON.stringify(conv),/ZQ981|base64/);
});

test('附件进入本轮回答但不成为操作指令，TRACE 不包含原文；解析失败不请求模型', async t => {
  const s = await startServer(t);
  for (const brain of ['normal','deep','swarm']) {
    const r = await s.post('/api/chat',chat('总结附件',{brain},{attachments:[file('sample.txt','附件内容 unique42')]}));
    const stream = await r.text();
    assert.match(stream,/sample\.txt/);
    assert.doesNotMatch(stream,/unique42/);
    assert.match(JSON.stringify(s.requests.at(-1).messages),/unique42/);
    assert.equal(s.requests.at(-1).messages.at(-1).content,'总结附件');
  }
  const image = {name:'sample.png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZfkAAAAASUVORK5CYII='};
  const start = s.requests.length;
  const response = await s.post('/api/chat',chat('',{agent:true,mode:'work',research:true},{attachments:[image]}));
  assert.match(await response.text(), /sample\.png/);
  assert.equal(s.requests.length - start, 2);
  assert.equal(s.requests[start].messages[0].content[1].image_url.url,'data:image/png;base64,' + image.data);
  assert.ok(!JSON.stringify(s.requests.at(-1)).includes(image.data));
  const n = s.requests.length;
  const invalid = await s.post('/api/chat',chat('总结附件',{}, {attachments:[file('bad.xyz','bad')]}));
  assert.equal(invalid.status,400);
  assert.equal(s.requests.length,n);
});

test('排队后切换工作区会阻塞任务，切回后重试；运行时不能切换', async t => {
  let release;
  const hold = new Promise(resolve=>{release=resolve;});
  const s = await startServer(t,{async respond(){await hold;return false;}});
  try {
    const result = await (await s.post('/api/tasks',{goal:'读取 sample.txt',options:{workspace:s.b,agent:false},notBefore:new Date(Date.now()+800)})).json();
    const id = result.task.id;
    const task = async () => (await s.get('/api/tasks/'+id)).task;
    assert.equal(result.task.options.workspace,s.a);
    assert.equal((await s.post('/api/workspace',{path:s.b})).status,200);
    await waitUntil(async () => (await task()).status === 'blocked');
    assert.match((await task()).error,/工作区/);
    assert.equal(s.requests.length,0);
    assert.equal((await s.post(`/api/tasks/${id}/retry`)).status,409);
    await s.post('/api/workspace',{path:s.a});
    assert.equal((await s.post(`/api/tasks/${id}/retry`)).status,200);
    await waitUntil(()=>s.requests.length);
    assert.equal((await s.post('/api/workspace',{path:s.b})).status,409);
    release();
    await waitUntil(async () => (await task()).status === 'done');
  } finally {release();}
});

test('JSON 后台任务在关窗后继续运行，结果写入独立 jobs 目录才退出', async t => {
  let release;
  const held = new Promise(resolve=>{release=resolve;});
  const s = await startServer(t,{env:{BOETHOS_LIFECYCLE:'1', BOETHOS_LIFECYCLE_GRACE_MS:'1000'},async respond(){await held;return false;}});
  const ui = await fetch(s.base+'/api/ui/lifetime');
  try {
    const {job} = await (await s.post('/api/jobs',{prompt:'旧任务接口',options:{agent:false,workspace:s.b}})).json();
    assert.equal(job.options.workspace,s.a);
    await waitUntil(()=>s.requests.length);
    assert.equal((await s.post('/api/workspace',{path:s.b})).status,409);
    await ui.body.cancel();
    await waitUntil(async () => (await s.get('/api/ui/status')).active === 0);
    await delay(1400);
    assert.equal(s.proc.exitCode,null);
    release();
    await waitUntil(()=>s.proc.exitCode !== null);
    assert.equal((await s.exited).code,0);
    const saved = JSON.parse(fs.readFileSync(`${s.dir}/jobs/${job.id}.json`,'utf8'));
    assert.equal(saved.status,'done');
    assert.equal(saved.result.answer,'完成');
  } finally { release(); }
});

test('关窗后让后台任务完成并保存结果，再正常退出', async t => {
  let release;
  const hold = new Promise(resolve=>{release=resolve;});
  const s = await startServer(t,{env:{BOETHOS_LIFECYCLE:'1', BOETHOS_LIFECYCLE_GRACE_MS:'1000'},async respond(){await hold;return false;}});
  const ui = await fetch(s.base+'/api/ui/lifetime');
  try {
    const {task} = await (await s.post('/api/tasks',{goal:'后台测试',options:{agent:false}})).json();
    await waitUntil(()=>s.requests.length);
    await ui.body.cancel();
    await waitUntil(async () => (await s.get('/api/ui/status')).active === 0);
    await delay(1400);
    assert.equal(s.proc.exitCode,null);
    release();
    await waitUntil(async () => (await s.get('/api/tasks/'+task.id)).task.status === 'done');
    await waitUntil(()=>s.proc.exitCode !== null);
    assert.equal((await s.exited).code,0);
  } finally {release();}
});
