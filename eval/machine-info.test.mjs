import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { getMachineInfo, clearMachineInfoCache } from '../machine-info.mjs';
import { WORKSPACE } from '../boethos-config.mjs';

// 真实采集本机信息（本机是 Windows，不跳过整体，只不深究 PowerShell 细节字段）。
test('machine_info: 真实采集返回 ok:true 与精简中文摘要', async () => {
  clearMachineInfoCache();
  const r = await getMachineInfo();
  assert.equal(r.ok, true, 'getMachineInfo 应成功：' + (r.error || ''));
  assert.equal(typeof r.text, 'string');
  assert.ok(r.text.length > 0, 'text 不应为空');
  assert.ok(r.text.length <= 1500, 'text 应 <= 1500 字符，实际 ' + r.text.length);

  assert.match(r.text, /Windows/, 'text 应包含 Windows');
  assert.ok(r.text.includes(WORKSPACE), 'text 应包含工作区 ' + WORKSPACE);
  assert.ok(r.text.includes(os.homedir()), 'text 应包含用户目录 ' + os.homedir());
  assert.ok(r.text.includes('C:'), 'text 应包含磁盘盘符 C:');
  assert.ok(r.text.includes(os.userInfo().username), 'text 应包含用户名');

  const d = r.data;
  assert.ok(d && typeof d === 'object', 'data 应为对象');
  assert.equal(d.workspace, WORKSPACE);
  assert.equal(d.os.hostname, os.hostname());
  assert.equal(d.os.username, os.userInfo().username);
  assert.equal(d.os.homedir, os.homedir());
  assert.equal(d.os.cpuCores, os.cpus().length);
  assert.ok(d.os.totalMemGB > 0, '总内存应大于 0');
  assert.ok(Array.isArray(d.gpus), 'gpus 应为数组');
  assert.ok(Array.isArray(d.disks), 'disks 应为数组');
  assert.ok(d.disks.some((x) => x.drive === 'C:'), 'disks 应包含 C: 盘：' + JSON.stringify(d.disks));
  assert.ok(d.powerShell && typeof d.powerShell.ok === 'boolean', 'powerShell 状态字段应为布尔');
  assert.ok(d.tools && typeof d.tools === 'object');
  assert.ok(d.tools.node, '应能获得 node 路径');
});

test('machine_info: 第二次命中缓存，refresh:true 与 clearMachineInfoCache 可刷新', async () => {
  clearMachineInfoCache();
  const a = await getMachineInfo();
  assert.equal(a.ok, true, a.error || '');
  assert.equal(a.data.cached, false, '清缓存后的首次调用不应标记 cached');

  const b = await getMachineInfo();
  assert.equal(b.ok, true, b.error || '');
  assert.equal(b.data.cached, true, '第二次调用应命中缓存');
  assert.equal(b.data.collectedAt, a.data.collectedAt, '命中缓存应复用同一 collectedAt');

  const c = await getMachineInfo({ refresh: true });
  assert.equal(c.ok, true, c.error || '');
  assert.equal(c.data.cached, false, 'refresh:true 应绕过缓存重新采集');
  assert.ok(c.data.collectedAt >= a.data.collectedAt);

  clearMachineInfoCache();
  const d = await getMachineInfo();
  assert.equal(d.ok, true, d.error || '');
  assert.equal(d.data.cached, false, 'clearMachineInfoCache 后应重新采集');
  assert.equal(d.data.workspace, WORKSPACE);
});
