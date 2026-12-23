// =============================================================================
//  tests/space.test.ts
//
//  空间层（rect / viewport）的单元测试。
//
//  【测试什么】
//    · 坐标映射的 y 翻转（最容易写错的一行）
//    · letterbox 与 stretch 的适配
//    · 帧缓冲盒的取整与 y 翻转
//    · 逆变换的往返
// =============================================================================

import { describe, expect, it } from 'vitest';
import {
    applyX,
    applyY,
    fitInto,
    framebufferBoxFor,
    fromRects,
    makeRect,
    mapScale,
    parseStrategy,
    rectIsValid,
    unapplyX,
    unapplyY,
    Viewport,
} from '../src/space/rect';

/// fitInto。
describe('fitInto', () => {
    it('stretches to fill the destination', () => {
        // stretch：直接铺满，允许变形。
        const r = fitInto(1920, 1080, 800, 600, true);
        expect(r).toEqual({ l: 0, b: 0, w: 800, h: 600 });
    });

    it('letterboxes with equal side margins', () => {
        // 1920x1080 装进 800x600：等比缩放后上下留黑边（宽度先受限）。
        const r = fitInto(1920, 1080, 800, 600, false);
        // 缩放系数 = min(800/1920, 600/1080) = 0.4166...
        const w = 800;
        const h = 800 * (1080 / 1920);
        expect(r.w).toBeCloseTo(w, 6);
        expect(r.h).toBeCloseTo(h, 6);
        // 居中：左右为 0、上下边距相等。
        expect(r.l).toBeCloseTo(0, 6);
        expect(r.b).toBeCloseTo((600 - h) / 2, 6);
    });

    it('returns a degenerate box for non-positive sizes', () => {
        // 任一尺寸非正 ⇒ 退化矩形。
        expect(fitInto(0, 1080, 800, 600, false)).toEqual({ l: 0, b: 0, w: 0, h: 0 });
        expect(fitInto(1920, 1080, 0, 600, true)).toEqual({ l: 0, b: 0, w: 0, h: 0 });
    });
});

/// 映射与变换。
describe('mapScale and fromRects', () => {
    it('returns zero scale for a degenerate source', () => {
        // 源退化：返回零比例，避免除零。
        expect(mapScale(makeRect(0, 0, 0, 100), makeRect(0, 0, 100, 100))).toEqual({ x: 0, y: 0 });
    });

    it('flips y from logical (up) to window (down)', () => {
        // 逻辑 y=+540（上）应映到窗口 y=0（顶）。
        const src = makeRect(-960, -540, 1920, 1080);
        const dst = makeRect(0, 0, 1920, 1080);
        const t = fromRects(src, dst);
        // 顶部：逻辑 +540 → 窗口 0。
        expect(applyY(t, 0, 540)).toBeCloseTo(0, 6);
        // 底部：逻辑 -540 → 窗口 1080。
        expect(applyY(t, 0, -540)).toBeCloseTo(1080, 6);
        // 中心：逻辑 0 → 窗口 540。
        expect(applyY(t, 0, 0)).toBeCloseTo(540, 6);
    });

    it('round-trips through the inverse transform', () => {
        // 逻辑 → 目标 → 逻辑必须回到原值。
        const src = makeRect(-960, -540, 1920, 1080);
        const dst = makeRect(100, 50, 800, 450);
        const t = fromRects(src, dst);
        // 取一个任意逻辑点。
        const lx = 123.5;
        const ly = -77.25;
        // 正向再逆向。
        const wx = applyX(t, lx, ly);
        const wy = applyY(t, lx, ly);
        expect(unapplyX(t, wx)).toBeCloseTo(lx, 6);
        expect(unapplyY(t, wy)).toBeCloseTo(ly, 6);
    });
});

/// 帧缓冲盒。
describe('framebufferBoxFor', () => {
    it('flips y and rounds to the nearest integer', () => {
        // 输入是“窗口坐标里的视口盒”（左上原点）；1920x1080 铺满 ⇒ 整屏。
        const r = makeRect(0, 0, 1920, 1080);
        const b = framebufferBoxFor(r, 1920, 1080);
        expect(b.x).toBe(0);
        expect(b.y).toBe(0);
        expect(b.w).toBe(1920);
        expect(b.h).toBe(1080);
    });

    it('places a box at the top of the window at the bottom of the framebuffer', () => {
        // 窗口坐标里 y=0 是顶部 ⇒ 帧缓冲坐标里应是底部之上。
        const r = makeRect(860, 0, 200, 100);
        const b = framebufferBoxFor(r, 1920, 1080);
        // 公式：y = 1080 - (0 + 100) = 980。
        expect(b.x).toBe(860);
        expect(b.y).toBe(980);
        expect(b.w).toBe(200);
        expect(b.h).toBe(100);
    });
});

/// 视口。
describe('Viewport', () => {
    it('defaults to 1920x1080 letterbox with the origin at the center', () => {
        // 默认 render 以逻辑原点为中心。
        const v = new Viewport();
        expect(v.getRender()).toEqual({ l: -960, b: -540, w: 1920, h: 1080 });
        expect(v.getStrategy()).toBe('letterbox');
    });

    it('recomputes the transform for a letterboxed window', () => {
        // 窗口 800x600：letterbox 后屏幕矩形应等比且居中（宽度先受限）。
        const v = new Viewport();
        v.recompute(makeRect(0, 0, 800, 600));
        const vr = v.getViewportRect();
        // 缩放系数 = min(800/1920, 600/1080) = 0.4166... ⇒ 宽度铺满 800。
        expect(vr.w).toBeCloseTo(800, 6);
        expect(vr.h).toBeCloseTo(800 * (9 / 16), 6);
        // 垂直居中。
        expect(vr.b).toBeCloseTo((600 - vr.h) / 2, 6);
    });

    it('fills the whole window under stretch', () => {
        // stretch：屏幕矩形 = 整个窗口。
        const v = new Viewport();
        v.setStrategy('stretch');
        v.recompute(makeRect(0, 0, 800, 600));
        expect(v.getViewportRect()).toEqual({ l: 0, b: 0, w: 800, h: 600 });
    });

    it('parses strategy names case-sensitively', () => {
        // 只有两个精确名字合法。
        expect(parseStrategy('letterbox')).toBe('letterbox');
        expect(parseStrategy('stretch')).toBe('stretch');
        expect(parseStrategy('Stretch')).toBeNull();
        expect(parseStrategy('')).toBeNull();
    });

    it('treats zero width/height as invalid', () => {
        // 宽高必须都为正。
        expect(rectIsValid(makeRect(0, 0, 1, 1))).toBe(true);
        expect(rectIsValid(makeRect(0, 0, 0, 1))).toBe(false);
    });
});
