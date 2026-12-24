// src/proxy.mjs — GitHub 镜像加速
//
// 用一个统一的前缀把 GitHub 地址包一层，例如：
//   https://gh-proxy.com/https://github.com/owner/repo/releases/download/v1/app.ipa
//
// 加速范围：github.com 的下载地址 + raw.githubusercontent.com。
//   - api.github.com **不走镜像**：它要带 Authorization 头，把 token 交给
//     第三方镜像有泄露风险。
//   - avatars.githubusercontent.com 不走镜像，它本身就是 CDN。
//
// 失败回退：镜像请求超时或返回非 2xx 自动回退直连，保证镜像挂掉时源不会跟着坏。

// 走镜像的域名
const PROXIED_HOSTS = new Set(['github.com', 'www.github.com', 'raw.githubusercontent.com']);

/** 归一化用户填的前缀：允许只填域名，自动补 https:// 和结尾斜杠 */
export function normalizePrefix(prefix) {
  let p = String(prefix || '').trim();
  if (!p) return '';
  if (!/^https?:\/\//i.test(p)) p = 'https://' + p;
  if (!p.endsWith('/')) p += '/';
  return p;
}

/** 这个 URL 该不该走镜像 */
export function shouldProxy(url) {
  try {
    const u = new URL(url);
    return PROXIED_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * 套镜像前缀。不满足条件（空前缀 / 不该代理的域名）时原样返回。
 * 拼出来的地址是「前缀 + 原始完整地址」，这是 ghproxy 这类服务的约定。
 */
export function proxify(url, prefix) {
  const p = normalizePrefix(prefix);
  if (!p) return url;
  if (!/^https?:\/\//i.test(url)) return url;
  if (!shouldProxy(url)) return url;
  if (url.startsWith(p)) return url;
  return p + url;
}

/**
 * 带镜像回退的 fetch。先试镜像，失败再直连。
 *
 * init.timeout：镜像请求的超时（毫秒），默认 6s。
 *   读 IPA 的 Range 请求会传 12s，因为它本来就要拉几百 KB 以上。
 */
export async function fetchGithub(url, init = {}, prefix = '') {
  const p = normalizePrefix(prefix);
  const useProxy = !!p && shouldProxy(url);
  const cleanInit = { ...init };
  delete cleanInit.timeout;

  if (!useProxy) {
    return fetch(url, cleanInit);
  }

  const timeout = init.timeout || 6000;
  try {
    const r = await fetchWithTimeout(p + url, cleanInit, timeout);
    if (r.ok || r.status === 206) return r;
    // 非 2xx → 回退直连
  } catch {
    // 超时 / 网络错误 → 回退直连
  }
  return fetch(url, cleanInit);
}

async function fetchWithTimeout(url, init, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 测速：同一个地址分别走镜像和直连各取一次，返回耗时对比。
 * 用来让用户判断「这个镜像在我的环境里到底快不快」。
 */
export async function benchMirror(prefix, url, init = {}, timeout = 8000) {
  const p = normalizePrefix(prefix);
  const cleanInit = { ...init };
  delete cleanInit.timeout;

  const run = async (target) => {
    const t0 = Date.now();
    try {
      const r = await fetchWithTimeout(target, cleanInit, timeout);
      const body = await r.arrayBuffer();
      return { ok: r.ok || r.status === 206, status: r.status, ms: Date.now() - t0, bytes: body.byteLength };
    } catch (e) {
      return { ok: false, ms: Date.now() - t0, error: String((e && e.message) || e) };
    }
  };

  const [direct, proxied] = await Promise.all([
    run(url),
    p ? run(p + url) : Promise.resolve(null),
  ]);

  let verdict = 'unknown';
  if (proxied) {
    if (!proxied.ok) verdict = 'mirror-failed';
    else if (!direct.ok) verdict = 'mirror-only';
    else if (proxied.ms < direct.ms * 0.8) verdict = 'faster';
    else if (proxied.ms > direct.ms * 1.5) verdict = 'slower';
    else verdict = 'similar';
  }
  return { direct, proxied, verdict };
}
