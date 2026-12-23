// =============================================================================
//  src/container/hit.ts
//
//  碰撞模型：判定形状的记录与几何计算。
//
//  【本模块负责什么】
//    HitEntry 是“这个容器怎么判”的最小数据；它不拥有容器，也不存句柄。
//    真正的容器按池存放，每个池有一张侧表，侧表里的槽指向池内下标。
//
//  【字段含义】
//    kind   : point / ellipse / rect（只有三种，没有 none）
//    a, b   : point ⇒ 0,0；ellipse ⇒ rx,ry；rect ⇒ w,h
//    ox, oy : 局部坐标偏移（随容器 rot 一起旋转）
//    container : 容器在所属池里的下标
//
//  【为什么记录里不存角度】
//    角度用容器的 rot。判定是容器的投影，投影只补判定自己的数。
//
//  【精确度分级】
//    点 vs 椭圆/矩形 → 精确；圆 vs 矩形 → 精确；
//    圆 vs 椭圆 → 保守；椭圆 vs 椭圆/矩形 → 退化圆后保守；
//    矩形 vs 矩形 → SAT 四条分离轴（精确）。
//    保守的含义：宁可多判、不会漏判。
// =============================================================================

// -----------------------------------------------------------------------------
//  类型
// -----------------------------------------------------------------------------

/// 判定形状枚举。
export enum HitKind {
    /// 点：a = b = 0。
    Point = 0,
    /// 椭圆：a = rx，b = ry（圆即 a == b）。
    Ellipse = 1,
    /// 矩形：a = w，b = h（正方形即 a == b）。
    Rect = 2,
}

/// 判定记录：6 个字段，对应原生 24 字节。
export interface HitEntry {
    /// 容器在所属池里的下标。
    container: number;
    /// 形状。
    kind: HitKind;
    /// point: 0；ellipse: rx；rect: w。
    a: number;
    /// point: 0；ellipse: ry；rect: h。
    b: number;
    /// 局部偏移 x（随 rot 旋转）。
    ox: number;
    /// 局部偏移 y（随 rot 旋转）。
    oy: number;
}

/// 轴对齐包围盒（宽相用）。
export interface HitAabb {
    /// 最小 x。
    minX: number;
    /// 最小 y。
    minY: number;
    /// 最大 x。
    maxX: number;
    /// 最大 y。
    maxY: number;
}

/// 一个平面点。
interface Point {
    /// x。
    x: number;
    /// y。
    y: number;
}

// -----------------------------------------------------------------------------
//  基础几何
// -----------------------------------------------------------------------------

/// 判定在世界里的中心。
///
/// 【为什么偏移要单独旋一次】ox/oy 是局部偏移：贴图尾部旋转后仍要落在尾部。
function centerOf(h: HitEntry, x: number, y: number, rot: number): Point {
    // 先算旋转的余弦与正弦。
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    // 局部偏移旋转后加到位置上。
    return { x: x + c * h.ox - s * h.oy, y: y + s * h.ox + c * h.oy };
}

/// 世界点 → 以 c 为中心、旋转 rot 的局部坐标（逆旋）。
function toLocal(p: Point, c: Point, rot: number): Point {
    // 先平移到中心。
    const dx = p.x - c.x;
    const dy = p.y - c.y;
    // 再逆旋转。
    const co = Math.cos(rot);
    const si = Math.sin(rot);
    // 返回局部坐标。
    return { x: dx * co + dy * si, y: -dx * si + dy * co };
}

/// 点是否在椭圆内（含退化情形）。
function pointVsEllipse(p: Point, c: Point, rot: number, a: number, b: number): boolean {
    // 转到椭圆局部坐标。
    const l = toLocal(p, c, rot);
    // 两轴都退化为 0：只认中心点。
    if (a <= 0 && b <= 0) {
        return l.x === 0 && l.y === 0;
    }
    // a 退化为 0：椭圆退化成竖直线段。
    if (a <= 0) {
        return l.x === 0 && Math.abs(l.y) <= b;
    }
    // b 退化为 0：椭圆退化成水平线段。
    if (b <= 0) {
        return l.y === 0 && Math.abs(l.x) <= a;
    }
    // 归一化后判断是否在单位圆内。
    const u = l.x / a;
    const v = l.y / b;
    // 椭圆方程。
    return u * u + v * v <= 1;
}

/// 点是否在矩形内。
function pointVsRect(p: Point, c: Point, rot: number, w: number, h: number): boolean {
    // 转到矩形局部坐标。
    const l = toLocal(p, c, rot);
    // 半宽半高范围内即在内。
    return Math.abs(l.x) <= w * 0.5 && Math.abs(l.y) <= h * 0.5;
}

/// 点 vs 任意形状。
function pointVs(kind: HitKind, p: Point, c: Point, rot: number, a: number, b: number): boolean {
    // 按形状分派。
    switch (kind) {
        // 两个点：同一坐标才算碰到。
        case HitKind.Point:
            return p.x === c.x && p.y === c.y;
        // 椭圆。
        case HitKind.Ellipse:
            return pointVsEllipse(p, c, rot, a, b);
        // 矩形。
        case HitKind.Rect:
            return pointVsRect(p, c, rot, a, b);
    }
    // 未知形状：不命中。
    return false;
}

/// 圆 vs 矩形（精确）：把圆心夹到盒内，测距离平方 ≤ r²。
function circleVsRect(cc: Point, r: number, c: Point, rot: number, w: number, h: number): boolean {
    // 转到矩形局部坐标。
    const l = toLocal(cc, c, rot);
    // 半宽半高。
    const hw = w * 0.5;
    const hh = h * 0.5;
    // 把圆心夹到矩形范围内。
    const qx = Math.min(Math.max(l.x, -hw), hw);
    const qy = Math.min(Math.max(l.y, -hh), hh);
    // 到最近点的距离。
    const dx = l.x - qx;
    const dy = l.y - qy;
    // 距离平方是否在半径内。
    return dx * dx + dy * dy <= r * r;
}

/// 圆 vs 椭圆（保守）：两半轴各加 r，再按“点是否在放大后的椭圆内”判定。
function circleVsEllipse(cc: Point, r: number, c: Point, rot: number, a: number, b: number): boolean {
    // 转到椭圆局部坐标。
    const l = toLocal(cc, c, rot);
    // 两半轴各加半径。
    const aa = a + r;
    const bb = b + r;
    // 退化：不命中。
    if (aa <= 0 || bb <= 0) {
        return false;
    }
    // 归一化后判断。
    const u = l.x / aa;
    const v = l.y / bb;
    // 放大后的椭圆方程。
    return u * u + v * v <= 1;
}

/// 矩形 vs 矩形（精确）：SAT，四条分离轴。
function rectVsRect(
    ca: Point,
    arot: number,
    aw: number,
    ah: number,
    cb: Point,
    brot: number,
    bw: number,
    bh: number,
): boolean {
    // 两个矩形的旋转分量。
    const ac = Math.cos(arot);
    const as = Math.sin(arot);
    const bc = Math.cos(brot);
    const bs = Math.sin(brot);
    // 四条轴：A 的两条边方向 + B 的两条边方向。
    const axes: Array<[number, number]> = [
        [ac, as],
        [-as, ac],
        [bc, bs],
        [-bs, bc],
    ];
    // 两中心之差。
    const dx = cb.x - ca.x;
    const dy = cb.y - ca.y;
    // 逐轴检查是否分离。
    for (const [nx, ny] of axes) {
        // 半宽在轴上的投影 = |u·n|·w/2 + |v·n|·h/2。
        const ra = Math.abs(ac * nx + as * ny) * aw * 0.5 + Math.abs(-as * nx + ac * ny) * ah * 0.5;
        // B 的投影半径。
        const rb = Math.abs(bc * nx + bs * ny) * bw * 0.5 + Math.abs(-bs * nx + bc * ny) * bh * 0.5;
        // 中心距在该轴上的投影超过半径和 ⇒ 分离。
        if (Math.abs(dx * nx + dy * ny) > ra + rb) {
            return false;
        }
    }
    // 所有轴都不分离 ⇒ 相交。
    return true;
}

/// 椭圆 vs 椭圆（保守）：先处理圆，再把较大者按最大半轴退化为圆。
function ellipseVsEllipse(
    a: HitEntry,
    ca: Point,
    arot: number,
    b: HitEntry,
    cb: Point,
    brot: number,
): boolean {
    // 圆是椭圆的特例 ⇒ 两边都是圆时走精确路径。
    const aCircle = a.a === a.b;
    const bCircle = b.a === b.b;
    // A 是圆：用 A 的半径对 B 做圆 vs 椭圆。
    if (aCircle) {
        return circleVsEllipse(ca, a.a, cb, brot, b.a, b.b);
    }
    // B 是圆：反过来做一次。
    if (bCircle) {
        return circleVsEllipse(cb, b.b, ca, arot, a.a, a.b);
    }
    // 都不是圆：退化最大半轴较小的那个，误报更少。
    const ra = Math.max(a.a, a.b);
    const rb = Math.max(b.a, b.b);
    // 选择较小者退化。
    if (ra <= rb) {
        return circleVsEllipse(ca, ra, cb, brot, b.a, b.b);
    }
    // 反之用 B 的半径。
    return circleVsEllipse(cb, rb, ca, arot, a.a, a.b);
}

/// 椭圆 vs 矩形（保守）：圆精确，否则退化为最大半轴圆。
function ellipseVsRect(
    e: HitEntry,
    ce: Point,
    erot: number,
    r: HitEntry,
    cr: Point,
    rrot: number,
): boolean {
    // 圆是特例 ⇒ 精确。
    if (e.a === e.b) {
        return circleVsRect(ce, e.a, cr, rrot, r.a, r.b);
    }
    // 退化成圆后没有朝向 ⇒ erot 不参与计算。
    void erot;
    // 用最大半轴作为半径。
    return circleVsRect(ce, Math.max(e.a, e.b), cr, rrot, r.a, r.b);
}

// -----------------------------------------------------------------------------
//  对外入口
// -----------------------------------------------------------------------------

/// 判定在世界里的中心 x。
export function hitCenterX(h: HitEntry, x: number, y: number, rot: number): number {
    // 先算中心再取 x。
    return centerOf(h, x, y, rot).x;
}

/// 判定在世界里的中心 y。
export function hitCenterY(h: HitEntry, x: number, y: number, rot: number): number {
    // 先算中心再取 y。
    return centerOf(h, x, y, rot).y;
}

/// 旋转后的 AABB。
export function hitWorldAabb(h: HitEntry, x: number, y: number, rot: number): HitAabb {
    // 先算中心。
    const c = centerOf(h, x, y, rot);
    // 初始半径为零（点没有半径）。
    let hx = 0;
    let hy = 0;
    // 按形状算包围盒半径。
    switch (h.kind) {
        // 点没有半径。
        case HitKind.Point:
            break;
        // 椭圆。
        case HitKind.Ellipse:
            // 圆：AABB 与角度无关，跳过三角函数。
            if (h.a === h.b) {
                hx = h.a;
                hy = h.b;
            } else {
                // 椭圆旋转后按公式算投影半径。
                const co = Math.cos(rot);
                const si = Math.sin(rot);
                hx = Math.sqrt(h.a * h.a * co * co + h.b * h.b * si * si);
                hy = Math.sqrt(h.a * h.a * si * si + h.b * h.b * co * co);
            }
            break;
        // 矩形。
        case HitKind.Rect:
            // 正方形：同圆，跳过三角函数。
            if (h.a === h.b) {
                hx = h.a * 0.5;
                hy = h.b * 0.5;
            } else {
                // 旋转矩形的投影。
                const co = Math.cos(rot);
                const si = Math.sin(rot);
                hx = (Math.abs(h.a * co) + Math.abs(h.b * si)) * 0.5;
                hy = (Math.abs(h.a * si) + Math.abs(h.b * co)) * 0.5;
            }
            break;
    }
    // 返回中心 ± 半径。
    return { minX: c.x - hx, minY: c.y - hy, maxX: c.x + hx, maxY: c.y + hy };
}

/// 窄相：两个判定是否相交。
export function hitOverlap(
    a: HitEntry,
    ax: number,
    ay: number,
    arot: number,
    b: HitEntry,
    bx: number,
    by: number,
    brot: number,
): boolean {
    // 先算两个中心。
    const ca = centerOf(a, ax, ay, arot);
    const cb = centerOf(b, bx, by, brot);
    // 点先处理：它没有角度、也没有半径。
    if (a.kind === HitKind.Point) {
        return pointVs(b.kind, ca, cb, brot, b.a, b.b);
    }
    // B 是点：反过来判。
    if (b.kind === HitKind.Point) {
        return pointVs(a.kind, cb, ca, arot, a.a, a.b);
    }
    // 矩形 vs 矩形：SAT。
    if (a.kind === HitKind.Rect && b.kind === HitKind.Rect) {
        return rectVsRect(ca, arot, a.a, a.b, cb, brot, b.a, b.b);
    }
    // 矩形 vs 椭圆。
    if (a.kind === HitKind.Rect) {
        return ellipseVsRect(b, cb, brot, a, ca, arot);
    }
    // 椭圆 vs 矩形。
    if (b.kind === HitKind.Rect) {
        return ellipseVsRect(a, ca, arot, b, cb, brot);
    }
    // 剩下的情形是椭圆 vs 椭圆。
    return ellipseVsEllipse(a, ca, arot, b, cb, brot);
}
