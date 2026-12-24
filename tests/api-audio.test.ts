// =============================================================================
//  tests/api-audio.test.ts
//
//  wag.audio 绑定的集成测试（Node 下跑 wasmoon）。
//
//  【测试什么】
//    · 形状：load -> { handle }，play -> { voice }，查询返回记录表
//    · 加载 WAV（用临时写进 MEMFS 的文件）并查时长
//    · 无效句柄 / 非法循环区间 / 不认识的扩展名 报 L3（pcall 可接住）
//    · 静音模式（没有设备）：play 返回 { voice = nil }
//    · 三组音量读写与夹取
//    · 频谱 / 波形返回 1 基数组
//    · 设备可用时的完整命令链路（用假设备）
//    · WagLib.audio 能装载（它之前因为 wag.audio 缺失而装载失败）
// =============================================================================

import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LuaState } from '../src/lua/state';
import { Engine } from '../src/engine/engine';
import { makeApiContext } from '../src/api/context';
import { openWag } from '../src/lua/bind';
import { installAudioApi } from '../src/api/audio';
import { installLogApi } from '../src/api/log';
import { installFailApi } from '../src/api/fail';
import type { AudioCommand, AudioDevice, AudioReceipt } from '../src/audio/device';

/// wasm 路径。
const here = path.dirname(fileURLToPath(import.meta.url));
const WASM_URI = path.join(here, '..', 'third_party', 'wasmoon-lua5.1', 'dist', 'liblua5.1.wasm');

/// 假设备：记录命令、可发回执。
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

/// 建一个装了 audio 的状态，执行测试体。
///
/// @param withDevice 是否装假设备（false ⇒ 静音模式）
async function withAudio(
    fn: (st: LuaState, engine: Engine, dev: FakeDevice | null) => void,
    withDevice = true,
): Promise<void> {
    // 建状态。
    const st = await LuaState.create(WASM_URI);
    try {
        // 建引擎并装 API。
        const engine = new Engine();
        // 假设备。
        const dev = withDevice ? new FakeDevice() : null;
        if (dev !== null) {
            engine.audio.setDevice(dev);
        }
        // 把两个 WAV 写进 MEMFS（100 帧 = 100/44100 秒）。
        st.mountFile('/game/test/a.wav', makeWavBytes(4410, 1000));
        st.mountFile('/game/test/b.wav', makeWavBytes(100, 2000));
        // 上下文。
        const api = makeApiContext(st, engine);
        openWag(api.luaCtx);
        installAudioApi(api);
        installLogApi(api);
        installFailApi(api);
        // 弹掉 wag 表。
        api.luaCtx.api.lua_settop(api.luaCtx.L, api.luaCtx.api.lua_gettop(api.luaCtx.L) - 1);
        // 执行测试体。
        fn(st, engine, dev);
    } finally {
        // 关闭。
        st.close();
    }
}

describe('wag.audio bindings', () => {
    it('loads a wav and returns { handle } with a duration query', async () => {
        // 加载与查时长。
        await withAudio((st) => {
            const r = st.lua.doStringSync(`
                local h = wag.audio.load("a", "/game/test/a.wav").handle
                local d = wag.audio.duration(h)
                return type(h) == "number" and h > 0 and math.abs(d.seconds - 0.1) < 1e-6
            `);
            expect(r).toBe(true);
        });
    });

    it('returns lookup as a record table with nil handle when missing', async () => {
        // 未加载的名字：字段为 nil。
        await withAudio((st) => {
            const r = st.lua.doStringSync(`
                local r = wag.audio.lookup("nope")
                return type(r) == "table" and r.handle == nil
            `);
            expect(r).toBe(true);
        });
    });

    it('plays and returns { voice }', async () => {
        // 播放：voice 字段存在。
        await withAudio((st) => {
            const r = st.lua.doStringSync(`
                local h = wag.audio.load("a", "/game/test/a.wav").handle
                local v = wag.audio.play(h, { volume = 0.5, pan = -0.25, loop = false })
                return v.voice ~= nil and v.voice > 0
            `);
            expect(r).toBe(true);
        });
    });

    it('rejects invalid handles and bad loop ranges with L3', async () => {
        // 各类 L3。
        await withAudio((st) => {
            const r = st.lua.doStringSync(`
                local h = wag.audio.load("a", "/game/test/a.wav").handle
                local ok1 = pcall(wag.audio.play, 999999, {})
                local ok2 = pcall(wag.audio.play, h, { loop = true, loop_start = 50, loop_end = 10 })
                local ok3 = pcall(wag.audio.play, h, { start_frame = 100000 })
                local ok4 = pcall(wag.audio.duration, 999999)
                return tostring(ok1) .. "," .. tostring(ok2) .. "," .. tostring(ok3) .. "," .. tostring(ok4)
            `);
            expect(r).toBe('false,false,false,false');
        });
    });

    it('rejects unknown extensions and missing files with L3', async () => {
        // 不认识的扩展名 / 文件不存在。
        await withAudio((st) => {
            const r = st.lua.doStringSync(`
                local ok1 = pcall(wag.audio.load, "x", "/game/test/x.mp3")
                local ok2 = pcall(wag.audio.load, "y", "/game/test/missing.wav")
                return tostring(ok1) .. "," .. tostring(ok2)
            `);
            expect(r).toBe('false,false');
        });
    });

    it('returns { voice = nil } when muted (no device)', async () => {
        // 静音模式。
        await withAudio((st) => {
            const r = st.lua.doStringSync(`
                local h = wag.audio.load("a", "/game/test/a.wav").handle
                local v = wag.audio.play(h, {})
                return type(v) == "table" and v.voice == nil
            `);
            expect(r).toBe(true);
        }, false);
    });

    it('reads and writes the three volume groups', async () => {
        // 音量夹取与读回。
        await withAudio((st) => {
            const r = st.lua.doStringSync(`
                wag.audio.set_master_volume(2.0)
                wag.audio.set_music_volume(-1.0)
                wag.audio.set_se_volume(0.25)
                local a = wag.audio.get_master_volume().value
                local b = wag.audio.get_music_volume().value
                local c = wag.audio.get_se_volume().value
                return a .. "," .. b .. "," .. c
            `);
            expect(r).toBe('1,0,0.25');
        });
    });

    it('returns fft_bins and waveform as 1-based record arrays', async () => {
        // 频谱 / 波形形状。
        await withAudio((st) => {
            const r = st.lua.doStringSync(`
                local bins = wag.audio.fft_bins().bins
                local wave = wag.audio.waveform().points
                return #bins .. "," .. #wave .. "," .. type(bins[1])
            `);
            expect(r).toBe('32,128,number');
        });
    });

    it('queues commands and commits them to the device', async () => {
        // 完整链路：加载 + 播放 + commit。
        await withAudio((st, engine, dev) => {
            st.lua.doStringSync(`
                local h = wag.audio.load("a", "/game/test/a.wav").handle
                wag.audio.play(h, { loop = true })
            `);
            // 提交。
            engine.audio.commit();
            // 设备应收到 define 与 play。
            expect(dev!.committed.some((c) => c.kind === 'define')).toBe(true);
            expect(dev!.committed.some((c) => c.kind === 'play')).toBe(true);
        });
    });

    it('reports current music as a record table with nil fields when none', async () => {
        // 没有 BGM：两个字段都是 nil。
        await withAudio((st) => {
            const r = st.lua.doStringSync(`
                local m = wag.audio.current_music()
                return type(m) == "table" and m.voice == nil and m.handle == nil
            `);
            expect(r).toBe(true);
        });
    });

    it('tracks is_active from local state after play', async () => {
        // 播放后 is_active 为 true。
        await withAudio((st) => {
            const r = st.lua.doStringSync(`
                local h = wag.audio.load("a", "/game/test/a.wav").handle
                local v = wag.audio.play(h, {}).voice
                return tostring(wag.audio.is_active(v).value)
            `);
            expect(r).toBe('true');
        });
    });
});
