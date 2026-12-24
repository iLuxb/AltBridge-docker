// src/localize.mjs — 把应用描述 / 更新日志本地化成简体中文（可选，默认关）
//
// 用 OpenAI 兼容的 /chat/completions 接口（DeepSeek、OpenAI、Gemini 兼容层、
// 以及任何自建网关都行），配置在 KV config:llm = { baseURL, model, apiKey }。
//
// 设计要点（尽量省钱）：
//   - 只翻「不是中文为主」的文本：中文为主的原文不动，省钱
//   - 结果按原文的 sha256 缓存在 KV localize:<hash>（长 TTL）——
//     同一段 Release 正文永远只翻一次
//   - 翻译失败不抛错：返回原文，源照常输出
//   - 只翻到「够用」：单段太长的截断（MAX_CHARS）
//
// 这个模块只走 fetch。

const CACHE_PREFIX = 'localize:';
const CACHE_TTL = 30 * 24 * 60 * 60;   // 30 天
const TIMEOUT = 20000;                 // 单次 LLM 请求超时 20s
const MAX_CHARS = 4000;                // 单段最多翻这么多字（太长的截断）
const CONCURRENCY = 3;                 // 同时跑几个翻译请求

// ---------- 语言检测 ----------

/** 中文字符 / (中文字符 + 英文字母) 的比例 */
export function cjkRatio(text) {
  const s = String(text || '');
  let cjk = 0, latin = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
    else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) latin++;
  }
  const total = cjk + latin;
  return total ? cjk / total : 0;
}

/**
 * 需不需要翻译成中文？
 *   - 中文为主（比例 >= 0.4）→ 不用
 *   - 英文为主 / 中英混杂 → 要（翻成纯中文）
 *   - 没有文字（纯数字/符号）→ 不用
 */
export function needsLocalize(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  // 没有字母/汉字（纯数字、符号、emoji）：不用翻
  if (!/[A-Za-z\u4e00-\u9fff]/.test(s)) return false;
  const r = cjkRatio(s);
  return r < 0.4;
}

// ---------- LLM 调用 ----------

function normalizeBase(baseURL) {
  let u = String(baseURL || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  u = u.replace(/\/+$/, '');
  return u;
}

/**
 * 调一次 OpenAI 兼容接口翻译。返回译文（字符串）或 null。
 * llm = { baseURL, model, apiKey }
 */
export async function translateText(text, llm, opts = {}) {
  const src = String(text || '').trim();
  if (!src || !llm || !llm.baseURL || !llm.model) return null;
  const { fetchImpl = fetch, timeout = TIMEOUT, log = () => {} } = opts;
  const base = normalizeBase(llm.baseURL);
  const url = base + '/chat/completions';

  // 太长的截断（保留开头的语言提示、结构）
  let input = src;
  let truncated = false;
  if (input.length > MAX_CHARS) { input = input.slice(0, MAX_CHARS); truncated = true; }

  const sys = '你是翻译。把用户给出的文本翻译成简体中文。要求：'
    + '1) 保持原有 Markdown 结构（标题行、列表项「•」/数字、缩进、空行）不变，不要改变换行位置；'
    + '2) 代码/专有名词/API 名/版本号保持原样；'
    + '3) 已经是中文的部分不要重复翻译；中英混杂时只翻英文部分；'
    + '4) 只输出译文本身，不要任何解释、前缀或前后缀；'
    + '5) 如果原文已经是中文为主，原样返回。';

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(llm.apiKey ? { authorization: `Bearer ${llm.apiKey}` } : {}),
      },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: llm.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: input },
        ],
      }),
    });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      log(`[本地化] LLM HTTP ${r.status}: ${String(t).slice(0, 200)}`);
      return null;
    }
    const j = await r.json();
    const out = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if (!out) return null;
    let out2 = String(out).trim();
    // 去掉模型偶尔加的代码围栏
    out2 = out2.replace(/^```[a-z]*\n/i, '').replace(/\n```$/i, '').trim();
    if (!out2) return null;
    // 截断过的话，加个省略号提示（不然客户端以为日志只有一半）
    if (truncated) out2 += '\n…';
    return out2;
  } catch (e) {
    log(`[本地化] LLM 调用失败: ${String((e && e.message) || e).slice(0, 200)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 带 KV 缓存的本地化 ----------

// 简易 sha256（hex）：用 WebCrypto 的 subtle；纯 JS 实现也可
async function sha256Hex(s) {
  try {
    const buf = new TextEncoder().encode(s);
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    // 极少数环境没有 subtle：退化成简单的 FNV（只用于 cache key）
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16);
  }
}

/**
 * 本地化一段文字（带 KV 缓存）。返回译文或原文。
 * cache 是 env.CACHE。llm 见上。
 */
export async function localizeText(text, { cache, llm, fetchImpl, log }) {
  const src = String(text || '');
  if (!needsLocalize(src)) return text;
  // 缓存 key 带上模型名：换模型后译文会重新生成（否则会一直用旧模型的译文）
  const key = CACHE_PREFIX + (llm && llm.model ? llm.model.replace(/[^a-z0-9._-]/gi, '_') + ':' : '') + (await sha256Hex(src));
  if (cache) {
    try {
      const hit = await cache.get(key, null, { allowExpired: true });
      if (hit) return hit;
    } catch {}
  }
  const out = await translateText(src, llm, { fetchImpl, log });
  if (!out) return text;
  if (cache) {
    try { await cache.put(key, out, { expirationTtl: CACHE_TTL }); } catch {}
  }
  return out;
}

/**
 * 对一个 app 对象做本地化（in-place）。字段：
 *   - localizedDescription（应用描述）
 *   - versionDescription（顶层更新日志）
 *   - versions[].localizedDescription（各版本更新日志）
 * 只有 needsLocalize 的字段才会去翻。
 */
export async function localizeApp(app, opts) {
  if (!app) return app;
  if (typeof app.localizedDescription === 'string') {
    app.localizedDescription = await localizeText(app.localizedDescription, opts);
  }
  if (Array.isArray(app.versions)) {
    for (const v of app.versions) {
      if (v && typeof v.localizedDescription === 'string') {
        v.localizedDescription = await localizeText(v.localizedDescription, opts);
      }
    }
  }
  if (typeof app.versionDescription === 'string') {
    app.versionDescription = await localizeText(app.versionDescription, opts);
  }
  return app;
}

/**
 * 对一组 app 做本地化（限并发）。失败不抛。
 * opts = { cache, llm, fetchImpl, log, concurrency }
 */
export async function localizeApps(apps, opts) {
  const list = Array.isArray(apps) ? apps : [];
  const n = Math.max(1, opts.concurrency || CONCURRENCY);
  const queue = list.slice();
  const runners = Array.from({ length: Math.min(n, queue.length) }, async () => {
    while (queue.length) {
      const app = queue.shift();
      try { await localizeApp(app, opts); } catch {}
    }
  });
  await Promise.all(runners);
  return apps;
}
