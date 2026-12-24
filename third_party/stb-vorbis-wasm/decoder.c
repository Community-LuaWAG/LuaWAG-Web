// =============================================================================
//  third_party/stb-vorbis-wasm/decoder.c
//
//  同步 OGG Vorbis 解码器的 WASM 外壳。
//
//  【为什么需要它】
//    浏览器自带的 `decodeAudioData` 是异步的，而 `wag.audio.load` 在 Lua 里
//    是同步调用（D12：异步只发生在 JS 编排层）。这里把 stb_vorbis 编成
//    独立的 WASM 模块，提供纯 C 的同步入口，由 JS 侧分配内存后调用。
//
//  【为什么用独立 WASM 而不是编进 wasmoon】
//    wasmoon 的 dist 是 vendored 的上游产物，我们不改它的源码；把解码器
//    单独编一个 .wasm 既保持 wasmoon 干净，也方便以后换解码器。
//
//  【接口形状】全部是“查长度 → 分配 → 解码”两步，内存由 JS 侧用 malloc
//    分配、解码后读取、再 free。错误通过返回负值表示，不抛异常。
// =============================================================================

#include <stdlib.h>
#include <string.h>

// 只包含 stb_vorbis 的声明（实现由本文件单独编译）。
#include "stb_vorbis.c"

// -----------------------------------------------------------------------------
//  全局错误码（最近一次失败的说明由 error_code 暴露）
// -----------------------------------------------------------------------------

// 最近一次解码失败的 stb_vorbis 错误码。
static int g_last_error = 0;

/// 最近一次失败的错误码（stb_vorbis 的 error 枚举值）。
int wv_last_error(void) {
    // 返回最近一次失败的错误码。
    return g_last_error;
}

/// 探测一段 OGG 数据的声道数、采样率与总帧数。
///
/// @param data  OGG 数据指针
/// @param len   字节数
/// @param out_channels 输出：声道数（失败时不写）
/// @param out_rate     输出：采样率（失败时不写）
/// @param out_frames   输出：总采样帧数（失败时不写）
/// @return 0 成功；非 0 为 stb_vorbis 错误码
int wv_probe(const unsigned char* data, int len, int* out_channels, int* out_rate,
             int* out_frames) {
    // 错误码。
    int err = 0;
    // 从内存打开流（不保留数据所有权：数据由调用方持有到解码结束）。
    stb_vorbis* v = stb_vorbis_open_memory(data, len, &err, NULL);
    // 打不开：记录错误码并返回。
    if (v == NULL) {
        g_last_error = err;
        return err == 0 ? -1 : err;
    }
    // 取流信息。
    const stb_vorbis_info info = stb_vorbis_get_info(v);
    // 取总帧数（头里声明的长度，偶尔不准；以实际解码结果为准）。
    const unsigned int frames = stb_vorbis_stream_length_in_samples(v);
    // 写声道数、采样率与总帧数。
    if (out_channels != NULL) { *out_channels = info.channels; }
    if (out_rate != NULL) { *out_rate = info.sample_rate; }
    if (out_frames != NULL) { *out_frames = (int)frames; }
    // 关闭流（探测不保留任何资源）。
    stb_vorbis_close(v);
    // 成功。
    return 0;
}

/// 解码整段 OGG 为交错 s16。
///
/// @param data      OGG 数据指针
/// @param len       字节数
/// @param out_shorts 输出：交错 s16 缓冲区（调用方按需分配）
/// @param max_shorts 缓冲区可容纳的 s16 个数
/// @param out_frames 输出：实际解出的采样帧数
/// @param out_channels 输出：声道数
/// @param out_rate     输出：采样率
/// @return 0 成功；负数为错误
int wv_decode(const unsigned char* data, int len, short* out_shorts, int max_shorts,
              int* out_frames, int* out_channels, int* out_rate) {
    // 错误码。
    int err = 0;
    // 打开内存流。
    stb_vorbis* v = stb_vorbis_open_memory(data, len, &err, NULL);
    // 打不开：记录错误。
    if (v == NULL) {
        g_last_error = err;
        return err == 0 ? -1 : err;
    }
    // 取流信息。
    const stb_vorbis_info info = stb_vorbis_get_info(v);
    // 写声道数与采样率。
    if (out_channels != NULL) { *out_channels = info.channels; }
    if (out_rate != NULL) { *out_rate = info.sample_rate; }
    // 解出交错 s16（返回帧数）。
    const int got = stb_vorbis_get_samples_short_interleaved(v, info.channels, out_shorts, max_shorts);
    // 关闭流。
    stb_vorbis_close(v);
    // 解码失败（0 帧）：记录错误。
    if (got <= 0) {
        g_last_error = -2;
        return -2;
    }
    // 写实际帧数。
    if (out_frames != NULL) { *out_frames = got; }
    // 成功。
    return 0;
}
