'use strict';
/**
 * lib/minizip.js —— 零依赖最小 ZIP 读取器（adm-zip 不可用时的兜底）
 *
 * 仅实现本项目「导入资源包」所需的 API 面：
 *   new MiniZip(Buffer) / .getEntries() / entry.entryName / entry.isDirectory / entry.getData()
 *
 * 支持 store(0) 与 deflate(8) 两种压缩方式；支持 UTF-8 文件名（含 zip 非 UTF8 标记时按 Buffer 原样解码）。
 * 不支持：加密条目、ZIP64 超大规模归档、分卷包 —— 这些场景会抛出可读错误而非静默损坏。
 */

const zlib = require('zlib');

const SIG_EOCD = 0x06054b50;      // End of central directory
const SIG_CEN = 0x02014b50;       // Central directory file header
const SIG_LOC = 0x04034b50;       // Local file header

class MiniZipEntry {
    constructor(zip, name, meth, csize, usize, lho, isDir) {
        this._zip = zip;
        this.entryName = name;
        this.name = name;
        this.header = { method: meth, compressedSize: csize, size: usize };
        this.compressedSize = csize;
        this.size = usize;
        this._lho = lho;
        this.isDirectory = isDir;
    }

    getData() {
        if (this.isDirectory) return Buffer.alloc(0);
        const buf = this._zip._buf;
        if (buf.readUInt32LE(this._lho) !== SIG_LOC) {
            throw new Error('条目本地头损坏: ' + this.entryName);
        }
        const nameLen = buf.readUInt16LE(this._lho + 26);
        const extraLen = buf.readUInt16LE(this._lho + 28);
        const dataStart = this._lho + 30 + nameLen + extraLen;
        const raw = buf.subarray(dataStart, dataStart + this.compressedSize);
        if (this.header.method === 0) return raw;
        if (this.header.method === 8) {
            try {
                return zlib.inflateRawSync(raw);
            } catch (e) {
                throw new Error('解压失败 ' + this.entryName + ': ' + e.message);
            }
        }
        throw new Error('不支持的压缩方式 ' + this.header.method + '（条目: ' + this.entryName + '）');
    }

    getDataAsync() {
        return Promise.resolve(this.getData());
    }
}

class MiniZip {
    constructor(buf) {
        if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
        this._buf = buf;
        this._entries = null;
    }

    /** 从尾部倒序定位 EOCD（注释最长 64KB） */
    _findEOCD() {
        const b = this._buf;
        const maxScan = Math.min(b.length, 0xffff + 22);
        const start = b.length - maxScan;
        for (let i = b.length - 22; i >= start; i--) {
            if (b.readUInt32LE(i) === SIG_EOCD) return i;
        }
        throw new Error('不是有效的 ZIP 文件（未找到结束标记）');
    }

    _read() {
        if (this._entries) return this._entries;
        const b = this._buf;
        const eocd = this._findEOCD();
        let count = b.readUInt16LE(eocd + 10);
        const cenOff = b.readUInt32LE(eocd + 16);
        if (count === 0xffff) {
            throw new Error('暂不支持超过 65535 个条目的 ZIP64 归档');
        }

        const out = [];
        let p = cenOff;
        for (let i = 0; i < count; i++) {
            if (p + 46 > b.length || b.readUInt32LE(p) !== SIG_CEN) {
                throw new Error('中央目录损坏（第 ' + (i + 1) + ' 项）');
            }
            const flags = b.readUInt16LE(p + 8);
            const meth = b.readUInt16LE(p + 10);
            const csize = b.readUInt32LE(p + 20);
            const usize = b.readUInt32LE(p + 24);
            const nameLen = b.readUInt16LE(p + 28);
            const extraLen = b.readUInt16LE(p + 30);
            const cmtLen = b.readUInt16LE(p + 32);
            const lho = b.readUInt32LE(p + 42);
            const nameRaw = b.subarray(p + 46, p + 46 + nameLen);
            // bit 11 = 文件名/注释为 UTF-8
            const name = flags & 0x800
                ? nameRaw.toString('utf8')
                : nameRaw.toString('utf8'); // 统一按 utf8；CP437 极少见于资源包
            let isDir = /\/$/.test(name);
            if (!isDir) {
                // external file attributes 高位目录位（Unix mode / DOS attr）
                const extAttr = b.readUInt32LE(p + 38);
                if ((extAttr & 0x10) !== 0) isDir = true;             // DOS directory
                if ((extAttr >>> 16) !== 0 && (extAttr & 0xf0000000) === 0x40000000) isDir = true; // Unix S_IFDIR
            }
            out.push(new MiniZipEntry(this, name, meth, csize, usize, lho, isDir));
            p += 46 + nameLen + extraLen + cmtLen;
        }
        this._entries = out;
        return out;
    }

    getEntries() { return this._read(); }
    getEntry(name) { return this._read().find(e => e.entryName === name) || null; }
    readFile(name) {
        const e = this.getEntry(name);
        return e ? e.getData() : null;
    }
    readAsText(name) {
        const d = this.readFile(name);
        return d ? d.toString('utf8') : null;
    }
    extractAllTo(target, overwrite) { void target; void overwrite; throw new Error('not implemented'); }
}

module.exports = MiniZip;
module.exports.MiniZip = MiniZip;
