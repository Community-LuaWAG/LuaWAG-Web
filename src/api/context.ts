// =============================================================================
//  src/api/context.ts
//
//  API 绑定层的共享上下文：底层 Lua 上下文 + 引擎门面 + 时钟。
//
//  【为什么单列一个文件】
//    每个 API 分组（engine/space/time/log/...）都需要同样三样东西。
//    把它们收进一个结构，避免每个文件重复定义参数类型。
//
//  【它不持有任何状态】
//    只是引用集合；状态归 LuaState 与 Engine。
// =============================================================================

import type { LuaState } from '../lua/state';
import type { Engine } from '../engine/engine';
import type { LuaCtx } from '../lua/bind';
import type { DisplayProvider } from '../platform/display';

/// 绑定层的共享上下文。
export interface ApiContext {
    /// Lua 状态封装（装表、取 API）。
    lua: LuaState;
    /// 引擎门面（状态机、视口、输入、容器……）。
    engine: Engine;
    /// 底层 Lua 上下文（api + 主状态地址）。
    luaCtx: LuaCtx;
    /// 当前时间（毫秒）。
    now(): number;
    /// 显示器边界（输出像素，近似值，D48）。
    displayBounds(): { x: number; y: number; w: number; h: number };
    /// 显示器工作区（输出像素，近似值，D48）。
    displayWorkArea(): { x: number; y: number; w: number; h: number };
}

/// 取当前时间（毫秒）。
///
/// 【为什么不用 Date.now】performance.now 是单调时钟，不受系统时间调整影响；
///   浏览器与 Node 都有。
export function monotonicNow(): number {
    // 有 performance 就用它。
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
        return performance.now();
    }
    // 退回 Date.now（不单调，但总比没有好）。
    return Date.now();
}

/// 构造绑定上下文。
///
/// 【显示器信息（D115）】浏览器入口通过 `display` 注入近似值；
///   Node 测试不传 ⇒ 给 0（与之前的默认一致）。
export function makeApiContext(lua: LuaState, engine: Engine, display?: DisplayProvider): ApiContext {
    // 组装引用；显示器提供者缺省为 0。
    return {
        lua,
        engine,
        luaCtx: { api: lua.api, L: lua.L },
        now: monotonicNow,
        // 显示器信息：没有注入时给 0（D48 的近似值由平台层注入）。
        displayBounds: () => (display ? display.bounds() : { x: 0, y: 0, w: 0, h: 0 }),
        displayWorkArea: () => (display ? display.workArea() : { x: 0, y: 0, w: 0, h: 0 }),
    };
}
