// =============================================================================
//  tests/image-decoder.test.ts
//
//  图片解码器的集成测试（Node 下跑 stb_image 的独立 WASM）。
//
//  【测试什么】
//    · 合法 BMP（24 位）能同步解出宽高与 RGBA 像素
//    · 坏数据报“打不开 / 解码失败”
//    · 像素顺序：左上角是第一个像素（stb 的输出约定）
// =============================================================================

import { describe, expect, it } from 'vitest';
import { ImageDecoder } from '../src/image/image-decoder';

/// 解码器模块地址（file URL 供动态导入）。
const MODULE_URL = new URL('../third_party/stb-image-wasm/dist/stb-image.mjs', import.meta.url).href;

/// 构造一个 2×2 的 24 位 BMP（自下而上存行，BGR 顺序）。
///
/// 像素（自上而下）：
///   (0,0) 红   (1,0) 绿
///   (0,1) 蓝   (1,1) 白
function makeBmp(): Uint8Array {
    // 每行 2 像素 × 3 字节 = 6，补到 4 的倍数 = 8。
    const rowSize = 8;
    // 像素数据 2 行。
    const pixelBytes = rowSize * 2;
    // 文件头 14 + 信息头 40 + 像素。
    const total = 54 + pixelBytes;
    // 缓冲与视图。
    const buf = new ArrayBuffer(total);
    const b = new Uint8Array(buf);
    const dv = new DataView(buf);
    // 文件头："BM"。
    b[0] = 0x42;
    b[1] = 0x4d;
    // 文件大小。
    dv.setUint32(2, total, true);
    // 像素数据偏移。
    dv.setUint32(10, 54, true);
    // 信息头大小。
    dv.setUint32(14, 40, true);
    // 宽、高（正数 = 自下而上）。
    dv.setInt32(18, 2, true);
    dv.setInt32(22, 2, true);
    // 平面数。
    dv.setUint16(26, 1, true);
    // 每像素位数。
    dv.setUint16(28, 24, true);
    // 不压缩。
    dv.setUint32(30, 0, true);
    // 像素数据大小。
    dv.setUint32(34, pixelBytes, true);
    // 写一行像素（BGR）：offset 是行首。
    const setPixel = (offset: number, r: number, g: number, bl: number): void => {
        b[offset] = bl;
        b[offset + 1] = g;
        b[offset + 2] = r;
    };
    // BMP 第一行是图片的最下面一行：蓝、白。
    setPixel(54, 0, 0, 255);
    setPixel(54 + 3, 255, 255, 255);
    // 第二行是图片的最上面一行：红、绿。
    setPixel(54 + rowSize, 255, 0, 0);
    setPixel(54 + rowSize + 3, 0, 255, 0);
    // 返回。
    return b;
}

describe('ImageDecoder', () => {
    it('rejects invalid data', async () => {
        // 建解码器。
        const dec = await ImageDecoder.create(MODULE_URL);
        // 垃圾数据。
        expect(() => dec.decode(new Uint8Array([1, 2, 3, 4, 5]))).toThrow(/图片/);
    });

    it('decodes a 2x2 BMP into RGBA pixels', async () => {
        // 建解码器并解码。
        const dec = await ImageDecoder.create(MODULE_URL);
        const out = dec.decode(makeBmp());
        // 尺寸。
        expect(out.width).toBe(2);
        expect(out.height).toBe(2);
        // 像素总数 = 宽 × 高 × 4。
        expect(out.pixels.length).toBe(16);
        // 左上角是红色（stb 输出自上而下）。
        expect(Array.from(out.pixels.slice(0, 4))).toEqual([255, 0, 0, 255]);
        // 右上角是绿色。
        expect(Array.from(out.pixels.slice(4, 8))).toEqual([0, 255, 0, 255]);
        // 左下角是蓝色。
        expect(Array.from(out.pixels.slice(8, 12))).toEqual([0, 0, 255, 255]);
        // 右下角是白色。
        expect(Array.from(out.pixels.slice(12, 16))).toEqual([255, 255, 255, 255]);
    });
});
