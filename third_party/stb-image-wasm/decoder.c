// =============================================================================
//  third_party/stb-image-wasm/decoder.c
//
//  同步图片解码器的 WASM 外壳（stb_image）。
//
//  【为什么需要它】浏览器自带的 `createImageBitmap` / `Image` 解码都是异步的，
//    而 `wag.image.load_from_file` 在 Lua 里是同步调用（D12）。stb_image 编成
//    独立 WASM 后，JS 侧用 `_malloc` / `_img_decode` 同步解出 RGBA8。
//
//  【输出格式】固定 RGBA8（4 字节/像素）。图片的帧表、锚点、句柄都不在这里，
//    本文件只负责“字节 → 宽、高、RGBA 像素”。
// =============================================================================

#define STB_IMAGE_IMPLEMENTATION
#include "stb_image.h"

#include <stdlib.h>

// 最近一次失败原因（stb_image 的失败原因字符串）。
static const char* g_last_error = NULL;

/// 最近一次失败的原因（UTF-8 字符串；成功时是上一次失败的原因）。
const char* img_last_error(void) {
    // 没有失败过就返回空串。
    return g_last_error != NULL ? g_last_error : "";
}

/// 探测一张图片的宽、高与原始通道数。
///
/// @param data    图片字节
/// @param len     字节数
/// @param out_w   输出：宽
/// @param out_h   输出：高
/// @param out_comp 输出：源通道数
/// @return 0 成功；非 0 失败
int img_probe(const unsigned char* data, int len, int* out_w, int* out_h, int* out_comp) {
    // 清掉旧错误。
    g_last_error = NULL;
    // 探测（只读头部，不解码像素）。
    int w = 0;
    int h = 0;
    int comp = 0;
    if (!stbi_info_from_memory(data, len, &w, &h, &comp)) {
        // 记下失败原因。
        g_last_error = stbi_failure_reason();
        return 1;
    }
    // 写输出。
    if (out_w != NULL) { *out_w = w; }
    if (out_h != NULL) { *out_h = h; }
    if (out_comp != NULL) { *out_comp = comp; }
    // 成功。
    return 0;
}

/// 解码一张图片为 RGBA8（4 字节/像素，自上而下）。
///
/// @param data      图片字节
/// @param len       字节数
/// @param out_w     输出：宽
/// @param out_h     输出：高
/// @return 像素缓冲指针（用 img_free 释放）；失败返回 NULL
unsigned char* img_decode_rgba(const unsigned char* data, int len, int* out_w, int* out_h) {
    // 清掉旧错误。
    g_last_error = NULL;
    // 强制 4 通道（RGBA）。
    int w = 0;
    int h = 0;
    unsigned char* pixels = stbi_load_from_memory(data, len, &w, &h, NULL, 4);
    // 失败：记原因并返回 NULL。
    if (pixels == NULL) {
        g_last_error = stbi_failure_reason();
        return NULL;
    }
    // 写输出。
    if (out_w != NULL) { *out_w = w; }
    if (out_h != NULL) { *out_h = h; }
    // 返回缓冲（由调用方用 img_free 释放）。
    return pixels;
}

/// 释放 img_decode_rgba 返回的缓冲。
void img_free(unsigned char* pixels) {
    // stbi 的释放函数（内部是 free）。
    stbi_image_free(pixels);
}
