// 系统标题栏（主进程部分）：配合 `linuxqq-wayland-fix titlebar on` 写入的 KWin 规则使用。
//
// QQ 的主窗口是无边框窗口，最小化/最大化/关闭按钮画在网页里。KWin 规则强制给它加上
// 系统标题栏后，这组按钮就重复了：这里在主窗口（#/main）里把它们藏起来。
// 「切换为经典模式」按钮（.narrow-toggler）不是窗口按钮，保留。
//
// 同时去掉 QQ 自己画的「窗框」，让窗口和其它系统软件一样是一整块：
// - .container-content 四周留了 4px 并带圆角，露出底下的 .global-container（--bg_nav，偏灰）；
// - 深色模式下 .global-container 上铺着一层 .dark-mode-overlay（65% 黑），被内容区挡住，
//   只露在顶栏和那圈边上，顶栏因此比内容区暗一截。
// 外层背景改成内容区的颜色（简约/基础主题：深色 rgb(34,34,34)，浅色 --bg_bottom_standard），
// 去掉边距、圆角和遮罩。用图片背景的自定义主题只去掉边距和圆角。
// 顶栏（.container-topbar：QQ 标志、头像、签名、「切换为经典模式」）也整条隐藏，
// 让系统标题栏直接接在内容区上；要改在线状态、签名时用 `titlebar off` 临时换回来。
// 窗口按钮区（.window-control-area，含「切换为经典模式」）不在顶栏里，而在 #app 外面一层
// 绝对定位的 .window-title-bar--ghost（盖住窗口顶部 40px）。顶栏隐藏后它会压在聊天标题栏上，
// 挡住那里的按钮，整层隐藏（里面只有标题、窗口按钮和「切换为经典模式」）。
//
// 只处理主窗口：QQ 的窗口是从窗口池里取的，建窗时还不知道会用来显示什么，Electron 也不能
// 事后给窗口加边框，所以系统标题栏只能靠 KWin 按标题匹配主窗口来加；其它窗口仍是 QQ 自己的按钮。
//
// 环境变量：QQ_NATIVE_TITLEBAR=1 时启用（启动器检测到 KWin 规则时自动设置）。
'use strict';

const TAG = '[qq-nativetitle]';
// 选择器写得比 QQ 自己的规则更具体：简约主题下 QQ 用
// body[is-simple-theme][q-theme=dark] .global-container[data-v-…] { background: unset !important }
const CSS = `
.window-control-area__btn { display: none !important; }
body .window-title-bar--ghost[class] { display: none !important; }
body[is-simple-theme="true"][q-theme="dark"] #app .global-container[class],
body[is-base-theme="true"][q-theme="dark"] #app .global-container[class] { background: rgb(34, 34, 34) !important; }
body[is-simple-theme="true"]:not([q-theme="dark"]) #app .global-container[class],
body[is-base-theme="true"]:not([q-theme="dark"]) #app .global-container[class] { background: var(--bg_bottom_standard) !important; }
#app .global-container .container-content[class] { margin: 0 !important; border-radius: 0 !important; }
#app .global-container .container-topbar[class] { display: none !important; }
#app .global-container > .dark-mode-overlay { display: none !important; }
`;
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
            wc.insertCSS(CSS).then(() => console.log(TAG, '主窗口已换成系统窗框样式'))
                .catch(e => { applied = false; console.error(TAG, '隐藏窗口按钮失败:', e && e.message || e); });
        };
        // 整页重新加载会丢掉注入的样式，要重新加
        wc.on('did-finish-load', () => { applied = false; apply(wc.getURL()); });
        wc.on('did-navigate-in-page', (_e, url, isMainFrame) => { if (isMainFrame) apply(url); });
    });
    console.log(TAG, '系统标题栏模式已开启');
}

module.exports = { install };
