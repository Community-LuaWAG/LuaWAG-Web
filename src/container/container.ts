// =============================================================================
//  src/container/container.ts
//
//  容器：引擎侧唯一的个体结构 + 句柄编码。
//
//  【这个模块负责什么】
//    一个容器就是一个可渲染、可碰撞、可回收的个体。引擎只保存“每帧会读”的
//    固定字段；脚本侧的逻辑状态放在 Lua 表里，通过句柄与这里对应。
//
//  【为什么字段与句柄位宽照抄原版】
//    · 句柄要经过 Lua；Lua 数字是 double，只能精确表示到 2^53。
//    · 所以句柄必须同时满足：带池 id、带代号、总位数不超过 53。
//    · 用 index:15 + pool:12 + gen:26 切分，并在下面用常量固定位宽。
//
//  【三条纪律（改这里之前先读）】
//    ① 句柄不得被序列化（存档 / 回放）—— 它是派生量，不是数据。
//    ② 脚本侧不得对句柄做算术：只能传递、比较、当表键。
//    ③ ABA 不是问题，不要为它做设计。
// =============================================================================

// -----------------------------------------------------------------------------
//  句柄位宽
// -----------------------------------------------------------------------------

/// 下标位数：15 位，对应每池容量 32767。
export const INDEX_BITS = 15;

/// 池 id 位数：12 位，对应最多 4096 个池。
export const POOL_BITS = 12;

/// 代号位数：26 位。
export const GEN_BITS = 26;

/// 句柄总位数：必须 ≤ 53，因为要经过 Lua 的 double。
export const HANDLE_BITS = INDEX_BITS + POOL_BITS + GEN_BITS;

/// 池数量上限：4096。
export const MAX_POOLS = 1 << POOL_BITS;

/// 每池容量：固定 32767，不扩容。
export const POOL_CAPACITY = 32767;

/// 下标最大值。
export const MAX_INDEX = (1 << INDEX_BITS) - 1;

/// 无效句柄：0。
export const INVALID_HANDLE = 0;

/// 下标掩码。
const INDEX_MASK = (1n << BigInt(INDEX_BITS)) - 1n;

/// 池 id 掩码（已左移到正确位置）。
const POOL_MASK = ((1n << BigInt(POOL_BITS)) - 1n) << BigInt(INDEX_BITS);

/// 代号掩码（已左移到正确位置）。
const GEN_MASK =
    ((1n << BigInt(GEN_BITS)) - 1n) << BigInt(INDEX_BITS + POOL_BITS);

// -----------------------------------------------------------------------------
//  句柄编解码
// -----------------------------------------------------------------------------

/// 把 pool / index / gen 打包成 53 位句柄。
///
/// 【为什么用 number 而不是 BigInt 对外】
///   Lua 只认 double；对外用 number 更自然，内部用 BigInt 做位运算，
///   避免 JS 32 位位运算截断高位。
export function makeHandle(pool: number, index: number, gen: number): number {
    // 代号左移 27 位，池 id 左移 15 位，下标放低 15 位。
    const value =
        (BigInt(gen & ((1 << GEN_BITS) - 1)) << BigInt(INDEX_BITS + POOL_BITS)) |
        (BigInt(pool & ((1 << POOL_BITS) - 1)) << BigInt(INDEX_BITS)) |
        BigInt(index & MAX_INDEX);
    // 转回 number；53 位以内可以精确表示。
    return Number(value);
}

/// 从句柄取出池 id。
export function handlePool(h: number): number {
    // 先转 BigInt 再按掩码取段。
    return Number((BigInt(h) & POOL_MASK) >> BigInt(INDEX_BITS));
}

/// 从句柄取出下标。
export function handleIndex(h: number): number {
    // 下标在最低 15 位。
    return Number(BigInt(h) & INDEX_MASK);
}

/// 从句柄取出代号。
export function handleGen(h: number): number {
    // 代号在最高 26 位。
    return Number((BigInt(h) & GEN_MASK) >> BigInt(INDEX_BITS + POOL_BITS));
}

/// 回收时推进代号；跳过 0（0 保留给无效句柄）。
export function nextGen(gen: number): number {
    // 加一后按 26 位截断。
    let g = (gen + 1) & ((1 << GEN_BITS) - 1);
    // 0 不合法：跳回 1。
    if (g === 0) {
        g = 1;
    }
    // 返回新代号。
    return g;
}

// -----------------------------------------------------------------------------
//  容器结构
// -----------------------------------------------------------------------------

/// 引擎侧的容器结构：只有每帧会读的固定字段。
///
/// 【为什么用普通对象而不是定长数组】
///   TS 侧不需要缓存行对齐；字段名可读性更重要。
///   句柄位宽与池容量仍然照原版锁定，因为这些是对外契约。
export interface Container {
    /// 排序层（整数）。
    layer: number;
    /// 位置 x。
    x: number;
    /// 位置 y。
    y: number;
    /// 速度 x。
    vx: number;
    /// 速度 y。
    vy: number;
    /// 旋转（弧度）。
    rot: number;
    /// 缩放 x，默认 1。
    sx: number;
    /// 缩放 y，默认 1。
    sy: number;
    /// ARGB 颜色。
    rgba: number;
    /// 贴图 id（0 = 无贴图；出生后不换图）。
    img: number;
    /// 深度（同组粒子需统一，否则断批）。
    z: number;
    /// 图集帧号。
    frame: number;
    /// 混合档（8 档）。
    blend: number;
    /// 是否参与碰撞（出生时确定）。
    collides: number;
    /// 是否发射。
    visible: number;
    /// 运动模式（0 脚本 / 1 积分 / 2 加角速度）。
    motion: number;
    /// 不透明分组标签。
    group: number;
    /// 不透明类 id。
    classId: number;
    /// 顶点色模式（4 档）。
    vcolor: number;
    /// 纹理 alpha 档（2 档）。
    texAlpha: number;
}

/// 新槽位的初始值：sx/sy 默认 1，颜色默认白，可见默认开。
export function makeContainer(): Container {
    // 返回一张按默认值填好的对象。
    return {
        layer: 0,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        rot: 0,
        sx: 1,
        sy: 1,
        rgba: 0xffffffff,
        img: 0,
        z: 0,
        frame: 0,
        blend: 0,
        collides: 0,
        visible: 1,
        motion: 0,
        group: 0,
        classId: 0,
        vcolor: 0,
        texAlpha: 0,
    };
}
