'use strict';
/**
 * mfpm · 模组服网络引擎 (modnet)
 * ---------------------------------------------------------------------------
 * 1) Forge / NeoForge 登录握手
 *    - 现代 (1.13+)：fml:loginwrapper 包一层 fml:handshake，回 ModListReply / Ack
 *    - 旧版 (<=1.12.2)：FML|HS，沿用 FMLHandshakeClientState 状态机
 * 2) 抓包：custom_payload / login_plugin_* / 反序列化失败的未知包，环形缓冲
 * 3) 发包：按通道注入自定义 payload，或回放已抓到的包
 *
 * 不解析具体模组的业务语义——那是每个模组私有协议的事；这里提供的是
 * “让假人带正确 mod 列表进服 + 看到/发出原始网络包”的通用框架。
 */

const fs = require('fs');
const path = require('path');

/* ---------------- 缓冲区小工具 ---------------- */

function writeVarInt(v) {
    const out = [];
    v = v >>> 0;
    do {
        let b = v & 0x7f;
        v >>>= 7;
        if (v) b |= 0x80;
        out.push(b);
    } while (v);
    return Buffer.from(out);
}
function readVarInt(buf, off) {
    let value = 0, shift = 0, b;
    for (let i = 0; i < 5; i++) {
        if (off + i >= buf.length) return null;
        b = buf[off + i];
        value |= (b & 0x7f) << shift;
        if (!(b & 0x80)) return { value: value >>> 0, size: i + 1 };
        shift += 7;
    }
    return null;
}
function writeString(s) {
    const b = Buffer.from(String(s == null ? '' : s), 'utf8');
    return Buffer.concat([writeVarInt(b.length), b]);
}
function readString(buf, off) {
    const rv = readVarInt(buf, off);
    if (!rv) return null;
    const start = off + rv.size;
    if (start + rv.value > buf.length) return null;
    return { value: buf.slice(start, start + rv.value).toString('utf8'), size: rv.size + rv.value };
}
function hexToBuf(hex) {
    const s = String(hex || '').replace(/[\s,]/g, '').replace(/^0x/gi, '');
    if (!s) return Buffer.alloc(0);
    if (!/^[0-9a-f]*$/i.test(s) || s.length % 2) throw new Error('十六进制格式无效');
    return Buffer.from(s, 'hex');
}
function bufToHex(buf) {
    return Buffer.from(buf || []).toString('hex');
}
function shortPreview(buf, n) {
    const b = Buffer.from(buf || []);
    const s = b.slice(0, n || 96).toString('hex');
    return s.length < b.length * 2 ? s + '…' : s;
}

/* ---------------- FML 包构造 ---------------- */

/** 现代 fml:handshake：ModListReply (ID=2) */
function buildModListReply(mods, channels, registries) {
    const parts = [Buffer.from([2])];
    const modArr = (mods || []).filter(m => m && m.id);
    parts.push(writeVarInt(modArr.length));
    for (const m of modArr) parts.push(writeString(m.id));
    const chArr = (channels || []).filter(Boolean);
    parts.push(writeVarInt(chArr.length));
    for (const c of chArr) { parts.push(writeString(c)); parts.push(writeString('')); }
    const regArr = (registries || []).filter(Boolean);
    parts.push(writeVarInt(regArr.length));
    for (const r of regArr) { parts.push(writeString(r)); parts.push(writeString('')); }
    return Buffer.concat(parts);
}
function buildAck() { return Buffer.from([99]); }

/** 尽力解析服务端 ModList (ID=1)，失败返回 null */
function parseServerModList(data) {
    try {
        if (!data || data[0] !== 1) return null;
        let p = 1;
        const rv = readVarInt(data, p); if (!rv) return null;
        p += rv.size;
        const mods = [];
        for (let i = 0; i < rv.value && p < data.length; i++) {
            const s = readString(data, p); if (!s) break;
            mods.push(s.value); p += s.size;
        }
        const ch = readVarInt(data, p); if (!ch) return null;
        p += ch.size;
        const channels = [];
        for (let i = 0; i < ch.value && p < data.length; i++) {
            const s = readString(data, p); if (!s) break;
            p += s.size;
            const marker = readString(data, p); if (marker) p += marker.size;
            channels.push(s.value);
        }
        const rg = readVarInt(data, p);
        const registries = [];
        if (rg) {
            p += rg.size;
            for (let i = 0; i < rg.value && p < data.length; i++) {
                const s = readString(data, p); if (!s) break;
                p += s.size;
                const marker = readString(data, p); if (marker) p += marker.size;
                registries.push(s.value);
            }
        }
        return { mods, channels, registries };
    } catch (_) { return null; }
}

/* 旧版 FML|HS 编码（来自 wiki.vg / minecraft-protocol-forge） */
function writeFmlOld(type, fields) {
    // discriminator: ServerHello=0, ClientHello=1, ModList=2, RegistryData=3, Ack=-1
    const parts = [Buffer.from([type & 0xff])];
    if (type === 1) parts.push(Buffer.from([fields.protocol || 2]));
    else if (type === 2) {
        const mods = fields.mods || [];
        parts.push(writeVarInt(mods.length));
        for (const m of mods) { parts.push(writeString(m.id)); parts.push(writeString(m.version || '')); }
    } else if (type === -1) parts.push(Buffer.from([fields.phase || 0]));
    return Buffer.concat(parts);
}

/* ---------------- 主类 ---------------- */

const OLD_STATES = { START: 1, WAIT_DATA: 2, WAIT_COMPLETE: 3, PENDING: 4, COMPLETE: 5 };

class ModNet {
    /**
     * @param {object} opt { userDir, maxPackets, onPacket(inst, packet) }
     */
    constructor(opt) {
        opt = opt || {};
        this.userDir = opt.userDir || '';
        this.maxPackets = opt.maxPackets || 600;
        this.onPacket = opt.onPacket || function () {};
        this.profileFile = this.userDir ? path.join(this.userDir, 'modnet-profile.json') : '';
        this.profile = { enabled: false, mods: [], channels: [], registries: [], oldForge: false, note: '' };
        this.bots = new Map();
        this._loadProfile();
    }

    _loadProfile() {
        if (!this.profileFile) return;
        try {
            if (fs.existsSync(this.profileFile)) {
                const j = JSON.parse(fs.readFileSync(this.profileFile, 'utf8'));
                this.profile = Object.assign(this.profile, j);
            }
        } catch (e) { /* 损坏则用默认 */ }
    }
    saveProfile(patch) {
        if (patch) Object.assign(this.profile, patch);
        if (this.profileFile) {
            try { fs.mkdirSync(path.dirname(this.profileFile), { recursive: true }); fs.writeFileSync(this.profileFile, JSON.stringify(this.profile, null, 2)); }
            catch (_) {}
        }
        return this.getProfile();
    }
    getProfile() { return JSON.parse(JSON.stringify(this.profile)); }
    setProfile(p) { return this.saveProfile(p); }

    _state(inst) {
        const name = inst && inst.name ? inst.name : String(inst);
        if (!this.bots.has(name)) {
            this.bots.set(name, {
                name,
                packets: [],
                seq: 0,
                fmlState: OLD_STATES.START,
                serverMods: null,
                decodedErrors: 0,
                attachedAt: Date.now(),
                channelsSeen: new Set(),
            });
        }
        return this.bots.get(name);
    }

    /** 接入一个 bot：抓包 + 登录握手 */
    attach(inst, bot) {
        const st = this._state(inst);
        st.bot = bot;
        st.client = bot && bot._client;
        const client = st.client;
        if (!client) return st;

        // ---- 现代 Forge: 登录插件请求 ----
        // minecraft-protocol 默认会立刻回一个「空 data」的 login_plugin_response 表示不理解。
        // 那个默认响应会让 Forge 服务端直接拒绝握手，所以必须【替换】监听而不是追加。
        const onLoginReq = (packet) => {
            const mid = packet && packet.messageId;
            if (!packet || !packet.channel) {
                try { client.write('login_plugin_response', { messageId: mid }); } catch (_) {}
                return;
            }
            this._record(inst, 'in', 'login_plugin_request', packet.channel, packet.data, { messageId: mid });
            if (!this.profile.enabled) {
                try { client.write('login_plugin_response', { messageId: mid }); } catch (_) {}
                return;
            }
            const reply = this._handleLoginRequest(st, packet);
            try {
                const fields = { messageId: mid };
                if (reply !== undefined) fields.data = reply;
                client.write('login_plugin_response', fields);
                this._record(inst, 'out', 'login_plugin_response', packet.channel, reply || Buffer.alloc(0), { messageId: mid });
            } catch (e) {
                this._record(inst, 'err', 'login_plugin_response', packet.channel, Buffer.from(String(e.message)), { messageId: mid });
            }
        };
        client.removeAllListeners('login_plugin_request');
        client.on('login_plugin_request', onLoginReq);
        st._onLoginReq = onLoginReq;

        // ---- 所有自定义 payload 抓包 ----
        const onCustom = (packet) => {
            if (!packet) return;
            this._record(inst, 'in', 'custom_payload', packet.channel, packet.data, {});
            st.channelsSeen.add(packet.channel || '');
            // 旧版 FML|HS 握手
            if (this.profile.enabled && this.profile.oldForge && /^FML\|HS$/i.test(packet.channel || '')) {
                this._handleOldHandshake(st, packet.data);
            }
        };
        client.on('custom_payload', onCustom);
        st._onCustom = onCustom;

        // ---- 出向自定义 payload 也抓一份（bot 主动发言/交互时） ----
        const origWrite = client.write && client.write.bind(client);
        if (origWrite) {
            client.write = (name, fields, cb) => {
                if (name === 'custom_payload' && fields && fields.channel) {
                    this._record(inst, 'out', 'custom_payload', fields.channel, fields.data, {});
                }
                return origWrite(name, fields, cb);
            };
            st._origWrite = origWrite;
        }

        // ---- 无法解析的未知包：记录包 ID 与原始载荷线索 ----
        const des = client.deserializer;
        if (des && typeof des.on === 'function') {
            const onErr = (e) => {
                st.decodedErrors++;
                this._record(inst, 'err', 'unknown_packet', 'minecraft-protocol',
                    Buffer.from(String((e && e.message) || e)), { field: e && e.field });
            };
            des.on('error', onErr);
            st._onDesErr = onErr;
        }
        return st;
    }

    detach(inst) {
        const name = inst && inst.name ? inst.name : String(inst);
        const st = this.bots.get(name);
        if (!st) return;
        const client = st.client;
        if (client) {
            if (st._onLoginReq) client.removeListener('login_plugin_request', st._onLoginReq);
            if (st._onCustom) client.removeListener('custom_payload', st._onCustom);
            if (st._origWrite) client.write = st._origWrite;
            const des = client.deserializer;
            if (des && st._onDesErr) des.removeListener('error', st._onDesErr);
        }
        this.bots.delete(name);
    }

    _handleLoginRequest(st, packet) {
        const ch = String(packet.channel || '');
        const data = Buffer.from(packet.data || []);
        let innerChannel = ch, inner = data;
        const wrapped = /^fml:loginwrapper$/i.test(ch);

        if (wrapped) {
            const s = readString(data, 0);
            if (!s) return buildAckWrapped();
            innerChannel = s.value;
            inner = data.slice(s.size);
        }
        if (!/^fml:handshake$/i.test(innerChannel)) return undefined; // 不认识，交给库默认回空

        const wrap = (buf) => wrapped ? Buffer.concat([writeString('fml:handshake'), buf]) : buf;
        const id = inner.length ? inner[0] : -1;
        if (id === 1) {
            const server = parseServerModList(inner);
            if (server && server.mods && server.mods.length) {
                st.serverMods = server;
                // 默认：原样回显服务端 mod 列表（1.16+ 只检查 mod 列表内容）
                const mods = this.profile.mods && this.profile.mods.length
                    ? this.profile.mods
                    : server.mods.map(m => ({ id: m, version: '' }));
                const reply = buildModListReply(mods, this.profile.channels || server.channels || [], server.registries || this.profile.registries || []);
                return wrap(reply);
            }
            return wrap(buildModListReply(this.profile.mods || [], this.profile.channels || [], this.profile.registries || []));
        }
        // 3=RegistryData / 4=ConfigurationData / 其它 → Ack
        return wrap(buildAck());
    }

    _handleOldHandshake(st, data) {
        const b = Buffer.from(data || []);
        const disc = b.length ? (b[0] << 24 >> 24) : 0; // signed byte
        const client = st.client;
        if (!client) return;
        const send = (buf) => {
            client.write('custom_payload', { channel: 'FML|HS', data: buf });
            this._record(st.inst, 'out', 'custom_payload', 'FML|HS', buf, {});
        };
        const mods = (this.profile.mods || []).map(m => ({ id: m.id, version: m.version || '1.0.0' }));
        if (disc === 0 && st.fmlState === OLD_STATES.START) {
            const hello = writeFmlOld(1, { protocol: 2 });
            client.write('custom_payload', { channel: 'REGISTER', data: Buffer.from('FML|HS\u0000FML\u0000FML|MP\u0000FORGE\u0000') });
            send(hello);
            send(writeFmlOld(2, { mods }));
            send(writeFmlOld(-1, { phase: OLD_STATES.WAIT_DATA }));
            st.fmlState = OLD_STATES.WAIT_DATA;
        } else if (disc === 2 && st.fmlState === OLD_STATES.WAIT_DATA) {
            st.fmlState = OLD_STATES.WAIT_COMPLETE;
        } else if (disc === 3 && st.fmlState === OLD_STATES.WAIT_COMPLETE) {
            send(writeFmlOld(-1, { phase: OLD_STATES.WAIT_COMPLETE }));
            st.fmlState = OLD_STATES.PENDING;
        } else if (disc === -1 && st.fmlState === OLD_STATES.PENDING) {
            send(writeFmlOld(-1, { phase: OLD_STATES.COMPLETE }));
            st.fmlState = OLD_STATES.COMPLETE;
        }
    }

    _record(inst, dir, packet, channel, data, extra) {
        const st = this._state(inst);
        st.inst = inst;
        const p = Object.assign({
            id: ++st.seq,
            ts: Date.now(),
            dir,
            packet,
            channel: channel || '',
            size: (data && data.length) || 0,
            hex: shortPreview(data, 128),
        }, extra || {});
        st.packets.push(p);
        if (st.packets.length > this.maxPackets) st.packets.splice(0, st.packets.length - this.maxPackets);
        try { this.onPacket(inst, p); } catch (_) {}
        return p;
    }

    /** 供 server.js 的解包容错补丁调用 */
    recordDecodeError(inst, err) {
        this._record(inst, 'err', 'unknown_packet', 'minecraft-protocol', Buffer.from(String((err && err.message) || err)), { field: err && err.field });
    }

    listPackets(inst, opt) {
        opt = opt || {};
        const st = this._state(inst);
        let arr = st.packets;
        if (opt.dir) arr = arr.filter(p => p.dir === opt.dir);
        if (opt.channel) arr = arr.filter(p => String(p.channel).toLowerCase().includes(String(opt.channel).toLowerCase()));
        if (opt.since) arr = arr.filter(p => p.id > opt.since);
        const n = Math.max(1, Math.min(opt.limit || 200, 1000));
        return {
            total: st.packets.length,
            channels: [...st.channelsSeen].filter(Boolean),
            serverMods: st.serverMods,
            decodedErrors: st.decodedErrors,
            packets: arr.slice(-n),
        };
    }

    clearPackets(inst) {
        const st = this._state(inst);
        st.packets.length = 0;
        st.channelsSeen.clear();
        return { ok: true };
    }

    /** 注入自定义 payload */
    send(inst, channel, dataHex) {
        const st = this._state(inst);
        if (!st.client) throw new Error('假人尚未连接');
        const buf = hexToBuf(dataHex);
        st.client.write('custom_payload', { channel: String(channel || ''), data: buf });
        return this._record(inst, 'out', 'custom_payload(inject)', channel, buf, { injected: true });
    }

    /** 回放抓到的包（把当时的 payload 原样发回服务端） */
    replay(inst, id) {
        const st = this._state(inst);
        const p = st.packets.find(x => x.id === Number(id));
        if (!p) throw new Error('找不到该包 id');
        if (!st.client) throw new Error('假人尚未连接');
        // 只保存了预览 hex（最长 128 字节），回放即用预览内容
        const buf = hexToBuf(String(p.hex || '').replace(/…$/, ''));
        st.client.write('custom_payload', { channel: p.channel, data: buf });
        return this._record(inst, 'out', 'custom_payload(replay)', p.channel, buf, { injected: true, replayOf: p.id });
    }

    status(inst) {
        const st = this._state(inst);
        return {
            attached: !!(st.client),
            profile: this.profile,
            packetCount: st.packets.length,
            channels: [...st.channelsSeen].filter(Boolean),
            decodedErrors: st.decodedErrors,
            serverMods: st.serverMods ? st.serverMods.mods : null,
        };
    }
}

function buildAckWrapped() {
    return Buffer.concat([writeString('fml:handshake'), buildAck()]);
}
function wrapHandshake(inner) {
    return Buffer.concat([writeString('fml:handshake'), inner]);
}

module.exports = { ModNet, writeVarInt, readVarInt, writeString, readString, hexToBuf, bufToHex, buildModListReply, parseServerModList };
