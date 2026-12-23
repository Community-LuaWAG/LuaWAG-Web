// =============================================================================
//  src/platform/keymap.ts
//
//  KeyboardEvent.code（物理键位）→ SDL scancode。
//
//  【为什么是 code 而不是 key】
//    · code 是物理位置、布局无关（QWERTY 的 A 键位永远是 KeyA）；
//    · key 是字符结果（受键盘布局与修饰键影响）。
//    · 原版 scancode 的语义就是“物理位置” ⇒ 只有 code 对得上。
//
//  【为什么是静态表】
//    映射不随运行期状态变化；静态表比一堆 if 更易核对，也便于对照 SDL 头文件。
//    表里没有的 code 一律返回 0（UNKNOWN）—— 调用方按“无 scancode”处理。
//
//  【数值来源】SDL3 的 SDL_scancode.h（与 WagLib/keycode.lua 同一套编号）。
//    这里只列浏览器实际会发出的 code；其余 scancode 仍合法，只是没有名字。
// =============================================================================

/// SDL scancode 的未知名：0。
export const SCANCODE_UNKNOWN = 0;

/// code → scancode 的静态表。
///
/// 【组织方式】按键盘区域分组（字母、数字、功能键、方向键、修饰键、小键盘）。
/// 【为什么用 Map】键是字符串；Map 查找比普通对象原型链更干净。
const CODE_TO_SCANCODE: ReadonlyMap<string, number> = new Map<string, number>([
    // ---- 字母区：KeyA..KeyZ → SDL A..Z（4..29）----
    ['KeyA', 4],
    ['KeyB', 5],
    ['KeyC', 6],
    ['KeyD', 7],
    ['KeyE', 8],
    ['KeyF', 9],
    ['KeyG', 10],
    ['KeyH', 11],
    ['KeyI', 12],
    ['KeyJ', 13],
    ['KeyK', 14],
    ['KeyL', 15],
    ['KeyM', 16],
    ['KeyN', 17],
    ['KeyO', 18],
    ['KeyP', 19],
    ['KeyQ', 20],
    ['KeyR', 21],
    ['KeyS', 22],
    ['KeyT', 23],
    ['KeyU', 24],
    ['KeyV', 25],
    ['KeyW', 26],
    ['KeyX', 27],
    ['KeyY', 28],
    ['KeyZ', 29],

    // ---- 数字行：Digit1..Digit0 → SDL 1..0（30..39）----
    ['Digit1', 30],
    ['Digit2', 31],
    ['Digit3', 32],
    ['Digit4', 33],
    ['Digit5', 34],
    ['Digit6', 35],
    ['Digit7', 36],
    ['Digit8', 37],
    ['Digit9', 38],
    ['Digit0', 39],

    // ---- 主键区的控制与标点 ----
    ['Enter', 40],
    ['Escape', 41],
    ['Backspace', 42],
    ['Tab', 43],
    ['Space', 44],
    ['Minus', 45],
    ['Equal', 46],
    ['BracketLeft', 47],
    ['BracketRight', 48],
    ['Backslash', 49],
    ['Semicolon', 51],
    ['Quote', 52],
    ['Backquote', 53],
    ['Comma', 54],
    ['Period', 55],
    ['Slash', 56],
    ['CapsLock', 57],

    // ---- 功能键：F1..F24 → SDL 58..69、104..115 ----
    ['F1', 58],
    ['F2', 59],
    ['F3', 60],
    ['F4', 61],
    ['F5', 62],
    ['F6', 63],
    ['F7', 64],
    ['F8', 65],
    ['F9', 66],
    ['F10', 67],
    ['F11', 68],
    ['F12', 69],
    ['F13', 104],
    ['F14', 105],
    ['F15', 106],
    ['F16', 107],
    ['F17', 108],
    ['F18', 109],
    ['F19', 110],
    ['F20', 111],
    ['F21', 112],
    ['F22', 113],
    ['F23', 114],
    ['F24', 115],

    // ---- 编辑与导航区 ----
    ['PrintScreen', 70],
    ['ScrollLock', 71],
    ['Pause', 72],
    ['Insert', 73],
    ['Home', 74],
    ['PageUp', 75],
    ['Delete', 76],
    ['End', 77],
    ['PageDown', 78],

    // ---- 方向键：SDL 的 RIGHT=79 / LEFT=80 / DOWN=81 / UP=82 ----
    ['ArrowRight', 79],
    ['ArrowLeft', 80],
    ['ArrowDown', 81],
    ['ArrowUp', 82],

    // ---- 小键盘 ----
    ['NumLock', 83],
    ['NumpadDivide', 84],
    ['NumpadMultiply', 85],
    ['NumpadSubtract', 86],
    ['NumpadAdd', 87],
    ['NumpadEnter', 88],
    ['Numpad1', 89],
    ['Numpad2', 90],
    ['Numpad3', 91],
    ['Numpad4', 92],
    ['Numpad5', 93],
    ['Numpad6', 94],
    ['Numpad7', 95],
    ['Numpad8', 96],
    ['Numpad9', 97],
    ['Numpad0', 98],
    ['NumpadDecimal', 99],
    ['NumpadEqual', 103],
    ['NumpadComma', 133],

    // ---- 修饰键：SDL 的左/右各有独立编号 ----
    ['ControlLeft', 224],
    ['ShiftLeft', 225],
    ['AltLeft', 226],
    ['MetaLeft', 227],
    ['ControlRight', 228],
    ['ShiftRight', 229],
    ['AltRight', 230],
    ['MetaRight', 231],

    // ---- 上下文菜单键 ----
    ['ContextMenu', 101],

    // ---- 浏览器/系统媒体键（存在但平台不一定支持）----
    ['BrowserBack', 274],
    ['BrowserForward', 275],
    ['BrowserRefresh', 285],
    ['BrowserStop', 284],
    ['BrowserSearch', 280],
    ['BrowserFavorites', 286],
    ['BrowserHome', 281],
    ['MediaPlayPause', 271],
    ['MediaStop', 269],
    ['MediaTrackNext', 267],
    ['MediaTrackPrevious', 268],
    ['AudioVolumeMute', 127],
    ['AudioVolumeDown', 129],
    ['AudioVolumeUp', 128],
    ['Sleep', 258],
    ['WakeUp', 259],
]);

/// 把 KeyboardEvent.code 转成 SDL scancode；未知返回 0。
export function codeToScancode(code: string): number {
    // 查表；没有就返回 UNKNOWN。
    return CODE_TO_SCANCODE.get(code) ?? SCANCODE_UNKNOWN;
}

/// 是否认识这个 code（用于测试与诊断）。
export function isKnownCode(code: string): boolean {
    // 表里存在即为已知。
    return CODE_TO_SCANCODE.has(code);
}

/// 已知映射的数量（诊断用）。
export function knownCodeCount(): number {
    // Map 大小。
    return CODE_TO_SCANCODE.size;
}
