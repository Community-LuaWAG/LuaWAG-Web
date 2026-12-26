// =============================================================================
//  src/lua/bind.ts
//
//  绑定辅助：把 TS 函数注册成 Lua 函数、把值压成 Lua 表。
//
//  【为什么单独一个文件】
//    `state.ts` 负责“状态怎么建”；本文件负责“函数怎么挂”。
//    两者混在一起会让“状态生命周期”与“单个 API 的形状”互相纠缠。
//
//  【两条硬约定（D8 / D9）】
//    · 查询类返回**记录表**，字段名按语义命名；
//    · 数组一律包在语义字段里（不返回裸数组表），且是 **1 基**。
//    ⇒ 所以这里提供 pushTable / pushArrayField 两个辅助，而不是让每个
//      绑定自己拼表 —— 手拼容易写成 0 基。
//
//  【为什么每个函数都要 addFunction】
//    `lua_pushcfunction` 要的是 wasm 函数指针（数字），而 TS 函数不是。
//    每次注册都要一个独立指针；这些指针在状态关闭时应由调用方回收。
// =============================================================================

import type { LuaApi } from '../../third_party/wasmoon-lua5.1/dist/index.mjs';
import { ErrorClass, Severity, WagError, reportFatal } from '../error/error';

// -----------------------------------------------------------------------------
//  上下文
// -----------------------------------------------------------------------------

/// 一次绑定的上下文：底层 API + 主状态地址。
export interface LuaCtx {
    /// 底层 C API。
    api: LuaApi;
    /// 主状态地址。
    L: number;
}

/// 一个 Lua C 函数的实现：读栈、压返回值、返回返回值个数。
export type LuaCFn = (L: number) => number;

// -----------------------------------------------------------------------------
//  注册
// -----------------------------------------------------------------------------

/// 把一个 TS 函数压成 Lua 函数（栈顶 +1）。
///
/// 【异常桥接（D105）】绑定层里任何 JS `throw`（`failBoundary` / `failInternal` /
///   渲染器 / 音频系统抛出的）如果穿过 wasm 边界，脚本的 `pcall` 接不住，
///   还会从帧循环逃出去。这里统一转成 Lua error：
///     · catch 到 `Error` ⇒ 恢复栈顶、把 `message` 压栈、`lua_error`；
///     · catch 到非 `Error`（wasmoon 的 longjmp 哨兵）⇒ **原样重抛**。
///   【为什么必须重抛哨兵】`lua_error` 自己就抛这个哨兵；若在同一个 try 里
///   把它当成普通错误再 `lua_error` 一次，会破坏 `luaFail` 的 longjmp 语义
///   （实测：文本会变成 `[object Object]`）。
///   【为什么不用 `finally`】恢复栈要由 catch 做；`luaFail` 抛出的哨兵由 Lua
///   自己处理，这里不碰。
export function pushCFunction(ctx: LuaCtx, fn: LuaCFn): number {
    // 每个函数一个独立跳板。
    const ptr = ctx.api.module.addFunction((L: number) => {
        // 记下调用前的栈顶：异常时恢复到这里，避免栈被半截返回值污染。
        const base = ctx.api.lua_gettop(L);
        try {
            // 正常调用绑定函数。
            return fn(L);
        } catch (e) {
            // longjmp 哨兵（非 Error）：原样重抛，交给 Lua 的 pcall 处理。
            if (!(e instanceof Error)) {
                throw e;
            }
            // L4（文本带 [L4] 前缀）：先上报致命（诊断行 + 停循环标记），再桥接。
            //
            // 【WagError 不重复上报】failInternal 在抛出处已经走过 reportFatal；
            //   这里再报会写出两行 terminate（同一条错误两份记录）。
            if (e.message.startsWith('[L4]') && !(e instanceof WagError)) {
                // 结构化上报：按内部不变量（与 failInternal 同一条决策表）。
                reportFatal({
                    cls: ErrorClass.InternalInvariant,
                    level: Severity.Terminate,
                    sentence: e.message.slice(5).trim(),
                });
            }
            // 恢复栈顶（丢掉半截返回值），把错误文本压栈。
            ctx.api.lua_settop(L, base);
            ctx.api.lua_pushstring(L, e.message);
            // 转成 Lua error（可被脚本 pcall 接住）。
            return ctx.api.lua_error(L);
        }
    }, 'ii');
    // 压成 Lua 函数。
    ctx.api.lua_pushcfunction(ctx.L, ptr);
    // 返回指针，供回收。
    return ptr;
}

/// 把一张字段表压成 Lua 表（栈顶 +1）。
///
/// 【字段值的支持】number / string / boolean / undefined(null) /
///   普通数组（自动 1 基）/ 嵌套字段表。
export type TableField = number | string | boolean | undefined | TableField[] | FieldTable;

/// 字段表的递归类型。
export interface FieldTable {
    /// 字段名 → 值。
    [key: string]: TableField;
}

/// 把字段表压成 Lua 表（栈顶 +1）。
///
/// 【数组是 1 基】用 lua_rawseti(i+1) 写入，避免 0 基错误。
export function pushTable(ctx: LuaCtx, fields: FieldTable): void {
    // 新建表。
    ctx.api.lua_createtable(ctx.L, 0, 0);
    // 逐字段写入。
    for (const key of Object.keys(fields)) {
        // 压值。
        pushValue(ctx, fields[key]);
        // 设到表里（表在栈顶下面一格）。
        ctx.api.lua_setfield(ctx.L, -2, key);
    }
}

/// 把任意值压到栈顶。
export function pushValue(ctx: LuaCtx, value: TableField): void {
    // 未定义 / null：nil。
    if (value === undefined) {
        ctx.api.lua_pushnil(ctx.L);
        return;
    }
    // 数字。
    if (typeof value === 'number') {
        ctx.api.lua_pushnumber(ctx.L, value);
        return;
    }
    // 字符串。
    if (typeof value === 'string') {
        ctx.api.lua_pushstring(ctx.L, value);
        return;
    }
    // 布尔。
    if (typeof value === 'boolean') {
        ctx.api.lua_pushboolean(ctx.L, value ? 1 : 0);
        return;
    }
    // 数组：1 基。
    if (Array.isArray(value)) {
        // 新建数组表。
        ctx.api.lua_createtable(ctx.L, value.length, 0);
        // 逐个写入，下标从 1 开始。
        for (let i = 0; i < value.length; i++) {
            // 压元素。
            pushValue(ctx, value[i]);
            // 写到 i+1。
            ctx.api.lua_rawseti(ctx.L, -2, i + 1);
        }
        return;
    }
    // 其余当作字段表（嵌套记录）。
    pushTable(ctx, value);
}

// -----------------------------------------------------------------------------
//  取表 / 建表
// -----------------------------------------------------------------------------

/// 取全局表 `wag`，不存在就新建；表留在栈顶。
export function openWag(ctx: LuaCtx): void {
    // 取全局 wag。
    ctx.api.lua_getglobal(ctx.L, 'wag');
    // 不是表就新建并设为全局。
    if (ctx.api.lua_type(ctx.L, -1) !== 5) {
        // 弹掉非表值。
        ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
        // 新建空表。
        ctx.api.lua_createtable(ctx.L, 0, 0);
        // 设为全局（复制一份，原表留在栈顶）。
        ctx.api.lua_pushvalue(ctx.L, -1);
        ctx.api.lua_setglobal(ctx.L, 'wag');
    }
}

/// 在栈顶表上建子表（名字 name），返回后子表留在栈顶。
export function openSubTable(ctx: LuaCtx, name: string): void {
    // 新建子表。
    ctx.api.lua_createtable(ctx.L, 0, 0);
    // 设到父表（父表在栈顶下面一格）。
    ctx.api.lua_setfield(ctx.L, -2, name);
    // 再把子表取出来压栈。
    ctx.api.lua_getfield(ctx.L, -1, name);
}

/// 弹掉栈顶 n 个值。
export function pop(ctx: LuaCtx, n: number): void {
    // 用 settop 一次性弹。
    ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - n);
}

// -----------------------------------------------------------------------------
//  批量注册
// -----------------------------------------------------------------------------

/// 一组函数：名字 → 实现。
export type LuaFnMap = Record<string, LuaCFn>;

/// 把一组函数注册到栈顶的表里，返回每个函数的指针。
///
/// 【为什么返回指针】状态关闭时要 removeFunction 回收；这里不持有状态对象，
///   由调用方（LuaState）统一登记。
export function installFunctions(ctx: LuaCtx, fns: LuaFnMap): number[] {
    // 收集指针。
    const ptrs: number[] = [];
    // 逐个注册。
    for (const [name, fn] of Object.entries(fns)) {
        // 压成 Lua 函数。
        const ptr = pushCFunction(ctx, fn);
        // 设到表里。
        ctx.api.lua_setfield(ctx.L, -2, name);
        // 记录指针。
        ptrs.push(ptr);
    }
    // 返回指针列表。
    return ptrs;
}

// -----------------------------------------------------------------------------
//  参数读取
// -----------------------------------------------------------------------------

/// 读第 idx 个参数的字符串；不是字符串则返回 undefined。
export function argString(ctx: LuaCtx, idx: number): string | undefined {
    // 只有字符串类型才读。
    if (ctx.api.lua_type(ctx.L, idx) !== 4) {
        return undefined;
    }
    // 读取字符串。
    return ctx.api.lua_tostring(ctx.L, idx);
}

/// 读第 idx 个参数的数字；不是数字则返回 undefined。
export function argNumber(ctx: LuaCtx, idx: number): number | undefined {
    // 只有数字类型才读。
    if (ctx.api.lua_type(ctx.L, idx) !== 3) {
        return undefined;
    }
    // 读取数字。
    return ctx.api.lua_tonumber(ctx.L, idx);
}

/// 读第 idx 个参数的布尔；不是布尔则返回 undefined。
export function argBoolean(ctx: LuaCtx, idx: number): boolean | undefined {
    // 只有布尔类型才读。
    if (ctx.api.lua_type(ctx.L, idx) !== 1) {
        return undefined;
    }
    // 读取布尔。
    return ctx.api.lua_toboolean(ctx.L, idx) !== 0;
}

/// 第 idx 个参数是否缺失（nil 或没有）。
export function argIsNone(ctx: LuaCtx, idx: number): boolean {
    // 没有这个参数时 lua_type 返回 None(-1)；nil 是 0。
    const t = ctx.api.lua_type(ctx.L, idx);
    return t === 0 || t === -1;
}

/// 抛一个 Lua 错误（L3 语义：交还调用方）。
///
/// 【为什么用 lua_error 而不是 throw】在 C 函数里 throw 会穿过 wasm 边界，
///   不可靠；lua_error 是 Lua 自己的 longjmp，pcall 能接住。
export function luaFail(ctx: LuaCtx, message: string): number {
    // 压错误文本并抛出。
    ctx.api.lua_pushstring(ctx.L, message);
    // 不返回（lua_error 会 longjmp）。
    return ctx.api.lua_error(ctx.L);
}

/// 校验第 idx 个参数是字符串，否则抛 L3。
export function requireString(ctx: LuaCtx, idx: number, where: string): string {
    // 先读。
    const s = argString(ctx, idx);
    // 缺失或不合法都报错。
    if (s === undefined) {
        luaFail(ctx, `[L3] ${where}: 需要字符串，got ${typeName(ctx, idx)}`);
    }
    // 返回（上面已抛错，这里不会执行）。
    return s as string;
}

/// 校验第 idx 个参数是数字，否则抛 L3。
export function requireNumber(ctx: LuaCtx, idx: number, where: string): number {
    // 先读。
    const n = argNumber(ctx, idx);
    // 缺失或不合法都报错。
    if (n === undefined) {
        luaFail(ctx, `[L3] ${where}: 需要数字，got ${typeName(ctx, idx)}`);
    }
    // 返回。
    return n as number;
}

/// 取第 idx 个值的 Lua 类型名（报错文本用）。
export function typeName(ctx: LuaCtx, idx: number): string {
    // 用 lua_typename 把类型码转成名字。
    return ctx.api.lua_typename(ctx.L, ctx.api.lua_type(ctx.L, idx));
}

/// 读第 idx 个参数（表）的字段（数字）。
///
/// 【不弹栈】取完字段后自己弹掉；调用方不必关心。
export function tableFieldNumber(ctx: LuaCtx, idx: number, field: string): number | undefined {
    // 取字段。
    ctx.api.lua_getfield(ctx.L, idx, field);
    // 读数字。
    const v = ctx.api.lua_type(ctx.L, -1) === 3 ? ctx.api.lua_tonumber(ctx.L, -1) : undefined;
    // 弹掉字段值。
    ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
    // 返回。
    return v;
}

/// 读第 idx 个参数（表）的字段（字符串）。
export function tableFieldString(ctx: LuaCtx, idx: number, field: string): string | undefined {
    // 取字段。
    ctx.api.lua_getfield(ctx.L, idx, field);
    // 读字符串。
    const v = ctx.api.lua_type(ctx.L, -1) === 4 ? ctx.api.lua_tostring(ctx.L, -1) : undefined;
    // 弹掉字段值。
    ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
    // 返回。
    return v;
}

/// 读第 idx 个参数（表）的字段（布尔）。
///
/// 【缺失与 false 的区分】返回 undefined 表示字段缺失或不是布尔；
///   false 是明确的 false。
export function tableFieldBoolean(ctx: LuaCtx, idx: number, field: string): boolean | undefined {
    // 取字段。
    ctx.api.lua_getfield(ctx.L, idx, field);
    // 只有布尔类型才读。
    const v = ctx.api.lua_type(ctx.L, -1) === 1 ? ctx.api.lua_toboolean(ctx.L, -1) !== 0 : undefined;
    // 弹掉字段值。
    ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
    // 返回。
    return v;
}

/// 读第 idx 个参数（表）的字段（整数），并校验范围。
///
/// 【为什么单独一个函数】容器的字段都有范围约束（blend 0..7 等），
///   越界必须报错而不是静默取模。
export function tableFieldInt(
    ctx: LuaCtx,
    idx: number,
    field: string,
    fallback: number,
    lo: number,
    hi: number,
    where: string,
): number {
    // 取字段。
    ctx.api.lua_getfield(ctx.L, idx, field);
    // 缺失（nil）⇒ 用默认值。
    if (ctx.api.lua_type(ctx.L, -1) === 0 || ctx.api.lua_type(ctx.L, -1) === -1) {
        // 弹掉 nil。
        ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
        // 返回默认值。
        return fallback;
    }
    // 非数字：报错。
    if (ctx.api.lua_type(ctx.L, -1) !== 3) {
        // 弹掉字段。
        ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
        // 抛 L3。
        luaFail(ctx, `[L3] ${where}: ${field} 需要数字`);
        // 不会到达。
        return fallback;
    }
    // 读数字。
    const n = ctx.api.lua_tonumber(ctx.L, -1);
    // 弹掉字段。
    ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
    // 必须是整数且在范围内。
    if (!Number.isInteger(n) || n < lo || n > hi) {
        // 抛 L3。
        luaFail(ctx, `[L3] ${where}: ${field} 需要在 ${lo}..${hi} 的整数，got ${n}`);
    }
    // 返回。
    return n;
}

/// 读第 idx 个参数（表）的字段（数字，可浮点）。
export function tableFieldNum(ctx: LuaCtx, idx: number, field: string, fallback: number, where: string): number {
    // 取字段。
    ctx.api.lua_getfield(ctx.L, idx, field);
    // 缺失 ⇒ 用默认值。
    if (ctx.api.lua_type(ctx.L, -1) === 0 || ctx.api.lua_type(ctx.L, -1) === -1) {
        // 弹掉 nil。
        ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
        // 返回默认值。
        return fallback;
    }
    // 非数字：报错。
    if (ctx.api.lua_type(ctx.L, -1) !== 3) {
        // 弹掉字段。
        ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
        // 抛 L3。
        luaFail(ctx, `[L3] ${where}: ${field} 需要数字`);
        // 不会到达。
        return fallback;
    }
    // 读数字并弹掉字段。
    const n = ctx.api.lua_tonumber(ctx.L, -1);
    ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
    // 必须是有限数（NaN / 无穷不是合法坐标）。
    if (!Number.isFinite(n)) {
        // 抛 L3。
        luaFail(ctx, `[L3] ${where}: ${field} 需要有限数`);
    }
    // 返回。
    return n;
}
