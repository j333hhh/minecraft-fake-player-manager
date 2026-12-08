'use strict';
/**
 * mfpm · Electron 预加载桥
 * 只暴露一个最小能力：打开系统文件选择器。contextIsolation 保持开启，
 * 渲染进程拿不到 require / fs，安全边界不变。
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mfpmFile', {
    /**
     * @param {object} opt { title, filters:[{name,extensions:[]}], multiSelect, directory }
     * @returns {Promise<string[]>} 选中的绝对路径数组（取消则 []）
     */
    openFiles: (opt) => ipcRenderer.invoke('mfpm:openFiles', opt || {}),
    /** 按绝对路径读取文件内容，返回 [{name,size,base64}] */
    readFiles: (paths) => ipcRenderer.invoke('mfpm:readFiles', paths),
    /** 当前是否运行在桌面端（前端据此决定是否隐藏 input[type=file]） */
    isDesktop: true,
});
