// =============================================================================
//  src/audio/device.ts
//
//  音频设备接口：主线程与音频渲染端（Web 端是 AudioWorklet）之间的契约。
//
//  【为什么单列一个接口】
//    · 主线程的 AudioSystem 只负责“资源表 + 命令排队 + 状态查询”；
//    · 真正混音在音频渲染端（原生是 SDL 音频线程，Web 是 AudioWorklet）；
//    · Node 测试里可以注入假设备，不需要浏览器。
//
//  【消息方向】
//    · 主线程 → 渲染端：命令批次（commit 时一次性发出，保证顺序）；
//    · 渲染端 → 主线程：回执（voice 结束 / BGM 槽变化）与频谱快照。
// =============================================================================

import type { SpectrumFrame } from './spectrum';

// -----------------------------------------------------------------------------
//  命令（主线程 → 渲染端）
// -----------------------------------------------------------------------------

/// 一条音频命令（与原生 `system::cmd_kind` 对应）。
export type AudioCommand =
    /// 定义一份 PCM：句柄 → 交错 s16 数据（数据副本由调用方转移）。
    | { kind: 'define'; handle: number; frames: number; buffer: ArrayBuffer }
    /// 释放一份 PCM 的名字映射（正在播的 voice 仍持有数据引用）。
    | { kind: 'release'; handle: number }
    /// 播放：返回的 voice id 由主线程生成。
    | {
          kind: 'play';
          id: number;
          handle: number;
          volume: number;
          pan: number;
          loop: boolean;
          music: boolean;
          loopStart: number;
          loopEnd: number;
          startFrame: number;
      }
    /// 停止一个 voice。
    | { kind: 'stop'; id: number }
    /// 暂停一个 voice（位置保留）。
    | { kind: 'pause'; id: number }
    /// 继续一个 voice。
    | { kind: 'resume'; id: number }
    /// 改一个 voice 的音量。
    | { kind: 'set_volume'; id: number; volume: number }
    /// 改一个 voice 的平衡。
    | { kind: 'set_pan'; id: number; pan: number }
    /// 停止全部（含 BGM 槽）。
    | { kind: 'stop_all' }
    /// 暂停全部。
    | { kind: 'pause_all' }
    /// 继续全部。
    | { kind: 'resume_all' }
    /// 只停止 SE（热重载用；BGM 槽不动）。
    | { kind: 'stop_all_se' }
    /// 改一组音量（master / music / se）。
    | { kind: 'group_volume'; group: 'master' | 'music' | 'se'; value: number };

// -----------------------------------------------------------------------------
//  回执（渲染端 → 主线程）
// -----------------------------------------------------------------------------

/// 渲染端发回主线程的消息。
export type AudioReceipt =
    /// 一个 voice 结束（含被抢占、被替换、播完）。
    | { type: 'finish'; id: number }
    /// BGM 槽变化：voice=0 表示清空。
    | { type: 'music'; voice: number; handle: number }
    /// 频谱快照。
    | { type: 'spectrum'; bands: Float32Array; wave: Float32Array };

// -----------------------------------------------------------------------------
//  设备接口
// -----------------------------------------------------------------------------

/// 音频设备（渲染端）的最小接口。
export interface AudioDevice {
    /// 设备是否可用（不可用 ⇒ 静音模式，play 返回 0）。
    available(): boolean;
    /// 提交一批命令。`transfer` 里是要转移所有权的 ArrayBuffer。
    commit(commands: AudioCommand[], transfer: ArrayBuffer[]): void;
    /// 收到渲染端消息时调用（由 AudioSystem 设置）。
    onMessage: ((receipt: AudioReceipt) => void) | null;
    /// 关闭设备。
    shutdown(): void;
}

/// 一份频谱快照（设备读回的字段）。
export type AudioSpectrum = SpectrumFrame;
