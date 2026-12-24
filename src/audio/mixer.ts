// =============================================================================
//  src/audio/mixer.ts
//
//  混音器：音频渲染端的核心（原生 `system::render_` / `apply_` 的移植）。
//
//  【它跑在哪里】
//    · 浏览器：AudioWorklet 里（audio worklet 的 process 回调，128 帧一次）；
//    · Node 测试：直接调用 `render()` 拿一段 PCM。
//    因此本文件**不依赖 DOM / Web Audio**，是纯计算 + 纯数据。
//
//  【与原生版的结构差异】
//    原生靠“主线程写队列、音频线程读队列”做线程隔离，voice 表、PCM 数据、
//    频谱都在 C++ 对象里。Web 端主线程与渲染端是**两个 JS 环境**：
//    命令通过 postMessage 传，PCM 用 ArrayBuffer 转移。混音逻辑本身照搬：
//    · 1 个 BGM 专用槽（最后一条）+ 32 个 SE 槽；
//    · 满槽时抢**最早开始**的那条；
//    · 循环语义 `[loop_start, loop_end)`，首次从 start_frame 播到 loop_end；
//    · 等功率平衡、软限幅、只取音乐槽的频谱。
//
//  【为什么不在主线程混音】原生也是“音频线程混音、主线程只排队”；
//    Web 端放在 AudioWorklet 里能避免主线程卡顿造成爆音。
// =============================================================================

import type { AudioCommand, AudioReceipt } from './device';
import { SpectrumAnalyzer } from './spectrum';
import { clamp01, clampPan, panGains, softClip, wrapPosition } from './mix';
import { CHANNELS } from './wav';

/// SE 声部数（1 BGM + 32 SE，与原生一致）。
export const SE_VOICES = 32;

/// 一次最多渲染的帧数（与原生 kChunkFrames 一致）。
export const CHUNK_FRAMES = 1024;

/// 一份 PCM 数据（渲染端持有）。
export interface MixPcm {
    /// 交错 s16。
    samples: Int16Array;
    /// 采样帧数。
    frames: number;
}

/// 一个 voice 槽（渲染端）。
interface VoiceSlot {
    /// 是否占用。
    active: boolean;
    /// voice id。
    id: number;
    /// 数据句柄（查 pcm 表）。
    handle: number;
    /// 当前位置（采样帧）。
    pos: number;
    /// 音量 0..1。
    vol: number;
    /// 平衡 -1..1。
    pan: number;
    /// 是否循环。
    loop: boolean;
    /// 是否 BGM 槽。
    music: boolean;
    /// 是否暂停。
    paused: boolean;
    /// 循环起点（采样帧）。
    loopStart: number;
    /// 循环终点（采样帧，独占）。
    loopEnd: number;
    /// 启动序号（抢占用：越小越早）。
    started: number;
}

/// 构造一个空槽。
function makeVoice(): VoiceSlot {
    // 全部默认值。
    return {
        active: false,
        id: 0,
        handle: 0,
        pos: 0,
        vol: 1.0,
        pan: 0.0,
        loop: false,
        music: false,
        paused: false,
        loopStart: 0,
        loopEnd: 0,
        started: 0,
    };
}

/// 混音器：持有 PCM 表、voice 表、三组音量与频谱分析器。
export class Mixer {
    /// PCM 表：句柄 → 数据。
    private readonly pcms = new Map<number, MixPcm>();
    /// 已请求释放、但仍有 voice 在用的句柄（播完后才真正删除）。
    private readonly released = new Set<number>();
    /// voice 槽（最后一个为 BGM 专用槽）。
    private readonly voices: VoiceSlot[] = [];
    /// 启动序号。
    private seq = 0;
    /// 主音量。
    private master = 1.0;
    /// 音乐组音量。
    private music = 1.0;
    /// 音效组音量。
    private se = 1.0;
    /// 频谱分析器。
    private readonly spectrum = new SpectrumAnalyzer();
    /// 回执回调。
    private readonly post: (r: AudioReceipt) => void;
    /// 当前 BGM 的 voice 与句柄（0 = 无）。
    private musicVoice = 0;
    private musicHandle = 0;

    /// 构造：建 voice 表（32 SE + 1 BGM）。
    constructor(post: (r: AudioReceipt) => void) {
        // 保存回执回调。
        this.post = post;
        // 建槽。
        for (let i = 0; i <= SE_VOICES; i++) {
            this.voices.push(makeVoice());
        }
    }

    /// 当前 BGM 的 voice 与句柄（0 = 无）。
    currentMusic(): { voice: number; handle: number } {
        // 返回副本。
        return { voice: this.musicVoice, handle: this.musicHandle };
    }

    /// 读一份频谱快照。
    readSpectrum() {
        // 直接读分析器。
        return this.spectrum.read();
    }

    /// 应用一条命令。
    apply(c: AudioCommand): void {
        // 按命令种类分派。
        switch (c.kind) {
            // 定义一份 PCM。
            case 'define': {
                // 包装成 MixPcm 并登记。
                this.pcms.set(c.handle, { samples: new Int16Array(c.buffer), frames: c.frames });
                return;
            }
            // 释放一份 PCM。
            case 'release': {
                // 【为什么先标记再判】正在播的 voice 仍持有这份数据：
                //   原生用引用计数，这里用“释放标记 + 扫描占用槽”达到同样效果。
                this.released.add(c.handle);
                // 没有 voice 在用它：立刻删除数据。
                if (!this.anyVoiceUses(c.handle)) {
                    this.pcms.delete(c.handle);
                    this.released.delete(c.handle);
                }
                return;
            }
            // 播放。
            case 'play': {
                // 找目标槽：BGM 用最后一个槽，SE 找空槽或抢最早。
                const target = c.music ? this.voices[SE_VOICES]! : this.pickSeVoice();
                // 槽位不可能是 undefined（pickSeVoice 一定返回槽）。
                // 若槽已占用：先结束它（发回执）。
                if (target.active) {
                    this.finish(target);
                }
                // 写槽位字段。
                target.active = true;
                target.id = c.id;
                target.handle = c.handle;
                target.pos = c.startFrame;
                target.vol = clamp01(c.volume);
                target.pan = clampPan(c.pan);
                target.loop = c.loop;
                target.music = c.music;
                target.loopStart = c.loopStart;
                target.loopEnd = c.loopEnd;
                target.paused = false;
                target.started = ++this.seq;
                // BGM：记下当前 music voice/handle。
                if (c.music) {
                    this.musicVoice = c.id;
                    this.musicHandle = c.handle;
                    this.post({ type: 'music', voice: c.id, handle: c.handle });
                }
                return;
            }
            // 停止一个 voice。
            case 'stop': {
                // 找匹配的槽并结束。
                const v = this.findVoice(c.id);
                if (v !== null) {
                    this.finish(v);
                }
                return;
            }
            // 暂停一个 voice。
            case 'pause': {
                // 找匹配的槽并置暂停。
                const v = this.findVoice(c.id);
                if (v !== null) {
                    v.paused = true;
                }
                return;
            }
            // 继续一个 voice。
            case 'resume': {
                // 找匹配的槽并取消暂停。
                const v = this.findVoice(c.id);
                if (v !== null) {
                    v.paused = false;
                }
                return;
            }
            // 改音量。
            case 'set_volume': {
                // 找匹配的槽并改音量。
                const v = this.findVoice(c.id);
                if (v !== null) {
                    v.vol = clamp01(c.volume);
                }
                return;
            }
            // 改平衡。
            case 'set_pan': {
                // 找匹配的槽并改平衡。
                const v = this.findVoice(c.id);
                if (v !== null) {
                    v.pan = clampPan(c.pan);
                }
                return;
            }
            // 停止全部。
            case 'stop_all': {
                // 结束所有占用槽。
                for (const v of this.voices) {
                    if (v.active) {
                        this.finish(v);
                    }
                }
                // 清 BGM 槽记录。
                this.musicVoice = 0;
                this.musicHandle = 0;
                this.post({ type: 'music', voice: 0, handle: 0 });
                return;
            }
            // 暂停全部。
            case 'pause_all': {
                // 所有占用槽置暂停。
                for (const v of this.voices) {
                    if (v.active) {
                        v.paused = true;
                    }
                }
                return;
            }
            // 继续全部。
            case 'resume_all': {
                // 所有占用槽取消暂停。
                for (const v of this.voices) {
                    if (v.active) {
                        v.paused = false;
                    }
                }
                return;
            }
            // 只停 SE（BGM 槽不动）。
            case 'stop_all_se': {
                // 只遍历 SE 槽。
                for (let i = 0; i < SE_VOICES; i++) {
                    if (this.voices[i]!.active) {
                        this.finish(this.voices[i]!);
                    }
                }
                return;
            }
            // 改组音量。
            case 'group_volume': {
                // 按组写入。
                if (c.group === 'master') {
                    this.master = clamp01(c.value);
                } else if (c.group === 'music') {
                    this.music = clamp01(c.value);
                } else {
                    this.se = clamp01(c.value);
                }
                return;
            }
        }
    }

    /// 选一个 SE 槽：优先空槽，没有就抢最早开始的。
    private pickSeVoice(): VoiceSlot {
        // 最早开始的槽。
        let oldest: VoiceSlot | null = null;
        // 遍历 SE 槽。
        for (let i = 0; i < SE_VOICES; i++) {
            // 当前槽。
            const v = this.voices[i]!;
            // 空槽：直接用它。
            if (!v.active) {
                return v;
            }
            // 记最早开始的。
            if (oldest === null || v.started < oldest.started) {
                oldest = v;
            }
        }
        // 全满：返回最早的（不可能是 null，因为 SE_VOICES > 0）。
        return oldest!;
    }

    /// 按 id 找 voice。
    private findVoice(id: number): VoiceSlot | null {
        // 遍历所有槽。
        for (const v of this.voices) {
            // 命中。
            if (v.active && v.id === id) {
                return v;
            }
        }
        // 没找到。
        return null;
    }

    /// 是否还有 voice 在使用某个句柄。
    private anyVoiceUses(handle: number): boolean {
        // 遍历所有槽。
        for (const v of this.voices) {
            // 占用且句柄匹配。
            if (v.active && v.handle === handle) {
                return true;
            }
        }
        // 没有。
        return false;
    }

    /// 结束一个 voice（释放占用 + 发回执）。
    private finish(v: VoiceSlot): void {
        // BGM 槽：清记录并通知主线程。
        if (v.music && this.musicVoice === v.id) {
            this.musicVoice = 0;
            this.musicHandle = 0;
            this.post({ type: 'music', voice: 0, handle: 0 });
        }
        // 发结束回执。
        this.post({ type: 'finish', id: v.id });
        // 记下句柄（清槽前要用）。
        const handle = v.handle;
        // 清槽。
        v.active = false;
        v.id = 0;
        v.handle = 0;
        v.pos = 0;
        // 如果这个句柄已经请求释放、且再没有 voice 用它：现在删除数据。
        if (this.released.has(handle) && !this.anyVoiceUses(handle)) {
            this.pcms.delete(handle);
            this.released.delete(handle);
        }
    }

    /// 渲染 `frames` 帧交错样本到 `out`（长度 frames × 2）。
    ///
    /// 【输出类型】`out` 是 Float32Array 时写 float32（-1..1，AudioWorklet 用）；
    ///   是 Int16Array 时写 s16（Node 测试 / 导出用）。
    /// 【语义】与原生 `render_` 一致：
    ///   · 先应用本批命令（由调用方在 render 前调 apply）；
    ///   · 逐 voice 累加（音乐与音效各自乘组音量与主音量）；
    ///   · 只取音乐槽的“混音前”样本推给频谱分析器；
    ///   · 音乐没在响时喂静音，让频谱自然衰减；
    ///   · 最后软限幅。
    render(out: Int16Array | Float32Array, frames: number): void {
        // 混音缓冲（浮点）。
        const mix = new Float32Array(frames * CHANNELS);
        // 当前全局增益。
        const gmaster = this.master;
        const gmusic = this.music;
        const gse = this.se;
        // 临时平衡增益。
        const gains = { l: 0, r: 0 };
        // 逐 voice 混音。
        for (const v of this.voices) {
            // 跳过未占用、暂停、找不到数据的槽。
            if (!v.active || v.paused) {
                continue;
            }
            // 取 PCM 数据。
            const pcm = this.pcms.get(v.handle);
            if (pcm === undefined) {
                // 数据已被释放：结束这条 voice。
                this.finish(v);
                continue;
            }
            // 组音量与总增益。
            const group = v.music ? gmusic : gse;
            const gain = gmaster * group * v.vol;
            // 增益为 0：跳过（但仍要推进位置吗？原生是 continue，不推进）。
            if (gain <= 0.0) {
                continue;
            }
            // 算平衡增益并乘上总增益。
            panGains(v.pan, gains);
            const gl = gains.l * gain;
            const gr = gains.r * gain;
            // 已产生帧数。
            let produced = 0;
            // 逐帧。
            while (produced < frames) {
                // 位置回绕 / 结束判定。
                const state = { pos: v.pos };
                if (!wrapPosition(state, v.loopStart, v.loopEnd, v.loop)) {
                    // 播完：结束 voice。
                    this.finish(v);
                    break;
                }
                // 写回回绕后的位置。
                v.pos = state.pos;
                // 读交错 s16（L、R）。
                const base = v.pos * CHANNELS;
                const sl = (pcm.samples[base]! / 32768.0) * gl;
                const sr = (pcm.samples[base + 1]! / 32768.0) * gr;
                // 累加。
                mix[produced * CHANNELS] += sl;
                mix[produced * CHANNELS + 1] += sr;
                // 频谱：只取音乐槽的“混音前”样本（不含 master / 组音量）。
                if (v.music) {
                    // 用 voice 自己的音量与平衡。
                    const g = v.vol;
                    const pl = gains.l;
                    const pr = gains.r;
                    // 单声道混合。
                    const mono = ((pcm.samples[base]! / 32768.0) * pl * g +
                        (pcm.samples[base + 1]! / 32768.0) * pr * g) * 0.5;
                    // 推入分析器。
                    this.spectrum.push(mono);
                }
                // 前进。
                produced++;
                v.pos++;
            }
        }
        // 音乐没在响时喂静音：让频谱自然衰减到 0（而不是冻住）。
        let bgmAlive = false;
        for (const v of this.voices) {
            if (v.active && v.music && !v.paused && this.pcms.has(v.handle)) {
                bgmAlive = true;
                break;
            }
        }
        if (!bgmAlive) {
            // 逐帧喂 0。
            for (let i = 0; i < frames; i++) {
                this.spectrum.push(0.0);
            }
        }
        // 软限幅并写输出。
        // 【为什么按 out 的类型决定】AudioWorklet 要 float32（-1..1）；
        //   Node 测试与“按 s16 导出”要 Int16Array。同一个混音器支持两种输出。
        if (out instanceof Float32Array) {
            // float32：只做软限幅。
            for (let i = 0; i < frames * CHANNELS; i++) {
                // 限幅。
                out[i] = softClip(mix[i]!);
            }
        } else {
            // s16：限幅后乘 32767 并取整。
            for (let i = 0; i < frames * CHANNELS; i++) {
                // 限幅。
                const x = softClip(mix[i]!);
                // 转 s16（乘 32767）。
                out[i] = Math.max(-32768, Math.min(32767, Math.round(x * 32767.0)));
            }
        }
    }
}
