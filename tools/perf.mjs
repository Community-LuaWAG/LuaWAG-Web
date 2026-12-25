// =============================================================================
//  tools/perf.mjs
//
//  用 CDP 测一个工程的帧耗时（读诊断导出的 perf_log）。
//
//  【为什么读 perf_log】`frame_ms` 是引擎自己按“阶段 2 记账之后 → 帧末”测的
//    工作耗时（不含等待），比在页面外估算更准；诊断关闭时没有数据，所以本工具
//    总是带 `?diagnostics=1`。
//
//  【为什么用 headless】headless 也能跑真 GPU（Edge/Chrome 的 ANGLE + D3D11）；
//    本工具会打印实际 renderer，便于判断测的是硬件还是 SwiftShader。
//
//  【用法】
//    node tools/perf.mjs <url> [--wait 10000] [--port 9340]
//                         [--chrome path] [--browser chrome|edge]
//
//  【输出】frames / avg / p50 / p95 / max / renderer / containers / drawCalls
// =============================================================================

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 仓库根。
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

// 解析参数。
const args = process.argv.slice(2);
const positional = [];
const opts = { wait: 10000, port: 9340, chrome: null, browser: 'edge' };
for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--wait') opts.wait = Number(args[++i]);
    else if (a === '--port') opts.port = Number(args[++i]);
    else if (a === '--chrome') opts.chrome = args[++i];
    else if (a === '--browser') opts.browser = args[++i];
    else positional.push(a);
}
const [url] = positional;
if (!url) {
    console.error('usage: node tools/perf.mjs <url> [--wait 10000] [--port 9340] [--chrome path]');
    process.exit(2);
}

// 找浏览器（Edge 优先：本机有 GPU 的 Edge）。
const candidates = opts.chrome !== null
    ? [opts.chrome]
    : opts.browser === 'edge'
      ? ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe']
      : ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'];
const chrome = candidates.find((p) => existsSync(p));
if (!chrome) {
    console.error('找不到浏览器；用 --chrome <path> 指定');
    process.exit(2);
}

// 临时 profile（按端口区分）。
const profile = join(root, 'build', 'tmp', `perf-profile-${opts.port}`);
mkdirSync(profile, { recursive: true });

// 启动（headless，但走真 GPU；不强制 swiftshader）。
const child = spawn(
    chrome,
    [
        '--headless=new',
        `--remote-debugging-port=${opts.port}`,
        `--user-data-dir=${profile}`,
        '--force-device-scale-factor=1',
        '--hide-scrollbars',
        '--mute-audio',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--window-size=960,540',
        url,
    ],
    { stdio: 'ignore', windowsHide: true },
);

// 等 CDP 就绪。
async function waitForDevtools(port, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const r = await fetch(`http://127.0.0.1:${port}/json/version`);
            if (r.ok) return await r.json();
        } catch {
            // 还没起来。
        }
        await new Promise((res) => setTimeout(res, 250));
    }
    throw new Error(`CDP 端口 ${port} 未就绪`);
}

// 主流程。
try {
    await waitForDevtools(opts.port);
    // 等页面跑一段时间。
    await new Promise((res) => setTimeout(res, opts.wait));
    // 找到目标页面。
    const targets = await fetch(`http://127.0.0.1:${opts.port}/json`).then((r) => r.json());
    const page = targets.find((t) => t.type === 'page' && t.url.includes('4180')) ?? targets.find((t) => t.type === 'page');
    if (!page) throw new Error('没有页面目标');
    // 连 CDP。
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
        ws.addEventListener('open', res, { once: true });
        ws.addEventListener('error', rej, { once: true });
    });
    let id = 1;
    const pending = new Map();
    ws.addEventListener('message', (e) => {
        const m = JSON.parse(e.data);
        if (m.id !== undefined) {
            const q = pending.get(m.id);
            if (q) {
                pending.delete(m.id);
                q(m.result);
            }
        }
    });
    const send = (method, params = {}) => new Promise((res) => {
        const i = id++;
        pending.set(i, res);
        ws.send(JSON.stringify({ id: i, method, params }));
    });
    // 求值：解析 perf_log，算统计。
    const r = await send('Runtime.evaluate', {
        expression: `JSON.stringify((() => {
            const d = window.__luawagDiagnostics;
            if (!d) return { error: '没有诊断入口' };
            const f = d.files();
            const perf = f['perf_log.jsonl'].split('\\n').filter(Boolean).map((l) => JSON.parse(l));
            if (perf.length === 0) return { error: '没有 perf 行（diagnostics 关着？）' };
            const ms = perf.map((p) => p.frame_ms);
            const sorted = [...ms].sort((a, b) => a - b);
            const sum = ms.reduce((a, b) => a + b, 0);
            const gl = document.querySelector('canvas').getContext('webgl2');
            const dbg = gl.getExtension('WEBGL_debug_renderer_info');
            const last = perf[perf.length - 1];
            return {
                frames: perf.length,
                avg: +(sum / ms.length).toFixed(3),
                p50: +sorted[Math.floor(sorted.length * 0.5)].toFixed(3),
                p95: +sorted[Math.floor(sorted.length * 0.95)].toFixed(3),
                max: +Math.max(...ms).toFixed(3),
                renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
                containers: last.containers,
                drawCalls: last.draw_calls,
            };
        })())`,
        returnByValue: true,
    });
    console.log('PERF', r.result?.value ?? r.result?.description);
    ws.close();
    await fetch(`http://127.0.0.1:${opts.port}/json/close/${page.id}`).catch(() => {});
} catch (e) {
    console.error('perf failed:', e);
    process.exitCode = 1;
} finally {
    try {
        child.kill();
    } catch {
        // 忽略。
    }
}
