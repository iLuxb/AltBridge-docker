// src/xmlplist.mjs — 极简 XML plist 解析器
//
// bplist-parser 只认 "bplist00" 二进制格式；有些仓库的 Info.plist 是
// XML 格式（<?xml ... <plist version="1.0">），它直接报
// "Invalid binary plist. Expected 'bplist0?' at offset 0."，
// 导致整个仓库被当成「IPA 读取失败」而丢掉（实测 E5N97/helix 等）。
//
// 这里只解析 Info.plist 会用到的类型：dict / array / string / integer /
// real / true / false / date / data。够用就行，不做完整 DTD 支持。

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function unescape(s) {
  return s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENT[e.toLowerCase()] ?? m;
  });
}

/**
 * 解析 XML plist 文本，返回根对象（通常是 dict）。
 * 输入不是 XML plist 时返回 null。
 */
export function parseXmlPlist(text) {
  const s = String(text || '');
  if (!/<plist[\s>]/i.test(s)) return null;

  // 切 token：<tag>...</tag> / <key>..</key> 以及跳过注释与声明
  const re = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[\s\S]*?>|<\/([\w]+)\s*>|<([\w]+)(?:\s[^>]*)?\/?>|([^<]+)/g;
  const tokens = [];
  let m;
  while ((m = re.exec(s))) {
    if (m[1]) tokens.push({ type: 'close', name: m[1].toLowerCase() });
    else if (m[2]) tokens.push({ type: 'open', name: m[2].toLowerCase(), self: /\/\s*$/.test(m[0]) });
    else if (m[3] !== undefined && m[3].trim()) tokens.push({ type: 'text', value: m[3] });
  }

  let i = 0;
  const peek = () => tokens[i];

  function parseValue(tag) {
    // 已经读到 <tag> 或 <tag/>
    const t = tokens[i];
    i++;
    if (!t || t.type !== 'open') return undefined;
    if (t.self) {
      if (t.name === 'true') return true;
      if (t.name === 'false') return false;
      return null;
    }
    switch (t.name) {
      case 'dict': {
        const o = {};
        while (i < tokens.length) {
          const tk = tokens[i];
          if (tk.type === 'close' && tk.name === 'dict') { i++; break; }
          if (tk.type === 'open' && tk.name === 'key') {
            i++;
            let key = '';
            while (i < tokens.length && !(tokens[i].type === 'close' && tokens[i].name === 'key')) {
              if (tokens[i].type === 'text') key += tokens[i].value;
              i++;
            }
            i++; // 跳过 </key>
            const val = parseValue(peek()?.name);
            o[unescape(key).trim()] = val;
          } else {
            i++;
          }
        }
        return o;
      }
      case 'array': {
        const arr = [];
        while (i < tokens.length) {
          const tk = tokens[i];
          if (tk.type === 'close' && tk.name === 'array') { i++; break; }
          arr.push(parseValue(tk?.name));
        }
        return arr;
      }
      case 'string':
      case 'date':
      case 'data':
      case 'integer':
      case 'real': {
        let body = '';
        while (i < tokens.length && !(tokens[i].type === 'close' && tokens[i].name === t.name)) {
          if (tokens[i].type === 'text') body += tokens[i].value;
          i++;
        }
        i++; // 跳过闭合
        const v = unescape(body).trim();
        if (t.name === 'integer') return Number(v);
        if (t.name === 'real') return Number(v);
        return body.trim();
      }
      case 'true': return true;
      case 'false': return false;
      default: {
        // 未知标签：跳过到闭合
        let depth = 1;
        while (i < tokens.length && depth > 0) {
          const tk = tokens[i];
          if (tk.type === 'open' && !tk.self) depth++;
          else if (tk.type === 'close') depth--;
          i++;
        }
        return null;
      }
    }
  }

  // 找 <plist>，然后取它里面的第一个 value
  while (i < tokens.length) {
    const t = peek();
    if (t.type === 'open' && t.name === 'plist') { i++; break; }
    i++;
  }
  while (i < tokens.length) {
    const t = peek();
    if (t.type === 'open') return parseValue(t.name);
    i++;
  }
  return null;
}

export default parseXmlPlist;
