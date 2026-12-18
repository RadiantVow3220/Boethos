// 聊天附件只在请求期间解码；文件名用于展示，不作为本地路径。
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extname } from 'node:path';

const MAX_FILE = 4 * 1024 * 1024;
const MAX_TEXT = 6000;
const OFFICE_READER = fileURLToPath(new URL('./tools/boethos_attachments.py', import.meta.url));
const OFFICE = new Set(['docx', 'xlsx', 'pptx']);
const IMAGE = new Map([['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp']]);
const TEXT = new Set(('txt text md markdown rst log csv tsv json jsonl ndjson yaml yml xml toml ini cfg conf sql ' +
  'js mjs cjs jsx ts mts cts tsx html htm css scss less vue svelte py pyw java kt kts scala go rs c h cpp cc cxx hpp cs ' +
  'swift lua rb php sh bash zsh ps1 psm1 bat cmd r dart tex diff patch').split(' '));

function imageType(bytes) {
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
      bytes.toString('latin1', 12, 16) === 'IHDR' && bytes.toString('latin1', bytes.length - 8, bytes.length - 4) === 'IEND') return 'image/png';
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff &&
      bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9) return 'image/jpeg';
  if (bytes.length >= 20 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.readUInt32LE(4) + 8 === bytes.length &&
      bytes.toString('latin1', 8, 12) === 'WEBP' && ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('latin1', 12, 16))) return 'image/webp';
  return '';
}

function decode(file) {
  const { name, data } = file || {};
  if (typeof name !== 'string' || !name.trim() || name.length > 255 || !name.isWellFormed() || /[\\/:\x00-\x1f\x7f]/.test(name)) {
    throw new Error('附件文件名无效，请只提供文件名而非路径');
  }
  const ext = extname(name).slice(1).toLowerCase();
  if (!TEXT.has(ext) && !OFFICE.has(ext) && !IMAGE.has(ext)) throw new Error(`附件 ${name}：不支持此文件类型`);
  if (typeof data !== 'string' || !data.length) throw new Error(`附件 ${name}：缺少文件内容`);
  if (data.length > 4 * Math.ceil(MAX_FILE / 3)) throw new Error(`附件 ${name}：单个文件不能超过 4 MiB`);
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > MAX_FILE) throw new Error(`附件 ${name}：单个文件不能超过 4 MiB`);
  // Buffer.from 容忍空白、错误填充和非法字符；重新编码核对规范 Base64。
  if (!bytes.length || bytes.toString('base64') !== data) throw new Error(`附件 ${name}：Base64 编码无效`);
  const mime = IMAGE.get(ext);
  if (mime && imageType(bytes) !== mime) throw new Error(`附件 ${name}：图片格式与扩展名不符或文件不完整`);
  return { name, ext, mime, data, bytes };
}

function readOffice({ name, ext, bytes }, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile('python', ['-I', '-B', '-S', OFFICE_READER, ext], {
      timeout: 10000, maxBuffer: 128 * 1024, windowsHide: true, encoding: 'utf8', signal,
    }, (err, stdout) => {
      if (signal?.aborted) return reject(signal.reason);
      if (!err) return resolve(stdout);
      const reason = err.code === 'ENOENT' ? '需要安装 Python 3' : err.killed ? 'Office 读取超时' :
        'Office 读取失败，请检查 Python 3、文档格式、是否加密或解压后过大';
      reject(new Error(`附件 ${name}：${reason}`));
    });
    // 进程提前退出时 stdin 可能收到 EPIPE；由上面的退出回调统一处理。
    child.stdin?.on('error', () => {});
    child.stdin?.end(bytes);
  });
}

async function extract(file, signal, vision) {
  const { name, ext, mime, data, bytes } = file;
  if (mime) {
    try {
      if (typeof vision === 'function') {
        const text = await vision({ name, mime, data, signal });
        if (typeof text === 'string' && text.trim()) return text;
      }
    } catch { signal?.throwIfAborted(); }
    throw new Error(`附件 ${name}：图片识别失败，请检查本地视觉模型是否可用`);
  }
  if (OFFICE.has(ext)) return readOffice(file, signal);
  try {
    if (!bytes.includes(0)) return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { /* 统一报告编码问题，不回显原文。 */ }
  throw new Error(`附件 ${name}：请使用 UTF-8 文本，不支持二进制内容`);
}

export async function readAttachments(files, { signal, vision } = {}) {
  signal?.throwIfAborted();
  if (!Array.isArray(files) || files.length < 1 || files.length > 8) throw new Error('请选择 1 至 8 个附件');
  let total = 0;
  const decoded = Array.from(files, file => {
    const item = decode(file);
    total += item.bytes.length;
    if (total > 8 * 1024 * 1024) throw new Error('附件总大小不能超过 8 MiB');
    return item;
  });
  const parts = [];
  let sheets;
  for (const file of decoded) {
    signal?.throwIfAborted();
    let body = await extract(file, signal, vision);
    signal?.throwIfAborted();
    if (file.ext === 'xlsx') {
      const workbook = JSON.parse(body);
      body = workbook.body;
      if (decoded.length === 1) sheets = workbook.sheets;
    }
    if (!body.trim()) throw new Error(`附件 ${file.name}：没有可读取的文字`);
    parts.push({ name: file.name, header: `【附件：${file.name}】\n`, body });
  }

  // 短文件用不完的额度分给长文件；最终仍按上传顺序输出。
  let remaining = MAX_TEXT - parts.map(p => p.header).join('\n\n').length;
  const marker = '\n（附件内容已截断）';
  const bySize = [...parts].sort((a, b) => a.body.length - b.body.length);
  for (const [i, part] of bySize.entries()) {
    const budget = Math.floor(remaining / (parts.length - i));
    part.truncated = part.body.length > budget;
    if (part.truncated) part.body = part.body.slice(0, budget - marker.length).replace(/[\uD800-\uDBFF]$/, '');
    remaining -= part.body.length + (part.truncated ? marker.length : 0);
  }
  return {
    text: parts.map(p => p.header + p.body + (p.truncated ? marker : '')).join('\n\n'),
    items: parts.map(({ name, body, truncated }) => ({ name, chars: body.length, truncated })),
    ...(sheets && !parts[0].truncated ? { sheets } : {}),
  };
}
