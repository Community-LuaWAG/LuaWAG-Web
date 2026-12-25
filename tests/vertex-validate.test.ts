// =============================================================================
//  tests/vertex-validate.test.ts
//
//  绘制输入校验（src/gfx/vertex-validate.ts）的单元测试。
//
//  【测试什么】
//    · findVertexDefect：x/y/z/u/v 任一 NaN/Inf 都能定位到第一个缺陷
//    · clampUvOrDefect：容差内夹取、超容差报错、边界值、0 尺寸纹理
//    · 顶点上限常量与判定
// =============================================================================

import { describe, expect, it } from 'vitest';
import {
    MESH_VERTEX_LIMIT,
    SHAPE_VERTEX_LIMIT,
    UV_OVERSHOOT_TOLERANCE,
    clampUvOrDefect,
    exceedsMeshLimit,
    exceedsShapeLimit,
    findVertexDefect,
} from '../src/gfx/vertex-validate';

/// 一个合法顶点。
function ok(x = 0, y = 0, z = 0, u = 0, v = 0) {
    return { x, y, z, u, v };
}

describe('findVertexDefect', () => {
    it('returns null for finite vertices', () => {
        // 全有限。
        expect(findVertexDefect([ok(1, 2, 3, 4, 5), ok(-1, -2, -3, 0, 0)])).toBeNull();
        // 空数组也合格。
        expect(findVertexDefect([])).toBeNull();
    });

    it('locates the first non-finite field in order x,y,z,u,v', () => {
        // x 是 NaN。
        expect(findVertexDefect([ok(Number.NaN, 0, 0, 0, 0)])).toEqual({ index: 0, field: 'x', value: Number.NaN });
        // y 是 +Infinity。
        expect(findVertexDefect([ok(0, Number.POSITIVE_INFINITY, 0, 0, 0)])).toEqual({
            index: 0,
            field: 'y',
            value: Number.POSITIVE_INFINITY,
        });
        // z 是 -Infinity。
        expect(findVertexDefect([ok(0, 0, Number.NEGATIVE_INFINITY, 0, 0)])).toEqual({
            index: 0,
            field: 'z',
            value: Number.NEGATIVE_INFINITY,
        });
        // u 是 NaN。
        expect(findVertexDefect([ok(0, 0, 0, Number.NaN, 0)])?.field).toBe('u');
        // v 是 NaN。
        expect(findVertexDefect([ok(0, 0, 0, 0, Number.NaN)])?.field).toBe('v');
    });

    it('reports the first defective vertex and skips later ones', () => {
        // 第二个顶点坏；第三个也坏但只报第二个。
        const d = findVertexDefect([ok(), ok(Number.NaN), ok(0, Number.NaN)]);
        expect(d).toEqual({ index: 1, field: 'x', value: Number.NaN });
    });
});

describe('clampUvOrDefect', () => {
    it('accepts UV inside [0, w] x [0, h] unchanged', () => {
        // 正常范围。
        expect(clampUvOrDefect(0, 0, 64, 32)).toEqual({ ok: true, u: 0, v: 0 });
        expect(clampUvOrDefect(64, 32, 64, 32)).toEqual({ ok: true, u: 64, v: 32 });
        expect(clampUvOrDefect(10, 20, 64, 32)).toEqual({ ok: true, u: 10, v: 20 });
    });

    it('clamps small overshoot within the 1/256 tolerance', () => {
        // 容差就是 1/256。
        expect(UV_OVERSHOOT_TOLERANCE).toBe(1 / 256);
        // 负方向一点点：夹到 0。
        expect(clampUvOrDefect(-0.001, -0.001, 64, 32)).toEqual({ ok: true, u: 0, v: 0 });
        // 正方向一点点：夹到 w/h。
        expect(clampUvOrDefect(64.001, 32.001, 64, 32)).toEqual({ ok: true, u: 64, v: 32 });
        // 恰好在容差边界内（0.003 < 1/256≈0.0039）。
        expect(clampUvOrDefect(64.003, 32, 64, 32)).toEqual({ ok: true, u: 64, v: 32 });
    });

    it('rejects overshoot beyond the tolerance', () => {
        // u 超出容差。
        expect(clampUvOrDefect(64.01, 0, 64, 32)).toEqual({ ok: false, field: 'u', value: 64.01 });
        // v 超出容差。
        expect(clampUvOrDefect(0, 32.01, 64, 32)).toEqual({ ok: false, field: 'v', value: 32.01 });
        // 负方向超出容差。
        expect(clampUvOrDefect(-0.01, 0, 64, 32)).toEqual({ ok: false, field: 'u', value: -0.01 });
        // u 先于 v 检查。
        expect(clampUvOrDefect(100, 100, 64, 32)).toEqual({ ok: false, field: 'u', value: 100 });
    });

    it('treats a 1x1 white texture the same way', () => {
        // image=0 时纹理是 1×1：UV 必须落在 [0,1]（容差内夹取）。
        expect(clampUvOrDefect(0.5, 0.5, 1, 1)).toEqual({ ok: true, u: 0.5, v: 0.5 });
        expect(clampUvOrDefect(1, 1, 1, 1)).toEqual({ ok: true, u: 1, v: 1 });
        expect(clampUvOrDefect(2, 0, 1, 1)).toEqual({ ok: false, field: 'u', value: 2 });
    });
});

describe('vertex limits', () => {
    it('matches the native constants', () => {
        // 单笔 32；网格 65535。
        expect(SHAPE_VERTEX_LIMIT).toBe(32);
        expect(MESH_VERTEX_LIMIT).toBe(65535);
    });

    it('checks strictly greater than the limit', () => {
        // 边界值不算超。
        expect(exceedsShapeLimit(32)).toBe(false);
        expect(exceedsShapeLimit(33)).toBe(true);
        expect(exceedsMeshLimit(65535)).toBe(false);
        expect(exceedsMeshLimit(65536)).toBe(true);
    });
});
