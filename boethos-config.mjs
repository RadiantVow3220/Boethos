// boethos-config.mjs - 集中配置（环境变量可覆盖），减少硬编码。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE = process.env.BOETHOS_WORKSPACE || 'D:\\AI';
export const BASE_UPSTREAM = process.env.BOETHOS_UPSTREAM || 'http://127.0.0.1:11711/v1/chat/completions';
export const TUNED_UPSTREAM = process.env.BOETHOS_TUNED_UPSTREAM || 'http://127.0.0.1:11714/v1/chat/completions';
export const HANDS_URL = process.env.BOETHOS_HANDS_URL || 'http://127.0.0.1:11710/v1/chat/completions';
export const VL_URL = process.env.BOETHOS_VL_URL || 'http://127.0.0.1:11716/v1/chat/completions';
export const ROUTING = process.env.BOETHOS_ROUTING !== '0';
// 重载后端：auto（有 Basalt 就用它，否则 Ollama）/ basalt / ollama。
export const QWEN4_BACKEND = process.env.BOETHOS_QWEN4_BACKEND || 'auto';
export const BASALT_URL = (process.env.BOETHOS_BASALT_URL || 'http://127.0.0.1:8091').replace(/\/+$/, '');
export const BASALT_MODEL = process.env.BOETHOS_BASALT_MODEL || 'qwen4';
