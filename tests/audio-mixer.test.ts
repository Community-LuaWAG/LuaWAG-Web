// =============================================================================
//  tests/audio-mixer.test.ts
//
//  混音器的单元测试（纯 TS，不依赖浏览器）。
//
//  【测试什么】
//    · 一个 voice 混音后的样本等于 source × volume × pan 增益 × 32767
//    · 平衡：pan=-1 左声道有、右声道 0；pan=+1 反之
//    · 循环：播到 loop_end 回到 loop_start；不循环则播完发 finish 回执
//    · 满槽时抢最早开始的 SE voice
//    · BGM 槽直接替换
//    · 软限幅把超出 0.8 的峰值压到 1 以内
//    · 音乐槽的频谱被采样；无音乐时喂静音衰减
//    · release 后仍在播的 voice 播完才真正删除数据
// =============================================================================

import { describe, expect, it } from 'vitest';
import { Mixer, SE_VOICES } from '../src/audio/mixer';
import type { AudioReceipt } from '../src/audio/device';
import { softClip, panGains, wrapPosition } from '../src/audio/mix';

/// 构造一段交错 s16（每帧 L、R 相同）。
function makePcm(frames: number, value: number): Int16Array {
    // 两声道，全填同一个值。
    const s = new Int16Array(frames * 2);
    s.fill(value);
    return s;
}

/// 建一个记录回执的混音器。
function makeMixer(): { mixer: Mixer; receipts: AudioReceipt[] } {
    // 回执数组。
    const receipts: AudioReceipt[] = [];
    // 混音器。
    const mixer = new Mixer((r) => receipts.push(r));
    // 返回。
    return { mixer, receipts };
}

describe('mix helpers', () => {
    it('clamps pan and computes equal-power gains', () => {
        // 居中：左右各 0.707。
        const g = { l: 0, r: 0 };
        panGains(0, g);
        expect(g.l).toBeCloseTo(Math.SQRT1_2, 6);
        expect(g.r).toBeCloseTo(Math.SQRT1_2, 6);
        // 纯左：右为 0。
        panGains(-1, g);
        expect(g.l).toBeCloseTo(1, 6);
        expect(g.r).toBeCloseTo(0, 6);
        // 纯右：左为 0。
        panGains(1, g);
        expect(g.l).toBeCloseTo(0, 6);
        expect(g.r).toBeCloseTo(1, 6);
    });

    it('soft clips above the knee and stays transparent below it', () => {
        // 透明区。
        expect(softClip(0.5)).toBe(0.5);
        expect(softClip(-0.8)).toBe(-0.8);
        // 超出拐点：小于原值、仍 > 0。
        expect(softClip(1.4)).toBeLessThan(1.4);
        expect(softClip(1.4)).toBeGreaterThan(0.8);
        // 很大值：逼近 1。
        expect(softClip(100)).toBeLessThanOrEqual(1);
        expect(softClip(100)).toBeGreaterThan(0.99);
        // 负号保留。
        expect(softClip(-100)).toBeLessThan(-0.99);
    });

    it('wraps position only when looping', () => {
        // 循环：越过 loop_end 回到 loop_start。
        const a = { pos: 10 };
        expect(wrapPosition(a, 4, 10, true)).toBe(true);
        expect(a.pos).toBe(4);
        // 不循环：返回 false。
        const b = { pos: 10 };
        expect(wrapPosition(b, 4, 10, false)).toBe(false);
        // 区间内：不动。
        const c = { pos: 3 };
        expect(wrapPosition(c, 4, 10, true)).toBe(true);
        expect(c.pos).toBe(3);
    });
});

describe('Mixer', () => {
    it('mixes a mono value with volume and pan gains', () => {
        // 混音器。
        const { mixer } = makeMixer();
        // 定义 100 帧、值 10000 的 PCM。
        mixer.apply({ kind: 'define', handle: 1, frames: 100, buffer: makePcm(100, 10000).buffer as ArrayBuffer });
        // 居中、音量 1 播放。
        mixer.apply({
            kind: 'play', id: 1, handle: 1, volume: 1, pan: 0,
            loop: false, music: false, loopStart: 0, loopEnd: 100, startFrame: 0,
        });
        // 渲染 10 帧。
        const out = new Int16Array(20);
        mixer.render(out, 10);
        // 左右声道都约等于 10000 × 0.7071。
        const expected = Math.round((10000 / 32768) * Math.SQRT1_2 * 32767);
        expect(out[0]).toBeCloseTo(expected, -1);
        expect(out[1]).toBeCloseTo(expected, -1);
    });

    it('puts all energy on one side when panned hard left', () => {
        // 混音器。
        const { mixer } = makeMixer();
        // 定义 PCM。
        mixer.apply({ kind: 'define', handle: 1, frames: 100, buffer: makePcm(100, 10000).buffer as ArrayBuffer });
        // 纯左播放。
        mixer.apply({
            kind: 'play', id: 1, handle: 1, volume: 1, pan: -1,
            loop: false, music: false, loopStart: 0, loopEnd: 100, startFrame: 0,
        });
        // 渲染。
        const out = new Int16Array(20);
        mixer.render(out, 10);
        // 左声道接近 10000，右声道为 0。
        expect(out[0]).toBeGreaterThan(9000);
        expect(out[1]).toBe(0);
    });

    it('finishes a non-looping voice and sends a finish receipt', () => {
        // 混音器。
        const { mixer, receipts } = makeMixer();
        // 10 帧的 PCM。
        mixer.apply({ kind: 'define', handle: 1, frames: 10, buffer: makePcm(10, 1000).buffer as ArrayBuffer });
        // 播放。
        mixer.apply({
            kind: 'play', id: 7, handle: 1, volume: 1, pan: 0,
            loop: false, music: false, loopStart: 0, loopEnd: 10, startFrame: 0,
        });
        // 渲染 20 帧（超过长度）。
        const out = new Int16Array(40);
        mixer.render(out, 20);
        // 应收到 finish 回执。
        expect(receipts.some((r) => r.type === 'finish' && r.id === 7)).toBe(true);
    });

    it('loops within [loop_start, loop_end)', () => {
        // 混音器。
        const { mixer, receipts } = makeMixer();
        // 100 帧的 PCM，值 1000。
        mixer.apply({ kind: 'define', handle: 1, frames: 100, buffer: makePcm(100, 1000).buffer as ArrayBuffer });
        // 循环 [20, 30)，从 25 开始。
        mixer.apply({
            kind: 'play', id: 1, handle: 1, volume: 1, pan: 0,
            loop: true, music: false, loopStart: 20, loopEnd: 30, startFrame: 25,
        });
        // 渲染 100 帧：不应结束。
        const out = new Int16Array(200);
        mixer.render(out, 100);
        // 没有 finish 回执。
        expect(receipts.some((r) => r.type === 'finish')).toBe(false);
        // 样本仍非 0（一直在循环）。
        expect(out[198]).not.toBe(0);
    });

    it('steals the oldest SE voice when all 32 are busy', () => {
        // 混音器。
        const { mixer, receipts } = makeMixer();
        // 定义一份 PCM。
        mixer.apply({ kind: 'define', handle: 1, frames: 1000, buffer: makePcm(1000, 1000).buffer as ArrayBuffer });
        // 播放 32 条（id 1..32）。
        for (let i = 1; i <= SE_VOICES; i++) {
            mixer.apply({
                kind: 'play', id: i, handle: 1, volume: 1, pan: 0,
                loop: true, music: false, loopStart: 0, loopEnd: 1000, startFrame: 0,
            });
        }
        // 再播第 33 条：应抢最早开始的 id=1。
        mixer.apply({
            kind: 'play', id: 33, handle: 1, volume: 1, pan: 0,
            loop: true, music: false, loopStart: 0, loopEnd: 1000, startFrame: 0,
        });
        // 应收到 id=1 的 finish 回执。
        expect(receipts.some((r) => r.type === 'finish' && r.id === 1)).toBe(true);
    });

    it('replaces the BGM slot and reports music changes', () => {
        // 混音器。
        const { mixer, receipts } = makeMixer();
        // 定义 PCM。
        mixer.apply({ kind: 'define', handle: 1, frames: 1000, buffer: makePcm(1000, 1000).buffer as ArrayBuffer });
        // 播第一条 BGM。
        mixer.apply({
            kind: 'play', id: 10, handle: 1, volume: 1, pan: 0,
            loop: true, music: true, loopStart: 0, loopEnd: 1000, startFrame: 0,
        });
        // 播第二条 BGM：替换。
        mixer.apply({
            kind: 'play', id: 11, handle: 1, volume: 1, pan: 0,
            loop: true, music: true, loopStart: 0, loopEnd: 1000, startFrame: 0,
        });
        // 当前 BGM 是 11。
        expect(mixer.currentMusic()).toEqual({ voice: 11, handle: 1 });
        // 有 music 回执。
        expect(receipts.some((r) => r.type === 'music' && r.voice === 11)).toBe(true);
    });

    it('keeps PCM data alive until the last voice finishes after release', () => {
        // 混音器。
        const { mixer, receipts } = makeMixer();
        // 10 帧 PCM。
        mixer.apply({ kind: 'define', handle: 1, frames: 10, buffer: makePcm(10, 1000).buffer as ArrayBuffer });
        // 循环播放（不会自己结束）。
        mixer.apply({
            kind: 'play', id: 1, handle: 1, volume: 1, pan: 0,
            loop: true, music: false, loopStart: 0, loopEnd: 10, startFrame: 0,
        });
        // 请求释放。
        mixer.apply({ kind: 'release', handle: 1 });
        // 渲染：仍有声音（数据还活着）。
        const out = new Int16Array(20);
        mixer.render(out, 10);
        expect(out[0]).not.toBe(0);
        // 停止 voice。
        mixer.apply({ kind: 'stop', id: 1 });
        // 收到 finish。
        expect(receipts.some((r) => r.type === 'finish')).toBe(true);
        // 再渲染：静音（数据已删）。
        const out2 = new Int16Array(20);
        mixer.render(out2, 10);
        expect(out2[0]).toBe(0);
    });

    it('feeds silence to the spectrum when no music is playing', () => {
        // 混音器。
        const { mixer } = makeMixer();
        // 渲染一窗静音（不播任何东西）。
        const out = new Int16Array(2048);
        mixer.render(out, 1024);
        // 频谱应为 0。
        const f = mixer.readSpectrum();
        expect(Array.from(f.bands).every((v) => v === 0)).toBe(true);
    });
});
