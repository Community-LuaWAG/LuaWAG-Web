// =============================================================================
//  tests/pixels.test.ts
//
//  像素块拷贝（src/image/image-registry.ts 的 blitPixels）的单元测试。
//
//  【测试什么】
//    · 把 w×h 的 RGBA8 块写进大图的 (x,y)
//    · 尺寸不匹配 / 越界 ⇒ false 且不写半截
//    · 行距与坐标换算（dstW 与 w 不同）
// =============================================================================

import { describe, expect, it } from 'vitest';
import { blitPixels } from '../src/image/image-registry';

describe('blitPixels', () => {
    it('writes a block into the destination at (x, y)', () => {
        // 4×4 目标、2×2 源。
        const dst = new Uint8Array(4 * 4 * 4);
        const src = new Uint8Array(2 * 2 * 4);
        // 填源：每个像素一个可辨识的值。
        for (let i = 0; i < 4; i++) {
            src[i * 4] = i + 1;
        }
        // 写到 (1, 1)。
        expect(blitPixels(dst, 4, 1, 1, 2, 2, src)).toBe(true);
        // 目标 (1,1) 像素 = 源第 0 个像素（值 1）。
        expect(dst[(1 * 4 + 1) * 4]).toBe(1);
        // 目标 (2,1) = 源第 1 个像素（值 2）。
        expect(dst[(1 * 4 + 2) * 4]).toBe(2);
        // 目标 (1,2) = 源第 2 个像素（值 3）。
        expect(dst[(2 * 4 + 1) * 4]).toBe(3);
        // 目标 (2,2) = 源第 3 个像素（值 4）。
        expect(dst[(2 * 4 + 2) * 4]).toBe(4);
        // 没写的区域保持 0。
        expect(dst[0]).toBe(0);
        expect(dst[(3 * 4 + 3) * 4]).toBe(0);
    });

    it('handles a block wider than one row of the source', () => {
        // 6×2 目标、3×2 源：dstW 与 w 不同，验证行距换算。
        const dst = new Uint8Array(6 * 2 * 4);
        const src = new Uint8Array(3 * 2 * 4);
        // 源像素按行编号。
        for (let i = 0; i < 6; i++) {
            src[i * 4] = i + 1;
        }
        // 写到 (2, 0)。
        expect(blitPixels(dst, 6, 2, 0, 3, 2, src)).toBe(true);
        // 第一行：目标 (2,0)..(4,0) = 1,2,3。
        expect(dst[(0 * 6 + 2) * 4]).toBe(1);
        expect(dst[(0 * 6 + 3) * 4]).toBe(2);
        expect(dst[(0 * 6 + 4) * 4]).toBe(3);
        // 第二行：目标 (2,1)..(4,1) = 4,5,6。
        expect(dst[(1 * 6 + 2) * 4]).toBe(4);
        expect(dst[(1 * 6 + 3) * 4]).toBe(5);
        expect(dst[(1 * 6 + 4) * 4]).toBe(6);
        // 行首（x=0,1）没写。
        expect(dst[0]).toBe(0);
        expect(dst[(0 * 6 + 1) * 4]).toBe(0);
    });

    it('rejects mismatched sizes without partial writes', () => {
        const dst = new Uint8Array(4 * 4 * 4);
        // 源长度不对。
        expect(blitPixels(dst, 4, 0, 0, 2, 2, new Uint8Array(3))).toBe(false);
        // 宽高为 0 / 负数。
        expect(blitPixels(dst, 4, 0, 0, 0, 2, new Uint8Array(0))).toBe(false);
        expect(blitPixels(dst, 4, 0, 0, -1, 2, new Uint8Array(8))).toBe(false);
        // 越界（x+w > dstW）。
        expect(blitPixels(dst, 4, 3, 0, 2, 2, new Uint8Array(16))).toBe(false);
        // 越界（y+h 超出目标行数）。
        expect(blitPixels(dst, 4, 0, 3, 2, 2, new Uint8Array(16))).toBe(false);
        // 负坐标。
        expect(blitPixels(dst, 4, -1, 0, 2, 2, new Uint8Array(16))).toBe(false);
        // 目标没有被写入。
        expect(dst.every((b) => b === 0)).toBe(true);
    });

    it('is a no-op for a zero-area source', () => {
        const dst = new Uint8Array(4 * 4 * 4);
        // 0 宽：返回 false，不写。
        expect(blitPixels(dst, 4, 0, 0, 0, 0, new Uint8Array(0))).toBe(false);
        expect(dst.every((b) => b === 0)).toBe(true);
    });
});
