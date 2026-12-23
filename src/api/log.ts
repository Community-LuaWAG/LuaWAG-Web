// =============================================================================
//  src/api/log.ts
//
//  wag.log 绑定：emit / info / warn / level。
//
//  【形状】
//    · info(text, where?) 与 warn(text, where?) 是**命令**，无返回值（D10）；
//    · emit(level, text, where?) 是**命令**；
//    · level 是一张**常量表**（record=1..terminate=4），不是查询，不走 D8。
//
//  【与原生版一致的文本形态】
//    where 存在时拼成 `text（where）`（全角括号），与 log::format 一致。
// =============================================================================

import { Severity } from '../error/error';
import type { ApiContext } from './context';
import { installFunctions, argIsNone, argNumber, requireString, luaFail, typeName } from '../lua/bind';

/// 把一条日志写成 `text（where）`。
function formatLog(text: string, where: string | undefined): string {
    // 没有 where 时只返回正文。
    if (where === undefined) {
        return text;
    }
    // 有 where 时用全角括号拼接。
    return `${text}（${where}）`;
}

/// 记一条日志（共享实现）。
function logOne(ctx: ApiContext, level: Severity, textIdx: number, whereIdx: number): number {
    // 读正文（必填字符串）。
    const text = requireString(ctx.luaCtx, textIdx, 'wag.log 的 text');
    // 读 where（可选；缺失或 nil 视为没有）。
    let where: string | undefined;
    if (!argIsNone(ctx.luaCtx, whereIdx)) {
        // 给了就必须是字符串。
        where = requireString(ctx.luaCtx, whereIdx, 'wag.log 的 where');
    }
    // 写入日志器（分类固定为 script，与原生一致）。
    ctx.engine.log.write(level, 'script', formatLog(text, where), ctx.now());
    // 命令：无返回值。
    return 0;
}

/// 注册 wag.log。
export function installLogApi(ctx: ApiContext): void {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 在 wag 表下建 log 子表（调用方保证 wag 表在栈顶）。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册三个函数。
    installFunctions(lc, {
        // L1 便捷入口。
        info: () => logOne(ctx, Severity.Record, 1, 2),
        // L2 便捷入口。
        warn: () => logOne(ctx, Severity.Warn, 1, 2),
        // 通用入口：level 必须是整数 1..4（与原生一样不接受字符串）。
        emit: () => {
            // 读 level（必须是数字）。
            const raw = argNumber(lc, 1);
            // 缺失或不是数字：抛 L3。
            if (raw === undefined) {
                return luaFail(lc, `[L3] wag.log.emit 的 level: 需要数字，got ${typeName(lc, 1)}`);
            }
            // 只接受 1..4 的整数。
            if (!Number.isInteger(raw) || raw < 1 || raw > 4) {
                return luaFail(lc, '[L3] wag.log.emit 的 level: 必须是 wag.log.level 里的常量');
            }
            // 记一条。
            return logOne(ctx, raw as Severity, 2, 3);
        },
    });
    // level 常量表：record / warn / raise / terminate。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 逐个写常量（数值与 Severity 枚举一致）。
    const levels: Array<[string, Severity]> = [
        ['record', Severity.Record],
        ['warn', Severity.Warn],
        ['raise', Severity.Raise],
        ['terminate', Severity.Terminate],
    ];
    // 写进 level 表。
    for (const [name, value] of levels) {
        // 压数字。
        lc.api.lua_pushnumber(lc.L, value);
        // 设字段。
        lc.api.lua_setfield(lc.L, -2, name);
    }
    // 把 level 表挂到 log 下。
    lc.api.lua_setfield(lc.L, -2, 'level');
    // 把 log 表挂到 wag 下（wag 在栈顶下面一格）。
    lc.api.lua_setfield(lc.L, -2, 'log');
}
