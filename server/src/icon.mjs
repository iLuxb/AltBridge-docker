// src/icon.mjs — App 图标
//
// 只看仓库源码里的 AppIcon.appiconset/*.png，直接引用 raw.githubusercontent.com。
// 为什么不用 IPA 里的图：Xcode 打包时会把图标转成 CgBI（Apple 私有 PNG：
// BGRA + 预乘 alpha + 裸 deflate），系统解码器不认，还原需要解压+改像素+重压，
// 实测 70~170ms CPU，在线做太重。
// 仓库源码里那份是标准 PNG，可以直接给客户端引用，不用下载、不用转存。

import { proxify, fetchGithub } from './proxy.mjs';
import { composeIconPng, renderSvg } from './iconcomposer.mjs';

const UA = { 'user-agent': 'gh-source/1.0' };

// mac 端 / 扩展 / 依赖目录里的 AppIcon 不是这个 App 的图标
const BAD_DIR = /(^|\/)(AltServer|AltBackup|AltDaemon|AltJIT|AltWidget|AltTests|Pods|Dependencies|base64)(\/|$)|\.(appex|app|framework|bundle)\//i;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 从 git tree 里挑一张图标。返回 tree 条目或 null。
 *
 * 选择规则：
 *   - 只要 AppIcon.appiconset 下的 png/jpg
 *   - 排除 mac 端、扩展、依赖目录（AltStore 仓库里 10 个 AppIcon 全是 AltServer 的）
 *   - 优先目录名和 App 同名的
 *   - 优先 100~300KB（够清晰，又不至于拖慢客户端）
 */
export function pickTreeIcon(tree, appName) {
  if (!Array.isArray(tree)) return null;

  const isImg = (t) => t && t.type === 'blob' && t.size > 0 && /\.(png|jpe?g)$/i.test(t.path) && !BAD_DIR.test(t.path);

  // iOS 18 的新图标格式 AppIcon.icon（里面是 SVG+JSON 图层，客户端用不了）：
  // 仓库若同时给了成品 PNG（docs/icon.png、PreviewIcon.png…），那个才是「真图标」。
  const hasIconComposer = tree.some((t) => /AppIcon\.icon\//i.test(t.path || ''));
  const isPreviewPng = (t) => {
    const base = t.path.split('/').pop().toLowerCase();
    const depth = t.path.split('/').length;
    if (depth > 3) return false;                 // docs/icon.png = 2；太深的不要
    if (/\/Assets\//.test(t.path)) return false; // AppIcon.icon/Assets 里的是图层，不是成品
    return /^(preview|app)?[-_]?icon.*\.(png|jpe?g)$/i.test(base) || base === 'previewicon.png';
  };

  // ① 有 AppIcon.icon（新格式）→ 优先找仓库里合成好的彩色成品 PNG
  let cands = hasIconComposer ? tree.filter((t) => isImg(t) && isPreviewPng(t)) : [];

  // ② 否则用 *.appiconset/*.png
  if (!cands.length) {
    cands = tree.filter((t) => isImg(t) && /appiconset\/[^/]+\.(png|jpe?g)$/i.test(t.path));
  }

  // ③ 散装图标文件（没有 appiconset 的项目：Icon-1024.png / AppIcon*.png，任意深度）
  if (!cands.length) {
    cands = tree.filter((t) => {
      if (!isImg(t)) return false;
      const base = t.path.split('/').pop().toLowerCase();
      return /^(app)?icon[-_@]?(1024|512|180|167|152|120)?(@[23]x)?\.(png|jpe?g)$/.test(base)
        || /^icon[-_]?(light|primary|main)\.(png|jpe?g)$/.test(base);
    });
  }

  // ④ 再退一步：预览图标 PNG
  if (!cands.length) {
    cands = tree.filter((t) => isImg(t) && isPreviewPng(t));
  }
  if (!cands.length) return null;

  const name = String(appName || '').toLowerCase();
  const scored = cands.map((t) => {
    let score = 0;
    if (name && new RegExp(`(^|/)${escapeRe(name)}(/|$|\\.)`, 'i').test(t.path)) score += 500;
    score -= (t.path.split('/').length - 1) * 10; // 目录越浅越可能是主 target
    const base = t.path.split('/').pop().toLowerCase();
    // 深色/tinted 变体：优先用主图标（不带这些后缀的）
    if (/dark|night|tinted/.test(base)) score -= 200;
    if (/light|primary/.test(base)) score += 100;
    if (/1024/.test(base)) score += 80;
    // 灰色版（AppIconGrey）多半是备选/占位，彩色版才是正式图标
    if (/grey|gray/.test(base) || /grey|gray/i.test(t.path)) score -= 400;
    // 「xxx 1.png」这种复制文件（macOS 自动加的空格数字）多半是备份
    if (/\s\d+\.(png|jpe?g)$/i.test(base)) score -= 300;
    const kb = t.size / 1024;
    score += kb <= 300 ? Math.min(kb, 300) / 30 : -(kb - 300) / 30;
    return { t, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored[0] ? scored[0].t : null;
}

/** 拼成可直接引用的 raw 地址（客户端自己去取，服务端不下载） */
export function rawIconURL(repo, branch, filePath) {
  if (!repo || !branch || !filePath) return null;
  const safePath = String(filePath).split('/').map(encodeURIComponent).join('/');
  return `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${safePath}`;
}

/** 从 git tree 里挑截图（screenshots/ 目录或文件名带 screenshot 的图片），最多 10 张 */
export function pickTreeScreenshots(tree, repo, branch, proxy = '', proxyInSource = false) {
  if (!Array.isArray(tree)) return [];
  const cands = tree.filter((t) => {
    if (!t || t.type !== 'blob' || !(t.size > 0) || t.size > 5 * 1024 * 1024) return false;
    if (!/\.(png|jpe?g|webp)$/i.test(t.path) || BAD_DIR.test(t.path)) return false;
    if (/appiconset|\.icon\//i.test(t.path)) return false;
    const base = t.path.split('/').pop().toLowerCase();
    if (/icon|logo|badge/.test(base)) return false;
    return /(^|\/)(screenshots?|previews?)(\/|[-_.])/i.test(t.path) || /screenshot/.test(base);
  });
  cands.sort((a, b) => String(a.path).localeCompare(String(b.path)));
  return cands.slice(0, 10)
    .map((t) => rawIconURL(repo, branch, t.path))
    .filter(Boolean)
    .map((u) => (proxyInSource ? proxify(u, proxy) : u));
}

/** 读仓库 git tree（1 个子请求，纯 JSON，0 CPU） */
export async function fetchTree(repo, branch, token) {
  const h = { ...UA, accept: 'application/vnd.github+json' };
  if (token) h.authorization = `bearer ${token}`;
  const url = `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
  // 带超时 + 重试；拿不到图标不应该拖垮整个仓库的构建
  let lastErr;
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      let r;
      try {
        r = await fetch(url, { headers: h, signal: ctrl.signal });
      } finally {
        clearTimeout(timer);
      }
      if (r.ok) {
        const d = await r.json();
        return d && Array.isArray(d.tree) ? d.tree : null;
      }
      if (r.status === 404) return null;
      lastErr = new Error(`GitHub ${r.status} tree`);
      if (!(r.status >= 500 || r.status === 429)) throw lastErr;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 300 * Math.pow(3, attempt)));
  }
  throw lastErr || new Error('GitHub tree 请求失败');
}

/** 兜底：仓库 owner 头像。不发请求，GitHub 会 302 到真实地址 */
export function avatarFallback(repo) {
  const owner = String(repo || '').split('/')[0];
  return owner ? `https://avatars.githubusercontent.com/${encodeURIComponent(owner)}` : null;
}

/**
 * 总入口：仓库图标 → （iOS18 .icon 合成）→ 头像。
 * 返回 { url, source }，source ∈ 'repo' | 'composed' | 'avatar'。
 *
 * 如果仓库只有 .icon（iOS 18 新格式，SVG 图层）没有现成 PNG，
 * 会调用 composeIconPng 合成一张。合成的 PNG 由调用方用 saveComposedIcon 存盘。
 */
export async function resolveIcon({ repo, token, branch, appName, proxy = '', proxyInSource = false, saveComposed, cachedComposedUrl = '' }) {
  let screenshots = [];
  try {
    const b = branch || 'main';
    const tree = await fetchTree(repo, b, token);
    // 图标和截图共用同一次 tree 请求，不额外花子请求
    screenshots = pickTreeScreenshots(tree, repo, b, proxy, proxyInSource);
    const hit = tree ? pickTreeIcon(tree, appName) : null;
    const url = hit ? rawIconURL(repo, b, hit.path) : null;
    // 输出给客户端的 iconURL：默认是 GitHub 原始地址；只有「在主源里使用镜像地址」开关打开时
    // 才套镜像（让客户端也走加速）。镜像本身始终会用于服务端拉数据。
    if (url) return { url: proxyInSource ? proxify(url, proxy) : url, source: 'repo', screenshots };

    // 没有现成 PNG：看能不能从 .icon 合成（iOS 18 新格式）
    if (tree && saveComposed) {
      const composed = await composeFromTree({ repo, branch: b, tree, token, fetchText: null, proxy });
      if (composed) {
        const saved = await saveComposed(repo, composed);
        if (saved) return { url: saved, source: 'composed', screenshots };
      }
      // 这次合成失败（网络抖动/rsvg 出错…）：如果 KV 里还留着以前合成的图标，接着用它，
      // 别让好端端的合成图标因为一次瞬时失败退回 owner 头像。
      if (cachedComposedUrl) return { url: cachedComposedUrl, source: 'composed-cached', screenshots };
    }
  } catch (e) {
    // 仓库太大被截断、限流、或没有 tree：都走头像
    if (cachedComposedUrl) return { url: cachedComposedUrl, source: 'composed-cached', screenshots, err: String(e && e.message || e) };
    return { url: avatarFallback(repo), source: 'avatar', screenshots, err: String(e && e.message || e) };
  }
  return { url: avatarFallback(repo), source: 'avatar', screenshots, err: 'no-candidate' };
}


/**
 * 从 git tree 合成 .icon 的 PNG。
 * fetchText 可注入（测试用）；默认去 raw.githubusercontent 取。
 *
 * 取 SVG 图层要稳：走 GitHub 镜像（配了的话，失败自动回退直连）、带 12s 超时、
 * 失败重试 2 次。之前这里是一次裸 fetch —— NAS 上偶尔一次 fetch failed，
 * 合成整体失败就会把头号回落成 owner 头像，而且头像会被写进 repo 缓存（1 小时）。
 */
export async function composeFromTree({ repo, branch, tree, token, fetchText, proxy = '' }) {
  const getText = fetchText || (async (p) => {
    const url = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${String(p).split('/').map(encodeURIComponent).join('/')}`;
    const headers = { ...UA, ...(token ? { authorization: `bearer ${token}` } : {}) };
    let lastErr;
    for (let attempt = 0; attempt <= 2; attempt++) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 12000);
        let r;
        try {
          r = await fetchGithub(url, { headers, signal: ctrl.signal, timeout: 8000 }, proxy);
        } finally {
          clearTimeout(timer);
        }
        if (r.ok) return r.text();
        lastErr = new Error('HTTP ' + r.status + ' ' + p);
        if (!(r.status >= 500 || r.status === 429)) throw lastErr;   // 404 等永久错误不重试
      } catch (e) {
        lastErr = e;
      }
      await new Promise((res) => setTimeout(res, 300 * Math.pow(3, attempt)));
    }
    throw lastErr || new Error('读取图层失败 ' + p);
  });
  return await composeIconPng({ tree, branch, repoPath: repo, fetchText: getText });
}
