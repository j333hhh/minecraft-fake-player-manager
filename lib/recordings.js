'use strict';
/* ============================================================================
 * 行为录制文件管理（DATA_DIR/recordings/）
 *
 *  - 索引：index.json（name → 统计信息），启动时与目录对账补建
 *  - 导入：parseRecording 校验 → 同名先备份旧文件 → 写 <name>.mcrec.txt
 *  - 读取：readFrames 带 LRU 缓存（上限 8 份），回放时才真正解析
 * ==========================================================================*/
const fs = require('fs');
const path = require('path');
const { parseRecording } = require('./recformat');

const INDEX_VERSION = 1;
const PARSE_CACHE_MAX = 8;

class Recordings {
    /**
     * @param {string} dir  录制目录（DATA_DIR/recordings）
     * @param {string} indexFile 索引文件路径
     */
    constructor(dir, indexFile) {
        this.dir = dir;
        this.indexFile = indexFile;
        this._index = null;
        this._cache = new Map();   // name → parsed（LRU：Map 迭代序即插入序）
    }

    /** 读索引（懒加载，内存缓存）。 */
    loadIndex() {
        if (this._index) return this._index;
        let items = {};
        try {
            const j = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
            if (j && j.items && typeof j.items === 'object') items = j.items;
        } catch (e) { /* 不存在/损坏：空索引 */ }
        this._index = { version: INDEX_VERSION, items };
        return this._index;
    }

    saveIndex() {
        const idx = this.loadIndex();
        fs.mkdirSync(this.dir, { recursive: true });
        fs.writeFileSync(this.indexFile, JSON.stringify(idx, null, 2), 'utf8');
    }

    fileFor(name) {
        return path.join(this.dir, name + '.mcrec.txt');
    }

    /** 启动时对账：目录里有 .mcrec.txt 但索引没有 → parse 补建。 */
    reconcile() {
        const idx = this.loadIndex();
        let added = 0;
        try { fs.mkdirSync(this.dir, { recursive: true }); } catch (e) { /* noop */ }
        let files = [];
        try { files = fs.readdirSync(this.dir); } catch (e) { /* noop */ }
        for (const f of files) {
            if (!f.endsWith('.mcrec.txt')) continue;
            const name = f.slice(0, -'.mcrec.txt'.length);
            if (idx.items[name]) continue;
            try {
                const text = fs.readFileSync(this.fileFor(name), 'utf8');
                const r = parseRecording(text);
                if (r.error) continue;   // 坏文件不进索引
                idx.items[name] = this._entryOf(name, r);
                added++;
            } catch (e) { /* 跳过读不了的文件 */ }
        }
        // 索引里有但文件没了 → 清条目
        for (const name of Object.keys(idx.items)) {
            if (!fs.existsSync(this.fileFor(name))) delete idx.items[name];
        }
        if (added > 0) this.saveIndex();
        return added;
    }

    _entryOf(name, parsed) {
        const st = (() => { try { return fs.statSync(this.fileFor(name)); } catch (e) { return { size: 0, mtimeMs: 0 }; } })();
        return {
            name,
            player: parsed.header ? parsed.header.player : '',
            mc: parsed.header ? parsed.header.mc : '',
            loader: parsed.header ? parsed.header.loader : '',
            sampleMs: parsed.header ? parsed.header.sampleMs : 50,
            frames: parsed.frames.length,
            durationMs: parsed.durationMs,
            counts: parsed.counts,
            warnings: parsed.warnings.length,
            size: st.size,
            importedAt: new Date().toISOString(),
        };
    }

    /**
     * 导入录制文本。
     * @param {string} name 展示名（会净化）；空则由调用方给
     * @param {string} text MCREC 文本
     * @returns {{ ok: boolean, entry?: object, warnings?: string[], error?: string, backupOf?: string }}
     */
    importText(name, text) {
        // 净化：非 [\w.-中文] → _；连续点/开头点 → _（防 ".." 序列与隐藏文件名）
        const clean = String(name || '').trim()
            .replace(/[^\w.\-\u4e00-\u9fa5]/g, '_')
            .replace(/\.{2,}/g, '_')
            .replace(/^\.+/, '')
            .slice(0, 64) || 'recording';
        const parsed = parseRecording(text);
        if (parsed.error) return { ok: false, error: parsed.error };
        if (!parsed.frames.length) return { ok: false, error: '录制文件里没有任何有效帧' };

        fs.mkdirSync(this.dir, { recursive: true });
        const dest = this.fileFor(clean);
        let backupOf = null;
        if (fs.existsSync(dest)) {
            // 同名导入：旧文件先备份，绝不静默覆盖
            const ts = new Date().toISOString().replace(/[:.]/g, '-');
            backupOf = clean + '.bak-' + ts + '.mcrec.txt';
            fs.renameSync(dest, path.join(this.dir, backupOf));
        }
        fs.writeFileSync(dest, text, 'utf8');
        this._cache.delete(clean);
        const entry = this._entryOf(clean, parsed);
        this.loadIndex().items[clean] = entry;
        this.saveIndex();
        return { ok: true, entry, warnings: parsed.warnings, backupOf };
    }

    list() {
        const idx = this.loadIndex();
        return Object.values(idx.items).sort((a, b) =>
            String(b.importedAt || '').localeCompare(String(a.importedAt || '')));
    }

    get(name) {
        const e = this.loadIndex().items[name];
        return e || null;
    }

    delete(name) {
        const idx = this.loadIndex();
        if (!idx.items[name]) return { ok: false, error: '录制不存在' };
        try { fs.unlinkSync(this.fileFor(name)); } catch (e) { /* 文件可能已不在 */ }
        delete idx.items[name];
        this._cache.delete(name);
        this.saveIndex();
        return { ok: true };
    }

    /**
     * 读并解析一份录制（LRU 缓存，上限 PARSE_CACHE_MAX）。
     * @returns {{ error: string|null, header: any, frames: any[], durationMs: number, counts: any, warnings: string[] } | null}
     */
    readFrames(name) {
        if (this._cache.has(name)) {
            const v = this._cache.get(name);
            this._cache.delete(name);
            this._cache.set(name, v);   // 触达即最新
            return v;
        }
        if (!this.get(name)) return null;
        let text;
        try { text = fs.readFileSync(this.fileFor(name), 'utf8'); } catch (e) { return null; }
        const parsed = parseRecording(text);
        this._cache.set(name, parsed);
        while (this._cache.size > PARSE_CACHE_MAX) {
            const oldest = this._cache.keys().next().value;
            this._cache.delete(oldest);
        }
        return parsed;
    }

    /** 有效帧数 > 0 才允许回放/转换。 */
    isPlayable(name) {
        const e = this.get(name);
        return !!(e && e.frames > 0);
    }
}

module.exports = { Recordings };
