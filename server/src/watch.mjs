// watch.mjs — WATCH 列表的读写（三种粒度，越靠前优先级越高）
//
// 1) KV 键 `config:watch`    —— 运行时覆盖，改完立刻生效，无需重新部署
// 2) 环境变量 WATCH          —— 部署时绑定
// 3) 默认值                  —— 都没有时用的示例
//
// 另外支持「单仓库黑名单」KV 键 `config:exclude`，
// 这样即使 WATCH 里有它，也照样不出现。

// 所有默认值集中在这里，改一处即可（改完要重新部署/重建镜像）
const DEFAULTS = {
  name: 'My Apps',       // 源名称
  icon: '',              // 源图标地址（空 = 用本站默认图标 /icon.png）
  ttl: 600,              // 主源缓存秒数（10 分钟）
  prerelease: false,     // 是否包含预发布版本
  proxy: '',             // GitHub 镜像前缀（空 = 直连）
  backup: false,         // 是否把 IPA 备份到本地磁盘（仅 Docker/Node 版有效）
  autoProxy: false,      // 自动选择最快的 GitHub 镜像
  proxyInSource: false,  // 主源里的地址（iconURL）是否也套镜像；默认用 GitHub 原始地址
  localize: false,       // 是否把英文描述/更新日志翻成简体中文（需要配 LLM）
  watch: [],             // 初始仓库列表
  sort: 'name',          // 源内应用排序：name=按名称升序（默认），added=按添加时间
  publishMode: 'off',    // 官方源发布：off=关（默认）/ repo=推到仓库 / gist=推到 Gist，见 src/publish.mjs
  publishPath: 'source.json', // repo 方式的文件路径
  publishBranch: 'main',      // repo 方式的分支
};
// 允许范围：太短会疯狂打 GitHub API，太长客户端永远看不到更新
const MIN_TTL = 30;
const MAX_TTL = 86400;

const CACHE_KEY = 'config:watch';
const EXCLUDE_KEY = 'config:exclude';
// 外部源：直接引用别人已经做好的 apps.json，不做任何解析，原样合并
const FEEDS_KEY = 'config:feeds';
// GitHub 镜像加速前缀，如 https://ghproxy.net/ （空 = 不使用镜像）
const PROXY_KEY = 'config:proxy';
// 主源缓存时间（秒）。0 或空 = 用默认 600 秒
const TTL_KEY = 'config:ttl';
// 源名称（显示在 AltStore 里的标题）
const NAME_KEY = 'config:name';
// 源图标地址（空 = 默认图标 /icon.png）
const ICON_KEY = 'config:icon';
// 是否包含预发布版本（'1' = 包含）
const PRERELEASE_KEY = 'config:prerelease';
// GitHub token（明文存在 DATA_DIR 下的 KV 文件里）
// 注意：这个值永远不返回给前端，管理页只看得到「已设置 / 未设置」
const TOKEN_KEY = 'config:token';
// 是否备份 IPA（'1' = 开）。需要本地磁盘
const BACKUP_KEY = 'config:backup';
// 自动选择最快的镜像（'1' = 开）。开着时定时测速会按结果切换 config:proxy
const AUTO_PROXY_KEY = 'config:autoProxy';
// 主源里输出的地址（iconURL）是否也套镜像前缀（'1' = 是）。默认否：输出 GitHub 原始地址，
// 镜像只用于服务端自己拉数据
const PROXY_IN_SOURCE_KEY = 'config:proxyInSource';
// 描述本地化（简体中文）：'1' = 开。需要配 LLM
const LOCALIZE_KEY = 'config:localize';
// LLM 配置（JSON）：{ baseURL, model, apiKey }。apiKey 永远不回传前端，只给 status
const LLM_KEY = 'config:llm';
// 源内应用排序方式：'name' 按名称升序 / 'added' 按添加时间
const SORT_KEY = 'config:sort';
// 每个仓库的添加时间（JSON：{ 'owner/repo': 毫秒时间戳 }），按添加时间排序用
const ADDED_KEY = 'config:addedAt';
// 源 identifier：按用户生成并持久化（随机 UUID），所有用户不再共用写死值。
// 优先级：环境变量 SOURCE_IDENTIFIER（部署时指定）→ KV config:sourceIdentifier
// → 首次生成随机 UUID 写回 KV，之后一直用它（重启/升级不变，订阅端不丢源）。
const SOURCE_IDENTIFIER_KEY = 'config:sourceIdentifier';
const LEGACY_SOURCE_IDENTIFIER = 'io.github.gh-source';
let sourceIdentifierPromise = null;

function newSourceIdentifier() {
  const uuid = globalThis.crypto && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = Math.floor(Math.random() * 16);
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
      });
  return `app.altbridge.server.${uuid}`;
}

function getSourceIdentifier(env) {
  const configured = String((env && env.SOURCE_IDENTIFIER) || '').trim();
  if (configured) return Promise.resolve(configured);
  // 进程内只解析一次：避免首次启动并发构建时生成两个 UUID 互相覆盖
  if (!sourceIdentifierPromise) {
    sourceIdentifierPromise = (async () => {
      if (env && env.CACHE) {
        try {
          const v = await env.CACHE.get(SOURCE_IDENTIFIER_KEY);
          const saved = String(v || '').trim();
          if (saved && saved !== LEGACY_SOURCE_IDENTIFIER &&
              saved !== LEGACY_SOURCE_IDENTIFIER + '.empty') return saved;
          const created = newSourceIdentifier();
          await env.CACHE.put(SOURCE_IDENTIFIER_KEY, created);
          return created;
        } catch {}
      }
      // 没有 KV（极少数部署）：进程内生成一次复用，重启会变——有 KV 时不会走到这里
      return newSourceIdentifier();
    })();
  }
  return sourceIdentifierPromise;
}

async function getWatch(env) {
  if (env.CACHE) {
    try {
      const v = await env.CACHE.get(CACHE_KEY);
      if (v !== null) return v.split(',').map((s) => s.trim()).filter(Boolean);
    } catch {}
  }
  return [...DEFAULTS.watch];
}

async function getExclude(env) {
  if (!env.CACHE) return [];
  try {
    const v = await env.CACHE.get(EXCLUDE_KEY);
    return v ? v.split(',').map((s) => s.trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

async function getFeeds(env) {
  if (!env.CACHE) return [];
  try {
    const v = await env.CACHE.get(FEEDS_KEY);
    if (!v) return [];
    const arr = JSON.parse(v);
    return Array.isArray(arr) ? arr.filter((u) => typeof u === 'string' && u) : [];
  } catch {
    return [];
  }
}

async function setFeeds(env, list) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  const clean = [...new Set((list || []).map((s) => String(s).trim()).filter(Boolean))];
  await env.CACHE.put(FEEDS_KEY, JSON.stringify(clean));
}

async function getProxy(env) {
  if (!env.CACHE) return '';
  try {
    const v = await env.CACHE.get(PROXY_KEY);
    if (v !== null) return String(v).trim();
  } catch {}
  return DEFAULTS.proxy;
}

async function setProxy(env, prefix) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  await env.CACHE.put(PROXY_KEY, String(prefix || '').trim());
}

async function setWatch(env, list) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  const old = await getWatch(env);
  await env.CACHE.put(CACHE_KEY, list.join(','));
  // 维护添加时间：新仓库记现在（同批按顺序递增 1ms 保序），移除的删掉；
  // 老仓库没有记录时按当前列表顺序补一个基准时间，之后就稳定了
  try {
    const added = await getAddedAt(env);
    const now = Date.now();
    let changed = false;
    list.forEach((repo, i) => {
      if (!added[repo]) { added[repo] = old.includes(repo) ? now - (list.length - i) * 1000 : now + i; changed = true; }
    });
    for (const repo of Object.keys(added)) {
      if (!list.includes(repo)) { delete added[repo]; changed = true; }
    }
    if (changed) await env.CACHE.put(ADDED_KEY, JSON.stringify(added));
  } catch {}
}

async function getAddedAt(env) {
  if (!env.CACHE) return {};
  try {
    const raw = await env.CACHE.get(ADDED_KEY);
    const j = raw ? JSON.parse(raw) : {};
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}

async function getSort(env) {
  if (env.CACHE) {
    try {
      const v = await env.CACHE.get(SORT_KEY);
      if (v === 'name' || v === 'added') return v;
    } catch {}
  }
  return DEFAULTS.sort;
}

async function setSort(env, mode) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  const v = mode === 'added' ? 'added' : 'name';
  await env.CACHE.put(SORT_KEY, v);
  return v;
}
async function setExclude(env, list) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  await env.CACHE.put(EXCLUDE_KEY, list.join(','));
}

// 主源缓存秒数：KV config:ttl → 环境变量 CACHE_TTL → 默认 600
async function getTtl(env) {
  let raw = null;
  if (env.CACHE) {
    try {
      raw = await env.CACHE.get(TTL_KEY);
    } catch {}
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULTS.ttl;
  return Math.min(MAX_TTL, Math.max(MIN_TTL, Math.round(n)));
}

async function setTtl(env, seconds) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  let n = Number(seconds);
  if (!Number.isFinite(n)) n = DEFAULTS.ttl;
  n = Math.min(MAX_TTL, Math.max(MIN_TTL, Math.round(n)));
  await env.CACHE.put(TTL_KEY, String(n));
  return n;
}

// 源名称：KV config:name → 环境变量 SOURCE_NAME → 默认值
async function getName(env) {
  if (env.CACHE) {
    try {
      const v = await env.CACHE.get(NAME_KEY);
      if (v !== null && v !== '') return String(v).trim();
    } catch {}
  }
  return DEFAULTS.name;
}

async function setName(env, name) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  const v = String(name || '').trim();
  if (!v) await env.CACHE.delete(NAME_KEY);
  else await env.CACHE.put(NAME_KEY, v);
  return v || DEFAULTS.name;
}

// 源图标：KV config:icon → 默认空（用本站 /icon.png）
async function getIcon(env) {
  if (env.CACHE) {
    try {
      const v = await env.CACHE.get(ICON_KEY);
      if (v !== null) return String(v).trim();
    } catch {}
  }
  return DEFAULTS.icon;
}

// 本地上传的源图标：KV config:iconData = JSON {mime, b64, updatedAt}
const ICON_DATA_KEY = 'config:iconData';
async function getUploadedIcon(env) {
  if (!env.CACHE) return null;
  try {
    const v = await env.CACHE.get(ICON_DATA_KEY);
    if (!v) return null;
    const j = JSON.parse(v);
    return j && j.b64 ? j : null;
  } catch { return null; }
}
async function setUploadedIcon(env, data) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  if (!data) { await env.CACHE.delete(ICON_DATA_KEY); return null; }
  const j = { mime: data.mime, b64: data.b64, updatedAt: Date.now() };
  await env.CACHE.put(ICON_DATA_KEY, JSON.stringify(j));
  return j;
}

async function setIcon(env, icon) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  const v = String(icon || '').trim();
  if (v && !/^https?:\/\//i.test(v)) throw new Error('图标地址必须是 http/https 链接，留空则用默认图标');
  if (!v) await env.CACHE.delete(ICON_KEY);
  else await env.CACHE.put(ICON_KEY, v);
  return v;
}

// 是否包含预发布：KV config:prerelease → 环境变量 INCLUDE_PRERELEASE → 默认不包含
async function getPrerelease(env) {
  if (env.CACHE) {
    try {
      const v = await env.CACHE.get(PRERELEASE_KEY);
      if (v !== null) return v === '1';
    } catch {}
  }
  return DEFAULTS.prerelease;
}

async function setPrerelease(env, on) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  await env.CACHE.put(PRERELEASE_KEY, on ? '1' : '0');
  return !!on;
}

// GitHub token：KV config:token → 环境变量 GH_TOKEN → 空
async function getToken(env) {
  if (env.CACHE) {
    try {
      const v = await env.CACHE.get(TOKEN_KEY);
      if (v !== null && v !== '') return String(v).trim();
    } catch {}
  }
  return String(env.GH_TOKEN || '').trim();
}

// 传空字符串 = 清除（回退到环境变量 / 匿名）
async function setToken(env, token) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  const v = String(token || '').trim();
  if (!v) await env.CACHE.delete(TOKEN_KEY);
  else await env.CACHE.put(TOKEN_KEY, v);
  return v;
}

// 只告诉前端「有没有设置」，绝不返回 token 本身
async function getTokenStatus(env) {
  const t = await getToken(env);
  if (!t) return { set: false, source: 'none', hint: '' };
  // 判断来源：KV 里有就是管理页设的，否则来自环境变量
  let fromKv = false;
  if (env.CACHE) {
    try { fromKv = (await env.CACHE.get(TOKEN_KEY)) !== null; } catch {}
  }
  return {
    set: true,
    source: fromKv ? 'admin' : 'env',
    // 只露出前 4 位和后 4 位，方便辨认是哪把钥匙
    hint: t.length > 12 ? t.slice(0, 4) + '…' + t.slice(-4) : '••••',
  };
}

async function getLocalize(env) {
  if (env.CACHE) {
    try {
      const v = await env.CACHE.get(LOCALIZE_KEY);
      if (v !== null) return v === '1';
    } catch {}
  }
  return DEFAULTS.localize;
}

async function setLocalize(env, on) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  await env.CACHE.put(LOCALIZE_KEY, on ? '1' : '0');
  return !!on;
}

// LLM 配置：{ baseURL, model, apiKey }（apiKey 只在这里内部用，不回前端）
async function getLlm(env) {
  const empty = { baseURL: '', model: '', apiKey: '' };
  if (!env.CACHE) return empty;
  try {
    const raw = await env.CACHE.get(LLM_KEY);
    if (!raw) return empty;
    const j = JSON.parse(raw);
    return {
      baseURL: String((j && j.baseURL) || '').trim(),
      model: String((j && j.model) || '').trim(),
      apiKey: String((j && j.apiKey) || '').trim(),
    };
  } catch { return empty; }
}

// 保存 LLM 配置。apiKey 传 undefined 表示「不改」；传空字符串表示「清除」
async function setLlm(env, patch) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  const cur = await getLlm(env);
  const next = {
    baseURL: patch && typeof patch.baseURL === 'string' ? patch.baseURL.trim() : cur.baseURL,
    model: patch && typeof patch.model === 'string' ? patch.model.trim() : cur.model,
    apiKey: patch && typeof patch.apiKey === 'string' ? patch.apiKey.trim() : cur.apiKey,
  };
  await env.CACHE.put(LLM_KEY, JSON.stringify(next));
  return next;
}

// 给前端的状态：只告诉「有没有 key」和提示，不回传 apiKey
async function getLlmStatus(env) {
  const c = await getLlm(env);
  return {
    baseURL: c.baseURL,
    model: c.model,
    apiKeySet: !!c.apiKey,
    apiKeyHint: c.apiKey ? (c.apiKey.length > 12 ? c.apiKey.slice(0, 3) + '…' + c.apiKey.slice(-4) : '••••') : '',
  };
}

async function getProxyInSource(env) {
  if (env.CACHE) {
    try {
      const v = await env.CACHE.get(PROXY_IN_SOURCE_KEY);
      if (v !== null) return v === '1';
    } catch {}
  }
  return DEFAULTS.proxyInSource;
}

async function setProxyInSource(env, on) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  await env.CACHE.put(PROXY_IN_SOURCE_KEY, on ? '1' : '0');
  return !!on;
}

async function getAutoProxy(env) {
  if (env.CACHE) {
    try {
      const v = await env.CACHE.get(AUTO_PROXY_KEY);
      if (v !== null) return v === '1';
    } catch {}
  }
  return DEFAULTS.autoProxy;
}

async function setAutoProxy(env, on) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  await env.CACHE.put(AUTO_PROXY_KEY, on ? '1' : '0');
  return !!on;
}

async function getBackup(env) {
  if (env.CACHE) {
    try {
      const v = await env.CACHE.get(BACKUP_KEY);
      if (v !== null) return v === '1';
    } catch {}
  }
  return DEFAULTS.backup;
}

async function setBackup(env, on) {
  if (!env.CACHE) throw new Error('没有绑定 KV，无法运行时修改');
  await env.CACHE.put(BACKUP_KEY, on ? '1' : '0');
  return !!on;
}

export {
  DEFAULTS,
  getWatch, getExclude, setWatch, setExclude, getFeeds, setFeeds, getProxy, setProxy,
  getTtl, setTtl, getName, setName, getIcon, setIcon, getUploadedIcon, setUploadedIcon, getPrerelease, setPrerelease,
  getToken, setToken, getTokenStatus,
  getBackup, setBackup,
  getAutoProxy, setAutoProxy,
  getProxyInSource, setProxyInSource,
  getLocalize, setLocalize, getLlm, setLlm, getLlmStatus,
  getSort, setSort, getAddedAt,
  getSourceIdentifier,
};
