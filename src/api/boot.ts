// =============================================================================
//  src/api/boot.ts
//
//  wag.boot 绑定：run。
//
//  【语义（与原生一致）】run() 只置一个标志，不驱动循环；
//    循环仍归主循环（main.ts）。脚本侧用这个入口表达“装载完成、可以开始跑”。
//
//  【为什么放在 wag.boot 而不是 wag.engine】
//    原生注释：wag.engine 的四个成员管“引擎是否在运行”，而“开始运行”是
//    启动流程的一部分；加进去会破坏那四个成员的完整性。
// =============================================================================

import type { ApiContext } from './context';
import { installFunctions } from '../lua/bind';

/// 注册 wag.boot。
export function installBootApi(ctx: ApiContext): void {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 新建 boot 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册 run。
    installFunctions(lc, {
        // 请求进入帧循环。
        run: () => {
            // 只置标志；主循环会检查它。
            ctx.engine.state.requestFrameLoop();
            // 命令：无返回值。
            return 0;
        },
    });
    // 把 boot 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'boot');
}
