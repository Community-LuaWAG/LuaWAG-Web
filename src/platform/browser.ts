// =============================================================================
//  src/platform/browser.ts
//
//  浏览器平台接线：canvas、渲染器、DOM 输入、引擎尺寸同步。
//
//  【它把三样东西接起来】
//    · CanvasSurface（尺寸与鼠标坐标换算）
//    · Renderer（WebGL2）
//    · DomInput（DOM 事件 → 输入状态机）
//
//  【为什么单列一个文件】
//    main.ts 只负责启动顺序与 rAF 循环；浏览器特有的接线都收在这里，
//    这样 Node 测试可以不引入任何 DOM 类型。
// =============================================================================

import { CanvasSurface } from './canvas';
import { DomInput } from './dom-input';
import type { Renderer } from '../gfx/renderer';
import type { Engine, FullscreenMode } from '../engine/engine';
import { setMouseRelativeHandler } from '../api/input';
import { BrowserAudioDevice } from '../audio/browser-device';
import { FullscreenController } from './fullscreen';
/// 浏览器平台接线器。
export class BrowserPlatform {
    /// canvas 管理器。
    public readonly surface: CanvasSurface;
    /// 渲染器。
    public readonly renderer: Renderer;
    /// DOM 输入。
    public readonly domInput: DomInput;
    /// 音频设备（创建失败时为 null ⇒ 静音模式）。
    public readonly audioDevice: BrowserAudioDevice | null;
    /// 引擎引用。
    private readonly engine: Engine;
    /// 全屏控制器（D113）。
    private readonly fullscreen: FullscreenController;
    /// 上一次已应用的窗口尺寸（D114；命令式去重，与原生同型）。
    private appliedWindow: { w: number; h: number } | null = null;
    /// 页面卸载回调（D109；由 main 注入）。
    private onUnload: (() => void) | null = null;

    /// 构造：创建 canvas 管理器、DOM 输入与音频设备。
    ///
    /// 【为什么渲染器从外面传】`on_game_init` 在 `boot()` 里执行，而工程会在
    ///   那里加载图片/字体；渲染器必须早于 boot 就建好（见 BootOptions）。
    ///   所以这里不再自己建，只接收已经建好的那一个。
    constructor(
        canvas: HTMLCanvasElement,
        engine: Engine,
        renderer: Renderer,
        audioDevice: BrowserAudioDevice | null = null,
    ) {
        // 保存引擎引用。
        this.engine = engine;
        // 保存音频设备（可能为 null）。
        this.audioDevice = audioDevice;
        // 创建 canvas 管理器。
        this.surface = new CanvasSurface(canvas);
        // 接收渲染器（WebGL2）。
        this.renderer = renderer;
        // 注入引擎（让 draw API 能收集绘制）。
        engine.renderer = this.renderer;
        // 字体图集页的图像后端就是渲染器（与原生“字体库接上渲染器”同一条）。
        engine.fonts?.attach(this.renderer);
        // 创建 DOM 输入（喂给引擎的输入状态机）。
        this.domInput = new DomInput(engine.input, this.surface);
        // 焦点/卸载回调（D112 / D109）：焦点写引擎状态；卸载交给 main 的收尾。
        this.domInput.setWindowCallbacks({
            // 焦点状态 → 引擎（阶段 3 按状态同步暂停源）。
            onFocus: (hasFocus) => {
                // 写状态（同时影响 info.has_focus）。
                engine.setPlatformFocus(hasFocus);
            },
            // 页面卸载：先尽力调一次 on_game_exit（main 注入）。
            onUnload: () => {
                // 通知 main（幂等闸门在 EngineHost 里）。
                this.onUnload?.();
            },
        });
        // 全屏控制器（D113）：宿主是 canvas 与 document。
        this.fullscreen = new FullscreenController(
            {
                // 当前是否全屏。
                isFullscreen: () => document.fullscreenElement === canvas,
                // 请求全屏。
                request: () => canvas.requestFullscreen(),
                // 退出全屏。
                exit: () => (document.fullscreenElement !== null ? document.exitFullscreen() : Promise.resolve()),
            },
            (level, message) => {
                // 记日志：warn → L2，record → L1。
                if (level === 'warn') {
                    engine.log.warn('window', message, Date.now());
                } else {
                    engine.log.record('window', message, Date.now());
                }
            },
            // 已应用模式变化（成功 / 失败回退）⇒ 回写引擎真实状态。
            (mode) => {
                // 回写（不产生新请求）。
                engine.setFullscreenFromPlatform(mode);
            },
        );
        // 全屏状态变化（用户按 Esc 等）：回写引擎（D113）。
        document.addEventListener('fullscreenchange', () => {
            // 平台真实状态 → 引擎模式。
            const mode = this.fullscreen.onExternalChange(document.fullscreenElement === canvas);
            // 回写（不产生新请求）。
            engine.setFullscreenFromPlatform(mode);
        });
        // 初始焦点状态：按 D29 是“blur/focus 的转移驱动暂停源”，
        //   窗口启动时视为有焦点；不用 document.hasFocus() 初始化 —— 无头浏览器
        //   在首帧前会报 false（没有用户焦点），那会把自动冒烟直接按成暂停帧。
        engine.setPlatformFocus(true);
        // 把“相对鼠标”命令接到平台层（D58）。
        setMouseRelativeHandler((on) => this.domInput.setMouseRelative(on));
        // 初始同步尺寸。
        this.syncSizes();
        // 尺寸变化时同步。
        this.surface.setOnResize(() => this.syncSizes());
    }

    /// 把 canvas 尺寸同步到引擎。
    syncSizes(): void {
        // 读 CSS 与输出尺寸。
        const css = this.surface.cssSize();
        const out = this.surface.outputSize();
        // 写进引擎（帧管线每帧从引擎读）。
        this.engine.setPlatformSizes(css.w, css.h, out.w, out.h);
    }

    /// 注入页面卸载回调（D109）。
    setOnUnload(fn: (() => void) | null): void {
        // 保存。
        this.onUnload = fn;
    }

    /// 帧末之后的平台同步：窗口尺寸与全屏（D113 / D114）。
    ///
    /// 【为什么在帧末之后】与原生同位置：本帧呈现用的是旧尺寸/旧全屏状态，
    ///   请求在帧末收口，下一帧的阶段 1 才读到新尺寸。
    syncRequests(): void {
        // ---- 窗口尺寸（D51 / D114）----
        const req = this.engine.requestedWindowSize();
        if (req !== null) {
            // 与“上次已应用值”比较（命令式去重，与原生同型）。
            const same = this.appliedWindow !== null &&
                this.appliedWindow.w === req.w &&
                this.appliedWindow.h === req.h;
            // 变了才改 canvas 的 CSS 尺寸。
            if (!same) {
                // 记录已应用值。
                this.appliedWindow = { w: req.w, h: req.h };
                // 落到 canvas（页面布局可能覆盖它，D51 已注明）。
                this.surface.requestCssSize(req.w, req.h);
            }
        }
        // ---- 全屏（D47 / D113）----
        // 把引擎当前模式同步到平台；控制器内部按“已应用值”去重。
        this.fullscreen.sync(this.engine.currentFullscreen() as FullscreenMode);
    }

    /// 每帧调用：轮询手柄（D59）。
    poll(): void {
        // 轮询手柄状态。
        this.domInput.pollGamepads();
    }

    /// 卸载：移除 DOM 监听器并关闭音频设备。
    dispose(): void {
        // 卸载 DOM 输入。
        this.domInput.dispose();
        // 关闭音频设备。
        this.audioDevice?.shutdown();
    }
}
