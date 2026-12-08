#!/usr/bin/env node
/**
 * 生成 public-vfs.js —— 把 public/ 下所有静态资源编码为 base64 内嵌表。
 * 用途：Node SEA 单文件打包后没有磁盘文件系统，静态资源全部从内存 VFS 提供。
 * 用法：node scripts/gen-vfs.js   （构建时自动调用，日常开发无需运行）
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const OUT = path.join(ROOT, 'public-vfs.js');

function walk(dir, base, out) {
    for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const rel = base ? base + '/' + name : name;
        const st = fs.statSync(full);
        if (st.isDirectory()) walk(full, rel, out);
        else out.push(rel);
    }
}

const files = [];
walk(PUBLIC_DIR, '', files);
files.sort();

const parts = [];
let totalRaw = 0;
for (const rel of files) {
    const buf = fs.readFileSync(path.join(PUBLIC_DIR, rel));
    totalRaw += buf.length;
    parts.push(`  ${JSON.stringify(rel)}: ${JSON.stringify(buf.toString('base64'))}`);
}

const code = `// 自动生成：public/ 静态资源内存表（${files.length} 个文件，原始 ${totalRaw} 字节）
// 由 scripts/gen-vfs.js 生成，请勿手工编辑
module.exports = {
${parts.join(',\n')}
};
`;

fs.writeFileSync(OUT, code);
console.log(`[gen-vfs] 已生成 ${OUT}：${files.length} 个文件，原始 ${totalRaw} 字节，脚本 ${(code.length / 1024).toFixed(0)}KB`);
