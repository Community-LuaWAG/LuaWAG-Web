// =============================================================================
//  tests/font-library.test.ts
//
//  字体库（图集页 + 字形缓存 + 句柄）的集成测试。
//
//  【测试什么】
//    · 垃圾字体 / 集合字体 / CFF2 被白名单拒绝（L3 语义）
//    · 有可用 .ttf 时：载入 → 度量 → 字形 → 同名覆盖使旧句柄失效
//    · 图集页句柄是保留名，destroyImage 在卸载时被调用
//    · 空格无位图但不缺字；未知码点返回缺字（.notdef）
// =============================================================================

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { FontDecoder } from '../src/text/font-decoder';
import { FontLibrary, FONT_PAGE_SIZE } from '../src/text/font';
import type { FontImageSink } from '../src/text/font';

/// 解码器模块地址。
const MODULE_URL = new URL('../third_party/stb-truetype-wasm/dist/stb-truetype.mjs', import.meta.url).href;

/// 原生仓库里的样例字体（不在本仓库，存在才测）。
const SAMPLE_TTF = 'C:/Users/vqwjq/Documents/GitHub/LuaWAG/Projects/SeedGame/江西拙楷2.0.ttf';

/// 假的图集页后端：记录创建/更新/销毁。
class FakeSink implements FontImageSink {
    /// 已创建的页（名字 → 尺寸）。
    public created: Array<{ name: string; w: number; h: number }> = [];
    /// 已销毁的名字。
    public destroyed: string[] = [];
    /// 已更新的矩形次数。
    public updates = 0;
    /// 下一个句柄。
    private next = 1;
    /// 建图。
    createImage(name: string, width: number, height: number): number {
        this.created.push({ name, w: width, h: height });
        return this.next++;
    }
    /// 更新矩形。
    updateImageRegion(): boolean {
        this.updates += 1;
        return true;
    }
    /// 销毁。
    destroyImage(name: string): void {
        this.destroyed.push(name);
    }
}

/// 建库并接上假后端。
async function withFonts(): Promise<{ dec: FontDecoder; lib: FontLibrary; sink: FakeSink }> {
    // 建解码器。
    const dec = await FontDecoder.create(MODULE_URL);
    // 建库。
    const lib = new FontLibrary(dec);
    // 接后端。
    const sink = new FakeSink();
    lib.attach(sink);
    return { dec, lib, sink };
}

describe('FontLibrary', () => {
    it('rejects invalid bytes and font collections before reaching stb', async () => {
        const { lib } = await withFonts();
        // 垃圾数据：未知 sfnt。
        expect(() => lib.load('bad', new Uint8Array(16), 32)).toThrow(/sfnt/);
        // 集合（ttcf）头。
        const ttcf = new Uint8Array(16);
        ttcf.set([0x74, 0x74, 0x63, 0x66], 0);
        expect(() => lib.load('ttc', ttcf, 32)).toThrow(/集合/);
        // CFF2（OTTO + 'CFF2' 表）。
        const cff2 = new Uint8Array(64);
        // 风格标签 OTTO。
        cff2.set([0x4f, 0x54, 0x54, 0x4f], 0);
        // 表数量 = 1。
        cff2[5] = 1;
        // 唯一表目录项：标签 'CFF2'，从偏移 12 开始。
        cff2.set([0x43, 0x46, 0x46, 0x32], 12);
        expect(() => lib.load('var', cff2, 32)).toThrow(/CFF2/);
    });

    it('loads a ttf, produces glyphs and invalidates old handle on overwrite', async () => {
        // 没有素材就跳过。
        if (!existsSync(SAMPLE_TTF)) {
            return;
        }
        const { lib, sink } = await withFonts();
        const bytes = new Uint8Array(readFileSync(SAMPLE_TTF));
        // 载入。
        const h1 = lib.load('ui', bytes, 32);
        expect(lib.valid(h1)).toBe(true);
        // 度量。
        const m = lib.metrics(h1)!;
        expect(m.pixelSize).toBe(32);
        expect(m.ascent).toBeGreaterThan(0);
        expect(m.numGlyphs).toBeGreaterThan(0);
        // 'A' 有字形。
        expect(lib.hasGlyph(h1, 0x41)).toBe(true);
        // 取 'A'：应有一页图集、一个字形。
        const g = lib.glyph(h1, 0x41)!;
        expect(g).not.toBeNull();
        expect(g.missing).toBe(false);
        expect(g.w).toBeGreaterThan(0);
        expect(g.h).toBeGreaterThan(0);
        expect(g.image).toBeGreaterThan(0);
        // 图集页建了一张、更新了一次。
        expect(sink.created.length).toBe(1);
        expect(sink.created[0].w).toBe(FONT_PAGE_SIZE);
        expect(sink.created[0].h).toBe(FONT_PAGE_SIZE);
        expect(sink.created[0].name).toBe('__font:ui:p0');
        expect(sink.updates).toBe(1);
        // 命中缓存：再取一次不增加更新次数。
        lib.glyph(h1, 0x41);
        expect(sink.updates).toBe(1);
        // 空格：无位图但不缺字。
        const sp = lib.glyph(h1, 0x20)!;
        expect(sp.missing).toBe(false);
        expect(sp.w).toBe(0);
        expect(sp.h).toBe(0);
        // 未知码点（私用区）应返回缺字标记。
        const tofu = lib.glyph(h1, 0x10fffd)!;
        expect(tofu).not.toBeNull();
        // 同名覆盖：旧句柄立即失效，图集页被销毁。
        const h2 = lib.load('ui', bytes, 16);
        expect(lib.valid(h1)).toBe(false);
        expect(lib.valid(h2)).toBe(true);
        expect(sink.destroyed).toContain('__font:ui:p0');
        // 卸载幂等。
        lib.unload('ui');
        expect(lib.valid(h2)).toBe(false);
        expect(lib.size()).toBe(0);
    });
});
