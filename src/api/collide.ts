// =============================================================================
//  src/api/collide.ts
//
//  wag.collide 绑定：check / check_one / stats。
//
//  【语义（与原生一致）】
//    · check(groupA, groupB, callback)：声明“本帧检这两组”；
//    · check_one(handle, groupB, callback)：声明“这一个 vs 这一组”；
//    · 规则**不持久化**：每帧由脚本声明，帧末清空；
//    · 回调收一个**扁平数组** `{ a1, b1, a2, b2, ... }`（1 基，D9）；
//    · 同一帧重复声明同一组对 ⇒ L2（记录后忽略，不改变已有声明）。
//
//  【为什么回调要登记】原生用 registry ref 存回调；这里同样用 ref，
//    因为回调对象是 Lua 函数，必须由 Lua 侧持有引用。
//
//  【执行时机】阶段 6 的 Main 分支末尾（帧管线的 runCollisions）；
//    Pause 分支丢弃本帧声明（与原生一致）。
// =============================================================================

import type { ApiContext } from './context';
import {
    installFunctions,
    argNumber,
    luaFail,
    typeName,
    pushTable,
} from '../lua/bind';

// -----------------------------------------------------------------------------
//  碰撞请求
// -----------------------------------------------------------------------------

/// 一次碰撞请求（本帧有效）。
export interface CollisionRequest {
    /// 种类：pair（两组之间）或 one（单个 vs 一组）。
    kind: 'pair' | 'one';
    /// 组 A（pair 用）。
    groupA: number;
    /// 组 B。
    groupB: number;
    /// 单个容器的句柄（one 用）。
    handle: number;
    /// 回调在 Lua registry 里的引用。
    callbackRef: number;
}

/// 注册 wag.collide。
export function installCollideApi(ctx: ApiContext): void {
    // 取 Lua 上下文与引擎。
    const lc = ctx.luaCtx;
    const eng = ctx.engine;
    // 新建 collide 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册函数。
    installFunctions(lc, {
        // check(groupA, groupB, callback) —— 命令
        check: () => {
            // 组号：0..255。
            const ga = argNumber(lc, 1);
            const gb = argNumber(lc, 2);
            // 缺失或不是数字：报错。
            if (ga === undefined || gb === undefined) {
                return luaFail(lc, '[L3] collide.check 的组号必须是数字');
            }
            // 必须是 0..255 的整数。
            if (!Number.isInteger(ga) || ga < 0 || ga > 255 || !Number.isInteger(gb) || gb < 0 || gb > 255) {
                return luaFail(lc, '[L3] collide.check 的组号必须在 0..255');
            }
            // 第三个参数必须是函数。
            if (lc.api.lua_type(lc.L, 3) !== 6) {
                return luaFail(lc, '[L3] collide.check 的第三个参数必须是函数');
            }
            // 同一帧重复声明同一组对：记 L2 后忽略（与原生一致）。
            for (const r of eng.collisionRequests) {
                if (r.kind === 'pair' && r.groupA === ga && r.groupB === gb) {
                    eng.log.warn('script', '同一帧重复声明同一组对（每帧每组对最多一次回调）', ctx.now());
                    return 0;
                }
            }
            // 压回调并取 registry 引用。
            lc.api.lua_pushvalue(lc.L, 3);
            const ref = lc.api.luaL_ref(lc.L, -10000);
            // 记录请求。
            eng.collisionRequests.push({ kind: 'pair', groupA: ga, groupB: gb, handle: 0, callbackRef: ref });
            // 命令：无返回值。
            return 0;
        },
        // check_one(handle, groupB, callback) —— 命令
        check_one: () => {
            // 句柄。
            const h = argNumber(lc, 1);
            // 缺失或不是数字：报错。
            if (h === undefined) {
                return luaFail(lc, `[L3] check_one 的 handle: 需要数字，got ${typeName(lc, 1)}`);
            }
            // 必须是精确的非负整数。
            if (!Number.isInteger(h) || h < 0 || h > Number.MAX_SAFE_INTEGER) {
                return luaFail(lc, '[L3] check_one 的 handle: 需要精确的非负整数句柄');
            }
            // 组号。
            const gb = argNumber(lc, 2);
            // 缺失或不是数字：报错。
            if (gb === undefined) {
                return luaFail(lc, '[L3] check_one 的组号必须是数字');
            }
            // 必须是 0..255 的整数。
            if (!Number.isInteger(gb) || gb < 0 || gb > 255) {
                return luaFail(lc, '[L3] check_one 的组号必须在 0..255');
            }
            // 第三个参数必须是函数。
            if (lc.api.lua_type(lc.L, 3) !== 6) {
                return luaFail(lc, '[L3] check_one 的第三个参数必须是函数');
            }
            // 自身容器必须有效。
            const self = eng.containers.tryGet(h);
            if (self === null) {
                return luaFail(lc, `[L3] check_one 的 handle: 句柄 ${h} 无效`);
            }
            // collides=false 没有判定条目：报错。
            if (self.collides === 0) {
                return luaFail(lc, '[L3] check_one 的 handle: 该容器 collides=false（没有判定条目）');
            }
            // 同一帧重复声明同一容器/组对：记 L2 后忽略。
            for (const r of eng.collisionRequests) {
                if (r.kind === 'one' && r.handle === h && r.groupB === gb) {
                    eng.log.warn('script', '同一帧重复声明同一容器/组对', ctx.now());
                    return 0;
                }
            }
            // 压回调并取 registry 引用。
            lc.api.lua_pushvalue(lc.L, 3);
            const ref = lc.api.luaL_ref(lc.L, -10000);
            // 记录请求。
            eng.collisionRequests.push({ kind: 'one', groupA: 0, groupB: gb, handle: h, callbackRef: ref });
            // 命令：无返回值。
            return 0;
        },
        // stats() -> { ms, requests, items, candidates, hits }
        stats: () => {
            // 按 D8 返回记录表（字段与原版一致）。
            pushTable(lc, {
                ms: eng.collisionStats.ms,
                requests: eng.collisionStats.requests,
                items: eng.collisionStats.items,
                candidates: eng.collisionStats.candidates,
                hits: eng.collisionStats.hits,
            });
            // 返回一个值。
            return 1;
        },
    });
    // 把 collide 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'collide');
}
