// 环境诊断测试：路径/健康检查辅助函数，以及 collectDoctor 的成功/失败结构（全部注入，不访问真实模型）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectDoctor, formatBytes, healthUrl, isLocalUrl } from '../doctor.mjs';

function write(file, content = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test('doctor 辅助函数：healthUrl / isLocalUrl / formatBytes', () => {
  assert.equal(healthUrl('http://127.0.0.1:11711/v1/chat/completions'), 'http://127.0.0.1:11711/health');
  assert.equal(healthUrl('not a url'), null);
  assert.equal(isLocalUrl('http://127.0.0.1:11711/v1/chat/completions'), true);
  assert.equal(isLocalUrl('https://api.example.com/v1/chat/completions'), false);
  assert.equal(formatBytes(1024 ** 3), '1.00 GiB');
  assert.equal(formatBytes(532517120), '507.8 MiB');
});

test('collectDoctor：Basalt 正休眠且文件齐全 -> ready；离线 -> 阻塞', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'boethos-doctor-'));
  try {
    write(path.join(root, 'docs', 'BASALT.md'), '# Basalt');
    write(path.join(root, 'boethos-services.ps1'), 'BOETHOS_BASALT_EXE');
    write(path.join(root, 'package.json'), JSON.stringify({ version: '0.1.1' }));
    const env = {
      BOETHOS_LLAMA_EXE: path.join(root, 'bin', 'llama-server.exe'),
      BOETHOS_LLAMA_MODEL: path.join(root, 'models', 'base.gguf'),
      BOETHOS_HANDS_MODEL: path.join(root, 'models', 'hands.gguf'),
      BOETHOS_TUNED_MODEL: path.join(root, 'models', 'v3.gguf'),
      BOETHOS_QWEN4_BACKEND: 'basalt',
      BOETHOS_BASALT_EXE: path.join(root, 'basalt', 'bin', 'basalt.exe'),
      BOETHOS_BASALT_CONFIG: path.join(root, 'basalt', 'qwen4-stq8.json'),
      BOETHOS_BASALT_URL: 'http://127.0.0.1:8091',
    };
    for (const key of ['BOETHOS_LLAMA_EXE', 'BOETHOS_LLAMA_MODEL', 'BOETHOS_HANDS_MODEL', 'BOETHOS_TUNED_MODEL']) write(env[key]);
    write(env.BOETHOS_BASALT_EXE);
    write(env.BOETHOS_BASALT_CONFIG, JSON.stringify({ models: [{ model: 'models/custom.basalt' }] }));
    write(path.join(root, 'basalt', 'models', 'custom.basalt'));
    write(path.join(root, 'basalt', '.venv', 'Scripts', 'python.exe'));
    write(path.join(root, 'basalt', 'bin', 'cublas64_13.dll'));
    write(path.join(root, 'basalt', 'bin', 'cublasLt64_13.dll'));

    const request = async (url) => {
      if (String(url).endsWith('/health')) return new Response('{"status":"ok"}', { status: 200 });
      throw new Error('unexpected fetch ' + url);
    };
    const run = async (file) => {
      if (file === 'nvidia-smi') return { stdout: 'NVIDIA GeForce RTX 5090, 12.0, 32607 MiB, 30500 MiB\n' };
      if (file === 'python') return { stdout: '' };
      throw new Error('unexpected exec ' + file);
    };

    const good = await collectDoctor({ deep: { backend: 'basalt', state: 'sleep', model: 'qwen4' }, env, root, request, run, lang: 'en' });
    assert.equal(good.ready, true);
    assert.equal(good.backend, 'basalt');
    assert.equal(good.version, '0.1.1');
    assert.equal(good.groups.length, 3);
    const ids = good.groups.flatMap((g) => g.checks.map((c) => c.id));
    for (const id of ['base-model', 'basalt-model', 'deep-backend']) assert.ok(ids.includes(id), id);
    assert.equal(good.summary.criticalFailed, 0);

    const offline = await collectDoctor({ deep: { backend: 'basalt', state: 'offline', model: 'qwen4' }, env, root, request, run, lang: 'en' });
    assert.equal(offline.ready, false);
    const deepCheck = offline.groups.find((g) => g.id === 'backend').checks.find((c) => c.id === 'deep-backend');
    assert.equal(deepCheck.ok, false);
    assert.ok(deepCheck.fix.length > 0);
    assert.ok(offline.summary.criticalFailed >= 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
