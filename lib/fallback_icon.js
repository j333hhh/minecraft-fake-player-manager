/**
 * 兜底图标生成器（零依赖）
 * ----------------------------------------------------------------
 * 用途：当某个物品在 /textures/{item,block,custom} 与资源包里都找不到真实贴图时，
 *       为其确定性地生成一张「像那么回事」的图标 PNG，保证菜单/背包永远显示图标而非文本。
 * 特点：
 *   - 不依赖 canvas/pngjs/sharp，仅用内置 zlib 手写 PNG 编码。
 *   - 颜色由物品名哈希得出（稳定且彼此可区分），中心画一个浅色圆点让它读起来像个「物品 token」。
 *   - 生成结果缓存到可写目录（打包后 asar 只读，必须落用户目录）。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// 可写目录：优先用户数据目录（打包态 asar 只读）
const HOME_DIR = process.env.USER_DATA || require('os').homedir();
const FALLBACK_DIR = path.join(HOME_DIR, '.mfpm', 'fallback-tex');
try { if (!fs.existsSync(FALLBACK_DIR)) fs.mkdirSync(FALLBACK_DIR, { recursive: true }); } catch (e) {}

const SIZE = 32;

/* ---------- 极小 PNG 编码 ---------- */
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (~c) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function encodePNG(rgba, w, h) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  // 每行前置 filter=0
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

/* ---------- 颜色工具 ---------- */
function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function hsl2rgb(h, s, l) {
  h /= 360;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => {
    const k = (n + h * 12) % 12;
    const c = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(255 * c);
  };
  return [f(0), f(8), f(4)];
}

/* ---------- 头颅 / 骷髅：画成「一个头」，而不是彩色方块 ----------
 * 玩家头颅没解析出皮肤时（离线服、NBT 缺失），以前会退到 oak_planks，
 * 看起来就是「头颅变成木板」。这里按名字给出对应肤色，画出像素风的头。
 */
const HEAD_PALETTE = [
  { re: /creeper/, base: [92, 168, 76],  dark: [46, 104, 40],  hair: [70, 140, 58] },
  { re: /zombie/,  base: [86, 140, 72],  dark: [44, 84, 38],   hair: [58, 104, 50] },
  { re: /wither/,  base: [60, 60, 62],   dark: [28, 28, 30],   hair: [40, 40, 42] },
  { re: /skeleton/, base: [214, 214, 206], dark: [140, 140, 132], hair: [176, 176, 168] },
  { re: /piglin/,  base: [214, 154, 122], dark: [140, 92, 70], hair: [92, 60, 44] },
  { re: /dragon/,  base: [58, 58, 74],   dark: [30, 30, 40],   hair: [42, 42, 56] },
];
function headColors(name) {
  const n = String(name).toLowerCase();
  for (const p of HEAD_PALETTE) if (p.re.test(n)) return p;
  // 玩家头：固定肤色 + 深棕头发（MC 观感），仅用哈希做极轻微色差以便区分
  const k = (hashStr(n) % 3) - 1;              // -1 / 0 / 1
  const base = [198 + k * 6, 149 + k * 4, 107 + k * 3];
  return { base, dark: [122, 84, 56], hair: [72 - k * 4, 48 - k * 3, 34 - k * 2] };
}
function makeHeadBuffer(name) {
  const rgba = Buffer.alloc(SIZE * SIZE * 4);
  const px = (x, y, c, a) => {
    if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
    const i = (y * SIZE + x) * 4;
    rgba[i] = c[0]; rgba[i + 1] = c[1]; rgba[i + 2] = c[2]; rgba[i + 3] = a === undefined ? 255 : a;
  };
  const rect = (x0, y0, x1, y1, c) => { for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) px(x, y, c); };
  const { base, dark, hair } = headColors(name);
  // 头轮廓（略小于满格，留透明边）
  rect(6, 3, 25, 27, dark);
  rect(7, 4, 24, 26, base);
  // 顶部头发
  rect(7, 4, 24, 9, hair);
  // 两侧鬓角
  rect(7, 10, 8, 16, hair);
  rect(23, 10, 24, 16, hair);
  // 眼睛
  rect(11, 13, 13, 17, [24, 24, 28]);
  rect(18, 13, 20, 17, [24, 24, 28]);
  // 嘴
  rect(12, 21, 19, 22, dark);
  // 左上高光，读起来更立体
  rect(9, 5, 10, 6, [255, 255, 255]);
  px(9, 5, [255, 255, 255], 90); px(10, 5, [255, 255, 255], 90);
  px(9, 6, [255, 255, 255], 90);
  return encodePNG(rgba, SIZE, SIZE);
}
function isHeadName(name) { return /(^|_)(head|skull)$/.test(String(name || '').toLowerCase()); }

/* ---------- 生成一张兜底图标 ---------- */
function makeIconBuffer(name) {
  if (isHeadName(name)) return makeHeadBuffer(name);
  const rgba = Buffer.alloc(SIZE * SIZE * 4); // 全透明
  const set = (x, y, r, g, b, a) => {
    if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
    const i = (y * SIZE + x) * 4;
    // 简单 alpha 混合（透明底）
    const af = a / 255;
    rgba[i] = Math.round(rgba[i] * (1 - af) + r * af);
    rgba[i + 1] = Math.round(rgba[i + 1] * (1 - af) + g * af);
    rgba[i + 2] = Math.round(rgba[i + 2] * (1 - af) + b * af);
    rgba[i + 3] = Math.max(rgba[i + 3], a);
  };
  const hue = hashStr(name) % 360;
  const [r, g, b] = hsl2rgb(hue, 0.55, 0.52);
  const [dr, dg, db] = hsl2rgb(hue, 0.6, 0.34);   // 边框（更深）
  const [lr, lg, lb] = hsl2rgb(hue, 0.35, 0.82);  // 中心亮点
  const pad = 3;
  for (let y = pad; y < SIZE - pad; y++) {
    for (let x = pad; x < SIZE - pad; x++) {
      const edge = (x === pad || y === pad || x === SIZE - pad - 1 || y === SIZE - pad - 1);
      set(x, y, edge ? dr : r, edge ? dg : g, edge ? db : b, 255);
    }
  }
  // 圆角透明
  const corners = [[0, 0], [SIZE - 1, 0], [0, SIZE - 1], [SIZE - 1, SIZE - 1], [1, 0], [0, 1], [SIZE - 2, 0], [0, SIZE - 2], [SIZE - 1, 1], [1, SIZE - 1]];
  for (const [cx, cy] of corners) { const i = (cy * SIZE + cx) * 4; rgba[i + 3] = 0; }
  // 中心亮点（让它读起来像个「物品 token」）
  const cc = SIZE / 2;
  for (let y = cc - 4; y < cc + 4; y++) for (let x = cc - 4; x < cc + 4; x++) {
    const d = Math.hypot(x - cc + 0.5, y - cc + 0.5);
    if (d < 3.6) set(Math.round(x), Math.round(y), lr, lg, lb, 220);
  }
  return encodePNG(rgba, SIZE, SIZE);
}

function slugify(name) {
  return String(name).replace(/[^A-Za-z0-9_.-]/g, '_').toLowerCase().slice(0, 80) || 'unknown';
}

/** 返回该物品兜底图标的 HTTP 路径（/textures/_fallback/<slug>.png） */
function fallbackUrl(name) {
  return '/textures/_fallback/' + slugify(name) + '.png';
}

/** 同步生成（若缺失）并返回缓存文件路径 */
function ensureFile(name) {
  const slug = slugify(name);
  const file = path.join(FALLBACK_DIR, slug + '.png');
  try { if (!fs.existsSync(file)) fs.writeFileSync(file, makeIconBuffer(name)); } catch (e) {}
  return file;
}

module.exports = { makeIconBuffer, fallbackUrl, ensureFile, FALLBACK_DIR, slugify };
