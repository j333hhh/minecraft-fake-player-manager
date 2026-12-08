/**
 * MC 假人管理器 · mfpm
 *
 * 多假人管理 + 通用服务器适配：
 *  - 多个假人并发，独立日志/配置/行为
 *  - 消息：message + player_chat + 协议层三通道去重合成，其他玩家消息完整可靠
 *  - 创建假人支持「进服命令」（进服后按顺序自动发送）
 *  - 实时俯视图：方块层低频重扫 + 实体层 20FPS 推送，Canvas 双层渲染
 *  - 地图侧视散点透视 + 平面俯视切换
 *  - 背包：36 槽 + 盔甲 + 副手全量快照，Slimefun 等自定义物品贴图解析，
 *          MC 原版操作（点击拿起/放下/交换/Shift转移/装备穿戴/丢弃），快捷栏单击选中主手
 *  - 箱子/容器界面实时镜像 + 服务端箱子菜单显示控制
 *  - 工具栏：破坏 / 放置（地图预览方框）/ 寻路
 *  - 桌面端资源包导入（zip），运行时合并贴图索引
 */

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const Vec3 = require('vec3');
const { Server } = require('socket.io');
const mc = require('minecraft-protocol');
const mcDataLib = require('minecraft-data');
const World3D = require('./lib/world3d.js');   // 假人第一人称 3D 视图（OpusMC 渲染层）
const { ModNet: ModNetLib } = require('./lib/modnet.js'); // 模组服：FML 握手 / 抓包 / 包注入
const { analyzeJar } = require('./lib/modscan.js'); // 模组服：jar 解压 + 元数据/通道扫描

/* ============ 单文件打包(SEA) / 桌面(Electron)支持 ============ */
let PUBLIC_VFS = null;
try { PUBLIC_VFS = require('./public-vfs.js'); } catch (e) { /* 开发模式：无内嵌资源 */ }
const IS_SEA = (() => { try { return require('node:sea').isSea(); } catch (e) { return false; } })();
// Electron 桌面模式：打包后 __dirname 在 asar 内（只读），写缓存要落到用户目录
const IS_ELECTRON = !!process.env.ELECTRON_APP;
const os = require('os');
// 三种「打包态」：SEA / 内嵌VFS / Electron，都需把可写数据放到用户目录
const PACKAGED = IS_SEA || PUBLIC_VFS || IS_ELECTRON;
const USER_DATA = process.env.USER_DATA || os.homedir();

let PORT = parseInt(process.env.PORT, 10) || 3000;
const MAX_BOTS = 8;
// 打包模式下 __dirname 指向虚拟路径不可写，缓存改存用户目录
const HOME_DIR = PACKAGED ? USER_DATA : __dirname;
const AUTH_CACHE_DIR = path.join(HOME_DIR, PACKAGED ? '.mfpm' : 'auth-cache');
// 可移植：桌面版若在 exe 同级存在 resourcepacks/ 目录，则优先使用它（安装包会建好该目录）
const EXE_DIR = IS_ELECTRON ? path.dirname(process.execPath) : __dirname;
const PORTABLE_PACK_DIR = path.join(EXE_DIR, 'resourcepacks');
const RESOURCEPACK_DIR = (() => {
    try { if (IS_ELECTRON && fs.existsSync(PORTABLE_PACK_DIR)) return PORTABLE_PACK_DIR; } catch (e) {}
    return path.join(HOME_DIR, PACKAGED ? '.mfpm' : 'resourcepacks');
})();
const LOG_LIMIT = 400;
const SCAN_RADIUS_LIMIT = 64;      // 俯视图单边最大半径（半边格数）
const CHUNK_COLUMN_CACHE_MS = 1500; // 方块层增量缓存：区块列结果有效期

/* ============ 省流量 / 省电 参数 ============
 * 设计原则：**假人和 MC 服务器之间的区块加载照常进行**（不然假人就成了瞎子），
 * 但后端只在「界面真的在看地图」时才把地形/实体数据搬到客户端。
 * 不打开地图页 = 零地图流量，假人在服务器里该加载的区块照旧加载。
 */
// 默认 7FPS：地图是「看个大概」，不是打游戏，7 帧已经很跟手；
// 相比原来的 20FPS 直接省掉三分之二的帧。想要更顺滑就设 MAP_FPS=15。
const MAP_FPS = Math.min(20, Math.max(1, parseInt(process.env.MAP_FPS) || 7));
const FRAME_MS = Math.round(1000 / MAP_FPS);
const FRAME_HEARTBEAT_MS = 3000;                        // 画面完全没变化时，至少每 3s 推一帧保活
const ENTITY_FRAME_RADIUS = parseInt(process.env.MAP_ENT_RADIUS) || 96;   // 帧里带的实体范围（格）
const FRAME_FULL_EVERY_MS = 4000;                       // 全量快照间隔，其余帧只发移动过的实体
const FRAME_MOVE_EPS = 0.05;                            // 位移小于这个格数视为「没动」
const TERRAIN_RESEND_MS = 8000;                         // 假人没挪窝时，地形结果的最短复用期
const TERRAIN_PATCH_MAX_RATIO = 0.45;                   // 变化格数占比超过它就整张重发（patch 反而更胖）
const LOG_FLUSH_MS = 120;                               // 日志批量下发间隔（合并成一条包）
const ENTITY_PUSH_MS = 3000;                            // 实体雷达推送间隔（且必须有人订阅）
const INV_PUSH_MS = 6000;                               // 背包兜底推送间隔（且必须有人订阅）
const IDLE_TICK_MS = 2000;                              // 没有任何行为/规则时的低频 tick
const BEHAVIOR_TICK_MS = 500;                           // 行为引擎统一 tick 间隔（原 500/600 两个定时器合并）

// 视距默认值：可用 VIEW_DISTANCE 环境变量全局调整（省流量核心开关，链路A：游戏服务器↔假人）
const DEFAULT_VIEW_DISTANCE = Math.min(32, Math.max(2, parseInt(process.env.VIEW_DISTANCE, 10) || 8));
// 低带宽模式：进程级（LOW_BANDWIDTH=1）让新假人默认压到 LOW_BANDWIDTH_VIEW；运行时也能逐个切换
const LOW_BANDWIDTH_VIEW = Math.min(32, Math.max(2, parseInt(process.env.LOW_BANDWIDTH_VIEW, 10) || 2));
const LOW_BANDWIDTH = !!process.env.LOW_BANDWIDTH;
// 极限省流量模式（MINIMAL_BANDWIDTH=1）：目标把链路A+链路B都压到 10KB/s 以内。
// 手段：视距=1（最小）、simDistance=0（服务器不再为这个假人推送远处实体更新）、
//       关闭实时地图帧生成（前端地图冻结但省掉全部帧流量+CPU）、实体/背包推送拉到 15s。
const MINIMAL_BANDWIDTH = !!process.env.MINIMAL_BANDWIDTH;
const MINIMAL_VIEW = 1;                  // 视距下限
const MINIMAL_ENTITY_PUSH_MS = 15000;    // 极限模式下实体雷达推送间隔
const MINIMAL_INV_PUSH_MS = 15000;       // 极限模式下背包兜底推送间隔

/* ============ 假人创建历史 ============
 * 记在用户数据目录，下次启动还在：新建假人页面可以一键重建，不用重填地址/版本/进服命令。
 * 打包后 __dirname 在只读的 asar 里，所以统一落到用户目录。
 */
const DATA_DIR = PACKAGED ? path.join(USER_DATA, '.mfpm') : __dirname;

// 老版本（.mcbot6）数据目录一次性迁移到新名字，避免丢历史/登录缓存
function migrateDir(from, to) {
    try {
        if (from === to || !fs.existsSync(from)) return;
        if (!fs.existsSync(to)) fs.mkdirSync(to, { recursive: true });
        for (const f of fs.readdirSync(from)) {
            const src = path.join(from, f), dst = path.join(to, f);
            if (!fs.existsSync(dst)) fs.renameSync(src, dst);
        }
        fs.rmSync(from, { recursive: true, force: true });
    } catch (e) { console.warn('[迁移] .mcbot6 → .mfpm 失败（可忽略）:', e.message); }
}
migrateDir(path.join(HOME_DIR, '.mcbot6'), AUTH_CACHE_DIR);
migrateDir(path.join(HOME_DIR, '.mcbot6'), RESOURCEPACK_DIR);
migrateDir(path.join(USER_DATA, '.mcbot6'), DATA_DIR);
const HISTORY_FILE = path.join(DATA_DIR, 'bot-history.json');
const HISTORY_LIMIT = 30;

/* ---- 假人配置快照 / 行为录制目录 ----
 * bot-configs.json：按假人名字存「行为开关」（进服命令两个开关）。
 *   与 bot-history.json 分工不同——history 面向「一键重建」填表，
 *   这份面向「同名假人重建时自动带回上次的开关」。白名单 pick，密码绝不入内。
 * recordings/：/rec mod 导出的 mcrec txt + 索引（P2 导入通道用）。
 */
const BOT_CONFIGS_FILE = path.join(DATA_DIR, 'bot-configs.json');
const RECORDINGS_DIR = path.join(DATA_DIR, 'recordings');
const RECORDINGS_INDEX = path.join(RECORDINGS_DIR, 'index.json');

/* ---- 模组服分析目录 ----
 * mods/：用户导入的 .jar（只保留元数据分析结果，不落盘原 jar）
 * modnet-profile.json：握手用的 mod 列表 / 通道列表 / 开关
 */
const MODS_DIR = path.join(DATA_DIR, 'mods');
try { fs.mkdirSync(MODS_DIR, { recursive: true }); } catch (_) {}

/* ============ 常量与字典 ============ */

const mineflayer = require('mineflayer');
const dns = require('dns');                              // SRV 记录解析（服务器常用自定义端口）
const mctext = require('./lib/mctext');                  // 聊天组件 → 纯文本（防 JSON 刷屏）
const fallbackIcon = require('./lib/fallback_icon');      // 缺贴图时确定性生成兜底图标（永不回退文本）
const { Recordings } = require('./lib/recordings');       // 行为录制文件管理（导入/索引/解析缓存）
const { ReplayEngine, SPEEDS } = require('./lib/replay'); // MCREC 回放引擎（时间轴重放输入）
const { MOVE_KEYS } = require('./lib/recformat');         // 录制格式的移动按键词表（f/b/l/r/s/n）
const { convertFramesToRules } = require('./lib/convert'); // 录制 → Scratch 规则（启发式转换）
const TESTED = mineflayer.testedVersions;               // 官方实测版本
const EXTRA_NEW = ['26.2', '26.1.2', '26.1.1'];          // 有数据但未列入 tested 的新版本
const FALLBACK_VERSION = '1.21.11';

// 行为目标字典：key -> { label, kind?:类别匹配, name?:生物ID, special?:特殊 }
const TARGETS = {
    all_hostile: { label: '全部敌对生物', group: '按类别', kind: 'Hostile mobs' },
    all_passive: { label: '全部被动生物(动物)', group: '按类别', kind: 'Passive mobs' },
    all_players: { label: '所有玩家', group: '按类别', special: 'players' },
    all_items: { label: '掉落物', group: '按类别', special: 'items' },
    zombie: { label: '僵尸', group: '敌对生物', name: 'zombie' },
    husk: { label: '尸壳', group: '敌对生物', name: 'husk' },
    drowned: { label: '溺尸', group: '敌对生物', name: 'drowned' },
    skeleton: { label: '骷髅', group: '敌对生物', name: 'skeleton' },
    stray: { label: '流浪者', group: '敌对生物', name: 'stray' },
    creeper: { label: '苦力怕', group: '敌对生物', name: 'creeper' },
    spider: { label: '蜘蛛', group: '敌对生物', name: 'spider' },
    cave_spider: { label: '洞穴蜘蛛', group: '敌对生物', name: 'cave_spider' },
    enderman: { label: '末影人', group: '敌对生物', name: 'enderman' },
    witch: { label: '女巫', group: '敌对生物', name: 'witch' },
    slime: { label: '史莱姆', group: '敌对生物', name: 'slime' },
    phantom: { label: '幻翼', group: '敌对生物', name: 'phantom' },
    pillager: { label: '掠夺者', group: '敌对生物', name: 'pillager' },
    vindicator: { label: '卫道士', group: '敌对生物', name: 'vindicator' },
    blaze: { label: '烈焰人', group: '敌对生物', name: 'blaze' },
    ghast: { label: '恶魂', group: '敌对生物', name: 'ghast' },
    wither_skeleton: { label: '凋灵骷髅', group: '敌对生物', name: 'wither_skeleton' },
    wolf: { label: '狼', group: '中立生物', name: 'wolf' },
    iron_golem: { label: '铁傀儡', group: '中立生物', name: 'iron_golem' },
    piglin: { label: '猪灵', group: '中立生物', name: 'piglin' },
    cow: { label: '牛', group: '被动生物', name: 'cow' },
    sheep: { label: '羊', group: '被动生物', name: 'sheep' },
    pig: { label: '猪', group: '被动生物', name: 'pig' },
    chicken: { label: '鸡', group: '被动生物', name: 'chicken' },
    rabbit: { label: '兔子', group: '被动生物', name: 'rabbit' },
    horse: { label: '马', group: '被动生物', name: 'horse' },
    villager: { label: '村民', group: '被动生物', name: 'villager' },
};

/* ============ 资源包/贴图服务 ============
 * 层级：
 *   1. resourcepacks/<dir>/ 下用户导入的 zip 解包内容（后导入优先）
 *   2. public/textures/ 内置贴图
 * 路由 /textures/block/x.png /textures/item/x.png /textures/custom/x.png
 * 以及资源包命名空间直通 /tex/<ns>/textures/<path>.png
 */

function listFilesRecursive(dir, base, out) {
    try {
        for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name);
            const rel = base ? base + '/' + name : name;
            const st = fs.statSync(full);
            if (st.isDirectory()) listFilesRecursive(full, rel, out);
            else out.push(rel);
        }
    } catch (e) { /* 目录不存在 */ }
    return out;
}

// 纹理索引：texName(block/item 相对名) -> 磁盘绝对路径（资源包优先）
let TEX_INDEX = null;          // { 'block': {name: file}, 'item': {...}, 'custom': {...} }
let NS_TEX_ROUTES = [];        // [{ ns, dir }] 资源包命名空间 -> 目录
let SF_TEX_MAP = {};           // slimefun itemId(小写) -> /textures/custom/xxx.png

function loadSfMap() {
    try {
        const p1 = path.join(__dirname, 'public', 'sf-tex-map.json');
        if (fs.existsSync(p1)) SF_TEX_MAP = JSON.parse(fs.readFileSync(p1, 'utf8'));
        // 单文件(SEA)版没有磁盘 public/，映射表在内存 VFS 里
        else if (PUBLIC_VFS && PUBLIC_VFS['sf-tex-map.json']) {
            SF_TEX_MAP = JSON.parse(Buffer.from(PUBLIC_VFS['sf-tex-map.json'], 'base64').toString('utf8'));
        }
    } catch (e) {}
    // 资源包目录里的映射也合并
    try {
        for (const dir of listResourcePackDirs()) {
            const p2 = path.join(dir, 'sf-tex-map.json');
            if (fs.existsSync(p2)) Object.assign(SF_TEX_MAP, JSON.parse(fs.readFileSync(p2, 'utf8')));
        }
    } catch (e) {}
}

function listResourcePackDirs() {
    const out = [];
    try {
        for (const name of fs.readdirSync(RESOURCEPACK_DIR).sort().reverse()) {
            const full = path.join(RESOURCEPACK_DIR, name);
            if (fs.statSync(full).isDirectory()) out.push(full);
        }
    } catch (e) { /* 无资源包目录 */ }
    return out;
}

/* ---------- 内置资源包（随程序分发，直接读 zip，不落盘） ----------
 * builtin-packs/*.zip 会在启动时建立条目索引，效果等价于用户导入，
 * 但不产生 31MB / 7800 个散文件，也不占用用户目录。
 * 优先级：用户导入包 > 内置包 > 内置 public/textures。
 */
const BUILTIN_PACK_DIR = path.join(__dirname, 'builtin-packs');
const BUILTIN_PACK_LABEL = {
    'linglan-huapu.zip': '铃兰花圃',
    'slimefun-fork-0.0.2.zip': '粘液科技材质包（铃兰花圃 fork 0.0.2）',
};
let BUILTIN_PACKS = [];   // [{ id, file, label, zip, entries: Map<entryName, entry>, prefix }]

function loadBuiltinPacks() {
    BUILTIN_PACKS = [];
    let files = [];
    try { files = fs.readdirSync(BUILTIN_PACK_DIR).filter(f => f.toLowerCase().endsWith('.zip')); } catch (e) { return; }
    // 单文件(SEA)版没有磁盘 builtin-packs，贴图只能靠用户导入
    const AdmZip = getAdmZipSafe();
    if (!AdmZip) return;
    for (const f of files) {
        try {
            // 读成 Buffer 再交给 AdmZip：Electron asar 打包后路径不是真实文件系统路径
            const zip = new AdmZip(fs.readFileSync(path.join(BUILTIN_PACK_DIR, f)));
            const entries = new Map();
            let prefix = '';
            for (const e of zip.getEntries()) {
                if (e.isDirectory) continue;
                entries.set(e.entryName, e);
            }
            if (!entries.has('pack.mcmeta')) {
                // 外层多包了一层目录：剥掉它
                const first = entries.keys().next().value || '';
                const top = first.split('/')[0];
                if (top && entries.has(top + '/pack.mcmeta')) prefix = top + '/';
            }
            BUILTIN_PACKS.push({
                id: f.replace(/\.zip$/i, ''),
                file: f,
                label: BUILTIN_PACK_LABEL[f] || f.replace(/\.zip$/i, ''),
                zip, entries, prefix,
            });
        } catch (e) { console.warn(`[资源] 内置资源包 ${f} 读取失败：${e.message}`); }
    }
}

function indexBuiltinPacks() {
    for (const pk of BUILTIN_PACKS) {
        const pfx = pk.prefix;
        const nsTex = new Map();      // ns -> Set(rel) 供 /tex/<ns>/ 直通
        let nBlock = 0, nItem = 0, nCustom = 0;
        for (const [name, e] of pk.entries) {
            if (!name.startsWith(pfx + 'assets/')) continue;
            const rel = name.slice(pfx.length + 'assets/'.length);
            const seg = rel.split('/');
            if (seg.length < 3 || seg[1] !== 'textures') continue;
            const ns = seg[0];
            const inner = seg.slice(2).join('/');
            if (!inner.toLowerCase().endsWith('.png')) continue;
            if (!nsTex.has(ns)) nsTex.set(ns, new Map());
            const nsm = nsTex.get(ns);
            // /tex/<ns>/textures/<path> 直通用的键：既登记完整子路径，也登记纯文件名
            nsm.set('textures/' + inner, name);
            const b0 = inner.slice(inner.lastIndexOf('/') + 1);
            if (b0 !== inner) {
                const k2 = 'textures/' + b0;
                if (!nsm.has(k2)) nsm.set(k2, name);
            }
            if (!nsm.has(inner)) nsm.set(inner, name);
            // 方块 / 物品贴图：只填补空缺，不动已有映射（sf-tex-map 已有的 1676 个优先）
            if (seg.length === 4 && (seg[2] === 'block' || seg[2] === 'item')) {
                const base = inner.slice(inner.lastIndexOf('/') + 1, -4);
                if (!TEX_INDEX[seg[2]][base]) {
                    TEX_INDEX[seg[2]][base] = { zip: pk.id, entry: name };
                    if (seg[2] === 'block') nBlock++; else nItem++;
                }
            }
            // 全命名空间贴图登记为 custom（路径下划线化）
            const slug = inner.slice(0, -4).replace(/\//g, '_').toLowerCase();
            if (!TEX_INDEX.custom[slug]) {
                TEX_INDEX.custom[slug] = { zip: pk.id, entry: name };
                nCustom++;
            }
            // 再按「纯文件名」登记一次：Slimefun 的物品 id 就是贴图文件名，
            // 这条让 sf-tex-map.json 没收录的扩展物品（cultivation / supreme / slimetinker …）也能命中
            const bare = inner.slice(inner.lastIndexOf('/') + 1, -4).toLowerCase();
            if (bare && bare !== slug && !TEX_INDEX.custom[bare]) {
                TEX_INDEX.custom[bare] = { zip: pk.id, entry: name };
            }
        }
        for (const [ns, map] of nsTex) NS_TEX_ROUTES.push({ ns, zip: pk.id, map });
    }
}

// zip 内贴图读取 + 简易 LRU（避免每次请求重复解压）
const _zipCache = new Map();   // key -> Buffer
const ZIP_CACHE_MAX = 1200;
function readZipEntry(zipId, entryName) {
    const key = zipId + '|' + entryName;
    const hit = _zipCache.get(key);
    if (hit) { _zipCache.delete(key); _zipCache.set(key, hit); return hit; }
    const pk = BUILTIN_PACKS.find(p => p.id === zipId);
    if (!pk) return null;
    const e = pk.entries.get(entryName);
    if (!e) return null;
    try {
        const buf = e.getData();
        if (buf && buf.length <= 512 * 1024) {
            _zipCache.set(key, buf);
            if (_zipCache.size > ZIP_CACHE_MAX) _zipCache.delete(_zipCache.keys().next().value);
        }
        return buf;
    } catch (err) { return null; }
}
function sendZipPng(res, zipId, entryName) {
    const buf = readZipEntry(zipId, entryName);
    if (!buf) return false;
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=86400');
    res.end(buf);
    return true;
}

function getAdmZipSafe() {
    try { return require('adm-zip'); } catch (e) {}
    try { return require('./lib/minizip.js'); } catch (e) {}
    return null;
}

function rebuildTexIndex() {
    TEX_INDEX = { block: {}, item: {}, custom: {} };
    NS_TEX_ROUTES = [];
    // 1. 内置
    const builtin = (cat) => {
        const dir = path.join(__dirname, 'public', 'textures', cat);
        let n = 0;
        try {
            for (const f of fs.readdirSync(dir)) {
                if (f.endsWith('.png')) { TEX_INDEX[cat][f.slice(0, -4)] = path.join(dir, f); n++; }
            }
        } catch (e) {}
        // 单文件(SEA)版磁盘上没有 public/，贴图全在内存 VFS 里。
        // 不建索引的话物品拿不到 tex 路径，背包里就是一片空白。
        if (n === 0 && PUBLIC_VFS) {
            const prefix = `textures/${cat}/`;
            for (const key of Object.keys(PUBLIC_VFS)) {
                if (!key.startsWith(prefix) || !key.endsWith('.png')) continue;
                TEX_INDEX[cat][key.slice(prefix.length, -4)] = 'vfs:' + key;
            }
        }
    };
    builtin('block'); builtin('item'); builtin('custom');
    // 2. 资源包（后导入的优先 —— 倒序遍历时覆盖前面的键）
    for (const dir of listResourcePackDirs()) {
        // 标准 zip 结构：assets/<ns>/textures/block|item|...
        const assets = path.join(dir, 'assets');
        let namespaces = [];
        try { namespaces = fs.readdirSync(assets); } catch (e) { continue; }
        for (const ns of namespaces) {
            const texDir = path.join(assets, ns, 'textures');
            if (!fs.existsSync(texDir)) continue;
            NS_TEX_ROUTES.push({ ns, dir: texDir });
            for (const cat of ['block', 'item']) {
                const cdir = path.join(texDir, cat);
                try {
                    for (const f of fs.readdirSync(cdir)) {
                        if (f.endsWith('.png')) TEX_INDEX[cat][f.slice(0, -4)] = path.join(cdir, f);
                    }
                } catch (e) {}
            }
            // slimefun 等：全命名空间贴图注册为 custom（slug 命名）
            const rels = [];
            listFilesRecursive(texDir, '', rels);
            for (const rel of rels) {
                if (!rel.endsWith('.png')) continue;
                const slug = rel.slice(0, -4).replace(/\//g, '_').toLowerCase();
                TEX_INDEX.custom[slug] = path.join(texDir, rel);
            }
        }
        // 兼容：不带 assets/ 的平铺结构 textures/block、textures/item
        const flat = path.join(dir, 'textures');
        if (fs.existsSync(flat)) {
            for (const cat of ['block', 'item']) {
                const cdir = path.join(flat, cat);
                try {
                    for (const f of fs.readdirSync(cdir)) {
                        if (f.endsWith('.png')) TEX_INDEX[cat][f.slice(0, -4)] = path.join(cdir, f);
                    }
                } catch (e) {}
            }
        }
    }
    // 3. 内置资源包（放在用户导入之后：只填补空缺，且 /tex/ 直通时用户导入优先命中）
    indexBuiltinPacks();
    // 4. slimefun 贴图映射表重载
    loadSfMap();
}

/* ============ 工具 ============ */

function now() { return new Date().toLocaleTimeString('zh-CN', { hour12: false }); }

function sanitizeDir(s) { return String(s || '').replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]/g, '_'); }

// ping 服务器 → 协议号（带一次重试）
function pingServer(host, port) {
    const once = () => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('ping 超时')), 8000);
        try {
            mc.ping({ host, port }, (err, result) => {
                clearTimeout(timer);
                if (err) return reject(err);
                resolve(result);
            });
        } catch (e) { clearTimeout(timer); reject(e); }
    });
    return once().catch(e1 =>
        new Promise(r => setTimeout(r, 2000)).then(once).catch(e2 => {
            throw new Error(e2.message || String(e2));
        })
    );
}

function resolveVersion(protocol, serverVerText) {
    if (protocol === -1) return { version: FALLBACK_VERSION, how: `多协议服务器(ViaVersion)，使用默认 ${FALLBACK_VERSION}` };
    const all = mcDataLib.versions.pc;
    const exact = all.filter(v => v.protocolVersion === protocol && v.releaseType === 'release');
    if (exact.length) {
        const best = exact.reduce((a, b) => (b.minecraftDataVersion || 0) > (a.minecraftDataVersion || 0) ? b : a);
        return { version: best.minecraftVersion, how: `协议号 ${protocol} 匹配 → ${best.minecraftVersion}` };
    }
    const below = all.filter(v => v.protocolVersion <= protocol && v.releaseType === 'release');
    if (below.length) {
        const best = below.reduce((a, b) => (b.protocolVersion > a.protocolVersion) ? b : a);
        return { version: best.minecraftVersion, how: `协议号 ${protocol} 未精确收录，就近使用 ${best.minecraftVersion}` };
    }
    return { version: FALLBACK_VERSION, how: `协议号 ${protocol} 无法识别，回退 ${FALLBACK_VERSION}` };
}

/* ============ 假人实例 ============ */

const bots = new Map(); // name -> instance

class BotInstance {
    constructor(name, config) {
        this.name = name;
        this.config = config;
        this.bot = null;
        this.status = 'offline';        // offline | connecting | online | error
        this.statusDetail = '';
        this.logs = [];
        this.rules = [];                // 简单行为（旧）
        this.behaviors = [];            // Scratch 行为（新）
        this.timers = [];
        this.lastAttack = 0;
        this.autoLoginTries = 0;
        this.lastAutoLoginAt = 0;
        this.resolvedVersion = '';
        this.msCodeShown = false;
        this.joinCmdSent = false;       // 进服命令是否已发送
        this.joinCmdLoginSent = false;  // 进服命令里是否已包含登录/注册命令（决定自动登录是否还兜底）
        this.openContainer = null;      // 当前打开的容器（箱子等）
        this.cursorItem = null;         // 鼠标持有物品（容器/背包点击操作中）
        this._msgSeen = new Map();      // 消息去重（文本 hash -> 时间）
        this._entitySeq = 0;
        // 地图缓存
        this._chunkColCache = new Map();    // "x,z" -> { top: {y,name}, at }
        this._blockLayer = null;            // 最近一次方块层结果
        this._blockLayerAt = 0;
        this._liveClients = new Set();      // 订阅实时地图的 socket（还要看 socket._mapVisible）
        this._entClients = new Set();       // 订阅实体雷达的 socket（没人订阅就完全不算不推）
        this._invClients = new Set();       // 订阅背包的 socket
        // 省流量：地形按需传输。key = "view:radius"，存最近一次扫描结果用于 diff / unchanged 判定
        this._terrainCache = new Map();     // key -> { sig, at, W, H, blocks, cx, cz, cy, minH, maxH }
        // 省流量：帧流「没变化就不推」
        this._frameSig = '';
        this._lastFrameAt = 0;
        this._frameTimer = null;
        // 省流量：日志攒批下发。改为订阅制（_logClients）——
        // 控制台页才推日志；别的页（地图/设置/省电模式）一条都不发，
        // 服务端环形缓冲照常记录，切回控制台时 get-logs 拉最近的历史。
        // 这是实测流量降不下来的主因：忙碌服务器聊天刷屏时，
        // 广播日志一秒几十条，把其他所有按需优化全淹没了。
        this._logQueue = [];
        this._logTimer = null;
        this._logClients = new Set();
    }

    getLogLimit() {
        const n = parseInt(this.config.logLimit, 10);
        return (n >= 100 && n <= 2000) ? n : LOG_LIMIT;
    }

    log(message, type = 'info') {
        const entry = { name: this.name, message, type, time: now() };
        this.logs.push(entry);
        const limit = this.getLogLimit();
        while (this.logs.length > limit) this.logs.shift();
        console.log(`[${entry.time}][${this.name}] ${message}`);
        // 攒批下发：服务器刷屏时几十条日志合并成一个 WebSocket 包，
        // 省掉每条都要付一次的包头 + 事件名开销（聊天刷屏场景能省一半以上流量）
        this._logQueue.push(entry);
        if (!this._logTimer) this._logTimer = setTimeout(() => this.flushLogs(), LOG_FLUSH_MS);
    }

    // 把攒下的日志一次性发出去（也会在假人下线时被调用，避免最后几条丢在队列里）
    // 只有订阅了的 socket 才发 —— 订阅规则见 io.on('connection') 里的 'logs-sub'
    flushLogs() {
        if (this._logTimer) { clearTimeout(this._logTimer); this._logTimer = null; }
        if (!this._logQueue.length) return;
        const batch = this._logQueue;
        this._logQueue = [];
        if (!this._logClients.size) return;   // 没人看控制台：缓冲留着，一条都不推
        for (const sk of this._logClients) {
            try { sk.emit('bot-log', batch); } catch (e) { /* 断线的跳过 */ }
        }
    }

    setStatus(status, detail = '') {
        this.status = status;
        this.statusDetail = detail;
        io.emit('bot-status', { name: this.name, status, detail });
        broadcastBotList();
    }

    stopTimers() {
        this.timers.forEach(t => clearInterval(t) || clearTimeout(t));
        this.timers = [];
        if (this._frameTimer) { clearInterval(this._frameTimer); this._frameTimer = null; }
    }

    destroy(reason) {
        this.stopTimers();
        // 回放引擎先停：它持有 bot 引用，且会持续发控制指令
        if (this._replay) {
            try { this._replay.stop(); } catch (e) { /* noop */ }
            this._replay = null;
            this._replayActive = false;
        }
        clearActionTimers(this);   // set_control 到时还原 / dig hold 松手：假人没了就全作废
        this.flushLogs();                   // 别把最后几条日志丢在队列里
        try { Plugins.detachBot(this); } catch (e) { /* 插件清理失败不该阻止下线 */ }
        this._liveClients.clear();
        this._entClients.clear();
        this._invClients.clear();
        this._logClients.clear();
        this.openContainer = null;
        if (this.bot) {
            try { this.bot.quit(reason || '面板手动断开'); } catch (e) { /* noop */ }
            try { this.bot.removeAllListeners(); } catch (e) { /* noop */ }
            this.bot = null;
        }
    }

    // 消息去重：相同 key 1.2 秒内只记一次（message/player_chat/协议层三通道会重复）
    // key 由调用方拼成 "<名字> 内容"，所以同一个人的同一句话才去重，不同玩家互不影响。
    msgDedup(key) {
        const t = Date.now();
        // 归一化再比对：同一个服务端广播走不同通道时，空白/换行位置可能不一样
        // （例如 "[在线奖励] xxx已领取 累计1小时奖励" 和 "... 累计1小时 奖励"），
        // 按原文比对会漏判成两条，聊天栏就出现"重复消息"。
        key = String(key).replace(/\s+/g, '');
        const last = this._msgSeen.get(key);
        if (last != null && t - last < 1200) return false;
        this._msgSeen.set(key, t);
        if (this._msgSeen.size > 500) {
            for (const [k, v] of this._msgSeen) {
                if (t - v > 10000) this._msgSeen.delete(k);
            }
            // 兜底：高频聊天（每秒上百条）时 10s 内条目太多会清不掉，
            // 直接丢掉最早插入的一半，避免 Map 无上限增长。Map 按插入顺序迭代。
            if (this._msgSeen.size > 5000) {
                let n = Math.floor(this._msgSeen.size / 2);
                for (const k of this._msgSeen.keys()) {
                    if (n-- <= 0) break;
                    this._msgSeen.delete(k);
                }
            }
        }
        return true;
    }
}

/* ============ 自动登录识别（通用 AuthMe 类） ============ */

const LOGIN_SEMANTIC = /(login|log\s?in|登陆|登录|密码|password|register|注册|authme|verify|驗證|验证)/i;
const REGISTER_SEMANTIC = /(register|注册|两次|重复输入)/i;
const LOGIN_OK = /(登录成功|登陆成功|已登录|logged\s?in|welcome|欢迎回来|last\s?login)/i;

function maybeAutoLogin(inst, text) {
    const cfg = inst.config.autoLogin || {};
    if (!cfg.enabled) return;
    const hasCommand = cfg.command && cfg.command.trim().startsWith('/');
    const hasPassword = cfg.password && cfg.password.trim().length > 0;
    const hasCustom = cfg.custom && cfg.custom.trim().startsWith('/');
    if (!hasCommand && !hasPassword && !hasCustom) return;
    if (!LOGIN_SEMANTIC.test(text)) return;
    if (LOGIN_OK.test(text)) {
        if (inst.autoLoginTries > 0) inst.log('[自动登录] 检测到登录成功', 'ok');
        inst.autoLoginTries = 0;
        return;
    }
    const bot = inst.bot;
    if (!bot) return;
    const nowMs = Date.now();
    if (nowMs - inst.lastAutoLoginAt < 6000) return;     // 节流
    if (inst.autoLoginTries >= 6) return;                 // 最多试 6 次
    // 进服命令里已经发过 /login，自动登录只再兜底 1 次（服务器若再次要求登录才补发），
    // 避免同一条 /login 被刷两遍
    if (inst.joinCmdLoginSent && inst.autoLoginTries >= 1) return;
    inst.lastAutoLoginAt = nowMs;
    inst.autoLoginTries++;

    const pwd = cfg.password || '';
    const cmdToken = text.match(/\/([a-zA-Z]{1,15})/);
    let cmd;
    if (hasCommand) {
        cmd = cfg.command.trim().replace(/\{password\}|\{p\}/g, pwd);
    } else if (hasCustom) {
        cmd = cfg.custom.trim().replace(/\{password\}|\{p\}/g, pwd);
    } else if (REGISTER_SEMANTIC.test(text)) {
        const c = (cmdToken && /^(reg(ister)?)$/i.test(cmdToken[1])) ? cmdToken[1] : 'register';
        cmd = `/${c} ${pwd} ${pwd}`;
    } else {
        const c = (cmdToken && /^(l|log|login)$/i.test(cmdToken[1])) ? cmdToken[1] : 'login';
        cmd = `/${c} ${pwd}`;
    }
    let tk = 0;
    const hidden = cmd.replace(/\S+/g, m => (tk++ === 0 ? m : '******'));
    inst.log(`[自动登录] 检测到登录提示，已发送 ${hidden}（第 ${inst.autoLoginTries} 次）`, 'sys');
    sendChatReliable(inst, cmd, '[自动登录]');
}

/* ============ 聊天发送（多通道兜底） ============
 * bot.chat() 在部分 1.20+ 服务器（尤其 ViaVersion 之后）发送签名包可能被丢，
 * 兜底：先 bot.chat，若 300ms 内没有 messageecho/自身回显则用协议层 chat packet 重发。
 */
function sendChatReliable(inst, text, tag = '[发送]') {
    const bot = inst.bot;
    if (!bot) return false;
    let ok = false;
    const before = Date.now();
    try { bot.chat(text); ok = true; } catch (e) {
        inst.log(`${tag} 发送失败: ${e.message}`, 'error');
    }
    if (!ok) return false;
    // 协议层兜底（延迟检测自身回显，失败重发一次 unsigned）
    const checkAndRetry = () => {
        try {
            if (!inst.bot || inst.status !== 'online') return;
            const echoed = inst.logs.slice(-6).some(l =>
                l.time && (Date.now() - before < 2000) && (l.message || '').includes(text.slice(0, 12)) && text.length > 0);
            if (echoed) return;
            // 未回显：协议层重发
            const ver = inst.bot.version || '';
            const proto = mcDataLib.versions.pcByMinecraftVersion[ver]?.protocolVersion || 0;
            if (proto >= 760) { // 1.19.1+
                inst.bot._client.write('chat', {
                    message: JSON.stringify({ text }),
                    timestamp: BigInt(Date.now()),
                    salt: 0,
                    offset: 0,
                    acknowledged: Buffer.alloc(3),
                });
            } else {
                inst.bot._client.write('chat', { message: text });
            }
            inst.log(`${tag} 使用协议层重发`, 'sys');
        } catch (e) { /* noop */ }
    };
    setTimeout(checkAndRetry, 900);
    return true;
}

/* ============ 行为引擎 ============ */

function entityMatches(inst, ent, targetKey) {
    if (!ent || !ent.position || ent === inst.bot.entity) return false;
    if (ent.isValid === false) return false;
    const def = TARGETS[targetKey];
    if (!def) return false;
    if (def.special === 'players') return ent.type === 'player' && !!ent.username;
    if (def.special === 'items') return ent.name === 'item' || ent.type === 'object';
    if (def.kind) return ent.kind === def.kind;
    if (def.name) return ent.name === def.name;
    return false;
}

function findTarget(inst, targetKey, maxDist) {
    const me = inst.bot.entity.position;
    let best = null, bestD = Infinity;
    for (const e of Object.values(inst.bot.entities)) {
        if (!entityMatches(inst, e, targetKey)) continue;
        const d = e.position.distanceTo(me);
        if (d < bestD && d <= maxDist) { best = e; bestD = d; }
    }
    return best;
}

function runLegacyRule(inst, rule) {
    const bot = inst.bot;
    // 插件正在用 pathfinder（例如 Baritone 在寻路）→ 别抢 control，否则两边互相 setGoal 会原地抽搐
    if (inst._pluginPathfinder) return;
    if (rule.action === 'attack') {
        const target = findTarget(inst, rule.target, 32);
        if (target) {
            const dist = target.position.distanceTo(bot.entity.position);
            if (dist <= 3.5) {
                if (bot.pathfinder?.goal) bot.pathfinder.setGoal(null);
                if (Date.now() - inst.lastAttack > 900) { bot.attack(target); inst.lastAttack = Date.now(); }
                return;
            }
            if (dist <= 32 && bot.pathfinder) {
                const { goals } = require('mineflayer-pathfinder');
                bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true);
            }
            return;
        }
        if (bot.pathfinder?.goal) bot.pathfinder.setGoal(null);
    } else if (rule.action === 'look') {
        const target = findTarget(inst, rule.target, 48);
        if (target) {
            const eye = target.position.offset(0, target.height ? target.height - 0.2 : 1.6, 0);
            bot.lookAt(eye).catch(() => {});
        }
    }
}

function behaviorTick(inst) {
    // 回放进行中：行为引擎让位（回放直接驱动假人，避免两个引擎抢控制态）
    if (inst._replayActive) return;
    const bot = inst.bot;
    if (!bot || inst.status !== 'online' || !bot.entity) return;
    try {
        for (const rule of inst.rules) {
            if (!rule.enabled) continue;
            if (rule.action && ['attack', 'look'].includes(rule.action)) {
                runLegacyRule(inst, rule);
                continue;
            }
            if (!rule.trigger || !Array.isArray(rule.actions) || !rule.actions.length) continue;
            if (checkBehaviorTrigger(inst, rule)) {
                fireRuleActions(inst, rule, rule.actions);
            }
        }
    } catch (e) { /* 行为引擎异常不打断 */ }
}

/* ============ Scratch 行为引擎 ============ */

/* 录制格式的单字母键 → mineflayer 控制名。
 * set_control 积木复用录制的 keys 词表（f/b/l/r/s/n），但 bot.setControlState
 * 只认全名（forward/back/left/right/sprint/sneak），直接喂单字母会静默空转。 */
const KEY_MAP = { f: 'forward', b: 'back', l: 'left', r: 'right', s: 'sprint', n: 'sneak' };

/* 行为动作的延时清理器（set_control 到时还原、dig hold 到时松手……）。
 * 统一挂在 inst._actTimers 上，destroy()/stop_action 时整组清掉，防止假人带着按住键下线。 */
function later(inst, ms, fn) {
    if (!inst._actTimers) inst._actTimers = new Set();
    const t = setTimeout(() => { inst._actTimers.delete(t); fn(); }, ms);
    if (t.unref) t.unref();
    inst._actTimers.add(t);
    return t;
}
function clearActionTimers(inst) {
    if (!inst._actTimers) return;
    for (const t of inst._actTimers) clearTimeout(t);
    inst._actTimers.clear();
}

/* 规则开火冷却：按「次」计，不按动作计。
 * 早年的实现在 runBehaviorAction 里，每个动作都刷新 _cd —— 多动作规则里
 * 第 2 个动作会被 1s 冷却直接吞掉（转换出来的录制序列全是多动作，必须修）。 */
function ruleCdOk(inst, rule) {
    const nowMs = Date.now();
    if (rule._cd && nowMs - rule._cd < (rule.cooldown || 1000)) return false;
    rule._cd = nowMs;
    return true;
}

/** 开火一条规则的动作序列：顺序执行（wait 等长动作依赖顺序）、同规则不重叠触发、异常不外溢。 */
function fireRuleActions(inst, rule, acts) {
    if (!acts || !acts.length) return;
    if (rule._busy) return;               // 上一条序列还没跑完（长 wait 序列常见），不叠播
    if (!ruleCdOk(inst, rule)) return;
    rule._busy = true;
    (async () => {
        try {
            for (const a of acts) {
                try { await runBehaviorAction(inst, rule, a); } catch (e) {
                    inst.log(`[行为] 动作执行失败: ${e.message}`, 'error');
                }
            }
        } finally { rule._busy = false; }
    })().catch(() => {});
}

/** 启动一段录制回放（socket replay-start 与 replay_recording 动作共用）。 */
function startReplay(inst, recName, speed) {
    if (!inst.bot || inst.status !== 'online') return { ok: false, error: '假人不在线' };
    if (!recordings.get(recName)) return { ok: false, error: '录制不存在（可能已删除）' };
    if (!recordings.isPlayable(recName)) return { ok: false, error: '录制没有有效帧' };
    const parsed = recordings.readFrames(recName);
    if (!parsed || parsed.error) return { ok: false, error: (parsed && parsed.error) || '录制解析失败' };
    if (inst._replay && inst._replay.state === 'running') return { ok: false, error: '该假人已有回放在进行，先停止' };
    if (inst._replay) inst._replay.stop();
    const engine = new ReplayEngine({
        bot: inst.bot,
        log: (msg, type) => inst.log(msg, type),
        sendChat: (text) => sendChatReliable(inst, text, '[回放]'),
        onStatus: (st) => {
            if (st.state === 'done' || st.state === 'stopped') inst._replayActive = false;
            io.emit('replay-status', { name: inst.name, ...st });
        },
    });
    const r = engine.start(parsed.frames, { speed });
    if (!r.ok) return r;
    inst._replay = engine;
    inst._replayActive = true;
    return { ok: true, status: engine.status() };
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/* ============ 录制 → Scratch 规则（薄包装：读文件 + 调 lib/convert.js） ============ */
function convertRecordingToRules(recName) {
    const parsed = recordings.readFrames(recName);
    if (!parsed || parsed.error) return { ok: false, error: (parsed && parsed.error) || '录制解析失败' };
    if (!recordings.get(recName)) return { ok: false, error: '录制不存在（可能已删除）' };
    const r = convertFramesToRules(parsed.frames, { recName, parseWarnings: parsed.warnings || [] });
    return r;
}

async function runBehaviorAction(inst, rule, action) {
    const bot = inst.bot;
    if (!bot || inst.status !== 'online') return;
    try {
        switch (action.type) {
            case 'chat': {
                const t = action.text || '';
                if (!t) return;
                sendChatReliable(inst, t, `[行为:${rule.label || '规则'}]`);
                break;
            }
            case 'attack_nearest': {
                const t = findTarget(inst, action.target, 32);
                if (!t) return;
                bot.attack(t);
                inst.log(`[行为] ${rule.label || '规则'}：攻击 ${t.name || '?'}`, 'sys');
                break;
            }
            case 'look_nearest': {
                const t = findTarget(inst, action.target, 48);
                if (!t) return;
                const eye = t.position.offset(0, t.height ? t.height - 0.2 : 1.6, 0);
                bot.lookAt(eye).catch(() => {});
                break;
            }
            case 'look_at_pos': {
                if (action.x == null) return;
                bot.lookAt(new Vec3(+action.x, +action.y, +action.z)).catch(() => {});
                break;
            }
            case 'go_to': {
                if (action.x == null) return;
                const { goals } = require('mineflayer-pathfinder');
                const goal = new goals.GoalNear(+action.x, +action.y, +action.z, +action.range || 1);
                bot.pathfinder.setGoal(goal, true);
                inst.log(`[行为] ${rule.label || '规则'}：寻路至 (${action.x},${action.y},${action.z})`, 'sys');
                break;
            }
            case 'stop_action': {
                try { bot.pathfinder.setGoal(null); } catch (e) {}
                try { bot.clearControlStates(); } catch (e) {}
                clearActionTimers(inst);   // set_control 的到时还原、dig hold 的松手都作废
                break;
            }
            case 'jump': {
                bot.setControlState('jump', true); bot.setControlState('jump', false);
                break;
            }
            case 'use_item':
            case 'activate_item': {
                bot.activateItem();
                break;
            }
            case 'equip_armor': {
                const want = action.name;
                if (!want) return;
                const it = bot.inventory.items().find(x => x.name === want);
                if (!it) { inst.log(`[行为] 找不到装备 ${want}`, 'error'); return; }
                bot.equip(it, 'head').catch(() => {});
                inst.log(`[行为] ${rule.label || '规则'}：尝试装备 ${want}`, 'sys');
                break;
            }
            case 'unequip': {
                const slot = action.slot || 'mainhand';
                bot.unequip(slot).catch(() => {});
                inst.log(`[行为] ${rule.label || '规则'}：脱下 ${slot}`, 'sys');
                break;
            }
            case 'sleep_in_bed': {
                bot.sleep(bot.findBlock({ matching: b => b && b.name.includes('bed') })?.position).catch(() => {});
                break;
            }
            case 'respawn': {
                try { bot.respawn(); } catch (e) {}
                break;
            }
            case 'say_actionbar': {
                bot.chat(`/minecraft:title @s actionbar ${JSON.stringify(action.text || '')}`);
                break;
            }
            case 'disconnect': {
                inst.config.reconnect = false;
                inst.destroy(action.reason || '行为触发断开');
                inst.log(`[行为] ${rule.label || '规则'}：已触发断开`, 'sys');
                break;
            }
            /* ---- 录制转换积木 ---- */
            case 'set_control': {
                // 与录制格式同一套按键词表；到时还原快照，不假设之前没按着别的键
                const keys = String(action.keys || '');
                const parts = keys ? keys.split('+') : [];
                const bad = parts.filter(k => !MOVE_KEYS.includes(k));
                if (bad.length) { inst.log(`[行为] set_control 含未知按键 ${bad.join('/')}（合法：${MOVE_KEYS.join('')}）`, 'error'); return; }
                const dur = clamp(Math.round(+action.durationMs || 1000), 50, 60000);
                const prev = {};
                for (const k of MOVE_KEYS) prev[k] = !!(bot.controlState && bot.controlState[KEY_MAP[k]]);
                for (const k of MOVE_KEYS) bot.setControlState(KEY_MAP[k], parts.includes(k));
                later(inst, dur, () => {
                    for (const k of MOVE_KEYS) { try { bot.setControlState(KEY_MAP[k], prev[k]); } catch (e) {} }
                });
                inst.log(`[行为] ${rule.label || '规则'}：按住 [${keys || '松开全部'}] ${dur}ms`, 'sys');
                break;
            }
            case 'walk_relative': {
                if (!bot.entity) return;
                const dir = ['forward', 'back', 'left', 'right'].includes(action.dir) ? action.dir : 'forward';
                const dist = clamp(Math.round(+action.dist || 5), 1, 64);
                const yaw = bot.entity.yaw || 0;
                const s = Math.sin(yaw), c = Math.cos(yaw);
                // MC 朝向：yaw 0 = +z(南)。前 (-sin,cos)，后 (sin,-cos)，左 (cos,sin)，右 (-cos,-sin)
                const vec = { forward: [-s, c], back: [s, -c], left: [c, s], right: [-c, -s] }[dir];
                const p = bot.entity.position;
                const tx = Math.floor(p.x + vec[0] * dist), tz = Math.floor(p.z + vec[1] * dist);
                try {
                    const { goals } = require('mineflayer-pathfinder');
                    bot.pathfinder.setGoal(new goals.GoalNear(tx, Math.floor(p.y), tz, 2), true);
                } catch (e) { inst.log(`[行为] 寻路失败: ${e.message}`, 'error'); return; }
                if (action.sprint) {
                    try { bot.setControlState('sprint', true); } catch (e) {}
                    later(inst, clamp(dist * 400 + 1500, 1500, 30000), () => {
                        try { bot.setControlState('sprint', false); } catch (e) {}
                    });
                }
                inst.log(`[行为] ${rule.label || '规则'}：向 ${dir} 走 ${dist} 格${action.sprint ? '（疾跑）' : ''}`, 'sys');
                break;
            }
            case 'look_dir': {
                const yaw = +action.yaw || 0;
                const pitch = clamp(+action.pitch || 0, -90, 90);
                try { bot.look(yaw * Math.PI / 180, pitch * Math.PI / 180, false); } catch (e) {}
                break;
            }
            case 'dig_cursor': {
                let ent = null, block = null;
                try {
                    ent = bot.entityAtCursor && bot.entityAtCursor();
                    if (!ent) block = bot.blockAtCursor && bot.blockAtCursor();
                } catch (e) {}
                if (!ent && !block) { inst.log('[行为] 准星无目标（挖/打需要先转向目标）', 'sys'); return; }
                if (ent) {
                    bot.attack(ent);
                    inst.log(`[行为] ${rule.label || '规则'}：攻击准星处实体`, 'sys');
                    return;   // 实体没有「长按挖掘」语义，打一下即可
                }
                bot.dig(block).catch(e => inst.log(`[行为] 挖掘失败: ${e.message}`, 'warn'));
                if (action.mode === 'hold') {
                    later(inst, clamp(Math.round(+action.holdMs || 1000), 100, 30000), () => {
                        try { bot.stopDigging(); } catch (e) {}
                    });
                }
                inst.log(`[行为] ${rule.label || '规则'}：挖掘 ${block.name || '方块'}${action.mode === 'hold' ? `（长按 ${Math.round(+action.holdMs || 1000)}ms）` : ''}`, 'sys');
                break;
            }
            case 'activate_hold': {
                const repeat = clamp(Math.round(+action.repeat || 1), 1, 20);
                const interval = clamp(Math.round(+action.intervalMs || 250), 50, 5000);
                for (let i = 0; i < repeat; i++) {
                    bot.activateItem();
                    if (i < repeat - 1) await sleep(interval);
                }
                break;
            }
            case 'sneak':
            case 'sprint': {
                bot.setControlState(action.type, !!action.on);
                inst.log(`[行为] ${action.type === 'sneak' ? '潜行' : '疾跑'}${action.on ? '开' : '关'}（持续生效，不会自动松开）`, 'sys');
                break;
            }
            case 'hotbar': {
                const slot = Math.round(+action.slot || 1);
                if (!(slot >= 1 && slot <= 9)) { inst.log('[行为] 快捷栏槽位必须是 1-9', 'error'); return; }
                bot.setQuickBarSlot(slot - 1);
                break;
            }
            case 'wait': {
                await sleep(clamp(Math.round(+action.ms || 0), 0, 60000));
                break;
            }
            case 'replay_recording': {
                const file = String(action.file || '').trim();
                if (!file) { inst.log('[行为] replay_recording 缺少录制名', 'error'); return; }
                const r = startReplay(inst, file, 1);
                if (!r.ok) { inst.log(`[行为] 回放录制「${file}」失败: ${r.error}`, 'error'); return; }
                /* 一次性语义：回放期间行为引擎整体让位（_replayActive 早退），
                 * 播完引擎恢复 —— 若规则还挂着 always 之类的触发器，会立刻再触发、
                 * 再回放，无限循环。所以开播成功后直接把本条规则关掉。 */
                rule.enabled = false;
                io.emit('behavior-list', { name: inst.name, behaviors: inst.behaviors });
                inst.log(`[行为] ${rule.label || '规则'}：开始回放录制「${file}」（${(r.status.durationMs / 1000).toFixed(1)}s，一次性，规则已自动关闭）`, 'ok');
                break;
            }
        }
    } catch (e) {
        inst.log(`[行为] 动作执行失败: ${e.message}`, 'error');
    }
    if (rule.once) { rule.enabled = false; io.emit('behavior-list', { name: inst.name, behaviors: inst.behaviors }); }
}

function checkBehaviorTrigger(inst, rule) {
    const bot = inst.bot;
    if (!bot || inst.status !== 'online' || !bot.entity) return false;
    const trig = rule.trigger;
    switch (trig.type) {
        case 'always':
            if (!rule._lastAt) rule._lastAt = 0;
            if (Date.now() - rule._lastAt >= (trig.interval || 1000)) {
                rule._lastAt = Date.now();
                return true;
            }
            return false;
        case 'nearby_entity': {
            const range = trig.range || 16;
            const want = trig.kind || 'Hostile mobs';
            const target = findTarget(inst, want, range);
            return !!target;
        }
        case 'health_below':
            return typeof bot.health === 'number' && bot.health <= (trig.value || 10);
        case 'health_above':
            return typeof bot.health === 'number' && bot.health >= (trig.value || 15);
        case 'health_changed':
            if (rule._hcFlag) { rule._hcFlag = false; return true; }
            return false;
        case 'health_dropped': {
            const diff = (rule._lastHp != null && typeof bot.health === 'number') ? (rule._lastHp - bot.health) : 0;
            rule._lastHp = typeof bot.health === 'number' ? bot.health : rule._lastHp;
            return diff >= (trig.min || 1);
        }
        case 'y_above':
            return typeof bot.entity.position.y === 'number' && bot.entity.position.y >= (trig.value || 100);
        case 'y_below':
            return typeof bot.entity.position.y === 'number' && bot.entity.position.y <= (trig.value || 50);
        case 'looking': {
            const e = bot.entity;
            if (!e || e.yaw == null || e.pitch == null) return false;
            const yawDeg = e.yaw * 180 / Math.PI;       // Mineflayer 的 yaw/pitch 是弧度，转成角度更直观
            const pitchDeg = e.pitch * 180 / Math.PI;
            let dy = (yawDeg - (trig.yaw || 0)) % 360;  // 偏航是环形的，按 [-180,180] 算最短差
            if (dy > 180) dy -= 360; else if (dy < -180) dy += 360;
            const dp = pitchDeg - (trig.pitch || 0);
            return Math.abs(dy) <= (trig.yawRange != null ? trig.yawRange : 30)
                && Math.abs(dp) <= (trig.pitchRange != null ? trig.pitchRange : 30);
        }
        case 'respawn':
        case 'server_started':
            return !!rule._fired;
        case 'dimension_change':
            return rule._dimCur && rule._dimCur === (trig.to || '*');
        case 'player_join':
        case 'player_left':
        case 'item_in_hand':
        case 'item_picked_up':
        case 'experience_gained':
            return !!rule._evFlag;
        default:
            return false;
    }
}

function tickBehaviors(inst) {
    if (inst._replayActive) return;   // 回放互斥：见 behaviorTick 注释
    if (!inst.behaviors || !inst.behaviors.length) return;
    for (const rule of inst.behaviors) {
        if (!rule.enabled) continue;
        const t = rule.trigger.type;
        if (t === 'always' || t === 'nearby_entity' || t === 'health_below' || t === 'health_above'
            || t === 'health_changed' || t === 'health_dropped' || t === 'y_above' || t === 'y_below'
            || t === 'looking'
            || t === 'respawn' || t === 'server_started' || t === 'dimension_change'
            || t === 'player_join' || t === 'player_left' || t === 'item_in_hand' || t === 'item_picked_up'
            || t === 'experience_gained') {
            if (checkBehaviorTrigger(inst, rule)) {
                const acts = Array.isArray(rule.actions) ? rule.actions : (rule.action ? [rule.action] : []);
                fireRuleActions(inst, rule, acts);
                if (rule.once || t === 'respawn' || t === 'server_started' || t === 'dimension_change' || t === 'player_join' || t === 'player_left' || t === 'item_in_hand' || t === 'item_picked_up' || t === 'experience_gained') {
                    rule.enabled = false;
                }
            }
        }
    }
}

function triggerEventByType(inst, type, payload) {
    if (!inst.behaviors) return;
    for (const rule of inst.behaviors) {
        if (!rule.enabled || rule.trigger.type !== type) continue;
        if (type === 'chat_match' || type === 'command_received') {
            const ci = rule.trigger.caseInsensitive !== false;
            const target = ci ? String(rule.trigger.text || '').toLowerCase() : String(rule.trigger.text || '');
            const hay = ci ? String(payload || '').toLowerCase() : String(payload || '');
            if (target && !hay.includes(target)) continue;
        } else if (type === 'item_in_hand') {
            if (rule.trigger.name && payload !== rule.trigger.name) continue;
        } else if (type === 'item_picked_up') {
            if (rule.trigger.name && payload !== rule.trigger.name) continue;
        } else if (type === 'experience_gained') {
            if (rule.trigger.min && payload < (rule.trigger.min || 1)) continue;
        } else if (type === 'health_dropped') {
            if (rule.trigger.min && payload < (rule.trigger.min || 1)) continue;
        }
        const acts = Array.isArray(rule.actions) ? rule.actions : (rule.action ? [rule.action] : []);
        fireRuleActions(inst, rule, acts);
        if (rule.once) { rule.enabled = false; io.emit('behavior-list', { name: inst.name, behaviors: inst.behaviors }); }
    }
}

function triggerChatMatch(inst, text) {
    if (!inst.behaviors) return;
    for (const rule of inst.behaviors) {
        if (!rule.enabled || rule.trigger.type !== 'chat_match') continue;
        const t = String(text || '');
        const ci = rule.trigger.caseInsensitive !== false;
        const target = ci ? rule.trigger.text.toLowerCase() : rule.trigger.text;
        const hay = ci ? t.toLowerCase() : t;
            if (hay.includes(target)) {
                const acts = Array.isArray(rule.actions) ? rule.actions : (rule.action ? [rule.action] : []);
                fireRuleActions(inst, rule, acts);
            }
    }
}

/* ============ 扩展 Scratch 触发器 / 动作字典（前端用） ============ */
const TRIGGERS = {
    chat_match: { label: '聊天含子串', color: '#4f8cff', category: '事件', params: [
        { key: 'text', label: '匹配子串', type: 'text' },
        { key: 'caseInsensitive', label: '忽略大小写', type: 'bool', default: true },
    ]},
    command_received: { label: '自己收到命令', color: '#4f8cff', category: '事件', params: [
        { key: 'text', label: '匹配子串', type: 'text' },
        { key: 'caseInsensitive', label: '忽略大小写', type: 'bool', default: true },
    ]},
    nearby_entity: { label: '周边有某类实体', color: '#ff7e6b', category: '事件', params: [
        { key: 'kind', label: '种类', type: 'select', options: ['Hostile mobs', 'Passive mobs', 'Players', 'Items'], default: 'Hostile mobs' },
        { key: 'range', label: '半径(格)', type: 'number', default: 16 },
    ]},
    health_below: { label: '血量低于', color: '#ff5f6b', category: '状态', params: [{ key: 'value', label: '血量值', type: 'number', default: 10 }]},
    health_above: { label: '血量高于', color: '#ff5f6b', category: '状态', params: [{ key: 'value', label: '血量值', type: 'number', default: 15 }]},
    health_changed: { label: '血量发生变化', color: '#ff5f6b', category: '状态', params: []},
    health_dropped: { label: '掉血事件', color: '#ff5f6b', category: '状态', params: [{ key: 'min', label: '至少掉多少', type: 'number', default: 1 }]},
    always: { label: '每间隔执行', color: '#3a6fd8', category: '循环', params: [{ key: 'interval', label: '间隔(毫秒)', type: 'number', default: 1000 }]},
    respawn: { label: '重生/进入世界', color: '#34c77b', category: '事件', params: []},
    dimension_change: { label: '维度变化', color: '#34c77b', category: '事件', params: [{ key: 'to', label: '目标维度', type: 'select', options: ['overworld', 'the_nether', 'the_end', '*'], default: '*' }]},
    player_join: { label: '有玩家进入视野', color: '#58c6ff', category: '事件', params: []},
    player_left: { label: '有玩家离开视野', color: '#58c6ff', category: '事件', params: []},
    item_in_hand: { label: '手持物品变更', color: '#b18cff', category: '事件', params: [{ key: 'name', label: '物品 id', type: 'text', placeholder: 'diamond_sword' }]},
    item_picked_up: { label: '拾取物品', color: '#b18cff', category: '事件', params: [{ key: 'name', label: '物品 id', type: 'text' }]},
    experience_gained: { label: '获得经验', color: '#ffb454', category: '事件', params: [{ key: 'min', label: '至少获得', type: 'number', default: 1 }]},
    y_above: { label: 'Y 高度大于', color: '#8b91a3', category: '状态', params: [{ key: 'value', label: 'Y 值', type: 'number', default: 100 }]},
    y_below: { label: 'Y 高度小于', color: '#8b91a3', category: '状态', params: [{ key: 'value', label: 'Y 值', type: 'number', default: 50 }]},
    server_started: { label: '假人启动时（一次）', color: '#34c77b', category: '事件', params: []},
    looking: { label: '看向角度', color: '#9b8cff', category: '状态', params: [
        { key: 'yaw', label: '偏航角(度)', type: 'number', default: 0 },
        { key: 'yawRange', label: '偏航容差(±度)', type: 'number', default: 30 },
        { key: 'pitch', label: '俯仰角(度)', type: 'number', default: 0 },
        { key: 'pitchRange', label: '俯仰容差(±度)', type: 'number', default: 30 },
    ]},
};

const ACTIONS = {
    chat: { label: '发送聊天/命令', color: '#3a6fd8', category: '动作', params: [
        { key: 'text', label: '内容', type: 'text', placeholder: '例如 /say hello 或直接聊天' },
    ]},
    attack_nearest: { label: '攻击最近', color: '#ff5f6b', category: '战斗', params: [
        { key: 'target', label: '目标', type: 'select_target', default: 'all_hostile' },
    ]},
    look_nearest: { label: '面向最近', color: '#ffb454', category: '动作', params: [
        { key: 'target', label: '目标', type: 'select_target', default: 'all_players' },
    ]},
    equip_armor: { label: '穿上装备', color: '#b18cff', category: '物品', params: [
        { key: 'name', label: '物品 id', type: 'text', placeholder: 'diamond_chestplate' },
    ]},
    use_item: { label: '使用手持物品', color: '#b18cff', category: '物品', params: []},
    unequip: { label: '脱下装备', color: '#b18cff', category: '物品', params: [
        { key: 'slot', label: '部位', type: 'select', options: ['head', 'chest', 'legs', 'feet', 'offhand', 'mainhand'], default: 'mainhand' },
    ]},
    stop_action: { label: '停止所有动作', color: '#8b91a3', category: '动作', params: []},
    go_to: { label: '寻路去坐标', color: '#34c77b', category: '动作', params: [
        { key: 'x', label: 'X', type: 'number', default: 0 },
        { key: 'y', label: 'Y', type: 'number', default: 64 },
        { key: 'z', label: 'Z', type: 'number', default: 0 },
        { key: 'range', label: '靠近半径', type: 'number', default: 1 },
    ]},
    look_at_pos: { label: '看向坐标', color: '#ffb454', category: '动作', params: [
        { key: 'x', label: 'X', type: 'number', default: 0 },
        { key: 'y', label: 'Y', type: 'number', default: 64 },
        { key: 'z', label: 'Z', type: 'number', default: 0 },
    ]},
    jump: { label: '跳跃', color: '#58c6ff', category: '动作', params: []},
    disconnect: { label: '断开连接', color: '#ff5f6b', category: '系统', params: [
        { key: 'reason', label: '原因', type: 'text', default: '行为触发断开' },
    ]},
    sleep_in_bed: { label: '尝试睡觉', color: '#b18cff', category: '动作', params: []},
    respawn: { label: '强制重生', color: '#34c77b', category: '系统', params: []},
    activate_item: { label: '使用手中物品', color: '#b18cff', category: '物品', params: []},
    say_actionbar: { label: '给自己发动作栏', color: '#8b91a3', category: '系统', params: [
        { key: 'text', label: '文本', type: 'text' },
    ]},
    /* ---- 录制转换积木（P4：由 📼 转规则生成，也可手工搭建） ---- */
    set_control: { label: '设置移动键（持续后还原）', color: '#58c6ff', category: '动作', params: [
        { key: 'keys', label: '按键组合', type: 'text', placeholder: 'f / f+s / b+l（f前 b后 l左 r右 s疾跑 n潜行）', default: 'f' },
        { key: 'durationMs', label: '持续(ms)', type: 'number', default: 1000 },
    ]},
    walk_relative: { label: '相对当前朝向走', color: '#34c77b', category: '动作', params: [
        { key: 'dir', label: '方向', type: 'select', options: ['forward', 'back', 'left', 'right'], default: 'forward' },
        { key: 'dist', label: '距离(格)', type: 'number', default: 5 },
        { key: 'sprint', label: '疾跑', type: 'bool', default: false },
    ]},
    look_dir: { label: '看向绝对角度', color: '#ffb454', category: '动作', params: [
        { key: 'yaw', label: '偏航(°)', type: 'number', default: 0 },
        { key: 'pitch', label: '俯仰(°)', type: 'number', default: 0 },
    ]},
    dig_cursor: { label: '挖准星处', color: '#b18cff', category: '动作', params: [
        { key: 'mode', label: '模式', type: 'select', options: ['once', 'hold'], default: 'once' },
        { key: 'holdMs', label: '长按(ms)', type: 'number', default: 1000 },
    ]},
    activate_hold: { label: '重复使用物品', color: '#b18cff', category: '物品', params: [
        { key: 'repeat', label: '次数', type: 'number', default: 1 },
        { key: 'intervalMs', label: '间隔(ms)', type: 'number', default: 250 },
    ]},
    sneak: { label: '潜行开关（持续生效）', color: '#58c6ff', category: '动作', params: [
        { key: 'on', label: '开启', type: 'bool', default: true },
    ]},
    sprint: { label: '疾跑开关（持续生效）', color: '#58c6ff', category: '动作', params: [
        { key: 'on', label: '开启', type: 'bool', default: true },
    ]},
    hotbar: { label: '切换快捷栏', color: '#8b91a3', category: '物品', params: [
        { key: 'slot', label: '槽位(1-9)', type: 'number', default: 1 },
    ]},
    wait: { label: '等待', color: '#8b91a3', category: '动作', params: [
        { key: 'ms', label: '毫秒', type: 'number', default: 500 },
    ]},
    replay_recording: { label: '回放录制（整段·单次）', color: '#e8b86d', category: '动作', params: [
        { key: 'file', label: '录制名', type: 'text', placeholder: '录制管理器里显示的名字' },
    ]},
};

/* ============ 背包快照（修复版） ============
 * 要点：
 *  - items() 只返回主背包 9..35 + 快捷栏 0..8；盔甲 39..42（crafting 43/44 忽略）；
 *    副手 45。老代码 slice(36,45) 会把 crafting 槽 43/44 当盔甲 → 装备显示错乱。
 *  - 自定义物品（Slimefun 等）：读取 nbt/customNbt 里的 PublicBukkitValues.slimefun:slimefun_item，
 *    映射 /textures/custom/<id小写>.png；找不到再回退原版 item 贴图。
 *  - customItems 映射也支持 itemsModel（1.21.4 item_model 组件）。
 */
/* ---------- 玩家头颅 / 头颅类物品的皮肤 ----------
 * 1.20.4 及以前：item.nbt.SkullOwner.Properties.textures[0].Value 是一段 base64，
 *   解出来是 {"textures":{"SKIN":{"url":"http://textures.minecraft.net/texture/xxxx"}}}。
 * 1.20.5+ 改用组件：minecraft:profile → { name, properties:[{name:'textures',value:'<base64>'}] }。
 * 以前这里没有解析，player_head 落到 TEX_ALIAS 的 oak_planks 上 —— 这就是
 * 「玩家头颅显示成木板」的根因。现在优先拿真实皮肤，拿不到才生成头形图标。
 */
function decodeSkinBase64(b64) {
    try {
        const raw = Buffer.from(String(b64), 'base64').toString('utf8');
        if (raw.indexOf('textures') < 0) return null;
        const j = JSON.parse(raw);
        const t = j && j.textures;
        if (!t) return null;
        const skin = t.SKIN || t.skin;
        return (skin && skin.url) ? String(skin.url) : null;
    } catch (e) { return null; }
}
function findSkinUrlDeep(node, depth) {
    if (!node || depth > 9) return null;
    if (typeof node === 'string') {
        // 只对长得像 base64 的长串尝试解码，避免无谓开销
        if (node.length > 40 && /^[A-Za-z0-9+/=]+$/.test(node)) return decodeSkinBase64(node);
        return null;
    }
    if (Array.isArray(node)) {
        for (const x of node) { const u = findSkinUrlDeep(x, depth + 1); if (u) return u; }
        return null;
    }
    if (typeof node === 'object') {
        // prismarine-nbt 的 {type, value} 包装
        if (node.value !== undefined && node.type) {
            const u = findSkinUrlDeep(node.value, depth + 1); if (u) return u;
        }
        for (const k of Object.keys(node)) {
            if (k === 'type' || k === 'value') continue;
            const u = findSkinUrlDeep(node[k], depth + 1); if (u) return u;
        }
    }
    return null;
}
function isHeadItem(name) { return /(^|_)(head|skull)$/.test(String(name || '')); }

function itemTexInfo(it) {
    if (!it) return null;
    const info = { name: it.name, tex: null, custom: false };

    // 0. 头颅类：真实皮肤 URL 优先（玩家头 / 服务器自定义头颅都能拿到）
    if (isHeadItem(it.name)) {
        let url = null;
        try {
            const comps = it.components || {};
            url = findSkinUrlDeep(comps['minecraft:profile'] || comps.profile, 0);
            if (!url) url = findSkinUrlDeep(it.nbt || it.customNbt, 0);
            if (!url) url = findSkinUrlDeep(comps, 0);
        } catch (e) { /* 解析失败走原版贴图 */ }
        if (url) { info.tex = url; info.custom = true; info.skin = true; return info; }
    }
    // 1. Slimefun: NBT custom data
    try {
        const nbt = it.nbt || it.customNbt || (it.components && it.components['minecraft:custom_data']);
        if (nbt) {
            let sfId = null;
            const findSf = (obj, depth) => {
                if (!obj || depth > 5 || sfId) return;
                if (obj.value && obj.value.PublicBukkitValues) {
                    const pbv = obj.value.PublicBukkitValues.value || {};
                    for (const k of Object.keys(pbv)) {
                        if (k.includes('slimefun_item')) {
                            const v = pbv[k];
                            sfId = typeof v === 'string' ? v : (v && v.value) || null;
                            return;
                        }
                    }
                }
                if (obj.value) { for (const k of Object.keys(obj.value)) findSf(obj.value[k], depth + 1); }
            };
            findSf(nbt, 0);
            if (sfId) {
                const url = SF_TEX_MAP[sfId.toLowerCase()];
                if (url) { info.tex = url; info.custom = true; return info; }
            }
        }
        // 2. 1.21.4+ item_model 组件：namespace:path → /tex/<ns>/textures/<path>.png
        if (it.components && it.components['minecraft:item_model']) {
            let m = it.components['minecraft:item_model'];
            if (m && typeof m === 'object') m = m.value || m.string || null;
            if (typeof m === 'string' && m.includes(':')) {
                info.tex = `/tex/${m.replace(':', '/textures/')}.png`;
                info.custom = true;
                return info;
            }
        }
        // 3. CustomModelData（旧版）→ custom CMD 贴图命名 custommodel_<cmd>
        if (it.customModelData != null && it.customModelData > 0) {
            const slug = `custommodel_${it.customModelData}`;
            if (TEX_INDEX && TEX_INDEX.custom[slug]) {
                info.tex = `/textures/custom/${slug}.png`;
                info.custom = true;
                return info;
            }
        }
    } catch (e) { /* 解析失败走原版 */ }
    // 4. 原版物品：优先 item/ 贴图；方块类物品（torch / cobblestone / oak_log …）没有独立物品贴图，
    //    必须回退到 block/ 目录，否则背包里会显示成空格子；最后再试 custom/ 同名 slug。
    if (TEX_INDEX) {
        if (TEX_INDEX.item[it.name]) info.tex = '/textures/item/' + it.name + '.png';
        else if (TEX_INDEX.block[it.name]) info.tex = '/textures/block/' + it.name + '.png';
        else if (TEX_INDEX.custom[it.name]) { info.tex = '/textures/custom/' + it.name + '.png'; info.custom = true; }
    }
    // 4.5 组分贴图回退：内置包常把多面/动画方块拆成组分文件存储
    //     （grass_block → grass_block_top、compass → compass_00、dirt_path → dirt_path_top …），
    //     精确名不存在时，用代表性组分贴图顶上，让内置材质包尽量生效，而不是退化成生成图标。
    if (!info.tex && TEX_INDEX) {
        const suff = ['_top', '_front', '_side', '_bottom', '_0', '_00'];
        for (const s of suff) {
            const c = it.name + s;
            if (TEX_INDEX.item[c]) { info.tex = '/textures/item/' + c + '.png'; break; }
            if (TEX_INDEX.block[c]) { info.tex = '/textures/block/' + c + '.png'; break; }
            if (TEX_INDEX.custom[c]) { info.tex = '/textures/custom/' + c + '.png'; info.custom = true; break; }
        }
    }
    // 5. 实在没有贴图的常见物品：给一个「像那么回事」的替身，别让背包格子空着，
    //    也别让浏览器为每个物品白打两个 404 请求（省流量的一个细节）
    if (!info.tex) {
        const alias = TEX_ALIAS[it.name];
        if (alias && TEX_INDEX) {
            for (const cand of alias) {
                if (TEX_INDEX.item[cand]) { info.tex = '/textures/item/' + cand + '.png'; break; }
                if (TEX_INDEX.block[cand]) { info.tex = '/textures/block/' + cand + '.png'; break; }
                if (TEX_INDEX.custom[cand]) { info.tex = '/textures/custom/' + cand + '.png'; info.custom = true; break; }
            }
        }
    }
    // 6. 兜底：任何物品都给一张确定性图标，背包/箱子/菜单里绝不回退成「文本」。
    //    缺失材质由服务器按物品名实时生成并缓存（见 /textures/_fallback/ 路由）。
    if (!info.tex) {
        info.tex = fallbackIcon.fallbackUrl(it.name);
        info.custom = true;
        info.fallback = true;
    }
    return info;
}

/* 缺贴图时的替身表：内置贴图集不完整（没有 entity/ 目录），
 * 这些物品在背包里出现频率又很高，统一给个近似的替代图。 */
const TEX_ALIAS = {
    shield: ['shield_base', 'infinity_shield', 'oak_planks'],
    // player_head 不再回退木板：皮肤在 itemTexInfo 里解析，解析不到由 fallback 画头形图标
    tipped_arrow: ['tipped_arrow_base', 'arrow'],
    spectral_arrow: ['spectral_arrow', 'arrow'],
    crossbow_arrow: ['crossbow_arrow', 'arrow'],
    skeleton_skull: ['skull_banner_pattern', 'bone'],
};

function snapshotItem(it) {
    if (!it) return null;
    const texInfo = itemTexInfo(it) || {};
    return {
        slot: it.slot,
        name: it.name,
        displayName: it.displayName || it.name,
        count: it.count,
        durability: (it.maxDurability > 0) ? Math.round(100 * (it.maxDurability - (it.durabilityUsed || 0)) / it.maxDurability) : null,
        enchanted: !!(it.enchants && Object.keys(it.enchants).length),
        tex: texInfo.tex || null,
        custom: !!texInfo.custom,
        fallback: !!texInfo.fallback,
    };
}

/**
 * 背包槽位映射（关键！）。
 *
 * 不同版本/不同窗口里槽位编号并不一样，硬编码 0..8 当快捷栏是错的。
 * 实测 play.bubbo.top（1.21.11）时 bot.inventory.slots 长度 46：
 *     0..4   合成格
 *     5..8   盔甲（头/胸/腿/靴）   ← 注意：15 是胸甲在「大箱子」里的位置，不是这里
 *     9..35  主背包
 *     36..44 快捷栏（hotbarStart = inventoryEnd - 9）
 *     45     副手
 * 而 1.8 及更早版本盔甲在 103..106、没有副手。
 *
 * 所以这里全部改成「从 mineflayer 的 Window 对象动态取」：
 *   inv.inventoryStart / inventoryEnd / hotbarStart 由 prismarine-windows 依协议算好，
 *   比我们自己猜版本可靠得多，取不到时再退回按数组长度推算。
 */
function inventorySlots(inv) {
    const n = (inv && inv.slots && inv.slots.length) || 0;
    let inventoryStart = inv && typeof inv.inventoryStart === 'number' ? inv.inventoryStart : null;
    let inventoryEnd = inv && typeof inv.inventoryEnd === 'number' ? inv.inventoryEnd : null;
    let hotbarStart = inv && typeof inv.hotbarStart === 'number' ? inv.hotbarStart : null;

    // 兜底推算：玩家背包总 36 格（27 主背包 + 9 快捷栏），末尾还有副手 1 格
    if (inventoryEnd == null) inventoryEnd = n;                       // 例如 46
    if (hotbarStart == null) hotbarStart = inventoryEnd - 9;          // 36
    if (inventoryStart == null) inventoryStart = hotbarStart - 27;    // 9

    return {
        n,
        // 快捷栏 9 格（36..44）—— 游戏里的 1..9 号位
        hotbar: Array.from({ length: 9 }, (_, i) => hotbarStart + i),
        // 主背包 27 格（9..35）
        main: Array.from({ length: 27 }, (_, i) => inventoryStart + i),
        // 副手：1.9+ 是 inventoryEnd 那一格（45）
        offhandSlot: inventoryEnd,
        // 盔甲：紧挨着 inventoryStart 前面的 4 格（5..8）
        armor: [inventoryStart - 4, inventoryStart - 3, inventoryStart - 2, inventoryStart - 1],
        hotbarStart, inventoryStart, inventoryEnd,
    };
}

function snapshotInventory(inst) {
    const bot = inst.bot;
    if (!bot || !bot.inventory) return { slots: [], armor: [], offhand: null, cursor: null, heldSlot: -1, error: '无背包' };
    const inv = bot.inventory;
    const map = inventorySlots(inv);

    const out = [];
    try {
        for (const it of inv.items()) out.push(snapshotItem(it));
        // items() 在某些版本会漏掉盔甲/副手，兜底补齐
        if (!out.length && inv.slots) {
            for (let s = 0; s < map.n; s++) if (inv.slots[s]) out.push(snapshotItem(inv.slots[s]));
        }
    } catch (e) {
        try { for (let s = 0; s < map.n; s++) if (inv.slots[s]) out.push(snapshotItem(inv.slots[s])); } catch (e2) {}
    }

    // 盔甲与副手：按 map 里算好的槽位取，不再猜版本
    let armor = [], offhand = null;
    try {
        const parts = ['head', 'chest', 'legs', 'feet'];
        if (map.inventoryStart >= 4) {
            armor = map.armor.map((s, i) => {
                const it = inv.slots ? inv.slots[s] : null;
                return it ? { part: parts[i], ...snapshotItem(it) } : { part: parts[i] };
            });
        } else {
            armor = parts.map(p => ({ part: p }));          // 数据异常时给出空槽，避免前端崩
        }
        const offSlot = inv.slots ? inv.slots[map.offhandSlot] : null;
        if (offSlot) offhand = snapshotItem(offSlot);
    } catch (e) {}

    // 主手：mineflayer 的 quickBarSlot 是 0..8（相对快捷栏），
    // 前端统一按「快捷栏内的第几个」来高亮，所以直接用 quickBarSlot 即可。
    let heldSlot = -1;
    try {
        if (typeof bot.quickBarSlot === 'number' && bot.quickBarSlot >= 0) heldSlot = bot.quickBarSlot;
        else if (bot.heldItem && typeof bot.heldItem.slot === 'number') {
            const rel = bot.heldItem.slot - map.hotbarStart;
            heldSlot = (rel >= 0 && rel <= 8) ? rel : -1;
        }
    } catch (e) {}

    return {
        slots: out,
        armor, offhand,
        cursor: cursorSnap(inst),
        heldSlot,
        // 附带槽位布局，前端据此渲染，不再自己猜
        layout: { hotbarStart: map.hotbarStart, inventoryStart: map.inventoryStart, inventoryEnd: map.inventoryEnd },
    };
}

/* ============ 容器（箱子）镜像 ============ */

function snapshotContainer(container) {
    if (!container) return null;
    const items = [];
    try {
        // 注意：必须取 .length。container.slots 是数组，直接拿它和 i 比较会被转成 NaN，
        // 循环体一次都不执行，箱子会永远是空的。
        const n = (container.slots && container.slots.length) || (container.inventory && container.inventory.length) || 0;
        for (let i = 0; i < n; i++) {
            const it = container.slots ? container.slots[i] : (container.inventory ? container.inventory[i] : null);
            items.push(it ? snapshotItem(it) : null);
        }
    } catch (e) {}
    let title = '';
    try {
        if (container.customWindowTitle) {
            title = container.customWindowTitle.toString ? container.customWindowTitle.toString() : String(container.customWindowTitle);
        }
    } catch (e) {}
    const total = container.slots ? container.slots.length : items.length;
    // 容器自身格数：窗口里 inventoryStart 之后属于玩家背包（27 主背包 + 9 快捷栏）。
    // 必须切开，否则箱子网格会把玩家背包当成箱子格子渲染一遍，点击槽号全错。
    let containerSize;
    const st = (typeof container.inventoryStart === 'number' && container.inventoryStart > 0) ? container.inventoryStart : null;
    if (st != null && st < total) containerSize = st;
    else containerSize = total > 36 ? total - 36 : total;
    return {
        type: container.type || 'container',
        title,
        size: total,               // 窗口总槽数（含玩家背包部分）
        containerSize,             // 容器自身的格数 → 前端只渲染这部分
        items,
        // 鼠标上拿着的物品：正确字段名是 selectedItem（不是 cursor），
        // 之前读 cursor 永远读到 undefined，导致「拿起的物品」一直是空的。
        cursor: (container.selectedItem && container.selectedItem.type != null) ? snapshotItem(container.selectedItem) : null,
    };
}

function bindContainerEvents(inst) {
    const bot = inst.bot;
    if (!bot) return;
    // 打开容器
    bot.on('windowOpen', (container) => {
        inst.openContainer = container;
        // 新窗口默认手上没东西；旧窗口残留的 cursorItem 必须清掉
        inst.cursorItem = null;
        const snap = snapshotContainer(container);
        io.emit('container-open', { name: inst.name, container: snap });
        inst.log(`[容器] 打开 ${snap.title || snap.type}（${snap.size} 格）`, 'sys');
        // 容器内容变化
        const onChange = () => {
            if (inst.openContainer !== container) return;
            io.emit('container-update', { name: inst.name, container: snapshotContainer(container) });
        };
        try { container.on('updateSlot', onChange); } catch (e) {}
    });
    bot.on('windowClose', () => {
        inst.openContainer = null;
        inst.cursorItem = null;
        io.emit('container-close', { name: inst.name });
    });
    // 背包变化（物品拾取/丢弃/移动后自动刷新）
    try {
        bot.inventory.on('updateSlot', () => {
            if (inst.status === 'online') {
                io.emit('inventory-data', { name: inst.name, ...snapshotInventory(inst) });
                if (inst.openContainer) {
                    io.emit('container-update', { name: inst.name, container: snapshotContainer(inst.openContainer) });
                }
            }
        });
    } catch (e) {}
}

/* 光标同步：每 400ms 用真实 selectedItem 校准一次缓存。
 * 场景：点一下把物品「拿」起来，服务端其实拒绝/收回了，但前端已经画上去了；
 * 或者容器被服务端换掉，旧光标还留在屏幕上。有了这个校准，最多 400ms 自动消失。
 * 只在「有容器打开」或「缓存里还有东西」时跑，没开销。 */
const cursorSyncTimer = setInterval(() => {
    try {
        for (const inst of bots.values()) {
            if (!inst || inst.status !== 'online' || !inst.bot) continue;
            if (!inst.openContainer && !inst.cursorItem) continue;
            const now = liveCursor(inst);
            const a = now ? (now.type + 'x' + now.count) : '';
            const b = inst.cursorItem ? (inst.cursorItem.type + 'x' + inst.cursorItem.count) : '';
            if (a !== b) {
                inst.cursorItem = now;
                pushInvAndContainer(inst);
            }
        }
    } catch (e) { /* 单个假人异常不影响其他 */ }
}, 400);
try { if (cursorSyncTimer.unref) cursorSyncTimer.unref(); } catch (e) { }

/* ============ 俯视地形扫描（性能优化版） ============
 * 优化点：
 *  1. 区块列缓存：同一 (x,z) 列结果缓存 CHUNK_COLUMN_CACHE_MS，假人未移动时重扫几乎零开销
 *  2. 高度图短路：从假人 Y+32 向下扫，遇实心块即停（原来就是，但现在缓存后重复扫描消失）
 *  3. 分帧扫描：一次 tick 最多扫 N 列，避免大半径扫描阻塞事件循环（配合 await setImmediate）
 *  4. 方块颜色表：贴图缺失时用预置颜色（不逐格 onerror）
 */

const SKIP_NAMES = new Set([
    'air', 'cave_air', 'void_air',
    'short_grass', 'grass', 'fern', 'dead_bush', 'seagrass', 'tall_seagrass',
    'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'red_tulip', 'orange_tulip',
    'white_tulip', 'pink_tulip', 'oxeye_daisy', 'cornflower', 'lily_of_the_valley',
    'wither_rose', 'torchflower', 'pitcher_plant', 'pink_petals', 'spore_blossom',
    'sunflower', 'lilac', 'rose_bush', 'peony', 'tall_grass', 'large_fern',
    'wheat', 'carrots', 'potatoes', 'beetroots', 'sweet_berry_bush', 'cocoa',
    'melon_stem', 'pumpkin_stem', 'attached_melon_stem', 'attached_pumpkin_stem',
    'vine', 'glow_lichen', 'twisting_vines', 'twisting_vines_plant', 'weeping_vines', 'weeping_vines_plant',
    'cave_vines', 'cave_vines_plant',
    'snow', 'snow_layer', 'fire', 'soul_fire', 'lava_flow', 'water_flow',
]);

function topBlockCached(inst, x, z, yStart, yEnd) {
    const key = x + ',' + z;
    const c = inst._chunkColCache.get(key);
    if (c && Date.now() - c.at < CHUNK_COLUMN_CACHE_MS) return c.top;
    let top = null;
    const bot = inst.bot;
    for (let y = yStart; y >= yEnd; y--) {
        let b;
        try { b = bot.world.getBlock(new Vec3(x, y, z)); } catch (e) { break; }
        if (!b || b.name === 'air' || b.boundingBox === 'empty') continue;
        if (SKIP_NAMES.has(b.name)) continue;
        top = { y, name: b.name };
        break;
    }
    inst._chunkColCache.set(key, { top, at: Date.now() });
    if (inst._chunkColCache.size > 30000) {
        // 过期清理
        const t = Date.now();
        for (const [k, v] of inst._chunkColCache) if (t - v.at > 10000) inst._chunkColCache.delete(k);
    }
    return top;
}

const BLOCK_TOP_OVERRIDES = {
    grass_block: ['grass_block_top', 'grass_block_side'],
    podzol: ['podzol_top', 'podzol_side'],
    mycelium: ['mycelium_top', 'mycelium_side'],
    water: ['water_still'],
    flowing_water: ['water_still'],
    lava: ['lava_still'],
    flowing_lava: ['lava_still'],
    snow_block: ['snow', 'snow_block'],
    oak_log: ['oak_log_top', 'oak_log'],
    birch_log: ['birch_log_top', 'birch_log'],
    spruce_log: ['spruce_log_top', 'spruce_log'],
    jungle_log: ['jungle_log_top', 'jungle_log'],
    acacia_log: ['acacia_log_top', 'acacia_log'],
    dark_oak_log: ['dark_oak_log_top', 'dark_oak_log'],
    mangrove_log: ['mangrove_log_top', 'mangrove_log'],
    cherry_log: ['cherry_log_top', 'cherry_log'],
    bamboo_block: ['bamboo_block_top', 'bamboo_block'],
    crimson_stem: ['crimson_stem_top', 'crimson_stem'],
    warped_stem: ['warped_stem_top', 'warped_stem'],
    sandstone: ['sandstone_top', 'sandstone'],
    red_sandstone: ['red_sandstone_top', 'red_sandstone'],
    chiseled_sandstone: ['chiseled_sandstone'],
    quartz_block: ['quartz_block_top', 'quartz_block_side'],
    smooth_quartz: ['quartz_block_top'],
    basalt: ['basalt_top', 'basalt_side'],
    polished_basalt: ['polished_basalt_top', 'polished_basalt_side'],
    bone_block: ['bone_block_top', 'bone_block_side'],
    hay_block: ['hay_block_top', 'hay_block_side'],
    purpur_pillar: ['purpur_pillar_top', 'purpur_pillar'],
    quartz_pillar: ['quartz_pillar_top', 'quartz_pillar'],
    deepslate: ['deepslate_top', 'deepslate'],
    polished_deepslate: ['polished_deepslate_top', 'polished_deepslate'],
    ancient_debris: ['ancient_debris_top', 'ancient_debris_side'],
    crying_obsidian: ['crying_obsidian'],
    magma_block: ['magma'],
    melon: ['melon_top', 'melon_side'],
    pumpkin: ['pumpkin_top', 'pumpkin_side'],
    carved_pumpkin: ['pumpkin_top'],
    jack_o_lantern: ['jack_o_lantern'],
    cactus: ['cactus_top', 'cactus_side'],
    farmland: ['farmland'],
    moss_block: ['moss_block'],
    sculk: ['sculk'],
    sculk_catalyst: ['sculk_catalyst_top', 'sculk_catalyst_side'],
    mud: ['mud'],
    packed_mud: ['packed_mud'],
    mud_bricks: ['mud_bricks'],
    bamboo_mosaic: ['bamboo_mosaic'],
    netherrack: ['netherrack'],
    soul_sand: ['soul_sand'],
    soul_soil: ['soul_soil'],
    end_stone: ['end_stone'],
    obsidian: ['obsidian'],
    bedrock: ['bedrock'],
    gravel: ['gravel'],
    clay: ['clay'],
    ice: ['ice'],
    packed_ice: ['packed_ice'],
    blue_ice: ['blue_ice'],
    frosted_ice: ['frosted_ice_0', 'ice'],
    glass: ['glass'],
    short_grass: ['short_grass', 'grass'],
    tall_grass: ['tall_grass_top', 'tall_grass'],
    fern: ['fern'],
    large_fern: ['large_fern_top', 'large_fern'],
};

// 贴图名集合（资源索引）
function texCandidates(name) {
    const cands = [];
    const push = (n) => { if (n && !cands.includes(n)) cands.push(n); };
    if (BLOCK_TOP_OVERRIDES[name]) {
        for (const c of BLOCK_TOP_OVERRIDES[name]) push(c);
    }
    push(name + '_top');
    push(name);
    if (name.endsWith('_block')) push(name.slice(0, -6));
    // 实际存在性过滤（有索引时）
    if (TEX_INDEX) {
        const filtered = cands.filter(c => TEX_INDEX.block[c]);
        if (filtered.length) return filtered;
    }
    if (!cands.length) cands.push(name);
    return cands;
}

// 侧视图：沿固定轴向扫描一个垂直切片
async function scanSideview(inst, radius, axis, fixedCoord) {
    const bot = inst.bot;
    if (!bot || !bot.entity) return { error: '未在线' };
    const R = Math.min(Math.max(parseInt(radius) || 48, 16), SCAN_RADIUS_LIMIT);
    const px = Math.floor(bot.entity.position.x);
    const py = Math.floor(bot.entity.position.y);
    const pz = Math.floor(bot.entity.position.z);
    const yTop = Math.min(py + 40, 318), yBottom = Math.max(py - 56, -64);
    const H = yTop - yBottom + 1;
    const W = 2 * R + 1;
    const blocks = new Array(W * H).fill(null);
    let minY = 9999, maxY = -9999;
    for (let d = -R; d <= R; d++) {
        // 分帧：每 16 列让出事件循环
        if (((d + R) & 15) === 15) await new Promise(r => setImmediate(r));
        for (let y = yTop; y >= yBottom; y--) {
            let x, z;
            if (axis === 'x') { x = fixedCoord != null ? fixedCoord : px; z = pz + d; }
            else { x = px + d; z = fixedCoord != null ? fixedCoord : pz; }
            let b = null;
            try { b = bot.world.getBlock(new Vec3(x, y, z)); } catch (e) { continue; }
            if (!b || b.name === 'air' || b.boundingBox === 'empty') continue;
            if (SKIP_NAMES.has(b.name)) continue;
            const col = d + R;
            const row = yTop - y;
            blocks[row * W + col] = { y, name: b.name, tex: texCandidates(b.name) };
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
    }
    return {
        name: inst.name, axis, radius: R, W, H,
        yTop, yBottom,
        cx: px, cy: py, cz: pz,
        yaw: bot.entity.yaw,
        blocks, minH: minY === 9999 ? 0 : minY, maxH: maxY === -9999 ? 0 : maxY,
    };
}

/**
 * 地形增量：只挑出和上一次不一样的格子。
 * 假人挪动时，实际上只有「新进入视野的那一条边」变了，中间几千格完全没动，
 * 全量重传等于每 10 秒把整张图再搬一遍 —— 这是原来流量开销的大头。
 * 返回 [格子下标, y, 方块名, 贴图候选]，null 表示这格变空了。
 */
function diffBlocks(prev, next) {
    const patch = [];
    for (let i = 0; i < next.length; i++) {
        const a = prev ? prev[i] : null;
        const b = next[i];
        if (!a && !b) continue;
        if (a && b && a.y === b.y && a.name === b.name) continue;
        patch.push([i, b ? b.y : null, b ? b.name : null, b ? (b.tex || null) : null]);
    }
    return patch;
}

// 俯视图：只扫描方块层（实体由 20FPS 帧流单独推送）
async function scanTopdown(inst, radius) {
    const bot = inst.bot;
    if (!bot || !bot.entity) return { error: '未在线' };
    const R = Math.min(Math.max(parseInt(radius) || 48, 16), SCAN_RADIUS_LIMIT);
    const W = 2 * R + 1;
    const ox = Math.floor(bot.entity.position.x);
    const oz = Math.floor(bot.entity.position.z);
    const oy = Math.floor(bot.entity.position.y);
    const yTop = Math.min(oy + 32, 318), yBottom = Math.max(oy - 48, -64);
    const blocks = new Array(W * W).fill(null);
    let minH = 9999, maxH = -9999;
    for (let dx = -R; dx <= R; dx++) {
        // 分帧：每 16 行让出事件循环，避免阻塞
        if (((dx + R) & 15) === 15) await new Promise(r => setImmediate(r));
        for (let dz = -R; dz <= R; dz++) {
            const top = topBlockCached(inst, ox + dx, oz + dz, yTop, yBottom);
            if (top) {
                const t = { y: top.y, name: top.name, tex: texCandidates(top.name) };
                blocks[(dx + R) * W + (dz + R)] = t;
                if (top.y < minH) minH = top.y;
                if (top.y > maxH) maxH = top.y;
            }
        }
    }
    if (minH === 9999) { minH = 0; maxH = 0; }
    return {
        name: inst.name, radius: R, W,
        cx: ox, cz: oz, cy: oy,
        yaw: bot.entity.yaw,
        blocks, minH, maxH,
    };
}

/* ============ 实时地图帧流（20FPS 实体层） ============ */

const ENTITY_COLORS = {
    Hostile: '#ff5f6b', Passive: '#34c77b', Player: '#58c6ff',
    Immobile: '#b18cff', Object: '#ffb454', item: '#ffd700',
};

/**
 * 实体种类编码表：帧里只传下标，不传 "Passive" 这种字符串。
 * 前后端必须一致（前端 index.html 里有一份同样的 ENT_KIND）。
 */
const ENT_KIND = ['Passive', 'Hostile', 'Player', 'Immobile', 'Object', 'item'];
function entKindCode(e) {
    const k = entityKindClass(e);
    const i = ENT_KIND.indexOf(k);
    return i < 0 ? 4 : i;
}

function entityKindClass(e) {
    if (e.type === 'player') return 'Player';
    // 不要用 e.objectType：新版 prismarine-entity 每次读都会打一条弃用警告，
    // 实体多的时候一秒能刷几十行日志，白白吃 CPU
    if (e.name === 'item' || e.type === 'object') return 'item';
    if (e.kind === 'Hostile mobs') return 'Hostile';
    if (e.kind === 'Passive mobs') return 'Passive';
    if (e.kind === 'Immobile') return 'Immobile';
    return 'Object';
}

/**
 * 实时地图帧流（默认 10FPS）。
 *
 * 这里做了三层节流，是整套省流量改造里最值钱的一块：
 *  1. **没人看就不算**：只有「订阅了 且 界面正停在地图页」的客户端才算数。
 *     订阅了但切到控制台/最小化窗口 → 完全不遍历实体，CPU 也省下来。
 *  2. **没变化就不发**：位置、朝向、血量、所有实体坐标都没动 → 直接跳过，
 *     静止挂机的假人从「每秒 20 个包」变成「每 2 秒 1 个保活包」。
 *  3. **帧率可配**：默认 10FPS（环境变量 MAP_FPS 可改），比原来的 20FPS 少一半。
 *
 * 注意：这只是「后端 → 界面」这条链路的节流。假人和 MC 服务器之间的
 * 区块接收完全不受影响，假人该看的地形照样在看，不影响寻路/挖矿/实体感知。
 */
function startLiveFrames(inst) {
    if (inst._frameTimer) clearInterval(inst._frameTimer);
    inst._frameTimer = setInterval(() => {
        if (!inst.bot || inst.status !== 'online' || !inst.bot.entity) return;

        // 第 1 层：数一下真正「在看」的客户端
        let viewers = 0;
        for (const sk of inst._liveClients) if (sk._mapVisible !== false) viewers++;
        if (viewers === 0) { inst._frameSig = ''; return; }   // 没人看：连实体表都不遍历

        const me = inst.bot.entity.position;
        // 紧凑数组格式：[id, 种类编码, x*10, y*10, z*10, 名字]
        // 原来一个对象要 ~100 字节（键名占了一半），数组化后 ~40 字节。
        // 地图页是整套界面里流量最大的地方，这一刀砍下去最实在。
        const ents = [];
        const t = Date.now();
        // 每 4 秒发一次全量（让客户端能清掉已经消失的实体），中间只发「挪过窝的」
        const wantFull = !inst._lastFullAt || (t - inst._lastFullAt > FRAME_FULL_EVERY_MS);
        const prevPos = inst._entPosCache || (inst._entPosCache = new Map());
        if (wantFull) prevPos.clear();
        let sig = `${me.x.toFixed(2)},${me.y.toFixed(2)},${me.z.toFixed(2)}|${(inst.bot.entity.yaw || 0).toFixed(2)}|${inst.bot.health}`;
        for (const e of Object.values(inst.bot.entities)) {
            if (!e || !e.position || e === inst.bot.entity || e.isValid === false) continue;
            const dx = e.position.x - me.x, dz = e.position.z - me.z;
            const dist2 = dx * dx + dz * dz;
            if (dist2 > ENTITY_FRAME_RADIUS * ENTITY_FRAME_RADIUS) continue;
            // 0.1 格精度对地图足够（1 格 = 1 像素级），整数比浮点短得多
            const x = Math.round(e.position.x * 10), y = Math.round(e.position.y * 10), z = Math.round(e.position.z * 10);
            const old = prevPos.get(e.id);
            if (!wantFull && old && old[0] === x && old[1] === y && old[2] === z) continue;   // 没挪窝就不重发
            prevPos.set(e.id, [x, y, z]);
            sig += `;${e.id},${x},${y},${z}`;
            ents.push([e.id, entKindCode(e), x, y, z, e.username || e.name || '?']);
        }
        if (wantFull) inst._lastFullAt = t;
        if (!ents.length && sig === inst._frameSig && t - inst._lastFrameAt < FRAME_HEARTBEAT_MS) return;
        inst._frameSig = sig;
        inst._lastFrameAt = t;

        const pos = {
            x: +me.x.toFixed(2), y: +me.y.toFixed(2), z: +me.z.toFixed(2),
            yaw: inst.bot.entity.yaw || 0, pitch: inst.bot.entity.pitch || 0,
        };
        const hp = typeof inst.bot.health === 'number' ? inst.bot.health : null;
        // ef=1 表示实体是紧凑数组格式；full=1 表示这一帧是完整快照（前端直接替换）
        const frame = { name: inst.name, t, pos, hp, ef: 1, full: wantFull ? 1 : 0, e: ents };
        for (const sk of inst._liveClients) {
            if (sk._mapVisible === false) continue;     // 页面切走了，别给它发
            try { sk.emit('map-frame', frame); } catch (e) { inst._liveClients.delete(sk); }
        }
    }, FRAME_MS);
}

/* ============ 实体雷达（保留：供 bot 概要/行为） ============ */

function pushEntities(inst) {
    const bot = inst.bot;
    if (!bot || inst.status !== 'online' || !bot.entity) return;
    // 没人订阅就完全不算：原来这玩意儿每 2 秒给所有客户端广播 120 个实体，
    // 而界面上根本没人看这份列表（实体早就合并进地图了）。
    if (!inst._entClients.size) return;
    const me = bot.entity.position;
    const list = [];
    for (const e of Object.values(bot.entities)) {
        if (!e || !e.position || e === bot.entity || e.isValid === false) continue;
        const d = e.position.distanceTo(me);
        if (d > 64) continue;
        list.push({
            id: e.id,
            name: e.name || 'unknown',
            display: e.displayName || e.name || '?',
            kind: e.kind || '其他',
            type: e.type || '',
            username: e.username || null,
            dist: Math.round(d),
            x: Math.floor(e.position.x), y: Math.floor(e.position.y), z: Math.floor(e.position.z),
        });
    }
    list.sort((a, b) => a.dist - b.dist);
    const payload = { name: inst.name, entities: list.slice(0, 120), total: list.length };
    for (const sk of inst._entClients) {
        try { sk.emit('entities', payload); } catch (e) { inst._entClients.delete(sk); }
    }
}

/**
 * Minecraft SRV 记录解析。
 *
 * 很多服务器并不在 25565 上，而是用 SRV 记录把域名指到别的地址+端口，例如：
 *     play.bubbo.top  →  _minecraft._tcp.play.bubbo.top  →  la7fv92t.lgwl.top:47357
 * 这类域名往往连 A 记录都没有，客户端必须查 SRV 才能连上。
 * Node 的 net.connect 不会自动做这件事（Java 版客户端会），所以这里补上。
 *
 * 只在「用户没手动指定端口」时才启用，避免覆盖用户明确填写的端口。
 */
/**
 * 取假人名字。历史 API 里有些调用方传字符串、有些传 { name }，
 * 以前只认字符串，传对象会静默失败（按钮点了没反应）。
 * 这里两种都兼容，避免同类问题再出现。
 */
function botNameOf(x) {
    if (x == null) return null;
    if (typeof x === 'string') return x;
    if (typeof x === 'object') return x.name || x.bot || x.botName || null;
    return String(x);
}

function resolveSrv(host) {
    return new Promise((resolve) => {
        let done = false;
        const finish = (v) => { if (!done) { done = true; resolve(v); } };
        const timer = setTimeout(() => finish(null), 3000);   // DNS 卡住时别拖太久
        try {
            dns.resolveSrv(`_minecraft._tcp.${host}`, (err, recs) => {
                clearTimeout(timer);
                if (err || !recs || !recs.length) return finish(null);
                // 优先级小的先选，同优先级按权重随机（与 MC 客户端一致）
                recs.sort((a, b) => a.priority - b.priority || b.weight - a.weight);
                finish({ host: recs[0].name, port: recs[0].port });
            });
        } catch (e) { clearTimeout(timer); finish(null); }
    });
}

/* ============ 创建假人 ============ */

/* ---- 假人创建历史（持久化，供「一键重建」） ---- */
function loadHistory() {
    try {
        const j = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
        if (j && Array.isArray(j.items)) return j.items;
    } catch (e) { /* 文件不存在/损坏：当作空历史 */ }
    return [];
}
function saveHistory(items) {
    try {
        fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
        fs.writeFileSync(HISTORY_FILE, JSON.stringify({ version: 1, items }, null, 2), 'utf8');
        return true;
    } catch (e) { console.error('[history] 保存失败:', e.message); return false; }
}

/* ---- 假人配置快照持久化 ----
 * 白名单 pick：只存行为开关，绝不包含 authPassword / autoLogin.password。
 * 1s 防抖批量写；进程退出时同步落盘（exit 事件里只能同步 IO）。
 * electron-main.js 是同进程 require('./server.js')，一套钩子覆盖
 * node / SEA / Electron 三种运行模式。kill -9 / 断电最多丢 1s 内的改动。
 */
function snapshotConfig(cfg) {
    return {
        joinCmdOnSpawn: cfg && cfg.joinCmdOnSpawn !== false,
        joinCmdOnRespawn: cfg && cfg.joinCmdOnRespawn !== false,
    };
}

let _botConfigsCache = null;
function loadBotConfigs() {
    if (_botConfigsCache) return _botConfigsCache;
    try {
        const j = JSON.parse(fs.readFileSync(BOT_CONFIGS_FILE, 'utf8'));
        if (j && j.configs && typeof j.configs === 'object') {
            _botConfigsCache = j.configs;
            return _botConfigsCache;
        }
    } catch (e) { /* 文件不存在/损坏：当作空 */ }
    _botConfigsCache = {};
    return _botConfigsCache;
}

function persistConfigsNow() {
    if (!_botConfigsCache) return false;
    try {
        fs.mkdirSync(path.dirname(BOT_CONFIGS_FILE), { recursive: true });
        fs.writeFileSync(BOT_CONFIGS_FILE, JSON.stringify({ version: 1, configs: _botConfigsCache }, null, 2), 'utf8');
        return true;
    } catch (e) { console.error('[bot-configs] 保存失败:', e.message); return false; }
}

let _persistTimer = null;
function schedulePersistConfigs() {
    if (_persistTimer) return;
    _persistTimer = setTimeout(() => {
        _persistTimer = null;
        persistConfigsNow();
    }, 1000);
    // 不因为等这个定时器而卡住进程退出（退出时有 exit 钩子同步兜底）
    if (_persistTimer.unref) _persistTimer.unref();
}

// 退出前同步落盘。注意 SIGINT/SIGTERM 里先落盘再 exit，
// 让假人连接清理（bot.end 等）仍能由既有逻辑/默认行为完成。
process.on('exit', () => { try { persistConfigsNow(); } catch (e) { /* noop */ } });
for (const _sig of ['SIGINT', 'SIGTERM']) {
    process.on(_sig, () => {
        try { persistConfigsNow(); } catch (e) { /* noop */ }
        process.exit(0);
    });
}

/**
 * 记录/更新一条创建历史。同一「游戏名 + 地址 + 端口 + 登录方式」算同一条，只刷新使用时间。
 *
 * 安全取舍：
 *  - 皮肤站/微软账户密码**不入库**（那种密码泄露影响的是你的账号）
 *  - 进服命令会保存（里面通常是 /login xxx 这种服务器登录密码）——
 *    不存它就谈不上「一键重建」了，界面上会明确提示这一点，且只写在本机用户目录。
 */
function upsertHistory(cfg, name) {
    const items = loadHistory();
    const id = `${name}|${cfg.host}|${cfg.port}|${cfg.authMode}`;
    const ts = new Date().toISOString();
    const rec = {
        id,
        name,
        host: cfg.host,
        port: cfg.port,
        version: cfg.version || 'auto',
        authMode: cfg.authMode || 'offline',
        extApiRoot: cfg.extApiRoot || '',
        viewDistance: cfg.viewDistance,
        simDistance: cfg.simDistance,
        joinCommands: cfg.joinCommands || [],
        joinCmdOnSpawn: cfg.joinCmdOnSpawn !== false,
        joinCmdOnRespawn: cfg.joinCmdOnRespawn !== false,
        autoLogin: {
            enabled: !!(cfg.autoLogin && cfg.autoLogin.enabled),
            command: (cfg.autoLogin && cfg.autoLogin.command) || '',
        },
        reconnect: !!cfg.reconnect,
        lastUsedAt: ts,
    };
    const i = items.findIndex(x => x.id === id);
    if (i >= 0) {
        rec.useCount = (items[i].useCount || 0) + 1;
        rec.createdAt = items[i].createdAt || ts;
        items[i] = rec;
    } else {
        rec.useCount = 1;
        rec.createdAt = ts;
        items.unshift(rec);
    }
    items.sort((a, b) => String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')));
    return saveHistory(items.slice(0, HISTORY_LIMIT));
}

function createBotInstance(inst) {
    const cfg = inst.config;
    const name = inst.name;

    const opts = {
        host: cfg.resolvedHost || cfg.host,
        port: cfg.resolvedPort || parseInt(cfg.port) || 25565,
        username: name,
        version: cfg.resolvedVersion,
        viewDistance: MINIMAL_BANDWIDTH ? MINIMAL_VIEW
            : Math.min(Math.max(parseInt(cfg.viewDistance) || (LOW_BANDWIDTH ? LOW_BANDWIDTH_VIEW : DEFAULT_VIEW_DISTANCE), 2), 32),
        defaultChatPatterns: false,
    };

    const authMode = cfg.authMode || 'offline';
    if (authMode === 'microsoft') {
        opts.auth = 'microsoft';
        opts.onMsaCode = (data) => {
            inst.log(`[正版] 请在浏览器打开 ${data.verificationUri || 'https://www.microsoft.com/link'} 输入代码 ${data.userCode}（已弹出提示）`, 'sys');
            io.emit('msa-code', {
                name,
                url: data.verificationUri || 'https://www.microsoft.com/link',
                code: data.userCode,
            });
        };
        const dir = path.join(AUTH_CACHE_DIR, sanitizeDir(name));
        fs.mkdirSync(dir, { recursive: true });
        opts.profilesFolder = dir;
        inst.log('[正版] 使用微软设备码登录，若面板弹出代码请按提示操作', 'sys');
    } else if (authMode === 'ext') {
        const apiRoot = (cfg.extApiRoot || 'https://littleskin.cn/api/yggdrasil').replace(/\/+$/, '');
        opts.auth = 'mojang';
        opts.password = cfg.authPassword || '';
        opts.authServer = `${apiRoot}/authserver`;
        opts.sessionServer = `${apiRoot}/sessionserver`;
        opts.profilesFolder = false;
        inst.log(`[第三方] 使用外置登录 ${apiRoot}`, 'sys');
    } else {
        opts.auth = 'offline';
    }

    inst.log(`正在连接 ${cfg.host}:${opts.port}（版本 ${cfg.resolvedVersion}${cfg.versionHow ? ' · ' + cfg.versionHow : ''}，${authMode === 'offline' ? '离线' : authMode === 'microsoft' ? '正版' : '第三方'}模式）...`);
    inst.setStatus('connecting');

    const { pathfinder, Movements } = require('mineflayer-pathfinder');

    // SRV 解析可能涉及 DNS 往返，先解析再建连接。
    // 用 async IIFE 包住，保持下面的事件绑定代码结构不变。
    (async () => {
    // 用户没填端口 → 尝试 SRV（很多服务器靠 SRV 指向自定义端口，且没有 A 记录）
    if (!cfg.port) {
        const srv = await resolveSrv(cfg.host);
        if (srv) {
            inst.log(`[SRV] ${cfg.host} → ${srv.host}:${srv.port}`, 'sys');
            opts.host = srv.host;
            opts.port = srv.port;
            inst.config.resolvedHost = srv.host;
            inst.config.resolvedPort = srv.port;
        }
    }
    // 两个都填了就用用户填的，不再查 SRV
    const bot = require('mineflayer').createBot(opts);
    inst.bot = bot;
    // 模组服：挂上 FML 握手 + 抓包（profile 未开启时仍抓包，握手不介入）
    try { ModNet.attach(inst, bot); } catch (e) { inst.log('[模组] 网络引擎挂载失败: ' + e.message, 'warn'); }
    // 反序列化容错：minecraft-protocol 对个别版本的某些包（如 1.21.11 的 world_particles）
    // 解析有缺陷，会抛 PartialReadError 直接断开连接。这里吞掉单个畸形包的解析错误，
    // 底层用的是长度分帧，丢掉一个坏包即可继续，避免整个假人因一个粒子包掉线。
    try {
        const _des = bot._client && bot._client.deserializer;
        if (_des && typeof _des._transform === 'function') {
            const _orig = _des._transform.bind(_des);
            _des._transform = function (chunk, enc, cb) {
                try { return _orig(chunk, enc, cb); }
                catch (e) {
                    inst.log('[网络] 跳过一帧无法解析的数据包: ' + (e && e.message ? e.message : e), 'warn');
                    try { ModNet.recordDecodeError(inst, e); } catch (_) {}
                    return cb();
                }
            };
        }
    } catch (e) { /* 容错补丁本身失败不影响主流程 */ }
    inst.joinCmdSent = false;
    inst.joinCmdLoginSent = false;

    bot.loadPlugin(pathfinder);

    /* ---- 生命周期 ---- */
    bot.on('login', () => {
        inst.log('[系统] 已通过验证，正在进入世界...', 'sys');
        // 装载该版本的语言表，让 translate 类消息（进度、死亡、实体名）
        // 能翻译成句子，而不是把 "advancements.story.xxx.title" 这种 key 原样贴出来
        try {
            const lang = bot.registry && bot.registry.language;
            if (lang) mctext.cacheLanguageMap(lang);
            else mctext.loadRegistryLanguage([bot.version]);
        } catch (e) { /* 语言表只是锦上添花，失败不影响连接 */ }
    });

    bot.once('spawn', () => {
        try { bot.pathfinder.setMovements(new Movements(bot)); } catch (e) { /* noop */ }
        inst.autoLoginTries = 0;
        inst.lastAutoLoginAt = 0;
        inst.log(`[系统] 已成功进入服务器，出生点 x=${bot.entity.position.x.toFixed(0)} y=${bot.entity.position.y.toFixed(0)} z=${bot.entity.position.z.toFixed(0)}`, 'ok');
        // server_started 一次性触发
        for (const r of (inst.behaviors || [])) if (r.trigger.type === 'server_started') r._fired = true;
        triggerEventByType(inst, 'server_started', true);
        inst.setStatus('online');
        bindContainerEvents(inst);
        // 插件挂载：把当前在线的假人交给所有已启用插件（例如 Baritone 注册聊天命令）
        try { Plugins.attachBot(inst); } catch (e) { console.error('[plugins] 挂载假人失败:', e.message); }

        // 进服命令：进服后依次发送（延迟 1.5s 等登录插件提示先出现）
        // joinCmdOnSpawn=false 时整段跳过（开关关掉后连 login 兜底标记也不做）
        const joinCmds = (cfg.joinCommands || []).map(c => String(c || '').trim()).filter(c => c);
        if (joinCmds.length && !inst.joinCmdSent && cfg.joinCmdOnSpawn !== false) {
            inst.joinCmdSent = true;
            // 若进服命令里已含登录/注册命令，标记一下：自动登录只再兜底 1 次，避免重复刷 /login
            if (joinCmds.some(c => /^\/(login|l|reg(ister)?)\b/i.test(c))) inst.joinCmdLoginSent = true;
            joinCmds.forEach((cmd, i) => {
                setTimeout(() => {
                    if (inst.bot && inst.status === 'online') {
                        let tk = 0;
                        const hidden = /^(\/login|\/l|\/reg)/i.test(cmd)
                            ? cmd.replace(/\S+/g, m => (tk++ === 0 ? m : '******'))
                            : cmd;
                        inst.log(`[进服命令] ${hidden}`, 'sys');
                        sendChatReliable(inst, cmd, '[进服命令]');
                    }
                }, 1200 + i * 900);
            });
        }

        // 实体雷达推送：改成订阅制 + 降频（3s），没人订阅时 pushEntities 内部直接返回
        inst.timers.push(setInterval(() => pushEntities(inst), MINIMAL_BANDWIDTH ? MINIMAL_ENTITY_PUSH_MS : ENTITY_PUSH_MS));
        // 行为引擎 + Scratch 行为：原来 500ms / 600ms 两个定时器各跑各的，
        // 合并成一个 —— 每次定时器唤醒都要把 CPU 从空闲里拽出来，这是实打实的耗电。
        // 两个函数内部都会在没有启用规则时立刻返回，合并不会增加计算量。
        inst.timers.push(setInterval(() => { behaviorTick(inst); tickBehaviors(inst); }, BEHAVIOR_TICK_MS));
        // 实时地图帧流（按需：见 startLiveFrames 的三层节流）。
        // 极限省流量模式下直接不启动：前端地图冻结，但省掉全部帧流量 + CPU（链路B 几乎归零）。
        if (!MINIMAL_BANDWIDTH) startLiveFrames(inst);
        // 模拟距离裁剪：MINIMAL 下把 simDistance 压到 0，服务器不再为这个假人推送远处实体更新
        const sim = MINIMAL_BANDWIDTH ? 0 : (parseInt(cfg.simDistance) || 8);
        if (MINIMAL_BANDWIDTH) { try { inst.bot.setSettings({ viewDistance: MINIMAL_VIEW, simDistance: 0 }); } catch (e) {} }
        inst.timers.push(setInterval(() => trimEntities(inst), 10000));
        if (sim > 0) trimEntities(inst);
        // 背包兜底推送：同样改订阅制（原来每 3s 广播给所有人），
        // 平时靠 updateSlot 事件驱动，这个只是防漏的兜底。
        inst.timers.push(setInterval(() => {
            if (inst.status !== 'online' || !inst._invClients.size) return;
            const payload = { name: inst.name, ...snapshotInventory(inst) };
            for (const sk of inst._invClients) {
                try { sk.emit('inventory-data', payload); } catch (e) { inst._invClients.delete(sk); }
            }
        }, MINIMAL_BANDWIDTH ? MINIMAL_INV_PUSH_MS : INV_PUSH_MS));
        broadcastBotList();
    });

    // 每次重生也重新绑定容器事件（切世界后 inventory 引用可能变化）
    bot.on('respawn', () => {
        inst.log('[系统] 已重生/切换世界', 'sys');
        bindContainerEvents(inst);
        const joinCmds = (cfg.joinCommands || []).map(c => String(c || '').trim()).filter(c => c);
        if (joinCmds.length && cfg.joinCmdOnRespawn !== false) {
            joinCmds.forEach((cmd, i) => {
                setTimeout(() => {
                    if (inst.bot && inst.status === 'online') {
                        const hidden = /^(\/login|\/l|\/reg)/i.test(cmd)
                            ? cmd.replace(/\S+/g, (m, k) => (k === 0 ? m : '******'))
                            : cmd;
                        inst.log(`[进服命令·重生] ${hidden}`, 'sys');
                        sendChatReliable(inst, cmd, '[进服命令]');
                    }
                }, 1200 + i * 900);
            });
        }
    });

    // 健康值变化立即尝试 health_* 触发（不等周期 tick）
    bot.on('health', () => {
        if (inst.status === 'online') {
            triggerEventByType(inst, 'health_changed', true);
            triggerEventByType(inst, 'health_dropped', null);
            tickBehaviors(inst);
        }
    });

    bot.on('playerJoined', (player) => triggerEventByType(inst, 'player_join', player?.username || ''));
    bot.on('playerLeft', (player) => triggerEventByType(inst, 'player_left', player?.username || ''));
    bot.on('experience', () => triggerEventByType(inst, 'experience_gained', 1));

    /* ---- 消息处理（三通道去重 + 组件文本解析） ----
     * 1. bot.on('message')：系统 + 聊天 + 动作栏（老协议）
     * 2. bot.on('player_chat')：1.19+ 签名聊天
     * 3. 协议层 playerChat / systemChat 兜底
     * 去重：同一 (玩家, 文本) 1.2s 内只记录一次
     *
     * 所有文本都走 mctext 解析：服务端发的是 JSON 组件树，直接 String()/JSON.stringify
     * 会在聊天框里刷出一大坨 {"extra":[{"extra":[... —— 必须提取出可读文字。
     */
    const plain = (msg, keepNewlines) => mctext.messageToString(msg, { keepNewlines: !!keepNewlines });

    const handleChatText = (inst2, text, username) => {
        if (!text) return;
        // 去重 key 必须带上玩家名：否则 A 和 B 在 1.2s 内说了同样的话（"gg"/"1"/"?"）
        // 第二条会被当成跨通道重复而吞掉，反而变成"别人的消息看不见"。
        // key 统一拼成 "<名字> 内容"，与 message 通道的原生格式对齐，跨通道仍能去重。
        const key = `<${username || '?'}>` + ' ' + text;
        if (!inst2.msgDedup(key)) return;
        inst2.log(`[聊天] <${username}> ${text}`, 'chat');
        triggerChatMatch(inst2, text);
    };

    bot.on('message', (jsonMsg, position) => {
        const text = plain(jsonMsg);
        if (!text) return;
        if (position === 'chat') {
            if (!inst.msgDedup(text)) return;
            inst.log(`[聊天] ${text}`, 'chat');
            const m = text.match(/^<([^>\s]+)>\s*(.*)$/);
            if (m) triggerChatMatch(inst, m[2]);
            else triggerChatMatch(inst, text);
        } else if (position === 'game_info') {
            inst.log(`[动作栏] ${text}`, 'info');
        } else {
            // system：含玩家聊天插件的广播（如 [世界] xx: yy）也走这里
            const chatLike = text.match(/^<([^>\s]+)>\s*(.*)$/) || text.match(/^\[?[^\]]*\]?\s*([^:\s][^:]{0,20}):\s*(.+)$/);
            if (chatLike) {
                if (!inst.msgDedup(text)) return;
                inst.log(`[聊天] ${text}`, 'chat');
                triggerChatMatch(inst, chatLike[2] || text);
            } else {
                if (!inst.msgDedup(text)) return;
                inst.log(text, 'sys');
            }
        }
        maybeAutoLogin(inst, text);
    });

    bot.on('player_chat', (message, username) => {
        // 1.19+ 签名聊天通道（部分服务器玩家消息只走这里）
        const txt = plain(message);
        handleChatText(inst, txt, username || '?');
        maybeAutoLogin(inst, txt);
    });

    // 协议层兜底：直接监听协议层，保证其他玩家消息不丢
    try {
        bot._client.on('playerChat', (data) => {
            try {
                // senderName 在 1.19.3+ 通常是字符串；部分版本给的是组件对象
                let sender = data.senderName || data.sender || data.sender_team || '?';
                if (sender && typeof sender === 'object') sender = plain(sender) || '?';
                let msg = '';
                if (data.plainMessage) msg = String(data.plainMessage);
                else msg = plain(data.unsignedContent || data.formattedMessage || '');
                msg = msg.trim();
                if (msg) handleChatText(inst, msg, sender);
                if (msg) maybeAutoLogin(inst, msg);
            } catch (e) { /* noop */ }
        });
        bot._client.on('systemChat', (data) => {
            try {
                const fm = data.formattedMessage !== undefined ? data.formattedMessage
                         : (data.content !== undefined ? data.content : data.message);
                const msg = plain(fm, true);
                if (!msg) return;
                if (!inst.msgDedup(msg)) return;
                const chatLike = msg.match(/^<([^>\s]+)>\s*(.*)$/) || msg.match(/^\[?[^\]]*\]?\s*([^:\s][^:]{0,20}):\s*(.+)$/);
                inst.log(chatLike ? `[聊天] ${msg}` : msg, chatLike ? 'chat' : 'sys');
                if (chatLike) triggerChatMatch(inst, chatLike[2] || msg);
                maybeAutoLogin(inst, msg);
            } catch (e) { /* noop */ }
        });
        // 1.12.2 及更早：语言表由服务端下发，缓存起来供 translate 组件使用
        bot._client.on('login', (packet) => {
            try { if (packet && packet.dimension !== undefined) { /* 占位，无操作 */ } } catch (e) {}
        });
    } catch (e) { /* 低版本客户端无此事件，忽略 */ }

    bot.on('whisper', (username, message) => {
        inst.log(`[私聊] ${username}: ${plain(message)}`, 'chat');
    });

    /* ---- Title / ActionBar 监听 ---- */
    bot.on('title', (text, kind) => {
        // Title 也是组件：直接 String() 会得到 [object Object]
        const t = plain(text) || (typeof text === 'string' ? text : '');
        if (!t) return;
        const oneLine = t.replace(/\s*\n\s*/g, ' ').trim();
        if (!oneLine) return;
        inst.log(`[${kind === 'subtitle' ? '副标题' : '标题'}] ${oneLine}`, 'title');
        emitOverlay('title-event', { name: inst.name, kind: kind || 'title', text: oneLine });
    });
    try {
        bot._client.on('action_bar', (packet) => {
            const t = plain(packet && (packet.text !== undefined ? packet.text : packet));
            if (!t) return;
            const oneLine = t.replace(/\s*\n\s*/g, ' ').trim();
            if (!oneLine) return;
            inst.log(`[动作栏] ${oneLine}`, 'info');
            // 动作栏是高频源：很多服务器每秒刷好几次 HUD，省电模式下一律不推
            emitOverlay('title-event', { name: inst.name, kind: 'actionbar', text: oneLine });
        });
    } catch (e) { /* 低版本可能无此包，忽略 */ }

    /* ---- 断开/错误 ---- */
    bot.on('kicked', (reason) => {
        // 踢出原因同样是 chat component（常带 extra 换行），要解析成可读文本
        const text = plain(reason) || (typeof reason === 'string' ? reason : '未知原因');
        inst.log(`[系统] 被踢出: ${text}`, 'error');
        inst.setStatus('error', '被踢出');
        scheduleReconnect(inst, '被踢出');
    });

    bot.on('error', (err) => {
        inst.log(`[错误] ${err.message}`, 'error');
    });

    bot.on('end', (reason) => {
        inst.stopTimers();
        try { ModNet.detach(inst); } catch (_) {}
        inst.log(`[系统] 连接已断开${reason ? '：' + reason : ''}`, 'sys');
        if (inst.status !== 'error') inst.setStatus('offline');
        scheduleReconnect(inst, '断开');
    });
    })().catch((e) => {
        inst.log(`[错误] 连接初始化失败: ${e.message}`, 'error');
        inst.setStatus('error', '连接失败');
        scheduleReconnect(inst, '初始化失败');
    });
}

// 模拟距离：本地裁剪远处实体（省内存，不影响视距）
function trimEntities(inst) {
    const bot = inst.bot;
    if (!bot || !bot.entity || inst.status !== 'online') return;
    const sim = parseInt(inst.config.simDistance) || 8;
    const range = sim * 16;
    const me = bot.entity.position;
    let removed = 0;
    for (const [id, e] of Object.entries(bot.entities)) {
        if (!e || !e.position || e === bot.entity) continue;
        if (e.type === 'player') continue; // 玩家保留（社交信息）
        if (e.position.distanceTo(me) > range) {
            delete bot.entities[id];
            removed++;
        }
    }
    if (removed > 0) inst.log(`[设置] 模拟距离 ${sim} 区块，已清理 ${removed} 个远处实体`, 'sys');
}

function scheduleReconnect(inst, why) {
    if (!inst.config.reconnect || bots.get(inst.name) !== inst) return;
    if (inst._reconnectTimer) return;
    inst._reconnectTimer = setTimeout(() => {
        inst._reconnectTimer = null;
        if (bots.get(inst.name) !== inst) return;
        inst.log(`[重连] 正在自动重连（${why}）...`, 'sys');
        inst.destroy('reconnect');
        inst.autoLoginTries = 0;
        inst.joinCmdSent = false;
        inst.joinCmdLoginSent = false;
        createBotInstance(inst);
    }, 5000);
}

/* ============ 背包/容器点击操作（MC 原版交互语义） ============
 * 槽位约定（mineflayer）：
 *   玩家背包窗口：0..8 快捷栏，9..35 主背包，36..39 盔甲(头胸腿靴)，40 副手
 *   容器窗口（箱子）：0..N-1 容器格，N..N+26 容器内的玩家背包部分
 * 前端只传窗口类型 + 槽位号，后端换算真实窗口槽位。
 */

/* 玩家背包槽号 → 已打开容器窗口内的槽号
 * 容器窗口布局：[容器自身 N 格][主背包 27 格][快捷栏 9 格]
 *   inv 9..35  → inventoryStart + (slot - 9)
 *   inv 36..44 → inventoryStart + 27 + (slot - 36) = inventoryStart + (slot - 9)
 *   所以 9..44 统一一条公式就够（热键栏紧跟主背包之后）。
 */
function invToWindowSlot(win, slot) {
    const total = (win.slots && win.slots.length) || 0;
    let start = (typeof win.inventoryStart === 'number' && win.inventoryStart > 0) ? win.inventoryStart : null;
    if (start == null || start >= total) start = total > 36 ? total - 36 : 0;
    return start + (slot - 9);
}

/* 鼠标上手拿着的物品：prismarine-windows 的正确字段名是 selectedItem（没有 cursor 这个字段） */
function readCursor(win) {
    const c = win && win.selectedItem;
    return (c && c.type != null) ? c : null;
}

/* 光标的唯一权威来源：当前激活窗口的 selectedItem。
 * 以前快照读 inst.cursorItem 缓存，而缓存只在点击回调里更新；
 * 服务端把物品收回（或换窗口）后缓存不刷新，前端就一直画着那个「幽灵物品」，
 * 还浮在所有页面最上层。改成每次都从真实窗口读，缓存只用于 diff。 */
function liveCursor(inst) {
    try {
        const bot = inst && inst.bot;
        if (!bot) return null;
        return readCursor(bot.currentWindow || bot.inventory);
    } catch (e) { return null; }
}
function cursorSnap(inst) {
    const c = liveCursor(inst);
    return (c && c.type != null) ? snapshotItem(c) : null;
}

/* 点完之后主动把最新状态推给界面。
 * 很多服务器菜单（比如 /cd）在左键之后会把整个窗口换成「下一页」，
 * 除了这里的主动刷新，windowOpen 事件也会把新窗口推过去，双保险。 */
function pushInvAndContainer(inst) {
    if (inst.status !== 'online') return;
    try {
        io.emit('inventory-data', { name: inst.name, ...snapshotInventory(inst) });
        if (inst.openContainer) {
            io.emit('container-update', { name: inst.name, container: snapshotContainer(inst.openContainer) });
        }
    } catch (e) { /* 刷新失败不影响本次点击结果 */ }
}

/* 真正执行一次窗口点击：左键 button=0，右键 button=1；mode=0 普通点击，mode=1 快速转移(Shift)
 *
 * ⚠️ 关键：mineflayer 4 的点击 API 在 **bot** 上，窗口对象本身没有 click()。
 *    老写法 window.click(...) 是 mineflayer 3.x 的接口，在这里会直接抛
 *    “win.click is not a function” —— 这就是背包/箱子一点就报错的真正原因。
 *    bot.clickWindow 内部自动取 (bot.currentWindow || bot.inventory)，
 *    所以容器打开时传「容器窗口内的槽号」，就是一次货真价实的游戏内左键点击。
 */
async function doWindowClick(inst, win, realSlot, button, mode) {
    const bot = inst.bot;
    const windowSize = (win.slots && win.slots.length) || 0;
    if (realSlot < 0 || (windowSize && realSlot >= windowSize)) throw new Error('槽位超出窗口范围');
    await bot.clickWindow(realSlot, button || 0, mode || 0);
    // 服务端确认包是异步的：立刻读 selectedItem 往往还是旧值。
    // 先等 90ms 取一次，再 320ms 后补一次并把兜底结果推给前端。
    await new Promise(r => setTimeout(r, 90));
    inst.cursorItem = liveCursor(inst);
    pushInvAndContainer(inst);
    const first = cursorSnap(inst);
    setTimeout(() => {
        try {
            const now = liveCursor(inst);
            const a = now ? (now.type + 'x' + now.count) : '';
            const b = inst.cursorItem ? (inst.cursorItem.type + 'x' + inst.cursorItem.count) : '';
            inst.cursorItem = now;
            if (a !== b) pushInvAndContainer(inst);
        } catch (e) { /* noop */ }
    }, 320);
    return { ok: true, cursor: first };
}

async function handleClickWindow(inst, data) {
    const bot = inst.bot;
    if (!bot) throw new Error('假人不在线');
    const { target, slot, button, mode } = data;

    // bot.currentWindow = 当前真实打开着的容器窗口（没有打开容器时是 null）
    const openWin = (bot.currentWindow && bot.currentWindow !== bot.inventory) ? bot.currentWindow : null;

    if (openWin) {
        // 关键修复：容器打开时，「自己的背包那一栏」也属于这个窗口。
        // 旧代码对 target='inventory' 一律点 bot.inventory（window id = 0），
        // 服务器看到的是「对着没激活的窗口发点击」→ 直接拒绝/状态错乱，这就是那个点击报错。
        if (target === 'container') {
            return doWindowClick(inst, openWin, slot, button, mode);
        }
        // 主背包 9..35 与快捷栏 36..44 都在容器窗口里有对应位置
        if (slot >= 9 && slot <= 44) {
            return doWindowClick(inst, openWin, invToWindowSlot(openWin, slot), button, mode);
        }
        // 盔甲(5..8) / 副手(45) 在容器窗口里不存在 —— 和游戏里一样，开箱子时改不了装备
        return { ok: false, error: '箱子打开时不能操作盔甲 / 副手（和游戏里一致）' };
    }

    // 没有打开容器：点自己背包窗口，左键就是 MC 语义的「拿起 / 放下 / 交换」
    try {
        return await doWindowClick(inst, bot.inventory, slot, button, mode);
    } catch (e) {
        throw new Error('点击失败: ' + e.message);
    }
}

// 关闭容器（丢掉鼠标物品：服务器自动处理，这里同步状态）
async function handleCloseContainer(inst) {
    const bot = inst.bot;
    if (!bot) return { ok: true };
    try {
        if (bot.currentWindow) await bot.closeWindow(bot.currentWindow);
        else if (inst.openContainer) await bot.closeWindow(inst.openContainer);
    } catch (e) { /* noop */ }
    inst.openContainer = null;
    inst.cursorItem = null;
    return { ok: true };
}

// 丢弃：对玩家背包槽位按 Q
async function handleDropSlot(inst, slot, all) {
    const bot = inst.bot;
    if (!bot) throw new Error('假人不在线');
    try {
        const it = bot.inventory.slots[slot];
        if (!it) return { ok: true };
        if (all) await bot.tossStack(it);
        else await bot.tossItem(it.type, null, it.count > 1 ? 1 : 1);
        return { ok: true };
    } catch (e) {
        // 兜底：tossItemType
        try {
            const it = bot.inventory.slots[slot];
            if (it) await bot.tossStack(it);
            return { ok: true };
        } catch (e2) {
            throw new Error('丢弃失败: ' + e2.message);
        }
    }
}

// 快捷栏选中主手
async function handleSelectHotbar(inst, slot) {
    const bot = inst.bot;
    if (!bot) throw new Error('假人不在线');
    if (slot < 0 || slot > 8) throw new Error('快捷栏槽位 0-8');
    try { bot.setQuickBarSlot(slot); return { ok: true }; } catch (e) { throw new Error('选中失败: ' + e.message); }
}

/* ============ 工具栏动作：破坏 / 放置 / 寻路 / 打开箱子 ============ */

async function handleToolAction(inst, data) {
    const bot = inst.bot;
    if (!bot || inst.status !== 'online') throw new Error('假人不在线');
    const { action, x, y, z, face, itemSlot } = data;
    const pos = new Vec3(+x, +y, +z);
    switch (action) {
        case 'dig': {
            const block = bot.blockAt(pos);
            if (!block || block.name === 'air' || block.boundingBox === 'empty') throw new Error('该位置没有可破坏的方块');
            inst.log(`[工具] 开始破坏 ${block.name} @(${x},${y},${z})`, 'sys');
            await bot.dig(block);
            return { ok: true, message: `已破坏 ${block.displayName || block.name}` };
        }
        case 'place': {
            // 选中的物品（快捷栏槽位）
            if (typeof itemSlot === 'number' && itemSlot >= 0 && itemSlot <= 8) {
                bot.setQuickBarSlot(itemSlot);
            }
            const item = bot.heldItem;
            if (!item) throw new Error('手上没有方块可放置');
            // face: 法线方向 0=下 1=上 2=北 3=南 4=西 5=东（MC 惯例）；计算参考位置
            const refPos = pos; // 前端传的是目标放置位置（相邻格），直接放
            const refBlock = bot.blockAt(refPos);
            // 面向目标
            await bot.lookAt(pos.offset(0.5, 0.5, 0.5));
            await bot.placeBlock(refBlock, new Vec3(0, 1, 0)).catch(async () => {
                // placeBlock 需要参考方块与面；这里 refBlock 是目标位置的方块（应为空气）
                // 正确做法：找目标位置下方/相邻的实心块作为参考
                const neighbors = [
                    [0, -1, 0, 1], [0, 1, 0, 0], [0, 0, -1, 3], [0, 0, 1, 2], [-1, 0, 0, 5], [1, 0, 0, 4],
                ];
                for (const [dx, dy, dz, fv] of neighbors) {
                    const nb = bot.blockAt(pos.offset(dx, dy, dz));
                    if (!nb || nb.name === 'air' || nb.boundingBox === 'empty') continue;
                    const faceVec = new Vec3(-dx, -dy, -dz);
                    try {
                        await bot.lookAt(pos.offset(0.5, 0.5, 0.5));
                        await bot.placeBlock(nb, faceVec);
                        return;
                    } catch (e) { /* 试下一个 */ }
                }
                throw new Error('放置失败：周围没有可依附的方块');
            });
            inst.log(`[工具] 已放置 ${item.displayName || item.name} @(${x},${y},${z})`, 'sys');
            return { ok: true, message: '已放置' };
        }
        case 'goto': {
            const { goals } = require('mineflayer-pathfinder');
            const goal = new goals.GoalNear(+x, +y, +z, 1);
            bot.pathfinder.setGoal(goal);
            inst.log(`[工具] 寻路至 (${x},${y},${z})`, 'sys');
            return { ok: true, message: '开始寻路' };
        }
        case 'open_chest': {
            const block = bot.blockAt(pos);
            if (!block) throw new Error('该位置没有方块');
            if (!/chest|barrel|shulker|furnace|hopper|dispenser|dropper/.test(block.name)) {
                throw new Error(`${block.displayName || block.name} 不是可打开的容器`);
            }
            await bot.lookAt(pos.offset(0.5, 0.5, 0.5));
            const c = await bot.openContainer(block);
            return { ok: true, message: `已打开 ${block.displayName || block.name}` };
        }
        default:
            throw new Error('未知操作: ' + action);
    }
}

/* ============ Socket.IO ============ */

const app = express();
const PUBLIC_DIR = path.join(__dirname, 'public');
// 磁盘 public/ 存在 → 开发模式，优先返回磁盘最新文件（改 HTML 立刻生效，无需重新生成 VFS）；
// SEA 单文件打包后 public/ 不存在 → 自动回落到内存 VFS。
const HAS_DISK_PUBLIC = fs.existsSync(path.join(PUBLIC_DIR, 'index.html'));
const STATIC_MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
    '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
    '.json': 'application/json', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};
const staticFromDisk = express.static(PUBLIC_DIR);

/** ① 资源索引贴图（资源包 > 内置 public/textures），命中返回 true */
function tryTexIndex(p, res) {
    if (!p.startsWith('/textures/')) return false;
    const m = p.match(/^\/textures\/(block|item|custom)\/([A-Za-z0-9_.\-/]+)\.png$/);
    if (!m || !TEX_INDEX) return false;
    const file = TEX_INDEX[m[1]][m[2]];
    if (!file) return false;
    // 来自内置资源包 zip（不落盘，按需解压 + LRU 缓存）
    if (file && typeof file === 'object' && file.zip) return sendZipPng(res, file.zip, file.entry);
    // 'vfs:' 前缀表示贴图来自内存 VFS（单文件模式）
    if (typeof file === 'string' && file.startsWith('vfs:')) {
        const b64 = PUBLIC_VFS && PUBLIC_VFS[file.slice(4)];
        if (b64 === undefined) return false;
        res.set('Content-Type', 'image/png');
        res.set('Cache-Control', 'public, max-age=3600');
        res.end(Buffer.from(b64, 'base64'));
        return true;
    }
    if (!fs.existsSync(file)) return false;
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=3600');
    fs.createReadStream(file).pipe(res);
    return true;
}

/** ①-补 缺贴图兜底图标 /textures/_fallback/<slug>.png，命中返回 true
 *   任何物品若在内置/资源包贴图里都找不到，已由 itemTexInfo 指向这里；
 *   这里按需实时生成并缓存到用户目录，保证菜单/背包永远显示图标而非文本。 */
function tryFallbackTex(p, res) {
    const m = p.match(/^\/textures\/_fallback\/([A-Za-z0-9_.\-]+)\.png$/);
    if (!m) return false;
    const slug = m[1];
    const file = path.join(fallbackIcon.FALLBACK_DIR, slug + '.png');
    try { if (!fs.existsSync(file)) fallbackIcon.ensureFile(slug); } catch (e) {}
    if (!fs.existsSync(file)) return false;
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=86400');
    fs.createReadStream(file).pipe(res);
    return true;
}

/** ② 命名空间贴图直通 /tex/<ns>/textures/<path>.png，命中返回 true */
function tryNsTex(p, res) {
    if (!p.startsWith('/tex/')) return false;
    const rest = p.slice(5); // <ns>/textures/...
    const slash = rest.indexOf('/');
    if (slash <= 0) return false;
    const ns = rest.slice(0, slash);
    const rel = rest.slice(slash + 1);
    for (const r of NS_TEX_ROUTES) {
        if (r.ns !== ns) continue;
        if (r.zip) {
            const entry = r.map && r.map.get(rel);
            if (entry && sendZipPng(res, r.zip, entry)) return true;
            continue;
        }
        const file = path.join(r.dir, rel);
        if (file.startsWith(r.dir) && fs.existsSync(file)) {
            res.set('Content-Type', 'image/png');
            res.set('Cache-Control', 'public, max-age=3600');
            fs.createReadStream(file).pipe(res);
            return true;
        }
    }
    return false;
}

/** ③ 内存 VFS（SEA 打包用），命中返回 true */
function tryVfs(p, res) {
    if (!PUBLIC_VFS) return false;
    let key = p.replace(/^\/+/, '');
    if (key === '') key = 'index.html';
    const b64 = PUBLIC_VFS[key];
    if (b64 === undefined) return false;
    res.set('Content-Type', STATIC_MIME[path.extname(key).toLowerCase()] || 'application/octet-stream');
    res.set('Cache-Control', 'public, max-age=3600');
    res.end(Buffer.from(b64, 'base64'));
    return true;
}

app.use((req, res, next) => {
    const p = req.path;
    if (tryFallbackTex(p, res)) return;
    if (tryTexIndex(p, res)) return;
    if (tryNsTex(p, res)) return;
    const fallbackVfs = () => { if (!tryVfs(p, res)) next(); };
    if (HAS_DISK_PUBLIC) staticFromDisk(req, res, fallbackVfs);
    else fallbackVfs();
});

app.get('/api/targets', (req, res) => {
    const out = {};
    for (const [k, v] of Object.entries(TARGETS)) out[k] = { label: v.label, group: v.group };
    res.json(out);
});

// 链路B流量查询：累计出站字节 + 近 10s 平均速率（KB/s）。省流量模式验证用。
app.get('/api/traffic', (req, res) => {
    const now = Date.now();
    const win = 10000;
    let sum = 0;
    for (const [t, n] of TRAFFIC.samples) { if (now - t <= win) sum += n; }
    res.json({
        mode: MINIMAL_BANDWIDTH ? 'minimal' : (LOW_BANDWIDTH ? 'low' : 'normal'),
        txBytesTotal: TRAFFIC.txBytes,
        txKBps10s: +(sum / win / 1024).toFixed(3),
        note: '仅统计后端→前端（HTTP+WS）；链路A为MC协议层，viewDistance=1+simDistance=0+静止时稳态极小',
    });
});

// 物品图标解析查询：给定物品名，返回会显示的真实贴图 URL；找不到则回退兜底图标（绝不显示文本）。
// 供 verify_cd_icons.js 在真服务器上确认 /cd 菜单每件物品是否都有图标。
app.get('/api/item-tex', (req, res) => {
    const name = String(req.query.name || '');
    const it = { name, slot: -1, displayName: name, count: 1 };
    const info = itemTexInfo(it) || {};
    res.json({
        name,
        tex: info.tex || null,
        custom: !!info.custom,
        fallback: !!info.fallback,
        isText: !info.tex,    // 恒为 false（兜底保证永不文本）
    });
});

/* ============ 插件 REST ============ */
app.get('/api/plugins', (req, res) => res.json({ plugins: Plugins.listForUI(), userDir: Plugins.userDir }));
app.post('/api/plugins/:id/enable', (req, res) => res.json(Plugins.enable(req.params.id)));
app.post('/api/plugins/:id/disable', (req, res) => res.json(Plugins.disable(req.params.id)));
app.post('/api/plugins/:id/reload', (req, res) => res.json(Plugins.reload(req.params.id)));
app.get('/api/triggers', (req, res) => res.json(TRIGGERS));
app.get('/api/actions', (req, res) => res.json(ACTIONS));
app.get('/api/resourcepacks', (req, res) => {
    res.json({
        packs: listResourcePackDirs().map(d => path.basename(d)),
        builtin: BUILTIN_PACKS.map(p => ({ id: p.id, label: p.label, files: p.entries.size })),
    });
});

// 资源包导入（桌面端）：multipart zip 上传 → 解包到 RESOURCEPACK_DIR/<name>
// 用流式处理，避免引入 multer：手写 multipart 解析（简单场景足够）
app.post('/api/resourcepacks', (req, res) => {
    const ct = req.headers['content-type'] || '';
    if (!ct.includes('multipart/form-data')) {
        // 直接 body 为 zip 二进制
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            importZip(Buffer.concat(chunks), req.query.name, res);
        });
        return;
    }
    // multipart：提取第一个文件 part
    const boundary = Buffer.from('--' + ct.split('boundary=')[1].split(';')[0]);
    const chunks = [];
    let total = 0;
    req.on('data', c => { chunks.push(c); total += c.length; if (total > 200 * 1024 * 1024) req.destroy(); });
    req.on('end', () => {
        const buf = Buffer.concat(chunks);
        // 找第一个 part 的 body（跳过 headers）
        let start = buf.indexOf(boundary);
        if (start < 0) return res.status(400).json({ ok: false, error: '无效的 multipart 数据' });
        start = buf.indexOf(Buffer.from('\r\n\r\n'), start);
        if (start < 0) return res.status(400).json({ ok: false, error: '无效的文件段' });
        start += 4;
        let end = buf.indexOf(boundary, start);
        if (end < 0) end = buf.length;
        // 去掉结尾 \r\n
        let body = buf.slice(start, end);
        if (body[body.length - 1] === 0x0a) body = body.slice(0, -2);
        importZip(body, req.query.name, res);
    });
});

function importZip(buf, nameHint, res) {
    try {
        const AdmZip = getAdmZip();
        const zip = new AdmZip(buf);
        const entries = zip.getEntries();
        // 优先 zip 内根目录的 pack.mcmeta 判定资源包；剥掉外层目录
        let prefix = '';
        const hasMcmeta = entries.some(e => e.entryName === 'pack.mcmeta');
        if (!hasMcmeta) {
            const top = entries[0] ? entries[0].entryName.split('/')[0] : '';
            if (top && entries.some(e => e.entryName === top + '/pack.mcmeta')) prefix = top + '/';
        }
        const name = sanitizeDir(nameHint || ('pack-' + Date.now()));
        const dest = path.join(RESOURCEPACK_DIR, name);
        fs.rmSync(dest, { recursive: true, force: true });
        fs.mkdirSync(dest, { recursive: true });
        let count = 0;
        for (const e of entries) {
            const rel = e.entryName.slice(prefix.length);
            if (!rel || rel.startsWith('..')) continue;
            if (e.isDirectory) { fs.mkdirSync(path.join(dest, rel), { recursive: true }); continue; }
            const out = path.join(dest, rel);
            fs.mkdirSync(path.dirname(out), { recursive: true });
            fs.writeFileSync(out, e.getData());
            count++;
        }
        rebuildTexIndex();
        res.json({ ok: true, name, files: count });
    } catch (e) {
        res.status(500).json({ ok: false, error: '导入失败: ' + e.message });
    }
}

/* ============ 模组服 REST ============
 * 前端读到本地文件后以 application/octet-stream 直接 POST 原始字节，
 * 避免再引入 multipart 依赖；文件名走 query（X-File-Name 兜底）。
 */
const MODS_INDEX = path.join(MODS_DIR, 'index.json');
function readModsIndex() {
    try { if (fs.existsSync(MODS_INDEX)) return JSON.parse(fs.readFileSync(MODS_INDEX, 'utf8')); } catch (_) {}
    return { items: [], updated: 0 };
}
function writeModsIndex(j) {
    try { fs.mkdirSync(MODS_DIR, { recursive: true }); fs.writeFileSync(MODS_INDEX, JSON.stringify(j, null, 2)); } catch (_) {}
}
function syncProfileFromMods() {
    const idx = readModsIndex();
    const mods = [], channels = new Set();
    for (const it of idx.items || []) {
        if (it.id) mods.push({ id: it.id, version: it.version || '' });
        for (const c of it.channels || []) channels.add(c);
    }
    ModNet.saveProfile({ mods, channels: [...channels].sort() });
}
function readBinaryBody(req, maxBytes, cb) {
    const chunks = []; let total = 0; let done = false;
    req.on('data', c => {
        if (done) return;
        chunks.push(c); total += c.length;
        if (total > maxBytes) { done = true; req.destroy(); cb(new Error('文件过大（上限 ' + Math.round(maxBytes / 1048576) + 'MB）')); }
    });
    req.on('end', () => { if (!done) { done = true; cb(null, Buffer.concat(chunks)); } });
    req.on('error', e => { if (!done) { done = true; cb(e); } });
}

app.get('/api/mods', (req, res) => {
    res.json({ ok: true, ...readModsIndex(), profile: ModNet.getProfile(), dir: MODS_DIR });
});

app.post('/api/mods/import', (req, res) => {
    const name = req.query.name || req.headers['x-file-name'] || 'mod.jar';
    readBinaryBody(req, 120 * 1024 * 1024, (err, buf) => {
        if (err) return res.status(400).json({ ok: false, error: err.message });
        const info = analyzeJar(buf, path.basename(name));
        if (info.error) return res.status(400).json({ ok: false, error: info.error });
        const idx = readModsIndex();
        idx.items = (idx.items || []).filter(x => x.file !== info.file);
        idx.items.push(info);
        idx.updated = Date.now();
        writeModsIndex(idx);
        syncProfileFromMods();
        res.json({ ok: true, info, count: idx.items.length, profile: ModNet.getProfile() });
    });
});

app.delete('/api/mods/:file', (req, res) => {
    const idx = readModsIndex();
    idx.items = (idx.items || []).filter(x => x.file !== req.params.file);
    idx.updated = Date.now();
    writeModsIndex(idx);
    syncProfileFromMods();
    res.json({ ok: true, items: idx.items, profile: ModNet.getProfile() });
});

app.post('/api/mods/profile', (req, res) => {
    readJsonBody(req).then(p => res.json({ ok: true, profile: ModNet.setProfile(p || {}) }));
});

app.get('/api/modnet/:name/status', (req, res) => {
    const inst = bots.get(req.params.name);
    if (!inst) return res.status(404).json({ ok: false, error: '假人不存在或未在线' });
    res.json({ ok: true, ...ModNet.status(inst) });
});
app.get('/api/modnet/:name/packets', (req, res) => {
    const inst = bots.get(req.params.name);
    if (!inst) return res.status(404).json({ ok: false, error: '假人不存在或未在线' });
    res.json({ ok: true, ...ModNet.listPackets(inst, req.query) });
});
app.post('/api/modnet/:name/clear', (req, res) => {
    const inst = bots.get(req.params.name);
    if (!inst) return res.status(404).json({ ok: false, error: '假人不存在或未在线' });
    res.json(ModNet.clearPackets(inst));
});
app.post('/api/modnet/:name/send', (req, res) => {
    const inst = bots.get(req.params.name);
    if (!inst) return res.status(404).json({ ok: false, error: '假人不存在或未在线' });
    readJsonBody(req).then(p => {
        try { res.json({ ok: true, packet: ModNet.send(inst, p.channel, p.data) }); }
        catch (e) { res.status(400).json({ ok: false, error: e.message }); }
    });
});
app.post('/api/modnet/:name/replay', (req, res) => {
    const inst = bots.get(req.params.name);
    if (!inst) return res.status(404).json({ ok: false, error: '假人不存在或未在线' });
    readJsonBody(req).then(p => {
        try { res.json({ ok: true, packet: ModNet.replay(inst, p.id) }); }
        catch (e) { res.status(400).json({ ok: false, error: e.message }); }
    });
});

/* 插件导入：把 .js 写到用户插件目录，写入后广播列表（无需重启） */
app.post('/api/plugins/import', (req, res) => {
    const raw = req.query.name || req.headers['x-file-name'] || 'plugin.js';
    const name = path.basename(raw);
    if (!/\.js$/i.test(name)) return res.status(400).json({ ok: false, error: '插件必须是 .js 文件' });
    readBinaryBody(req, 12 * 1024 * 1024, (err, buf) => {
        if (err) return res.status(400).json({ ok: false, error: err.message });
        try {
            // 先做语法检查，坏文件别污染插件目录
            new (require('vm').Script)(buf.toString('utf8'), { filename: name });
            fs.mkdirSync(Plugins.userDir, { recursive: true });
            const dest = path.join(Plugins.userDir, sanitizeDir(name.replace(/\.js$/i, '')) + '.js');
            fs.writeFileSync(dest, buf);
            Plugins.broadcastList();
            res.json({ ok: true, file: path.basename(dest), plugins: Plugins.listForUI() });
        } catch (e) {
            res.status(400).json({ ok: false, error: '插件代码语法错误: ' + e.message });
        }
    });
});

/* ============ 行为录制 REST（导入/列表；调试与 curl 用） ============ */
app.get('/api/recordings', (req, res) => {
    res.json({ ok: true, items: recordings.list() });
});

// 直接 body 为 MCREC 文本（Content-Type: text/plain）
app.post('/api/recordings/:name', (req, res) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => { chunks.push(c); total += c.length; if (total > 20 * 1024 * 1024) req.destroy(); });
    req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const r = recordings.importText(req.params.name, text);
        if (!r.ok) return res.status(400).json({ ok: false, error: r.error });
        res.json({ ok: true, entry: r.entry, warnings: r.warnings || [], items: recordings.list() });
    });
});

/* ============ 假人管理器 ↔ 游戏内 Mod（mcbot-fpui）通信接口 ============
 * Mod 用 Java 内置 HttpClient/WebSocket 连本机 127.0.0.1:<port>。
 * 端口发现：管理器把实际监听端口写入 os.tmpdir()/mfpm.port，Mod 读该文件；
 * 缺失时回退探测 3000–3010。所有动作最终落到 modAction()（见下方 WebSocket 段）。
 */
function readJsonBody(req) {
    return new Promise((resolve) => {
        const chunks = [];
        let total = 0;
        req.on('data', (c) => { chunks.push(c); total += c.length; if (total > 30 * 1024 * 1024) req.destroy(); });
        req.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (!text) return resolve({});
            try { resolve(JSON.parse(text)); }
            catch (e) { resolve({ __raw: text }); }
        });
        req.on('error', () => resolve({}));
    });
}

app.get('/api/system/port', (req, res) => res.json({ ok: true, port: PORT }));
app.post('/api/system/focus', (req, res) => {
    try { if (global.__mcbotShowWindow) global.__mcbotShowWindow(); } catch (e) { /* noop */ }
    res.json({ ok: true });
});
app.get('/api/system/status', async (req, res) => {
    try { res.json(await modAction('status', {})); } catch (e) { res.json({ ok: false, error: e.message }); }
});

// 行为录制导入/列表（与 /api/recordings 等价，供 Mod 调用）
app.get('/api/mod/recordings', (req, res) => res.json({ ok: true, items: recordings.list() }));
app.post('/api/mod/recordings', async (req, res) => {
    const body = await readJsonBody(req);
    let name, text;
    if (body && body.__raw != null) { text = body.__raw; name = String(req.query.name || '').trim() || ('mod-' + Date.now()); }
    else { name = String((body && body.name) || req.query.name || '').trim() || ('mod-' + Date.now()); text = String((body && body.text) || ''); }
    const r = recordings.importText(name, text);
    if (!r.ok) return res.status(400).json({ ok: false, error: r.error });
    res.json({ ok: true, entry: r.entry, items: recordings.list() });
});

// 假人管理（carpet 假人）动作：list/spawn/kill/command/play/stop/play-status
app.get('/api/mod/fakeplayers', async (req, res) => { try { res.json(await modAction('list', req.query)); } catch (e) { res.json({ ok: false, error: e.message }); } });
app.post('/api/mod/fakeplayers/spawn', async (req, res) => { try { res.json(await modAction('spawn', await readJsonBody(req))); } catch (e) { res.json({ ok: false, error: e.message }); } });
app.post('/api/mod/fakeplayers/kill', async (req, res) => { try { res.json(await modAction('kill', await readJsonBody(req))); } catch (e) { res.json({ ok: false, error: e.message }); } });
app.post('/api/mod/fakeplayers/command', async (req, res) => { try { res.json(await modAction('command', await readJsonBody(req))); } catch (e) { res.json({ ok: false, error: e.message }); } });
app.post('/api/mod/fakeplayers/play', async (req, res) => { try { res.json(await modAction('play', await readJsonBody(req))); } catch (e) { res.json({ ok: false, error: e.message }); } });
app.post('/api/mod/fakeplayers/stop', async (req, res) => { try { res.json(await modAction('stop', await readJsonBody(req))); } catch (e) { res.json({ ok: false, error: e.message }); } });
app.get('/api/mod/fakeplayers/play-status', async (req, res) => { try { res.json(await modAction('play-status', req.query)); } catch (e) { res.json({ ok: false, error: e.message }); } });

let _AdmZip = null;
function getAdmZip() {
    if (_AdmZip) return _AdmZip;
    try { _AdmZip = require('adm-zip'); }
    catch (e) {
        // 动态安装不可靠，改用内置解包：交给系统 unzip？打包环境无。使用最小 zip 解析器：
        _AdmZip = require('./lib/minizip.js');
    }
    return _AdmZip;
}

const server = http.createServer(app);
// perMessageDeflate：WebSocket 层压缩。地形/背包这类 JSON 重复字段极多，
// 压缩后通常只剩 1/5 ~ 1/10，比牺牲一点 CPU 换来的流量划算得多。
const io = new Server(server, { perMessageDeflate: { threshold: 512 } });

// 3D 视图频道：区块/状态/实体下行 + MC 交互上行。
// 独立模块，没打开 3D 栏时除了两个低频定时器外不产生任何流量。
try { World3D.attach(io, bots); }
catch (e) { console.error('[3D视图] 初始化失败:', e && e.message || e); }

/* ============ 游戏内 Mod 的 WebSocket 通道（/ws/mod） ============
 * 与 HTTP /api/mod/* 共用 modAction()。ws 不可用时静默跳过，HTTP 通道照常可用。
 * Mod 端用 Java 21 内置 java.net.http.WebSocket 直连，零额外 Mod 依赖。
 */
const MOD_ACTIONS = new Set(['focus', 'status', 'importRecording', 'list', 'spawn', 'kill', 'command', 'play', 'stop', 'play-status']);

function modAction(action, args) {
    return (async () => {
        switch (action) {
            case 'focus':
                try { if (global.__mcbotShowWindow) global.__mcbotShowWindow(); } catch (e) { /* noop */ }
                return { ok: true };
            case 'status': {
                const online = [...bots.values()].filter(b => b.status === 'online').map(b => b.name);
                return { ok: true, version: '1.11', bots: online };
            }
            case 'importRecording': {
                const name = String((args && args.name) || '').trim() || ('mod-' + Date.now());
                const text = String((args && args.text) || '');
                const r = recordings.importText(name, text);
                if (!r.ok) throw new Error(r.error || '导入失败');
                return { ok: true, entry: r.entry, items: recordings.list() };
            }
            case 'play': {
                const rec = String((args && args.recording) || '');
                if (!rec) throw new Error('缺少 recording');
                const frames = recordings.readFrames(rec);
                if (!frames || !frames.length) throw new Error('录制无有效帧');
                return await Plugins.call('fakeplayer', 'mod-play', { ...args, frames });
            }
            case 'list':
            case 'spawn':
            case 'kill':
            case 'command':
            case 'stop':
            case 'play-status':
                return await Plugins.call('fakeplayer', 'mod-' + action, args || {});
            default:
                throw new Error('未知动作: ' + action);
        }
    })();
}

try {
    const WS = require('ws');
    const modWss = new WS.Server({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
        if (!req.url || !req.url.startsWith('/ws/mod')) return;
        modWss.handleUpgrade(req, socket, head, (ws) => modWss.emit('connection', ws, req));
    });
    modWss.on('connection', (ws) => {
        ws.send(JSON.stringify({ type: 'hello', version: '1.11' }));
        ws.on('message', async (raw) => {
            let msg;
            try { msg = JSON.parse(raw.toString()); } catch (e) { ws.send(JSON.stringify({ type: 'error', message: 'bad json' })); return; }
            const action = String(msg.type || '');
            if (action === 'hello') return;
            if (!MOD_ACTIONS.has(action)) { ws.send(JSON.stringify({ type: 'error', action, message: '未知动作' })); return; }
            try {
                const result = await modAction(action, msg.args || msg);
                ws.send(JSON.stringify({ type: 'result', action, ok: true, result }));
            } catch (e) {
                ws.send(JSON.stringify({ type: 'error', action, message: e.message }));
            }
        });
    });
    console.log('[mod] /ws/mod WebSocket 已就绪');
} catch (e) {
    console.warn('[mod] ws 模块不可用，仅 HTTP /api/mod 通道可用:', e.message);
}

/* ============ 链路B流量统计（验证省流量模式用） ============
 * 统计「后端 → 前端」出站字节（HTTP 响应 + WebSocket 帧）。
 * 链路A（游戏服务器↔假人）是 Minecraft 协议层，mineflayer 不直接暴露字节数，
 * 但 viewDistance=1 + simDistance=0 + 不走动 时该链路稳态天然很小。
 * /api/traffic 返回累计字节与近窗口平均速率（KB/s），方便确认是否压到 10KB/s 内。 */
const TRAFFIC = { txBytes: 0, samples: [] };
function trafficNote(n) { TRAFFIC.txBytes += n; TRAFFIC.samples.push([Date.now(), n]); if (TRAFFIC.samples.length > 600) TRAFFIC.samples.shift(); }
(function patchTraffic() {
    const sio = require('socket.io');
    const _emit = sio.Socket.prototype.emit;
    sio.Socket.prototype.emit = function (event, ...args) {
        if (event !== 'connect' && event !== 'disconnect' && event !== 'connect_error') {
            try { trafficNote(Buffer.byteLength(JSON.stringify(args))); } catch (e) {}
        }
        return _emit.apply(this, [event, ...args]);
    };
    const _write = require('http').ServerResponse.prototype.write;
    require('http').ServerResponse.prototype.write = function (c) {
        if (c) { try { trafficNote(Buffer.isBuffer(c) ? c.length : Buffer.byteLength(c)); } catch (e) {} }
        return _write.apply(this, arguments);
    };
    const _end = require('http').ServerResponse.prototype.end;
    require('http').ServerResponse.prototype.end = function (c) {
        if (c) { try { trafficNote(Buffer.isBuffer(c) ? c.length : Buffer.byteLength(c)); } catch (e) {} }
        return _end.apply(this, arguments);
    };
})();

/**
 * 发给「非省电模式」的界面：开了省电模式的 socket 一条都不收。
 * 用在这里的都是纯展示类的浮层（Title / 动作栏）—— 省电模式下它们没有意义，
 * 而动作栏在很多服务器上每秒能刷好几次，是最容易被忽略的流量口。
 */
function emitOverlay(event, payload) {
    try {
        for (const [, sk] of io.of('/').sockets) {
            if (sk._quiet) continue;
            sk.emit(event, payload);
        }
    } catch (e) { /* noop */ }
}

/* ============ 插件系统 ============
 * 插件存放在两处：
 *   src/plugins/           内置（打包后随程序分发，只读）
 *   <数据目录>/plugins/     用户自己放的（默认 ./plugins，打包版在用户目录）
 * 生命周期见 lib/plugin-host.js。
 */
const { PluginHost } = require('./lib/plugin-host');

// 行为录制（/rec mod 导出的 mcrec txt）：索引 + 导入 + 解析缓存
const recordings = new Recordings(RECORDINGS_DIR, RECORDINGS_INDEX);

const Plugins = new PluginHost({
    io,
    app,
    dataDir: DATA_DIR,
    getBotInstances: () => bots,
    recordings,
});

// 模组服网络引擎：握手 / 抓包 / 注入。抓到的包实时推给前端「模组服」面板。
const ModNet = new ModNetLib({
    userDir: DATA_DIR,
    maxPackets: 600,
    onPacket: (inst, p) => {
        try { io.emit('modnet-packet', { name: inst && inst.name, packet: p }); } catch (_) {}
    },
});

function broadcastBotList() {
    const list = [...bots.values()].map(b => ({
        name: b.name,
        status: b.status,
        detail: b.statusDetail,
        host: b.config.host,
        port: b.config.port,
        version: b.config.resolvedVersion || b.config.version,
        authMode: b.config.authMode || 'offline',
        viewDistance: b.config.viewDistance,
        simDistance: b.config.simDistance,
        reconnect: !!b.config.reconnect,
        joinCommands: b.config.joinCommands || [],
        joinCmdOnSpawn: b.config.joinCmdOnSpawn !== false,
        joinCmdOnRespawn: b.config.joinCmdOnRespawn !== false,
        autoLogin: {
            enabled: !!(b.config.autoLogin && b.config.autoLogin.enabled),
            command: (b.config.autoLogin && b.config.autoLogin.command) || '',
            custom: (b.config.autoLogin && b.config.autoLogin.custom) || '',
            hasPassword: !!(b.config.autoLogin && b.config.autoLogin.password),
        },
        pos: (b.bot && b.bot.entity) ? {
            x: Math.floor(b.bot.entity.position.x),
            y: Math.floor(b.bot.entity.position.y),
            z: Math.floor(b.bot.entity.position.z),
        } : null,
        health: (b.bot && typeof b.bot.health === 'number') ? Math.round(b.bot.health) : null,
        players: (b.bot && b.bot.players) ? Object.keys(b.bot.players).length : 0,
        rules: b.rules,
        behaviors: b.behaviors,
    }));
    io.emit('bot-list', list);
}

io.on('connection', (socket) => {
    broadcastBotList();
    socket.emit('plugin-list', Plugins.listForUI());

    /* ---- 插件面板：前端 emit('plugin-call', {plugin, action, args}) ---- */
    socket.on('plugin-call', async (data, ack) => {
        const reply = (obj) => { if (typeof ack === 'function') ack(obj); };
        try {
            if (!data || !data.plugin) return reply({ ok: false, error: '缺少 plugin 字段' });
            const result = await Plugins.call(data.plugin, data.action, data.args, socket);
            reply({ ok: true, result: result === undefined ? null : result });
        } catch (e) {
            reply({ ok: false, error: e.message });
        }
    });
    socket.on('get-plugins', () => socket.emit('plugin-list', Plugins.listForUI()));

    // 创建假人
    socket.on('create-bot', async (data, ack) => {
        try {
            const name = String(data.name || '').trim();
            const cfg = data.config || {};
            const host = String(cfg.host || '').trim();
            if (!name) return ack && ack({ ok: false, error: '请填写游戏名' });
            if (!host) return ack && ack({ ok: false, error: '请填写服务器地址' });
            if (name.length > 16) return ack && ack({ ok: false, error: '游戏名不能超过 16 字符' });
            if (bots.has(name)) return ack && ack({ ok: false, error: `假人「${name}」已存在` });
            if (bots.size >= MAX_BOTS) return ack && ack({ ok: false, error: `最多同时 ${MAX_BOTS} 个假人` });

            // 同名假人上次保存的开关快照：前端没显式传时沿用，实现「重建同名假人自动带回设置」
            const savedCfg = loadBotConfigs()[name];

            const authMode = ['offline', 'microsoft', 'ext'].includes(cfg.authMode) ? cfg.authMode : 'offline';
            if (authMode === 'ext' && !cfg.authPassword) return ack && ack({ ok: false, error: '第三方登录需要填写密码' });

            // 版本解析
            let version = String(cfg.version || 'auto');
            let versionHow = '';
            // 先解析 SRV：不少服务器（如 play.bubbo.top）没有 A 记录，
            // 只有 _minecraft._tcp 的 SRV 记录指向真实地址和端口，
            // 不解析的话连通性探测和连接都会失败。
            let realHost = host, realPort = parseInt(cfg.port) || 25565;
            if (!cfg.port) {
                const srv = await resolveSrv(host);
                if (srv) {
                    realHost = srv.host; realPort = srv.port;
                    io.emit('server-msg', { message: `[${name}] SRV 解析：${host} → ${srv.host}:${srv.port}`, type: 'sys' });
                }
            }
            if (version === 'auto') {
                io.emit('server-msg', { message: `[${name}] 正在识别服务器版本...`, type: 'sys' });
                try {
                    const ping = await pingServer(realHost, realPort);
                    const r = resolveVersion(ping.version && ping.version.protocol, ping.version && ping.version.name);
                    version = r.version;
                    versionHow = r.how + `（服务器标识: ${ping.version.name}）`;
                } catch (e) {
                    version = FALLBACK_VERSION;
                    versionHow = `版本探测失败(${e.message})，使用默认 ${FALLBACK_VERSION}`;
                }
            }

            // 进服命令：数组（每行一条）
            const joinCommands = Array.isArray(cfg.joinCommands)
                ? cfg.joinCommands.map(c => String(c || '').trim()).filter(c => c).slice(0, 20)
                : (typeof cfg.joinCommands === 'string'
                    ? cfg.joinCommands.split(/\r?\n/).map(c => c.trim()).filter(c => c).slice(0, 20)
                    : []);

            const inst = new BotInstance(name, {
                host,
                port: parseInt(cfg.port) || 25565,
                // SRV 解析结果：重连时直接用真实地址，避免每次重查 DNS
                resolvedHost: realHost,
                resolvedPort: realPort,
                version: cfg.version || 'auto',
                resolvedVersion: version,
                authMode,
                authPassword: cfg.authPassword || '',
                extApiRoot: cfg.extApiRoot || 'https://littleskin.cn/api/yggdrasil',
                viewDistance: MINIMAL_BANDWIDTH ? MINIMAL_VIEW
            : Math.min(Math.max(parseInt(cfg.viewDistance) || (LOW_BANDWIDTH ? LOW_BANDWIDTH_VIEW : DEFAULT_VIEW_DISTANCE), 2), 32),
                simDistance: Math.min(Math.max(parseInt(cfg.simDistance) || 8, 0), 32),
                joinCommands,
                autoLogin: {
                    enabled: !!(cfg.autoLogin && cfg.autoLogin.enabled),
                    password: (cfg.autoLogin && cfg.autoLogin.password) || '',
                    custom: (cfg.autoLogin && cfg.autoLogin.custom) || '',
                    command: (cfg.autoLogin && cfg.autoLogin.command) || '',
                },
                reconnect: !!cfg.reconnect,
                // 进服命令开关：读法统一「!== false」；前端没传时回退到同名假人上次的快照，再缺省 true
                joinCmdOnSpawn: cfg.joinCmdOnSpawn != null ? !!cfg.joinCmdOnSpawn
                    : (savedCfg ? savedCfg.joinCmdOnSpawn !== false : true),
                joinCmdOnRespawn: cfg.joinCmdOnRespawn != null ? !!cfg.joinCmdOnRespawn
                    : (savedCfg ? savedCfg.joinCmdOnRespawn !== false : true),
            });
            if (versionHow) inst.log(`[版本] ${versionHow}`, 'sys');
            // 记住这次创建：下次启动程序，新建假人页面能一键重建（密码不入库）
            upsertHistory(inst.config, name);
            // 同名假人的开关快照落盘：之后重建同名假人自动带回这两个开关
            loadBotConfigs()[name] = snapshotConfig(inst.config);
            schedulePersistConfigs();
            bots.set(name, inst);
            broadcastBotList();
            createBotInstance(inst);
            ack && ack({ ok: true });
        } catch (e) {
            ack && ack({ ok: false, error: e.message });
        }
    });

    /* ---- 假人创建历史（新建页面一键重建用） ---- */
    socket.on('get-bot-history', (_d, ack) => {
        if (typeof ack === 'function') ack({ ok: true, items: loadHistory() });
    });
    socket.on('delete-bot-history', (data, ack) => {
        const id = data && data.id;
        const items = loadHistory().filter(x => x.id !== id);
        saveHistory(items);
        if (typeof ack === 'function') ack({ ok: true, items });
    });
    socket.on('clear-bot-history', (_d, ack) => {
        saveHistory([]);
        if (typeof ack === 'function') ack({ ok: true, items: [] });
    });

    socket.on('stop-bot', (_name) => {
        const name = botNameOf(_name);
        const inst = name ? bots.get(name) : null;
        if (!inst) return;
        inst.config.reconnect = false;
        inst.destroy('面板手动停止');
        inst.setStatus('offline', '已手动停止');
        inst.log('[系统] 已手动停止', 'sys');
    });

    socket.on('delete-bot', (_name) => {
        const name = botNameOf(_name);
        const inst = name ? bots.get(name) : null;
        if (!inst) return;
        inst.config.reconnect = false;
        inst.destroy('面板删除');
        bots.delete(name);
        broadcastBotList();
        schedulePersistConfigs();
    });

    socket.on('restart-bot', (_name) => {
        const name = botNameOf(_name);
        const inst = name ? bots.get(name) : null;
        if (!inst) return;
        inst.log('[系统] 正在重启...', 'sys');
        inst.destroy('重启');
        inst.autoLoginTries = 0;
        inst.joinCmdSent = false;
        inst.joinCmdLoginSent = false;
        createBotInstance(inst);
    });

    // 发送命令/聊天（多通道可靠发送）
    socket.on('send-chat', (data) => {
        const inst = bots.get(data.name);
        const text = String(data.text || '').trim();
        if (!inst || !text) return;
        if (!inst.bot || inst.status !== 'online') {
            io.emit('server-msg', { message: `[${inst.name}] 假人不在线，无法发送`, type: 'error' });
            return;
        }
        try {
            sendChatReliable(inst, text, '[发送]');
            if (text.startsWith('/')) triggerEventByType(inst, 'command_received', text.slice(1).trim());
            inst.log(`[发送] ${text}`, 'sent');
        } catch (e) {
            inst.log(`[发送失败] ${e.message}`, 'error');
        }
    });

    // Tab 补全
    socket.on('tab-complete', async (data) => {
        const inst = bots.get(data.name);
        const reqId = data.reqId;
        if (!inst || !inst.bot || inst.status !== 'online') {
            return socket.emit('tab-complete-result', { reqId, matches: [], error: 'not-online' });
        }
        const text = String(data.text || '');
        try {
            const matches = await inst.bot.tabComplete(text, true, false, 4000);
            socket.emit('tab-complete-result', {
                reqId,
                matches: (matches || []).slice(0, 60).map(m => ({
                    match: m.match,
                    tooltip: (m.tooltip && m.tooltip.toString) ? m.tooltip.toString() : (m.tooltip || ''),
                })),
            });
        } catch (e) {
            socket.emit('tab-complete-result', { reqId, matches: [], error: e.message });
        }
    });

    /* ---- 地图：按需传输 ----
     * 三档返回，客户端按 type 处理：
     *   unchanged —— 假人没挪窝，一格都不传（挂机时几乎全是这种）
     *   patch     —— 只传变化的格子（走动时通常只有边缘一列）
     *   full      —— 变化太多，整张重发更划算
     */
    socket.on('scan-terrain', async (data) => {
        const inst = bots.get(data.name);
        if (!inst || !inst.bot || inst.status !== 'online') {
            return socket.emit('terrain-data', { name: data.name, error: '假人不在线' });
        }
        const view = data.view === 'side' ? 'side' : 'top';
        const key = `${view}:${data.radius}:${data.axis || 'z'}:${data.fixed == null ? '' : data.fixed}`;
        const pos = inst.bot.entity.position;
        const cx = Math.floor(pos.x), cz = Math.floor(pos.z), cy = Math.floor(pos.y);
        const cached = inst._terrainCache.get(key);
        // 每个连接各自记一份版本号：刷新页面 / 新开一个界面都不会拿到「对不上底图的增量」
        if (!socket._terrainVer) socket._terrainVer = new Map();
        const sockVer = socket._terrainVer.get(key) || 0;

        // 假人没挪窝 → 直接回「和上次一样」，连扫描都不用做（顺带省了 CPU）
        if (!data.force && cached && cached.cx === cx && cached.cz === cz && Math.abs(cached.cy - cy) < 8
            && Date.now() - cached.at < TERRAIN_RESEND_MS) {
            socket._terrainVer.set(key, cached.ver);
            return socket.emit('terrain-data', { name: inst.name, view, ver: cached.ver, unchanged: true, cx, cz, cy });
        }

        const result = view === 'side'
            ? await scanSideview(inst, data.radius, data.axis || 'z', data.fixed)
            : await scanTopdown(inst, data.radius);
        if (result.error) return socket.emit('terrain-data', { name: inst.name, view, error: result.error });

        const ver = (cached ? cached.ver : 0) + 1;
        const out = { name: inst.name, view, ver, ...result, cx: result.cx, cz: result.cz, cy: result.cy };
        // 只有「客户端正好落后一版」才发增量；否则一律整张，
        // 免得新页面拿着 patch 拼不出底图 —— 那会导致地图一片空白
        const prev = cached ? cached.blocks : null;
        if (!data.force && sockVer === ver - 1 && prev && prev.length === result.blocks.length) {
            const patch = diffBlocks(prev, result.blocks);
            // 变化比例太大时 patch 反而比全量更胖，直接整张发
            if (patch.length <= result.blocks.length * TERRAIN_PATCH_MAX_RATIO) {
                out.type = 'patch';
                out.patch = patch;
                delete out.blocks;
            } else {
                out.type = 'full';
            }
        } else {
            out.type = 'full';
        }
        socket._terrainVer.set(key, ver);
        inst._terrainCache.set(key, {
            sig: key, ver, at: Date.now(), blocks: result.blocks,
            cx: result.cx, cz: result.cz, cy: result.cy,
        });
        // 同时最多留 4 份（俯视/侧视 × 不同半径）
        if (inst._terrainCache.size > 4) {
            let oldest = null, oldestAt = Infinity;
            for (const [k, v] of inst._terrainCache) if (v.at < oldestAt) { oldestAt = v.at; oldest = k; }
            if (oldest) inst._terrainCache.delete(oldest);
        }
        socket.emit('terrain-data', out);
    });

    // 订阅/退订实时地图帧流。
    // visible=false 表示「还订阅着，但页面切走了」——这种情况服务端一帧都不发，
    // 但假人本身照常在 MC 服务器里加载区块（不影响它看世界）。
    socket.on('map-live-sub', (data) => {
        const inst = bots.get(data.name);
        if (!inst) return;
        if (data.off) { inst._liveClients.delete(socket); return; }
        inst._liveClients.add(socket);
        socket._mapVisible = data.visible === undefined ? true : !!data.visible;
    });
    // 页面可见性变化（切页 / 最小化）：不用退订，只改可见标记
    socket.on('map-visible', (data) => {
        socket._mapVisible = !!data.visible;
        // 从「不可见」恢复时清掉签名，强制下一帧立刻推一份新的
        if (socket._mapVisible) for (const inst of bots.values()) inst._frameSig = '';
    });
    // 实体雷达 / 背包：按需订阅，默认谁都不推
    socket.on('entities-sub', (data) => {
        const inst = bots.get(data.name);
        if (!inst) return;
        if (data.off) inst._entClients.delete(socket);
        else { inst._entClients.add(socket); pushEntities(inst); }
    });
    socket.on('inventory-sub', (data) => {
        const inst = bots.get(data.name);
        if (!inst) return;
        if (data.off) inst._invClients.delete(socket);
        else {
            inst._invClients.add(socket);
            if (inst.bot && inst.status === 'online') {
                socket.emit('inventory-data', { name: inst.name, ...snapshotInventory(inst) });
            }
        }
    });
    // 日志：同样订阅制。控制台页订阅；切走（地图/设置/省电模式）就退订，
    // 服务端继续在内存里滚动记录，get-logs 随时能补。
    socket.on('logs-sub', (data) => {
        const inst = bots.get(data.name);
        if (!inst) return;
        if (data.off) {
            inst._logClients.delete(socket);
        } else {
            inst._logClients.add(socket);
            socket.emit('bot-log', inst.logs.slice(-120));   // 补最近的历史，别让人切回来一片空白
        }
    });
    /* ---- 省电 / 省流量模式 ----
     * 界面端进入省电页后发 on，服务端立刻把这个 socket 从所有订阅里摘掉：
     * 地形帧、实体、背包、日志全停，浮层也静默。
     * 假人和 MC 服务器之间一切照旧 —— 区块照常按视距加载，游戏里该干什么干什么，
     * 只是不再往这个界面搬数据。 */
    socket.on('power-mode', (data) => {
        const on = !!data.on;
        socket._quiet = on;
        for (const inst of bots.values()) {
            if (on) {
                inst._liveClients.delete(socket);
                inst._entClients.delete(socket);
                inst._invClients.delete(socket);
                inst._logClients.delete(socket);
            } else if (data.resubscribe) {
                // 退出省电：只把「当前这个假人」的日志补回来，
                // 地图/实体/背包由界面自己按当前页签重新订阅
                if (data.name === inst.name) {
                    inst._logClients.add(socket);
                    socket.emit('bot-log', inst.logs.slice(-120));
                }
            }
        }
    });

    socket.on('disconnect', () => {
        for (const inst of bots.values()) {
            inst._liveClients.delete(socket);
            inst._entClients.delete(socket);
            inst._invClients.delete(socket);
            inst._logClients.delete(socket);
        }
    });

    /* ---- 背包 ---- */
    socket.on('get-inventory', (data) => {
        const inst = bots.get(data.name);
        if (!inst || !inst.bot || inst.status !== 'online') {
            return socket.emit('inventory-data', { name: data.name, error: '假人不在线' });
        }
        socket.emit('inventory-data', { name: inst.name, ...snapshotInventory(inst) });
    });

    // 背包/容器点击操作（MC 原版交互）
    socket.on('click-window', async (data, ack) => {
        const inst = bots.get(data.name);
        if (!inst || !inst.bot) return ack && ack({ ok: false, error: '假人不在线' });
        try {
            const r = await handleClickWindow(inst, data);
            ack && ack(r);
        } catch (e) {
            ack && ack({ ok: false, error: e.message });
        }
    });

    socket.on('close-window', async (data, ack) => {
        const inst = bots.get(data.name);
        if (!inst) return ack && ack({ ok: true });
        try { ack && ack(await handleCloseContainer(inst)); } catch (e) { ack && ack({ ok: false, error: e.message }); }
    });

    socket.on('drop-slot', async (data, ack) => {
        const inst = bots.get(data.name);
        if (!inst || !inst.bot) return ack && ack({ ok: false, error: '假人不在线' });
        try { ack && ack(await handleDropSlot(inst, data.slot, data.all)); } catch (e) { ack && ack({ ok: false, error: e.message }); }
    });

    socket.on('select-hotbar', async (data, ack) => {
        const inst = bots.get(data.name);
        if (!inst || !inst.bot) return ack && ack({ ok: false, error: '假人不在线' });
        try { ack && ack(await handleSelectHotbar(inst, data.slot)); } catch (e) { ack && ack({ ok: false, error: e.message }); }
    });

    /* ---- 工具栏动作 ---- */
    socket.on('tool-action', async (data, ack) => {
        const inst = bots.get(data.name);
        if (!inst || !inst.bot) return ack && ack({ ok: false, error: '假人不在线' });
        try {
            ack && ack(await handleToolAction(inst, data));
        } catch (e) {
            ack && ack({ ok: false, error: e.message });
        }
    });

    /* ---- 行为录制（/rec mod 导出的 mcrec txt） ---- */
    socket.on('import-recording', (data, ack) => {
        const reply = (o) => { if (typeof ack === 'function') ack(o); };
        try {
            const text = String(data.text || '');
            if (!text.trim()) return reply({ ok: false, error: '文件内容为空' });
            const name = String(data.name || '').trim() || String(data.fileName || '').trim();
            const r = recordings.importText(name, text);
            if (!r.ok) return reply({ ok: false, error: r.error });
            reply({
                ok: true,
                entry: r.entry,
                warnings: r.warnings || [],
                backupOf: r.backupOf || null,
                items: recordings.list(),
            });
        } catch (e) { reply({ ok: false, error: e.message }); }
    });

    socket.on('get-recordings', (_d, ack) => {
        if (typeof ack === 'function') ack({ ok: true, items: recordings.list() });
    });

    socket.on('delete-recording', (data, ack) => {
        const name = String(data.name || '');
        const r = recordings.delete(name);
        if (typeof ack === 'function') ack(r.ok ? { ok: true, items: recordings.list() } : r);
    });

    /* ---- 录制转 Scratch 规则（P4 启发式，保真度写进 label，不隐瞒） ---- */
    socket.on('convert-recording', (data, ack) => {
        const reply = (o) => { if (typeof ack === 'function') ack(o); };
        try {
            const inst = bots.get(data.name);
            if (!inst) return reply({ ok: false, error: '假人不存在' });
            const recName = String(data.recording || '');
            const r = convertRecordingToRules(recName);
            if (!r.ok) return reply(r);
            reply({ ok: true, rules: r.rules, fidelity: r.fidelity, warnings: r.warnings, replayHint: r.replayHint });
        } catch (e) { reply({ ok: false, error: e.message }); }
    });

    /* ---- 录制回放（时间轴重放输入给假人） ---- */
    socket.on('replay-start', (data, ack) => {
        const reply = (o) => { if (typeof ack === 'function') ack(o); };
        try {
            const inst = bots.get(data.name);
            if (!inst) return reply({ ok: false, error: '假人不存在' });
            if (!inst.bot || inst.status !== 'online') return reply({ ok: false, error: '假人不在线' });
            const recName = String(data.recording || '');
            const r = startReplay(inst, recName, data.speed);
            if (!r.ok) return reply(r);
            reply({ ok: true, status: r.status, recording: recordings.get(recName) });
        } catch (e) { reply({ ok: false, error: e.message }); }
    });

    socket.on('replay-control', (data, ack) => {
        const reply = (o) => { if (typeof ack === 'function') ack(o); };
        try {
            const inst = bots.get(data.name);
            if (!inst || !inst._replay) return reply({ ok: false, error: '没有进行中的回放' });
            const eng = inst._replay;
            let r;
            switch (data.action) {
                case 'pause': r = eng.pause(); break;
                case 'resume': r = eng.resume(); break;
                case 'stop':
                    r = eng.stop();
                    inst._replayActive = false;
                    break;
                case 'setSpeed': r = eng.setSpeed(data.value); break;
                case 'seek': r = eng.seek(data.value); break;
                default: r = { ok: false, error: '未知动作: ' + data.action };
            }
            reply(r.ok ? { ok: true, status: eng.status() } : r);
        } catch (e) { reply({ ok: false, error: e.message }); }
    });

    // 查询当前假人回放状态（前端打开控制条时拉一次）
    socket.on('replay-status-get', (data, ack) => {
        const inst = bots.get(data.name);
        if (typeof ack !== 'function') return;
        if (!inst || !inst._replay) return ack({ ok: true, status: { state: 'idle' } });
        ack({ ok: true, status: inst._replay.status() });
    });

    /* ---- Scratch 行为 ---- */
    socket.on('set-behaviors', (data) => {
        const inst = bots.get(data.name);
        if (!inst) return;
        const arr = Array.isArray(data.behaviors) ? data.behaviors : [];
        inst.behaviors = arr.map(b => ({
            id: b.id || (Date.now().toString(36) + Math.random().toString(36).slice(2, 6)),
            enabled: !!b.enabled,
            label: b.label || '',
            trigger: b.trigger || { type: 'always', interval: 1000 },
            actions: Array.isArray(b.actions) ? b.actions : (b.action ? [b.action] : []),
            once: !!b.once,
            cooldown: parseInt(b.cooldown) || 1000,
        }));
        for (const r of inst.behaviors) { r._cd = 0; r._lastAt = 0; }
        const summary = inst.behaviors.filter(r => r.enabled).map(r => `[${r.label || r.trigger.type}] → ${(r.actions || []).map(a => a.type).join('+')}`).join('；') || '无';
        inst.log(`[行为] 已更新 Scratch 规则（${inst.behaviors.length} 条）：${summary}`, 'sys');
        io.emit('behavior-list', { name: inst.name, behaviors: inst.behaviors });
        schedulePersistConfigs();
    });

    /* ---- 参数热更新 ---- */
    socket.on('set-param', (data) => {
        const inst = bots.get(data.name);
        if (!inst || !inst.bot) return;
        if (data.viewDistance != null) {
            const v = Math.min(Math.max(parseInt(data.viewDistance) || 8, 2), 32);
            inst.config.viewDistance = v;
            inst.config.lowBandwidth = false;
            try {
                inst.bot.setSettings({ viewDistance: v });
                inst.log(`[设置] 视距已调整为 ${v} 区块（已上报服务器，实时生效）`, 'sys');
            } catch (e) { inst.log(`[设置] 视距调整失败: ${e.message}`, 'error'); }
        }
        // 低带宽模式：把视距压到最低、并按模拟距离裁剪远处实体，专治「服务器↔假人」流量
        if (data.lowBandwidth != null) {
            const on = !!data.lowBandwidth;
            inst.config.lowBandwidth = on;
            const vd = on ? LOW_BANDWIDTH_VIEW : DEFAULT_VIEW_DISTANCE;
            const sd = on ? 4 : (inst.config.simDistance && inst.config.simDistance > 0 ? inst.config.simDistance : 0);
            inst.config.viewDistance = vd;
            inst.config.simDistance = sd;
            try {
                inst.bot.setSettings({ viewDistance: vd });
                if (sd > 0) trimEntities(inst);
                inst.log(`[省流量] 低带宽模式已${on ? '开启' : '关闭'}：视距=${vd} 区块，模拟距离=${sd}`, 'sys');
            } catch (e) { inst.log(`[省流量] 低带宽模式调整失败: ${e.message}`, 'error'); }
        }
        if (data.simDistance != null) {
            const v = Math.min(Math.max(parseInt(data.simDistance) || 8, 0), 32);
            inst.config.simDistance = v;
            inst.log(`[设置] 模拟距离已调整为 ${v} 区块，将定期清理远处实体`, 'sys');
            if (v > 0) trimEntities(inst);
        }
        if (data.reconnect != null) {
            inst.config.reconnect = !!data.reconnect;
            inst.log(`[设置] 断线自动重连已${data.reconnect ? '开启' : '关闭'}`, 'sys');
            if (!data.reconnect && inst._reconnectTimer) {
                clearTimeout(inst._reconnectTimer);
                inst._reconnectTimer = null;
            }
        }
        if (data.joinCommands !== undefined) {
            const jc = Array.isArray(data.joinCommands)
                ? data.joinCommands.map(c => String(c || '').trim()).filter(c => c).slice(0, 20)
                : String(data.joinCommands || '').split(/\r?\n/).map(c => c.trim()).filter(c => c).slice(0, 20);
            inst.config.joinCommands = jc;
            inst.log(`[设置] 进服命令已更新（${jc.length} 条）`, 'sys');
        }
        // 进服命令行为开关（重启后重连立即生效；同时写入快照供同名假人重建）
        if (data.joinCmdOnSpawn != null) {
            inst.config.joinCmdOnSpawn = !!data.joinCmdOnSpawn;
            inst.log(`[设置] 进服命令·首次进服执行已${data.joinCmdOnSpawn ? '开启' : '关闭'}`, 'sys');
            loadBotConfigs()[inst.name] = snapshotConfig(inst.config);
            schedulePersistConfigs();
        }
        if (data.joinCmdOnRespawn != null) {
            inst.config.joinCmdOnRespawn = !!data.joinCmdOnRespawn;
            inst.log(`[设置] 进服命令·重生/换世界执行已${data.joinCmdOnRespawn ? '开启' : '关闭'}`, 'sys');
            loadBotConfigs()[inst.name] = snapshotConfig(inst.config);
            schedulePersistConfigs();
        }
        broadcastBotList();
    });

    // 自动登录设置（运行时立即生效）
    socket.on('set-autologin', (data) => {
        const inst = bots.get(data.name);
        if (!inst) return;
        const old = inst.config.autoLogin || {};
        inst.config.autoLogin = {
            enabled: !!data.enabled,
            command: (data.command !== undefined ? data.command : old.command) || '',
            password: data.password || old.password || '',
            custom: old.custom || '',
        };
        inst.autoLoginTries = 0;
        const hasCmd = inst.config.autoLogin.command && inst.config.autoLogin.command.startsWith('/');
        inst.log(`[设置] 自动登录已${data.enabled ? '开启' : '关闭'}${hasCmd ? '' : '（未填登录命令，不会发送）'}`, 'sys');
        broadcastBotList();
    });

    socket.on('set-log-limit', (data) => {
        const inst = bots.get(data.name);
        if (!inst) return;
        const n = parseInt(data.limit, 10);
        if (n >= 100 && n <= 2000) {
            inst.config.logLimit = n;
            while (inst.logs.length > n) inst.logs.shift();
            inst.log(`[设置] 控制台最大显示行数已设为 ${n}`, 'sys');
        }
    });

    // 行为规则
    socket.on('set-rules', (data) => {
        const inst = bots.get(data.name);
        if (!inst) return;
        const validAction = (a) => ACTIONS[a.type];
        const validTrigger = (t) => TRIGGERS[t.type];
        const rules = (data.rules || []).map(r => {
            if (r.action && ['attack', 'look'].includes(r.action) && TARGETS[r.target]) {
                return { action: r.action, target: r.target, enabled: r.enabled !== false };
            }
            const safe = { enabled: r.enabled !== false, cooldown: Math.max(0, parseInt(r.cooldown, 10) || 0), actions: [], trigger: { type: 'always', interval: 1000 } };
            if (r.trigger && validTrigger(r.trigger)) {
                safe.trigger = { type: r.trigger.type };
                const def = TRIGGERS[r.trigger.type];
                for (const p of (def.params || [])) {
                    const v = r.trigger[p.key];
                    safe.trigger[p.key] = (p.type === 'number') ? (parseFloat(v) ?? p.default) : (v ?? p.default);
                    if (p.type === 'bool') safe.trigger[p.key] = !!safe.trigger[p.key];
                }
            }
            if (r.actions && Array.isArray(r.actions)) {
                for (const a of r.actions) {
                    if (!validAction(a)) continue;
                    const sa = { type: a.type };
                    const def = ACTIONS[a.type];
                    for (const p of (def.params || [])) {
                        const v = a[p.key];
                        sa[p.key] = (p.type === 'number') ? (parseFloat(v) ?? p.default) : (v ?? p.default);
                        if (p.type === 'bool') sa[p.key] = !!sa[p.key];
                    }
                    safe.actions.push(sa);
                }
            }
            return safe;
        }).filter(r => {
            if (r.action && ['attack', 'look'].includes(r.action)) return TARGETS[r.target];
            return validTrigger(r.trigger) && r.actions.length > 0;
        });
        inst.rules = rules;
        const summary = rules.filter(r => r.enabled).map(r => {
            if (r.action) return `${r.action === 'attack' ? '攻击' : '面向'}${TARGETS[r.target].label}`;
            const t = TRIGGERS[r.trigger.type].label;
            const a = r.actions.map(x => ACTIONS[x.type].label).join('/');
            return `${t}→${a}`;
        }).join('、') || '无';
        inst.log(`[行为] 规则已更新：${summary}`, 'sys');
        if (!rules.some(r => r.action === 'attack' && r.enabled) && inst.bot?.pathfinder?.goal) {
            try { inst.bot.pathfinder.setGoal(null); } catch (e) { /* noop */ }
        }
        broadcastBotList();
    });

    // 拉取某假人的历史日志
    socket.on('get-logs', (data, ack) => {
        const inst = bots.get(data.name);
        const limit = inst ? inst.getLogLimit() : LOG_LIMIT;
        ack && ack({ ok: true, entries: inst ? inst.logs.slice(-Math.min(limit, 500)) : [] });
    });

    socket.on('get-botlist', () => broadcastBotList());
});

/* ============ 启动 ============ */

// 初始化：资源目录 + 内置资源包（贴图索引延后到 listen 之后，先让窗口起来）
try { fs.mkdirSync(RESOURCEPACK_DIR, { recursive: true }); } catch (e) {}
loadBuiltinPacks();
// 录制目录对账：目录里有文件但索引没有的，parse 补建（上次异常退出也不丢列表）
try {
    const added = recordings.reconcile();
    if (added > 0) console.log(`[recordings] 索引补建 ${added} 份录制`);
} catch (e) { console.error('[recordings] 索引对账失败:', e.message); }

// 插件：拉起上次启用的那些（内置插件首次运行默认全开）
let bootedPlugins = [];
try { bootedPlugins = Plugins.boot(); } catch (e) { console.error('[plugins] 初始化失败:', e); }

function startServer() {
    const tryBind = (p) => {
        server.once('error', (e) => {
            if (e && e.code === 'EADDRINUSE' && p < 3000 + 100) {
                console.warn(`端口 ${p} 被占用，自动尝试 ${p + 1} …`);
                PORT = p + 1;
                tryBind(p + 1);
            } else {
                console.error('[后端] 监听失败:', e && e.message);
            }
        });
        server.listen(p, process.env.HOST || '0.0.0.0', () => {
            const nets = os.networkInterfaces();
            const lan = [];
            for (const list of Object.values(nets)) {
                for (const n of list || []) {
                    if (n.family === 'IPv4' && !n.internal) lan.push(n.address);
                }
            }
            console.log('========================================');
            console.log(`  Minecraft 假人管理器 (mfpm) v3.0.0 已启动`);
            console.log(`  本机访问:   http://localhost:${PORT}`);
            lan.forEach(ip => console.log(`  手机访问:   http://${ip}:${PORT} (需同一 Wi-Fi)`));
            console.log(`  支持假人上限: ${MAX_BOTS}`);
            console.log('========================================');

            // 把实际监听端口写到 OS 临时目录（Mod 发现管理器用）
            try {
                const portFile = path.join(os.tmpdir(), 'mfpm.port');
                fs.writeFileSync(portFile, String(PORT), 'utf8');
                if (process.env.USER_DATA) {
                    const ud = path.join(process.env.USER_DATA, '.mfpm', 'manager.port');
                    try { fs.mkdirSync(path.dirname(ud), { recursive: true }); fs.writeFileSync(ud, String(PORT), 'utf8'); } catch (e) { /* noop */ }
                }
                console.log(`  端口发现文件: ${portFile}`);
                // 启动后再构建贴图索引：不阻塞窗口显示，首屏个别图标晚到约 1 秒
                setImmediate(() => { try { rebuildTexIndex(); } catch (e) { console.error('[资源] 贴图索引构建失败:', e.message); } });
            } catch (e) { /* noop */ }
        });
    };
    tryBind(PORT);
}

// 供 Electron 主进程判断后端是否已就绪（require 本文件即启动监听）
startServer();
module.exports = server;
