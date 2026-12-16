// Tests for the English UI dictionary in ui/i18n-en.js.
// Verifies the dictionary shape, static coverage of ui/app.html (text nodes and
// placeholder/title/aria-label attributes), dynamic patterns, and key UI strings.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const HTML_PATH = path.join(ROOT, "ui", "app.html");
const DICT_PATH = path.join(ROOT, "ui", "i18n-en.js");

const html = fs.readFileSync(HTML_PATH, "utf8");
const code = fs.readFileSync(DICT_PATH, "utf8");

// Same sandbox the task specifies: expose only `window` to the dictionary script.
const window = {};
vm.runInNewContext(code, { window });
const dict = window.BOETHOS_I18N_EN;
const patternDefs = window.BOETHOS_I18N_EN_PATTERNS;

const CJK_RE = /[\u4e00-\u9fff]/;
const NATIVE = "简体中文";
const norm = (s) => String(s).replace(/\s+/g, " ").trim();
const isCjk = (s) => CJK_RE.test(String(s));
const englishOnly = (s) => !CJK_RE.test(String(s).replaceAll(NATIVE, ""));
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function decodeEntities(s) {
  const named = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, body) => {
    if (body[0] === "#") {
      const isHex = body[1].toLowerCase() === "x";
      const cp = parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    const key = body.toLowerCase();
    return own(named, key) ? named[key] : m;
  });
}

// Mirrors the static extraction required by the spec: remove script/style,
// strip tags, collapse whitespace, dedupe, keep Chinese-bearing text.
function extractStaticChinese() {
  const stripped = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  const withoutComments = stripped.replace(/<!--[\s\S]*?-->/g, " ");

  const textNodes = new Set();
  for (const chunk of withoutComments.split(/<[^>]*>/)) {
    const text = norm(decodeEntities(chunk));
    if (!text || !isCjk(text)) continue; // also filters pure symbols/numbers
    textNodes.add(text);
  }

  const attrs = new Set();
  const attrRe = /\b(placeholder|title|aria-label)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const m of stripped.matchAll(attrRe)) {
    const raw = m[2] !== undefined ? m[2] : m[3];
    const value = norm(decodeEntities(raw || ""));
    if (value && isCjk(value)) attrs.add(value);
  }
  return { textNodes: [...textNodes], attrs: [...attrs] };
}

const { textNodes, attrs } = extractStaticChinese();

let compiledCache = null;
function compiledPatterns() {
  if (compiledCache) return compiledCache;
  assert.ok(Array.isArray(patternDefs), "BOETHOS_I18N_EN_PATTERNS must be an array");
  compiledCache = patternDefs.map((p, i) => {
    assert.ok(Array.isArray(p), `pattern #${i} must be an array`);
    assert.equal(p.length, 3, `pattern #${i} must be [source, flags, replacement]`);
    const [source, flags, replacement] = p;
    assert.equal(typeof source, "string", `pattern #${i} source`);
    assert.equal(typeof flags, "string", `pattern #${i} flags`);
    assert.equal(typeof replacement, "string", `pattern #${i} replacement`);
    const eq = JSON.stringify(source);
    assert.ok(source.length > 0, `pattern #${i} source is empty`);
    assert.ok(!flags.includes("g"), `pattern #${i} must not use the global flag`);
    let re;
    assert.doesNotThrow(() => { re = new RegExp(source, flags); }, `pattern #${i} ${eq} must compile`);
    return { re, source, flags, replacement };
  });
  return compiledCache;
}

// Same lookup order as installI18n(): dict first, then patterns with String.replace.
function translate(raw) {
  const n = norm(raw);
  if (!n || !isCjk(n)) return raw;
  if (own(dict, n)) return dict[n];
  for (const p of compiledPatterns()) {
    if (p.re.test(n)) return n.replace(p.re, p.replacement);
  }
  return raw;
}

test("i18n-en.js exports a dictionary object and a patterns array", () => {
  assert.ok(dict && typeof dict === "object" && !Array.isArray(dict), "BOETHOS_I18N_EN object");
  assert.ok(Array.isArray(patternDefs), "BOETHOS_I18N_EN_PATTERNS array");
  assert.ok(Object.keys(dict).length >= 150, "dictionary should be substantial");
  assert.ok(patternDefs.length >= 20, "patterns should cover dynamic UI strings");
});

test("all dictionary values are non-empty English without HTML", () => {
  for (const [key, value] of Object.entries(dict)) {
    assert.equal(typeof value, "string", `value for ${JSON.stringify(key)} must be a string`);
    assert.ok(value.trim().length > 0, `value for ${JSON.stringify(key)} must be non-empty`);
    assert.ok(englishOnly(value), `value for ${JSON.stringify(key)} contains Chinese: ${JSON.stringify(value)}`);
    assert.ok(!/<\/?[a-z][^>]*>/i.test(value), `value for ${JSON.stringify(key)} contains HTML: ${JSON.stringify(value)}`);
  }
});

test("dictionary keys are normalized Chinese UI source strings", () => {
  for (const key of Object.keys(dict)) {
    assert.equal(key, norm(key), `key must be trim+whitespace-collapsed: ${JSON.stringify(key)}`);
    assert.ok(isCjk(key), `key should be a Chinese source string: ${JSON.stringify(key)}`);
  }
});

test("native language label 简体中文 is preserved (explicitly exempted)", () => {
  assert.ok(textNodes.includes(NATIVE), "app.html should contain the 简体中文 option");
  if (own(dict, NATIVE)) {
    assert.match(dict[NATIVE], /^简体中文(?: \(Chinese\))?$/, "简体中文 may stay native or be glossed as Chinese");
  } else {
    // Exemption path: leaving the native label unmapped is also accepted.
    assert.ok(true);
  }
});

test("static Chinese text nodes in ui/app.html are fully covered", () => {
  assert.ok(textNodes.length >= 60, `expected many Chinese static text nodes, got ${textNodes.length}`);
  const missing = textNodes.filter((t) => !own(dict, t) && t !== NATIVE);
  assert.deepEqual(missing, [], `untranslated static text nodes: ${JSON.stringify(missing, null, 2)}`);
});

test("static Chinese placeholder/title/aria-label attributes are fully covered", () => {
  assert.ok(attrs.length >= 40, `expected many Chinese static attributes, got ${attrs.length}`);
  const missing = attrs.filter((t) => !own(dict, t) && t !== NATIVE);
  assert.deepEqual(missing, [], `untranslated static attributes: ${JSON.stringify(missing, null, 2)}`);
});

test("all patterns compile to RegExp with the expected tuple shape", () => {
  const list = compiledPatterns();
  assert.ok(list.length >= 20);
  for (const p of list) {
    assert.ok(p.re instanceof RegExp);
    assert.ok(!p.source.includes("/g") || !p.flags.includes("g"));
  }
});

test("dynamic UI strings match patterns and produce English", () => {
  const cases = [
    ["思考中 12秒", "Thinking… 12s"],
    ["思考中 0秒", "Thinking… 0s"],
    ["14:23 · 5 条", "14:23 · 5 msgs"],
    ["昨天 · 5 条", "Yesterday · 5 msgs"],
    ["12月16日 · 5 条", "12/16 · 5 msgs"],
    ["5 条", "5 msgs"],
    ["12月16日", "12/16"],
    ["5s 前", "5s ago"],
    ["2m 前", "2m ago"],
    ["3h 前", "3h ago"],
    ["自动 · 4B 主脑 · 本地就绪", "Auto · 4B · Local ready"],
    ["自动 · 4B 主脑 · 127.0.0.1:8787", "Auto · 4B · 127.0.0.1:8787"],
    ["日常 · 4B · 本地就绪", "Daily · 4B · Local ready"],
    ["日常 · 4B · api.local:9000", "Daily · 4B · api.local:9000"],
    ["集群 · 4B + 0.8B · 本地就绪", "Swarm · 4B + 0.8B · Local ready"],
    ["集群 · 4B + 0.8B · 127.0.0.1:8787", "Swarm · 4B + 0.8B · 127.0.0.1:8787"],
    ["重载 · Qwen4 35B · 本地就绪", "Deep · Qwen4 35B · Local ready"],
    ["重载 · Qwen4 35B · 127.0.0.1:8787", "Deep · Qwen4 35B · 127.0.0.1:8787"],
    ["云端 · 未配置端点", "Cloud · No endpoint configured"],
    ["云端 · api.example.com", "Cloud · api.example.com"],
    ["需要确认：click_text", "Confirmation needed: click_text"],
    ["提交失败：boom", "Submit failed: boom"],
    ["提交失败：HTTP 500", "Submit failed: HTTP 500"],
    ["提交失败：未知错误", "Submit failed: Unknown error"],
    ["取消失败：未知错误", "Cancel failed: Unknown error"],
    ["请求失败：未知错误", "Request failed: Unknown error"],
    ["请求失败：HTTP 500", "Request failed: HTTP 500"],
    ["无法连接服务：http://127.0.0.1:8787", "Cannot reach service: http://127.0.0.1:8787"],
    ["取消失败：network", "Cancel failed: network"],
    ["操作失败：denied", "Action failed: denied"],
    ["思考：关", "Thinking: Off"],
    ["思考：低", "Thinking: Low"],
    ["思考：中", "Thinking: Medium"],
    ["思考：高", "Thinking: High"],
    ["工具·读取邮箱", "Tool · Read email"],
    ["工具·打开应用", "Tool · Open app"],
    ["工具·打开网页", "Tool · Open URL"],
    ["工具·读文档", "Tool · Read document"],
    ["工具·联网检索", "Tool · Web search"],
    ["工具·时间", "Tool · Time"],
    ["work 3 步", "work 3 steps"],
    ["3 个任务 · 每 2s 刷新 · 关闭面板停止", "3 tasks · refresh every 2s · stops when closed"],
    ["Qwen4 · 休眠", "Qwen4 · Sleeping"],
    ["Qwen4 · 已加载", "Qwen4 · Loaded"],
    ["Qwen4 · 未安装", "Qwen4 · Not installed"],
    ["Qwen4 · 未连接", "Qwen4 · Disconnected"],
    ["Qwen4 · 已关闭", "Qwen4 · Disabled"],
    ["Qwen4 · 忙碌", "Qwen4 · Busy"],
    ["Qwen4 · 未知", "Qwen4 · Unknown"],
    ["Qwen4 · 忙碌 · GPU 可用 9.5 GiB", "Qwen4 · Busy · GPU free 9.5 GiB"],
    ["Qwen4 · 休眠 · GPU 可用 12.0 GiB", "Qwen4 · Sleeping · GPU free 12.0 GiB"],
    ["Qwen4 · 已加载 · GPU 可用 1.5 GiB", "Qwen4 · Loaded · GPU free 1.5 GiB"],
    ["Qwen4 · 未安装 · GPU 可用 1.0 GiB", "Qwen4 · Not installed · GPU free 1.0 GiB"],
    ["Qwen4 · 未连接 · GPU 可用 1.0 GiB", "Qwen4 · Disconnected · GPU free 1.0 GiB"],
    ["Qwen4 · 已关闭 · GPU 可用 1.0 GiB", "Qwen4 · Disabled · GPU free 1.0 GiB"],
    ["Qwen4 · 未知 · GPU 可用 1.0 GiB", "Qwen4 · Unknown · GPU free 1.0 GiB"],
  ];
  for (const [input, expected] of cases) {
    const out = translate(input);
    assert.equal(out, expected, `translate(${JSON.stringify(input)})`);
    assert.ok(englishOnly(out), `output for ${JSON.stringify(input)} still contains Chinese: ${JSON.stringify(out)}`);
  }
});

test("normalization matches the runtime (trim + whitespace collapse)", () => {
  assert.equal(translate("  思考中   12秒 \n"), "Thinking… 12s");
  assert.equal(translate("\n  打开会话：周报  "), "Open chat: 周报");
  assert.equal(translate("  自 动   · 4B"), "  自 动   · 4B");
});

test("dynamic labels keep user data while translating the label", () => {
  assert.equal(translate("打开会话：周报"), "Open chat: 周报");
  assert.equal(translate("打开会话：部署文档对不上现状"), "Open chat: 部署文档对不上现状");
  assert.equal(translate("移除附件 report.pdf"), "Remove attachment report.pdf");
  assert.equal(translate("移除附件 合同.pdf"), "Remove attachment 合同.pdf");
});

test("spot-check of key UI strings (30+)", () => {
  const spot = {
    // settings / language
    "设置": "Settings",
    "界面语言": "Interface language",
    "只切换界面文案，不会翻译对话内容与模型回复。切换后页面会重新加载。": "Switches interface text only; chats and model replies are not translated. The page reloads after switching.",
    "主题": "Theme",
    "主题色": "Accent color",
    "字号": "Font size",
    "流式输出": "Streaming output",
    "上下文压缩": "Compact context",
    "减少动效": "Reduce motion",
    "清除全部数据": "Clear all data",
    "API 端点": "API endpoint",
    "Work 配色": "Work accent",
    "简体中文": "简体中文",
    // sidebar / topbar / composer
    "新会话": "New chat",
    "新建会话": "New chat",
    "搜索会话": "Search chats",
    "会话侧栏": "Chat sidebar",
    "本地存储 · 无外部请求": "Local storage · no external requests",
    "本地 · 就绪": "Local · Ready",
    "模型": "Model",
    "自动 · 4B 主脑": "Auto · 4B brain",
    "日常 · 4B": "Daily · 4B",
    "集群 · 4B + 0.8B": "Swarm · 4B + 0.8B",
    "重载 · Qwen4 35B": "Deep · Qwen4 35B",
    "云端（未接入）": "Cloud (not connected)",
    "只读": "Read only",
    "自动审批（0.8B）": "Auto-approve (0.8B)",
    "发送": "Send",
    "发送消息": "Send message",
    "停止": "Stop",
    "停止生成": "Stop generating",
    "回到底部": "Back to bottom",
    "输入消息": "Type a message",
    "添加附件": "Add attachment",
    "权限": "Permissions",
    "思考强度": "Thinking effort",
    "联网": "Web",
    "技能": "Skills",
    "插件": "Plugins",
    "后台": "Background",
    "关闭设置": "Close settings",
    "关闭": "Close",
    // welcome screen / dynamic JS UI strings
    "本地客户端。会话与设置保存在这台机器上。": "Local client. Chats and settings are stored on this machine.",
    "把这周的周报压成三条": "Summarize this week's report in three bullets",
    "Work 模式": "Work mode",
    "Work 模式已开启": "Work mode is on",
    "多轮多步：计划 → 草稿 → 评审": "Multi-turn, multi-step: plan → draft → review",
    "已复制": "Copied",
    "复制失败": "Copy failed",
    "已删除会话": "Chat deleted",
    "已新建会话": "New chat created",
    "正在生成回复": "Generating reply",
    "已停止生成": "Generation stopped",
    "回复完成": "Reply complete",
    "思考中 0秒": "Thinking… 0s",
    "复制": "Copy",
    "重新生成": "Regenerate",
    "思考过程": "Thinking process",
    // confirm / jobs / panels
    "该操作需要你确认。": "This action needs your confirmation.",
    "拒绝": "Deny",
    "允许": "Allow",
    "ESC = 拒绝": "ESC = Deny",
    "JOBS · 后台任务": "JOBS · Background tasks",
    "TRACE · 调用轨迹": "TRACE · Call trace",
    "后台任务": "Background tasks",
    "调用轨迹": "Call trace",
    "市场": "Market",
    "已安装": "Installed",
    "重试": "Retry",
    "取消": "Cancel",
    "查看结果": "View result",
    "加载中…": "Loading…",
    "暂无可用技能。": "No skills available.",
  };
  const defined = Object.entries(spot).filter(([key, expected]) => expected !== undefined);
  assert.ok(defined.length >= 30, `only ${defined.length} spot-check keys defined`);
  for (const [key, expected] of defined) {
    assert.ok(own(dict, key), `missing dictionary entry for key ${JSON.stringify(key)}`);
    assert.equal(dict[key], expected, `dictionary value for ${JSON.stringify(key)}`);
    assert.ok(html.includes(key), `spot-check key should exist in ui/app.html: ${JSON.stringify(key)}`);
  }
});
