/**
 * 假人管理器插件（内置） · FakePlayer Manager
 *
 * 与 baritone / litematica 一样：这是一个「管理器侧」插件，不是 Minecraft Mod。
 * 它借由管理器已经连进服务器的假人（mineflayer 客户端，下称「控制端假人」）向服务器
 * 发送 carpet 的 /player 指令，从而批量管理 carpet 假人（spawn / kill / 列表 / 行为回放）。
 *
 * 与「行为录制 Mod」的联动：
 *   管理器已经能从 /rec Mod 导入 .mcrec.txt 行为录制（lib/recordings）。本插件把录制的
 *   帧（move/look/jump/sneak/sprint/hotbar/use/attack/chat）翻译成 carpet /player 子命令，
 *   按原时间轴推送给某个 carpet 假人 —— 也就是「把录制到的行为逻辑指派给假人回放」。
 *
 * 设计取舍：
 *   - 控制端假人：默认取第一个在线的管理器假人；也可在设置里指定 controllerBot。
 *     该假人必须对服务器有 carpet /player 权限（通常是 OP）。
 *   - 录制回放是「输入重放」：轨迹会因服务端物理/延迟逐步偏离，且 carpet 不支持传送，
 *     所以 spawn/dim 帧被忽略。诚实边界同 lib/replay.js。
 *
 * 命令（展示用，真正的驱动走面板/游戏内 Mod / REST）：
 *   /player <name> spawn [skin]   生成假人
 *   /player <name> kill           移除假人
 *   /player <name> list           列出全部假人
 *   /player <name> <forward|back|left|right|jump|sprint|sneak> [true|false]
 *   /player <name> look <yaw> <pitch>
 *   /player <name> hotbar <1-9>   /player <name> use|attack|drop|swap|mount|dismount
 *   /player <name> say <消息>
 */

'use strict';

const ID = 'fakeplayer';

/* ========== 默认设置 ========== */
const DEFAULTS = {
    controllerBot: '',          // 指定控制端假人名字；留空=自动取第一个在线假人
    logCommands: true,          // 是否把下发的 /player 指令记日志
};

/* ========== 运行时状态 ========== */
let ctx = null;
/** 已知假人名字集合（spawn 时写入，kill 时移除，持久化到 settings.players） */
const known = new Set();
/** name -> CarpetPlayback 会话 */
const sessions = new Map();

/* ---------- 设置读取 ---------- */
const S = {
    get(k) { const v = ctx.settings.get(k, undefined); return v === undefined ? DEFAULTS[k] : v; },
    set(k, v) { return ctx.settings.set(k, v); },
    all() { return { ...DEFAULTS, ...ctx.settings.all() }; },
};

/* ---------- 小工具 ---------- */
const now = () => Date.now();
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/* ---------- 控制端假人选择 ---------- */
function getController() {
    const name = S.get('controllerBot');
    if (name) {
        const b = ctx.getBot(String(name).trim());
        if (b && b.status === 'online') return b;
    }
    const online = ctx.bots().filter(b => b.status === 'online');
    return online[0] || null;
}

function sendCommand(name, sub) {
    const c = getController();
    if (!c) throw new Error('没有可用的控制端假人（需先连入带 carpet 的服务器）');
    const line = `/player ${name} ${sub}`;
    try { c.bot.chat(line); } catch (e) { throw new Error('发送指令失败：' + e.message); }
    if (S.get('logCommands')) ctx.log(`→ ${line}`, 'info');
    return line;
}

/**
 * 发送 /player list 并捕获返回，解析出假人名字列表。
 * carpet 的输出形如 "Fake players (2): alice, bob" 或 "There are 2 fake players: ..."。
 */
function carpetList(timeout = 2000) {
    return new Promise((resolve) => {
        const c = getController();
        if (!c) return resolve({ ok: false, error: '没有可用的控制端假人' });
        const bot = c.bot;
        let done = false;
        const out = [];
        const finish = (names) => {
            if (done) return;
            done = true;
            try { bot.removeListener('chat', onChat); bot.removeListener('message', onMsg); } catch (e) {}
            clearTimeout(timer);
            resolve({ ok: true, names });
        };
        const feed = (text) => {
            if (!text) return;
            const t = String(text);
            const m = t.match(/:\s*(.+)$/);
            const seg = m ? m[1] : t;
            const names = seg.split(/[,，]/).map(s => s.trim()).filter(n => /^[A-Za-z0-9_]{1,16}$/.test(n));
            if (names.length) names.forEach(n => { if (!out.includes(n)) out.push(n); });
        };
        const onChat = (u, msg) => feed(msg);
        const onMsg = (json) => { feed(json && json.text ? json.text : (json ? json.toString() : '')); };
        bot.on('chat', onChat);
        bot.on('message', onMsg);
        try { bot.chat('/player list'); } catch (e) { return resolve({ ok: false, error: '发送 /player list 失败' }); }
        const timer = setTimeout(() => finish(out), timeout);
    });
}

/* ================= 行为回放：MCREC → carpet /player ================= */

class CarpetPlayback {
    constructor({ name, frames, controller, speed = 1, onStatus }) {
        this.name = name;
        this.frames = frames || [];
        this.controller = controller;        // { name, status, bot } 来自 ctx.getBot
        this.speed = [0.5, 1, 2, 4].includes(speed) ? speed : 1;
        this.onStatus = onStatus || null;
        this.idx = 0;
        this.clock = 0;
        this.state = 'idle';                 // idle | running | paused | stopped | done
        this._timer = null;
        this._lastWall = null;
        this._lastPush = 0;
        // 已下发的控制态（仅在变化时才发指令，避免刷屏）
        this._sent = { forward: false, back: false, left: false, right: false, sprint: false, sneak: false };
        this._useHold = null;                // setInterval 句柄
        this._attackHold = null;
    }

    _ctrl(key, on) {
        on = !!on;
        if (this._sent[key] === on) return;
        this._sent[key] = on;
        sendCommand(this.name, `${key} ${on ? 'true' : 'false'}`);
    }

    start() {
        if (this.state === 'running') return { ok: false, error: '回放已在进行' };
        if (!this.controller || !this.controller.bot || this.controller.status !== 'online')
            return { ok: false, error: '控制端假人不在线' };
        if (!this.frames.length) return { ok: false, error: '录制无有效帧' };
        this.idx = 0; this.clock = 0; this._lastWall = now();
        this.state = 'running';
        this._push(true);
        this._timer = ctx.setInterval(() => this._tick(), 50);
        return { ok: true };
    }

    pause() {
        if (this.state !== 'running') return { ok: false, error: '当前没有在回放' };
        this.state = 'paused';
        this._releaseHolds();
        this._push(true);
        return { ok: true };
    }
    resume() {
        if (this.state !== 'paused') return { ok: false, error: '当前不在暂停态' };
        this.state = 'running'; this._lastWall = now(); this._push(true);
        return { ok: true };
    }
    stop() {
        if (this._timer) { ctx.clearTimer(this._timer); this._timer = null; }
        this._releaseHolds();
        this._resetControls();
        const was = this.state;
        this.state = 'stopped';
        if (was !== 'idle') ctx.log(`[/player ${this.name}] 行为回放已停止`, 'sys');
        this._push(true);
        return { ok: true };
    }
    setSpeed(s) {
        if (![0.5, 1, 2, 4].includes(s)) return { ok: false, error: '倍速只支持 0.5/1/2/4' };
        if (this.state === 'running' && this._lastWall != null) {
            this.clock += (now() - this._lastWall) * this.speed;
            this._lastWall = now();
        }
        this.speed = s; this._push(true);
        return { ok: true };
    }
    status() { return { name: this.name, state: this.state, clockMs: Math.round(this.clock), durationMs: this.durationMs(), frames: this.frames.length }; }
    durationMs() { return this.frames.length ? this.frames[this.frames.length - 1].t : 0; }

    _tick() {
        if (this.state !== 'running') return;
        const t = now();
        if (this._lastWall == null) this._lastWall = t;
        this.clock += (t - this._lastWall) * this.speed;
        this._lastWall = t;
        let guard = 0;
        while (this.idx < this.frames.length && this.frames[this.idx].t <= this.clock) {
            this._exec(this.frames[this.idx]);
            this.idx++;
            if (++guard > 5000) break;
        }
        if (this.idx >= this.frames.length) { this._finish(); return; }
        this._push(false);
    }

    _finish() {
        this.clock = this.durationMs();
        this.state = 'done';
        if (this._timer) { ctx.clearTimer(this._timer); this._timer = null; }
        this._releaseHolds();
        this._resetControls();
        ctx.log(`[/player ${this.name}] 行为回放完成`, 'ok');
        this._push(true);
    }

    _resetControls() {
        for (const k of ['forward', 'back', 'left', 'right', 'sprint', 'sneak']) this._ctrl(k, false);
    }
    _releaseHolds() {
        if (this._useHold) { clearInterval(this._useHold); this._useHold = null; }
        if (this._attackHold) { clearInterval(this._attackHold); this._attackHold = null; }
    }

    _exec(f) {
        switch (f.type) {
            case 'spawn':
            case 'dim':
                break; // carpet 假人不能传送，忽略
            case 'move': {
                const keys = String(f.keys || '').split('+');
                this._ctrl('forward', keys.includes('f'));
                this._ctrl('back', keys.includes('b'));
                this._ctrl('left', keys.includes('l'));
                this._ctrl('right', keys.includes('r'));
                this._ctrl('sprint', keys.includes('s'));
                this._ctrl('sneak', keys.includes('n'));
                break;
            }
            case 'look':
                sendCommand(this.name, `look ${Math.round(f.yaw)} ${Math.round(f.pitch)}`);
                break;
            case 'jump':
                if (f.state === 'on' || f.state === true || f.state === 'down') sendCommand(this.name, 'jump');
                break;
            case 'sneak':
                this._ctrl('sneak', f.state === 'on' || f.state === true);
                break;
            case 'sprint':
                this._ctrl('sprint', f.state === 'on' || f.state === true);
                break;
            case 'hotbar':
                sendCommand(this.name, `hotbar ${f.slot}`);
                break;
            case 'chat':
                sendCommand(this.name, `say ${f.text}`);
                break;
            case 'click': {
                if (f.button === 'right') {
                    if (f.state === 'down') {
                        if (!this._useHold) this._useHold = setInterval(() => { try { sendCommand(this.name, 'use'); } catch (e) {} }, 250);
                    } else if (this._useHold) { clearInterval(this._useHold); this._useHold = null; }
                } else { // left = attack / dig
                    if (f.state === 'down') {
                        if (!this._attackHold) this._attackHold = setInterval(() => { try { sendCommand(this.name, 'attack'); } catch (e) {} }, 250);
                    } else if (this._attackHold) { clearInterval(this._attackHold); this._attackHold = null; }
                }
                break;
            }
            default:
                break;
        }
    }

    _push(force) {
        if (!this.onStatus) return;
        const t = now();
        if (!force && t - this._lastPush < 500) return;
        this._lastPush = t;
        try { this.onStatus(this.status()); } catch (e) {}
    }
}

function startSession(name, frames, speed) {
    const c = getController();
    if (!c) throw new Error('没有可用的控制端假人');
    if (sessions.has(name)) sessions.get(name).stop();
    const pb = new CarpetPlayback({
        name, frames, controller: c, speed,
        onStatus: (st) => { try { ctx.ui.emit('play-status', st); } catch (e) {} },
    });
    const r = pb.start();
    if (!r.ok) throw new Error(r.error);
    sessions.set(name, pb);
    return pb;
}

/* ================= 已知假人集合持久化 ================= */
function loadKnown() {
    known.clear();
    const arr = (ctx.settings.get('players', []) || []).filter(n => typeof n === 'string');
    arr.forEach(n => known.add(n));
}
function saveKnown() {
    ctx.settings.set('players', [...known]);
}
function addKnown(name) { known.add(name); saveKnown(); }
function removeKnown(name) { known.delete(name); saveKnown(); }

/* ================= 面板 / REST / Mod 动作 ================= */

function statusAll() {
    const c = getController();
    return {
        ok: true,
        controller: c ? c.name : null,
        players: [...known],
        sessions: [...sessions.entries()].map(([n, s]) => s.status()),
        settings: S.all(),
        defaults: DEFAULTS,
        recordings: ctx.recordings ? ctx.recordings.list() : [],
    };
}

function panelApi() {
    return {
        'status': async () => statusAll(),
        'spawn': async (args) => {
            const name = String((args && args.name) || '').trim();
            if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) throw new Error('假人名字需为 1-16 位字母/数字/下划线');
            sendCommand(name, 'spawn');
            addKnown(name);
            return { ok: true, name };
        },
        'kill': async (args) => {
            const name = String((args && args.name) || '').trim();
            if (!name) throw new Error('先填假人名字');
            sendCommand(name, 'kill');
            removeKnown(name);
            return { ok: true, name };
        },
        'refresh': async () => {
            const r = await carpetList();
            if (r.ok) r.names.forEach(n => known.add(n)), saveKnown();
            return { ok: r.ok, names: r.ok ? r.names : [], error: r.error || null };
        },
        'play': async (args) => {
            const name = String((args && args.name) || '').trim();
            const rec = String((args && args.recording) || '').trim();
            if (!name) throw new Error('先选一个假人');
            if (!rec) throw new Error('先选一个行为录制');
            const frames = (args && args.frames) || (ctx.recordings ? ctx.recordings.readFrames(rec) : null);
            if (!frames || !frames.length) throw new Error('录制无有效帧');
            const pb = startSession(name, frames, Number(args.speed) || 1);
            return { ok: true, status: pb.status() };
        },
        'stop': async (args) => {
            const name = String((args && args.name) || '').trim();
            const pb = name ? sessions.get(name) : [...sessions.values()][0];
            if (!pb) throw new Error('当前没有进行中的回放');
            pb.stop();
            return { ok: true, name: pb.name };
        },
        'set-settings': async (args) => {
            const patch = (args && args.settings) || args || {};
            const next = {};
            for (const k of Object.keys(DEFAULTS)) if (k in patch) next[k] = patch[k];
            ctx.settings.set(next);
            return { ok: true, settings: S.all() };
        },
    };
}

/* ---------- Mod 动作（由 server.js modAction 路由，前缀 mod-） ---------- */
const modApi = {
    async 'mod-list'() {
        const r = await carpetList();
        const names = r.ok ? r.names : [...known];
        names.forEach(n => known.add(n)); saveKnown();
        const c = getController();
        return { ok: true, controller: c ? c.name : null, players: [...known], online: names };
    },
    async 'mod-spawn'(args) {
        const name = String((args && args.name) || '').trim();
        if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) throw new Error('假人名字需为 1-16 位字母/数字/下划线');
        sendCommand(name, 'spawn');
        addKnown(name);
        return { ok: true, name };
    },
    async 'mod-kill'(args) {
        const name = String((args && args.name) || '').trim();
        if (!name) throw new Error('缺少 name');
        sendCommand(name, 'kill');
        removeKnown(name);
        return { ok: true, name };
    },
    async 'mod-command'(args) {
        const name = String((args && args.name) || '').trim();
        const cmd = String((args && args.command) || '').trim();
        if (!name || !cmd) throw new Error('缺少 name 或 command');
        sendCommand(name, cmd);
        return { ok: true, name, command: cmd };
    },
    async 'mod-play'(args) {
        const name = String((args && args.name) || '').trim();
        const rec = String((args && args.recording) || '').trim();
        if (!name) throw new Error('缺少 name');
        if (!rec) throw new Error('缺少 recording');
        const frames = (args && args.frames) || (ctx.recordings ? ctx.recordings.readFrames(rec) : null);
        if (!frames || !frames.length) throw new Error('录制无有效帧');
        const pb = startSession(name, frames, Number(args.speed) || 1);
        return { ok: true, status: pb.status() };
    },
    async 'mod-stop'(args) {
        const name = String((args && args.name) || '').trim();
        const pb = name ? sessions.get(name) : [...sessions.values()][0];
        if (!pb) throw new Error('当前没有进行中的回放');
        pb.stop();
        return { ok: true, name: pb.name };
    },
    async 'mod-play-status'(args) {
        const name = String((args && args.name) || '').trim();
        const pb = name ? sessions.get(name) : [...sessions.values()][0];
        return { ok: true, status: pb ? pb.status() : { state: 'idle' } };
    },
};

/* ================= 注册 ================= */

function register(c) {
    ctx = c;
    loadKnown();

    if (c.router) {
        c.router.get('/status', (req, res) => res.json(statusAll()));
        c.router.post('/spawn', async (req, res) => { try { res.json(await panelApi().spawn(req.body || {})); } catch (e) { res.json({ ok: false, error: e.message }); } });
        c.router.post('/kill', async (req, res) => { try { res.json(await panelApi().kill(req.body || {})); } catch (e) { res.json({ ok: false, error: e.message }); } });
        c.router.post('/play', async (req, res) => { try { res.json(await panelApi().play(req.body || {})); } catch (e) { res.json({ ok: false, error: e.message }); } });
        c.router.post('/stop', async (req, res) => { try { res.json(await panelApi().stop(req.body || {})); } catch (e) { res.json({ ok: false, error: e.message }); } });
        c.router.get('/panel', (req, res) => res.json(PANEL));
    }

    for (const [action, fn] of Object.entries(panelApi())) c.ui.onCall(action, fn);
    for (const [action, fn] of Object.entries(modApi)) c.ui.onCall(action, fn);

    ctx.log('假人管理器插件已就绪：控制端假人 = ' + (getController() ? getController().name : '（待连接）'), 'ok');

    return function unregister() {
        for (const [n, s] of [...sessions.entries()]) { try { s.stop(); } catch (e) {} }
        sessions.clear();
    };
}

module.exports = {
    id: ID,
    name: 'FakePlayer Manager',
    version: '1.0.0',
    description: '借控制端假人用 carpet /player 指令管理假人（生成/移除/列表），并把行为录制指派给假人回放。',
    author: 'mfpm',
    apiVersion: 1,
    panel: true,
    commands: ['/player <name> spawn', '/player <name> kill', '/player <name> look', '/player <name> hotbar'],
    register,
};

/* ================= 面板 UI ================= */

const PANEL = {
    html: `
<div class="plug-card">
  <div class="plug-row">
    <label class="plug-lb" data-t="fp.controller">控制端</label>
    <span id="fpCtrl" class="dim">—</span>
    <button class="plug-btn sm" id="fpRefresh" data-t="fp.refresh">刷新列表</button>
  </div>

  <div class="plug-row">
    <input id="fpName" class="plug-in" placeholder="假人名字（字母/数字/下划线）" data-t-ph="fp.namePh" maxlength="16">
    <button class="plug-btn primary" id="fpSpawn" data-t="fp.spawn">生成</button>
    <button class="plug-btn danger" id="fpKill" data-t="fp.kill">移除</button>
  </div>

  <div class="bt-prog-wrap">
    <div class="bt-prog-head"><span data-t="fp.known">已知假人</span> <span id="fpCount" class="dim">0</span></div>
    <div id="fpList" class="fp-list"></div>
  </div>

  <details class="plug-details">
    <summary data-t="fp.playTitle">行为回放（指派给假人）</summary>
    <div class="plug-row">
      <select id="fpRec" class="plug-sel"></select>
      <select id="fpTarget" class="plug-sel"></select>
    </div>
    <div class="plug-row">
      <label class="plug-lb" data-t="fp.speed">倍速</label>
      <select id="fpSpeed" class="plug-sel">
        <option value="0.5">0.5×</option><option value="1" selected>1×</option>
        <option value="2">2×</option><option value="4">4×</option>
      </select>
      <button class="plug-btn primary" id="fpPlay" data-t="fp.play">回放</button>
      <button class="plug-btn" id="fpStop" data-t="fp.stop">停止</button>
    </div>
    <div class="fp-meta" id="fpMeta"></div>
  </details>

  <details class="plug-details">
    <summary data-t="fp.settings">设置</summary>
    <div class="plug-row">
      <label class="plug-lb" data-t="fp.ctrlBot">指定控制端假人</label>
      <input id="fpCtrlBot" class="plug-in" placeholder="留空=自动取第一个在线假人" data-t-ph="fp.ctrlPh">
    </div>
    <div class="plug-row">
      <label class="plug-chk"><input type="checkbox" id="fpLog"> <span data-t="fp.logCmd">记录下发的 /player 指令</span></label>
    </div>
    <div class="plug-row"><button class="plug-btn primary" id="fpSave" data-t="fp.save">保存设置</button></div>
  </details>
</div>`,
    js: `
(function(){
  var root = document.getElementById('fpRoot');
  if(!root) return;
  var P = window.PluginPanel;
  if(!P){ root.innerHTML = '<div class="plug-empty">面板容器未就绪</div>'; return; }

  function curName(){ return (P.$('#fpName')||{}).value || ''; }

  async function refresh(){
    var st = await P.call('fakeplayer','status');
    P.text('#fpCtrl', st.controller ? st.controller : P.t('fp.none','（无，需先连入带 carpet 的服务器）'));
    var list = P.$('#fpList');
    if(list){ list.innerHTML = (st.players||[]).map(function(n){
      return '<span class="fp-chip" data-n="'+n+'">'+n+'</span>';
    }).join('') || '<span class="dim">（无）</span>';
      P.$('#fpCount') && (P.$('#fpCount').textContent = (st.players||[]).length);
      list.querySelectorAll('.fp-chip').forEach(function(ch){
        ch.addEventListener('click', function(){ var i=P.$('#fpName'); if(i) i.value = ch.getAttribute('data-n'); });
      });
    }
    // 录制下拉
    var rec = P.$('#fpRec');
    if(rec){ rec.innerHTML = (st.recordings||[]).map(function(r){ return '<option value="'+r.name+'">'+r.name+'（'+(r.durationMs?Math.round(r.durationMs/1000):0)+'s）</option>'; }).join('') || '<option value="">（无录制，先在“行为录制”页导入）</option>'; }
    var tgt = P.$('#fpTarget');
    if(tgt){ tgt.innerHTML = (st.players||[]).map(function(n){ return '<option value="'+n+'">'+n+'</option>'; }).join('') || '<option value="">（无假人）</option>'; }
    renderSettings(st.settings);
    renderSessions(st.sessions||[]);
  }

  function renderSettings(s){
    if(!s) return;
    P.setVal('#fpCtrlBot', s.controllerBot||'');
    P.setCheck('#fpLog', s.logCommands!==false);
  }
  function renderSessions(arr){
    var meta = P.$('#fpMeta'); if(!meta) return;
    if(!arr.length){ meta.textContent=''; return; }
    meta.textContent = arr.map(function(s){ return s.name+': '+s.state+' '+(Math.round(s.clockMs/100)/10)+'/'+(Math.round(s.durationMs/100)/10)+'s'; }).join(' · ');
  }

  P.$('#fpSpawn') && P.$('#fpSpawn').addEventListener('click', async function(){
    try{ var r = await P.call('fakeplayer','spawn',{name:curName()}); P.toast('已生成 '+r.name); refresh(); }
    catch(e){ P.toast(e.message||String(e), true); }
  });
  P.$('#fpKill') && P.$('#fpKill').addEventListener('click', async function(){
    try{ var r = await P.call('fakeplayer','kill',{name:curName()}); P.toast('已移除 '+r.name); refresh(); }
    catch(e){ P.toast(e.message||String(e), true); }
  });
  P.$('#fpRefresh') && P.$('#fpRefresh').addEventListener('click', async function(){
    try{ var r = await P.call('fakeplayer','refresh'); P.toast(r.ok?('已刷新：'+(r.names||[]).join(', ')||'无'):(r.error||'刷新失败')); refresh(); }
    catch(e){ P.toast(e.message||String(e), true); }
  });
  P.$('#fpPlay') && P.$('#fpPlay').addEventListener('click', async function(){
    try{
      var r = await P.call('fakeplayer','play',{ name: P.getVal('#fpTarget'), recording: P.getVal('#fpRec'), speed: Number(P.getVal('#fpSpeed'))||1 });
      P.toast('开始回放：'+r.status.name); refresh();
    }catch(e){ P.toast(e.message||String(e), true); }
  });
  P.$('#fpStop') && P.$('#fpStop').addEventListener('click', async function(){
    try{ var r = await P.call('fakeplayer','stop',{ name: P.getVal('#fpTarget') }); P.toast('已停止'); refresh(); }
    catch(e){ P.toast(e.message||String(e), true); }
  });
  P.$('#fpSave') && P.$('#fpSave').addEventListener('click', async function(){
    try{
      await P.call('fakeplayer','set-settings',{ settings:{
        controllerBot: P.getVal('#fpCtrlBot'),
        logCommands: P.getCheck('#fpLog')
      }});
      P.toast(P.t('fp.saved','已保存'));
    }catch(e){ P.toast(e.message||String(e), true); }
  });

  P.on('fakeplayer','play-status', function(d){ renderSessions([d]); });
  refresh();
})();`,
    i18n: {
        zh: {
            'fp.controller': '控制端', 'fp.refresh': '刷新列表', 'fp.namePh': '假人名字',
            'fp.spawn': '生成', 'fp.kill': '移除', 'fp.known': '已知假人', 'fp.none': '（无，需先连入带 carpet 的服务器）',
            'fp.playTitle': '行为回放（指派给假人）', 'fp.speed': '倍速', 'fp.play': '回放', 'fp.stop': '停止',
            'fp.settings': '设置', 'fp.ctrlBot': '指定控制端假人', 'fp.ctrlPh': '留空=自动取第一个在线假人',
            'fp.logCmd': '记录下发的 /player 指令', 'fp.save': '保存设置', 'fp.saved': '已保存',
        },
        en: {
            'fp.controller': 'Controller', 'fp.refresh': 'Refresh', 'fp.namePh': 'Fake player name',
            'fp.spawn': 'Spawn', 'fp.kill': 'Kill', 'fp.known': 'Known fake players', 'fp.none': '(none; connect to a carpet server first)',
            'fp.playTitle': 'Behavior playback (assign to fake player)', 'fp.speed': 'Speed', 'fp.play': 'Play', 'fp.stop': 'Stop',
            'fp.settings': 'Settings', 'fp.ctrlBot': 'Controller bot', 'fp.ctrlPh': 'blank = auto-pick first online bot',
            'fp.logCmd': 'Log /player commands sent', 'fp.save': 'Save', 'fp.saved': 'Saved',
        },
    },
};
