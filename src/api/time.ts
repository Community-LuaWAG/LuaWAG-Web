// =============================================================================
//  src/api/time.ts
//
//  wag.time 绑定：set_target_fps / get / set。
//
//  【形状】
//    · set_target_fps(n) 与 set(n) 是命令（D10）；
//    · get() 是查询：按 D8 返回 `{ frame = n }`。
//
//  【get 返回什么】原生 `l_time_get` 返回的是**渲染器的逻辑时间帧**
//    （由 `set_logic_frame` 每帧写入），不是循环帧号。两者在正常帧里同步
//    推进；暂停帧里逻辑时间不推进、循环帧号也不推进。这里沿用“逻辑时间帧”。
// =============================================================================

import type { ApiContext } from './context';
import { installFunctions, argIsNone, argNumber, luaFail, typeName, pushTable } from '../lua/bind';

/// 逻辑时间帧（由渲染器每帧写入；没有渲染器时用帧管线计数）。
let logicFrame = 0;

/// 设置逻辑时间帧（帧管线调用）。
export function setLogicFrame(frame: number): void {
    // 直接写入。
    logicFrame = frame;
}

/// 读逻辑时间帧。
export function getLogicFrame(): number {
    // 返回当前值。
    return logicFrame;
}

/// 注册 wag.time。
export function installTimeApi(ctx: ApiContext): void {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 新建 time 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册函数。
    installFunctions(lc, {
        // 请求目标帧率（帧末生效）。
        set_target_fps: () => {
            // 读参数（必须是数字）。
            const n = argNumber(lc, 1);
            // 缺失或不是数字：抛 L3。
            if (n === undefined) {
                return luaFail(lc, `[L3] wag.time.set_target_fps 的参数: 需要数字，got ${typeName(lc, 1)}`);
            }
            // 必须是正数（NaN 也不通过）。
            if (!(n > 0)) {
                return luaFail(lc, '[L3] wag.time.set_target_fps 的参数: 需要 > 0');
            }
            // 只置请求；帧末应用。
            ctx.engine.state.requestTargetFps(n);
            // 命令：无返回值。
            return 0;
        },
        // 查询当前逻辑时间帧（返回记录表）。
        get: () => {
            // 按 D8 返回 `{ frame = n }`。
            pushTable(lc, { frame: logicFrame });
            // 返回一个值（表）。
            return 1;
        },
        // 设置逻辑时间帧（脚本侧一般不用；保留原语）。
        set: () => {
            // 读参数（必须是数字）。
            const n = argNumber(lc, 1);
            // 缺失或不是数字：抛 L3。
            if (n === undefined) {
                return luaFail(lc, `[L3] wag.time.set 的参数: 需要数字，got ${typeName(lc, 1)}`);
            }
            // 取整后写入。
            logicFrame = Math.trunc(n);
            // 命令：无返回值。
            return 0;
        },
    });
    // 把 time 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'time');
    // 说明：argIsNone 目前未用；保留导入以便后续扩展可选参数。
    void argIsNone;
}
