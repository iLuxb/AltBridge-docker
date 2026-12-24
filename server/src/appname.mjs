// src/appname.mjs — 决定「显示名」用哪个
//
// 优先级（越靠前越可信）：
//   1. IPA 里的应用名：CFBundleDisplayName → CFBundleName
//      —— 应用自己写的名字，通常就是干净的（Helix、LiveContainer、WQ Files）
//   2. Release 产物文件名（去掉 .ipa 之后）
//      —— 只有在拿不到 1 的时候才用。文件名常带构建后缀，需要清理：
//         "hotd0g-unsigned-bc7e7de.ipa" → "hotd0g"
//         "WrapPin-Standard-1.0.29-build108-unsigned.ipa" → "WrapPin"
//   3. 仓库名 —— 兜底。**原样用，`-` 后面不能去掉**
//      （仓库叫 LiveContainer-Ultimate 就叫这个，不能变成 LiveContainer）
//   4. repo 的末段（repo 本身没解析出来时）

// 文件名里的「构建后缀」：unsigned、版本号、build 号、平台名等。
// 只对**产物文件名**用，不对 IPA 内的名字和仓库名用。
const FILE_SUFFIX = [
  /[\s\-_.]+unsigned$/i,
  /[\s\-_.]+(?:signed|release|debug|test|beta|alpha|rc)$/i,
  /[\s\-_.]+build\d+$/i,
  /[\s\-_.]+b\d+$/i,
  /[\s\-_.]+v?\d+(?:\.\d+){1,3}$/i,   // -1.0.29 / _v1.0.9
  /[\s\-_.]+\d+$/i,                    // -1.0-7 之类残留的数字
];

// IPA 内名称的构建后缀（少数项目会把构建名写进 CFBundleDisplayName）
const APP_SUFFIX = /(?:[\s\-_.()（）]+(?:onsite|on-?site|test|testing|debug|dev|develop(?:ment)?|beta|alpha|rc|internal|staging|preview|pre|canary|nightly|daily|local|demo|sample|sandbox|qa|uat|sdk))\s*$/i;

/** 清 IPA 里的应用名（基本不动，只剥构建后缀） */
export function cleanIpaName(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  const orig = s;
  let prev;
  do { prev = s; s = s.replace(APP_SUFFIX, '').trim(); } while (s !== prev);
  return s || orig;
}

/**
 * 清 Release 产物文件名 → 可用的 App 名。
 *   "hotd0g-unsigned-bc7e7de.ipa"                 → "hotd0g"
 *   "WrapPin-Standard-1.0.29-build108-unsigned.ipa" → "WrapPin"
 *   "Insav-unsigned.ipa"                          → "Insav"
 *   "Helix.ipa"                                   → "Helix"
 * 从末尾反复剥后缀，剥到没有可剥的为止。剥空了就返回空（让调用方走仓库名）。
 */
export function cleanAssetName(filename) {
  let s = String(filename || '').trim().replace(/\.ipa$/i, '');
  if (!s) return '';
  // 版本号之前的「构建描述」（Standard / lite / ThemeMod / Bilingual…）
  // 这种没有明确列表，靠「剥完之后如果还剩两个段，取第一段」处理
  let changed = true;
  while (changed) {
    changed = false;
    for (const re of FILE_SUFFIX) {
      const n = s.replace(re, '');
      if (n !== s && n.length > 0) { s = n; changed = true; }
    }
  }
  // 还剩下几段的话（比如 "WrapPin-Standard"），取第一段当名字
  // —— 分割符用 - _ 空格，名字本身可以含空格（"My App"）
  const seg = s.split(/[\-_]+/).filter(Boolean);
  if (seg.length > 1) {
    // 取主名：第一段；但如果第一段很短（<2）就保留全部
    s = seg[0].length >= 2 ? seg[0] : seg.join('-');
  }
  return s.trim();
}

/**
 * 决定最终显示名。
 *   1) IPA 内应用名（清理过）
 *   2) Release 产物文件名（清理过）
 *   3) 仓库名（原样）
 *   4) repo 末段
 */
export function pickAppName(ipaName, assetName, repoName, repo) {
  const a = cleanIpaName(ipaName);
  if (a) return a;
  const b = cleanAssetName(assetName);
  if (b) return b;
  if (repoName && String(repoName).trim()) return String(repoName).trim();
  return String(repo || '').split('/')[1] || '';
}
