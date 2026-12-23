// =============================================================================
//  tests/engine.test.ts
//
//  状态机与帧管线的单元测试。
//
//  【测试什么】
//    · 暂停源位掩码：多源按住时只松一个仍暂停
//    · 状态帧末生效（applyPendingState 之前不变）
//    · 帧模式在阶段 1 定格（暂停请求不影响本帧）
//    · 帧号只在 normal 帧递增
//    · 目标帧率帧末生效
//    · 12 阶段顺序与休眠跳过
//    · 重入守卫
// =============================================================================

import { describe, expect, it } from 'vitest';
import { EngineStateMachine, FrameMode, PauseSource } from '../src/engine/state';
import type { FrameHooks } from '../src/engine/frame';
import { FramePipeline } from '../src/engine/frame';
import { makeRect } from '../src/space/rect';

/// 状态机。
describe('EngineStateMachine', () => {
    it('pauses and resumes through the user source', () => {
        // 按住 user → 帧末应用后状态为 paused。
        const st = new EngineStateMachine();
        st.requestPause();
        st.applyPendingState();
        expect(st.stateName()).toBe('paused');
        // 松开 user → 回到 normal。
        st.requestResume();
        st.applyPendingState();
        expect(st.stateName()).toBe('normal');
    });

    it('stays paused while another source holds', () => {
        // 按住 user 与 focus；只松 user 仍是暂停。
        const st = new EngineStateMachine();
        st.requestPause();
        st.holdPause(PauseSource.Focus);
        st.applyPendingState();
        expect(st.stateName()).toBe('paused');
        st.requestResume();
        st.applyPendingState();
        expect(st.stateName()).toBe('paused');
        // 松开 focus 才恢复。
        st.releasePause(PauseSource.Focus);
        st.applyPendingState();
        expect(st.stateName()).toBe('normal');
    });

    it('applies state changes only at frame end', () => {
        // 请求暂停后、应用前：状态仍是 normal。
        const st = new EngineStateMachine();
        st.requestPause();
        expect(st.stateName()).toBe('normal');
        // 帧模式也还是 normal。
        expect(st.frameMode()).toBe(FrameMode.Normal);
        // 应用后才变。
        st.applyPendingState();
        expect(st.frameMode()).toBe(FrameMode.Paused);
    });

    it('applies target fps at frame end', () => {
        // 请求 120 后、应用前：仍是 60。
        const st = new EngineStateMachine();
        st.requestTargetFps(120);
        expect(st.getTargetFps()).toBe(60);
        st.applyPendingState();
        expect(st.getTargetFps()).toBe(120);
    });

    it('remembers the exit request', () => {
        // 退出请求一旦置上就不再清除。
        const st = new EngineStateMachine();
        expect(st.exitWasRequested()).toBe(false);
        st.requestExit();
        st.applyPendingState();
        expect(st.exitWasRequested()).toBe(true);
    });
});

/// 帧管线。
describe('FramePipeline', () => {
    it('runs the twelve stages in order', () => {
        // 按顺序跑一帧，记录阶段调用。
        const log: string[] = [];
        const state = new EngineStateMachine();
        // 这里直接构造 hooks（applyState 会应用到状态机）。
        const hooks: FrameHooks = {
            snapshotGeometry: () => ({
                windowSize: makeRect(0, 0, 1920, 1080),
                renderSize: makeRect(0, 0, 1920, 1080),
                outputSize: makeRect(0, 0, 1920, 1080),
                displayScale: 1,
                hasFocus: true,
            }),
            recomputeViewport: () => log.push('recomputeViewport'),
            rateControl: () => 16,
            consumeEvents: () => {
                log.push('consumeEvents');
                return { closeRequested: false, focusGained: false, focusLost: false };
            },
            sampleInput: () => {
                log.push('sampleInput');
                return [];
            },
            callFrameExt: () => log.push('callFrameExt'),
            callFrameMainOrPause: () => log.push('callFrameMainOrPause'),
            runCollisions: () => log.push('runCollisions'),
            beginRender: () => log.push('beginRender'),
            callRenderMainOrPause: () => log.push('callRenderMainOrPause'),
            callRenderExtAndEnd: () => log.push('callRenderExtAndEnd'),
            endFrame: () => log.push('endFrame'),
            snapshot: () => log.push('snapshot'),
            applyState: () => {
                log.push('applyState');
                state.applyPendingState();
            },
            present: () => log.push('present'),
        };
        const pipe = new FramePipeline(hooks, state);
        // 跑一帧。
        expect(pipe.runOneFrame(1000)).toBe(true);
        // 断言顺序（阶段 1 的 recomputeViewport 在最前，阶段 2 无日志）。
        expect(log).toEqual([
            'recomputeViewport',
            'consumeEvents',
            'sampleInput',
            'callFrameExt',
            'callFrameMainOrPause',
            'runCollisions',
            'beginRender',
            'callRenderMainOrPause',
            'callRenderExtAndEnd',
            'endFrame',
            'snapshot',
            'applyState',
            'present',
        ]);
    });

    it('increments the frame counter only on normal frames', () => {
        // 正常帧：帧号 +1；暂停帧：不增。
        const log: string[] = [];
        const state = new EngineStateMachine();
        const hooks = makeTestHooks(log, state);
        const pipe = new FramePipeline(hooks, state);
        pipe.runOneFrame(1000);
        expect(pipe.fs.frameCount).toBe(1);
        // 暂停并应用。
        state.requestPause();
        state.applyPendingState();
        pipe.runOneFrame(2000);
        expect(pipe.fs.frameCount).toBe(1);
        // 恢复。
        state.requestResume();
        state.applyPendingState();
        pipe.runOneFrame(3000);
        expect(pipe.fs.frameCount).toBe(2);
    });

    it('freezes the frame mode at stage 1', () => {
        // 在 on_frame_main 里请求暂停：本帧仍是 normal，下一帧才是 paused。
        const state = new EngineStateMachine();
        let modeSeenInMain = FrameMode.Normal;
        const hooks = makeTestHooks([], state, {
            onMain: () => {
                // 记录本帧的帧模式，并请求暂停。
                modeSeenInMain = state.frameMode();
                state.requestPause();
            },
        });
        const pipe = new FramePipeline(hooks, state);
        pipe.runOneFrame(1000);
        // 本帧仍是 normal（阶段 1 定格的快照）。
        expect(pipe.fs.mode).toBe(FrameMode.Normal);
        expect(modeSeenInMain).toBe(FrameMode.Normal);
        // 下一帧才是 paused。
        pipe.runOneFrame(2000);
        expect(pipe.fs.mode).toBe(FrameMode.Paused);
    });

    it('rejects reentrant frames', () => {
        // 在阶段内再调一次 runOneFrame：返回 false，不重入。
        const state = new EngineStateMachine();
        let reentrantResult = true;
        let pipe: FramePipeline;
        const hooks = makeTestHooks([], state, {
            onExt: () => {
                // 尝试重入。
                reentrantResult = pipe.runOneFrame(500);
            },
        });
        pipe = new FramePipeline(hooks, state);
        expect(pipe.runOneFrame(1000)).toBe(true);
        // 重入被拒绝。
        expect(reentrantResult).toBe(false);
        // 守卫在帧末清掉。
        expect(pipe.isInFrame()).toBe(false);
    });

    it('skips render stages while asleep', () => {
        // 输出尺寸为 0 ⇒ 休眠：渲染阶段被跳过，逻辑与状态应用照跑。
        const log: string[] = [];
        const state = new EngineStateMachine();
        const hooks = makeTestHooks(log, state, {
            geometry: {
                windowSize: makeRect(0, 0, 0, 0),
                renderSize: makeRect(0, 0, 1920, 1080),
                outputSize: makeRect(0, 0, 0, 0),
                displayScale: 1,
                hasFocus: true,
            },
        });
        const pipe = new FramePipeline(hooks, state);
        pipe.runOneFrame(1000);
        // 休眠标记置上。
        expect(pipe.fs.pipelineAsleep).toBe(true);
        // 逻辑与状态应用照跑。
        expect(log).toContain('callFrameExt');
        expect(log).toContain('applyState');
        // 渲染阶段被跳过。
        expect(log).not.toContain('beginRender');
        expect(log).not.toContain('present');
    });

    it('computes the present box for the internal target', () => {
        // 内部目标 1920x1080、输出 800x600 ⇒ letterbox 后 800x450。
        const state = new EngineStateMachine();
        const hooks = makeTestHooks([], state, {
            geometry: {
                windowSize: makeRect(0, 0, 800, 600),
                renderSize: makeRect(0, 0, 1920, 1080),
                outputSize: makeRect(0, 0, 800, 600),
                displayScale: 1,
                hasFocus: true,
            },
        });
        const pipe = new FramePipeline(hooks, state);
        pipe.runOneFrame(1000);
        // 呈现盒：宽 800、高 450、垂直居中。
        expect(pipe.fs.presentBox.w).toBeCloseTo(800, 6);
        expect(pipe.fs.presentBox.h).toBeCloseTo(450, 6);
        expect(pipe.fs.presentBox.b).toBeCloseTo(75, 6);
    });
});

/// 测试用钩子工厂。
interface TestHookOptions {
    /// 自定义几何。
    geometry?: {
        windowSize: ReturnType<typeof makeRect>;
        renderSize: ReturnType<typeof makeRect>;
        outputSize: ReturnType<typeof makeRect>;
        displayScale: number;
        hasFocus: boolean;
    };
    /// 主逻辑钩子里的回调。
    onMain?: () => void;
    /// Ext 逻辑钩子里的回调。
    onExt?: () => void;
}

/// 构造一个测试钩子：所有调用记进日志，状态应用走真实状态机。
function makeTestHooks(log: string[], state: EngineStateMachine, opts: TestHookOptions = {}): FrameHooks {
    // 默认几何：1920x1080。
    const geom = opts.geometry ?? {
        windowSize: makeRect(0, 0, 1920, 1080),
        renderSize: makeRect(0, 0, 1920, 1080),
        outputSize: makeRect(0, 0, 1920, 1080),
        displayScale: 1,
        hasFocus: true,
    };
    // 返回钩子。
    return {
        snapshotGeometry: () => geom,
        recomputeViewport: () => log.push('recomputeViewport'),
        rateControl: () => 16,
        consumeEvents: () => {
            log.push('consumeEvents');
            return { closeRequested: false, focusGained: false, focusLost: false };
        },
        sampleInput: () => {
            log.push('sampleInput');
            return [];
        },
        callFrameExt: () => {
            log.push('callFrameExt');
            opts.onExt?.();
        },
        callFrameMainOrPause: () => {
            log.push('callFrameMainOrPause');
            opts.onMain?.();
        },
        runCollisions: () => log.push('runCollisions'),
        beginRender: () => log.push('beginRender'),
        callRenderMainOrPause: () => log.push('callRenderMainOrPause'),
        callRenderExtAndEnd: () => log.push('callRenderExtAndEnd'),
        endFrame: () => log.push('endFrame'),
        snapshot: () => log.push('snapshot'),
        applyState: () => {
            log.push('applyState');
            state.applyPendingState();
        },
        present: () => log.push('present'),
    };
}
