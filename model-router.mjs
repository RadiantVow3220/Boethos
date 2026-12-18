// 模型选择与执行权限正交；客户端只能选角色，不能指定本地服务地址。
import { BASE_UPSTREAM, TUNED_UPSTREAM, HANDS_URL, VL_URL, ROUTING } from './boethos-config.mjs';

const env = process.env;
export const registry = {
  brain: { model: 'boethos-4b', url: BASE_UPSTREAM },
  actor: { model: 'boethos-4b', url: TUNED_UPSTREAM },
  swarm: { model: 'boethos-hands', url: HANDS_URL },
  vision: { model: 'local', url: VL_URL },
  deep: {
    model: env.BOETHOS_QWEN4_MODEL || 'qwen4:35b-a3b-q4_K_M',
    url: 'http://127.0.0.1:' + (Number(env.BOETHOS_QWEN4_PORT) || 11434),
    enabled: ROUTING && env.BOETHOS_QWEN4_ENABLED !== '0',
  },
};

const names = { normal: '日常 · 4B', swarm: '集群 · 4B + 0.8B', deep: '重载 · Qwen4 35B' };
const follow = /^(?:请|再|帮我|那|能否|可以|好[，, ]*)*(?:继续|接着|刚才|上面|上次|这个|那个|再加|增加|改成|改为|把它|优化一下|修一下|补充|沿用|然后|换成|再试|第[一二三四五六七八九\d]+步|continue\b)/i;
const heavy = /代码|编程|写.{0,14}(?:程序|脚本|函数|插件|网页|游戏|软件|算法|组件|接口|单元测试|python|html|javascript|typescript|c\+\+)|开发.{0,14}(?:项目|系统|工具|应用|功能)|重构|调试|修复.{0,12}(?:错误|报错|bug|崩溃)|编译(?:错误|失败|报错)|项目规划|规划|架构设计|设计.{0,12}(?:方案|架构|系统)|深(?:度|入)(?:思考|分析|推理)|仔细思考|多轮|复杂推理|\b(?:debug|refactor|implement|coding)\b/i;
const bulk = /统计|整合|合并|汇总|批量|大批|大量|分批|分类整理|多份|逐条|逐个|分别提取|\d+\s*(?:篇|份|个|条|封).{0,18}(?:分类|整理|提取|归类)|\b(?:batch|aggregate|merge)\b/i;

// 自动思考只调节最终回答，不改变工具权限或手动指定的思考档位。
export function resolveThinking(goal, options = {}, attachment = false) {
  const mode = options.thinking || 'auto';
  if (mode !== 'auto') return mode;
  return /计算|求和|相加|合计|总额|总数|金额|净额|筛选|核对|比对|推理|验证|结果是多少|复杂|数学|算法|求解|分析.{0,8}(?:源码|数据|原因)|\b(?:calculate|total|reasoning|sum)\b/i.test(goal) ||
    (attachment && /数量|统计|汇总|差异|对比|合并|每[个项行]/.test(goal)) ? 'high' : 'off';
}

export function route(messages, options = {}, model = '', enabled = ROUTING) {
  const input = messages.findLast(m => m.role === 'user')?.content || '';
  const text = input.trim().slice(0, 512);
  const pick = (brain, reason, automatic = false) => ({brain, name:names[brain], reason, automatic});
  if (!enabled) return pick('normal', '路由已关闭');
  const requested = options.brain || ({ 'boethos-4b': 'normal', multiagent: 'swarm', specialist: 'deep' })[model];
  if (Object.hasOwn(names, requested)) return pick(requested, '手动选择');
  if (/^(?:请)?(?:用|让|切换到|交给)\s*(?:4b|主脑|日常)/i.test(text)) return pick('normal', '指定主脑');
  if (/^(?:请)?(?:用|让|切换到|交给|开)\s*(?:35b|qwen4|专业附脑|重载)/i.test(text)) return pick('deep', '指定专业附脑');
  if (/^(?:请)?(?:用|让|切换到|交给|开)\s*(?:集群|多智能体|swarm)/i.test(text)) return pick('swarm', '指定集群');
  if (/^(?:请)?(?:记住|记下|记一下|记着|现在几点)/.test(text)) return pick('normal', '日常指令');
  // 先识别首行指令和有效数据，避免把待去重的“代码”等内容当作新任务。
  if (parseExactBatch(input)) return pick('swarm', '按行精确处理', true);
  const continuation = follow.test(text) && messages.some(m => m.role === 'assistant' && m.brain === 'deep');
  if (heavy.test(text) || continuation || /(?:项目|工程)(?:目录树|结构|构建)|搜索源码|运行测试|跑测试|修复测试|局部编辑|应用补丁|检查语法|git\s+(?:diff|status|log)|\b(?:run tests|build project|write (?:a |an )?(?:function|script))\b/i.test(text)) {
    if (!registry.deep.enabled) return pick('normal', '专业附脑已关闭，使用 4B');
    return pick('deep', continuation ? '继续本会话专业任务' : '编程、规划或深度推理');
  }
  if (bulk.test(text) || /^求和[：:]?\r?\n/.test(text)) return pick('swarm', '批量轻任务', true);
  return pick('normal', '日常请求', true);
}

// 会话由调用方持有，不按全局“最近一次”猜测。只保留本会话的专业问答对。
export function dialogue(messages, brain) {
  if (brain !== 'deep') return messages.map(({ role, content }) => ({role, content}));
  const history = [];
  let prompt;
  for (const {role, content, brain: tag} of messages) {
    if (role === 'user') prompt = content;
    if (role === 'assistant' && prompt != null) {
      if (tag === 'deep') history.push([{role:'user',content:prompt}, {role,content}]);
      prompt = null;
    }
  }
  const last = prompt ?? messages.findLast(m => m.role === 'user')?.content ?? '';
  let used = history.reduce((n,[u,a]) => n + u.content.length + a.content.length, last.length);
  while (history.length && used > 18000) {
    const [u,a] = history.shift();
    used -= u.content.length + a.content.length;
  }
  return [...history.flat(), {role:'user',content:last}];
}

function parseExactBatch(text) {
  const end = text.indexOf('\n');
  if (end < 0) return null;
  const instruction = text.slice(0, end).trim();
  let kind;
  if (/^(?:请)?(?:按行)?合并去重[：:]?$/.test(instruction)) kind = 'unique';
  else if (/^(?:请)?统计(?:非空)?行数[：:]?$/.test(instruction)) kind = 'count';
  else if (/^(?:请)?(?:统计|计算|求)(?:下列|以下)?(?:数字|数值)?(?:的)?(?:总和|合计|和)[：:]?$/.test(instruction)) kind = 'sum';
  else return null;
  const rows = text.slice(end + 1).split('\n').map(s => s.trim()).filter(Boolean);
  if (!rows.length) return null;
  if (kind === 'sum' && !rows.every(r => /^[+-]?\d{1,32}(?:\.\d{1,12})?$/.test(r))) return null;
  return {kind, rows};
}

// 明确按行的任务走程序校验，避免逐片摘要丢数。小数以十进制定点累加。
export function exactBatch(text) {
  const batch = parseExactBatch(text);
  if (!batch) return null;
  const {kind, rows} = batch;
  if (kind === 'unique') return [...new Set(rows)].join('\n');
  if (kind === 'count') return `非空行数：${rows.length}`;
  const digits = rows.reduce((n,r)=>Math.max(n, r.split('.')[1]?.length || 0), 0);
  const sum = rows.reduce((n,r) => {
    const [whole, fraction = ''] = r.split('.');
    return n + BigInt(whole + fraction.padEnd(digits, '0'));
  }, 0n);
  const raw = (sum < 0n ? -sum : sum).toString().padStart(digits+1,'0');
  const value = digits ? raw.slice(0,-digits) + '.' + raw.slice(-digits) : raw;
  return `共 ${rows.length} 项，合计：${sum < 0n ? '-' : ''}${value}`;
}

export function batchParts(text, size = 1350) {
  if (text.length > 100000) throw new Error('集群输入超过 10 万字符，请拆成多批提交');
  const parts = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + size, text.length);
    if (end < text.length) {
      const line = text.lastIndexOf('\n', end - 1);
      if (line >= i + size / 2) end = line + 1;
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    parts.push(text.slice(i, end));
    i = end;
  }
  return parts;
}

export async function distribute(parts, width, run) {
  const results = [];
  let next = 0, failure;
  async function worker() {
    while (next < parts.length && !failure) {
      const i = next++;
      try { results[i] = await run(parts[i], i); } catch (e) { failure = e; }
    }
  }
  await Promise.all(Array.from({length: Math.min(width, parts.length)}, worker));
  if (failure) throw failure;
  return results;
}
