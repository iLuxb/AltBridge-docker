// src/iconcomposer.mjs — 把 iOS 18 的 .icon（Icon Composer）合成一张 PNG
//
// 新格式长这样（例：HotCards 仓库）：
//   app/HotCards.icon/icon.json       ← 背景渐变 + 图层顺序
//   app/HotCards.icon/Assets/*.svg    ← 图层素材（SVG）
//
// 客户端（SideStore）只认图片 URL，没法渲染这种多层结构，所以这里在服务端
// 合成：把「背景渐变 + 各图层 SVG」拼成一张大 SVG，交给 rsvg-convert 渲染成 PNG。
//
// 依赖：rsvg-convert（alpine 里是 apk add librsvg；Docker 镜像已经装了）
// 需要 child_process，没有时直接返回 null。


// ---------- 颜色 ----------
// icon.json 里的颜色写法： "srgb:0.1,0.2,0.3,1" / "display-p3:..." / "extended-gray:1,1"
function parseColor(str) {
  const s = String(str || '').trim();
  const i = s.indexOf(':');
  if (i < 0) return s || '#000';
  const space = s.slice(0, i);
  const nums = s.slice(i + 1).split(',').map((x) => parseFloat(x));
  if (nums.length < 3) return '#000';
  const [r, g, b] = nums.map((v) => Math.max(0, Math.min(255, Math.round(v * 255))));
  const a = nums.length > 3 ? nums[3] : 1;
  // display-p3 我们用 sRGB 近似（差别很小，图标上看不出来）
  const hex = (v) => v.toString(16).padStart(2, '0');
  if (a >= 1) return `#${hex(r)}${hex(g)}${hex(b)}`;
  return `rgba(${r},${g},${b},${a})`;
}

// ---------- 生成 SVG ----------
function buildComposedSvg(iconJson, svgByName) {
  const size = 1024;
  const fill = iconJson.fill || {};
  let bg = '';
  if (fill['linear-gradient'] && fill['linear-gradient'].length >= 2) {
    const cols = fill['linear-gradient'].map(parseColor);
    const o = fill.orientation || {};
    // orientation 给的是 0~1 比例（start→stop）
    const sx = o.start && typeof o.start.x === 'number' ? o.start.x : 0.5;
    const sy = o.start && typeof o.start.y === 'number' ? o.start.y : 0;
    const ex = o.stop && typeof o.stop.x === 'number' ? o.stop.x : 0.5;
    const ey = o.stop && typeof o.stop.y === 'number' ? o.stop.y : 1;
    const stops = cols.map((c, i) => `<stop offset="${i === 0 ? 0 : 1}" stop-color="${c}"/>`).join('');
    bg = `<defs><linearGradient id="bg" x1="${sx}" y1="${sy}" x2="${ex}" y2="${ey}">${stops}</linearGradient></defs>` +
      `<rect width="${size}" height="${size}" fill="url(#bg)"/>`;
  } else if (fill.solid) {
    bg = `<rect width="${size}" height="${size}" fill="${parseColor(fill.solid)}"/>`;
  }

  // Icon Composer groups 第一组在最上层，绘制时逆序（后画在上），组内图层同理
  const layers = [];
  for (const g of [...(iconJson.groups || [])].reverse()) {
    for (const l of [...(g.layers || [])].reverse()) {
      const name = l['image-name'];
      const svg = svgByName[name];
      if (!svg) continue;
      // 用 data URI 嵌进去，rsvg-convert 会当作图片渲染
      const b64 = Buffer.from(svg, 'utf8').toString('base64');
      const pos = l.position || {};
      const scale = typeof pos.scale === 'number' ? pos.scale : 1;
      const tr = pos['translation-in-points'] || [0, 0];
      const op = typeof l.opacity === 'number' ? l.opacity : 1;
      // 图层 SVG 本身就是 1024×1024 坐标系，按 scale/translate 变换
      const tf = `translate(${size / 2 + (tr[0] / 1024) * size} ${size / 2 + (tr[1] / 1024) * size}) scale(${scale}) translate(${-size / 2} ${-size / 2})`;
      layers.push(`<g opacity="${op}" transform="${tf}"><image x="0" y="0" width="${size}" height="${size}" href="data:image/svg+xml;base64,${b64}"/></g>`);
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${bg}${layers.join('')}</svg>`;
}

// ---------- 对外接口 ----------

/**
 * 这个 tree 里有没有 iOS 18 的 .icon 文件夹（AppIcon.icon / HotCards.icon …）。
 * 返回 { dir, json 路径 } 或 null。
 */
export function findIconComposer(tree) {
  if (!Array.isArray(tree)) return null;
  const json = tree.find((t) => t && /\.icon\/icon\.json$/i.test(t.path || ''));
  if (!json) return null;
  const dir = json.path.replace(/\/icon\.json$/i, ''); // "app/HotCards.icon"
  return { dir, jsonPath: json.path };
}

/**
 * 合 Thumbnail：读 icon.json + 各 SVG 图层 → 拼 SVG → rsvg-convert → PNG Buffer。
 * 任何一步失败返回 null（调用方回退到头像）。
 */
export async function composeIconPng({ tree, branch, repoPath, fetchText }) {
  try {
    const found = findIconComposer(tree);
    if (!found) return null;
    const iconJson = JSON.parse(await fetchText(found.jsonPath));
    // 找出所有图层素材
    const names = new Set();
    for (const g of iconJson.groups || []) {
      for (const l of g.layers || []) {
        if (l['image-name']) names.add(l['image-name']);
      }
    }
    const svgByName = {};
    for (const n of names) {
      const p = `${found.dir}/Assets/${n}`;
      try {
        svgByName[n] = await fetchText(p);
      } catch {
        // 单个图层缺失不影响整体
      }
    }
    const svg = buildComposedSvg(iconJson, svgByName);
    // 交给 rsvg-convert 渲染成 PNG（stdin → stdout）
    const out = await renderSvg(svg);
    return out.stdout ? Buffer.from(out.stdout) : null;
  } catch (e) {
    // 别再静默吞了：合不出来要看得到原因（rsvg 没装 / 网络 / SVG 解析失败…）
    console.warn('[iconcomposer] 合成失败:', String((e && e.message) || e).slice(0, 200));
    return null;
  }
}

// execFile 的这个版本不接受 stdin 输入，用 spawn 更稳
export async function renderSvg(svg, width = 1024) {
  const { spawn } = await import('node:child_process');
  return await new Promise((resolve, reject) => {
    const p = spawn('rsvg-convert', ['-w', String(width), '-f', 'png']);
    const chunks = [];
    let err = '';
    p.stdout.on('data', (d) => chunks.push(d));
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve({ stdout: Buffer.concat(chunks) });
      else reject(new Error('rsvg-convert 失败: ' + err.slice(0, 200)));
    });
    p.stdin.end(svg);
  });
}
