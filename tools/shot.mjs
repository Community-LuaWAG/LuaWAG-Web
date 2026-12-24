// =============================================================================
//  tools/shot.mjs
//
//  用 Chrome DevTools Protocol 拍页面截图（DPI 无关）。
//
//  【为什么要 DPI 无关】本机是 150% 缩放；普通截图会按物理像素缩放，
//    同一页面在不同机器上尺寸不同。这里在 CDP 层强制：
//      · Emulation.setDeviceMetricsOverride { width, height, deviceScaleFactor: 1 }
//      · 启动参数 --force-device-scale-factor=1
//    于是截图尺寸恒等于逻辑视口（比如 960×540），与系统 DPI 无关。
//
//  【用法】
//    node tools/shot.mjs <url> <out.png> [--width 960] [--height 540]
//                        [--wait 1500] [--eval "JS 表达式"] [--port 9222]
//    --eval 的结果打到 stdout（用于取运行时状态，例如日志/句柄）。
//
//  【实现】不引第三方库：用 Node 24 内置的 WebSocket 直连 CDP。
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
const opts = { width: 960, height: 540, wait: 1500, eval: null, port: 9222, chrome: null };
for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--width') opts.width = Number(args[++i]);
    else if (a === '--height') opts.height = Number(args[++i]);
    else if (a === '--wait') opts.wait = Number(args[++i]);
    else if (a === '--eval') opts.eval = args[++i];
    else if (a === '--port') opts.port = Number(args[++i]);
    else if (a === '--chrome') opts.chrome = args[++i];
    else positional.push(a);
}
const [url, outPath] = positional;
if (!url || !outPath) {
    console.error('usage: node tools/shot.mjs <url> <out.png> [--width 960] [--height 540] [--wait 1500] [--eval "JS"] [--port 9222]');
    process.exit(2);
}

// 找 Chrome 可执行文件（可用 --chrome 覆盖）。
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

// 临时 profile（避免污染用户目录；按端口区分，避免上次的锁）。
const profileDir = join(root, 'build', 'tmp', `shot-profile-${opts.port}`);
mkdirSync(profileDir, { recursive: true });

// 启动 Chrome（headless=new；强制 DPR=1；软件 WebGL 兜底）。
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
    // 截止时间。
    const deadline = Date.now() + timeoutMs;
    // 轮询 /json/version。
    while (Date.now() < deadline) {
        try {
            // 请求。
            const r = await fetch(`http://127.0.0.1:${port}/json/version`);
            // 就绪。
            if (r.ok) {
                return await r.json();
            }
        } catch {
            // 还没起来：稍等。
        }
        // 等 200ms。
        await new Promise((res) => setTimeout(res, 200));
    }
    // 超时。
    throw new Error(`CDP 端口 ${port} 未就绪`);
}

// 简易 CDP 客户端：发命令、等回包、收事件。
class Cdp {
    constructor(ws) {
        // 套接字。
        this.ws = ws;
        // 自增 id。
        this.nextId = 1;
        // 待回包。
        this.pending = new Map();
        // 事件监听。
        this.handlers = new Map();
        // 收消息。
        ws.addEventListener('message', (ev) => {
            // 解析。
            const msg = JSON.parse(ev.data);
            // 有 id = 回包。
            if (msg.id !== undefined) {
                const p = this.pending.get(msg.id);
                if (p) {
                    this.pending.delete(msg.id);
                    // 错误 / 结果。
                    if (msg.error) p.reject(new Error(`${msg.error.message}（${msg.error.code}）`));
                    else p.resolve(msg.result);
                }
                return;
            }
            // 事件。
            const hs = this.handlers.get(msg.method);
            if (hs) {
                for (const h of hs) h(msg.params);
            }
        });
    }
    // 发命令。
    send(method, params = {}) {
        // id。
        const id = this.nextId++;
        // 等回包。
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }
    // 监听事件。
    on(method, handler) {
        if (!this.handlers.has(method)) this.handlers.set(method, []);
        this.handlers.get(method).push(handler);
    }
}

// 主流程。
try {
    // 等 CDP 就绪。
    await waitForDevtools(opts.port);
    // 新建一个页面目标（用 PUT /json/new?url）。
    const created = await fetch(`http://127.0.0.1:${opts.port}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
    // 连它的 WebSocket。
    const ws = new WebSocket(created.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', reject, { once: true });
    });
    // 包一层。
    const cdp = new Cdp(ws);
    // 收控制台日志（诊断用）。
    const logs = [];
    cdp.on('Runtime.consoleAPICalled', (p) => {
        // 拼一行。
        const text = (p.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ');
        logs.push(`[console.${p.type}] ${text}`);
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
        // 异常。
        logs.push(`[exception] ${p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? ''}`);
    });
    // 开页面域与运行时。
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    // 强制逻辑视口（DPI 无关的关键）。
    await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: opts.width,
        height: opts.height,
        deviceScaleFactor: 1,
        mobile: false,
    });
    // 导航。
    await cdp.send('Page.navigate', { url });
    // 等页面 load 完成（最多 10s）。
    await new Promise((resolve) => {
        // 超时兜底。
        const timer = setTimeout(resolve, 10000);
        cdp.on('Page.loadEventFired', () => {
            clearTimeout(timer);
            resolve();
        });
    });
    // 再等一会儿让 rAF 跑几帧。
    await new Promise((res) => setTimeout(res, opts.wait));
    // 可选：求值。
    if (opts.eval) {
        // 求值。
        const r = await cdp.send('Runtime.evaluate', {
            expression: opts.eval,
            returnByValue: true,
            awaitPromise: true,
        });
        // 打印结果（JSON）。
        console.log('EVAL', JSON.stringify(r.result?.value ?? r.result?.description ?? r.exceptionDetails ?? null));
    }
    // 取截图（DPI 无关：clip 用逻辑视口，scale=1）。
    const shot = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        clip: { x: 0, y: 0, width: opts.width, height: opts.height, scale: 1 },
        captureBeyondViewport: false,
    });
    // 写盘。
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
    // 打印。
    console.log(`shot: ${outPath} (${opts.width}x${opts.height}, dpr=1)`);
    // 打印日志（若有）。
    if (logs.length > 0) {
        console.log('--- console ---');
        for (const l of logs.slice(-40)) console.log(l);
    }
    // 关闭页面。
    await fetch(`http://127.0.0.1:${opts.port}/json/close/${created.id}`).catch(() => {});
    // 关套接字。
    ws.close();
} catch (e) {
    // 失败。
    console.error('shot failed:', e);
    process.exitCode = 1;
} finally {
    // 杀 Chrome。
    try {
        child.kill();
    } catch {
        // 忽略。
    }
}
