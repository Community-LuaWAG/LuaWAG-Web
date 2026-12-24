// =============================================================================
//  src/audio/ogg.ts
//
//  OGG Vorbis 解码（同步，经 stb_vorbis 的独立 WASM 模块）。
//
//  【为什么单独一个 WASM 模块】
//    浏览器自带的 `decodeAudioData` 是异步的；`wag.audio.load` 是同步调用
//    （D12：异步只发生在 JS 编排层）。stb_vorbis 编成独立 WASM 后，
//    JS 侧用 `_malloc` / `_wv_probe` / `_wv_decode` 同步解出 PCM。
//
//  【初始化时机】WASM 实例的加载本身是异步的。boot() 是 async（D12 允许），
//    所以启动时先 await `OggDecoder.create(wasmUri)`，此后 `decode()` 同步。
//
//  【格式约定】与原版一致：只接受 44100 Hz / 2 声道；其余 L3（不重采样）。
// =============================================================================

import type { DecodedAudio } from './wav';
import { SAMPLE_RATE, CHANNELS } from './wav';

/// stb_vorbis 模块工厂（Emscripten ES6 默认导出）。
type VorbisModuleFactory = (options?: Record<string, unknown>) => Promise<VorbisModule>;

/// 我们用到的 stb_vorbis 模块成员。
interface VorbisModule {
    /// 堆视图。
    HEAPU8: Uint8Array;
    /// 16 位堆视图。
    HEAP16: Int16Array;
    /// 32 位堆视图。
    HEAP32: Int32Array;
    /// 分配字节。
    _malloc(size: number): number;
    /// 释放字节。
    _free(ptr: number): void;
    /// 探测声道 / 采样率 / 总帧数。
    _wv_probe(data: number, len: number, channels: number, rate: number, frames: number): number;
    /// 解码整段为交错 s16。
    _wv_decode(
        data: number,
        len: number,
        out: number,
        maxShorts: number,
        frames: number,
        channels: number,
        rate: number,
    ): number;
    /// 最近一次错误码。
    _wv_last_error(): number;
}

/// 同步 OGG 解码器。
export class OggDecoder {
    /// 已初始化的 WASM 模块。
    private readonly mod: VorbisModule;

    /// 构造（私有：用 create 异步初始化）。
    private constructor(mod: VorbisModule) {
        // 保存模块。
        this.mod = mod;
    }

    /// 异步初始化：加载并实例化解码器 WASM。
    ///
    /// 【在启动序列里 await】之后所有 decode 调用都是同步的。
    static async create(moduleUrl: string): Promise<OggDecoder> {
        // 动态导入模块工厂（Vite 会把它当 ES 模块处理）。
        const factory = (await import(/* @vite-ignore */ moduleUrl)) as { default: VorbisModuleFactory };
        // 实例化（SINGLE_FILE：WASM 内嵌在模块里，不再请求 .wasm）。
        const mod = await factory.default({});
        // 包装。
        return new OggDecoder(mod);
    }

    /// 同步解码一段 OGG 字节。
    ///
    /// 【失败】抛 Error：解码失败 / 格式不符（调用方映射成 L3 的措辞）。
    decode(bytes: Uint8Array): DecodedAudio {
        // 模块。
        const m = this.mod;
        // 分配输入缓冲区。
        const inPtr = m._malloc(Math.max(1, bytes.length));
        // 两个临时 int 槽（声道 / 采样率）。
        const chPtr = m._malloc(4);
        const ratePtr = m._malloc(4);
        const framesPtr = m._malloc(4);
        // 输出缓冲区指针（初始 0）。
        let outPtr = 0;
        const gotPtr = m._malloc(4);
        try {
            // 拷贝输入。
            m.HEAPU8.set(bytes, inPtr);
            // 探测格式与总帧数。
            const rc = m._wv_probe(inPtr, bytes.length, chPtr, ratePtr, framesPtr);
            // 探测失败。
            if (rc !== 0) {
                throw new Error(`OGG 打不开（stb_vorbis 错误码 ${m._wv_last_error()}）`);
            }
            // 读声道数与采样率。
            const channels = m.HEAP32[chPtr >> 2]!;
            const rate = m.HEAP32[ratePtr >> 2]!;
            // 格式约定：只接受 44100 / 2 声道（不重采样）。
            if (channels !== CHANNELS || rate !== SAMPLE_RATE) {
                throw new Error(`OGG 格式不符（channels=${channels} rate=${rate}）`);
            }
            // 头里声明的总帧数。
            const declared = m.HEAP32[framesPtr >> 2]!;
            // 头里长度未知或为空：报错（与原版一致）。
            if (declared <= 0) {
                throw new Error('OGG 长度未知或为空');
            }
            // 输出缓冲区（交错 s16，最多 declared 帧）。
            outPtr = m._malloc(declared * CHANNELS * 2);
            // 解码。
            const drc = m._wv_decode(inPtr, bytes.length, outPtr, declared * CHANNELS, gotPtr, chPtr, ratePtr);
            // 解码失败。
            if (drc !== 0) {
                throw new Error(`OGG 解码得到 0 帧（stb_vorbis 错误码 ${m._wv_last_error()}）`);
            }
            // 实际解出的帧数（头部声明的长度偶尔不准）。
            const got = m.HEAP32[gotPtr >> 2]!;
            // 复制到独立 Int16Array。
            const samples = new Int16Array(got * CHANNELS);
            // 从 WASM 堆拷贝（HEAP16 是 Int16Array，按元素拷贝）。
            samples.set(m.HEAP16.subarray(outPtr >> 1, (outPtr >> 1) + got * CHANNELS));
            // 返回。
            return { samples, frames: got, channels: CHANNELS, rate: SAMPLE_RATE };
        } finally {
            // 释放所有分配。
            m._free(inPtr);
            m._free(chPtr);
            m._free(ratePtr);
            m._free(framesPtr);
            m._free(gotPtr);
            if (outPtr !== 0) {
                m._free(outPtr);
            }
        }
    }
}
