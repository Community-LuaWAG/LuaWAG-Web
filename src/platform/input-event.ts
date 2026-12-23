// =============================================================================
//  src/platform/input-event.ts
//
//  输入事件的窄 POD：平台层产生，输入层消费。
//
//  【为什么 POD 在 platform，而不在 input】
//    事件由平台产生 ⇒ 事件词汇归生产者。
//    依赖方向：platform（定义 POD）← input（实现消费）。
//
//  【为什么不含任何平台类型】
//    让输入模块完全不依赖 DOM；也让单元测试可以脱离浏览器直接构造事件。
//
//  【它只描述“发生了什么”，不描述“游戏怎么解释”】
//    不区分动作、不归一化到世界坐标；那些是上层的事。
// =============================================================================

// -----------------------------------------------------------------------------
//  事件种类
// -----------------------------------------------------------------------------

/// 事件种类（与原版 input_event_type 一一对应）。
export enum InputEventType {
    /// 键盘按下。
    KeyDown = 'key_down',
    /// 键盘松开。
    KeyUp = 'key_up',
    /// 鼠标移动。
    MouseMove = 'mouse_move',
    /// 鼠标按下。
    MouseButtonDown = 'mouse_down',
    /// 鼠标松开。
    MouseButtonUp = 'mouse_up',
    /// 滚轮。
    Wheel = 'wheel',
    /// 手柄连接。
    GamepadAdded = 'gamepad_added',
    /// 手柄断开。
    GamepadRemoved = 'gamepad_removed',
    /// 手柄按钮按下。
    GamepadButtonDown = 'gamepad_button_down',
    /// 手柄按钮松开。
    GamepadButtonUp = 'gamepad_button_up',
    /// 手柄轴变化。
    GamepadAxis = 'gamepad_axis',
    /// 内部事件：失焦时清手柄状态；不进 on_event。
    GamepadFocusLost = 'gamepad_focus_lost',
}

/// 键盘 scancode 的个数（SDL3：0..511）。
export const SCANCODE_COUNT = 512;

/// 鼠标按钮个数（LEFT=1 / MIDDLE=2 / RIGHT=3 / X1=4 / X2=5）。
export const MOUSE_BUTTON_COUNT = 5;

/// 手柄槽位数量（0..7）。
export const GAMEPAD_SLOT_COUNT = 8;

/// 手柄按钮容量。
export const GAMEPAD_BUTTON_CAPACITY = 32;

/// 手柄轴容量。
export const GAMEPAD_AXIS_CAPACITY = 8;

/// 当前 SDL 3.4 的 gamepad 枚举个数（0..25）。
export const GAMEPAD_BUTTON_COUNT = 26;

/// 当前 SDL 3.4 的 gamepad 轴个数（0..5）。
export const GAMEPAD_AXIS_COUNT = 6;

/// 事件标志：键盘自动重复。
export const INPUT_FLAG_REPEAT = 0x01;

/// 事件标志：重同步（不产生边沿）。
export const INPUT_FLAG_RESYNC = 0x02;

// -----------------------------------------------------------------------------
//  事件结构
// -----------------------------------------------------------------------------

/// 一次输入事件。
///
/// 【字段的“谁填、谁读”】
///   · 平台填：type / scancode / button / flags / x / y / wheelX / wheelY；
///   · 输入层读：全部。
///
/// 【x / y 的单位】窗口坐标（DIP，与 CSS 像素同值）。
export interface InputEvent {
    /// 事件种类。
    type: InputEventType;
    /// key_*：SDL scancode（0..511，物理位置，布局无关）。
    scancode: number;
    /// mouse_button_*：1..5。
    button: number;
    /// key_*：标志位（bit0 = repeat）。
    flags: number;
    /// 设备维度：键盘/鼠标 0，gamepad 0..7。
    device: number;
    /// gamepad 的 generation（重连后旧事件应被丢弃）。
    generation: number;
    /// gamepad_axis：0-based SDL axis 索引。
    axis: number;
    /// gamepad_axis：原始归一化值（摇杆 [-1,1]，扳机 [0,1]）。
    value: number;
    /// mouse_move / mouse_button_*：窗口坐标。
    x: number;
    /// 同上。
    y: number;
    /// wheel：已归一化的增量（+x 右 / +y 上）。
    wheelX: number;
    /// 同上。
    wheelY: number;
}

/// 构造一个默认事件（所有字段清零）。
export function makeInputEvent(type: InputEventType): InputEvent {
    // 逐字段给初值；type 由调用方指定。
    return {
        type,
        scancode: 0,
        button: 0,
        flags: 0,
        device: 0,
        generation: 0,
        axis: 0,
        value: 0,
        x: 0,
        y: 0,
        wheelX: 0,
        wheelY: 0,
    };
}

/// 把事件转成给 Lua 的 kind 字符串（与原版一致）。
export function inputEventKind(t: InputEventType): string {
    // 枚举值本身就是协议名，直接返回。
    return t;
}
