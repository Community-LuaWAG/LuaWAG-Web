// =============================================================================
//  src/input/input.ts
//
//  输入采样：把平台层喂来的事件解释成 Down / Press / Release，
//  并在阶段 4 冻结成本帧快照。
//
//  【两套状态：累加器 + 快照】
//    feed() 写累加器（downLive / pressAcc / releaseAcc / 滚轮累加）；
//    sample() 冻结成快照（*Frame）并清掉边沿累加器。
//    ⇒ 阶段 5/6 的查询读快照 —— 保证“一帧内读到的是同一份值”。
//    ⇒ 不在查询时计算（否则查询顺序会影响结果）。
//
//  【为什么用位图而不是容器】
//    512 个 scancode 的 down/press/release 各占固定位宽；位运算正好表达
//    “release = release_acc & ~press_acc”（Press 占帧）。
//
//  【它不认识 DOM / 窗口 / 焦点 / viewport】
//    · 只收 InputEvent；
//    · 鼠标 DIP 换算所需的 transform 由调用方传入（可测试）；
//    · 焦点不在这里处理。
// =============================================================================

import {
    GAMEPAD_AXIS_COUNT,
    GAMEPAD_BUTTON_CAPACITY,
    GAMEPAD_BUTTON_COUNT,
    GAMEPAD_SLOT_COUNT,
    INPUT_FLAG_RESYNC,
    InputEvent,
    InputEventType,
    MOUSE_BUTTON_COUNT,
    SCANCODE_COUNT,
} from '../platform/input-event';
import type { InputEvent } from '../platform/input-event';
import { InputEventType } from '../platform/input-event';
import type { Rect, Transform } from '../space/rect';
import { unapplyX, unapplyY } from '../space/rect';

// -----------------------------------------------------------------------------
//  位图辅助
// -----------------------------------------------------------------------------

/// 一个固定长度的位图：用 Uint32Array 实现，按位读写。
///
/// 【为什么不用 Set】位图按位与/取反正好表达 Press 占帧的语义；
///   而且 512 位的操作是常数时间。
export class BitSet {
    /// 底层字数组。
    private words: Uint32Array;
    /// 位的个数。
    public readonly size: number;

    /// 构造：按位宽分配。
    constructor(size: number) {
        // 每个字 32 位。
        this.size = size;
        this.words = new Uint32Array((size + 31) >>> 5);
    }

    /// 置位。
    set(i: number): void {
        // 第 i 位对应的字与位。
        this.words[i >>> 5] |= 1 << (i & 31);
    }

    /// 清位。
    reset(i: number): void {
        // 清掉第 i 位。
        this.words[i >>> 5] &= ~(1 << (i & 31));
    }

    /// 读位。
    test(i: number): boolean {
        // 判断第 i 位是否置上。
        return (this.words[i >>> 5] & (1 << (i & 31))) !== 0;
    }

    /// 整体清零。
    clear(): void {
        // 逐字清零。
        this.words.fill(0);
    }

    /// 按位与后取反：a & ~b。
    static andNot(a: BitSet, b: BitSet): BitSet {
        // 结果位宽与 a 相同。
        const r = new BitSet(a.size);
        // 逐字计算。
        for (let i = 0; i < a.words.length; i++) {
            r.words[i] = a.words[i] & ~b.words[i];
        }
        // 返回结果。
        return r;
    }

    /// 复制一份。
    clone(): BitSet {
        // 新建同宽位图。
        const r = new BitSet(this.size);
        // 复制字数组。
        r.words.set(this.words);
        // 返回副本。
        return r;
    }
}

// -----------------------------------------------------------------------------
//  手柄状态
// -----------------------------------------------------------------------------

/// 单个手柄槽位的状态。
interface GamepadState {
    /// 是否已连接。
    connected: boolean;
    /// 是否因异常被隔离。
    faulted: boolean;
    /// 代号（重连后递增）。
    generation: number;
    /// 累加器：按住。
    downLive: BitSet;
    /// 累加器：按下边沿。
    pressAcc: BitSet;
    /// 累加器：松开边沿。
    releaseAcc: BitSet;
    /// 本帧快照：按住。
    downFrame: BitSet;
    /// 本帧快照：按下。
    pressFrame: BitSet;
    /// 本帧快照：松开。
    releaseFrame: BitSet;
    /// 累加器：轴值。
    axisLive: Float32Array;
    /// 本帧快照：轴值。
    axisFrame: Float32Array;
}

/// 构造一个空的手柄状态。
function makeGamepadState(): GamepadState {
    // 全部清零、未连接、代号 0。
    return {
        connected: false,
        faulted: false,
        generation: 0,
        downLive: new BitSet(GAMEPAD_BUTTON_CAPACITY),
        pressAcc: new BitSet(GAMEPAD_BUTTON_CAPACITY),
        releaseAcc: new BitSet(GAMEPAD_BUTTON_CAPACITY),
        downFrame: new BitSet(GAMEPAD_BUTTON_CAPACITY),
        pressFrame: new BitSet(GAMEPAD_BUTTON_CAPACITY),
        releaseFrame: new BitSet(GAMEPAD_BUTTON_CAPACITY),
        axisLive: new Float32Array(GAMEPAD_AXIS_COUNT),
        axisFrame: new Float32Array(GAMEPAD_AXIS_COUNT),
    };
}

// -----------------------------------------------------------------------------
//  输入状态机
// -----------------------------------------------------------------------------

/// 输入状态机：不持有窗口/渲染器；引擎把它当值成员持有。
export class Input {
    // ---- 累加器（feed 写）----
    /// 键盘按住（物理状态）。
    private downLive = new BitSet(SCANCODE_COUNT);
    /// 键盘按下边沿（本帧累加）。
    private pressAcc = new BitSet(SCANCODE_COUNT);
    /// 键盘松开边沿（本帧累加）。
    private releaseAcc = new BitSet(SCANCODE_COUNT);

    // ---- 本帧快照（sample 写；查询读）----
    /// 本帧键盘按住。
    private downFrame = new BitSet(SCANCODE_COUNT);
    /// 本帧键盘按下。
    private pressFrame = new BitSet(SCANCODE_COUNT);
    /// 本帧键盘松开。
    private releaseFrame = new BitSet(SCANCODE_COUNT);

    // ---- 鼠标按钮（同样的两套）----
    /// 鼠标按住（物理状态）。
    private buttonDownLive = new BitSet(MOUSE_BUTTON_COUNT);
    /// 鼠标按下边沿（本帧累加）。
    private buttonPressAcc = new BitSet(MOUSE_BUTTON_COUNT);
    /// 鼠标松开边沿（本帧累加）。
    private buttonReleaseAcc = new BitSet(MOUSE_BUTTON_COUNT);
    /// 本帧鼠标按住。
    private buttonDownFrame = new BitSet(MOUSE_BUTTON_COUNT);
    /// 本帧鼠标按下。
    private buttonPressFrame = new BitSet(MOUSE_BUTTON_COUNT);
    /// 本帧鼠标松开。
    private buttonReleaseFrame = new BitSet(MOUSE_BUTTON_COUNT);

    // ---- 鼠标 ----
    /// 平台给的窗口坐标（DIP）；每次 motion 覆盖（只要最后位置）。
    private mousePosX = 0;
    /// 同上。
    private mousePosY = 0;
    /// 本帧快照：逻辑坐标。
    private mouseDipX = 0;
    /// 同上。
    private mouseDipY = 0;
    /// 滚轮累加器 x。
    private wheelAccX = 0;
    /// 滚轮累加器 y。
    private wheelAccY = 0;
    /// 本帧滚轮快照 x。
    private wheelFrameX = 0;
    /// 本帧滚轮快照 y。
    private wheelFrameY = 0;

    // ---- 手柄 ----
    /// 8 个手柄槽位。
    private gamepads: GamepadState[];

    // ---- 事件批次 ----
    /// feed 累积的下一帧批次。
    private pendingEvents: InputEvent[] = [];
    /// 本帧批次（sample 换入）。
    private frameEvents: InputEvent[] = [];

    /// 构造：初始化全部位图与手柄槽。
    constructor() {
        // 8 个槽位各自初始化。
        this.gamepads = [];
        for (let i = 0; i < GAMEPAD_SLOT_COUNT; i++) {
            this.gamepads.push(makeGamepadState());
        }
    }

    // -------------------------------------------------------------------------
    //  feed：消息路径，只写数据
    // -------------------------------------------------------------------------

    /// 接收一个平台事件。
    ///
    /// 【它不调脚本】消息路径的硬约束。
    /// 【它不做 P/R 裁决】裁决在 sample —— 因为 Press 占帧需要整帧的事件。
    feed(ev: InputEvent): void {
        // 先记进批次；内部事件不进批次。
        const internal = ev.type === InputEventType.GamepadFocusLost || (ev.flags & INPUT_FLAG_RESYNC) !== 0;
        // 非内部事件才进批次。
        if (!internal) {
            this.pendingEvents.push(ev);
        }
        // 按事件种类更新累加器。
        switch (ev.type) {
            // 手柄失焦：清全部手柄状态。
            case InputEventType.GamepadFocusLost:
                this.clearGamepads();
                break;
            // 手柄连接。
            case InputEventType.GamepadAdded: {
                // 槽位越界：不处理。
                if (ev.device >= GAMEPAD_SLOT_COUNT) {
                    break;
                }
                // 重置该槽位并置连接。
                const gp = makeGamepadState();
                gp.connected = true;
                gp.generation = ev.generation;
                this.gamepads[ev.device] = gp;
                break;
            }
            // 手柄断开。
            case InputEventType.GamepadRemoved: {
                // 槽位越界：不处理。
                if (ev.device >= GAMEPAD_SLOT_COUNT) {
                    break;
                }
                // 取出槽位。
                const gp = this.gamepads[ev.device];
                // 未连接或代号不符：丢弃迟到事件。
                if (!gp.connected || gp.generation !== ev.generation) {
                    break;
                }
                // 重置槽位。
                this.gamepads[ev.device] = makeGamepadState();
                break;
            }
            // 手柄按钮按下/松开。
            case InputEventType.GamepadButtonDown:
            case InputEventType.GamepadButtonUp: {
                // 槽位越界：不处理。
                if (ev.device >= GAMEPAD_SLOT_COUNT) {
                    break;
                }
                // 按钮越界：不处理。
                if (ev.button >= GAMEPAD_BUTTON_COUNT) {
                    break;
                }
                // 取出槽位。
                const gp = this.gamepads[ev.device];
                // 未连接/已隔离/代号不符：丢弃。
                if (!gp.connected || gp.faulted || gp.generation !== ev.generation) {
                    break;
                }
                // 是否重同步事件（不产生边沿）。
                const resync = (ev.flags & INPUT_FLAG_RESYNC) !== 0;
                // 按下。
                if (ev.type === InputEventType.GamepadButtonDown) {
                    gp.downLive.set(ev.button);
                    if (!resync) {
                        gp.pressAcc.set(ev.button);
                    }
                } else {
                    // 松开：只有按住过才产生边沿。
                    if (!resync && gp.downLive.test(ev.button)) {
                        gp.releaseAcc.set(ev.button);
                    }
                    gp.downLive.reset(ev.button);
                }
                break;
            }
            // 手柄轴。
            case InputEventType.GamepadAxis: {
                // 槽位越界：不处理。
                if (ev.device >= GAMEPAD_SLOT_COUNT) {
                    break;
                }
                // 轴越界：不处理。
                if (ev.axis >= GAMEPAD_AXIS_COUNT) {
                    break;
                }
                // 取出槽位。
                const gp = this.gamepads[ev.device];
                // 未连接/已隔离/代号不符：丢弃。
                if (!gp.connected || gp.faulted || gp.generation !== ev.generation) {
                    break;
                }
                // 轴值范围：扳机轴 0..1，摇杆 -1..1。
                const trigger = ev.axis >= 4;
                const lo = trigger ? 0 : -1;
                const hi = 1;
                // 非法值：隔离该设备，不污染快照。
                if (!Number.isFinite(ev.value) || ev.value < lo - 0.0001 || ev.value > hi + 0.0001) {
                    gp.faulted = true;
                    gp.downLive.clear();
                    gp.pressAcc.clear();
                    gp.releaseAcc.clear();
                    gp.downFrame.clear();
                    gp.pressFrame.clear();
                    gp.releaseFrame.clear();
                    gp.axisLive.fill(0);
                    gp.axisFrame.fill(0);
                    break;
                }
                // 合法值：写入累加器。
                gp.axisLive[ev.axis] = ev.value;
                break;
            }
            // 键盘按下。
            case InputEventType.KeyDown:
                // scancode 越界：忽略。
                if (ev.scancode >= SCANCODE_COUNT) {
                    break;
                }
                // 置按住。
                this.downLive.set(ev.scancode);
                // repeat 不产生 Press（按住只算第一次）。
                if ((ev.flags & 0x01) === 0) {
                    this.pressAcc.set(ev.scancode);
                }
                break;
            // 键盘松开。
            case InputEventType.KeyUp:
                // scancode 越界：忽略。
                if (ev.scancode >= SCANCODE_COUNT) {
                    break;
                }
                // 伪 up 不产生 Release：没有按下过的“松开”不构成语义上的松开。
                if (this.downLive.test(ev.scancode)) {
                    this.releaseAcc.set(ev.scancode);
                }
                // 清按住。
                this.downLive.reset(ev.scancode);
                break;
            // 鼠标移动。
            case InputEventType.MouseMove:
                // 只要最后位置：中间位置对“本帧状态”没有意义。
                this.mousePosX = ev.x;
                this.mousePosY = ev.y;
                break;
            // 鼠标按下。
            case InputEventType.MouseButtonDown: {
                // 按钮范围 1..5。
                if (ev.button < 1 || ev.button > MOUSE_BUTTON_COUNT) {
                    break;
                }
                // 按钮下标从 0 起。
                const idx = ev.button - 1;
                this.buttonDownLive.set(idx);
                this.buttonPressAcc.set(idx);
                break;
            }
            // 鼠标松开。
            case InputEventType.MouseButtonUp: {
                // 按钮范围 1..5。
                if (ev.button < 1 || ev.button > MOUSE_BUTTON_COUNT) {
                    break;
                }
                // 按钮下标从 0 起。
                const idx = ev.button - 1;
                // 只有按住过才产生松开边沿。
                if (this.buttonDownLive.test(idx)) {
                    this.buttonReleaseAcc.set(idx);
                }
                // 清按住。
                this.buttonDownLive.reset(idx);
                break;
            }
            // 滚轮。
            case InputEventType.Wheel:
                // 本帧增量；归一化已在平台层完成。
                this.wheelAccX += ev.wheelX;
                this.wheelAccY += ev.wheelY;
                break;
        }
    }

    // -------------------------------------------------------------------------
    //  失焦清键
    // -------------------------------------------------------------------------

    /// 把“按住”状态整体清零（失焦时调；不动本帧的边沿）。
    clearDown(): void {
        // 清键盘按住。
        this.downLive.clear();
        // 清鼠标按住。
        this.buttonDownLive.clear();
    }

    /// 清全部手柄状态。
    clearGamepads(): void {
        // 每个槽位重置。
        for (let i = 0; i < GAMEPAD_SLOT_COUNT; i++) {
            this.gamepads[i] = makeGamepadState();
        }
    }

    // -------------------------------------------------------------------------
    //  sample：阶段 4 冻结快照
    // -------------------------------------------------------------------------

    /// 把累加器冻结成本帧快照，并清掉边沿累加器。
    ///
    /// @param t 本帧的“逻辑→目标”变换。
    /// @param targetBox 内部渲染目标在输出上的矩形。
    /// @param targetW 内部渲染目标宽。
    /// @param targetH 内部渲染目标高。
    sample(t: Transform, targetBox: Rect, targetW: number, targetH: number): void {
        // 先把窗口坐标换算到内部目标坐标（如果给了矩形与尺寸）。
        const toTarget = (x: number, y: number): { x: number; y: number } => {
            // 缺矩形或尺寸时原样返回。
            if (targetBox.w > 0 && targetBox.h > 0 && targetW > 0 && targetH > 0) {
                return {
                    x: ((x - targetBox.l) * targetW) / targetBox.w,
                    y: ((y - targetBox.b) * targetH) / targetBox.h,
                };
            }
            // 退化：不换算。
            return { x, y };
        };
        // ---- ① P 占帧：先算 press，再用它否决 release ----
        // 顺序不能反：先清 press_acc 再算 release 会把“同帧点按”算成 Release。
        this.pressFrame = this.pressAcc.clone();
        this.releaseFrame = BitSet.andNot(this.releaseAcc, this.pressAcc);
        // ---- ② Down 取采样时刻的物理状态 ----
        // 同帧点按 ⇒ down=false 且 press=true，这是合法组合。
        this.downFrame = this.downLive.clone();
        // ---- ③ 鼠标按钮同理 ----
        this.buttonPressFrame = this.buttonPressAcc.clone();
        this.buttonReleaseFrame = BitSet.andNot(this.buttonReleaseAcc, this.buttonPressAcc);
        this.buttonDownFrame = this.buttonDownLive.clone();
        // ---- ③b 手柄：每设备冻结 ----
        for (const gp of this.gamepads) {
            // 断开或隔离：快照清零。
            if (!gp.connected || gp.faulted) {
                gp.downFrame.clear();
                gp.pressFrame.clear();
                gp.releaseFrame.clear();
                gp.axisFrame.fill(0);
                continue;
            }
            // 正常：冻结边沿与按住。
            gp.pressFrame = gp.pressAcc.clone();
            gp.releaseFrame = BitSet.andNot(gp.releaseAcc, gp.pressAcc);
            gp.downFrame = gp.downLive.clone();
            gp.axisFrame.set(gp.axisLive);
            // 清边沿累加器（按住不清）。
            gp.pressAcc.clear();
            gp.releaseAcc.clear();
        }
        // ---- ④ 鼠标：窗口坐标 → 逻辑坐标 ----
        // 退化变换（m00/m11 == 0）不换算：保留上一次的值，不能除零。
        if (t.m00 !== 0 && t.m11 !== 0) {
            // 先换到内部目标坐标。
            const p = toTarget(this.mousePosX, this.mousePosY);
            // 再逆变换到逻辑坐标。
            this.mouseDipX = unapplyX(t, p.x);
            this.mouseDipY = unapplyY(t, p.y);
        }
        // ---- ⑤ 滚轮：冻结本帧增量，累加器清零 ----
        this.wheelFrameX = this.wheelAccX;
        this.wheelFrameY = this.wheelAccY;
        this.wheelAccX = 0;
        this.wheelAccY = 0;
        // ---- ⑥ 清边沿累加器（down_live 不清：它是物理状态）----
        this.pressAcc.clear();
        this.releaseAcc.clear();
        this.buttonPressAcc.clear();
        this.buttonReleaseAcc.clear();
        // ---- ⑦ 换出本帧事件批次 ----
        this.frameEvents = this.pendingEvents;
        this.pendingEvents = [];
        // ---- ⑧ 把鼠标事件的坐标换成逻辑坐标 ----
        // 与 mouse_dip 同一套逆变换。
        for (const ev of this.frameEvents) {
            // 只处理带坐标的事件。
            if (ev.type === InputEventType.MouseMove || ev.type === InputEventType.MouseButtonDown || ev.type === InputEventType.MouseButtonUp) {
                // 先换到内部目标。
                const p = toTarget(ev.x, ev.y);
                // 再逆变换到逻辑坐标。
                ev.x = unapplyX(t, p.x);
                ev.y = unapplyY(t, p.y);
            }
        }
    }

    // -------------------------------------------------------------------------
    //  查询（阶段 5/6/7 读；O(1)）
    // -------------------------------------------------------------------------

    /// 本帧是否按住某 scancode。
    down(scancode: number): boolean {
        // 读快照。
        return this.downFrame.test(scancode);
    }

    /// 本帧是否按下过某 scancode。
    press(scancode: number): boolean {
        // 读快照。
        return this.pressFrame.test(scancode);
    }

    /// 本帧是否松开过某 scancode。
    release(scancode: number): boolean {
        // 读快照。
        return this.releaseFrame.test(scancode);
    }

    /// 鼠标按钮是否按住。
    mouseDown(button: number): boolean {
        // 按钮 1..5。
        return button >= 1 && button <= MOUSE_BUTTON_COUNT && this.buttonDownFrame.test(button - 1);
    }

    /// 鼠标按钮是否按下过。
    mousePress(button: number): boolean {
        // 按钮 1..5。
        return button >= 1 && button <= MOUSE_BUTTON_COUNT && this.buttonPressFrame.test(button - 1);
    }

    /// 鼠标按钮是否松开过。
    mouseRelease(button: number): boolean {
        // 按钮 1..5。
        return button >= 1 && button <= MOUSE_BUTTON_COUNT && this.buttonReleaseFrame.test(button - 1);
    }

    /// 鼠标逻辑坐标 x。
    mouseX(): number {
        // 读快照。
        return this.mouseDipX;
    }

    /// 鼠标逻辑坐标 y。
    mouseY(): number {
        // 读快照。
        return this.mouseDipY;
    }

    /// 滚轮本帧增量 x。
    wheelX(): number {
        // 读快照。
        return this.wheelFrameX;
    }

    /// 滚轮本帧增量 y。
    wheelY(): number {
        // 读快照。
        return this.wheelFrameY;
    }

    /// 本帧事件批次。
    frameEventList(): readonly InputEvent[] {
        // 返回只读视图。
        return this.frameEvents;
    }

    /// 已连接的手柄槽位（升序）。
    gamepadDevices(): number[] {
        // 收集已连接的槽位。
        const out: number[] = [];
        for (let i = 0; i < GAMEPAD_SLOT_COUNT; i++) {
            if (this.gamepads[i].connected) {
                out.push(i);
            }
        }
        // 返回列表。
        return out;
    }

    /// 手柄是否连接。
    gamepadConnected(device: number): boolean {
        // 槽位越界或未连接都返回 false。
        return device >= 0 && device < GAMEPAD_SLOT_COUNT && this.gamepads[device].connected;
    }

    /// 手柄按钮是否按住。
    gamepadDown(device: number, button: number): boolean {
        // 越界返回 false。
        if (device < 0 || device >= GAMEPAD_SLOT_COUNT || button < 0 || button >= GAMEPAD_BUTTON_COUNT) {
            return false;
        }
        // 读快照。
        return this.gamepads[device].downFrame.test(button);
    }

    /// 手柄按钮是否按下过。
    gamepadPress(device: number, button: number): boolean {
        // 越界返回 false。
        if (device < 0 || device >= GAMEPAD_SLOT_COUNT || button < 0 || button >= GAMEPAD_BUTTON_COUNT) {
            return false;
        }
        // 读快照。
        return this.gamepads[device].pressFrame.test(button);
    }

    /// 手柄按钮是否松开过。
    gamepadRelease(device: number, button: number): boolean {
        // 越界返回 false。
        if (device < 0 || device >= GAMEPAD_SLOT_COUNT || button < 0 || button >= GAMEPAD_BUTTON_COUNT) {
            return false;
        }
        // 读快照。
        return this.gamepads[device].releaseFrame.test(button);
    }

    /// 手柄轴值。
    gamepadAxis(device: number, axis: number): number {
        // 越界返回 0。
        if (device < 0 || device >= GAMEPAD_SLOT_COUNT || axis < 0 || axis >= GAMEPAD_AXIS_COUNT) {
            return 0;
        }
        // 读快照。
        return this.gamepads[device].axisFrame[axis];
    }

    /// 重载事务：清逻辑/瞬态状态，保留物理按住与鼠标位置。
    prepareReload(): void {
        // 清边沿累加器。
        this.pressAcc.clear();
        this.releaseAcc.clear();
        this.buttonPressAcc.clear();
        this.buttonReleaseAcc.clear();
        // 清事件批次。
        this.pendingEvents.length = 0;
        this.frameEvents.length = 0;
    }
}
