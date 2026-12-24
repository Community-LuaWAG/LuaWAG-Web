// =============================================================================
//  tests/audio-system.test.ts
//
//  AudioSystem（主线程侧）的单元测试：用假设备记录命令。
//
//  【测试什么】
//    · register 发 define 命令并返回句柄；lookup / duration 工作
//    · 同名覆盖：旧句柄失效、发 release、槽位复用
//    · 无效句柄 play 抛错（调用方转 L3）
//    · 循环区间 / start_frame 校验
//    · 静音模式：play 返回 0，命令不提交
//    · 命令排队后 commit 一次性提交
//    · voice 查询：is_active / is_paused
//    · 三组音量读写
//    · 回执更新本地表与 BGM 记录
// =============================================================================

import { describe, expect, it } from 'vitest';
import { AudioSystem } from '../src/audio/audio';
import type { AudioCommand, AudioDevice, AudioReceipt } from '../src/audio/device';

/// 假设备：记录提交的命令。
class FakeDevice implements AudioDevice {
    /// 是否可用。
    public avail = true;
    /// 已提交的命令。
    public committed: AudioCommand[] = [];
    /// 回执回调。
    public onMessage: ((r: AudioReceipt) => void) | null = null;
    /// 设备是否可用。
    available(): boolean {
        return this.avail;
    }
    /// 记录命令。
    commit(commands: AudioCommand[]): void {
        this.committed.push(...commands);
    }
    /// 关闭。
    shutdown(): void {
        this.avail = false;
    }
}

/// 建一个已装设备的系统。
function makeSystem(): { sys: AudioSystem; dev: FakeDevice } {
    // 建系统。
    const sys = new AudioSystem();
    // 建假设备。
    const dev = new FakeDevice();
    // 装设备。
    sys.setDevice(dev);
    // 返回。
    return { sys, dev };
}

/// 一段解码结果。
function pcm(frames: number, value = 1000) {
    // 交错 s16。
    const samples = new Int16Array(frames * 2);
    samples.fill(value);
    return { samples, frames, channels: 2, rate: 44100 };
}

describe('AudioSystem', () => {
    it('registers PCM, queues a define command and returns a handle', () => {
        // 建系统。
        const { sys, dev } = makeSystem();
        // 登记。
        const h = sys.register('a', pcm(4410));
        // 句柄非 0。
        expect(h).toBeGreaterThan(0);
        // lookup 能查到。
        expect(sys.lookup('a')).toBe(h);
        // 时长 0.1 秒。
        expect(sys.duration(h)).toBeCloseTo(0.1, 6);
        // 提交后应有 define 命令。
        sys.commit();
        expect(dev.committed.some((c) => c.kind === 'define')).toBe(true);
    });

    it('invalidates old handles when the same name is overwritten', () => {
        // 建系统。
        const { sys, dev } = makeSystem();
        // 登记两次。
        const h1 = sys.register('a', pcm(4410));
        const h2 = sys.register('a', pcm(8820));
        // 句柄不同。
        expect(h2).not.toBe(h1);
        // 旧句柄时长失效。
        expect(sys.duration(h1)).toBe(-1);
        // 新句柄有效。
        expect(sys.duration(h2)).toBeCloseTo(0.2, 6);
        // 提交后应有 release（旧句柄）。
        sys.commit();
        expect(dev.committed.some((c) => c.kind === 'release')).toBe(true);
    });

    it('rejects invalid handles and bad loop ranges', () => {
        // 建系统。
        const { sys } = makeSystem();
        // 无效句柄。
        expect(() => sys.play(12345, 1, 0, false, false, 0, 0, 0)).toThrow(/句柄/);
        // 登记一份 100 帧。
        const h = sys.register('a', pcm(100));
        // 循环区间非法（start >= end）。
        expect(() => sys.play(h, 1, 0, true, false, 50, 10, 0)).toThrow(/循环区间/);
        // loop_end 超出总帧数。
        expect(() => sys.play(h, 1, 0, true, false, 0, 200, 0)).toThrow(/循环区间/);
        // start_frame 越界。
        expect(() => sys.play(h, 1, 0, false, false, 0, 0, 100)).toThrow(/start_frame/);
        // 循环时 start_frame >= loop_end。
        expect(() => sys.play(h, 1, 0, true, false, 0, 50, 50)).toThrow(/start_frame/);
    });

    it('returns 0 from play when muted and drops commands', () => {
        // 没有设备的系统（静音模式）。
        const sys = new AudioSystem();
        // 登记一份 PCM（仍能登记，但不排队到设备）。
        const h = sys.register('a', pcm(100));
        // play 返回 0。
        expect(sys.play(h, 1, 0, false, false, 0, 0, 0)).toBe(0);
        // 静音标志。
        expect(sys.isMuted()).toBe(true);
        expect(sys.available()).toBe(false);
    });

    it('commits queued commands in one batch', () => {
        // 建系统。
        const { sys, dev } = makeSystem();
        // 登记。
        const h = sys.register('a', pcm(1000));
        // 提交 define。
        sys.commit();
        // 清空记录。
        dev.committed = [];
        // 排三条命令。
        const id = sys.play(h, 1, 0, false, false, 0, 0, 0);
        sys.setVoiceVolume(id, 0.5);
        sys.setVoicePan(id, -1);
        // 还没提交：设备没收到。
        expect(dev.committed.length).toBe(0);
        // 提交。
        sys.commit();
        // 三条命令。
        expect(dev.committed.map((c) => c.kind)).toEqual(['play', 'set_volume', 'set_pan']);
    });

    it('tracks active and paused state locally', () => {
        // 建系统。
        const { sys } = makeSystem();
        // 登记并播放。
        const h = sys.register('a', pcm(1000));
        const id = sys.play(h, 1, 0, false, false, 0, 0, 0);
        // 活跃。
        expect(sys.isActive(id)).toBe(true);
        // 暂停。
        sys.pause(id);
        expect(sys.isPaused(id)).toBe(true);
        // 继续。
        sys.resume(id);
        expect(sys.isPaused(id)).toBe(false);
        // 停止。
        sys.stop(id);
        // 停止本身不立刻改活跃（等回执）。
        expect(sys.isActive(id)).toBe(true);
    });

    it('updates local state from receipts', () => {
        // 建系统。
        const { sys, dev } = makeSystem();
        // 登记并播放 BGM。
        const h = sys.register('a', pcm(1000));
        const id = sys.play(h, 1, 0, true, true, 0, 0, 0);
        // 当前 BGM。
        expect(sys.currentMusic()).toEqual({ voice: id, handle: h });
        // 模拟渲染端发回 finish 与 music 回执。
        dev.onMessage?.({ type: 'finish', id });
        dev.onMessage?.({ type: 'music', voice: 0, handle: 0 });
        // 活跃表清掉、BGM 清空。
        expect(sys.isActive(id)).toBe(false);
        expect(sys.currentMusic()).toEqual({ voice: 0, handle: 0 });
    });

    it('clamps and reports the three volume groups', () => {
        // 建系统。
        const { sys, dev } = makeSystem();
        // 设音量（含越界值）。
        sys.setMasterVolume(2);
        sys.setMusicVolume(-1);
        sys.setSeVolume(0.5);
        // 读回（被夹到 0..1）。
        expect(sys.masterVolumeValue()).toBe(1);
        expect(sys.musicVolumeValue()).toBe(0);
        expect(sys.seVolumeValue()).toBe(0.5);
        // 提交后有 3 条 group_volume 命令。
        sys.commit();
        expect(dev.committed.filter((c) => c.kind === 'group_volume').length).toBe(3);
    });

    it('unloads by name and invalidates the handle', () => {
        // 建系统。
        const { sys } = makeSystem();
        // 登记。
        const h = sys.register('a', pcm(100));
        // 卸载。
        sys.unload('a');
        // lookup 找不到。
        expect(sys.lookup('a')).toBeUndefined();
        // 句柄时长失效。
        expect(sys.duration(h)).toBe(-1);
        // 再卸载一次（幂等）。
        expect(() => sys.unload('a')).not.toThrow();
    });

    it('reports current spectrum as copies', () => {
        // 建系统。
        const { sys, dev } = makeSystem();
        // 推一份频谱回执。
        const bands = new Float32Array(32).fill(0.5);
        const wave = new Float32Array(128).fill(0.25);
        dev.onMessage?.({ type: 'spectrum', bands, wave });
        // 读回。
        const f = sys.readSpectrum();
        expect(f.bands[0]).toBe(0.5);
        expect(f.wave[0]).toBe(0.25);
        // 改读到的数组不影响内部。
        f.bands[0] = 0;
        expect(sys.readSpectrum().bands[0]).toBe(0.5);
    });
});
