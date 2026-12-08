'use strict';
/**
 * mfpm · 假人第一人称 3D 视图
 * ---------------------------------------------------------------------------
 * 渲染层来自开源项目 X1aoZhe/OpusMC（WebGL2 / Mesher / Renderer / 实体模型，MIT）。
 * 这里只保留「正常 MC 交互逻辑」：世界浏览、视角、移动、挖掘/放置、攻击、
 * 快捷栏、丢弃、聊天、背包、第三人称；不加载 OpusMC 的单机世界生成、
 * 物理、生物 AI、合成、成就与存档 —— 所有状态以管理器推来的服务器数据为准。
 *
 * 协议见 server.js / lib/world3d.js。
 */
(function () {
    var $ = function (id) { return document.getElementById(id); };
    var clamp = window.clamp, lerp = window.lerp;

    /* ======================== 状态 ======================== */
    var S = {
        name: '', yOffset: 64, height: 256, radius: 3,
        world: null, renderer: null, gl: null,
        chunks: new Map(), dirty: new Set(), meshQueue: [],
        state: null, entities: [], inv: null,
        cam: { x: 0, y: 80, z: 0, yaw: 0, pitch: 0 },
        target: null, targetEntity: null,
        keys: {}, mouse: [false, false, false],
        controls: {}, lastControls: '',
        lastLook: '', lastLookAt: 0,
        yaw: 0, pitch: 0, perspective: 0,
        hideHud: false, debug: false,
        pointerLocked: false, chatOpen: false, invOpen: false,
        fps: 0, frames: 0, fpsAt: 0,
        online: false, hello: false, loadProgress: [0, 0],
        notice: '', noticeAt: 0,
        swing: 0, digging: false,
        socket: null, started: false, paused: false,
        lastFrame: 0, timeSec: 0,
        // 画质档位 / 按键绑定 / 触控
        quality: 'high', bindings: null, isTouch: false,
        stick: { active: false, id: -1, x: 0, y: 0 },
        touchKeys: {}, lastHudAt: 0, lastRenderAt: 0,
    };

    /* ===== 画质档位（high 保持原观感；low 面向弱机 / 移动端） ===== */
    var QUALITY = {
        high: { resScale: 1, renderDist: 6, radius: 3, clouds: true, dprCap: 1.25, meshMs: 9, fps: 0, entRange: 72, unloadExtra: 3 },
        low: { resScale: 0.75, renderDist: 4, radius: 2, clouds: false, dprCap: 1, meshMs: 5, fps: 30, entRange: 48, unloadExtra: 1 },
    };
    function loadQuality() {
        try {
            var q = localStorage.getItem('mfpm_view3dQuality');
            return QUALITY[q] ? q : 'high';
        } catch (e) { return 'high'; }
    }
    function q() { return QUALITY[S.quality] || QUALITY.high; }

    /* ===== 按键绑定（动作 → code 数组；方向与鼠标三键都可改） ===== */
    var DEFAULT_BINDINGS = {
        forward: ['KeyW', 'ArrowUp'], back: ['KeyS', 'ArrowDown'],
        left: ['KeyA', 'ArrowLeft'], right: ['KeyD', 'ArrowRight'],
        jump: ['Space'], sneak: ['ShiftLeft', 'ShiftRight'],
        sprint: ['ControlLeft', 'ControlRight'],
        dig: ['Mouse0'], use: ['Mouse2'], pick: ['Mouse1'],
        drop: ['KeyQ'], rescan: ['KeyR'], inventory: ['KeyE'],
        perspective: ['F5'], hideHud: ['F1'], debug: ['F3'],
        chat: ['KeyT', 'Slash'],
        hotbar1: ['Digit1'], hotbar2: ['Digit2'], hotbar3: ['Digit3'],
        hotbar4: ['Digit4'], hotbar5: ['Digit5'], hotbar6: ['Digit6'],
        hotbar7: ['Digit7'], hotbar8: ['Digit8'], hotbar9: ['Digit9'],
    };
    function loadBindings() {
        var b = {};
        for (var a in DEFAULT_BINDINGS) b[a] = DEFAULT_BINDINGS[a].slice();
        try {
            var raw = localStorage.getItem('mfpm_view3dBindings');
            if (raw) {
                var j = JSON.parse(raw);
                for (var k in b) if (Array.isArray(j[k]) && j[k].length) b[k] = j[k].filter(function (x) { return typeof x === 'string'; });
            }
        } catch (e) { /* 坏数据回退默认 */ }
        return b;
    }
    function saveBindings() { try { localStorage.setItem('mfpm_view3dBindings', JSON.stringify(S.bindings)); } catch (e) { } }
    function bound(action, code) {
        var list = S.bindings && S.bindings[action];
        return !!(list && list.indexOf(code) >= 0);
    }
    function actionOf(code) {
        for (var a in S.bindings) if (S.bindings[a].indexOf(code) >= 0) return a;
        return null;
    }

    var CANVAS = $('gl'), HUD = $('hud'), HUDCTX = HUD.getContext('2d');
    var BOOT = $('boot'), ERR = $('err');

    function notice(text) { S.notice = text; S.noticeAt = performance.now(); }
    function fatal(e) {
        BOOT.style.display = 'none';
        ERR.style.display = 'block';
        ERR.textContent = '3D 视图启动失败：' + (e && e.message || e) +
            '\n\n请使用支持 WebGL2 的 Chrome / Edge / Firefox，并确认已开启硬件加速。';
        console.error(e);
    }

    /* ======================== RLE 解码 ======================== */
    function rleDecode(b64, len) {
        var bin = atob(b64 || '');
        var out = new Uint8Array(len);
        var o = 0;
        // 每 4 字节一对 uint16 小端：值、连续个数
        for (var i = 0; i + 3 < bin.length && o < len; i += 4) {
            var v = bin.charCodeAt(i) | (bin.charCodeAt(i + 1) << 8);
            var n = bin.charCodeAt(i + 2) | (bin.charCodeAt(i + 3) << 8);
            for (var k = 0; k < n && o < len; k++) out[o++] = v;
        }
        return out;
    }

    /* ======================== 远端世界 ======================== */
    function RemoteWorld() { this.chunks = new Map(); }
    RemoteWorld.prototype.getChunk = function (cx, cz) { return this.chunks.get(ckey(cx, cz)); };
    RemoteWorld.prototype.getBlock = function (x, y, z) {
        if (y < 0) return 6; if (y >= HEIGHT) return 0;
        var c = this.getChunk(x >> 4, z >> 4);
        return c ? c.blocks[(y << 8) | ((z & 15) << 4) | (x & 15)] : 0;
    };
    RemoteWorld.prototype.getMeta = function (x, y, z) {
        var c = this.getChunk(x >> 4, z >> 4);
        return c ? c.meta[(y << 8) | ((z & 15) << 4) | (x & 15)] : 0;
    };
    RemoteWorld.prototype.getLight = function (x, y, z) {
        if (y >= HEIGHT) return 0xF0; if (y < 0) return 0;
        var c = this.getChunk(x >> 4, z >> 4);
        return c ? c.light[(y << 8) | ((z & 15) << 4) | (x & 15)] : 0xF0;
    };
    RemoteWorld.prototype.skyAt = function (x, y, z) { return this.getLight(x, y, z) >> 4; };
    RemoteWorld.prototype.isLoaded = function (x, z) { return this.chunks.has(ckey(x >> 4, z >> 4)); };

    function chunkKey(cx, cz) { return cx + ',' + cz; }

    /** 把服务端一个 chunk 包填进 OpusMC 的 Chunk 结构 */
    function applyChunk(cd) {
        var key = chunkKey(cd.cx, cd.cz);
        var ch = S.world.getChunk(cd.cx, cd.cz);
        if (!ch) {
            ch = new Chunk(cd.cx, cd.cz);
            for (var i = 0; i < 256; i++) {
                ch.grass[i * 3] = 124; ch.grass[i * 3 + 1] = 189; ch.grass[i * 3 + 2] = 107;
                ch.foliage[i * 3] = 89; ch.foliage[i * 3 + 1] = 174; ch.foliage[i * 3 + 2] = 48;
            }
            ch.biome.fill(2);
            S.world.chunks.set(ckey(cd.cx, cd.cz), ch);
        }
        ch.lit = true;
        for (var s = 0; s < cd.sections.length; s++) {
            var sec = cd.sections[s];
            var ids = rleDecode(sec.d, 4096);
            var lits = rleDecode(sec.l, 4096);
            var base = sec.sy * 16;
            var pal = sec.p;
            for (var ly = 0; ly < 16; ly++) {
                var row = ly << 8;
                for (var lz = 0; lz < 16; lz++) {
                    var zpart = lz << 4;
                    for (var lx = 0; lx < 16; lx++) {
                        var ii = row | zpart | lx;
                        var gi = ((base + ly) << 8) | zpart | lx;
                        ch.blocks[gi] = blockId(pal[ids[ii]]);
                        ch.light[gi] = lits[ii];
                        ch.meta[gi] = 0;
                    }
                }
            }
        }
        ch.recount();
        ch.dirty = 0xFFFF;
        S.dirty.add(key);
        // 邻居的剔除面可能变了，也要重画
        for (var a = -1; a <= 1; a++) for (var b = -1; b <= 1; b++) {
            if (!a && !b) continue;
            var nk = chunkKey(cd.cx + a, cd.cz + b);
            if (S.world.chunks.has(ckey(cd.cx + a, cd.cz + b))) {
                var n = S.world.getChunk(cd.cx + a, cd.cz + b);
                n.dirty = 0xFFFF; S.dirty.add(nk);
            }
        }
    }

    function clearWorld() {
        if (!S.world || !S.renderer) return;
        var cxs = [];
        for (var v of S.world.chunks.values()) cxs.push([v.cx, v.cz]);
        for (var c of cxs) S.renderer.dropChunk(c[0], c[1]);
        S.world.chunks.clear();
        S.renderer.sections.clear();
        S.dirty.clear();
    }

    /** 每帧按预算网格化，避免一次几百个 section 卡住浏览器 */
    function meshBudget() {
        if (!S.dirty.size) return;
        var t0 = performance.now();
        var done = [];
        for (var key of S.dirty) {
            if (performance.now() - t0 > q().meshMs) break;
            var p = key.split(','), cx = +p[0], cz = +p[1];
            var ch = S.world.getChunk(cx, cz);
            if (!ch) { done.push(key); continue; }
            for (var sy = 0; sy < SECTIONS; sy++) {
                if (!(ch.dirty & (1 << sy))) continue;
                var sk = ckey(cx, cz) * 16 + sy;
                if (!ch.sectionCount[sy]) {
                    var old = S.renderer.sections.get(sk);
                    if (old) { S.renderer.freeSection(old); S.renderer.sections.delete(sk); }
                    continue;
                }
                var res = Mesher.build(S.world, cx, sy, cz);
                S.renderer.setSection(sk, cx, sy, cz, res);
            }
            ch.dirty = 0;
            done.push(key);
        }
        for (var d of done) S.dirty.delete(d);
    }

    /** 卸载离得太远的区块 */
    function unloadFar() {
        if (!S.state) return;
        var pcx = Math.floor(S.cam.x) >> 4, pcz = Math.floor(S.cam.z) >> 4;
        var extra = q().unloadExtra;
        var lim = (S.radius + extra) * (S.radius + extra);
        for (var ch of [...S.world.chunks.values()]) {
            var dx = ch.cx - pcx, dz = ch.cz - pcz;
            if (dx * dx + dz * dz > lim) {
                S.renderer.dropChunk(ch.cx, ch.cz);
                S.world.chunks.delete(ckey(ch.cx, ch.cz));
                S.dirty.delete(chunkKey(ch.cx, ch.cz));
            }
        }
    }

    /* ======================== 实体模型 ======================== */
    var MODEL = {
        pig: ['pig', 'pig'], cow: ['cow', 'cow'], sheep: ['sheep', 'sheep'],
        chicken: ['chicken', 'chicken'], zombie: ['zombie', 'zombie'],
        skeleton: ['skeleton', 'skeleton'], creeper: ['creeper', 'creeper'],
        spider: ['spider', 'spider'], player: ['steve', 'steve'],
    };
    var FALLBACK_MODELS = ['pig', 'cow', 'sheep', 'chicken', 'zombie', 'skeleton', 'creeper', 'spider'];
    var ITEM_LIKE = /^(item|item_stack|experience_orb|arrow|spectral_arrow|snowball|egg|ender_pearl|eye_of_ender|potion|minecart|boat|chest_minecart|furnace_minecart|hopper_minecart|tnt_minecart|armor_stand|falling_block|primed_tnt|evoker_fangs|fireball|small_fireball|dragon_fireball|wither_skull|fishing_bobber|leash_knot|painting|item_frame|glow_item_frame|end_crystal|area_effect_cloud|trident|llama_spit|shulker_bullet|xporb|xp_orb)$/;

    function entModel(e) {
        var n = e.name || '';
        if (e.kind === 'player' || n === 'player' || n === 'Player') return ['steve', 'steve'];
        if (MODEL[n]) return MODEL[n];
        if (n.indexOf('villager') >= 0 || n.indexOf('pillager') >= 0 || n.indexOf('piglin') >= 0 || n.indexOf('zombie') >= 0 || n.indexOf('husk') >= 0 || n.indexOf('drowned') >= 0 || n.indexOf('zoglin') >= 0 || n.indexOf('vindicator') >= 0 || n.indexOf('evoker') >= 0 || n.indexOf('witch') >= 0 || n.indexOf('wither') >= 0) return ['zombie', 'zombie'];
        if (n.indexOf('skeleton') >= 0 || n.indexOf('stray') >= 0) return ['skeleton', 'skeleton'];
        if (n.indexOf('creeper') >= 0) return ['creeper', 'creeper'];
        if (n.indexOf('spider') >= 0 || n.indexOf('silverfish') >= 0 || n.indexOf('endermite') >= 0) return ['spider', 'spider'];
        if (n.indexOf('cow') >= 0 || n.indexOf('mooshroom') >= 0) return ['cow', 'cow'];
        if (n.indexOf('sheep') >= 0) return ['sheep', 'sheep'];
        if (n.indexOf('chicken') >= 0) return ['chicken', 'chicken'];
        if (n.indexOf('pig') >= 0 || n.indexOf('hoglin') >= 0) return ['pig', 'pig'];
        if (n.indexOf('enderman') >= 0 || n.indexOf('giant') >= 0 || n.indexOf('iron_golem') >= 0) return ['steve', 'steve'];
        // 其余生物按名字稳定地落到某个已有模型上，保证「周围生物」都看得见
        var h = 0; for (var i = 0; i < n.length; i++) h = (h * 31 + n.charCodeAt(i)) | 0;
        var m = FALLBACK_MODELS[Math.abs(h) % FALLBACK_MODELS.length];
        return [m, m];
    }
    function isItemLike(e) {
        return ITEM_LIKE.test(e.name || '') || e.kind === 'item' || e.kind === 'object' && /^(item|orb|minecart|boat)/.test(e.name || '');
    }

    var ICON_CACHE = new Map();
    function iconMesh(id) {
        if (ICON_CACHE.has(id)) return ICON_CACHE.get(id);
        var mb = null;
        try { mb = Mesher.single(id, 0, true); } catch (e) { return null; }
        ICON_CACHE.set(id, mb);
        return mb;
    }

    /* ======================== 射线检测 ======================== */
    function lookDir() {
        var cp = Math.cos(S.pitch);
        return [-Math.sin(S.yaw) * cp, Math.sin(S.pitch), -Math.cos(S.yaw) * cp];
    }

    function raycastBlock(origin, dir, maxD) {
        var px = origin[0], py = origin[1], pz = origin[2], step = 0.04;
        var lx = Math.floor(px), ly = Math.floor(py), lz = Math.floor(pz);
        for (var t = 0; t < maxD; t += step) {
            px += dir[0] * step; py += dir[1] * step; pz += dir[2] * step;
            var bx = Math.floor(px), by = Math.floor(py), bz = Math.floor(pz);
            if (bx === lx && by === ly && bz === lz) continue;
            var face = [bx - lx, by - ly, bz - lz];
            lx = bx; ly = by; lz = bz;
            var id = S.world.getBlock(bx, by, bz);
            if (!id) continue;
            var b = BLOCKS[id];
            if (!b) continue;
            if (b.shape === SH_CROSS || b.shape === SH_TORCH || b.shape === SH_CROP || b.shape === SH_LIQUID || b.replaceable) continue;
            if (b.solid === false && b.shape === SH_NONE) continue;
            return { x: bx, y: by, z: bz, face: face, id: id, t: t };
        }
        return null;
    }

    function rayEntityBox(origin, dir, e, maxD) {
        var w = 0.6, h = 1.8;
        var m = entModel(e)[0];
        if (m === 'cow') { w = 0.9; h = 1.4; }
        else if (m === 'pig' || m === 'sheep') { w = 0.9; h = 1.3; }
        else if (m === 'chicken') { w = 0.4; h = 0.7; }
        else if (m === 'spider') { w = 1.4; h = 0.9; }
        else if (isItemLike(e)) { w = 0.3; h = 0.3; }
        var x0 = e.x - w / 2, x1 = e.x + w / 2;
        var y0 = e.y, y1 = e.y + h;
        var z0 = e.z - w / 2, z1 = e.z + w / 2;
        var tmin = 0, tmax = maxD;
        var o = [origin[0], origin[1], origin[2]], d = [dir[0], dir[1], dir[2]];
        var lo = [x0, y0, z0], hi = [x1, y1, z1];
        for (var i = 0; i < 3; i++) {
            if (Math.abs(d[i]) < 1e-8) { if (o[i] < lo[i] || o[i] > hi[i]) return -1; continue; }
            var t1 = (lo[i] - o[i]) / d[i], t2 = (hi[i] - o[i]) / d[i];
            if (t1 > t2) { var tmp = t1; t1 = t2; t2 = tmp; }
            tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
            if (tmin > tmax) return -1;
        }
        return tmin;
    }

    function updateTarget() {
        var origin = [S.cam.x, S.cam.y + 1.62, S.cam.z];
        var dir = lookDir();
        var maxD = 5;
        var blk = raycastBlock(origin, dir, maxD);
        var best = null, bestT = maxD;
        for (var e of S.entities) {
            var t = rayEntityBox(origin, dir, e, maxD);
            if (t >= 0 && t < bestT) { bestT = t; best = e; }
        }
        S.target = (blk && (!best || blk.t < bestT)) ? blk : null;
        S.targetEntity = (best && (!blk || bestT <= blk.t)) ? best : null;
    }

    /* ======================== 控制发送 ======================== */
    function emitControl(data, cb) {
        if (!S.socket || !S.online) return;
        var d = Object.assign({ name: S.name }, data);
        try { S.socket.emit('fp3d-control', d, cb); } catch (e) { }
    }
    function held(action) {
        var list = S.bindings[action] || [];
        for (var i = 0; i < list.length; i++) {
            var code = list[i];
            if (/^Mouse/.test(code)) { if (S.mouse[+code.slice(5)]) return true; }
            else if (S.keys[code]) return true;
        }
        return false;
    }
    function syncControls() {
        var k = S.keys, sk = S.touchKeys;
        var c = {
            forward: held('forward') || !!sk.forward,
            back: held('back') || !!sk.back,
            left: held('left') || !!sk.left,
            right: held('right') || !!sk.right,
            jump: held('jump') || !!sk.jump,
            sneak: held('sneak') || !!sk.sneak,
            sprint: held('sprint') || !!sk.sprint || S.sprintToggle,
        };
        var sig = JSON.stringify(c);
        if (sig !== S.lastControls) { S.lastControls = sig; emitControl({ type: 'controls', keys: c }); }
    }
    var LOOK_KEYS = ['KeyW', 'KeyS', 'KeyA', 'KeyD', 'Space', 'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight'];
    function sendLook(force) {
        var sig = S.yaw.toFixed(4) + '|' + S.pitch.toFixed(4);
        if (!force && sig === S.lastLook) return;
        if (!force && performance.now() - S.lastLookAt < 45) return;
        S.lastLook = sig; S.lastLookAt = performance.now();
        emitControl({ type: 'look', yaw: S.yaw, pitch: S.pitch });
    }

    /* ======================== 输入 ======================== */
    var INPUT = $('textinput'), INVPANEL = $('invpanel');

    function pointerLocked() { return document.pointerLockElement === CANVAS; }
    function releasePointer() { try { if (document.pointerLockElement) document.exitPointerLock(); } catch (e) { } }
    function capturePointer() { try { CANVAS.requestPointerLock(); } catch (e) { } }

    function heldIsBlock() {
        var h = S.state && S.state.held;
        if (!h || h === 'air') return false;
        var key = window.blockKey(h);
        return !!(typeof BID !== 'undefined' && BID[key] !== undefined && BLOCKS[BID[key]] && !BLOCKS[BID[key]].noItem);
    }

    function doAttackOrDig() {
        if (S.targetEntity) {
            emitControl({ type: 'attack', entityId: S.targetEntity.id });
            S.swing = 8;
        } else if (S.target) {
            emitControl({ type: 'dig', x: S.target.x, y: S.target.y - S.yOffset, z: S.target.z });
            S.digging = true; S.swing = 8;
        } else {
            emitControl({ type: 'swing' }); S.swing = 8;
        }
    }

    function doUse() {
        S.swing = 8;
        if (S.targetEntity) { emitControl({ type: 'use', entityId: S.targetEntity.id }); return; }
        var t = S.target;
        if (!t) { emitControl({ type: 'swing' }); return; }
        emitControl({
            type: 'use',
            x: t.x, y: t.y - S.yOffset, z: t.z,
            face: t.face,
            place: heldIsBlock(),
        }, function (r) { if (r && r.ok === false && r.error) notice(r.error); });
    }

    function openChat(prefix) {
        if (S.chatOpen) return;
        S.chatOpen = true; releasePointer();
        INPUT.value = prefix || '';
        INPUT.style.display = 'block';
        INPUT.focus();
        S.keys = {}; syncControls();
    }
    function closeChat(send) {
        if (!S.chatOpen) return;
        var text = INPUT.value.trim();
        S.chatOpen = false;
        INPUT.style.display = 'none'; INPUT.value = ''; INPUT.blur();
        if (send && text) emitControl({ type: 'chat', text: text }, function (r) { if (r && r.ok) notice('已发送：' + text); });
    }
    function toggleInv(on) {
        S.invOpen = on === undefined ? !S.invOpen : !!on;
        if (S.invOpen) {
            releasePointer(); S.keys = {}; syncControls();
            INVPANEL.style.display = 'block';
            if (S.socket) S.socket.emit('inventory-sub', { name: S.name });
            drawInv();
        } else {
            INVPANEL.style.display = 'none';
            if (S.socket) S.socket.emit('inventory-sub', { name: S.name, off: true });
        }
    }

    /** 触发一个逻辑动作（键盘 / 鼠标 / 触控共用） */
    function doAction(action, opt) {
        opt = opt || {};
        switch (action) {
            case 'dig': doAttackOrDig(); break;
            case 'use': doUse(); break;
            case 'pick': {
                var t = S.target;
                if (t) {
                    var key = BLOCKS[t.id] ? BLOCKS[t.id].key : 'stone';
                    emitControl({ type: 'pick', block: key }, function (r) { if (r && r.ok === false) notice(r.error); });
                }
                break;
            }
            case 'drop': emitControl({ type: 'drop', all: !!opt.all }); S.swing = 8; break;
            case 'rescan': emitControl({ type: 'rescan' }); notice('已重新扫描周围区块'); break;
            case 'inventory': toggleInv(!S.invOpen); break;
            case 'perspective': S.perspective = (S.perspective + 1) % 3; break;
            case 'hideHud': S.hideHud = !S.hideHud; break;
            case 'debug': S.debug = !S.debug; break;
            case 'chat': openChat(opt.prefix || ''); break;
            default:
                if (/^hotbar[1-9]$/.test(action)) {
                    var n = +action.slice(6) - 1;
                    emitControl({ type: 'hotbar', slot: n }, function (r) { if (r && r.ok) notice('快捷栏 → ' + (n + 1)); });
                }
        }
    }

    function bindInput() {
        window.addEventListener('keydown', function (e) {
            if (document.activeElement === INPUT) {
                if (e.code === 'Enter') { e.preventDefault(); closeChat(true); }
                else if (e.code === 'Escape') { e.preventDefault(); closeChat(false); }
                return;
            }
            var code = e.code;
            // 绑定到的键 + 原本需要吞掉的键都阻止默认（含方向键，避免页面滚动）
            if (actionOf(code) || ['Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].indexOf(code) >= 0) e.preventDefault();
            if (S.invOpen) {
                if (code === 'Escape' || bound('inventory', code)) toggleInv(false);
                return;
            }
            S.keys[code] = true;
            if (code === 'Escape') { releasePointer(); return; }
            var act = actionOf(code);
            if (act && ['dig', 'use', 'pick', 'drop', 'rescan', 'inventory', 'perspective', 'hideHud', 'debug', 'chat'].concat(
                ['hotbar1','hotbar2','hotbar3','hotbar4','hotbar5','hotbar6','hotbar7','hotbar8','hotbar9']).indexOf(act) >= 0) {
                doAction(act, { all: e.ctrlKey, prefix: code === 'Slash' ? '/' : '' });
                // 方向键 / WASD 仍需继续走 syncControls（移动是持续态）
            }
            if (bound('forward', code)) {
                var now = performance.now();
                if (now - (S.lastW || 0) < 280) S.sprintToggle = true;
                S.lastW = now;
            }
            syncControls();
        });
        window.addEventListener('keyup', function (e) {
            S.keys[e.code] = false;
            if (bound('forward', e.code)) S.sprintToggle = false;
            syncControls();
        });
        window.addEventListener('blur', function () {
            S.keys = {}; S.sprintToggle = false; S.mouse = [false, false, false]; S.touchKeys = {};
            resetStick(); syncControls();
        });
        document.addEventListener('pointerlockchange', function () {
            S.pointerLocked = pointerLocked();
            if (!S.pointerLocked) {
                S.mouse = [false, false, false]; S.keys = {}; S.sprintToggle = false;
                syncControls();
                if (S.digging) { emitControl({ type: 'stopDig' }); S.digging = false; }
            }
        });
        window.addEventListener('mousemove', function (e) {
            if (!pointerLocked()) return;
            var s = 0.0022;
            if (Math.abs(e.movementX) > 400 || Math.abs(e.movementY) > 400) return;
            S.yaw -= e.movementX * s;
            S.pitch = clamp(S.pitch - e.movementY * s, -Math.PI / 2 + 0.001, Math.PI / 2 - 0.001);
            sendLook(false);
        });
        window.addEventListener('mousedown', function (e) {
            if (e.target === INPUT || S.invOpen || S.isTouch) return;
            if (!pointerLocked()) { capturePointer(); return; }
            S.mouse[e.button] = true;
            var act = actionOf('Mouse' + e.button);
            if (act) { if (act === 'pick') e.preventDefault(); doAction(act); }
            syncControls();
        });
        window.addEventListener('mouseup', function (e) {
            S.mouse[e.button] = false;
            if (e.button === 0 && S.digging) { emitControl({ type: 'stopDig' }); S.digging = false; }
        });
        CANVAS.addEventListener('contextmenu', function (e) { e.preventDefault(); });
        HUD.addEventListener('contextmenu', function (e) { e.preventDefault(); });
        window.addEventListener('wheel', function (e) {
            if (S.invOpen || !pointerLocked()) return;
            var cur = (S.state && S.state.slot) || 0;
            var n = ((cur + (e.deltaY > 0 ? 1 : -1)) % 9 + 9) % 9;
            emitControl({ type: 'hotbar', slot: n });
        }, { passive: true });
        window.addEventListener('resize', function () { resize(); });
        INPUT.addEventListener('keydown', function (e) {
            if (e.code === 'Enter') { e.preventDefault(); closeChat(true); }
            else if (e.code === 'Escape') { e.preventDefault(); closeChat(false); }
        });
    }

    /* ======================== 移动端触控 ======================== */
    function resetStick() {
        S.stick.active = false; S.stick.id = -1; S.stick.x = 0; S.stick.y = 0;
        var knob = $('stick-knob');
        if (knob) knob.style.transform = 'translate(0px, 0px)';
        ['forward', 'back', 'left', 'right'].forEach(function (k) { delete S.touchKeys[k]; });
        syncControls();
    }
    function setupTouch() {
        S.isTouch = ('ontouchstart' in window) || (navigator.maxTouchPoints || 0) > 0;
        var layer = $('touch-layer');
        if (!S.isTouch || !layer) return;   // 桌面端完全不介入
        layer.classList.add('on');
        layer.setAttribute('aria-hidden', 'false');

        // 快捷栏按钮
        var hb = $('touch-hotbar');
        if (hb) {
            for (var i = 1; i <= 9; i++) {
                (function (n) {
                    var b = document.createElement('button');
                    b.className = 'tb'; b.textContent = String(n); b.dataset.act = 'hotbar' + n;
                    hb.appendChild(b);
                })(i);
            }
        }

        // 左摇杆：归一化半径 60，转成 8 向布尔写 touchKeys
        var stick = $('touch-stick'), knob = $('stick-knob');
        if (stick) {
            var R = 60;
            function moveKnob(dx, dy) {
                if (!knob) return;
                knob.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
            }
            function applyVector(dx, dy) {
                var dist = Math.min(Math.hypot(dx, dy), R);
                var ang = Math.atan2(dy, dx);
                var vx = dist ? Math.cos(ang) * dist / R : 0;
                var vy = dist ? Math.sin(ang) * dist / R : 0;
                S.stick.x = vx; S.stick.y = vy;
                var th = 0.32;
                delete S.touchKeys.forward; delete S.touchKeys.back;
                delete S.touchKeys.left; delete S.touchKeys.right;
                if (vy < -th) S.touchKeys.forward = true;
                if (vy > th) S.touchKeys.back = true;
                if (vx < -th) S.touchKeys.left = true;
                if (vx > th) S.touchKeys.right = true;
                moveKnob(Math.cos(ang) * dist, Math.sin(ang) * dist);
                syncControls();
            }
            stick.addEventListener('touchstart', function (e) {
                e.preventDefault(); e.stopPropagation();
                if (e.cancelable === false) return;
                var t = e.changedTouches[0];
                var r = stick.getBoundingClientRect();
                S.stick.active = true; S.stick.id = t.identifier;
                applyVector(t.clientX - (r.left + r.width / 2), t.clientY - (r.top + r.height / 2));
            }, { passive: false });
            stick.addEventListener('touchmove', function (e) {
                if (!S.stick.active) return;
                e.preventDefault(); e.stopPropagation();
                for (var i = 0; i < e.changedTouches.length; i++) {
                    if (e.changedTouches[i].identifier !== S.stick.id) continue;
                    var t = e.changedTouches[i], r = stick.getBoundingClientRect();
                    applyVector(t.clientX - (r.left + r.width / 2), t.clientY - (r.top + r.height / 2));
                }
            }, { passive: false });
            function endStick(e) {
                if (!S.stick.active) return;
                for (var i = 0; i < e.changedTouches.length; i++) {
                    if (e.changedTouches[i].identifier === S.stick.id) { resetStick(); break; }
                }
            }
            stick.addEventListener('touchend', endStick, { passive: true });
            stick.addEventListener('touchcancel', endStick, { passive: true });
        }

        // 右半屏滑动转视角
        var look = $('touch-look');
        if (look) {
            var lastX = 0, lastY = 0, lookId = -1;
            look.addEventListener('touchstart', function (e) {
                e.preventDefault();
                var t = e.changedTouches[0]; lookId = t.identifier;
                lastX = t.clientX; lastY = t.clientY;
            }, { passive: false });
            look.addEventListener('touchmove', function (e) {
                e.preventDefault();
                for (var i = 0; i < e.changedTouches.length; i++) {
                    if (e.changedTouches[i].identifier !== lookId) continue;
                    var t = e.changedTouches[i];
                    var s = 0.006;
                    S.yaw -= (t.clientX - lastX) * s;
                    S.pitch = clamp(S.pitch - (t.clientY - lastY) * s, -Math.PI / 2 + 0.001, Math.PI / 2 - 0.001);
                    lastX = t.clientX; lastY = t.clientY;
                    sendLook(false);
                }
            }, { passive: false });
            look.addEventListener('touchend', function () { lookId = -1; }, { passive: true });
        }

        // 动作按钮：pointerdown 触发，jump/sneak 为持续态
        layer.querySelectorAll('.tb').forEach(function (btn) {
            var act = btn.dataset.act;
            function down(e) {
                e.preventDefault();
                btn.classList.add('down');
                if (act === 'jump' || act === 'sneak') { S.touchKeys[act] = true; syncControls(); }
                else if (act === 'quality') { toggleQuality(); }
                else doAction(act, { prefix: '' });
            }
            function up(e) {
                e.preventDefault();
                btn.classList.remove('down');
                if (act === 'jump' || act === 'sneak') { delete S.touchKeys[act]; syncControls(); }
                if (act === 'dig' && S.digging) { emitControl({ type: 'stopDig' }); S.digging = false; }
            }
            btn.addEventListener('pointerdown', down);
            btn.addEventListener('pointerup', up);
            btn.addEventListener('pointercancel', up);
            btn.addEventListener('pointerleave', up);
        });
    }

    function toggleQuality() {
        S.quality = S.quality === 'high' ? 'low' : 'high';
        applyQuality();
        notice('画质 → ' + (S.quality === 'high' ? '高' : '流畅'));
    }

    /* ======================== 背包面板 ======================== */
    function drawInv() {
        if (!INVPANEL) return;
        var inv = S.inv || { slots: [] };
        var bySlot = {};
        (inv.slots || []).forEach(function (it) { bySlot[it.slot] = it; });
        var html = '<div class="iv-head"><b>物品栏</b><span>左键拿起/放下 · 右键拿一半 · 点击切换装备 · E 关闭</span><button id="ivClose">✕</button></div><div class="iv-grid">';
        // 主背包 9..35 + 快捷栏 36..44
        for (var s = 9; s <= 44; s++) {
            var it = bySlot[s];
            var hot = s >= 36;
            var sel = hot && (s - 36) === ((S.state && S.state.slot) || 0);
            var label = it ? (it.displayName || it.name || '?') : '';
            var cnt = it && it.count > 1 ? it.count : '';
            html += '<div class="iv-slot' + (hot ? ' iv-hot' : '') + (sel ? ' iv-sel' : '') + '" data-slot="' + s + '" title="' + label.replace(/"/g, '') + '">' +
                (it ? '<span class="iv-name">' + esc(label.slice(0, 7)) + '</span><span class="iv-cnt">' + cnt + '</span>' : '') + '</div>';
        }
        html += '</div><div class="iv-foot">盔甲 / 副手：' + esc(JSON.stringify(inv.armor || []).slice(0, 90)) + '</div>';
        INVPANEL.innerHTML = html;
        var close = $('ivClose');
        if (close) close.onclick = function () { toggleInv(false); };
        Array.prototype.forEach.call(INVPANEL.querySelectorAll('.iv-slot'), function (el) {
            el.onmousedown = function (ev) {
                ev.preventDefault();
                var slot = parseInt(el.getAttribute('data-slot'), 10);
                if (S.socket) S.socket.emit('click-window', { name: S.name, target: 'inventory', slot: slot, button: ev.button, mode: 0 }, function (r) {
                    if (r && r.ok === false) notice(r.error);
                });
            };
            el.oncontextmenu = function (ev) { ev.preventDefault(); };
        });
    }
    function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

    /* ======================== 画质应用 ======================== */
    function applyQuality() {
        var cf = q();
        if (!S.renderer) return;
        S.renderer.resScale = cf.resScale;
        S.renderer.renderDist = cf.renderDist;
        S.renderer.gamma = 0.5;
        S.renderer.showClouds = cf.clouds;
        S.renderer.cheapClouds = !cf.clouds;
        S.renderer.dprCap = cf.dprCap;
        if (S.started && S.online) emitControl({ type: 'radius', radius: S.radius });
        resize();
        try { localStorage.setItem('mfpm_view3dQuality', S.quality); } catch (e) { }
    }

    /* ======================== 尺寸 / 相机 ======================== */
    function resize() {
        if (!S.renderer) return;
        S.renderer.resize();
        var dpr = Math.min(1, window.devicePixelRatio || 1);
        HUD.width = Math.max(1, Math.floor(window.innerWidth * dpr));
        HUD.height = Math.max(1, Math.floor(window.innerHeight * dpr));
        HUD.style.width = window.innerWidth + 'px';
        HUD.style.height = window.innerHeight + 'px';
        HUDCTX.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function updateCamera() {
        var st = S.state;
        if (!st || st.offline) return;
        var tx = st.x, ty = st.y + S.yOffset, tz = st.z;
        var f = 0.35;
        S.cam.x = lerp(S.cam.x, tx, f);
        S.cam.y = lerp(S.cam.y, ty, f);
        S.cam.z = lerp(S.cam.z, tz, f);
        // 玩家自己动鼠标时视角以本地为准；没锁定时跟随服务器（如寻路/自动行为转头）
        if (!S.pointerLocked && !S.chatOpen && !S.invOpen) {
            var dy = st.yaw - S.yaw;
            while (dy > Math.PI) dy -= Math.PI * 2;
            while (dy < -Math.PI) dy += Math.PI * 2;
            S.yaw += dy * 0.25;
            S.pitch = lerp(S.pitch, st.pitch || 0, 0.25);
        }
    }

    function makeEnv() {
        var st = S.state || {};
        var time = typeof st.time === 'number' ? st.time : 1000;
        var cel = (((time % 24000) + 24000) % 24000) / 24000;
        var c = Math.cos(cel * Math.PI * 2);
        var br = clamp(c * 2 + 0.5, 0, 1);
        var rain = st.raining ? 1 : 0;
        var day = lerp(0.1, 1, br) * (1 - rain * 0.35);
        var sky = [0.47 * br, 0.65 * br, 1.0 * br].map(function (v, i) { return v * (1 - rain * 0.6) + [0.01, 0.01, 0.03][i] * (1 - br); });
        var fog = [0.72 * br + 0.02, 0.83 * br + 0.03, 1.0 * br + 0.06].map(function (v) { return v * (1 - rain * 0.4); });
        var sunAlt = Math.cos(cel * Math.PI * 2);
        var sunsetA = Math.abs(sunAlt) < 0.4 ? (1 - Math.abs(sunAlt) / 0.4) * 0.85 : 0;
        var sunset = [1.0, 0.45 + 0.2 * Math.max(0, sunAlt), 0.2, sunsetA * (1 - rain)];
        var R = S.renderer ? S.renderer.renderDist * 16 : 96;
        return {
            tick: S.timeSec * 20, day: day, fogColor: fog, skyColor: sky,
            sunDir: [-Math.sin(cel * Math.PI * 2), Math.cos(cel * Math.PI * 2), 0],
            sunset: sunset, voidColor: [fog[0] * 0.3, fog[1] * 0.3, fog[2] * 0.4],
            celestial: cel, starBright: clamp((0.25 - c) * 2, 0, 1) * 0.9 * (1 - rain),
            sunAlpha: 1 - rain, rain: rain, moonPhase: Math.floor(time / 24000) % 8,
            fogNear: R * 0.6, fogFar: R * 0.95, nightTint: [0.55, 0.62, 0.95],
            cloudColor: [lerp(0.15, 1, br), lerp(0.15, 1, br), lerp(0.2, 1, br)],
        };
    }

    /* ======================== 渲染 ======================== */
    function project(vp, x, y, z, W, H) {
        var cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12];
        var cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13];
        var cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
        if (cw <= 0) return null;
        return [(cx / cw * 0.5 + 0.5) * W, (0.5 - cy / cw * 0.5) * H];
    }

    function drawEntities(r, env, labels) {
        var gl = r.gl;
        gl.enable(gl.DEPTH_TEST); gl.enable(gl.CULL_FACE);
        var cam = r.camPos;
        var t = S.timeSec;
        for (var i = 0; i < S.entities.length; i++) {
            var e = S.entities[i];
            var ex = e.x, ey = e.y + S.yOffset, ez = e.z;
            var dx = ex - cam[0], dz = ez - cam[2];
            if (dx * dx + dz * dz > (r.renderDist * 16 + 8) * (r.renderDist * 16 + 8)) continue;
            var lid = S.world.getLight(Math.floor(ex), Math.floor(ey + 1), Math.floor(ez));
            var light = [clamp((lid >> 4) / 15, 0.15, 1), clamp((lid & 15) / 15, 0, 1)];
            var m = M4.create();
            if (isItemLike(e)) {
                var mb = iconMesh(blockId(e.name));
                if (!mb) continue;
                M4.translate(m, ex, ey + 0.25 + Math.sin(t * 2 + e.id) * 0.07, ez);
                M4.rotY(m, t * 0.8 + e.id);
                M4.scale(m, 0.28, 0.28, 0.28);
                M4.translate(m, -0.5, -0.5, -0.5);
                r.drawMesh(mb, m, env, [1, 1]);
            } else {
                var md = entModel(e);
                M4.translate(m, ex, ey, ez);
                M4.rotY(m, -(e.yaw || 0));
                var sc = e.baby ? 0.5 : 0.9375;
                M4.scale(m, sc, sc, sc);
                var walk = Math.sin(t * 7 + e.id) * 0.35;
                var poses = {
                    rarm: { rx: walk }, larm: { rx: -walk },
                    rleg: { rx: -walk }, lleg: { rx: walk },
                    leg0: { rx: -walk }, leg1: { rx: walk },
                    leg2: { rx: walk }, leg3: { rx: -walk },
                    head: { rx: clamp(-(e.pitch || 0), -0.6, 0.6) },
                };
                var opts = {};
                if (e.onFire) opts.overlay = [1, 0.4, 0, 0.3];
                try { r.drawModel(md[0], md[1], m, poses, light, env, opts); } catch (err) { }
                if (md[0] === 'spider') {
                    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE); gl.depthFunc(gl.LEQUAL);
                    try { r.drawModel('spider', 'spider_eyes', m, poses, [1, 1], env, {}); } catch (err) { }
                    gl.disable(gl.BLEND); gl.depthFunc(gl.LESS);
                }
            }
            if (labels && (e.display || e.name) && dx * dx + dz * dz < 36 * 36) {
                labels.push({ x: ex, y: ey + (isItemLike(e) ? 0.6 : 2.05), z: ez, text: e.display || e.name, fire: !!e.onFire });
            }
        }
    }

    function drawSelf(r, env) {
        var st = S.state;
        if (!st) return;
        var x = S.cam.x, y = S.cam.y, z = S.cam.z;
        var m = M4.create();
        M4.translate(m, x, y, z);
        M4.rotY(m, -S.yaw);
        M4.scale(m, 0.9375, 0.9375, 0.9375);
        var walk = Math.sin(S.timeSec * 8) * 0.3;
        var poses = { rarm: { rx: walk - (S.swing > 0 ? 1.2 : 0) }, larm: { rx: -walk }, rleg: { rx: -walk }, lleg: { rx: walk }, head: { rx: -S.pitch } };
        var lid = S.world.getLight(Math.floor(x), Math.floor(y + 1), Math.floor(z));
        try { r.drawModel('steve', 'steve', m, poses, [clamp((lid >> 4) / 15, 0.2, 1), clamp((lid & 15) / 15, 0, 1)], env, {}); } catch (e) { }
    }

    function drawSelection(r, env) {
        if (S.targetEntity) return;
        var t = S.target;
        if (!t) return;
        var b = BLOCKS[t.id];
        var x0 = t.x + 0.002, y0 = t.y + 0.002, z0 = t.z + 0.002;
        var x1 = t.x + 0.998, y1 = t.y + 0.998, z1 = t.z + 0.998;
        if (b && b.shape === SH_BOXES && b.boxes) {
            try {
                var bb = b.boxes(0);
                if (bb && bb.length) {
                    var q = bb[0];
                    x0 = t.x + q[0] / 16; y0 = t.y + q[1] / 16; z0 = t.z + q[2] / 16;
                    x1 = t.x + q[3] / 16; y1 = t.y + q[4] / 16; z1 = t.z + q[5] / 16;
                }
            } catch (e) { }
        }
        var v = [];
        function edge(a, b) { v.push(a[0], a[1], a[2], 1, 1, 1, 1, b[0], b[1], b[2], 1, 1, 1, 1); }
        var A = [x0, y0, z0], B = [x1, y0, z0], C = [x1, y0, z1], D = [x0, y0, z1];
        var E = [x0, y1, z0], F = [x1, y1, z0], G = [x1, y1, z1], H = [x0, y1, z1];
        edge(A, B); edge(B, C); edge(C, D); edge(D, A);
        edge(E, F); edge(F, G); edge(G, H); edge(H, E);
        edge(A, E); edge(B, F); edge(C, G); edge(D, H);
        r.drawLines(v, [1, 1, 1, 1]);
    }

    function render3D() {
        var r = S.renderer, gl = r.gl;
        r.resize();
        gl.viewport(0, 0, r.canvas.width, r.canvas.height);
        var env = makeEnv();
        var eye = [S.cam.x, S.cam.y + 1.62, S.cam.z];
        var cam = eye, yaw = S.yaw, pitch = S.pitch;
        if (S.perspective > 0) {
            var look = lookDir();
            var d = S.perspective === 1 ? 4 : -4;
            cam = [eye[0] - look[0] * d, eye[1] - look[1] * d, eye[2] - look[2] * d];
            if (S.perspective === 2) { yaw += Math.PI; pitch = -pitch; }
        }
        var fov = 70 * (S.keys.ControlLeft || S.sprintToggle ? 1.09 : 1);
        r.setCamera(cam, yaw, pitch, fov, null);
        if (S.world.skyAt(Math.floor(eye[0]), Math.floor(eye[1]), Math.floor(eye[2])) < 3) {
            gl.clearColor(0.02, 0.02, 0.03, 1);
        } else {
            gl.clearColor(env.fogColor[0], env.fogColor[1], env.fogColor[2], 1);
        }
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        r.drawSky(env);
        r.drawTerrain(env);
        var labels = [];
        drawEntities(r, env, labels);
        if (S.perspective > 0) drawSelf(r, env);
        if (S.perspective === 0 && S.target) drawSelection(r, env);
        r.drawTranslucent(env);
        r.drawClouds(env, cam[0], cam[2]);
        S.labels = labels;
    }

    /* ======================== HUD ======================== */
    function hudText(t, x, y, color, size, align, outline) {
        var c = HUDCTX;
        c.font = (size || 12) + 'px "Microsoft YaHei","PingFang SC",sans-serif';
        c.textAlign = align || 'left';
        c.textBaseline = 'top';
        if (outline !== false) {
            c.fillStyle = 'rgba(0,0,0,0.72)';
            c.fillText(t, x + 1, y + 1);
        }
        c.fillStyle = color || '#fff';
        c.fillText(t, x, y);
    }

    /** 手持物品中文名：物品不是方块，BID 查不到，走轻量词表；查不到再退回方块中文名/原名 */
    function itemLabel(n) {
        var s = String(n || '');
        var WHOLE = {
            torch: '火把', chest: '箱子', crafting_table: '工作台', furnace: '熔炉', bread: '面包', apple: '苹果',
            golden_apple: '金苹果', cooked_beef: '牛排', steak: '牛排', bow: '弓', crossbow: '弩', arrow: '箭',
            shield: '盾', fishing_rod: '钓鱼竿', flint_and_steel: '打火石', water_bucket: '水桶',
            lava_bucket: '熔岩桶', bucket: '桶', ender_pearl: '末影珍珠', diamond: '钻石', iron_ingot: '铁锭',
            gold_ingot: '金锭', stick: '木棍', redstone: '红石', book: '书', clock: '时钟', compass: '指南针',
            spyglass: '望远镜', elytra: '鞘翅', totem_of_undying: '不死图腾', nether_star: '下界之星'
        };
        if (WHOLE[s]) return WHOLE[s];
        var MAT = {
            netherite: '下界合金', diamond: '钻石', iron: '铁', golden: '金', gold: '金', leather: '皮革',
            chainmail: '锁链', stone: '石头', wooden: '木', wood: '木', turtle: '海龟', copper: '铜'
        };
        var SUF = {
            helmet: '头盔', chestplate: '胸甲', leggings: '护腿', boots: '靴子', sword: '剑',
            pickaxe: '镐', axe: '斧', shovel: '锹', hoe: '锄', horse_armor: '马铠'
        };
        var parts = s.split('_'), mat = '', suf = '';
        for (var i = 0; i < parts.length; i++) if (MAT[parts[i]]) { mat = MAT[parts[i]]; break; }
        var tail = parts[parts.length - 1];
        if (SUF[tail]) suf = SUF[tail];
        else if (WHOLE[tail]) suf = WHOLE[tail];
        if (mat && suf) return mat + suf;
        if (suf && !mat) return suf;
        try {
            var id = (typeof window.blockId === 'function') ? window.blockId(s) : undefined;
            if (typeof BID !== 'undefined' && BLOCKS[id] && BLOCKS[id].cn) return BLOCKS[id].cn;
        } catch (e) { }
        return s;
    }

    function drawHUD() {
        var c = HUDCTX, W = window.innerWidth, H = window.innerHeight;
        c.clearRect(0, 0, W, H);
        if (S.hideHud) { drawNotice(W, H); return; }

        // 准星
        var cx = W / 2, cy = H / 2;
        c.strokeStyle = S.targetEntity ? 'rgba(255,90,90,0.95)' : 'rgba(255,255,255,0.9)';
        c.lineWidth = 2;
        c.beginPath();
        c.moveTo(cx - 9, cy); c.lineTo(cx + 9, cy);
        c.moveTo(cx, cy - 9); c.lineTo(cx, cy + 9);
        c.stroke();

        // 实体名字标签
        if (S.labels && S.renderer) {
            var vp = S.renderer.vp;
            for (var i = 0; i < S.labels.length; i++) {
                var L = S.labels[i];
                var p = project(vp, L.x, L.y, L.z, W, H);
                if (!p || p[0] < -100 || p[0] > W + 100 || p[1] < -50 || p[1] > H + 50) continue;
                hudText(L.text, p[0], p[1], L.fire ? '#ffb454' : '#e8e8e8', 11, 'center');
            }
        }

        // 顶部状态条
        var st = S.state || {};
        var online = S.online && S.state && !S.state.offline;
        var bar = '假人 ' + (S.name || '—') + '  ·  ' +
            (online ? ('XYZ ' + Math.floor(st.x) + ' / ' + Math.floor(st.y) + ' / ' + Math.floor(st.z)) : '未连接 / 假人不在线') +
            '  ·  区块 ' + S.world.chunks.size + '  ·  ' + S.fps + ' FPS';
        if (S.loadProgress[1] > 0 && S.loadProgress[0] < S.loadProgress[1]) {
            bar += '  ·  载入 ' + S.loadProgress[0] + '/' + S.loadProgress[1];
        }
        c.fillStyle = 'rgba(0,0,0,0.45)';
        c.fillRect(0, 0, W, 26);
        hudText(bar, 10, 6, online ? '#d8f5d8' : '#ffd28a', 12, 'left', false);
        hudText(S.pointerLocked ? '鼠标已锁定' : '点击画面进入操控', W - 10, 6, S.pointerLocked ? '#9be89b' : '#ffd28a', 12, 'right', false);

        // 生命 / 饥饿 / 快捷栏
        var bw = Math.min(420, W - 24), bx = (W - bw) / 2, by = H - 78;
        var hearts = Math.max(0, Math.min(20, Math.round((typeof st.health === 'number' ? st.health : 20))));
        var food = Math.max(0, Math.min(20, Math.round((typeof st.food === 'number' ? st.food : 20))));
        hudText('❤ ' + (hearts / 2).toFixed(0) + '/10', bx, by - 18, '#ff7b7b', 12);
        hudText('🍗 ' + (food / 2).toFixed(0) + '/10', bx + bw - 70, by - 18, '#ffd08a', 12, 'right');
        if (typeof st.xp === 'number' && st.xp > 0) hudText('等级 ' + st.xp, bx + bw - 70, by - 34, '#8be88b', 12, 'right');

        var slotW = bw / 9;
        for (var k = 0; k < 9; k++) {
            var x0 = bx + k * slotW;
            var sel = k === ((typeof st.slot === 'number' ? st.slot : 0));
            c.fillStyle = sel ? 'rgba(255,255,255,0.30)' : 'rgba(0,0,0,0.45)';
            c.fillRect(x0 + 1, by, slotW - 2, 40);
            c.strokeStyle = sel ? '#ffffff' : 'rgba(255,255,255,0.28)';
            c.lineWidth = sel ? 3 : 1;
            c.strokeRect(x0 + 1.5, by + 0.5, slotW - 3, 39);
            hudText(String(k + 1), x0 + 5, by + 2, 'rgba(255,255,255,0.5)', 10, 'left', false);
        }
        var held = S.state && S.state.held;
        if (held && typeof st.slot === 'number') {
            var hx = bx + st.slot * slotW;
            hudText(itemLabel(held), hx + slotW / 2, by + 12, '#fff', 10, 'center');
            if (S.state && S.state.heldCount > 1) hudText(String(S.state.heldCount), hx + slotW - 5, by + 27, '#fff', 10, 'right');
        }

        // 准星信息 / 操作提示
        if (S.target) {
            var b = BLOCKS[S.target.id];
            hudText('准星：' + (b ? b.cn : '?') + '  (' + S.target.x + ',' + (S.target.y - S.yOffset) + ',' + S.target.z + ')', W / 2, H / 2 + 18, '#e0e0e0', 11, 'center');
        } else if (S.targetEntity) {
            hudText('准星：' + (S.targetEntity.display || S.targetEntity.name) + '  ' + S.targetEntity.dist + 'm', W / 2, H / 2 + 18, '#ffb0b0', 11, 'center');
        }
        var hint = S.isTouch
            ? '左摇杆移动 · 右侧滑动转视角 · 按钮：跳/潜/挖/用/丢/包 · 右上角切换画质'
            : (S.quality === 'low' ? '[流畅] ' : '') + 'WASD/方向键 移动 · 空格跳 · Shift 潜行 · Ctrl 疾跑 · 左键挖/打 · 右键放/用 · 中键取 · 滚轮换栏 · Q 丢 · E 背包 · T 聊天 · F5 视角 · R 重扫';
        hudText(hint, 10, H - 22, 'rgba(255,255,255,0.62)', 11, 'left', false);

        if (S.debug) {
            var dbg = [
                'Chunks ' + S.world.chunks.size + ' / sections ' + S.renderer.sections.size + ' / dirty ' + S.dirty.size,
                'Entities ' + S.entities.length + ' / cam ' + S.cam.x.toFixed(1) + ',' + S.cam.y.toFixed(1) + ',' + S.cam.z.toFixed(1),
                'yaw ' + S.yaw.toFixed(2) + ' pitch ' + S.pitch.toFixed(2) + ' / radius ' + S.radius,
            ];
            for (var d = 0; d < dbg.length; d++) hudText(dbg[d], 10, 32 + d * 15, '#b6e3ff', 11, 'left', false);
        }
        drawNotice(W, H);
    }

    function drawNotice(W, H) {
        if (!S.notice || performance.now() - S.noticeAt > 2600) return;
        hudText(S.notice, W / 2, H - 128, '#ffff88', 13, 'center');
    }

    /* ======================== 主循环 ======================== */
    function frame(now) {
        requestAnimationFrame(frame);
        var dt = now - S.lastFrame; S.lastFrame = now;
        if (dt > 250) dt = 250;
        S.timeSec += dt / 1000;
        S.frames++;
        if (now - S.fpsAt > 1000) { S.fps = S.frames; S.frames = 0; S.fpsAt = now; }
        if (S.swing > 0) S.swing--;
        if (S.paused) return;   // 切到别的栏时停渲染，避免白占 GPU
        // 假人还没进服 / 掉线 / 刚被重建：每 3 秒自动重订阅，进服后画面自己就出来了
        if (!S.online && S.name && S.socket && now - (S.lastRetry || 0) > 3000) {
            S.lastRetry = now;
            S.socket.emit('fp3d-sub', { name: S.name, radius: S.radius });
        }
        // low 档帧率节流：跳过本帧渲染（输入/网格化仍继续，控制不延迟）
        var minFrame = q().fps ? (1000 / q().fps) : 0;
        if (minFrame && now - S.lastRenderAt < minFrame - 1) return;
        S.lastRenderAt = now;
        try {
            meshBudget();
            updateCamera();
            updateTarget();
            if (now - (S.lastUnload || 0) > 2000) { S.lastUnload = now; unloadFar(); }
            render3D();
            // HUD 降频到 ~10Hz：准星与标签跟不上视角没关系，文字刷新够用即可
            if (!q().fps || now - S.lastHudAt > 100) { S.lastHudAt = now; drawHUD(); }
        } catch (e) {
            if (!S._errOnce) { S._errOnce = true; console.error('[3D] 渲染异常', e); notice('渲染异常：' + (e.message || e)); }
        }
    }

    /* ======================== Socket ======================== */
    function bindSocket() {
        var sk = S.socket;
        sk.on('connect', function () {
            S.online = false;
            if (S.name) sk.emit('fp3d-sub', { name: S.name, radius: S.radius });
        });
        sk.on('disconnect', function () { S.online = false; notice('与管理器的连接已断开，正在重连…'); });
        sk.on('fp3d-hello', function (d) {
            S.yOffset = d.yOffset || 64;
            S.height = d.height || 256;
            S.hello = true; S.online = true;
            BOOT.style.display = 'none';
            notice('已连接假人「' + d.name + '」，正在载入周围区块…');
        });
        sk.on('fp3d-error', function (d) {
            notice(d.error || '3D 视图错误');
            BOOT.style.display = 'flex';
            BOOT.textContent = '3D 视图：' + (d.error || '错误') + ' · 会自动重试';
        });
        sk.on('fp3d-state', function (d) {
            if (!d || d.name !== S.name) return;
            S.state = d;
            S.online = !d.offline;
            if (d.offline) {
                BOOT.style.display = 'flex';
                BOOT.textContent = (d.error || '假人不在线') + ' · 进服后会自动显示画面';
                return;
            }
            if (BOOT.style.display !== 'none') BOOT.style.display = 'none';
            if (!S.camInit) {
                S.camInit = true;
                S.cam.x = d.x; S.cam.y = d.y + S.yOffset; S.cam.z = d.z;
                S.yaw = d.yaw || 0; S.pitch = d.pitch || 0;
            }
        });
        sk.on('fp3d-entities', function (d) {
            if (!d || d.name !== S.name) return;
            S.entities = d.list || [];
        });
        sk.on('fp3d-chunks', function (d) {
            if (!d || d.name !== S.name) return;
            if (d.reset) clearWorld();
            for (var i = 0; i < d.chunks.length; i++) applyChunk(d.chunks[i]);
            if (d.progress) S.loadProgress = d.progress;
        });
        sk.on('inventory-data', function (d) {
            if (!d || d.name !== S.name) return;
            S.inv = d;
            if (S.invOpen) drawInv();
        });
        sk.on('bot-list', function (list) {
            // 假人被删掉/重建时给出提示
            if (S.name && Array.isArray(list) && !list.some(function (b) { return b.name === S.name; })) {
                S.online = false;
            }
        });
    }

    /** 主页面通过 postMessage 控制本 iframe：切换假人 / 暂停 / 恢复 / 重扫 */
    window.addEventListener('message', function (ev) {
        var d = ev.data;
        if (!d || !d.type) return;
        if (d.type === 'mfpm-3d-pause') {
            S.paused = true;
            S.keys = {}; S.mouse = [false, false, false]; S.sprintToggle = false;
            S.touchKeys = {}; resetStick();
            syncControls(); releasePointer();
            if (S.digging) { emitControl({ type: 'stopDig' }); S.digging = false; }
            if (S.invOpen) toggleInv(false);
            if (S.chatOpen) closeChat(false);
            if (S.socket) S.socket.emit('fp3d-unsub', {});
            return;
        }
        if (d.type === 'mfpm-3d-resume') {
            S.paused = false;
            if (S.socket && S.name) S.socket.emit('fp3d-sub', { name: S.name, radius: S.radius });
            return;
        }
        if (d.type === 'mfpm-3d-rescan') {
            emitControl({ type: 'rescan' });
            notice('已重新扫描周围区块');
            return;
        }
        // 设置页改了画质 / 按键：热更新，无需 iframe 重载
        if (d.type === 'mfpm-3d-config') {
            if (d.quality && QUALITY[d.quality] && d.quality !== S.quality) { S.quality = d.quality; applyQuality(); }
            if (d.bindings) { S.bindings = d.bindings; saveBindings(); notice('按键绑定已更新'); }
            return;
        }
        if (d.type === 'mfpm-3d-bot') return;
        var n = String(d.name || '');
        if (n === S.name) return;
        S.name = n;
        S.camInit = false; S.state = null; S.entities = []; S.inv = null;
        clearWorld(); S.loadProgress = [0, 0];
        if (!n) {
            notice('请在左侧先选中一个假人');
            BOOT.style.display = 'flex';
            BOOT.textContent = '请先在管理器里选中一个假人';
            return;
        }
        BOOT.style.display = 'flex';
        BOOT.textContent = '正在载入假人「' + n + '」的世界…';
        if (S.socket && !S.paused) {
            S.socket.emit('fp3d-unsub', {});
            S.socket.emit('fp3d-sub', { name: n, radius: S.radius });
        }
    });

    /* ======================== 启动 ======================== */
    async function start() {
        var params = new URLSearchParams(location.search);
        S.name = params.get('name') || '';
        S.bindings = loadBindings();
        S.quality = loadQuality();
        // URL 显式 radius 优先；否则按画质档给默认视距
        var pr = parseInt(params.get('radius'), 10);
        S.radius = pr > 0 ? Math.max(1, Math.min(5, pr)) : q().radius;
        if (!S.name) {
            BOOT.textContent = '请先在管理器里选中一个假人';
            // 仍然启动渲染器，等 postMessage 送来假人名
        } else {
            BOOT.textContent = '正在载入假人「' + S.name + '」的世界…';
        }

        try {
            S.world = new RemoteWorld();
            S.renderer = new Renderer(CANVAS);
            applyQuality();
            await S.renderer.init();
            S.gl = S.renderer.gl;
            S.renderer.buildIcons();
        } catch (e) { fatal(e); return; }

        resize();
        bindInput();
        setupTouch();
        S.socket = (typeof io === 'function') ? io() : null;
        if (!S.socket) { fatal(new Error('socket.io 客户端未加载')); return; }
        bindSocket();
        if (S.socket.connected && S.name) S.socket.emit('fp3d-sub', { name: S.name, radius: S.radius });

        // 告诉主页面 iframe 已经就绪，便于它立刻同步当前选中的假人
        try { window.parent.postMessage({ type: 'mfpm-3d-ready' }, '*'); } catch (e) { }
        S.started = true;
        S.fpsAt = performance.now(); S.lastFrame = performance.now();
        requestAnimationFrame(frame);
        if (S.name) notice('3D 视图已就绪 · ' + S.name);
    }

    if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', function () { start().catch(fatal); });
    else start().catch(fatal);
})();
