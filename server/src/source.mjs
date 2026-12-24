// src/source.mjs — GitHub Release → AltStore/SideStore 源数据构建
//
// 图标策略（2026-12-14 修复）：
//   线上版本的 build() 把 findIcon 整个删掉了（注释写着「不探测图标」），
//   导致所有 apps[].iconURL 为空，客户端只能显示占位图。
//   现在改为「仓库 owner 的头像」——只花 1 个子请求，且头像 URL 稳定，
//   同时也给 source 自身的 iconURL 设置了值。
//   取不到时回退到 repo owner 的 avatar_url，再不济回退到 GitHub 的
//   https://avatars.githubusercontent.com/<owner>（GitHub 会 302 到实际头像）。

import { readInfoPlist, readCentralDirectory, readEntryData, pickBundleIconEntry } from './ipa.mjs';
import { parsePlist, parsePlistDict } from './bplist.mjs';
import { parseXmlPlist } from './xmlplist.mjs';
import { normalizeMarkdown, toPlainText, toSubtitle, cleanMarkdown } from './desc.mjs';
import { pickAppName } from './appname.mjs';
import { resolveIcon, avatarFallback } from './icon.mjs';

const UA = { 'user-agent': 'gh-source/1.0' };

// ---------- 源生成规范（与客户端本地发布统一的字段集） ----------
// 只有发布目标是 Alxa 官方仓库时才置顶 Alxa / featuredApps 第一；
// 别人自己的源按其收录排序。源图标保留 Alxa 品牌默认（可自定义）。
export const ALTBRIDGE_REPO = 'iLuxb/Alxa';
export const ALTBRIDGE_BUNDLE_ID = 'app.altbridge.client';
export const ALTBRIDGE_ICON_URL = 'https://raw.githubusercontent.com/iLuxb/Alxa/main/client/ios/AltBridge/Assets.xcassets/AppIcon.appiconset/icon-light.png';
export const ALTBRIDGE_HEADER_URL = 'https://raw.githubusercontent.com/iLuxb/Alxa/main/source-header.png';
export const ALTBRIDGE_WEBSITE = 'https://alxa-store.pages.dev';
export const SOURCE_SUBTITLE = '由 Alxa 生成发布';
export const SOURCE_DESCRIPTION = '自动把 GitHub 上带 .ipa 的 Release 转成 AltStore / SideStore 源。';
export const SOURCE_TINT_COLOR = '1F6FEB';
// 旧版所有用户共用的写死 identifier；新版按用户持久化生成（见 watch.mjs getSourceIdentifier）
export const LEGACY_SOURCE_IDENTIFIER = 'io.github.gh-source';

// category 只输出小写枚举；枚举外的常见分类归到最接近的一项，不原样透传
const CATEGORY_ALIASES = {
  developer: 'developer', 'developer-tools': 'developer', devtools: 'developer', development: 'developer',
  entertainment: 'entertainment', music: 'entertainment', sports: 'entertainment', kids: 'entertainment', stickers: 'entertainment',
  game: 'games', games: 'games', gaming: 'games',
  lifestyle: 'lifestyle', health: 'lifestyle', 'health-&-fitness': 'lifestyle', medical: 'lifestyle',
  shopping: 'lifestyle', travel: 'lifestyle', 'food-&-drink': 'lifestyle',
  other: 'other', others: 'other', education: 'other', finance: 'other', news: 'other',
  reference: 'other', books: 'other', 'magazines-&-newspapers': 'other',
  'photo-video': 'photo-video', 'photo-&-video': 'photo-video', 'photos-&-video': 'photo-video',
  photo: 'photo-video', photos: 'photo-video', photography: 'photo-video', video: 'photo-video',
  graphics: 'photo-video', 'graphics-&-design': 'photo-video',
  social: 'social', 'social-networking': 'social',
  utilities: 'utilities', utility: 'utilities', productivity: 'utilities', tools: 'utilities',
  navigation: 'utilities', weather: 'utilities', business: 'utilities',
};

export function normalizeCategory(value, fallback = 'other') {
  const key = String(value || '').trim().toLowerCase().replace(/_/g, '-').replace(/\s+/g, '-');
  return CATEGORY_ALIASES[key] || CATEGORY_ALIASES[String(fallback || '').toLowerCase()] || 'other';
}

// 自有仓库的分类：优先看仓库 topics 里能对上枚举的词，没有就维持原来的 developer
function categoryForRepo(info) {
  const topics = Array.isArray(info && info.topics) ? info.topics : [];
  for (const t of topics) {
    const key = String(t || '').trim().toLowerCase().replace(/_/g, '-');
    if (CATEGORY_ALIASES[key]) return CATEGORY_ALIASES[key];
  }
  return 'developer';
}

// 只认官方仓库标识（iLuxb/Alxa 及旧名 iLuxb/AltBridge、isSuperman/AltBridge）或真实 Bundle ID；
// 同名 / fork 的应用不算官方，不改其开发者、图标、链接与排序。
export function isAltBridgeApp(app, repo) {
  const r = String(repo || (app && app._repo) || '').toLowerCase();
  if (r === 'iluxb/alxa' || r === 'iluxb/altbridge' || r === 'isuperman/altbridge') return true;
  if (app && app.bundleIdentifier === ALTBRIDGE_BUNDLE_ID) return true;
  const m = String((app && app.sourceURL) || '').match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/#?]+)/i);
  return !!(m && ['iluxb', 'isuperman'].includes(m[1].toLowerCase()) &&
      ['alxa', 'altbridge'].includes(m[2].replace(/\.git$/i, '').toLowerCase()));
}

// 发布目标是不是 Alxa 官方仓库（repo 方式且目标为 iLuxb/Alxa 或旧名）
export function isOfficialPublishTarget(state) {
  if (!state || state.mode !== 'repo') return false;
  const r = String(state.repo || '').trim().toLowerCase().replace(/\.git$/, '');
  return r === 'iluxb/alxa' || r === 'iluxb/altbridge' || r === 'isuperman/altbridge';
}

// Alxa 置顶，其余保持原有相对顺序（稳定分区，不打乱用户选的排序）
export function pinAltBridgeFirst(apps) {
  if (!Array.isArray(apps)) return apps;
  const idx = apps.findIndex((a) => isAltBridgeApp(a));
  if (idx > 0) {
    const [alt] = apps.splice(idx, 1);
    apps.unshift(alt);
  }
  return apps;
}

function appVersionDate(app) {
  const raw = (app && (app.versionDate ||
    (Array.isArray(app.versions) && app.versions[0] && app.versions[0].date))) || '';
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : 0;
}

// featuredApps：按最近更新补齐到 5 个（bundleIdentifier 数组）；
// 仅 opts.pinAltBridge（发布到官方仓库）时 Alxa 第一。
export function featuredAppsFor(apps, opts = {}) {
  const list = Array.isArray(apps) ? apps.filter((a) => a && a.bundleIdentifier) : [];
  const alt = opts.pinAltBridge ? list.find((a) => isAltBridgeApp(a)) : null;
  const rest = list
    .filter((a) => a !== alt)
    .map((a, i) => ({ a, i, t: appVersionDate(a) }))
    .sort((x, y) => y.t - x.t || x.i - y.i)
    .map((x) => x.a);
  const out = [];
  for (const a of [...(alt ? [alt] : []), ...rest]) {
    if (!out.includes(a.bundleIdentifier)) out.push(a.bundleIdentifier);
    if (out.length >= 5) break;
  }
  return out;
}

// 截图双写：screenshots 与 screenshotURLs 同一份列表（两种客户端读法都照顾到）。
// 输入兼容数组 / {iphone:[],ipad:[]} / 单字符串 / [{imageURL}] 几种写法。
export function normalizeScreenshots(app) {
  const shots = [];
  const push = (v) => {
    const url = typeof v === 'string' ? v.trim()
      : (v && typeof v === 'object' ? String(v.imageURL || v.url || '').trim() : '');
    if (url && !shots.includes(url)) shots.push(url);
  };
  const collect = (v) => {
    if (Array.isArray(v)) v.forEach(push);
    else if (v && typeof v === 'object') { collect(v.iphone); collect(v.ipad); }
    else push(v);
  };
  if (app && typeof app === 'object') {
    collect(app.screenshotURLs);
    collect(app.screenshots);
    app.screenshots = [...shots];
    app.screenshotURLs = [...shots];
  }
  return shots;
}

// appPermissions 固定结构：{ entitlements: [键名...], privacy: { NS...UsageDescription: 文案 } }
// 拿不到数据时也是这个空结构，不省略字段、不写 null。
export function normalizeAppPermissions(value) {
  const entitlements = [];
  const privacy = {};
  if (value && typeof value === 'object') {
    if (Array.isArray(value.entitlements)) {
      for (const e of value.entitlements) {
        const k = String(e || '').trim();
        if (k && !entitlements.includes(k)) entitlements.push(k);
      }
    }
    if (value.privacy && typeof value.privacy === 'object' && !Array.isArray(value.privacy)) {
      for (const [k, v] of Object.entries(value.privacy)) {
        if (typeof v === 'string' && v.trim()) privacy[k] = v;
      }
    }
  }
  return { entitlements, privacy };
}

// 把一个 app 对象收敛到生成规范：category 小写枚举、截图双写、appPermissions 结构、
// 去掉非标准 beta（客户端无依赖；sourceURL 是客户端识别仓库/来源链接的依据，保留，
// 与客户端本地生成 ABLocalSource 的写法一致）。
export function normalizeAppForSource(app) {
  if (!app || typeof app !== 'object') return app;
  app.category = normalizeCategory(app.category, 'other');
  normalizeScreenshots(app);
  app.appPermissions = normalizeAppPermissions(app.appPermissions);
  delete app.beta;
  if (Array.isArray(app.versions)) {
    for (const v of app.versions) {
      if (!v || typeof v !== 'object') continue;
      delete v.beta;
      for (const k of ['marketingVersion', 'maxOSVersion']) {
        if (v[k] != null && String(v[k]).trim()) v[k] = String(v[k]).trim();
        else delete v[k];
      }
    }
  }
  return app;
}

// Info.plist 里的隐私用途说明 → appPermissions.privacy
function privacyPermissionsFromInfo(meta) {
  const privacy = {};
  if (meta && typeof meta === 'object') {
    for (const [k, v] of Object.entries(meta)) {
      if (/^NS[A-Za-z]+UsageDescription$/.test(k) && typeof v === 'string' && v.trim()) {
        privacy[k] = v;
      }
    }
  }
  return privacy;
}

// provisioning 自带、与 App 能力无关的键，不进 appPermissions.entitlements
const ENTITLEMENT_NOISE = new Set([
  'application-identifier',
  'com.apple.developer.team-identifier',
  'get-task-allow',
  'beta-reports-active',
]);

function entitlementKeys(dict) {
  if (!dict || typeof dict !== 'object') return [];
  return Object.keys(dict).filter((k) => {
    if (ENTITLEMENT_NOISE.has(k)) return false;
    const v = dict[k];
    if (v === false || v === '' || v == null) return false;
    if (Array.isArray(v) && !v.length) return false;
    return true;
  });
}

// 从 IPA 里读 entitlements 键名：优先 embedded.mobileprovision 里的 Entitlements 字典，
// 其次包内 *.entitlements 文件。未签名包可能两者都没有 → 返回空数组（结构仍完整）。
async function entitlementKeysFromIpa(url, token, entries, proxy) {
  try {
    const prov = (entries || []).find((e) =>
      /^Payload\/[^/]+\.app\/embedded\.mobileprovision$/i.test(e.name) &&
      e.csize > 0 && e.csize < 1024 * 1024);
    if (prov) {
      const data = await readEntryData(url, ghHeaders(token), prov, proxy);
      const text = new TextDecoder('iso-8859-1').decode(data);
      const start = text.indexOf('<?xml');
      const end = text.indexOf('</plist>');
      if (start >= 0 && end > start) {
        const dict = parseXmlPlist(text.slice(start, end + '</plist>'.length));
        const keys = entitlementKeys(dict && dict.Entitlements);
        if (keys.length) return keys;
      }
    }
    const ent = (entries || []).find((e) =>
      /^Payload\/[^/]+\.app\/[^/]+\.entitlements$/i.test(e.name) &&
      e.csize > 0 && e.csize < 1024 * 1024);
    if (ent) {
      const data = await readEntryData(url, ghHeaders(token), ent, proxy);
      return entitlementKeys(await parsePlistDict(data));
    }
  } catch (e) {
    console.warn('[buildApp] 读 entitlements 失败:', String((e && e.message) || e));
  }
  return [];
}

// 没有持久化存储时的兜底 identifier：进程内生成一次并复用（正式路径走 watch.mjs 的 KV 持久化）
let fallbackIdentifier = '';
export function fallbackSourceIdentifier() {
  if (!fallbackIdentifier) {
    const uuid = globalThis.crypto && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
          const r = Math.floor(Math.random() * 16);
          return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
        });
    fallbackIdentifier = `app.altbridge.server.${uuid}`;
  }
  return fallbackIdentifier;
}


function ghHeaders(token) {
  const h = { ...UA, accept: 'application/vnd.github+json' };
  if (token) h.authorization = `bearer ${token}`;
  return h;
}

// 带 reason 的失败：让调用方决定能不能写负缓存
function fail(reason, message) {
  const e = new Error(message || reason);
  e.reason = reason;
  throw e;
}

// 单次请求超时。GitHub 偶尔会卡住连接，不设超时会一直挂着（实测单仓库能拖到 80+ 秒）
const GH_TIMEOUT = 15000;
// 重试次数：遇到网络错误 / 5xx / 429 时最多再试这么多次
const GH_RETRIES = 2;

async function fetchWithTimeout(url, init, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function ghJson(url, token) {
  let lastErr;
  for (let attempt = 0; attempt <= GH_RETRIES; attempt++) {
    try {
      const r = await fetchWithTimeout(url, { headers: ghHeaders(token) }, GH_TIMEOUT);
      // 404 是永久错误（仓库不存在），重试也没用
      if (r.status === 404) throw new Error(`GitHub 404 ${url}`);
      if (r.ok) return r.json();
      // 5xx / 429 可以重试；其它 4xx 直接失败
      if (!(r.status >= 500 || r.status === 429)) throw new Error(`GitHub ${r.status} ${url}`);
      lastErr = new Error(`GitHub ${r.status} ${url}`);
    } catch (e) {
      lastErr = e;
      if (/GitHub 40[0-9]/.test(String(e && e.message))) throw e;
    }
    // 指数退避：0.4s, 1.2s
    await new Promise((r) => setTimeout(r, 400 * Math.pow(3, attempt)));
  }
  throw lastErr || new Error(`GitHub 请求失败 ${url}`);
}

// ---------- 图标 ----------
// 具体解析逻辑在 src/icon.mjs。这里保留两个薄封装，
// 兼容 app.mjs 的调用点与「不需要网络」的兜底场景。

/** owner 头像（会发 1 个请求，失败自动回退无请求版本） */
export async function findIcon(repo, token) {
  return (await resolveIcon({ repo, token }))?.url || null;
}

/** 不带网络请求的兜底头像（用于缓存命中、空列表等场景） */
export function fallbackIcon(repo) {
  return avatarFallback(repo);
}

// ---------- 来源 ----------
// 描述末尾统一追加「来源：...」一行，客户端里一眼能看出这个 App 是从哪来的。
//   - 自有仓库：GitHub 仓库地址
//   - 外部源：由 mergeFeeds 打戳（见 src/feeds.mjs），这里不重复处理
export function repoSource(repo) {
  return `https://github.com/${repo}`;
}

export function appendSource(text, source) {
  const body = String(text == null ? '' : text).trim();
  const tail = `来源：${source}`;
  if (!body) return tail;
  if (body.includes(tail)) return body;
  return `${body}\n\n${tail}`;
}

// ---------- 版本说明 ----------

function versionDescription(releaseBody, appName, plain) {
  const raw = String(releaseBody || '').trim();
  if (!raw) return `${appName} 新版本已发布。`;
  // 统一整理：去掉标题 #、引用 >、alert、分割线、代码围栏、HTML 标签、图片、链接语法等
  // （Release 正文是作者随手写的 Markdown，在客户端里原样显示很乱）
  const cleaned = cleanMarkdown(raw).trim() || toPlainText(raw) || '';
  if (!cleaned) return `${appName} 新版本已发布。`;
  return cleaned;
}

// ---------- 单个应用 ----------

/**
 * 副标题。客户端会同时显示 subtitle 和 localizedDescription，
 * 两段内容完全一样时用户会看到「简介说了两遍」。
 *
 * 所以：描述够长（>70 字）→ 取第一句当副标题；
 *      描述本身就很短 → 副标题改用开发者/仓库信息，避免和正文撞车。
 */
function subtitleOf(summary, name, owner) {
  const full = toPlainText(normalizeMarkdown(summary));
  if (full.length > 70) {
    const sub = toSubtitle(summary, '');
    // 截短后如果仍然和正文一样（极少见），也走下面的兜底
    if (sub && sub !== full) return sub;
  }
  return `${name} · by ${owner}`;
}

/**
 * 把一个 GitHub 仓库的 Releases 转成一个 AltStore app 对象。
 * 返回 null 表示「这个仓库里没有任何可安装的 .ipa」。
 */
export async function buildApp(repo, opts = {}) {
  const { token, plain = false, prerelease = false, maxVersions = 3, icon = null, proxy = '', proxyInSource = false, saveComposedIcon = null, cachedComposedIcon = '' } = opts;

  let info;
  try {
    info = await ghJson(`https://api.github.com/repos/${repo}`, token);
  } catch (e) {
    // 404 = 仓库不存在（永久）；其它（限流/网络）= 瞬时
    const permanent = /GitHub 404/.test(String(e && e.message));
    fail(permanent ? 'no-repo' : 'read-error', String((e && e.message) || e));
  }
  if (info && info.private) {
    // 私有仓库：客户端下载拿不到鉴权，无法分发（永久）
    fail('private', '私有仓库无法分发');
  }

  let releases;
  try {
    releases = await ghJson(`https://api.github.com/repos/${repo}/releases?per_page=30`, token);
  } catch (e) {
    fail('read-error', String((e && e.message) || e));   // 瞬时
  }
  if (!Array.isArray(releases) || !releases.length) fail('no-ipa', '仓库没有任何 Release');

  const list = releases.filter((r) => prerelease || !r.prerelease);

  const versions = [];
  let firstMeta = null;        // 最新版 Info.plist（appPermissions.privacy 用）
  let firstEntitlements = [];  // 最新版 IPA 的 entitlements 键名
  let firstIpa = null; // 最新 IPA 的中央目录，图标兜底提取用
  let hasIpaAsset = false;   // 有 .ipa 资产
  let readFailed = 0;        // 有 ipa 但读 Info.plist 失败（瞬时原因）
  let lastReadError = '';     // 最近一次失败原因（给用户看）

  for (const rel of list) {
    if (versions.length >= maxVersions) break;
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const ipa = assets.find((a) => /\.ipa$/i.test(a.name || ''));
    if (!ipa) continue;
    hasIpaAsset = true;

    let meta = null;
    try {
      // 中央目录只读一次：Info.plist 和图标共用
      const entries = await readCentralDirectory(ipa.browser_download_url, ghHeaders(token), ipa.size, proxy);
      if (!firstIpa) firstIpa = { url: ipa.browser_download_url, entries };
      const got = await readInfoPlist(ipa.browser_download_url, ghHeaders(token), ipa.size, entries, proxy);
      const parsed = await parsePlist(got.data);
      const dict = Array.isArray(parsed) ? parsed[0] : parsed;
      if (dict && typeof dict === 'object') {
        meta = { ...dict, bundleIdentifier: dict.CFBundleIdentifier };
      }
    } catch (e) {
      // 别静默吞掉：上次 XML plist 的问题就是被这里吞了，只看到「IPA 读取失败」
      lastReadError = String((e && e.message) || e);
      console.warn(`[buildApp] ${repo} 读 Info.plist 失败:`, lastReadError);
      meta = null;
    }
    if (!meta || !meta.bundleIdentifier) {
      readFailed++;
      // 最新那个 release 读失败时**不要**悄悄退到旧版本（否则客户端拿到的是过期版，
      // 还以为是新的）。直接报错，让这次构建失败；下次重试还会再试最新的。
      if (!versions.length) {
        console.warn(`[buildApp] ${repo} 最新 Release(${rel.tag_name}) 的 IPA 读不了，放弃回退旧版`);
        break;
      }
      continue;
    }

    if (!versions.length) {
      // appPermissions 只认最新版：隐私文案来自 Info.plist，entitlements 来自 IPA 本体
      firstMeta = meta;
      firstEntitlements = await entitlementKeysFromIpa(
        ipa.browser_download_url, token, firstIpa ? firstIpa.entries : [], proxy);
    }

    // sha256：GitHub 的 Release asset 现在直接带 digest（"sha256:..."），
    // 不用下载就能拿到。客户端可用它校验完整性，备份时也能拿来核对。
    const sha256 = String(ipa.digest || '').replace(/^sha256:/i, '').trim().toLowerCase();

    const marketingVersion = String(meta.CFBundleShortVersionString || '').trim();
    const maxOSVersion = String(
      meta.MaximumOSVersion || meta.MaxOSVersion || meta.LSMaximumSystemVersion || '').trim();
    versions.push({
      bundleIdentifier: meta.bundleIdentifier,
      // 这个版本 IPA 里的显示名（上面 name 会用它）
      name: String(meta.CFBundleDisplayName || meta.CFBundleName || '').trim(),
      // Release 产物文件名：拿不到上面的名字时，从它清理出 App 名
      assetName: ipa.name || '',
      version: marketingVersion || rel.tag_name || '1.0',
      // marketingVersion = CFBundleShortVersionString（对外版本号），拿得到才写
      ...(marketingVersion ? { marketingVersion } : {}),
      buildVersion: meta.CFBundleVersion || '1',
      date: rel.published_at || rel.created_at || new Date().toISOString(),
      downloadURL: ipa.browser_download_url,
      size: ipa.size,
      ...(sha256 ? { sha256 } : {}),
      minOSVersion: meta.MinimumOSVersion || meta.LSMinimumSystemVersion || '15.0',
      // maxOSVersion：Info.plist 一般没有这个键，写了才生成，不编造
      ...(maxOSVersion ? { maxOSVersion } : {}),
      // 更新日志（版本描述）不加「来源」—— 来源只在应用描述 localizedDescription 里出现一次，
      // 客户端会把两段都显示出来，加两处会看到两条「来源：…」
      localizedDescription: versionDescription(rel.body, meta.CFBundleDisplayName || info.name || repo, plain),
    });
  }

  if (!versions.length) {
    // 有 ipa 却读不出来 = 瞬时；压根没有 ipa = 永久
    const reason = hasIpaAsset && readFailed > 0 ? 'read-error' : 'no-ipa';
    fail(reason, reason === 'no-ipa'
      ? 'Release 里没有 .ipa'
      : ('IPA 读取失败' + (lastReadError ? `：${lastReadError.slice(0, 120)}` : '')));
  }

  const first = versions[0];
  // bundleIdentifier / name 都只在干活时用，不该出现在 versions 里
  const bundleIdentifier = first.bundleIdentifier;
  // 显示名**以 Release 里 IPA 的名称为准**（CFBundleDisplayName → CFBundleName），
  // 仓库名只是兜底 —— 两者常常不一样（helix 仓库里是 Helix，
  // LiveContainer-Ultimate 仓库里是 LiveContainer）。
  // IPA 名字若带构建后缀（Onsite / Test / Debug…），由 pickAppName 剥掉。
  const ipaName = String(first.name || '').trim();
  // Release 产物文件名（没拿到 IPA 内应用名时，从它推）
  const assetName = String(first.assetName || '').trim();
  versions.forEach((v) => { delete v.bundleIdentifier; delete v.name; delete v.assetName; });
  const name = pickAppName(ipaName, assetName, info.name, repo);

  // 图标：仓库源码里的 AppIcon（找不到就用 owner 头像）
  // 调用方传了 icon 就直接用，省掉一次探测
  let iconURL = icon;
  let screenshots = Array.isArray(opts.screenshots) ? opts.screenshots : [];
  if (!iconURL) {
    const resolved = await resolveIcon({
      repo,
      token,
      branch: info && info.default_branch,
      appName: name,
      proxy,
      proxyInSource,
      saveComposed: saveComposedIcon,
      cachedComposedUrl: cachedComposedIcon,
    });
    iconURL = resolved.url;
    if (Array.isArray(resolved.screenshots) && resolved.screenshots.length) {
      screenshots = resolved.screenshots;
    }
    // 仓库里找不到图标时，最后从 IPA 本体提取散装 AppIcon（标准 PNG 才用，
    // CgBI 私有格式客户端解不了就放弃），存到服务端 /icon/<repo>.png
    if (resolved.source === 'avatar' && saveComposedIcon && firstIpa) {
      try {
        const entry = pickBundleIconEntry(firstIpa.entries);
        if (entry && entry.csize > 0 && entry.csize < 2 * 1024 * 1024) {
          const data = await readEntryData(firstIpa.url, ghHeaders(token), entry, proxy);
          const isPng = data.length > 16 && data[0] === 0x89 && data[1] === 0x50;
          const isCgBI = isPng && String.fromCharCode(data[12], data[13], data[14], data[15]) === 'CgBI';
          if (isPng && !isCgBI) {
            const saved = await saveComposedIcon(repo, data);
            if (saved) iconURL = saved;
          }
        }
      } catch (e) {
        console.warn(`[buildApp] ${repo} IPA 图标提取失败:`, String((e && e.message) || e));
      }
    }
  }
  if (!iconURL) iconURL = avatarFallback(repo) || '';

  const summary = String(info.description || '').trim();
  const fallback = `${name} —— 来自 ${repo} 的 GitHub Release`;
  const owner = info.owner && info.owner.login ? info.owner.login : repo.split('/')[0];

  // 副标题和简介必须是不同的东西，否则客户端会把同一段话显示两遍：
  //   subtitle          → 一句话，取描述的第一句，截到 60 字左右
  //   localizedDescription → 完整描述（仓库 About 原文）
  // 来源：固定放在描述最后（仓库地址）
  const sourceURL = repoSource(repo);
  const app = {
    name,
    bundleIdentifier,
    developerName: owner,
    // 描述本身很短时，副标题再抄一遍就等于重复显示 —— 改用开发者信息
    subtitle: subtitleOf(summary, name, owner),
    localizedDescription: appendSource(cleanMarkdown(summary || fallback), sourceURL),
    iconURL,
    tintColor: SOURCE_TINT_COLOR,
    category: categoryForRepo(info),
    screenshots: [...screenshots],
    screenshotURLs: [...screenshots],
    appPermissions: {
      entitlements: firstEntitlements,
      privacy: privacyPermissionsFromInfo(firstMeta),
    },
    versions,
    // 顶层字段对齐最新版本，方便客户端显示
    version: first.version,
    versionDate: first.date,
    versionDescription: first.localizedDescription,
    downloadURL: first.downloadURL,
    size: first.size,
    sourceURL,
  };

  // bundleIdentifier 只会来自 Info.plist
  return normalizeAppForSource(app);
}

// ---------- 整个源 ----------

export async function buildSource(repos, opts = {}) {
  const { token, icons = {}, sourceName, prerelease = false, plain = false, maxVersions = 3,
    identifier = '', iconURL = '', headerURL = '', website = '' } = opts;

  const apps = [];
  const errors = [];

  // 并行但限流，避免一次打爆 GitHub 配额
  const queue = repos.slice();
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) {
      const repo = queue.shift();
      try {
        const app = await buildApp(repo, {
          token,
          plain,
          prerelease,
          maxVersions,
          icon: icons[repo] || null,
        });
        if (app) {
          app._repo = repo;
          apps.push(app);
        } else {
          errors.push({ repo, error: '这个仓库的 Release 里没有带 Info.plist 的 .ipa' });
        }
      } catch (e) {
        errors.push({ repo, error: String((e && e.message) || e) });
      }
    }
  });
  await Promise.all(workers);

  // 保持 WATCH 里的顺序（并行构建会打乱）
  const order = new Map(repos.map((r, i) => [r, i]));
  apps.sort((a, b) => {
    const ai = order.get(a._repo) ?? 1e9;
    const bi = order.get(b._repo) ?? 1e9;
    return ai - bi;
  });
  apps.forEach((a) => { normalizeAppForSource(a); });
  // 主源是用户自己的源：按 WATCH 顺序，不置顶 Alxa；
  // 置顶只在发布到官方仓库时由 cleanSourceForPublish 做。
  apps.forEach((a) => delete a._repo);
  // 错误清单只进日志，不进源 description（发布版更不能带）
  if (errors.length) {
    console.warn('[buildSource] 暂不可用:', errors.map((e) => `${e.repo}（${e.error}）`).join('；'));
  }

  const srcIcon = iconURL || ALTBRIDGE_ICON_URL;
  const src = {
    name: sourceName || 'My Apps',
    identifier: identifier || fallbackSourceIdentifier(),
    subtitle: SOURCE_SUBTITLE,
    description: SOURCE_DESCRIPTION,
    iconURL: srcIcon,
    // header/website 不默认填官方品牌：用户自己的源留空或用其配置值
    headerURL: headerURL || '',
    website: website || '',
    tintColor: SOURCE_TINT_COLOR,
    featuredApps: featuredAppsFor(apps),
    apps,
    news: [],
  };
  return src;
}
