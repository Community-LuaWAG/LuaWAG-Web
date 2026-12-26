// =============================================================================
//  src/engine/frame.ts
//
//  12 阶段帧管线与帧级可变状态。
//
//  【这一章解决什么】
//    · 12 个阶段的固定顺序
//    · 帧级可变状态收成一个结构
//    · 阶段 1 的定格（帧模式、帧号、几何快照）
//    · 状态切换在阶段 11
//    · 休眠判定（窗口尺寸为 0 时跳过渲染阶段）
//
//  【为什么帧级状态要收成一个结构】
//    ① 一个参数解决签名爆炸
//    ② 它与“读到的必须是快照”天然一致 —— 帧结构就是那个快照的载体
//
//  【与原生版的差异】
//    · dragging 恒 false（Web 无窗口拖拽模态循环，D31）
//    · 休眠判定：Web 端用“输出尺寸为 0”而不是窗口最小化（D30）
//    · 阶段 2 的节拍等待在帧外（rAF 回调里判断到期），本文件只做记账
// =============================================================================

import type { Rect } from '../space/rect';
import { rectIsValid } from '../space/rect';
import { EngineStateMachine, FrameMode } from './state';

// -----------------------------------------------------------------------------
//  阶段枚举
// -----------------------------------------------------------------------------

/// 12 个阶段（顺序不可变）。
export enum Stage {
    /// 阶段 1：帧开始。
    FrameBegin = 1,
    /// 阶段 2：帧率控制。
    RateControl = 2,
    /// 阶段 3：事件消费。
    EventConsume = 3,
    /// 阶段 4：输入采样。
    InputSample = 4,
    /// 阶段 5：Ext 逻辑。
    ExtLogic = 5,
    /// 阶段 6：主逻辑（Main 或 Pause）。
    MainLogic = 6,
    /// 阶段 7：渲染开始（清屏）。
    RenderBegin = 7,
    /// 阶段 8：场景渲染。
    SceneRender = 8,
    /// 阶段 9：Ext 渲染与收尾。
    ExtRenderAndFinish = 9,
    /// 阶段 10：帧快照。
    Snapshot = 10,
    /// 阶段 11：状态切换与帧末结算。
    StateApply = 11,
    /// 阶段 12：呈现。
    Present = 12,
}

/// 阶段名。
export function stageName(s: Stage): string {
    // 逐项映射到协议名。
    switch (s) {
        case Stage.FrameBegin:
            return 'frame_begin';
        case Stage.RateControl:
            return 'rate_control';
        case Stage.EventConsume:
            return 'event_consume';
        case Stage.InputSample:
            return 'input_sample';
        case Stage.ExtLogic:
            return 'ext_logic';
        case Stage.MainLogic:
            return 'main_logic';
        case Stage.RenderBegin:
            return 'render_begin';
        case Stage.SceneRender:
            return 'scene_render';
        case Stage.ExtRenderAndFinish:
            return 'ext_render_and_finish';
        case Stage.Snapshot:
            return 'snapshot';
        case Stage.StateApply:
            return 'state_apply';
        case Stage.Present:
            return 'present';
    }
    // 未知阶段。
    return '?';
}

// -----------------------------------------------------------------------------
//  帧级状态
// -----------------------------------------------------------------------------

/// 帧级可变状态：每帧在阶段 1 重置/填充，在阶段 12 之后失效。
///
/// 【它不拥有任何资源】全部是值；没有生命周期问题。
export interface FrameState {
    /// 本帧的形态（阶段 1 定格）。
    mode: FrameMode;
    /// 循环帧号（只在 normal 帧递增）。
    frameCount: number;
    /// 逻辑时间颗粒（恒 1/60）。
    dtg: number;
    /// 窗口尺寸（CSS 像素）。
    windowSize: Rect;
    /// 内部渲染目标尺寸。
    renderSize: Rect;
    /// 输出尺寸（canvas backing store 像素）。
    outputSize: Rect;
    /// 内部目标在输出上的呈现矩形。
    presentBox: Rect;
    /// 显示比例（诊断用）。
    displayScale: number;
    /// 本帧是否休眠（跳过渲染阶段）。
    pipelineAsleep: boolean;
    /// 本帧是否在拖拽（Web 恒 false）。
    dragging: boolean;
    /// 本帧窗口是否有焦点（阶段 1 定格）。
    hasFocus: boolean;
    /// 本帧事件批次（仅 on_event 上非空）。
    events: InputEventLike[] | null;
    /// 当前钩子名（报错上下文用）。
    currentHook: string | null;
    /// 本帧开始的工作时间戳（毫秒，performance.now）。
    workBeginMs: number;
}

/// 事件的最小形状（由输入层提供；这里只用于帧状态的类型）。
export interface InputEventLike {
    /// 事件种类。
    kind: string;
    /// 其余字段按种类而定。
    [key: string]: unknown;
}

/// 构造一个空的帧状态。
export function makeFrameState(): FrameState {
    // 默认值：正常帧、帧号 0、dtg 1/60。
    return {
        mode: FrameMode.Normal,
        frameCount: 0,
        dtg: 1 / 60,
        windowSize: { l: 0, b: 0, w: 0, h: 0 },
        renderSize: { l: 0, b: 0, w: 1920, h: 1080 },
        outputSize: { l: 0, b: 0, w: 0, h: 0 },
        presentBox: { l: 0, b: 0, w: 0, h: 0 },
        displayScale: 1,
        pipelineAsleep: true,
        dragging: false,
        hasFocus: true,
        events: null,
        currentHook: null,
        workBeginMs: 0,
    };
}

// -----------------------------------------------------------------------------
//  阶段回调接口
// -----------------------------------------------------------------------------

/// 帧管线各阶段的外部依赖。
///
/// 【为什么是接口而不是直接引用引擎】
///   帧管线只负责“顺序与快照”，不关心渲染、输入、脚本的实现；
///   让调用方注入，测试时可以替换。
export interface FrameHooks {
    /// 阶段 1：取窗口/输出/内部尺寸与焦点快照。
    snapshotGeometry(): {
        /// 窗口尺寸（CSS 像素）。
        windowSize: Rect;
        /// 内部渲染目标尺寸。
        renderSize: Rect;
        /// 输出尺寸（backing store 像素）。
        outputSize: Rect;
        /// 显示比例。
        displayScale: number;
        /// 是否有焦点。
        hasFocus: boolean;
    };
    /// 阶段 1：重新计算视口变换（输入内部目标尺寸）。
    recomputeViewport(renderSize: Rect): void;
    /// 阶段 1：控制通道（D121）。
    ///
    /// 【为什么在这里】与原生 `time/frame.cpp` 第 8 件同位置：命令是“本帧的
    ///   输入”，钩子要在同一帧看到；与其它本帧常量同一时机定格。
    ///   `poll()` 收新命令并重置本帧已取计数；`flushState` 有未写 publish 且
    ///   距上次 ≥ 1 秒才写 `state.json`。通道关闭时全是空操作。
    controlPoll?(): void;
    /// 阶段 1 末尾：音频泵（排空回执）与提交（本帧命令入队）。
    ///
    /// 【为什么放在阶段 1】与原生同位置：让本帧钩子看到“本帧一致”的
    ///   is_active 状态；提交上一帧钩子里排队的命令 ⇒ 延迟 ≤1 帧。
    audioPumpAndCommit?(): void;
    /// 阶段 2：节拍记账，返回下一帧的 due 时刻（毫秒）；0 表示未建立基准。
    rateControl(nowMs: number): number;
    /// 阶段 3：消费事件位（焦点/关闭）；返回是否收到关闭请求。
    consumeEvents(): { closeRequested: boolean; focusGained: boolean; focusLost: boolean };
    /// 阶段 3：按焦点**状态**同步 `focus` 暂停源（D112）。
    ///
    /// 【为什么按状态而不是事件位】原生 `time/frame.cpp` 的注释写明：
    ///   事件位只在该帧有，若用它推状态，失焦的下一帧就会“自动恢复”
    ///   （暂停只闪一下）；所以每帧读状态，只在转移时记日志。
    syncFocusPause?(hasFocus: boolean): void;
    /// 阶段 3：焦点钩子。
    onFocusGain?(): void;
    /// 阶段 3：焦点钩子。
    onFocusLose?(): void;
    /// 阶段 4：冻结输入快照并返回本帧事件批次。
    sampleInput(fs: FrameState): InputEventLike[];
    /// 阶段 4：有事件时调 on_event。
    onEvent?(events: InputEventLike[]): void;
    /// 阶段 5：调 on_frame_ext。
    callFrameExt(fs: FrameState): void;
    /// 阶段 6：调 on_frame_main 或 on_frame_pause。
    callFrameMainOrPause(fs: FrameState): void;
    /// 阶段 6：Main 分支末尾的碰撞派发（Pause 分支丢弃）。
    runCollisions(mode: FrameMode): void;
    /// 阶段 7：清屏与 on_render_begin。
    beginRender(fs: FrameState): void;
    /// 阶段 8：调 on_render_main 或 on_render_pause。
    callRenderMainOrPause(fs: FrameState): void;
    /// 阶段 9：调 on_render_ext 与 on_render_end。
    callRenderExtAndEnd(fs: FrameState): void;
    /// 阶段 9 之后：帧末 flush。
    endFrame(): void;
    /// 阶段 10：帧快照（目前空壳）。
    snapshot(fs: FrameState): void;
    /// 阶段 11：状态切换。
    applyState(): void;
    /// 阶段 12：present 与快照捕获。
    present(fs: FrameState): void;
    /// 帧末收尾（阶段 12 之后、休眠与否都调用）。
    ///
    /// 【为什么单独一个钩子】诊断导出（perf_log / pool_log）要每帧都写，
    ///   包括休眠/暂停帧；present 在休眠时被跳过（D30），所以不能挂在它后面。
    ///   原生也是在 present 之后、无条件写（frame.cpp 帧末段）。
    frameEnd?(fs: FrameState): void;
}

// -----------------------------------------------------------------------------
//  帧管线
// -----------------------------------------------------------------------------

/// 帧管线：一次 runOneFrame 跑完 12 个阶段。
///
/// 【重入守卫】inFrame 标志；重入请求拒绝（由调用方记 L2）。
/// 【阶段顺序不可变】阶段 10 必须在 11 之前；阶段 3 必须在 5/6 之前。
export class FramePipeline {
    /// 帧级状态。
    public readonly fs: FrameState = makeFrameState();
    /// 外部依赖。
    private readonly hooks: FrameHooks;
    /// 状态机。
    private readonly state: EngineStateMachine;
    /// 是否正在跑一帧（重入守卫）。
    private inFrame = false;
    /// 下一帧应开始的时刻（毫秒）；0 表示未建立基准。
    private nextDueMs = 0;
    /// 节拍基准时刻。
    private rateEpochMs = 0;
    /// 已消费的节拍数。
    private rateTicks = 0;
    /// 上一帧的目标帧率（判断“值变了”）。
    private lastTargetFps = 0;

    /// 构造：注入依赖。
    constructor(hooks: FrameHooks, state: EngineStateMachine) {
        // 保存依赖。
        this.hooks = hooks;
        this.state = state;
    }

    /// 下一帧应开始的时刻（毫秒）。
    nextDue(): number {
        // 返回 due；0 表示未建立基准。
        return this.nextDueMs;
    }

    /// 是否正在跑一帧。
    isInFrame(): boolean {
        // 返回重入守卫。
        return this.inFrame;
    }

    /// 跑一帧（12 阶段）。
    ///
    /// 【返回】是否实际跑了一帧（重入时返回 false）。
    runOneFrame(nowMs: number): boolean {
        // 重入守卫：已经在跑一帧时拒绝。
        if (this.inFrame) {
            return false;
        }
        // 置位守卫。
        this.inFrame = true;
        try {
            // 阶段 1：帧开始（定格模式、帧号、几何）。
            this.stageFrameBegin();
            // 阶段 2：节拍记账。
            this.stageRateControl(nowMs);
            // 记录本帧工作起点（不含阶段 2 的等待）。
            this.fs.workBeginMs = nowMs;
            // 阶段 3：事件消费。
            const ev = this.hooks.consumeEvents();
            // 关闭请求转为退出请求（帧末生效）。
            if (ev.closeRequested) {
                this.state.requestExit();
            }
            // 焦点钩子按事件位触发。
            if (ev.focusGained) {
                this.hooks.onFocusGain?.();
            }
            if (ev.focusLost) {
                this.hooks.onFocusLose?.();
            }
            // 焦点暂停源按**状态**同步（D112）：每帧都调，只在转移时改位并记日志。
            this.hooks.syncFocusPause?.(this.fs.hasFocus);
            // 阶段 4：输入采样与事件批次。
            this.fs.events = this.hooks.sampleInput(this.fs);
            // 有事件才调 on_event（每帧最多一次）。
            if (this.fs.events.length > 0) {
                this.hooks.onEvent?.(this.fs.events);
            }
            // 阶段 5：Ext 逻辑。
            this.fs.currentHook = 'on_frame_ext';
            this.hooks.callFrameExt(this.fs);
            // 清掉当前钩子。
            this.fs.currentHook = null;
            // 阶段 6：主逻辑（Main 或 Pause）。
            this.fs.currentHook = this.fs.mode === FrameMode.Normal ? 'on_frame_main' : 'on_frame_pause';
            this.hooks.callFrameMainOrPause(this.fs);
            // 清掉当前钩子。
            this.fs.currentHook = null;
            // 碰撞：Main 分支执行，Pause 分支丢弃。
            this.hooks.runCollisions(this.fs.mode);
            // 渲染阶段（7–10、12）在休眠时跳过。
            if (!this.fs.pipelineAsleep) {
                // 阶段 7：渲染开始。
                this.fs.currentHook = 'on_render_begin';
                this.hooks.beginRender(this.fs);
                this.fs.currentHook = null;
                // 阶段 8：场景渲染。
                this.fs.currentHook = this.fs.mode === FrameMode.Normal ? 'on_render_main' : 'on_render_pause';
                this.hooks.callRenderMainOrPause(this.fs);
                this.fs.currentHook = null;
                // 阶段 9：Ext 渲染与收尾。
                this.fs.currentHook = 'on_render_ext';
                this.hooks.callRenderExtAndEnd(this.fs);
                this.fs.currentHook = null;
                // 阶段 9 之后：帧末 flush（排序 + 提交）。
                this.hooks.endFrame();
                // 阶段 10：帧快照（目前空壳，保留阶段序号与休眠门）。
                this.hooks.snapshot(this.fs);
            }
            // 阶段 11：状态切换（休眠时继续）。
            this.hooks.applyState();
            // 阶段 12：present（休眠时跳过）。
            if (!this.fs.pipelineAsleep) {
                this.hooks.present(this.fs);
            }
            // 帧末收尾（休眠与否都调用；诊断导出挂在这里）。
            this.hooks.frameEnd?.(this.fs);
            // 跑完一帧。
            return true;
        } finally {
            // 无论成功失败都清掉守卫。
            this.inFrame = false;
        }
    }

    /// 阶段 1：帧开始。
    private stageFrameBegin(): void {
        // 第 1 件：从活状态取帧模式（此后整帧不变）。
        this.fs.mode = this.state.frameMode();
        // 第 2 件：只在 normal 帧递增帧号。
        if (this.fs.mode === FrameMode.Normal) {
            this.fs.frameCount++;
        }
        // 第 3 件：取窗口/内部/输出尺寸与焦点快照。
        const g = this.hooks.snapshotGeometry();
        // 保存窗口尺寸。
        this.fs.windowSize = { ...g.windowSize };
        // 保存内部渲染目标尺寸。
        this.fs.renderSize = { ...g.renderSize };
        // 保存输出尺寸。
        this.fs.outputSize = { ...g.outputSize };
        // 保存显示比例。
        this.fs.displayScale = g.displayScale;
        // 保存焦点状态。
        this.fs.hasFocus = g.hasFocus;
        // 计算内部目标在输出上的呈现矩形（letterbox / stretch）。
        this.fs.presentBox = this.computePresentBox();
        // 第 4 件：休眠判定（窗口或内部尺寸无效即休眠）。
        this.fs.pipelineAsleep = !rectIsValid(this.fs.windowSize) || !rectIsValid(this.fs.renderSize);
        // 第 5 件：拖拽状态（Web 恒 false）。
        this.fs.dragging = false;
        // 第 4 件的一部分：重新计算视口变换（映射域是内部目标）。
        this.hooks.recomputeViewport(this.fs.renderSize);
        // 第 8 件：控制通道（D121）。
        // 【为什么在这里】与原生 `time/frame.cpp` 第 8 件同位置：命令是
        //   “本帧的输入”，钩子要在同一帧看到；通道关闭时本钩子为空操作。
        this.hooks.controlPoll?.();
        // 第 9 件：音频泵（排空回执）与提交（本帧命令入队）。
        // 【为什么在这里】与原生同位置：本帧钩子看到一致的 is_active 状态，
        //   上一帧排队的命令在本帧开头提交（延迟 ≤1 帧）。
        this.hooks.audioPumpAndCommit?.();
        // 清掉当前钩子（报错上下文从这里开始）。
        this.fs.currentHook = null;
    }

    /// 计算内部目标在输出上的呈现矩形。
    private computePresentBox(): Rect {
        // 源是内部目标，目标是输出尺寸。
        const sw = this.fs.renderSize.w;
        const sh = this.fs.renderSize.h;
        const dw = this.fs.outputSize.w;
        const dh = this.fs.outputSize.h;
        // 任一尺寸非正：返回退化矩形。
        if (!(sw > 0) || !(sh > 0) || !(dw > 0) || !(dh > 0)) {
            return { l: 0, b: 0, w: 0, h: 0 };
        }
        // 目前只用 letterbox（stretch 的判定由渲染层的 present_mode 决定）。
        const s = Math.min(dw / sw, dh / sh);
        // 等比缩放到装得下，再居中。
        const w = sw * s;
        const h = sh * s;
        return { l: (dw - w) * 0.5, b: (dh - h) * 0.5, w, h };
    }

    /// 阶段 2：节拍记账。
    ///
    /// 【为什么只记账】等待已经搬到帧外（rAF 回调里判断到期）。
    /// 【与原生同构】节拍挂墙钟自计数，不挂 frame_count；
    ///   暂停期间 due 照常前进，恢复时没有追赶。
    private stageRateControl(nowMs: number): void {
        // 先清掉旧 due：目标非法或变更时不使用过期值。
        this.nextDueMs = 0;
        // 取当前目标帧率。
        const target = this.state.getTargetFps();
        // 目标不是正数 ⇒ 帧间隔无定义：清基准，不等待。
        if (!(target > 0)) {
            this.lastTargetFps = target;
            this.rateEpochMs = 0;
            return;
        }
        // 目标变了 ⇒ 重设基准，本帧不做纠偏。
        if (target !== this.lastTargetFps) {
            this.rateEpochMs = nowMs;
            this.rateTicks = 0;
            this.lastTargetFps = target;
            return;
        }
        // 还没有基准（第一帧或刚恢复）⇒ 建立它。
        if (this.rateEpochMs === 0) {
            this.rateEpochMs = nowMs;
            this.rateTicks = 0;
            // 下一帧定在一个间隔之后，从第一帧起就对齐。
            this.nextDueMs = nowMs + 1000 / target;
            return;
        }
        // 本帧消费一格节拍。
        this.rateTicks++;
        // 帧间隔（毫秒）。
        const intervalMs = 1000 / target;
        // 下一帧应开始的绝对时刻。
        this.nextDueMs = this.rateEpochMs + (this.rateTicks + 1) * intervalMs;
    }

    /// 重置节拍基准（隐藏标签页恢复时调用，避免积压后连续补跑）。
    resetRateBase(): void {
        // 清基准与 due；下一帧重新建立。
        this.rateEpochMs = 0;
        this.rateTicks = 0;
        this.nextDueMs = 0;
    }
}
