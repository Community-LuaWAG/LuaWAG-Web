// =============================================================================
//  src/audio/audio.ts
//
//  音频子系统（主线程侧）：PCM 资源表、voice 表、命令队列。
//
//  【与原生版的结构对照】
//    原生 `system` 同时管主线程与音频线程；Web 端把“混音”搬到 AudioWorklet
//    （`mixer.ts`），主线程这侧只负责：
//      · 资源：按名字登记 / 查找 / 卸载，句柄 = (代数 << 21) | 槽位；
//      · 播放：校验参数、分配 voice id、把命令排进本帧队列；
//      · 查询：is_active / is_paused / 三组音量 / 频谱快照。
//
//  【为什么主线程也要有 voice 表】
//    `is_active` / `is_paused` 是同步查询，不能等音频线程回执（回执是异步的）。
//    原生用“主线程侧的 active_ / paused_ 表 + 回执驱动”保持本帧一致；
//    这里同样：播放/停止/暂停时立刻更新本地表，回执回来时再校正。
//
//  【句柄编码】与原版一致：`(gen << 21) | slot`；槽位 21 位（0x1FFFFF）。
//    句柄是 53 位内的整数，Lua double 可精确表示。
// =============================================================================

import type { AudioCommand, AudioDevice, AudioReceipt } from './device';
import type { DecodedAudio } from './wav';
import { SAMPLE_RATE, CHANNELS } from './wav';
import type { SpectrumFrame } from './spectrum';
import { clamp01, clampPan } from './mix';

// -----------------------------------------------------------------------------
//  常量
// -----------------------------------------------------------------------------

/// 槽位掩码（21 位）。
const HANDLE_INDEX_MASK = 0x1fffff;

/// 一帧最多投递多少条命令（与原生 kMaxPending 一致）。
export const MAX_PENDING = 1024;

/// 一条 PCM 资源。
interface PcmSlot {
    /// 交错 s16（空表示未加载 / 已卸载）。
    samples: Int16Array;
    /// 采样帧数。
    frames: number;
    /// 代数（同名覆盖 / 卸载时 +1）。
    gen: number;
}

// -----------------------------------------------------------------------------
//  AudioSystem
// -----------------------------------------------------------------------------

/// 音频子系统（主线程侧）。
export class AudioSystem {
    /// 设备（没有设备 ⇒ 静音模式）。
    private device: AudioDevice | null = null;
    /// 是否处于静音模式（设备不可用）。
    private muted = true;
    /// 槽位表（下标即槽位）。
    private readonly slots: PcmSlot[] = [];
    /// 空闲槽位表。
    private readonly freeSlots: number[] = [];
    /// 名字 → 槽位。
    private readonly byName = new Map<string, number>();
    /// 下一个 voice id。
    private nextVoiceId = 1;
    /// 本帧待提交命令。
    private pending: AudioCommand[] = [];
    /// 本帧待转移的 ArrayBuffer（PCM 数据）。
    private pendingTransfer: ArrayBuffer[] = [];
    /// 活跃 voice 表：voice id → true。
    private readonly active = new Set<number>();
    /// 暂停 voice 表。
    private readonly paused = new Set<number>();
    /// 当前 BGM 的 voice 与句柄（0 = 无）。
    private musicVoice = 0;
    private musicHandle = 0;
    /// 三组音量（线性 0..1）。
    private masterVolume = 1.0;
    private musicVolume = 1.0;
    private seVolume = 1.0;
    /// 最近一次频谱快照。
    private spectrum: SpectrumFrame = {
        bands: new Float32Array(32),
        wave: new Float32Array(128),
    };
    /// 是否已经警告过发送队列满（只警告一次）。
    private warnedQueueFull = false;

    // -------------------------------------------------------------------------
    //  设备
    // -------------------------------------------------------------------------

    /// 安装设备并进入可用状态（设备可用时解除静音）。
    setDevice(device: AudioDevice | null): void {
        // 保存设备。
        this.device = device;
        // 静音模式 = 没有设备或设备不可用。
        this.muted = device === null || !device.available();
        // 让设备把回执送回本对象。
        if (device !== null) {
            device.onMessage = (r) => this.onReceipt(r);
        }
    }

    /// 是否处于静音模式。
    isMuted(): boolean {
        // 返回静音标志。
        return this.muted;
    }

    /// 设备是否可用。
    available(): boolean {
        // 静音模式 ⇒ 不可用。
        return !this.muted;
    }

    /// 关闭设备。
    shutdown(): void {
        // 关设备。
        this.device?.shutdown();
        // 设备置空并进入静音。
        this.device = null;
        this.muted = true;
    }

    /// 收到渲染端回执。
    private onReceipt(r: AudioReceipt): void {
        // 按类型处理。
        if (r.type === 'finish') {
            // voice 结束（含被抢）：从活跃表与暂停表移除。
            this.active.delete(r.id);
            this.paused.delete(r.id);
        } else if (r.type === 'music') {
            // BGM 槽变化。
            this.musicVoice = r.voice;
            this.musicHandle = r.handle;
        } else {
            // 频谱快照。
            this.spectrum = { bands: r.bands, wave: r.wave };
        }
    }

    // -------------------------------------------------------------------------
    //  资源
    // -------------------------------------------------------------------------

    /// 按名字登记一段已解码的 PCM，返回句柄。
    ///
    /// 【同名覆盖】旧句柄立刻失效（代数 +1）；旧数据发 release，由渲染端
    ///   在没人播时真正丢弃（与原生“有人播就留到播完”一致）。
    register(name: string, decoded: DecodedAudio): number {
        // 旧槽位（同名覆盖时）。
        const oldSlot = this.byName.get(name);
        // 如果同名已存在：让旧句柄失效，并回收槽位。
        if (oldSlot !== undefined) {
            // 旧槽位。
            const old = this.slots[oldSlot]!;
            // 旧句柄（用于发 release）。
            const oldHandle = (old.gen << 21) | oldSlot;
            // 代数 +1（旧句柄立刻失效）。
            old.gen += 1;
            // 主线程侧的旧数据可以丢了（渲染端有自己的副本）。
            old.samples = new Int16Array(0);
            old.frames = 0;
            // 释放旧数据（渲染端按引用决定何时丢弃）。
            this.queueCommand({ kind: 'release', handle: oldHandle });
            // 槽位回空闲表（可复用）。
            this.freeSlots.push(oldSlot);
        }
        // 分配槽位：优先空闲槽（且没有在用的数据）。
        let slot = -1;
        while (this.freeSlots.length > 0) {
            // 弹一个候选。
            const candidate = this.freeSlots.pop()!;
            // 空槽（frames==0）才可复用。
            if (this.slots[candidate]!.frames === 0) {
                slot = candidate;
                break;
            }
        }
        // 没有可用空闲槽：新建。
        if (slot < 0) {
            // 槽位 = 当前长度。
            slot = this.slots.length;
            // 新槽。
            this.slots.push({ samples: new Int16Array(0), frames: 0, gen: 0 });
        }
        // 写槽位。
        const s = this.slots[slot]!;
        // 保存采样。
        s.samples = decoded.samples;
        s.frames = decoded.frames;
        // 代数：新槽从 1 开始，复用槽 +1。
        s.gen = s.gen === 0 ? 1 : s.gen + 1;
        // 登记名字。
        this.byName.set(name, slot);
        // 句柄。
        const handle = (s.gen << 21) | slot;
        // 拷贝一份数据交给渲染端（渲染端需要独立的 ArrayBuffer）。
        // 【为什么拷贝】主线程的 Int16Array 仍要用于 duration 查询等；
        //   而 ArrayBuffer 转移后主线程就失去它。第一版直接拷贝，量不大。
        const copy = s.samples.slice();
        // 发 define 命令。
        this.queueCommand(
            {
                kind: 'define',
                handle,
                frames: s.frames,
                buffer: copy.buffer as ArrayBuffer,
            },
            copy.buffer as ArrayBuffer,
        );
        // 返回句柄。
        return handle;
    }

    /// 卸载一个名字（幂等）。
    unload(name: string): void {
        // 找不到就返回。
        const slot = this.byName.get(name);
        if (slot === undefined) {
            return;
        }
        // 从名字表移除。
        this.byName.delete(name);
        // 槽位。
        const s = this.slots[slot]!;
        // 旧句柄。
        const oldHandle = (s.gen << 21) | slot;
        // 代数 +1（旧句柄失效）。
        s.gen += 1;
        // 数据清空（主线程侧；渲染端按 release 自己决定）。
        s.samples = new Int16Array(0);
        s.frames = 0;
        // 槽位回空闲表。
        this.freeSlots.push(slot);
        // 发 release。
        this.queueCommand({ kind: 'release', handle: oldHandle });
    }

    /// 按名字查句柄（不报错）。
    lookup(name: string): number | undefined {
        // 查槽位。
        const slot = this.byName.get(name);
        if (slot === undefined) {
            return undefined;
        }
        // 槽位。
        const s = this.slots[slot]!;
        // 没数据 ⇒ 没有。
        if (s.frames === 0) {
            return undefined;
        }
        // 句柄。
        return (s.gen << 21) | slot;
    }

    /// 按句柄查时长（秒）；无效句柄 ⇒ -1。
    duration(handle: number): number {
        // 拆槽位与代数。
        const slot = handle & HANDLE_INDEX_MASK;
        const gen = Math.floor(handle / (HANDLE_INDEX_MASK + 1));
        // 槽位越界。
        if (slot < 0 || slot >= this.slots.length) {
            return -1.0;
        }
        // 槽位。
        const s = this.slots[slot]!;
        // 代数不符 / 没有数据。
        if (s.gen === 0 || s.gen !== gen || s.frames === 0) {
            return -1.0;
        }
        // 秒数。
        return s.frames / SAMPLE_RATE;
    }

    /// 按句柄取 PCM（校验用）；无效句柄 ⇒ null。
    private pcmOf(handle: number): PcmSlot | null {
        // 拆槽位与代数。
        const slot = handle & HANDLE_INDEX_MASK;
        const gen = Math.floor(handle / (HANDLE_INDEX_MASK + 1));
        // 槽位越界。
        if (slot < 0 || slot >= this.slots.length) {
            return null;
        }
        // 槽位。
        const s = this.slots[slot]!;
        // 代数不符 / 没有数据。
        if (s.gen === 0 || s.gen !== gen || s.frames === 0) {
            return null;
        }
        // 有效。
        return s;
    }

    // -------------------------------------------------------------------------
    //  播放
    // -------------------------------------------------------------------------

    /// 请求播放。返回 voice id（**总是返回**；池满时抢最早的）。
    ///
    /// 【参数校验】句柄无效 / 循环区间非法 / start_frame 越界 ⇒ 抛 Error（调用方转 L3）。
    /// 【静音模式】返回 0（与原生一致：设备不可用时 play 返回 0）。
    play(
        handle: number,
        volume: number,
        pan: number,
        loop: boolean,
        music: boolean,
        loopStart: number,
        loopEnd: number,
        startFrame: number,
    ): number {
        // 静音模式：返回 0。
        if (this.muted) {
            return 0;
        }
        // 取 PCM。
        const pcm = this.pcmOf(handle);
        // 句柄无效。
        if (pcm === null) {
            throw new Error('wag.audio.play 的句柄: 不是有效音频句柄（同名覆盖 / 卸载后旧句柄失效）');
        }
        // voice id。
        const id = this.nextVoiceId++;
        // 循环区间（采样帧）。
        let ls = 0;
        let le = pcm.frames;
        // 循环时校验区间。
        if (loop) {
            // 取参数。
            ls = loopStart;
            le = loopEnd === 0 ? pcm.frames : loopEnd;
            // 非法区间。
            if (ls >= le || ls >= pcm.frames || le > pcm.frames) {
                throw new Error(
                    `wag.audio.play 的循环区间: loop_start=${ls} loop_end=${le}（总帧数 ${pcm.frames}），` +
                        '需要 0 <= loop_start < loop_end <= 总帧数（单位是采样帧）',
                );
            }
        }
        // 起点校验。
        if (startFrame >= pcm.frames) {
            throw new Error(
                `wag.audio.play 的 start_frame: ${startFrame}（总帧数 ${pcm.frames}），` +
                    '需要 0 <= start_frame < 总帧数（单位是采样帧）',
            );
        }
        // 循环时起点必须早于 loop_end。
        if (loop && startFrame >= le) {
            throw new Error(
                `wag.audio.play 的 start_frame: ${startFrame}（loop_end = ${le}），` +
                    '循环时 start_frame < loop_end（否则一开始就回绕）',
            );
        }
        // 队列满：丢弃并只警告一次。
        if (this.pending.length >= MAX_PENDING) {
            if (!this.warnedQueueFull) {
                this.warnedQueueFull = true;
            }
            // 仍然返回 id（与原生一致）。
            this.active.add(id);
            return id;
        }
        // 排队。
        this.queueCommand({
            kind: 'play',
            id,
            handle,
            volume: clamp01(volume),
            pan: clampPan(pan),
            loop,
            music,
            loopStart: ls,
            loopEnd: le,
            startFrame,
        });
        // 本地记活跃。
        this.active.add(id);
        // 主线程侧 BGM 记录。
        if (music) {
            this.musicVoice = id;
            this.musicHandle = handle;
        }
        // 返回 id。
        return id;
    }

    /// 停止一个 voice。
    stop(voice: number): void {
        // 静音模式 / voice=0：不做。
        if (this.muted || voice === 0) {
            return;
        }
        // 排队。
        this.queueCommand({ kind: 'stop', id: voice });
    }

    /// 暂停一个 voice（位置保留）。
    pause(voice: number): void {
        // 静音模式 / voice=0：不做。
        if (this.muted || voice === 0) {
            return;
        }
        // 排队。
        this.queueCommand({ kind: 'pause', id: voice });
        // 本地记暂停。
        this.paused.add(voice);
    }

    /// 继续一个 voice。
    resume(voice: number): void {
        // 静音模式 / voice=0：不做。
        if (this.muted || voice === 0) {
            return;
        }
        // 排队。
        this.queueCommand({ kind: 'resume', id: voice });
        // 本地清暂停。
        this.paused.delete(voice);
    }

    /// 暂停全部。
    pauseAll(): void {
        // 静音模式：不做。
        if (this.muted) {
            return;
        }
        // 排队。
        this.queueCommand({ kind: 'pause_all' });
        // 本地：所有活跃 voice 记暂停。
        for (const id of this.active) {
            this.paused.add(id);
        }
    }

    /// 继续全部。
    resumeAll(): void {
        // 静音模式：不做。
        if (this.muted) {
            return;
        }
        // 排队。
        this.queueCommand({ kind: 'resume_all' });
        // 本地清暂停。
        this.paused.clear();
    }

    /// 停止全部。
    stopAll(): void {
        // 静音模式：不做。
        if (this.muted) {
            return;
        }
        // 排队。
        this.queueCommand({ kind: 'stop_all' });
    }

    /// 只停止 SE（热重载用；BGM 槽不动）。
    stopAllSe(): void {
        // 静音模式：不做。
        if (this.muted) {
            return;
        }
        // 排队。
        this.queueCommand({ kind: 'stop_all_se' });
    }

    /// 改一个 voice 的音量。
    setVoiceVolume(voice: number, volume: number): void {
        // 静音模式 / voice=0：不做。
        if (this.muted || voice === 0) {
            return;
        }
        // 排队。
        this.queueCommand({ kind: 'set_volume', id: voice, volume: clamp01(volume) });
    }

    /// 改一个 voice 的平衡。
    setVoicePan(voice: number, pan: number): void {
        // 静音模式 / voice=0：不做。
        if (this.muted || voice === 0) {
            return;
        }
        // 排队。
        this.queueCommand({ kind: 'set_pan', id: voice, pan: clampPan(pan) });
    }

    /// 一个 voice 是否仍占用（暂停也算）。
    isActive(voice: number): boolean {
        // 查本地活跃表。
        return this.active.has(voice);
    }

    /// 一个 voice 是否暂停。
    isPaused(voice: number): boolean {
        // 查本地暂停表。
        return this.paused.has(voice);
    }

    /// 当前 BGM 的 voice 与句柄（0 = 无）。
    currentMusic(): { voice: number; handle: number } {
        // 返回副本。
        return { voice: this.musicVoice, handle: this.musicHandle };
    }

    // -------------------------------------------------------------------------
    //  三组音量
    // -------------------------------------------------------------------------

    /// 设总音量。
    setMasterVolume(v: number): void {
        // 夹到 0..1。
        this.masterVolume = clamp01(v);
        // 排队（渲染端用）。
        this.queueCommand({ kind: 'group_volume', group: 'master', value: this.masterVolume });
    }

    /// 取总音量。
    masterVolumeValue(): number {
        // 返回当前值。
        return this.masterVolume;
    }

    /// 设音乐组音量。
    setMusicVolume(v: number): void {
        // 夹到 0..1。
        this.musicVolume = clamp01(v);
        // 排队。
        this.queueCommand({ kind: 'group_volume', group: 'music', value: this.musicVolume });
    }

    /// 取音乐组音量。
    musicVolumeValue(): number {
        // 返回当前值。
        return this.musicVolume;
    }

    /// 设音效组音量。
    setSeVolume(v: number): void {
        // 夹到 0..1。
        this.seVolume = clamp01(v);
        // 排队。
        this.queueCommand({ kind: 'group_volume', group: 'se', value: this.seVolume });
    }

    /// 取音效组音量。
    seVolumeValue(): number {
        // 返回当前值。
        return this.seVolume;
    }

    // -------------------------------------------------------------------------
    //  频谱
    // -------------------------------------------------------------------------

    /// 读最近一次频谱快照（拷贝）。
    readSpectrum(): SpectrumFrame {
        // 拷贝返回。
        return {
            bands: this.spectrum.bands.slice(),
            wave: this.spectrum.wave.slice(),
        };
    }

    // -------------------------------------------------------------------------
    //  帧结构调用
    // -------------------------------------------------------------------------

    /// 排空回执（阶段 1）。
    ///
    /// 【Web 端】回执通过 onMessage 异步到达；这里只是留一个显式的同步点
    ///   （与原生 pump 同位置），当前没有额外缓冲需要排空。
    pump(): void {
        // 目前回执直接由 onMessage 更新本地表；无需额外动作。
    }

    /// 把本帧命令压入发送队列（阶段 1）。
    commit(): void {
        // 没有命令：直接返回。
        if (this.pending.length === 0) {
            return;
        }
        // 取设备。
        const device = this.device;
        // 命令与转移缓冲。
        const commands = this.pending;
        const transfer = this.pendingTransfer;
        // 清空本帧队列。
        this.pending = [];
        this.pendingTransfer = [];
        // 没有设备 / 静音：丢弃（与原生“设备不可用 ⇒ 不排队”一致）。
        if (device === null || !device.available()) {
            return;
        }
        // 提交。
        device.commit(commands, transfer);
    }

    /// 把一条命令排进本帧队列。
    private queueCommand(c: AudioCommand, transfer?: ArrayBuffer): void {
        // 本帧队列满：丢弃（与原生 pending_ 上限一致）。
        if (this.pending.length >= MAX_PENDING) {
            // 只警告一次（静默；由 API 层决定是否写日志）。
            this.warnedQueueFull = true;
            return;
        }
        // 排队。
        this.pending.push(c);
        // 有要转移的缓冲：记下。
        if (transfer !== undefined) {
            this.pendingTransfer.push(transfer);
        }
    }

    /// 是否已经警告过队列满。
    queueFullWarned(): boolean {
        // 返回标志。
        return this.warnedQueueFull;
    }

    /// 当前声道数（恒为 2）。
    static channels(): number {
        // 与解码器一致。
        return CHANNELS;
    }
}
