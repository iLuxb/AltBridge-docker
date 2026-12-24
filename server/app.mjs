import {
  buildApp, fallbackIcon, pinAltBridgeFirst, featuredAppsFor,
  ALTBRIDGE_WEBSITE, SOURCE_SUBTITLE, SOURCE_DESCRIPTION, SOURCE_TINT_COLOR,
} from './src/source.mjs';
import { DEFAULTS, getToken, setToken, getTokenStatus, getWatch, getExclude, setWatch, setExclude, getFeeds, setFeeds, getProxy, setProxy, getTtl, setTtl, getName, setName, getIcon, setIcon, getUploadedIcon, setUploadedIcon, getPrerelease, setPrerelease, getSort, setSort, getAddedAt, getSourceIdentifier } from './src/watch.mjs';
import { fetchFeed, mergeFeeds } from './src/feeds.mjs';
import { parseImport } from './src/parse.mjs';
import { normalizePrefix, benchMirror } from './src/proxy.mjs';
import { ADMIN_HTML, ADMIN_VERSION } from './src/admin.mjs';
import { SERVER_VERSION, BUILD_TIME } from './src/version.mjs';
import { getBackup, setBackup, getAutoProxy, setAutoProxy, getProxyInSource, setProxyInSource, getLocalize, setLocalize, getLlm, setLlm, getLlmStatus } from './src/watch.mjs';
import { localizeApps } from './src/localize.mjs';
import { fetchMirrorList, getMirrorHealth } from './src/mirrors.mjs';
import { defaultIconPng } from './src/source-icon.mjs';
import { isAvailable as backupAvailable, backupState, backupIpa, listBackups, backupRoot, removeBackup, removeBackupFile, readBackupFile } from './src/backup.mjs';
import { getPublishStatus, setPublishConfig, getPublishState, validatePublish, publishSource } from './src/publish.mjs';
// app.mjs — GitHub Release → AltStore/SideStore 源（业务主体）
// 路由：
//   /                源索引（apps.json）
//   /<owner>/<repo>  只转一个仓库（临时预览）
//   /refresh         强制刷新缓存
//   /admin           网页管理页
// 配置与缓存存在 DATA_DIR 下的文件存储里（env.CACHE），见 node/kv.mjs。



// 把各种输入解析成 {owner, repo}：
//   owner/repo、https://github.com/owner/repo、github.com/owner/repo、git@github.com:owner/repo.git、
//   带 /tree/main、/releases/tag/v1、?tab=readme 等尾巴的地址
function parseRepo(input) {
  if (!input) return null;
  let v = String(input).trim();
  if (!v) return null;
  v = v.replace(/^git@github\.com:/i, '');          // git@github.com:owner/repo.git
  v = v.replace(/^(?:https?|ssh):\/\//i, '');      // 协议
  v = v.replace(/^[\w.-]+@/, '');                   // 残留 user@
  v = v.replace(/^(?:www\.)?github\.com\//i, ''); // 域名
  v = v.replace(/^\/+/, '');
  v = v.split(/[?#]/)[0];                          // 查询串 / 锚点
  const seg = v.split('/').filter(Boolean);
  if (seg.length < 2) return null;
  const owner = seg[0];
  const repo = seg[1].replace(/\.git$/i, '');
  const re = /^[A-Za-z0-9._-]+$/;
  if (!re.test(owner) || !re.test(repo)) return null;
  if (['refresh', 'config', 'api', 'admin'].includes(owner.toLowerCase())) return null;
  // 形如 gitlab.com/a/b 的地址：owner 位置是别的域名，直接拒绝
  if (/^[\w-]+(?:\.[\w-]+)+$/.test(owner) && /\.(?:com|org|net|io|dev|so|cn|me|app)$/i.test(owner)) return null;
  return { owner, repo };
}

// 主源缓存默认 600 秒，运行时可用管理页设置（存在 config:ttl），见 getTtl。
// 每个仓库单独缓存（命中时不请求 GitHub），只取最新一个版本。
const PER_REPO_TTL = 3600;
const NEGATIVE_TTL = 1800; // 失败结果缓存 30 分钟
const MAX_VERSIONS = 1;     // 每个仓库只取最新版
// 缓存结构版本：改了 app 的字段结构（比如 subtitle 规则）就 +1，旧的单仓库缓存自动失效
const CACHE_SCHEMA = 13;  // 13: 源生成规范（category 小写枚举/appPermissions/截图双写/去 beta/marketingVersion）  // 12: 图标获取优化（散装图标/IPA 提取），失效旧头像缓存
// 正在重建中的主源（key → Promise）。
// 改配置时后台会重建，同时前台请求进来也会重建 —— 不去重就会重复拉 GitHub。
// 这里让所有触发方共用同一次构建。
const rebuilding = new Map();

function rebuildOnce(key, fn) {
  if (rebuilding.has(key)) return rebuilding.get(key);
  const p = (async () => fn())().finally(() => rebuilding.delete(key));
  rebuilding.set(key, p);
  return p;
}

// 合成的图标在本地是相对地址（/icon/...）；客户端要的是绝对 URL。
// 这里在输出时按请求的 origin 补全（缓存里存的仍是相对路径）。
function absolutizeIcons(src, origin) {
  if (!src || !origin) return src;
  for (const k of ['iconURL', 'headerURL']) {
    if (typeof src[k] === 'string' && src[k].startsWith('/')) {
      src[k] = origin + src[k];
    }
  }
  if (!Array.isArray(src.apps)) return src;
  for (const a of src.apps) {
    if (typeof a.iconURL === 'string' && a.iconURL.startsWith('/')) {
      a.iconURL = origin + a.iconURL;
    }
  }
  return src;
}

// 主源缓存状态（给管理页显示用）：
//   state: 'fresh' | 'expired' | 'missing'
//   ageSeconds: 距上次构建过了多久
async function mainCacheState(env, prerelease) {
  const key = `src:main:${prerelease ? '1' : ''}`;
  if (!env.CACHE) return { state: 'missing' };
  try {
    const raw = await env.CACHE.get(key, null, { allowExpired: true });
    if (!raw) return { state: 'missing' };
    const expired = typeof env.CACHE.isExpired === 'function' ? env.CACHE.isExpired(key) : false;
    let generatedAt = null;
    try { generatedAt = JSON.parse(raw).generatedAt || null; } catch {}
    return {
      state: expired ? 'expired' : 'fresh',
      generatedAt,
      ageSeconds: generatedAt ? Math.max(0, Math.round((Date.now() - Date.parse(generatedAt)) / 1000)) : null,
    };
  } catch {
    return { state: 'missing' };
  }
}

async function buildOne(repo, env, plain, force, maxVersions = MAX_VERSIONS, proxy = '') {
  // 预发布开关：管理页可配（KV config:prerelease），没有则退回环境变量
  const pre = (await getPrerelease(env)) ? '1' : '';
  // 主源里的地址是否套镜像（默认否）
  const proxyInSource = await getProxyInSource(env);
  const key = `repo:${repo}:${plain ? 'plain' : 'md'}:${pre}:v${MAX_VERSIONS}:s${CACHE_SCHEMA}`;
  if (env.CACHE && !force) {
    const hit = await env.CACHE.get(key);
    if (hit) {
      try {
        const parsed = JSON.parse(hit);
        if (parsed && parsed._none) {
          return { error: '这个仓库的 Release 里没有带 .ipa 的安装包', cached: true };
        }
        return { app: parsed, cached: true };
      } catch {}
    }
  }
  try {
    // 图标：buildApp 内部去仓库源码找 AppIcon，找不到就用 owner 头像
    // 合成图标（.icon → PNG）后存进 KV，返回它的 URL。
    // 只对「没有现成 PNG」的仓库才会被调用到（resolveIcon 内部判断）。
    const saveComposedIcon = env.CACHE
      ? async (repoPath, pngBuf) => {
          try {
            // 分块 btoa 避免栈溢出
            const u8 = new Uint8Array(pngBuf);
            let bin = '';
            for (let i = 0; i < u8.length; i += 0x8000) {
              bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
            }
            const b64 = btoa(bin);
            await env.CACHE.put(`icon:${repoPath}`, b64, { expirationTtl: PER_REPO_TTL });
            return `/icon/${repoPath}.png`;
          } catch { return null; }
        }
      : null;
    // 以前合成过这个仓库的图标吗？（KV 里 icon:<repo>，过期了也认 —— 先接着用，
    // 等这次合成成功了再覆盖。避免一次网络抖动把合成图标退回头像）
    let cachedComposedIcon = '';
    if (env.CACHE) {
      try {
        const old = await env.CACHE.get(`icon:${repo}`, null, { allowExpired: true });
        if (old) cachedComposedIcon = `/icon/${repo}.png`;
      } catch {}
    }
    const app = await buildApp(repo, {
      token: await getToken(env),
      plain,
      prerelease: !!pre,
      maxVersions: Math.max(1, maxVersions),
      proxy,
      proxyInSource,
      saveComposedIcon,
      cachedComposedIcon,
    });
    if (!app) {
      return { error: '这个仓库没有可用的安装包' };
    }
    // 图标兜底：owner 头像（不花额外请求）
    if (!app.iconURL) app.iconURL = fallbackIcon(repo) || '';
    if (env.CACHE) {
      try {
        const iconTtl = /avatars\.githubusercontent\.com/.test(app.iconURL || '') ? 600 : PER_REPO_TTL;
        await env.CACHE.put(key, JSON.stringify(app), { expirationTtl: iconTtl });
      } catch {}
    }
    return { app };
  } catch (e) {
    const reason = (e && e.reason) || 'read-error';
    // 只有「永久性」失败才写负缓存（省预算）。
    // 读取失败（网络/限流/解析）绝不能缓存——之前就是这么干的，
    // 一次瞬时失败会让这个仓库在 30 分钟内从源里消失。
    const PERMANENT = new Set(['no-ipa', 'no-repo', 'private']);
    if (PERMANENT.has(reason) && env.CACHE) {
      try {
        await env.CACHE.put(key, JSON.stringify({ _none: true }), { expirationTtl: NEGATIVE_TTL });
      } catch {}
    }
    const msg = {
      'no-ipa': '这个仓库的 Release 里没有带 .ipa 的安装包',
      'no-repo': '仓库不存在',
      private: '私有仓库无法分发',
    }[reason] || `读取失败（${String((e && e.message) || e)}），稍后重试`;
    // 记一条日志，方便在容器日志里看到到底哪个仓库怎么失败的
    console.warn(`[buildOne] ${repo}: ${msg}`);
    return { error: msg };
  }
}

// ---------- IPA 备份（Docker/Node 版） ----------
// 只对「新版本」做：backupState 认为已经备份过的不再下载。
// ctx.waitUntil 后台跑，不阻塞源输出；失败了只记日志。
async function scheduleBackups(env, ctx, apps, opts = {}) {
  if (!(await getBackup(env))) return;      // 管理页没开
  if (!backupAvailable(env)) return;        // 没有 DATA_DIR
  const proxy = normalizePrefix(opts.proxy || (await getProxy(env)));
  for (const app of apps || []) {
    if (!app || !app.bundleIdentifier) continue;
    try {
      const st = backupState(env, app);
      if (!st.need) continue;
      const p = backupIpa(env, app, { proxy }).catch((e) => {
        console.warn(`[备份] ${app.bundleIdentifier} 异常:`, String((e && e.message) || e));
      });
      try { ctx.waitUntil(p); } catch {}
    } catch (e) {
      console.warn(`[备份] ${app.bundleIdentifier} 检查失败:`, String((e && e.message) || e));
    }
  }
}

// 外部源里缓存命中的不占子请求，这里按「没命中」的数量估算
function feedListUncached(results) {
  return (results || []).filter((r) => r && !r.cached).length;
}

async function build(repos, env, opts = {}) {
  const plain = opts.plain === true;
  const force = opts.force === true;

  // 第一轮：只读缓存，不花子请求预算
  const pre = (await getPrerelease(env)) ? '1' : '';
  const results = new Array(repos.length).fill(null);
  const pending = [];
  if (env.CACHE) {
    await Promise.all(repos.map(async (repo, i) => {
      const key = `repo:${repo}:${plain ? 'plain' : 'md'}:${pre}:v${MAX_VERSIONS}:s${CACHE_SCHEMA}`;
      try {
        const hit = await env.CACHE.get(key);
        if (hit) {
          const parsed = JSON.parse(hit);
          results[i] = parsed && parsed._none
            ? { error: '这个仓库的 Release 里没有带 .ipa 的安装包', cached: true }
            : { app: parsed, cached: true };
        }
      } catch {}
    }));
  }
  repos.forEach((repo, i) => { if (!results[i]) pending.push([repo, i]); });

  // 先拉外部源：每个只花 1 个子请求（缓存命中 0 个），
  // 必须排在仓库构建之前，否则仓库把预算吃光，外部源全部失败。
  const proxy = normalizePrefix(opts.proxy || (await getProxy(env)));
  let feedResults = [];
  if (!opts.skipFeeds) {
    const feedList = await getFeeds(env);
    if (feedList.length) {
      feedResults = await Promise.all(feedList.map((u) => fetchFeed(u, env.CACHE, proxy)));
    }
  }

  // 第二轮：现场构建没缓存的仓库（并发 4，一次拉完）。
  {
    const CONCURRENCY = 4;
    const queue = pending.slice();
    const runners = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      while (queue.length) {
        const [repo, i] = queue.shift();
        try {
          results[i] = await buildOne(repo, env, plain, force, MAX_VERSIONS, proxy);
        } catch (e) {
          results[i] = { error: String((e && e.message) || e) };
        }
      }
    });
    await Promise.all(runners);
  }

  const apps = [];
  const errors = [];
  results.forEach((r, i) => {
    if (!r) return;
    if (r.app) {
      const app = r.app;
      if (!app.iconURL) app.iconURL = fallbackIcon(repos[i]) || '';
      app._repo = repos[i];
      apps.push(app);
    } else if (r.cached) {
      // 负缓存命中（之前确认过没有 ipa）：不再重复报错，保持源描述干净
    } else if (r.error) {
      errors.push({ repo: repos[i], error: r.error });
    }
  });

  // ---- 合并外部源（用上面已经拉好的结果，不再重复请求）----
  let feedErrors = [];
  if (feedResults.length) {
    const merged = mergeFeeds(apps, feedResults);
    apps.length = 0;
    apps.push(...merged.apps);
    feedErrors = merged.errors;
  }

  // 源内排序（服务端设置）：name=按名称升序（默认），added=按添加时间。
  // 外部源合并进来的应用没有添加记录，按名称排在同组内、整体靠后。
  {
    const sortMode = await getSort(env);
    if (sortMode === 'added') {
      const addedAt = await getAddedAt(env);
      const order = new Map(repos.map((r, i) => [r, i]));
      apps.sort((a, b) => {
        const ta = a._repo ? (addedAt[a._repo] ?? order.get(a._repo) ?? 0) : Number.MAX_SAFE_INTEGER;
        const tb = b._repo ? (addedAt[b._repo] ?? order.get(b._repo) ?? 0) : Number.MAX_SAFE_INTEGER;
        return ta - tb || String(a.name || '').localeCompare(String(b.name || ''), 'zh');
      });
    } else {
      apps.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh'));
    }
    // Alxa 永远第一（收录含 iLuxb/Alxa 时置顶，其余保持所选排序）
    pinAltBridgeFirst(apps);
    apps.forEach((a) => delete a._repo);
  }

  // 描述本地化（可选开关，默认关）：把英文的应用描述 / 更新日志翻成简体中文。
  // 译文按原文 hash 缓存在 KV（localize:<sha256>），同一段正文只翻一次。
  if (await getLocalize(env)) {
    const llm = await getLlm(env);
    if (llm.baseURL && llm.model) {
      try {
        await localizeApps(apps, { cache: env.CACHE, llm, log: (m) => console.warn(m) });
      } catch (e) {
        console.warn('[本地化] 异常:', String((e && e.message) || e));
      }
    }
  }

  const allErrors = [...errors, ...feedErrors.map((f) => ({ repo: f.feed, error: f.error }))];
  // 错误清单只进日志，不进源 description（发布版更不能带）
  if (allErrors.length) {
    console.warn('[源构建] 暂不可用:', allErrors.map((e) => `${e.repo}（${e.error}）`).join('；'));
  }
  const incomplete = false;

  // 备份：主源构建完成后在后台把「有更新」的 IPA 落盘（仅 Node 版）
  if (opts.ctx) {
    try { scheduleBackups(env, opts.ctx, apps, { proxy }); } catch {}
  }

  // identifier 按用户持久化生成（watch.mjs），不再所有人共用写死值；
  // 单仓库预览是另一个源地址，identifier 后缀带仓库名，避免和主源撞车。
  const baseIdentifier = await getSourceIdentifier(env);
  const previewSlug = opts.previewRepo
    ? '.' + String(opts.previewRepo).toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '')
    : '';
  // 源图标默认 Alxa 图标（本站 /icon.png 内嵌的就是它）；用户自定义图标优先
  const sourceIcon = (await getIcon(env)) || '/icon.png';
  const src = {
    name: await getName(env),
    identifier: baseIdentifier + previewSlug,
    subtitle: SOURCE_SUBTITLE,
    description: SOURCE_DESCRIPTION,
    iconURL: sourceIcon,
    headerURL: sourceIcon,
    website: ALTBRIDGE_WEBSITE,
    tintColor: SOURCE_TINT_COLOR,
    featuredApps: featuredAppsFor(apps),
    apps,
    news: [],
    generatedAt: new Date().toISOString(),
    _incomplete: incomplete,
  };

  // 官方源发布（可选，默认关）：主源重建成功后后台推送清洗过的源 JSON。
  // 只在调用方明确标记 opts.publish 时触发（主源的普通模式；单仓库预览和
  // ?plain=1 不发布）。发布失败只记录在 config 状态里，绝不影响源重建。
  // 先深拷贝一份快照：调用方之后会往 src 上加 _cfg* 指纹、补图标绝对地址，
  // 不能让那些局域网地址漏进发布内容（清洗也会兜底，但快照更干净）。
  if (opts.publish) {
    const snapshot = JSON.parse(JSON.stringify(src));
    const p = (async () => {
      const st = await getPublishStatus(env);
      if (st.publishMode === 'off') return;
      const r = await publishSource(env, snapshot, { proxy });
      if (!r.ok) console.warn('[发布] 失败:', r.error);
      else if (!r.skipped) console.log('[发布] 已发布到', r.url);
    })().catch((e) => console.warn('[发布] 异常:', String((e && e.message) || e)));
    try { if (opts.ctx) opts.ctx.waitUntil(p); } catch {}
  }

  return src;
}

// 主源缓存里的「bundleId → sourceURL」映射（给 /backups 用）。
// 主源有普通和 plain 两种缓存键，再考虑预发布开/关，共 4 个候选；读到一个就行。
async function appSourceMap(env) {
  const out = {};
  if (!env.CACHE) return out;
  for (const key of ['src:main:', 'src:main:1', 'src:main::plain', 'src:main:1:plain']) {
    try {
      const raw = await env.CACHE.get(key, null, { allowExpired: true });
      if (!raw) continue;
      const j = JSON.parse(raw);
      for (const a of (j && j.apps) || []) {
        if (a && a.bundleIdentifier && a.sourceURL) out[a.bundleIdentifier] = a.sourceURL;
      }
    } catch {}
  }
  return out;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = {
      'access-control-allow-origin': '*',
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    const path = url.pathname.replace(/^\/+/, '');

    // 合成的图标：/icon/<owner>/<repo>.png
    // （仓库只有 iOS18 .icon 没有成品 PNG 时，在服务端合成后存这里）
    const iconMatch = path.match(/^icon\/([^/]+)\/([^/]+)\.png$/i);
    if (iconMatch && request.method === 'GET') {
      const key = `icon:${decodeURIComponent(iconMatch[1])}/${decodeURIComponent(iconMatch[2])}`;
      try {
        // 过期了也照样给（allowExpired）：合成的图标不会变，过期只是「该重新合成了」，
        // 不是「没图了」。下次构建成功会覆盖新的。
        const b64 = await env.CACHE.get(key, null, { allowExpired: true });
        if (b64) {
          const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
          return new Response(bin, {
            headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600', 'access-control-allow-origin': '*' },
          });
        }
      } catch {}
      return new Response('Not Found', { status: 404 });
    }

    // ---------- IPA 备份列表：/backups?key=K ----------
    // 只给管理页看：列出 DATA_DIR/ipa-backups 下各 App 已备份的版本
    if (path === 'backups') {
      const K = env.ADMIN_KEY;
      const given = request.headers.get('x-admin-key') || url.searchParams.get('key') || '';
      if (!K || given !== K) {
        return new Response(JSON.stringify({ error: '需要 ADMIN_KEY' }), { status: 403, headers: cors });
      }
      let items = [];
      {
        try { items = listBackups(env); } catch (e) { console.warn('[备份] 列表失败:', String((e && e.message) || e)); }
      }
      // 每个备份补上「来源」（从主源缓存里按 bundleId 找 sourceURL），
      // 管理页删除仓库/外部源时要靠它判断该删哪些备份
      const srcMap = await appSourceMap(env);
      for (const it of items) it.sourceURL = srcMap[it.bundleIdentifier] || '';
      return new Response(JSON.stringify({ enabled: await getBackup(env), root: backupRoot(env), items }, null, 2), { headers: cors });
    }

    // ---------- 下载单个备份文件：GET /backup-file?bundle=<bundleId>&file=<file>.ipa ----------
    // 管理页「备份」列表里点下载用的。要带 X-Admin-Key 头（管理页 fetch 后转 blob 触发下载，
    // 密钥不出现在地址栏）。
    if (path === 'backup-file' && request.method === 'GET') {
      const K = env.ADMIN_KEY;
      const given = request.headers.get('x-admin-key') || url.searchParams.get('key') || '';
      if (!K || given !== K) {
        return new Response(JSON.stringify({ error: '需要 ADMIN_KEY' }), { status: 403, headers: cors });
      }
      const bundle = url.searchParams.get('bundle') || '';
      const file = url.searchParams.get('file') || '';
      if (!bundle || !file || file.includes('/') || file.includes('\\') || file.startsWith('.')) {
        return new Response(JSON.stringify({ error: '参数不对' }), { status: 400, headers: cors });
      }
      const data = readBackupFile(env, bundle, file);
      if (!data) return new Response('Not Found', { status: 404 });
      return new Response(data, {
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(data.length),
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file)}`,
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
        },
      });
    }

    // ---------- 删除单个备份文件：POST /backups/delete-file  body={"bundle":"...","file":"..."} ----------
    if (path === 'backups/delete-file' && request.method === 'POST') {
      const K = env.ADMIN_KEY;
      const given = request.headers.get('x-admin-key') || url.searchParams.get('key') || '';
      if (!K || given !== K) {
        return new Response(JSON.stringify({ error: '需要 ADMIN_KEY' }), { status: 403, headers: cors });
      }
      let body = {};
      try { body = await request.json(); } catch {}
      const bundle = String(body.bundle || '');
      const file = String(body.file || '');
      let result = { removed: false };
      if (bundle && file) {
        result = removeBackupFile(env, bundle, file);
        if (result.removed) console.log(`[备份] 删除 ${bundle}/${file}`);
      }
      return new Response(JSON.stringify({ ok: true, ...result }, null, 2), { headers: cors });
    }

    // ---------- 删除备份：POST /backups/delete  body={"bundles":["com.x.y", ...]} ----------
    // 管理页删除仓库或外部源时，如果用户选了「同时删除已备份的 IPA」，就会调这个
    if (path === 'backups/delete' && request.method === 'POST') {
      const K = env.ADMIN_KEY;
      const given = request.headers.get('x-admin-key') || url.searchParams.get('key') || '';
      if (!K || given !== K) {
        return new Response(JSON.stringify({ error: '需要 ADMIN_KEY' }), { status: 403, headers: cors });
      }
      let body = {};
      try { body = await request.json(); } catch {}
      const bundles = Array.isArray(body.bundles) ? body.bundles.map((x) => String(x)).filter(Boolean) : [];
      const results = [];
      {
        for (const b of bundles) {
          const r = removeBackup(env, b);
          results.push({ bundleIdentifier: b, ...r });
          if (r.removed) console.log(`[备份] 删除 ${b} 的备份（${r.files} 个文件）`);
        }
      }
      return new Response(JSON.stringify({ ok: true, results }, null, 2), { headers: cors });
    }

    // 管理页版本号（前端用它判断自己是不是旧页面）
    // 源的默认图标：内嵌 PNG，不依赖外部图床；配置了自定义图标时源里用自定义地址
    if (path === 'icon.png' && request.method === 'GET') {
      const uploaded = await getUploadedIcon(env);
      if (uploaded) {
        const bin = Uint8Array.from(atob(uploaded.b64), (c) => c.charCodeAt(0));
        return new Response(bin, {
          headers: { ...cors, 'content-type': uploaded.mime || 'image/png',
                     'cache-control': 'public, max-age=300',
                     'etag': `"${uploaded.updatedAt || 0}"` },
        });
      }
      return new Response(defaultIconPng(), {
        headers: { ...cors, 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' },
      });
    }
    // 本地上传源图标：POST /icon-upload（raw 图片，X-Admin-Key），DELETE 清除
    if (path === 'icon-upload' && (request.method === 'POST' || request.method === 'DELETE')) {
      const K = env.ADMIN_KEY;
      const given = request.headers.get('x-admin-key') || url.searchParams.get('key') || '';
      if (!K || given !== K) {
        return new Response(JSON.stringify({ error: '需要 ADMIN_KEY' }), { status: 403, headers: cors });
      }
      if (request.method === 'DELETE') {
        await setUploadedIcon(env, null);
        return new Response(JSON.stringify({ ok: true, iconUploaded: false }), { headers: cors });
      }
      const buf = new Uint8Array(await request.arrayBuffer());
      if (buf.length === 0 || buf.length > 2 * 1024 * 1024) {
        return new Response(JSON.stringify({ error: '图片大小需在 2MB 以内' }), { status: 400, headers: cors });
      }
      let mime = '';
      if (buf[0] === 0x89 && buf[1] === 0x50) mime = 'image/png';
      else if (buf[0] === 0xff && buf[1] === 0xd8) mime = 'image/jpeg';
      else if (buf[0] === 0x47 && buf[1] === 0x49) mime = 'image/gif';
      else if (buf[0] === 0x52 && buf[8] === 0x57) mime = 'image/webp';
      if (!mime) {
        return new Response(JSON.stringify({ error: '只支持 PNG / JPEG / GIF / WebP 图片' }), { status: 400, headers: cors });
      }
      let bin = '';
      for (let i = 0; i < buf.length; i += 8192) {
        bin += String.fromCharCode(...buf.subarray(i, i + 8192));
      }
      const saved = await setUploadedIcon(env, { mime, b64: btoa(bin) });
      await setIcon(env, ''); // 上传优先，源里改用本站 /icon.png
      return new Response(JSON.stringify({
        ok: true, iconUploaded: true, iconUpdatedAt: saved.updatedAt,
      }), { headers: cors });
    }
    if (path === 'admin/version') {
      return new Response(JSON.stringify({ version: ADMIN_VERSION }), {
        headers: { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    }

    // 管理页：/admin
    if (path === 'admin') {
      // Safari 对 HTML 的缓存很顽固（no-store 也不一定认）。
      // 这里再给几个头兜底，并要求每次都要向源站验证。
      return new Response(ADMIN_HTML.replace('__ADMIN_VERSION__', ADMIN_VERSION), {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
          'pragma': 'no-cache',
          'expires': '0',
          'x-admin-version': ADMIN_VERSION,
          'x-frame-options': 'DENY',
          'referrer-policy': 'no-referrer',
        },
      });
    }

    // ---------- 镜像测速：/proxy-test?key=K&url=<前缀> ----------
    // 用真实的 IPA 地址分别走镜像和直连，告诉用户哪个更快
    if (path === 'proxy-test') {
      const K = env.ADMIN_KEY;
      const given = request.headers.get('x-admin-key') || url.searchParams.get('key') || '';
      if (!K || given !== K) {
        return new Response(JSON.stringify({ error: '需要 ADMIN_KEY' }), { status: 403, headers: cors });
      }
      const prefix = normalizePrefix(url.searchParams.get('url') || '');
      // 找一个带 ipa 的仓库当测试目标（优先最新发布的）
      let target = '';
      let targetSize = 0;
      try {
        const w = await getWatch(env);
        const tok = await getToken(env);
        for (const repo of [...w].reverse().slice(0, 5)) {
          const rels = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=1`, {
            headers: { 'user-agent': 'gh-source/1.0', accept: 'application/vnd.github+json',
              ...(tok ? { authorization: `bearer ${tok}` } : {}) },
          }).then((r) => (r.ok ? r.json() : [])).catch(() => []);
          const rel = (rels || []).find((x) => x.assets?.some((a) => a.name.endsWith('.ipa')));
          if (rel) {
            const ipa = rel.assets.find((a) => a.name.endsWith('.ipa'));
            target = ipa.browser_download_url;
            targetSize = ipa.size;
            break;
          }
        }
      } catch {}
      if (!target) {
        return new Response(JSON.stringify({ error: '没有可用于测速的仓库（需要带 .ipa 的 Release）' }),
          { status: 400, headers: cors });
      }
      // 只取尾部 128KB，和实际读 IPA 的方式一致。
      // 注意必须用 start-end 的显式范围：很多镜像不支持 bytes=-N（从末尾取），会返回 501
      const start = Math.max(0, targetSize - 131072);
      const range = `bytes=${start}-${targetSize - 1}`;
      const res = await benchMirror(prefix, target, { headers: { 'user-agent': 'gh-source', range } }, 9000);
      return new Response(JSON.stringify({ prefix, target, ...res }, null, 2), { headers: cors });
    }

    // ---------- 镜像列表 + 测速健康状态：/mirrors?key=K ----------
    // 管理页「GitHub 镜像加速」的列表弹层用：列表来自 git.hiwiki.org（定时抓，12h 节流），
    // health 是我们自己轮换测速的结果（KV mirrors:health）。
    if (path === 'mirrors') {
      const K = env.ADMIN_KEY;
      const given = request.headers.get('x-admin-key') || url.searchParams.get('key') || '';
      if (!K || given !== K) {
        return new Response(JSON.stringify({ error: '需要 ADMIN_KEY' }), { status: 403, headers: cors });
      }
      let list = { fetchedAt: 0, mirrors: [] };
      let health = {};
      try { list = await fetchMirrorList(env, { force: url.searchParams.get('refresh') === '1' }); } catch (e) { console.warn('[镜像] 列表失败:', String((e && e.message) || e)); }
      try { health = await getMirrorHealth(env); } catch {}
      const mirrors = (list.mirrors || []).map((m) => ({
        key: m.key, base: m.base, network: m.network || '', status: m.status || '',
        latency: m.latency ?? null, speed: m.speed ?? null,
        offlineSince: m.offlineSince || '', retired: !!m.retired,
        health: health[m.key] || null,
      }));
      return new Response(JSON.stringify({
        fetchedAt: list.fetchedAt || 0,
        upstreamUpdatedAt: list.upstreamUpdatedAt || '',
        autoProxy: await getAutoProxy(env),
        current: normalizePrefix(await getProxy(env)),
        mirrors,
      }, null, 2), { headers: cors });
    }

    // ---------- 立即发布官方源：POST /publish（admin 鉴权） ----------
    // 用当前主源（缓存与配置一致就用缓存，否则现场重建）清洗后推送。
    // 未启用 / 没配全返回 400 明确错误；GitHub 推送失败返回 502，错误同时记进 config 状态。
    if (path === 'publish' && request.method === 'POST') {
      const K = env.ADMIN_KEY;
      const given = request.headers.get('x-admin-key') || url.searchParams.get('key') || '';
      if (!K || given !== K) {
        return new Response(JSON.stringify({ error: '需要 ADMIN_KEY' }), { status: 403, headers: cors });
      }
      const { state: pubState, token: pubToken } = await getPublishState(env);
      const invalid = validatePublish(pubState, pubToken);
      if (invalid) {
        return new Response(JSON.stringify({ ok: false, error: invalid, ...(await getPublishStatus(env)) }, null, 2),
          { status: 400, headers: cors });
      }
      // 取当前主源
      const pubPre = (await getPrerelease(env)) ? '1' : '';
      const pubExclude = await getExclude(env);
      const pubWatch = (await getWatch(env)).filter((r) => !pubExclude.includes(r));
      const pubFeeds = await getFeeds(env);
      if (!pubWatch.length && !pubFeeds.length) {
        return new Response(JSON.stringify({ ok: false, error: '还没有添加仓库或外部源，没有可发布的源', ...(await getPublishStatus(env)) }, null, 2),
          { status: 400, headers: cors });
      }
      let pubSrc = null;
      try {
        const raw = env.CACHE && await env.CACHE.get(`src:main:${pubPre}`, null, { allowExpired: true });
        if (raw) {
          const parsed = JSON.parse(raw);
          // 缓存对应的配置和当前一致才用它，否则发布的是旧内容
          if (parsed && parsed._cfgRepos === pubWatch.join(',') &&
              (parsed._cfgFeeds || '') === pubFeeds.join(',') &&
              parsed._cfgName === (await getName(env)) &&
              parsed._cfgSchema === CACHE_SCHEMA &&
              (parsed._cfgIcon || '') === (await getIcon(env))) {
            pubSrc = parsed;
          }
        }
      } catch {}
      if (!pubSrc) {
        // 缓存没有或已过期于配置变更：现场重建一次（与前台请求共用同一次构建），
        // 顺便写回主源缓存。build 不带 publish 标记，下面手动发布，避免推两次。
        const pubProxy = normalizePrefix(await getProxy(env));
        const fp = `${pubWatch.join(',')}|${pubFeeds.join(',')}|${await getName(env)}|${pubPre ? 1 : 0}`;
        pubSrc = await rebuildOnce(`src:main:${pubPre}::${fp}`,
          () => build(pubWatch, env, { proxy: pubProxy, ctx }));
        if (!pubSrc) pubSrc = await build(pubWatch, env, { proxy: pubProxy, ctx });
        try {
          const payload = { ...pubSrc };
          delete payload._incomplete;
          payload._cfgRepos = pubWatch.join(',');
          payload._cfgFeeds = pubFeeds.join(',');
          payload._cfgName = await getName(env);
          payload._cfgIcon = await getIcon(env);
          payload._cfgSchema = CACHE_SCHEMA;
          if (env.CACHE) await env.CACHE.put(`src:main:${pubPre}`, JSON.stringify(payload, null, 2), { expirationTtl: await getTtl(env) });
        } catch {}
      }
      const result = await publishSource(env, pubSrc, { proxy: normalizePrefix(await getProxy(env)) });
      return new Response(JSON.stringify({
        ok: result.ok,
        skipped: !!result.skipped,
        ...(result.error ? { error: result.error } : {}),
        ...(await getPublishStatus(env)),
      }, null, 2), { status: result.ok ? 200 : 502, headers: cors });
    }

    // ---------- 运行时配置：/config?key=<ADMIN_KEY> 增删改列表 ----------
    // GET  /config?key=K                                   查看当前列表
    // GET  /config?key=K&op=add|del|exclude|unexclude|set&repo=owner/repo[,...]
    // POST /config?key=K   body={"watch":[...],"exclude":[...]}   整体覆盖
    // 也可用 X-Admin-Key 头代替 ?key=（网页管理页用这个，避免密钥出现在地址栏）
    if (path === 'config') {
      const K = env.ADMIN_KEY;
      const given = request.headers.get('x-admin-key') || url.searchParams.get('key') || '';
      if (!K || given !== K) {
        return new Response(JSON.stringify({ error: '需要 ADMIN_KEY' }), { status: 403, headers: cors });
      }

      let watch = await getWatch(env);
      let exclude = await getExclude(env);
      let feeds = await getFeeds(env);
      let proxy = normalizePrefix(await getProxy(env));
      let ttl = await getTtl(env);
      let sourceName = await getName(env);
      let sourceIcon = await getIcon(env);
      let prerelease = await getPrerelease(env);
      let backupOn = await getBackup(env);
      let autoProxy = await getAutoProxy(env);
      let proxyInSource = await getProxyInSource(env);
      let localize = await getLocalize(env);
      let sortMode = await getSort(env);
      const oldSortMode = sortMode;
      let backupChanged = false;
      let proxyInSourceChanged = false;
      let localizeChanged = false;
      let llmChanged = false;
      // 保存前先记下旧值，用于「只删真正变化的缓存」
      const oldWatch = [...watch];
      const oldExclude = [...exclude];
      const oldFeeds = [...feeds];
      const oldProxy = proxy;
      const oldName = sourceName;
      const oldIcon = sourceIcon;
      const oldPrerelease = prerelease;
      let imported = null;
      let op = url.searchParams.get('op') || 'list';

      if (request.method === 'POST') {
        // 网页管理页：整体提交，最省事也最不容易错位
        let body = {};
        try { body = await request.json(); } catch {}
        // 官方源发布配置（publishMode/publishRepo/publishPath/publishBranch/
        // publishGistId/publishToken）：传了哪个改哪个，publishToken 省略=不改、空串=清除。
        // 先校验保存，格式不对直接 400，别把其它配置改一半。
        if (['publishMode', 'publishRepo', 'publishPath', 'publishBranch', 'publishGistId', 'publishToken']
          .some((k) => body[k] !== undefined)) {
          try { await setPublishConfig(env, body); } catch (e) {
            return new Response(JSON.stringify({ error: String((e && e.message) || e) }), { status: 400, headers: cors });
          }
        }
        if (Array.isArray(body.watch)) watch = body.watch.map((s) => String(s).trim()).filter(Boolean);
        if (Array.isArray(body.exclude)) exclude = body.exclude.map((s) => String(s).trim()).filter(Boolean);
        if (Array.isArray(body.feeds)) feeds = body.feeds.map((s) => String(s).trim()).filter(Boolean);
        if (typeof body.proxy === 'string') proxy = normalizePrefix(body.proxy);
        // 主源缓存秒数：body.ttl 传数字或数字字符串
        if (body.ttl !== undefined && body.ttl !== null && body.ttl !== '') {
          const n = Number(body.ttl);
          if (Number.isFinite(n)) {
            await setTtl(env, n);
            ttl = await getTtl(env);
          }
        }
        // 源名称
        if (typeof body.name === 'string') {
          sourceName = await setName(env, body.name);
        }
        // 源图标地址（空字符串 = 恢复默认图标 /icon.png）
        if (typeof body.icon === 'string') {
          try { sourceIcon = await setIcon(env, body.icon); if (sourceIcon) await setUploadedIcon(env, null); } catch (e) {
            return new Response(JSON.stringify({ error: String((e && e.message) || e) }), { status: 400, headers: cors });
          }
        }
        // 源内排序方式
        if (body.sort === 'name' || body.sort === 'added') {
          sortMode = await setSort(env, body.sort);
        }
        // 是否包含预发布
        if (typeof body.prerelease === 'boolean') {
          prerelease = await setPrerelease(env, body.prerelease);
        }
        // 自动选择最快的镜像
        if (typeof body.autoProxy === 'boolean') {
          autoProxy = await setAutoProxy(env, body.autoProxy);
        }
        // 描述本地化（简体中文）
        if (typeof body.localize === 'boolean') {
          const was = localize;
          localize = await setLocalize(env, body.localize);
          if (was !== localize) localizeChanged = true;
        }
        // LLM 配置（{baseURL, model, apiKey}），apiKey 传 undefined = 不改
        if (body.llm && typeof body.llm === 'object') {
          await setLlm(env, body.llm);
          llmChanged = true;     // 换了模型/Key：重建一次，让译文按新配置重新生成
        }
        // 主源里是否使用镜像地址（iconURL 套镜像）
        if (typeof body.proxyInSource === 'boolean') {
          const was = proxyInSource;
          proxyInSource = await setProxyInSource(env, body.proxyInSource);
          if (was !== proxyInSource) proxyInSourceChanged = true;
        }
        // 是否备份 IPA（仅 Node 版有效）
        if (typeof body.backup === 'boolean') {
          const wasOn = backupOn;
          backupChanged = !!body.backup !== wasOn;
          backupOn = await setBackup(env, body.backup);
          // 刚打开：把现有源里的 App 补备份一遍（后台跑，不等）
          if (backupChanged && backupOn) {
            const sweep = rebuildOnce('backup:sweep', async () => {
              try {
                const raw = await env.CACHE.get(`src:main:${prerelease ? '1' : ''}`, null, { allowExpired: true });
                if (!raw) return;
                const parsed = JSON.parse(raw);
                if (parsed && Array.isArray(parsed.apps)) {
                  await scheduleBackups(env, ctx, parsed.apps, { proxy });
                }
              } catch (e) {
                console.warn('[备份] 补备份失败:', String((e && e.message) || e));
              }
            });
            try { ctx.waitUntil(sweep); } catch {}
          }
        }
        // GitHub token：传了就覆盖（空字符串 = 清除，回退到环境变量/匿名）
        // 前端永远不会拿回 token 本身，只拿得到状态
        if (typeof body.token === 'string') {
          await setToken(env, body.token);
          // 换 token 后单仓库缓存里的失败结果可能不该继续生效，
          // 但成功结果是真数据，没必要清。这里只清主源，让它尽快重算。
          try {
            await env.CACHE.delete(`src:main:${prerelease ? '1' : ''}`);
            await env.CACHE.delete(`src:main:${prerelease ? '1' : ''}:plain`);
          } catch {}
        }
        // 批量导入：body.text 是一段混合文本，自动拆成仓库 + 外部源
        if (typeof body.text === 'string' && body.text.trim()) {
          const parsed = parseImport(body.text);
          if (!body.replace) {
            watch = [...watch, ...parsed.repos];
            feeds = [...feeds, ...parsed.feeds];
          } else {
            watch = parsed.repos;
            feeds = parsed.feeds;
          }
          imported = { repos: parsed.repos.length, feeds: parsed.feeds.length, invalid: parsed.invalid };
        }
        watch = [...new Set(watch)];
        exclude = [...new Set(exclude)];
        feeds = [...new Set(feeds)];
        op = 'save';
      } else if (op !== 'list') {
        const items = (url.searchParams.get('repo') || '').split(',')
          .map((s) => s.trim()).filter(Boolean);
        if (op === 'add') watch = [...new Set([...watch, ...items])];
        if (op === 'del') watch = watch.filter((r) => !items.includes(r));
        if (op === 'set') watch = [...new Set(items)];
        if (op === 'exclude') exclude = [...new Set([...exclude, ...items])];
        if (op === 'unexclude') exclude = exclude.filter((r) => !items.includes(r));
        // 外部源：op=feed-add|feed-del，用 feed=<url> 传
        const feedUrl = url.searchParams.get('feed') || '';
        if (op === 'feed-add' && feedUrl) feeds = [...new Set([...feeds, feedUrl])];
        if (op === 'feed-del' && feedUrl) feeds = feeds.filter((f) => f !== feedUrl);
        // 镜像前缀：op=proxy&url=<前缀>（url 为空即关闭镜像）
        if (op === 'proxy') proxy = normalizePrefix(url.searchParams.get('url') || '');
        // 上移/下移：op=up|down&repo=a/b
        const one = items[0];
        if ((op === 'up' || op === 'down') && one) {
          const i = watch.indexOf(one);
          const j = op === 'up' ? i - 1 : i + 1;
          if (i >= 0 && j >= 0 && j < watch.length) {
            [watch[i], watch[j]] = [watch[j], watch[i]];
          }
        }
      }

      if (op !== 'list') {
        await setWatch(env, watch);
        await setExclude(env, exclude);
        await setFeeds(env, feeds);
        // 先存镜像前缀：下面的重建会读它，顺序反了就会用旧镜像重建
        await setProxy(env, proxy);
        // 精确清理：只删真正受影响的键，不再 list 全表。
        //
        // 为什么能这么省：
        //   - 主源缓存键里带完整仓库列表（src:<a,b,c>::feeds），列表一变键名就变，
        //     旧键自然不再被读到，靠 TTL 过期即可，不用主动删。
        //   - 单仓库缓存键是 repo:<owner/repo>:...，只有「被移除」或「被隐藏」的
        //     仓库需要删；其它仓库的缓存继续有效。
        //   - 外部源缓存键是 feed:<url>，只有被移除的才需要删。
        //
        // 免费版每天写入/删除/列出合计只有 1000 次，这样改一次配置通常只动 1~3 个键。
        // 镜像前缀只是服务端自己拉 GitHub 时用的加速（读 IPA / 合成图标 / 备份），
        // 不影响源里输出的地址（永远是 GitHub 原始地址），所以换镜像不需要清缓存、
        // 不需要重建源 —— 立刻生效，下次服务端拉数据就用新镜像了。
        const proxyChanged = oldProxy !== proxy;
        const removed = oldWatch.filter((r) => !watch.includes(r));
        const toDelete = [];

        for (const repo of removed) {
          // 仓库被移除：清掉它的单仓库缓存（两种模式 + 带不带 prerelease）
          toDelete.push(`repo:${repo}:md::v${MAX_VERSIONS}:s${CACHE_SCHEMA}`);
          toDelete.push(`repo:${repo}:plain::v${MAX_VERSIONS}:s${CACHE_SCHEMA}`);
          // 预发布开和关的两种键都删掉，避免切换开关后读到旧缓存
          for (const pre of ['', '1']) {
            toDelete.push(`repo:${repo}:md:${pre}:v${MAX_VERSIONS}:s${CACHE_SCHEMA}`);
            toDelete.push(`repo:${repo}:plain:${pre}:v${MAX_VERSIONS}:s${CACHE_SCHEMA}`);
          }
        }

        // 新被隐藏的仓库：源里不再输出它，但保留单仓库缓存，
        // 这样再「显示」回来时不用重新构建。
        for (const f of oldFeeds) {
          if (!feeds.includes(f)) toDelete.push(`feed:${f}`);
        }

        // 「主源里是否使用镜像地址」变了：单仓库缓存里的 iconURL 还是旧值，
        // 只能让它们全部失效（用 list 一次），重建时按新设置重新生成。
        if (proxyInSourceChanged && env.CACHE) {
          try {
            const all = await env.CACHE.list({ limit: 1000 });
            for (const k of all.keys) {
              if (k.name.startsWith('repo:')) toDelete.push(k.name);
            }
          } catch {}
        }

        if (toDelete.length) {
          await Promise.all(toDelete.map((k) => env.CACHE.delete(k).catch(() => {})));
        }

        // 这次改动有没有影响「源内容」？只换了镜像 / 自动镜像 / 备份 / TTL 之类的，
        // 源输出的内容完全没变 → 不需要重建源（也就看不到「保存后转圈重建」）。
        const contentChanged = proxyInSourceChanged || localizeChanged || (llmChanged && localize) || oldSortMode !== sortMode || JSON.stringify([oldWatch, oldExclude, oldFeeds, oldName, oldIcon, oldPrerelease])
          !== JSON.stringify([watch, exclude, feeds, sourceName, sourceIcon, prerelease]);
        const needRebuild = contentChanged || op !== 'save';

        // 重建主源并写回 —— 放后台做（不 await）。
        //
        // 添加新仓库时首次构建要拉 GitHub（10~60 秒），如果同步等，
        // 管理页的保存请求会一直挂着，浏览器/反向代理先超时就报「添加失败」，
        // 其实配置早保存好了（刷新列表能看到）。改成后台重建，请求立刻返回。
        const visible = watch.filter((r) => !exclude.includes(r));
        // 去重 key 必须和前台请求（GET /）算出来的完全一致，否则两个都会各自 build 一次；
        // 更糟的是：如果两个 key 不同，前台会 await 到一个「返回 undefined 的」Promise
        // （/config 的准备函数不返回 build 结果），于是 src._incomplete 直接抛 TypeError → 502。
        // 所以这里统一成与前台相同的 key 格式：`src:main:<pre>::<repos>|<feeds>|<name>|<pre?>`
        const fp = `${visible.join(',')}|${feeds.join(',')}|${sourceName}|${prerelease ? 1 : 0}`;
        const srcKeyForRebuild = `src:main:${prerelease ? '1' : ''}::${fp}`;
        const rebuild = needRebuild ? rebuildOnce(srcKeyForRebuild, async () => {
          try {
            const src = visible.length || feeds.length
              ? await build(visible, env, { proxy, ctx, publish: true })
              : null;
            if (src) {
              delete src._incomplete;
              const srcKey = `src:main:${prerelease ? '1' : ''}`;
              const payload = {
                ...src,
                _cfgRepos: visible.join(','),
                _cfgFeeds: feeds.length ? feeds.join(',') : '',
                _cfgName: sourceName,
                _cfgIcon: sourceIcon,
                _cfgSchema: CACHE_SCHEMA,
              };
              await env.CACHE.put(srcKey, JSON.stringify(payload, null, 2), { expirationTtl: ttl });
            } else {
              // 列表空了：把主源缓存清掉，避免返回旧的 App 列表
              await env.CACHE.delete(`src:main:${prerelease ? '1' : ''}`).catch(() => {});
              await env.CACHE.delete(`src:main:${prerelease ? '1' : ''}:plain`).catch(() => {});
            }
            return src;
          } catch {
            return null;
          }
        }) : null;
        try { if (rebuild) ctx.waitUntil(rebuild); } catch { /* 不支持 waitUntil 就让它自己跑完 */ }
      }
      return new Response(JSON.stringify({
        op, watch, exclude, feeds, proxy, ttl, name: sourceName, icon: sourceIcon, sort: sortMode,
        serverVersion: SERVER_VERSION, buildTime: BUILD_TIME,
        iconUploaded: !!(await getUploadedIcon(env)),
        iconUpdatedAt: (await getUploadedIcon(env))?.updatedAt || 0, prerelease,
        token: await getTokenStatus(env),
        defaults: DEFAULTS,
        backup: backupOn,
        autoProxy,
        proxyInSource,
        localize,
        llm: await getLlmStatus(env),
        // 官方源发布状态（publishMode/publishRepo/.../publishURL，Token 只回 set/hint）
        ...(await getPublishStatus(env)),
        backupAvailable: true,
        backupRoot: backupRoot(env || {}),
        // 管理页自身的版本（内容哈希）：前端据此发现「服务端更新了，该刷新页面」
        version: ADMIN_VERSION,
        // 主源缓存状态：给管理页显示「源是否新鲜」（/config 用 GET 时顺便算）
        ...(await mainCacheState(env, prerelease)),
        imported: imported || undefined,
      }, null, 2), { headers: cors });
    }

    try {
      // 单仓库预览：/owner/repo，也接受完整地址（/https://github.com/owner/repo 等）
      const repoParam = url.searchParams.get('repo');
      const m = parseRepo(repoParam ? decodeURIComponent(repoParam) : '') ||
                parseRepo(path) ||
                null;

      // 明显不是仓库的路径（favicon.ico / robots.txt / .png 等）：
      // 直接 404，不进构建流程，免得白白触发一次主源重建。
      // 只拦「带扩展名的单段路径」，避免误伤 owner/repo 这种正常请求。
      if (!repoParam && !m && path && !path.includes('/') && /\.[a-z0-9]{2,5}$/i.test(path)) {
        return new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store' } });
      }

      let repos, key;
      let srcMeta = null;
      // 主源缓存时间（管理页可调，默认 600 秒）
      const ttl = await getTtl(env);
      // 预发布开关（管理页可调）：会进缓存键，切换后旧缓存不会被读到
      const pre = (await getPrerelease(env)) ? '1' : '';
      const srcName = await getName(env);
      const plain = url.searchParams.get('plain') === '1';
      const mode = plain ? ':plain' : '';
      if (m) {
        repos = [`${m.owner}/${m.repo}`];
        key = `src:${repos[0]}:${pre}${mode}`;
      } else {
        repos = await getWatch(env);
        const ex = await getExclude(env);
        if (ex.length) repos = repos.filter((r) => !ex.includes(r));
        const feedList = await getFeeds(env);
        const hasFeeds = feedList.length > 0;

        if (!repos.length && !hasFeeds) {
          // 空列表也返回合法源（否则客户端添加会报错）
          const emptyIcon = (await getIcon(env)) || `${url.origin}/icon.png`;
          const empty = {
            name: srcName || 'My Source',
            identifier: await getSourceIdentifier(env),
            subtitle: '还没有添加仓库',
            description: '还没有添加仓库。到 /admin 页面用管理密钥登录后添加。',
            iconURL: emptyIcon,
            headerURL: emptyIcon,
            website: ALTBRIDGE_WEBSITE,
            tintColor: SOURCE_TINT_COLOR,
            featuredApps: [],
            apps: [],
            news: [],
          };
          return new Response(JSON.stringify(empty, null, 2), { headers: cors });
        }
        // 主源用**固定键**，键名不随列表变化：
        // 否则每改一次配置就多一个旧键，既占 KV 又要靠 TTL 慢慢清。
        // 内容里带上「这份缓存对应的配置」，读取时校验，不一致就当没命中。
        key = `src:main:${pre}${mode}`;
        srcMeta = { repos: repos.join(','), feeds: feedList.join(','), name: srcName, icon: await getIcon(env) };
      }

      const force = path === 'refresh';

      // 先把缓存读出来（哪怕已经过期）：
      // 过期时不要立刻阻塞地重建（冷启动要 10~40 秒），而是：
      //   1) 立刻返回旧内容（客户端秒开）
      //   2) 后台触发一次刷新，下次请求就是新的了
      // 这样「过一段时间」再打开源，也不用等。
      // 读缓存（允许过期）：新鲜的直接返回；过期的返回旧值 + 后台刷新
      let stale = null;
      let expired = false;
      if (env.CACHE && !force) {
        const hit = await env.CACHE.get(key, null, { allowExpired: true });
        if (hit) {
          try {
            const parsed = JSON.parse(hit);
            const ok = !srcMeta || (
              parsed._cfgRepos === srcMeta.repos &&
              parsed._cfgFeeds === srcMeta.feeds &&
              parsed._cfgName === srcMeta.name &&
              parsed._cfgSchema === CACHE_SCHEMA &&
              (parsed._cfgIcon || '') === srcMeta.icon
            );
            if (ok) {
              delete parsed._cfgRepos;
              delete parsed._cfgFeeds;
              delete parsed._cfgName;
              delete parsed._cfgIcon;
              delete parsed._cfgSchema;
              delete parsed.generatedAt;
              stale = parsed;
              expired = typeof env.CACHE.isExpired === 'function' ? env.CACHE.isExpired(key) : false;
            }
          } catch {}
        }
      }

      // 和 /config 的后台重建共用同一次构建（避免重复拉 GitHub）。
      // 去重 key 的构成要和 /config 那边一致，才能命中同一次重建。
      // 必须定义在 stale 分支之前：下面过期刷新里就要用它。
      const rebuildKey = srcMeta
        ? `${key}::${srcMeta.repos}|${srcMeta.feeds}|${srcMeta.name}|${pre ? 1 : 0}`
        : key;

      if (stale && !force) {
        // 过期了：不等重建，先把旧数据给客户端，后台补一份新的
        if (expired) {
          ctx.waitUntil((async () => {
            try {
              const fresh = await rebuildOnce(rebuildKey, () => build(repos, env, { plain, force: false, skipFeeds: !!m, ctx, publish: !m && !plain, previewRepo: m ? repos[0] : null }));
              delete fresh._incomplete;
              if (srcMeta) {
                fresh._cfgRepos = srcMeta.repos;
                fresh._cfgFeeds = srcMeta.feeds;
                fresh._cfgName = srcMeta.name;
                fresh._cfgIcon = srcMeta.icon;
                fresh._cfgSchema = CACHE_SCHEMA;
              }
              await env.CACHE.put(key, JSON.stringify(fresh, null, 2), { expirationTtl: ttl });
            } catch {}
          })());
        }
        return new Response(JSON.stringify(absolutizeIcons(stale, url.origin), null, 2), {
          headers: { ...cors, 'x-source-cache': expired ? 'STALE' : 'HIT' },
        });
      }

      let src = await rebuildOnce(rebuildKey, () => build(repos, env, { plain, force, skipFeeds: !!m, ctx, publish: !m && !plain, previewRepo: m ? repos[0] : null }));
      if (!src) {
        // 共用了一次失败的重建（/config 那边 catch 后返回 null）→ 自己再建一次
        src = await build(repos, env, { plain, force, skipFeeds: !!m, ctx, publish: !m && !plain, previewRepo: m ? repos[0] : null });
      }
      const incomplete = src._incomplete === true;
      delete src._incomplete;
      if (srcMeta) {
        src._cfgRepos = srcMeta.repos;
        src._cfgFeeds = srcMeta.feeds;
        src._cfgName = srcMeta.name;
        src._cfgIcon = srcMeta.icon;
        src._cfgSchema = CACHE_SCHEMA;
      }
      const body = JSON.stringify(src, null, 2);
      // 缓存里存的指纹字段不能返回给客户端
      const clientBody = JSON.stringify((() => {
        const c = { ...src };
        delete c._cfgRepos;
        delete c._cfgFeeds;
        delete c._cfgName;
        delete c._cfgIcon;
        delete c._cfgSchema;
        delete c.generatedAt;
        return absolutizeIcons(c, url.origin);
      })(), null, 2);
      // 不完整的结果不写缓存：下次请求会把漏掉的仓库补上
      if (env.CACHE && !incomplete) ctx.waitUntil(env.CACHE.put(key, body, { expirationTtl: ttl }));
      return new Response(clientBody, {
        headers: { ...cors, 'x-source-cache': incomplete ? 'PARTIAL' : (force ? 'REFRESH' : 'MISS') },
      });
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e && e.message || e) }, null, 2), { status: 502, headers: cors });
    }
  },
};
