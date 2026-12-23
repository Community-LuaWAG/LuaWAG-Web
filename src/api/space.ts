// =============================================================================
//  src/api/space.ts
//
//  wag.space 绑定：视口、窗口/渲染/输出尺寸、呈现、全屏。
//
//  【形状（D8 / D10）】
//    · set_* 是命令（无返回值）；
//    · get_* 是查询，一律返回**记录表**，字段按语义命名；
//    · 数组（如显示器的 bounds）放在语义字段里，1 基不适用这里（它们是字段表）。
//
//  【与原生版的差异】
//    · 原生 get_* 多返回多个值；这里按 D8 收成一张表。
//    · get_viewport 的 render 是嵌套表 { l, b, w, h }。
// =============================================================================

import type { ApiContext } from './context';
import {
    installFunctions,
    argNumber,
    argString,
    argIsNone,
    luaFail,
    typeName,
    pushTable,
} from '../lua/bind';
import { parseStrategy } from '../space/rect';

/// 校验参数是非负正数，否则抛 L3。
function requirePositive(ctx: ApiContext, idx: number, where: string): number {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 读数字。
    const n = argNumber(lc, idx);
    // 缺失或不是数字：抛错。
    if (n === undefined) {
        luaFail(lc, `[L3] ${where}: 需要数字，got ${typeName(lc, idx)}`);
    }
    // 必须 > 0（NaN 也不通过）。
    if (!(n! > 0)) {
        luaFail(lc, `[L3] ${where}: 需要 > 0`);
    }
    // 返回。
    return n!;
}

/// 读表字段的数字（缺省时返回 undefined）。
function fieldNumber(ctx: ApiContext, tableIdx: number, field: string): number | undefined {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 取字段。
    lc.api.lua_getfield(lc.L, tableIdx, field);
    // 只有数字才读。
    const v = lc.api.lua_type(lc.L, -1) === 3 ? lc.api.lua_tonumber(lc.L, -1) : undefined;
    // 弹掉字段。
    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
    // 返回。
    return v;
}

/// 注册 wag.space。
export function installSpaceApi(ctx: ApiContext): void {
    // 取 Lua 上下文与引擎。
    const lc = ctx.luaCtx;
    const eng = ctx.engine;
    // 新建 space 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册函数。
    installFunctions(lc, {
        // set_viewport{ render = {...}, strategy = "..." }
        set_viewport: () => {
            // 第一个参数必须是表。
            if (lc.api.lua_type(lc.L, 1) !== 5) {
                return luaFail(lc, `[L3] set_viewport: 需要表，got ${typeName(lc, 1)}`);
            }
            // 取 strategy 字段。
            lc.api.lua_getfield(lc.L, 1, 'strategy');
            // 必须是字符串。
            if (lc.api.lua_type(lc.L, -1) !== 4) {
                // 弹掉字段再报错。
                lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                return luaFail(lc, '[L3] set_viewport 的 strategy: 需要 "letterbox" 或 "stretch"');
            }
            // 取字符串值。
            const stratText = lc.api.lua_tostring(lc.L, -1);
            // 弹掉字段。
            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
            // 解析策略。
            const strat = parseStrategy(stratText);
            // 未知策略：报错（不回落）。
            if (strat === null) {
                return luaFail(lc, `[L3] set_viewport 的 strategy: 未知取值 ${stratText}`);
            }
            // 读 render 字段（可选）。
            lc.api.lua_getfield(lc.L, 1, 'render');
            // 给了就必须是表。
            if (lc.api.lua_type(lc.L, -1) !== 0 && lc.api.lua_type(lc.L, -1) !== -1) {
                // 不是 nil 也不是缺失。
                if (lc.api.lua_type(lc.L, -1) !== 5) {
                    // 弹掉后报错。
                    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                    return luaFail(lc, '[L3] set_viewport 的 render: 需要表');
                }
                // 读四个字段（都必须是数字）。
                const l = fieldNumber(ctx, -1, 'l');
                const b = fieldNumber(ctx, -1, 'b');
                const w = fieldNumber(ctx, -1, 'w');
                const h = fieldNumber(ctx, -1, 'h');
                // 缺字段或非数字：报错。
                if (l === undefined || b === undefined || w === undefined || h === undefined) {
                    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                    return luaFail(lc, '[L3] set_viewport 的 render: l/b/w/h 必须是数字');
                }
                // 宽高必须 > 0。
                if (!(w > 0) || !(h > 0)) {
                    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                    return luaFail(lc, '[L3] set_viewport 的 render 宽高: 需要 > 0');
                }
                // 设置 render。
                eng.viewport.setRender({ l, b, w, h });
            }
            // 弹掉 render 字段。
            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
            // 设置策略。
            eng.viewport.setStrategy(strat);
            // 命令：无返回值。
            return 0;
        },
        // get_viewport() -> { render = {l,b,w,h}, strategy = "..." }
        get_viewport: () => {
            // 读 render 与策略。
            const r = eng.viewport.getRender();
            // 返回记录表。
            pushTable(lc, {
                render: { l: r.l, b: r.b, w: r.w, h: r.h },
                strategy: eng.viewport.getStrategy(),
            });
            // 返回一个值。
            return 1;
        },
        // set_window_size(w, h)：请求改窗口（CSS）尺寸。
        set_window_size: () => {
            // 两个正数参数。
            const w = requirePositive(ctx, 1, 'set_window_size 的宽');
            const h = requirePositive(ctx, 2, 'set_window_size 的高');
            // 只置请求；帧末应用。
            eng.requestWindowSize(w, h);
            // 命令。
            return 0;
        },
        // get_window_size() -> { w = , h = }；从未请求过时两字段为 nil。
        get_window_size: () => {
            // 取最后一次请求。
            const req = eng.requestedWindowSize();
            // 按 D8 返回同形表：字段固定，缺失时为 nil。
            pushTable(lc, { w: req?.w, h: req?.h });
            // 返回一个值。
            return 1;
        },
        // get_frame_size() -> { w = , h = }（内部渲染目标像素）。
        get_frame_size: () => {
            // 取内部目标尺寸。
            const s = eng.renderSize();
            // 返回记录表。
            pushTable(lc, { w: s.w, h: s.h });
            // 返回一个值。
            return 1;
        },
        // get_output_size() -> { w = , h = }（canvas backing 像素）。
        get_output_size: () => {
            // 取输出尺寸。
            const s = eng.outputSize();
            // 返回记录表。
            pushTable(lc, { w: s.w, h: s.h });
            // 返回一个值。
            return 1;
        },
        // set_render_size(w, h)：请求改内部渲染目标尺寸。
        set_render_size: () => {
            // 两个正数参数。
            const w = requirePositive(ctx, 1, 'set_render_size 的宽');
            const h = requirePositive(ctx, 2, 'set_render_size 的高');
            // 上限 16384（与原生一致）。
            if (w > 16384 || h > 16384) {
                return luaFail(lc, '[L3] set_render_size 的宽高: 需要 <= 16384');
            }
            // 只置请求；帧末应用。
            eng.requestRenderSize(Math.trunc(w + 0.5), Math.trunc(h + 0.5));
            // 命令。
            return 0;
        },
        // get_render_size() -> { w = , h = }（已应用的内部尺寸）。
        get_render_size: () => {
            // 取内部尺寸。
            const s = eng.renderSize();
            // 返回记录表。
            pushTable(lc, { w: s.w, h: s.h });
            // 返回一个值。
            return 1;
        },
        // set_present_mode("letterbox" | "stretch")
        set_present_mode: () => {
            // 取字符串参数。
            const s = argString(lc, 1);
            // 只认两个值。
            if (s !== 'letterbox' && s !== 'stretch') {
                return luaFail(lc, '[L3] set_present_mode 的参数: 需要 "letterbox" 或 "stretch"');
            }
            // 只置请求。
            eng.requestPresentMode(s);
            // 命令。
            return 0;
        },
        // get_present_mode() -> { mode = "letterbox"|"stretch" }
        get_present_mode: () => {
            // 按 D8 返回记录表（字段名用 mode）。
            pushTable(lc, { mode: eng.currentPresentMode() });
            // 返回一个值。
            return 1;
        },
        // set_present_filter("nearest" | "linear")
        set_present_filter: () => {
            // 取字符串参数。
            const s = argString(lc, 1);
            // 只认两个值。
            if (s !== 'nearest' && s !== 'linear') {
                return luaFail(lc, '[L3] set_present_filter 的参数: 需要 "nearest" 或 "linear"');
            }
            // 只置请求。
            eng.requestPresentFilter(s);
            // 命令。
            return 0;
        },
        // get_present_filter() -> { filter = "nearest"|"linear" }
        get_present_filter: () => {
            // 按 D8 返回记录表。
            pushTable(lc, { filter: eng.currentPresentFilter() });
            // 返回一个值。
            return 1;
        },
        // set_fullscreen("none" | "borderless" | "exclusive")
        set_fullscreen: () => {
            // 取字符串参数。
            const s = argString(lc, 1);
            // 只认三个值。
            if (s !== 'none' && s !== 'borderless' && s !== 'exclusive') {
                return luaFail(lc, '[L3] set_fullscreen 的参数: 需要 "none" / "borderless" / "exclusive"');
            }
            // 只置请求。
            eng.requestFullscreen(s);
            // 命令。
            return 0;
        },
        // get_fullscreen() -> { mode = ... }
        get_fullscreen: () => {
            // 按 D8 返回记录表。
            pushTable(lc, { mode: eng.currentFullscreen() });
            // 返回一个值。
            return 1;
        },
        // get_display_bounds() -> { x, y, w, h }
        get_display_bounds: () => {
            // 浏览器里按 screen 近似（D48）；由平台层注入，这里给占位。
            const b = ctx.displayBounds();
            // 返回记录表。
            pushTable(lc, { x: b.x, y: b.y, w: b.w, h: b.h });
            // 返回一个值。
            return 1;
        },
        // get_display_work_area() -> { x, y, w, h }
        get_display_work_area: () => {
            // 工作区近似值。
            const b = ctx.displayWorkArea();
            // 返回记录表。
            pushTable(lc, { x: b.x, y: b.y, w: b.w, h: b.h });
            // 返回一个值。
            return 1;
        },
    });
    // 把 space 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'space');
    // 说明：argIsNone 预留。
    void argIsNone;
}
