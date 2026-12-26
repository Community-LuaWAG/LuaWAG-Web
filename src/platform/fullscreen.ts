// =============================================================================
//  src/platform/fullscreen.ts
//
//  全屏控制器：把引擎的“全屏请求”落到浏览器的 Fullscreen API（D47 / D113）。
//
//  【为什么单独一个文件】
//    浏览器里 `requestFullscreen()` 返回 Promise 且可能被拒绝（无用户手势），
//    而引擎只在帧末应用请求；这里把“帧末请求 → 平台调用 → 失败回退”收成
//    一个可注入 host 的小类，Node 测试用假 host 验证。
//
//  【为什么失败要回退 none】原生 `apply_pending_fullscreen` 失败时回退窗口模式
//    + L2；Web 端同样：`requestFullscreen` 被拒绝 ⇒ 记 L2、引擎模式回 `none`，
//    保证 `get_fullscreen()` 与真实状态一致。
// =============================================================================

import type { FullscreenMode } from '../engine/engine';

/// 全屏的宿主能力（真实实现是 canvas + document；测试里可替换）。
export interface FullscreenHost {
    /// 当前是否处于全屏。
    isFullscreen(): boolean;
    /// 请求全屏（返回 Promise；被拒绝时 reject）。
    request(): Promise<void>;
    /// 退出全屏。
    exit(): Promise<void>;
}

/// 日志回调。
export type FullscreenLogger = (level: 'record' | 'warn', message: string) => void;

/// 已应用模式变化回调（把真实状态回写给引擎）。
export type FullscreenApplied = (mode: FullscreenMode) => void;

/// 全屏控制器。
export class FullscreenController {
    /// 宿主。
    private readonly host: FullscreenHost;
    /// 日志。
    private readonly log: FullscreenLogger;
    /// 已应用模式变化回调（失败回退 / 外部变化时把引擎模式同步回来）。
    private readonly onApplied: FullscreenApplied;
    /// 上一次已应用的模式（用于去重）。
    private applied: FullscreenMode = 'none';
    /// 最近一次请求过的非 none 模式（浏览器无法区分独占/无边框）。
    private lastNonNone: FullscreenMode = 'borderless';

    /// 构造。
    constructor(host: FullscreenHost, log: FullscreenLogger, onApplied: FullscreenApplied = () => undefined) {
        // 保存。
        this.host = host;
        this.log = log;
        this.onApplied = onApplied;
        // 初始状态与真实全屏对齐。
        this.applied = host.isFullscreen() ? 'borderless' : 'none';
    }

    /// 更新已应用模式并通知（内部用）。
    private setApplied(mode: FullscreenMode): void {
        // 记录。
        this.applied = mode;
        // 通知引擎（回写真实状态）。
        this.onApplied(mode);
    }

    /// 最近一次请求过的非 none 模式（`fullscreenchange` 退出时用）。
    lastNonNoneMode(): FullscreenMode {
        // 返回最近的非 none 模式。
        return this.lastNonNone;
    }

    /// 帧末同步：把引擎当前模式落到平台（D113）。
    ///
    /// 【为什么比较已应用值而不是真实全屏】命令式语义（D47）：只有模式变了才打扰
    ///   平台；同值重复请求不重复调 `requestFullscreen`（会被浏览器拒绝）。
    sync(mode: FullscreenMode): void {
        // 记下非 none 模式（供 Esc 退出后回写）。
        if (mode !== 'none') {
            this.lastNonNone = mode;
        }
        // 没变：跳过。
        if (mode === this.applied) {
            return;
        }
        // 记录本次已应用值（失败时会回退）。
        const previous = this.applied;
        // 置为请求值。
        this.applied = mode;
        // 请求全屏。
        if (mode !== 'none') {
            // 调用平台；失败回退。
            void this.host.request().then(
                () => {
                    // 成功：记一条 L1。
                    this.log('record', `全屏：已进入（${mode}）`);
                    // 通知引擎真实状态（回写模式）。
                    this.onApplied(mode);
                },
                (e: unknown) => {
                    // 被拒绝：记 L2 + 回退（D47：无手势时记 L2 并保持原状）。
                    this.log('warn', `全屏切换失败，回退窗口模式：${e instanceof Error ? e.message : String(e)}`);
                    // 回退到之前的模式。
                    this.applied = previous === 'none' ? 'none' : previous;
                    // 通知引擎回退后的真实状态（避免 get_fullscreen 撒谎）。
                    this.onApplied(this.applied);
                },
            );
        } else {
            // 退出全屏。
            void this.host.exit().then(
                () => {
                    // 成功：记一条 L1。
                    this.log('record', '全屏：已退出');
                    // 通知引擎真实状态。
                    this.onApplied('none');
                },
                (e: unknown) => {
                    // 失败：记 L2（保持当前窗口状态）。
                    this.log('warn', `退出全屏失败，保持当前窗口状态：${e instanceof Error ? e.message : String(e)}`);
                    // 回退到之前的模式。
                    this.applied = previous;
                    // 通知引擎回退后的真实状态。
                    this.onApplied(this.applied);
                },
            );
        }
    }

    /// 平台侧全屏状态变化（用户按 Esc 等）时调用，返回引擎应回写的模式（D113）。
    ///
    /// 【为什么要回写】用户能绕过引擎退出全屏；不回写会让 `get_fullscreen()`
    ///   撒谎，且下一次同值请求会被去重掉。
    onExternalChange(isFullscreen: boolean): FullscreenMode {
        // 真实全屏状态 → 模式。
        const actual: FullscreenMode = isFullscreen ? this.lastNonNone : 'none';
        // 同步已应用值（避免下一次 sync 重复调平台）。
        this.applied = actual;
        // 返回给引擎回写。
        return actual;
    }

    /// 当前已应用模式（诊断/测试用）。
    appliedMode(): FullscreenMode {
        // 返回已应用值。
        return this.applied;
    }
}
