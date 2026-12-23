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
import { Renderer } from '../gfx/renderer';
import type { Engine } from '../engine/engine';
import { setMouseRelativeHandler } from '../api/input';

/// 浏览器平台接线器。
export class BrowserPlatform {
    /// canvas 管理器。
    public readonly surface: CanvasSurface;
    /// 渲染器。
    public readonly renderer: Renderer;
    /// DOM 输入。
    public readonly domInput: DomInput;
    /// 引擎引用。
    private readonly engine: Engine;

    /// 构造：创建 canvas 管理器、渲染器与 DOM 输入。
    constructor(canvas: HTMLCanvasElement, engine: Engine) {
        // 保存引擎引用。
        this.engine = engine;
        // 创建 canvas 管理器。
        this.surface = new CanvasSurface(canvas);
        // 创建渲染器（WebGL2）。
        this.renderer = Renderer.create(canvas);
        // 注入引擎（让 draw API 能收集绘制）。
        engine.renderer = this.renderer;
        // 创建 DOM 输入（喂给引擎的输入状态机）。
        this.domInput = new DomInput(engine.input, this.surface);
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

    /// 每帧调用：轮询手柄（D59）。
    poll(): void {
        // 轮询手柄状态。
        this.domInput.pollGamepads();
    }

    /// 卸载：移除 DOM 监听器。
    dispose(): void {
        // 卸载 DOM 输入。
        this.domInput.dispose();
    }
}
