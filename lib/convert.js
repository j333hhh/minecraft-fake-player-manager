'use strict';
/* ============================================================================
 * MCREC 录制 → Scratch 行为规则（启发式转换，lib/convert.js）
 *
 * 纯函数：frames 进，rules 出。不碰文件系统，可单测。
 * server.js 的 convert-recording 处理器负责读取录制再调本模块。
 *
 * 保真度分级（如实写进每条规则的 label，UI 不隐瞒）：
 *   忠实  ：chat / hotbar / sneak / sprint / jump —— 输入等价，重放结果确定
 *   近似  ：move（距离取决于服务端物理）/ look（中间轨迹丢失）/ click（准星目标可能不同）
 *   最忠实：整段 replay_recording（同一时间轴重跑，但只跑一次）
 *
 * 只有「没有可转换输入」时才生成整段回放规则：近似规则和整段回放同时启用会互相抢假人。
 * ==========================================================================*/

const CONVERT_CHUNK = 300;        // 单条规则动作数上限，超出切续条
const CONVERT_MAX_FRAMES = 20000; // 帧数上限，防爆内存

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const { keyOn } = require('./recformat');   // jump/sneak/sprint 状态归一（'off' 字符串也是 truthy！）

/**
 * @param {Array} frames parseRecording 产出的帧数组
 * @param {object} opts
 * @param {string} opts.recName 录制名（整段回放规则用）
 * @param {string[]} [opts.parseWarnings] 原文件的解析告警（透传给调用方）
 * @returns {{ ok: true, rules: Array, fidelity: {faithful:number, approximate:number}, warnings: string[], replayHint: boolean }
 *          | { ok: false, error: string }}
 */
function convertFramesToRules(frames, opts = {}) {
    const recName = String(opts.recName || '');
    if (!Array.isArray(frames) || !frames.length) return { ok: false, error: '录制没有任何有效帧' };
    if (frames.length > CONVERT_MAX_FRAMES) {
        return { ok: false, error: `录制共 ${frames.length} 帧，超过转换上限 ${CONVERT_MAX_FRAMES} 帧` };
    }

    const rules = [];
    const stat = { faithful: 0, approximate: 0 };
    let ruleSeq = 0;
    const pushRule = (label, actions, fidelity) => {
        stat[fidelity]++;
        rules.push({
            id: 'rec_' + Date.now().toString(36) + '_' + (ruleSeq++),
            enabled: true,
            label,
            trigger: { type: 'always', interval: 1000 },
            actions,
            once: false,
            cooldown: 1000,
        });
    };
    /** 一组 {t, action} 铺成「wait 间隔 + 动作」序列；fromT 是上一条的结束时刻 */
    const seq = (items, fromT) => {
        const out = [];
        let last = fromT || 0;
        for (const it of items) {
            const gap = it.t - last;
            if (gap > 60) out.push({ type: 'wait', ms: clamp(Math.round(gap), 0, 60000) });
            out.push(it.action);
            last = it.t;
        }
        return out;
    };
    /** 超长序列切块，块间 wait 从上一块末尾继续算 */
    const pushChunked = (label, items, fidelity) => {
        let fromT = 0;
        for (let i = 0; i < items.length; i += CONVERT_CHUNK) {
            const chunk = items.slice(i, i + CONVERT_CHUNK);
            pushRule(items.length > CONVERT_CHUNK ? `${label}（第 ${Math.floor(i / CONVERT_CHUNK) + 1} 段）` : label, seq(chunk, fromT), fidelity);
            fromT = chunk[chunk.length - 1].t;
        }
    };

    /* ---- 1. 分类收集 ---- */
    const chats = [], hotbars = [], states = [], looks = [], clicks = [];
    const moveItems = [];
    let moveSeg = null;
    let openLeft = null, openRight = null;
    let skipped = 0;

    const flushMoveSeg = () => {
        if (!moveSeg) return;
        moveItems.push({ t: moveSeg.t0, action: { type: 'set_control', keys: moveSeg.keys, durationMs: Math.max(100, moveSeg.t1 - moveSeg.t0) } });
        moveSeg = null;
    };

    for (const f of frames) {
        switch (f.type) {
            case 'chat':
                chats.push({ t: f.t, action: { type: 'chat', text: f.text } });
                break;
            case 'hotbar':
                hotbars.push({ t: f.t, action: { type: 'hotbar', slot: f.slot } });
                break;
            case 'jump':
            case 'sneak':
            case 'sprint':
                states.push({ t: f.t, action: { type: f.type, on: keyOn(f.state) } });
                break;
            case 'look':
                looks.push(f);
                break;
            case 'move':
                if (!f.keys) { flushMoveSeg(); break; }   // 空 keys = 全部松键，收尾当前段
                if (moveSeg && moveSeg.keys === f.keys) { moveSeg.t1 = f.t; break; }
                flushMoveSeg();
                moveSeg = { keys: f.keys, t0: f.t, t1: f.t };
                break;
            case 'click':
                if (f.button === 'left') {
                    if (f.state === 'down') openLeft = f.t;
                    else if (openLeft != null) {
                        const hold = Math.max(100, f.t - openLeft);
                        clicks.push({ t: openLeft, action: { type: 'dig_cursor', mode: hold >= 400 ? 'hold' : 'once', holdMs: hold } });
                        openLeft = null;
                    }
                } else {
                    if (f.state === 'down') openRight = f.t;
                    else if (openRight != null) {
                        const hold = Math.max(100, f.t - openRight);
                        clicks.push({ t: openRight, action: { type: 'activate_hold', repeat: clamp(Math.round(hold / 250), 1, 20), intervalMs: 250 } });
                        openRight = null;
                    }
                }
                break;
            case 'spawn':
            case 'dim':
                skipped++;   // 回放/规则都不传送，静默计数进 warnings
                break;
            default:
                skipped++;
        }
    }
    flushMoveSeg();
    // 录到一半就 export 的未闭合按住：按默认时长收尾
    if (openLeft != null) clicks.push({ t: openLeft, action: { type: 'dig_cursor', mode: 'hold', holdMs: 1000 } });
    if (openRight != null) clicks.push({ t: openRight, action: { type: 'activate_hold', repeat: 4, intervalMs: 250 } });

    /* ---- 2. look 聚类：视角变化 ≥3° 才生成一个 look_dir（否则 50ms 一帧能刷出几百条） ---- */
    const lookItems = [];
    let lastYaw = null, lastPitch = null;
    for (const f of looks) {
        let dy = lastYaw == null ? 999 : (f.yaw - lastYaw) % 360;
        if (dy > 180) dy -= 360; else if (dy < -180) dy += 360;
        const dp = lastPitch == null ? 999 : Math.abs(f.pitch - lastPitch);
        if (dy >= 3 || dy <= -3 || dp >= 3) {
            lookItems.push({ t: f.t, action: { type: 'look_dir', yaw: Math.round(f.yaw * 10) / 10, pitch: Math.round(f.pitch * 10) / 10 } });
            lastYaw = f.yaw; lastPitch = f.pitch;
        }
    }

    /* ---- 3. 生成规则（忠实优先，近似标注） ---- */
    if (chats.length) pushChunked('📼 转换·忠实 · 聊天序列', chats, 'faithful');
    if (hotbars.length) pushChunked('📼 转换·忠实 · 快捷栏切换', hotbars, 'faithful');
    if (states.length) pushChunked('📼 转换·忠实 · 跳跃/潜行/疾跑', states, 'faithful');
    if (moveItems.length) pushChunked('📼 转换·近似 · 移动片段（距离取决于服务端物理）', moveItems, 'approximate');
    if (lookItems.length) pushChunked('📼 转换·近似 · 视角转向（中间轨迹丢失）', lookItems, 'approximate');
    if (clicks.length) pushChunked('📼 转换·近似 · 挖掘/使用物品（准星目标可能不同）', clicks, 'approximate');

    const warnings = [];
    if (skipped > 0) warnings.push(`${skipped} 条 spawn/dim 记录未转换（规则不传送世界）`);
    if ((opts.parseWarnings || []).length) warnings.push(`原文件有 ${opts.parseWarnings.length} 条解析告警`);

    /* ---- 4. 没有任何可转换输入 → 退化成「整段回放」（最忠实，跑一次） ---- */
    let replayHint = false;
    if (!rules.length) {
        pushRule('📼 转换·最忠实 · 整段回放', [{ type: 'replay_recording', file: recName }], 'faithful');
        rules[0].once = true;
        warnings.push('没有可转换的输入（只有 spawn/dim），已生成整段回放规则（仅执行一次）');
    } else {
        replayHint = true;   // 有近似规则时，提示用户也可以用 ▶ 回放拿最忠实的结果
    }

    return { ok: true, rules, fidelity: stat, warnings, replayHint };
}

module.exports = { convertFramesToRules, CONVERT_CHUNK, CONVERT_MAX_FRAMES };
