/**
 * 假人管理器插件（内置） · 磁石指南针自动创建
 *
 * 与 fakeplayer / xpfarm / autoname 一样：这是「管理器侧」插件，不是 Minecraft Mod。
 * 它借由管理器已经连进服务器的控制端假人（mineflayer 客户端）直接操作背包与方块：
 *
 * 工作流（针对控制端假人自己执行）：
 *   1. 在 8 格范围内查找所有磁石(lodestone)。
 *   2. 逐个检查磁石正上方(y+1)的告示牌，若其文本包含「指定内容」（留空=任意告示牌）则视为命中。
 *   3. 在控制端假人背包内找一个「未绑定磁石」的指南针(compass，无 LodestonePos NBT)。
 *   4. 把它移到快捷栏第一位(槽 36)，选中(quickbar 0)。
 *   5. 看向该磁石并右键使用(activateBlock) —— 指南针随即绑定到这块磁石。
 *   6. 把已绑定的指南针从背包丢出(tossStack)。
 *
 * 诚实边界：
 *   - 右键绑定需要假人站在磁石附近（交互距离约 4.5~6 格）。扫描半径给到 8 格以覆盖「发现」，
 *     但真正能绑定的是其中距离 <=5 格的；过远的会在结果里标记为 too_far 并跳过。
 *   - 未绑定/已绑定以指南针 NBT 是否含 LodestonePos 判定；部分版本若 chunk 尚未加载告示牌文本，
 *     会回退读取方块实体 NBT(front_text/Text1..4)，尽力兼容 1.13~1.21。
 *   - 丢出是整组(stack)丢出；若背包里是一组未绑定指南针，会一次绑定并丢出整组。
 */

'use strict';

const ID = 'lodestone';

/* ========== 默认设置 ========== */
const DEFAULTS = {
    botName: '',            // 控制端假人名字；留空=自动取第一个在线假人
    matchText: '',          // 告示牌需包含的字符串；留空=任意告示牌均命中
    range: 8,               // 查找磁石的半径（格）
    tossBound: true,        // 绑定后是否丢出已绑定指南针
    bindIntervalMs: 700,    // 连续绑定多块磁石时的间隔
};

let ctx = null;

const S = {
    get(k) { const v = ctx ? ctx.settings.get(k, undefined) : undefined; return v === undefined ? DEFAULTS[k] : v; },
    set(k, v) { return ctx.settings.set(k, v); },
    all() { return ctx ? { ...DEFAULTS, ...ctx.settings.all() } : { ...DEFAULTS }; },
};

/* ========== 运行时状态 ========== */
let running = false;
let timer = null;
let session = { scanned: 0, bound: 0, skipped: 0, errors: 0, startMs: 0, lastError: '' };

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/* ========== 控制端假人选择（与 xpfarm 一致） ========== */
function getController() {
    const name = S.get('botName');
    if (name) {
        const b = ctx.getBot(String(name).trim());
        if (b && b.status === 'online') return b;
    }
    const online = ctx.bots().filter(b => b.status === 'online');
    return online[0] || null;
}

/* ========== 指南针绑定状态判定 ========== */
function isCompass(item) { return item && item.name === 'compass'; }

function isBoundCompass(item) {
    if (!item || item.name !== 'compass') return false;
    try {
        const tag = item.nbt && item.nbt.value && item.nbt.value.tag;
        return !!(tag && tag.value && tag.value.LodestonePos);
    } catch (e) { return false; }
}

/* ========== 告示牌文本读取（兼容多种存储方式） ========== */
function jsonLine(x) {
    try {
        if (typeof x === 'string') { const o = JSON.parse(x); return (o && o.text) || ''; }
        if (x && x.value && x.value.text) return x.value.text;
        return '';
    } catch (e) { return typeof x === 'string' ? x : ''; }
}

function readSign(bot, block) {
    if (!block || typeof block.name !== 'string' || block.name.indexOf('sign') < 0) return '';
    // 1) signText 字段（由 update_sign 包填充，1.20+ 主路径）
    if (Array.isArray(block.signText) && block.signText.some(l => l)) {
        return block.signText.join('\n');
    }
    // 2) 回退：直接读方块实体 NBT
    try {
        const be = bot.world && bot.world.getBlockEntity ? bot.world.getBlockEntity(block.position) : null;
        if (be && be.nbt) {
            const v = be.nbt.value;
            if (v.front_text && v.front_text.value && Array.isArray(v.front_text.value.messages.value)) {
                return v.front_text.value.messages.value.map(jsonLine).join('\n');
            }
            const lines = ['Text1', 'Text2', 'Text3', 'Text4'].map(k => v[k] ? jsonLine(v[k].value) : '');
            if (lines.some(l => l)) return lines.join('\n');
        }
    } catch (e) { /* ignore */ }
    return '';
}

/* ========== 扫描：返回命中磁石列表 ========== */
function scanLodestones(bot) {
    const range = Math.max(2, Number(S.get('range')) || 8);
    const match = (S.get('matchText') || '').trim();
    let positions;
    try {
        positions = bot.findBlocks({ matching: 'lodestone', maxDistance: range, count: 1024 });
    } catch (e) {
        positions = [];
    }
    const me = bot.entity.position;
    const results = [];
    for (const pos of positions) {
        const above = bot.blockAt(pos.offset(0, 1, 0));
        const signText = readSign(bot, above);
        const hit = match === '' ? true : signText.indexOf(match) >= 0;
        const dist = pos.distanceTo(me);
        results.push({
            pos, // 原始 Vec3，供 createAll 直接传入 bindLodestone
            x: pos.x, y: pos.y, z: pos.z,
            sign: signText,
            hit,
            distance: +dist.toFixed(2),
            inReach: dist <= 5, // 交互距离上界
        });
    }
    // 命中的排前面、近的排前面
    results.sort((a, b) => (b.hit - a.hit) || (a.distance - b.distance));
    return results;
}

/* ========== 绑定单块磁石（看向 + 使用 + 丢出） ========== */
async function bindLodestone(bot, pos) {
    const block = bot.blockAt(pos);
    if (!block || block.name !== 'lodestone') throw new Error(`(${pos.x},${pos.y},${pos.z}) 不是磁石`);

    const compass = bot.inventory.items().find(i => isCompass(i) && !isBoundCompass(i));
    if (!compass) throw new Error('背包内没有未绑定的指南针');

    // 移到快捷栏第一位（槽 36）并选中
    await bot.moveSlotItem(compass.slot, 36);
    bot.setQuickBarSlot(0);
    await sleep(90);

    // 看向磁石并右键使用（内部已 lookAt 并用当前手持物）
    await bot.activateBlock(block);
    await sleep(180);

    // 找到刚绑定的指南针（多半还在槽 36）
    const bound = bot.inventory.items().find(i => isCompass(i) && isBoundCompass(i) && i.slot === 36)
        || bot.inventory.items().find(i => isCompass(i) && isBoundCompass(i));
    if (!bound) throw new Error('绑定后未找到已绑定指南针（可能被占用或 chunk 未刷新）');

    if (S.get('tossBound') !== false) {
        await bot.tossStack(bound);
    }
    return bound;
}

/* ========== 批量创建：扫描命中磁石并逐一绑定 ========== */
async function createAll() {
    const c = getController();
    if (!c) throw new Error('没有可用的控制端假人（需先连入服务器）');
    const bot = c.bot;
    const list = scanLodestones(bot).filter(r => r.hit);
    const detail = [];
    for (const r of list) {
        if (!r.inReach) { session.skipped++; detail.push({ ...r, result: 'too_far' }); continue; }
        try {
            const bound = await bindLodestone(bot, r.pos);
            session.bound++;
            detail.push({ ...r, result: 'bound', item: bound ? (bound.customName || bound.displayName || 'compass') : 'compass' });
        } catch (e) {
            session.errors++;
            session.lastError = e.message;
            detail.push({ ...r, result: 'error', error: e.message });
        }
        await sleep(Math.max(100, Number(S.get('bindIntervalMs')) || 700));
    }
    session.scanned = list.length;
    return { ok: true, total: list.length, bound: session.bound, skipped: session.skipped, errors: session.errors, detail };
}

/* ========== 面板/REST 动作 ========== */
const panelApi = () => ({
    async start() {
        if (running) return { ok: false, error: '已在运行' };
        const c = getController();
        if (!c) return { ok: false, error: '没有可用的控制端假人（需先连入服务器）' };
        running = true;
        session = { scanned: 0, bound: 0, skipped: 0, errors: 0, startMs: Date.now(), lastError: '' };
        // 单发先执行一轮（即使后续被停止也会至少处理当前命中磁石）
        session.startMs = Date.now();
        timer = ctx.setInterval(() => { createAll().catch(() => {}); }, Math.max(500, Number(S.get('bindIntervalMs')) || 700) + 200);
        // 立即跑一轮
        createAll().catch(() => {});
        ctx.log('磁石指南针：控制端=' + c.name + ' 半径=' + (S.get('range') || 8) + ' 匹配="' + (S.get('matchText') || '(任意)') + '"', 'ok');
        return { ok: true };
    },
    stop() {
        if (!running) return { ok: false, error: '未在运行' };
        running = false;
        if (timer) { ctx.clearTimer(timer); timer = null; }
        ctx.log('磁石指南针已停止', 'ok');
        return { ok: true };
    },
    status() {
        const dur = running ? Date.now() - session.startMs : 0;
        return {
            running,
            scanned: session.scanned,
            bound: session.bound,
            skipped: session.skipped,
            errors: session.errors,
            durationMs: dur,
            lastError: session.lastError,
            matchText: S.get('matchText'),
            range: S.get('range'),
            tossBound: S.get('tossBound'),
            controller: getController() ? getController().name : null,
        };
    },
    async scan() {
        const c = getController();
        if (!c) return { ok: false, error: '没有可用的控制端假人（需先连入服务器）' };
        const list = scanLodestones(c.bot);
        return { ok: true, range: S.get('range'), matchText: S.get('matchText'), total: list.length, hits: list.filter(r => r.hit).length, list };
    },
    async create() {
        if (running) return { ok: false, error: '正在自动运行，请先停止' };
        try { return await createAll(); }
        catch (e) { return { ok: false, error: e.message }; }
    },
    setConfig(args) {
        const a = args || {};
        if ('matchText' in a) S.set('matchText', String(a.matchText || ''));
        if ('range' in a) S.set('range', Number(a.range) || 8);
        if ('tossBound' in a) S.set('tossBound', !!a.tossBound);
        if ('bindIntervalMs' in a) S.set('bindIntervalMs', Number(a.bindIntervalMs) || 700);
        if ('botName' in a) S.set('botName', String(a.botName || ''));
        return { ok: true, settings: S.all() };
    },
    getSettings() { return { ok: true, settings: S.all() }; },
});

/* ========== 注册 ========== */
function register(c) {
    ctx = c;
    if (c.router) {
        c.router.get('/status', (req, res) => res.json(panelApi().status()));
        c.router.get('/scan', async (req, res) => { try { res.json(await panelApi().scan()); } catch (e) { res.json({ ok: false, error: e.message }); } });
        c.router.post('/start', async (req, res) => { try { res.json(await panelApi().start()); } catch (e) { res.json({ ok: false, error: e.message }); } });
        c.router.post('/stop', async (req, res) => { try { res.json(await panelApi().stop()); } catch (e) { res.json({ ok: false, error: e.message }); } });
        c.router.post('/create', async (req, res) => { try { res.json(await panelApi().create()); } catch (e) { res.json({ ok: false, error: e.message }); } });
        c.router.post('/config', (req, res) => { try { res.json(panelApi().setConfig(req.body || {})); } catch (e) { res.json({ ok: false, error: e.message }); } });
        c.router.get('/panel', (req, res) => res.json(PANEL));
    }
    for (const [action, fn] of Object.entries(panelApi())) c.ui.onCall(action, fn);

    ctx.log('磁石指南针插件已就绪：控制端 = ' + (getController() ? getController().name : '（待连接）'), 'ok');

    return function unregister() {
        if (timer) { try { ctx.clearTimer(timer); } catch (e) {} timer = null; }
        running = false;
    };
}

module.exports = {
    id: ID,
    name: '磁石指南针自动创建',
    version: '1.0.0',
    description: '控制端假人自动查找磁石与告示牌，取未绑定指南针绑定后丢出。',
    author: 'mfpm',
    apiVersion: 1,
    panel: true,
    commands: ['（直接操作背包与方块，无需 /player 指令）'],
    register,
};

/* ================= 面板 UI ================= */
const PANEL = {
    html: `
<div class="plug-card">
  <div class="plug-row">
    <label class="plug-lb" data-t="ls.controller">控制端</label>
    <span id="lsCtrl" class="dim">—</span>
  </div>

  <div class="plug-row">
    <label class="plug-lb" data-t="ls.match">告示牌内容</label>
    <input id="lsMatch" class="plug-in" placeholder="留空=任意告示牌" data-t-ph="ls.matchPh" maxlength="40">
    <label class="plug-lb" data-t="ls.range">半径</label>
    <input id="lsRange" class="plug-in sm" type="number" min="2" max="24" value="8">
  </div>

  <div class="plug-row">
    <label class="plug-chk"><input type="checkbox" id="lsToss" checked> <span data-t="ls.toss">绑定后丢出</span></label>
  </div>

  <div class="plug-row">
    <button class="plug-btn primary" id="lsScan" data-t="ls.scan">扫描</button>
    <button class="plug-btn" id="lsCreate" data-t="ls.create">创建</button>
    <button class="plug-btn primary" id="lsStart" data-t="ls.start">开始</button>
    <button class="plug-btn danger" id="lsStop" data-t="ls.stop">停止</button>
  </div>

  <div class="fp-meta" id="lsMeta"></div>
  <div id="lsResults" class="ls-results"></div>
</div>`,
    js: `
(function(){
  var root = document.getElementById('lsRoot');
  if(!root) return;
  var P = window.PluginPanel;
  if(!P){ root.innerHTML = '<div class="plug-empty">面板容器未就绪</div>'; return; }

  async function refresh(){
    try{
      var st = await P.call('lodestone','status');
      P.text('#lsCtrl', st.controller ? st.controller : P.t('ls.none','（无，需先连入服务器）'));
      P.setVal('#lsMatch', st.matchText || '');
      P.setVal('#lsRange', st.range || 8);
      P.setCheck('#lsToss', st.tossBound !== false);
      renderMeta(st);
    }catch(e){ P.toast(e.message||String(e), true); }
  }

  function renderMeta(st){
    var m = P.$('#lsMeta'); if(!m) return;
    if(!st.running){ m.textContent = P.t('ls.idle','空闲'); return; }
    var sec = Math.round(st.durationMs/1000);
    m.textContent = P.t('ls.stat','扫描 '+st.scanned+' · 绑定 '+st.bound+' · 跳过 '+st.skipped+' · 错误 '+st.errors+' · '+sec+'s')
      + (st.lastError?(' · ⚠'+st.lastError):'');
  }

  function renderResults(r){
    var box = P.$('#lsResults'); if(!box) return;
    if(!r || !r.ok){ box.innerHTML = '<div class="dim">'+(r&&r.error?r.error:'')+'</div>'; return; }
    var head = P.t('ls.summary','共 '+r.total+' 块磁石，命中 '+r.hits+' 块');
    var rows = (r.list||[]).map(function(x){
      var tag = x.hit ? (x.inReach?'<span class="ok">命中·可达</span>':'<span class="warn">命中·过远</span>') : '<span class="dim">不符</span>';
      var sign = (x.sign||'').replace(/\\n/g,' / ');
      return '<div class="ls-row"><span class="ls-pos">('+x.x+','+x.y+','+x.z+') '+x.distance+'m</span> '+tag+' <span class="dim">'+(sign||'(无牌/无文本)')+'</span></div>';
    }).join('');
    box.innerHTML = '<div class="ls-head">'+head+'</div>'+rows;
  }

  async function saveConfig(){
    try{
      await P.call('lodestone','setConfig',{
        matchText: P.getVal('#lsMatch'),
        range: Number(P.getVal('#lsRange'))||8,
        tossBound: P.getCheck('#lsToss')
      });
    }catch(e){ P.toast(e.message||String(e), true); }
  }

  P.$('#lsScan') && P.$('#lsScan').addEventListener('click', async function(){
    await saveConfig();
    try{ var r = await P.call('lodestone','scan'); renderResults(r); }
    catch(e){ P.toast(e.message||String(e), true); }
  });
  P.$('#lsCreate') && P.$('#lsCreate').addEventListener('click', async function(){
    await saveConfig();
    try{ var r = await P.call('lodestone','create'); P.toast(P.t('ls.done','已创建：绑定 '+r.bound+' · 跳过 '+r.skipped+' · 错误 '+r.errors)); refresh(); }
    catch(e){ P.toast(e.message||String(e), true); }
  });
  P.$('#lsStart') && P.$('#lsStart').addEventListener('click', async function(){
    await saveConfig();
    try{ var r = await P.call('lodestone','start'); P.toast(r.ok?P.t('ls.started','已开始'):(r.error||'失败')); refresh(); }
    catch(e){ P.toast(e.message||String(e), true); }
  });
  P.$('#lsStop') && P.$('#lsStop').addEventListener('click', async function(){
    try{ await P.call('lodestone','stop'); P.toast(P.t('ls.stopped','已停止')); refresh(); }
    catch(e){ P.toast(e.message||String(e), true); }
  });

  refresh();
})();`,
    i18n: {
        zh: {
            'ls.controller': '控制端', 'ls.match': '告示牌内容', 'ls.matchPh': '留空=任意告示牌', 'ls.range': '半径',
            'ls.toss': '绑定后丢出', 'ls.scan': '扫描', 'ls.create': '创建', 'ls.start': '开始', 'ls.stop': '停止',
            'ls.none': '（无，需先连入服务器）', 'ls.idle': '空闲',
            'ls.stat': '扫描 ', 'ls.summary': '共 ', 'ls.done': '已创建', 'ls.started': '已开始', 'ls.stopped': '已停止',
        },
        en: {
            'ls.controller': 'Controller', 'ls.match': 'Sign text', 'ls.matchPh': 'blank = any sign', 'ls.range': 'Radius',
            'ls.toss': 'Toss after bind', 'ls.scan': 'Scan', 'ls.create': 'Create', 'ls.start': 'Start', 'ls.stop': 'Stop',
            'ls.none': '(none; connect to a server first)', 'ls.idle': 'idle',
            'ls.stat': 'scanned ', 'ls.summary': ' total ', 'ls.done': 'created', 'ls.started': 'started', 'ls.stopped': 'stopped',
        },
    },
};
