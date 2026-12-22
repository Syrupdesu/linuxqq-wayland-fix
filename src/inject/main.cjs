// QQ 主进程的入口（由 libqq-inject.so 改 package.json 的 main 指过来）。
// 先装上本项目的 JS 修复，再加载 QQ 原来的入口。修复出任何错都不能挡住 QQ 启动。
'use strict';

const original = process.env.QQ_WAYLAND_FIX_INJECT_MAIN;
delete process.env.QQ_WAYLAND_FIX_INJECT_MAIN;

const off = name => !!process.env[name] && process.env[name] !== '0';

if (!off('QQ_PTT_FIX_DISABLE')) {
    try {
        require('./ptt.cjs').install();
    } catch (error) {
        console.error('[qq-inject] 语音播放修复加载失败:', error && error.stack || error);
    }
    if (!off('QQ_PTT_SEND_DISABLE')) {
        try {
            require('./pttsend.cjs').install();
        } catch (error) {
            console.error('[qq-inject] 语音发送功能加载失败:', error && error.stack || error);
        }
    }
}

try {
    require('./flashcard.cjs').install();
} catch (error) {
    console.error('[qq-inject] 闪传卡片修复加载失败:', error && error.stack || error);
}

try {
    require('./filethumb.cjs').install();
} catch (error) {
    console.error('[qq-inject] 图片文件预览加载失败:', error && error.stack || error);
}

try {
    require('./linkcard.cjs').install();
} catch (error) {
    console.error('[qq-inject] 链接预览卡片加载失败:', error && error.stack || error);
}

try {
    require('./kickblock.cjs').install();
} catch (error) {
    console.error('[qq-inject] 群成员移出并拉黑菜单加载失败:', error && error.stack || error);
}

try {
    require('./winresize.cjs').install();
} catch (error) {
    console.error('[qq-inject] 内置浏览器窗口尺寸修复加载失败:', error && error.stack || error);
}

try {
    require('./sharebar.cjs').install();
} catch (error) {
    console.error('[qq-inject] 屏幕共享工具栏开窗尺寸修复加载失败:', error && error.stack || error);
}

try {
    require('./portalpaste.cjs').install();
} catch (error) {
    console.error('[qq-inject] Flatpak 文件粘贴加载失败:', error && error.stack || error);
}

// 用户自己的注入模块：启动器把 ~/.config/linuxqq-wayland-fix/inject.d/*.cjs 的目录传进来
// （Flatpak 下是复制进沙盒能读的数据目录）。按文件名顺序加载，导出了 install() 就调用；
// 本仓库不放任何模块，这只是给其它工具（如 qq-tweaks）留的接口。
const userDir = process.env.QQ_WAYLAND_FIX_USER_INJECT_DIR;
delete process.env.QQ_WAYLAND_FIX_USER_INJECT_DIR;
if (userDir) {
    let names = [];
    try {
        names = require('node:fs').readdirSync(userDir).filter(n => n.endsWith('.cjs')).sort();
    } catch (error) {
        console.error('[qq-inject] 读不到用户注入目录:', userDir, error && error.message || error);
    }
    for (const name of names) {
        try {
            const mod = require(require('node:path').join(userDir, name));
            if (mod && typeof mod.install === 'function') mod.install();
            console.log('[qq-inject] 已加载用户模块', name);
        } catch (error) {
            console.error('[qq-inject] 用户模块加载失败:', name, error && error.stack || error);
        }
    }
}

require(original);
