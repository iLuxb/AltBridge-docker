// src/backup.mjs — 把最新的 IPA 备份到本地磁盘（仅 Docker / Node 版）
//
// 干什么：
//   - 管理页开启「备份 IPA」后，每次构建出的 App 如果是新版本（bundleIdentifier + version
//     + buildVersion 没出现过），就把它的 IPA 下载下来存到 DATA_DIR/ipa-backups/ 下。
//   - 每个 App 一个文件夹（按 bundleIdentifier 命名，安全字符处理），里面是 IPA 文件；
//     同一个 App 只保留最新 3 个版本（旧的历史版本删掉）。
//   - 全程在后台跑（node-server 用 waitUntil 调度），失败只记日志，绝不影响主流程：
//     下载超时、磁盘满、权限错都只是「这次没备份成」，源照常输出。
//
// 存储布局：
//   /data/ipa-backups/
//     <sanitized bundleId>/
//       <version>-<build>.ipa
//       _meta.json        { bundleIdentifier, name, files: [{file, version, buildVersion, size, savedAt}] }
//
//   isAvailable() 返回 false，调用方直接跳过（不会报错）。

// 用 createRequire 动态拿 node:fs，拿不到时下面全部降级为「不可用」。
let fs = null;
let path = null;
let crypto = null;
try {
  const req = (await import('node:module')).createRequire(import.meta.url);
  fs = req('node:fs');
  path = req('node:path');
  crypto = req('node:crypto');
} catch {
  // 没有文件系统时备份功能整体不可用
}

const BACKUP_DIR_NAME = 'ipa-backups';

// 正在备份中的 App（bundleIdentifier → Promise 的结果）。
// 为什么需要：一次配置保存可能同时触发两次备份（/config 的「开启时补备份」
// 和重建完成后的 scheduleBackups），两个下载会抢同一个临时文件 →
// 第二个 rename 报 ENOENT。同 key 只允许一个在跑。
const inFlight = new Map();
// 每个 App 保留的版本数（含最新）
export const KEEP_VERSIONS = 3;
// 下载超时（毫秒）：IPA 动辄几十 MB，给宽一点；超时就放弃这次（下次更新再试）
const DOWNLOAD_TIMEOUT = 5 * 60 * 1000;

function fsUsable() {
  try {
    return !!fs && !!path && typeof fs.mkdirSync === 'function' && typeof fs.readdirSync === 'function';
  } catch {
    return false;
  }
}

/** 当前运行环境有没有本地磁盘可写 */
export function isAvailable(env) {
  if (!env || !env.DATA_DIR) return false;
  return fsUsable();
}

/** 备份根目录（管理页展示用） */
export function backupRoot(env) {
  if (!path) return '';
  return env && env.DATA_DIR ? path.join(env.DATA_DIR, BACKUP_DIR_NAME) : '';
}

/** bundleIdentifier → 安全文件夹名（去掉路径分隔符和奇怪字符） */
export function safeBundleName(bundleId) {
  const s = String(bundleId || '').trim();
  const cleaned = s.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
  return cleaned || '_unknown';
}

/** 版本文件名：用 version + buildVersion 区分不同构建 */
export function backupFileName(version, buildVersion) {
  const clean = (x) => String(x == null ? '' : x).trim().replace(/[^A-Za-z0-9._+-]/g, '_').slice(0, 60) || '0';
  const v = clean(version);
  const b = clean(buildVersion);
  return b && b !== v ? `${v}-${b}.ipa` : `${v}.ipa`;
}

function readMeta(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, '_meta.json'), 'utf8'));
    if (j && Array.isArray(j.files)) return j;
  } catch {}
  return { files: [] };
}

function writeMeta(dir, meta) {
  try {
    fs.writeFileSync(path.join(dir, '_meta.json'), JSON.stringify(meta, null, 2));
  } catch {}
}

/**
 * 判断某个 App 当前最新版本是否已经备份过。
 * 返回 { need: boolean, dir, file }
 */
export function backupState(env, app) {
  if (!fsUsable()) return { need: false, dir: '', file: '', version: '', buildVersion: '' };
  const root = backupRoot(env);
  const dir = path.join(root, safeBundleName(app.bundleIdentifier));
  const latest = Array.isArray(app.versions) && app.versions.length ? app.versions[0] : null;
  const version = latest?.version ?? app.version ?? '';
  const buildVersion = latest?.buildVersion ?? '';
  const file = backupFileName(version, buildVersion);
  const exists = (() => {
    try { return fs.existsSync(path.join(dir, file)); } catch { return false; }
  })();
  return { need: !exists, dir, file, version, buildVersion };
}

/**
 * 需要备份时下载并落盘。返回 { saved: true, file } 或 { saved: false, reason }。
 * 注意：调用前请先确认 backupState().need 且 isAvailable(env)。
 */
export async function backupIpa(env, app, opts = {}) {
  const key = String(app && app.bundleIdentifier || '');
  if (!key) return { saved: false, reason: 'no-bundle' };
  if (inFlight.has(key)) return inFlight.get(key);
  const p = backupIpaOnce(env, app, opts).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

async function backupIpaOnce(env, app, opts = {}) {
  const { fetchImpl = fetch, proxy = '', log = (...a) => console.log(...a) } = opts;
  if (!isAvailable(env)) return { saved: false, reason: 'no-fs' };

  const latest = Array.isArray(app.versions) && app.versions.length ? app.versions[0] : null;
  const url = (latest && latest.downloadURL) || app.downloadURL || '';
  if (!url) return { saved: false, reason: 'no-url' };

  const st = backupState(env, app);
  if (!st.need) return { saved: false, reason: 'exists' };

  const root = backupRoot(env);
  const dir = st.dir;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return { saved: false, reason: 'mkdir:' + (e?.message || e) };
  }

  const tmp = path.join(dir, `.${st.file}.tmp`);
  const final = path.join(dir, st.file);

  // 走镜像（如果配了）：和读 IPA 一样用 fetchGithub；这里直接拼前缀，失败回退直连
  // 注意：备份走的是大文件下载，镜像超时给宽一点
  let target = url;
  if (proxy) {
    const p = String(proxy).endsWith('/') ? String(proxy) : String(proxy) + '/';
    // 只对 github.com / raw 套镜像（和 proxy.mjs 的规则一致，但那边是模块级常量）
    try {
      const u = new URL(url);
      const host = u.hostname.toLowerCase();
      if (host === 'github.com' || host === 'www.github.com' || host === 'raw.githubusercontent.com') {
        target = p + url;
      }
    } catch {}
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), DOWNLOAD_TIMEOUT);
  try {
    let r;
    try {
      r = await fetchImpl(target, { redirect: 'follow', signal: ctrl.signal, headers: { 'user-agent': 'gh-source-backup' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
    } catch (e) {
      // 镜像失败：回退直连再试一次
      if (target !== url) {
        r = await fetchImpl(url, { redirect: 'follow', signal: ctrl.signal, headers: { 'user-agent': 'gh-source-backup' } });
        if (!r.ok) throw new Error('HTTP ' + r.status);
      } else {
        throw e;
      }
    }
    if (!r.body) throw new Error('empty body');
    const out = fs.createWriteStream(tmp);
    let bytes = 0;
    // 边下载边算 sha256：和 GitHub Release asset 的 digest 对比，
    // 对不上说明下载残缺/被篡改 → 不落盘（明天下次再试）。
    const hash = crypto.createHash('sha256');
    const expected = String((latest && latest.sha256) || '').trim().toLowerCase();
    const reader = r.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        hash.update(value);
        if (!out.write(Buffer.from(value))) await new Promise((res) => out.once('drain', res));
      }
      await new Promise((res, rej) => { out.end(() => res()); out.on('error', rej); });
    } catch (e) {
      try { out.destroy(); } catch {}
      throw e;
    }
    // 空文件 / 明显太小：当作失败，不落盘
    if (bytes < 1024) throw new Error('下载内容过小（' + bytes + ' 字节）');
    const sha256 = hash.digest('hex');
    if (expected && sha256 !== expected) {
      throw new Error(`sha256 校验失败（期望 ${expected.slice(0, 12)}… 实际 ${sha256.slice(0, 12)}…）`);
    }
    // 别的进程/任务可能刚好写完了同一个文件：那就别 rename 覆盖了
    if (fs.existsSync(final)) {
      try { fs.unlinkSync(tmp); } catch {}
    } else {
      fs.renameSync(tmp, final);
    }

    // 更新 meta 并清理旧版本（只留最新 KEEP_VERSIONS 个）
    const meta = readMeta(dir);
    meta.bundleIdentifier = app.bundleIdentifier;
    meta.name = app.name || meta.name || '';
    const entry = {
      file: st.file,
      version: st.version,
      buildVersion: st.buildVersion,
      size: bytes,
      ...(sha256 ? { sha256 } : {}),
      savedAt: new Date().toISOString(),
    };
    meta.files = (meta.files || []).filter((f) => f && f.file !== st.file);
    meta.files.unshift(entry);
    // 只留 N 个文件，其余删除（按 meta 顺序，最新的在前面）
    const keep = meta.files.slice(0, KEEP_VERSIONS);
    const drop = meta.files.slice(KEEP_VERSIONS);
    for (const f of drop) {
      try { fs.unlinkSync(path.join(dir, f.file)); } catch {}
    }
    meta.files = keep;
    writeMeta(dir, meta);
    log(`[备份] ${app.bundleIdentifier} ${st.version}(${st.buildVersion || '-'}) → ${st.file} (${(bytes / 1048576).toFixed(1)}MB)，保留 ${keep.length} 个版本`);
    return { saved: true, file: st.file, dir, bytes };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    // 目录里什么都没有（首次备份就失败）→ 删掉空目录，别留垃圾
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    } catch {}
    log(`[备份] ${app.bundleIdentifier} 失败: ${String((e && e.message) || e)}`);
    return { saved: false, reason: String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

/** 单个备份文件的绝对路径（防穿越）。不存在/非法返回 null */
export function backupFilePath(env, bundleId, file) {
  if (!isAvailable(env) || !fsUsable()) return null;
  const name = String(file || '');
  if (!name || name.includes('/') || name.includes('\\') || name.startsWith('.') || !/\.ipa$/i.test(name)) return null;
  const dir = path.join(backupRoot(env), safeBundleName(bundleId));
  const p = path.join(dir, path.basename(name));
  // 确认还在备份目录里且文件存在
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return null;
    return p;
  } catch { return null; }
}

/** 读单个备份文件（下载用），读不到返回 null */
export function readBackupFile(env, bundleId, file) {
  const p = backupFilePath(env, bundleId, file);
  if (!p) return null;
  try { return fs.readFileSync(p); } catch { return null; }
}

/** 删除单个备份文件（同时从 _meta.json 里移除记录）。返回 { removed, remaining } */
export function removeBackupFile(env, bundleId, file) {
  const p = backupFilePath(env, bundleId, file);
  if (!p) return { removed: false };
  const dir = path.dirname(p);
  const name = path.basename(p);
  try {
    fs.unlinkSync(p);
  } catch { return { removed: false }; }
  // 更新 meta
  try {
    const meta = readMeta(dir);
    meta.files = (meta.files || []).filter((f) => f && f.file !== name);
    writeMeta(dir, meta);
  } catch {}
  // 这个 App 一个 ipa 都不剩了：把目录也删掉（别留空文件夹）
  try {
    const left = fs.readdirSync(dir).filter((f) => f.endsWith('.ipa'));
    if (!left.length) fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
  return { removed: true };
}

/**
 * 删除某个 App 的备份目录（整个文件夹，含 _meta.json 和所有版本 IPA）。
 * 返回 { removed: true, files: n } 或 { removed: false }。
 */
export function removeBackup(env, bundleId) {
  if (!isAvailable(env) || !fsUsable()) return { removed: false };
  const root = backupRoot(env);
  const dir = path.join(root, safeBundleName(bundleId));
  // 防御：bundleId 可能来自外部输入，确保删除路径在备份根目录里
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { removed: false };
  let files = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.ipa') || f.startsWith('.')) files++;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return { removed: true, files };
  } catch {
    return { removed: false };
  }
}

/**
 * 列出备份目录里的所有 App（管理页展示用）。
 * 返回 [{ bundleIdentifier, name, versions: [...], size, updatedAt }]
 */
export function listBackups(env) {
  if (!isAvailable(env) || !fsUsable()) return [];
  const root = backupRoot(env);
  let dirs = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  const out = [];
  for (const d of dirs) {
    const dir = path.join(root, d);
    const meta = readMeta(dir);
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.ipa') && !f.startsWith('.'));
    } catch {}
    // 文件以目录实际内容为准；顺序按 meta（新→旧），meta 里没有的补在后面
    const ordered = [];
    const seen = new Set();
    for (const f of meta.files || []) {
      if (files.includes(f.file) && !seen.has(f.file)) {
        seen.add(f.file);
        ordered.push({ file: f.file, version: f.version || '', buildVersion: f.buildVersion || '', size: f.size || 0, savedAt: f.savedAt || '', ...(f.sha256 ? { sha256: f.sha256 } : {}) });
      }
    }
    for (const f of files) {
      if (seen.has(f)) continue;
      let size = 0;
      try { size = fs.statSync(path.join(dir, f)).size; } catch {}
      ordered.push({ file: f, version: f.replace(/\.ipa$/i, ''), buildVersion: '', size, savedAt: '' });
    }
    if (!ordered.length) continue;   // 空目录（下载失败留下的）不列出来
    let total = 0;
    for (const v of ordered) total += v.size || 0;
    out.push({
      bundleIdentifier: meta.bundleIdentifier || d,
      name: meta.name || meta.bundleIdentifier || d,
      versions: ordered,
      size: total,
      updatedAt: ordered[0]?.savedAt || '',
    });
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return out;
}
