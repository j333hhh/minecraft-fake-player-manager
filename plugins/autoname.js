/**
 * 假人管理器插件（内置） · AutoName 自动物品命名
 *
 * 这是「管理器侧」插件，不是 Minecraft Mod。它借由管理器连入服务器的控制端假人
 * （mineflayer 客户端，需站在铁砧旁）完成「批量给背包物品铁砧改名」：
 *
 *   1. 从 Excel(.xlsx) 或 纯文本(.txt，按换行分隔) 读取一串名字。
 *   2. 在背包里按「物品 id + 可选 NBT 关键字」匹配出要改名的物品。
 *   3. 打开附近的铁砧（anvil），把匹配物品放进第一格，逐字发送改名文本，取回产物。
 *   4. 按选项「取下（放回背包）」或「丢出（扔到地上）」处理每件产物。
 *
 * 诚实边界：
 *   - 改名在铁砧 GUI 内发生，控制端假人必须紧挨着一座铁砧（maxDistance 内）。
 *   - 改名会消耗经验（铁砧机制）。创造模式免经验；生存模式需假人有足够等级。
 *   - xlsx 解析只取**第一列(A 列)**文本；多列/公式/合并单元格场景以首列文本为准。
 *   - 物品 NBT 匹配为「关键字子串」匹配（在物品 NBT 或自定义名里出现即可），非精确相等。
 */

'use strict';

const ID = 'autoname';

/* ========== 默认设置 ========== */
const DEFAULTS = {
    botName: '',            // 控制端假人名字；留空=自动取第一个在线假人
    anvilRadius: 6,         // 搜索附近铁砧的半径
    itemId: '',             // 要改名的物品 id（如 diamond_sword）
    itemNbt: '',            // 可选 NBT 关键字（子串匹配，留空=只按 id）
    outputAction: 'keep',   // 'keep'=取下放回背包；'drop'=丢出到地上
    delayMs: 250,           // 每件之间的间隔
    appendIndex: false,     // 是否给名字加序号后缀（避免重名覆盖）
};

let ctx = null;
const S = {
    get(k) { const v = ctx ? ctx.settings.get(k, undefined) : undefined; return v === undefined ? DEFAULTS[k] : v; },
    set(k, v) { return ctx.settings.set(k, v); },
    all() { return ctx ? { ...DEFAULTS, ...ctx.settings.all() } : { ...DEFAULTS }; },
};

/* ========== 运行时状态 ========== */
let names = [];             // 当前待改名列表
let running = false;
let progress = { total: 0, done: 0, kept: 0, dropped: 0, errors: 0, lastError: '', lastItem: '' };

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/* ========== 控制端假人 ========== */
function getController() {
    const name = S.get('botName');
    if (name) {
        const b = ctx.getBot(String(name).trim());
        if (b && b.status === 'online') return b;
    }
    const online = ctx.bots().filter(b => b.status === 'online');
    return online[0] || null;
}

/* ========== 名字解析 ========== */
function parseTxt(text) {
    return String(text || '')
        .replace(/^﻿/, '')
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(s => s.length > 0);
}

/* ---- 极简 xlsx 解析：取第一列(A)文本 ---- */
function parseSharedStrings(xml) {
    const out = [];
    const siRe = /<si>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = siRe.exec(xml)) !== null) {
        const inner = m[1];
        // 一个 <si> 内可能有多个 <t>（Rich Text），拼接
        const ts = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]);
        out.push(ts.join(''));
    }
    return out;
}

function parseXlsx(buffer) {
    const AdmZip = ctx.require('adm-zip');
    const zip = new AdmZip(buffer);
    let strings = [];
    const ss = zip.getEntry('xl/sharedStrings.xml');
    if (ss) strings = parseSharedStrings(ss.getData().toString('utf8'));

    // 找第一个 worksheet（优先 sheet1.xml）
    let sheet = zip.getEntry('xl/worksheets/sheet1.xml');
    if (!sheet) {
        const all = zip.getEntries().filter(e => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.entryName));
        sheet = all[0];
    }
    if (!sheet) throw new Error('xlsx 内找不到 worksheet');
    const xml = sheet.getData().toString('utf8');

    const out = [];
    const cellRe = /<c r="(A\d+)"([^>]*?)>([\s\S]*?)<\/c>/g;
    let cm;
    while ((cm = cellRe.exec(xml)) !== null) {
        const attrs = cm[2] || '';
        const body = cm[3] || '';
        let val = '';
        if (/t="s"/.test(attrs)) {
            const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
            if (v !== undefined) {
                const idx = parseInt(v.trim(), 10);
                if (!isNaN(idx) && strings[idx] !== undefined) val = strings[idx];
            }
        } else {
            const is = (body.match(/<is>([\s\S]*?)<\/is>/) || [])[1];
            if (is) {
                const t = (is.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1];
                val = t || '';
            } else {
                const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
                val = v || '';
            }
        }
        const t = String(val).trim();
        if (t.length) out.push(t);
    }
    return out;
}

/* ========== 物品匹配 ========== */
function matchItem(bot, item) {
    const id = S.get('itemId');
    if (!id) return false;
    if (item.name !== id) return false;
    const nbt = S.get('itemNbt');
    if (nbt && nbt.trim()) {
        const hay = [
            item.nbt ? item.nbt.toString() : '',
            item.customName || '',
            item.displayName || '',
        ].join(' ');
        if (!hay.includes(nbt.trim())) return false;
    }
    return true;
}

/* ========== 主流程 ========== */
async function run() {
    const c = getController();
    if (!c) throw new Error('没有可用的控制端假人（需先连入服务器，并站在铁砧旁）');
    const bot = c.bot;

    if (!names.length) throw new Error('没有可用的名字列表，请先上传/粘贴名字');
    if (!S.get('itemId')) throw new Error('请先设置要改名的物品 id');

    const radius = Number(S.get('anvilRadius')) || 6;
    const block = bot.findBlock({
        matching: b => ['anvil', 'chipped_anvil', 'damaged_anvil'].includes(b.name),
        maxDistance: radius,
    });
    if (!block) throw new Error(`半径 ${radius} 内找不到铁砧，请把控制端假人移到铁砧旁`);

    const anvil = await bot.openAnvil(block);
    ctx.log('已打开铁砧，开始批量改名（共 ' + names.length + ' 个名字）', 'ok');

    const delay = Math.max(50, Number(S.get('delayMs')) || 250);
    const action = S.get('outputAction') === 'drop' ? 'drop' : 'keep';

    for (let i = 0; i < names.length; i++) {
        if (!running) break;
        let rawName = names[i];
        if (S.get('appendIndex')) rawName = `${rawName}_${i + 1}`;
        const name = rawName.slice(0, 35); // 铁砧名最长 35 字符

        const item = bot.inventory.items().find(it => matchItem(bot, it));
        if (!item) {
            progress.errors++;
            progress.lastError = '背包找不到匹配物品: ' + (S.get('itemId')) + (S.get('itemNbt') ? (' [' + S.get('itemNbt') + ']') : '');
            progress.lastItem = name;
            ctx.log(progress.lastError, 'error');
            await sleep(delay);
            continue;
        }
        try {
            await anvil.rename(item, name);
            if (action === 'drop') {
                const renamed = bot.inventory.items().find(it =>
                    it.customName === name ||
                    (it.nbt && it.nbt.toString().includes(name)) ||
                    (it.displayName && it.displayName.includes(name))
                );
                if (renamed) { await bot.tossStack(renamed); progress.dropped++; }
                else { progress.kept++; }
            } else {
                progress.kept++;
            }
            progress.done++;
            progress.lastItem = name;
            ctx.ui.emit('progress', { done: progress.done, total: progress.total, last: name, action });
        } catch (e) {
            progress.errors++;
            progress.lastError = e.message;
            ctx.log('改名失败 [' + name + ']: ' + e.message, 'error');
        }
        await sleep(delay);
    }

    try { anvil.close(); } catch (e) {}
    running = false;
    ctx.log(`批量改名结束：完成 ${progress.done} / ${progress.total}，丢出 ${progress.dropped}，取下 ${progress.kept}，错误 ${progress.errors}`, 'ok');
}

/* ========== 面板/REST 动作 ========== */
const panelApi = () => ({
    setNames(args) {
        const list = parseTxt((args && args.text) || '');
        names = list;
        return { ok: true, count: list.length };
    },
    parseFile(args) {
        const ext = String((args && args.ext) || 'txt').toLowerCase();
        const b64 = args && args.data;
        if (!b64) return { ok: false, error: '缺少文件数据' };
        const buf = Buffer.from(b64, 'base64');
        let list;
        if (ext === 'xlsx') list = parseXlsx(buf);
        else list = parseTxt(buf.toString('utf8'));
        names = list;
        return { ok: true, ext, count: list.length };
    },
    listItems() {
        const c = getController();
        if (!c) return { ok: false, error: '没有可用的控制端假人' };
        const items = c.bot.inventory.items().map(i => ({ id: i.name, display: i.displayName || i.name, count: i.count }));
        const seen = new Set();
        const uniq = items.filter(it => seen.has(it.id) ? false : (seen.add(it.id), true));
        return { ok: true, items: uniq };
    },
    start() {
        if (running) return { ok: false, error: '已在运行' };
        const c = getController();
        if (!c) return { ok: false, error: '没有可用的控制端假人' };
        if (!names.length) return { ok: false, error: '没有名字列表' };
        if (!S.get('itemId')) return { ok: false, error: '未设置物品 id' };
        running = true;
        progress = { total: names.length, done: 0, kept: 0, dropped: 0, errors: 0, lastError: '', lastItem: '' };
        run().catch(e => { running = false; progress.lastError = e.message; ctx.log('自动命名异常：' + e.message, 'error'); });
        return { ok: true };
    },
    stop() {
        running = false;
        return { ok: true };
    },
    status() {
        return { running, total: progress.total, done: progress.done, kept: progress.kept, dropped: progress.dropped, errors: progress.errors, lastError: progress.lastError, lastItem: progress.lastItem, names: names.length };
    },
    setItemFilter(args) {
        if (args && 'id' in args) S.set('itemId', String(args.id || ''));
        if (args && 'nbt' in args) S.set('itemNbt', String(args.nbt || ''));
        return { ok: true, itemId: S.get('itemId'), itemNbt: S.get('itemNbt') };
    },
    setOutputAction(args) {
        const a = (args && args.action) || 'keep';
        S.set('outputAction', a === 'drop' ? 'drop' : 'keep');
        return { ok: true, action: S.get('outputAction') };
    },
    setSettings(args) {
        const s = (args && args.settings) || {};
        for (const k of Object.keys(DEFAULTS)) {
            if (k in s) S.set(k, s[k]);
        }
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
        c.router.post('/parse', async (req, res) => { try { res.json(await panelApi().parseFile(req.body || {})); } catch (e) { res.json({ ok: false, error: e.message }); } });
        c.router.get('/items', (req, res) => res.json(panelApi().listItems()));
        c.router.get('/panel', (req, res) => res.json(PANEL));
    }
    for (const [action, fn] of Object.entries(panelApi())) c.ui.onCall(action, fn);

    ctx.log('自动命名插件已就绪：控制端 = ' + (getController() ? getController().name : '（待连接）'), 'ok');

    return function unregister() { running = false; };
}

module.exports = {
    id: ID,
    name: 'AutoName 自动命名',
    version: '1.0.0',
    description: '依据 Excel/txt（换行分隔）批量给背包物品铁砧改名，按 id+NBT 匹配，取下或丢出。',
    author: 'mfpm',
    apiVersion: 1,
    panel: true,
    commands: ['/（铁砧 GUI 内改名，无需命令）'],
    register,
};

/* ================= 面板 UI ================= */
const PANEL = {
    html: `
<div class="plug-card">
  <div class="plug-row">
    <label class="plug-lb" data-t="an.controller">控制端</label>
    <span id="anCtrl" class="dim">—</span>
    <button class="plug-btn sm" id="anItems" data-t="an.items">刷新物品</button>
  </div>

  <div class="plug-row">
    <label class="plug-lb" data-t="an.file">名字来源</label>
    <input id="anFile" class="plug-in" type="file" accept=".txt,.xlsx" data-t-ph="an.filePh">
    <button class="plug-btn sm" id="anUp" data-t="an.upload">上传</button>
  </div>
  <div class="plug-row">
    <textarea id="anTxt" class="plug-ta" rows="4" placeholder="或直接粘贴名字，每行一个" data-t-ph="an.txtPh"></textarea>
  </div>
  <div class="plug-row"><span id="anNameCount" class="dim">0 个名字</span></div>

  <div class="plug-row">
    <label class="plug-lb" data-t="an.item">物品</label>
    <input id="anItem" class="plug-in" list="anItemList" placeholder="物品 id，如 diamond_sword" data-t-ph="an.itemPh">
    <datalist id="anItemList"></datalist>
  </div>
  <div class="plug-row">
    <label class="plug-lb" data-t="an.nbt">NBT</label>
    <input id="anNbt" class="plug-in" placeholder="可选关键字（子串匹配）" data-t-ph="an.nbtPh">
  </div>
  <div class="plug-row">
    <label class="plug-lb" data-t="an.radius">铁砧半径</label>
    <input id="anRadius" class="plug-in sm" type="number" min="1" max="16" value="6">
    <label class="plug-lb" data-t="an.action">完成后</label>
    <select id="anAction" class="plug-sel">
      <option value="keep" data-t="an.keep">取下(放回背包)</option>
      <option value="drop" data-t="an.drop">丢出(扔地上)</option>
    </select>
    <label class="plug-chk"><input type="checkbox" id="anIdx"> <span data-t="an.idx">加序号</span></label>
  </div>

  <div class="plug-row">
    <button class="plug-btn primary" id="anStart" data-t="an.start">开始</button>
    <button class="plug-btn danger" id="anStop" data-t="an.stop">停止</button>
    <button class="plug-btn" id="anSave" data-t="an.save">保存</button>
  </div>

  <div class="bt-prog-wrap">
    <div class="bt-prog-head"><span data-t="an.progress">进度</span> <span id="anProgTxt" class="dim">0/0</span></div>
    <div class="bt-prog-bar"><div id="anBar" class="bt-prog-fill"></div></div>
    <div id="anMeta" class="fp-meta"></div>
  </div>
</div>`,
    js: `
(function(){
  var root = document.getElementById('anRoot');
  if(!root) return;
  var P = window.PluginPanel;
  if(!P){ root.innerHTML = '<div class="plug-empty">面板容器未就绪</div>'; return; }

  function curNames(){
    var t = (P.$('#anTxt')||{}).value || '';
    return t.split(/\\r?\\n/).map(function(s){return s.trim();}).filter(function(s){return s.length;});
  }
  function setCount(n){ var e=P.$('#anNameCount'); if(e) e.textContent = n+' 个名字'; }

  async function refresh(){
    try{
      var st = await P.call('autoname','status');
      P.text('#anCtrl', st.controller||'');
      setCount(st.names||0);
      renderMeta(st);
    }catch(e){}
  }
  function renderMeta(st){
    var m=P.$('#anMeta'); if(!m) return;
    if(!st.running && st.done===0){ m.textContent=''; P.$('#anProgTxt').textContent='0/0'; P.$('#anBar').style.width='0%'; return; }
    m.textContent = '完成 '+st.done+'/'+st.total+' · 丢出 '+st.dropped+' · 取下 '+st.kept+' · 错误 '+st.errors + (st.lastItem?(' · '+st.lastItem):'') + (st.lastError?(' · ⚠'+st.lastError):'');
    P.$('#anProgTxt').textContent = st.done+'/'+st.total;
    var pct = st.total? Math.round(100*st.done/st.total):0;
    P.$('#anBar').style.width = pct+'%';
  }

  async function loadItems(){
    try{
      var r = await P.call('autoname','listItems');
      var dl = P.$('#anItemList');
      if(dl) dl.innerHTML = (r.items||[]).slice(0,200).map(function(it){ return '<option value="'+it.id+'">'+it.display+'</option>'; }).join('');
    }catch(e){ P.toast(e.message||String(e), true); }
  }

  P.$('#anUp') && P.$('#anUp').addEventListener('click', async function(){
    var f = (P.$('#anFile')||{}).files && P.$('#anFile').files[0];
    try{
      if(f){
        var b64 = await new Promise(function(res,rej){ var r=new FileReader(); r.onload=function(){ res(r.result.split(',')[1]); }; r.onerror=rej; r.readAsDataURL(f); });
        var r = await P.call('autoname','parseFile',{ ext: f.name.split('.').pop(), data: b64 });
        if(!r.ok) return P.toast(r.error||'解析失败', true);
        setCount(r.count); P.toast('已解析 '+r.count+' 个名字');
      } else {
        var list = curNames();
        var r2 = await P.call('autoname','setNames',{ text: list.join('\\n') });
        setCount(r2.count); P.toast('已载入 '+r2.count+' 个名字');
      }
    }catch(e){ P.toast(e.message||String(e), true); }
  });

  P.$('#anStart') && P.$('#anStart').addEventListener('click', async function(){
    try{
      // 若直接粘贴了文字，先载入
      if(curNames().length){ await P.call('autoname','setNames',{ text: curNames().join('\\n') }); }
      await P.call('autoname','setItemFilter',{ id: P.getVal('#anItem'), nbt: P.getVal('#anNbt') });
      await P.call('autoname','setOutputAction',{ action: P.getVal('#anAction') });
      await P.call('autoname','setSettings',{ settings:{ anvilRadius: Number(P.getVal('#anRadius'))||6, appendIndex: P.getCheck('#anIdx') } });
      var r = await P.call('autoname','start');
      P.toast(r.ok? P.t('an.started','已开始') : (r.error||'失败'));
      refresh();
    }catch(e){ P.toast(e.message||String(e), true); }
  });
  P.$('#anStop') && P.$('#anStop').addEventListener('click', async function(){
    try{ await P.call('autoname','stop'); P.toast(P.t('an.stopped','已停止')); }catch(e){ P.toast(e.message||String(e), true); }
  });
  P.$('#anItems') && P.$('#anItems').addEventListener('click', async function(){ await loadItems(); });
  P.$('#anSave') && P.$('#anSave').addEventListener('click', async function(){
    try{
      await P.call('autoname','setItemFilter',{ id: P.getVal('#anItem'), nbt: P.getVal('#anNbt') });
      await P.call('autoname','setSettings',{ settings:{
        anvilRadius: Number(P.getVal('#anRadius'))||6,
        outputAction: P.getVal('#anAction'),
        appendIndex: P.getCheck('#anIdx')
      }});
      P.toast(P.t('an.saved','已保存'));
    }catch(e){ P.toast(e.message||String(e), true); }
  });

  P.on('autoname','progress', function(d){ renderMeta({running:true, total:d.total, done:d.done, kept:0, dropped:0, errors:0, lastItem:d.last}); });
  refresh();
  loadItems();
})();`,
    i18n: {
        zh: {
            'an.controller': '控制端', 'an.items': '刷新物品', 'an.file': '名字来源', 'an.filePh': '选 .txt 或 .xlsx',
            'an.upload': '上传', 'an.txtPh': '或直接粘贴名字，每行一个', 'an.item': '物品', 'an.itemPh': '物品 id，如 diamond_sword',
            'an.nbt': 'NBT', 'an.nbtPh': '可选关键字（子串匹配）', 'an.radius': '铁砧半径', 'an.action': '完成后',
            'an.keep': '取下(放回背包)', 'an.drop': '丢出(扔地上)', 'an.idx': '加序号', 'an.start': '开始',
            'an.stop': '停止', 'an.save': '保存', 'an.progress': '进度', 'an.started': '已开始',
            'an.stopped': '已停止', 'an.saved': '已保存',
        },
        en: {
            'an.controller': 'Controller', 'an.items': 'Reload items', 'an.file': 'Name source', 'an.filePh': 'choose .txt or .xlsx',
            'an.upload': 'Upload', 'an.txtPh': 'or paste names, one per line', 'an.item': 'Item', 'an.itemPh': 'item id, e.g. diamond_sword',
            'an.nbt': 'NBT', 'an.nbtPh': 'optional keyword (substring)', 'an.radius': 'Anvil radius', 'an.action': 'After',
            'an.keep': 'Keep (to inventory)', 'an.drop': 'Drop (to ground)', 'an.idx': 'Add index', 'an.start': 'Start',
            'an.stop': 'Stop', 'an.save': 'Save', 'an.progress': 'Progress', 'an.started': 'started',
            'an.stopped': 'stopped', 'an.saved': 'saved',
        },
    },
};
