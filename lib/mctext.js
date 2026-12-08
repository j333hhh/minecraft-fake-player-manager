/**
 * Minecraft 聊天组件的「纯文本化」工具。
 *
 * 为什么需要它：
 *   服务端的每条消息都是一个 JSON 组件树（chat component），形如
 *     { "extra": [ { "extra": [ { "color":"white", "text":"笑死了",
 *                                "hover_event": { "action":"show_text", ... } } ] } ] }
 *   mineflayer 通常能给出可读文本，但有些服务器（尤其带 hover_event / click_event
 *   的 1.20.3+ 新格式，或把消息塞在 unsignedContent 里）会让
 *   `jsonMsg.toString()` 解析失败。一旦回退到 JSON.stringify，聊天框里就会出现
 *   截图里那种一大坨 {"extra":[{"extra":[...] 的不可读文本。
 *
 *   这个模块递归遍历组件树，把所有 text / extra / 各变体字段里的可读文字抠出来，
 *   丢掉颜色、悬停、点击等样式信息，只保留人能看到的内容。
 *
 * 处理范围：
 *   - 现代格式：{ text, extra[] }
 *   - 老格式：  { text, with[] }（translate 带参数）
 *   - 1.20.3+ 变体名：hover_event / click_event（与旧的 hoverEvent / clickEvent 并存）
 *   - translate 键：优先用 with 参数拼，没有 with 时读客户端 i18n 缓存
 *   - 纯字符串、纯数组、数字/布尔（score、selector 等）
 *   - 字符串形式的 JSON（服务器有时直接发字符串）
 */

/* 英文语言表（运行时由 prismarine-registry 灌进来，见 loadRegistryLanguage） */
const LANG_CACHE = {};
/* 中文覆盖表：聊天里高频的那几类（死亡/进度/生物/进出服）优先用中文 */
const ZH = require('./mclang-zh');

function cacheLanguageMap(map) {
    if (!map || typeof map !== 'object') return;
    for (const k of Object.keys(map)) LANG_CACHE[k] = map[k];
}

/** 查模板：中文覆盖优先，其次英文语言表 */
function tplFor(key) {
    if (typeof ZH[key] === 'string') return ZH[key];
    if (typeof LANG_CACHE[key] === 'string') return LANG_CACHE[key];
    return null;
}

/**
 * 兜底装载语言表。
 * prismarine-registry 自带一份完整语言表（7700+ 条，含 death.attack.*、
 * advancements.*、entity.minecraft.*、chat.type.* 等），不装的话
 * translate 组件会退化成把 key 原样贴出来（例如
 * "advancements.story.enter_the_end.title"），非常难读。
 *
 * 正常路径是 server.js 在 bot 进服后用 bot.registry.language 灌进来
 * （版本精确匹配）；这里只是拿不到 bot 时的兜底。
 */
let langTried = false;
function loadRegistryLanguage(versions) {
    if (langTried) return Object.keys(LANG_CACHE).length;
    const list = versions || ['1.21.11', '1.21.4', '1.20.4', '1.19.4', '1.18.2'];
    for (const v of list) {
        try {
            const reg = require('prismarine-registry')(v);
            if (reg && reg.language && Object.keys(reg.language).length > 1000) {
                cacheLanguageMap(reg.language);
                langTried = true;
                return Object.keys(LANG_CACHE).length;
            }
        } catch (e) { /* 该版本不可用，试下一个 */ }
    }
    langTried = true;
    return Object.keys(LANG_CACHE).length;
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * 把任意文本组件转成纯文本。
 * @param {any} comp  组件树 / 字符串 / 数组
 * @param {object} [opts]
 * @param {boolean} [opts.keepNewlines] 是否保留换行（默认 false，折成空格）
 * @returns {string}
 */
/**
 * 去掉「显示出来也是一团黑框」的字符。
 * 很多服务器用私用区码位（U+E000–U+F8FF）做自定义图标字体，客户端装了资源包
 * 才显示得出来，我们这没有对应字形，只会显示成豆腐块 ▯ 或替换字符 �。
 * 直接删掉比留着乱码可读。
 */
function cleanUnrenderable(s) {
    if (!s) return s;
    return s
        .replace(/[\u{E000}-\u{F8FF}]/gu, '')   // 私用区（服务端自定义图标字体）
        .replace(/[\u{FDD0}-\u{FDEF}]/gu, '')   // 非字符区
        .replace(/[\u{FFFE}\u{FFFF}\u{FFFD}]/gu, ''); // 替换字符 / 非字符
}

/**
 * 剥掉 § 格式化码。
 * 两种写法：§+单字符（§a 绿、§l 粗体、§r 重置），以及 1.16+ 的 §x§R§G§B 六位 RGB。
 * 必须在解析层统一做掉：否则后端日志会带着 §a 这种码，
 * 前端也得每个显示点各剥一次，漏一处就显示成乱码。
 */
function stripColor(s) {
    if (!s) return s;
    return s
        .replace(/§x(?:§[0-9a-fA-F]){6}/g, '')   // RGB 色：§x§F§F§0§0§0§0
        .replace(/§[0-9a-fA-Fk-oK-OrR]/g, '');   // 普通色 / 样式码
}

function toPlain(comp, opts = {}) {
    const out = [];
    walk(comp, out, 0);
    let s = out.join('');
    s = opts.keepNewlines ? s.replace(/[ \t]+\n/g, '\n') : s.replace(/[\r\n]+/g, ' ');
    return cleanUnrenderable(stripColor(s.replace(/[ \t]{2,}/g, ' ').trim()));
}

/**
 * 把模板里的占位符换成参数。
 * 支持 `%s`（按出现顺序）和 `%1$s`、`%2$s`（显式指定第几个参数）——
 * 后者在死亡消息里很常见（"%1$s was shot by a skull from %2$s"），
 * 顺序和参数顺序不一定一致，必须按序号取，不能按出现顺序。
 */
function applyArgs(tpl, args) {
    let seq = 0;
    return tpl.replace(/%(\d+)\$s/g, (m, n) => {
        const i = parseInt(n, 10) - 1;
        return args[i] !== undefined ? args[i] : '';
    }).replace(/%s/g, () => {
        const v = args[seq++];
        return v !== undefined ? v : '';
    });
}

function walk(comp, out, depth) {
    if (comp == null) return;
    if (depth > 40) return;                       // 防御异常自引用结构

    // 字符串：可能是纯文本，也可能是被序列化过的 JSON 组件
    if (typeof comp === 'string') {
        // 只有当整串「确实是一个 chat 组件」时才解析。
        // 判定要严：玩家完全可能自己发 {"a":1} 或 {extra:1}，
        // 那种内容必须原样显示，不能被解析后丢掉。
        if (looksLikeRawJson(comp)) {
            try {
                const parsed = JSON.parse(comp);
                if (parsed && typeof parsed === 'object') {
                    const sub = [];
                    walk(parsed, sub, depth + 1);
                    const inner = sub.join('');
                    // 解析结果为空说明这根本不是组件，按原文显示
                    if (inner) { out.push(inner); return; }
                }
            } catch (e) { /* 不是合法 JSON，按普通文本处理 */ }
        }
        out.push(comp);
        return;
    }

    if (typeof comp === 'number' || typeof comp === 'boolean') { out.push(String(comp)); return; }

    // 数组：依次拼接
    if (Array.isArray(comp)) {
        for (const item of comp) walk(item, out, depth + 1);
        return;
    }

    if (!isPlainObject(comp)) return;

    // 1) translate：优先用 with 参数，其次查语言表，最后退回显示 key
    if (comp.translate !== undefined) {
        const key = String(comp.translate);
        const args = Array.isArray(comp.with) ? comp.with.map(a => {
            const sub = [];
            walk(a, sub, depth + 1);
            return sub.join('');
        }) : [];
        // 中文覆盖 → 英文语言表 → 实在没有就退回 key
        let tpl = tplFor(key);
        if (tpl === null && !langTried) { loadRegistryLanguage(); tpl = tplFor(key); }
        if (tpl !== null) {
            out.push(applyArgs(tpl, args));
        } else if (args.length) {
            out.push(args.join(' '));
        } else {
            out.push(key);
        }
    }

    // 2) 直接文本
    if (typeof comp.text === 'string') out.push(comp.text);
    else if (typeof comp.text === 'number' || typeof comp.text === 'boolean') out.push(String(comp.text));

    // 3) 其它会携带可见文本的字段
    //    score：计分板，形如 { score: { value: 12 } }
    if (comp.score && comp.score.value !== undefined) out.push(String(comp.score.value));
    //    selector：实体选择器，直接显示选择器本身
    if (comp.selector !== undefined) out.push(String(comp.selector));
    //    keybind：按键名（读不到本地键位表，直接显示 key 名）
    if (comp.keybind !== undefined) out.push(String(comp.keybind));
    //    nbt：1.20.3+ 的 NBT 组件，字符串化即可
    if (comp.nbt !== undefined && typeof comp.nbt !== 'object') out.push(String(comp.nbt));

    // 4) 子节点：extra（现代）/ with（已在上方处理，避免重复）
    if (Array.isArray(comp.extra)) {
        for (const item of comp.extra) walk(item, out, depth + 1);
    }
    //    1.20.3+ 把翻译后的子文本也放在 extra 里；有些插件仍用 siblings
    if (Array.isArray(comp.siblings)) {
        for (const item of comp.siblings) walk(item, out, depth + 1);
    }
}

/**
 * 智能处理「可能是 chat component、也可能是普通字符串」的输入。
 * mineflayer 的 jsonMsg 对象自带 toString()，能用就用，用不了再走 toPlain。
 * @param {any} msg
 * @param {object} [opts]
 * @param {boolean} [opts.keepNewlines] 是否保留换行
 * @returns {string}
 */
function messageToString(msg, opts = {}) {
    if (msg == null) return '';
    if (typeof msg === 'string') return toPlain(msg, opts);
    if (typeof msg === 'number' || typeof msg === 'boolean') return String(msg);
    // 下面每个分支都要剥 § 码：走 toString() 的分支不经过 toPlain，
    // 不在这里统一处理的话，后端日志会带着 §a 这类码。

    // mineflayer 的 ChatMessage 自带 .json（原始组件）。
    // 优先解析它而不是用 toString()：toString() 走 prismarine-chat 的英文语言表，
    // 而协议层那条消息走的是我们的中文解析，两边文本不一样就各记一条，
    // 聊天栏会出现「同一条消息两行，一行中文一行英文」。统一走 toPlain 才能合并。
    if (isPlainObject(msg) && msg.json !== undefined) {
        const own = toPlain(msg.json, opts);
        if (own) return own;
    }

    // 其它带 toString() 的对象（含 ChatMessage 兜底）：正常情况下 toString 最准确
    if (typeof msg.toString === 'function') {
        let s = '';
        try { s = msg.toString(); } catch (e) { s = ''; }
        // toString() 对普通对象会退化成 "[object Object]"，
        // 对没解析成功的组件也可能吐出 JSON —— 这两种都不可读，改走 toPlain
        if (s && s !== '[object Object]' && !looksLikeRawJson(s)) {
            if (!opts.keepNewlines) s = s.replace(/\s*\n\s*/g, ' ');
            return cleanUnrenderable(stripColor(s.replace(/[ \t]{2,}/g, ' ').trim()));
        }
    }

    return toPlain(msg, opts);
}

/**
 * 判断一段文本是不是「没被解析的 JSON 组件」。
 * 必须同时满足：以 { 或 [ 开头 + 含组件专有字段（text/extra/translate 等）。
 * 不能只看到 { 就判定，否则玩家发的 {"a":1}、「{test}」都会被误解析丢掉。
 */
function looksLikeRawJson(s) {
    if (typeof s !== 'string') return false;
    const t = s.trim();
    if (t.length < 12) return false;
    if (t[0] !== '{' && t[0] !== '[') return false;
    // 组件一定含有这些字段之一；普通 JSON 数据通常只有任意键名
    return /"(extra|text|translate|score|selector|keybind|hover_event|click_event|hoverEvent|clickEvent)"\s*:/.test(t);
}

module.exports = { toPlain, messageToString, looksLikeRawJson, cacheLanguageMap, loadRegistryLanguage, LANG_CACHE };
