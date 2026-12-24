// =============================================================================
//  src/audio/mix.ts
//
//  混音用的纯函数：平衡增益、软限幅、循环推进。
//
//  【为什么单独一个文件】这三条是“数学”，与资源表 / 命令队列无关；
//    单独放便于逐条对照原生实现与单测（原生也各拆成小头文件）。
// =============================================================================

/// 把值夹到 0..1。
export function clamp01(v: number): number {
    // 小于 0 取 0，大于 1 取 1，否则原样。
    return v < 0.0 ? 0.0 : (v > 1.0 ? 1.0 : v);
}

/// 把值夹到 -1..1。
export function clampPan(v: number): number {
    // 小于 -1 取 -1，大于 1 取 1，否则原样。
    return v < -1.0 ? -1.0 : (v > 1.0 ? 1.0 : v);
}

/// 等功率平衡增益（原生 `pan_gains`）。
///
/// 【它是平衡，不是声像】左、右声道各乘一个系数，**不把立体声折叠成单声道**。
/// 【为什么中间是 0.707 而不是 1.0】恒功率（L²+R²=1），顺带买到 −3 dB 抗削顶余量。
export function panGains(pan: number, out: { l: number; r: number }): void {
    // 把 pan 映射到 0..π/2 的角度。
    const theta = ((clampPan(pan) + 1.0) * 0.25 * Math.PI);
    // 左右增益。
    out.l = Math.cos(theta);
    out.r = Math.sin(theta);
}

/// 软限幅：低于拐点完全透明，之上平滑压到 1.0（原生 `soft_clip`）。
///
/// 【数学】|x| ≤ k 时 y = x；否则
///   y = sign(x) · (k + (1−k)·tanh((|x|−k)/(1−k)))
/// 拐点取 0.8：单条 voice 等功率中置峰值只到 0.707，完全不碰这条曲线。
export function softClip(x: number): number {
    // 拐点。
    const knee = 0.8;
    // 绝对值。
    const a = Math.abs(x);
    // 透明区。
    if (a <= knee) {
        return x;
    }
    // 超出部分归一化。
    const over = (a - knee) / (1.0 - knee);
    // 平滑压到 1.0。
    const shaped = knee + (1.0 - knee) * Math.tanh(over);
    // 保留符号。
    return x < 0.0 ? -shaped : shaped;
}

/// 检查位置是否越界并回绕（原生 `wrap_position`）。
///
/// 【语义】首次从 0 播到 loop_end，之后在 [loop_start, loop_end) 循环。
/// 【返回】false 表示这条 voice 该结束了。
/// @param pos 当前位置（帧）；只在回绕时被改写；递增由调用方做
/// @param loopStart 循环体起点（帧）
/// @param loopEnd 循环体终点（帧，独占）
/// @param loop 是否循环
export function wrapPosition(
    state: { pos: number },
    loopStart: number,
    loopEnd: number,
    loop: boolean,
): boolean {
    // 还在播放区间内。
    if (state.pos < loopEnd) {
        return true;
    }
    // 不循环：播完了。
    if (!loop) {
        return false;
    }
    // 回绕到循环体起点（采样级，无淡出、无间隙）。
    state.pos = loopStart;
    return true;
}
