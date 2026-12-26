// =============================================================================
//  src/engine/state.ts
//
//  引擎状态机：暂停源位掩码、帧模式快照、目标帧率。
//
//  【两条硬约定】
//    · 状态不是布尔，是“被几个源按住”的位掩码：只要还有一位亮着，游戏就是暂停的。
//    · 状态在帧末生效：pause()/resume() 只是请求；本帧读到的状态，就是本帧
//      实际运行的状态。
//
//  【为什么 pause/resume 不是设回某个值】
//    “撤销一个源”不等于“设回运行”：resume() 只松 user 位；
//    如果引擎仍被失焦按住，游戏依然是暂停的。
//
//  【与原生版的差异（D32 / D30）】
//    原生有 drag / fullscreen / steam_overlay 三个源；Web 端只保留 user 与 focus。
//    drag 无对应物；fullscreen 过渡暂停源不实现；steam_overlay 不存在。
//    visibilitychange 不新增暂停源（D30），由帧循环层处理。
// =============================================================================

// -----------------------------------------------------------------------------
//  暂停源
// -----------------------------------------------------------------------------

/// 暂停源位。只要位掩码非零，引擎就是暂停的。
export enum PauseSource {
    /// 脚本请求的暂停（wag.engine.pause / resume）。
    User = 1 << 0,
    /// 焦点源：窗口失焦时按住，恢复焦点时松开（默认开启）。
    Focus = 1 << 2,
}

/// 全部已知暂停源的位掩码。
export const PAUSE_SOURCE_ALL = PauseSource.User | PauseSource.Focus;

/// 引擎状态。
export enum EngineState {
    /// 正常帧。
    Normal = 'normal',
    /// 暂停帧。
    Paused = 'paused',
}

/// 帧模式：阶段 1 定格的快照，此后整帧不变。
///
/// 【为什么必须这样】“按下暂停的那一帧”必须仍然完整地按 Main 运行。
///   若渲染分支读活状态，那一帧的世界渲染会被整体跳过。
export enum FrameMode {
    /// 正常帧：跑 Main 的逻辑与渲染。
    Normal = 'normal',
    /// 暂停帧：跑 Pause 的逻辑与渲染。
    Paused = 'paused',
}

// -----------------------------------------------------------------------------
//  状态机
// -----------------------------------------------------------------------------

/// 引擎状态机：持有暂停源位掩码与待生效请求。
export class EngineStateMachine {
    /// 暂停源位掩码。
    private pauseSources = 0;
    /// 已生效的引擎状态。
    private state: EngineState = EngineState.Normal;
    /// 待生效的目标帧率（0 = 无请求）。
    private pendingTargetFps = 0;
    /// 已生效的目标帧率。
    private targetFps = 60;
    /// 退出请求标志。
    private exitRequested = false;
    /// 致命错误文本（L4；第一个为准；null = 没有致命错误）。
    ///
    /// 【为什么单独一个字段】L4 与“优雅退出”是两件事（D106）：
    ///   优雅退出要跑 on_game_exit；L4 要停帧循环并显示错误页。
    private fatalErrorText: string | null = null;
    /// 帧循环请求标志（由 wag.boot.run 置上）。
    private frameLoopRequested = false;

    /// 请求暂停：按住 user 位。
    requestPause(): void {
        // 只按下一个源；状态不是被“设置”的，是被多个源按住的。
        this.holdPause(PauseSource.User);
    }

    /// 请求恢复：只松开 user 位。
    requestResume(): void {
        // 若仍被别的源按住，状态依然是暂停。
        this.releasePause(PauseSource.User);
    }

    /// 按住一个暂停源。
    holdPause(s: PauseSource): void {
        // 未知位不静默：直接忽略并返回（不因一个日志问题停机）。
        if ((s & ~PAUSE_SOURCE_ALL) !== 0) {
            return;
        }
        // 按位或。
        this.pauseSources |= s;
    }

    /// 松开一个暂停源。
    releasePause(s: PauseSource): void {
        // 未知位不静默：直接忽略并返回。
        if ((s & ~PAUSE_SOURCE_ALL) !== 0) {
            return;
        }
        // 按位与非。
        this.pauseSources &= ~s;
    }

    /// 当前暂停源位掩码（诊断/测试用）。
    pauseSourceBits(): number {
        // 返回位掩码副本。
        return this.pauseSources;
    }

    /// 当前已生效状态。
    getState(): EngineState {
        // 返回当前状态。
        return this.state;
    }

    /// 当前状态名（给 wag.engine.get_state 用）。
    stateName(): string {
        // 正常返回 normal，暂停返回 paused。
        return this.state === EngineState.Paused ? 'paused' : 'normal';
    }

    /// 请求退出：帧末生效。
    requestExit(): void {
        // 只置标志；帧末才走关闭序列。
        this.exitRequested = true;
    }

    /// 退出是否已被请求。
    exitWasRequested(): boolean {
        // 返回标志。
        return this.exitRequested;
    }

    /// 请求致命终止（L4）：帧循环在该帧结束后停。
    ///
    /// 【第一个为准】后续 L4 不覆盖第一个文本；否则真正的根因会被后续级联错误盖掉。
    requestFatal(message: string): void {
        // 只在还没有致命错误时记录。
        if (this.fatalErrorText === null) {
            this.fatalErrorText = message;
        }
    }

    /// 致命错误文本（null = 没有）。
    fatalError(): string | null {
        // 返回文本。
        return this.fatalErrorText;
    }

    /// 是否已标记致命错误。
    hasFatalError(): boolean {
        // 文本非空即有。
        return this.fatalErrorText !== null;
    }

    /// 请求进入帧循环（由 wag.boot.run 置上）。
    requestFrameLoop(): void {
        // 只置标志；循环仍归主循环。
        this.frameLoopRequested = true;
    }

    /// 帧循环是否已被请求。
    frameLoopWasRequested(): boolean {
        // 返回标志。
        return this.frameLoopRequested;
    }

    /// 请求改目标帧率；帧末生效。
    requestTargetFps(fps: number): void {
        // 不立即生效：与 pause / resume / exit 相同，帧末应用。
        this.pendingTargetFps = fps;
    }

    /// 当前目标帧率。
    getTargetFps(): number {
        // 返回已生效值。
        return this.targetFps;
    }

    /// 帧末应用待生效状态（阶段 11）。
    ///
    /// 【它不做任何 GPU 操作】只做字段赋值。
    /// 【暂停从源派生】不是“应用一个待写的值”：每一帧都要重新求值。
    applyPendingState(): boolean {
        // 先应用目标帧率请求（独立于状态切换）。
        if (this.pendingTargetFps > 0) {
            this.targetFps = this.pendingTargetFps;
            this.pendingTargetFps = 0;
        }
        // 记录切换前的状态。
        const before = this.state;
        // 从源派生：位掩码非零即暂停。
        this.state = this.pauseSources !== 0 ? EngineState.Paused : EngineState.Normal;
        // 返回是否发生过切换。
        return before !== this.state;
    }

    /// 本帧的帧模式（阶段 1 定格）。
    ///
    /// 【只读已生效状态】待生效的请求不会影响本帧。
    frameMode(): FrameMode {
        // 暂停 → Paused，否则 Normal。
        return this.state === EngineState.Paused ? FrameMode.Paused : FrameMode.Normal;
    }

    /// 重置（关闭/重载用）。
    reset(): void {
        // 清空所有状态。
        this.pauseSources = 0;
        this.state = EngineState.Normal;
        this.pendingTargetFps = 0;
        this.targetFps = 60;
        this.exitRequested = false;
        this.fatalErrorText = null;
        this.frameLoopRequested = false;
    }
}
