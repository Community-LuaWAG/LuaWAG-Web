// =============================================================================
//  tools/make-test-assets.mjs
//
//  生成测试工程用的确定性 PNG 素材（不依赖任何外部图片库）。
//
//  【为什么自己编码 PNG】测试工程要入库，不能引用原生仓库里的素材（那有
//    单独的授权说明，而且不在本仓库里）。这里用 node:zlib 写一个最小的
//    PNG 编码器：RGBA8、每行 filter 0，足够生成棋盘 / 色块 / 字形图集。
//
//  【产物】
//    Projects/ImageTest/quadrants.png  64×64  四象限（红/绿/蓝/白）
//    Projects/ImageTest/sheet.png      64×32  两帧（左黄右品红，各带左上角小色块）
//    Projects/AtlasText/glyphs.png     256×96 16×6 的 16px 字形格
//
//  【用法】node tools/make-test-assets.mjs
// =============================================================================

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 仓库根 = 本文件上一级。
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

// -----------------------------------------------------------------------------
//  最小 PNG 编码器（RGBA8）
// -----------------------------------------------------------------------------

/// CRC32 表（PNG 每个 chunk 都要用）。
const CRC_TABLE = (() => {
    // 生成 256 项。
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        // 8 次移位（多项式 0xEDB88320）。
        for (let k = 0; k < 8; k++) {
            c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c >>> 0;
    }
    return table;
})();

/// 计算 CRC32。
function crc32(bytes) {
    // 初值全 1。
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
        c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

/// 组装一个 PNG chunk（长度 + 类型 + 数据 + CRC）。
function chunk(type, data) {
    // 类型 4 字节。
    const typeBytes = Buffer.from(type, 'ascii');
    // 数据。
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
    // 长度（大端）。
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length, 0);
    // CRC 覆盖类型 + 数据。
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBytes, body])), 0);
    // 拼起来。
    return Buffer.concat([len, typeBytes, body, crcBuf]);
}

/// 把 RGBA8 像素编码成 PNG。
/// @param width  宽
/// @param height 高
/// @param pixels Uint8Array（RGBA，自上而下）
function encodePng(width, height, pixels) {
    // PNG 签名。
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // IHDR：宽、高、8 位、RGBA、压缩 0、过滤 0、隔行 0。
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    // 原始扫描行：每行先一个 filter 字节 0，再是 RGBA。
    const raw = Buffer.alloc((width * 4 + 1) * height);
    for (let y = 0; y < height; y++) {
        const rowStart = y * (width * 4 + 1);
        // filter 0（None）。
        raw[rowStart] = 0;
        // 拷贝这一行像素。
        const src = y * width * 4;
        for (let i = 0; i < width * 4; i++) {
            raw[rowStart + 1 + i] = pixels[src + i];
        }
    }
    // IDAT：zlib 压缩。
    const idat = deflateSync(raw, { level: 9 });
    // 拼成 PNG。
    return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

// -----------------------------------------------------------------------------
//  画图小工具
// -----------------------------------------------------------------------------

/// 新建一张透明图。
function makeCanvas(width, height) {
    // RGBA8 全 0（透明黑）。
    return { width, height, pixels: new Uint8Array(width * height * 4) };
}

/// 填一个矩形（右/下不含）。
function fillRect(canvas, x0, y0, x1, y1, r, g, b, a = 255) {
    // 夹到画布范围。
    const xa = Math.max(0, Math.min(canvas.width, x0));
    const xb = Math.max(0, Math.min(canvas.width, x1));
    const ya = Math.max(0, Math.min(canvas.height, y0));
    const yb = Math.max(0, Math.min(canvas.height, y1));
    // 逐行写。
    for (let y = ya; y < yb; y++) {
        for (let x = xa; x < xb; x++) {
            const i = (y * canvas.width + x) * 4;
            canvas.pixels[i] = r;
            canvas.pixels[i + 1] = g;
            canvas.pixels[i + 2] = b;
            canvas.pixels[i + 3] = a;
        }
    }
}

/// 写盘（目录不存在则创建）。
function save(canvas, relativePath) {
    // 完整路径。
    const file = join(root, relativePath);
    // 建目录。
    mkdirSync(dirname(file), { recursive: true });
    // 写 PNG。
    writeFileSync(file, encodePng(canvas.width, canvas.height, canvas.pixels));
    // 打印。
    console.log(`wrote ${relativePath} (${canvas.width}x${canvas.height})`);
}

// -----------------------------------------------------------------------------
//  1) quadrants.png：四象限（验证 UV 原点 / y 翻转 / 镜像）
// -----------------------------------------------------------------------------

{
    // 64×64。
    const c = makeCanvas(64, 64);
    // 左上红、右上绿、左下青蓝、右下白。
    // 【为什么左下不用纯蓝】场景底色是哨兵蓝 (0,0,1)；纯蓝象限会与底色融在一起，
    //   截图上看不出“左下角到底画没画出来”。改用青蓝（0,128,255）便于核对。
    fillRect(c, 0, 0, 32, 32, 255, 0, 0);
    fillRect(c, 32, 0, 64, 32, 0, 255, 0);
    fillRect(c, 0, 32, 32, 64, 0, 128, 255);
    fillRect(c, 32, 32, 64, 64, 255, 255, 255);
    // 写盘。
    save(c, 'Projects/ImageTest/quadrants.png');
}

// -----------------------------------------------------------------------------
//  2) sheet.png：两帧（左黄右品红，各带左上角小色块）
// -----------------------------------------------------------------------------

{
    // 64×32。
    const c = makeCanvas(64, 32);
    // 左帧：黄底 + 红方块。
    fillRect(c, 0, 0, 32, 32, 255, 255, 0);
    fillRect(c, 2, 2, 10, 10, 255, 0, 0);
    // 右帧：品红底 + 蓝方块。
    fillRect(c, 32, 0, 64, 32, 255, 0, 255);
    fillRect(c, 34, 2, 42, 10, 0, 0, 255);
    // 写盘。
    save(c, 'Projects/ContainerTest/sheet.png');
}

// -----------------------------------------------------------------------------
//  3) glyphs.png：16×6 的 16px 字形格（ASCII 32..127）
// -----------------------------------------------------------------------------

{
    // 16 列 × 6 行，每格 16×16。
    const cols = 16;
    const rows = 6;
    const cell = 16;
    const c = makeCanvas(cols * cell, rows * cell);
    // 每个格子：深灰底 + 白色顶左小方块 + 按 (i%4) 画一条亮色边条。
    for (let i = 0; i < cols * rows; i++) {
        // 格子的左上角。
        const ox = (i % cols) * cell;
        const oy = Math.floor(i / cols) * cell;
        // 深灰底。
        fillRect(c, ox, oy, ox + cell, oy + cell, 40, 40, 40);
        // 白色顶左小方块（用来判断上下/左右翻转）。
        fillRect(c, ox + 2, oy + 2, ox + 6, oy + 6, 255, 255, 255);
        // 边条：0 上、1 右、2 下、3 左；颜色按行变化。
        const side = i % 4;
        const r = 255;
        const g = (i % 3) * 100;
        const b = 255 - (i % 3) * 100;
        if (side === 0) {
            fillRect(c, ox + 8, oy + 2, ox + 14, oy + 6, r, g, b);
        } else if (side === 1) {
            fillRect(c, ox + 10, oy + 6, ox + 14, oy + 14, r, g, b);
        } else if (side === 2) {
            fillRect(c, ox + 2, oy + 10, ox + 8, oy + 14, r, g, b);
        } else {
            fillRect(c, ox + 2, oy + 6, ox + 6, oy + 14, r, g, b);
        }
    }
    // 写盘。
    save(c, 'Projects/AtlasText/glyphs.png');
}

// -----------------------------------------------------------------------------
//  4) alpha.png：带透明度的四象限（验证 texture_alpha 两档与 alpha 混合）
// -----------------------------------------------------------------------------

{
    // 64×64。
    const c = makeCanvas(64, 64);
    // 左上：不透明红；右上：不透明绿；左下：全透明青蓝；右下：半透明白。
    // 【为什么需要它】字形图集每格 alpha 都是 255，区分不了 Normal 与 Replace；
    //   这张图里左下是 alpha=0、右下是 alpha=128 ⇒ 两档一眼可辨。
    fillRect(c, 0, 0, 32, 32, 255, 0, 0, 255);
    fillRect(c, 32, 0, 64, 32, 0, 255, 0, 255);
    fillRect(c, 0, 32, 32, 64, 0, 128, 255, 0);
    fillRect(c, 32, 32, 64, 64, 255, 255, 255, 128);
    // 写盘。
    save(c, 'Projects/ShaderTest/alpha.png');
}
