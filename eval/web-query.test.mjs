import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQueries, refineQuery, rankResults, scoreCandidate, domainOf, normalizeUrl } from '../web-query.mjs';

test('把完整问句提炼为关键词：去对话词/疑问词/时间词', () => {
  const r = refineQuery('帮我看一下为什么我用Python读取Excel文件总是报错应该怎么解决');
  assert.equal(r.keywords, 'Python 读取 Excel 文件 报错 解决');
  assert.ok(!/帮我看|为什么|总是|应该|怎么/.test(r.keywords));
  const a = refineQuery('Alan Turing 是谁');
  assert.equal(a.keywords, 'Alan Turing');
  const e = refineQuery('best local LLM for coding 2026');
  assert.equal(e.keywords, 'best local LLM coding 2026');
  const w = refineQuery('今天上海天气怎么样');
  assert.ok(w.keywords.includes('上海'));
  assert.ok(w.keywords.includes('天气'));
  assert.ok(!w.keywords.includes('怎么样'));
  const t = refineQuery('React useEffect 依赖数组警告怎么解决');
  assert.ok(t.keywords.includes('React') && t.keywords.includes('useEffect') && t.keywords.includes('依赖数组警告'));
});

test('buildQueries：通用求解词生成宽查询，保留引号术语', () => {
  const b = buildQueries('Python 读取 Excel 报错 解决方法');
  assert.equal(b.queries[0], b.keywords);
  assert.ok(b.queries.length >= 1);
  const q = refineQuery('"use after free" error C++');
  assert.ok(q.keywords.includes('use after free'));
  assert.ok(q.keywords.includes('C++'));
});

test('rankResults：过滤无关/广告/搜索引擎自家卡片，保留相关结果', () => {
  const raw = [
    { title: 'Welcome to Python.org', url: 'https://www.python.org/', snippet: 'The official home of the Python Programming Language' },
    { title: 'python读取excel文件报错：Excel xlsx file; not supported', url: 'https://blog.csdn.net/a/article/details/1', snippet: 'Python 使用 xlrd 读取 Excel 报错，解决方法：安装兼容版本' },
    { title: 'python 读取 excel 文件 报错 解决', url: 'https://image.so.com/x', snippet: 'python 读取 excel 报错 解决' },
    { title: 'python 读取 excel 报错 解决 - 短视频大全', url: 'https://tv.360kan.com/s?q=x', snippet: '视频' },
    { title: 'pandas 读取 xlsx 报错 openpyxl 解决', url: 'https://blog.csdn.net/b/article/details/2', snippet: 'pandas 读取 Excel xlsx 报错，使用 openpyxl 解决' },
    { title: 'Python 读取 Excel 文件报错排查', url: 'https://example.org/post', snippet: 'Python 读取 Excel 报错 解决 方法' },
  ];
  const ranked = rankResults(raw, 'Python 读取 Excel 报错 解决', { n: 6 });
  const urls = ranked.map((r) => r.url);
  assert.ok(urls.some((u) => u.includes('blog.csdn.net/a')));
  assert.ok(!urls.some((u) => u.includes('python.org')));
  assert.ok(!urls.some((u) => u.includes('image.so.com')));
  assert.ok(!urls.some((u) => u.includes('360kan.com')));
  assert.ok(ranked.every((r) => r.score > 0 && r.domain));
});

test('scoreCandidate 与域名/URL 工具', () => {
  const good = scoreCandidate({ title: 'Alan Turing - Wikipedia', snippet: 'Alan Turing was an English mathematician', url: 'https://en.wikipedia.org/wiki/Alan_Turing' }, 'Alan Turing');
  const bad = scoreCandidate({ title: 'TikTok download', snippet: 'short videos', url: 'https://tiktok.com/' }, 'Alan Turing');
  assert.ok(good.score > bad.score);
  assert.equal(domainOf('https://www.Example.com/a?utm_source=x'), 'example.com');
  assert.equal(normalizeUrl('https://example.com/a?utm_source=x&b=1#frag'), 'https://example.com/a?b=1');
});
