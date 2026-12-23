// =============================================================================
//  src/api/rng.ts
//
//  wag.rng 绑定：三条流、取数、状态存取。
//
//  【形状（D8）】
//    · 查询一律返回记录表：
//        master_seed() -> { lo = , hi = }
//        new_stream(index) -> { handle = }
//        uint32(handle) -> { value = }
//        int(handle, lo, hi) -> { value = }
//        float(handle) -> { value = }
//        state(handle) -> { lo = , hi = }
//    · 命令（D10）：set_state(handle, lo, hi)、reset() 无返回值。
//
//  【为什么句柄是数字】53 位以内，Lua double 可精确表示；不使用 lua_Integer
//    （wasm32 下它是 32 位）。
//
//  【流槽位】0=main / 1=pause / 2=ext；越界 ⇒ L3（不静默取模）。
// =============================================================================

import type { ApiContext } from './context';
import {
    installFunctions,
    argNumber,
    luaFail,
    typeName,
    pushTable,
} from '../lua/bind';

/// 校验一个 0..2 的流槽位。
function requireSlot(ctx: ApiContext, idx: number, where: string): number {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 读数字。
    const n = argNumber(lc, idx);
    // 缺失或不是数字：报错。
    if (n === undefined) {
        luaFail(lc, `[L3] ${where}: 需要数字，got ${typeName(lc, idx)}`);
    }
    // 必须是 0/1/2 的整数。
    if (!Number.isInteger(n!) || n! < 0 || n! > 2) {
        luaFail(lc, `[L3] ${where}: 需要 0（main）/ 1（pause）/ 2（ext）`);
    }
    // 返回。
    return n!;
}

/// 校验一个整数参数（lo/hi 用）。
function requireInt(ctx: ApiContext, idx: number, where: string): number {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 读数字。
    const n = argNumber(lc, idx);
    // 缺失或不是数字：报错。
    if (n === undefined) {
        luaFail(lc, `[L3] ${where}: 需要数字，got ${typeName(lc, idx)}`);
    }
    // 必须是整数。
    if (!Number.isInteger(n!)) {
        luaFail(lc, `[L3] ${where}: 需要整数`);
    }
    // 返回。
    return n!;
}

/// 校验一个 53 位以内的非负整数句柄。
function requireHandle(ctx: ApiContext, idx: number, where: string): number {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 读数字。
    const n = argNumber(lc, idx);
    // 缺失或不是数字：报错。
    if (n === undefined) {
        luaFail(lc, `[L3] ${where}: 需要数字，got ${typeName(lc, idx)}`);
    }
    // 必须是 53 位以内的非负整数。
    if (!Number.isInteger(n!) || n! < 0 || n! > Number.MAX_SAFE_INTEGER) {
        luaFail(lc, `[L3] ${where}: 需要精确的非负整数句柄`);
    }
    // 返回。
    return n!;
}

/// 注册 wag.rng。
export function installRngApi(ctx: ApiContext): void {
    // 取 Lua 上下文与随机登记表。
    const lc = ctx.luaCtx;
    const rng = ctx.engine.rng;
    // 新建 rng 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册函数。
    installFunctions(lc, {
        // master_seed() -> { lo = , hi = }
        master_seed: () => {
            // 取主种子（u64）。
            const seed = rng.masterSeed();
            // 拆成 lo/hi 两个 32 位。
            pushTable(lc, {
                lo: Number(seed & 0xffffffffn),
                hi: Number((seed >> 32n) & 0xffffffffn),
            });
            // 返回一个值。
            return 1;
        },
        // new_stream(index) -> { handle = }
        new_stream: () => {
            // 校验槽位。
            const slot = requireSlot(ctx, 1, 'wag.rng.new_stream 的 index');
            // 派生一条流。
            const h = rng.newStream(slot);
            // 越界：报错（上面已校验，这里防内部异常）。
            if (h === 0) {
                return luaFail(lc, '[L3] wag.rng.new_stream 的 index: 槽位越界');
            }
            // 返回记录表。
            pushTable(lc, { handle: h });
            // 返回一个值。
            return 1;
        },
        // uint32(handle) -> { value = }
        uint32: () => {
            // 校验句柄。
            const h = requireHandle(ctx, 1, 'wag.rng.uint32 的 handle');
            // 取数。
            const v = rng.nextU32(h);
            // 无效句柄：报错。
            if (v === null) {
                return luaFail(lc, '[L3] wag.rng.uint32 的 handle: 句柄无效');
            }
            // 返回记录表。
            pushTable(lc, { value: v });
            // 返回一个值。
            return 1;
        },
        // int(handle, lo, hi) -> { value = }（含两端）
        int: () => {
            // 校验三个参数。
            const h = requireHandle(ctx, 1, 'wag.rng.int 的 handle');
            const lo = requireInt(ctx, 2, 'wag.rng.int 的 lo');
            const hi = requireInt(ctx, 3, 'wag.rng.int 的 hi');
            // 区间反向：报错（不自动交换）。
            if (hi < lo) {
                return luaFail(lc, '[L3] wag.rng.int 的区间: 需要 lo <= hi');
            }
            // 取数。
            const v = rng.nextInt(h, lo, hi);
            // 无效句柄：报错。
            if (v === null) {
                return luaFail(lc, '[L3] wag.rng.int 的 handle: 句柄无效');
            }
            // 返回记录表。
            pushTable(lc, { value: v });
            // 返回一个值。
            return 1;
        },
        // float(handle) -> { value = }（[0,1)）
        float: () => {
            // 校验句柄。
            const h = requireHandle(ctx, 1, 'wag.rng.float 的 handle');
            // 取数。
            const v = rng.nextFloat(h);
            // 无效句柄：报错。
            if (v === null) {
                return luaFail(lc, '[L3] wag.rng.float 的 handle: 句柄无效');
            }
            // 返回记录表。
            pushTable(lc, { value: v });
            // 返回一个值。
            return 1;
        },
        // state(handle) -> { lo = , hi = }
        state: () => {
            // 校验句柄。
            const h = requireHandle(ctx, 1, 'wag.rng.state 的 handle');
            // 读状态。
            const s = rng.getState(h);
            // 无效句柄：报错。
            if (s === null) {
                return luaFail(lc, '[L3] wag.rng.state 的 handle: 句柄无效');
            }
            // 返回记录表。
            pushTable(lc, { lo: s.lo, hi: s.hi });
            // 返回一个值。
            return 1;
        },
        // set_state(handle, lo, hi) —— 命令
        set_state: () => {
            // 校验三个参数。
            const h = requireHandle(ctx, 1, 'wag.rng.set_state 的 handle');
            const lo = requireInt(ctx, 2, 'wag.rng.set_state 的 lo');
            const hi = requireInt(ctx, 3, 'wag.rng.set_state 的 hi');
            // 写状态；无效句柄报错。
            if (!rng.setState(h, lo, hi)) {
                return luaFail(lc, '[L3] wag.rng.set_state 的 handle: 句柄无效');
            }
            // 命令：无返回值。
            return 0;
        },
        // reset() —— 清空所有流（句柄全部失效）
        reset: () => {
            // 清空。
            rng.reset();
            // 命令：无返回值。
            return 0;
        },
    });
    // 把 rng 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'rng');
}
