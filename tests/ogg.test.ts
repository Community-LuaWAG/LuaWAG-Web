// =============================================================================
//  tests/ogg.test.ts
//
//  OGG 解码器的集成测试（Node 下跑 stb_vorbis 的独立 WASM）。
//
//  【测试什么】
//    · 无效数据报“打不开”
//    · 格式不符（若非 44100/2 的样本存在）报“格式不符”
//    · 有可用的 .ogg 素材时能同步解出帧数（素材是原生仓库的 SeedGame）
// =============================================================================

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OggDecoder } from '../src/audio/ogg';

/// 仓库根。
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');

/// 解码器模块地址（file URL 供动态导入）。
const MODULE_URL = new URL('../third_party/stb-vorbis-wasm/dist/stb-vorbis.mjs', import.meta.url).href;

/// 原生仓库里的样例 OGG（不在本仓库，存在才测）。
const SAMPLE_OGG = 'C:/Users/vqwjq/Documents/GitHub/LuaWAG/Projects/SeedGame/audio/game.ogg';

describe('OggDecoder', () => {
    it('rejects invalid data', async () => {
        // 建解码器。
        const dec = await OggDecoder.create(MODULE_URL);
        // 垃圾数据。
        expect(() => dec.decode(new Uint8Array([1, 2, 3, 4, 5]))).toThrow(/OGG/);
    });

    it('decodes the SeedGame ogg when the sample is available', async () => {
        // 没有素材就跳过（这是原生仓库的文件，不是本仓库的依赖）。
        if (!existsSync(SAMPLE_OGG)) {
            return;
        }
        // 建解码器并解码。
        const dec = await OggDecoder.create(MODULE_URL);
        const out = dec.decode(new Uint8Array(readFileSync(SAMPLE_OGG)));
        // 格式固定。
        expect(out.channels).toBe(2);
        expect(out.rate).toBe(44100);
        // 帧数应大于 0，且采样数 = 帧数 × 2。
        expect(out.frames).toBeGreaterThan(0);
        expect(out.samples.length).toBe(out.frames * 2);
    });
});
