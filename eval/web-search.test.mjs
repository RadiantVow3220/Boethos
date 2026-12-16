import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { isSearchable, fetchPage } from '../web-search.mjs';

test('isSearchable：本地任务/寒暄跳过联网，事实问题才联网', () => {
  assert.equal(isSearchable('整理这周的周报'), false);
  assert.equal(isSearchable('打开记事本'), false);
  assert.equal(isSearchable('你好'), false);
  assert.equal(isSearchable('记住：我的下载目录是 D:\\AI\\_downloads'), false);
  assert.equal(isSearchable('帮我看一下为什么我用Python读取Excel文件总是报错应该怎么解决'), true);
  assert.equal(isSearchable('Alan Turing 是谁'), true);
});

test('fetchPage：抓取本地网页正文并带标题；拒绝非 http(s)', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>测试页面标题</title></head><body><h1>Hello</h1><p>Boethos fetch 测试内容。</p><script>document.write("忽略脚本")</script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const r = await fetchPage(`http://127.0.0.1:${port}/page`);
    assert.equal(r.ok, true, r.error);
    assert.match(r.title, /测试页面标题/);
    assert.match(r.text, /Boethos fetch 测试内容/);
    assert.ok(!r.text.includes('忽略脚本'), '脚本内容应被剔除');
    const bad = await fetchPage('file:///C:/Windows/win.ini');
    assert.equal(bad.ok, false);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
