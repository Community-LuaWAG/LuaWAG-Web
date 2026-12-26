// =============================================================================
//  src/engine/loop.ts
//
//  帧循环：把 FramePipeline 与 Engine、Lua 钩子、渲染器接起来。
//
//  【与原生同构】
//    · rAF 回调里判断是否到 next_due，到期跑**一帧**（D26）
//    · 12 阶段顺序照原版（D27）
//    · 阶段 1 定格帧模式、帧号、几何；阶段 11 应用状态
//    · 隐藏标签页时停帧循环，恢复时重置节拍基准（D30）
//
//  【这里做接口对接，不承载逻辑】
//    钩子调用、输入采样、渲染都在各自模块里；本文件只负责“按顺序调它们”。
// =============================================================================

import { Engine } from './engine';
import type { FrameHooks, InputEventLike } from './frame';
import { FramePipeline } from './frame';
import { FrameMode, PauseSource } from './state';
import { LuaState, HOOK_NAMES } from '../lua/state';
import { pushTable, openWag, pop } from '../lua/bind';
import type { LuaCtx, FieldTable } from '../lua/bind';
import type { Renderer } from '../gfx/renderer';
import { setLogicFrame } from '../api/time';
import type { InputEvent } from '../platform/input-event';
import { makeRect } from '../space/rect';
import type { Engine as EngineType } from './engine';
import { POOL_LOG_INTERVAL_FRAMES } from '../diagnostics/diagnostics';
import { ClassCallback } from '../container/pool';
import { ErrorClass, Severity, WagError } from '../error/error';
import { monotonicNow } from '../api/context';

/// 记一条 L2 日志（碰撞回调失败用）。
function engLogWarn(engine: EngineType, message: string): void {
    // 走引擎日志（分类 script）。
    engine.log.warn('script', message, Date.now());
}

/// 钩子调用器：按名取 wag.hook[name] 并 pcall（1 参 0 返回）。
export class HookCaller {
    /// Lua 状态。
    private lua: LuaState;
    /// 底层上下文。
    private lc: LuaCtx;

    /// 构造。
    constructor(lua: LuaState) {
        // 保存状态。
        this.lua = lua;
        this.lc = { api: lua.api, L: lua.L };
    }

    /// 调一个钩子，传入帧信息表（或空表）。
    ///
    /// 【失败处理】脚本抛错 ⇒ L2：记日志，帧结构继续。
    /// 【返回】是否成功（调用方一般不关心）。
    call(name: string, info: FieldTable | null): boolean {
        // 取 API 与状态地址。
        const api = this.lc.api;
        const L = this.lc.L;
        // 记录栈顶（失败时恢复）。
        const base = api.lua_gettop(L);
        // 取全局 wag → wag.hook → 槽。
        api.lua_getglobal(L, 'wag');
        api.lua_getfield(L, -1, 'hook');
        api.lua_getfield(L, -1, name);
        // 槽不是函数 ⇒ 记 L2 并返回（不终止）。
        if (api.lua_type(L, -1) !== 6) {
            // 恢复栈。
            api.lua_settop(L, base);
            // 记一条。
            this.logL2(`钩子槽 ${name} 不是函数`);
            return false;
        }
        // 压实参：info 为空时传空表。
        pushTable(this.lc, info ?? {});
        // pcall（1 参 0 返回；errfunc=0）。
        const rc = api.lua_pcall(L, 1, 0, 0);
        // 失败：取错误文本、恢复栈、记日志。
        if (rc !== 0) {
            // 取栈顶错误。
            const msg = api.lua_type(L, -1) === 4 ? api.lua_tostring(L, -1) : '(非字符串错误)';
            // 恢复栈。
            api.lua_settop(L, base);
            // L4 文本：抛出处已经写过 terminate 行（D106），这里不重复写诊断，
            //   按 L4 记日志（而不是 L2“脚本钩子执行出错”）。
            if (msg.startsWith('[L4]')) {
                // 记 L4 日志（若注入了 terminate 日志器）。
                this.logTerminate(`脚本钩子执行出错（${name}）：${msg}`);
                // 返回失败。
                return false;
            }
            // 诊断导出：捕获点落盘（D100）。
            //
            // 【与原生同一条 E11】钩子里的 pcall 失败 = 脚本自己没接住：
            //   · 以 `[L3]` 开头的文本（引擎的 raise 一路没被接住）⇒ 写 raise 行；
            //   · 其余（普通 Lua 报错）⇒ 写 warn 行。
            this.recordHookFailure(name, msg);
            // 记 L2。
            this.logL2(`脚本钩子执行出错（${name}）：${msg}`);
            return false;
        }
        // 成功：恢复栈。
        api.lua_settop(L, base);
        return true;
    }

    /// 记一条 L2 日志。
    private logL2(message: string): void {
        // 走引擎日志（分类 script）。
        // 说明：日志器在引擎门面里；这里通过钩子调用方的静态引用拿不到，
        // 由调用方在构造时注入（见下面的 setLogger）。
        if (this.logger !== null) {
            this.logger(message);
        }
    }

    /// 记一条 L4 日志（钩子里逃出的 L4 文本）。
    ///
    /// 【为什么单独一个回调】HookCaller 只有 L2 的日志回调；L4 要按 L4 记
    ///   （控制台 error + 环形缓冲的 terminate 级），不能降级成 L2。
    private logTerminate(message: string): void {
        // 没有注入：退回 L2 回调（至少留痕）。
        if (this.terminateLogger !== null) {
            // 按 L4 记。
            this.terminateLogger(message);
        } else {
            // 退回 L2。
            this.logL2(message);
        }
    }

    /// L4 日志回调（由引擎注入）。
    private terminateLogger: ((message: string) => void) | null = null;

    /// 注入 L4 日志回调。
    setTerminateLogger(fn: (message: string) => void): void {
        // 保存。
        this.terminateLogger = fn;
    }

    /// 记录一次钩子 pcall 失败（D100 的捕获点落盘）。
    ///
    /// 【规则】以 `[L3]` 开头 ⇒ `raise` 行；其余 ⇒ `warn` 行（与原生 E11
    ///   的“L3 未捕获才写 raise，普通 Lua 报错写 warn”一致）。
    private recordHookFailure(hook: string, message: string): void {
        // 没有诊断回调：不记。
        if (this.diagErrorLogger === null) {
            return;
        }
        // 是否 L3。
        const isRaise = message.startsWith('[L3]');
        // 交给回调。
        this.diagErrorLogger(isRaise ? 'raise' : 'warn', hook, message);
    }

    /// 错误诊断回调（由引擎注入）。
    private diagErrorLogger: ((level: 'raise' | 'warn', where: string, message: string) => void) | null = null;

    /// 注入错误诊断回调。
    setDiagErrorLogger(fn: (level: 'raise' | 'warn', where: string, message: string) => void): void {
        // 保存。
        this.diagErrorLogger = fn;
    }

    /// 日志回调（由引擎注入）。
    private logger: ((message: string) => void) | null = null;

    /// 注入日志回调。
    setLogger(fn: (message: string) => void): void {
        // 保存回调。
        this.logger = fn;
    }
}

/// 把帧管线、引擎与钩子接起来的宿主。
export class EngineHost {
    /// 引擎门面。
    public readonly engine: Engine;
    /// Lua 状态。
    public readonly lua: LuaState;
    /// 钩子调用器。
    private readonly hooks: HookCaller;
    /// 帧管线。
    public readonly pipeline: FramePipeline;
    /// 渲染器（浏览器里有；Node 测试里为 null）。
    private readonly renderer: Renderer | null;

    /// 构造：组装钩子实现。
    constructor(engine: Engine, lua: LuaState, renderer: Renderer | null) {
        // 保存引用。
        this.engine = engine;
        this.lua = lua;
        this.renderer = renderer;
        // 建钩子调用器并注入日志。
        this.hooks = new HookCaller(lua);
        this.hooks.setLogger((m) => engine.log.warn('script', m, Date.now()));
        // L4 日志：按 L4 记（不能降级成 L2）。
        this.hooks.setTerminateLogger((m) => engine.log.terminate('script', m, Date.now()));
        // 捕获点落盘（D100）：钩子 pcall 失败时按 [L3] 前缀分 raise / warn。
        this.hooks.setDiagErrorLogger((level, hook, message) =>
            engine.diagnostics.writeError(
                {
                    level,
                    cls: level === 'raise' ? 'boundary_validation' : 'script_error',
                    where: hook,
                    got: '',
                    want: '',
                    sentence: message,
                    file: null,
                    line: null,
                },
                Date.now(),
            ),
        );
        // 构造帧管线的依赖。
        const hooks: FrameHooks = this.makeFrameHooks();
        // 建帧管线。
        this.pipeline = new FramePipeline(hooks, engine.state);
    }

    /// 窗口事件提供者（浏览器里由 DOM 输入注入；Node 测试为 null）。
    private windowEventsProvider: (() => { closeRequested: boolean; focusGained: boolean; focusLost: boolean }) | null = null;

    /// 注入窗口事件提供者。
    setWindowEventsProvider(fn: (() => { closeRequested: boolean; focusGained: boolean; focusLost: boolean }) | null): void {
        // 保存回调。
        this.windowEventsProvider = fn;
    }

    /// 组装帧管线依赖。
    private makeFrameHooks(): FrameHooks {
        // 取引擎。
        const eng = this.engine;
        // 返回实现。
        return {
            // 阶段 1：几何快照（从引擎与平台读）。
            snapshotGeometry: () => {
                // 平台层每帧更新尺寸；这里取引擎里记录的值。
                return eng.geometrySnapshot();
            },
            // 阶段 1：重算视口变换（映射域是内部目标）。
            recomputeViewport: (renderSize) => {
                // 用内部目标尺寸作为“窗口”重算。
                eng.viewport.recompute({ l: 0, b: 0, w: renderSize.w, h: renderSize.h });
            },
            // 阶段 1：控制通道（D121）。
            //
            // 【为什么在这里】与原生 `time/frame.cpp` 第 8 件同位置：命令是
            //   “本帧的输入”，钩子要在同一帧看到。通道未建（Node 测试里
            //   直接 new Engine）⇒ 什么也不做。
            controlPoll: () => {
                // 通道不存在：跳过。
                if (eng.control === null) {
                    return;
                }
                // 收新命令 + 重置本帧已取计数。
                eng.control.poll();
                // 1 Hz 节拍写 state.json（有未写 publish 才写）。
                // 【为什么用单调时钟】与原生 `steady_now_ns` 同型：系统时间调整
                //   不该让节拍跳变（`Date.now()` 会）。
                eng.control.flushState(monotonicNow() / 1000);
            },
            // 阶段 1 末尾：音频泵与提交。
            audioPumpAndCommit: () => {
                // 排空回执（Web 端回执由消息回调直接更新；这里是同步点）。
                eng.audio.pump();
                // 把本帧排队的命令压入发送队列。
                eng.audio.commit();
            },
            // 阶段 2：节拍（管线自己算 due；这里返回 0）。
            rateControl: () => 0,
            // 阶段 3：事件消费（最小骨架先没有关闭/焦点事件）。
            consumeEvents: () => {
                // 有提供者就用它（浏览器里是 DOM 输入）；否则无事件。
                if (this.windowEventsProvider !== null) {
                    return this.windowEventsProvider();
                }
                return { closeRequested: false, focusGained: false, focusLost: false };
            },
            // 阶段 3：焦点钩子（先不调；后续接）。
            onFocusGain: () => {
                this.hooks.call('on_focus_gain', null);
            },
            // 阶段 3：焦点钩子。
            onFocusLose: () => {
                this.hooks.call('on_focus_lose', null);
            },
            // 阶段 3：按状态同步焦点暂停源（D112）。
            //
            // 【只在转移时改位并记日志】原生 `time/frame.cpp` 同型：
            //   hold/release 本身幂等，但每帧都调用会让“焦点源有没有生效”不可观测。
            syncFocusPause: (hasFocus) => {
                // 取状态机。
                const st = this.engine.state;
                // 当前位。
                const held = (st.pauseSourceBits() & PauseSource.Focus) !== 0;
                // 有焦点：若仍按住就松开。
                if (hasFocus) {
                    if (held) {
                        // 松开焦点源。
                        st.releasePause(PauseSource.Focus);
                        // 记一条 L1（与原生同位置）。
                        this.engine.log.record('engine', '焦点源：松开（窗口重新获得焦点）', Date.now());
                    }
                } else if (!held) {
                    // 失焦且尚未按住：按住。
                    st.holdPause(PauseSource.Focus);
                    // 记一条 L1。
                    this.engine.log.record('engine', '焦点源：按住（窗口失去焦点）', Date.now());
                }
            },
            // 阶段 4：输入采样（冻结本帧快照）。
            sampleInput: (fs) => {
                // 取本帧变换与呈现盒。
                const t = this.engine.viewport.getTransform();
                const box = fs.presentBox;
                // 目标尺寸 = 输出尺寸（鼠标坐标的中间域）。
                // 说明：input.sample 的 target 是“输出域”，再逆变换到逻辑。
                this.engine.input.sample(t, box, fs.outputSize.w, fs.outputSize.h);
                // 返回本帧事件批次（转成 info 表能接受的结构）。
                return this.engine.input.frameEventList().map((e) => this.eventToInfo(e) as InputEventLike);
            },
            // 阶段 4：事件钩子（有事件才调）。
            onEvent: (events) => {
                this.hooks.call('on_event', {
                    dtg: 1 / 60,
                    frame: this.pipeline.fs.frameCount,
                    event: events as unknown as FieldTable['event'],
                });
            },
            // 阶段 5：on_frame_ext。
            callFrameExt: (fs) => {
                this.hooks.call('on_frame_ext', this.frameInfo(fs));
            },
            // 阶段 6：Main 或 Pause。
            callFrameMainOrPause: (fs) => {
                // 按帧模式选钩子。
                const name = fs.mode === FrameMode.Normal ? 'on_frame_main' : 'on_frame_pause';
                this.hooks.call(name, this.frameInfo(fs));
            },
            // 阶段 6：碰撞（Main 分支执行，Pause 分支丢弃）。
            runCollisions: (mode) => {
                // 取引擎与 Lua。
                const eng = this.engine;
                // Pause 分支：丢弃本帧声明（unref 回调），不检测。
                if (mode === FrameMode.Paused) {
                    // 释放回调引用并清空。
                    for (const r of eng.collisionRequests) {
                        this.lua.api.luaL_unref(this.lua.L, -10000, r.callbackRef);
                    }
                    eng.collisionRequests.length = 0;
                    return;
                }
                // Main 分支：跑碰撞。
                this.runCollisionsMain();
            },
            // 阶段 7：渲染开始。
            beginRender: (fs) => {
                // 取渲染器；没有就跳过。
                const r = this.renderer;
                if (r === null) {
                    return;
                }
                // 取屏幕矩形与内部目标尺寸。
                // 【为什么是 getViewportRect 而不是 getRender】
                //   原版 begin_frame 的第二个参数是 viewport().get_viewport()——
                //   即“内容画在屏幕的哪一块”（letterbox 后的居中矩形），
                //   不是世界的可见范围 get_render()。传错会让视口盒按逻辑尺寸算，
                //   画面被缩到左上角（实测过）。
                const vp = this.engine.viewport;
                const screenRect = vp.getViewportRect();
                const size = this.engine.renderSize();
                // 开始帧（绑定内部目标 + 两次清屏 + 算矩阵）。
                // 同时传入逻辑→窗口的变换：收集顶点时要先做这一步。
                r.beginFrame(size.w, size.h, screenRect, vp.getTransform());
                // 设逻辑时间帧。
                setLogicFrame(fs.frameCount);
                r.setLogicFrame(fs.frameCount);
                // 调 on_render_begin。
                this.hooks.call('on_render_begin', this.frameInfo(fs));
            },
            // 阶段 8：场景渲染。
            callRenderMainOrPause: (fs) => {
                // 按帧模式选钩子。
                const name = fs.mode === FrameMode.Normal ? 'on_render_main' : 'on_render_pause';
                this.hooks.call(name, this.frameInfo(fs));
            },
            // 阶段 9：Ext 渲染与收尾。
            callRenderExtAndEnd: (fs) => {
                // 切到 Ext 阶段。
                this.renderer?.beginExtStage();
                // 调 on_render_ext。
                this.hooks.call('on_render_ext', this.frameInfo(fs));
                // 调 on_render_end。
                this.hooks.call('on_render_end', this.frameInfo(fs));
            },
            // 阶段 9 之后：帧末 flush（排序 + 提交）。
            endFrame: () => {
                // 关闭绘制闸。
                this.renderer?.endDrawPhase();
                // 排序并绘制。
                this.renderer?.endFrame();
            },
            // 阶段 10：快照（显式请求在阶段 12 捕获；这里空壳）。
            snapshot: () => {
                // 保留阶段序号与休眠门。
            },
            // 阶段 11：状态应用。
            applyState: () => {
                // 应用状态（暂停源、目标帧率）。
                this.engine.state.applyPendingState();
                // 应用尺寸类请求。
                this.engine.applyPendingGeometry();
            },
            // 阶段 12：present 与快照捕获。
            present: (fs) => {
                // 取渲染器；没有就跳过。
                const r = this.renderer;
                if (r === null) {
                    return;
                }
                // 呈现（内部目标 → 默认帧缓冲）。
                r.presentFrame(this.engine.currentPresentMode(), this.engine.currentPresentFilter());
                // 有快照请求：present 之后读像素（D45）。
                if (r.isSnapshotRequested()) {
                    r.captureSnapshot();
                }
                // 更新尺寸（输出尺寸由平台层维护）。
            },
            // 帧末收尾：回收 → del 派发 → 诊断导出（D103 / D104）。
            //
            // 【顺序（与原生 time/frame.cpp 一致）】
            //   present → recycle_dead → del 派发 → perf_log / pool_log。
            // 【为什么回收必须在 present 之后】R24.3：本帧画面已提交，回收只影响
            //   下一帧看到的空闲槽；放在 present 之前会让本帧渲染看到被回收的槽。
            // 【为什么诊断在最后】D101 的 containers 是“回收后真实存在的对象数”。
            frameEnd: (fs) => {
                // 1) 帧末回收：dead 槽回空闲表、代号推进（R21.2）。
                this.engine.containers.recycleDead();
                // 2) 对声明了 del 位的类派发 del（R24.3）。
                this.dispatchDel();
                // 3) 诊断导出（关闭时是空操作）。
                this.engine.diagnostics.setFrame(fs.frameCount);
                // 写诊断行。
                this.writeDiagnostics(fs, this.renderer);
            },
        };
    }

    /// 帧末 del 派发（D104）。
    ///
    /// 【规则（R24.3 / R24.1）】
    ///   · 只对“del 位存在”的类派发；
    ///   · 没有分派器时整轮跳过（原生 has_dispatcher 分支，不刷屏）；
    ///   · 每次派发传 4 个参数 `("del", handle, 0, 0)`，pcall 失败记 L2 后继续。
    private dispatchDel(): void {
        // 取回收记录与类表。
        const records = this.engine.containers.recycledRecords();
        // 没有回收记录：不派发。
        if (records.length === 0) {
            return;
        }
        // 分派器未安装：跳过（原生同分支）。
        const ref = this.engine.dispatcherRef;
        if (ref === null) {
            return;
        }
        // 取 Lua API 与状态。
        const api = this.lua.api;
        const L = this.lua.L;
        // 类表。
        const classes = this.engine.containers.classRegistry();
        // 逐条回收记录。
        for (const r of records) {
            // 类没有 del 位：跳过（R26：无回调的类不付这个成本）。
            if (!classes.has(r.classId, ClassCallback.Del)) {
                continue;
            }
            // 记录栈顶（失败时恢复）。
            const base = api.lua_gettop(L);
            // 取分派器函数。
            api.lua_rawgeti(L, -10000, ref);
            // 分派器不是函数：记 L2 并继续（不因一条回收记录停掉整轮）。
            if (api.lua_type(L, -1) !== 6) {
                // 恢复栈。
                api.lua_settop(L, base);
                // 记 L2。
                engLogWarn(this.engine, '分派器不是函数（del 派发）');
                continue;
            }
            // 参数：kind / handle / a / b（与原生 call_dispatcher 的 4 参一致）。
            api.lua_pushstring(L, 'del');
            api.lua_pushnumber(L, r.handle);
            api.lua_pushnumber(L, 0);
            api.lua_pushnumber(L, 0);
            // pcall（4 参 0 返回）。
            const rc = api.lua_pcall(L, 4, 0, 0);
            // 失败：取错误文本、记 L2，继续下一条。
            if (rc !== 0) {
                // 取错误文本。
                const msg = api.lua_type(L, -1) === 4 ? api.lua_tostring(L, -1) : '(非字符串错误)';
                // 记 L2。
                engLogWarn(this.engine, `del 回调报错：${msg}`);
            }
            // 恢复栈。
            api.lua_settop(L, base);
        }
    }

    /// 写诊断行（perf 逐帧、pool 每 60 帧；D101 / D102）。
    ///
    /// 【为什么在帧末】与原生同一时机：present 之后、回收与 del 派发之后，
    ///   `frame_ms` 与 `containers` 都已经确定（D101：containers 是回收后的存活数）。
    private writeDiagnostics(fs: import('./frame').FrameState, renderer: Renderer | null): void {
        // 取诊断器；关闭时所有 write* 都是空操作。
        const d = this.engine.diagnostics;
        // 关闭：直接返回（不计算统计，省开销）。
        if (!d.isEnabled()) {
            return;
        }
        // 渲染统计（取走即清零）。
        const stats = renderer === null
            ? { submissions: 0, flushes: 0, vertices: 0, primitives: 0 }
            : renderer.takeDrawStats();
        // 容器存活数（各池之和；含已标 dead 未回收）。
        let containers = 0;
        const pools = this.engine.containers;
        for (let i = 0; i < pools.poolCount(); i++) {
            containers += pools.pool(i).aliveCount();
        }
        // 本帧工作耗时：阶段 2 记账之后 → 现在（毫秒）。
        const frameMs = performance.now() - fs.workBeginMs;
        // 写 perf 行。
        d.writePerf({
            targetFps: this.engine.state.getTargetFps(),
            containers,
            drawCalls: stats.submissions,
            frameMs,
        });
        // 每 60 帧写一行 pool_log（约 1 Hz；D102）。
        //
        // 【为什么记 lastPoolFrame】暂停帧的帧号不推进：若只判 `frameCount % 60`，
        //   暂停在第 60 帧时会每帧都写一行；这里按“帧号首次到达 60 的倍数”写一次。
        if (fs.frameCount > 0 && fs.frameCount % POOL_LOG_INTERVAL_FRAMES === 0 && fs.frameCount !== this.lastPoolFrame) {
            // 记下已写过的帧号。
            this.lastPoolFrame = fs.frameCount;
            // 收集各池。
            const rows = [];
            for (let i = 0; i < pools.poolCount(); i++) {
                const p = pools.pool(i);
                rows.push({ name: p.nameOf(), capacity: p.capacity(), active: p.aliveCount() });
            }
            // 写一行。
            d.writePool(rows);
        }
        // 帧末把待写刷到落盘（MEMFS sink 的追加是攒批的；D99）。
        d.flush();
    }

    /// 上一次写 pool_log 的帧号（避免暂停帧重复写）。
    private lastPoolFrame = 0;

    /// 执行本帧的碰撞（Main 分支）。
    ///
    /// 【语义（与原生一致）】
    ///   · 每帧重建判定（第一版，先保证语义正确）；
    ///   · pair 请求：检两组之间；one 请求：单个 vs 一组；
    ///   · 回调收**扁平数组** `{ a1, b1, ... }`（1 基）；
    ///   · 同一对每帧最多一次；回调报错记 L2 后继续；
    ///   · 帧末清空请求并 unref 回调。
    private runCollisionsMain(): void {
        // 取引擎与 Lua。
        const eng = this.engine;
        // 本帧没有请求：统计清零并返回。
        if (eng.collisionRequests.length === 0) {
            eng.collisionStats = { ms: 0, requests: 0, items: 0, candidates: 0, hits: 0 };
            return;
        }
        // 开始计时（performance.now，毫秒）。
        const t0 = performance.now();
        // 统计：请求数。
        const stats = { ms: 0, requests: eng.collisionRequests.length, items: 0, candidates: 0, hits: 0 };
        // 逐请求执行。
        //
        // 【为什么包 try/finally（D107）】`checkOne` 在执行期遇到“声明后同帧 kill”
        //   会按原生语义抛 L4（内部不变量）。若不清理，请求与回调 registry 引用会
        //   跨帧残留：下一帧又执行同一个请求，每帧重复抛。
        const reqs = eng.collisionRequests;
        let i = 0;
        try {
            for (; i < reqs.length; i++) {
                const req = reqs[i];
                // 命中对（扁平数组）。
                let hits: number[];
                // 按种类计算。
                if (req.kind === 'pair') {
                    // 两组之间。
                    const pairs = eng.containers.checkGroups(req.groupA, req.groupB);
                    // 展开成扁平数组（a,b 交替）。
                    hits = [];
                    for (const p of pairs) {
                        hits.push(p.a, p.b);
                    }
                } else {
                    // 单个 vs 一组。
                    hits = eng.containers.checkOne(req.handle, req.groupB);
                }
                // 候选数：pair 用组内候选；one 用条目数（近似：用命中数）。
                // 说明：原生候选数来自网格；这里用命中数近似，只影响 stats。
                stats.candidates += hits.length / 2;
                // 命中数。
                stats.hits += hits.length / 2;
                // 调回调（传入扁平数组）。
                this.callCollisionCallback(req.callbackRef, hits);
                // 释放回调引用。
                this.lua.api.luaL_unref(this.lua.L, -10000, req.callbackRef);
            }
        } finally {
            // 未执行完的请求（含当前抛错的那条）都要 unref，避免 registry 泄漏。
            for (let k = i; k < reqs.length; k++) {
                this.lua.api.luaL_unref(this.lua.L, -10000, reqs[k].callbackRef);
            }
            // 清空请求（无论成功失败）。
            reqs.length = 0;
        }
        // 记录耗时。
        stats.ms = performance.now() - t0;
        // 保存统计。
        eng.collisionStats = stats;
    }

    /// 调一个碰撞回调，传入扁平数组。
    ///
    /// 【失败处理】回调抛错 ⇒ 记 L2，帧继续。
    private callCollisionCallback(ref: number, flat: number[]): void {
        // 取 API 与状态地址。
        const api = this.lua.api;
        const L = this.lua.L;
        // 记录栈顶（失败时恢复）。
        const base = api.lua_gettop(L);
        // 取回调函数。
        api.lua_rawgeti(L, -10000, ref);
        // 回调不是函数：记 L2 并返回。
        if (api.lua_type(L, -1) !== 6) {
            api.lua_settop(L, base);
            engLogWarn(this.engine, '碰撞回调不是函数');
            return;
        }
        // 压扁平数组（1 基）。
        api.lua_createtable(L, flat.length, 0);
        for (let i = 0; i < flat.length; i++) {
            api.lua_pushnumber(L, flat[i]);
            api.lua_rawseti(L, -2, i + 1);
        }
        // pcall（1 参 0 返回）。
        const rc = api.lua_pcall(L, 1, 0, 0);
        // 失败：取错误文本、记 L2。
        if (rc !== 0) {
            // 取错误文本。
            const msg = api.lua_type(L, -1) === 4 ? api.lua_tostring(L, -1) : '(非字符串错误)';
            // 记 L2。
            engLogWarn(this.engine, `collide 回调报错：${msg}`);
        }
        // 恢复栈。
        api.lua_settop(L, base);
    }

    /// 把引擎输入事件转成 info 表里的字段形状（D36）。
    private eventToInfo(e: InputEvent): Record<string, unknown> {
        // 基础字段：kind。
        const out: Record<string, unknown> = { kind: e.type };
        // 按种类补字段（与原生 push_one_input_event 一致）。
        switch (e.type) {
            case 'key_down':
            case 'key_up':
                // 键盘：scancode + repeat。
                out.scancode = e.scancode;
                out.repeat = (e.flags & 0x01) !== 0;
                break;
            case 'mouse_down':
            case 'mouse_up':
                // 鼠标按钮：button + x/y。
                out.button = e.button;
                out.x = e.x;
                out.y = e.y;
                break;
            case 'mouse_move':
                // 鼠标移动：x/y。
                out.x = e.x;
                out.y = e.y;
                break;
            case 'wheel':
                // 滚轮：dx/dy。
                out.dx = e.wheelX;
                out.dy = e.wheelY;
                break;
            case 'gamepad_added':
            case 'gamepad_removed':
                // 手柄连接：device。
                out.device = e.device;
                break;
            case 'gamepad_button_down':
            case 'gamepad_button_up':
                // 手柄按钮：device + button。
                out.device = e.device;
                out.button = e.button;
                break;
            case 'gamepad_axis':
                // 手柄轴：device + axis + value。
                out.device = e.device;
                out.axis = e.axis;
                out.value = e.value;
                break;
            default:
                // 其余（含内部事件）：只有 kind。
                break;
        }
        // 返回。
        return out;
    }

    /// 构造帧信息表（info）。
    private frameInfo(fs: import('./frame').FrameState): FieldTable {
        // 字段：dtg / frame / dragging / has_focus / event。
        return {
            dtg: fs.dtg,
            frame: fs.frameCount,
            dragging: fs.dragging,
            has_focus: fs.hasFocus,
            // event 只在 on_event 上传；其余钩子为 nil（这里不写）。
        };
    }

    /// 跑一帧（供主循环调用）。
    ///
    /// 【异常兜底（D107）】`runOneFrame` 里若仍有 JS 异常逃出来（例如执行期的
    ///   L4：`check_one` 声明后同帧 kill、池满等），这里统一转成 L4：
    ///   · 记一条 terminate 日志；
    ///   · 标记引擎致命（主循环据此停 rAF、显示错误页）；
    ///   · 返回 false（本帧未完整跑完）。
    ///   不让异常从 rAF 回调逃出去导致循环静默停摆。
    runFrame(nowMs: number): boolean {
        try {
            // 交给帧管线。
            return this.pipeline.runOneFrame(nowMs);
        } catch (e) {
            // 取文本（WagError 的 message 已带级别前缀）。
            const message = e instanceof Error ? e.message : String(e);
            // 已经由致命回调（failInternal / 桥接层）标记过：只补“帧未跑完”的结果，
            //   不重复记日志（否则同一条 L4 会打两遍）。
            if (!this.engine.state.hasFatalError()) {
                // 记 L4 日志（控制台 + 环形缓冲）。
                this.engine.log.terminate('engine', message, Date.now());
                // 标记致命（第一个为准；主循环检查后停 rAF）。
                this.engine.state.requestFatal(message);
            }
            // 诊断：结构化 terminate 行（failInternal 抛出的 WagError 已在抛出处记过；
            // 这里只在文本不是由 failInternal 上报时补一条，避免重复）。
            if (!(e instanceof WagError) || e.level !== Severity.Terminate) {
                // 补写诊断行。
                this.engine.diagnostics.writeError(
                    {
                        level: 'terminate',
                        cls: ErrorClass.InternalInvariant,
                        where: 'frame',
                        got: '',
                        want: '',
                        sentence: message,
                        file: null,
                        line: null,
                    },
                    Date.now(),
                );
            }
            // 本帧未完整跑完。
            return false;
        }
    }

    /// 调生命周期钩子（on_game_init / on_game_exit）。
    callLifecycle(name: string): boolean {
        // 生命周期钩子收空表。
        return this.hooks.call(name, null);
    }

    /// `on_game_exit` 是否已经调用过（幂等闸门）。
    private exitHookCalled = false;

    /// 调一次 `on_game_exit`（幂等；D109）。
    ///
    /// 【为什么幂等】原生 `call_exit_hook_once`：正常关闭与 L4 终止前都会调一次，
    ///   两条路径不能重复调用；`beforeunload` 也可能先调一次。
    /// 【返回】本次是否真的调用了。
    callExitHookOnce(): boolean {
        // 已经调过：跳过。
        if (this.exitHookCalled) {
            return false;
        }
        // 置闸门（先置，避免钩子内部再次触发退出导致递归）。
        this.exitHookCalled = true;
        // 调钩子（失败由 HookCaller 记 L2，不抛）。
        this.callLifecycle('on_game_exit');
        // 报告已调用。
        return true;
    }

    /// `on_game_exit` 是否已调用过（诊断/测试用）。
    exitHookWasCalled(): boolean {
        // 返回闸门状态。
        return this.exitHookCalled;
    }
}
