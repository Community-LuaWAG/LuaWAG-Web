// =============================================================================
//  src/api/engine.ts
//
//  wag.engine 绑定：pause / resume / get_state / exit。
//
//  【形状】
//    · pause / resume / exit 是命令（D10）：无返回值；
//    · get_state 是查询：按 D8 返回**记录表** `{ state = "normal"|"paused" }`。
//      ⚠️ 这与原生版“直接返回字符串”不同 —— 原生 WagLib/Lumi 里有
//      `wag.engine.get_state() == "paused"` 的写法，接入 content 时要在脚本侧
//      改成 `.state`（D7 允许轻量移植；见《开发记录》§8）。
//
//  【帧末生效】三个命令都只置请求；本帧读到的 get_state 仍是已生效的状态。
// =============================================================================

import type { ApiContext } from './context';
import { installFunctions } from '../lua/bind';
import { pushTable } from '../lua/bind';

/// 注册 wag.engine。
export function installEngineApi(ctx: ApiContext): void {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 新建 engine 子表（wag 表在栈顶）。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册四个函数。
    installFunctions(lc, {
        // 请求暂停（按住 user 源）。
        pause: () => {
            // 只置请求；帧末生效。
            ctx.engine.state.requestPause();
            // 命令：无返回值。
            return 0;
        },
        // 请求恢复（只松开 user 源）。
        resume: () => {
            // 只松开 user 位；若仍被别的源按住，状态不变。
            ctx.engine.state.requestResume();
            // 命令：无返回值。
            return 0;
        },
        // 查询当前已生效状态（返回记录表）。
        get_state: () => {
            // 按 D8 返回 `{ state = ... }`。
            pushTable(lc, { state: ctx.engine.state.stateName() });
            // 返回一个值（表）。
            return 1;
        },
        // 请求退出（帧末生效）。
        exit: () => {
            // 只置请求；帧末由主循环处理。
            ctx.engine.state.requestExit();
            // 命令：无返回值。
            return 0;
        },
    });
    // 把 engine 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'engine');
}
