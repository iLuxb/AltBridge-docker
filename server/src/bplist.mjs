// src/bplist.mjs — 用 bplist-parser（纯 JS，无原生依赖）解析 XML / 二进制 plist

import { parseBuffer } from "bplist-parser";
import { Buf } from "./buffer.mjs";
import { parseXmlPlist } from "./xmlplist.mjs";

// bplist-parser 内部直接调用全局 Buffer（toString('latin1')、readDoubleBE 等），
// 解析前补一个精简实现。
function ensureBuffer() {
  if (typeof globalThis.Buffer === "undefined") globalThis.Buffer = Buf;
}

// 统一成 Uint8Array
function toU8(data) {
  if (data instanceof Uint8Array) return data;
  if (data && data.buffer) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(data);
}

async function parseRaw(data) {
  ensureBuffer();
  const buf = toU8(data);
  // 先看是不是 XML plist：有些仓库的 Info.plist 是 XML 而不是 bplist00，
  // bplist-parser 遇到 XML 会直接抛 "Invalid binary plist"，导致整个仓库丢掉。
  const head = new TextDecoder('utf-8').decode(buf.subarray(0, 64)).trimStart();
  if (head.startsWith('<')) {
    const xml = new TextDecoder('utf-8').decode(buf);
    const parsed = parseXmlPlist(xml);
    if (!parsed) throw new Error('XML plist 解析失败');
    return parsed;
  }
  const out = await parseBuffer(Buf.from(buf));
  return Array.isArray(out) ? out[0] : out;
}

async function parsePlist(data) {
  return pickFields(await parseRaw(data));
}

// 完整 dict（entitlements 文件用，不做字段挑选）
async function parsePlistDict(data) {
  const d = await parseRaw(data);
  return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
}

// 从解析结果里挑出我们需要的字段
function pickFields(d) {
  if (!d || typeof d !== 'object') return {};
  const pick = ['CFBundleIdentifier', 'CFBundleShortVersionString', 'CFBundleVersion',
    'CFBundleDisplayName', 'CFBundleName', 'MinimumOSVersion', 'LSMinimumSystemVersion',
    'MaximumOSVersion', 'MaxOSVersion', 'LSMaximumSystemVersion', 'UIDeviceFamily'];
  // 隐私用途说明（appPermissions.privacy 用）：NS*UsageDescription 全部保留
  for (const k of Object.keys(d)) {
    if (/^NS[A-Za-z]+UsageDescription$/.test(k)) pick.push(k);
  }
  const r = {};
  for (const k of pick) {
    if (!(k in d)) continue;
    let v = d[k];
    if (k === 'UIDeviceFamily') {
      if (v && typeof v === 'object' && !Array.isArray(v)) v = Object.values(v);
      v = Array.isArray(v) ? v.filter((x) => typeof x === 'number') : [1];
    }
    r[k] = typeof v === 'object' && !Array.isArray(v) ? String(v) : v;
  }
  return r;
}

export { parsePlist as default, parsePlist, parsePlistDict };
