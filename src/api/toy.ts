// =============================================================================
//  src/api/toy.ts
//
//  `wag.toy` 绑定（D137–D145）。
//
//  【形状（D8 / D10）】
//    · 查询类返回记录表；
//    · 发起请求返回 `{ id = n }`（不是命令：调用立刻返回，结果靠 poll 取）；
//    · `poll()` 返回 `{ results = { { id, ok, value, error }, ... } }`；
//    · 参数类型 / 取值错误 ⇒ L3（`pcall` 可接），与其他 `wag.*` 一致。
//
//  【为什么在这里做参数校验】SDK 的 `invalid_param` 是异步 reject，脚本拿到的是
//    结果表里的 error；而“Lua 传错了类型”是脚本 bug，按引擎惯例应当立刻 L3。
// =============================================================================

import type { ApiContext } from './context';
import {
    installFunctions,
    luaFail,
    typeName,
    pushTable,
    requireString,
    tableFieldString,
    type FieldTable,
    type LuaCtx,
    type TableField,
} from '../lua/bind';
import type { ToyResult } from '../toy/bridge';

/// 榜位合法范围（官方 SDK：固定 1..5）。
const BOARD_MIN = 1;
const BOARD_MAX = 5;

/// 周期合法值（官方 SDK）。
const PERIODS = new Set(['all', 'month', 'week', 'day']);

/// 抛 L3 并返回 never（`luaFail` 实际不返回，这里补类型）。
function fail(lc: LuaCtx, message: string): never {
    // 抛 Lua 错误（longjmp）。
    luaFail(lc, message);
    // 不可达（`luaFail` 会 longjmp）。
    throw new Error('unreachable: luaFail 未抛出');
}

/// 读一个可选整数字段并校验范围；缺省返回 undefined。
///
/// 【为什么不用 `tableFieldNumber`】那个函数把“缺失”和“类型错”都返回
///   undefined，没法区分；这里要分别处理（缺失用默认、类型错报 L3）。
function optionalIntField(
    ctx: LuaCtx,
    tableIdx: number,
    field: string,
    lo: number,
    hi: number,
    where: string,
): number | undefined {
    // 取字段。
    ctx.api.lua_getfield(ctx.L, tableIdx, field);
    // 类型。
    const t = ctx.api.lua_type(ctx.L, -1);
    // 缺失：弹掉后返回 undefined。
    if (t === 0 || t === -1) {
        ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
        return undefined;
    }
    // 必须是数字。
    if (t !== 3) {
        // 记类型名再弹掉。
        const tn = ctx.api.lua_typename(ctx.L, t);
        ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
        return fail(ctx, `[L3] ${where}.${field} 必须是整数，got ${tn}`);
    }
    // 取值。
    const n = ctx.api.lua_tonumber(ctx.L, -1);
    // 弹掉。
    ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
    // 必须是范围内整数。
    if (!Number.isInteger(n) || n < lo || n > hi) {
        return fail(ctx, `[L3] ${where}.${field} 必须是 ${lo}..${hi} 的整数，got ${n}`);
    }
    // 返回。
    return n;
}

/// 读可选的表参数（缺省 / nil ⇒ undefined）。
function optionalTable(ctx: LuaCtx, idx: number, where: string): number | undefined {
    // 缺省：不算错。
    if (ctx.api.lua_type(ctx.L, idx) === 0 || ctx.api.lua_type(ctx.L, idx) === -1) {
        return undefined;
    }
    // 必须是表。
    if (ctx.api.lua_type(ctx.L, idx) !== 5) {
        return fail(ctx, `[L3] ${where} 的参数必须是表，got ${typeName(ctx, idx)}`);
    }
    // 返回栈下标。
    return idx;
}

/// 读可选的字符串数组参数（缺省 / nil ⇒ undefined）。
function optionalStringArray(ctx: LuaCtx, idx: number, where: string): string[] | undefined {
    // 缺省。
    if (ctx.api.lua_type(ctx.L, idx) === 0 || ctx.api.lua_type(ctx.L, idx) === -1) {
        return undefined;
    }
    // 必须是表。
    if (ctx.api.lua_type(ctx.L, idx) !== 5) {
        return fail(ctx, `[L3] ${where} 的参数必须是字符串数组，got ${typeName(ctx, idx)}`);
    }
    // 长度（数组部分）。
    const n = ctx.api.lua_objlen(ctx.L, idx);
    // 收集。
    const out: string[] = [];
    // 逐个读（1 基）。
    for (let i = 1; i <= n; i++) {
        // 取第 i 个。
        ctx.api.lua_rawgeti(ctx.L, idx, i);
        // 必须是字符串。
        if (ctx.api.lua_type(ctx.L, -1) !== 4) {
            // 记类型名再弹掉。
            const tn = ctx.api.lua_typename(ctx.L, ctx.api.lua_type(ctx.L, -1));
            ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
            return fail(ctx, `[L3] ${where} 的第 ${i} 项必须是字符串，got ${tn}`);
        }
        // 记录。
        out.push(ctx.api.lua_tostring(ctx.L, -1));
        // 弹掉值。
        ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
    }
    // 返回。
    return out;
}

/// 读一个可选周期字段。
function readPeriod(ctx: LuaCtx, tableIdx: number, where: string): string | undefined {
    // 取字段。
    ctx.api.lua_getfield(ctx.L, tableIdx, 'period');
    // 类型。
    const t = ctx.api.lua_type(ctx.L, -1);
    // 缺失。
    if (t === 0 || t === -1) {
        ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
        return undefined;
    }
    // 必须是字符串。
    if (t !== 4) {
        const tn = ctx.api.lua_typename(ctx.L, t);
        ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
        return fail(ctx, `[L3] ${where}.period 必须是字符串，got ${tn}`);
    }
    // 取值。
    const s = ctx.api.lua_tostring(ctx.L, -1);
    // 弹掉。
    ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
    // 必须是合法周期。
    if (!PERIODS.has(s)) {
        return fail(ctx, `[L3] ${where}.period 必须是 all / month / week / day，got ${s}`);
    }
    // 返回。
    return s;
}

/// 读一个可选布尔字段。
function readBool(ctx: LuaCtx, tableIdx: number, field: string, where: string): boolean | undefined {
    // 取字段。
    ctx.api.lua_getfield(ctx.L, tableIdx, field);
    // 类型。
    const t = ctx.api.lua_type(ctx.L, -1);
    // 缺失。
    if (t === 0 || t === -1) {
        ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
        return undefined;
    }
    // 必须是布尔。
    if (t !== 1) {
        const tn = ctx.api.lua_typename(ctx.L, t);
        ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
        return fail(ctx, `[L3] ${where}.${field} 必须是布尔，got ${tn}`);
    }
    // 取值。
    const b = ctx.api.lua_toboolean(ctx.L, -1) !== 0;
    // 弹掉。
    ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
    return b;
}

/// 把 Lua 表转成 `{ [key] = string }`（cloud_set 的 items）。
function readStringMap(ctx: LuaCtx, idx: number, where: string): Record<string, string> {
    // 必须是表。
    if (ctx.api.lua_type(ctx.L, idx) !== 5) {
        return fail(ctx, `[L3] ${where} 必须是 { [key] = string } 表，got ${typeName(ctx, idx)}`);
    }
    // 结果。
    const out: Record<string, string> = {};
    // 遍历（lua_next）。
    ctx.api.lua_pushnil(ctx.L);
    while (ctx.api.lua_next(ctx.L, idx) !== 0) {
        // 键必须是字符串。
        if (ctx.api.lua_type(ctx.L, -2) !== 4) {
            ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 2);
            return fail(ctx, `[L3] ${where} 的 key 必须是字符串`);
        }
        // 值必须是字符串。
        if (ctx.api.lua_type(ctx.L, -1) !== 4) {
            ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 2);
            return fail(ctx, `[L3] ${where} 的 value 必须是字符串（存对象请自己 JSON.stringify）`);
        }
        // 记录。
        out[ctx.api.lua_tostring(ctx.L, -2)] = ctx.api.lua_tostring(ctx.L, -1);
        // 弹掉值，保留键给下一次 lua_next。
        ctx.api.lua_settop(ctx.L, ctx.api.lua_gettop(ctx.L) - 1);
    }
    // 返回。
    return out;
}

/// 把 SDK 返回值（任意 JSON 形态）转成可压栈的字段值。
///
/// 【为什么处理 null】JS 的 null 在 Lua 里没有对应类型，按“字段缺失 = nil”（D11）
///   处理；数组里的 null 也变成 nil 槽位。
function toField(value: unknown): TableField {
    // null / undefined：nil。
    if (value === null || value === undefined) {
        return undefined;
    }
    // 数字 / 字符串 / 布尔：原样。
    if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') {
        return value;
    }
    // 数组：递归（1 基由 pushValue 处理）。
    if (Array.isArray(value)) {
        return value.map((v) => toField(v));
    }
    // 对象：逐字段递归。
    if (typeof value === 'object') {
        const out: FieldTable = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            out[k] = toField(v);
        }
        return out;
    }
    // 其余（函数 / 符号）：字符串化，避免压栈失败。
    return String(value);
}

/// 注册 wag.toy。
export function installToyApi(ctx: ApiContext): void {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 取桥（boot 一定建；没有就是非 Toy 构建，D144）。
    const bridge = ctx.engine.toy;
    // 新建 toy 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册函数。
    installFunctions(lc, {
        // available() -> { value = bool }（同步）。
        available: () => {
            // 压记录表。
            pushTable(lc, { value: bridge?.available() ?? false });
            // 返回一个值。
            return 1;
        },
        // is_support(ability) -> { id }。
        is_support: () => {
            // 能力名必须是字符串。
            const ability = requireString(lc, 1, 'is_support');
            // 空串不合法。
            if (ability === '') {
                return luaFail(lc, '[L3] is_support 的能力名不能为空');
            }
            // 发起请求（桥不存在时按非 Toy 处理）。
            const id = bridge?.isSupport(ability) ?? 0;
            // 返回记录表。
            pushTable(lc, { id });
            return 1;
        },
        // user_profile() -> { id }。
        user_profile: () => {
            // 发起请求。
            const id = bridge?.userProfile() ?? 0;
            // 返回记录表。
            pushTable(lc, { id });
            return 1;
        },
        // cloud_get(keys?) -> { id }。
        cloud_get: () => {
            // 可选字符串数组。
            const keys = optionalStringArray(lc, 1, 'cloud_get');
            // 发起请求。
            const id = bridge?.cloudGet(keys) ?? 0;
            // 返回记录表。
            pushTable(lc, { id });
            return 1;
        },
        // cloud_set(items) -> { id }。
        cloud_set: () => {
            // 读 items（{ [key] = string }）。
            const items = readStringMap(lc, 1, 'cloud_set');
            // 发起请求。
            const id = bridge?.cloudSet(items) ?? 0;
            // 返回记录表。
            pushTable(lc, { id });
            return 1;
        },
        // cloud_remove(keys) -> { id }。
        cloud_remove: () => {
            // 必填字符串数组。
            const keys = optionalStringArray(lc, 1, 'cloud_remove');
            // 缺省不合法。
            if (keys === undefined) {
                return luaFail(lc, '[L3] cloud_remove 需要 keys 数组');
            }
            // 发起请求。
            const id = bridge?.cloudRemove(keys) ?? 0;
            // 返回记录表。
            pushTable(lc, { id });
            return 1;
        },
        // rank_submit(req) -> { id }。
        rank_submit: () => {
            // 必填表。
            const t = optionalTable(lc, 1, 'rank_submit');
            if (t === undefined) {
                return luaFail(lc, '[L3] rank_submit 需要 { score = ... } 表');
            }
            // score：必填整数（官方范围 −16777216..16777215）。
            const score = optionalIntField(lc, t, 'score', -16777216, 16777215, 'rank_submit');
            if (score === undefined) {
                return luaFail(lc, '[L3] rank_submit 需要 score（整数）');
            }
            // board：可选 1..5。
            const board = optionalIntField(lc, t, 'board', BOARD_MIN, BOARD_MAX, 'rank_submit');
            // scoreNote：可选字符串（≤200 字符交给 SDK 校验）。
            const scoreNote = tableFieldString(lc, t, 'scoreNote');
            // 组装请求（缺省字段不传）。
            const req: Record<string, unknown> = { score };
            if (board !== undefined) {
                req.board = board;
            }
            if (scoreNote !== undefined) {
                req.scoreNote = scoreNote;
            }
            // 发起请求。
            const id = bridge?.rankSubmit(req) ?? 0;
            // 返回记录表。
            pushTable(lc, { id });
            return 1;
        },
        // rank_list(req?) -> { id }。
        rank_list: () => {
            // 可选表。
            const t = optionalTable(lc, 1, 'rank_list');
            // 组装请求。
            const req: Record<string, unknown> = {};
            if (t !== undefined) {
                // board。
                const board = optionalIntField(lc, t, 'board', BOARD_MIN, BOARD_MAX, 'rank_list');
                if (board !== undefined) {
                    req.board = board;
                }
                // period。
                const period = readPeriod(lc, t, 'rank_list');
                if (period !== undefined) {
                    req.period = period;
                }
                // limit：正整数（上限交给 SDK / 后端）。
                const limit = optionalIntField(lc, t, 'limit', 1, 100, 'rank_list');
                if (limit !== undefined) {
                    req.limit = limit;
                }
                // withScoreNote。
                const withScoreNote = readBool(lc, t, 'withScoreNote', 'rank_list');
                if (withScoreNote !== undefined) {
                    req.withScoreNote = withScoreNote;
                }
            }
            // 发起请求（没传表就不传参数）。
            const id = bridge?.rankList(t === undefined ? undefined : req) ?? 0;
            // 返回记录表。
            pushTable(lc, { id });
            return 1;
        },
        // rank_my(req?) -> { id }。
        rank_my: () => {
            // 可选表。
            const t = optionalTable(lc, 1, 'rank_my');
            // 组装请求。
            const req: Record<string, unknown> = {};
            if (t !== undefined) {
                // board。
                const board = optionalIntField(lc, t, 'board', BOARD_MIN, BOARD_MAX, 'rank_my');
                if (board !== undefined) {
                    req.board = board;
                }
                // period。
                const period = readPeriod(lc, t, 'rank_my');
                if (period !== undefined) {
                    req.period = period;
                }
                // withScoreNote。
                const withScoreNote = readBool(lc, t, 'withScoreNote', 'rank_my');
                if (withScoreNote !== undefined) {
                    req.withScoreNote = withScoreNote;
                }
            }
            // 发起请求。
            const id = bridge?.rankMy(t === undefined ? undefined : req) ?? 0;
            // 返回记录表。
            pushTable(lc, { id });
            return 1;
        },
        // rank_clear(req?) -> { id }。
        rank_clear: () => {
            // 可选表。
            const t = optionalTable(lc, 1, 'rank_clear');
            // 请求。
            let req: Record<string, unknown> | undefined;
            if (t !== undefined) {
                // boards：可选数组，每项 1..5。
                lc.api.lua_getfield(lc.L, t, 'boards');
                // 类型。
                const bt = lc.api.lua_type(lc.L, -1);
                if (bt === 0 || bt === -1) {
                    // 缺失：不传 boards。
                    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                } else if (bt !== 5) {
                    // 不是表。
                    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                    return luaFail(lc, '[L3] rank_clear.boards 必须是整数数组');
                } else {
                    // 读数组。
                    const n = lc.api.lua_objlen(lc.L, -1);
                    const boards: number[] = [];
                    for (let i = 1; i <= n; i++) {
                        lc.api.lua_rawgeti(lc.L, -1, i);
                        if (lc.api.lua_type(lc.L, -1) !== 3) {
                            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                            return luaFail(lc, `[L3] rank_clear.boards 的第 ${i} 项必须是整数`);
                        }
                        const v = lc.api.lua_tonumber(lc.L, -1);
                        lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                        if (!Number.isInteger(v) || v < BOARD_MIN || v > BOARD_MAX) {
                            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                            return luaFail(lc, `[L3] rank_clear.boards 的第 ${i} 项必须是 ${BOARD_MIN}..${BOARD_MAX} 的整数`);
                        }
                        boards.push(v);
                    }
                    // 弹掉 boards 表。
                    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                    req = { boards };
                }
            }
            // 发起请求。
            const id = bridge?.rankClear(req) ?? 0;
            // 返回记录表。
            pushTable(lc, { id });
            return 1;
        },
        // poll() -> { results = { ... } }。
        poll: () => {
            // 取走结果（没有桥 = 空队列）。
            const results = bridge?.poll() ?? [];
            // 逐条转成字段表。
            const list: TableField[] = [];
            for (const r of results) {
                list.push(toResultTable(r));
            }
            // 压记录表。
            pushTable(lc, { results: list });
            return 1;
        },
    });
    // 把 toy 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'toy');
}

/// 把一条结果转成字段表。
///
/// 【形状（D11）】成功时 `error` 仍是表（三字段为 nil），失败时 `value` 为 nil。
function toResultTable(r: ToyResult): FieldTable {
    // 字段表。
    const out: FieldTable = {
        id: r.id,
        ok: r.ok,
    };
    // value：有才写（没有即 nil）。
    if (r.value !== undefined) {
        out.value = toField(r.value);
    }
    // error：永远是一张表（成功时三字段为 nil）。
    if (r.error !== null) {
        out.error = {
            type: r.error.type,
            code: r.error.code === null ? undefined : r.error.code,
            message: r.error.message,
        };
    } else {
        out.error = {};
    }
    // 返回。
    return out;
}
