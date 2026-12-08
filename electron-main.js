/**
 * Electron 主进程入口（mfpm 桌面 GUI）
 *
 * 职责：
 *   1. 标记 ELECTRON_APP，设置监听地址/端口/用户数据目录（在 require server 之前）
 *   2. 在进程内启动后端（require('./server.js') 顶层即 server.listen）
 *   3. 开一个真正的应用窗口，加载同源的 http://127.0.0.1:PORT
 *   4. 系统托盘：关闭窗口默认缩到托盘，托盘右键菜单可退出
 *
 * 这样现有网页 UI（聊天/地图/背包/行为/资源包）直接变成原生窗口，
 * HTTP 接口照常对外（手机 / 局域网访问 http://<本机>:PORT）。
 *
 * 针对希沃白板 / 一体机 / 锁定版 Windows 的兼容性处理：
 *   - 关闭硬件加速、加 Chromium 兼容开关，规避显卡/沙箱崩溃白屏
 *   - 全局崩溃弹窗，避免“双击没反应”却无任何提示
 *   - 端口被占用时自动顺延，避免直接起不来
 */
const { app, BrowserWindow, shell, Tray, Menu, nativeImage, dialog, ipcMain } = require('electron');
const http = require('http');
const net = require('net');
const fs = require('fs');
const { once } = require('events');
const path = require('path');

const APP_NAME = 'mfpm';
const DEFAULT_PORT = 3000;

// 托盘图标（内嵌 base64 PNG，避免 asar 内路径读取问题；草方块造型）
const TRAY_ICON_B64 = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAArElEQVR42u3QywnAIBBFUetJCZaQVSqyjCxTj10ZXAyI5DOfN5GADwaX92AIc3N/XspbyWUvQ+NDEG2c7jPEVfwzxFPcHcGJuyEkcThCE4chLHEzAhFXI5BxFQIdrxfTwkesR4T+gChOABSC4vUVA6yINq4GaBF93ASQIq7iZgAXcReHAN4QT3EY4A7xFocCegQnDgcQght3AbQIWFyKcIlLEG5xLsI1zkFY4ydk2VYRC6O74wAAAABJRU5ErkJggg==';

/** 全局崩溃兜底：任何未捕获异常都弹窗，绝不让用户面对“程序没反应” */
function showError(title, e) {
    const msg = (e && (e.stack || e.message)) ? (e.stack || e.message) : String(e);
    try { dialog.showErrorBox(title, `${msg}\n\n如果提示缺少 VCRUNTIME140 / MSVCP140 等 dll，\n请先安装“Microsoft Visual C++ 2015–2022 运行库 (x64)”。`); } catch (_) {}
}
process.on('uncaughtException', (e) => { console.error('[致命]', e); showError('mfpm 遇到错误', e); });
process.on('unhandledRejection', (e) => { console.error('[未处理Promise]', e); showError('mfpm 遇到错误', e); });

// 关闭硬件加速：希沃一体机显卡驱动经常让 Chromium GPU 进程崩溃
app.disableHardwareAcceleration();
// 关键兼容开关：受限账号 / 锁定版 Windows 下 Chromium 沙箱常初始化失败
app.commandLine.appendSwitch('--no-sandbox');
app.commandLine.appendSwitch('--disable-gpu');
app.commandLine.appendSwitch('--disable-gpu-sandbox');
app.commandLine.appendSwitch('--disable-software-rasterizer');
app.commandLine.appendSwitch('--disable-dev-shm-usage');
app.commandLine.appendSwitch('--ignore-gpu-blocklist');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,WindowsDpiLocking');

let mainWin = null;
let tray = null;
let quitting = false;

/** 从 start 端口开始找一个空闲端口（含 3000），避免端口被占用直接起不来 */
function findFreePort(start) {
    return new Promise((resolve) => {
        const tryP = (p) => {
            const srv = net.createServer();
            srv.once('error', () => { try { srv.close(); } catch (_) {} tryP(p + 1); });
            srv.once('listening', () => { try { srv.close(); } catch (_) {} resolve(p); });
            srv.listen(p, '127.0.0.1');
        };
        tryP(start);
    });
}

// 轮询端口，直到后端就绪（兜底：server.js 未导出 server 时也能用）
function waitForServer(port, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        const tryOnce = () => {
            const req = http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
                res.destroy();
                resolve(true);
            });
            req.on('error', () => {
                if (Date.now() > deadline) reject(new Error('后端启动超时'));
                else setTimeout(tryOnce, 200);
            });
            req.setTimeout(1500, () => { req.destroy(); setTimeout(tryOnce, 200); });
        };
        tryOnce();
    });
}

/** 省电：窗口最小化 / 隐藏时让页面挂起所有数据流与渲染循环 */
function powerSuspend() {
    if (!mainWin || mainWin.isDestroyed()) return;
    mainWin.webContents.executeJavaScript('if (typeof suspendForPower === "function") suspendForPower();').catch(() => {});
}
function powerResume() {
    if (!mainWin || mainWin.isDestroyed()) return;
    mainWin.webContents.executeJavaScript('if (typeof resumeForPower === "function") resumeForPower();').catch(() => {});
}

function createTray() {
    try {
        const img = nativeImage.createFromBuffer(Buffer.from(TRAY_ICON_B64, 'base64'));
        tray = new Tray(img);
        tray.setToolTip(`${APP_NAME} · 运行中（点击显示，右键退出）`);
        tray.setContextMenu(Menu.buildFromTemplate([
            { label: '显示主界面', click: () => showWindow() },
            { type: 'separator' },
            { label: '退出', click: () => { quitting = true; app.quit(); } },
        ]));
        tray.on('click', () => showWindow());
        tray.on('double-click', () => showWindow());
    } catch (e) {
        // 个别 Linux 桌面没有系统托盘（无 status notifier），创建失败就当不需要托盘
        console.warn('[托盘] 创建失败，将使用普通窗口关闭行为：', e.message);
        tray = null;
    }
}

function showWindow() {
    if (!mainWin || mainWin.isDestroyed()) { createWindow(); return; }
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
    powerResume();
}

// 供后端（server.js）通过 global 调用，实现「游戏内 Mod 聚焦于管理器窗口」
global.__mcbotShowWindow = showWindow;

/**
 * 渲染进程请求系统文件选择器（资源包/插件/模组/录制文件统一走这里）。
 * 只返回路径，文件读取仍由前端 fetch → 后端完成，避免把 fs 暴露给页面。
 */
ipcMain.handle('mfpm:openFiles', async (event, opt) => {
    opt = opt || {};
    const filters = Array.isArray(opt.filters) && opt.filters.length
        ? opt.filters
        : [{ name: '所有文件', extensions: ['*'] }];
    const props = ['openFile'];
    if (opt.multiSelect) props.push('multiSelections');
    if (opt.directory) { props.length = 0; props.push('openDirectory', 'multiSelections'); }
    try {
        const win = BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getFocusedWindow();
        const r = await dialog.showOpenDialog(win, {
            title: opt.title || '选择文件',
            filters,
            properties: props,
        });
        return r.canceled ? [] : (r.filePaths || []);
    } catch (e) {
        console.error('[文件选择]', e);
        return [];
    }
});

/** 按路径读文件（配合上面的选择器；渲染进程不接触 fs） */
ipcMain.handle('mfpm:readFiles', async (event, paths) => {
    const out = [];
    for (const p of (Array.isArray(paths) ? paths : [])) {
        try {
            const buf = fs.readFileSync(p);
            out.push({ name: path.basename(p), size: buf.length, base64: buf.toString('base64') });
        } catch (e) {
            out.push({ name: path.basename(p), error: e.message });
        }
    }
    return out;
});

function createWindow(actualPort) {
    const win = new BrowserWindow({
        width: 1280,
        height: 800,
        minWidth: 960,
        minHeight: 600,
        show: false,
        backgroundColor: '#1e2230',
        icon: nativeImage.createFromBuffer(Buffer.from(TRAY_ICON_B64, 'base64')),
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false,
            preload: path.join(__dirname, 'preload.js'),  // 只暴露系统文件选择器
            backgroundThrottling: true,   // 允许 Chromium 节流后台页面，省电
        },
    });

    const port = actualPort || process.env.PORT || DEFAULT_PORT;
    const host = process.env.HOST || '127.0.0.1';
    win.loadURL(`http://${host}:${port}/`);
    win.once('ready-to-show', () => { if (!quitting) win.show(); });

    // 窗口最小化/隐藏 → 停数据流；恢复 → 续上
    win.on('minimize', powerSuspend);
    win.on('restore', powerResume);
    win.on('hide', powerSuspend);
    win.on('show', powerResume);

    // 关闭窗口默认缩到托盘（仅托盘“退出”才真正关进程）；无托盘环境（少数 Linux）则直接关
    win.on('close', (e) => {
        if (!quitting && tray) {
            e.preventDefault();
            win.hide();
            try {
                tray.displayBalloon &&
                tray.displayBalloon({ title: APP_NAME, content: '已缩到系统托盘，右键托盘图标可退出。' });
            } catch (_) {}
        }
    });

    // 渲染进程崩溃 / 卡死也要提示，而不是静默消失
    win.webContents.on('render-process-gone', (e, d) => {
        if (d && d.reason !== 'clean-exit') showError('界面渲染异常', `reason=${d.reason}`);
    });

    // 外链用系统默认浏览器打开，避免窗口内跳走
    win.webContents.setWindowOpenHandler(({ url }) => {
        shell.openExternal(url).catch(() => {});
        return { action: 'deny' };
    });

    mainWin = win;
    return win;
}

app.whenReady().then(async () => {
    // 必须在 require('./server.js') 之前设置，否则数据目录会落到不可写位置
    process.env.ELECTRON_APP = '1';
    // 显式指定 PORT 时尊重它，否则默认 3000（被占用会自动顺延）
    const desiredPort = parseInt(process.env.PORT, 10) || DEFAULT_PORT;
    const port = await findFreePort(desiredPort);
    process.env.PORT = String(port);
    process.env.HOST = process.env.HOST || '127.0.0.1';
    process.env.USER_DATA = app.getPath('userData');

    let actualPort = port;
    try {
        const server = require('./server.js'); // 顶层 listen，启动后端
        if (server && typeof server.on === 'function') {
            server.on('error', (e) => console.error('[后端] 监听失败:', e.message));
            await Promise.race([
                once(server, 'listening').catch(() => {}),
                waitForServer(process.env.PORT),
            ]);
            // 若 server.js 因端口占用内部顺延了端口，以实际绑定端口为准
            try { const addr = server.address(); if (addr && addr.port) actualPort = addr.port; } catch (_) {}
        } else {
            await waitForServer(process.env.PORT);
        }
    } catch (e) {
        console.error('[后端] 启动异常:', e);
        try { await waitForServer(process.env.PORT); } catch (_) {}
    }

    if (process.env.PORT !== String(actualPort)) process.env.PORT = String(actualPort);

    createWindow(actualPort);
    if (!tray) createTray();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) { createWindow(actualPort); if (!tray) createTray(); }
        else showWindow();
    });
});

// 有托盘时：关掉最后一个窗口不退出，保持后台运行，仅通过托盘菜单退出
app.on('window-all-closed', () => {
    if (!tray) app.quit();
});

app.on('before-quit', () => { quitting = true; });
