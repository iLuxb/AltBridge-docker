// src/mirrors.mjs — GitHub 镜像站列表（来自 git.hiwiki.org 的「选择镜像源」页面）
//
// 数据源（都是该站点公开的数据文件，低频抓取）：
//   https://git.hiwiki.org/data/mirror-speeds.json     镜像列表 + 它那边的测速结果
//   https://git.hiwiki.org/data/mirror-lifecycle.json  上下架状态（offlineSince / retired）
//
// 注意：直接 curl（默认 UA）会拿到镜像站反爬给的加密响应体 —— 必须带
// 像浏览器的 UA + Referer 才能拿到明文 JSON（实测）。
//
// 这个模块做三件事：
//   1. fetchMirrorList()  抓列表（每 12 小时最多一次，结果存 KV mirrors:list）
//   2. probeOneMirror()   自己测一个镜像（Range 取目标 IPA 尾部 128KB），结果存 KV mirrors:health
//   3. evaluateAutoProxy() 自动模式：在测过的镜像里挑最快的，必要时切换 config:proxy
//
// 轮换测速（避免网络压力）：定时任务每次只测 3 个「最久没测」的镜像。

export const MIRROR_LIST_KEY = 'mirrors:list';
export const MIRROR_HEALTH_KEY = 'mirrors:health';

// 列表抓取间隔：12 小时（每天 2 次请求 ×2 个文件，很轻）
export const LIST_TTL_MS = 12 * 60 * 60 * 1000;
// 列表过期后多久才允许再抓一次（防止抓取失败时每次定时检查都重试）
const LIST_RETRY_MS = 30 * 60 * 1000;
// 一次轮换测多少镜像
export const PROBE_BATCH = 3;
// 单个镜像测速超时
const PROBE_TIMEOUT = 9000;
// 自动切换的防抖：新最优要比当前快 50% 以上才切（避免来回抖）
const SWITCH_RATIO = 0.5;

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const REFERER = 'https://git.hiwiki.org/zh-CN/mirrors';
const SPEEDS_URL = 'https://git.hiwiki.org/data/mirror-speeds.json';
const LIFECYCLE_URL = 'https://git.hiwiki.org/data/mirror-lifecycle.json';

async function getJson(url, timeout = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(url, {
      headers: { 'user-agent': UA, accept: 'application/json', referer: REFERER },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

/** 读 KV 里的镜像列表（可能为空） */
export async function getMirrorList(env) {
  if (!env || !env.CACHE) return { fetchedAt: 0, lastTryAt: 0, mirrors: [] };
  try {
    const raw = await env.CACHE.get(MIRROR_LIST_KEY, null, { allowExpired: true });
    if (raw) {
      const j = JSON.parse(raw);
      if (j && Array.isArray(j.mirrors)) return j;
    }
  } catch {}
  return { fetchedAt: 0, lastTryAt: 0, mirrors: [] };
}

/** 抓镜像列表（带节流）。返回 {fetchedAt, mirrors, fromCache} */
export async function fetchMirrorList(env, { force = false } = {}) {
  const cached = await getMirrorList(env);
  const now = Date.now();
  if (!force) {
    if (cached.fetchedAt && now - cached.fetchedAt < LIST_TTL_MS) return { ...cached, fromCache: true };
    if (cached.lastTryAt && now - cached.lastTryAt < LIST_RETRY_MS) return { ...cached, fromCache: true };
  }
  try {
    const [speeds, lifecycle] = await Promise.all([
      getJson(SPEEDS_URL),
      getJson(LIFECYCLE_URL).catch(() => null),
    ]);
    const offlineSince = (lifecycle && lifecycle.offlineSince) || {};
    const retired = new Set((lifecycle && lifecycle.retired) || []);
    const mirrors = (speeds.mirrors || []).map((m) => ({
      key: m.key,
      base: m.base || `https://${m.key}/`,
      network: m.network || '',
      status: m.status || '',            // 'ok' | 'timeout' | ...
      latency: m.latency ?? null,       // 它那边测的 ms
      speed: m.speed ?? null,           // 它那边测的 Mbps
      offlineSince: offlineSince[m.key] || '',
      retired: retired.has(m.key),
    }));
    const next = { fetchedAt: now, lastTryAt: now, upstreamUpdatedAt: speeds.updatedAt || '', mirrors };
    if (env.CACHE) {
      try { await env.CACHE.put(MIRROR_LIST_KEY, JSON.stringify(next)); } catch {}
    }
    return { ...next, fromCache: false };
  } catch (e) {
    // 抓取失败：记一下 lastTryAt（避免 30 秒后再试），保留旧的列表
    const next = { ...cached, lastTryAt: now };
    if (env.CACHE) {
      try { await env.CACHE.put(MIRROR_LIST_KEY, JSON.stringify(next)); } catch {}
    }
    return { ...next, fromCache: true, error: String((e && e.message) || e) };
  }
}

/** 读健康记录 { [key]: {ok, ms, checkedAt} } */
export async function getMirrorHealth(env) {
  if (!env || !env.CACHE) return {};
  try {
    const raw = await env.CACHE.get(MIRROR_HEALTH_KEY, null, { allowExpired: true });
    if (raw) {
      const j = JSON.parse(raw);
      if (j && typeof j === 'object') return j;
    }
  } catch {}
  return {};
}

// 返回的字节里有没有 zip 的 EOCD 签名（PK\x05\x06）—— 有才是真 IPA 的尾部
function hasEocd(buf) {
  try {
    const u8 = new Uint8Array(buf);
    const sig = [0x50, 0x4b, 0x05, 0x06];
    for (let i = u8.length - 4; i >= 0; i--) {
      if (u8[i] === sig[0] && u8[i + 1] === sig[1] && u8[i + 2] === sig[2] && u8[i + 3] === sig[3]) return true;
    }
    return false;
  } catch { return false; }
}

/**
 * 测一个镜像：对它套上「取 IPA 尾部 128KB」的 Range 请求，计时。
 * target = { url, size }（某个 app 的 downloadURL + 大小）
 * 返回 { ok, ms, error? }
 */
export async function probeMirror(base, target) {
  const prefix = String(base || '').endsWith('/') ? String(base) : String(base) + '/';
  const start = Math.max(0, (target.size || 0) - 131072);
  const range = `bytes=${start}-${(target.size || 0) - 1}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT);
  const t0 = Date.now();
  try {
    const r = await fetch(prefix + target.url, {
      headers: { 'user-agent': 'gh-source-mirror-probe', range },
      signal: ctrl.signal,
    });
    // 读完 body 再计时（这才是真实下载耗时）
    const buf = await r.arrayBuffer();
    const ms = Date.now() - t0;
    if (!(r.ok || r.status === 206)) return { ok: false, ms, error: 'HTTP ' + r.status };
    if (!buf || buf.byteLength < 1024) return { ok: false, ms, error: 'body too small' };
    // 必须确认拿到的是 IPA（zip）的尾部，而不是镜像站返回的 HTML 页面：
    //   - content-type 是 text/html → 直接判失败（实测 gh.meali.top 就是这样：返回 2KB 首页）
    //   - 我们在请求 IPA 尾部 128KB，zip 的 EOCD（PK\x05\x06）一定在尾部，检查它的签名
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) return { ok: false, ms, error: 'HTML page (not a file)' };
    if (!hasEocd(buf)) return { ok: false, ms, error: 'no zip EOCD (not an IPA)' };
    return { ok: true, ms };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 从镜像列表里挑下一批「最久没测」的（轮换检测）。
 * 跳过 retired 的镜像。
 */
export function pickProbeBatch(mirrors, health, n = PROBE_BATCH) {
  const list = (mirrors || []).filter((m) => m && m.key && !m.retired);
  const withTime = list.map((m) => ({ m, t: (health[m.key] && health[m.key].checkedAt) || 0 }));
  withTime.sort((a, b) => a.t - b.t);
  return withTime.slice(0, n).map((x) => x.m);
}

/**
 * 自动模式挑最优镜像：在「测过且 ok」的镜像里按 ms 取最小。
 * 返回 { key, base, ms } 或 null。
 * 只看最近 24 小时的测速结果（太旧的不可信）。
 */
export function bestMirror(mirrors, health, { maxAgeMs = 24 * 60 * 60 * 1000 } = {}) {
  const now = Date.now();
  const baseOf = new Map((mirrors || []).map((m) => [m.key, m.base || `https://${m.key}/`]));
  let best = null;
  for (const [key, h] of Object.entries(health || {})) {
    if (!h || !h.ok || !h.ms) continue;
    if (now - (h.checkedAt || 0) > maxAgeMs) continue;
    if (!baseOf.has(key)) continue;
    if (!best || h.ms < best.ms) best = { key, base: baseOf.get(key), ms: h.ms };
  }
  return best;
}

/**
 * 自动模式：若当前 proxy 不是最优（或不可用/比最优慢很多），返回需要切到的 prefix；否则 null。
 * 当前 proxy 的 key 由 normalize 后的 prefix 推导（https://<key>/）。
 */
export function decideAutoSwitch({ currentPrefix, best, healthByKey, normalizePrefix }) {
  if (!best) return null;
  const cur = normalizePrefix(currentPrefix || '');
  const curKey = cur ? cur.replace(/^https?:\/\//i, '').replace(/\/+$/, '') : '';
  const bestPrefix = normalizePrefix(best.base);
  if (cur === bestPrefix) return null;
  if (!cur) return bestPrefix;                  // 没设镜像 → 直接用最优
  const curHealth = healthByKey[curKey];
  if (!curHealth) return bestPrefix;              // 当前不在列表里 / 还没测过 → 自动模式直接用最优
  if (curHealth.ok === false) return bestPrefix;  // 当前不可用 → 换
  if (curHealth.ms && best.ms < curHealth.ms * SWITCH_RATIO) return bestPrefix; // 明显更快才换
  return null;
}
