// =============================================================================
//  src/engine/engine.ts
//
//  引擎门面：把各子系统收进一个对象，供启动序列与 API 绑定引用。
//
//  【为什么要有门面】
//    · 各子系统（状态机、视口、随机、输入、容器池、日志）彼此独立；
//    · 但绑定与启动序列需要一个统一的持有者，否则每个调用点都要
//      拿着五六个引用。
//    · 门面只做持有与转发，不承载逻辑 —— 逻辑仍在各子系统里。
//
//  【它不持有渲染器 / 平台】
//    渲染与平台在 src/gfx/ 与 src/platform/ 里；门面只记录尺寸与请求，
//    由帧循环读取。这样 Node 下的测试可以不碰 WebGL 就构造引擎。
// =============================================================================

import { Logger } from '../log/log';
import { Diagnostics } from '../diagnostics/diagnostics';
import { EngineStateMachine } from './state';
import type { Rect } from '../space/rect';
import { Viewport } from '../space/rect';
import { RngRegistry } from '../rng/rng';
import { Input } from '../input/input';
import { ContainerPoolSet } from '../container/pool';
import { AudioSystem } from '../audio/audio';
import type { OggDecoder } from '../audio/ogg';
import type { Renderer } from '../gfx/renderer';
import type { ImageDecoder } from '../image/image-decoder';
import type { FontDecoder } from '../text/font-decoder';
import { FontLibrary } from '../text/font';
import type { ControlChannel } from '../control/control';
import type { ToyBridge } from '../toy/bridge';
import type { FileTransfer } from '../platform/file-transfer';

/// 呈现方式：letterbox 或 stretch。
export type PresentMode = 'letterbox' | 'stretch';

/// 呈现滤波：nearest 或 linear。
export type PresentFilter = 'nearest' | 'linear';

/// 全屏模式。
export type FullscreenMode = 'none' | 'borderless' | 'exclusive';

/// 引擎门面。
export class Engine {
    /// 日志器。
    public readonly log = new Logger();
    /// 诊断导出器（默认关闭；D96）。
    public readonly diagnostics = new Diagnostics();
    /// 控制通道（默认关闭；D117–D121）。
    ///
    /// 【为什么默认 null】通道需要 MEMFS 与日志器，只有 `boot()` 才拿得到；
    ///   通道未建 ⇒ `wag.argv.start_node()` 返回 nil、`wag.control.take()` 恒 nil、
    ///   `publish` 静默无操作（与原生“`--control` 没给”同一判据）。
    public control: ControlChannel | null = null;
    /// Toy 桥（D137–D145）。
    ///
    /// 【为什么默认 null】只有 `boot()` 才拿得到 SDK / 日志器；桥未建 ⇒
    ///   `wag.toy.available()` 恒 false、请求立刻得到 unsupported（D144）。
    ///   非 Toy 构建由 boot 建一个“无 SDK”的桥，所以正常启动后它不会是 null。
    public toy: ToyBridge | null = null;
    /// 文件存取桥（D146–D152）。
    ///
    /// 【为什么默认 null】宿主由浏览器入口注入；Node 测试不传 ⇒
    ///   `wag.fs.pick()` 立刻得到 unsupported、`download` 无操作（D149）。
    ///   boot() 总是建桥对象（宿主可为 null），正常启动后不会是 null。
    public file: FileTransfer | null = null;
    /// 状态机（暂停源、目标帧率、退出请求）。
    public readonly state = new EngineStateMachine();
    /// 视口（render 矩形 + 策略 + 派生变换）。
    public readonly viewport = new Viewport();
    /// 随机数登记表（三条流）。
    public readonly rng = new RngRegistry();
    /// 输入状态机。
    public readonly input = new Input();
    /// 容器池集合。
    public readonly containers = new ContainerPoolSet();
    /// 音频子系统（主线程侧：资源表、voice 表、命令队列）。
    public readonly audio = new AudioSystem();
    /// OGG 解码器（启动时若提供了 oggModuleUrl 就注入；否则 null）。
    public ogg: OggDecoder | null = null;
    /// 图片解码器（启动时若提供了 imageModuleUrl 就注入；否则 null）。
    public imageDecoder: ImageDecoder | null = null;
    /// 字体库（启动时若提供了 fontModuleUrl 就注入；否则 null）。
    public fonts: FontLibrary | null = null;
    /// 渲染器（浏览器里才注入；Node 测试为 undefined）。
    public renderer: Renderer | null = null;
    /// 容器分派器在 Lua registry 里的引用（null = 未安装）。
    ///
    /// 【为什么挂在引擎上】分派器是“服务级引用”，生命周期与引擎一致；
    ///   Lua 侧只通过 wag.container.set_dispatcher 设置，不直接持有。
    public dispatcherRef: number | null = null;
    /// 本帧的碰撞请求（帧末清空）。
    public collisionRequests: import('../api/collide').CollisionRequest[] = [];
    /// 最近一次碰撞统计（只读）。
    public collisionStats = { ms: 0, requests: 0, items: 0, candidates: 0, hits: 0 };

    // ---- 尺寸 ----
    /// 内部渲染目标宽（默认 1920）。
    private renderW = 1920;
    /// 内部渲染目标高（默认 1080）。
    private renderH = 1080;
    /// 输出（canvas backing）宽。
    private outputW = 0;
    /// 输出高。
    private outputH = 0;
    /// 窗口（CSS）宽。
    private windowW = 0;
    /// 窗口高。
    private windowH = 0;
    /// 最后一次请求的窗口尺寸（从未请求为 null）。
    private requestedWindow: { w: number; h: number } | null = null;
    /// 最后一次请求的全屏模式。
    private fullscreen: FullscreenMode = 'none';
    /// 呈现方式。
    private presentMode: PresentMode = 'letterbox';
    /// 呈现滤波。
    private presentFilter: PresentFilter = 'linear';
    /// 平台层报告的窗口焦点状态（D112）。
    ///
    /// 【为什么由平台写】浏览器里焦点是 DOM 事件（blur/focus）；引擎只读状态，
    ///   与原生 `window::has_focus()` 同型（不是事件位）。
    private platformFocus = true;

    // ---- 待生效请求（帧末应用）----
    /// 待生效的窗口尺寸请求。
    private pendingWindow: { w: number; h: number } | null = null;
    /// 待生效的 render 尺寸请求。
    private pendingRender: { w: number; h: number } | null = null;
    /// 待生效的呈现方式。
    private pendingPresentMode: PresentMode | null = null;
    /// 待生效的呈现滤波。
    private pendingPresentFilter: PresentFilter | null = null;
    /// 待生效的全屏模式。
    private pendingFullscreen: FullscreenMode | null = null;

    // -------------------------------------------------------------------------
    //  尺寸
    // -------------------------------------------------------------------------

    /// 当前内部渲染目标尺寸。
    renderSize(): { w: number; h: number } {
        // 返回当前值。
        return { w: this.renderW, h: this.renderH };
    }

    /// 当前输出尺寸。
    outputSize(): { w: number; h: number } {
        // 返回当前值。
        return { w: this.outputW, h: this.outputH };
    }

    /// 当前窗口尺寸。
    windowSize(): { w: number; h: number } {
        // 返回当前值。
        return { w: this.windowW, h: this.windowH };
    }

    /// 平台层更新尺寸（每帧从 canvas 读取）。
    setPlatformSizes(windowW: number, windowH: number, outputW: number, outputH: number): void {
        // 记录三个尺寸。
        this.windowW = windowW;
        this.windowH = windowH;
        this.outputW = outputW;
        this.outputH = outputH;
    }

    /// 请求改窗口尺寸（帧末生效）。
    requestWindowSize(w: number, h: number): void {
        // 记录待生效请求与“最后一次请求”。
        this.pendingWindow = { w, h };
        this.requestedWindow = { w, h };
    }

    /// 是否请求过窗口尺寸。
    hasRequestedWindow(): boolean {
        // 有记录即请求过。
        return this.requestedWindow !== null;
    }

    /// 最后一次请求的窗口尺寸。
    requestedWindowSize(): { w: number; h: number } | null {
        // 返回副本或 null。
        return this.requestedWindow === null ? null : { ...this.requestedWindow };
    }

    /// 请求改 render 尺寸（帧末生效）。
    requestRenderSize(w: number, h: number): void {
        // 记录待生效请求。
        this.pendingRender = { w, h };
    }

    /// 请求改呈现方式。
    requestPresentMode(mode: PresentMode): void {
        // 记录待生效请求。
        this.pendingPresentMode = mode;
    }

    /// 当前呈现方式。
    currentPresentMode(): PresentMode {
        // 返回当前值。
        return this.presentMode;
    }

    /// 请求改呈现滤波。
    requestPresentFilter(f: PresentFilter): void {
        // 记录待生效请求。
        this.pendingPresentFilter = f;
    }

    /// 当前呈现滤波。
    currentPresentFilter(): PresentFilter {
        // 返回当前值。
        return this.presentFilter;
    }

    /// 请求改全屏模式。
    requestFullscreen(mode: FullscreenMode): void {
        // 记录待生效请求。
        this.pendingFullscreen = mode;
    }

    /// 当前全屏模式。
    currentFullscreen(): FullscreenMode {
        // 返回当前值。
        return this.fullscreen;
    }

    /// 平台层报告的全屏状态（用户按 Esc 退出时回写，D113）。
    ///
    /// 【为什么要回写】浏览器能在引擎不知情时退出全屏；若不回写，
    ///   `get_fullscreen()` 会撒谎，下一次同值请求还会被去重掉。
    setFullscreenFromPlatform(mode: FullscreenMode): void {
        // 只改已生效值；不产生新请求。
        this.fullscreen = mode;
    }

    /// 平台层报告焦点状态（D112）。
    setPlatformFocus(hasFocus: boolean): void {
        // 保存状态。
        this.platformFocus = hasFocus;
    }

    /// 当前平台焦点状态（阶段 1 快照与阶段 3 暂停源共用）。
    hasPlatformFocus(): boolean {
        // 返回状态。
        return this.platformFocus;
    }

    /// 帧末应用尺寸类请求。
    ///
    /// 【它不做 GPU 操作】只改字段；渲染器在下一帧按新尺寸重建资源。
    applyPendingGeometry(): void {
        // 窗口尺寸：交给平台层处理，这里只记“已应用”。
        if (this.pendingWindow !== null) {
            // 平台层会在帧末之后读取 requestedWindow 并调整 canvas。
            this.pendingWindow = null;
        }
        // render 尺寸。
        if (this.pendingRender !== null) {
            this.renderW = this.pendingRender.w;
            this.renderH = this.pendingRender.h;
            this.pendingRender = null;
        }
        // 呈现方式。
        if (this.pendingPresentMode !== null) {
            this.presentMode = this.pendingPresentMode;
            this.pendingPresentMode = null;
        }
        // 呈现滤波。
        if (this.pendingPresentFilter !== null) {
            this.presentFilter = this.pendingPresentFilter;
            this.pendingPresentFilter = null;
        }
        // 全屏模式。
        if (this.pendingFullscreen !== null) {
            this.fullscreen = this.pendingFullscreen;
            this.pendingFullscreen = null;
        }
    }

    // -------------------------------------------------------------------------
    //  帧快照
    // -------------------------------------------------------------------------

    /// 供帧管线读取的几何快照。
    geometrySnapshot(): {
        windowSize: Rect;
        renderSize: Rect;
        outputSize: Rect;
        displayScale: number;
        hasFocus: boolean;
    } {
        // 全部按“矩形”形态给出（左上原点、宽高）。
        return {
            windowSize: { l: 0, b: 0, w: this.windowW, h: this.windowH },
            renderSize: { l: 0, b: 0, w: this.renderW, h: this.renderH },
            outputSize: { l: 0, b: 0, w: this.outputW, h: this.outputH },
            displayScale: 1,
            hasFocus: this.platformFocus,
        };
    }

    /// 重置（关闭/重载用）。
    reset(): void {
        // 只重置状态机与视口；资源由调用方处理。
        this.state.reset();
    }
}
