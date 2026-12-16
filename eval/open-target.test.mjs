import test from 'node:test';
import assert from 'node:assert/strict';
import { runTool } from '../agent-tools.mjs';

// 用 BOETHOS_OPEN_DRY=1 只解析不启动，避免测试时弹窗口。
const dryTools = async (name, arg, permission = 'full') => {
  process.env.BOETHOS_OPEN_DRY = '1';
  try { return await runTool(name, arg, { permission }); }
  finally { delete process.env.BOETHOS_OPEN_DRY; }
};

test('open_app 能解析 Steam、回收站与系统位置（不依赖旧白名单）', async () => {
  const recycle = await dryTools('open_app', '回收站');
  assert.equal(recycle.ok, true, recycle.text);
  assert.match(recycle.text, /RecycleBinFolder/);

  const pc = await dryTools('open_app', '此电脑');
  assert.equal(pc.ok, true, pc.text);
  assert.match(pc.text, /MyComputerFolder/);

  const steam = await dryTools('open_app', 'steam');
  assert.equal(steam.ok, true, steam.text);
  assert.match(steam.text, /steam/i);

  const notepad = await dryTools('open_app', 'notepad');
  assert.equal(notepad.ok, true, notepad.text);

  const unknown = await dryTools('open_app', '这个应用肯定不存在xyz-987');
  assert.equal(unknown.ok, false);
  assert.match(unknown.text, /失败：/);
});

test('open_folder 对已知位置回退到系统位置解析', async () => {
  const recycle = await dryTools('open_folder', '回收站');
  assert.equal(recycle.ok, true, recycle.text);
  assert.match(recycle.text, /RecycleBinFolder/);
});
