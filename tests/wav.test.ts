// =============================================================================
//  tests/wav.test.ts
//
//  WAV 解码的单元测试。
//
//  【测试什么】
//    · 合法 PCM（44100 / 2ch / 16bit）能解出正确的帧数与采样值
//    · 非 RIFF / 缺少块 / 非 PCM / 位深不符 / 采样率不符 / 声道不符 都报错
//    · 未知块会被跳过
// =============================================================================

import { describe, expect, it } from 'vitest';
import { decodeWav, SAMPLE_RATE, CHANNELS } from '../src/audio/wav';

/// 构造一个最小的 WAV 字节流（可选附加未知块）。
function makeWav(options: {
    format?: number;
    channels?: number;
    rate?: number;
    bits?: number;
    samples?: number[];
    extraChunk?: boolean;
} = {}): Uint8Array {
    // 取选项默认值。
    const format = options.format ?? 1;
    const channels = options.channels ?? 2;
    const rate = options.rate ?? 44100;
    const bits = options.bits ?? 16;
    const samples = options.samples ?? [0, 0];
    // 数据字节数。
    const dataBytes = samples.length * 2;
    // 头部长度：RIFF 头 12 + fmt 块 24 + 可选未知块 12 + data 头 8。
    const extra = options.extraChunk ? 12 : 0;
    const total = 12 + 24 + extra + 8 + dataBytes;
    // 分配缓冲区。
    const buf = new ArrayBuffer(total);
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);
    // 写 ASCII 字符串。
    const writeId = (offset: number, id: string): void => {
        // 逐字符写入。
        for (let i = 0; i < 4; i++) {
            bytes[offset + i] = id.charCodeAt(i);
        }
    };
    // RIFF 头。
    writeId(0, 'RIFF');
    view.setUint32(4, total - 8, true);
    writeId(8, 'WAVE');
    // fmt 块。
    let cursor = 12;
    writeId(cursor, 'fmt ');
    view.setUint32(cursor + 4, 16, true);
    view.setUint16(cursor + 8, format, true);
    view.setUint16(cursor + 10, channels, true);
    view.setUint32(cursor + 12, rate, true);
    view.setUint32(cursor + 16, rate * channels * (bits / 8), true);
    view.setUint16(cursor + 20, channels * (bits / 8), true);
    view.setUint16(cursor + 22, bits, true);
    cursor += 24;
    // 可选未知块（应被跳过）。
    if (options.extraChunk) {
        writeId(cursor, 'JUNK');
        view.setUint32(cursor + 4, 4, true);
        view.setUint32(cursor + 8, 0x12345678, true);
        cursor += 12;
    }
    // data 块。
    writeId(cursor, 'data');
    view.setUint32(cursor + 4, dataBytes, true);
    cursor += 8;
    // 写采样（小端 s16）。
    for (let i = 0; i < samples.length; i++) {
        view.setInt16(cursor + i * 2, samples[i]!, true);
    }
    // 返回字节。
    return bytes;
}

describe('decodeWav', () => {
    it('decodes a minimal PCM wav', () => {
        // 两个采样（一帧立体声）。
        const wav = makeWav({ samples: [1234, -1234] });
        const out = decodeWav(wav);
        // 帧数与格式。
        expect(out.frames).toBe(1);
        expect(out.channels).toBe(CHANNELS);
        expect(out.rate).toBe(SAMPLE_RATE);
        // 采样值。
        expect(Array.from(out.samples)).toEqual([1234, -1234]);
    });

    it('skips unknown chunks', () => {
        // 带一个 JUNK 块。
        const wav = makeWav({ samples: [7, 8, 9, 10], extraChunk: true });
        const out = decodeWav(wav);
        // 两帧。
        expect(out.frames).toBe(2);
        expect(Array.from(out.samples)).toEqual([7, 8, 9, 10]);
    });

    it('rejects non-RIFF input', () => {
        // 垃圾数据。
        expect(() => decodeWav(new Uint8Array(16))).toThrow(/WAV/);
    });

    it('rejects non-PCM formats', () => {
        // format=3（IEEE float）。
        const wav = makeWav({ format: 3 });
        expect(() => decodeWav(wav)).toThrow(/格式不符/);
    });

    it('rejects wrong bit depth', () => {
        // 8bit。
        const wav = makeWav({ bits: 8, samples: [1, 2] });
        expect(() => decodeWav(wav)).toThrow(/格式不符/);
    });

    it('rejects wrong sample rate or channels', () => {
        // 48000 Hz。
        expect(() => decodeWav(makeWav({ rate: 48000 }))).toThrow(/格式不符/);
        // 单声道。
        expect(() => decodeWav(makeWav({ channels: 1 }))).toThrow(/格式不符/);
    });
});
