'use strict';
/* ============================================================================
 * MCREC v1 —— mfpm 玩家行为录制格式（JS 侧解析/生成器）
 *
 * 与 mods/common 的 RecFormat.java 互为对照契约：同一份文本，两边必须
 * 解析出相同结果；两侧示例单测（recformat.test.js / RecFormatTest.java）
 * 用同一批样例锁定行为，尤其是 chat 的 JSON 转义。
 *
 * 行式文本，Tab 分隔，`#` 注释，毫秒时间戳，行序即帧序号：
 *
 *   #MCREC\t1\tplayer=Steve\tmc=1.21.4\tloader=fabric\tstarted=...\tsample_ms=50
 *   0\tspawn\t-21835.50\t89.00\t-15424.31\t137.4\t-2.1
 *   50\tmove\tf\t0.61\t0.00\t-0.44\t0.75
 *   150\tmove\tf+s\t0.98\t0.00\t-0.71\t1.21
 *   640\tlook\t141.2\t-2.1
 *   700\tclick\tleft\tdown
 *   760\tclick\tleft\tup
 *   810\tchat\t"/home sethome"
 *   4200\tdim\tthe_nether
 *   5900\thotbar\t3
 *   #end\t6100\t214\t123
 *
 * 记录类型：
 *   spawn    x y z yaw pitch          初始/换维后状态
 *   move     keys dx dy dz dist       keys = '+' 连接的 {f,b,l,r,s,n}；dx/dy/dz 相对上一帧；dist 水平距离
 *   look     yaw pitch                绝对角，仅变化 >0.5° 记录
 *   click    left|right down|up       事件对，按住时长由时间差推导
 *   jump|sneak|sprint  on|off         状态对
 *   hotbar   1-9
 *   chat     JSON 字符串              天然处理 Tab/换行/反斜杠
 *   dim      维度 id
 *   #end     total_ms records sampled_ticks   尾部校验
 *
 * 采样 50ms（20Hz）；move 仅在有按键或位移时产出，look 仅变化时产出。
 * 未知类型：跳过该行并记 warning（前向兼容）。
 * ==========================================================================*/

const MCREC_VERSION = 1;
const SAMPLE_MS_DEFAULT = 50;
const MOVE_KEYS = ['f', 'b', 'l', 'r', 's', 'n'];       // forward back left right sprint sneak
const FRAME_TYPES = ['spawn', 'move', 'look', 'click', 'jump', 'sneak', 'sprint', 'hotbar', 'chat', 'dim'];

function toNum(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
}

/** 解析首行 `#MCREC\t1\tk=v\tk=v...`，缺省字段给默认值。 */
function parseHeader(fields, warnings) {
    const header = {
        version: 1,
        player: '',
        mc: '',
        loader: '',
        started: '',
        sampleMs: SAMPLE_MS_DEFAULT,
    };
    for (let i = 2; i < fields.length; i++) {   // fields[1] 是版本号，key=value 从 2 开始
        const f = fields[i];
        const eq = f.indexOf('=');
        if (eq < 0) { warnings.push(`头部第 ${i + 1} 段「${f}」不是 key=value，已忽略`); continue; }
        const k = f.slice(0, eq), v = f.slice(eq + 1);
        if (k === 'version') header.version = parseInt(v, 10) || 1;
        else if (k in header) header[k] = v;
        else header[k] = v;   // 未知键也保留（前向兼容）
    }
    if (header.version > MCREC_VERSION) warnings.push(`录制格式版本 v${header.version} 高于解析器支持的 v${MCREC_VERSION}，部分字段可能无法识别`);
    const sms = parseInt(header.sampleMs, 10);
    header.sampleMs = Number.isFinite(sms) && sms > 0 ? sms : SAMPLE_MS_DEFAULT;
    return header;
}

/**
 * 解析整份录制文本。
 * @returns {{ header: object, frames: Array, durationMs: number, counts: object,
 *            warnings: string[], error: string|null }}
 * error 非空表示这不是一份合法的 MCREC 文件（调用方应拒绝导入）。
 */
function parseRecording(text) {
    const warnings = [];
    const frames = [];
    const counts = {};
    let header = null;
    let endInfo = null;
    let lastT = -1;

    const src = String(text == null ? '' : text).replace(/^\uFEFF/, '');
    const lines = src.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        if (!raw || !raw.trim()) continue;
        const fields = raw.split('\t');
        const first = fields[0];

        // 注释行（#MCREC 头 / #end 尾 / 其他 # 注释）
        if (first.startsWith('#')) {
            if (i === 0 && first === '#MCREC') {
                header = parseHeader(fields, warnings);
                continue;
            }
            if (first === '#end') {
                // #end total_ms records sampled_ticks（第三段允许缺失）
                endInfo = {
                    totalMs: toNum(fields[1]),
                    records: toNum(fields[2]),
                    sampledTicks: toNum(fields[3]),
                };
                continue;
            }
            continue;   // 普通注释
        }
        if (!header) {
            // 没有头部直接出现记录行：拒绝（防拿错文件）
            return {
                header: null, frames: [], durationMs: 0, counts: {},
                warnings, error: '缺少 #MCREC 头部，不是合法的 MCREC v1 录制文件',
            };
        }

        const t = toNum(first);
        if (!Number.isFinite(t) || t < 0) { warnings.push(`第 ${i + 1} 行时间戳「${first}」无效，已跳过`); continue; }
        if (t < lastT) warnings.push(`第 ${i + 1} 行时间戳 ${t} 小于上一行 ${lastT}（乱序，仍按行序回放）`);
        lastT = t;

        const type = fields[1];
        if (!type || !FRAME_TYPES.includes(type)) {
            warnings.push(`第 ${i + 1} 行未知记录类型「${type || '(空)'}」，已跳过`);
            continue;
        }
        const f = fields.slice(2);

        let frame = null;
        switch (type) {
            case 'spawn': {
                if (f.length < 5) { warnings.push(`第 ${i + 1} 行 spawn 字段不足`); continue; }
                const [x, y, z, yaw, pitch] = f.map(toNum);
                if (![x, y, z, yaw, pitch].every(Number.isFinite)) { warnings.push(`第 ${i + 1} 行 spawn 含非数字`); continue; }
                frame = { t, type, x, y, z, yaw, pitch };
                break;
            }
            case 'move': {
                if (f.length < 5) { warnings.push(`第 ${i + 1} 行 move 字段不足`); continue; }
                const keys = f[0];
                // 空 keys 串是合法值：所有移动/状态键全部松开（RecState.keysString 松键时就产出空串）。
                // 早年这里把空串判成「未知按键」丢掉整帧，回放时按键永远松不开 → 卡键。
                const parts = keys === '' ? [] : keys.split('+');
                const bad = parts.filter(k => !MOVE_KEYS.includes(k));
                if (bad.length) { warnings.push(`第 ${i + 1} 行 move 含未知按键 ${bad.join('/')}`); continue; }
                const [dx, dy, dz, dist] = f.slice(1).map(toNum);
                if (![dx, dy, dz, dist].every(Number.isFinite)) { warnings.push(`第 ${i + 1} 行 move 含非数字`); continue; }
                frame = { t, type, keys, dx, dy, dz, dist };
                break;
            }
            case 'look': {
                if (f.length < 2) { warnings.push(`第 ${i + 1} 行 look 字段不足`); continue; }
                const yaw = toNum(f[0]), pitch = toNum(f[1]);
                if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) { warnings.push(`第 ${i + 1} 行 look 含非数字`); continue; }
                frame = { t, type, yaw, pitch };
                break;
            }
            case 'click': {
                if (f.length < 2) { warnings.push(`第 ${i + 1} 行 click 字段不足`); continue; }
                const button = f[0], state = f[1];
                if (button !== 'left' && button !== 'right') { warnings.push(`第 ${i + 1} 行 click 按键「${button}」无效`); continue; }
                if (state !== 'down' && state !== 'up') { warnings.push(`第 ${i + 1} 行 click 状态「${state}」无效`); continue; }
                frame = { t, type, button, state };
                break;
            }
            case 'jump':
            case 'sneak':
            case 'sprint': {
                if (!f.length) { warnings.push(`第 ${i + 1} 行 ${type} 缺少状态`); continue; }
                const on = f[0] === 'on' ? true : f[0] === 'off' ? false : null;
                if (on === null) { warnings.push(`第 ${i + 1} 行 ${type} 状态「${f[0]}」无效`); continue; }
                frame = { t, type, state: on };
                break;
            }
            case 'hotbar': {
                const slot = parseInt(f[0], 10);
                if (!(slot >= 1 && slot <= 9)) { warnings.push(`第 ${i + 1} 行 hotbar「${f[0]}」不是 1-9`); continue; }
                frame = { t, type, slot };
                break;
            }
            case 'chat': {
                if (!f.length) { warnings.push(`第 ${i + 1} 行 chat 缺少内容`); continue; }
                // chat 字段是 JSON 字符串：含 Tab/换行/反斜杠都由 JSON 转义保证
                let msg;
                try { msg = JSON.parse(f[0]); } catch (e) { warnings.push(`第 ${i + 1} 行 chat 不是合法 JSON 字符串，已跳过`); continue; }
                if (typeof msg !== 'string') { warnings.push(`第 ${i + 1} 行 chat JSON 不是字符串，已跳过`); continue; }
                frame = { t, type, text: msg };
                break;
            }
            case 'dim': {
                if (!f[0]) { warnings.push(`第 ${i + 1} 行 dim 缺少维度 id`); continue; }
                frame = { t, type, dim: f[0] };
                break;
            }
        }
        if (frame) {
            frames.push(frame);
            counts[type] = (counts[type] || 0) + 1;
        }
    }

    if (!header) {
        return {
            header: null, frames: [], durationMs: 0, counts: {},
            warnings, error: '文件为空或缺少 #MCREC 头部，不是合法的 MCREC v1 录制文件',
        };
    }

    // #end 尾部校验：不匹配只告警（可能是写入中途被 kill），不影响回放
    if (endInfo) {
        if (Number.isFinite(endInfo.totalMs) && Math.abs(endInfo.totalMs - lastT) > Math.max(1000, header.sampleMs * 2)) {
            warnings.push(`#end 记录总时长 ${endInfo.totalMs}ms 与最后一行时间戳 ${lastT}ms 不一致`);
        }
        if (Number.isFinite(endInfo.records) && endInfo.records !== frames.length) {
            warnings.push(`#end 记录条数 ${endInfo.records} 与实际解析 ${frames.length} 条不一致`);
        }
    }

    const durationMs = endInfo && Number.isFinite(endInfo.totalMs) ? endInfo.totalMs : Math.max(0, lastT);
    return { header, frames, durationMs, counts, warnings, error: null };
}

/* ---------- 反向生成（单测对照 + 工具用） ---------- */

function fmtNum(n, digits) {
    const s = Number(n).toFixed(digits === undefined ? 2 : digits);
    return s === '-0.00' ? '0.00' : s;
}

/** jump/sneak/sprint 状态归一：parse 产出布尔；容错手写帧的 'on'/'off' 字符串（'off' 也是 truthy！） */
function keyOn(v) { return v === true || v === 'on'; }

/** move 帧位移字段：缺省补 0，不让 undefined 变成 NaN 写进文件（NaN 会被 parse 拒收） */
function numOr0(v) { return v == null ? 0 : v; }

/** 单帧 → 行文本（不含换行）。chat 必须 JSON.stringify 保证 Tab/换行安全。 */
function formatFrame(frame) {
    switch (frame.type) {
        case 'spawn': return [frame.t, 'spawn', fmtNum(frame.x), fmtNum(frame.y), fmtNum(frame.z), fmtNum(frame.yaw, 1), fmtNum(frame.pitch, 1)].join('\t');
        case 'move': return [frame.t, 'move', frame.keys || '', fmtNum(numOr0(frame.dx), 2), fmtNum(numOr0(frame.dy), 2), fmtNum(numOr0(frame.dz), 2), fmtNum(numOr0(frame.dist), 2)].join('\t');
        case 'look': return [frame.t, 'look', fmtNum(numOr0(frame.yaw), 1), fmtNum(numOr0(frame.pitch), 1)].join('\t');
        case 'click': return [frame.t, 'click', frame.button, frame.state].join('\t');
        case 'jump':
        case 'sneak':
        case 'sprint': return [frame.t, frame.type, keyOn(frame.state) ? 'on' : 'off'].join('\t');
        case 'hotbar': return [frame.t, 'hotbar', frame.slot].join('\t');
        case 'chat': return [frame.t, 'chat', JSON.stringify(String(frame.text))].join('\t');
        case 'dim': return [frame.t, 'dim', frame.dim].join('\t');
        default: throw new Error('未知帧类型: ' + frame.type);
    }
}

/** 整份录制 → 文本（含 #MCREC 头与 #end 尾）。 */
function formatRecording(rec) {
    const h = rec.header || {};
    const frames = rec.frames || [];
    const lines = [
        ['#MCREC', MCREC_VERSION,
            `player=${h.player || ''}`, `mc=${h.mc || ''}`, `loader=${h.loader || ''}`,
            `started=${h.started || ''}`, `sample_ms=${h.sampleMs || SAMPLE_MS_DEFAULT}`].join('\t'),
    ];
    for (const f of frames) lines.push(formatFrame(f));
    const lastT = frames.length ? frames[frames.length - 1].t : 0;
    lines.push(`#end\t${lastT}\t${frames.length}\t${Math.ceil(lastT / (h.sampleMs || SAMPLE_MS_DEFAULT))}`);
    return lines.join('\n') + '\n';
}

module.exports = {
    MCREC_VERSION,
    SAMPLE_MS_DEFAULT,
    MOVE_KEYS,
    FRAME_TYPES,
    keyOn,
    parseRecording,
    formatRecording,
    formatFrame,
};
