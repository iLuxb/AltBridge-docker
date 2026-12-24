// src/feeds.mjs — 合并外部源（别人已经做好的 apps.json）
//
// 用户给一个链接（如 raw.githubusercontent.com/xxx/altsource.json），
// 我们直接把它当源读出来，把里面的 apps 原样并进主源。
//
// 为什么不做「解析」：
//   这些源本来就是标准 AltStore 格式，字段和我们输出的一致，
//   重新构建一遍既费 CPU、费子请求，还可能因为上游写法差异丢信息。
//   原样合并最省、最稳。

import { fetchGithub } from './proxy.mjs';
import { cleanMarkdown } from './desc.mjs';
import { normalizeAppForSource } from './source.mjs';

const UA = { 'user-agent': 'gh-source/1.0' };
const TTL = 600;          // 外部源整体缓存 10 分钟
const MAX_BYTES = 2 * 1024 * 1024;  // 单个源上限 2MB，防止拉爆

/** 拉一个外部源，返回 { apps, meta } 或 { error } */
export async function fetchFeed(url, cache, proxy = '') {
  const key = `feed:${url}`;
  if (cache) {
    try {
      const hit = await cache.get(key);
      if (hit) {
        try {
          const parsed = JSON.parse(hit);
          parsed.cached = true;   // 命中缓存不占子请求预算
          return parsed;
        } catch {}
      }
    } catch {}
  }

  let out;
  try {
    // 外部源大多在 raw.githubusercontent.com，走镜像能明显加速
    const r = await fetchGithub(url, { headers: UA, redirect: 'follow' }, proxy);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = await r.text();
    if (text.length > MAX_BYTES) throw new Error('源太大（超过 2MB）');
    const j = JSON.parse(text);
    if (!j || !Array.isArray(j.apps)) throw new Error('不是 AltStore 源格式（缺少 apps）');

    out = {
      apps: j.apps,
      meta: {
        url,
        name: j.name || '',
        subtitle: j.subtitle || '',
        iconURL: j.iconURL || '',
        identifier: j.identifier || '',
        count: j.apps.length,
      },
    };
  } catch (e) {
    out = { apps: [], error: String((e && e.message) || e), meta: { url } };
  }

  // 失败也缓存一小会，避免反复打坏链接
  if (cache) {
    try {
      await cache.put(key, JSON.stringify(out), { expirationTtl: out.error ? 120 : TTL });
    } catch {}
  }
  return out;
}

/**
 * 把多个外部源的 apps 合并进来。
 * 去重规则：bundleIdentifier 重复时保留先出现的，后面的跳过。
 */

// 给外部源的 App 追加来源。原对象可能被上游复用，这里复制一份再改。
function stampFeedSource(app, feedUrl) {
  const tail = `来源：${feedUrl}`;
  const add = (text) => {
    const body = String(text == null ? '' : text).trim();
    if (!body) return tail;
    if (body.includes(tail)) return body;
    return body + '\n\n' + tail;
  };
  const out = { ...app };
  // 外部源的描述同样是作者写的 Markdown（### 标题、**粗体**、[链接](url)…），
  // 和自有仓库一样统一清洗一遍，保证整个源里的显示风格一致
  if (typeof out.localizedDescription === 'string') {
    out.localizedDescription = add(cleanMarkdown(out.localizedDescription));
  } else if (!out.localizedDescription) {
    out.localizedDescription = tail;
  }
  // 版本描述（更新日志）只清洗、**不追加来源** —— 来源只在应用描述 localizedDescription 里出现一次
  if (Array.isArray(out.versions)) {
    out.versions = out.versions.map((v) => (v && typeof v.localizedDescription === 'string'
      ? { ...v, localizedDescription: cleanMarkdown(v.localizedDescription) }
      : v));
  }
  if (typeof out.versionDescription === 'string' && out.versionDescription) {
    out.versionDescription = cleanMarkdown(out.versionDescription);
  }
  if (!out.sourceURL) out.sourceURL = feedUrl;

  // 顶层字段对齐自有仓库的 App：客户端列表页读的是顶层 version/versionDate/size/downloadURL，
  // 外部源的 App 通常只有 versions[]，这里从 versions[0] 补齐（已有的不覆盖）。
  const v0 = Array.isArray(out.versions) && out.versions.length ? out.versions[0] : null;
  if (v0) {
    if (!out.version && v0.version) out.version = v0.version;
    if (!out.versionDate && v0.date) out.versionDate = v0.date;
    if (out.size == null && v0.size != null) out.size = v0.size;
    if (!out.downloadURL && v0.downloadURL) out.downloadURL = v0.downloadURL;
    if (!out.versionDescription && typeof v0.localizedDescription === 'string') {
      out.versionDescription = v0.localizedDescription;
    }
  }
  // 外部源也收敛到同一生成规范：category 小写枚举、截图双写、
  // appPermissions 固定结构、去掉非标准 beta
  return normalizeAppForSource(out);
}

export function mergeFeeds(localApps, feedResults) {
  const apps = [...localApps];
  const seen = new Set(apps.map((a) => a && a.bundleIdentifier).filter(Boolean));
  const errors = [];
  let added = 0;

  for (const res of feedResults) {
    if (!res) continue;
    if (res.error) {
      errors.push({ feed: res.meta && res.meta.url, error: res.error });
      continue;
    }
    const feedUrl = (res.meta && res.meta.url) || '';
    for (const app of res.apps) {
      if (!app || !app.bundleIdentifier) continue;
      if (seen.has(app.bundleIdentifier)) continue;
      seen.add(app.bundleIdentifier);
      // 外部源的 App 原样合并，但把来源写清楚（描述末尾一行 + sourceURL 字段）
      apps.push(feedUrl ? stampFeedSource(app, feedUrl) : app);
      added++;
    }
  }

  return { apps, added, errors };
}
