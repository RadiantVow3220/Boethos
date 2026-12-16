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
