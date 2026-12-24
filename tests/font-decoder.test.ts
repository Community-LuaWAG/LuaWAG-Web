// =============================================================================
//  tests/font-decoder.test.ts
//
//  字体栅格化器的集成测试（Node 下跑 stb_truetype 的独立 WASM）。
//
//  【测试什么】
//    · 垃圾数据报“字体格式不被接受”
//    · 有可用的 .ttf 素材时能同步取度量、判定 has_glyph、栅格化 ASCII
//    · 空格没有位图（w/h = 0）但不是缺字
// =============================================================================

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { FontDecoder } from '../src/text/font-decoder';

/// 解码器模块地址（file URL 供动态导入）。
const MODULE_URL = new URL('../third_party/stb-truetype-wasm/dist/stb-truetype.mjs', import.meta.url).href;

/// 原生仓库里的样例字体（不在本仓库，存在才测）。
const SAMPLE_TTF = 'C:/Users/vqwjq/Documents/GitHub/LuaWAG/Projects/SeedGame/江西拙楷2.0.ttf';

describe('FontDecoder', () => {
    it('rejects invalid font bytes', async () => {
        // 建解码器。
        const dec = await FontDecoder.create(MODULE_URL);
        // 垃圾数据。
        expect(() => dec.load(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), 32)).toThrow(/字体/);
    });

    it('loads a ttf, reads metrics and rasterizes ASCII when available', async () => {
        // 没有素材就跳过（这是原生仓库的文件，不是本仓库的依赖）。
        if (!existsSync(SAMPLE_TTF)) {
            return;
        }
        // 建解码器并登记字体。
        const dec = await FontDecoder.create(MODULE_URL);
        const bytes = new Uint8Array(readFileSync(SAMPLE_TTF));
        const slot = dec.load(bytes, 32);
        // 度量：像素高度与字形数都应合理。
        const m = dec.metrics(slot);
        expect(m.pixelSize).toBe(32);
        expect(m.ascent).toBeGreaterThan(0);
        expect(m.descent).toBeGreaterThanOrEqual(0);
        expect(m.numGlyphs).toBeGreaterThan(0);
        expect(m.lineHeight).toBeCloseTo(m.ascent + m.descent + m.lineGap, 6);
        // 'A' 应该有字形。
        expect(dec.hasGlyph(slot, 0x41)).toBe(true);
        // 栅格化 'A'。
        const g = dec.glyph(slot, 0x41);
        try {
            expect(g.missing).toBe(false);
            expect(g.w).toBeGreaterThan(0);
            expect(g.h).toBeGreaterThan(0);
            expect(g.advance).toBeGreaterThan(0);
            // 位图大小 = 宽 × 高。
            const pixels = dec.readBitmap(g.bitmap, g.w, g.h);
            expect(pixels.length).toBe(g.w * g.h);
        } finally {
            // 释放位图。
            dec.freeGlyphBitmap(g.bitmap);
        }
        // 空格：没有位图，但不是缺字。
        const space = dec.glyph(slot, 0x20);
        expect(space.missing).toBe(false);
        expect(space.w).toBe(0);
        expect(space.h).toBe(0);
        expect(space.bitmap).toBe(0);
        expect(space.advance).toBeGreaterThan(0);
        // 卸载。
        dec.unload(slot);
    });
});
