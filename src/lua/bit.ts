// =============================================================================
//  src/lua/bit.ts
//
//  LuaJIT 兼容的 `bit` 库（用 TS 实现，注册为 Lua 全局 `bit`）。
//
//  【为什么需要自己实现】
//    wasmoon 的构建只导出 luaopen_base/table/io/os/string/math/debug/package，
//    **没有 luaopen_bit**（见 third_party/wasmoon-lua5.1/UPSTREAM.md）。
//    而原版引擎显式装载 bit 库（state.cpp 的库清单）。
//    ⇒ 为了语义完整，用 JS 的 32 位位运算实现一个同名表。
//
//  【为什么放在 TS 而不是纯 Lua】
//    Lua 5.1 的数字是 double，没有位运算符；用 Lua 的算术模拟位运算
//    既慢又容易出错。JS 的位运算符天然是 32 位整数语义。
//
//  【语义】
//    · 所有操作按 32 位有符号整数；结果用 tobit 的规则回绕。
//    · 位移计数按 LuaJIT 的规则**掩码到 5 位**（n & 31）。
//    · 负的位移数表示反向位移（lshift(x,-1) == rshift(x,1)）。
//    · 多参的 band/bor/bxor 是左结合折叠；零参时 band/bor/bxor 分别
//      返回 0xFFFFFFFF / 0 / 0（与 LuaJIT 一致）。
// =============================================================================

import type { LuaApi } from '../../third_party/wasmoon-lua5.1/dist/index.mjs';

// -----------------------------------------------------------------------------
//  32 位工具
// -----------------------------------------------------------------------------

/// 把任意数字转换成 32 位有符号整数。
///
/// 【为什么用 `| 0`】JS 的位运算先做 ToInt32：截断小数、按 2^32 取模、
///   再解释为有符号 32 位。这正是 LuaJIT `bit.tobit` 的语义。
export function toBit(x: number): number {
    // 位运算自动完成 ToInt32。
    return x | 0;
}

/// 把数字转换成无符号 32 位。
function toU32(x: number): number {
    // `>>> 0` 得到无符号 32 位。
    return x >>> 0;
}

// -----------------------------------------------------------------------------
//  位运算实现
// -----------------------------------------------------------------------------

/// 按位与（折叠）。
export function bitBand(...args: number[]): number {
    // 零参：返回全 1（与 LuaJIT 一致）。
    if (args.length === 0) {
        return -1;
    }
    // 从第一个数开始折叠。
    let r = toBit(args[0]);
    for (let i = 1; i < args.length; i++) {
        // 逐个按位与。
        r &= toBit(args[i]);
    }
    // 返回有符号 32 位结果。
    return r | 0;
}

/// 按位或（折叠）。
export function bitBor(...args: number[]): number {
    // 零参：返回 0。
    if (args.length === 0) {
        return 0;
    }
    // 从第一个数开始折叠。
    let r = toBit(args[0]);
    for (let i = 1; i < args.length; i++) {
        // 逐个按位或。
        r |= toBit(args[i]);
    }
    // 返回有符号 32 位结果。
    return r | 0;
}

/// 按位异或（折叠）。
export function bitBxor(...args: number[]): number {
    // 零参：返回 0。
    if (args.length === 0) {
        return 0;
    }
    // 从第一个数开始折叠。
    let r = toBit(args[0]);
    for (let i = 1; i < args.length; i++) {
        // 逐个按位异或。
        r ^= toBit(args[i]);
    }
    // 返回有符号 32 位结果。
    return r | 0;
}

/// 按位取反。
export function bitBnot(x: number): number {
    // 取反后仍是 32 位有符号。
    return ~toBit(x);
}

/// 逻辑左移；负的位移数表示逻辑右移。
export function bitLshift(x: number, n: number): number {
    // 位移计数掩码到 5 位（LuaJIT 规则）。
    const shift = toBit(n) & 31;
    // 负位移 → 反向：左移 -1 等于右移 1。
    if (toBit(n) < 0) {
        // 用无符号右移实现逻辑右移。
        return toU32(toBit(x)) >>> shift;
    }
    // 正常左移。
    return toBit(x) << shift;
}

/// 逻辑右移；负的位移数表示逻辑左移。
export function bitRshift(x: number, n: number): number {
    // 位移计数掩码到 5 位。
    const shift = toBit(n) & 31;
    // 负位移 → 反向。
    if (toBit(n) < 0) {
        // 左移。
        return toBit(x) << shift;
    }
    // 用无符号右移实现逻辑右移。
    return toU32(toBit(x)) >>> shift;
}

/// 算术右移；负的位移数表示逻辑左移。
export function bitArshift(x: number, n: number): number {
    // 位移计数掩码到 5 位。
    const shift = toBit(n) & 31;
    // 负位移 → 反向：算术右移 -1 等于左移 1。
    if (toBit(n) < 0) {
        // 左移。
        return toBit(x) << shift;
    }
    // JS 的 >> 就是算术右移。
    return toBit(x) >> shift;
}

/// 循环左移。
export function bitRol(x: number, n: number): number {
    // 位移计数掩码到 5 位。
    const shift = toBit(n) & 31;
    // 无符号值循环左移：左移 shift 位，再把高位补到低位。
    const v = toU32(toBit(x));
    return toBit((v << shift) | (v >>> ((32 - shift) & 31)));
}

/// 循环右移。
export function bitRor(x: number, n: number): number {
    // 位移计数掩码到 5 位。
    const shift = toBit(n) & 31;
    // 无符号值循环右移：右移 shift 位，再把低位补到高位。
    const v = toU32(toBit(x));
    return toBit((v >>> shift) | (v << ((32 - shift) & 31)));
}

/// 字节序翻转。
export function bitBswap(x: number): number {
    // 取无符号值。
    const v = toU32(toBit(x));
    // 交换四个字节。
    return toBit(
        ((v & 0x000000ff) << 24) | ((v & 0x0000ff00) << 8) | ((v & 0x00ff0000) >>> 8) | ((v & 0xff000000) >>> 24),
    );
}

/// 转十六进制字符串。
///
/// 【n 的符号】正数：固定 n 位大写；负数：|n| 位小写；省略：8 位大写
///   （LuaJIT tohex 的规则：默认 8 位）。
export function bitTohex(x: number, n: number): string {
    // 取无符号值。
    const v = toU32(toBit(x));
    // 省略 n（由调用方传 0 表示）：按 LuaJIT 默认的 8 位大写。
    const digits = n === 0 ? 8 : Math.abs(n);
    // 生成 n 位十六进制，不足左补零、超出截断低位。
    let s = v.toString(16).slice(-digits);
    while (s.length < digits) {
        s = `0${s}`;
    }
    // 正数（含默认）用大写，负数用小写。
    return n < 0 ? s : s.toUpperCase();
}

// -----------------------------------------------------------------------------
//  注册到 Lua
// -----------------------------------------------------------------------------

/// 在 Lua 全局表上注册 `bit`。
///
/// 【注册方式】用 addFunction 拿 C 函数指针，再用 lua_pushcclosure 包成
///   Lua 闭包，逐个塞进 `bit` 表。每个函数需要自己的 C 函数指针
///   （addFunction 一次一个），所以这里逐个注册。
export function installBitLibrary(lua: { luaApi: LuaApi; global: { address: number } }): void {
    // 取底层 API 与主状态地址。
    const api = lua.luaApi;
    const L = lua.global.address;
    // 新建 bit 表并压栈。
    api.lua_createtable(L, 0, 13);
    // 逐个注册函数：每个函数一个 addFunction 指针。
    registerFunction(lua, L, 'tobit', 1, (args) => toBit(args[0]));
    registerFunction(lua, L, 'band', -1, (args) => bitBand(...args));
    registerFunction(lua, L, 'bor', -1, (args) => bitBor(...args));
    registerFunction(lua, L, 'bxor', -1, (args) => bitBxor(...args));
    registerFunction(lua, L, 'bnot', 1, (args) => bitBnot(args[0]));
    registerFunction(lua, L, 'lshift', 2, (args) => bitLshift(args[0], args[1]));
    registerFunction(lua, L, 'rshift', 2, (args) => bitRshift(args[0], args[1]));
    registerFunction(lua, L, 'arshift', 2, (args) => bitArshift(args[0], args[1]));
    registerFunction(lua, L, 'rol', 2, (args) => bitRol(args[0], args[1]));
    registerFunction(lua, L, 'ror', 2, (args) => bitRor(args[0], args[1]));
    registerFunction(lua, L, 'bswap', 1, (args) => bitBswap(args[0]));
    registerFunction(lua, L, 'tohex', -1, (args) => bitTohex(args[0], args.length > 1 ? args[1] : 0));
    // 把 bit 表设为全局。
    api.lua_setglobal(L, 'bit');
}

/// 注册一个 bit 函数到栈顶的表里。
///
/// 【参数 nargs】-1 表示可变参数（读全部实参）。
function registerFunction(
    lua: { luaApi: LuaApi },
    L: number,
    name: string,
    nargs: number,
    fn: (args: number[]) => number | string,
): void {
    // 取底层 API。
    const api = lua.luaApi;
    // 每个 Lua 函数对应一个独立的 C 函数指针。
    const ptr = api.module.addFunction((state: number) => {
        // 取实参个数。
        const top = api.lua_gettop(state);
        // 收集实参（从 1 开始）。
        const args: number[] = [];
        for (let i = 1; i <= top; i++) {
            // 一律按数字读取（bit 库只接受数字）。
            args.push(api.lua_tonumber(state, i));
        }
        // 调用实现。
        const result = fn(args);
        // 结果是字符串时按字符串压栈，否则按数字。
        if (typeof result === 'string') {
            api.lua_pushstring(state, result);
        } else {
            api.lua_pushnumber(state, result);
        }
        // 返回 1 个结果。
        return 1;
    }, 'ii');
    // 把 C 函数指针包成 Lua 闭包并压栈。
    api.lua_pushcclosure(L, ptr, 0);
    // 设到栈顶的表里。
    api.lua_setfield(L, -2, name);
    // 说明：nargs 目前只用于文档；实际参数个数由 Lua 调用方决定。
    void nargs;
}
