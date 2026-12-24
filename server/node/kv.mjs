// server/node/kv.mjs — 本地文件键值存储（配置与缓存）
//
// 业务代码里用的接口只有 get / put / delete / list，
// 这里实现同样的语义，缓存落在 CACHE_DIR 目录下，一个键一个文件。
// 键名里的 / : 等字符用 URL 编码，避免目录穿越。

import fs from 'node:fs';
import path from 'node:path';

const SAFE = (k) => encodeURIComponent(k).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

export function createFileKV(dir) {
  fs.mkdirSync(dir, { recursive: true });

  const fileOf = (key) => path.join(dir, SAFE(key) + '.json');

  // 记录每个键的过期时间，放在 {key}.exp 文件里；简单可靠，无需额外依赖
  //
  // 注意：过期后**不立刻删文件**。app.mjs 需要拿过期缓存做
  // 「先返回旧数据、再后台刷新」（stale-while-revalidate）。
  // 过期文件留到被覆盖/删除，最多占点磁盘。
  const readRaw = (key, { allowExpired = false } = {}) => {
    const f = fileOf(key);
    let txt;
    try {
      txt = fs.readFileSync(f, 'utf8');
    } catch {
      return null;
    }
    if (allowExpired) return txt;
    const expFile = f + '.exp';
    try {
      const exp = Number(fs.readFileSync(expFile, 'utf8'));
      if (exp && Date.now() > exp) return null;
    } catch {}
    return txt;
  };

  // 某个键是否已经过期（用来决定要不要后台刷新）
  const isExpired = (key) => {
    const expFile = fileOf(key) + '.exp';
    try {
      const exp = Number(fs.readFileSync(expFile, 'utf8'));
      return !!exp && Date.now() > exp;
    } catch {
      return false;
    }
  };

  // 写临时文件再 rename，避免并发读到半个文件
  const writeAtomic = (file, data) => {
    const tmp = file + '.tmp' + Math.random().toString(36).slice(2);
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  };

  // 清掉过期超过 GRACE_MS 的文件。
  // 为什么不立刻删：stale-while-revalidate 要读旧值（见 readRaw 的注释）。
  // 但也不能一直留着 —— 删掉的仓库、改过名的键都会积在 cache 目录里。
  // 给 1 天宽限：过期后 1 天内还可能被当成 stale 读出，之后就没用了。
  const GRACE_MS = 24 * 60 * 60 * 1000;

  const sweep = () => {
    let removed = 0;
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return 0;
    }
    const now = Date.now();
    for (const name of names) {
      // 临时文件（writeAtomic 中途崩了会留下）：超过 10 分钟就清
      if (name.includes('.tmp')) {
        try {
          const st = fs.statSync(path.join(dir, name));
          if (now - st.mtimeMs > 10 * 60 * 1000) { fs.unlinkSync(path.join(dir, name)); removed++; }
        } catch {}
        continue;
      }
      if (!name.endsWith('.exp')) continue;
      try {
        const f = path.join(dir, name);
        const exp = Number(fs.readFileSync(f, 'utf8'));
        if (!exp || now <= exp + GRACE_MS) continue;
        fs.unlinkSync(f);
        // 对应的数据文件也一起删
        try { fs.unlinkSync(path.join(dir, name.slice(0, -4))); } catch {}
        removed++;
      } catch {}
    }
    return removed;
  };

  return {
    sweep,

    async get(key, type, opts = {}) {
      const txt = readRaw(key, opts);
      if (txt === null) return null;
      if (type === 'json') {
        try { return JSON.parse(txt); } catch { return null; }
      }
      return txt;
    },

    async put(key, value, opts = {}) {
      const f = fileOf(key);
      writeAtomic(f, typeof value === 'string' ? value : JSON.stringify(value));
      if (opts.expirationTtl) {
        writeAtomic(f + '.exp', String(Date.now() + opts.expirationTtl * 1000));
      } else {
        try { fs.unlinkSync(f + '.exp'); } catch {}
      }
    },

    // 这个键是否已经过期（过期后仍可 get(..., {allowExpired:true}) 读到旧值）
    isExpired,

    async delete(key) {
      for (const f of [fileOf(key), fileOf(key) + '.exp']) {
        try { fs.unlinkSync(f); } catch {}
      }
    },

    // 返回形状：{ keys: [{ name }] }
    async list(opts = {}) {
      const limit = opts.limit || 1000;
      const prefix = opts.prefix || '';
      const keys = [];
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.json')) continue;
        if (name.endsWith('.json.exp')) continue;
        let key;
        try { key = decodeURIComponent(name.slice(0, -5)); } catch { continue; }
        if (prefix && !key.startsWith(prefix)) continue;
        if (readRaw(key) === null) continue; // 已过期的跳过
        keys.push({ name: key });
        if (keys.length >= limit) break;
      }
      return { keys, list_complete: true };
    },
  };
}
