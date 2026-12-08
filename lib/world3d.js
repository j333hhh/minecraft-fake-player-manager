'use strict';
/**
 * mfpm · 3D 视图服务端桥接（OpusMC 渲染层）
 * ---------------------------------------------------------------------------
 * 这份模块是「假人第一人称 3D 视图」的服务端权威数据源：
 *   - 从 mineflayer 的 bot.world 读取假人真正看到的区块，编码成 16x16x16 section
 *     的调色板 + RLE，按需推给浏览器里的 WebGL2 渲染器；
 *   - 定时推假人自身状态（坐标 / 视角 / 生命 / 饥饿 / 快捷栏 / 游戏时间）；
 *   - 定时推周围实体（玩家 / 生物 / 掉落物），供渲染层绘制生物模型；
 *   - 接收浏览器发来的 MC 交互，映射为 mineflayer 控制 API。
 *
 * 浏览器端不做任何本地地形生成 / 物理 / 生物 AI，一切以这里的数据为准。
 *
 * 坐标约定：MC 服务器 y ∈ [-64, 320]，OpusMC 世界 y ∈ [0, 255]，
 *   本地 y = 服务器 y + Y_OFFSET(64)，即渲染窗口覆盖服务器 y ∈ [-64, 191]。
 *   （主世界、下界、末地的常规地形都落在这个区间内。）
 */
const Vec3 = require('vec3');

const Y_OFFSET = 64;
const LOCAL_HEIGHT = 256;
const SECTIONS = 16;
const DEFAULT_RADIUS = 3;      // 区块半径（3 => 7x7 个区块 = 112 格视距）
const MAX_RADIUS = 5;
const STATE_MS = 100;          // 10Hz 自身状态
const ENTITY_MS = 150;         // 实体约 6.7Hz：drawModel 是最大开销，降频收益明显且看不出延迟
const ENTITY_RANGE = 56;       // 实体可见距离（原 72）
const ENTITY_MAX = 96;         // 单包实体上限（原 160）
const CHUNK_CHECK_MS = 900;    // 玩家跨区块检查
const CHUNK_BUDGET_MS = 12;    // 每帧最多占用 12ms 扫描，避免卡住主循环
const MAX_SECTIONS_PER_PACKET = 6;

/* -------------------------------------------------------------------------- */
/* 编码工具                                                                    */
/* -------------------------------------------------------------------------- */

// 把 4096 个字节做 [值,连续个数,值,连续个数...] 游程编码，
// 每对用 uint16 小端存放，再 base64。地形里空气/石头大片连片，压缩率很高。
function rleEncode(u8) {
    const pairs = [];
    let v = u8[0], n = 1;
    for (let i = 1; i < u8.length; i++) {
        if (u8[i] === v && n < 65535) n++;
        else { pairs.push(v, n); v = u8[i]; n = 1; }
    }
    pairs.push(v, n);
    const buf = Buffer.allocUnsafe(pairs.length * 2);
    for (let i = 0; i < pairs.length; i++) buf.writeUInt16LE(pairs[i] & 0xffff, i * 2);
    return buf.toString('base64');
}

// 统一方块名：mineflayer 的 block.name 不带命名空间前缀，但某些服务器/版本会带。
function normName(n) {
    if (!n) return 'air';
    const s = String(n);
    const i = s.indexOf(':');
    return i >= 0 ? s.slice(i + 1) : s;
}

/* -------------------------------------------------------------------------- */
/* 区块读取                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 读一个 16x16x16 section。
 * 返回 { sy, p:[调色板], d:RLE(方块), l:RLE(光照), air:bool }
 * 索引布局与 OpusMC Chunk.idx 完全一致：(y<<8)|(z<<4)|x （section 内 y=0..15）
 */
function readSection(inst, cx, sy, cz) {
    const bot = inst.bot;
    const world = bot.world;
    const y0 = sy * 16 - Y_OFFSET;         // 该 section 底部的服务器 y
    const ids = new Uint8Array(4096);
    const lits = new Uint8Array(4096);
    const pal = ['air'];
    const palMap = Object.create(null);
    palMap.air = 0;
    const v = new Vec3(0, 0, 0);
    let nonAir = 0;

    for (let ly = 0; ly < 16; ly++) {
        v.y = y0 + ly;
        for (let lz = 0; lz < 16; lz++) {
            v.z = cz * 16 + lz;
            for (let lx = 0; lx < 16; lx++) {
                v.x = cx * 16 + lx;
                const i = (ly << 8) | (lz << 4) | lx;
                let b = null;
                try { b = world.getBlock(v); } catch (e) { /* 未加载 / 越界 */ }
                if (!b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air') {
                    lits[i] = 0xF0;
                    continue;
                }
                const nm = normName(b.name);
                let pi = palMap[nm];
                if (pi === undefined) {
                    if (pal.length >= 254) pi = 0;           // 调色板溢出：退化为空气，好过画错方块
                    else { pi = pal.length; pal.push(nm); palMap[nm] = pi; }
                }
                ids[i] = pi;
                nonAir++;
                let sky = typeof b.skyLight === 'number' ? b.skyLight : 15;
                let blk = typeof b.light === 'number' ? b.light : 0;
                if (sky < 0) sky = 0; if (sky > 15) sky = 15;
                if (blk < 0) blk = 0; if (blk > 15) blk = 15;
                lits[i] = (sky << 4) | blk;
            }
        }
    }
    return {
        sy,
        p: pal,
        d: rleEncode(ids),
        l: rleEncode(lits),
        air: nonAir === 0,
    };
}

/** 计算当前需要发送的 section 索引（围绕假人 y，向上多给一点看天空/建筑） */
function sectionRange(inst) {
    const y = inst.bot && inst.bot.entity ? Math.floor(inst.bot.entity.position.y) : 64;
    const lo = Math.max(0, Math.floor((y - 48 + Y_OFFSET) / 16));
    const hi = Math.min(SECTIONS - 1, Math.floor((y + 48 + Y_OFFSET) / 16));
    const out = [];
    for (let s = lo; s <= hi; s++) out.push(s);
    return out;
}

/** 期望的区块列表，近的在前 */
function wantedChunks(inst, radius) {
    if (!inst.bot || !inst.bot.entity) return [];
    const p = inst.bot.entity.position;
    const pcx = Math.floor(p.x) >> 4, pcz = Math.floor(p.z) >> 4;
    const out = [];
    for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) {
        if (dx * dx + dz * dz > (radius + 0.5) * (radius + 0.5)) continue;
        out.push([pcx + dx, pcz + dz, dx * dx + dz * dz]);
    }
    out.sort((a, b) => a[2] - b[2]);
    return out.map(([cx, cz]) => [cx, cz]);
}

/* -------------------------------------------------------------------------- */
/* 订阅者                                                                      */
/* -------------------------------------------------------------------------- */

function subsOf(inst) {
    if (!inst._fp3dClients) inst._fp3dClients = new Set();
    return inst._fp3dClients;
}
function findSub(inst, socket) {
    for (const s of subsOf(inst)) if (s.socket === socket) return s;
    return null;
}

function stopAllControls(inst) {
    const bot = inst.bot;
    if (!bot) return;
    for (const k of ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint']) {
        try { bot.setControlState(k, false); } catch (e) { }
    }
    try { bot.stopDigging(); } catch (e) { }
}

function removeSub(inst, socket) {
    const subs = subsOf(inst);
    let had = false;
    for (const s of [...subs]) if (s.socket === socket) { subs.delete(s); had = true; }
    if (had && subs.size === 0) stopAllControls(inst);
}

/* -------------------------------------------------------------------------- */
/* 推送：区块                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * 计算并排队需要发送的区块。用 setImmediate 分帧扫描，绝不长时间阻塞事件循环。
 * sub.sent: Map("cx,cz" -> sig)，sig 变化时重推该区块（方块被挖/放）。
 */
function scheduleChunks(inst, sub, force) {
    if (sub.busy) return;
    const radius = force ? (sub.radius + 1) : sub.radius;
    const want = wantedChunks(inst, radius);
    const wantKeys = new Set(want.map(([cx, cz]) => cx + ',' + cz));
    const sections = sectionRange(inst);

    // 丢弃已经跑出视距的缓存，客户端也会自行卸载
    for (const k of [...sub.sent.keys()]) if (!wantKeys.has(k)) sub.sent.delete(k);

    const jobs = [];
    for (const [cx, cz] of want) {
        const key = cx + ',' + cz;
        if (force) sub.sent.delete(key);
        const sig = sections.join('.');
        if (sub.sent.get(key) === sig) continue;
        jobs.push({ cx, cz, key, sig });
    }
    if (!jobs.length) return;
    sub.busy = true;
    sub.queue = jobs;
    sub.queueTotal = jobs.length;
    sub.queueDone = 0;
    pumpChunks(inst, sub, force);
}

function pumpChunks(inst, sub, resetAll) {
    if (!sub.queue || !sub.queue.length) { sub.busy = false; return; }
    if (!sub.socket.connected || !inst.bot || inst.status !== 'online') {
        sub.queue = []; sub.busy = false; return;
    }
    const t0 = Date.now();
    const sections = sectionRange(inst);
    const chunks = [];
    while (sub.queue.length && chunks.length < MAX_SECTIONS_PER_PACKET) {
        const job = sub.queue[0];
        // 已经排了 6 个 section 或耗时到预算就先发一包
        if (chunks.length && Date.now() - t0 > CHUNK_BUDGET_MS) break;
        sub.queue.shift();
        const secs = [];
        let ok = true;
        for (const sy of sections) {
            try { secs.push(readSection(inst, job.cx, sy, job.cz)); }
            catch (e) { ok = false; break; }
        }
        if (ok) {
            chunks.push({ cx: job.cx, cz: job.cz, sections: secs });
            sub.sent.set(job.key, job.sig);
        }
        sub.queueDone++;
    }
    if (chunks.length) {
        try {
            sub.socket.emit('fp3d-chunks', {
                name: inst.name,
                chunks,
                reset: !!resetAll && sub.queueDone <= chunks.length,
                progress: [sub.queueDone, sub.queueTotal],
            });
        } catch (e) { }
    }
    if (sub.queue.length) setImmediate(() => pumpChunks(inst, sub, resetAll));
    else sub.busy = false;
}

/** 只重推某几个区块（方块更新 / 手动刷新） */
function refreshChunks(inst, keys) {
    for (const sub of subsOf(inst)) {
        for (const k of keys) sub.sent.delete(k);
        if (!sub.busy) {
            const radius = sub.radius + 1;
            const want = wantedChunks(inst, radius);
            const sections = sectionRange(inst);
            const jobs = [];
            for (const [cx, cz] of want) {
                const key = cx + ',' + cz;
                if (!keys.has(key)) continue;
                jobs.push({ cx, cz, key, sig: sections.join('.') });
            }
            if (!jobs.length) continue;
            sub.busy = true; sub.queue = jobs; sub.queueTotal = jobs.length; sub.queueDone = 0;
            pumpChunks(inst, sub, false);
        }
    }
}

/* -------------------------------------------------------------------------- */
/* 推送：自身状态 / 周围实体                                                   */
/* -------------------------------------------------------------------------- */

function stateOf(inst) {
    const bot = inst.bot;
    if (!bot || !bot.entity) return null;
    const p = bot.entity.position;
    const e = bot.entity;
    let held = null;
    try { held = bot.inventory && bot.inventory.slots ? bot.inventory.slots[36 + (bot.quickBarSlot || 0)] : null; } catch (err) { }
    // 量化高频浮点，既减小 JSON 体积，也让「没变化」的判定更稳定（静止时不再每 100ms 推一包）
    const q2 = v => Math.round(v * 100) / 100;
    const q3 = v => Math.round(v * 1000) / 1000;
    return {
        name: inst.name,
        x: q2(p.x), y: q2(p.y), z: q2(p.z),
        yaw: q3(e.yaw || 0), pitch: q3(e.pitch || 0),
        onGround: !!e.onGround,
        health: typeof bot.health === 'number' ? bot.health : 20,
        food: typeof bot.food === 'number' ? bot.food : 20,
        saturation: typeof bot.foodSaturation === 'number' ? bot.foodSaturation : 5,
        xp: (bot.experience && typeof bot.experience.level === 'number') ? bot.experience.level : 0,
        slot: typeof bot.quickBarSlot === 'number' ? bot.quickBarSlot : 0,
        held: held ? normName(held.name) : null,
        heldCount: held ? held.count : 0,
        gameMode: bot.game && bot.game.gameMode ? bot.game.gameMode : 'survival',
        dimension: bot.game && bot.game.dimension ? bot.game.dimension : 'minecraft:overworld',
        time: bot.time && typeof bot.time.time === 'number' ? bot.time.time : 1000,
        raining: !!(bot.rainState && bot.rainState > 0),
        players: bot.players ? Object.keys(bot.players).length : 0,
    };
}

function pushState(inst, sub) {
    const s = stateOf(inst);
    if (s) { try { sub.socket.emit('fp3d-state', s); } catch (e) { } }
}

function entitiesOf(inst) {
    const bot = inst.bot;
    if (!bot || !bot.entity || !bot.entities || !bot.entity.position) return [];
    const me = bot.entity.position;
    const out = [];
    // 逐实体容错：服务器偶尔会推来字段不完整的展示实体（block_display 等），
    // 不能让其中一个坏实体把整包实体快照搞没。
    for (const e of Object.values(bot.entities)) {
        try {
            if (!e || !e.position || e === bot.entity || e.isValid === false) continue;
            const p = e.position;
            const dx = p.x - me.x, dy = p.y - me.y, dz = p.z - me.z;
            if (!isFinite(dx) || !isFinite(dy) || !isFinite(dz)) continue;
            const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
            if (d > ENTITY_RANGE) continue;
            out.push({
                id: e.id,
                name: normName(e.name || 'unknown'),
                kind: e.type || '',
                display: e.username || (e.displayName ? String(e.displayName) : '') || normName(e.name || '?'),
                x: p.x, y: p.y, z: p.z,
                yaw: typeof e.yaw === 'number' ? e.yaw : 0,
                pitch: typeof e.pitch === 'number' ? e.pitch : 0,
                health: typeof e.health === 'number' ? e.health : null,
                dist: Math.round(d),
                baby: !!(e.metadata && (e.metadata[15] === true)),
                onFire: !!(e.metadata && (e.metadata[0] & 0x01)),
            });
        } catch (err) { /* 跳过这一个坏实体，其余照常推送 */ }
    }
    out.sort((a, b) => a.dist - b.dist);
    return out.slice(0, ENTITY_MAX);
}

function pushEntities(inst, sub) {
    try { sub.socket.emit('fp3d-entities', { name: inst.name, list: entitiesOf(inst) }); } catch (e) { }
}

/** 高频状态推送：只给订阅了该假人的连接发，且按假人合并（避免每个 socket 各算一遍） */
function startStateTimers(io, bots) {
    const timer = setInterval(() => {
        for (const inst of bots.values()) {
            const subs = subsOf(inst);
            if (!subs.size || !inst.bot || inst.status !== 'online' || !inst.bot.entity) continue;
            // 每个假人只算一次状态/实体，再分发给它名下的所有订阅连接
            const st = stateOf(inst);
            const ents = entitiesOf(inst);
            const cc = (Math.floor(inst.bot.entity.position.x) >> 4) + ',' + (Math.floor(inst.bot.entity.position.z) >> 4);
            // 首帧或字段真正变化才推 state；静止时省掉大量重复包（字段结构完全不变）
            let stSig = null;
            for (const sub of subs) {
                try {
                    if (st) {
                        if (stSig === null) stSig = JSON.stringify(st);
                        if (sub.lastStateSig !== stSig) { sub.lastStateSig = stSig; sub.socket.emit('fp3d-state', st); }
                    }
                    sub.socket.emit('fp3d-entities', { name: inst.name, list: ents });
                } catch (e) { }
                if (sub.lastCC !== cc) { sub.lastCC = cc; scheduleChunks(inst, sub, false); }
            }
        }
    }, Math.max(STATE_MS, ENTITY_MS));
    timer.unref && timer.unref();

    // 低频补齐：断线重连 / 区块加载稍晚 / 方块更新没捕获到时，补上缺失的区块
    const refresh = setInterval(() => {
        for (const inst of bots.values()) {
            const subs = subsOf(inst);
            if (!subs.size || !inst.bot || inst.status !== 'online') continue;
            for (const sub of subs) scheduleChunks(inst, sub, false);
        }
    }, CHUNK_CHECK_MS);
    refresh.unref && refresh.unref();
    return [timer, refresh];
}

/* -------------------------------------------------------------------------- */
/* 控制：浏览器 -> mineflayer                                                  */
/* -------------------------------------------------------------------------- */

const CONTROL_MAP = {
    forward: 'forward', back: 'back', left: 'left', right: 'right',
    jump: 'jump', sneak: 'sneak', sprint: 'sprint',
};

async function handleControl(inst, data, socket, ack) {
    const bot = inst.bot;
    const reply = (o) => { if (typeof ack === 'function') ack(o); };
    if (!bot || inst.status !== 'online') return reply({ ok: false, error: '假人不在线' });
    const type = data && data.type;
    try {
        switch (type) {
            case 'controls': {
                const keys = data.keys || {};
                for (const [k, mine] of Object.entries(CONTROL_MAP)) {
                    try { bot.setControlState(mine, !!keys[k]); } catch (e) { }
                }
                return reply({ ok: true });
            }
            case 'look': {
                const yaw = Number(data.yaw) || 0, pitch = Number(data.pitch) || 0;
                try { bot.look(yaw, pitch, true); } catch (e) { bot.look(yaw, pitch, false); }
                return reply({ ok: true });
            }
            case 'dig': {
                const p = new Vec3(Math.floor(data.x), Math.floor(data.y), Math.floor(data.z));
                const b = bot.blockAt(p);
                if (!b || b.name === 'air') return reply({ ok: false, error: '目标不是可挖掘方块' });
                // 转向目标：mineflayer 的 dig 需要看着方块
                const tgt = p.offset(0.5, 0.5, 0.5);
                try { await bot.lookAt(tgt, true); } catch (e) { }
                await bot.dig(b);
                setTimeout(() => refreshChunks(inst, new Set([(Math.floor(p.x) >> 4) + ',' + (Math.floor(p.z) >> 4)])), 400);
                return reply({ ok: true });
            }
            case 'stopDig': {
                try { await bot.stopDigging(); } catch (e) { }
                return reply({ ok: true });
            }
            case 'attack': {
                const e = bot.entities[data.entityId];
                if (!e) return reply({ ok: false, error: '目标实体已消失' });
                try { await bot.lookAt(e.position.offset(0, e.height ? e.height * 0.6 : 0.9, 0), true); } catch (err) { }
                bot.attack(e);
                try { bot.swingArm(); } catch (err) { }
                return reply({ ok: true });
            }
            case 'use': {
                if (data.entityId != null && bot.entities[data.entityId]) {
                    const e = bot.entities[data.entityId];
                    try { await bot.lookAt(e.position.offset(0, e.height ? e.height * 0.6 : 0.9, 0), true); } catch (err) { }
                    try { bot.useOn(e); } catch (err) { bot.attack(e); }
                    try { bot.swingArm(); } catch (err) { }
                    return reply({ ok: true });
                }
                const p = new Vec3(Math.floor(data.x), Math.floor(data.y), Math.floor(data.z));
                const b = bot.blockAt(p);
                if (!b) return reply({ ok: false, error: '目标方块不存在' });
                // 手上拿着方块且点击的是可放置位置 -> 放置；否则激活方块（开门/按钮/箱子）
                const face = Array.isArray(data.face) ? new Vec3(data.face[0], data.face[1], data.face[2]) : new Vec3(0, 1, 0);
                let placed = false;
                if (data.place) {
                    try {
                        await bot.lookAt(p.offset(0.5, 0.5, 0.5), true);
                        await bot.placeBlock(b, face);
                        placed = true;
                    } catch (e) { /* 没拿方块 / 位置不合法，退回激活 */ }
                }
                if (!placed) {
                    try { await bot.lookAt(p.offset(0.5, 0.5, 0.5), true); } catch (e) { }
                    try { await bot.activateBlock(b); } catch (e) { }
                }
                try { bot.swingArm(); } catch (e) { }
                setTimeout(() => refreshChunks(inst, new Set([(Math.floor(p.x) >> 4) + ',' + (Math.floor(p.z) >> 4)])), 400);
                return reply({ ok: true, placed });
            }
            case 'hotbar': {
                const s = Math.max(0, Math.min(8, parseInt(data.slot, 10) || 0));
                await bot.setQuickBarSlot(s);
                return reply({ ok: true, slot: s });
            }
            case 'drop': {
                const it = bot.heldItem;
                if (!it) return reply({ ok: false, error: '手上没有物品' });
                if (data.all) await bot.tossStack(it);
                else await bot.toss(it.type, it.metadata, 1);
                try { bot.swingArm(); } catch (e) { }
                return reply({ ok: true });
            }
            case 'chat': {
                const text = String(data.text || '').slice(0, 256);
                if (!text) return reply({ ok: false, error: '内容为空' });
                bot.chat(text);
                return reply({ ok: true });
            }
            case 'swing': {
                try { bot.swingArm(); } catch (e) { }
                return reply({ ok: true });
            }
            case 'pick': {
                // 中键取方块：在快捷栏里找同名物品并切过去
                const want = normName(data.block);
                const slots = bot.inventory && bot.inventory.slots ? bot.inventory.slots : [];
                let idx = -1;
                for (let i = 36; i < 45; i++) if (slots[i] && normName(slots[i].name) === want) { idx = i - 36; break; }
                if (idx < 0) return reply({ ok: false, error: '快捷栏里没有 ' + want });
                await bot.setQuickBarSlot(idx);
                return reply({ ok: true, slot: idx });
            }
            case 'radius': {
                const sub = findSub(inst, socket);
                if (sub) {
                    sub.radius = Math.max(1, Math.min(MAX_RADIUS, parseInt(data.radius, 10) || DEFAULT_RADIUS));
                    scheduleChunks(inst, sub, false);
                }
                return reply({ ok: true });
            }
            case 'rescan': {
                const sub = findSub(inst, socket);
                if (sub) {
                    sub.sent.clear();
                    pushState(inst, sub);
                    scheduleChunks(inst, sub, true);
                }
                return reply({ ok: true });
            }
            default:
                return reply({ ok: false, error: '未知控制类型: ' + type });
        }
    } catch (e) {
        return reply({ ok: false, error: e && e.message ? e.message : String(e) });
    }
}

/* -------------------------------------------------------------------------- */
/* 挂接                                                                        */
/* -------------------------------------------------------------------------- */

function attach(io, bots) {
    startStateTimers(io, bots);

    io.on('connection', (socket) => {
        /** 订阅：{ name, radius } */
        socket.on('fp3d-sub', (data) => {
            const name = data && data.name;
            const inst = bots.get(name);
            if (!inst) {
                socket.emit('fp3d-error', { name, error: '假人不存在' });
                return;
            }
            // 一个连接同时只看一个假人：先退掉旧的
            for (const other of bots.values()) removeSub(other, socket);
            const sub = {
                socket,
                radius: Math.max(1, Math.min(MAX_RADIUS, parseInt(data.radius, 10) || DEFAULT_RADIUS)),
                sent: new Map(),
                queue: [], busy: false,
                lastCC: undefined,
            };
            subsOf(inst).add(sub);
            if (!inst.bot || inst.status !== 'online') {
                socket.emit('fp3d-state', { name, offline: true, error: '假人不在线，进服后会自动显示画面' });
                return;
            }
            socket.emit('fp3d-hello', {
                name,
                yOffset: Y_OFFSET,
                height: LOCAL_HEIGHT,
                radius: sub.radius,
                version: '1.0.0',
            });
            pushState(inst, sub);
            pushEntities(inst, sub);
            scheduleChunks(inst, sub, true);
        });

        socket.on('fp3d-unsub', () => {
            for (const inst of bots.values()) removeSub(inst, socket);
        });

        socket.on('fp3d-control', (data, ack) => {
            const inst = bots.get(data && data.name);
            if (!inst) { if (typeof ack === 'function') ack({ ok: false, error: '假人不存在' }); return; }
            const sub = findSub(inst, socket);
            if (!sub) { if (typeof ack === 'function') ack({ ok: false, error: '请先订阅 3D 视图' }); return; }
            handleControl(inst, data, socket, ack);
        });

        socket.on('disconnect', () => {
            for (const inst of bots.values()) removeSub(inst, socket);
        });
    });

    // 方块更新事件（不同 mineflayer 版本事件名略有差异，能挂就挂）
    const bindBlockEvents = (inst) => {
        const bot = inst.bot;
        if (!bot || bot.__fp3dBound) return;
        bot.__fp3dBound = true;
        const onChange = (pos) => {
            if (!subsOf(inst).size) return;
            let x, z;
            if (pos && typeof pos.x === 'number') { x = pos.x; z = pos.z; }
            else if (inst.bot.entity) { x = inst.bot.entity.position.x; z = inst.bot.entity.position.z; }
            else return;
            const keys = new Set();
            const cx = Math.floor(x) >> 4, cz = Math.floor(z) >> 4;
            for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) keys.add((cx + a) + ',' + (cz + b));
            refreshChunks(inst, keys);
        };
        try { bot.on('blockUpdate', (o, n) => onChange(n && n.position)); } catch (e) { }
        try { bot.on('chunkColumnLoad', (p) => onChange(p)); } catch (e) { }
    };
    // 定时给在线假人挂事件（新创建的假人也会被覆盖到）
    const bindTimer = setInterval(() => {
        for (const inst of bots.values()) if (inst.bot && inst.status === 'online') bindBlockEvents(inst);
    }, 2000);
    bindTimer.unref && bindTimer.unref();
}

module.exports = { attach, readSection, rleEncode, stateOf, entitiesOf, Y_OFFSET, LOCAL_HEIGHT, DEFAULT_RADIUS };
