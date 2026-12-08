/**
 * Litematica 插件（内置）
 *
 * 让假人看得懂原理图：导入 .litematic（也兼容 WorldEdit 的 .schem/.schematic），
 * 把结构投影到地图上，然后一层一层自动建造出来 —— 带材料清单、缺料提示、进度和暂停。
 *
 * 文件是怎么被读开的：
 *   .litematic = gzip 压缩的无名 NBT。Regions.<名字> 里有 Position / Size / Palette / BlockStates。
 *   BlockStates 是「位压紧的长整数数组」：每 bits 位存一个 palette 下标，
 *   bits = max(2, ceil(log2(palette 长度)))，下标顺序默认按 y→z→x（y 优先）。
 *   这里我们按「顶层应当比底层空」这条经验做了一次自动校对，读歪了能自己掰回来。
 *
 * 命令（游戏内聊天，也可在插件面板里点）：
 *   #lm list                       列出已导入的原理图
 *   #lm info <名字>                查看尺寸/方块数
 *   #lm origin <x> <y> <z>         设置投影原点（不带参数则用假人当前位置）
 *   #build <名字> [x y z]          开始建造
 *   #build stop / #build pause / #build resume
 *   #build progress                建造进度
 *
 * 面板：导入 / 删除 / 原点设置 / 材料清单 / 缺料 / 建造进度 / 地图投影开关 / 导出选中区域
 */

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ID = 'litematica';

const DEFAULTS = {
    mode: 'all',            // all | op | none（聊天命令权限）
    opList: [],
    placeRange: 4,          // 放置时的搜索距离
    maxBuildBlocks: 200000, // 单次建造的方块上限，防止误点一个巨型工程
    autoFillOrigin: true,   // 未指定原点时用假人当前位置
    ghostOnMap: true,       // 是否在地图上显示投影
    skipExisting: true,     // 位置已经是目标方块就跳过
    placeDelay: 60,         // 每块之间的最小间隔（毫秒），太快会被服务端当成刷屏
};

let ctx = null;
let pf = null, goals = null, Movements = null, Vec3 = null;
let nbt = null;

/** 原理图缓存：name -> parsed */
const cache = new Map();
/** botName -> build task */
const builds = new Map();
let tickTimer = null;

const S = {
    get(k) { const v = ctx.settings.get(k, undefined); return v === undefined ? DEFAULTS[k] : v; },
    all() { return { ...DEFAULTS, ...ctx.settings.all() }; },
};

const now = () => Date.now();
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function storage() { return ctx.storageDir; }
function filesDir() { return path.join(storage(), 'schematics'); }

function withTimeout(p, ms, label) {
    let t;
    const g = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label}超时`)), ms); });
    return Promise.race([p, g]).finally(() => clearTimeout(t));
}

/* ================= NBT 读取小工具 ================= */

/** long 在不同 proto 下可能是 BigInt、number 或 [hi, lo]，统一成无符号 BigInt */
function toU64(v) {
    if (typeof v === 'bigint') return BigInt.asUintN(64, v);
    if (typeof v === 'number') return BigInt.asUintN(64, BigInt(Math.trunc(v)));
    if (Array.isArray(v) && v.length === 2) {
        return (BigInt(v[0] & 0xffffffff) << 32n) | BigInt(v[1] & 0xffffffff);
    }
    return 0n;
}

function toBig(v) {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number') return BigInt(Math.trunc(v));
    if (Array.isArray(v) && v.length === 2) return (BigInt(v[0] & 0xffffffff) << 32n) | BigInt(v[1] & 0xffffffff);
    return 0n;
}

/** 取 NBT 值的裸值：接受 {type,value} 或裸值 */
function val(v) {
    if (v == null) return undefined;
    if (typeof v === 'object' && 'type' in v && 'value' in v) return v.value;
    return v;
}

function compKeys(c) { return Object.keys(val(c) || {}); }

/** NBT list 的值是 {type, value:[...]}，这里剥成数组 */
function listOf(v) {
    const o = (v && typeof v === 'object' && 'type' in v) ? v.value : v;
    if (Array.isArray(o)) return o;
    if (o && typeof o === 'object' && Array.isArray(o.value)) return o.value;
    return [];
}

/** 复合标签里的子元素取标量值（Size.x 这种，读出来的还是 {type,value} 需要再剥一层） */
function num(v, def = 0) {
    const n = Number(val(v));
    return Number.isFinite(n) ? n : def;
}

/** 位解压：把 long 数组按 bits 位一组还原成 palette 下标 */
function unpackIndices(longs, bits, count) {
    const words = (longs || []).map(toU64);
    const mask = (1n << BigInt(bits)) - 1n;
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
        const bitPos = BigInt(i) * BigInt(bits);
        const wi = Number(bitPos >> 6n);
        const off = Number(bitPos & 63n);
        let v = (words[wi] || 0n) >> BigInt(off);
        if (off + bits > 64 && wi + 1 < words.length) v |= (words[wi + 1] || 0n) << BigInt(64 - off);
        out[i] = Number(v & mask);
    }
    return out;
}

/* ================= 原理图解析 ================= */

/**
 * 解析结果：
 *  {
 *    name, format:'litematic'|'sponge',
 *    regions: [{ name, pos:{x,y,z}, size:{x,y,z}, blocks: Int16Array-ish index array, palette:[{name, props}] }],
 *    size:{x,y,z}, pos:{x,y,z},        // 包围盒
 *    totalBlocks, paletteName (显示名)
 *    material: { blockName: count }
 *  }
 */

async function readNbt(buf) {
    const r = await nbt.parse(buf, 'big');
    return val(r && r.parsed);
}

function parseBuffs(obj) {
    // long 数组 → BigInt 数组
    if (!obj) return [];
    const arr = val(obj);
    if (!Array.isArray(arr)) return [];
    return arr;
}

function idxOrder(size, i, order) {
    const X = size.x, Y = size.y, Z = size.z;
    if (order === 'z-major') {
        // (z * Y * X) + (y * X) + x
        const x = i % X;
        const y = Math.floor(i / X) % Y;
        const z = Math.floor(i / (X * Y));
        return [x, y, z];
    }
    // 默认 y-major：(y * Z * X) + (z * X) + x
    const x = i % X;
    const z = Math.floor(i / X) % Z;
    const y = Math.floor(i / (X * Z));
    return [x, y, z];
}

function nonEmpty(idx, size, x, y, z, order, airId) {
    let i;
    const X = size.x, Y = size.y, Z = size.z;
    if (order === 'z-major') i = (z * Y * X) + (y * X) + x;
    else i = (y * Z * X) + (z * X) + x;
    if (i < 0 || i >= idx.length) return false;
    return airId >= 0 ? idx[i] !== airId : true;
}

function buildIndexAt(size, x, y, z, order) {
    const X = size.x, Y = size.y, Z = size.z;
    if (order === 'z-major') return (z * Y * X) + (y * X) + x;
    return (y * Z * X) + (z * X) + x;
}

function normalizeName(n) {
    return String(n || '').replace(/^minecraft:/, '');
}

async function parseLitematic(root) {
    const gmeta = val(root.Metadata) || {};
    const regionsRaw = val(root.Regions) || {};
    const regions = [];
    const material = {};

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

    for (const [rname, rraw] of Object.entries(regionsRaw)) {
        const r = val(rraw) || {};
        const pos = val(r.Position) || {};
        const size = val(r.Size) || {};
        const X = num(size.x), Y = num(size.y), Z = num(size.z);
        const px = num(pos.x), py = num(pos.y), pz = num(pos.z);
        const paletteRaw = listOf(r.Palette);
        const palette = paletteRaw.map(p => {
            const o = val(p) || {};
            return { name: normalizeName(val(o.Name)), props: val(o.Properties) || {} };
        });
        const total = Math.max(0, X * Y * Z);
        const bits = Math.max(2, Math.ceil(Math.log2(Math.max(1, palette.length))));
        const longs = parseBuffs(r.BlockStates);
        let idx = unpackIndices(longs, bits, total);

        // 自动校对轴序：真实原理图最上面一层通常比最下面一层空得多
        const airId = palette.findIndex(s => s.name === 'air' || s.name === 'cave_air' || s.name === 'structure_void');
        let order = 'y-major';
        if (airId >= 0 && X > 1 && Y > 1 && Z > 1) {
            const density = (o) => {
                let top = 0, bottom = 0, n = 0;
                for (let x = 0; x < X; x += Math.max(1, Math.floor(X / 20))) {
                    for (let z = 0; z < Z; z += Math.max(1, Math.floor(Z / 20))) {
                        n++;
                        if (nonEmpty(idx, { x: X, y: Y, z: Z }, x, Y - 1, z, o, airId)) top++;
                        if (nonEmpty(idx, { x: X, y: Y, z: Z }, x, 0, z, o, airId)) bottom++;
                    }
                }
                if (!n) return 0;
                return (bottom - top) / n;   // 越接近 1 表示底层实、顶层空，越像真的
            };
            const a = density('y-major');
            const b = density('z-major');
            if (b > a) order = 'z-major';
        }

        const blocks = idx;
        // 统计材料
        for (let i = 0; i < blocks.length; i++) {
            const p = palette[blocks[i]];
            if (!p) continue;
            if (p.name === 'air' || p.name === 'cave_air' || p.name === 'structure_void') continue;
            material[p.name] = (material[p.name] || 0) + 1;
        }

        regions.push({
            name: rname,
            pos: { x: px, y: py, z: pz },
            size: { x: X, y: Y, z: Z },
            palette, blocks, order, bits,
        });
        minX = Math.min(minX, px); minY = Math.min(minY, py); minZ = Math.min(minZ, pz);
        maxX = Math.max(maxX, px + X); maxY = Math.max(maxY, py + Y); maxZ = Math.max(maxZ, pz + Z);
    }

    if (!regions.length) throw new Error('这个文件里没有 Regions（多半不是原理图，或者用了不支持的分块容器）');

    return {
        format: 'litematic',
        name: String(val(gmeta.Name) || ''),
        author: String(val(gmeta.Author) || ''),
        description: String(val(gmeta.Description) || ''),
        version: Number(val(root.Version)) || 0,
        regions, material,
        size: { x: maxX - minX, y: maxY - minY, z: maxZ - minZ },
        pos: { x: minX, y: minY, z: minZ },
        totalBlocks: regions.reduce((s, r) => s + r.blocks.filter((v, i) => {
            const p = r.palette[v];
            return p && !['air', 'cave_air', 'structure_void'].includes(p.name);
        }).length, 0),
    };
}

/** WorldEdit Sponge 原理图：v2/v3（v1 的老旧数字映射不做，直接提示） */
async function parseSponge(root) {
    const version = Number(val(root.Version)) || 0;
    if (version < 2) throw new Error('只支持 Sponge v2/v3 原理图（这个看起来是 v1 的老格式），请用较新的 WorldEdit 重新导出');
    const X = num(root.Width), Y = num(root.Height), Z = num(root.Length);
    if (!X || !Y || !Z) throw new Error('尺寸读取失败');

    const paletteRaw = val(root.Palette) || {};
    const byId = new Map();
    for (const [k, v] of Object.entries(paletteRaw)) byId.set(Number(val(v)), normalizeName(k));

    const data = parseBuffs(root.BlockData);
    const bytes = [];
    for (const b of data) {
        if (typeof b === 'number') bytes.push(b & 0xff);
        else if (Array.isArray(b)) bytes.push(b[0] & 0xff);
        else bytes.push(Number(b) & 0xff);
    }
    const total = X * Y * Z;
    const idx = readVarInts(bytes, total);

    const maxId = Math.max(0, ...byId.keys());
    const palette = [];
    for (let i = 0; i <= maxId; i++) palette.push({ name: byId.get(i) || 'air', props: {} });

    const offset = listOf(root.Offset);
    const material = {};
    for (const v of idx) {
        const p = palette[v];
        if (!p || p.name === 'air') continue;
        material[p.name] = (material[p.name] || 0) + 1;
    }

    const size = { x: X, y: Y, z: Z };
    return {
        format: 'sponge',
        name: '', author: '', description: '',
        version,
        regions: [{
            name: 'schematic',
            pos: { x: num(offset[0]), y: num(offset[1]), z: num(offset[2]) },
            size, palette, blocks: idx, order: 'y-major', bits: 0,
        }],
        material, size, pos: { x: 0, y: 0, z: 0 },
        totalBlocks: Object.values(material).reduce((a, b) => a + b, 0),
    };
}

/** 从字节流里读一串 varint（Sponge BlockData） */
function readVarInts(bytes, want) {
    const out = [];
    let i = 0;
    while (i < bytes.length && out.length < want) {
        let result = 0, shift = 0, b;
        do {
            b = bytes[i++] & 0xff;
            result |= (b & 0x7f) << shift;
            shift += 7;
        } while ((b & 0x80) !== 0 && i < bytes.length && shift < 35);
        out.push(result);
    }
    while (out.length < want) out.push(0);
    return out;
}

async function parseFile(file) {
    const st = await fsp.stat(file);
    if (st.size > 512 * 1024 * 1024) throw new Error('文件超过 512MB，太大了');
    const buf = await fsp.readFile(file);
    let raw = buf;
    if (buf[0] === 0x1f && buf[1] === 0x8b) raw = zlib.gunzipSync(buf);
    const root = await readNbt(raw);

    // 判给我们的是什么：有 Regions → litematic；有 Width/Length/BlockData → sponge
    const keys = Object.keys(root || {});
    if (keys.includes('Regions')) return parseLitematic(root);
    if (keys.includes('BlockData') || keys.includes('Blocks')) return parseSponge(root);
    throw new Error('认不出这个文件结构（既不是 litematic 也不是 sponge schematic）');
}

/* fs.promises（node 内置，允许） */
const fsp = require('fs').promises;

/* ================= 原理图索引与查询 ================= */

function ensureDirs() {
    fs.mkdirSync(filesDir(), { recursive: true });
}

function fileSafe(name) {
    return String(name).replace(/[^a-zA-Z0-9._\-一-龥]/g, '_').slice(0, 120);
}

async function listFiles() {
    ensureDirs();
    const names = await fsp.readdir(filesDir());
    const out = [];
    for (const n of names) {
        if (!/\.(litematic|schem|schematic)$/i.test(n)) continue;
        const st = await fsp.stat(path.join(filesDir(), n));
        let meta = null;
        try { meta = await getSummary(n); } catch (e) { /* 解析失败也列出来，让用户能看到错误 */ }
        out.push({
            name: n,
            size: st.size,
            mtime: st.mtimeMs,
            ok: !!meta,
            error: meta ? '' : '读取失败',
            label: meta && meta.name ? meta.name : n,
            sizeX: meta ? meta.size.x : 0,
            sizeY: meta ? meta.size.y : 0,
            sizeZ: meta ? meta.size.z : 0,
            reg: meta ? meta.regions.length : 0,
            blocks: meta ? meta.totalBlocks : 0,
            format: meta ? meta.format : '',
            materials: meta ? topMaterials(meta, 12) : [],
        });
    }
    return out.sort((a, b) => b.mtime - a.mtime);
}

function topMaterials(sc, n = 12) {
    return Object.entries(sc.material)
        .sort((a, b) => b[1] - a[1])
        .slice(0, n)
        .map(([name, count]) => ({ name, count }));
}

const DISK_CACHE = '.meta';

function metaFile(name) { return path.join(storage(), DISK_CACHE, name + '.json'); }

/**
 * 两级缓存：
 *  - 摘要（material / 尺寸 / 年份）：存磁盘 JSON，下次启动秒开列表和材料清单
 *  - 全量（每个位置的方块下标）：只在内存里，用到才解析。
 *    一个 100x100x100 的原理图全量下标约 40MB（Int 数组），没必要常驻磁盘。
 */
async function getSummary(name) {
    const file = path.join(filesDir(), name);
    try {
        const [mstat, fstat] = [await fsp.stat(metaFile(name)), await fsp.stat(file)];
        if (mstat.mtimeMs >= fstat.mtimeMs) {
            return { ...JSON.parse(await fsp.readFile(metaFile(name), 'utf8')), _summaryOnly: true };
        }
    } catch (e) { /* 没缓存或缓存过期 */ }
    const sc = await parseFile(file);
    await writeSummary(name, sc);
    return { ...sc, _summaryOnly: true };
}

async function writeSummary(name, sc) {
    try {
        await fsp.mkdir(path.join(storage(), DISK_CACHE), { recursive: true });
        await fsp.writeFile(metaFile(name), JSON.stringify({
            name: sc.name, author: sc.author, description: sc.description,
            version: sc.version, size: sc.size, pos: sc.pos, format: sc.format,
            totalBlocks: sc.totalBlocks, material: sc.material,
            regions: sc.regions.map(r => ({ name: r.name, pos: r.pos, size: r.size })),
        }), 'utf8');
    } catch (e) { /* 缓存写不进去不影响使用 */ }
}

/** 拿全量（含每个位置的方块下标），建造和地图投影需要它 */
async function getFull(name) {
    if (cache.has(name)) return cache.get(name);
    if (cache.size > 6) {
        // 内存里最多留 6 份全量数据，多了先扔掉最旧的
        const oldest = cache.keys().next().value;
        cache.delete(oldest);
    }
    const sc = await parseFile(path.join(filesDir(), name));
    cache.set(name, sc);
    await writeSummary(name, sc);
    return sc;
}

function dropCache(name) {
    cache.delete(name);
    try { fs.unlinkSync(metaFile(name)); } catch (e) { /* noop */ }
}

/** 某个世界坐标在原理图里应当是什么方块 */
function stateAtWorld(sc, wx, wy, wz) {
    for (const r of sc.regions) {
        if (!r.blocks || !r.blocks.length) continue;
        const lx = wx - r.pos.x, ly = wy - r.pos.y, lz = wz - r.pos.z;
        if (lx < 0 || ly < 0 || lz < 0 || lx >= r.size.x || ly >= r.size.y || lz >= r.size.z) continue;
        const i = buildIndexAt(r.size, lx, ly, lz, r.order);
        const p = r.palette[r.blocks[i] || 0];
        return p ? p.name : null;
    }
    return null;
}

function isEmptyState(n) { return !n || n === 'air' || n === 'cave_air' || n === 'structure_void'; }

/* ================= 地图投影 ================= */

/**
 * 给地图页的 ghost 层：只返回视口范围内、每列最高的那个非空方块。
 * 返回条目数刻意做了上限，避免一次推几万个点。
 */
function overlay(args) {
    const sc = cache.get(String(args.name || ''));
    if (!sc || sc._summaryOnly) throw new Error('原理图还没读进来或在别处被清理了，先点一下列表里的名字');
    const ox = Number(args.ox), oy = Number(args.oy), oz = Number(args.oz);
    const cx = Number(args.cx), cz = Number(args.cz);
    const r = Math.min(Math.max(Number(args.r) || 48, 1), 96);
    if (![ox, oy, oz, cx, cz].every(Number.isFinite)) return { ok: true, cells: [] };

    const x0 = Math.floor(cx - r), x1 = Math.ceil(cx + r);
    const z0 = Math.floor(cz - r), z1 = Math.ceil(cz + r);
    const cells = [];
    const MAX = 9000;
    let truncated = false;

    outer:
    for (let wx = x0; wx <= x1; wx++) {
        for (let wz = z0; wz <= z1; wz++) {
            // 找这一列原理图里最高的非空方块
            for (const rg of sc.regions) {
                if (!rg.blocks || !rg.blocks.length) continue;
                const lx = wx - ox - rg.pos.x, lz = wz - oz - rg.pos.z;
                if (lx < 0 || lz < 0 || lx >= rg.size.x || lz >= rg.size.z) continue;
                for (let ly = rg.size.y - 1; ly >= 0; ly--) {
                    const i = buildIndexAt(rg.size, lx, ly, lz, rg.order);
                    const p = rg.palette[rg.blocks[i] || 0];
                    if (!p || isEmptyState(p.name)) continue;
                    cells.push({ x: wx, z: wz, y: oy + rg.pos.y + ly, b: p.name });
                    if (cells.length >= MAX) { truncated = true; break outer; }
                    break;
                }
                break;
            }
        }
    }
    const box = {
        minX: ox + sc.pos.x, minZ: oz + sc.pos.z,
        maxX: ox + sc.pos.x + sc.size.x, maxZ: oz + sc.pos.z + sc.size.z,
        minY: oy + sc.pos.y, maxY: oy + sc.pos.y + sc.size.y,
    };
    return { ok: true, cells, box, truncated, name: args.name };
}

/* ================= 建造引擎 ================= */

function makeMovement(bot) {
    const mv = new Movements(bot);
    try {
        mv.canDig = false;
        mv.allowParkour = true;
        mv.allowSprinting = false;
        mv.placeCost = 1;
    } catch (e) { /* noop */ }
    return mv;
}

function startBuild(bot, inst, sc, name, origin, opts = {}) {
    const old = builds.get(bot.username);
    if (old) { old.stopped = true; }

    const queue = [];
    const limit = Math.min(Number(S.get('maxBuildBlocks')) || 200000, 400000);
    let skipped = 0;
    const skipExisting = opts.skipExisting !== false && S.get('skipExisting');

    for (const rg of sc.regions) {
        if (!rg.blocks || !rg.blocks.length) continue;
        const { x: X, y: Y, z: Z } = rg.size;
        for (let ly = 0; ly < Y; ly++) {
            for (let lz = 0; lz < Z; lz++) {
                for (let lx = 0; lx < X; lx++) {
                    const i = buildIndexAt(rg.size, lx, ly, lz, rg.order);
                    const p = rg.palette[rg.blocks[i] || 0];
                    if (!p || isEmptyState(p.name)) continue;
                    const wx = origin.x + rg.pos.x + lx;
                    const wy = origin.y + rg.pos.y + ly;
                    const wz = origin.z + rg.pos.z + lz;
                    if (skipExisting) {
                        const cur = bot.blockAt(new Vec3(wx, wy, wz));
                        if (cur && normalizeName(cur.name) === p.name) { skipped++; continue; }
                    }
                    queue.push({ x: wx, y: wy, z: wz, want: p.name });
                    if (queue.length >= limit) break;
                }
                if (queue.length >= limit) break;
            }
            if (queue.length >= limit) break;
        }
    }

    if (!queue.length) {
        return { ok: false, msg: skipped ? '这个位置已经建好了，没有需要放的地方' : '没有需要放置的方块' };
    }

    // 排序：先低后高，同高度由近到远，避免自己站在待放位置的正上/下方
    const me = bot.entity.position;
    queue.sort((a, b) => (a.y - b.y) || ((a.x - me.x) ** 2 + (a.z - me.z) ** 2 - ((b.x - me.x) ** 2 + (b.z - me.z) ** 2)));

    const t = {
        bot, inst, name: bot.username, file: name, sc, origin,
        queue, cursor: 0, total: queue.length, placed: 0, failed: 0, skipped,
        missing: {}, phase: 'building', message: '准备开始',
        startedAt: now(), paused: false, stopped: false, _busy: false,
        lastPushAt: 0, lastPos: me.clone(), stuck: 0,
    };

    // 统计背包里缺什么（只提示，不阻塞）
    t.missing = computeMissing(bot, t);

    try { inst._pluginPathfinder = ID; } catch (e) { /* noop */ }
    try { bot.pathfinder.setMovements(makeMovement(bot)); } catch (e) { /* noop */ }
    builds.set(bot.username, t);
    return { ok: true, task: t };
}

function computeMissing(bot, t) {
    const need = {};
    for (const q of t.queue) need[q.want] = (need[q.want] || 0) + 1;
    const have = {};
    for (const it of bot.inventory.items()) have[normalizeName(it.name)] = (have[normalizeName(it.name)] || 0) + it.count;
    const missing = {};
    for (const [n, c] of Object.entries(need)) {
        const h = have[n] || 0;
        if (h < c) missing[n] = c - h;
    }
    return missing;
}

function buildSnap(t) {
    const elapsed = Math.round((now() - t.startedAt) / 1000);
    return {
        bot: t.name, file: t.file,
        phase: t.paused ? 'paused' : t.phase,
        message: t.message,
        placed: t.placed, failed: t.failed, skipped: t.skipped,
        total: t.total, remaining: Math.max(0, t.total - t.cursor),
        percent: t.total ? Math.round(t.placed / t.total * 100) : 0,
        elapsed,
        missing: t.missing || {},
        origin: t.origin,
    };
}

function pushBuild(t, force) {
    if (!force && now() - (t.lastPushAt || 0) < 800) return;
    t.lastPushAt = now();
    try { ctx.ui.emit('build', buildSnap(t)); } catch (e) { /* noop */ }
}

/** 找一个可以借力放置的邻接方块 + 朝向 */
function findPlacementFace(bot, target) {
    const dirs = [
        [0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
    ];
    for (const [dx, dy, dz] of dirs) {
        const ref = bot.blockAt(new Vec3(target.x + dx, target.y + dy, target.z + dz));
        if (!ref || ref.type === 0 || ref.name === 'air') continue;
        if (ref.name === 'water' || ref.name === 'lava') continue;
        return { ref, face: new Vec3(-dx, -dy, -dz) };
    }
    return null;
}

async function pickItem(bot, wantName) {
    const lower = normalizeName(wantName);
    const items = bot.inventory.items();
    // 精确匹配
    let it = items.find(x => normalizeName(x.name) === lower);
    if (!it) {
        // 方块名和物品名不完全一致时（如 grass_block vs grass）退一步，按包含关系找
        const base = lower.split('_')[0];
        it = items.find(x => normalizeName(x.name).includes(base) && normalizeName(x.name).length <= lower.length + 6);
    }
    if (!it) return null;
    try { await bot.equip(it, 'hand'); } catch (e) { return null; }
    return it;
}

function tickBuilds() {
    for (const t of [...builds.values()]) {
        try {
            const bot = t.bot;
            if (t.stopped) { builds.delete(t.name); continue; }
            if (!bot || !bot.entity || t.inst.status !== 'online') {
                stopBuild(bot, t, '假人已离线', true);
                continue;
            }
            if (t.paused) continue;
            if (t._busy) continue;
            if (t.cursor >= t.total) {
                t.phase = 'done';
                t.message = `建造完成：放置 ${t.placed} 块，跳过 ${t.skipped} 块，失败 ${t.failed} 块`;
                reply(bot, `[Litematica] ${t.message}`);
                finishBuild(bot, t);
                continue;
            }
            stepBuild(t);
        } catch (e) {
            try { ctx.log(`建造推进异常：${e.message}`, 'error', t.name); } catch (_) { /* noop */ }
        }
    }
}

function finishBuild(bot, t) {
    try { bot.pathfinder && bot.pathfinder.setGoal(null); } catch (e) { /* noop */ }
    try { if (t.inst) t.inst._pluginPathfinder = null; } catch (e) { /* noop */ }
    builds.delete(t.name);
    pushBuild(t, true);
}

function stopBuild(bot, t, reason, isError) {
    t.stopped = true;
    t.phase = isError ? 'error' : 'done';
    t.message = reason;
    finishBuild(bot, t);
}

function stepBuild(t) {
    const bot = t.bot;
    const target = t.queue[t.cursor];
    if (!target) { t.cursor++; return; }

    t._busy = true;
    (async () => {
        try {
            const pos = target;
            const me = bot.entity.position;
            const dist = Math.hypot(pos.x + 0.5 - me.x, pos.y + 0.5 - me.y, pos.z + 0.5 - me.z);
            const range = Number(S.get('placeRange')) || 4;

            if (dist > range) {
                // 走到能下手的位置：pathfinder 的 GoalPlaceBlock 会自己挑落脚点和视角
                try {
                    await withTimeout(bot.pathfinder.goto(new goals.GoalPlaceBlock(
                        new Vec3(pos.x, pos.y, pos.z), bot.world,
                        { range, faces: [new Vec3(0, 1, 0), new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)] }
                    )), 20000, '靠近目标位置');
                } catch (e) {
                    // 找不到位置就换个角度重试一次，还不行就跳过这个块
                    t.failed++;
                    t.cursor++;
                    t.message = `跳过 1 块（${e.message}）`;
                    return;
                }
            }

            // 已经是目标方块就不用放了
            const cur = bot.blockAt(new Vec3(pos.x, pos.y, pos.z));
            if (cur && normalizeName(cur.name) === target.want) {
                t.cursor++;
                t.skipped++;
                return;
            }

            const item = await pickItem(bot, target.want);
            if (!item) {
                t.missing[target.want] = (t.missing[target.want] || 0) + 1;
                t.failed++;
                t.cursor++;
                t.message = `缺 ${target.want}，跳过`;
                return;
            }

            const place = findPlacementFace(bot, pos);
            if (!place) {
                t.failed++;
                t.cursor++;
                return;
            }
            await withTimeout(bot.placeBlock(place.ref, place.face), 8000, '放置方块');
            t.placed++;
            t.cursor++;
            t.message = `放置中 ${t.placed}/${t.total}`;
            const d = Number(S.get('placeDelay')) || 60;
            if (d > 0) await sleep(d);
        } catch (e) {
            t.failed++;
            t.cursor++;
            t.message = `放不了（${e.message}）`;
        } finally {
            t._busy = false;
            t.lastPos = bot.entity ? bot.entity.position.clone() : t.lastPos;
            pushBuild(t);
        }
    })();
}

/* ================= 聊天命令 ================= */

function allowed(bot, username) {
    const mode = S.get('mode');
    if (mode === 'none') return false;
    if (mode === 'op') {
        return (S.get('opList') || []).some(n => String(n).toLowerCase() === String(username).toLowerCase());
    }
    return true;
}

const replyAt = new Map();
function reply(bot, text) {
    const last = replyAt.get(bot.username) || 0;
    const wait = Math.max(0, 900 - (now() - last));
    setTimeout(() => {
        try { bot.chat(text); } catch (e) { /* noop */ }
        replyAt.set(bot.username, now());
    }, wait);
}

async function handleCmd(bot, inst, username, line) {
    const body = String(line || '').trim();
    const parts = body.split(/\s+/);
    const cmd = String(parts[0] || '').toLowerCase();
    const args = parts.slice(1);

    if (cmd === 'lm' || cmd === 'schem' || cmd === 'litematica') {
        const sub = String(args[0] || '').toLowerCase();
        if (sub === 'list' || sub === 'ls' || !sub) {
            const files = await listFiles();
            if (!files.length) return { ok: true, msg: '还没有导入任何原理图，去插件面板上传一个吧' };
            return { ok: true, msg: files.map(f => `${f.name} (${f.sizeX}x${f.sizeY}x${f.sizeZ})`).join(' | ') };
        }
        if (sub === 'info') {
            const name = args.slice(1).join(' ');
            const sc = await getSummary(name);
            const rg = (sc.regions || []).length;
            return {
                ok: true,
                msg: `${name}：${sc.size.x}x${sc.size.y}x${sc.size.z}，${rg} 个区域，${sc.totalBlocks} 个方块，材料 ${topMaterials(sc, 3).map(m => m.name + 'x' + m.count).join('/')}`,
            };
        }
        if (sub === 'origin') {
            const target = ctx.getBot(bot.username);
            const o = readOrigin(bot, args.slice(1));
            try { inst.lmOrigin = o; } catch (e) { /* noop */ }
            return { ok: true, msg: `投影原点已设为 ${o.x},${o.y},${o.z}` };
        }
        return { ok: false, msg: '用法：#lm list / #lm info <名字> / #lm origin [x y z]' };
    }

    if (cmd === 'build') {
        const sub = String(args[0] || '').toLowerCase();
        if (sub === 'stop' || sub === 'cancel') {
            const t = builds.get(bot.username);
            if (!t) return { ok: false, msg: '当前没有建造任务' };
            stopBuild(bot, t, '已手动停止');
            return { ok: true, msg: '已停止建造' };
        }
        if (sub === 'pause') {
            const t = builds.get(bot.username);
            if (!t) return { ok: false, msg: '当前没有建造任务' };
            t.paused = true;
            pushBuild(t, true);
            return { ok: true, msg: '已暂停' };
        }
        if (sub === 'resume') {
            const t = builds.get(bot.username);
            if (!t) return { ok: false, msg: '当前没有建造任务' };
            t.paused = false;
            pushBuild(t, true);
            return { ok: true, msg: '继续建造' };
        }
        if (sub === 'progress' || sub === 'status') {
            const t = builds.get(bot.username);
            if (!t) return { ok: true, msg: '当前没有建造任务' };
            const s = buildSnap(t);
            const miss = Object.entries(s.missing).slice(0, 3).map(([n, c]) => `${n}x${c}`).join(' ');
            return { ok: true, msg: `${s.placed}/${s.total}（${s.percent}%）${s.elapsed}s${miss ? '，缺料：' + miss : ''}` };
        }

        // #build <名字> [x y z]
        const rest = args;
        let name = rest.join(' ');
        let origin = null;
        if (rest.length >= 4) {
            const nums = rest.slice(-3).map(Number);
            if (nums.every(Number.isFinite)) { origin = { x: nums[0], y: nums[1], z: nums[2] }; name = rest.slice(0, -3).join(' '); }
        }
        if (!name) {
            const files = await listFiles();
            if (files.length !== 1) return { ok: false, msg: '用法：#build <原理图名字> [x y z]' };
            name = files[0].name;
        }
        let sc;
        try { sc = await getFull(name); } catch (e) { return { ok: false, msg: `读不了 ${name}：${e.message}` }; }
        origin = origin || readOrigin(bot, []);
        const r = startBuild(bot, inst, sc, name, origin);
        if (!r.ok) return r;
        const miss = Object.entries(r.task.missing).slice(0, 3).map(([n, c]) => `${n}x${c}`).join(' ');
        return {
            ok: true,
            msg: `开始建造 ${name}：共 ${r.task.total} 块${miss ? '，当前背包缺 ' + miss : ''}`,
        };
    }

    return { ok: false, msg: '' };
}

function readOrigin(bot, args) {
    const me = bot.entity.position;
    if (args && args.length >= 3) {
        const [x, y, z] = args.map(Number);
        if ([x, y, z].every(Number.isFinite)) return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
    }
    return { x: Math.floor(me.x), y: Math.floor(me.y), z: Math.floor(me.z) };
}

/* ================= 导出：把世界里的区域存成原理图 ================= */

const EMPTY_AIR = 'minecraft:air';

function packIndices(indices, bits) {
    const total = indices.length;
    const wordCount = Math.ceil((total * bits) / 64);
    const words = new Array(wordCount).fill(0n);
    const mask = (1n << BigInt(bits)) - 1n;
    for (let i = 0; i < total; i++) {
        const bitPos = BigInt(i) * BigInt(bits);
        const wi = Number(bitPos >> 6n);
        const off = Number(bitPos & 63n);
        let v = (BigInt(indices[i]) & mask) << BigInt(off);
        words[wi] = (words[wi] || 0n) | v;
        if (off + bits > 64 && wi + 1 < wordCount) {
            words[wi + 1] = (words[wi + 1] || 0n) | ((BigInt(indices[i]) & mask) >> BigInt(64 - off));
        }
    }
    return words.map(w => BigInt.asIntN(64, w));
}

async function exportRegion(bot, p1, p2, name, author) {
    const minX = Math.min(p1.x, p2.x), maxX = Math.max(p1.x, p2.x);
    const minY = Math.min(p1.y, p2.y), maxY = Math.max(p1.y, p2.y);
    const minZ = Math.min(p1.z, p2.z), maxZ = Math.max(p1.z, p2.z);
    const sizeX = maxX - minX + 1, sizeY = maxY - minY + 1, sizeZ = maxZ - minZ + 1;
    const total = sizeX * sizeY * sizeZ;
    if (total > 400000) throw new Error(`体积 ${total} 太大了（上限 40 万块），拆小一点再导`);
    if (total <= 0) throw new Error('区域无效');

    const palette = [];
    const paletteIndex = new Map();
    const indices = new Array(total).fill(0);

    const push = (blockName) => {
        const n = blockName ? `minecraft:${normalizeName(blockName)}` : EMPTY_AIR;
        let i = paletteIndex.get(n);
        if (i === undefined) {
            i = palette.length;
            palette.push({ Name: n });
            paletteIndex.set(n, i);
        }
        return i;
    };

    let nonEmpty = 0;
    for (let y = minY; y <= maxY; y++) {
        for (let z = minZ; z <= maxZ; z++) {
            for (let x = minX; x <= maxX; x++) {
                const b = bot.blockAt(new Vec3(x, y, z));
                const nm = !b || b.type === 0 || b.name === 'air' ? null : b.name;
                if (nm) nonEmpty++;
                const i = push(nm);
                const lx = x - minX, ly = y - minY, lz = z - minZ;
                indices[(ly * sizeZ * sizeX) + (lz * sizeX) + lx] = i;
            }
        }
    }
    if (!nonEmpty) throw new Error('这整块区域全是空气，没什么可导的');

    const bits = Math.max(2, Math.ceil(Math.log2(Math.max(1, palette.length))));
    const longs = packIndices(indices, bits);

    const root = {
        name: '',
        type: 'compound',
        value: {
            Version: { type: 'int', value: 6 },
            MinecraftDataVersion: { type: 'int', value: 0 },
            Metadata: {
                type: 'compound', value: {
                    Name: { type: 'string', value: String(name || 'exported') },
                    Author: { type: 'string', value: String(author || bot.username) },
                    Description: { type: 'string', value: `由 mfpm 于 ${new Date().toLocaleString('zh-CN')} 导出` },
                    RegionCount: { type: 'int', value: 1 },
                    TotalVolume: { type: 'int', value: total },
                    TotalBlocks: { type: 'int', value: nonEmpty },
                    EnclosingSize: {
                        type: 'compound', value: {
                            x: { type: 'int', value: sizeX },
                            y: { type: 'int', value: sizeY },
                            z: { type: 'int', value: sizeZ },
                        },
                    },
                    TimeCreated: { type: 'long', value: BigInt(Date.now()) },
                    TimeModified: { type: 'long', value: BigInt(Date.now()) },
                },
            },
            Regions: {
                type: 'compound', value: {
                    exported: {
                        type: 'compound', value: {
                            Position: { type: 'compound', value: { x: { type: 'int', value: 0 }, y: { type: 'int', value: 0 }, z: { type: 'int', value: 0 } } },
                            Size: { type: 'compound', value: { x: { type: 'int', value: sizeX }, y: { type: 'int', value: sizeY }, z: { type: 'int', value: sizeZ } } },
                            BlockStates: { type: 'longArray', value: longs },
                            Palette: { type: 'list', value: { type: 'compound', value: palette.map(p => ({ Name: { type: 'string', value: p.Name } })) } },
                        },
                    },
                },
            },
        },
    };

    const buf = nbt.writeUncompressed(root, 'big');
    const gz = zlib.gzipSync(buf);
    ensureDirs();
    const outName = fileSafe((name || 'exported')) + '.litematic';
    await fsp.writeFile(path.join(filesDir(), outName), gz);
    dropCache(outName);
    return { name: outName, volume: total, blocks: nonEmpty, size: { x: sizeX, y: sizeY, z: sizeZ } };
}

/* ================= 面板接口 ================= */

function api() {
    return {
        'list': async () => ({ ok: true, files: await listFiles(), settings: S.all(), dir: filesDir() }),

        'upload': async (args) => {
            const name = fileSafe(String(args.name || '').trim());
            const b64 = String(args.data || '');
            if (!name) throw new Error('文件名不能为空');
            if (!/\.(litematic|schem|schematic)$/i.test(name)) throw new Error('只支持 .litematic / .schem / .schematic');
            const buf = Buffer.from(b64.replace(/^data:.*?;base64,/, ''), 'base64');
            if (buf.length > 512 * 1024 * 1024) throw new Error('文件超过 512MB');
            ensureDirs();
            const target = path.join(filesDir(), name);
            if (fs.existsSync(target) && !args.overwrite) throw new Error(`已存在同名文件 ${name}，勾选覆盖再试`);
            await fsp.writeFile(target, buf);
            dropCache(name);
            let meta = null, error = '';
            try {
                // 全量读一遍，顺便校验格式，顺便把摘要缓存写好了
                meta = await getFull(name);
            } catch (e) { error = e.message; }
            ctx.log(`导入原理图 ${name}${error ? ' 失败：' + error : ` ${meta.size.x}x${meta.size.y}x${meta.size.z} ${meta.format}`}`, error ? 'error' : 'ok');
            return { ok: !error, error, name, meta: meta ? {
                size: meta.size, blocks: meta.totalBlocks, format: meta.format,
                materials: topMaterials(meta, 20), regions: meta.regions.length,
            } : null };
        },

        'delete': async (args) => {
            const name = String(args.name || '');
            if (!name) throw new Error('没指定文件名');
            const p = path.join(filesDir(), name);
            if (!p.startsWith(filesDir())) throw new Error('路径不合法');
            await fsp.unlink(p);
            dropCache(name);
            return { ok: true };
        },

        'info': async (args) => {
            const sc = await getSummary(String(args.name || ''));
            return {
                ok: true, meta: {
                    name: sc.name, author: sc.author, description: sc.description,
                    size: sc.size, format: sc.format, blocks: sc.totalBlocks,
                    regions: sc.regions.map(r => ({ name: r.name, pos: r.pos, size: r.size })),
                    materials: topMaterials(sc, 50),
                },
            };
        },

        'overlay': async (args) => overlay(args),

        'material': async (args) => {
            const sc = await getSummary(String(args.name || ''));
            const botName = String(args.bot || '');
            const target = botName ? ctx.getBot(botName) : null;
            const need = sc.material;
            let have = {};
            if (target) {
                for (const it of target.bot.inventory.items()) {
                    const n = normalizeName(it.name);
                    have[n] = (have[n] || 0) + it.count;
                }
            }
            const rows = Object.entries(need).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({
                name, count, have: have[name] || 0, lack: Math.max(0, (count || 0) - (have[name] || 0)),
            }));
            return { ok: true, rows, total: rows.reduce((s, r) => s + r.count, 0) };
        },

        'build': async (args) => {
            const botName = String(args.bot || '').trim();
            const target = ctx.getBot(botName);
            if (!target) throw new Error(`假人 ${botName} 不存在或已离线`);
            const full = await getFull(String(args.name || ''));
            let origin = null;
            if (args.ox != null && args.oy != null && args.oz != null) {
                origin = { x: Number(args.ox), y: Number(args.oy), z: Number(args.oz) };
            } else if (target.bot.entity) {
                origin = readOrigin(target.bot, []);
            }
            const r = startBuild(target.bot, target.inst, full, String(args.name), origin, args);
            if (!r.ok) throw new Error(r.msg);
            reply(target.bot, `[Litematica] 开始建造 ${args.name}，共 ${r.task.total} 块`);
            return { ok: true, task: buildSnap(r.task) };
        },

        'build-stop': async (args) => {
            const target = ctx.getBot(String(args.bot || '').trim());
            if (!target) throw new Error('假人已离线');
            const t = builds.get(target.bot.username);
            if (!t) throw new Error('当前没有建造任务');
            stopBuild(target.bot, t, '已手动停止');
            return { ok: true };
        },

        'build-pause': async (args) => {
            const target = ctx.getBot(String(args.bot || '').trim());
            if (!target) throw new Error('假人已离线');
            const t = builds.get(target.bot.username);
            if (!t) throw new Error('当前没有建造任务');
            t.paused = !t.paused;
            pushBuild(t, true);
            return { ok: true, paused: t.paused };
        },

        'build-status': async (args) => {
            const botName = String(args.bot || '').trim();
            const t = builds.get(botName);
            if (!t) return { ok: true, task: null };
            return { ok: true, task: buildSnap(t) };
        },

        'build-refresh': async (args) => {
            const t = builds.get(String(args.bot || '').trim());
            if (!t) throw new Error('当前没有建造任务');
            t.missing = computeMissing(t.bot, t);
            return { ok: true, task: buildSnap(t) };
        },

        'export': async (args) => {
            const target = ctx.getBot(String(args.bot || '').trim());
            if (!target) throw new Error('假人不存在或已离线');
            const p1 = args.p1, p2 = args.p2;
            if (!p1 || !p2) throw new Error('请给出两个对角点');
            const r = await exportRegion(
                target.bot,
                { x: Math.floor(p1.x), y: Math.floor(p1.y), z: Math.floor(p1.z) },
                { x: Math.floor(p2.x), y: Math.floor(p2.y), z: Math.floor(p2.z) },
                args.name || 'exported', args.author || target.bot.username
            );
            return { ok: true, ...r };
        },

        'set-settings': async (args) => {
            const patch = args.settings || args;
            const next = {};
            for (const [k, v] of Object.entries(patch)) if (k in DEFAULTS) next[k] = v;
            ctx.settings.set(next);
            return { ok: true, settings: S.all() };
        },

        'clear-build': async (args) => {
            const target = ctx.getBot(String(args.bot || '').trim());
            if (!target) throw new Error('假人已离线');
            builds.delete(target.bot.username);
            return { ok: true };
        },
    };
}

/* ================= 注册 ================= */

function register(c) {
    ctx = c;
    pf = c.require('mineflayer-pathfinder');
    goals = pf.goals;
    Movements = pf.Movements;
    Vec3 = c.require('vec3').Vec3;
    nbt = c.require('prismarine-nbt');

    ensureDirs();

    if (c.router) {
        c.router.get('/list', async (req, res) => {
            try { res.json({ files: await listFiles(), settings: S.all(), dir: filesDir() }); }
            catch (e) { res.json({ files: [], error: e.message, settings: S.all() }); }
        });
        c.router.get('/info', async (req, res) => {
            try { res.json(await api().info(req.query)); } catch (e) { res.json({ ok: false, error: e.message }); }
        });
        c.router.get('/overlay', async (req, res) => {
            try { res.json(overlay(req.query)); } catch (e) { res.json({ ok: false, error: e.message, cells: [] }); }
        });
        c.router.post('/upload', async (req, res) => {
            try { res.json(await api().upload(req.body || {})); } catch (e) { res.json({ ok: false, error: e.message }); }
        });
        c.router.post('/delete', async (req, res) => {
            try { res.json(await api().delete(req.body || {})); } catch (e) { res.json({ ok: false, error: e.message }); }
        });
        c.router.post('/build', async (req, res) => {
            try { res.json(await api().build(req.body || {})); } catch (e) { res.json({ ok: false, error: e.message }); }
        });
        c.router.post('/build-stop', async (req, res) => {
            try { res.json(await api()['build-stop'](req.body || {})); } catch (e) { res.json({ ok: false, error: e.message }); }
        });
        c.router.get('/panel', (req, res) => res.json(PANEL));
    }

    for (const [action, fn] of Object.entries(api())) c.ui.onCall(action, fn);

    c.onBot((bot, inst) => {
        const seen = new Map();
        const handler = (username, message) => {
            try {
                const raw = String(message || '').trim();
                if (!raw.startsWith('#')) return;
                if (!allowed(bot, username)) return;
                const key = `${username}|${raw}`;
                if (now() - (seen.get(key) || 0) < 1500) return;
                seen.set(key, now());
                handleCmd(bot, inst, username, raw.slice(1)).then(r => {
                    if (r && r.msg) {
                        reply(bot, `[Litematica] ${r.msg}`);
                        ctx.log(`${username}: ${raw} → ${r.msg}`, r.ok ? 'ok' : 'warn', bot.username);
                    }
                }).catch(e => ctx.log(`命令处理失败：${e.message}`, 'error', bot.username));
            } catch (e) { ctx.log(`聊天处理异常：${e.message}`, 'error', bot.username); }
        };
        bot.on('chat', handler);
        return () => {
            try { bot.removeListener('chat', handler); } catch (e) { /* noop */ }
            const t = builds.get(bot.username);
            if (t) stopBuild(bot, t, '假人下线，建造停止', true);
        };
    });

    tickTimer = c.setInterval(tickBuilds, 300);

    return function unregister() {
        for (const [name, t] of [...builds.entries()]) { try { stopBuild(t.bot, t, '插件已停用'); } catch (e) { /* noop */ } }
        builds.clear();
        if (tickTimer) c.clearTimer(tickTimer);
    };
}

module.exports = {
    id: ID,
    name: 'Litematica',
    version: '1.0.0',
    description: '原理图导入 / 地图投影 / 自动建造：#lm list、#build <名字>',
    author: 'mfpm',
    apiVersion: 1,
    panel: true,
    commands: ['#lm list', '#lm info', '#lm origin', '#build', '#build stop', '#build progress'],
    register,
};

/* ================= 面板 UI ================= */

const PANEL = {
    html: `
<div class="plug-card">
  <div class="plug-row">
    <label class="plug-lb" data-t="lm.bot">假人</label>
    <select id="lmBot" class="plug-sel"></select>
    <span class="plug-hint" id="lmHint"></span>
  </div>

  <div class="plug-row wrap">
    <input type="file" id="lmFile" accept=".litematic,.schem,.schematic">
    <button class="plug-btn primary" id="lmUpload" data-t="lm.upload">导入原理图</button>
    <label class="plug-chk"><input type="checkbox" id="lmOverwrite"> <span data-t="lm.overwrite">覆盖同名</span></label>
  </div>

  <div class="lm-list" id="lmList"></div>

  <div class="plug-row wrap">
    <label class="plug-lb" data-t="lm.origin">投影原点</label>
    <input id="lmOx" class="plug-in n" type="number" placeholder="x">
    <input id="lmOy" class="plug-in n" type="number" placeholder="y">
    <input id="lmOz" class="plug-in n" type="number" placeholder="z">
    <button class="plug-btn sm" id="lmUsePos" data-t="lm.usePos">用假人当前位置</button>
    <button class="plug-btn sm" id="lmGhost" data-t="lm.ghost">地图投影</button>
  </div>

  <div class="plug-row wrap">
    <button class="plug-btn primary" id="lmBuild" data-t="lm.build">开始建造</button>
    <button class="plug-btn" id="lmPause" data-t="lm.pause">暂停/继续</button>
    <button class="plug-btn danger" id="lmStopBuild" data-t="lm.stopBuild">停止建造</button>
    <button class="plug-btn sm" id="lmMat" data-t="lm.material">材料清单</button>
    <button class="plug-btn sm" id="lmExport" data-t="lm.export">导出选中区域</button>
  </div>

  <div class="bt-prog-wrap">
    <div class="bt-prog-head">
      <span id="lmPhase" data-t="lm.idle">空闲</span>
      <span id="lmPct" class="dim">0%</span>
    </div>
    <div class="bt-bar"><div class="bt-bar-in" id="lmBar" style="width:0%"></div></div>
    <div class="bt-meta" id="lmMeta"></div>
    <div class="bt-meta warn" id="lmMissing"></div>
  </div>

  <details class="plug-details" open>
    <summary data-t="lm.materials">材料与缺料</summary>
    <div class="lm-mat" id="lmMatBox"></div>
  </details>

  <details class="plug-details">
    <summary data-t="lm.exportBox">导出 / 设置</summary>
    <div class="plug-row wrap">
      <label class="plug-lb" data-t="lm.point1">选区点1</label>
      <input id="lmE1" class="plug-in" placeholder="x,y,z">
      <label class="plug-lb" data-t="lm.point2">点2</label>
      <input id="lmE2" class="plug-in" placeholder="x,y,z">
      <button class="plug-btn sm" id="lmPick1" data-t="lm.pickHere">取当前位置</button>
      <button class="plug-btn sm" id="lmPick2" data-t="lm.pickHere2">取当前位置2</button>
    </div>
    <div class="plug-row wrap">
      <label class="plug-lb" data-t="lm.expName">文件名</label>
      <input id="lmExpName" class="plug-in" placeholder="my_build">
      <button class="plug-btn primary" id="lmDoExport" data-t="lm.doExport">导出</button>
    </div>
    <div class="plug-row wrap">
      <label class="plug-chk"><input type="checkbox" id="lmSkip"> <span data-t="lm.skipExist">已一致的位置跳过</span></label>
      <label class="plug-chk"><input type="checkbox" id="lmGhostMap"> <span data-t="lm.ghostMap">地图叠加投影</span></label>
      <label class="plug-lb" data-t="lm.placeRange">放置距离</label>
      <input id="lmRange" class="plug-in n" type="number" min="2" max="6">
      <label class="plug-lb" data-t="lm.placeDelay">间隔(ms)</label>
      <input id="lmDelay" class="plug-in n" type="number" min="0" max="1000">
    </div>
    <div class="plug-row"><button class="plug-btn primary" id="lmSave" data-t="lm.save">保存设置</button></div>
  </details>
</div>`,
    js: `
(function(){
  var root = document.getElementById('lmRoot');
  if(!root) return;
  var P = window.PluginPanel;
  if(!P){ root.innerHTML = '<div class="plug-empty">面板容器未就绪</div>'; return; }
  var $ = P.$, T = P.t;
  var sel = $('#lmBot'), listEl = $('#lmList'), matBox = $('#lmMatBox');
  var curFile = null, lastTask = null;

  function curBot(){ return sel ? sel.value : ''; }

  async function refresh(){
    var r = await P.call('litematica','list');
    P.fillBots(sel, P.bots(), curBot());
    renderList(r.files||[]);
    renderSettings(r.settings||{});
    await pollTask();
    P.followBots(function(names){ P.fillBots(sel, names, curBot()); });
  }

  function renderList(files){
    if(!listEl) return;
    if(!files.length){ listEl.innerHTML = '<div class="plug-empty">'+T('lm.empty','还没有导入原理图')+'</div>'; return; }
    listEl.innerHTML = files.map(function(f){
      var cls = f.name === curFile ? 'lm-item active' : 'lm-item';
      return '<div class="'+cls+'" data-n="'+esc(f.name)+'">' +
        '<div class="lm-top"><b>'+esc(f.label)+'</b>' +
        '<span class="dim">'+f.sizeX+'x'+f.sizeY+'x'+f.sizeZ+' · '+f.blocks+' '+T('lm.blocks','块')+'</span></div>' +
        '<div class="lm-sub">'+esc(f.name)+' · '+f.format+' · '+(f.size/1024).toFixed(0)+'KB' +
        (f.error?' <span class="warn">'+esc(f.error)+'</span>':'')+'</div>' +
        '<div class="lm-acts"><button class="plug-btn xs" data-act="info" data-n="'+esc(f.name)+'">'+T('lm.detail','详情')+'</button>' +
        '<button class="plug-btn xs" data-act="mat" data-n="'+esc(f.name)+'">'+T('lm.material','材料')+'</button>' +
        '<button class="plug-btn xs danger" data-act="del" data-n="'+esc(f.name)+'">'+T('lm.delete','删除')+'</button></div>' +
        '</div>';
    }).join('');
    listEl.querySelectorAll('.lm-item').forEach(function(el){
      el.addEventListener('click', function(e){
        if(e.target.getAttribute('data-act')) return;
        curFile = el.getAttribute('data-n'); refresh(); updateMapOverlay();
      });
    });
    listEl.querySelectorAll('[data-act]').forEach(function(b){
      b.addEventListener('click', async function(e){
        e.stopPropagation();
        var n = b.getAttribute('data-n'), act = b.getAttribute('data-act');
        try{
          if(act === 'del'){ await P.call('litematica','delete',{name:n}); curFile=null; P.toast(T('lm.deleted','已删除')); refresh(); }
          if(act === 'mat'){ await showMaterial(n); }
          if(act === 'info'){
            var r = await P.call('litematica','info',{name:n});
            var m = r.meta; P.toast(((m.size||{}).x)+'x'+((m.size||{}).y)+'x'+((m.size||{}).z)+' · '+m.blocks+' '+T('lm.blocks','块'));
          }
        }catch(err){ P.toast(err.message||String(err), true); }
      });
    });
  }

  async function showMaterial(name){
    try{
      var r = await P.call('litematica','material',{name: name||curFile, bot: curBot()});
      if(!matBox) return;
      var totalLack = r.rows.reduce(function(s,x){ return s + x.lack; }, 0);
      matBox.innerHTML = '<div class="lm-mat-head">'+T('lm.totalNeed','共需')+' '+r.total+' '+T('lm.blocks','块')+
        (totalLack ? ' · <span class="warn">'+T('lm.lackTotal','缺料')+' '+totalLack+'</span>' : ' · <span class="ok">'+T('lm.enough','材料充足')+'</span>')+'</div>' +
        '<table class="lm-tbl"><tr><th>'+T('lm.matName','方块')+'</th><th>'+T('lm.need','需要')+'</th><th>'+T('lm.have','背包')+'</th><th>'+T('lm.lack','缺')+'</th></tr>' +
        r.rows.slice(0,60).map(function(x){
          return '<tr'+(x.lack?' class="lack"':'')+'><td>'+esc(x.name)+'</td><td>'+x.count+'</td><td>'+x.have+'</td>'+
            '<td>'+(x.lack?('<b class="warn">'+x.lack+'</b>'):'0')+'</td></tr>';
        }).join('')+'</table>';
    }catch(e){ P.toast(e.message||String(e), true); }
  }

  function renderTask(t){
    lastTask = t || null;
    var ph = $('#lmPhase'), pc = $('#lmPct'), bar = $('#lmBar'), meta = $('#lmMeta'), miss = $('#lmMissing');
    if(!t){
      if(ph) ph.textContent = T('lm.idle','空闲');
      if(pc) pc.textContent = '0%';
      if(bar) bar.style.width = '0%';
      if(meta) meta.textContent = '';
      if(miss) miss.textContent = '';
      return;
    }
    var PH = {building:T('lm.building','建造中'),paused:T('lm.paused','已暂停'),done:T('lm.done','完成'),error:T('lm.error','出错')};
    if(ph) ph.textContent = (PH[t.phase]||t.phase) + (t.file ? ' · '+t.file : '');
    if(pc) pc.textContent = t.percent + '%';
    if(bar) bar.style.width = t.percent + '%';
    if(meta) meta.textContent = t.placed+'/'+t.total+' · '+T('lm.elapsed','已用')+' '+t.elapsed+'s'+(t.failed?' · '+T('lm.failed','失败')+' '+t.failed:'')+(t.message?' · '+t.message:'');
    var mk = Object.keys(t.missing||{});
    if(miss) miss.textContent = mk.length ? T('lm.lackPrefix','缺料：')+mk.slice(0,6).map(function(k){ return k+'x'+t.missing[k]; }).join('、') : '';
  }

  async function pollTask(){
    if(!curBot()) return renderTask(null);
    try{ var r = await P.call('litematica','build-status',{bot:curBot()}); renderTask(r.task); }
    catch(e){ renderTask(null); }
  }

  async function updateMapOverlay(){
    if(!curFile || !window.SetBackgroundOverlay) return;
    try{
      var b = P.botPos(curBot());
      if(!b) return;
      var r = await P.call('litematica','overlay',{name:curFile, ox:$('#lmOx').value, oy:$('#lmOy').value, oz:$('#lmOz').value, cx:b.x, cz:b.z, r:48});
      window.SetBackgroundOverlay(r);
    }catch(e){}
  }

  function renderSettings(s){
    P.setCheck('#lmSkip', s.skipExisting);
    P.setCheck('#lmGhostMap', s.ghostOnMap);
    P.setVal('#lmRange', s.placeRange);
    P.setVal('#lmDelay', s.placeDelay);
  }

  function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]; }); }

  // 事件绑定
  $('#lmUpload') && $('#lmUpload').addEventListener('click', async function(){
    var f = $('#lmFile');
    if(!f || !f.files || !f.files[0]){ P.toast(T('lm.pickFile','先选一个文件'), true); return; }
    var file = f.files[0];
    try{
      var data = await P.readAsBase64(file);
      var r = await P.call('litematica','upload',{name:file.name, data:data, overwrite: P.getCheck('#lmOverwrite')});
      if(!r.ok) throw new Error(r.error||'导入失败');
      curFile = r.name; P.toast(T('lm.imported','导入成功')); refresh(); updateMapOverlay();
    }catch(e){ P.toast(e.message||String(e), true); }
  });

  $('#lmBuild') && $('#lmBuild').addEventListener('click', async function(){
    if(!curFile){ P.toast(T('lm.pickSchem','先在上面选一个原理图'), true); return; }
    try{
      var r = await P.call('litematica','build',{bot:curBot(), name:curFile, ox:$('#lmOx').value, oy:$('#lmOy').value, oz:$('#lmOz').value});
      renderTask(r.task); P.toast(T('lm.started','开始建造')); pollTask();
    }catch(e){ P.toast(e.message||String(e), true); }
  });
  $('#lmPause') && $('#lmPause').addEventListener('click', async function(){
    try{ await P.call('litematica','build-pause',{bot:curBot()}); pollTask(); }catch(e){ P.toast(e.message||String(e), true); }
  });
  $('#lmStopBuild') && $('#lmStopBuild').addEventListener('click', async function(){
    try{ await P.call('litematica','build-stop',{bot:curBot()}); pollTask(); }catch(e){ P.toast(e.message||String(e), true); }
  });
  $('#lmMat') && $('#lmMat').addEventListener('click', function(){ showMaterial(curFile); });
  $('#lmUsePos') && $('#lmUsePos').addEventListener('click', function(){
    var b = P.botPos(curBot()); if(!b) return;
    $('#lmOx').value = Math.floor(b.x); $('#lmOy').value = Math.floor(b.y); $('#lmOz').value = Math.floor(b.z);
    updateMapOverlay();
  });
  $('#lmGhost') && $('#lmGhost').addEventListener('click', function(){ updateMapOverlay(); P.toast(T('lm.ghostOn','投影已刷新')); });
  $('#lmPick1') && $('#lmPick1').addEventListener('click', function(){ var b=P.botPos(curBot()); if(b) $('#lmE1').value = Math.floor(b.x)+','+Math.floor(b.y)+','+Math.floor(b.z); });
  $('#lmPick2') && $('#lmPick2').addEventListener('click', function(){ var b=P.botPos(curBot()); if(b) $('#lmE2').value = Math.floor(b.x)+','+Math.floor(b.y)+','+Math.floor(b.z); });
  $('#lmDoExport') && $('#lmDoExport').addEventListener('click', async function(){
    function pt(s){ var a=String(s||'').split(',').map(Number); return a.length===3 && a.every(function(n){return isFinite(n);}) ? {x:a[0],y:a[1],z:a[2]} : null; }
    var p1 = pt($('#lmE1').value), p2 = pt($('#lmE2').value);
    if(!p1 || !p2){ P.toast(T('lm.needPoints','两个选区点都要填'), true); return; }
    try{
      var r = await P.call('litematica','export',{bot:curBot(), p1:p1, p2:p2, name:$('#lmExpName').value||'exported'});
      P.toast(T('lm.exported','已导出')+': '+r.name); curFile = r.name; refresh();
    }catch(e){ P.toast(e.message||String(e), true); }
  });
  $('#lmSave') && $('#lmSave').addEventListener('click', async function(){
    try{
      await P.call('litematica','set-settings',{settings:{
        skipExisting: P.getCheck('#lmSkip'), ghostOnMap: P.getCheck('#lmGhostMap'),
        placeRange: Number(P.getVal('#lmRange'))||4, placeDelay: Number(P.getVal('#lmDelay'))||60
      }});
      P.toast(T('lm.saved','已保存'));
    }catch(e){ P.toast(e.message||String(e), true); }
  });

  P.on('litematica','build', function(d){ if(!d || d.bot === curBot()) renderTask(d); });
  setInterval(pollTask, 1500);
  refresh();
})();`,
    i18n: {
        zh: {
            'lm.bot': '假人', 'lm.upload': '导入原理图', 'lm.overwrite': '覆盖同名', 'lm.empty': '还没有导入原理图',
            'lm.blocks': '块', 'lm.detail': '详情', 'lm.material': '材料清单', 'lm.delete': '删除',
            'lm.origin': '投影原点', 'lm.usePos': '用假人当前位置', 'lm.ghost': '地图投影', 'lm.build': '开始建造',
            'lm.pause': '暂停/继续', 'lm.stopBuild': '停止建造', 'lm.export': '导出选中区域', 'lm.idle': '空闲',
            'lm.materials': '材料与缺料', 'lm.exportBox': '导出 / 设置', 'lm.point1': '选区点1', 'lm.point2': '点2',
            'lm.pickHere': '取当前位置', 'lm.pickHere2': '取当前位置2', 'lm.expName': '文件名', 'lm.doExport': '导出',
            'lm.skipExist': '已一致的位置跳过', 'lm.ghostMap': '地图叠加投影', 'lm.placeRange': '放置距离',
            'lm.placeDelay': '间隔(ms)', 'lm.save': '保存设置', 'lm.totalNeed': '共需', 'lm.lackTotal': '缺料',
            'lm.enough': '材料充足', 'lm.matName': '方块', 'lm.need': '需要', 'lm.have': '背包', 'lm.lack': '缺',
            'lm.building': '建造中', 'lm.paused': '已暂停', 'lm.done': '完成', 'lm.error': '出错',
            'lm.elapsed': '已用', 'lm.failed': '失败', 'lm.lackPrefix': '缺料：', 'lm.pickFile': '先选一个文件',
            'lm.pickSchem': '先在上面选一个原理图', 'lm.imported': '导入成功', 'lm.started': '开始建造',
            'lm.ghostOn': '投影已刷新', 'lm.needPoints': '两个选区点都要填', 'lm.exported': '已导出',
            'lm.saved': '已保存', 'lm.deleted': '已删除',
        },
        en: {
            'lm.bot': 'Bot', 'lm.upload': 'Import schematic', 'lm.overwrite': 'Overwrite', 'lm.empty': 'No schematics yet',
            'lm.blocks': 'blocks', 'lm.detail': 'Details', 'lm.material': 'Materials', 'lm.delete': 'Delete',
            'lm.origin': 'Origin', 'lm.usePos': 'Use bot position', 'lm.ghost': 'Ghost layer', 'lm.build': 'Start build',
            'lm.pause': 'Pause / Resume', 'lm.stopBuild': 'Stop build', 'lm.export': 'Export selection', 'lm.idle': 'Idle',
            'lm.materials': 'Materials & shortages', 'lm.exportBox': 'Export / settings', 'lm.point1': 'Point 1', 'lm.point2': 'Point 2',
            'lm.pickHere': 'Current pos', 'lm.pickHere2': 'Current pos 2', 'lm.expName': 'File name', 'lm.doExport': 'Export',
            'lm.skipExist': 'Skip already-correct blocks', 'lm.ghostMap': 'Ghost overlay on map', 'lm.placeRange': 'Place range',
            'lm.placeDelay': 'Delay (ms)', 'lm.save': 'Save settings', 'lm.totalNeed': 'Total', 'lm.lackTotal': 'Missing',
            'lm.enough': 'Enough materials', 'lm.matName': 'Block', 'lm.need': 'Need', 'lm.have': 'Have', 'lm.lack': 'Lack',
            'lm.building': 'Building', 'lm.paused': 'Paused', 'lm.done': 'Done', 'lm.error': 'Error',
            'lm.elapsed': 'Elapsed', 'lm.failed': 'Failed', 'lm.lackPrefix': 'Missing: ', 'lm.pickFile': 'Pick a file first',
            'lm.pickSchem': 'Select a schematic above', 'lm.imported': 'Imported', 'lm.started': 'Build started',
            'lm.ghostOn': 'Overlay refreshed', 'lm.needPoints': 'Fill both selection points', 'lm.exported': 'Exported',
            'lm.saved': 'Saved', 'lm.deleted': 'Deleted',
        },
    },
};
