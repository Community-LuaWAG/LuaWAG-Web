// =============================================================================
//  src/text/font-decoder.ts
//
//  同步字体栅格化（stb_truetype 的独立 WASM 模块）。
//
//  【为什么不用浏览器字体接口】浏览器没有同步的字体栅格化接口，而
//    `wag.font.load_ttf` / `wag.font.glyph` 在 Lua 里是同步调用（D12）。
//    stb_truetype 编成独立 WASM 后，JS 侧同步取“位图 + 度量”。
//
//  【初始化时机】与音频/图片解码器同一条：boot() 里 await create()，
//    此后所有调用同步。
//
//  【模块的边界】本文件只负责“字节 + 像素高度 → 字形位图与度量”；
//    字体句柄、图集页、字形缓存都在 `src/text/font.ts` 里。
// =============================================================================

/// stb_truetype 模块工厂（Emscripten ES6 默认导出）。
type FontModuleFactory = (options?: Record<string, unknown>) => Promise<FontModule>;

/// 我们用到的 stb_truetype 模块成员。
interface FontModule {
    /// 8 位堆视图。
    HEAPU8: Uint8Array;
    /// 32 位堆视图。
    HEAP32: Int32Array;
    /// 分配字节。
    _malloc(size: number): number;
    /// 释放字节。
    _free(ptr: number): void;
    /// 登记一份字体字节，返回槽位（-1 失败）。
    _font_load(data: number, len: number, pixelSize: number): number;
    /// 取字体度量。
    _font_metrics(
        slot: number,
        pixelSize: number,
        ascent: number,
        descent: number,
        lineGap: number,
        numGlyphs: number,
    ): number;
    /// 有没有这个字。
    _font_has_glyph(slot: number, codepoint: number): number;
    /// 栅格化一个码点（返回位图指针；无位图字形返回 0）。
    _font_glyph(
        slot: number,
        codepoint: number,
        w: number,
        h: number,
        xoff: number,
        yoff: number,
        advance: number,
        missing: number,
    ): number;
    /// 释放位图。
    _font_free_bitmap(bmp: number): void;
    /// 卸载一份字体。
    _font_unload(slot: number): void;
    /// 最近一次失败原因（C 字符串指针）。
    _font_last_error(): number;
    /// C 字符串转 JS 字符串。
    UTF8ToString(ptr: number): string;
}

/// 字形位图结果（8 位覆盖率）。
export interface GlyphBitmap {
    /// 位图宽（像素；0 = 无位图，例如空格）。
    w: number;
    /// 位图高。
    h: number;
    /// 位图缓冲指针（须用 freeGlyphBitmap 释放；0 = 无位图）。
    bitmap: number;
    /// x 偏移（相对笔位）。
    xoff: number;
    /// y 偏移（相对基线）。
    yoff: number;
    /// 推进（像素，已按像素高度缩放）。
    advance: number;
    /// 是否缺字（.notdef）。
    missing: boolean;
}

/// 字体度量（全部已按像素高度缩放）。
export interface FontMetrics {
    /// 像素高度。
    pixelSize: number;
    /// 上伸（像素）。
    ascent: number;
    /// 下伸（正数，像素）。
    descent: number;
    /// 行间距（像素）。
    lineGap: number;
    /// 行高 = ascent + descent + lineGap。
    lineHeight: number;
    /// 字形数。
    numGlyphs: number;
}

/// 同步字体栅格化器。
export class FontDecoder {
    /// 已初始化的 WASM 模块。
    private readonly mod: FontModule;

    /// 构造（私有：用 create 异步初始化）。
    private constructor(mod: FontModule) {
        // 保存模块。
        this.mod = mod;
    }

    /// 异步初始化：加载并实例化字体模块 WASM。
    static async create(moduleUrl: string): Promise<FontDecoder> {
        // 动态导入模块工厂。
        const factory = (await import(/* @vite-ignore */ moduleUrl)) as { default: FontModuleFactory };
        // 实例化（SINGLE_FILE：WASM 内嵌）。
        const mod = await factory.default({});
        // 包装。
        return new FontDecoder(mod);
    }

    /// 从 WASM 内存读一个 double（模块没有导出 HEAPF64）。
    ///
    /// 【为什么用 DataView】Emscripten 的堆视图默认只导出 HEAPU8/HEAP32；
    ///   double 用 `HEAPU8.buffer` 上的 DataView 按小端读（wasm 是小端）。
    private readF64(ptr: number): number {
        // 取堆的 ArrayBuffer。
        const buf = this.mod.HEAPU8.buffer;
        // 用 DataView 读 double（小端）。
        return new DataView(buf).getFloat64(ptr, true);
    }

    /// 登记一份字体字节，返回内部槽位（-1 失败）。
    ///
    /// 【调用方负责】把字节拷贝进模块内存；本方法内部完成分配与释放。
    load(bytes: Uint8Array, pixelSize: number): number {
        // 模块。
        const m = this.mod;
        // 分配输入缓冲区。
        const ptr = m._malloc(Math.max(1, bytes.length));
        try {
            // 拷贝字节。
            m.HEAPU8.set(bytes, ptr);
            // 登记（模块自己再拷一份，所以这里用完即可释放）。
            const slot = m._font_load(ptr, bytes.length, pixelSize);
            // 失败：抛带原因的错（调用方映射成 L3）。
            if (slot < 0) {
                throw new Error(`字体格式不被接受（${m.UTF8ToString(m._font_last_error())}）`);
            }
            // 返回槽位。
            return slot;
        } finally {
            // 释放输入缓冲。
            m._free(ptr);
        }
    }

    /// 取字体度量。
    metrics(slot: number): FontMetrics {
        // 模块。
        const m = this.mod;
        // 五个输出槽：四个 double + 一个 int。
        const ps = m._malloc(8);
        const asc = m._malloc(8);
        const desc = m._malloc(8);
        const gap = m._malloc(8);
        const num = m._malloc(4);
        try {
            // 调用（非 0 = 失败）。
            const rc = m._font_metrics(slot, ps, asc, desc, gap, num);
            // 失败：抛错。
            if (rc !== 0) {
                throw new Error(`字体度量失败（${m.UTF8ToString(m._font_last_error())}）`);
            }
            // 读结果。
            const pixelSize = this.readF64(ps);
            const ascent = this.readF64(asc);
            const descent = this.readF64(desc);
            const lineGap = this.readF64(gap);
            const numGlyphs = m.HEAP32[num >> 2]!;
            // 返回（行高按原生公式：ascent + descent + line_gap）。
            return {
                pixelSize,
                ascent,
                descent,
                lineGap,
                lineHeight: ascent + descent + lineGap,
                numGlyphs,
            };
        } finally {
            // 释放输出槽。
            m._free(ps);
            m._free(asc);
            m._free(desc);
            m._free(gap);
            m._free(num);
        }
    }

    /// 判断字体里有没有某个码点。
    hasGlyph(slot: number, codepoint: number): boolean {
        // 转给模块（返回 1/0）。
        return this.mod._font_has_glyph(slot, codepoint) !== 0;
    }

    /// 栅格化一个码点。
    ///
    /// 【返回】位图指针与度量；调用方必须用 `freeGlyphBitmap` 释放位图。
    glyph(slot: number, codepoint: number): GlyphBitmap {
        // 模块。
        const m = this.mod;
        // 输出槽：w/h/xoff/yoff（int）、advance（double）、missing（int）。
        const wp = m._malloc(4);
        const hp = m._malloc(4);
        const xp = m._malloc(4);
        const yp = m._malloc(4);
        const advp = m._malloc(8);
        const missp = m._malloc(4);
        try {
            // 调用。
            const bmp = m._font_glyph(slot, codepoint, wp, hp, xp, yp, advp, missp);
            // 读结果。
            return {
                w: m.HEAP32[wp >> 2]!,
                h: m.HEAP32[hp >> 2]!,
                bitmap: bmp,
                xoff: m.HEAP32[xp >> 2]!,
                yoff: m.HEAP32[yp >> 2]!,
                advance: this.readF64(advp),
                missing: m.HEAP32[missp >> 2]! !== 0,
            };
        } finally {
            // 释放输出槽。
            m._free(wp);
            m._free(hp);
            m._free(xp);
            m._free(yp);
            m._free(advp);
            m._free(missp);
        }
    }

    /// 读位图的像素（8 位覆盖率）。
    readBitmap(bitmap: number, w: number, h: number): Uint8Array {
        // 拷贝一份（模块内存会被后续调用复用）。
        const out = new Uint8Array(w * h);
        out.set(this.mod.HEAPU8.subarray(bitmap, bitmap + w * h));
        return out;
    }

    /// 释放位图。
    freeGlyphBitmap(bitmap: number): void {
        // 转给模块。
        if (bitmap !== 0) {
            this.mod._font_free_bitmap(bitmap);
        }
    }

    /// 卸载一份字体（释放模块里的字节缓冲）。
    unload(slot: number): void {
        // 转给模块。
        this.mod._font_unload(slot);
    }
}
