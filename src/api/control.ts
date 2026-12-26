// =============================================================================
//  src/api/control.ts
//
//  wag.control 绑定：控制通道（D118 / D119）。
//
//  【形状（D3 / D8 / D11）】
//    · `take()` 返回记录表 `{ verb = string | nil, arg = string }`；
//      原生直接返回两个值（verb, arg）或 nil；这里按 D3 收成表，字段集合固定。
//    · `publish(key, value)` 是命令（D10）：无返回值。
//
//  【引擎不认识什么】动词、参数、键名都是原样字符串；引擎只按第一个空格切动词。
//  【通道关闭时】`take()` 恒 `{ verb = nil }`；`publish` 静默无操作（不碰磁盘）。
// =============================================================================

import type { ApiContext } from './context';
import { installFunctions, luaFail, typeName } from '../lua/bind';

/// 注册 wag.control。
export function installControlApi(ctx: ApiContext): void {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 新建 control 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册函数。
    installFunctions(lc, {
        // take() -> { verb = string | nil, arg = string | nil }
        take: () => {
            // 取一条命令（通道关闭 / 队列空 / 本帧额度用完 ⇒ null）。
            const c = ctx.engine.control?.take() ?? null;
            // 新建表（字段集合固定：verb、arg 两个字段；没有命令时都为 nil）。
            lc.api.lua_createtable(lc.L, 0, 2);
            // 有命令才写字段（nil 字段等价于不写，表形状仍固定）。
            if (c !== null) {
                // 动词。
                lc.api.lua_pushstring(lc.L, c.verb);
                lc.api.lua_setfield(lc.L, -2, 'verb');
                // 参数。
                lc.api.lua_pushstring(lc.L, c.arg);
                lc.api.lua_setfield(lc.L, -2, 'arg');
            }
            // 返回一个值（表）。
            return 1;
        },
        // publish(key, value) —— 命令
        publish: () => {
            // 取第一个参数的类型：只接受字符串或数字（与原生一致）。
            const t1 = lc.api.lua_type(lc.L, 1);
            if (t1 !== 4 && t1 !== 3) {
                return luaFail(lc, `[L3] publish 的 key 必须是字符串，got ${typeName(lc, 1)}`);
            }
            // value 为 nil：这次不发布（不报错）。
            const t2 = lc.api.lua_type(lc.L, 2);
            if (t2 === 0 || t2 === -1) {
                return 0;
            }
            // 取 key 与 value 的字符串形态（lua_tostring 对数字会就地转换，与原生 lua_tolstring 一致）。
            const key = lc.api.lua_tostring(lc.L, 1);
            const value = lc.api.lua_tostring(lc.L, 2);
            // 交给通道（关闭时静默无操作）。
            ctx.engine.control?.publish(key, value);
            // 命令：无返回值。
            return 0;
        },
    });
    // 把 control 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'control');
}
