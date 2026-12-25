// =============================================================================
//  src/gfx/vertex-validate.ts
//
//  绘制输入的纯逻辑校验：有限值、UV 越界容差、顶点上限。
//
//  【为什么单独一个文件】
//    · 这些规则与 GL 无关（只依赖数字与常量），可以在 Node 里直接测；
//    · 渲染器只负责“调它、按结果报错”，不再各自复制一份判定；
//    · 原生的 find_vertex_defect / clamp_uv_or_defect / shape_vertex_limit /
//      mesh_vertex_limit 就是同一组规则，逐项对齐。
//
//  【容差为什么是 1/256 像素】
//    合法 UV 是 [0, 宽]×[0, 高]；作者算 UV 时可能有 100.0000001 这种浮点残差，
//    严格 <= 会误报。容差内**夹到边界**（不是数据矛盾）；超出容差说明 UV
//    真的写错了（图集矩形串了 / 把 0..1 当像素传），整批不发（L3）。
// =============================================================================

/// 单笔图元（draw_vertices / draw_quad / draw_glyphs）的顶点上限。
export const SHAPE_VERTEX_LIMIT = 32;

/// 网格（draw_mesh）的顶点上限：65535 = 2^16 - 1，顶点计数落在 u16 内。
export const MESH_VERTEX_LIMIT = 65535;

/// UV 越界容差（单位：像素）。与原生 uv_overshoot_tolerance 一致。
export const UV_OVERSHOOT_TOLERANCE = 1 / 256;

/// 校验所需的最小顶点形状（x/y/z/u/v 都是数字）。
export interface VertexLike {
    /// 逻辑 x。
    x: number;
    /// 逻辑 y。
    y: number;
    /// 顶点 z（雾距离；排序键另算）。
    z: number;
    /// 纹理像素 u。
    u: number;
    /// 纹理像素 v。
    v: number;
}

/// 一个顶点缺陷的定位信息。
export interface VertexDefect {
    /// 顶点下标（0 基；报错文案里 +1）。
    index: number;
    /// 哪个分量。
    field: 'x' | 'y' | 'z' | 'u' | 'v';
    /// 实际值（NaN / ±Infinity 原样带出）。
    value: number;
}

/// 整批查有限值；发现第一个缺陷返回它，全部合格返回 null。
///
/// 【为什么整批查】一次绘制调用是一个事务：任何一个顶点不是有限值，
///   整批都不发（不画半截）。
export function findVertexDefect(verts: readonly VertexLike[]): VertexDefect | null {
    // 要查的五个分量（顺序与原生 kFieldNames 一致）。
    const fields: ReadonlyArray<'x' | 'y' | 'z' | 'u' | 'v'> = ['x', 'y', 'z', 'u', 'v'];
    // 逐顶点。
    for (let i = 0; i < verts.length; i++) {
        // 取顶点。
        const v = verts[i];
        // 逐分量。
        for (const f of fields) {
            // 非有限值（NaN / ±Infinity）⇒ 缺陷。
            if (!Number.isFinite(v[f])) {
                return { index: i, field: f, value: v[f] };
            }
        }
    }
    // 全部合格。
    return null;
}

/// UV 钳制结果：成功给出夹取后的值；失败给出哪个字段越界、实际值多少。
export type UvClampResult =
    | { ok: true; u: number; v: number }
    | { ok: false; field: 'u' | 'v'; value: number };

/// 按纹理尺寸校验并夹取一个顶点的 UV（非 shader 模式）。
///
/// 【shader 模式不调用它】shader 模式的 UV 是四边形局部像素，与纹理尺寸无关。
export function clampUvOrDefect(u: number, v: number, texW: number, texH: number): UvClampResult {
    // 容差。
    const tol = UV_OVERSHOOT_TOLERANCE;
    // u 越界（超过容差）。
    if (u < -tol || u > texW + tol) {
        return { ok: false, field: 'u', value: u };
    }
    // v 越界（超过容差）。
    if (v < -tol || v > texH + tol) {
        return { ok: false, field: 'v', value: v };
    }
    // 容差内：夹到 [0, texW] / [0, texH]。
    const cu = u < 0 ? 0 : u > texW ? texW : u;
    const cv = v < 0 ? 0 : v > texH ? texH : v;
    // 返回夹取后的值。
    return { ok: true, u: cu, v: cv };
}

/// 单笔图元顶点数是否超过上限。
export function exceedsShapeLimit(count: number): boolean {
    // 严格大于 32 才算超。
    return count > SHAPE_VERTEX_LIMIT;
}

/// 网格顶点数是否超过上限。
export function exceedsMeshLimit(count: number): boolean {
    // 严格大于 65535 才算超。
    return count > MESH_VERTEX_LIMIT;
}
