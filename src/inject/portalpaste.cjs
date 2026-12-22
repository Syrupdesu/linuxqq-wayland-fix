// Flatpak 下粘贴沙盒外的文件（主进程部分）。
//
// Flatpak 版 QQ 只能读「下载」文件夹（filesystems=xdg-download）。在 Dolphin 里复制别处的文件，
// 剪贴板里的 text/uri-list 是宿主路径（如 ~/Pictures/a.png），沙盒里没有这个文件，
// Chromium 粘贴时拿不到文件，QQ 什么都不做。
//
// KDE（以及 GTK 4 的文件管理器）复制文件时还会附带 application/vnd.portal.filetransfer：
// 一个 FileTransfer portal 的凭证。沙盒里的程序拿它调用 RetrieveFiles，会得到 document portal
// 导出的路径（/run/user/<uid>/doc/<id>/a.png），只授权这几个文件，沙盒权限不变。
// 系统文件选择框也是这套机制。Chromium 自己不认这个凭证，所以这里替它做：
//
// 在 QQ 的窗口里按 Ctrl+V / Shift+Insert，或 QQ 调用 webContents.paste()（右键菜单「粘贴」）时，
// 先看剪贴板里的文件 QQ 读不读得到；读不到且带着凭证，就先换成 portal 路径写回剪贴板，再执行粘贴。
// 文件都读得到（比如来自「下载」）或剪贴板里没有文件时，什么都不改。
//
// 拖放不行：拖放数据由 QQ 里的 Chromium 直接处理（静态链接的 libwayland），
// JS 拿不到拖放里的凭证。只能从「下载」文件夹拖，或者复制后粘贴。
//
// 写回后剪贴板里是 portal 路径，宿主上同一个路径也能读（document portal 挂在同一处），
// 所以之后在别的程序里粘贴仍然是同一批文件。
//
// 环境变量：QQ_PORTAL_PASTE_DISABLE=1 关闭。只在 Flatpak 沙盒里生效。
'use strict';

const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { fileURLToPath, pathToFileURL } = require('node:url');

const TAG = '[qq-portalpaste]';
const KEY_MIMES = ['application/vnd.portal.filetransfer', 'application/vnd.portal.files'];
const URI_MIME = 'text/uri-list';
const RETRIEVE_TIMEOUT_MS = 5000;

const log = (...a) => console.log(TAG, ...a);

// gdbus 的输出是 GVariant 文本：(['/run/user/1000/doc/xx/a.png', ...],)
function parseGVariantStrings(text) {
    const out = [];
    const s = String(text);
    for (let i = 0; i < s.length; i++) {
        const q = s[i];
        if (q !== "'" && q !== '"') continue;
        let v = '';
        for (i++; i < s.length && s[i] !== q; i++) {
            if (s[i] !== '\\') { v += s[i]; continue; }
            const c = s[++i];
            if (c === 'n') v += '\n';
            else if (c === 't') v += '\t';
            else if (c === 'u' || c === 'x' || c === 'U') {
                const len = c === 'x' ? 2 : c === 'u' ? 4 : 8;
                v += String.fromCodePoint(parseInt(s.substr(i + 1, len), 16));
                i += len;
            } else v += c;
        }
        out.push(v);
    }
    return out;
}

function retrieveFiles(key) {
    return new Promise((resolve, reject) => {
        execFile('gdbus', [
            'call', '--session',
            '--dest', 'org.freedesktop.portal.Documents',
            '--object-path', '/org/freedesktop/portal/documents',
            '--method', 'org.freedesktop.portal.FileTransfer.RetrieveFiles',
            key, '{}',
        ], { timeout: RETRIEVE_TIMEOUT_MS }, (error, stdout, stderr) => {
            if (error) return reject(new Error(String(stderr || error.message).trim()));
            resolve(parseGVariantStrings(stdout).filter(p => p.startsWith('/')));
        });
    });
}

function readable(path) {
    try {
        fs.accessSync(path, fs.constants.R_OK);
        return true;
    } catch (_error) {
        return false;
    }
}

function uriListPaths(text) {
    const paths = [];
    for (const line of String(text).split(/\r?\n/)) {
        const u = line.trim();
        if (!u || u.startsWith('#')) continue;
        if (!u.startsWith('file://')) return null; // 不是纯文件列表，不动
        try {
            paths.push(fileURLToPath(u));
        } catch (_error) {
            return null;
        }
    }
    return paths;
}

function install() {
    if (process.env.QQ_PORTAL_PASTE_DISABLE && process.env.QQ_PORTAL_PASTE_DISABLE !== '0') {
        log('已由 QQ_PORTAL_PASTE_DISABLE 关闭');
        return;
    }
    if (!fs.existsSync('/.flatpak-info')) return;
    const { app, clipboard } = require('electron');

    let lastKey = '';
    let lastUris = null; // 同一个凭证换过一次就复用

    // 需要换就返回写回用的 uri-list，否则返回 null；任何异常都当作不需要换
    async function translated() {
        const formats = clipboard.availableFormats();
        if (!formats.includes(URI_MIME)) return null;
        const paths = uriListPaths(clipboard.readBuffer(URI_MIME).toString('utf8'));
        if (!paths || !paths.length || paths.every(readable)) return null;
        let key = '';
        for (const mime of KEY_MIMES) {
            key = clipboard.readBuffer(mime).toString('utf8').replace(/\0+$/, '').trim();
            if (key) break;
        }
        if (!key) {
            log(`剪贴板里有 ${paths.length} 个沙盒外的文件，但没有 portal 凭证（复制它们的程序不支持），只能从「下载」文件夹复制`);
            return null;
        }
        if (key === lastKey && lastUris) return lastUris;
        const files = await retrieveFiles(key);
        if (!files.length) throw new Error('portal 没有返回文件');
        lastKey = key;
        lastUris = files.map(p => pathToFileURL(p).href).join('\r\n') + '\r\n';
        log(`经 portal 取得 ${files.length} 个文件`);
        return lastUris;
    }

    async function fixThenPaste(wc, paste) {
        try {
            const uris = await translated();
            if (uris) clipboard.writeBuffer(URI_MIME, Buffer.from(uris, 'utf8'));
        } catch (error) {
            log('换成 portal 路径失败，按原样粘贴:', error && error.message || error);
        }
        if (!wc.isDestroyed()) paste();
    }

    app.on('web-contents-created', (_event, wc) => {
        const realPaste = wc.paste.bind(wc);
        let busy = false;
        // QQ 的右键菜单「粘贴」走这里
        wc.paste = () => {
            if (busy) return realPaste();
            busy = true;
            fixThenPaste(wc, realPaste).finally(() => { busy = false; });
        };
        // 键盘粘贴由 Chromium 直接处理，不经过 webContents.paste()：先拦下按键，换好再粘贴
        wc.on('before-input-event', (event, input) => {
            if (input.type !== 'keyDown' || busy) return;
            const ctrlV = input.control && !input.alt && !input.meta && !input.shift && input.key.toLowerCase() === 'v';
            const shiftIns = input.shift && !input.control && !input.alt && input.key === 'Insert';
            if (!ctrlV && !shiftIns) return;
            let formats = [];
            try { formats = clipboard.availableFormats(); } catch (_error) { return; }
            if (!formats.includes(URI_MIME)) return; // 文字、图片照常由 Chromium 粘贴
            event.preventDefault();
            busy = true;
            fixThenPaste(wc, realPaste).finally(() => { busy = false; });
        });
    });
    log('Flatpak 文件粘贴（portal）已加载');
}

module.exports = { install, parseGVariantStrings, uriListPaths };
