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
import { makeDisplayProvider } from './platform/display';
import { parseUrlOptions } from './platform/url-options';
import { waitForToySdk, type ToySdkLike } from './toy/sdk';
import { TOY_SDK_WAIT_MS } from './toy/sdk';
import { BrowserFileHost } from './platform/file-transfer-browser';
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
    // 【为什么抽成 parseUrlOptions】Node 测试跑不了 main.ts（window/DOM），
    //   把查询参数解析做成纯函数才能直接覆盖（D96 / D117 / D120）。
    const urlOptions = parseUrlOptions(window.location.search, window.location.hash);
    // 是否开启诊断。
    const diagnostics = urlOptions.diagnostics;
    // 显示器信息（D115）：screen × DPR 近似（D48）。
    const display = makeDisplayProvider(window.screen, window.devicePixelRatio || 1);
    // 控制通道开关（D120）：URL 查询参数 `?control=1`。
    // 【为什么默认关】与原生 `--control` 没给时同一判据：一个字节也不读写。
    const control = urlOptions.control;
    // 启动参数（D117）：`?start_node=` 或 `?start-node=` 的原样值。
    // 【为什么不解释】原生 `--start-node` 由游戏脚本解释，引擎只搬运字符串。
    const startNode = urlOptions.startNode;
    // Toy SDK（D139 / D140）：只有 Toy 构建才等；普通构建不读 window.toy。
    //
    // 【为什么等 10 秒后直接报错】用户确认：等不到就直接报错退出，不让脚本
    //   自己等、也不让引擎带病进帧循环（错误由下面的 main().catch 显示）。
    let toySdk: ToySdkLike | null = null;
    if (__WAG_TOY__) {
        // 等 SDK 就绪（超时抛错）。
        toySdk = await waitForToySdk(TOY_SDK_WAIT_MS);
    }
    // 启动（异步部分）；带上三个同步解码器的模块地址与渲染器。
    const { lua, engine } = await boot(wasmUri, bundleContentProvider(), {
        ogg: oggModuleUrl,
        image: imageModuleUrl,
        font: fontModuleUrl,
        renderer,
        diagnostics,
        display,
        startNode,
        control,
        toy: toySdk,
        // 文件存取宿主（D146–D152）：下载 / 选择框是浏览器能力。
        fileHost: new BrowserFileHost(),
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
    // 控制通道的只读句柄（D119）：`state.json` 是通道产物，不进诊断 files()。
    //
    // 【为什么单独一个句柄】`state.json` 与 `session/perf/...` 共用 `debug/`
    //   目录，但产生条件不同（§12.5 的 2026-11-18 补）；混进诊断入口会让
    //   “关掉 --diagnostics 就什么都不写”的判据看起来失效。
    (window as unknown as { __luawagControl?: unknown }).__luawagControl = {
        // 是否开启（`?control=1`）。
        enabled: () => engine.control?.isEnabled() ?? false,
        // 最近一次写出的 state.json 文本（未写过 ⇒ null）。
        state: () => engine.control?.lastStateTextValue() ?? null,
        // 通道本体（探针可以写 command.txt；仅调试用）。
        channel: () => engine.control,
        // MEMFS 句柄（浏览器里没有控制台进程，探针 / 工具要往
        //   `/game/control/command.txt` 追加命令只能走它；仅调试用）。
        fs: () => (lua.api.module as unknown as { FS: unknown }).FS,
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
    // 是否已完成退出收尾（D109：on_game_exit 只调一次）。
    let exitFinished = false;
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
        // L4 终止前也调一次 on_game_exit（原生 call_exit_hook_before_terminate）。
        host.callExitHookOnce();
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
    // 退出收尾（D109）：停循环 → on_game_exit → flush → 停设备 → 关 Lua → 页面提示。
    //
    // 【为什么用 exitFinished 闸门】`engine.exit()` 的请求会一直为真；若每帧都做，
    //   会反复调 on_game_exit（它本身也有幂等闸门）并重复关 Lua。
    const finishExit = (): void => {
        // 只做一次。
        if (exitFinished) {
            return;
        }
        // 置闸门。
        exitFinished = true;
        // 停循环。
        running = false;
        // 关掉页面卸载回调（关闭过程中不再触发）。
        platform.setOnUnload(null);
        // 1) on_game_exit（幂等；引擎仍完整）。
        host.callExitHookOnce();
        // 2) 把诊断刷到 MEMFS（若有开启）。
        engine.diagnostics.flush();
        // 3) 停音频与输入（原生关闭序列的第 5 步对应物）。
        platform.dispose();
        // 4) 关 Lua 状态（原生第 2 步；`lua_close` 触发 __gc）。
        lua.close();
        // 5) 页面提示（浏览器不允许脚本 `window.close()`）。
        const pre = document.createElement('pre');
        pre.id = 'luawag-exited';
        pre.style.color = '#ccc';
        pre.style.whiteSpace = 'pre-wrap';
        pre.style.position = 'fixed';
        pre.style.left = '0';
        pre.style.top = '0';
        pre.style.margin = '0';
        pre.style.padding = '8px';
        pre.style.background = 'rgba(0,0,0,0.85)';
        pre.style.zIndex = '9999';
        pre.textContent = '游戏已退出（Lua 状态已关闭）';
        document.body.appendChild(pre);
    };
    // 页面卸载回调（D109）：尽力同步调一次 on_game_exit。
    platform.setOnUnload(() => {
        // 只调一次（幂等闸门在 EngineHost 里；这里先停循环）。
        running = false;
        // 尽力收尾：只调钩子（浏览器不允许在卸载期间做异步等待）。
        host.callExitHookOnce();
        // 把诊断刷出去（尽力）。
        engine.diagnostics.flush();
    });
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
        // 退出已被请求（帧末生效，D39）：做收尾并停止。
        if (engine.state.exitWasRequested()) {
            finishExit();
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
                // 帧末之后的平台同步：窗口尺寸与全屏（D113 / D114）。
                platform.syncRequests();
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
        // 本帧跑完后查退出请求（帧末生效，D39）。
        if (engine.state.exitWasRequested()) {
            finishExit();
            return;
        }
        // 请求下一帧。
        requestAnimationFrame(tick);
    };
    // 启动循环（D111）：只有引导脚本显式请求了才进循环。
    //
    // 【为什么】原生 `main.cpp`：没请求 ⇒ 记 L2、不启动、退出码 1；
    //   否则“返回”与“装载完成”就是同一个信号，中途失败也会照进循环。
    if (engine.state.frameLoopWasRequested()) {
        // 启动。
        requestAnimationFrame(tick);
    } else {
        // 记一条 L2（不终止）。
        engine.log.warn('boot', '引导脚本没有请求进入帧循环（引擎不会自行开始跑）', Date.now());
        // 页面提示。
        const pre = document.createElement('pre');
        pre.id = 'luawag-no-loop';
        pre.style.color = '#f66';
        pre.style.whiteSpace = 'pre-wrap';
        pre.textContent = '引导脚本没有请求进入帧循环（wag.boot.run 未被调用）';
        document.body.appendChild(pre);
    }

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
            // 只在与“隐藏标签页”不冲突、且没有退出/致命停止时重启。
            if (!document.hidden && !exitFinished && !fatalStopped) {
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
            // 恢复：重置节拍基准并重启循环（上下文仍丢失、已退出或已致命时不重启）。
            host.pipeline.resetRateBase();
            running = !contextLost && !exitFinished && !fatalStopped;
            // 只有真的在运行才请求下一帧（避免已退出/致命时又拉起循环）。
            if (running) {
                requestAnimationFrame(tick);
            }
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
