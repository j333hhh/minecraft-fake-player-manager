/**
 * 假人管理器插件（内置） · XP Farm 刷经验
 *
 * 与 fakeplayer / baritone / litematica 一样：这是「管理器侧」插件，不是 Minecraft Mod。
 * 它借由管理器已经连进服务器的控制端假人（mineflayer 客户端）向 carpet 发送 /player
 * 指令，驱动一个 carpet 假人在经验农场里自动攻击指定生物来刷经验。
 *
 * 工作流：
 *   1. 用户在某座经验农场（刷怪笼 / 漏斗水流 / 刷怪塔等）的击杀点放一个 carpet 假人，
 *      并让管理器以「控制端假人」身份连入（该假人需有 carpet /player 权限，通常 OP）。
 *   2. 本插件按设定间隔：控制端感知最近的目标生物 → 计算朝向(yaw/pitch) → 下发
 *      /player <fp> look <yaw> <pitch> 与 /player <fp> attack，让假人左键攻击该生物。
 *   3. 击杀掉落的经验由该 carpet 假人拾取（carpet 默认假人会捡物），经验累积在假人身上。
 *
 * 诚实边界：
 *   - carpet 的 attack 是「看哪打哪」的瞬时左键，能否命中取决于假人准星是否压在生物上、
 *     且生物在攻击距离内。本插件通过控制端感知最近生物并把假人朝向它来逼近，但在开阔地
 *     或生物乱跑时命中率会下降；最适合「生物被聚拢到固定击杀点」的农场布局。
 *   - 经验累积在 carpet 假人身上，管理器无法直接读取假人的经验值，故面板只统计
 *     「已发送攻击次数 / 已瞄准次数 / 运行时长 / 错误数」。
 */

'use strict';

const ID = 'xpfarm';

/* ========== 默认设置 ========== */
const DEFAULTS = {
    botName: '',            // 控制端假人名字；留空=自动取第一个在线假人
    fakePlayer: '',          // 被驱动的 carpet 假人名；留空=插件自动 spawn 一个 'xpfarm_bot'
    targets: ['zombie', 'skeleton', 'creeper', 'spider'], // 目标生物（minecraft-data 实体名）
    intervalMs: 600,         // 攻击节拍（毫秒）
    weaponSlot: 0,           // 持武器栏位 0-8；-1=不切换
    lookAheadMs: 70,        // look 与 attack 之间的间隔
    searchRadius: 12,        // 感知最近目标的半径
    autoRespawn: true,       // 假人不在了自动重生
    logActions: false,       // 是否把每次攻击记日志（刷屏警告）
};

let ctx = null;
const known = new Set();     // 已知 carpet 假人名（用于自动重生判定）

const S = {
    get(k) { const v = ctx ? ctx.settings.get(k, undefined) : undefined; return v === undefined ? DEFAULTS[k] : v; },
    set(k, v) { return ctx.settings.set(k, v); },
    all() { return ctx ? { ...DEFAULTS, ...ctx.settings.all() } : { ...DEFAULTS }; },
};

/* ========== 运行时状态 ========== */
let running = false;
let timer = null;
let session = { attacks: 0, looks: 0, errors: 0, startMs: 0, lastTarget: '', lastError: '' };

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/* ========== 控制端假人选择 ========== */
function getController() {
    const name = S.get('botName');
    if (name) {
        const b = ctx.getBot(String(name).trim());
        if (b && b.status === 'online') return b;
    }
    const online = ctx.bots().filter(b => b.status === 'online');
    return online[0] || null;
}

function sendCommand(fp, sub) {
    const c = getController();
    if (!c) throw new Error('没有可用的控制端假人（需先连入带 carpet 的服务器）');
    const line = `/player ${fp} ${sub}`;
    try { c.bot.chat(line); } catch (e) { throw new Error('发送指令失败：' + e.message); }
    if (S.get('logActions')) ctx.log(`→ ${line}`, 'info');
    return line;
}

/* ========== hostile 生物清单（来自 minecraft-data） ========== */
function hostileList(version) {
    try {
        const mc = ctx.require('minecraft-data')(version || '1.21.1');
        const arr = mc.entitiesArray || Object.values(mc.entitiesByName);
        return arr
            .filter(e => e && e.type === 'hostile')
            .map(e => ({ name: e.name, displayName: e.displayName || e.name }))
            .sort((a, b) => a.name.localeCompare(b.name));
    } catch (e) {
        return [];
    }
}

/* ========== 计算从 bot 眼睛到目标的 look 角度（度） ========== */
function lookAngles(bot, target) {
    const pos = bot.entity.position;
    const eye = pos.offset(0, bot.entity.height * 0.9, 0);
    const dx = target.position.x - eye.x;
    const dy = target.position.y - eye.y;
    const dz = target.position.z - eye.z;
    const yaw = Math.atan2(-dx, -dz) * 180 / Math.PI;
    const r = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    const pitch = -Math.asin(dy / r) * 180 / Math.PI;
    return { yaw: +yaw.toFixed(2), pitch: +pitch.toFixed(2) };
}

/* ========== 感知最近目标生物 ========== */
function nearestTarget(bot, targets, radius) {
    if (typeof bot.nearestEntity !== 'function') return null;
    const set = new Set(targets.map(t => String(t).toLowerCase()));
    const e = bot.nearestEntity((ent) => {
        if (ent.type !== 'mob' && ent.type !== 'monster' && ent.type !== 'hostile') return false;
        const nm = (ent.name || '').toLowerCase();
        if (set.has(nm)) return true;
        // 兜底：部分版本实体名带 minecraft: 前缀
        return set.has(nm.replace(/^minecraft:/, ''));
    });
    if (!e) return null;
    const d = e.position.distanceTo(bot.entity.position);
    return d <= radius ? e : null;
}

/* ========== 确保 carpet 假人在线（必要时自动 spawn） ========== */
async function ensureFakePlayer() {
    let fp = S.get('fakePlayer');
    if (!fp) {
        fp = 'xpfarm_bot';
        if (!known.has(fp)) {
            try { sendCommand(fp, 'spawn'); known.add(fp); ctx.log(`已自动生成 carpet 假人 ${fp}`, 'ok'); }
            catch (e) { throw new Error('自动生成假人失败：' + e.message); }
            await sleep(800);
        }
    } else if (!known.has(fp)) {
        known.add(fp); // 假定用户已用 fakeplayer 插件生成；仅记录
    }
    return fp;
}

/* ========== 单拍：瞄准 + 攻击 ========== */
async function tick() {
    if (!running) return;
    const c = getController();
    if (!c) { session.errors++; session.lastError = '控制端假人不在线'; return; }
    const bot = c.bot;

    let fp;
    try { fp = await ensureFakePlayer(); }
    catch (e) { session.errors++; session.lastError = e.message; return; }

    // 武器栏
    const wslot = Number(S.get('weaponSlot'));
    if (wslot >= 0 && wslot <= 8) {
        try { sendCommand(fp, `hotbar ${wslot + 1}`); } catch (e) { /* ignore */ }
    }

    const targets = S.get('targets') || [];
    const radius = Number(S.get('searchRadius')) || 12;
    const e = nearestTarget(bot, targets, radius);
    if (!e) { session.lastError = '附近无目标生物'; return; }

    const { yaw, pitch } = lookAngles(bot, e);
    try {
        sendCommand(fp, `look ${yaw} ${pitch}`);
        session.looks++;
        session.lastTarget = e.name || '?';
        await sleep(Number(S.get('lookAheadMs')) || 70);
        sendCommand(fp, 'attack');
        session.attacks++;
        if (S.get('logActions')) ctx.log(`攻击 ${e.name} @${Math.round(e.position.distanceTo(bot.entity.position))}m`, 'info', c.name);
    } catch (err) {
        session.errors++;
        session.lastError = err.message;
        // 连续失败且开启自动重生时，尝试重生假人
        if (S.get('autoRespawn') && session.errors % 5 === 0) {
            try { sendCommand(fp, 'kill'); await sleep(500); known.delete(fp); }
            catch (_) { /* ignore */ }
        }
    }
}

/* ========== 面板/REST 动作 ========== */
const panelApi = () => ({
    async start() {
        if (running) return { ok: false, error: '已在运行' };
        const c = getController();
        if (!c) return { ok: false, error: '没有可用的控制端假人（需先连入带 carpet 的服务器）' };
        running = true;
        session = { attacks: 0, looks: 0, errors: 0, startMs: Date.now(), lastTarget: '', lastError: '' };
        const iv = Math.max(100, Number(S.get('intervalMs')) || 600);
        timer = ctx.setInterval(() => { tick().catch(() => {}); }, iv);
        ctx.log('XP 刷怪开始：控制端=' + c.name + ' 目标=' + (S.get('targets') || []).join(','), 'ok');
        return { ok: true };
    },
    stop() {
        if (!running) return { ok: false, error: '未在运行' };
        running = false;
        if (timer) { ctx.clearTimer(timer); timer = null; }
        ctx.log('XP 刷怪已停止', 'ok');
        return { ok: true };
    },
    status() {
        const dur = running ? Date.now() - session.startMs : 0;
        return {
            running,
            attacks: session.attacks,
            looks: session.looks,
            errors: session.errors,
            durationMs: dur,
            lastTarget: session.lastTarget,
            lastError: session.lastError,
            targets: S.get('targets'),
            fakePlayer: S.get('fakePlayer') || 'xpfarm_bot(自动)',
            controller: getController() ? getController().name : null,
        };
    },
    listMobs() {
        const c = getController();
        const ver = c ? c.bot.version : '1.21.1';
        return { ok: true, version: ver, mobs: hostileList(ver) };
    },
    setTargets(args) {
        const t = Array.isArray(args && args.targets) ? args.targets.map(String) : null;
        if (!t) return { ok: false, error: 'targets 必须是数组' };
        S.set('targets', t);
        return { ok: true, targets: t };
    },
    setSettings(args) {
        const s = (args && args.settings) || {};
        for (const k of Object.keys(DEFAULTS)) {
            if (k in s) {
                if (k === 'targets' && !Array.isArray(s[k])) continue;
                S.set(k, s[k]);
            }
        }
        if (Array.isArray(s.targets)) S.set('targets', s.targets.map(String));
        return { ok: true, settings: S.all() };
    },
    getSettings() { return { ok: true, settings: S.all() }; },
});

/* ========== 注册 ========== */
function register(c) {
    ctx = c;
    if (c.router) {
        c.router.get('/status', (req, res) => res.json(panelApi().status()));
        c.router.post('/start', async (req, res) => { try { res.json(await panelApi().start()); } catch (e) { res.json({ ok: false, error: e.message }); } });
        c.router.post('/stop', async (req, res) => { try { res.json(await panelApi().stop()); } catch (e) { res.json({ ok: false, error: e.message }); } });
        c.router.get('/mobs', (req, res) => res.json(panelApi().listMobs()));
        c.router.get('/panel', (req, res) => res.json(PANEL));
    }
    for (const [action, fn] of Object.entries(panelApi())) c.ui.onCall(action, fn);

    ctx.log('XP 刷怪插件已就绪：控制端 = ' + (getController() ? getController().name : '（待连接）'), 'ok');

    return function unregister() {
        if (timer) { try { ctx.clearTimer(timer); } catch (e) {} timer = null; }
        running = false;
    };
}

module.exports = {
    id: ID,
    name: 'XP Farm 刷经验',
    version: '1.0.0',
    description: '借控制端假人用 carpet /player 指令驱动 carpet 假人自动攻击指定生物刷经验。',
    author: 'mfpm',
    apiVersion: 1,
    panel: true,
    commands: ['/player <name> look', '/player <name> attack', '/player <name> hotbar'],
    register,
};

/* ================= 面板 UI ================= */
const PANEL = {
    html: `
<div class="plug-card">
  <div class="plug-row">
    <label class="plug-lb" data-t="xf.controller">控制端</label>
    <span id="xfCtrl" class="dim">—</span>
    <button class="plug-btn sm" id="xfMobs" data-t="xf.mobs">刷新生物</button>
  </div>

  <div class="plug-row">
    <label class="plug-lb" data-t="xf.fp">假人名</label>
    <input id="xfFp" class="plug-in" placeholder="留空=自动生成 xpfarm_bot" data-t-ph="xf.fpPh" maxlength="16">
  </div>

  <div class="bt-prog-wrap">
    <div class="bt-prog-head"><span data-t="xf.targets">目标生物（勾选）</span></div>
    <div id="xfMobList" class="xf-moblist"></div>
  </div>

  <div class="plug-row">
    <label class="plug-lb" data-t="xf.interval">节拍(ms)</label>
    <input id="xfInterval" class="plug-in sm" type="number" min="100" step="50" value="600">
    <label class="plug-lb" data-t="xf.slot">武器栏</label>
    <input id="xfSlot" class="plug-in sm" type="number" min="-1" max="8" value="0">
  </div>

  <div class="plug-row">
    <label class="plug-chk"><input type="checkbox" id="xfRespawn"> <span data-t="xf.respawn">自动重生</span></label>
    <label class="plug-chk"><input type="checkbox" id="xfLog"> <span data-t="xf.log">记录攻击</span></label>
  </div>

  <div class="plug-row">
    <button class="plug-btn primary" id="xfStart" data-t="xf.start">开始</button>
    <button class="plug-btn danger" id="xfStop" data-t="xf.stop">停止</button>
    <button class="plug-btn" id="xfSave" data-t="xf.save">保存</button>
  </div>

  <div class="fp-meta" id="xfMeta"></div>
</div>`,
    js: `
(function(){
  var root = document.getElementById('xfRoot');
  if(!root) return;
  var P = window.PluginPanel;
  if(!P){ root.innerHTML = '<div class="plug-empty">面板容器未就绪</div>'; return; }

  var allMobs = [];
  var chosen = {};

  async function refresh(){
    try{
      var st = await P.call('xpfarm','status');
      P.text('#xfCtrl', st.controller ? st.controller : P.t('xf.none','（无，需先连入带 carpet 的服务器）'));
      P.setVal('#xfFp', st.fakePlayer && st.fakePlayer.indexOf('(自动)')<0 ? st.fakePlayer : '');
      P.setVal('#xfInterval', st.intervalMs || 600);
      P.setVal('#xfSlot', st.weaponSlot != null ? st.weaponSlot : 0);
      P.setCheck('#xfRespawn', st.running ? true : true);
      P.setCheck('#xfLog', !!st.logActions);
      renderMeta(st);
    }catch(e){ P.toast(e.message||String(e), true); }
  }

  function renderMeta(st){
    var m = P.$('#xfMeta'); if(!m) return;
    if(!st.running){ m.textContent = P.t('xf.idle','空闲'); return; }
    var sec = Math.round(st.durationMs/1000);
    m.textContent = P.t('xf.stat','攻击 '+st.attacks+' · 瞄准 '+st.looks+' · 错误 '+st.errors+' · '+sec+'s') + (st.lastTarget?(' · '+st.lastTarget):'') + (st.lastError?(' · ⚠'+st.lastError):'');
  }

  async function loadMobs(){
    try{
      var r = await P.call('xpfarm','listMobs');
      allMobs = (r.mobs||[]);
      var sel = (await P.call('xpfarm','status')).targets || [];
      sel.forEach(function(n){ chosen[n]=true; });
      var box = P.$('#xfMobList');
      if(!box) return;
      box.innerHTML = allMobs.map(function(m){
        var on = chosen[m.name] ? 'checked' : '';
        return '<label class="xf-chip"><input type="checkbox" data-m="'+m.name+'" '+on+'> '+m.displayName+'</label>';
      }).join('') || '<span class="dim">（无可用生物）</span>';
      box.querySelectorAll('input[type=checkbox]').forEach(function(cb){
        cb.addEventListener('change', function(){ chosen[cb.getAttribute('data-m')] = cb.checked; });
      });
    }catch(e){ P.toast(e.message||String(e), true); }
  }

  function selectedTargets(){
    return allMobs.filter(function(m){ return chosen[m.name]; }).map(function(m){ return m.name; });
  }

  P.$('#xfStart') && P.$('#xfStart').addEventListener('click', async function(){
    try{
      await P.call('xpfarm','setTargets',{ targets: selectedTargets() });
      var r = await P.call('xpfarm','start');
      P.toast(r.ok ? P.t('xf.started','已开始') : (r.error||'失败'));
      refresh();
    }catch(e){ P.toast(e.message||String(e), true); }
  });
  P.$('#xfStop') && P.$('#xfStop').addEventListener('click', async function(){
    try{ await P.call('xpfarm','stop'); P.toast(P.t('xf.stopped','已停止')); refresh(); }
    catch(e){ P.toast(e.message||String(e), true); }
  });
  P.$('#xfMobs') && P.$('#xfMobs').addEventListener('click', async function(){ await loadMobs(); });
  P.$('#xfSave') && P.$('#xfSave').addEventListener('click', async function(){
    try{
      await P.call('xpfarm','setSettings',{ settings:{
        botName: '',
        fakePlayer: P.getVal('#xfFp'),
        intervalMs: Number(P.getVal('#xfInterval'))||600,
        weaponSlot: Number(P.getVal('#xfSlot'))||0,
        autoRespawn: P.getCheck('#xfRespawn'),
        logActions: P.getCheck('#xfLog'),
        targets: selectedTargets()
      }});
      P.toast(P.t('xf.saved','已保存'));
    }catch(e){ P.toast(e.message||String(e), true); }
  });

  P.on('xpfarm','play-status', function(){}); // 占位，避免前端报错
  refresh();
  loadMobs();
})();`,
    i18n: {
        zh: {
            'xf.controller': '控制端', 'xf.mobs': '刷新生物', 'xf.fp': '假人名', 'xf.fpPh': '留空=自动生成 xpfarm_bot',
            'xf.targets': '目标生物（勾选）', 'xf.interval': '节拍(ms)', 'xf.slot': '武器栏', 'xf.respawn': '自动重生',
            'xf.log': '记录攻击', 'xf.start': '开始', 'xf.stop': '停止', 'xf.save': '保存',
            'xf.none': '（无，需先连入带 carpet 的服务器）', 'xf.idle': '空闲',
            'xf.stat': '攻击 ', 'xf.started': '已开始', 'xf.stopped': '已停止', 'xf.saved': '已保存',
        },
        en: {
            'xf.controller': 'Controller', 'xf.mobs': 'Reload mobs', 'xf.fp': 'Fake player', 'xf.fpPh': 'blank = auto-spawn xpfarm_bot',
            'xf.targets': 'Target mobs (check)', 'xf.interval': 'Interval(ms)', 'xf.slot': 'Weapon slot', 'xf.respawn': 'Auto-respawn',
            'xf.log': 'Log attacks', 'xf.start': 'Start', 'xf.stop': 'Stop', 'xf.save': 'Save',
            'xf.none': '(none; connect to a carpet server first)', 'xf.idle': 'idle',
            'xf.stat': 'attacks ', 'xf.started': 'started', 'xf.stopped': 'stopped', 'xf.saved': 'saved',
        },
    },
};
