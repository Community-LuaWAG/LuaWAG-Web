// =============================================================================
//  third_party/stb-truetype-wasm/decoder.c
//
//  同步字体栅格化器的 WASM 外壳（stb_truetype）。
//
//  【为什么需要它】`wag.font.load_ttf` 在 Lua 里是同步调用，而浏览器没有
//    同步的字体栅格化接口。stb_truetype 编成独立 WASM 后，JS 侧可以同步
//    取得“字形位图 + 度量”。
//
//  【句柄与图集】本模块不管理字体句柄与图集页：它只接受“字体字节 + 像素高度”，
//    在内部缓存 stbtt_fontinfo，对外提供：
//      · font_load：登记一份字体（按字节缓冲），返回内部槽位
//      · font_glyph：栅格化一个码点，返回位图指针与度量
//      · font_metrics：取字体度量
//      · font_has_glyph：是否有这个字
//      · font_unload：释放一份字体
// =============================================================================

#define STB_TRUETYPE_IMPLEMENTATION
#include "stb_truetype.h"

#include <stdlib.h>
#include <string.h>

// -----------------------------------------------------------------------------
//  字体槽位（本模块内部的轻量缓存）
// -----------------------------------------------------------------------------

// 最多同时登记多少份字体（与原生 kMaxFonts 同量级；第一版取 64）。
#define MAX_FONTS 64

/// 一份已登记的字体。
typedef struct font_slot {
    // 字体字节（模块自己持有一份拷贝）。
    unsigned char* bytes;
    // 字节数。
    int size;
    // 像素高度（ScaleForPixelHeight 口径）。
    double pixel_size;
    // stb 的字体信息（内含指向 bytes 的指针，所以 bytes 必须常驻）。
    stbtt_fontinfo info;
    // 是否在用。
    int used;
    // 生成序号（每次登记递增，用于发现槽位被复用）。
    int gen;
} font_slot;

// 槽位表。
static font_slot g_fonts[MAX_FONTS];

// 生成序号计数。
static int g_gen = 0;

// 最近一次失败的原因。
static const char* g_error = "";

/// 取最近一次失败原因。
const char* font_last_error(void) {
    // 返回静态字符串。
    return g_error;
}

/// 登记一份字体字节，返回槽位（-1 失败）。
///
/// @param data  字体文件字节
/// @param len   字节数
/// @param pixel_size 像素高度（> 0）
/// @return 槽位下标；失败返回 -1
int font_load(const unsigned char* data, int len, double pixel_size) {
    // 参数检查。
    if (data == NULL || len <= 0 || !(pixel_size > 0.0)) {
        g_error = "font_load: 参数不合法";
        return -1;
    }
    // 找一个空槽位。
    int slot = -1;
    for (int i = 0; i < MAX_FONTS; ++i) {
        if (!g_fonts[i].used) {
            slot = i;
            break;
        }
    }
    // 没有空槽位。
    if (slot < 0) {
        g_error = "font_load: 字体槽位已满";
        return -1;
    }
    // 拷贝字节（stbtt 需要常驻的字节缓冲）。
    unsigned char* copy = (unsigned char*)malloc((size_t)len);
    if (copy == NULL) {
        g_error = "font_load: 内存不足";
        return -1;
    }
    memcpy(copy, data, (size_t)len);
    // 初始化字体信息。
    stbtt_fontinfo info;
    int offset = stbtt_GetFontOffsetForIndex(copy, 0);
    if (offset < 0 || !stbtt_InitFont(&info, copy, offset)) {
        free(copy);
        g_error = "font_load: 字体格式不被接受";
        return -1;
    }
    // 写槽位。
    font_slot* s = &g_fonts[slot];
    s->bytes = copy;
    s->size = len;
    s->pixel_size = pixel_size;
    s->info = info;
    s->used = 1;
    s->gen = ++g_gen;
    // 成功。
    return slot;
}

/// 取字体度量（ascent / descent / line_gap / num_glyphs；按像素高度缩放）。
///
/// @param slot 槽位
/// @param out_pixel_size 输出：像素高度
/// @param out_ascent     输出：ascent（像素）
/// @param out_descent    输出：descent（正数，像素）
/// @param out_line_gap   输出：line gap（像素）
/// @param out_num_glyphs 输出：字形数
/// @return 0 成功；非 0 失败
int font_metrics(int slot, double* out_pixel_size, double* out_ascent,
                 double* out_descent, double* out_line_gap, int* out_num_glyphs) {
    // 槽位检查。
    if (slot < 0 || slot >= MAX_FONTS || !g_fonts[slot].used) {
        g_error = "font_metrics: 槽位无效";
        return 1;
    }
    font_slot* s = &g_fonts[slot];
    // 缩放系数。
    float scale = stbtt_ScaleForPixelHeight(&s->info, (float)s->pixel_size);
    // 取纵向度量（字体单位）。
    int ascent = 0;
    int descent = 0;
    int line_gap = 0;
    stbtt_GetFontVMetrics(&s->info, &ascent, &descent, &line_gap);
    // 写输出（已缩放）。
    if (out_pixel_size != NULL) { *out_pixel_size = s->pixel_size; }
    if (out_ascent != NULL) { *out_ascent = (double)ascent * scale; }
    if (out_descent != NULL) { *out_descent = -(double)descent * scale; }
    if (out_line_gap != NULL) { *out_line_gap = (double)line_gap * scale; }
    if (out_num_glyphs != NULL) { *out_num_glyphs = s->info.numGlyphs; }
    // 成功。
    return 0;
}

/// 判断字体里有没有某个码点（= 不是 .notdef）。
int font_has_glyph(int slot, int codepoint) {
    // 槽位检查。
    if (slot < 0 || slot >= MAX_FONTS || !g_fonts[slot].used) {
        return 0;
    }
    // 查字形下标（0 = .notdef）。
    return stbtt_FindGlyphIndex(&g_fonts[slot].info, codepoint) != 0 ? 1 : 0;
}

/// 栅格化一个码点。
///
/// @param slot         槽位
/// @param codepoint    码点
/// @param out_w        输出：位图宽
/// @param out_h        输出：位图高
/// @param out_xoff     输出：x 偏移
/// @param out_yoff     输出：y 偏移
/// @param out_advance  输出：推进（像素）
/// @param out_missing  输出：是否缺字（1 = .notdef）
/// @return 位图缓冲指针（用 font_free_bitmap 释放；空格等无位图字形返回 NULL 且 out_w/out_h=0）
unsigned char* font_glyph(int slot, int codepoint, int* out_w, int* out_h,
                          int* out_xoff, int* out_yoff, double* out_advance,
                          int* out_missing) {
    // 槽位检查。
    if (slot < 0 || slot >= MAX_FONTS || !g_fonts[slot].used) {
        g_error = "font_glyph: 槽位无效";
        return NULL;
    }
    font_slot* s = &g_fonts[slot];
    // 字形下标（0 = 缺字）。
    int glyph_index = stbtt_FindGlyphIndex(&s->info, codepoint);
    int missing = glyph_index == 0 ? 1 : 0;
    // 缩放系数。
    float scale = stbtt_ScaleForPixelHeight(&s->info, (float)s->pixel_size);
    // 位图与偏移。
    int w = 0;
    int h = 0;
    int xoff = 0;
    int yoff = 0;
    unsigned char* bmp = stbtt_GetCodepointBitmap(&s->info, scale, scale, codepoint,
                                                  &w, &h, &xoff, &yoff);
    // 推进与左轴承。
    int adv = 0;
    int lsb = 0;
    if (missing) {
        // 缺字也用 .notdef 的推进（否则一行字会挤在一起）。
        stbtt_GetGlyphHMetrics(&s->info, 0, &adv, &lsb);
    } else {
        // 正常字形的推进。
        stbtt_GetCodepointHMetrics(&s->info, codepoint, &adv, &lsb);
    }
    // 写输出。
    if (out_w != NULL) { *out_w = w; }
    if (out_h != NULL) { *out_h = h; }
    if (out_xoff != NULL) { *out_xoff = xoff; }
    if (out_yoff != NULL) { *out_yoff = yoff; }
    if (out_advance != NULL) { *out_advance = (double)adv * scale; }
    if (out_missing != NULL) { *out_missing = missing; }
    // 无位图字形（空格等）：返回 NULL（w/h 都是 0）。
    if (bmp == NULL || w <= 0 || h <= 0) {
        if (bmp != NULL) {
            stbtt_FreeBitmap(bmp, NULL);
        }
        return NULL;
    }
    // 返回位图（8 位覆盖率）。
    return bmp;
}

/// 释放 font_glyph 返回的位图。
void font_free_bitmap(unsigned char* bmp) {
    // 用 stb 的释放函数。
    if (bmp != NULL) {
        stbtt_FreeBitmap(bmp, NULL);
    }
}

/// 卸载一份字体（释放字节缓冲与槽位）。
void font_unload(int slot) {
    // 槽位检查。
    if (slot < 0 || slot >= MAX_FONTS || !g_fonts[slot].used) {
        return;
    }
    // 释放字节并清槽位。
    free(g_fonts[slot].bytes);
    g_fonts[slot].bytes = NULL;
    g_fonts[slot].size = 0;
    g_fonts[slot].used = 0;
    g_fonts[slot].gen = 0;
}
