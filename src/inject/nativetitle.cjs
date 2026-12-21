// 系统标题栏（主进程部分）：配合 `linuxqq-wayland-fix titlebar on` 写入的 KWin 规则使用。
//
// QQ 的主窗口是无边框窗口，最小化/最大化/关闭按钮画在网页里。KWin 规则强制给它加上
// 系统标题栏后，这组按钮就重复了：这里在主窗口（#/main）里把它们藏起来。
// 「切换为经典模式」按钮（.narrow-toggler）不是窗口按钮，保留。
//
// 只处理主窗口：QQ 的窗口是从窗口池里取的，建窗时还不知道会用来显示什么，Electron 也不能
// 事后给窗口加边框，所以系统标题栏只能靠 KWin 按标题匹配主窗口来加；其它窗口仍是 QQ 自己的按钮。
//
// 环境变量：QQ_NATIVE_TITLEBAR=1 时启用（启动器检测到 KWin 规则时自动设置）。
'use strict';

const TAG = '[qq-nativetitle]';
const CSS = '.window-control-area__btn{display:none!important}';
const MAIN_RE = /^app:\/\/\.\/renderer\/index\.html[^#]*#\/main(\/|$)/;

function install() {
    const v = process.env.QQ_NATIVE_TITLEBAR;
    if (!v || v === '0') return;
    const { app } = require('electron');
    app.on('web-contents-created', (_event, wc) => {
        let applied = false;
        const apply = url => {
            if (applied || wc.isDestroyed() || !MAIN_RE.test(url || '')) return;
            applied = true;
            wc.insertCSS(CSS).then(() => console.log(TAG, '主窗口已隐藏 QQ 自带的窗口按钮'))
                .catch(e => { applied = false; console.error(TAG, '隐藏窗口按钮失败:', e && e.message || e); });
        };
        // 整页重新加载会丢掉注入的样式，要重新加
        wc.on('did-finish-load', () => { applied = false; apply(wc.getURL()); });
        wc.on('did-navigate-in-page', (_e, url, isMainFrame) => { if (isMainFrame) apply(url); });
    });
    console.log(TAG, '系统标题栏模式已开启');
}

module.exports = { install };
