// =============================================================================
//  src/platform/keymap.ts
//
//  KeyboardEvent.code（物理键位）→ SDL scancode。
//
//  【为什么是 code 而不是 key】
//    · code 是物理位置、布局无关（QWERTY 的 A 键位永远是 KeyA）；
//    · key 是字符结果（受键盘布局与修饰键影响）；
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
/// 【每条一行注释】表本身是数据，但“这一条对应哪个 SDL 名字”值得写清。
const CODE_TO_SCANCODE: ReadonlyMap<string, number> = new Map<string, number>([
    // ---- 字母区：KeyA..KeyZ → SDL A..Z（4..29）----
    // A 键位（QWERTY 的 A）。
    ['KeyA', 4],
    // B 键位。
    ['KeyB', 5],
    // C 键位。
    ['KeyC', 6],
    // D 键位。
    ['KeyD', 7],
    // E 键位。
    ['KeyE', 8],
    // F 键位。
    ['KeyF', 9],
    // G 键位。
    ['KeyG', 10],
    // H 键位。
    ['KeyH', 11],
    // I 键位。
    ['KeyI', 12],
    // J 键位。
    ['KeyJ', 13],
    // K 键位。
    ['KeyK', 14],
    // L 键位。
    ['KeyL', 15],
    // M 键位。
    ['KeyM', 16],
    // N 键位。
    ['KeyN', 17],
    // O 键位。
    ['KeyO', 18],
    // P 键位。
    ['KeyP', 19],
    // Q 键位。
    ['KeyQ', 20],
    // R 键位。
    ['KeyR', 21],
    // S 键位。
    ['KeyS', 22],
    // T 键位。
    ['KeyT', 23],
    // U 键位。
    ['KeyU', 24],
    // V 键位。
    ['KeyV', 25],
    // W 键位。
    ['KeyW', 26],
    // X 键位。
    ['KeyX', 27],
    // Y 键位。
    ['KeyY', 28],
    // Z 键位。
    ['KeyZ', 29],

    // ---- 数字行：Digit1..Digit0 → SDL 1..0（30..39）----
    // 数字 1（主键盘）。
    ['Digit1', 30],
    // 数字 2。
    ['Digit2', 31],
    // 数字 3。
    ['Digit3', 32],
    // 数字 4。
    ['Digit4', 33],
    // 数字 5。
    ['Digit5', 34],
    // 数字 6。
    ['Digit6', 35],
    // 数字 7。
    ['Digit7', 36],
    // 数字 8。
    ['Digit8', 37],
    // 数字 9。
    ['Digit9', 38],
    // 数字 0。
    ['Digit0', 39],

    // ---- 主键区的控制与标点 ----
    // 主键盘回车（SDL RETURN）。
    ['Enter', 40],
    // 退出键（SDL ESCAPE）。
    ['Escape', 41],
    // 退格。
    ['Backspace', 42],
    // 制表。
    ['Tab', 43],
    // 空格。
    ['Space', 44],
    // 减号（主键盘）。
    ['Minus', 45],
    // 等号（主键盘）。
    ['Equal', 46],
    // 左方括号。
    ['BracketLeft', 47],
    // 右方括号。
    ['BracketRight', 48],
    // 反斜杠。
    ['Backslash', 49],
    // 分号。
    ['Semicolon', 51],
    // 单引号。
    ['Quote', 52],
    // 反引号。
    ['Backquote', 53],
    // 逗号。
    ['Comma', 54],
    // 句点。
    ['Period', 55],
    // 斜杠。
    ['Slash', 56],
    // 大写锁定。
    ['CapsLock', 57],

    // ---- 功能键：F1..F24 → SDL 58..69、104..115 ----
    // 功能键 F1。
    ['F1', 58],
    // F2。
    ['F2', 59],
    // F3。
    ['F3', 60],
    // F4。
    ['F4', 61],
    // F5。
    ['F5', 62],
    // F6。
    ['F6', 63],
    // F7。
    ['F7', 64],
    // F8。
    ['F8', 65],
    // F9。
    ['F9', 66],
    // F10。
    ['F10', 67],
    // F11。
    ['F11', 68],
    // F12。
    ['F12', 69],
    // F13。
    ['F13', 104],
    // F14。
    ['F14', 105],
    // F15。
    ['F15', 106],
    // F16。
    ['F16', 107],
    // F17。
    ['F17', 108],
    // F18。
    ['F18', 109],
    // F19。
    ['F19', 110],
    // F20。
    ['F20', 111],
    // F21。
    ['F21', 112],
    // F22。
    ['F22', 113],
    // F23。
    ['F23', 114],
    // F24。
    ['F24', 115],

    // ---- 编辑与导航区 ----
    // 打印屏幕。
    ['PrintScreen', 70],
    // 滚动锁定。
    ['ScrollLock', 71],
    // 暂停。
    ['Pause', 72],
    // 插入。
    ['Insert', 73],
    // Home。
    ['Home', 74],
    // PageUp。
    ['PageUp', 75],
    // Delete。
    ['Delete', 76],
    // End。
    ['End', 77],
    // PageDown。
    ['PageDown', 78],

    // ---- 方向键：SDL 的 RIGHT=79 / LEFT=80 / DOWN=81 / UP=82 ----
    // 右方向键。
    ['ArrowRight', 79],
    // 左方向键。
    ['ArrowLeft', 80],
    // 下方向键。
    ['ArrowDown', 81],
    // 上方向键。
    ['ArrowUp', 82],

    // ---- 小键盘 ----
    // 数字锁定。
    ['NumLock', 83],
    // 小键盘除号。
    ['NumpadDivide', 84],
    // 小键盘乘号。
    ['NumpadMultiply', 85],
    // 小键盘减号。
    ['NumpadSubtract', 86],
    // 小键盘加号。
    ['NumpadAdd', 87],
    // 小键盘回车。
    ['NumpadEnter', 88],
    // 小键盘 1。
    ['Numpad1', 89],
    // 小键盘 2。
    ['Numpad2', 90],
    // 小键盘 3。
    ['Numpad3', 91],
    // 小键盘 4。
    ['Numpad4', 92],
    // 小键盘 5。
    ['Numpad5', 93],
    // 小键盘 6。
    ['Numpad6', 94],
    // 小键盘 7。
    ['Numpad7', 95],
    // 小键盘 8。
    ['Numpad8', 96],
    // 小键盘 9。
    ['Numpad9', 97],
    // 小键盘 0。
    ['Numpad0', 98],
    // 小键盘小数点。
    ['NumpadDecimal', 99],
    // 小键盘等号。
    ['NumpadEqual', 103],
    // 小键盘逗号。
    ['NumpadComma', 133],

    // ---- 修饰键：SDL 的左/右各有独立编号 ----
    // 左 Ctrl。
    ['ControlLeft', 224],
    // 左 Shift。
    ['ShiftLeft', 225],
    // 左 Alt。
    ['AltLeft', 226],
    // 左 Meta（Windows 键 / Command）。
    ['MetaLeft', 227],
    // 右 Ctrl。
    ['ControlRight', 228],
    // 右 Shift。
    ['ShiftRight', 229],
    // 右 Alt。
    ['AltRight', 230],
    // 右 Meta。
    ['MetaRight', 231],

    // ---- 上下文菜单键 ----
    // 菜单键（SDL APPLICATION）。
    ['ContextMenu', 101],

    // ---- 浏览器/系统媒体键（存在但平台不一定支持）----
    // 浏览器后退。
    ['BrowserBack', 274],
    // 浏览器前进。
    ['BrowserForward', 275],
    // 浏览器刷新。
    ['BrowserRefresh', 285],
    // 浏览器停止。
    ['BrowserStop', 284],
    // 浏览器搜索。
    ['BrowserSearch', 280],
    // 浏览器收藏夹。
    ['BrowserFavorites', 286],
    // 浏览器主页。
    ['BrowserHome', 281],
    // 媒体播放/暂停。
    ['MediaPlayPause', 271],
    // 媒体停止。
    ['MediaStop', 269],
    // 下一曲。
    ['MediaTrackNext', 267],
    // 上一曲。
    ['MediaTrackPrevious', 268],
    // 静音。
    ['AudioVolumeMute', 127],
    // 音量减。
    ['AudioVolumeDown', 129],
    // 音量加。
    ['AudioVolumeUp', 128],
    // 睡眠。
    ['Sleep', 258],
    // 唤醒。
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
