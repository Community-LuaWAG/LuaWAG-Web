// =============================================================================
//  src/platform/canvas.ts
//
//  Canvas 与尺寸：CSS 尺寸 × DPR、ResizeObserver、鼠标坐标换算。
//
//  【三条尺寸口径（D41）】
//    · output  = canvas backing store 像素（drawingBufferWidth/Height）
//    · window  = 最后一次 set_window_size 请求的 CSS 尺寸
//    · render  = 内部渲染目标像素（引擎侧维护）
//
//  【为什么 canvas.width 用 CSS × DPR】
//    backing store 像素是真实的绘制分辨率；CSS 尺寸只是页面布局。
//    与原生“窗口尺寸 = 绘制表面像素”的差异在《决策记录 06》里有记。
// =============================================================================

/// Canvas 管理器。
export class CanvasSurface {
    /// canvas 元素。
    public readonly canvas: HTMLCanvasElement;
    /// 当前 CSS 宽。
    private cssW = 0;
    /// 当前 CSS 高。
    private cssH = 0;
    /// 当前 DPR。
    private dpr = 1;
    /// 尺寸变化的回调（引擎用它更新尺寸并重建渲染目标）。
    private onResize: ((cssW: number, cssH: number, outW: number, outH: number) => void) | null = null;

    /// 构造：持有 canvas。
    constructor(canvas: HTMLCanvasElement) {
        // 保存元素。
        this.canvas = canvas;
        // 初始读取尺寸。
        this.refresh();
        // 监听尺寸变化（窗口 resize 与 DPR 变化）。
        if (typeof ResizeObserver !== 'undefined') {
            // ResizeObserver 能捕获 CSS 尺寸变化。
            new ResizeObserver(() => this.refresh()).observe(canvas);
        }
        // 窗口 resize 也刷新一次（全屏切换等）。
        window.addEventListener('resize', () => this.refresh());
    }

    /// 设置尺寸变化回调。
    setOnResize(fn: (cssW: number, cssH: number, outW: number, outH: number) => void): void {
        // 保存回调。
        this.onResize = fn;
    }

    /// 刷新尺寸：读 CSS 尺寸与 DPR，设置 backing store，通知回调。
    refresh(): void {
        // 读当前 DPR。
        this.dpr = window.devicePixelRatio || 1;
        // 读 CSS 尺寸（取整数，避免半像素）。
        const rect = this.canvas.getBoundingClientRect();
        const cssW = Math.max(1, Math.round(rect.width));
        const cssH = Math.max(1, Math.round(rect.height));
        // backing store 尺寸 = CSS × DPR。
        const outW = Math.max(1, Math.round(cssW * this.dpr));
        const outH = Math.max(1, Math.round(cssH * this.dpr));
        // 尺寸变了才写（写 width/height 会清空画布并重建缓冲）。
        if (this.cssW !== cssW || this.cssH !== cssH || this.canvas.width !== outW || this.canvas.height !== outH) {
            // 记录。
            this.cssW = cssW;
            this.cssH = cssH;
            // 设置 backing store。
            this.canvas.width = outW;
            this.canvas.height = outH;
            // 通知回调。
            this.onResize?.(cssW, cssH, outW, outH);
        }
    }

    /// 当前 CSS 尺寸。
    cssSize(): { w: number; h: number } {
        // 返回记录值。
        return { w: this.cssW, h: this.cssH };
    }

    /// 当前 backing store 尺寸。
    outputSize(): { w: number; h: number } {
        // 从 canvas 读（真实值）。
        return { w: this.canvas.width, h: this.canvas.height };
    }

    /// 请求改 CSS 尺寸（set_window_size 的落地，D51）。
    requestCssSize(w: number, h: number): void {
        // 直接改 canvas 的 style；页面布局可能覆盖它。
        this.canvas.style.width = `${w}px`;
        this.canvas.style.height = `${h}px`;
        // 刷新（会触发尺寸变化）。
        this.refresh();
    }

    /// 把鼠标事件的 client 坐标换算成 backing store 像素。
    ///
    /// 【为什么需要这一步】clientX/Y 是 CSS 像素；引擎的输入链路期望
    ///   backing 像素（与 present_box 同一域）。
    toBackingPixel(clientX: number, clientY: number): { x: number; y: number } {
        // 取 canvas 在页面里的位置与大小。
        const rect = this.canvas.getBoundingClientRect();
        // CSS 坐标 → 相对 canvas 的 CSS 坐标。
        const cssX = clientX - rect.left;
        const cssY = clientY - rect.top;
        // CSS → backing（按比例）。
        const sx = rect.width > 0 ? this.canvas.width / rect.width : 1;
        const sy = rect.height > 0 ? this.canvas.height / rect.height : 1;
        // 返回。
        return { x: cssX * sx, y: cssY * sy };
    }
}
