// =============================================================================
//  src/platform/display.ts
//
//  显示器信息近似（D48 / D52）：浏览器没有多显示器 / 工作区的精确接口，
//  用 `screen` × DPR 近似。
//
//  【为什么单列一个文件】
//    这里全是纯函数（入参是 screen 的最小形状），可以在 Node 里用假 screen
//    测试；`main.ts` 只负责把真实的 `window.screen` 传进来。
// =============================================================================

/// 显示器矩形（输出像素）。
export interface DisplayRect {
    /// 左上角 x。
    x: number;
    /// 左上角 y。
    y: number;
    /// 宽。
    w: number;
    /// 高。
    h: number;
}

/// `screen` 的最小形状（浏览器 `Screen` 的子集）。
export interface ScreenLike {
    /// 屏幕宽（CSS 像素）。
    width: number;
    /// 屏幕高（CSS 像素）。
    height: number;
    /// 可用区宽（CSS 像素）。
    availWidth: number;
    /// 可用区高（CSS 像素）。
    availHeight: number;
    /// 可用区左上角 x（部分浏览器缺失）。
    availLeft?: number;
    /// 可用区左上角 y（部分浏览器缺失）。
    availTop?: number;
}

/// 显示器信息提供者（注入给 ApiContext，D115）。
export interface DisplayProvider {
    /// 显示器边界（输出像素）。
    bounds(): DisplayRect;
    /// 显示器工作区（输出像素）。
    workArea(): DisplayRect;
}

/// 从 `screen` 与 DPR 构造显示器信息（D48）。
///
/// 【单位】输出像素（与 `get_output_size` 同一域）：CSS × DPR，四舍五入。
/// 【工作区】用 `availWidth/availHeight`；`availLeft/availTop` 缺失时按 0。
///   ⚠️ 浏览器不提供真实的工作区与多屏坐标，这是近似值（D48 已注明）。
export function makeDisplayProvider(screen: ScreenLike, dpr: number): DisplayProvider {
    // DPR 非法（0 / NaN）按 1。
    const scale = dpr > 0 && Number.isFinite(dpr) ? dpr : 1;
    // 取整函数。
    const px = (v: number): number => Math.round((Number.isFinite(v) ? v : 0) * scale);
    // 返回提供者。
    return {
        // 显示器边界。
        bounds: () => ({ x: 0, y: 0, w: px(screen.width), h: px(screen.height) }),
        // 工作区。
        workArea: () => ({
            x: px(screen.availLeft ?? 0),
            y: px(screen.availTop ?? 0),
            w: px(screen.availWidth),
            h: px(screen.availHeight),
        }),
    };
}
