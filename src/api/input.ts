// =============================================================================
//  src/api/input.ts
//
//  wag.input 绑定：键盘/鼠标/手柄查询 + set_mouse_relative。
//
//  【形状（D8 / D9）】
//    · 谓词（down/press/release 等）返回 `{ value = true|false }`；
//    · 坐标（mouse_pos）返回 `{ x = , y = }`；
//    · 滚轮（wheel）返回 `{ dx = , dy = }`；
//    · 手柄列表（gamepad_devices）返回 `{ devices = { ... } }`；
//    · gamepad_axis 返回 `{ value = }`；
//    · set_mouse_relative 是命令（无返回值）。
//
//  【与原生版的差异】原生直接返回多个值或布尔；这里统一成记录表（D8）。
//    content 里 WagLib/input.lua 的调用点已按此调整（见《开发记录》§8）。
// =============================================================================

import type { ApiContext } from './context';
import {
    installFunctions,
    argNumber,
    argBoolean,
    luaFail,
    typeName,
    pushTable,
} from '../lua/bind';
import type { DomInput } from '../platform/dom-input';

/// 相对鼠标的控制回调（浏览器里由平台层注入；Node 测试为 null）。
let mouseRelativeHandler: ((on: boolean) => void) | null = null;

/// 注入相对鼠标控制回调。
export function setMouseRelativeHandler(fn: ((on: boolean) => void) | null): void {
    // 保存回调。
    mouseRelativeHandler = fn;
}

/// 读一个整数参数并校验范围。
function requireIndex(ctx: ApiContext, idx: number, lo: number, hi: number, where: string): number {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 读数字。
    const n = argNumber(lc, idx);
    // 缺失或不是数字：报错。
    if (n === undefined) {
        luaFail(lc, `[L3] ${where}: 需要数字，got ${typeName(lc, idx)}`);
    }
    // 必须是整数且在范围内。
    if (!Number.isInteger(n!) || n! < lo || n! > hi) {
        luaFail(lc, `[L3] ${where}: 需要 ${lo}..${hi} 的整数`);
    }
    // 返回。
    return n!;
}

/// 注册 wag.input。
export function installInputApi(ctx: ApiContext): void {
    // 取 Lua 上下文与输入状态机。
    const lc = ctx.luaCtx;
    const input = ctx.engine.input;
    // 新建 input 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册函数。
    installFunctions(lc, {
        // down(scancode) -> { value = bool }
        down: () => {
            // scancode 范围 0..511。
            const sc = requireIndex(ctx, 1, 0, 511, 'wag.input.down 的 scancode');
            // 按 D8 返回记录表。
            pushTable(lc, { value: input.down(sc) });
            // 返回一个值。
            return 1;
        },
        // press(scancode) -> { value = bool }
        press: () => {
            // scancode 范围 0..511。
            const sc = requireIndex(ctx, 1, 0, 511, 'wag.input.press 的 scancode');
            // 返回记录表。
            pushTable(lc, { value: input.press(sc) });
            // 返回一个值。
            return 1;
        },
        // release(scancode) -> { value = bool }
        release: () => {
            // scancode 范围 0..511。
            const sc = requireIndex(ctx, 1, 0, 511, 'wag.input.release 的 scancode');
            // 返回记录表。
            pushTable(lc, { value: input.release(sc) });
            // 返回一个值。
            return 1;
        },
        // mouse_down(button) -> { value = bool }
        mouse_down: () => {
            // 按钮 1..5。
            const b = requireIndex(ctx, 1, 1, 5, 'wag.input.mouse_down 的 button');
            // 返回记录表。
            pushTable(lc, { value: input.mouseDown(b) });
            // 返回一个值。
            return 1;
        },
        // mouse_press(button) -> { value = bool }
        mouse_press: () => {
            // 按钮 1..5。
            const b = requireIndex(ctx, 1, 1, 5, 'wag.input.mouse_press 的 button');
            // 返回记录表。
            pushTable(lc, { value: input.mousePress(b) });
            // 返回一个值。
            return 1;
        },
        // mouse_release(button) -> { value = bool }
        mouse_release: () => {
            // 按钮 1..5。
            const b = requireIndex(ctx, 1, 1, 5, 'wag.input.mouse_release 的 button');
            // 返回记录表。
            pushTable(lc, { value: input.mouseRelease(b) });
            // 返回一个值。
            return 1;
        },
        // mouse_pos() -> { x = , y = }（逻辑坐标）
        mouse_pos: () => {
            // 返回记录表。
            pushTable(lc, { x: input.mouseX(), y: input.mouseY() });
            // 返回一个值。
            return 1;
        },
        // wheel() -> { dx = , dy = }（本帧增量，+x 右 / +y 上）
        wheel: () => {
            // 返回记录表。
            pushTable(lc, { dx: input.wheelX(), dy: input.wheelY() });
            // 返回一个值。
            return 1;
        },
        // gamepad_devices() -> { devices = { 0, 1, ... } }
        gamepad_devices: () => {
            // 返回记录表（数组在语义字段里，D9）。
            pushTable(lc, { devices: input.gamepadDevices() });
            // 返回一个值。
            return 1;
        },
        // gamepad_connected(device) -> { value = bool }
        gamepad_connected: () => {
            // 设备槽 0..7。
            const d = requireIndex(ctx, 1, 0, 7, 'wag.input.gamepad_connected 的 device');
            // 返回记录表。
            pushTable(lc, { value: input.gamepadConnected(d) });
            // 返回一个值。
            return 1;
        },
        // gamepad_down(device, button) -> { value = bool }
        gamepad_down: () => {
            // 设备 0..7、按钮 0..25。
            const d = requireIndex(ctx, 1, 0, 7, 'wag.input.gamepad_down 的 device');
            const b = requireIndex(ctx, 2, 0, 25, 'wag.input.gamepad_down 的 button');
            // 返回记录表。
            pushTable(lc, { value: input.gamepadDown(d, b) });
            // 返回一个值。
            return 1;
        },
        // gamepad_press(device, button) -> { value = bool }
        gamepad_press: () => {
            // 设备 0..7、按钮 0..25。
            const d = requireIndex(ctx, 1, 0, 7, 'wag.input.gamepad_press 的 device');
            const b = requireIndex(ctx, 2, 0, 25, 'wag.input.gamepad_press 的 button');
            // 返回记录表。
            pushTable(lc, { value: input.gamepadPress(d, b) });
            // 返回一个值。
            return 1;
        },
        // gamepad_release(device, button) -> { value = bool }
        gamepad_release: () => {
            // 设备 0..7、按钮 0..25。
            const d = requireIndex(ctx, 1, 0, 7, 'wag.input.gamepad_release 的 device');
            const b = requireIndex(ctx, 2, 0, 25, 'wag.input.gamepad_release 的 button');
            // 返回记录表。
            pushTable(lc, { value: input.gamepadRelease(d, b) });
            // 返回一个值。
            return 1;
        },
        // gamepad_axis(device, axis) -> { value = number }
        gamepad_axis: () => {
            // 设备 0..7、轴 0..5。
            const d = requireIndex(ctx, 1, 0, 7, 'wag.input.gamepad_axis 的 device');
            const a = requireIndex(ctx, 2, 0, 5, 'wag.input.gamepad_axis 的 axis');
            // 返回记录表。
            pushTable(lc, { value: input.gamepadAxis(d, a) });
            // 返回一个值。
            return 1;
        },
        // set_mouse_relative(bool) —— Web 扩展（D58）。
        set_mouse_relative: () => {
            // 读布尔参数。
            const on = argBoolean(lc, 1);
            // 缺失或不是布尔：报错。
            if (on === undefined) {
                return luaFail(lc, `[L3] wag.input.set_mouse_relative: 需要布尔，got ${typeName(lc, 1)}`);
            }
            // 有平台回调就调它。
            mouseRelativeHandler?.(on);
            // 命令：无返回值。
            return 0;
        },
    });
    // 把 input 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'input');
    // 说明：DomInput 类型仅用于回调签名，避免未使用告警。
    void (null as unknown as DomInput);
}
