// =============================================================================
//  tests/spectrum.test.ts
//
//  频谱分析器的单元测试。
//
//  【测试什么】
//    · 没推过样本时读到全 0
//    · 推 1024 个 1 kHz 正弦：波形峰值接近 1，能量落在对应对数频段附近
//    · 推静音后频段按释放系数衰减
// =============================================================================

import { describe, expect, it } from 'vitest';
import {
    SpectrumAnalyzer,
    SPECTRUM_BANDS,
    SPECTRUM_WAVE_POINTS,
    SPECTRUM_FFT_SIZE,
} from '../src/audio/spectrum';

/// 推入一段正弦（幅度 1）。
function pushSine(an: SpectrumAnalyzer, freq: number, frames: number): void {
    // 逐帧生成。
    for (let i = 0; i < frames; i++) {
        // 相位按 44100 Hz 推进。
        an.push(Math.sin((2 * Math.PI * freq * i) / 44100));
    }
}

/// 推入一段静音。
function pushSilence(an: SpectrumAnalyzer, frames: number): void {
    // 逐帧推 0。
    for (let i = 0; i < frames; i++) {
        an.push(0);
    }
}

describe('SpectrumAnalyzer', () => {
    it('returns zeros before any samples are pushed', () => {
        // 新分析器。
        const an = new SpectrumAnalyzer();
        // 读快照。
        const f = an.read();
        // 长度正确且全 0。
        expect(f.bands.length).toBe(SPECTRUM_BANDS);
        expect(f.wave.length).toBe(SPECTRUM_WAVE_POINTS);
        expect(Array.from(f.bands).every((v) => v === 0)).toBe(true);
        expect(Array.from(f.wave).every((v) => v === 0)).toBe(true);
    });

    it('detects a 1 kHz tone in the matching band', () => {
        // 推两整窗 1 kHz 正弦：第一窗的平滑值从 0 按攻击系数爬升，
        // 第二窗才接近稳态（与原生的一阶平滑一致）。
        const an = new SpectrumAnalyzer();
        pushSine(an, 1000, SPECTRUM_FFT_SIZE * 2);
        // 读快照。
        const f = an.read();
        // 波形峰值应接近 1。
        let peak = 0;
        for (let i = 0; i < f.wave.length; i++) {
            if (f.wave[i]! > peak) {
                peak = f.wave[i]!;
            }
        }
        expect(peak).toBeGreaterThan(0.9);
        // 找能量最大的频段。
        let best = 0;
        for (let b = 1; b < f.bands.length; b++) {
            if (f.bands[b]! > f.bands[best]!) {
                best = b;
            }
        }
        // 1 kHz 落在第 17 段附近（40 Hz–16 kHz 对数 32 段）。
        expect(best).toBeGreaterThanOrEqual(16);
        expect(best).toBeLessThanOrEqual(18);
        // 平滑后仍应有明显能量。
        expect(f.bands[best]!).toBeGreaterThan(0.5);
    });

    it('decays bands toward zero after silence', () => {
        // 先推正弦。
        const an = new SpectrumAnalyzer();
        pushSine(an, 1000, SPECTRUM_FFT_SIZE);
        // 取最大频段值。
        const before = Math.max(...an.read().bands);
        // 再推一窗静音。
        pushSilence(an, SPECTRUM_FFT_SIZE);
        // 取最大频段值。
        const after = Math.max(...an.read().bands);
        // 应衰减（释放系数 0.18）。
        expect(after).toBeLessThan(before);
        expect(after).toBeGreaterThan(0);
    });
});
