// web-search.mjs - 联网搜索统一入口：关键词提取 → 多引擎检索 → 相关性过滤/排序 →（可选）抓取原文。
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT } from './boethos-config.mjs';
import { buildQueries, rankResults, refineQuery } from './web-query.mjs';

const exec = promisify(execFile);
const PY = path.join(ROOT, 'tools', 'boethos_tools.py');
const PYTHON = process.env.BOETHOS_PYTHON || 'python';
const DEFAULT_TIMEOUT = 20000;

function parseJson(stdout) {
  const i = String(stdout || '').indexOf('{');
  if (i < 0) throw new Error('搜索脚本没有返回 JSON');
  return JSON.parse(String(stdout).slice(i));
}

async function runSearch(query, { n = 10, mode = 'relevant', engine = 'auto', timeoutMs = DEFAULT_TIMEOUT, signal } = {}) {
  const args = [PY, 'search', '--query', query, '--n', String(n), '--mode', mode, '--engine', engine];
  const { stdout } = await exec(PYTHON, args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    cwd: ROOT,
    signal,
  });
  const j = parseJson(stdout);
  if (!j.ok) throw new Error(j.error || '没有搜索到结果');
  return j;
}

export function isSearchable(input) {
  const s = String(input || '').trim();
  if (s.length < 4) return false;
  if (/^(?:你好|您好|谢谢|在吗|hi|hello|hey|好的|继续|ok)[!！。.?\s]*$/i.test(s)) return false;
  if (/^(?:请)?(?:记住|记一下|打开|关闭|移动|复制|整理|归档|删除|播放|停止|现在几点|查一下现在几点)/.test(s)) return false;
  if (/(?:整理|归档|移动|复制|重命名|清空|分类|批量)/.test(s) && /(?:文件|文件夹|周报|目录|图片|视频|下载)/.test(s)) return false;
  if (/[A-Za-z]:\\/.test(s) && /(文件夹|文件|目录|打开|移动|复制|整理|读取|写入|保存)/.test(s)) return false;
  if (/^(?:请)?(?:把|将)/.test(s) && /(移到|移动到|复制到|整理|归档)/.test(s)) return false;
  return refineQuery(s).tokens.length > 0;
}

export async function searchWeb(input, { n = 6, mode = 'relevant', timeoutMs = DEFAULT_TIMEOUT, signal } = {}) {
  const plan = buildQueries(input);
  if (!plan.keywords) return { ok: false, error: '缺少搜索关键词', keywords: '', queries: [], results: [], tried: [] };
  const tried = [];
  const raw = [];
  async function attempt(q, engine) {
    try {
      const j = await runSearch(q, { n: Math.max(10, n * 2), mode, engine, timeoutMs, signal });
      const results = Array.isArray(j.results) ? j.results : [];
      raw.push(...results.map((r) => ({ ...r, query: q, engine: j.engine || engine })));
      tried.push({ query: q, engine: j.engine || engine, count: results.length });
      return j;
    } catch (e) {
      tried.push({ query: q, engine, error: String((e && e.message) || e).slice(0, 120) });
      return null;
    }
  }
  const first = await attempt(plan.keywords, 'auto');
  let ranked = rankResults(raw, plan.keywords, { n });
  const firstEngine = String((first && first.engine) || '').toLowerCase();
  if (ranked.length < Math.min(2, n) && !firstEngine.includes('serper')) {
    const used = new Set(tried.map((t) => String(t.engine || '').toLowerCase()));
    const extra = ['360', 'ddg', 'bing'].filter((e) => !used.has(e) && !(e === 'ddg' && used.has('duckduckgo-lite')));
    if (extra.length) {
      await Promise.all(extra.map((e) => attempt(plan.keywords, e)));
      ranked = rankResults(raw, plan.keywords, { n });
    }
  }
  if (ranked.length < Math.min(2, n) && plan.queries[1]) {
    await attempt(plan.queries[1], 'auto');
    ranked = rankResults(raw, plan.keywords, { n });
  }
  const engines = [...new Set(raw.map((r) => r.engine).filter(Boolean))];
  if (!ranked.length) {
    const firstError = tried.find((t) => t.error && !/empty/i.test(t.error))?.error;
    return {
      ok: false,
      error: raw.length ? '没有找到与问题直接相关的结果' : ('搜索失败：' + (firstError || '没有结果')),
      keywords: plan.keywords,
      queries: plan.queries,
      tried,
      rawCount: raw.length,
      results: [],
    };
  }
  return {
    ok: true,
    keywords: plan.keywords,
    queries: plan.queries,
    mode,
    engine: engines.join('+') || 'unknown',
    count: ranked.length,
    results: ranked,
    rawCount: raw.length,
    filtered: raw.length - ranked.length,
    tried,
  };
}

export async function fetchPage(url, { timeoutMs = 25000, signal } = {}) {
  const u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) return { ok: false, error: '只支持 http(s) URL' };
  try {
    const { stdout } = await exec(PYTHON, [PY, 'fetch', '--url', u], {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      cwd: ROOT,
      signal,
    });
    const j = parseJson(stdout);
    if (!j.ok) return { ok: false, error: j.error || '抓取失败' };
    return { ok: true, url: j.url || u, title: j.title || '', chars: j.chars || 0, text: String(j.text || '').slice(0, 4500) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 160) };
  }
}
