import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 副本持有独立 SQLite、jobs 和工作区，绝不加载用户的 DB 或历史任务。
const root = fileURLToPath(new URL('../', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boethos-aux-test-'));
for (const f of fs.readdirSync(root).filter(f => f.endsWith('.mjs'))) fs.copyFileSync(path.join(root,f),path.join(dir,f));
process.env.BOETHOS_WORKSPACE = dir;
process.env.BOETHOS_PROJECT_ROOT = dir;
const local = file => pathToFileURL(path.join(dir,file)).href;
const {runAgent} = await import(local('agent-core.mjs'));
const file = path.join(dir, 'sample.mjs');
const read = {tool:'read_file',arg:file};
const write = {tool:'write_file',arg:file+'\nexport const n = 2;'};
const done = {tool:'done',arg:''};
const run = (actions, extra = {}) => runAgent({
  messages:[{role:'user',content:`修改 ${file} 的代码`}], options:{permission:'full',mode:'work'},
  specialist:true, decide:async () => JSON.stringify(actions.shift() || done), requestConfirm:async () => true, ...extra,
});

test('专业附脑：重复成功读取只算一次，不伪造失败记录', {skip:process.platform !== 'win32'}, async () => {
  fs.writeFileSync(file, 'export const n = 1;');
  const {calls} = await run([read,read]);
  assert.deepEqual(calls.map(c=>c.ok), [true]);
});

test('专业附脑：拒绝、只读、缺少快照、用户修改均不能覆盖，明确同意可写入并回读', {skip:process.platform !== 'win32'}, async () => {
  fs.writeFileSync(file,'old');
  assert.equal((await run([write])).calls[0].ok,false);
  assert.equal((await run([read,write],{requestConfirm:async()=>false})).calls[1].ok,false);
  assert.equal((await run([read,write],{options:{permission:'read'}})).calls[1].ok,false);
  assert.equal(fs.readFileSync(file,'utf8'),'old');
  const changed = await run([read,write],{requestConfirm:async()=>{fs.writeFileSync(file,'changed');return true;}});
  assert.equal(changed.calls[1].ok,false);
  assert.equal(fs.readFileSync(file,'utf8'),'changed');
  assert.equal((await run([read,write])).calls[1].ok,true);
  assert.equal(fs.readFileSync(file,'utf8'),'export const n = 2;');
});

test('取消与仅规划阻止写入；无效工具不执行', async () => {
  const ctrl = new AbortController();
  await assert.rejects(run([write],{signal:ctrl.signal,requestConfirm:async()=>{ctrl.abort(); return true;}}),/abort/i);
  const r = await run([write],{messages:[{role:'user',content:'只给方案，不要执行'}]});
  assert.equal(r.calls[0].ok,false);
  await assert.rejects(run([{tool:'unknown',arg:''}]),/无效工具/);
});

test('Job 交付正文可跨实例读取，取消优先于迟到的完成事件', async () => {
  const jobs = await import(local('agent-jobs.mjs'));
  const job = await jobs.createJob({prompt:'测试'});
  await jobs.updateJob(job.id,{status:'done',result:{brain:'deep',answer:'交付'}});
  const reopened = await import(local('agent-jobs.mjs') + '?reload');
  assert.equal((await reopened.getJob(job.id)).result.answer,'交付');
  const cancelled = await jobs.createJob({prompt:'测试'});
  await jobs.cancelJob(cancelled.id);
  await jobs.updateJob(cancelled.id,{status:'done'});
  assert.equal((await jobs.getJob(cancelled.id)).status,'cancelled');
});

after(() => {
  // Windows 在 SQLite 连接释放前可能仍锁住临时数据库。
  try { fs.rmSync(dir,{recursive:true,force:true}); } catch (e) { if (!['EPERM','EBUSY'].includes(e.code)) throw e; }
});
