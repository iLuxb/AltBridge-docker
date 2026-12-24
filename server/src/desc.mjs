// desc.mjs — 描述文本处理
//
// 调研结论（SideStore/SideStore PR #897、altstoreio/AltStore 源码）：
//   SideStore ≥ 0.6.0  → 用 MarkdownKit 解析标题/列表/粗体/斜体/链接/代码
//   AltStore Classic   → 纯文本（只把裸 URL 变可点）
//   gnoix 等第三方    → 纯文本
// 所以默认保留 Markdown 原文，只做「不改变内容」的清理。

/**
 * 默认：保留 Markdown 原文，仅做安全的归一化。
 * - \r\n → \n（AltStore 不做归一化，CRLF 会显示成多余空行）
 * - 去掉 HTML 注释（无意义噪音，所有客户端都不渲染）
 * - 去掉行尾空白，压缩 3+ 连续空行
 */
function normalizeMarkdown(body) {
  if (!body) return '';
  return String(body)
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 可选：给不解析 Markdown 的客户端（gnoix / AltStore）用的纯文本版。
 * 由 ?plain=1 触发，不改变默认行为。
 */
function toPlainText(body, { maxLen = 2000 } = {}) {
  if (!body) return '';
  let s = normalizeMarkdown(body);

  s = s.replace(/^```[^\n]*\n([\s\S]*?)^```\s*$/gm, (_, code) => code.trim());
  s = s.replace(/<img[^>]*?alt="([^"]*)"[^>]*>/gi, '$1').replace(/<[^>]+>/g, '');
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (_, t, u) => (t.trim() === u ? u : `${t} (${u})`));
  // 标题：去掉 # 但保留单独成行
  s = s.replace(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, (_, t) => `\n${t.trim()}\n`);
  s = s.replace(/^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, '');
  s = s.replace(/^[ \t]{0,3}>[ \t]?/gm, '');
  s = s.replace(/^([ \t]*)[*+-][ \t]+/gm, (m, i) => `${i}• `);
  s = s.replace(/`{1,3}([^`]+)`{1,3}/g, '$1');
  s = s.replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2');
  s = s.replace(/\*(?=\S)([^*\n]+?)(?<=\S)\*/g, '$1');
  s = s.replace(/(^|[^A-Za-z0-9])_(?=\S)([^_\n]+?)(?<=\S)_(?![A-Za-z0-9])/gm, '$1$2');

  s = s.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();

  if (s.length > maxLen) {
    const cut = s.slice(0, maxLen);
    const at = cut.lastIndexOf('\n');
    s = (at > maxLen * 0.6 ? cut.slice(0, at) : cut).trimEnd() + '\n…';
  }
  return s;
}

/**
 * 副标题：从完整描述里提炼一句话。
 * 客户端会把 subtitle 和 localizedDescription 都显示出来，
 * 如果两处填同一段话，用户就会看到「两遍应用简介」。
 *
 * 规则：取第一句（。！？.!? 或换行），去掉 Markdown 标记，超长截断。
 */
function toSubtitle(body, fallback = '', { maxLen = 60 } = {}) {
  let s = toPlainText(normalizeMarkdown(String(body || '')));
  // 只取第一段
  s = s.split(/\n\s*\n/)[0] || '';
  // 再取第一句
  const m = s.match(/^[\s\S]*?[。！？!?](?![^（(]*[)）])/);
  if (m) s = m[0];
  s = s.replace(/\s+/g, ' ').trim().replace(/[。．]$/, '');
  if (!s) return String(fallback || '').trim() || '来自 GitHub Release';
  if (s.length > maxLen) {
    const cut = s.slice(0, maxLen);
    // 尽量在空格处断开，不要切断英文单词；中文没有空格就直接截
    const sp = cut.lastIndexOf(' ');
    const at = sp > maxLen * 0.6 ? cut.slice(0, sp) : cut;
    s = at.trimEnd().replace(/[,，、;；:：\-]+$/, '') + '…';
  }
  return s;
}


// ============================================================
// cleanMarkdown —— 把 GitHub Release 的原始 Markdown 整理成「好读的纯文本」
//
// 背景：Release 正文是作者随手写的 Markdown，AltStore 客户端里常常显示成
// 「### 标题」「> [!IMPORTANT]」「---」「```js」这种原始符号，很乱。
// 这里统一做一次规整，保留结构（标题 / 列表 / 段落），去掉语法噪音。
//
// 规则（按顺序）：
//   1. 代码围栏 ```lang ... ``` → 去掉围栏，内容保留（多行缩进两格）
//   2. HTML：<img alt="x"> → x；<br> → 换行；<details>/<summary> → 展开；其它标签剥掉
//   3. 图片 Markdown ![alt](url) → alt（无 alt 就丢）
//   4. 链接 [text](url) → text（url 与 text 相同就只留 url；url 是相对地址时保留 text）
//   5. GitHub alerts：> [!IMPORTANT] 这类 → 去掉标记行，保留引用里的正文
//   6. 引用 > xxx → 去掉 >（保留文字）
//   7. 分割线 --- / *** / ___ → 去掉
//   8. 标题 ### xxx → 单独成行，去掉 #（可选保留成「【xxx】」？不，纯文本更干净）
//   9. 列表 - / * / 1. → 统一成「• 」（缩进按层级保留，每级 2 空格）
//  10. 表格 | a | b |  → 每行转成「a ｜ b」（去掉分隔行 |---|---|）
//  11. 行内格式 **粗体** *斜体* `代码` ~~删除~~ → 去掉符号保留文字
//  12. 压缩空行、去行尾空白
// ============================================================
function cleanMarkdown(body) {
  if (!body) return '';
  let s = String(body).replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '');

  // ---- 1. 代码围栏 ----
  // ```lang\n...\n``` → 内容缩进两格；单行的 ``` `code` ``` 也处理
  s = s.replace(/^[ \t]{0,3}```[^\n`]*\n?([\s\S]*?)^[ \t]{0,3}```[ \t]*$/gm, (_, code) => {
    const c = code.replace(/\n+$/, '');
    if (!c.trim()) return '';
    return c.split('\n').map((l) => (l.trim() ? '  ' + l.replace(/^[ \t]+/, '') : '')).join('\n');
  });

  // ---- 2. HTML ----
  // alt 是 "image" / "图片" 这类 GitHub 自动填的默认值就没意义，直接丢掉
  const usefulAlt = (a) => {
    const t = String(a || '').trim();
    return /^(image|img|图片|截图|screenshot)$/i.test(t) ? '' : t;
  };
  s = s.replace(/<img[^>]*?alt=["']([^"']*)["'][^>]*>/gi, (_, alt) => usefulAlt(alt));
  s = s.replace(/<img[^>]*>/gi, '');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/?(details|summary)[^>]*>/gi, '\n');
  s = s.replace(/<\/?(p|div|li|tr|h[1-6])[^>]*>/gi, '\n');
  // 表格单元格
  s = s.replace(/<\/t[dh]>\s*(?=<t[dh])/gi, ' ｜ ');
  s = s.replace(/<\/?(table|thead|tbody|tr|t[dh])[^>]*>/gi, '\n');
  // 其它标签：带内容保留内容，纯标签去掉
  s = s.replace(/<[a-zA-Z][^>]*>/g, '');
  s = s.replace(/<\/[a-zA-Z]+>/g, '');

  // ---- 3. 图片 ----
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt) => usefulAlt(alt));
  s = s.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, '$1');

  // ---- 4. 链接 ----
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, text, url) => {
    const t = text.trim();
    const u = url.trim();
    if (!t || t === u) return u;
    // 链接文字本身就是网址 / 锚点链接（#xxx）→ 只留文字
    if (/^https?:\/\//.test(t) || u.startsWith('#')) return t;
    // 「文字 (url)」太啰嗦：保留文字就够了，网址放在里面有噪音
    return t;
  });
  // 引用式链接 [text][ref]
  s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');
  // 自动链接 <https://...>
  s = s.replace(/<((?:https?|mailto):[^>\s]+)>/g, '$1');

  // ---- 5. GitHub alerts ----
  // 形如：> [!IMPORTANT]  或  > [!NOTE] 标题
  s = s.replace(/^[ \t]*>[ \t]*\[!(?:IMPORTANT|NOTE|TIP|WARNING|CAUTION)\][ \t]*.*$/gm, '');
  // 整行只有引用符号（alert 里的空行）也去掉
  s = s.replace(/^[ \t]*>[ \t]*$/gm, '');

  // ---- 6. 引用 ----
  s = s.replace(/^([ \t]*)>[ \t]?/gm, '$1');

  // ---- 7. 分割线 ----
  // 必须在列表修复之前处理（--- 看起来像列表）
  s = s.replace(/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/gm, '');

  // ---- 8. 标题 ----
  // 每个标题前后留空行，避免和正文粘在一起
  s = s.replace(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm, (_, t) => `\n${t.trim()}\n`);

  // ---- 9. 表格 ----
  // 分隔行 |---|---| 去掉；其余行把 | 换成 ｜
  s = s.replace(/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(?:\|[ \t]*:?-{2,}:?[ \t]*)+\|?[ \t]*$/gm, '');
  s = s.replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_, row) => {
    const cells = row.split('|').map((c) => c.trim()).filter((c, i, a) => !(c === '' && (i === 0 || i === a.length - 1)));
    if (!cells.length) return '';
    return cells.join(' ｜ ');
  });

  // ---- 10. 列表 ----
  // 无序列表 - * + → •；有序列表保留数字序号（1. xxx）
  s = s.replace(/^([ \t]*)(?:[-*+]|(\d+)[.)、])[ \t]+(.*)$/gm, (_, indent, num, text) => {
    const level = Math.min(4, Math.floor(indent.replace(/\t/g, '  ').length / 2));
    const marker = num ? `${num}. ` : '• ';
    return `${'  '.repeat(level)}${marker}${text}`;
  });
  // 嵌套列表：在父项下表面前加一个空行？不需要；客户端能显示缩进

  // ---- 11. 行内格式 ----
  // 先合并「硬换行」：英文段落常被作者按 80 列折行，客户端会把它们显示成两行。
  // 规则：一行结尾不是标点且下一行不是列表/标题/空行 → 拼成同一行。
  // （列表项内部的续行要保留缩进层级，所以只对纯文本段落做合并）
  s = s.replace(/`{1,3}([^`\n]+)`{1,3}/g, '$1');
  // 粗体可能跨行（**xxx\n  yyy**），允许匹配换行但不要跨过空行
  s = s.replace(/(\*\*|__)(?=\S)((?:[^\n]|\n(?!\n))*?)(?<=\S)\1/g, '$2');
  s = s.replace(/~~(?=\S)((?:[^\n]|\n(?!\n))*?)(?<=\S)~~/g, '$1');
  s = s.replace(/\*(?=\S)([^*\n]+?)(?<=\S)\*/g, '$1');
  s = s.replace(/(^|[^A-Za-z0-9])_(?=\S)([^_\n]+?)(?<=\S)_(?![A-Za-z0-9])/gm, '$1$2');
  // 转义字符 \* \_ → * _
  s = s.replace(/\\([\\`*_{}\[\]()#+\-.!|>])/g, '$1');

  // ---- 12. 英文硬换行合并 ----
  // Release 正文里英文段落常按 80/100 列折行（GitHub 渲染时是一个段落），
  // 客户端不会自动合并 → 显示成断开的几行，很难看。
  // 规则：一行以字母/数字/逗号/括号等结尾（不是句末标点），下一行也是普通正文
  // （不是列表 / 标题 / 空行 / 引用）→ 用空格拼成一个段落。
  // 中文不合并（中文本来就不该有空格）。
  {
    const lines = s.split('\n');
    const isSpecial = (l) => /^\s*$/.test(l) || /^\s*• /.test(l) || /^\s*\d+\. /.test(l)
      || /^\s{2,}\S/.test(l);   // 缩进行（子项/代码）不参与合并
    const endsSentence = (l) => /[.!?。！？:：;；」』）)\]"”’]$/.test(l.trim());
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      let cur = lines[i];
      while (
        cur.trim() && !isSpecial(cur) && !endsSentence(cur)
        && i + 1 < lines.length && lines[i + 1].trim() && !isSpecial(lines[i + 1])
        && /[A-Za-z0-9,]$/.test(cur.trim())
        && /^[A-Za-z0-9(]/.test(lines[i + 1].trim())
      ) {
        i++;
        cur = cur.replace(/\s+$/, '') + ' ' + lines[i].trim();
      }
      out.push(cur);
    }
    s = out.join('\n');
  }

  // ---- 13. 空白 ----
  s = s
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+/, '')
    .trim();
  return s;
}

export { normalizeMarkdown, toPlainText, toSubtitle, cleanMarkdown };

