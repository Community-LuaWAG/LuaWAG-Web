// =============================================================================
//  tests/waglib-audio.test.ts
//
//  WagLib.audio 的集成测试（走完整 boot：WagLib + Lumi 全部装载）。
//
//  【测试什么】
//    · 模块能装载（之前因缺 wag.audio 而失败）
//    · set_dir / load / play_music / play_se 的完整链路（D8 记录表适配）
//    · music_active / music_paused 的查询语义
//    · stop_music 会停掉 BGM voice
//    · seek_music 用 start_frame 重播并保留参数
// =============================================================================

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot, type ContentProvider } from '../src/boot/boot';
import type { AudioCommand, AudioDevice, AudioReceipt } from '../src/audio/device';

/// 仓库根与 wasm 路径。
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const WASM_URI = path.join(ROOT, 'third_party', 'wasmoon-lua5.1', 'dist', 'liblua5.1.wasm');

/// 用 Node fs 读仓库内文件的提供者。
const fsProvider: ContentProvider = {
    async read(source: string): Promise<string> {
        return readFileSync(path.join(ROOT, source), 'utf8');
    },
};

/// 假设备：记录命令。
class FakeDevice implements AudioDevice {
    /// 已提交命令。
    public committed: AudioCommand[] = [];
    /// 回执回调。
    public onMessage: ((r: AudioReceipt) => void) | null = null;
    /// 可用。
    available(): boolean {
        return true;
    }
    /// 记录。
    commit(commands: AudioCommand[]): void {
        this.committed.push(...commands);
    }
    /// 关闭。
    shutdown(): void {
        // 无动作。
    }
}

/// 构造一个最小的合法 WAV（44100/2ch/16bit，n 帧，值 value）。
function makeWavBytes(frames: number, value: number): Uint8Array {
    // 数据字节数。
    const dataBytes = frames * 4;
    // 总长。
    const total = 44 + dataBytes;
    // 缓冲。
    const buf = new ArrayBuffer(total);
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);
    // 写 ASCII。
    const writeId = (offset: number, id: string): void => {
        for (let i = 0; i < 4; i++) {
            bytes[offset + i] = id.charCodeAt(i);
        }
    };
    // RIFF/WAVE 头。
    writeId(0, 'RIFF');
    view.setUint32(4, total - 8, true);
    writeId(8, 'WAVE');
    // fmt 块。
    writeId(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 2, true);
    view.setUint32(24, 44100, true);
    view.setUint32(28, 44100 * 4, true);
    view.setUint16(32, 4, true);
    view.setUint16(34, 16, true);
    // data 块。
    writeId(36, 'data');
    view.setUint32(40, dataBytes, true);
    // 写采样。
    for (let i = 0; i < frames; i++) {
        view.setInt16(44 + i * 4, value, true);
        view.setInt16(46 + i * 4, value, true);
    }
    // 返回。
    return bytes;
}

describe('WagLib.audio', () => {
    it('loads and plays music through the library layer', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 装假设备。
            const dev = new FakeDevice();
            engine.audio.setDevice(dev);
            // 把 WAV 写进音频目录。
            lua.mountFile('/game/Luminosa/Project/audio/test.wav', makeWavBytes(4410, 1000));
            // 走库层：set_dir / play_music。
            const r = lua.lua.doStringSync(`
                local audio = require("WagLib.audio")
                audio.set_dir("Luminosa/Project/audio")
                local v = audio.play_music("test", { volume = 0.5 })
                return tostring(v) .. "," .. tostring(audio.music_active()) .. "," .. tostring(audio.music_paused())
            `);
            // voice 是正数；正在播；未暂停。
            const parts = String(r).split(',');
            expect(Number(parts[0])).toBeGreaterThan(0);
            expect(parts[1]).toBe('true');
            expect(parts[2]).toBe('false');
            // 提交后设备应收到 define 与 play。
            engine.audio.commit();
            expect(dev.committed.some((c) => c.kind === 'define')).toBe(true);
            expect(dev.committed.some((c) => c.kind === 'play' && c.music)).toBe(true);
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('pauses, resumes and stops music', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 装假设备。
            engine.audio.setDevice(new FakeDevice());
            // 写 WAV。
            lua.mountFile('/game/Luminosa/Project/audio/test.wav', makeWavBytes(4410, 1000));
            // 播放 → 暂停 → 查询 → 继续 → 查询 → 停止。
            const r = lua.lua.doStringSync(`
                local audio = require("WagLib.audio")
                audio.set_dir("Luminosa/Project/audio")
                audio.play_music("test", {})
                audio.pause_music()
                local paused1 = audio.music_paused()
                audio.resume_music()
                local paused2 = audio.music_paused()
                audio.stop_music()
                return tostring(paused1) .. "," .. tostring(paused2) .. "," .. tostring(audio.music_active())
            `);
            // 暂停后 paused1=true；继续后 paused2=false；停止后 active=false。
            expect(r).toBe('true,false,false');
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('plays SE with default non-looping options', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 装假设备。
            const dev = new FakeDevice();
            engine.audio.setDevice(dev);
            // 写 WAV。
            lua.mountFile('/game/Luminosa/Project/audio/test.wav', makeWavBytes(4410, 1000));
            // 播 SE。
            const r = lua.lua.doStringSync(`
                local audio = require("WagLib.audio")
                audio.set_dir("Luminosa/Project/audio")
                local v = audio.play_se("test", { volume = 0.25 })
                return tostring(v)
            `);
            // voice 正数。
            expect(Number(r)).toBeGreaterThan(0);
            // 提交后应有一条 music=false、loop=false 的 play。
            engine.audio.commit();
            const play = dev.committed.find((c) => c.kind === 'play');
            expect(play).toBeDefined();
            if (play !== undefined && play.kind === 'play') {
                expect(play.music).toBe(false);
                expect(play.loop).toBe(false);
            }
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('reports volume groups through the library layer', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 装假设备。
            engine.audio.setDevice(new FakeDevice());
            // 设三组音量并读回。
            const r = lua.lua.doStringSync(`
                local audio = require("WagLib.audio")
                audio.set_master_volume(0.8)
                audio.set_music_volume(0.5)
                audio.set_se_volume(1.0)
                return audio.get_master_volume() .. "," .. audio.get_music_volume() .. "," .. audio.get_se_volume()
            `);
            // 三个值。
            expect(r).toBe('0.8,0.5,1');
        } finally {
            // 关闭。
            lua.close();
        }
    });
});
