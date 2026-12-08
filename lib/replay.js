'use strict';
/* ============================================================================
 * MCREC 回放引擎（lib/replay.js）
 *
 * 把录制文件按原时间轴「重放输入」给一个 mineflayer 假人：
 *   move → setControlState / look → bot.look / click → attack|dig|activateItem
 *   chat/jump/sneak/sprint/hotbar → 对应 API / dim/spawn → 只记日志（不传送）
 *
 * 虚拟时钟：wall-clock 驱动 × 倍速，50ms tick。暂停只冻结时钟。
 *
 * 与行为引擎互斥：server.js 在 tickBehaviors/behaviorTick 首行检查
 * inst._replayActive，回放期间 Scratch 规则全部让位。
 *
 * 诚实边界（写进 README）：
 *   - 回放只重放「输入」。服务端物理/延迟/地形差异会让轨迹逐渐偏离。
 *   - 左键长按按 250ms 重挖近似；右键长按按 250ms 重复 activateItem。
 *   - 短于 50ms 的输入录制本身就丢了，回放无从还原。
 * ==========================================================================*/

const { keyOn } = require('./recformat');   // jump/sneak/sprint 状态归一（parse 产布尔，容错 'on'/'off' 字符串）

const TICK_MS = 50;            // 与录制采样一致
const HOLD_REPEAT_MS = 250;    // 按住期间的重复节奏
const SPEEDS = [0.5, 1, 2, 4];

class ReplayEngine {
    /**
     * @param {object} opts
     * @param {import('mineflayer').Bot} opts.bot 在线假人
     * @param {(msg: string, type?: string) => void} opts.log 日志（走 inst.log）
     * @param {(text: string) => void} opts.sendChat 可靠聊天（走 sendChatReliable）
     * @param {(status: object) => void} [opts.onStatus] 状态推送（节流 500ms）
     */
    constructor({ bot, log, sendChat, onStatus }) {
        this.bot = bot;
        this.log = log || (() => {});
        this.sendChat = sendChat || ((t) => { try { bot.chat(t); } catch (e) { /* noop */ } });
        this.onStatus = onStatus || null;

        this.frames = [];
        this.idx = 0;
        this.clock = 0;
        this.speed = 1;
        this.state = 'idle';        // idle | running | paused | stopped | done
        this._timer = null;
        this._lastWall = null;
        this._leftHold = null;      // { kind: 'entity'|'block', ref, lastFire }
        this._rightHold = null;
        this._digging = false;      // bot.dig 进行中（避免重入）
        this._lastStatusPush = 0;
    }

    /** 开始回放。@returns {{ ok: boolean, error?: string }} */
    start(frames, opts = {}) {
        if (this.state === 'running') return { ok: false, error: '回放已在进行' };
        if (!this.bot || !this.bot.entity) return { ok: false, error: '假人不在线' };
        if (!Array.isArray(frames) || !frames.length) return { ok: false, error: '录制没有任何有效帧' };
        this.frames = frames;
        this.speed = SPEEDS.includes(opts.speed) ? opts.speed : 1;
        this.idx = 0;
        this.clock = 0;
        this._leftHold = null;
        this._rightHold = null;
        this._digging = false;
        this.state = 'running';
        this._lastWall = Date.now();
        this.log(`[回放] 开始：${frames.length} 帧，时长 ${(this.durationMs() / 1000).toFixed(1)}s，倍速 ×${this.speed}`, 'sys');
        this._timer = setInterval(() => this._tick(), TICK_MS);
        if (this._timer.unref) this._timer.unref();
        this._push(true);
        return { ok: true };
    }

    pause() {
        if (this.state !== 'running') return { ok: false, error: '当前没有在回放' };
        this.state = 'paused';
        this._releaseHolds();
        this.log('[回放] 已暂停', 'sys');
        this._push(true);
        return { ok: true };
    }

    resume() {
        if (this.state !== 'paused') return { ok: false, error: '当前不在暂停态' };
        this.state = 'running';
        this._lastWall = Date.now();
        this.log('[回放] 继续', 'sys');
        this._push(true);
        return { ok: true };
    }

    stop() {
        if (this._timer) { clearInterval(this._timer); this._timer = null; }
        this._releaseHolds();
        this._clearControls();
        if (this.state !== 'stopped' && this.state !== 'idle') {
            this.log(`[回放] 已停止（进度 ${(this.clock / 1000).toFixed(1)}s / ${(this.durationMs() / 1000).toFixed(1)}s）`, 'sys');
        }
        this.state = 'stopped';
        this._push(true);
        return { ok: true };
    }

    setSpeed(s) {
        if (!SPEEDS.includes(s)) return { ok: false, error: '倍速只支持 0.5/1/2/4' };
        // 换倍速时先按旧速度推进到当前时刻，避免时间跳跃
        if (this.state === 'running' && this._lastWall != null) {
            this.clock += (Date.now() - this._lastWall) * this.speed;
            this._lastWall = Date.now();
        }
        this.speed = s;
        this.log(`[回放] 倍速 ×${s}`, 'sys');
        this._push(true);
        return { ok: true };
    }

    /** 跳到时间戳（毫秒）。按住态全部释放，从该点继续。 */
    seek(t) {
        const target = Math.max(0, Math.min(Number(t) || 0, this.durationMs()));
        this._releaseHolds();
        this.clock = target;
        // 找第一个 >= target 的帧
        let i = 0;
        while (i < this.frames.length && this.frames[i].t < target) i++;
        this.idx = i;
        if (this.state === 'running') this._lastWall = Date.now();
        this.log(`[回放] 跳转到 ${(target / 1000).toFixed(1)}s`, 'sys');
        this._push(true);
        return { ok: true };
    }

    durationMs() {
        return this.frames.length ? this.frames[this.frames.length - 1].t : 0;
    }

    status() {
        return {
            state: this.state,
            clockMs: Math.round(this.clock),
            durationMs: this.durationMs(),
            frames: this.frames.length,
            idx: this.idx,
            speed: this.speed,
        };
    }

    /* ==================== 内部 ==================== */

    _tick() {
        if (this.state !== 'running') return;
        const now = Date.now();
        if (this._lastWall == null) this._lastWall = now;
        this.clock += (now - this._lastWall) * this.speed;
        this._lastWall = now;

        // 处理到时钟时刻的全部帧
        let guard = 0;
        while (this.idx < this.frames.length && this.frames[this.idx].t <= this.clock) {
            this._exec(this.frames[this.idx]);
            this.idx++;
            if (++guard > 5000) break;   // 防御：seek 大跳跃时别一次吃太多
        }

        // 按住重复
        if (this._leftHold && now - this._leftHold.lastFire >= HOLD_REPEAT_MS) {
            this._leftHold.lastFire = now;
            this._fireLeft(this._leftHold);
        }
        if (this._rightHold && now - this._rightHold.lastFire >= HOLD_REPEAT_MS) {
            this._rightHold.lastFire = now;
            this._fireRight();
        }

        if (this.idx >= this.frames.length) {
            this._finish();
            return;
        }
        this._push(false);
    }

    _finish() {
        this.clock = this.durationMs();
        this.state = 'done';
        if (this._timer) { clearInterval(this._timer); this._timer = null; }
        this._releaseHolds();
        this._clearControls();
        this.log('[回放] 播放完成', 'ok');
        this._push(true);
    }

    _releaseHolds() {
        this._leftHold = null;
        this._rightHold = null;
        try { if (this.bot.stopDigging) this.bot.stopDigging(); } catch (e) { /* noop */ }
    }

    _clearControls() {
        try { if (this.bot.clearControlStates) this.bot.clearControlStates(); } catch (e) { /* noop */ }
        try { if (this.bot.pathfinder && this.bot.pathfinder.setGoal) this.bot.pathfinder.setGoal(null); } catch (e) { /* noop */ }
    }

    _exec(f) {
        switch (f.type) {
            case 'spawn':
                // 回放不传送：位置由服务器/假人现状决定，只记日志
                this.log(`[回放] (spawn ${f.x.toFixed(0)},${f.y.toFixed(0)},${f.z.toFixed(0)} 不传送，按当前位置继续)`, 'sys');
                break;
            case 'move':
                this._execMove(f);
                break;
            case 'look':
                try { this.bot.look(f.yaw * Math.PI / 180, f.pitch * Math.PI / 180, false); } catch (e) { /* noop */ }
                break;
            case 'click':
                if (f.button === 'left') {
                    if (f.state === 'down') {
                        const target = this._leftTarget();
                        if (target) {
                            this._leftHold = { kind: target.kind, ref: target.ref, lastFire: Date.now() };
                            this._fireLeft(this._leftHold);
                        } else {
                            this.log('[回放] 左键按下但准星无目标', 'sys');
                        }
                    } else {
                        this._leftHold = null;
                        try { if (this.bot.stopDigging) this.bot.stopDigging(); } catch (e) { /* noop */ }
                    }
                } else {
                    if (f.state === 'down') {
                        this._rightHold = { lastFire: Date.now() };
                        this._fireRight();
                    } else {
                        this._rightHold = null;
                    }
                }
                break;
            case 'jump':
                this._set('jump', keyOn(f.state));
                break;
            case 'sneak':
                this._set('sneak', keyOn(f.state));
                break;
            case 'sprint':
                this._set('sprint', keyOn(f.state));
                break;
            case 'hotbar':
                try { this.bot.setQuickBarSlot(f.slot - 1); } catch (e) { /* noop */ }
                break;
            case 'chat':
                this.sendChat(f.text);
                break;
            case 'dim':
                this.log(`[回放] (维度 ${f.dim}：回放不传送世界，继续按当前世界执行)`, 'sys');
                break;
            default:
                break;
        }
    }

    _execMove(f) {
        const keys = String(f.keys || '').split('+');
        this._set('forward', keys.includes('f'));
        this._set('back', keys.includes('b'));
        this._set('left', keys.includes('l'));
        this._set('right', keys.includes('r'));
        this._set('sprint', keys.includes('s'));
        this._set('sneak', keys.includes('n'));
    }

    _set(control, on) {
        try { this.bot.setControlState(control, !!on); } catch (e) { /* noop */ }
    }

    /** 左键按下时锁定准星目标（实体优先，其次方块）。 */
    _leftTarget() {
        try {
            const ent = this.bot.entityAtCursor && this.bot.entityAtCursor();
            if (ent) return { kind: 'entity', ref: ent };
            const block = this.bot.blockAtCursor && this.bot.blockAtCursor();
            if (block) return { kind: 'block', ref: block };
        } catch (e) { /* noop */ }
        return null;
    }

    _fireLeft(hold) {
        try {
            if (hold.kind === 'entity') {
                if (hold.ref && hold.ref.isValid !== false) this.bot.attack(hold.ref);
            } else {
                if (!this._digging && hold.ref && hold.ref.position) {
                    this._digging = true;
                    Promise.resolve(this.bot.dig(hold.ref))
                        .catch(() => { /* 挖失败（权限/距离）只记日志 */ })
                        .finally(() => { this._digging = false; });
                }
            }
        } catch (e) { /* noop */ }
    }

    _fireRight() {
        try { this.bot.activateItem(); } catch (e) { /* noop */ }
    }

    _push(force) {
        if (!this.onStatus) return;
        const now = Date.now();
        if (!force && now - this._lastStatusPush < 500) return;
        this._lastStatusPush = now;
        try { this.onStatus(this.status()); } catch (e) { /* noop */ }
    }
}

module.exports = { ReplayEngine, SPEEDS, TICK_MS, HOLD_REPEAT_MS };
