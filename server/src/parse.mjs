// src/parse.mjs — 批量导入时把一堆混合文本拆成「仓库」和「外部源」
//
// 支持一行一个，也支持带项目符号、编号、注释的写法：
//
//   # 我的源
//   - altstoreio/AltStore
//   1. https://github.com/huami1314/Facet
//   SideStore/SideStore
//   https://raw.githubusercontent.com/ios151/One-releases/main/altsource.json
//   https://example.com/apps.json           ← 别人的源地址，也当外部源
//
// 判定规则（按顺序）：
//   1. 空行 / # 开头 → 跳过
//   2. GitHub 地址 → 仓库
//   3. owner/repo 形式 → 仓库
//   4. 以 .json 结尾的 http(s) → 外部源
//   5. 其它 http(s) → 外部源（运行时拉一次看是不是 apps.json）
//
// 仓库名带 -/_/. 的都合法，所以不能光靠「有斜杠」判断是仓库还是域名，
// 要先排除掉看起来像域名的 owner。

const RESERVED = ['refresh', 'config', 'api', 'admin'];
const DOMAIN_TAIL = /\.(?:com|org|net|io|dev|so|cn|me|app|xyz|top|cc|to|link|site|json)$/i;

/** 归一化成 owner/repo，失败返回 null */
export function parseRepo(input) {
  if (!input) return null;
  let v = String(input).trim();
  if (!v) return null;
  v = v.replace(/^git@github\.com:/i, '')
    .replace(/^(?:https?|ssh):\/\//i, '')
    .replace(/^[\w.-]+@/, '')
    .replace(/^(?:www\.)?github\.com\//i, '')
    .replace(/^\/+/, '')
    .split(/[?#]/)[0];
  const seg = v.split('/').filter(Boolean);
  if (seg.length < 2) return null;
  const owner = seg[0];
  const repo = seg[1].replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) return null;
  if (RESERVED.includes(owner.toLowerCase())) return null;
  if (DOMAIN_TAIL.test(owner)) return null;   // gitlab.com/a/b 这类
  return owner + '/' + repo;
}

/** 去掉行首的项目符号、编号、引号 */
function stripBullet(line) {
  return line
    .replace(/^\s*(?:[-*+•·]|\d+[.)、])\s+/, '')
    .replace(/^\s*["'`]|["'`]\s*$/g, '')
    .trim();
}

/**
 * 解析整段文本。
 * 返回 { repos: [], feeds: [], invalid: [] }
 *   repos   —— owner/repo
 *   feeds   —— 外部源 URL
 *   invalid —— 认不出来的行（给用户反馈）
 */
export function parseImport(text) {
  const repos = [];
  const feeds = [];
  const invalid = [];
  const seenR = new Set();
  const seenF = new Set();

  const lines = String(text || '').split(/[\n\r]+/);
  for (const raw of lines) {
    const line = stripBullet(raw);
    if (!line) continue;
    if (line.startsWith('#') || line.startsWith('//')) continue;   // 注释

    // 1) 完整的 http(s) 链接
    if (/^https?:\/\//i.test(line)) {
      // GitHub 仓库地址（含 releases/tree 等尾巴）
      if (/^https?:\/\/(?:www\.)?github\.com\//i.test(line)) {
        const r = parseRepo(line);
        if (r) { if (!seenR.has(r)) { seenR.add(r); repos.push(r); } }
        else invalid.push(line);
        continue;
      }
      // 看起来像代码托管平台的地址（gitlab/bitbucket）直接拒绝，而不是当源
      if (/^https?:\/\/(?:www\.)?(?:gitlab|bitbucket|gitee|codeberg)\./i.test(line)) {
        invalid.push(line);
        continue;
      }
      // 其它 JSON / 源地址 → 外部源
      const url = line.split(/[?#]/)[0];
      if (!seenF.has(url)) { seenF.add(url); feeds.push(url); }
      continue;
    }

    // 2) git@github.com:owner/repo.git
    if (/^git@github\.com:/i.test(line)) {
      const r = parseRepo(line);
      if (r) { if (!seenR.has(r)) { seenR.add(r); repos.push(r); } }
      else invalid.push(line);
      continue;
    }

    // 3) 裸的 owner/repo（允许逗号分隔多个）
    if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(line)) {
      const r = parseRepo(line);
      if (r) { if (!seenR.has(r)) { seenR.add(r); repos.push(r); } }
      else invalid.push(line);
      continue;
    }
    if (line.includes(',') && line.split(',').every((s) => /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(s.trim()))) {
      for (const part of line.split(',')) {
        const r = parseRepo(part.trim());
        if (r && !seenR.has(r)) { seenR.add(r); repos.push(r); }
      }
      continue;
    }

    invalid.push(line);
  }

  return { repos, feeds, invalid };
}
