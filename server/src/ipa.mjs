// src/ipa.mjs — 从远程 IPA 精准读取 Info.plist（不整包下载）
// 关键事实：App Store / GitHub 产出的 IPA 大量使用 data descriptor（flag=8, csize=0）
// 所以必须读 EOCD + Central Directory，拿到真实 offset/size，再 Range 拉那一段。

import { fetchGithub } from './proxy.mjs';

const CHUNK = 256 * 1024;

// prefix：GitHub 镜像前缀（可空）。镜像失败会自动回退直连，见 proxy.mjs
async function rangeFetch(url, headers, start, end, prefix) {
  const r = await fetchGithub(url, {
    headers: { 'user-agent': 'gh2source', ...headers, range: `bytes=${start}-${end}` },
    redirect: 'follow',
    // 读 IPA 的 Range 请求本身就要拉几百 KB~几 MB，给 12s；
    // 镜像超过这个时间就判定为不可用，回退直连
    timeout: 12000,
  }, prefix);
  if (!r.ok && r.status !== 206) throw new Error('HTTP ' + r.status + ' for ' + start + '-' + end);
  return new Uint8Array(await r.arrayBuffer());
}

async function tailFetch(url, headers, size, n = CHUNK, prefix) {
  const start = Math.max(0, size - n);
  return { buf: await rangeFetch(url, headers, start, size - 1, prefix), start };
}

function findEocd(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = buf.byteLength - 22; i >= 0; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) return i;
  }
  return -1;
}

// 读中央目录，返回条目数组 {name, method, csize, lho}
async function readCentralDirectory(url, headers, size, prefix) {
  // 1) 尾部找 EOCD
  let { buf: tail, start: tailStart } = await tailFetch(url, headers, size, 128 * 1024, prefix);
  let eo = findEocd(tail);
  if (eo < 0) { // 再往大读
    ({ buf: tail, start: tailStart } = await tailFetch(url, headers, size, 2 * 1024 * 1024, prefix));
    eo = findEocd(tail);
    if (eo < 0) throw new Error('找不到 EOCD（不是 zip 或超过 2MB 注释）');
  }
  const dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let cdSize = dv.getUint32(eo + 12, true);
  let cdOffset = dv.getUint32(eo + 16, true);
  let total = dv.getUint16(eo + 10, true);
  // zip64
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    for (let i = eo - 20; i >= 0; i--) {
      if (dv.getUint32(i, true) === 0x07064b50) {
        const z64off = Number(dv.getBigUint64(i + 8));
        const z = await rangeFetch(url, headers, z64off, z64off + 56, prefix);
        const zd = new DataView(z.buffer);
        total = Number(zd.getBigUint64(32));
        cdSize = Number(zd.getBigUint64(40));
        cdOffset = Number(zd.getBigUint64(48));
        break;
      }
    }
  }
  // 2) CD 是否已在尾部缓冲里
  let cd, cdBase;
  const relStart = cdOffset - tailStart;
  if (relStart >= 0) { cd = tail.subarray(relStart, relStart + cdSize); cdBase = cdOffset; }
  else { cd = await rangeFetch(url, headers, cdOffset, cdOffset + cdSize - 1, prefix); cdBase = cdOffset; }

  const dv2 = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const out = [];
  let p = 0;
  for (let n = 0; n < total && p + 46 <= cd.byteLength; n++) {
    if (dv2.getUint32(p, true) !== 0x02014b50) break;
    const method = dv2.getUint16(p + 10, true);
    const csize = dv2.getUint32(p + 20, true);
    const nl = dv2.getUint16(p + 28, true);
    const el = dv2.getUint16(p + 30, true);
    const cl = dv2.getUint16(p + 32, true);
    const lho = dv2.getUint32(p + 42, true);
    const name = new TextDecoder().decode(cd.subarray(p + 46, p + 46 + nl));
    out.push({ name, method, csize, lho });
    p += 46 + nl + el + cl;
  }
  return out;
}

async function inflateRaw(u8) {
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([u8]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// 读单个条目：一次请求拿「local header(≤1KB) + 文件数据」，省一个子请求
async function readEntryData(url, headers, entry, prefix) {
  const HEAD = 1024;
  const buf = await rangeFetch(url, headers, entry.lho, entry.lho + HEAD + entry.csize - 1, prefix);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const nl = dv.getUint16(26, true);
  const el = dv.getUint16(28, true);
  const dataStart = 30 + nl + el; // 相对 buf 起点
  const raw = buf.subarray(dataStart, dataStart + entry.csize);
  return entry.method === 0 ? raw : await inflateRaw(raw);
}

// 读整个 IPA 的 Info.plist
async function readInfoPlist(url, headers, size, entries, prefix) {
  const list = entries || (await readCentralDirectory(url, headers, size, prefix));
  const target = list.find((e) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(e.name));
  if (!target) throw new Error('IPA 里没有 Payload/*.app/Info.plist');
  return { data: await readEntryData(url, headers, target, prefix), appDir: target.name.split('/')[1] };
}

// 从 IPA 里挑一张「散装」AppIcon png（assets 没被 actool 编进 Assets.car 时才有）。
// 优先选最大的（通常是 @3x 或 ipad 版），避免小尺寸发虚。
function pickBundleIconEntry(entries) {
  const cands = entries.filter((e) => /^Payload\/[^/]+\.app\/AppIcon[^/]*\.png$/i.test(e.name));
  if (!cands.length) return null;
  return cands.sort((a, b) => b.csize - a.csize)[0];
}

export { readInfoPlist, readCentralDirectory, readEntryData, pickBundleIconEntry };

