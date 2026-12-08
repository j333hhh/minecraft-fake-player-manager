'use strict';
/**
 * mfpm · 模组扫描器 (modscan)
 * ---------------------------------------------------------------------------
 * 把用户导入的 .jar/.zip 解压到内存，提取模组元数据（fabric.mod.json /
 * mods.toml / neoforge.mods.toml / mcmod.info），并从 class 常量池里扫出
 * 疑似网络通道名。只留元数据与通道线索，不落盘整包，避免把第三方 jar
 * 当成可执行内容保存。
 *
 * 输出示例：
 * {
 *   file:'jei-1.20.1.jar', size:123456, id:'jei', name:'Just Enough Items',
 *   version:'15.0.0', loader:'fabric', mcVersion:'1.20.1',
 *   channels:['jei:gui','jei:recipe'], classes:482, entries:912,
 *   dependencies:['minecraft'], errors:[]
 * }
 */

const AdmZip = require('adm-zip');

const META_PRIORITY = [
    'fabric.mod.json',
    'META-INF/neoforge.mods.toml',
    'META-INF/mods.toml',
    'mcmod.info',
];

// 允许通过的通道名：namespace:path，排除 URL / 文件路径等噪声
const CHANNEL_RE = /(?:^|[^\w.-])([a-z0-9_-]{1,64}):([a-z0-9_./-]{1,256})(?=$|[^\w.-])/gi;
const LEGACY_CHANNEL_RE = /\b((?:MC|FML)\|[A-Za-z0-9_|]{2,64})\b/g;
const NOISE = new Set(['http', 'https', 'ftp', 'file', 'jar', 'urn', 'data', 'about', 'mailto']);

function decode(buf) {
    if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf || '');
    return buf.toString('utf8').replace(/^\uFEFF/, '');
}

/** 从字节流里抽取可打印 ASCII 串（class 常量池里的 UTF8） */
function asciiStrings(buf, min = 4) {
    const out = [];
    let cur = [];
    for (let i = 0; i < buf.length; i++) {
        const b = buf[i];
        if (b >= 0x20 && b < 0x7f) cur.push(b);
        else {
            if (cur.length >= min) out.push(Buffer.from(cur).toString('ascii'));
            cur = [];
        }
    }
    if (cur.length >= min) out.push(Buffer.from(cur).toString('ascii'));
    return out;
}

function parseFabric(text) {
    try {
        const j = JSON.parse(text);
        return {
            id: j.id || j.name || '',
            name: typeof j.name === 'string' ? j.name : (j.id || ''),
            version: j.version || '',
            loader: 'fabric',
            mcVersion: (j.depends && (j.depends.minecraft || j.depends['minecraft@*'])) || j.minecraft || '',
            dependencies: Object.keys(j.depends || {}).filter(k => k !== 'minecraft'),
        };
    } catch (_) { return null; }
}

function parseToml(text) {
    const get = (re) => { const m = text.match(re); return m ? m[1].trim().replace(/^["']|["']$/g, '') : ''; };
    const id = get(/^\s*modId\s*=\s*["']([^"']+)["']/im);
    const version = get(/^\s*version\s*=\s*["']([^"']+)["']/im);
    const name = get(/^\s*displayName\s*=\s*["']([^"']+)["']/im) || id;
    const loaderRaw = get(/^\s*modLoader\s*=\s*["']([^"']+)["']/im);
    const deps = [];
    const depRe = /^\s*\[\[dependencies\.([^\]]+)\]\]/gim;
    let m;
    while ((m = depRe.exec(text))) deps.push(m[1]);
    return {
        id, name, version,
        loader: /neoforge/i.test(loaderRaw) || /neoforge/i.test(text.slice(0, 400)) ? 'neoforge' : 'forge',
        mcVersion: get(/\[\[dependencies\.minecraft\]\][\s\S]{0,400}?versionRange\s*=\s*["']([^"']+)["']/im),
        dependencies: deps.filter(d => d !== 'minecraft'),
    };
}

function parseMcmodInfo(text) {
    try {
        const arr = JSON.parse(text);
        const j = Array.isArray(arr) ? arr[0] : arr;
        if (!j) return null;
        return { id: j.modid || '', name: j.name || j.modid || '', version: j.version || '', loader: 'forge', mcVersion: j.mcversion || '', dependencies: [] };
    } catch (_) { return null; }
}

/**
 * 分析一个 jar/zip 缓冲区。
 * @param {Buffer} buf
 * @param {string} fileName
 * @param {object} opt { maxClassScan: 扫描多少个 class（默认 1200，防大包卡死） }
 */
function analyzeJar(buf, fileName, opt) {
    opt = opt || {};
    const maxClassScan = opt.maxClassScan || 1200;
    const errors = [];
    let meta = { id: '', name: '', version: '', loader: 'unknown', mcVersion: '', dependencies: [] };
    const channels = new Set();
    let classes = 0, entries = 0, metaFound = '';

    let zip;
    try { zip = new AdmZip(buf); }
    catch (e) { return { file: fileName, size: buf.length, error: '不是有效的 zip/jar: ' + e.message }; }

    const list = zip.getEntries();
    entries = list.length;

    // 第一遍：按优先级找元数据文件
    for (const key of META_PRIORITY) {
        const e = list.find(x => x.entryName === key);
        if (!e) continue;
        const text = decode(e.getData());
        let parsed = null;
        if (key === 'fabric.mod.json') parsed = parseFabric(text);
        else if (key === 'mcmod.info') parsed = parseMcmodInfo(text);
        else parsed = parseToml(text);
        if (parsed && parsed.id) { meta = parsed; metaFound = key; break; }
    }

    // 第二遍：扫通道名（元数据文件 + class 常量池 + 配置文件）
    let scanned = 0;
    for (const e of list) {
        if (e.isDirectory) continue;
        const n = e.entryName.toLowerCase();
        const isClass = n.endsWith('.class');
        const isCfg = /\.(json|toml|properties|cfg|txt|mf|yml|yaml)$/.test(n);
        if (isClass) {
            classes++;
            if (scanned >= maxClassScan) continue;
            scanned++;
        } else if (!isCfg && !/(^|\/)pack\.mcmeta$/.test(n)) continue;

        let data;
        try { data = e.getData(); } catch (_) { continue; }
        const strings = isClass ? asciiStrings(data) : [decode(data)];
        for (const s of strings) {
            CHANNEL_RE.lastIndex = 0;
            let m;
            while ((m = CHANNEL_RE.exec(s))) {
                const ns = m[1].toLowerCase(), path = m[2];
                if (NOISE.has(ns)) continue;
                const full = ns + ':' + path;
                if (full.length > 280) continue;
                channels.add(full);
                if (channels.size > 400) break;
            }
            LEGACY_CHANNEL_RE.lastIndex = 0;
            while ((m = LEGACY_CHANNEL_RE.exec(s))) channels.add(m[1].toUpperCase());
            if (channels.size > 400) break;
        }
        if (channels.size > 400) break;
    }

    if (!meta.id) meta.id = (fileName || '').replace(/\.(jar|zip)$/i, '').replace(/-\d[\d.]*.*$/, '') || 'unknown';
    if (!meta.name) meta.name = meta.id;

    return {
        file: fileName,
        size: buf.length,
        id: meta.id,
        name: meta.name,
        version: meta.version,
        loader: meta.loader,
        mcVersion: meta.mcVersion,
        dependencies: meta.dependencies,
        metaFrom: metaFound || null,
        channels: [...channels].sort(),
        classes, entries,
        errors,
    };
}

module.exports = { analyzeJar, asciiStrings };
