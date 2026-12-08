/**
 * 插件宿主（Plugin Host）
 *
 * 一句话：**把 mfpm 的后端能力打包成一份稳定的 ctx，交给 plugins/ 目录下的脚本用。**
 *
 * 设计取舍：
 *  1. 插件就是普通 CommonJS 模块，导出 { id, name, version, register(ctx) }。
 *     不搞沙箱 —— 插件是用户自己放到本机目录里的，权限等同本机脚本，
 *     所以这里只做「依赖白名单」和「异常隔离」两件事，防止一个插件炸掉整个后端。
 *  2. 内置插件放在 src/plugins/（打包后会进 asar，只读）；
 *     用户自己的插件放在**用户数据目录**的 plugins/ 下（可写，热插拔）。
 *     这样打包版也能装第三方插件。
 *  3. 插件挂了不会连坐：register 抛异常、per-bot hook 抛异常、路由里的异常都会被兜住，
 *     只把错误记进插件自己的状态里，面板上可见。
 *
 * 插件能拿到的东西（ctx）：
 *   ctx.log / ctx.bots / ctx.onBot / ctx.offBot
 *   ctx.router            挂在 /api/p/<id> 下的 express Router
 *   ctx.ui.emit/onCall    和插件面板双向通信
 *   ctx.settings          插件私有 JSON 配置（持久化）
 *   ctx.storageDir        插件私有目录（放下载的原理图、缓存等）
 *   ctx.timers            受管的 setInterval/timeout（停用插件时自动清理）
 *   ctx.require(dep)      依赖白名单 require（防止插件引入没打包进去的包）
 */

const fs = require('fs');
const path = require('path');
const { builtinModules } = require('module');

/**
 * 插件可以 require 的第三方依赖白名单。
 * 不在表里的一律拒绝 —— 否则一个拼写错误的 require 会在运行时崩掉后端，
 * 而且打包版（asar）里根本没有那个包。
 */
const ALLOWED_DEPS = new Set([
    'mineflayer', 'mineflayer-pathfinder', 'mineflayer-collectblock', 'mineflayer-pvp',
    'minecraft-data', 'minecraft-protocol', 'prismarine-nbt', 'prismarine-block',
    'prismarine-item', 'prismarine-chat', 'prismarine-world', 'prismarine-windows',
    'prismarine-recipe', 'prismarine-physics', 'prismarine-registry', 'prismarine-biome',
    'vec3', 'vec2', 'aabb-3d', 'nbt-ts',
    'adm-zip', 'eventemitter3', 'typed-emitter',
]);

// 动手装依赖前想清楚：这两个模块能给插件完整的系统权限
const BANNED_CORE = new Set(['child_process', 'worker_threads', 'vm', 'cluster', 'inspector', 'v8']);

function safeRequire(name) {
    const base = String(name || '').split('/')[0];
    if (builtinModules.includes(base)) {
        if (BANNED_CORE.has(base)) throw new Error(`出于安全考虑，插件不能使用内置模块 ${base}`);
        return require(name);
    }
    if (ALLOWED_DEPS.has(base)) return require(name);
    throw new Error(
        `依赖 ${base} 不在允许列表内。允许的核心包：${[...ALLOWED_DEPS].join(', ')};` +
        ` Node 内置模块直接用即可。`
    );
}

class PluginHost {
    /**
     * @param {object} opts
     * @param {object} opts.io      socket.io 实例
     * @param {object} opts.app     express 实例（用于挂载 /api/p/<id> 路由）
     * @param {string} opts.dataDir 可写数据目录（用户目录，打包态也在外面）
     * @param {function} opts.getBotInstances 返回所有假人实例 Map
     */
    constructor(opts) {
        this.io = opts.io;
        this.app = opts.app;
        this.dataDir = opts.dataDir;
        this.getBotInstances = opts.getBotInstances || (() => new Map());
        this.recordings = opts.recordings || null;   // Recordings 实例（lib/recordings），供插件读写行为录制

        this.builtinDir = path.join(__dirname, '..', 'plugins');       // 内置（可能位于只读 asar）
        // 用户插件目录：桌面版若 exe 同级存在 plugins/（安装包会建好），优先使用它，便于随安装包放置/热插拔
        let _userDir = path.join(this.dataDir, 'plugins');
        try {
            if (process.env.ELECTRON_APP) {
                const _pd = path.join(path.dirname(process.execPath), 'plugins');
                if (fs.existsSync(_pd)) _userDir = _pd;
            }
        } catch (e) { /* 保持默认 */ }
        this.userDir = _userDir;                                       // 用户插件（可读可写）
        this.dataRoot = path.join(this.dataDir, 'plugins-data');       // 插件私有数据
        this.stateFile = path.join(this.dataDir, 'plugins.json');

        this.plugins = new Map();   // id -> plugin record
        this._enabled = new Set();
        // 记录「用户已经明确启用/停用过的插件」。带 autoEnable 标记的新内置插件只在
        // 从未被用户碰过时补启用一次；之后用户手动停用，重启不会再把它打开。
        this._autoAdded = new Set();
        this._botCleanups = new WeakMap();  // bot object -> [{fn, id}]
    }

    /* ---------------- 持久化 ---------------- */

    loadState() {
        try {
            const j = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
            // 首次运行默认把内置插件全开，第三方插件默认关闭（避免未知代码自动执行）
            const list = Array.isArray(j.enabled) ? j.enabled : [];
            this._enabled = new Set(list.filter(x => typeof x === 'string'));
            this._defaultEnabledSet = !!j._initialized;
            this._autoAdded = new Set(Array.isArray(j.autoAdded) ? j.autoAdded.filter(x => typeof x === 'string') : []);
        } catch (e) {
            this._enabled = new Set();
            this._defaultEnabledSet = false;
            this._autoAdded = new Set();
        }
    }
    saveState() {
        try {
            fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
            fs.writeFileSync(this.stateFile, JSON.stringify({
                version: 2,
                _initialized: true,
                enabled: [...this._enabled],
                autoAdded: [...this._autoAdded],
            }, null, 2), 'utf8');
        } catch (e) { console.error('[plugins] 状态保存失败:', e.message); }
    }

    /* ---------------- 扫描 ---------------- */

    scanDir(dir, builtin) {
        const out = [];
        let names = [];
        try { names = fs.readdirSync(dir); } catch (e) { return out; }
        for (const name of names) {
            if (!/\.(js|cjs)$/i.test(name)) continue;
            const file = path.join(dir, name);
            try {
                if (!fs.statSync(file).isFile()) continue;
                const mod = require(file);
                const meta = this._readMeta(mod, file, builtin);
                if (meta) out.push(meta);
            } catch (e) {
                out.push({
                    id: name.replace(/\.(js|cjs)$/i, ''),
                    name: name, builtin, file,
                    version: '0.0.0', description: '',
                    error: `加载失败：${e.message}`,
                });
            }
        }
        return out;
    }

    _readMeta(mod, file, builtin) {
        if (!mod || typeof mod !== 'object') return null;
        if (typeof mod.register !== 'function') return null;
        const id = String(mod.id || path.basename(file).replace(/\.(js|cjs)$/i, ''));
        return {
            id,
            name: String(mod.name || id),
            version: String(mod.version || '1.0.0'),
            description: String(mod.description || ''),
            author: String(mod.author || ''),
            homepage: String(mod.homepage || ''),
            apiVersion: Number(mod.apiVersion) || 1,
            builtin: !!builtin,
            file,
            // 新增内置插件可声明 autoEnable：用户从未手动启用/停用过时，启动时自动补启用一次
            autoEnable: mod.autoEnable === true,
            // 插件自带面板：mod.panel = true → 约定 /api/p/<id>/panel 返回 { html, js, i18n }
            panel: mod.panel === true ? `/api/p/${id}/panel` : (typeof mod.panel === 'string' ? mod.panel : ''),
            // 命令权限标签：插件在面板里声明它接管哪些聊天命令（纯展示用，方便用户知道该敲什么）
            commands: Array.isArray(mod.commands) ? mod.commands.map(String).slice(0, 24) : [],
        };
    }

    /** 扫描所有可用插件（含已加载的运行态信息） */
    discover() {
        const all = [...this.scanDir(this.builtinDir, true), ...this.scanDir(this.userDir, false)];
        const records = [];
        for (const meta of all) {
            const rec = this.plugins.get(meta.id);
            records.push({
                ...meta,
                enabled: this._enabled.has(meta.id),
                loaded: !!rec,
                error: (rec && rec.error) || meta.error || '',
                actions: rec ? [...rec.actions.keys()] : [],
            });
        }
        return records;
    }

    /** 面板列表（去掉服务器本地路径，避免泄漏目录结构） */
    listForUI() {
        return this.discover().map(p => ({
            id: p.id, name: p.name, version: p.version, description: p.description,
            author: p.author,             builtin: p.builtin, enabled: p.enabled, loaded: p.loaded,
            error: p.error, actions: p.actions, panel: p.panel, commands: p.commands,
        }));
    }

    broadcastList() {
        try { this.io.emit('plugin-list', this.listForUI()); } catch (e) { /* noop */ }
    }

    /* ---------------- 生命周期 ---------------- */

    enable(id) {
        const found = this._findMeta(id);
        if (!found) return { ok: false, error: `找不到插件 ${id}` };
        if (this._enabled.has(id) && this.plugins.has(id)) return { ok: true, already: true };

        const rec = {
            ...found,
            actions: new Map(),
            botHooks: new Set(),
            timers: new Set(),
            error: '',
            unregister: null,
        };
        this.plugins.set(id, rec);

        const ctx = this._makeCtx(rec);
        try {
            rec.__mod = require(rec.file);
            const ret = rec.__mod.register(ctx);
            if (typeof ret === 'function') rec.unregister = ret;
            rec.ctx = ctx;
            this._enabled.add(id);
            this._autoAdded.add(id);   // 已明确处理过，后续不再自动补启用
            rec.error = '';
            // 插件启用时，把已经在线的假人也通知一遍（不用重连才生效）
            for (const inst of this.getBotInstances().values()) {
                if (inst && inst.bot && inst.status === 'online') this.attachBot(inst, id);
            }
            this.saveState();
            this.broadcastList();
            return { ok: true };
        } catch (e) {
            rec.error = `register 失败：${e.message}`;
            this._enabled.delete(id);
            this.saveState();
            this.broadcastList();
            console.error(`[plugins] 插件 ${id} 启用失败:`, e);
            return { ok: false, error: rec.error };
        }
    }

    disable(id) {
        const rec = this.plugins.get(id);
        if (!rec) return { ok: false, error: `插件 ${id} 未加载` };
        // 1. 先摘掉所有假人上的 hook
        for (const inst of this.getBotInstances().values()) this.detachBot(inst, id);
        // 2. 停掉受管的定时器
        for (const t of rec.timers) { try { clearInterval(t); clearTimeout(t); } catch (e) { /* noop */ } }
        rec.timers.clear();
        // 3. 插件自己的清理
        try { if (typeof rec.unregister === 'function') rec.unregister(); } catch (e) { console.error(`[plugins] ${id} unregister 异常:`, e.message); }
        try { if (rec.__mod && typeof rec.__mod.unregister === 'function') rec.__mod.unregister(); } catch (e) { /* noop */ }

        this.plugins.delete(id);
        this._enabled.delete(id);
        this._autoAdded.add(id);   // 用户手动停用 → 重启不再自动打开
        this.saveState();
        this.broadcastList();
        console.log(`[plugins] 已停用插件：${id}`);
        return { ok: true };
    }

    reload(id) {
        const wasEnabled = this._enabled.has(id);
        if (wasEnabled) this.disable(id);
        // 清掉 require 缓存，否则改了代码不生效
        const found = this._findMeta(id);
        if (found && found.file) {
            try { delete require.cache[require.resolve(found.file)]; } catch (e) { /* noop */ }
        }
        return wasEnabled ? this.enable(id) : { ok: true };
    }

    _findMeta(id) {
        const all = [...this.scanDir(this.builtinDir, true), ...this.scanDir(this.userDir, false)];
        return all.find(p => p.id === id);
    }

    /** 启动时调用：把上次记住的已启用插件拉起来 */
    boot() {
        this.loadState();
        fs.mkdirSync(this.userDir, { recursive: true });
        fs.mkdirSync(this.dataRoot, { recursive: true });

        const all = [...this.scanDir(this.builtinDir, true), ...this.scanDir(this.userDir, false)];
        // 第一次运行：内置插件默认全开
        if (!this._defaultEnabledSet) {
            for (const p of all) if (p.builtin && !p.error) this._enabled.add(p.id);
            this.saveState();
        }
        // 新增内置插件（模块声明 autoEnable: true）自动补启用一次。
        // 旧 plugins.json 里没有 autoAdded，老的内置插件状态完全按 enabled 原样保留，
        // 用户以前手动停用的插件不会被重新打开；被用户停用过的插件会记进 _autoAdded，重启不再补启用。
        let autoAddedNew = false;
        for (const p of all) {
            if (!p.builtin || p.error || !p.autoEnable) continue;
            if (this._autoAdded.has(p.id)) continue;
            this._autoAdded.add(p.id);
            if (!this._enabled.has(p.id)) { this._enabled.add(p.id); autoAddedNew = true; }
        }
        if (autoAddedNew) this.saveState();
        for (const id of [...this._enabled]) {
            try { this.enable(id); } catch (e) { console.error(`[plugins] 启动插件 ${id} 失败:`, e.message); }
        }
        this.broadcastList();
        return this.listForUI();
    }

    /* ---------------- ctx 构造 ---------------- */

    _makeCtx(rec) {
        const self = this;
        const id = rec.id;
        const storageDir = path.join(this.dataRoot, rec.id);
        try { fs.mkdirSync(storageDir, { recursive: true }); } catch (e) { /* noop */ }
        const settingsFile = path.join(storageDir, 'settings.json');

        const readSettings = () => {
            try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch (e) { return {}; }
        };
        const writeSettings = (obj) => {
            try { fs.writeFileSync(settingsFile, JSON.stringify(obj, null, 2), 'utf8'); return true; }
            catch (e) { return false; }
        };

        const settings = {
            get(key, def = undefined) {
                const o = readSettings();
                return key in o ? o[key] : def;
            },
            set(key, val) {
                const o = readSettings();
                if (typeof key === 'object' && key !== null) Object.assign(o, key);
                else o[key] = val;
                return writeSettings(o);
            },
            all: readSettings,
            reset() { return writeSettings({}); },
        };

        const ctx = {
            id,
            name: rec.name,
            version: rec.version,
            storageDir,
            settings,
            require: safeRequire,
            recordings: self.recordings,   // 行为录制（MCREC）读写：recordings.importText / readFrames / list / get

            /** 写日志：面板「插件」页可见 + 终端可见 */
            log(message, type = 'info', botName = null) {
                const entry = {
                    plugin: id, bot: botName,
                    message: String(message),
                    type: String(type),
                    time: new Date().toTimeString().slice(0, 8),
                };
                console.log(`[plugin:${id}]${botName ? '[' + botName + ']' : ''} ${message}`);
                try { self.io.emit('plugin-log', entry); } catch (e) { /* noop */ }
            },

            /** 当前所有假人实例：{ name, status, bot, inst } */
            bots() {
                const out = [];
                for (const inst of self.getBotInstances().values()) {
                    out.push({ name: inst.name, status: inst.status, bot: inst.bot, inst });
                }
                return out;
            },

            getBot(name) {
                const inst = self.getBotInstances().get(name);
                return inst && inst.bot ? { name: inst.name, status: inst.status, bot: inst.bot, inst } : null;
            },

            /**
             * 注册「假人上线」钩子。hook(bot, inst) 可以返回一个清理函数，
             * 假人下线 / 插件停用时会自动调用。
             */
            onBot(hook) {
                if (typeof hook !== 'function') return;
                rec.botHooks.add(hook);
                return () => rec.botHooks.delete(hook);
            },

            /** 受管 setInterval：插件停用时自动清掉 */
            setInterval(fn, ms) {
                const t = setInterval(() => {
                    try { fn(); } catch (e) { ctx.log(`定时器异常：${e.message}`, 'error'); }
                }, ms);
                rec.timers.add(t);
                return t;
            },
            setTimeout(fn, ms) {
                const t = setTimeout(() => {
                    rec.timers.delete(t);
                    try { fn(); } catch (e) { ctx.log(`延时任务异常：${e.message}`, 'error'); }
                }, ms);
                rec.timers.add(t);
                return t;
            },
            clearTimer(t) { rec.timers.delete(t); clearInterval(t); clearTimeout(t); },

            /**
             * 向插件面板推事件：ctx.ui.emit('progress', {...})
             * 前端监听 socket 的 plugin-event 事件。
             */
            ui: {
                emit(event, data) {
                    try { self.io.emit('plugin-event', { plugin: id, event, data }); } catch (e) { /* noop */ }
                },
                /** 处理面板调用：前端 emit('plugin-call', {plugin, action, args}) */
                onCall(action, handler) {
                    if (typeof handler !== 'function') return;
                    rec.actions.set(action, handler);
                },
            },
        };

        // express 子路由：/api/p/<id>/*
        if (self.app) {
            try {
                const express = require('express');
                const router = express.Router();
                self.app.use(`/api/p/${id}`, router);
                ctx.router = router;
            } catch (e) { /* express 不可用时插件拿不到路由 */ }
        }

        return ctx;
    }

    /* ---------------- 面板调用入口 ---------------- */

    async call(id, action, args, socket) {
        const rec = this.plugins.get(id);
        if (!rec) throw new Error(`插件 ${id} 未启用`);
        const handler = rec.actions.get(action);
        if (!handler) throw new Error(`插件 ${id} 不支持操作 ${action}`);
        return await handler(args || {}, socket || null);
    }

    /* ---------------- 假人生命周期 ---------------- */

    attachBot(inst, onlyId = null) {
        if (!inst || !inst.bot || inst.status !== 'online') return;
        const list = this._botCleanups.get(inst) || [];
        for (const [id, rec] of this.plugins) {
            if (onlyId && id !== onlyId) continue;
            if (!rec.botHooks.size) continue;
            for (const hook of rec.botHooks) {
                try {
                    const cleanup = hook(inst.bot, inst);
                    if (typeof cleanup === 'function') list.push({ id, fn: cleanup });
                } catch (e) {
                    rec.error = `假人 ${inst.name} 挂载失败：${e.message}`;
                    console.error(`[plugins] ${id} attachBot 异常:`, e);
                }
            }
        }
        this._botCleanups.set(inst, list);
    }

    detachBot(inst, onlyId = null) {
        const list = this._botCleanups.get(inst) || [];
        const keep = [];
        for (const item of list) {
            if (onlyId && item.id !== onlyId) { keep.push(item); continue; }
            try { item.fn(); } catch (e) { console.error(`[plugins] ${item.id} cleanup 异常:`, e.message); }
        }
        this._botCleanups.set(inst, keep);
    }
}

module.exports = { PluginHost, ALLOWED_DEPS, safeRequire };
