// web-query.mjs - 搜索关键词提取 + 结果相关性排序/过滤（纯函数，无网络/无依赖）。
// 目标：把"帮我看一下为什么我用 Python 读取 Excel 总是报错怎么解决"这类完整句子变成可检索的关键词，
// 并过滤掉搜索引擎返回的无关/广告/标题党结果。

const CJK = /[\u4e00-\u9fff]/;
const CJK_STOP_PHRASES = [
  '可不可以', '能不能', '是不是', '有没有', '为什么', '为啥', '怎么样', '怎样', '怎么', '如何',
  '是什么', '是谁', '是啥', '哪个', '哪些', '哪里', '哪儿', '多少', '是否', '可以', '应该', '需要',
  '总是', '一直', '好像', '请问', '请帮我', '帮我', '帮忙', '麻烦', '告诉我', '我想知道', '我想问一下', '我想问',
  '帮我查一下', '帮我查', '查一下', '搜一下', '搜索一下', '看一下', '看看', '解释一下', '解释',
  '一下', '关于', '对于', '以及', '或者', '但是', '而且', '还有', '的话', '这个', '那个', '这些', '那些',
  '我们', '你们', '他们', '我的', '你的', '我用', '我在', '我要', '我想', '谢谢', '你好', '您好',
  '请', '能否', '想知道', '想问', '想要', '帮我找', '找一下', '给个', '给我', '告诉我一下', '是谁啊',
  '今天', '昨天', '明天', '本周', '这周', '最近', '近期', '目前', '现在', '最新', '今年', '去年', '明年', '时候',
  '的', '了', '吗', '呢', '啊', '吧', '呀', '嘛', '哦', '啦',
].sort((a, b) => b.length - a.length);
const EN_STOP = new Set(('a an the is are was were be been being am do does did how to why what when where who which ' +
  'of for in on at and or but with about from my me please tell explain show give some any it this that these those ' +
  'there here can could should would will i we you he she they them his her its our your their ' +
  'latest recent today yesterday tomorrow week month year currently now').split(/\s+/));
const CJK_STOP_TOKENS = new Set(('的 了 吗 呢 啊 吧 呀 嘛 哦 啦 是 在 用 和 与 及 或 把 被 给 让 对 从 到 这 那 就 都 也 很 太 更 最 不 没 会 能 要 想 去 来 说 看 找 查 问 请 帮 我 你 他 她 它 我们 你们 他们 这个 那个 一下 一个 一种 什么').split(/\s+/));
const GENERIC_QUERY_WORDS = new Set(['解决', '方法', '办法', '教程', '原因', '怎么办', '修复', '推荐', 'solution', 'tutorial', 'guide', 'fix', 'error?']);
const GOOD_HOSTS = [
  'wikipedia.org', 'stackoverflow.com', 'stackexchange.com', 'github.com', 'python.org', 'microsoft.com',
  'mozilla.org', 'developer.mozilla.org', 'nodejs.org', 'npmjs.com', 'readthedocs.io', 'docs.python.org',
  'zhihu.com', 'cnblogs.com', 'jianshu.com', 'tencent.com', 'aliyun.com', 'oracle.com', 'w3schools.com',
  'geeksforgeeks.org', 'freecodecamp.org', 'baike.baidu.com', 'gov.cn', 'edu.cn',
];
const SPAM_HOSTS = ['tv.360kan.com', '360kan.com', 'hao.360.cn', 'douyin.com', 'kuaishou.com', 'xiaohongshu.com', 'taobao.com', 'jd.com', 'pinduoduo.com'];

function norm(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}
function lower(s) {
  return norm(s).toLowerCase();
}

export function domainOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function normalizeUrl(url) {
  try {
    const u = new URL(String(url));
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|spm|from|ref|source|fr|dq|pr|tn|wd|word|ie|oe|rsv_)/i.test(k)) u.searchParams.delete(k);
    }
    u.hash = '';
    let s = u.toString();
    s = s.replace(/\/$/, '');
    return s;
  } catch {
    return String(url || '').trim();
  }
}

// 从自然语言（或模型给的搜索词）中提取搜索关键词。
export function refineQuery(input) {
  const original = norm(input).slice(0, 500);
  if (!original) return { original: '', keywords: '', tokens: [], changed: false };
  // 保护引号内的精确短语，用占位符代替，提取后再还原。
  const quoted = [];
  let text = original.replace(/["“”'‘’]([^"“”'‘’]{1,80})["“”'‘’]/g, (_, q) => {
    quoted.push(norm(q));
    return ' QZQ' + (quoted.length - 1) + 'ZQZ ';
  });
  // 去除对话性短语（长短语优先）。
  for (const p of CJK_STOP_PHRASES) {
    if (CJK.test(p)) text = text.replaceAll(p, ' ');
  }
  // 标点转空格（保留技术符号 + # . _ -）。
  text = text.replace(/[，。！？、；：,.!?;:""''“”‘’（）()\[\]{}<>《》【】|/\\]/g, ' ');
  // 英文字符转小写便于停用词判断，但保留原样 token。
  const rawTokens = text.match(/\.[A-Za-z][A-Za-z0-9._-]*|[A-Za-z0-9][A-Za-z0-9.+#_-]*|[\u4e00-\u9fff]+/g) || [];
  const tokens = [];
  const seen = new Set();
  for (let tok of rawTokens) {
    if (/^QZQ\d+ZQZ$/.test(tok)) {
      const i = Number(tok.slice(3, -3));
      tok = quoted[i] || '';
      if (!tok) continue;
    }
    tok = tok.replace(/^[-_]+|[-_]+$/g, '');
    if (!tok) continue;
    if (tok.startsWith('.')) tok = tok.replace(/\.+$/, '');
    if (!tok) continue;
    if (CJK.test(tok)) {
      tok = tok.replace(/^(?:我们|我|你们|你|他们|他|她|它)(?=.)/, '').replace(/[的了吗呢啊吧呀嘛哦啦]+$/, '');
      if (!tok || CJK_STOP_TOKENS.has(tok)) continue;
    } else {
      const low = tok.toLowerCase();
      if (EN_STOP.has(low)) continue;
      if (/^[a-z]$/i.test(tok) && !/[+#]/.test(tok)) continue; // 单字母无意义，但保留 C++/C# 中的 C
      if (/^\d{1,2}$/.test(tok) && tok.length < 2) continue;
    }
    const key = tok.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(tok);
    if (tokens.length >= 12) break;
  }
  let keywords = tokens.join(' ').replace(/\s+/g, ' ').trim().slice(0, 80).trim();
  if (!keywords) {
    // 全部被过滤掉时退回清理后的原文（避免空查询）。
    keywords = original.replace(/[，。！？、；：,.!?;:]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  }
  return { original, keywords, tokens, changed: keywords !== original };
}

// 生成 1–2 个查询：主查询（关键词）+ 去掉通用求解词后的宽查询。
export function buildQueries(input) {
  const r = refineQuery(input);
  const queries = [];
  if (r.keywords) queries.push(r.keywords);
  const core = r.tokens.filter((t) => !GENERIC_QUERY_WORDS.has(t.toLowerCase()) && !GENERIC_QUERY_WORDS.has(t));
  if (core.length && core.length < r.tokens.length) {
    const q = core.join(' ').slice(0, 80).trim();
    if (q && !queries.includes(q)) queries.push(q);
  }
  return { original: r.original, keywords: r.keywords, tokens: r.tokens, changed: r.changed, queries };
}

// 关键词 → 带权检索词（英文整词 + 中文整段/二元组）。
export function queryTerms(keywords) {
  const map = new Map();
  const add = (t, w) => {
    const k = t.toLowerCase();
    if (!k || k.length < 1) return;
    map.set(k, Math.max(map.get(k) || 0, w));
  };
  for (const w of keywords.match(/[A-Za-z0-9][A-Za-z0-9.+#_-]*/g) || []) {
    if (w.length >= 2 || /[+#]/.test(w)) add(w, 1.0);
  }
  for (const run of keywords.match(/[\u4e00-\u9fff]+/g) || []) {
    add(run, run.length <= 2 ? 1.6 : 1.4);
    if (run.length > 2) for (let i = 0; i < run.length - 1; i++) add(run.slice(i, i + 2), 0.7);
  }
  return [...map.entries()].map(([t, w]) => ({ t, w }));
}

export function matchCoverage(text, terms) {
  const s = lower(text);
  let total = 0, hit = 0;
  for (const { t, w } of terms) {
    total += w;
    if (s.includes(t)) hit += w;
  }
  return total ? hit / total : 0;
}

// 单个候选的分数（0–1+）。
export function scoreCandidate(c, keywords) {
  const terms = queryTerms(keywords);
  const title = lower(c && c.title);
  const snippet = lower(c && c.snippet);
  const url = lower(c && c.url);
  let total = 0, hit = 0, titleHit = 0;
  for (const { t, w } of terms) {
    total += w;
    if (title.includes(t) || snippet.includes(t) || url.includes(t)) hit += w;
    if (title.includes(t)) titleHit += w;
  }
  const coverage = total ? hit / total : 0;
  const titleCov = total ? titleHit / total : 0;
  let score = coverage * 0.75 + titleCov * 0.25;
  const kw = lower(keywords);
  if (kw && title.includes(kw)) score += 0.12;
  const host = domainOf(c && c.url);
  if (GOOD_HOSTS.some((h) => host === h || host.endsWith('.' + h))) score += 0.08;
  if (SPAM_HOSTS.some((h) => host === h || host.endsWith('.' + h))) score -= 0.25;
  if (/短视频|高清在线观看|招聘|优惠|团购|广告|破解|免费领取|小说|游戏下载|下载安装/i.test(String((c && c.title) || '')) && !/视频|招聘|游戏|下载|小说/.test(keywords)) score -= 0.35;
  if (!norm(c && c.snippet)) score -= 0.06;
  return { score, coverage, titleCov, host };
}

export function rankResults(results, keywords, { n = 6 } = {}) {
  const terms = queryTerms(keywords);
  if (!terms.length) return [];
  const threshold = terms.length <= 2 ? 0.5 : 0.45;
  const minScore = terms.length <= 2 ? 0.42 : 0.38;
  const seen = new Set();
  const hosts = new Map();
  const scored = [];
  for (const r of results || []) {
    if (!r || !r.url || !r.title) continue;
    const title = norm(r.title);
    if (/^AI正在分析/.test(title)) continue;
    const hostCheck = domainOf(r.url);
    // 搜索引擎自家的图片/文库/AI 卡片/短视频聚合不是可信来源，直接丢弃。
    if (!hostCheck) continue;
    if (hostCheck === 'so.com' || hostCheck.endsWith('.so.com')) continue;
    if (hostCheck === '360kan.com' || hostCheck.endsWith('.360kan.com')) continue;
    if (/^(image|img|wenku|zhidao|tieba|v)\.baidu\.com$/i.test(hostCheck)) continue;
    const url = normalizeUrl(r.url);
    if (seen.has(url)) continue;
    seen.add(url);
    const sc = scoreCandidate({ title, snippet: r.snippet, url: r.url }, keywords);
    if (sc.coverage < threshold || sc.score < minScore) continue;
    scored.push({ ...r, title, snippet: norm(r.snippet), url, domain: sc.host, score: Math.round(sc.score * 1000) / 1000, coverage: Math.round(sc.coverage * 1000) / 1000 });
  }
  scored.sort((a, b) => b.score - a.score || (b.snippet ? 1 : 0) - (a.snippet ? 1 : 0));
  const out = [];
  for (const r of scored) {
    if (out.length >= n) break;
    const h = r.domain || '';
    const cnt = hosts.get(h) || 0;
    if (h && cnt >= 3) continue; // 同一域名最多 3 条，保持来源多样性
    hosts.set(h, cnt + 1);
    out.push(r);
  }
  return out;
}

export function mergeCandidates(...lists) {
  const out = [];
  for (const list of lists) for (const r of list || []) if (r) out.push(r);
  return out;
}
