// =============================================================================
//  src/audio/worklet.ts
//
//  AudioWorklet 处理器：在音频渲染线程里跑 Mixer。
//
//  【为什么是这个文件形态】
//    · AudioWorkletGlobalScope 里没有 DOM，也不能 import 浏览器 API；
//    · 但可以有 ES 模块 import（Chrome 支持 module worklet）。
//    · Vite 用 `?worker&url` 拿到编译后的 URL，主线程 `addModule(url)` 加载。
//
//  【消息协议】
//    主线程 → 这里：`{ type: 'commands', commands, transfer }`
//    这里 → 主线程：`{ type: 'finish' | 'music' | 'spectrum', ... }`
//
//  【注意】`registerProcessor` 只在 AudioWorkletGlobalScope 存在；
//    本文件不要在 Node 测试里 import（会被 TS 检查，但运行时报错）。
// =============================================================================

import { Mixer, CHUNK_FRAMES } from './mixer';
import type { AudioCommand, AudioReceipt } from './device';

// AudioWorkletGlobalScope 的最小类型声明（DOM lib 里没有）。
declare class AudioWorkletProcessor {
    /// 主线程消息端口。
    readonly port: MessagePort;
    /// 构造。
    constructor(options?: unknown);
}
declare function registerProcessor(
    name: string,
    processorCtor: new (options?: unknown) => AudioWorkletProcessor,
): void;

/// 处理器的名字（主线程按这个名字创建节点）。
export const PROCESSOR_NAME = 'luawag-audio-mixer';

/// 音频渲染端的处理器。
class AudioMixerProcessor extends AudioWorkletProcessor {
    /// 混音器。
    private readonly mixer: Mixer;

    /// 构造：建混音器并监听命令。
    constructor() {
        // 交给基类。
        super();
        // 建混音器；回执经 port 发回主线程。
        this.mixer = new Mixer((receipt: AudioReceipt) => {
            // 发回执（Float32Array 会被结构化克隆）。
            this.port.postMessage(receipt);
        });
        // 监听主线程消息。
        this.port.onmessage = (event: MessageEvent) => {
            // 只处理 commands。
            const data = event.data as { type?: string; commands?: AudioCommand[] } | null;
            if (data === null || data === undefined || data.type !== 'commands') {
                return;
            }
            // 逐条应用。
            for (const c of data.commands ?? []) {
                // 应用命令。
                this.mixer.apply(c);
            }
        };
    }

    /// 每次渲染回调：输出一段 float32。
    ///
    /// 【返回 true】保持处理器存活。
    process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        // 取第一路输出的第一个声道。
        const out = outputs[0]?.[0];
        // 没有输出：返回。
        if (out === undefined) {
            return true;
        }
        // 本块帧数（通常 128）。
        const frames = out.length;
        // 交错缓冲（复用）。
        if (this.interleaved === null || this.interleaved.length !== frames * 2) {
            // 分配。
            this.interleaved = new Float32Array(frames * 2);
        }
        // 混音。
        this.mixer.render(this.interleaved, frames);
        // 解交错到左右声道。
        for (let i = 0; i < frames; i++) {
            // 左。
            out[i] = this.interleaved[i * 2]!;
            // 右（若只有一个输出声道就丢掉右）。
            const right = outputs[0]?.[1];
            if (right !== undefined) {
                right[i] = this.interleaved[i * 2 + 1]!;
            }
        }
        // 继续运行。
        return true;
    }

    /// 交错缓冲（懒分配）。
    private interleaved: Float32Array | null = null;
}

// 注册处理器。
registerProcessor(PROCESSOR_NAME, AudioMixerProcessor);

// 让 CHUNK_FRAMES 被引用（避免未使用告警；它描述的是原生的一次渲染粒度）。
void CHUNK_FRAMES;
