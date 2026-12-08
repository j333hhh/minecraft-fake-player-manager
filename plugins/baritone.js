/**
 * Baritone 插件（内置）
 *
 * 给假人加一套「自动干活」的能力：自动寻路、挖指定方块、跟随玩家、自动收割，
 * 并带卡住检测、路径可视化、进度推送和面板控制。
 *
 * 关于生态里那个同名 npm 包：
 *   原本有个 `mineflayer-baritone`，但它早在 2023-11-29 就被作者从 npm 删了，
 *   现在装不上。所以这里不是调包，而是**基于 mineflayer-pathfinder 自己实现了
 *   一套 Baritone 风格的任务机** —— 命令习惯保持一致（#goto / #mine / #come / #stop），
 *   行为（先找路 → 走过去 → 到位后挖 → 卡住重算）也是对标的。
 *
 * 命令（游戏内聊天，也可在插件面板里点）：
 *   #goto <x> <y> <z>      走到坐标（支持 ~ 相对坐标）
 *   #goto <x> <z>          不指定 y 时自适应高度
 *   #goto <玩家名>         追着玩家走
 *   #mine <方块> [数量] [半径]   挖指定方块，默认挖 1 个、搜索半径 48
 *   #come                  跟随说话的人
 *   #follow <玩家> [距离]  跟随指定玩家
 *   #farm [半径]           自动收割成熟作物（可自动补种）
 *   #stop                  停止当前任务
 *   #status                汇报当前任务进度
 *   #help                  命令列表
 *
 * 权限：settings.mode = all(默认，谁都能指挥) / op(仅管理员名单) / none(仅面板)
 *       公共服务器建议改成 op —— 不然别人在自己家里 #mine 你的假人会很开心。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ID = 'baritone';

/* ========== 默认设置 ========== */

const DEFAULTS = {
    mode: 'all',            // all | op | none
    opList: [],             // 管理员名单（mode=op 时生效）
    prefix: '#',
    allowDigging: true,     // 找不到路时允许挖开挡路方块
    allowParkour: true,
    allowSprinting: true,
    avoidDamage: true,      // 尽量绕开岩浆、火、仙人掌
    searchRadius: 48,       // 挖矿/收割的搜索半径
    followDistance: 3,      // 跟随距离
    taskTimeout: 300,       // 单个任务超时（秒）
    autoReply: true,        // 是否在聊天里回报进度
    replant: true,          // 收割后自动补种
    maxRecalc: 8,           // 卡住后最多重算几次路径
};

/* ========== 常见方块的中英文别名 ========== */
/* `#mine 钻石矿` 比 `#mine diamond_ore` 顺手得多（1.17+ 改叫 deepslate 了，两种都列上）。*/
const BLOCK_ALIAS = {
    '钻石矿': ['diamond_ore', 'deepslate_diamond_ore'],
    '钻石': ['diamond_ore', 'deepslate_diamond_ore'],
    '铁矿': ['iron_ore', 'deepslate_iron_ore'],
    '煤矿': ['coal_ore', 'deepslate_coal_ore'],
    '金矿': ['gold_ore', 'deepslate_gold_ore'],
    '绿宝石矿': ['emerald_ore', 'deepslate_emerald_ore'],
    '红石矿': ['redstone_ore', 'deepslate_redstone_ore'],
    '青金石矿': ['lapis_ore', 'deepslate_lapis_ore'],
    '铜矿': ['copper_ore', 'deepslate_copper_ore'],
    '下界石英': ['nether_quartz_ore'],
    '远古残骸': ['ancient_debris'],
    '石头': ['stone'],
    '圆石': ['cobblestone'],
    '深板岩': ['deepslate'],
    '木头': ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log'],
    '橡木': ['oak_log'],
    '白桦木': ['birch_log'],
    '砂砾': ['gravel'],
    '沙子': ['sand'],
    '泥土': ['dirt'],
    '草方块': ['grass_block'],
    '地狱岩': ['netherrack'],
    '末地石': ['end_stone'],
    '南瓜': ['pumpkin'],
    '西瓜': ['melon'],
    '甘蔗': ['sugar_cane'],
    '竹子': ['bamboo'],
    '海带': ['kelp'],
    '仙人掌': ['cactus'],
    '地狱疣': ['nether_wart'],
};

/* 作物 → 成熟所需 age（没有 age 属性的直接整颗收） */
const CROPS = {
    wheat: { max: 7, seed: 'wheat_seeds' },
    carrots: { max: 7, seed: 'carrot' },
    potatoes: { max: 7, seed: 'potato' },
    beetroots: { max: 3, seed: 'beetroot_seeds' },
    nether_wart: { max: 3, seed: 'nether_wart' },
    cocoa: { max: 2, seed: 'cocoa_beans' },
};
// 这些没 age，长出来就能收
const CROPS_NO_AGE = ['pumpkin', 'melon', 'sugar_cane', 'bamboo', 'cactus', 'kelp'];

/* 危险方块：能绕就绕 */
const DAMAGE_BLOCKS = ['lava', 'fire', 'cactus', 'magma_block', 'sweet_berry_bush', 'wither_rose', 'campfire', 'soul_fire'];

/* ========== 运行时 ========== */

let ctx = null;
let pf = null;
let goals = null;
let Movements = null;
let Vec3 = null;
let MC_DATA = null;

/** botName -> task */
const tasks = new Map();
/** inst -> { detach() } 便于停用插件时清干净 */
let tickTimer = null;

/* ---------- 设置读取 ---------- */

const S = {
    get(k) {
        const v = ctx.settings.get(k, undefined);
        return v === undefined ? DEFAULTS[k] : v;
    },
    set(k, v) { return ctx.settings.set(k, v); },
    all() { return { ...DEFAULTS, ...ctx.settings.all() }; },
};

/* ---------- 小工具 ---------- */

const now = () => Date.now();

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function withTimeout(promise, ms, label = '操作') {
    let timer;
    const guard = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${label}超时`)), ms); });
    return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/** 拿当前版本的方块/物品表：优先 bot 自带的 registry，回落到 minecraft-data */
function dataFor(bot) {
    try {
        if (bot.registry && bot.registry.blocksByName && Object.keys(bot.registry.blocksByName).length) return bot.registry;
    } catch (e) { /* 走回落 */ }
    try { return MC_DATA(bot.version); } catch (e) { return null; }
}

function trip(name, fn) {
    try { return fn(); } catch (e) { return null; }
}

/** 按名字/别名解析成方块 id 数组 */
function resolveBlockIds(bot, input) {
    const reg = dataFor(bot);
    if (!reg || !reg.blocksByName) return [];
    const q = String(input || '').trim().toLowerCase().replace(/\s+/g, '_');
    if (!q) return [];

    // 1) 中文别名（支持多个 id，如「钻石矿」同时匹配深层版本）
    if (BLOCK_ALIAS[q]) {
        const ids = BLOCK_ALIAS[q].map(n => trip(n, () => reg.blocksByName[n] && reg.blocksByName[n].id)).filter(v => v != null);
        if (ids.length) return ids;
    }
    // 2) 中文别名里带同义词的
    for (const [alias, names] of Object.entries(BLOCK_ALIAS)) {
        if (input === alias) {
            const ids = names.map(n => trip(n, () => reg.blocksByName[n] && reg.blocksByName[n].id)).filter(v => v != null);
            if (ids.length) return ids;
        }
    }
    // 3) 精确 id
    const exact = trip(q, () => reg.blocksByName[q]);
    if (exact) return [exact.id];
    // 4) 去 minecraft: 前缀再试
    const bare = q.replace(/^minecraft:/, '');
    const bareHit = trip(bare, () => reg.blocksByName[bare]);
    if (bareHit) return [bareHit.id];
    // 5) 模糊包含：石头 -> stone / cobblestone / ...
    const hits = [];
    for (const [name, def] of Object.entries(reg.blocksByName)) {
        if (name.includes(q) || name.includes(bare)) {
            hits.push(def.id);
            if (hits.length >= 24) break;
        }
    }
    return hits;
}

function blockLabel(ids, reg) {
    const names = ids.map(id => {
        for (const [n, d] of Object.entries(reg.blocksByName)) if (d.id === id) return n;
        return '#' + id;
    });
    return names.slice(0, 3).join('/');
}

/** 聊天回复：限流，别把自己刷下线 */
const replyAt = new Map();
function reply(bot, text) {
    if (!S.get('autoReply')) { ctx.log(text, 'info', bot.username); return; }
    const last = replyAt.get(bot.username) || 0;
    const wait = Math.max(0, 900 - (now() - last));
    setTimeout(() => {
        try { bot.chat(text); } catch (e) { /* noop */ }
        replyAt.set(bot.username, now());
    }, wait);
}

function fmt(n, d = 1) { return typeof n === 'number' ? n.toFixed(d) : String(n); }

/* ---------- 任务快照（推给面板） ---------- */

function snapshot(t) {
    const elapsed = Math.round((now() - t.startedAt) / 1000);
    let percent = 0;
    if (t.type === 'mine' && t.want > 0) percent = Math.min(100, Math.round(t.mined / t.want * 100));
    else if (t.phase === 'done') percent = 100;
    else if (t.phase === 'moving') percent = 45;
    return {
        bot: t.name,
        type: t.type,
        phase: t.phase,
        message: t.message,
        percent,
        elapsed,
        target: t.target ? { x: t.target.x, y: t.target.y, z: t.target.z } : null,
        goal: t.goal ? { x: Math.round(t.goal.x), y: Math.round(t.goal.y), z: Math.round(t.goal.z) } : null,
        player: t.player || null,
        block: t.blockLabel || null,
        mined: t.mined || 0,
        want: t.want || 0,
        stuck: t.stuck || 0,
        recalc: t.recalc || 0,
        pathPoints: t.pathLen || 0,
        lastUpdate: t.lastUpdate ? Math.round((now() - t.lastUpdate) / 1000) : 0,
    };
}

function push(t, force) {
    if (!force && now() - (t.lastPushAt || 0) < 700) return;
    t.lastPushAt = now();
    try { ctx.ui.emit('progress', snapshot(t)); } catch (e) { /* noop */ }
}

function emitPath(t, points, status) {
    // 路径点抽稀：3600 个点的路径推过去纯属浪费流量
    const max = 160;
    let pts = points;
    if (pts.length > max) {
        const step = pts.length / max;
        const out = [];
        for (let i = 0; i < max; i++) out.push(pts[Math.floor(i * step)]);
        pts = out;
    }
    t.pathLen = points.length;
    try {
        ctx.ui.emit('path', {
            bot: t.name, points: pts, status: status || '',
            type: t.type, goal: t.goal ? [t.goal.x, t.goal.y, t.goal.z] : null,
        });
    } catch (e) { /* noop */ }
}

/* ---------- Movements：让 pathfinder 敢挖敢跳 ---------- */

function makeMovements(bot) {
    const mv = new Movements(bot);
    const reg = dataFor(bot);
    try {
        mv.allowParkour = !!S.get('allowParkour');
        mv.allowSprinting = !!S.get('allowSprinting');
        mv.canDig = !!S.get('allowDigging');
        mv.allowDigging = !!S.get('allowDigging');
        if (reg) {
            // 基岩之类的碰都别碰
            for (const n of ['bedrock', 'end_portal_frame', 'command_block', 'barrier']) {
                const b = reg.blocksByName[n];
                if (b && mv.blocksCantBreak) mv.blocksCantBreak.add(b.id);
            }
            if (S.get('avoidDamage') && mv.blocksToAvoid) {
                for (const n of DAMAGE_BLOCKS) {
                    const b = reg.blocksByName[n];
                    if (b) mv.blocksToAvoid.add(b.id);
                }
            }
        }
    } catch (e) { /* Movements 属性在不同版本略有差异，能设几个算几个 */ }
    return mv;
}

function ensurePathfinder(bot, t) {
    if (!bot.pathfinder) throw new Error('该假人没有加载寻路插件');
    if (!t.mv) {
        t.mv = makeMovements(bot);
        try { bot.pathfinder.setMovements(t.mv); } catch (e) { /* noop */ }
    }
    try { bot.pathfinder.thinkTimeout = 8000; } catch (e) { /* noop */ }
}

/* ---------- goal 构造 ---------- */

function setGoal(bot, t, goal) {
    if (!goal) {
        try { bot.pathfinder.setGoal(null); } catch (e) { /* noop */ }
        return;
    }
    try { bot.pathfinder.setGoal(goal, true); } catch (e) { /* noop */ }
}

function goalHash(g) {
    try {
        if (g.x != null) return `${g.x}|${g.y}|${g.z}|${g.constructor.name}|${g.range || ''}`;
    } catch (e) { /* noop */ }
    return g && g.constructor ? g.constructor.name : Math.random().toString(36);
}

/* ---------- 相对坐标解析 ---------- */

function parseCoord(raw, base) {
    const s = String(raw).trim();
    if (s === '~' || s === '') return base;
    if (s.startsWith('~')) {
        const off = parseFloat(s.slice(1)) || 0;
        return base + off;
    }
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : null;
}

/* ================= 任务启动器 ================= */

/** 开启新任务（会顶掉旧任务） */
function startTask(bot, inst, type, opts = {}) {
    const old = tasks.get(bot.username);
    if (old) finishTask(bot, old, '被新任务取代');

    const t = {
        name: bot.username,
        bot, inst,
        type,
        phase: 'search',
        message: '准备中',
        startedAt: now(),
        lastUpdate: now(),
        movedTick: 0,
        stuck: 0,
        recalc: 0,
        lastPos: bot.entity ? bot.entity.position.clone() : null,
        black: new Set(),
        pathLen: 0,
        _busy: false,
        ...opts,
    };

    // 让 server 的行为引擎暂时不要抢路径控制权（否则攻击规则会每帧 setGoal(null)）
    try { if (inst) inst._pluginPathfinder = ID; } catch (e) { /* noop */ }

    ensurePathfinder(bot, t);
    bindPathEvents(bot, t);
    tasks.set(bot.username, t);
    push(t, true);
    return t;
}

function finishTask(bot, t, reason, isError) {
    if (!t) return;
    try { bot.pathfinder && bot.pathfinder.setGoal(null); } catch (e) { /* noop */ }
    try { unbindPathEvents(bot, t); } catch (e) { /* noop */ }
    try { if (t.inst) t.inst._pluginPathfinder = null; } catch (e) { /* noop */ }
    if (tasks.get(bot.username) === t) tasks.delete(bot.username);
    t.phase = isError ? 'error' : 'done';
    t.message = reason;
    push(t, true);
    try { ctx.ui.emit('path', { bot: t.name, points: [], status: 'clear' }); } catch (e) { /* noop */ }
}

/* ---------- 路径事件：可视化 + 卡住判定辅助 ---------- */

const pathHandlers = new WeakMap();

function bindPathEvents(bot, t) {
    unbindPathEvents(bot, t);
    const onUpdate = (r) => {
        if (!tasks.get(bot.username) || tasks.get(bot.username) !== t) return;
        t.lastUpdate = now();
        t.pathStatus = r && r.status ? r.status : '';
        if (r && r.path && r.path.length) {
            emitPath(t, r.path.map(p => [p.x, p.y, p.z]), r.status);
            if (r.status === 'noPath' || (r.status === 'timeout' && !r.path.length)) {
                // 当前目标到不了：记下来，换个目标（挖矿/收割场景）
                if (t.current) t.black.add(key(t.current));
                t.current = null;
                t.recalc++;
                t.message = '找不到通往目标的路径，换一个目标';
                if (t.recalc > S.get('maxRecalc')) { finishTask(bot, t, '多次找不到路径，已停止', true); return; }
                push(t, true);
            }
        } else {
            t.pathLen = 0;
        }
        push(t);
    };
    const onReached = () => {
        if (!tasks.get(bot.username) || tasks.get(bot.username) !== t) return;
        t.lastUpdate = now();
        t.reachedAt = now();
        push(t);
    };
    bot.on('path_update', onUpdate);
    bot.on('goal_reached', onReached);
    pathHandlers.set(bot, { onUpdate, onReached, t });
}

function unbindPathEvents(bot, t) {
    const h = pathHandlers.get(bot);
    if (!h) return;
    try { bot.removeListener('path_update', h.onUpdate); } catch (e) { /* noop */ }
    try { bot.removeListener('goal_reached', h.onReached); } catch (e) { /* noop */ }
    pathHandlers.delete(bot);
}

function key(pos) {
    return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

/* ================= 命令：goto ================= */

function cmdGoto(bot, inst, username, args, raw) {
    const a = args.filter(x => x !== '');
    if (a.length < 1) return { ok: false, msg: '用法：#goto <x> <y> <z> 或 #goto <x> <z> 或 #goto <玩家名>' };

    // 只要有一个参数以 ~ 开头，或者第一个参数是纯数字，就按坐标处理；否则当玩家名
    const hasTilde = a.some(s => s.startsWith('~'));
    const firstIsNum = Number.isFinite(Number(a[0]));
    if (!hasTilde && !firstIsNum) {
        const target = findPlayer(bot, a[0]);
        if (!target) return { ok: false, msg: `看不到玩家 ${a[0]}（可能不在附近或已离线）` };
        const t = startTask(bot, inst, 'goto', {
            player: a[0], phase: 'moving',
            message: `正在前往玩家 ${a[0]}`,
        });
        reply(bot, `[Baritone] 出发去追 ${a[0]}`);
        return { ok: true, task: t };
    }

    const base = bot.entity.position;
    let x, y, z;
    if (a.length >= 3) {
        x = parseCoord(a[0], base.x); y = parseCoord(a[1], base.y); z = parseCoord(a[2], base.z);
    } else if (a.length === 2) {
        x = parseCoord(a[0], base.x); y = null; z = parseCoord(a[1], base.z);
    } else {
        return { ok: false, msg: '至少给 x 和 z 两个坐标' };
    }
    if (x == null || z == null) return { ok: false, msg: '坐标解析失败' };

    const t = startTask(bot, inst, 'goto', {
        goal: { x, y: y == null ? Math.round(base.y) : y, z },
        flexY: y == null,
        phase: 'moving',
        message: `前往 (${Math.round(x)}, ${y == null ? '自适应' : Math.round(y)}, ${Math.round(z)})`,
        target: { x, y: y == null ? Math.round(base.y) : y, z },
    });
    setGoal(bot, t, makeGotoGoal(t.goal, t.flexY));
    t.phase = 'moving';
    push(t, true);
    reply(bot, `[Baritone] 前往 ${Math.round(x)}, ${Math.round(z)}`);
    return { ok: true, task: t };
}

function makeGotoGoal(p, flexY) {
    if (flexY || p.y == null) return new goals.GoalNearXZ(Math.floor(p.x), Math.floor(p.z), 1);
    return new goals.GoalNear(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z), 1);
}

function findPlayer(bot, name) {
    const lower = String(name).toLowerCase();
    for (const e of Object.values(bot.entities || {})) {
        if (e.type === 'player' && e.username && e.username.toLowerCase() === lower) return e;
    }
    for (const e of Object.values(bot.entities || {})) {
        if (e.type === 'player' && e.username && e.username.toLowerCase().startsWith(lower)) return e;
    }
    return null;
}

/* ================= 命令：mine ================= */

function cmdMine(bot, inst, username, args) {
    const a = args.filter(x => x !== '');
    if (!a.length) return { ok: false, msg: '用法：#mine <方块名> [数量] [半径]' };

    const reg = dataFor(bot);
    if (!reg) return { ok: false, msg: '拿不到当前版本的方块表' };

    // 从尾巴往前收最多两个整数，分别当作「数量」和「半径」；
    // 剩下的部分合起来当方块名（这样 "deepslate coal ore" 这种带空格的写法也能用）
    const nums = [];
    const words = [];
    for (let i = a.length - 1; i >= 0; i--) {
        if (words.length === 0 && nums.length < 2 && /^\d+$/.test(a[i])) nums.unshift(parseInt(a[i], 10));
        else words.unshift(a[i]);
    }
    let want = 1, radius = S.get('searchRadius');
    if (nums.length === 1) want = nums[0];
    else if (nums.length === 2) { want = nums[0]; radius = nums[1]; }
    if (!Number.isFinite(want) || want < 1) want = 1;
    if (!Number.isFinite(radius) || radius < 4) radius = S.get('searchRadius');
    if (!words.length) return { ok: false, msg: '用法：#mine <方块名> [数量] [半径]' };

    const query = words.join(' ');
    const ids = resolveBlockIds(bot, query);
    if (!ids.length) return { ok: false, msg: `没认出方块「${query}」，试试英文 id，例如 #mine diamond_ore` };

    const t = startTask(bot, inst, 'mine', {
        blockIds: ids,
        blockLabel: blockLabel(ids, reg),
        want: Math.min(want, 4096),
        mined: 0,
        radius: Math.min(radius, 128),
        candidates: [],
        current: null,
        phase: 'search',
        message: `搜索 ${blockLabel(ids, reg)}（目标 ${want} 个）`,
    });
    reply(bot, `[Baritone] 开始挖 ${t.blockLabel}，目标 ${t.want} 个`);
    return { ok: true, task: t };
}

/* ================= 命令：come / follow ================= */

function cmdFollow(bot, inst, username, args) {
    const name = (args[0] || username || '').trim();
    if (!name) return { ok: false, msg: '用法：#come 或 #follow <玩家名>' };
    const ent = findPlayer(bot, name);
    if (!ent) return { ok: false, msg: `看不到玩家 ${name}` };
    const dist = Number.isFinite(Number(args[1])) ? Number(args[1]) : S.get('followDistance');

    const t = startTask(bot, inst, 'follow', {
        player: name, followDist: Math.max(1, dist),
        phase: 'moving', message: `跟随 ${name}（保持 ${dist} 格）`,
    });
    setGoal(bot, t, new goals.GoalFollow(ent, Math.max(1, dist)));
    reply(bot, `[Baritone] 跟上 ${name}`);
    return { ok: true, task: t };
}

/* ================= 命令：farm ================= */

function cmdFarm(bot, inst, username, args) {
    const radius = Number.isFinite(Number(args[0])) ? Number(args[0]) : S.get('searchRadius');
    const t = startTask(bot, inst, 'farm', {
        radius: Math.min(radius, 96),
        harvested: 0,
        phase: 'search',
        message: `搜索半径 ${radius} 内的成熟作物`,
        replant: !!S.get('replant'),
    });
    reply(bot, `[Baritone] 开始收割（半径 ${radius}${t.replant ? '，自动补种' : ''}）`);
    return { ok: true, task: t };
}

/* ================= 命令：stop / status / help ================= */

const HELP_TEXT = [
    '#goto <x> <y> <z> / <x> <z> / <玩家>   自动寻路过去',
    '#mine <方块> [数量] [半径]              挖指定方块',
    '#come                                  跟随你',
    '#follow <玩家> [距离]                  跟随玩家',
    '#farm [半径]                           自动收割成熟作物',
    '#stop / #status / #help                停止 / 进度 / 帮助',
];

function cmdStop(bot) {
    const t = tasks.get(bot.username);
    if (!t) return { ok: false, msg: '当前没有正在进行的任务' };
    finishTask(bot, t, '已手动停止');
    reply(bot, '[Baritone] 已停止');
    return { ok: true, msg: '已停止' };
}

function cmdStatus(bot) {
    const t = tasks.get(bot.username);
    if (!t) return { ok: true, msg: '当前空闲' };
    const s = snapshot(t);
    const parts = [`任务 ${s.type}`, `阶段 ${s.phase}`, `已用 ${s.elapsed}s`];
    if (s.type === 'mine') parts.push(`进度 ${s.mined}/${s.want}`);
    if (s.target) parts.push(`目标 ${s.target.x},${s.target.y},${s.target.z}`);
    if (s.player) parts.push(`目标玩家 ${s.player}`);
    return { ok: true, msg: parts.join(' · ') };
}

/* ================= 命令分发 ================= */

function handleCommand(bot, inst, username, line) {
    const prefix = S.get('prefix') || '#';
    let body = String(line || '').trim();
    if (body.startsWith(prefix)) body = body.slice(prefix.length).trim();
    if (!body) return { ok: false, msg: '空命令' };

    const parts = body.split(/\s+/);
    const cmd = String(parts[0] || '').toLowerCase();
    const args = parts.slice(1);

    switch (cmd) {
        case 'goto': case 'go': case 'g': return cmdGoto(bot, inst, username, args, body);
        case 'mine': case 'm': return cmdMine(bot, inst, username, args);
        case 'come': case 'c': return cmdFollow(bot, inst, username, [username]);
        case 'follow': case 'f': return cmdFollow(bot, inst, username, args);
        case 'farm': return cmdFarm(bot, inst, username, args);
        case 'stop': case 'cancel': case 's': return cmdStop(bot);
        case 'status': case 'st': return cmdStatus(bot);
        case 'help': case 'h': case '?': return { ok: true, msg: HELP_TEXT.join(' | ') };
        default: {
            // 别的插件可能也占用同前缀命令（如 Litematica 的 #build），别抢话。
            // 只有「明显是打错了」才提示 —— 靠编辑距离判断。
            const near = KNOWN.filter(k => Math.abs(k.length - cmd.length) <= 2 && lev(cmd, k) <= 2);
            if (!near.length) return { ok: false, msg: '' };
            return { ok: false, msg: `未知命令 ${cmd}，是不是想输 #${near[0]}？试试 #help` };
        }
    }
}

const KNOWN = ['goto', 'go', 'g', 'mine', 'm', 'come', 'c', 'follow', 'f', 'farm', 'stop', 'cancel', 's', 'status', 'st', 'help', 'h', '?'];

/** 编辑距离（够小的字符串，直接用经典 DP） */
function lev(a, b) {
    const m = a.length, n = b.length;
    if (!m) return n; if (!n) return m;
    const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
    }
    return dp[m][n];
}

function allowed(bot, username) {
    const mode = S.get('mode');
    if (mode === 'none') return false;
    if (mode === 'op') {
        const list = S.get('opList') || [];
        return list.some(n => String(n).toLowerCase() === String(username).toLowerCase());
    }
    return true;
}

function onChat(bot, inst, username, message) {
    try {
        if (!username || username === bot.username) return;
        const prefix = S.get('prefix') || '#';
        const msg = String(message || '').trim();
        if (!msg.startsWith(prefix)) return;
        if (!allowed(bot, username)) {
            ctx.log(`${username} 试图指挥假人但不在管理员名单里（当前模式：${S.get('mode')}）`, 'warn', bot.username);
            return;
        }
        const r = handleCommand(bot, inst, username, msg);
        if (r && r.msg) {
            if (!r.ok) reply(bot, `[Baritone] ${r.msg}`);
            ctx.log(`${username}: ${msg} → ${r.msg}`, r.ok ? 'ok' : 'warn', bot.username);
        }
    } catch (e) {
        ctx.log(`处理聊天命令异常：${e.message}`, 'error', bot.username);
    }
}

/* ================= 主循环：推进任务 ================= */

function tick() {
    const timeoutMs = Number(S.get('taskTimeout')) * 1000;
    for (const t of [...tasks.values()]) {
        try {
            const bot = t.bot;
            if (!bot || !bot.entity || t.inst.status !== 'online') {
                finishTask(t.bot || bot, t, '假人已离线', true);
                continue;
            }
            if (timeoutMs > 0 && now() - t.startedAt > timeoutMs) {
                finishTask(bot, t, `任务超时（${S.get('taskTimeout')}s）`, true);
                reply(bot, '[Baritone] 任务超时，已停止');
                continue;
            }
            stuckCheck(t);
            switch (t.type) {
                case 'goto': stepGoto(t); break;
                case 'mine': stepMine(t); break;
                case 'follow': stepFollow(t); break;
                case 'farm': stepFarm(t); break;
            }
            push(t);
        } catch (e) {
            try { ctx.log(`任务推进异常：${e.message}`, 'error', t.name); } catch (_) { /* noop */ }
        }
    }
}

/** 卡住检测：位置长时间不动就重算路径，还不行就侧跳/放弃 */
function stuckCheck(t) {
    const bot = t.bot;
    if (t._busy) return;                       // 正在挖/放，不算卡住
    const pos = bot.entity.position;
    const moved = t.lastPos ? pos.distanceTo(t.lastPos) : 1;
    if (moved < 0.35) {
        t.stuck++;
        if (t.stuck === 4) {
            // 轻微挣扎一下：跳 + 往前顶一下，很多「卡住」是卡在地毯边缘/半砖上
            try {
                bot.setControlState('jump', true);
                bot.setControlState('forward', true);
                setTimeout(() => {
                    try { bot.clearControlStates(); } catch (e) { /* noop */ }
                }, 350);
            } catch (e) { /* noop */ }
            t.message = '疑似卡住，尝试挣脱';
        }
        if (t.stuck >= 8 && t.stuck % 6 === 2) {
            t.recalc++;
            if (t.recalc > S.get('maxRecalc')) {
                finishTask(bot, t, '反复卡住，已放弃', true);
                reply(bot, '[Baritone] 反复卡住，先停了');
                return;
            }
            t.message = `卡住重算路径（第 ${t.recalc} 次）`;
            restateGoal(t);
        }
    } else {
        if (t.stuck > 8) t.recalc = Math.max(0, t.recalc - 1);
        t.stuck = 0;
        t.lastPos = pos.clone();
    }
}

/** 把当前目标重新下发一遍（pathfinder 内部会因为 Fog of War / 地形变化丢弃路径） */
function restateGoal(t) {
    const bot = t.bot;
    if (!bot.pathfinder) return;
    try { bot.pathfinder.setGoal(null); } catch (e) { /* noop */ }
    if (t.type === 'follow') {
        const ent = findPlayer(bot, t.player);
        if (ent) try { bot.pathfinder.setGoal(new goals.GoalFollow(ent, t.followDist), true); } catch (e) { /* noop */ }
    } else if (t.goal) {
        try { bot.pathfinder.setGoal(makeGotoGoal(t.goal, t.flexY), true); } catch (e) { /* noop */ }
    } else if (t.current) {
        const b = t.current;
        try { bot.pathfinder.setGoal(new goals.GoalGetToBlock(b.x, b.y, b.z), true); } catch (e) { /* noop */ }
    }
}

/* ---------- goto ---------- */

function stepGoto(t) {
    const bot = t.bot;
    if (t._busy) return;

    if (t.player) {
        // 目标是玩家：位置会变，持续刷新 goal
        const ent = findPlayer(bot, t.player);
        if (!ent) { t.phase = 'waiting'; t.message = `等待玩家 ${t.player} 出现`; return; }
        const p = ent.position;
        const d = bot.entity.position.distanceTo(p);
        if (d <= 2.5) {
            finishTask(bot, t, `已到达玩家 ${t.player} 附近`);
            reply(bot, `[Baritone] 已到达 ${t.player} 附近`);
            return;
        }
        t.goal = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
        t.flexY = true;
        t.target = t.goal;
        t.phase = 'moving';
        t.message = `追向 ${t.player}（还差 ${d.toFixed(0)} 米）`;
        try { bot.pathfinder.setGoal(makeGotoGoal(t.goal, true), true); } catch (e) { /* noop */ }
        return;
    }

    const g = t.goal;
    if (!g) { finishTask(bot, t, '任务缺少目标', true); return; }
    const p = bot.entity.position;
    const dx = p.x - (g.x + 0.5), dz = p.z - (g.z + 0.5);
    const dy = t.flexY ? 0 : p.y - (g.y + 0.5);
    const dist = Math.hypot(dx, dz, dy);
    t.lastDist = dist;
    t.phase = 'moving';
    t.message = `还差 ${dist.toFixed(1)} 米`;
    if (dist <= 2.2) {
        finishTask(bot, t, '已到达目标位置');
        reply(bot, '[Baritone] 到了');
        return;
    }
    // 每隔一段时间补一次 goal：pathfinder 会因为区块卸载等原因把 goal 吃掉
    if (!bot.pathfinder.isMoving() && now() - (t.lastApplyAt || 0) > 1200) {
        t.lastApplyAt = now();
        setGoal(bot, t, makeGotoGoal(g, t.flexY));
    }
}

/* ---------- follow ---------- */

function stepFollow(t) {
    const bot = t.bot;
    if (t._busy) return;
    const ent = findPlayer(bot, t.player);
    if (!ent) { t.phase = 'waiting'; t.message = `等待玩家 ${t.player}`; return; }
    const d = bot.entity.position.distanceTo(ent.position);
    t.phase = d <= (t.followDist + 1.5) ? 'following' : 'moving';
    t.message = `跟随 ${t.player}（${d.toFixed(1)} 米）`;
    if (!bot.pathfinder.isMoving() && now() - (t.lastApplyAt || 0) > 1500) {
        t.lastApplyAt = now();
        try { bot.pathfinder.setGoal(new goals.GoalFollow(ent, t.followDist), true); } catch (e) { /* noop */ }
    }
}

/* ---------- mine ---------- */

function stepMine(t) {
    const bot = t.bot;
    if (t._busy) return;

    if (t.mined >= t.want) {
        finishTask(bot, t, `挖完 ${t.mined} 个 ${t.blockLabel}`);
        reply(bot, `[Baritone] 挖完了 ${t.mined} 个 ${t.blockLabel}`);
        return;
    }

    // 1) 当前目标还在吗
    if (t.current) {
        const b = bot.blockAt(new Vec3(t.current.x, t.current.y, t.current.z));
        if (!b || !t.blockIds.includes(b.type)) {
            // 方块没了 → 大概率是挖掉了（也可能是被别人挖了，反正计数）
            t.mined++;
            t.current = null;
            t.message = `进度 ${t.mined}/${t.want}`;
            push(t, true);
            return;
        }
        return digTarget(t, b);
    }

    // 2) 找下一个目标
    t.phase = 'search';
    const next = pickNextBlock(t);
    if (!next) {
        if (t.mined) {
            finishTask(bot, t, `附近找不到更多 ${t.blockLabel} 了，共挖了 ${t.mined} 个`);
        } else {
            finishTask(bot, t, `半径 ${t.radius} 内没有找到 ${t.blockLabel}`, true);
        }
        reply(bot, `[Baritone] 找不到更多 ${t.blockLabel}`);
        return;
    }
    t.current = { x: next.x, y: next.y, z: next.z };
    t.target = { x: next.x, y: next.y, z: next.z };
    t.goal = null;
    setGoal(bot, t, new goals.GoalGetToBlock(next.x, next.y, next.z));
    t.phase = 'moving';
    t.message = `前往 ${next.x},${next.y},${next.z}（进度 ${t.mined}/${t.want}）`;
    push(t, true);
}

function pickNextBlock(t) {
    const bot = t.bot;
    if (!t.candidates || !t.candidates.length) {
        const list = trip('find', () => bot.findBlocks({
            point: bot.entity.position,
            matching: t.blockIds,
            maxDistance: t.radius,
            count: 64,
        })) || [];
        // 按到脚下的距离排序，先近后远
        const me = bot.entity.position;
        t.candidates = list
            .filter(p => !t.black.has(key(p)))
            .map(p => ({ x: p.x, y: p.y, z: p.z, d: me.distanceTo(new Vec3(p.x + 0.5, p.y + 0.5, p.z + 0.5)) }))
            .sort((a, b) => a.d - b.d);
    }
    while (t.candidates.length) {
        const c = t.candidates.shift();
        if (t.black.has(key(c))) continue;
        return c;
    }
    return null;
}

function digTarget(t, block) {
    const bot = t.bot;
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const center = block.position.offset(0.5, 0.5, 0.5);
    const d = eye.distanceTo(center);

    if (d > 4.6) {
        t.phase = 'moving';
        t.message = `靠近中（${d.toFixed(1)} 米）`;
        if (!bot.pathfinder.isMoving() && now() - (t.lastApplyAt || 0) > 1500) {
            t.lastApplyAt = now();
            setGoal(bot, t, new goals.GoalGetToBlock(block.position.x, block.position.y, block.position.z));
        }
        return;
    }

    t._busy = true;
    t.phase = 'digging';
    t.message = `正在挖 ${t.blockLabel}`;
    push(t, true);

    (async () => {
        try {
            setGoal(bot, t, null);
            await equipTool(bot, block);
            await withTimeout(bot.dig(block), 20000, '挖掘');
            t.mined++;
            t.message = `进度 ${t.mined}/${t.want}`;
        } catch (e) {
            try { bot.stopDigging(); } catch (_) { /* noop */ }
            t.black.add(key(block.position));
            t.current = null;
            t.message = `挖不动（${e.message}），换目标`;
        } finally {
            t._busy = false;
            t.lastPos = bot.entity ? bot.entity.position.clone() : null;
            t.stuck = 0;
            push(t, true);
        }
    })();
}

async function equipTool(bot, block) {
    try {
        const best = bot.pathfinder && bot.pathfinder.bestHarvestTool ? bot.pathfinder.bestHarvestTool(block) : null;
        if (best) await bot.equip(best, 'hand');
    } catch (e) { /* 没工具也能挖，只是慢 */ }
}

/* ---------- farm ---------- */

function stepFarm(t) {
    const bot = t.bot;
    if (t._busy) return;

    if (!t.candidates || !t.candidates.length) {
        if (now() - (t.lastScanAt || 0) < 1500) return;   // 别拿全区域扫描当心跳
        t.lastScanAt = now();
        const list = scanCrops(t);
        if (!list.length) {
            const msg = t.harvested ? `作物收完了，共 ${t.harvested} 个` : `半径 ${t.radius} 内没有成熟作物`;
            finishTask(bot, t, msg, !t.harvested);
            reply(bot, `[Baritone] ${msg}`);
            return;
        }
        t.candidates = list;
        t.message = `发现 ${list.length} 个可收的，共已收 ${t.harvested} 个`;
        push(t, true);
    }

    const next = t.candidates.shift();
    if (!next) return;
    const b = bot.blockAt(new Vec3(next.x, next.y, next.z));
    if (!b || !isHarvestable(b, next.name)) return;   // 被别人收了 / 还没熟，跳过

    const eye = bot.entity.position.offset(0, 1.62, 0);
    const center = b.position.offset(0.5, 0.5, 0.5);
    const d = eye.distanceTo(center);

    t.target = { x: next.x, y: next.y, z: next.z };
    if (d > 4.6) {
        t.phase = 'moving';
        t.message = `走向作物（${d.toFixed(1)} 米）`;
        t.pending = next;
        if (!bot.pathfinder.isMoving() && now() - (t.lastApplyAt || 0) > 1500) {
            t.lastApplyAt = now();
            setGoal(bot, t, new goals.GoalGetToBlock(next.x, next.y, next.z));
        }
        t.candidates.unshift(next);   // 放回队首，下一次 tick 再试
        return;
    }

    t._busy = true;
    t.phase = 'harvesting';
    t.message = `收割 ${next.name}`;
    push(t, true);

    (async () => {
        try {
            setGoal(bot, t, null);
            await equipTool(bot, b);
            const below = bot.blockAt(b.position.offset(0, -1, 0));
            const belowName = below ? below.name : null;
            await withTimeout(bot.dig(b), 15000, '收割');
            t.harvested++;
            if (t.replant && below) await replant(bot, next.name, below, belowName);
            t.message = `已收 ${t.harvested} 个`;
        } catch (e) {
            try { bot.stopDigging(); } catch (_) { /* noop */ }
            t.message = `跳过一个（${e.message}）`;
        } finally {
            t._busy = false;
            t.pending = null;
            t.lastPos = bot.entity ? bot.entity.position.clone() : null;
            t.stuck = 0;
            push(t, true);
        }
    })();
}

function scanCrops(t) {
    const bot = t.bot;
    const reg = dataFor(bot);
    if (!reg || !reg.blocksByName) return [];
    const names = [...Object.keys(CROPS), ...CROPS_NO_AGE];
    const ids = names.map(n => trip(n, () => reg.blocksByName[n] && reg.blocksByName[n].id)).filter(v => v != null);
    if (!ids.length) return [];

    const found = trip('find', () => bot.findBlocks({
        point: bot.entity.position,
        matching: ids,
        maxDistance: Math.min(t.radius, 64),
        count: 120,
    })) || [];

    const me = bot.entity.position;
    const out = [];
    for (const p of found) {
        const b = bot.blockAt(p);
        if (!b) continue;
        const def = CROPS[b.name];
        if (def) {
            const props = b._properties || b.properties || {};
            const age = Number(props.age != null ? props.age : props.stage);
            if (Number.isFinite(age) && age < def.max) continue;   // 还没熟
            out.push({ x: p.x, y: p.y, z: p.z, name: b.name, seed: def.seed });
        } else if (CROPS_NO_AGE.includes(b.name)) {
            // 甘蔗/竹子/海带：只收第二节以上，别把根拔了
            if (['sugar_cane', 'bamboo', 'cactus', 'kelp'].includes(b.name)) {
                const under = bot.blockAt(new Vec3(p.x, p.y - 1, p.z));
                if (!under || under.name !== b.name) continue;
            }
            out.push({ x: p.x, y: p.y, z: p.z, name: b.name, seed: null });
        }
    }
    return out.sort((a, b2) => {
        const da = Math.hypot(a.x + 0.5 - me.x, a.y - me.y, a.z + 0.5 - me.z);
        const db = Math.hypot(b2.x + 0.5 - me.x, b2.y - me.y, b2.z + 0.5 - me.z);
        return da - db;
    });
}

function isHarvestable(b, name) {
    if (!b || b.name !== name) return false;
    const def = CROPS[b.name];
    if (def) {
        const props = b._properties || b.properties || {};
        const age = Number(props.age != null ? props.age : props.stage);
        return !Number.isFinite(age) || age >= def.max;
    }
    return true;
}

async function replant(bot, cropName, belowBlock, belowName) {
    if (!belowName || !['farmland', 'dirt', 'coarse_dirt', 'grass_block', 'soul_sand'].includes(belowName)) return;
    const def = CROPS[cropName];
    if (!def || !def.seed) return;
    try {
        const seedItem = bot.inventory.items().find(it => it.name === def.seed);
        if (!seedItem) return;
        await bot.equip(seedItem, 'hand');
        await bot.placeBlock(belowBlock, new Vec3(0, 1, 0));
    } catch (e) { /* 补种失败不影响收割，跳过 */ }
}

/* ================= 面板接口 ================= */

function statusAll() {
    const list = ctx.bots().filter(b => b.status === 'online');
    return {
        ok: true,
        bots: list.map(b => b.name),
        busy: list.map(b => b.name).filter(n => tasks.has(n)),
        tasks: [...tasks.values()].map(snapshot),
        settings: S.all(),
        defaults: DEFAULTS,
    };
}

function panelApi() {
    return {
        'status': async () => statusAll(),
        'run': async (args) => {
            const name = String(args.bot || '').trim();
            const cmd = String(args.cmd || '').trim();
            if (!name) throw new Error('先选一个假人');
            if (!cmd) throw new Error('先填命令');
            const target = ctx.getBot(name);
            if (!target) throw new Error(`假人 ${name} 不存在或已离线`);
            const r = handleCommand(target.bot, target.inst, null, cmd);
            if (!r || !r.ok) throw new Error((r && r.msg) || '命令执行失败');
            return { ok: true, msg: r.msg, task: r.task ? snapshot(r.task) : null };
        },
        'stop': async (args) => {
            const name = String(args.bot || '').trim();
            if (!name) throw new Error('先选一个假人');
            const target = ctx.getBot(name);
            if (!target) throw new Error(`假人 ${name} 已离线`);
            const r = cmdStop(target.bot);
            return { ok: r.ok, msg: r.msg };
        },
        'set-settings': async (args) => {
            const patch = args.settings || args;
            const next = {};
            for (const [k, v] of Object.entries(patch)) {
                if (k in DEFAULTS) next[k] = v;
            }
            ctx.settings.set(next);
            // 让已在线假人立刻用新参数重建 Movements
            for (const t of tasks.values()) {
                t.mv = null;
                if (t.bot && t.bot.pathfinder) ensurePathfinder(t.bot, t);
            }
            return { ok: true, settings: S.all() };
        },
        'blocks': async (args) => {
            const q = String(args.q || '').trim();
            const target = ctx.getBot(String(args.bot || '').trim()) || ctx.bots().find(b => b.status === 'online');
            if (!target) return { ok: true, list: [] };
            const reg = dataFor(target.bot);
            if (!reg) return { ok: true, list: [] };
            const names = Object.keys(reg.blocksByName);
            const hits = names.filter(n => n.includes(q.toLowerCase())).slice(0, 60);
            return { ok: true, list: hits };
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
    MC_DATA = c.require('minecraft-data');

    /* REST */
    if (c.router) {
        c.router.get('/status', (req, res) => res.json(statusAll()));
        c.router.post('/run', async (req, res) => {
            try {
                const name = String(req.body.bot || '').trim();
                const cmd = String(req.body.cmd || '').trim();
                const target = ctx.getBot(name);
                if (!target) return res.json({ ok: false, error: `假人 ${name} 不存在或已离线` });
                const r = handleCommand(target.bot, target.inst, null, cmd);
                res.json({ ok: !!(r && r.ok), msg: r && r.msg, task: r && r.task ? snapshot(r.task) : null });
            } catch (e) { res.json({ ok: false, error: e.message }); }
        });
        c.router.post('/stop', (req, res) => {
            try {
                const target = ctx.getBot(String(req.body.bot || '').trim());
                if (!target) return res.json({ ok: false, error: '假人不存在或已离线' });
                res.json(cmdStop(target.bot));
            } catch (e) { res.json({ ok: false, error: e.message }); }
        });
        c.router.get('/panel', (req, res) => res.json(PANEL));
    }

    /* 面板调用 */
    for (const [action, fn] of Object.entries(panelApi())) c.ui.onCall(action, fn);

    /* 每个上线的假人都注册聊天命令 */
    c.onBot((bot, inst) => {
        const seen = new Map();   // 同一句话可能经多个通道各到一次，做 1.5s 去重
        const handler = (username, message) => {
            const k = `${username}|${String(message).trim()}`;
            const last = seen.get(k) || 0;
            if (now() - last < 1500) return;
            seen.set(k, now());
            onChat(bot, inst, username, message);
        };
        bot.on('chat', handler);

        ctx.log('已接管聊天命令：#goto #mine #come #follow #farm #stop #status #help', 'ok', bot.username);
        return () => {
            try { bot.removeListener('chat', handler); } catch (e) { /* noop */ }
            const t = tasks.get(bot.username);
            if (t) finishTask(bot, t, '假人下线，任务已结束', true);
        };
    });

    tickTimer = c.setInterval(tick, 250);

    return function unregister() {
        for (const [name, t] of [...tasks.entries()]) {
            try { finishTask(t.bot, t, '插件已停用'); } catch (e) { /* noop */ }
        }
        tasks.clear();
        if (tickTimer) c.clearTimer(tickTimer);
    };
}

module.exports = {
    id: ID,
    name: 'Baritone',
    version: '1.0.0',
    description: '自动寻路 / 挖矿 / 跟随 / 收割：#goto #mine #come #follow #farm #stop',
    author: 'mfpm',
    apiVersion: 1,
    panel: true,
    register,
};

/* ================= 面板 UI（自带，前端插件页动态加载） ================= */

const PANEL = {
    html: `
<div class="plug-card">
  <div class="plug-row">
    <label class="plug-lb" data-t="baritone.bot">假人</label>
    <select id="btBot" class="plug-sel"></select>
    <button class="plug-btn danger" id="btStop" data-t="baritone.stop">停止</button>
  </div>

  <div class="plug-row">
    <input id="btCmd" class="plug-in" placeholder="#goto 100 64 -200" data-t-ph="baritone.cmdPh" list="btBlocks">
    <datalist id="btBlocks"></datalist>
    <button class="plug-btn primary" id="btRun" data-t="baritone.run">执行</button>
  </div>

  <div class="plug-row wrap" id="btQuick">
    <button class="plug-btn sm" data-cmd="#goto " data-t="baritone.qGoto">前往坐标</button>
    <button class="plug-btn sm" data-cmd="#mine " data-t="baritone.qMine">挖方块</button>
    <button class="plug-btn sm" data-cmd="#come" data-t="baritone.qCome">来我这</button>
    <button class="plug-btn sm" data-cmd="#follow " data-t="baritone.qFollow">跟随</button>
    <button class="plug-btn sm" data-cmd="#farm" data-t="baritone.qFarm">自动收割</button>
    <button class="plug-btn sm" data-cmd="#status" data-t="baritone.qStatus">查看进度</button>
    <button class="plug-btn sm" data-cmd="#help" data-t="baritone.qHelp">命令帮助</button>
  </div>

  <div class="bt-prog-wrap">
    <div class="bt-prog-head">
      <span id="btPhase" data-t="baritone.idle">空闲</span>
      <span id="btElapsed" class="dim">—</span>
    </div>
    <div class="bt-bar"><div class="bt-bar-in" id="btBar" style="width:0%"></div></div>
    <div class="bt-meta" id="btMeta"></div>
  </div>

  <details class="plug-details">
    <summary data-t="baritone.settings">设置</summary>
    <div class="plug-row">
      <label class="plug-lb" data-t="baritone.mode">命令权限</label>
      <select id="btMode" class="plug-sel">
        <option value="all" data-t="baritone.modeAll">所有人可用</option>
        <option value="op" data-t="baritone.modeOp">仅管理员</option>
        <option value="none" data-t="baritone.modeNone">仅面板</option>
      </select>
    </div>
    <div class="plug-row">
      <label class="plug-lb" data-t="baritone.opList">管理员</label>
      <input id="btOps" class="plug-in" placeholder="玩家1, 玩家2（英文逗号分隔）" data-t-ph="baritone.opPh">
    </div>
    <div class="plug-row wrap">
      <label class="plug-chk"><input type="checkbox" id="btDig"> <span data-t="baritone.allowDig">允许挖开挡路方块</span></label>
      <label class="plug-chk"><input type="checkbox" id="btParkour"> <span data-t="baritone.allowParkour">允许跳跃攀爬</span></label>
      <label class="plug-chk"><input type="checkbox" id="btAvoid"> <span data-t="baritone.avoid">绕开岩浆/仙人掌</span></label>
      <label class="plug-chk"><input type="checkbox" id="btReply"> <span data-t="baritone.reply">在聊天里回报</span></label>
      <label class="plug-chk"><input type="checkbox" id="btReplant"> <span data-t="baritone.replant">收割后自动补种</span></label>
    </div>
    <div class="plug-row">
      <label class="plug-lb" data-t="baritone.radius">搜索半径</label>
      <input id="btRadius" class="plug-in n" type="number" min="8" max="128">
      <label class="plug-lb" data-t="baritone.timeout">超时(秒)</label>
      <input id="btTimeout" class="plug-in n" type="number" min="10" max="3600">
    </div>
    <div class="plug-row"><button class="plug-btn primary" id="btSave" data-t="baritone.save">保存设置</button></div>
  </details>

  <details class="plug-details">
    <summary data-t="baritone.help">命令一览</summary>
    <table class="bt-help">
      <tr><td>#goto x y z</td><td data-t="baritone.h1">走到坐标，支持 ~ 相对坐标</td></tr>
      <tr><td>#goto x z</td><td data-t="baritone.h2">不指定高度，自动找落脚点</td></tr>
      <tr><td>#goto 玩家名</td><td data-t="baritone.h3">追着玩家跑</td></tr>
      <tr><td>#mine 方块 [数量] [半径]</td><td data-t="baritone.h4">挖指定方块，支持中文别名（钻石矿/铁矿）</td></tr>
      <tr><td>#come / #follow 玩家 [距离]</td><td data-t="baritone.h5">跟随，默认保持 3 格</td></tr>
      <tr><td>#farm [半径]</td><td data-t="baritone.h6">自动收割成熟作物并可补种</td></tr>
      <tr><td>#stop / #status / #help</td><td data-t="baritone.h7">停止 / 进度 / 帮助</td></tr>
    </table>
  </details>
</div>`,
    js: `
(function(){
  var root = document.getElementById('btRoot');
  if(!root) return;
  var P = window.PluginPanel;
  if(!P){ root.innerHTML = '<div class="plug-empty">面板容器未就绪</div>'; return; }

  var botSel = P.$('#btBot'), cmdIn = P.$('#btCmd');
  var phaseEl = P.$('#btPhase'), elapsedEl = P.$('#btElapsed');
  var barEl = P.$('#btBar'), metaEl = P.$('#btMeta');
  var lastTask = null;

  function curBot(){ return botSel ? botSel.value : ''; }

  async function refresh(){
    var st = await P.call('baritone','status');
    P.fillBots(P.$('#btBot'), st.bots, curBot());
    var name = curBot();
    var t = (st.tasks||[]).filter(function(x){ return x.bot === name; })[0];
    render(t);
    renderSettings(st.settings);
  }

  function render(t){
    lastTask = t || null;
    if(!t){
      if(phaseEl) phaseEl.textContent = P.t('baritone.idle','空闲');
      if(elapsedEl) elapsedEl.textContent = '';
      if(barEl) barEl.style.width = '0%';
      if(metaEl) metaEl.textContent = '';
      return;
    }
    var TYPE = {goto:'前往',mine:'挖矿',follow:'跟随',farm:'收割'};
    var PHASE = {search:'搜索中',moving:'移动中',digging:'挖掘中',harvesting:'收割中',waiting:'等待中',following:'跟居中',done:'完成',error:'出错'};
    if(phaseEl) phaseEl.textContent = (TYPE[t.type]||t.type) + ' · ' + (PHASE[t.phase]||t.phase) + (t.block ? ' · ' + t.block : '');
    if(elapsedEl) elapsedEl.textContent = t.elapsed + 's';
    if(barEl) barEl.style.width = t.percent + '%';
    var parts = [];
    parts.push(t.message || '');
    if(t.want) parts.push(P.t('baritone.progress','进度') + ' ' + t.mined + '/' + t.want);
    if(t.target) parts.push(P.t('baritone.target','目标') + ' ' + t.target.x + ',' + t.target.y + ',' + t.target.z);
    if(t.player) parts.push(P.t('baritone.player','玩家') + ' ' + t.player);
    if(t.stuck) parts.push(P.t('baritone.stuck','卡顿计数') + ' ' + t.stuck);
    if(t.pathPoints) parts.push(P.t('baritone.pathPts','路径点') + ' ' + t.pathPoints);
    if(metaEl) metaEl.textContent = parts.join(' · ');
  }

  function renderSettings(s){
    if(!s) return;
    P.setVal('#btMode', s.mode);
    P.setVal('#btOps', (s.opList||[]).join(', '));
    P.setCheck('#btDig', s.allowDigging);
    P.setCheck('#btParkour', s.allowParkour);
    P.setCheck('#btAvoid', s.avoidDamage);
    P.setCheck('#btReply', s.autoReply);
    P.setCheck('#btReplant', s.replant);
    P.setVal('#btRadius', s.searchRadius);
    P.setVal('#btTimeout', s.taskTimeout);
  }

  async function run(cmd, silent){
    var name = curBot();
    if(!name){ P.toast(P.t('baritone.pickBot','先选一个假人'), true); return; }
    try{
      var r = await P.call('baritone','run',{bot:name, cmd:cmd});
      if(!silent) P.toast(r.msg || P.t('baritone.sent','已下发'));
      refresh();
    }catch(e){
      P.toast(e.message || String(e), true);
    }
  }

  async function loadBlocks(){
    try{
      var r = await P.call('baritone','blocks',{bot:curBot(), q:''});
      var dl = P.$('#btBlocks');
      if(dl && r.list){ dl.innerHTML = r.list.map(function(n){ return '<option value="'+n+'"></option>'; }).join(''); }
    }catch(e){}
  }

  P.root().querySelectorAll('[data-cmd]').forEach(function(btn){
    btn.addEventListener('click', function(){
      var cmd = btn.getAttribute('data-cmd') || '';
      if(cmd.indexOf(' ') === cmd.length-1){ cmdIn.value = cmd; cmdIn.focus(); return; }
      run(cmd);
    });
  });
  P.$('#btRun') && P.$('#btRun').addEventListener('click', function(){ run((cmdIn.value||'').trim()); });
  cmdIn && cmdIn.addEventListener('keydown', function(e){ if(e.key === 'Enter') run((cmdIn.value||'').trim()); });
  P.$('#btStop') && P.$('#btStop').addEventListener('click', async function(){
    try{ await P.call('baritone','stop',{bot:curBot()}); P.toast(P.t('baritone.stopped','已停止')); refresh(); }
    catch(e){ P.toast(e.message||String(e), true); }
  });
  P.$('#btSave') && P.$('#btSave').addEventListener('click', async function(){
    try{
      await P.call('baritone','set-settings',{
        settings:{
          mode: P.getVal('#btMode'),
          opList: String(P.getVal('#btOps')||'').split(/[,，\\s]+/).filter(Boolean),
          allowDigging: P.getCheck('#btDig'),
          allowParkour: P.getCheck('#btParkour'),
          avoidDamage: P.getCheck('#btAvoid'),
          autoReply: P.getCheck('#btReply'),
          replant: P.getCheck('#btReplant'),
          searchRadius: Number(P.getVal('#btRadius'))||48,
          taskTimeout: Number(P.getVal('#btTimeout'))||300
        }
      });
      P.toast(P.t('baritone.saved','已保存'));
    }catch(e){ P.toast(e.message||String(e), true); }
  });

  P.on('baritone','progress', function(d){ if(!d || d.bot === curBot()) render(d); });
  P.followBots(function(){ refresh(); });
  refresh();
  loadBlocks();
})();`,
    i18n: {
        zh: {
            'baritone.bot': '假人', 'baritone.stop': '停止', 'baritone.run': '执行',
            'baritone.cmdPh': '#goto 100 64 -200', 'baritone.qGoto': '前往坐标', 'baritone.qMine': '挖方块',
            'baritone.qCome': '来我这', 'baritone.qFollow': '跟随', 'baritone.qFarm': '自动收割',
            'baritone.qStatus': '查看进度', 'baritone.qHelp': '命令帮助', 'baritone.idle': '空闲',
            'baritone.settings': '设置', 'baritone.mode': '命令权限', 'baritone.modeAll': '所有人可用',
            'baritone.modeOp': '仅管理员', 'baritone.modeNone': '仅面板', 'baritone.opList': '管理员',
            'baritone.opPh': '玩家1, 玩家2（英文逗号分隔）', 'baritone.allowDig': '允许挖开挡路方块',
            'baritone.allowParkour': '允许跳跃攀爬', 'baritone.avoid': '绕开岩浆/仙人掌',
            'baritone.reply': '在聊天里回报', 'baritone.replant': '收割后自动补种',
            'baritone.radius': '搜索半径', 'baritone.timeout': '超时(秒)', 'baritone.save': '保存设置',
            'baritone.help': '命令一览', 'baritone.h1': '走到坐标，支持 ~ 相对坐标',
            'baritone.h2': '不指定高度，自动找落脚点', 'baritone.h3': '追着玩家跑',
            'baritone.h4': '挖指定方块，支持中文别名（钻石矿/铁矿）', 'baritone.h5': '跟随，默认保持 3 格',
            'baritone.h6': '自动收割成熟作物并可补种', 'baritone.h7': '停止 / 进度 / 帮助',
            'baritone.progress': '进度', 'baritone.target': '目标', 'baritone.player': '玩家',
            'baritone.stuck': '卡顿计数', 'baritone.pathPts': '路径点', 'baritone.pickBot': '先选一个假人',
            'baritone.sent': '已下发', 'baritone.stopped': '已停止', 'baritone.saved': '已保存',
        },
        en: {
            'baritone.bot': 'Bot', 'baritone.stop': 'Stop', 'baritone.run': 'Run',
            'baritone.cmdPh': '#goto 100 64 -200', 'baritone.qGoto': 'Goto coords', 'baritone.qMine': 'Mine block',
            'baritone.qCome': 'Come here', 'baritone.qFollow': 'Follow', 'baritone.qFarm': 'Auto farm',
            'baritone.qStatus': 'Status', 'baritone.qHelp': 'Commands', 'baritone.idle': 'Idle',
            'baritone.settings': 'Settings', 'baritone.mode': 'Command permission', 'baritone.modeAll': 'Everyone',
            'baritone.modeOp': 'Admins only', 'baritone.modeNone': 'Panel only', 'baritone.opList': 'Admins',
            'baritone.opPh': 'player1, player2 (comma separated)', 'baritone.allowDig': 'Allow digging through blocks',
            'baritone.allowParkour': 'Allow parkour', 'baritone.avoid': 'Avoid lava / cactus',
            'baritone.reply': 'Report in chat', 'baritone.replant': 'Replant after harvest',
            'baritone.radius': 'Search radius', 'baritone.timeout': 'Timeout (sec)', 'baritone.save': 'Save settings',
            'baritone.help': 'Command list', 'baritone.h1': 'Walk to coords, supports ~ relative',
            'baritone.h2': 'Auto height when Y omitted', 'baritone.h3': 'Chase a player',
            'baritone.h4': 'Mine blocks, Chinese aliases supported', 'baritone.h5': 'Follow, keep 3 blocks by default',
            'baritone.h6': 'Harvest mature crops and replant', 'baritone.h7': 'Stop / status / help',
            'baritone.progress': 'Progress', 'baritone.target': 'Target', 'baritone.player': 'Player',
            'baritone.stuck': 'Stuck count', 'baritone.pathPts': 'Path points', 'baritone.pickBot': 'Pick a bot first',
            'baritone.sent': 'Sent', 'baritone.stopped': 'Stopped', 'baritone.saved': 'Saved',
        },
    },
};
