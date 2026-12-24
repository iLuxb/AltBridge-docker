// src/publish.mjs — 「官方源发布」：把主源 JSON 清洗后推送到公开位置
//
// 可选功能，默认关闭。两种方式：
//   repo —— 用 GitHub Contents API 把 source.json 写进一个仓库（默认本仓库根目录），
//           订阅地址是 raw.githubusercontent.com 的直链。
//   gist —— 没有仓库时用：自动创建一个公开 Gist（文件 source.json），之后 PATCH 更新，
//           订阅地址用 Gist 文件的 raw_url。
//
// 为什么要清洗：主源是给局域网里自己用的，里面可能有
//   - 源图标 / 应用图标指向服务端自身或局域网地址（/icon.png、/icon/<repo>.png、192.168.x.x）
//   - 下载 / 图标地址套了 GitHub 镜像前缀（proxyInSource 打开时）
// 这些地址发到公网别人用不了，所以发布前统一换成公开地址 / 还原 GitHub 直连，
// 并去掉任何局域网 host 引用。
//
// 去重：清洗后的内容算 sha256，和上次成功发布时存的哈希（+ 发布目标）对比，
// 没变就不推，避免每 10 分钟重建一次就产生一个空 commit。
// generatedAt 不进发布内容，否则每次重建哈希都变，去重就失效了。
//
// 配置存 KV：
//   config:publish      JSON {mode, repo, path, branch, gistId, lastAt, lastResult,
//                             lastError, url, lastHash, lastTarget}
//   config:publishToken 发布用 Token 单独存，永远不回传前端（只给 set/hint 状态）

import { normalizePrefix } from './proxy.mjs';
import {
  normalizeAppForSource, pinAltBridgeFirst, featuredAppsFor, isOfficialPublishTarget,
  ALTBRIDGE_ICON_URL, ALTBRIDGE_HEADER_URL, ALTBRIDGE_WEBSITE,
  SOURCE_SUBTITLE, SOURCE_DESCRIPTION,
  SOURCE_TINT_COLOR, LEGACY_SOURCE_IDENTIFIER,
} from './source.mjs';
import { getSourceIdentifier } from './watch.mjs';

const PUBLISH_KEY = 'config:publish';
const PUBLISH_TOKEN_KEY = 'config:publishToken';

// 源图标缺失时回退到 Alxa 品牌默认图标（可自定义）；
// 不再假定发布仓库是 Alxa 仓库结构去拼图标路径。
const OFFICIAL_ICON = ALTBRIDGE_ICON_URL;

const DEFAULT_STATE = {
  mode: 'off',          // off | repo | gist
  repo: '',             // owner/repo（repo 方式）
  path: 'source.json',  // 仓库内文件路径（repo 方式）
  branch: 'main',       // 仓库分支（repo 方式）
  gistId: '',           // 自动创建后记住（gist 方式）
  lastAt: 0,            // 上次发布尝试时间（毫秒）
  lastResult: '',       // '' | ok | error
  lastError: '',
  url: '',              // 已发布的源地址（gist 的 raw_url；repo 方式可由配置推导）
  lastHash: '',         // 上次成功发布内容的 sha256
  lastTarget: '',       // 上次成功发布的目标指纹（换目标后即使内容没变也要重推）
};

async function readState(env) {
  const out = { ...DEFAULT_STATE };
  if (!env.CACHE) return out;
  try {
    const raw = await env.CACHE.get(PUBLISH_KEY);
    if (raw) {
      const j = JSON.parse(raw);
      if (j && typeof j === 'object') {
        for (const k of Object.keys(DEFAULT_STATE)) {
          if (j[k] !== undefined && j[k] !== null) out[k] = j[k];
        }
      }
    }
  } catch {}
  if (!['off', 'repo', 'gist'].includes(out.mode)) out.mode = 'off';
  out.path = String(out.path || 'source.json');
  out.branch = String(out.branch || 'main');
  return out;
}

async function writeState(env, state) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  await env.CACHE.put(PUBLISH_KEY, JSON.stringify(state));
}

async function getPublishToken(env) {
  if (!env.CACHE) return '';
  try {
    const v = await env.CACHE.get(PUBLISH_TOKEN_KEY);
    return v ? String(v).trim() : '';
  } catch { return ''; }
}

// repo 方式的公开源地址（配置齐了就能推导，不用等发布成功）
export function publishTargetUrl(state) {
  if (state.mode === 'repo' && state.repo) {
    const path = String(state.path || 'source.json').split('/').map(encodeURIComponent).join('/');
    const branch = String(state.branch || 'main').split('/').map(encodeURIComponent).join('/');
    return `https://raw.githubusercontent.com/${state.repo}/${branch}/${path}`;
  }
  return state.url || '';
}

// 给前端 / /config 的状态：扁平字段，Token 只给 set/hint，绝不回明文
export async function getPublishStatus(env) {
  const s = await readState(env);
  const t = await getPublishToken(env);
  return {
    publishMode: s.mode,
    publishRepo: s.repo,
    publishPath: s.path,
    publishBranch: s.branch,
    publishGistId: s.gistId,
    publishToken: {
      set: !!t,
      hint: t ? (t.length > 12 ? t.slice(0, 4) + '…' + t.slice(-4) : '••••') : '',
    },
    publishLastAt: s.lastAt || 0,
    publishLastResult: s.lastResult || '',
    publishLastError: s.lastError || '',
    publishURL: publishTargetUrl(s),
  };
}

function normalizeRepoInput(v) {
  let s = String(v || '').trim();
  s = s.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  return s;
}

// 保存发布配置。patch 用 /config 的字段名；只改传了的字段。
// publishToken：省略 = 不改，空字符串 = 清除（和现有 token 处理一致）。
// 校验不过直接抛 Error，调用方转成 400。
export async function setPublishConfig(env, patch) {
  const s = await readState(env);
  if (patch.publishMode !== undefined) {
    if (!['off', 'repo', 'gist'].includes(patch.publishMode)) {
      throw new Error('publishMode 只能是 off / repo / gist');
    }
    s.mode = patch.publishMode;
  }
  if (patch.publishRepo !== undefined) {
    const repo = normalizeRepoInput(patch.publishRepo);
    if (repo && !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
      throw new Error('发布仓库格式不对，应为 owner/repo');
    }
    s.repo = repo;
  }
  if (patch.publishPath !== undefined) {
    const p = String(patch.publishPath || '').trim().replace(/^\/+/, '') || 'source.json';
    if (p.includes('\\') || p.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
      throw new Error('发布路径不对（不要用 .. 或空目录段）');
    }
    s.path = p;
  }
  if (patch.publishBranch !== undefined) {
    const b = String(patch.publishBranch || '').trim() || 'main';
    if (/[\s~^:?*[\\]/.test(b) || b.includes('..') || b.startsWith('-') || b.startsWith('/') || b.endsWith('/')) {
      throw new Error('发布分支名不对');
    }
    s.branch = b;
  }
  if (patch.publishGistId !== undefined) {
    const id = String(patch.publishGistId || '').trim();
    if (id && !/^[A-Za-z0-9]+$/.test(id)) throw new Error('Gist ID 格式不对');
    if (id !== s.gistId) s.url = ''; // 换了 gist，旧 raw 地址作废
    s.gistId = id;
  }
  await writeState(env, s);
  if (typeof patch.publishToken === 'string') {
    const t = patch.publishToken.trim();
    if (!t) await env.CACHE.delete(PUBLISH_TOKEN_KEY);
    else await env.CACHE.put(PUBLISH_TOKEN_KEY, t);
  }
  return getPublishStatus(env);
}

// 配置是否够发布。返回错误文案（给用户看的），够了返回 null。
// mode=off 单独算「未启用」，调用方按需区分。
export function validatePublish(state, token) {
  if (state.mode === 'off') return '官方源发布未启用（先在管理页「官方源发布」里选择发布方式）';
  if (!token) return '还没有填写发布 Token';
  if (state.mode === 'repo' && !state.repo) return '还没有填写发布仓库（owner/repo）';
  return null;
}

export async function getPublishState(env) {
  const state = await readState(env);
  const token = await getPublishToken(env);
  return { state, token };
}

// ---------- 清洗 ----------

// 局域网 / 本机 host 判断：私有网段、回环、链路本地、.local 之类、单段主机名
export function isLanHost(hostname) {
  let h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (/\.(local|lan|home|internal|intranet|localdomain)$/.test(h)) return true;
  if (!h.includes('.') && !h.includes(':')) return true; // 单段主机名，如 nas / router
  if (h.includes(':')) { // IPv6
    return h === '::1' || h === '::' || /^fe[89ab]/.test(h) || /^f[cd]/.test(h);
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    // 形如 192.168.1.10.nip.io：IP 埋在子域名里也算局域网引用
    if (h.length > m[0].length) return isLanHost(m[0]);
    return false;
  }
  return false;
}

function isLanUrl(url) {
  try { return isLanHost(new URL(url).hostname); } catch { return false; }
}

// 去掉镜像前缀，还原 GitHub 直连。
// proxify 的拼法是「前缀 + 原始完整地址」，所以反向就是：
// 字符串里出现内嵌的 https://github.com/ 或 https://raw.githubusercontent.com/，
// 把它前面的镜像前缀切掉。已知当前镜像前缀时也直接按前缀切。
export function unproxify(text, proxy = '') {
  let s = String(text == null ? '' : text);
  const prefix = normalizePrefix(proxy);
  if (prefix && s.startsWith(prefix)) s = s.slice(prefix.length);
  s = s.replace(/https?:\/\/[^\s"'<>]*?(https:\/\/(?:github\.com|raw\.githubusercontent\.com)\/)/g,
    (whole, inner, offset) => {
      // 内嵌地址前面那截如果本身就是 github/raw 域名，说明不是镜像套的，不动
      const head = whole.slice(0, whole.length - inner.length);
      if (/^https?:\/\/(?:www\.)?(?:github\.com|raw\.githubusercontent\.com)\//i.test(head)) return whole;
      return inner;
    });
  // 镜像里套的是 http 版 github 地址时，上面只认 https；再兜一遍
  s = s.replace(/https?:\/\/[^\s"'<>]*?http:\/\/((?:github\.com|raw\.githubusercontent\.com)\/)/g, 'https://$1');
  return s;
}

const URL_KEYS = new Set([
  'iconURL', 'headerURL', 'downloadURL', 'sourceURL', 'screenshotURLs', 'screenshots',
  'webpage', 'url', 'website', 'homepage',
]);

function cleanString(s, key, proxy) {
  let out = unproxify(s, proxy);
  if (URL_KEYS.has(key)) {
    const v = out.trim();
    if (!v) return '';
    if (v.startsWith('/') || v.startsWith('./') || v.startsWith('../')) return ''; // 相对地址，公网用不了
    if (/^https?:\/\//i.test(v) && isLanUrl(v)) return '';
    return v;
  }
  // 普通文本（描述等）：把里面出现的局域网 URL 摘掉，其余原样
  out = out.replace(/https?:\/\/[^\s"'<>）)】]+/g, (u) => (isLanUrl(u) ? '' : u));
  return out;
}

function cleanValue(v, key, proxy) {
  if (typeof v === 'string') return cleanString(v, key, proxy);
  if (Array.isArray(v)) {
    const arr = v.map((x) => cleanValue(x, key, proxy));
    // 截图数组里被清洗掉的空串直接滤掉，别留空元素
    return (key === 'screenshotURLs' || key === 'screenshots') ? arr.filter(Boolean) : arr;
  }
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (k.startsWith('_')) continue; // _cfg* / _incomplete 等内部字段不外发
      out[k] = cleanValue(val, k, proxy);
    }
    return out;
  }
  return v;
}

// 把主源清洗成可公开发布的版本。state 决定源图标换成哪里的公开图标。
export function cleanSourceForPublish(source, state = {}, opts = {}) {
  const proxy = opts.proxy || '';
  const clone = JSON.parse(JSON.stringify(source || {}));
  // 合成图标的相对路径里带着 owner，先记下来，清洗后图标没了就用头像兜底
  const iconOwners = (Array.isArray(clone.apps) ? clone.apps : []).map((a) => {
    const m = String((a && a.iconURL) || '').match(/\/icon\/([^/]+)\/[^/]+\.png(?:[?#]|$)/i);
    return m ? decodeURIComponent(m[1]) : '';
  });

  const cleaned = cleanValue(clone, '', proxy);
  delete cleaned.generatedAt; // 见文件头：不进发布内容，哈希才稳定

  // ---- 发布版规范收敛（旧缓存里的源也在这里被纠正）----
  // description 里的错误清单（「暂不可用：…」）绝不进发布版
  if (typeof cleaned.description === 'string') {
    cleaned.description = cleaned.description.replace(/\s*\n\n暂不可用：[\s\S]*$/, '').trim();
  }
  if (!cleaned.description) cleaned.description = SOURCE_DESCRIPTION;
  if (!cleaned.subtitle) cleaned.subtitle = SOURCE_SUBTITLE;
  // 只有发布到官方仓库才填官方 website；别人自己的源不填官方品牌链接
  const officialTarget = isOfficialPublishTarget(state);
  if (!cleaned.website && officialTarget) cleaned.website = ALTBRIDGE_WEBSITE;
  if (!cleaned.tintColor) cleaned.tintColor = SOURCE_TINT_COLOR;
  if (!Array.isArray(cleaned.news)) cleaned.news = [];
  // identifier：旧版共用写死值换成按用户持久化的（opts.identifier 由发布流程传入）
  if ((!cleaned.identifier || cleaned.identifier === LEGACY_SOURCE_IDENTIFIER ||
       cleaned.identifier === LEGACY_SOURCE_IDENTIFIER + '.empty') && opts.identifier) {
    cleaned.identifier = opts.identifier;
  }

  // 源图标：相对地址 / 局域网 / 空 → Alxa 品牌默认图标（可自定义）。
  if (!cleaned.iconURL) cleaned.iconURL = OFFICIAL_ICON;

  // header 只在发布到官方仓库时填官方头图；非官方留空（或保留用户配置值）
  if (officialTarget && (!cleaned.headerURL || cleaned.headerURL === cleaned.iconURL)) {
    cleaned.headerURL = ALTBRIDGE_HEADER_URL;
  } else if (!officialTarget && cleaned.headerURL === cleaned.iconURL) {
    cleaned.headerURL = '';
  }

  if (Array.isArray(cleaned.apps)) {
    // category 小写枚举 / 截图双写 / appPermissions 结构 / 去 beta
    cleaned.apps.forEach((app) => normalizeAppForSource(app));
    cleaned.apps.forEach((app, i) => {
      if (!app || app.iconURL) return;
      let owner = iconOwners[i] || '';
      if (!owner) {
        const m = String(app.sourceURL || '').match(/^https:\/\/github\.com\/([^/]+)\//i);
        if (m) owner = m[1];
      }
      if (!owner && /^[A-Za-z0-9-]+$/.test(String(app.developerName || ''))) owner = app.developerName;
      app.iconURL = owner
        ? `https://avatars.githubusercontent.com/${encodeURIComponent(owner)}`
        : cleaned.iconURL;
    });
    // 置顶/精选第一只在发布到官方仓库时生效；自己的源按收录排序、
    // featuredApps 按最近更新。
    if (officialTarget) pinAltBridgeFirst(cleaned.apps);
    cleaned.featuredApps = featuredAppsFor(cleaned.apps, { pinAltBridge: officialTarget });
  } else {
    cleaned.apps = [];
    cleaned.featuredApps = [];
  }
  return cleaned;
}

// ---------- 发布 ----------

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function base64Utf8(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

async function ghApi(fetchImpl, token, method, url, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  let res;
  try {
    res = await fetchImpl(url, {
      method,
      signal: ctrl.signal,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'alxa-server',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (e) {
    throw new Error(`请求 GitHub 失败：${String((e && e.message) || e)}`);
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  const text = await res.text().catch(() => '');
  try { data = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, ok: res.ok, data, text };
}

function ghError(action, r, state) {
  const detail = (r.data && r.data.message) || r.text.slice(0, 160) || '';
  let hint = '';
  if (r.status === 401) hint = '（Token 无效或已过期）';
  else if (r.status === 403) hint = '（Token 权限不足或触发限额）';
  else if (r.status === 404 && state.mode === 'repo') hint = '（仓库/分支不存在，或 Token 对该仓库没有 Contents 读写权限）';
  else if (r.status === 422) hint = '（分支不存在或文件状态冲突，稍后重试）';
  return new Error(`${action}失败：GitHub ${r.status}${detail ? ` ${detail}` : ''}${hint}`);
}

async function pushToRepo(fetchImpl, state, token, content) {
  const path = state.path.split('/').map(encodeURIComponent).join('/');
  const api = `https://api.github.com/repos/${state.repo}/contents/${path}`;
  // 先 GET 拿现有文件 sha（更新必须带），404 = 新建
  const got = await ghApi(fetchImpl, token, 'GET', `${api}?ref=${encodeURIComponent(state.branch)}`);
  let sha = '';
  if (got.ok && got.data && got.data.sha) sha = got.data.sha;
  else if (got.status !== 404) throw ghError('读取发布文件', got, state);

  const put = await ghApi(fetchImpl, token, 'PUT', api, {
    message: 'source: update',
    content: base64Utf8(content),
    branch: state.branch,
    ...(sha ? { sha } : {}),
  });
  if (!put.ok) throw ghError('发布到仓库', put, state);
  return { url: publishTargetUrl(state) };
}

async function pushToGist(fetchImpl, state, token, content) {
  const files = { 'source.json': { content } };
  if (state.gistId) {
    const r = await ghApi(fetchImpl, token, 'PATCH', `https://api.github.com/gists/${encodeURIComponent(state.gistId)}`, { files });
    if (r.ok) {
      return { gistId: state.gistId, url: (r.data && r.data.files && r.data.files['source.json'] && r.data.files['source.json'].raw_url) || state.url || '' };
    }
    if (r.status !== 404) throw ghError('更新 Gist', r, state);
    // gist 被删了：落到下面重新创建一个，别让发布永久卡死
  }
  const r = await ghApi(fetchImpl, token, 'POST', 'https://api.github.com/gists', {
    description: 'Alxa source',
    public: true,
    files,
  });
  if (!r.ok) throw ghError('创建 Gist', r, state);
  const gistId = (r.data && r.data.id) || '';
  const url = (r.data && r.data.files && r.data.files['source.json'] && r.data.files['source.json'].raw_url) || '';
  if (!gistId) throw new Error('创建 Gist 失败：GitHub 没有返回 Gist ID');
  return { gistId, url };
}

function targetFingerprint(state) {
  return state.mode === 'repo'
    ? `repo|${state.repo}|${state.branch}|${state.path}`
    : `gist|${state.gistId || 'new'}`;
}

async function doPublish(env, source, opts) {
  const fetchImpl = opts.fetchImpl || fetch;
  const { state, token } = await getPublishState(env);
  if (state.mode === 'off') {
    return { ok: false, code: 'disabled', error: validatePublish(state, token) };
  }
  const invalid = validatePublish(state, token);
  if (invalid) {
    await writeState(env, { ...state, lastAt: Date.now(), lastResult: 'error', lastError: invalid }).catch(() => {});
    return { ok: false, code: 'config', error: invalid };
  }

  const cleaned = cleanSourceForPublish(source, state, {
    proxy: opts.proxy || '',
    identifier: await getSourceIdentifier(env),
  });
  const content = JSON.stringify(cleaned, null, 2) + '\n';
  const hash = await sha256Hex(content);
  const target = targetFingerprint(state);
  if (hash === state.lastHash && target === state.lastTarget) {
    // 内容和目标都没变：不推，也不改上次发布记录（lastAt 保持真正推送的那次）
    return { ok: true, skipped: true, url: publishTargetUrl(state) };
  }

  try {
    const pushed = state.mode === 'repo'
      ? await pushToRepo(fetchImpl, state, token, content)
      : await pushToGist(fetchImpl, state, token, content);
    const next = {
      ...state,
      gistId: pushed.gistId || state.gistId,
      url: pushed.url || state.url,
      lastAt: Date.now(),
      lastResult: 'ok',
      lastError: '',
      lastHash: hash,
      // gist 首次创建后 id 变了，指纹按新 id 存，下次才能命中去重
      lastTarget: targetFingerprint({ ...state, gistId: pushed.gistId || state.gistId }),
    };
    await writeState(env, next);
    return { ok: true, skipped: false, url: publishTargetUrl(next) };
  } catch (e) {
    const error = String((e && e.message) || e);
    await writeState(env, { ...state, lastAt: Date.now(), lastResult: 'error', lastError: error }).catch(() => {});
    return { ok: false, code: 'failed', error };
  }
}

// 串行化：自动发布（重建后）和手动发布撞在一起时排队，避免 Contents API sha 冲突。
// 永远不抛异常 —— 发布失败只记录，绝不影响源重建。
let publishChain = Promise.resolve();
export function publishSource(env, source, opts = {}) {
  const run = () => doPublish(env, source, opts).catch((e) => ({
    ok: false, code: 'failed', error: String((e && e.message) || e),
  }));
  const p = publishChain.then(run, run);
  publishChain = p.catch(() => {});
  return p;
}
