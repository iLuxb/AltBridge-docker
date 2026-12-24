// gen-admin.mjs — 把 admin.html 包成 src/admin.mjs
//
// 顺便算一个内容哈希写进 ADMIN_VERSION：
// 页面每次改动哈希都会变，/config 返回它，前端对比就能发现「服务端更新了」。
//
// 用法：node gen-admin.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
const ver = crypto.createHash('sha256').update(html).digest('hex').slice(0, 10);

const out = `// src/admin.mjs — 管理页 HTML（由 admin.html 生成，别手改）
// 生成方式：node gen-admin.mjs
export const ADMIN_VERSION = "${ver}";
export const ADMIN_HTML = ${JSON.stringify(html)};
`;
fs.writeFileSync(path.join(root, 'src', 'admin.mjs'), out);
console.log(`src/admin.mjs 已生成：html ${html.length} 字节，版本 ${ver}`);
