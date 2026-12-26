// =============================================================================
//  src/main.ts
//
//  浏览器入口：启动序列 + rAF 帧循环。
//
//  【启动顺序（D12）】
//    await Lua.create → 装库 → 挂 content 到 MEMFS → 装 wag.* → 跑引导脚本
//    → 建平台接线 → 进 rAF 循环
//
//  【帧循环（D26 / D30）】
//    · rAF 回调里判断是否到 next_due，到期跑一帧
//    · 隐藏标签页时 rAF 停；恢复时重置节拍基准（不补跑）
//    · 每帧轮询手柄、同步尺寸
//
//  【content 怎么进浏览器】
//    用 Vite 的 import.meta.glob(?raw) 在构建期把 content/ 下的 .lua 打成
//    字符串表。这样开发与构建都能拿到同样的内容，不依赖运行时 fetch。
// =============================================================================

import { boot } from './boot/boot';
import type { ContentProvider } from './boot/boot';
import { EngineHost } from './engine/loop';
import { BrowserPlatform } from './platform/browser';
import { Renderer } from './gfx/renderer';
import { BrowserAudioDevice } from './audio/browser-device';
// worklet 模块地址（Vite 把 worklet.ts 编成独立模块并给出 URL）。
import audioWorkletUrl from './audio/worklet.ts?worker&url';

// -----------------------------------------------------------------------------
//  内容提供者（Vite 的 raw 导入）
// -----------------------------------------------------------------------------

/// 构建期把 content/ 与 Projects/ 下的文本文件打成字符串。
///
/// 【键】glob 的键形如 `../content/Luminosa/WagLib/init.lua`；
///   清单里的 source 是 `content/Luminosa/WagLib/init.lua`，拼上前缀即可。
/// 【为什么还收 .txt / .md】`gen-manifest` 会把工程目录里的**所有**文件写进
///   清单（包括随附的 LICENSE.txt 这类说明文件）；清单列了、提供者读不到，
///   启动就会在挂载阶段直接失败。这里把文本类文件一并收进来。
/// 【为什么还收 .glsl】自定义着色器的片元也是文本（D78）：`wag.draw.load_shader`
///   从 MEMFS 读它；不收进来就会在挂载阶段失败。
const RAW_CONTENT = import.meta.glob(
    [
        '../content/**/*.lua',
        '../content/**/*.txt',
        '../content/**/*.md',
        '../content/**/*.glsl',
        '../Projects/**/*.lua',
        '../Projects/**/*.txt',
        '../Projects/**/*.md',
        '../Projects/**/*.glsl',
    ],
    {
        query: '?raw',
        import: 'default',
        eager: true,
    },
) as Record<string, string>;

/// 构建期把 content/ 与 Projects/ 下的音频素材打成二进制 URL。
///
/// 【为什么单独一张表】`?raw` 只能按文本导入；音频（.wav / .ogg）是二进制，
///   模型 A（D16）挂的是文件字节，不能按 UTF-8 读。
/// 【怎么读】用 `?url` 拿到资源 URL，运行时 fetch 成 ArrayBuffer。
const AUDIO_ASSETS = import.meta.glob(['../content/**/*.wav', '../content/**/*.ogg', '../Projects/**/*.wav', '../Projects/**/*.ogg'], {
    query: '?url',
    import: 'default',
    eager: true,
}) as Record<string, string>;

/// 构建期把 content/ 与 Projects/ 下的图片素材打成二进制 URL。
///
/// 【为什么与音频分开】图片（.png / .bmp）与字体（.ttf / .otf）也是二进制；
///   模型 A（D16）挂的是文件字节，解码在脚本调用 load 时同步进行。
const IMAGE_ASSETS = import.meta.glob(['../content/**/*.png', '../content/**/*.bmp', '../Projects/**/*.png', '../Projects/**/*.bmp'], {
    query: '?url',
    import: 'default',
    eager: true,
}) as Record<string, string>;

/// 构建期把 content/ 与 Projects/ 下的字体素材打成二进制 URL。
const FONT_ASSETS = import.meta.glob(['../content/**/*.ttf', '../content/**/*.otf', '../Projects/**/*.ttf', '../Projects/**/*.otf'], {
    query: '?url',
    import: 'default',
    eager: true,
}) as Record<string, string>;

/// 用 raw 内容表与资源表提供文件。
function bundleContentProvider(): ContentProvider {
    // 返回提供者。
    return {
        async read(source: string): Promise<string | Uint8Array> {
            // 拼出 glob 的键。
            const key = `../${source}`;
            // 二进制素材（音频 / 图片 / 字体）：fetch 成字节。
            const binaryUrl = AUDIO_ASSETS[key] ?? IMAGE_ASSETS[key] ?? FONT_ASSETS[key];
            if (binaryUrl !== undefined) {
                // 取二进制。
                const resp = await fetch(binaryUrl);
                // 失败报错。
                if (!resp.ok) {
                    throw new Error(`[boot] 读取素材失败：${source}（${resp.status}）`);
                }
                // 返回字节。
                return new Uint8Array(await resp.arrayBuffer());
            }
            // 文本内容：取字符串。
            const text = RAW_CONTENT[key];
            if (text === undefined) {
                throw new Error(`[boot] 找不到内容文件：${source}`);
            }
            // 返回文本。
            return text;
        },
    };
}

// -----------------------------------------------------------------------------
//  启动
// -----------------------------------------------------------------------------

/// 启动引擎并进入帧循环。
async function main(): Promise<void> {
    // 取 canvas 元素。
    const canvas = document.getElementById('canvas') as HTMLCanvasElement | null;
    // 没有 canvas：直接失败。
    if (canvas === null) {
        throw new Error('[boot] 找不到 #canvas 元素');
    }
    // wasm 地址：Vite 把 wasm 当静态资源处理。
    const wasmUri = new URL('../third_party/wasmoon-lua5.1/dist/liblua5.1.wasm', import.meta.url).href;
    // OGG 解码器模块地址（stb_vorbis 独立 WASM，单文件内嵌）。
    const oggModuleUrl = new URL('../third_party/stb-vorbis-wasm/dist/stb-vorbis.mjs', import.meta.url).href;
    // 图片解码器模块地址（stb_image 独立 WASM）。
    const imageModuleUrl = new URL('../third_party/stb-image-wasm/dist/stb-image.mjs', import.meta.url).href;
    // 字体栅格化模块地址（stb_truetype 独立 WASM）。
    const fontModuleUrl = new URL('../third_party/stb-truetype-wasm/dist/stb-truetype.mjs', import.meta.url).href;
    // 先建渲染器：on_game_init（在 boot 里执行）就会加载图片 / 字体，
    // 那时渲染器必须已经在（否则报“渲染器尚未创建”）。
    const renderer = Renderer.create(canvas);
    // 诊断开关（D96）：URL 查询参数 `?diagnostics=1`（或 `#diagnostics`）。
    // 默认关；关掉时不建目录、不写文件。
    const diagParam = new URLSearchParams(window.location.search).get('diagnostics');
    const diagnostics = diagParam === '1' || diagParam === 'true' || window.location.hash === '#diagnostics';
    // 启动（异步部分）；带上三个同步解码器的模块地址与渲染器。
    const { lua, engine } = await boot(wasmUri, bundleContentProvider(), {
        ogg: oggModuleUrl,
        image: imageModuleUrl,
        font: fontModuleUrl,
        renderer,
        diagnostics,
    });
    // 导出入口（D99）：供冒烟与人工在控制台读取诊断文本。
    //
    // 【为什么挂在 window 上】浏览器没有原生那种“直接看 debug/ 目录”的路径；
    //   这一步只是把内存缓冲/ MEMFS 内容交出去，不做自动下载、不做持久化。
    (window as unknown as { __luawagDiagnostics?: unknown }).__luawagDiagnostics = {
        // 三类 JSONL 与 session.json 的文本。
        files: () => engine.diagnostics.files(),
        // 是否开启。
        enabled: () => engine.diagnostics.isEnabled(),
        // 会话 id。
        session: () => engine.diagnostics.sessionId(),
        // 快照（内存缓冲）。
        snapshot: () => engine.diagnostics.snapshot(),
    };
    // 建音频设备（失败 ⇒ 静音模式，不终止）。
    let audioDevice: BrowserAudioDevice | null = null;
    try {
        // 建 AudioContext 与 worklet 节点。
        audioDevice = await BrowserAudioDevice.create(audioWorkletUrl);
        // 装进音频系统。
        engine.audio.setDevice(audioDevice);
    } catch (e) {
        // 记一条 L2（不终止）。
        console.warn('[audio] 音频设备不可用，进入静音模式：', e);
    }
    // 首次用户手势时解锁音频（浏览器自动播放策略）。
    if (audioDevice !== null) {
        // 任意一次 pointerdown / keydown 触发解锁（只需一次）。
        const unlock = (): void => {
            // 尝试恢复 AudioContext。
            void audioDevice?.unlock();
            // 移除监听（只需一次）。
            window.removeEventListener('pointerdown', unlock);
            window.removeEventListener('keydown', unlock);
        };
        // 监听两种手势。
        window.addEventListener('pointerdown', unlock);
        window.addEventListener('keydown', unlock);
    }
    // 建平台接线（渲染器 + DOM 输入 + 音频设备）。
    const platform = new BrowserPlatform(canvas, engine, renderer, audioDevice);
    // 建帧循环宿主。
    const host = new EngineHost(engine, lua, platform.renderer);
    // 把窗口事件接到 DOM 输入。
    host.setWindowEventsProvider(() => platform.domInput.consumeWindowEvents());

    // ---- rAF 循环 ----
    // 是否在运行（隐藏标签页时停）。
    let running = true;
    // 是否因上下文丢失而停（D89：与“隐藏标签页”分开记，恢复时只重启这一种）。
    let contextLost = false;
    // 是否已因致命错误停止（D106：L4 的 Web 落点）。
    let fatalStopped = false;
    // 显示致命错误页（D106）。
    //
    // 【为什么不用 alert】alert 会阻塞主线程且不可测试；这里在页面上显示一条
    //   文本，并保留在控制台（engine.log.terminate 已经打过）。
    const showFatal = (message: string): void => {
        // 只显示一次。
        if (fatalStopped) {
            return;
        }
        // 记下已停。
        fatalStopped = true;
        // 停循环（不再请求下一帧）。
        running = false;
        // 把诊断刷到 MEMFS（若有开启）。
        engine.diagnostics.flush();
        // 页面上的错误文本。
        const pre = document.createElement('pre');
        pre.id = 'luawag-fatal';
        pre.style.color = '#f66';
        pre.style.whiteSpace = 'pre-wrap';
        pre.style.position = 'fixed';
        pre.style.left = '0';
        pre.style.top = '0';
        pre.style.margin = '0';
        pre.style.padding = '8px';
        pre.style.background = 'rgba(0,0,0,0.85)';
        pre.style.zIndex = '9999';
        pre.textContent = `引擎已终止（L4）：${message}`;
        // 挂到页面上。
        document.body.appendChild(pre);
    };
    // 请求下一帧。
    const tick = (nowMs: number): void => {
        // 不在运行：停止。
        if (!running) {
            return;
        }
        // 致命错误已经标记：显示并停止（本帧可能是 L4 发生的那一帧）。
        const fatal = engine.state.fatalError();
        if (fatal !== null) {
            showFatal(fatal);
            return;
        }
        // 兜底：本帧若抛出未捕获的 JS 异常（L4 之外的意外），记日志、标致命、
        //   显示错误页，不让异常从 rAF 回调逃出去导致循环静默停摆（D107）。
        try {
            // 轮询手柄（D59）。
            platform.poll();
            // 同步尺寸（ResizeObserver 也会触发；这里兜底）。
            platform.syncSizes();
            // 判断是否到期：due 为 0 或已到期。
            const due = host.pipeline.nextDue();
            if (due === 0 || nowMs >= due) {
                // 跑一帧。
                host.runFrame(nowMs);
            }
        } catch (e) {
            // 取文本。
            const message = e instanceof Error ? e.message : String(e);
            // 记 L4 日志。
            engine.log.terminate('engine', message, Date.now());
            // 标记致命。
            engine.state.requestFatal(message);
            // 显示错误页（下一段检查也会做，这里直接做以免多跑一帧）。
            showFatal(message);
            return;
        }
        // 本帧跑完后再查一次致命（L4 可能发生在帧中途）。
        const afterFatal = engine.state.fatalError();
        if (afterFatal !== null) {
            showFatal(afterFatal);
            return;
        }
        // 请求下一帧。
        requestAnimationFrame(tick);
    };
    // 启动循环。
    requestAnimationFrame(tick);

    // 上下文丢失 / 恢复：停 / 重启循环（D89）。
    renderer.setContextCallbacks({
        onLost: () => {
            // 记下原因并停循环（不跑钩子、不推进帧）。
            contextLost = true;
            running = false;
            engine.log.warn('render', 'WebGL 上下文丢失：已停止帧循环，等待恢复', Date.now());
        },
        onRestored: () => {
            // 重建已完成（Renderer 里做的）：重启循环。
            contextLost = false;
            engine.log.record('render', 'WebGL 上下文已恢复：重建完成，重启帧循环', Date.now());
            // 只在与“隐藏标签页”不冲突时重启。
            if (!document.hidden) {
                host.pipeline.resetRateBase();
                running = true;
                requestAnimationFrame(tick);
            }
        },
    });

    // 页面可见性变化：隐藏时停循环，恢复时重置节拍基准（D30）。
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            // 隐藏：暂停循环。
            running = false;
        } else {
            // 恢复：重置节拍基准并重启循环（上下文仍丢失时不重启）。
            host.pipeline.resetRateBase();
            running = !contextLost;
            requestAnimationFrame(tick);
        }
    });
}

// 启动并捕获启动失败（显示错误界面）。
main().catch((e) => {
    // 把错误打到控制台。
    console.error('[boot] 启动失败：', e);
    // 尝试在页面上显示（简单错误页）。
    const pre = document.createElement('pre');
    pre.style.color = '#f66';
    pre.style.whiteSpace = 'pre-wrap';
    pre.textContent = `启动失败：${e instanceof Error ? e.message : String(e)}`;
    document.body.appendChild(pre);
});
