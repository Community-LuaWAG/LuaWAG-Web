// =============================================================================
//  tools/play.mjs
//
//  用 CDP 往页面发键盘事件并连拍：在真实浏览器里“玩”一下游戏。
//
//  【为什么需要它】`tools/shot.mjs` 只能截图 + eval，发不了按键；
//    而“按住右移、按空格开火”这类交互必须走 Input.dispatchKeyEvent。
//
//  【用法】
//    node tools/play.mjs <url> <outPrefix> [--width 960] [--height 540]
//                         [--wait 1500] [--port 9222] [--chrome path]
//                         [--script "right:600,space:100,wait:500,shot:1"]
//
//    --script 是一串动作，逗号分隔：
//      right:600    按住右方向键 600ms
//      left:600     按住左方向键 600ms
//      space:100    按一下空格（按下 100ms 后松开）
//      key:R:80     按一下某个键（Key 名见下）
//      wait:500     等 500ms
//      shot:1       拍一张（文件名 <outPrefix>-<序号>.png）
//
//  【Key 名】直接是 KeyboardEvent.code 的取值：ArrowRight / ArrowLeft / Space /
//    KeyR / KeyP / Enter / KeyA / KeyD …
// =============================================================================

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 仓库根。
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

// 解析参数。
const args = process.argv.slice(2);
const positional = [];
const opts = { width: 960, height: 540, wait: 1500, port: 9222, chrome: null, script: '' };
for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--width') opts.width = Number(args[++i]);
    else if (a === '--height') opts.height = Number(args[++i]);
    else if (a === '--wait') opts.wait = Number(args[++i]);
    else if (a === '--port') opts.port = Number(args[++i]);
    else if (a === '--chrome') opts.chrome = args[++i];
    else if (a === '--script') opts.script = args[++i];
    else positional.push(a);
}
const [url, outPrefix] = positional;
if (!url || !outPrefix) {
    console.error('usage: node tools/play.mjs <url> <outPrefix> [--script "right:600,space:100,shot:1"]');
    process.exit(2);
}

// 找 Chrome（可用 --chrome 覆盖；默认 Chrome，找不到再用 Edge）。
const chromeCandidates = [
    opts.chrome,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);
const chrome = chromeCandidates.find((p) => existsSync(p));
if (!chrome) {
    console.error('找不到 Chrome / Edge；用 --chrome <path> 指定');
    process.exit(2);
}

// 临时 profile（按端口区分）。
const profileDir = join(root, 'build', 'tmp', `play-profile-${opts.port}`);
mkdirSync(profileDir, { recursive: true });

// 启动浏览器（headless + 软件 WebGL 兜底）。
const child = spawn(
    chrome,
    [
        '--headless=new',
        `--remote-debugging-port=${opts.port}`,
        `--user-data-dir=${profileDir}`,
        '--force-device-scale-factor=1',
        '--hide-scrollbars',
        '--mute-audio',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--enable-unsafe-swiftshader',
        '--use-angle=swiftshader',
        '--window-size=960,540',
        'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true },
);

// 轮询 CDP 端口就绪。
async function waitForDevtools(port, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const r = await fetch(`http://127.0.0.1:${port}/json/version`);
            if (r.ok) return await r.json();
        } catch {
            // 还没起来。
        }
        await new Promise((res) => setTimeout(res, 200));
    }
    throw new Error(`CDP 端口 ${port} 未就绪`);
}

// 简易 CDP 客户端。
class Cdp {
    constructor(ws) {
        this.ws = ws;
        this.nextId = 1;
        this.pending = new Map();
        this.handlers = new Map();
        ws.addEventListener('message', (ev) => {
            const msg = JSON.parse(ev.data);
            if (msg.id !== undefined) {
                const p = this.pending.get(msg.id);
                if (p) {
                    this.pending.delete(msg.id);
                    if (msg.error) p.reject(new Error(`${msg.error.message}（${msg.error.code}）`));
                    else p.resolve(msg.result);
                }
                return;
            }
            const hs = this.handlers.get(msg.method);
            if (hs) for (const h of hs) h(msg.params);
        });
    }
    send(method, params = {}) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }
    on(method, handler) {
        if (!this.handlers.has(method)) this.handlers.set(method, []);
        this.handlers.get(method).push(handler);
    }
}

// 键名 → CDP 需要的 key / code / keyCode 三元组。
const KEYS = {
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    Space: { key: ' ', code: 'Space', keyCode: 32 },
    Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
    KeyR: { key: 'r', code: 'KeyR', keyCode: 82 },
    KeyP: { key: 'p', code: 'KeyP', keyCode: 80 },
    KeyZ: { key: 'z', code: 'KeyZ', keyCode: 90 },
    KeyA: { key: 'a', code: 'KeyA', keyCode: 65 },
    KeyD: { key: 'd', code: 'KeyD', keyCode: 68 },
    Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
};

// 发一个按键（down / up）。
async function sendKey(cdp, name, down) {
    const k = KEYS[name];
    if (!k) throw new Error(`未知按键名：${name}`);
    await cdp.send('Input.dispatchKeyEvent', {
        type: down ? 'keyDown' : 'keyUp',
        key: k.key,
        code: k.code,
        windowsVirtualKeyCode: k.keyCode,
        nativeVirtualKeyCode: k.keyCode,
        text: down && k.key.length === 1 ? k.key : undefined,
    });
}

// 等 ms 毫秒。
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// 主流程。
try {
    await waitForDevtools(opts.port);
    const created = await fetch(`http://127.0.0.1:${opts.port}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
    const ws = new WebSocket(created.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', reject, { once: true });
    });
    const cdp = new Cdp(ws);
    // 收控制台日志。
    const logs = [];
    cdp.on('Runtime.consoleAPICalled', (p) => {
        const text = (p.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ');
        logs.push(`[console.${p.type}] ${text}`);
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
        logs.push(`[exception] ${p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? ''}`);
    });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: opts.width,
        height: opts.height,
        deviceScaleFactor: 1,
        mobile: false,
    });
    await cdp.send('Page.navigate', { url });
    await new Promise((resolve) => {
        const timer = setTimeout(resolve, 10000);
        cdp.on('Page.loadEventFired', () => {
            clearTimeout(timer);
            resolve();
        });
    });
    // 等首帧。
    await sleep(opts.wait);
    // 解析动作脚本。
    const steps = opts.script === '' ? [] : opts.script.split(',').map((s) => s.trim()).filter(Boolean);
    let shotIndex = 0;
    for (const step of steps) {
        const [verb, arg] = step.split(':');
        if (verb === 'wait') {
            await sleep(Number(arg) || 0);
        } else if (verb === 'shot') {
            const shot = await cdp.send('Page.captureScreenshot', {
                format: 'png',
                clip: { x: 0, y: 0, width: opts.width, height: opts.height, scale: 1 },
                captureBeyondViewport: false,
            });
            shotIndex++;
            const file = `${outPrefix}-${shotIndex}.png`;
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, Buffer.from(shot.data, 'base64'));
            console.log(`shot: ${file} (${opts.width}x${opts.height})`);
        } else if (verb === 'key') {
            // 按一下：按下 → 等 → 松开。
            await sendKey(cdp, arg, true);
            await sleep(80);
            await sendKey(cdp, arg, false);
        } else if (verb === 'right' || verb === 'left') {
            // 按住方向键一段时间。
            const key = verb === 'right' ? 'ArrowRight' : 'ArrowLeft';
            await sendKey(cdp, key, true);
            await sleep(Number(arg) || 300);
            await sendKey(cdp, key, false);
        } else if (verb === 'space') {
            // 按一下空格（按下 → 等 → 松开）。
            await sendKey(cdp, 'Space', true);
            await sleep(Number(arg) || 80);
            await sendKey(cdp, 'Space', false);
        } else {
            console.log(`未知动作：${step}`);
        }
    }
    // 打印日志。
    if (logs.length > 0) {
        console.log('--- console ---');
        for (const l of logs.slice(-30)) console.log(l);
    }
    // 关闭页面。
    await fetch(`http://127.0.0.1:${opts.port}/json/close/${created.id}`).catch(() => {});
    ws.close();
} catch (e) {
    console.error('play failed:', e);
    process.exitCode = 1;
} finally {
    try {
        child.kill();
    } catch {
        // 忽略。
    }
}
