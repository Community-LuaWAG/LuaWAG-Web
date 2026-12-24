// =============================================================================
//  tests/draw-state.test.ts
//
//  绘制状态模型（src/gfx/draw-state.ts）的单元测试。
//
//  【测试什么】
//    · 三态：未设置 vs 显式设置成默认值（get_state 只报前者）
//    · 粘性：改了就一直有效，reset 才回默认
//    · 名字表与解析（大小写敏感、非法名返回 null）
//    · 混合因子表与名字表同序
//    · fog 的默认值、相等比较、get_state 的出现条件
//    · resetAll 不清 shader / shader_params（D81）
// =============================================================================

import { describe, expect, it } from 'vitest';
import {
    BLEND_FACTORS,
    BLEND_NAMES,
    DrawState,
    TEX_ALPHA_NAMES,
    VERTEX_COLOR_NAMES,
    blendCatalog,
    fogEquals,
    makeFog,
    parseBlendState,
    parseTexAlpha,
    parseVertexColor,
    shaderUvInvSize,
    texAlphaCatalog,
    vertexColorCatalog,
} from '../src/gfx/draw-state';

describe('draw-state names', () => {
    it('parses every blend name and rejects case variants', () => {
        // 每个名字都能解析回自己的下标。
        BLEND_NAMES.forEach((name, i) => {
            expect(parseBlendState(name)).toBe(i);
        });
        // 大小写敏感：小写不认。
        expect(parseBlendState('normal')).toBeNull();
        expect(parseBlendState('ADD')).toBeNull();
        // 完全不认识。
        expect(parseBlendState('Nope')).toBeNull();
    });

    it('parses texture_alpha and vertex_color names', () => {
        // 逐项往返。
        TEX_ALPHA_NAMES.forEach((name, i) => expect(parseTexAlpha(name)).toBe(i));
        VERTEX_COLOR_NAMES.forEach((name, i) => expect(parseVertexColor(name)).toBe(i));
        // 非法名。
        expect(parseTexAlpha('Replace2')).toBeNull();
        expect(parseVertexColor('mul')).toBeNull();
    });

    it('keeps the blend factor table in the same order as the name table', () => {
        // 两张表必须同长同序（否则“名字对了、因子错了”）。
        expect(BLEND_FACTORS.length).toBe(BLEND_NAMES.length);
        // 每项都有合法的因子名与方程名。
        for (const f of BLEND_FACTORS) {
            expect(typeof f.src).toBe('string');
            expect(typeof f.dst).toBe('string');
            expect(['FUNC_ADD', 'FUNC_SUBTRACT', 'FUNC_REVERSE_SUBTRACT']).toContain(f.equation);
        }
    });

    it('exposes catalogs listing every name', () => {
        // 报错文本里的清单要包含全部名字。
        for (const n of BLEND_NAMES) expect(blendCatalog()).toContain(n);
        for (const n of TEX_ALPHA_NAMES) expect(texAlphaCatalog()).toContain(n);
        for (const n of VERTEX_COLOR_NAMES) expect(vertexColorCatalog()).toContain(n);
    });
});

describe('DrawState three-state', () => {
    it('starts unset and reports nothing', () => {
        // 新状态：四维都未设置。
        const st = new DrawState();
        expect(st.getBlend().set).toBe(false);
        expect(st.getTexAlpha().set).toBe(false);
        expect(st.getVertexColor().set).toBe(false);
        expect(st.getFog().set).toBe(false);
        expect(st.getShader().set).toBe(false);
        expect(st.getShaderParams().set).toBe(false);
        // 生效值取默认。
        expect(st.effectiveBlend()).toBe(0);
        expect(st.effectiveTexAlpha()).toBe(0);
        expect(st.effectiveVertexColor()).toBe(0);
        expect(st.effectiveFog().enabled).toBe(false);
        expect(st.effectiveShader()).toBe(0);
        // get_state 描述为空。
        expect(st.describe()).toEqual({});
    });

    it('distinguishes unset from explicitly set to the default', () => {
        // 显式设成 Normal（下标 0）。
        const st = new DrawState();
        st.setBlend(0);
        // get_state 要报告 blend（原生如此）。
        expect(st.getBlend()).toEqual({ set: true, value: 0 });
        expect(st.describe().blend).toBe('Normal');
        // reset 后回到未设置。
        st.resetBlend();
        expect(st.getBlend().set).toBe(false);
        expect(st.describe().blend).toBeUndefined();
    });

    it('is sticky: values survive until reset', () => {
        // 设值。
        const st = new DrawState();
        st.setBlend(1); // Add
        st.setTexAlpha(1); // Replace
        st.setVertexColor(3); // Alphablend
        // 再次读取仍生效（没有“帧末自动重置”）。
        expect(st.effectiveBlend()).toBe(1);
        expect(st.effectiveTexAlpha()).toBe(1);
        expect(st.effectiveVertexColor()).toBe(3);
        // resetAll 后回默认。
        st.resetAll();
        expect(st.effectiveBlend()).toBe(0);
        expect(st.effectiveTexAlpha()).toBe(0);
        expect(st.effectiveVertexColor()).toBe(0);
    });

    it('resetAll does not touch shader or shader_params', () => {
        // 设着色器与参数。
        const st = new DrawState();
        st.setShader(12345);
        st.setShaderParams([1, 2, 3, 4]);
        // resetAll。
        st.resetAll();
        // 仍保持设置（D81：原生 reset_state 只清四维）。
        expect(st.getShader()).toEqual({ set: true, value: 12345 });
        expect(st.getShaderParams()).toEqual({ set: true, value: [1, 2, 3, 4] });
        // resetShader 才清掉，并且连参数一起清（与原生一致）。
        st.resetShader();
        expect(st.getShader().set).toBe(false);
        expect(st.getShaderParams().set).toBe(false);
    });

    it('stores shader params as a copy', () => {
        // 传数组进去，之后改原数组不应影响状态。
        const st = new DrawState();
        const p: [number, number, number, number] = [0.1, 0.2, 0.3, 0.4];
        st.setShaderParams(p);
        p[0] = 9;
        expect(st.getShaderParams().value[0]).toBeCloseTo(0.1);
    });
});

describe('DrawState fog', () => {
    it('has the native defaults', () => {
        // 默认：关闭、黑、0..1000、强度 1。
        const f = makeFog();
        expect(f).toEqual({ enabled: false, color: 0x000000, nearZ: 0, farZ: 1000, strength: 1 });
        // 两份默认值相等。
        expect(fogEquals(f, makeFog())).toBe(true);
    });

    it('compares every field', () => {
        // 基准。
        const a = makeFog();
        // 改任一个字段都不相等。
        expect(fogEquals(a, { ...a, enabled: true })).toBe(false);
        expect(fogEquals(a, { ...a, color: 0x112233 })).toBe(false);
        expect(fogEquals(a, { ...a, nearZ: 1 })).toBe(false);
        expect(fogEquals(a, { ...a, farZ: 1 })).toBe(false);
        expect(fogEquals(a, { ...a, strength: 0.5 })).toBe(false);
    });

    it('only appears in describe() when enabled', () => {
        // 设成关闭的雾。
        const st = new DrawState();
        st.setFog({ enabled: false, color: 0x112233, nearZ: 0, farZ: 10, strength: 1 });
        // get_state 不出现 fog（原生条件：get_fog && enabled）。
        expect(st.getFog().set).toBe(true);
        expect(st.describe().fog).toBeUndefined();
        // 打开后出现，且字段齐全。
        st.setFog({ enabled: true, color: 0x112233, nearZ: 0, farZ: 10, strength: 0.5 });
        expect(st.describe().fog).toEqual({ color: 0x112233, near: 0, far: 10, strength: 0.5 });
    });
});

describe('shaderUvInvSize', () => {
    it('uses the bounding box of the u/v values', () => {
        // 四边形 UV 从 (10,20) 到 (10+256, 20+96)：归一化倒数是 1/256、1/96。
        const inv = shaderUvInvSize([
            { u: 10, v: 20 },
            { u: 266, v: 20 },
            { u: 266, v: 116 },
            { u: 10, v: 116 },
        ]);
        expect(inv.invW).toBeCloseTo(1 / 256);
        expect(inv.invH).toBeCloseTo(1 / 96);
    });

    it('is independent of the texture size', () => {
        // 同一组 UV 在不同“纹理尺寸”下结果相同（函数根本不接收尺寸）。
        const verts = [
            { u: 0, v: 0 },
            { u: 64, v: 0 },
            { u: 64, v: 32 },
        ];
        const inv = shaderUvInvSize(verts);
        expect(inv.invW).toBeCloseTo(1 / 64);
        expect(inv.invH).toBeCloseTo(1 / 32);
    });

    it('falls back to 1 for degenerate input', () => {
        // 没有顶点。
        expect(shaderUvInvSize([])).toEqual({ invW: 1, invH: 1 });
        // 只有一个点（宽高都为 0）。
        expect(shaderUvInvSize([{ u: 5, v: 5 }])).toEqual({ invW: 1, invH: 1 });
        // 只有一条竖线（宽 0）。
        const inv = shaderUvInvSize([
            { u: 5, v: 0 },
            { u: 5, v: 10 },
        ]);
        expect(inv.invW).toBe(1);
        expect(inv.invH).toBeCloseTo(1 / 10);
    });
});
