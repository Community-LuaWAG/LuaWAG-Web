// =============================================================================
//  src/space/rect.ts
//
//  空间层：矩形、映射、仿射变换。
//
//  【本模块在内核里的位置】
//      它是唯一一处纯逻辑：不依赖窗口、GPU、脚本、平台 API。
//      输入是几个数，输出是几个数 ⇒ 可以被单独测试。
//      “世界↔屏幕”这件事错了，整个画面就错了，而它错了不会崩、只会画歪。
//
//  【单位】
//      所有长度都是 DIP（与原生一致）。DPI 换算只出现在渲染阶段，
//      不在空间层。
//
//  【最容易写错的一行】
//      fromRects 里 m11 是负的：源域（逻辑坐标，+y 向上）与目标域
//      （窗口坐标，+y 向下）方向相反。删掉这个负号，画面会上下颠倒。
// =============================================================================

// -----------------------------------------------------------------------------
//  矩形
// -----------------------------------------------------------------------------

/// 一个轴对齐矩形：(l, b, w, h)。
///
/// 【为什么用 (l, b, w, h) 而不是 (l, b, r, t)】
///   宽高是一次测量得到的量，而右下角是两次测量之差。
/// 【为什么不是 (x, y, w, h)】
///   (x, y) 多指左上角或中心；本引擎的原点在窗口中心、+y 向上，
///   用 l/b（left/bottom）明确说出是哪个角。
export interface Rect {
    /// 左边界。
    l: number;
    /// 下/上边界（含义由坐标系决定）。
    b: number;
    /// 宽度（> 0）。
    w: number;
    /// 高度（> 0）。
    h: number;
}

/// 顶边（只读派生量）。
export function rectTop(r: Rect): number {
    // b + h 就是顶边。
    return r.b + r.h;
}

/// 右边（只读派生量）。
export function rectRight(r: Rect): number {
    // l + w 就是右边。
    return r.l + r.w;
}

/// 是否是一个可用的矩形（宽高都 > 0）。
export function rectIsValid(r: Rect): boolean {
    // 两个方向都必须为正，否则映射会除零。
    return r.w > 0 && r.h > 0;
}

/// 构造一个矩形（便于阅读与测试）。
export function makeRect(l: number, b: number, w: number, h: number): Rect {
    // 直接组装四个字段。
    return { l, b, w, h };
}

// -----------------------------------------------------------------------------
//  缩放与适配
// -----------------------------------------------------------------------------

/// 两个矩形之间的缩放比例。
export interface Scale {
    /// 水平比例：dst.w / src.w。
    x: number;
    /// 垂直比例：dst.h / src.h。
    y: number;
}

/// 计算把 src 铺满 dst 所需的两个比例。
///
/// 【退化处理】src 任一分量为 0 时返回 {0, 0}，而不是无穷大。
///   无穷大会顺着顶点数据流进 GPU，是“静默地画错”的最好方式。
export function mapScale(src: Rect, dst: Rect): Scale {
    // 源退化时返回零比例，避免除零产生无穷。
    if (!rectIsValid(src)) {
        return { x: 0, y: 0 };
    }
    // 两个方向各自算比例。
    return { x: dst.w / src.w, y: dst.h / src.h };
}

/// 把源矩形按 letterbox / stretch 放进目标矩形。
///
/// 【唯一来源】呈现层与输入反算共用本函数，不允许各写一份缩放算术。
export function fitInto(
    srcW: number,
    srcH: number,
    dstW: number,
    dstH: number,
    stretch: boolean,
): Rect {
    // 任一尺寸非正 ⇒ 返回退化矩形（0,0,0,0）。
    if (!(srcW > 0) || !(srcH > 0) || !(dstW > 0) || !(dstH > 0)) {
        return { l: 0, b: 0, w: 0, h: 0 };
    }
    // stretch：直接铺满，允许变形。
    if (stretch) {
        return { l: 0, b: 0, w: dstW, h: dstH };
    }
    // letterbox：等比缩放到“装得下”，再居中。
    const sx = dstW / srcW;
    const sy = dstH / srcH;
    const s = Math.min(sx, sy);
    const w = srcW * s;
    const h = srcH * s;
    // 居中：两边各留一半黑边。
    return { l: (dstW - w) * 0.5, b: (dstH - h) * 0.5, w, h };
}

// -----------------------------------------------------------------------------
//  仿射变换
// -----------------------------------------------------------------------------

/// 2×3 仿射变换：x' = m00*x + m01*y + m02；y' = m10*x + m11*y + m12。
///
/// 【本项目只用对角情形】m01 与 m10 恒为 0；保留字段是为了让类型就是
///   仿射矩阵本身，而不是“一个看起来像矩阵的东西”。
export interface Transform {
    /// x 对 x 的缩放。
    m00: number;
    /// y 对 x 的贡献（恒为 0）。
    m01: number;
    /// x 对 y 的贡献（恒为 0）。
    m10: number;
    /// y 对 y 的缩放。
    m11: number;
    /// x 方向的平移。
    m02: number;
    /// y 方向的平移。
    m12: number;
}

/// 单位变换。
export function identityTransform(): Transform {
    // 对角为 1，其余为 0。
    return { m00: 1, m01: 0, m10: 0, m11: 1, m02: 0, m12: 0 };
}

/// 从两个矩形构造“把 src 铺满 dst”的变换。
///
/// 【y 为什么翻】逻辑坐标 +y 向上，窗口坐标 +y 向下；m11 = -s.y 把
///   源顶映到目标顶。这是全链第一次 y 翻转，与渲染层的第二次翻转配对。
export function fromRects(src: Rect, dst: Rect): Transform {
    // 先算两个方向的比例。
    const s = mapScale(src, dst);
    // 按矩阵展开：x 正向缩放，y 取负。
    return {
        m00: s.x,
        m01: 0,
        m10: 0,
        m11: -s.y,
        // 平移量让 src 的 (l, top) 角落到 dst 的 (l, top) 角。
        m02: dst.l - src.l * s.x,
        m12: dst.b + rectTop(src) * s.y,
    };
}

/// 把逻辑坐标点映到目标域。
export function applyX(t: Transform, x: number, y: number): number {
    // 按仿射公式算 x。
    return t.m00 * x + t.m01 * y + t.m02;
}

/// 把逻辑坐标点映到目标域（y）。
export function applyY(t: Transform, x: number, y: number): number {
    // 按仿射公式算 y。
    return t.m10 * x + t.m11 * y + t.m12;
}

/// 逆变换：目标域坐标 → 逻辑坐标（x）。
///
/// 【前提】m01 == m10 == 0；m00/m11 为 0 时调用方必须自己跳过换算。
export function unapplyX(t: Transform, wx: number): number {
    // 反解一次线性方程。
    return (wx - t.m02) / t.m00;
}

/// 逆变换：目标域坐标 → 逻辑坐标（y）。
export function unapplyY(t: Transform, wy: number): number {
    // 反解一次线性方程。
    return (wy - t.m12) / t.m11;
}

// -----------------------------------------------------------------------------
//  视口策略
// -----------------------------------------------------------------------------

/// 视口策略：render 的宽高比与窗口不一致时怎么办。
export type FitStrategy = 'letterbox' | 'stretch';

/// 解析策略字符串。
///
/// 【大小写敏感】写错大小写应当得到明确错误，而不是被悄悄接受。
/// 【不设别名】只有两个取值，别名收益很小。
export function parseStrategy(name: string): FitStrategy | null {
    // 只有两个合法名字，精确匹配。
    if (name === 'letterbox') {
        return 'letterbox';
    }
    if (name === 'stretch') {
        return 'stretch';
    }
    // 未定义的名字返回 null，由调用方报错（不回落）。
    return null;
}

// -----------------------------------------------------------------------------
//  帧缓冲盒
// -----------------------------------------------------------------------------

/// 帧缓冲坐标里的矩形：左下原点、+y 向上（GL 用它）。
export interface FramebufferBox {
    /// 左边界。
    x: number;
    /// 下边界。
    y: number;
    /// 宽度。
    w: number;
    /// 高度。
    h: number;
    /// 当时的帧缓冲宽度。
    fbW: number;
    /// 当时的帧缓冲高度。
    fbH: number;
}

/// 把逻辑 render 矩形算成帧缓冲盒（含 y 翻转）。
///
/// 【取整只在这里一次】调用方先各自取整再传进来，会多一次余量。
export function framebufferBoxFor(r: Rect, fbW: number, fbH: number): FramebufferBox {
    // 帧缓冲尺寸取整。
    const bw = Math.trunc(fbW + 0.5);
    const bh = Math.trunc(fbH + 0.5);
    // 宽高按最近整数取整。
    const w = Math.trunc(r.w + 0.5);
    const h = Math.trunc(r.h + 0.5);
    // y 用“上边”那条路算：整条坐标链的第二次 y 翻转。
    const y = bh - (Math.trunc(r.b + 0.5) + h);
    // 组装结果。
    return { x: Math.trunc(r.l + 0.5), y, w, h, fbW: bw, fbH: bh };
}

// -----------------------------------------------------------------------------
//  视口对象
// -----------------------------------------------------------------------------

/// 视口：逻辑 render 矩形 + 策略 + 派生的变换与屏幕矩形。
///
/// 【三条硬不变量】
///   ① 全局唯一：只有“世界→屏幕”一个映射
///   ② 一个结构：render 与策略住在同一个对象里
///   ③ 变换是派生的：只能由 recompute 改
export class Viewport {
    /// 逻辑可见矩形（世界可见范围）。
    private render: Rect;
    /// 策略。
    private strategy: FitStrategy;
    /// 最近一次 recompute 得到的屏幕矩形。
    private viewport: Rect;
    /// 最近一次 recompute 得到的变换。
    private transform: Transform;

    /// 默认：1920×1080、信箱、逻辑原点在中心。
    constructor() {
        // render 以逻辑原点为中心表达：l = -w/2，b = -h/2。
        this.render = { l: -960, b: -540, w: 1920, h: 1080 };
        this.strategy = 'letterbox';
        // 屏幕矩形与源矩形初始一致。
        this.viewport = { l: -960, b: -540, w: 1920, h: 1080 };
        // 变换初始为恒等；阶段 1 的 recompute 会填对。
        this.transform = identityTransform();
    }

    /// 设置 render 矩形（帧末生效由调用方负责）。
    setRender(r: Rect): void {
        // 只改字段；变换在下一次 recompute 时重算。
        this.render = { ...r };
    }

    /// 设置策略。
    setStrategy(s: FitStrategy): void {
        // 只改字段；变换在下一次 recompute 时重算。
        this.strategy = s;
    }

    /// 读 render 矩形。
    getRender(): Rect {
        // 返回副本，避免调用方直接改内部字段。
        return { ...this.render };
    }

    /// 读策略。
    getStrategy(): FitStrategy {
        // 返回当前策略。
        return this.strategy;
    }

    /// 重新计算变换（唯一的写入点）。
    ///
    /// 【输入】窗口尺寸（目标域）；【输出】更新 viewport 与 transform。
    recompute(windowSize: Rect): void {
        // letterbox 下目标矩形是居中的“装得下”矩形；stretch 下就是整个窗口。
        let dst = { ...windowSize };
        // 只有 letterbox 且窗口与 render 都有效时才收缩目标矩形。
        if (this.strategy === 'letterbox' && windowSize.w > 0 && windowSize.h > 0 && rectIsValid(this.render)) {
            // 等比缩放系数取小者（contain）。
            const sFit = Math.min(windowSize.w / this.render.w, windowSize.h / this.render.h);
            // 目标宽高按比例缩放。
            dst.w = this.render.w * sFit;
            dst.h = this.render.h * sFit;
            // 居中：上下边距相等。
            dst.l = (windowSize.w - dst.w) * 0.5;
            dst.b = (windowSize.h - dst.h) * 0.5;
        }
        // 唯一映射：把 render 铺满 dst。
        this.transform = fromRects(this.render, dst);
        // 留下“屏幕上那个矩形”供渲染层设视口与 scissor。
        this.viewport = dst;
    }

    /// 读当前屏幕矩形。
    getViewportRect(): Rect {
        // 返回副本。
        return { ...this.viewport };
    }

    /// 读当前变换。
    getTransform(): Transform {
        // 返回副本。
        return { ...this.transform };
    }
}
