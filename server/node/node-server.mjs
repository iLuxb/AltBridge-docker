// server/node/node-server.mjs — Node 入口（Docker 运行的就是它打包后的单文件）
//
// 业务主体 app.mjs 的入口签名是 export default { fetch(request, env, ctx) }，
// 这里用 Node 内置 http 构造出等价的 Request/Response：
//   - 请求体流式透传
//   - 响应支持流式、重定向、自定义头
//   - ctx.waitUntil 用计数跟踪，进程退出前会等缓存写完
//
// 环境变量只保留启动必需的，其余配置项一律在管理页（/admin）里改：
//   PORT            监听端口，默认 8080
//   ADMIN_KEY       管理页密钥；不设置则自动生成、打印并存入 DATA_DIR/admin.key
//   GH_TOKEN        GitHub token，避免每小时 60 次的匿名限额（强烈建议配）
//   DATA_DIR        数据目录，默认 ./data（配置 + 缓存都在这里）
//   CACHE_DIR       缓存目录，默认 <DATA_DIR>/cache
//
// 源名称、仓库列表、外部源、镜像、刷新间隔、预发布开关 → 全部在管理页设置

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createFileKV } from './kv.mjs';
import { fetchMirrorList, getMirrorHealth, probeMirror, pickProbeBatch, bestMirror, decideAutoSwitch, MIRROR_HEALTH_KEY, PROBE_BATCH, LIST_TTL_MS } from '../src/mirrors.mjs';
import { normalizePrefix } from '../src/proxy.mjs';
import { getProxy, setProxy, getAutoProxy } from '../src/watch.mjs';
import app from '../app.mjs';

const PORT = Number(process.env.PORT) || 8080;
const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
const CACHE_DIR = path.resolve(process.env.CACHE_DIR || path.join(DATA_DIR, 'cache'));

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- 管理密钥：没配就生成一个，存盘保证重启后不变 ----------
function resolveAdminKey() {
  if (process.env.ADMIN_KEY) return process.env.ADMIN_KEY.trim();
  const f = path.join(DATA_DIR, 'admin.key');
  try {
    const k = fs.readFileSync(f, 'utf8').trim();
    if (k) return k;
  } catch {}
  const k = crypto.randomBytes(12).toString('hex');
  fs.writeFileSync(f, k + '\n', { mode: 0o600 });
  return k;
}

const ADMIN_KEY = resolveAdminKey();
const CACHE = createFileKV(CACHE_DIR);

// 只保留「启动时必须知道」的两项，其余配置全在管理页里改（存在 /data 下）
// GH_TOKEN 作为初始值：管理页没设时用它，设了就优先用管理页的
const env = {
  ADMIN_KEY,
  GH_TOKEN: process.env.GH_TOKEN || '',
  CACHE,
  // 本地磁盘路径：IPA 备份写在 DATA_DIR/ipa-backups/（见 src/backup.mjs）
  DATA_DIR,
};

// ---------- 后台任务（对应 ctx.waitUntil） ----------
const pending = new Set();
let shuttingDown = false;

const ctx = {
  waitUntil(p) {
    const t = Promise.resolve(p).catch((e) => console.error('[waitUntil]', e?.message || e));
    pending.add(t);
    t.finally(() => pending.delete(t));
  },
  passThroughOnException() {},
};

// ---------- Node req → Web Request ----------
function toWebRequest(req, host) {
  const url = `http://${host}${req.url}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else if (v !== undefined) headers.set(k, v);
  }
  const hasBody = !['GET', 'HEAD'].includes(req.method);
  let body;
  if (hasBody) {
    // 流式透传：不把上传内容整个读进内存
    body = new ReadableStream({
      start(controller) {
        req.on('data', (c) => controller.enqueue(new Uint8Array(c)));
        req.on('end', () => controller.close());
        req.on('error', (e) => controller.error(e));
      },
    });
  }
  return new Request(url, { method: req.method, headers, body, duplex: 'half' });
}

// ---------- Web Response → Node res ----------
async function sendWebResponse(webRes, res) {
  const headers = {};
  webRes.headers.forEach((v, k) => {
    headers[k] = v;
  });
  res.writeHead(webRes.status, headers);

  if (!webRes.body) {
    res.end();
    return;
  }
  const reader = webRes.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // 背压：写不进去就等 drain
      if (!res.write(Buffer.from(value))) {
        await new Promise((r) => res.once('drain', r));
      }
    }
  } catch (e) {
    console.error('[stream]', e?.message || e);
  } finally {
    res.end();
  }
}

// ---------- 启动时记录代理与来源，便于排错 ----------
const server = http.createServer(async (req, res) => {
  const host = req.headers.host || `127.0.0.1:${PORT}`;
  try {
    const request = toWebRequest(req, host);
    const webRes = await app.fetch(request, env, ctx);
    await sendWebResponse(webRes, res);
  } catch (e) {
    console.error('[error]', e?.stack || e);
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: String(e?.message || e) }, null, 2));
    } else {
      res.end();
    }
  }
});

// 长连接（读 IPA、拉外部源）可能很慢，别被默认超时掐断
server.requestTimeout = 0;
server.headersTimeout = 60_000;

server.listen(PORT, '0.0.0.0', () => {
  startPrefetch();
  startSweep();
  startMirrors();

  console.log(`Alxa 已启动`);
  console.log(`  地址     http://0.0.0.0:${PORT}/`);
  console.log(`  管理页   http://<你的IP>:${PORT}/admin   （密钥见下）`);
  console.log(`  管理密钥 ${ADMIN_KEY}`);
  console.log(`  预热     缓存过期后自动重建（每 ${PREFETCH_CHECK_MS / 1000} 秒检查一次）`);
  console.log(`  数据     ${DATA_DIR}`);
  console.log(`  缓存     ${CACHE_DIR}`);
  if (!process.env.ADMIN_KEY) {
    console.log(`  提示     未设置 ADMIN_KEY，已自动生成并保存，重启后不变`);
  }
  if (!process.env.GH_TOKEN) {
    console.log(`  提示     未设 GH_TOKEN，受 GitHub 每小时 60 次限额 —— 可稍后在管理页填写`);
  }
});

// ---------- 后台定时预热主源 ----------
//
// 主源缓存 TTL 到期后，如果没人访问，缓存就一直是旧的；
// 第一个来访的客户端要么等重建（慢），要么拿到 STALE 的旧数据。
// 这里在后台按 TTL 的节奏主动刷一遍，让缓存始终是热的。
//
// 只预热**主源**（客户端实际会请求的那个），不预热单仓库预览。
// 常驻进程定时预热缓存。
// 检查间隔：每 30 秒看一下缓存是不是该刷了（真正的刷新节奏由管理页的 TTL 决定）
const PREFETCH_CHECK_MS = 30 * 1000;
// 提前量：缓存还剩不到这么多秒就刷，避免刚好卡在过期那一瞬间
const PREFETCH_LEAD_SECONDS = 30;

let prefetchTimer = null;
let prefetching = false;

// 从 KV 里读主源的过期时间，判断要不要预热
async function mainCacheNeedsRefresh() {
  // 和 app.mjs 里的读取侧保持一致：key = src:main:<预发布标志>
  let pre = '';
  try {
    const v = await CACHE.get('config:prerelease');
    if (v !== null) pre = v === '1' ? '1' : '';
  } catch {}
  const key = `src:main:${pre}`;
  if (typeof CACHE.isExpired !== 'function') return { need: true, key };
  try {
    const expired = CACHE.isExpired(key);
    // 文件不存在也当成需要（首次启动）
    const raw = await CACHE.get(key, null, { allowExpired: true });
    return { need: expired || !raw, key, expired, has: !!raw };
  } catch {
    return { need: true, key };
  }
}

async function prefetchMain() {
  if (prefetching) return;
  prefetching = true;
  const t0 = Date.now();
  try {
    const check = await mainCacheNeedsRefresh();
    if (!check.need) return; // 缓存还新鲜，什么都不做
    // 用 /refresh：它会绕过缓存直接重建并写回（走 / 的话只会拿到 STALE）
    const req = new Request(`http://127.0.0.1:${PORT}/refresh`, { headers: { 'user-agent': 'alxa-prefetch' } });
    const res = await app.fetch(req, env, ctx);
    const cacheState = res.headers.get('x-source-cache') || '';
    const bodyText = await res.text(); // 消费掉 body，避免泄漏
    console.log(`[预热] ${new Date().toISOString().slice(11, 19)} ${res.status} ${cacheState} ${Date.now() - t0}ms`);
    if (res.status >= 400) console.error('[预热] 错误内容:', bodyText.slice(0, 500));
  } catch (e) {
    console.error('[预热] 失败:', e?.message || e);
  } finally {
    prefetching = false;
  }
}

function startPrefetch() {
  if (prefetchTimer) return;
  // 启动后等一会儿再跑第一次，避免和刚启动的其他任务抢资源
  setTimeout(() => {
    prefetchMain();
    prefetchTimer = setInterval(prefetchMain, PREFETCH_CHECK_MS);
  }, 10 * 1000);
}

// 过期缓存清理：启动时跑一次，之后每小时一次。
// 只删「过期超过 1 天」的文件，不影响 stale-while-revalidate 读旧值。
const SWEEP_INTERVAL = 60 * 60 * 1000;
function startSweep() {
  const run = () => {
    try {
      const n = CACHE.sweep ? CACHE.sweep() : 0;
      if (n) console.log(`[清理] 删除了 ${n} 个过期缓存文件`);
    } catch (e) {
      console.error('[清理] 失败:', e?.message || e);
    }
  };
  setTimeout(run, 30 * 1000); // 启动后 30 秒先清一次
  setInterval(run, SWEEP_INTERVAL);
}

// ---------- 镜像列表抓取 / 轮换测速 / 自动选最快镜像 ----------
//
// 三件事都是「低频」的：
//   1. 抓列表：每 12 小时最多一次（2 个请求：mirror-speeds.json + mirror-lifecycle.json）
//   2. 轮换测速：每 10 分钟测 3 个「最久没测」的镜像（每 3 分钟 1 个 Range 请求）
//   3. 自动模式：每轮测完，如果开着 autoProxy，选出 ms 最低的镜像，必要时切换 config:proxy
//
// 定时任务：预热 + 自动选镜像。
const MIRROR_TICK_MS = 10 * 60 * 1000;   // 每 10 分钟一次 tick
const MIRROR_START_DELAY_MS = 45 * 1000; // 启动后等一会儿再开始（别和预热抢）
let mirrorTicking = false;

// 挑一个「测速目标」：主源缓存里某个 app 的版本下载地址（需要 url + size）。
// 读 src:main:* 的缓存（可能过期），取第一个有 downloadURL/size 的。
async function pickProbeTarget() {
  const keys = ['src:main:', 'src:main:1', 'src:main::plain', 'src:main:1:plain'];
  for (const k of keys) {
    try {
      const raw = await CACHE.get(k, null, { allowExpired: true });
      if (!raw) continue;
      const j = JSON.parse(raw);
      for (const a of (j && j.apps) || []) {
        const v = a && Array.isArray(a.versions) ? a.versions[0] : null;
        if (v && v.downloadURL && v.size > 131072) return { url: v.downloadURL, size: v.size };
      }
    } catch {}
  }
  return null;
}

async function mirrorTick() {
  if (mirrorTicking) return;
  mirrorTicking = true;
  try {
    // 1) 列表（带节流：12h 内不会重新抓）
    let list = null;
    try {
      list = await fetchMirrorList(env);
      if (list && list.error) console.warn('[镜像] 抓取列表失败（沿用旧列表）:', list.error);
    } catch (e) {
      console.warn('[镜像] 抓取列表异常:', e?.message || e);
    }
    if (!list || !list.mirrors || !list.mirrors.length) return;

    // 2) 轮换测速：最久没测的 N 个
    const health = await getMirrorHealth(env);
    const batch = pickProbeBatch(list.mirrors, health, PROBE_BATCH);
    const target = await pickProbeTarget();
    if (target && batch.length) {
      let changed = false;
      for (const m of batch) {
        const r = await probeMirror(m.base, target);
        health[m.key] = { ok: r.ok, ms: r.ms, checkedAt: Date.now(), ...(r.error ? { error: r.error } : {}) };
        changed = true;
        console.log(`[镜像] 测速 ${m.key}: ${r.ok ? r.ms + 'ms' : '失败 ' + r.error}`);
      }
      if (changed) {
        try { await CACHE.put(MIRROR_HEALTH_KEY, JSON.stringify(health)); } catch {}
      }
    }

    // 3) 自动模式
    if (await getAutoProxy(env)) {
      const cur = normalizePrefix(await getProxy(env));
      const best = bestMirror(list.mirrors, health);
      const next = decideAutoSwitch({ currentPrefix: cur, best, healthByKey: health, normalizePrefix });
      if (next && next !== cur) {
        // 镜像只用于服务端自己拉 GitHub（读 IPA / 合成图标 / 备份），
        // 源输出的地址不变 → 只存配置，不用清缓存、不用重建源
        console.log(`[镜像] 自动切换: ${cur || '（直连）'} → ${next}`);
        await setProxy(env, next);
      }
    }
  } catch (e) {
    console.error('[镜像] tick 异常:', e?.stack || e?.message || e);
  } finally {
    mirrorTicking = false;
  }
}


let mirrorTimer = null;
function startMirrors() {
  if (mirrorTimer) return;
  setTimeout(() => {
    mirrorTick();
    mirrorTimer = setInterval(mirrorTick, MIRROR_TICK_MS);
  }, MIRROR_START_DELAY_MS);
}

// ---------- 优雅退出：等后台缓存写完 ----------
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    console.log(`\n收到 ${sig}，等待 ${pending.size} 个后台任务...`);
    server.close();
    await Promise.allSettled([...pending]);
    process.exit(0);
  });
}
