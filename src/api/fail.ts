// =============================================================================
//  src/api/fail.ts
//
//  wag.fail 绑定：{ level?, where?, want?, got?, sentence? }。
//
//  【级别语义（与原生一致）】
//    · 省略 level ⇒ L2（warn）：记一条日志，正常返回；
//    · L1 ⇒ 记一条日志，正常返回；
//    · L3 ⇒ 抛 Lua error（pcall 可接住）；
//    · L4 ⇒ 请求引擎终止（Web 端：停止帧循环并显示错误界面）。
//
//  【形状】命令（D10）：无返回值；失败走抛出，不走返回值。
//  【文本】沿用 `subjectOf / detailOf` 的拼法，与 error 模块同源。
// =============================================================================

import type { ApiContext } from './context';
import { installFunctions, argNumber, argString, luaFail } from '../lua/bind';
import { Severity, formatError } from '../error/error';

/// 读表字段的字符串（缺失返回空串）。
function fieldText(ctx: ApiContext, idx: number, field: string): string {
    // 取字段。
    ctx.luaCtx.api.lua_getfield(ctx.luaCtx.L, idx, field);
    // 非字符串按空串处理。
    const v = ctx.luaCtx.api.lua_type(ctx.luaCtx.L, -1) === 4 ? ctx.luaCtx.api.lua_tostring(ctx.luaCtx.L, -1) : '';
    // 弹掉字段。
    ctx.luaCtx.api.lua_settop(ctx.luaCtx.L, ctx.luaCtx.api.lua_gettop(ctx.luaCtx.L) - 1);
    // 返回。
    return v;
}

/// 注册 wag.fail。
export function installFailApi(ctx: ApiContext): void {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 注册 fail 函数（直接挂到 wag 下）。
    installFunctions(lc, {
        // wag.fail{ ... }
        fail: () => {
            // 第一个参数必须是表。
            if (lc.api.lua_type(lc.L, 1) !== 5) {
                // 兼容字符串形式：当成 L2 记一条（Lumi/object.lua 里有这种写法）。
                if (lc.api.lua_type(lc.L, 1) === 4) {
                    // 读文本。
                    const text = lc.api.lua_tostring(lc.L, 1);
                    // 记 L2。
                    ctx.engine.log.warn('script', text, ctx.now());
                    // 正常返回。
                    return 0;
                }
                // 其余类型：抛 L3。
                return luaFail(lc, '[L3] wag.fail: 需要表');
            }
            // 读 level（省略默认 L2）。
            let level = Severity.Warn;
            // 取 level 字段。
            lc.api.lua_getfield(lc.L, 1, 'level');
            // 是数字就采用。
            if (lc.api.lua_type(lc.L, -1) === 3) {
                level = lc.api.lua_tonumber(lc.L, -1) as Severity;
            }
            // 弹掉 level 字段。
            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
            // 读其余字段。
            const where = fieldText(ctx, 1, 'where');
            const got = fieldText(ctx, 1, 'got');
            const want = fieldText(ctx, 1, 'want');
            const sentence = fieldText(ctx, 1, 'sentence');
            // 组装错误文本（与 error 模块同源）。
            const text = formatError({ where, got, want, sentence, level });
            // 按级别分派。
            if (level === Severity.Raise) {
                // L3：抛 Lua error（pcall 可接住）。
                return luaFail(lc, text);
            }
            if (level === Severity.Terminate) {
                // L4：请求引擎致命终止（D106：停帧循环 + 错误页；不再复用优雅退出的 requestExit）。
                ctx.engine.state.requestFatal(text);
                // 记 L4 日志。
                ctx.engine.log.terminate('script', text, ctx.now());
                // 诊断导出：写一行 errors.jsonl 的 terminate（D100）。
                ctx.engine.diagnostics.writeError(
                    {
                        level: 'terminate',
                        cls: 'script_error',
                        where,
                        got,
                        want,
                        sentence,
                        file: null,
                        line: null,
                    },
                    Date.now(),
                );
                // 抛出（让脚本侧看到；主循环负责停）。
                return luaFail(lc, text);
            }
            // L1 / L2：只记日志，正常返回。
            ctx.engine.log.write(level, 'script', text, ctx.now());
            // 命令：无返回值。
            return 0;
        },
    });
    // 说明：argNumber/argString 预留。
    void argNumber;
    void argString;
}
