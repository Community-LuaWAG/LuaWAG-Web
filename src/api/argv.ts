// =============================================================================
//  src/api/argv.ts
//
//  wag.argv 绑定：启动参数（D117）。
//
//  【形状（D8）】`start_node()` 返回记录表 `{ value = string | nil }`；
//    原生直接返回字符串 / nil，这里按 D3/D8 收成表（未给 ⇒ 字段为 nil）。
//
//  【值从哪来】启动参数 `--start-node=<id>` 的原样字符串；引擎不解释它。
//    浏览器里由 `?start_node=` 或 `?start-node=` 传入（main.ts 负责读 URL）。
// =============================================================================

import type { ApiContext } from './context';
import { installFunctions, pushTable } from '../lua/bind';

/// 注册 wag.argv。
export function installArgvApi(ctx: ApiContext): void {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 新建 argv 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册函数。
    installFunctions(lc, {
        // start_node() -> { value = string | nil }
        start_node: () => {
            // 取原样值（没给 / 通道未建 ⇒ 空串）。
            const v = ctx.engine.control?.startNodeValue() ?? '';
            // 空串按“没给”处理（D11：同形表 + 字段 nil）。
            pushTable(lc, { value: v === '' ? undefined : v });
            // 返回一个值。
            return 1;
        },
    });
    // 把 argv 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'argv');
}
