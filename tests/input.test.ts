// =============================================================================
//  tests/input.test.ts
//
//  输入采样与快照语义的单元测试。
//
//  【测试什么】
//    · Press 占帧：同帧点按 ⇒ down=false、press=true、release=false
//    · repeat 不产生 Press
//    · 伪 up 不产生 Release
//    · 滚轮本帧增量、采样后清零
//    · 鼠标坐标换算（窗口 → 内部目标 → 逻辑）
//    · 失焦清键
//    · 手柄轮询式边沿（press/release 各一次）
// =============================================================================

import { describe, expect, it } from 'vitest';
import { Input } from '../src/input/input';
import { InputEventType, makeInputEvent } from '../src/platform/input-event';
import { fromRects, makeRect } from '../src/space/rect';

/// 构造一个“铺满 1920x1080 内部目标”的变换（窗口也是 1920x1080）。
function fullTransform() {
    // 窗口 1920x1080，逻辑 render 也是 1920x1080 ⇒ 1:1，无偏移。
    return fromRects(makeRect(-960, -540, 1920, 1080), makeRect(0, 0, 1920, 1080));
}

/// 采样一次的辅助：给满参数。
function sampleOnce(input: Input): void {
    // 目标盒 = 整个输出，目标尺寸 1920x1080。
    input.sample(fullTransform(), makeRect(0, 0, 1920, 1080), 1920, 1080);
}

/// 键盘语义。
describe('keyboard semantics', () => {
    it('marks a same-frame tap as press without down or release', () => {
        // 同帧按下 + 松开：down=false、press=true、release=false。
        const input = new Input();
        // 按下 A（scancode 4）。
        input.feed({ ...makeInputEvent(InputEventType.KeyDown), scancode: 4 });
        // 同帧松开。
        input.feed({ ...makeInputEvent(InputEventType.KeyUp), scancode: 4 });
        // 采样。
        sampleOnce(input);
        expect(input.press(4)).toBe(true);
        expect(input.down(4)).toBe(false);
        expect(input.release(4)).toBe(false);
    });

    it('keeps down true while held and produces release on the next frame', () => {
        // 按住不放：down=true；松开后的下一帧 release=true。
        const input = new Input();
        input.feed({ ...makeInputEvent(InputEventType.KeyDown), scancode: 4 });
        sampleOnce(input);
        expect(input.down(4)).toBe(true);
        expect(input.press(4)).toBe(true);
        // 下一帧不松开：press 变 false，down 仍 true。
        sampleOnce(input);
        expect(input.down(4)).toBe(true);
        expect(input.press(4)).toBe(false);
        // 松开：下一帧 release=true。
        input.feed({ ...makeInputEvent(InputEventType.KeyUp), scancode: 4 });
        sampleOnce(input);
        expect(input.release(4)).toBe(true);
        expect(input.down(4)).toBe(false);
    });

    it('does not produce press for repeat events', () => {
        // repeat 不产生 Press（按住只算第一次）。
        const input = new Input();
        input.feed({ ...makeInputEvent(InputEventType.KeyDown), scancode: 4, flags: 0x01 });
        sampleOnce(input);
        expect(input.press(4)).toBe(false);
        expect(input.down(4)).toBe(true);
    });

    it('does not produce release for a stray key up', () => {
        // 没按过的松开不产生 Release。
        const input = new Input();
        input.feed({ ...makeInputEvent(InputEventType.KeyUp), scancode: 4 });
        sampleOnce(input);
        expect(input.release(4)).toBe(false);
    });

    it('clears down state on focus loss', () => {
        // 失焦清键：down 清零，边沿不产生。
        const input = new Input();
        input.feed({ ...makeInputEvent(InputEventType.KeyDown), scancode: 4 });
        sampleOnce(input);
        // 清键。
        input.clearDown();
        sampleOnce(input);
        expect(input.down(4)).toBe(false);
    });
});

/// 鼠标。
describe('mouse semantics', () => {
    it('maps buttons 0..4 to 1..5', () => {
        // 浏览器 button=0（左键）→ 引擎 button=1。
        const input = new Input();
        input.feed({ ...makeInputEvent(InputEventType.MouseButtonDown), button: 1 });
        sampleOnce(input);
        expect(input.mouseDown(1)).toBe(true);
        expect(input.mousePress(1)).toBe(true);
        // 其它按钮不受影响。
        expect(input.mouseDown(2)).toBe(false);
    });

    it('converts mouse position into logical coordinates', () => {
        // 窗口右下角 (1920,1080) → 逻辑 (960,-540)；窗口左上角 (0,0) → (-960,540)。
        const input = new Input();
        input.feed({ ...makeInputEvent(InputEventType.MouseMove), x: 1920, y: 1080 });
        sampleOnce(input);
        expect(input.mouseX()).toBeCloseTo(960, 5);
        expect(input.mouseY()).toBeCloseTo(-540, 5);
        // 左上角。
        input.feed({ ...makeInputEvent(InputEventType.MouseMove), x: 0, y: 0 });
        sampleOnce(input);
        expect(input.mouseX()).toBeCloseTo(-960, 5);
        expect(input.mouseY()).toBeCloseTo(540, 5);
    });

    it('accumulates wheel deltas and clears them on sample', () => {
        // 滚轮累加两帧事件，采样后清零。
        const input = new Input();
        input.feed({ ...makeInputEvent(InputEventType.Wheel), wheelX: 1, wheelY: 2 });
        input.feed({ ...makeInputEvent(InputEventType.Wheel), wheelX: 0.5, wheelY: -1 });
        sampleOnce(input);
        expect(input.wheelX()).toBeCloseTo(1.5, 6);
        expect(input.wheelY()).toBeCloseTo(1, 6);
        // 下一帧没有滚轮事件 ⇒ 增量为 0。
        sampleOnce(input);
        expect(input.wheelX()).toBe(0);
        expect(input.wheelY()).toBe(0);
    });
});

/// 手柄。
describe('gamepad polling semantics', () => {
    it('produces press and release edges from connected slots', () => {
        // 连接手柄 0，按下按钮 0，再松开。
        const input = new Input();
        input.feed({ ...makeInputEvent(InputEventType.GamepadAdded), device: 0, generation: 1 });
        input.feed({ ...makeInputEvent(InputEventType.GamepadButtonDown), device: 0, generation: 1, button: 0 });
        sampleOnce(input);
        expect(input.gamepadPress(0, 0)).toBe(true);
        expect(input.gamepadDown(0, 0)).toBe(true);
        // 下一帧不松开：press 清零，down 仍 true。
        sampleOnce(input);
        expect(input.gamepadPress(0, 0)).toBe(false);
        expect(input.gamepadDown(0, 0)).toBe(true);
        // 松开。
        input.feed({ ...makeInputEvent(InputEventType.GamepadButtonUp), device: 0, generation: 1, button: 0 });
        sampleOnce(input);
        expect(input.gamepadRelease(0, 0)).toBe(true);
        expect(input.gamepadDown(0, 0)).toBe(false);
    });

    it('drops stale generation events', () => {
        // 旧 generation 的迟到事件应被丢弃。
        const input = new Input();
        input.feed({ ...makeInputEvent(InputEventType.GamepadAdded), device: 0, generation: 2 });
        // generation=1 的按钮事件是旧的。
        input.feed({ ...makeInputEvent(InputEventType.GamepadButtonDown), device: 0, generation: 1, button: 0 });
        sampleOnce(input);
        expect(input.gamepadDown(0, 0)).toBe(false);
    });

    it('clears gamepad state on focus loss', () => {
        // GamepadFocusLost 清全部手柄状态。
        const input = new Input();
        input.feed({ ...makeInputEvent(InputEventType.GamepadAdded), device: 0, generation: 1 });
        input.feed({ ...makeInputEvent(InputEventType.GamepadFocusLost) });
        sampleOnce(input);
        expect(input.gamepadConnected(0)).toBe(false);
    });

    it('reads axes from the snapshot', () => {
        // 轴值写入快照，采样后可读。
        const input = new Input();
        input.feed({ ...makeInputEvent(InputEventType.GamepadAdded), device: 0, generation: 1 });
        input.feed({ ...makeInputEvent(InputEventType.GamepadAxis), device: 0, generation: 1, axis: 0, value: 0.5 });
        sampleOnce(input);
        expect(input.gamepadAxis(0, 0)).toBeCloseTo(0.5, 6);
    });
});

/// 事件批次。
describe('event batch', () => {
    it('freezes the batch on sample and starts a new one', () => {
        // 采样前的事件进批次，采样后换出。
        const input = new Input();
        input.feed({ ...makeInputEvent(InputEventType.KeyDown), scancode: 4 });
        sampleOnce(input);
        expect(input.frameEventList().length).toBe(1);
        // 下一帧没有事件 ⇒ 批次为空。
        sampleOnce(input);
        expect(input.frameEventList().length).toBe(0);
    });

    it('converts event coordinates to logical space', () => {
        // 事件里的鼠标坐标也换成逻辑坐标。
        const input = new Input();
        input.feed({ ...makeInputEvent(InputEventType.MouseMove), x: 960, y: 540 });
        sampleOnce(input);
        // 窗口中心 (960,540) → 逻辑 (0,0)。
        const ev = input.frameEventList()[0];
        expect(ev.x).toBeCloseTo(0, 5);
        expect(ev.y).toBeCloseTo(0, 5);
    });
});
