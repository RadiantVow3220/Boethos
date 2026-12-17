// doctor.mjs — 只读环境诊断：运行时、模型、本机服务、重载后端、Python 依赖、GPU。
// 不下载、不启动/停止任何服务、不写文件。GET /api/doctor 调用；?verify=1 时额外校验整文件 SHA-256。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT, BASE_UPSTREAM, HANDS_URL, TUNED_UPSTREAM } from './boethos-config.mjs';

const execFileP = promisify(execFile);

export const PY_MODULES = ['requests', 'bs4', 'lxml', 'openpyxl', 'docx', 'pptx'];
export const EXPECTED_MODELS = {
  'Qwen3.5-4B-Q4_K_M.gguf': { size: 2740937888, sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4' },
  'Qwen3.5-0.8B-Q4_K_M.gguf': { size: 532517120, sha256: 'bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517' },
  'out-boethos-v3-Q4_K_M.gguf': { size: 2741241792, sha256: '065f861052857bd77c7ffb62e14ae334a5b7219f8c78ac35fcbb47f3ae6160db' },
  'Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt': { size: 26504945146, sha256: '7479a2b8cad09a63312976c144fd13777f98747ab4bb749369c2ee0bf977c5c9' },
};
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const QWEN4_OLLAMA = 'qwen4:35b-a3b-q4_K_M';

export function formatBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return String(n);
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(2) + ' GiB';
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1) + ' MiB';
  if (v >= 1024) return (v / 1024).toFixed(1) + ' KiB';
  return v + ' B';
}

export function healthUrl(upstream) {
  try {
    const u = new URL(upstream);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin + '/health';
  } catch { return null; }
}

export function isLocalUrl(url) {
  try { return LOCAL_HOSTS.has(new URL(url).hostname); } catch { return false; }
}

export function basaltSupported(root = ROOT) {
  try {
    return fs.existsSync(path.join(root, 'docs', 'BASALT.md')) &&
      fs.readFileSync(path.join(root, 'boethos-services.ps1'), 'utf8').includes('BOETHOS_BASALT_EXE');
  } catch { return false; }
}

export function getPaths(env = process.env, root = ROOT) {
  const basaltExe = env.BOETHOS_BASALT_EXE || 'D:\\AI\\tools\\basalt-v0.8.0-windows-x64\\basalt-v0.8.0-windows-x64\\bin\\basalt.exe';
  const basaltConfig = env.BOETHOS_BASALT_CONFIG || 'D:\\AI\\tools\\basalt-v0.8.0-windows-x64\\qwen4-stq8.json';
  let basaltModel = path.join(path.dirname(basaltConfig), 'models', 'Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt');
  try {
    const cfg = JSON.parse(fs.readFileSync(basaltConfig, 'utf8'));
    const rel = Array.isArray(cfg.models) && cfg.models[0] && cfg.models[0].model;
    if (rel) basaltModel = path.resolve(path.dirname(basaltConfig), rel);
  } catch { }
  return {
    llamaExe: env.BOETHOS_LLAMA_EXE || 'D:\\AI\\tools\\llama.cpp\\dist-b12722\\llama-server.exe',
    baseModel: env.BOETHOS_LLAMA_MODEL || 'D:\\AI\\Models\\qwen3.5-4b\\Qwen3.5-4B-Q4_K_M.gguf',
    handsModel: env.BOETHOS_HANDS_MODEL || 'D:\\AI\\Models\\qwen3.5-0.8b\\Qwen3.5-0.8B-Q4_K_M.gguf',
    tunedModel: env.BOETHOS_TUNED_MODEL || path.join(root, 'train', 'out-boethos-v3-Q4_K_M.gguf'),
    basaltExe,
    basaltConfig,
    basaltModel,
    basaltRoot: path.dirname(path.dirname(basaltExe)),
    basaltUrl: (env.BOETHOS_BASALT_URL || 'http://127.0.0.1:8091').replace(/\/+$/, ''),
  };
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

function packageVersion(root = ROOT) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || ''; } catch { return ''; }
}

/**
 * @param {object} opts
 * @param {object|null} opts.deep  specialist.status() 的结果
 * @param {boolean} opts.verifyHashes 是否校验整文件 SHA-256（慢）
 * @param {'zh'|'en'} opts.lang
 */
export async function collectDoctor({ deep = null, verifyHashes = false, lang = 'zh', env = process.env, root = ROOT, request = fetch, run = execFileP } = {}) {
  const L = (zh, en) => (lang === 'en' ? en : zh);
  const p = getPaths(env, root);
  const supportsBasalt = basaltSupported(root);
  const pref = String(env.BOETHOS_QWEN4_BACKEND || 'auto').toLowerCase();
  const activeBackend = deep && deep.backend ? deep.backend : 'ollama';
  const state = deep && deep.state ? deep.state : 'offline';
  const fixes = {
    setup: 'powershell -ExecutionPolicy Bypass -File scripts\\setup.ps1',
    setupBasalt: 'powershell -ExecutionPolicy Bypass -File scripts\\setup.ps1 -Backend basalt',
    setupOllama: 'powershell -ExecutionPolicy Bypass -File scripts\\setup.ps1 -Backend ollama',
    models: 'powershell -ExecutionPolicy Bypass -File scripts\\download-models.ps1',
    pip: 'python -m pip install requests beautifulsoup4 lxml openpyxl python-docx python-pptx',
    services: 'powershell -ExecutionPolicy Bypass -File boethos-services.ps1',
    launcher: '双击 boethos.lnk（或运行 boethos-ui.cmd）',
    ollamaPull: 'ollama pull ' + QWEN4_OLLAMA,
  };
  const online = (s) => ['loaded', 'sleep', 'loading'].includes(s);

  async function probeHealth(url) {
    try {
      const r = await request(url, { signal: AbortSignal.timeout(2500), redirect: 'error' });
      return r.ok;
    } catch { return false; }
  }

  async function serviceCheck({ id, label, url, severity, fix, langLabel }) {
    const health = healthUrl(url);
    if (!health) return { id, label, ok: false, severity, detail: L('无效的端点：', 'Invalid endpoint: ') + url, fix };
    if (!isLocalUrl(url)) return { id, label, ok: true, severity: 'info', detail: L('自定义端点（不探测 /health）：', 'Custom endpoint (no /health probe): ') + url };
    const ok = await probeHealth(health);
    return {
      id, label, ok, severity,
      detail: ok ? L('健康检查通过：', 'Health check OK: ') + health : L('无法连接：', 'Cannot reach: ') + health,
      fix: ok ? [] : fix,
    };
  }

  async function fileCheck({ id, label, file, severity, fix }) {
    const check = { id, label, ok: false, severity, detail: '', fix, path: file };
    if (!file || !fs.existsSync(file)) {
      check.detail = L('文件缺失：', 'Missing file: ') + file;
      return check;
    }
    let st;
    try { st = fs.statSync(file); } catch (e) {
      check.detail = L('无法读取：', 'Cannot read: ') + file + ' — ' + e.message;
      return check;
    }
    if (!st.isFile()) {
      check.detail = L('不是文件：', 'Not a regular file: ') + file;
      return check;
    }
    check.sizeBytes = st.size;
    check.detail = formatBytes(st.size);
    check.ok = st.size > 0;
    const exp = EXPECTED_MODELS[path.basename(file)];
    if (exp) {
      if (st.size !== exp.size) {
        check.ok = false;
        check.detail += L('（期望 ', ' (expected ') + formatBytes(exp.size) + L('）', ')');
      }
      if (verifyHashes && check.ok) {
        try {
          const h = await sha256File(file);
          if (h === exp.sha256) check.detail += ' · SHA-256 OK';
          else {
            check.ok = false;
            check.detail += L(' · SHA-256 不一致（', ' · SHA-256 mismatch (') + h.slice(0, 12) + '…)';
          }
        } catch (e) {
          check.ok = false;
          check.detail += L(' · SHA-256 读取失败：', ' · SHA-256 read failed: ') + e.message;
        }
      }
    }
    return check;
  }

  async function pythonCheck() {
    const cmd = 'import ' + PY_MODULES.join(', ');
    try {
      await run('python', ['-c', cmd], { timeout: 8000, windowsHide: true });
      return { id: 'python-deps', label: L('Python 工具依赖', 'Python tool dependencies'), ok: true, severity: 'warn', detail: L('requests / bs4 / lxml / openpyxl / docx / pptx 可用', 'requests / bs4 / lxml / openpyxl / docx / pptx available'), fix: [] };
    } catch (e) {
      const msg = String((e && (e.stderr || e.stdout || e.message)) || '');
      const missing = PY_MODULES.filter((m) => msg.includes("'" + m + "'") || msg.includes('"' + m + '"') || msg.includes('No module named ' + m));
      const detail = missing.length
        ? L('缺少模块：', 'Missing modules: ') + missing.join(', ')
        : (msg.toLowerCase().includes('not recognized') || msg.includes('ENOENT') ? L('未找到 python 命令', 'python command not found') : L('导入失败：', 'Import failed: ') + msg.replace(/\s+/g, ' ').slice(0, 160));
      return { id: 'python-deps', label: L('Python 工具依赖', 'Python tool dependencies'), ok: false, severity: 'warn', detail, fix: [fixes.pip] };
    }
  }

  async function gpuInfo() {
    try {
      const { stdout } = await run('nvidia-smi', ['--query-gpu=name,compute_cap,memory.total,memory.free', '--format=csv,noheader', '-i', '0'], { timeout: 5000, windowsHide: true });
      const line = String(stdout || '').split(/\r?\n/).find((x) => x.trim());
      if (!line) return null;
      const parts = line.split(',').map((s) => s.trim());
      return { name: parts[0] || '', compute: parts[1] || '', total: parts[2] || '', free: parts[3] || '', blackwell: /^12\./.test(parts[1] || '') };
    } catch { return null; }
  }

  const groups = [];

  /* ---- 运行时与模型 ---- */
  const runtimeChecks = [];
  {
    const nodeMajor = Number(String(process.versions.node || '').split('.')[0]);
    runtimeChecks.push({
      id: 'node', label: L('Node.js', 'Node.js'), ok: nodeMajor >= 22, severity: 'critical',
      detail: 'v' + process.versions.node + (nodeMajor >= 22 ? '' : L('（需要 22+）', ' (need 22+)')),
      fix: nodeMajor >= 22 ? [] : ['https://nodejs.org/'],
    });
    runtimeChecks.push(await fileCheck({ id: 'llama-exe', label: L('llama.cpp', 'llama.cpp'), file: p.llamaExe, severity: 'critical', fix: [fixes.setup, fixes.models] }));
    runtimeChecks.push(await fileCheck({ id: 'base-model', label: L('4B 主脑模型', '4B brain model'), file: p.baseModel, severity: 'critical', fix: [fixes.models, fixes.setup] }));
    runtimeChecks.push(await fileCheck({ id: 'hands-model', label: L('0.8B 手脚模型', '0.8B hands model'), file: p.handsModel, severity: 'critical', fix: [fixes.models, fixes.setup] }));
    runtimeChecks.push(await fileCheck({ id: 'tuned-model', label: L('v3 微调模型', 'v3 tuned model'), file: p.tunedModel, severity: 'critical', fix: [fixes.models, fixes.setup] }));
    runtimeChecks.push(await pythonCheck());
  }
  groups.push({ id: 'runtime', title: L('运行时与模型', 'Runtime and models'), checks: runtimeChecks });

  /* ---- 本机服务与 GPU ---- */
  const serviceChecks = [];
  const gpu = await gpuInfo();
  {
    serviceChecks.push(await serviceCheck({ id: 'base-service', label: L('4B 主脑服务', '4B brain service'), url: BASE_UPSTREAM, severity: 'critical', fix: [fixes.launcher, fixes.services] }));
    serviceChecks.push(await serviceCheck({ id: 'hands-service', label: L('0.8B 手脚服务', '0.8B hands service'), url: HANDS_URL, severity: 'warn', fix: [fixes.launcher, fixes.services] }));
    serviceChecks.push(await serviceCheck({ id: 'tuned-service', label: L('v3 服务', 'v3 service'), url: TUNED_UPSTREAM, severity: 'warn', fix: [fixes.launcher, fixes.services] }));
    const wantsBasalt = supportsBasalt && pref !== 'ollama' && (pref === 'basalt' || activeBackend === 'basalt' || (pref === 'auto' && gpu && gpu.blackwell));
    if (gpu) {
      serviceChecks.push({ id: 'gpu', label: 'GPU', ok: true, severity: 'info', detail: gpu.name + ' · compute ' + gpu.compute + ' · ' + gpu.total + L('，可用 ', ', free ') + gpu.free, fix: [] });
    } else {
      serviceChecks.push({ id: 'gpu', label: 'GPU', ok: !wantsBasalt, severity: wantsBasalt ? 'critical' : 'warn', detail: L('nvidia-smi 不可用', 'nvidia-smi unavailable'), fix: wantsBasalt ? [fixes.setupOllama] : [] });
    }
    if (wantsBasalt && gpu && !gpu.blackwell) {
      serviceChecks.push({ id: 'gpu-basalt', label: L('Basalt GPU 要求', 'Basalt GPU requirement'), ok: false, severity: 'critical', detail: L('Basalt 需要 Blackwell（compute 12.x），当前 ', 'Basalt needs Blackwell (compute 12.x), current ') + gpu.name + ' / ' + gpu.compute, fix: [fixes.setupOllama] });
    }
  }
  groups.push({ id: 'services', title: L('本机服务与 GPU', 'Local services and GPU'), checks: serviceChecks });

  /* ---- 重载后端 ---- */
  const backendChecks = [];
  {
    const stateText = ({ loaded: L('已加载', 'loaded'), sleep: L('休眠', 'sleeping'), loading: L('加载中', 'loading'), missing: L('模型缺失', 'model missing'), offline: L('未连接', 'offline'), disabled: L('已关闭', 'disabled') })[state] || state;
    const activeOk = online(state);
    const backendName = activeBackend === 'basalt' ? 'Basalt' : (activeBackend === 'ollama' ? 'Ollama' : activeBackend);
    const baseFix = activeBackend === 'basalt'
      ? [fixes.setupBasalt, fixes.launcher]
      : (activeBackend === 'ollama' ? [fixes.setupOllama, fixes.ollamaPull, fixes.launcher] : [fixes.setup]);
    let deepDetail = backendName + (deep && deep.model ? ' · ' + deep.model : '') + ' · ' + stateText;
    if (deep && deep.context) deepDetail += ' · ctx ' + deep.context;
    if (deep && deep.freeMiB != null) deepDetail += ' · GPU ' + L('可用 ', 'free ') + (deep.freeMiB / 1024).toFixed(1) + ' GiB';
    backendChecks.push({
      id: 'deep-backend', label: L('重载后端', 'Deep backend'),
      ok: state === 'disabled' ? true : activeOk,
      severity: state === 'disabled' ? 'info' : 'critical',
      detail: deepDetail,
      fix: state === 'disabled' || activeOk ? [] : baseFix,
    });

    const wantsBasalt = supportsBasalt && pref !== 'ollama' && (pref === 'basalt' || activeBackend === 'basalt' || (pref === 'auto' && gpu && gpu.blackwell));
    if (wantsBasalt) {
      backendChecks.push(await fileCheck({ id: 'basalt-exe', label: L('Basalt 可执行文件', 'Basalt executable'), file: p.basaltExe, severity: 'critical', fix: [fixes.setupBasalt] }));
      backendChecks.push(await fileCheck({ id: 'basalt-config', label: L('Basalt 配置', 'Basalt config'), file: p.basaltConfig, severity: 'critical', fix: [fixes.setupBasalt] }));
      backendChecks.push(await fileCheck({ id: 'basalt-model', label: L('Qwen4 STQ 模型', 'Qwen4 STQ model'), file: p.basaltModel, severity: 'critical', fix: [fixes.setupBasalt] }));
      backendChecks.push(await fileCheck({ id: 'basalt-venv', label: L('Basalt Python 环境', 'Basalt Python env'), file: path.join(p.basaltRoot, '.venv', 'Scripts', 'python.exe'), severity: 'critical', fix: [fixes.setupBasalt] }));
      const bin = path.join(p.basaltRoot, 'bin');
      backendChecks.push(await fileCheck({ id: 'basalt-cublas', label: L('CUDA cublas64_13', 'CUDA cublas64_13'), file: path.join(bin, 'cublas64_13.dll'), severity: 'critical', fix: [fixes.setupBasalt] }));
      backendChecks.push(await fileCheck({ id: 'basalt-cublaslt', label: L('CUDA cublasLt64_13', 'CUDA cublasLt64_13'), file: path.join(bin, 'cublasLt64_13.dll'), severity: 'critical', fix: [fixes.setupBasalt] }));
      if (pref === 'auto' && activeBackend !== 'basalt') {
        backendChecks.push({ id: 'basalt-active', label: L('Basalt 已接管重载', 'Basalt active for deep'), ok: false, severity: 'warn', detail: L('检测到 Basalt 环境，但当前重载走的是 ', 'Basalt environment found, but deep currently uses ') + backendName, fix: [fixes.services, fixes.launcher] });
      }
    }
  }
  groups.push({ id: 'backend', title: L('重载后端', 'Deep backend'), checks: backendChecks });

  const checks = groups.flatMap((g) => g.checks.map((c) => ({ ...c, group: g.id, groupTitle: g.title })));
  const criticalFailed = checks.filter((c) => c.severity === 'critical' && !c.ok).length;
  const warnings = checks.filter((c) => c.severity === 'warn' && !c.ok).length;
  return {
    ok: criticalFailed === 0,
    ready: criticalFailed === 0,
    checkedAt: new Date().toISOString(),
    verifyHashes: !!verifyHashes,
    lang: lang === 'en' ? 'en' : 'zh',
    version: packageVersion(root),
    backend: (deep && deep.backend) || (supportsBasalt ? (pref === 'ollama' ? 'ollama' : null) : 'ollama'),
    summary: {
      total: checks.length,
      passed: checks.filter((c) => c.ok).length,
      failed: checks.filter((c) => !c.ok).length,
      criticalFailed,
      warnings,
    },
    groups,
  };
}
