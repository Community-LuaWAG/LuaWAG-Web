// =============================================================================
//  src/api/container.ts
//
//  wag.container 绑定：建池 / 生成 / 回写 / 销毁 / 计数 / 类登记。
//
//  【形状（D8 / D10）】
//    · 查询返回记录表：
//        new_pool(name) -> { pool = id }
//        spawn(pool_id, params) -> { handle = h }
//        replace(old, params) -> { handle = new_h }
//        alive(handle) -> { value = bool }
//        count_live / count_occupied / count_renderable -> { count = n }
//        count_*_all -> { count = n }
//    · 命令（无返回值）：set_dispatcher / register_class / write /
//      write_batch / kill / set_hit。
//
//  【与原生版的差异】
//    · 原生直接返回数字；这里收成记录表（D8）。
//    · 原生 spawn 满池 / 未知键等走 L3；这里同样抛 Lua error（可 pcall 接住）。
//
//  【字段校验】容器字段有范围约束（blend 0..7 等），越界报 L3，
//    不静默取模（与原生一致）。
// =============================================================================

import type { ApiContext } from './context';
import {
    installFunctions,
    argNumber,
    argString,
    luaFail,
    typeName,
    pushTable,
    tableFieldInt,
    tableFieldNum,
    tableFieldBoolean,
} from '../lua/bind';
import type { Container } from '../container/container';
import { POOL_CAPACITY, makeHandle, handleIndex, handlePool } from '../container/container';
import { ClassCallback, ClassRegistry } from '../container/pool';
import type { HitEntry } from '../container/hit';
import { HitKind } from '../container/hit';

// -----------------------------------------------------------------------------
//  spawn 允许的键
// -----------------------------------------------------------------------------

/// spawn 允许的键（结构体字段 + hit）；其余一律拒绝。
///
/// 【为什么拒绝未知键】拼错一个字母必须当场报，而不是“这个字段没生效”。
const SPAWN_KEYS = new Set([
    'x', 'y', 'vx', 'vy', 'rot', 'sx', 'sy', 'rgba', 'layer', 'z',
    'frame', 'blend', 'vcolor', 'tex_alpha', 'visible', 'motion',
    'group', 'class', 'img', 'collides', 'hit',
]);

// -----------------------------------------------------------------------------
//  小工具
// -----------------------------------------------------------------------------

/// 读一个必填的非负整数句柄。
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

/// 读一个必填的 0..2^32-1 整数（池 id）。
function requirePoolId(ctx: ApiContext, idx: number, where: string): number {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 读数字。
    const n = argNumber(lc, idx);
    // 缺失或不是数字：报错。
    if (n === undefined) {
        luaFail(lc, `[L3] ${where}: 需要数字，got ${typeName(lc, idx)}`);
    }
    // 必须是整数且在范围内。
    if (!Number.isInteger(n!) || n! < 0 || n! > 0xffffffff) {
        luaFail(lc, `[L3] ${where}: 需要 0..2^32-1 的整数`);
    }
    // 返回。
    return n!;
}

/// 读一个必填的 0..255 整数（组号）。
function requireGroup(ctx: ApiContext, idx: number, where: string): number {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 读数字。
    const n = argNumber(lc, idx);
    // 缺失或不是数字：报错。
    if (n === undefined) {
        luaFail(lc, `[L3] ${where}: 需要数字，got ${typeName(lc, idx)}`);
    }
    // 必须是整数且在范围内。
    if (!Number.isInteger(n!) || n! < 0 || n! > 255) {
        luaFail(lc, `[L3] ${where}: 需要 0..255 的整数`);
    }
    // 返回。
    return n!;
}

/// 读一个可选的组号（省略 / nil ⇒ undefined）。
function optionalGroup(ctx: ApiContext, idx: number, where: string): number | undefined {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 缺失或 nil：返回 undefined。
    const t = lc.api.lua_type(lc.L, idx);
    if (t === 0 || t === -1) {
        return undefined;
    }
    // 否则必须是 0..255 的整数。
    return requireGroup(ctx, idx, where);
}

/// 校验表里没有未知键（针对 spawn）。
function checkSpawnKeys(ctx: ApiContext, tableIdx: number): void {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 用 lua_next 遍历。
    lc.api.lua_pushnil(lc.L);
    while (lc.api.lua_next(lc.L, tableIdx) !== 0) {
        // 键必须在栈顶下面一格；必须是字符串。
        if (lc.api.lua_type(lc.L, -2) !== 4) {
            // 弹掉值再报错。
            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
            luaFail(lc, '[L3] spawn 的参数名必须是字符串');
        }
        // 读键。
        const key = lc.api.lua_tostring(lc.L, -2);
        // 未知键：报错。
        if (!SPAWN_KEYS.has(key)) {
            // 弹掉值再报错。
            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
            luaFail(lc, `[L3] spawn 不认识参数 ${key}`);
        }
        // 弹掉值，保留键给下一次 lua_next。
        lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
    }
}

/// 解析 hit 表（point / ellipse / rect）。
function parseHit(ctx: ApiContext, tableIdx: number, where: string): HitEntry {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 必须是表。
    if (lc.api.lua_type(lc.L, tableIdx) !== 5) {
        luaFail(lc, `[L3] ${where}: hit 必须是表，got ${typeName(lc, tableIdx)}`);
    }
    // 读 kind（必填字符串）。
    lc.api.lua_getfield(lc.L, tableIdx, 'kind');
    // 必须是字符串。
    if (lc.api.lua_type(lc.L, -1) !== 4) {
        // 弹掉再报错。
        lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
        luaFail(lc, `[L3] ${where}: hit.kind 必须是字符串（point / ellipse / rect）`);
    }
    // 读 kind 文本。
    const kindText = lc.api.lua_tostring(lc.L, -1);
    // 弹掉 kind。
    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
    // 结果。
    let kind: HitKind;
    let a = 0;
    let b = 0;
    // 按 kind 读尺寸。
    if (kindText === 'point') {
        // 点：a = b = 0。
        kind = HitKind.Point;
    } else if (kindText === 'ellipse') {
        // 椭圆：rx / ry。
        kind = HitKind.Ellipse;
        a = tableFieldNum(lc, tableIdx, 'rx', -1, where);
        b = tableFieldNum(lc, tableIdx, 'ry', -1, where);
        // 必须 >= 0。
        if (!(a >= 0) || !(b >= 0)) {
            luaFail(lc, `[L3] ${where}: hit.rx / hit.ry 必须是 >=0 的数`);
        }
    } else if (kindText === 'rect') {
        // 矩形：w / h。
        kind = HitKind.Rect;
        a = tableFieldNum(lc, tableIdx, 'w', -1, where);
        b = tableFieldNum(lc, tableIdx, 'h', -1, where);
        // 必须 >= 0。
        if (!(a >= 0) || !(b >= 0)) {
            luaFail(lc, `[L3] ${where}: hit.w / hit.h 必须是 >=0 的数`);
        }
    } else {
        // 未知 kind：报错。
        luaFail(lc, `[L3] ${where}: hit.kind 只能是 point / ellipse / rect，got ${kindText}`);
        // 不会到达。
        kind = HitKind.Point;
    }
    // 局部偏移（默认 0）。
    const ox = tableFieldNum(lc, tableIdx, 'ox', 0, where);
    const oy = tableFieldNum(lc, tableIdx, 'oy', 0, where);
    // 返回判定。
    return { container: 0, kind, a, b, ox, oy };
}

/// 把字段表读成容器对象（spawn / write 共用）。
function readContainerFields(ctx: ApiContext, tableIdx: number, c: Container, isSpawn: boolean, where: string): void {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 位置与速度。
    c.x = tableFieldNum(lc, tableIdx, 'x', c.x, where);
    c.y = tableFieldNum(lc, tableIdx, 'y', c.y, where);
    c.vx = tableFieldNum(lc, tableIdx, 'vx', c.vx, where);
    c.vy = tableFieldNum(lc, tableIdx, 'vy', c.vy, where);
    c.rot = tableFieldNum(lc, tableIdx, 'rot', c.rot, where);
    c.sx = tableFieldNum(lc, tableIdx, 'sx', c.sx, where);
    c.sy = tableFieldNum(lc, tableIdx, 'sy', c.sy, where);
    c.z = tableFieldNum(lc, tableIdx, 'z', c.z, where);
    // 颜色：0..0xFFFFFFFF 的整数。
    c.rgba = tableFieldInt(lc, tableIdx, 'rgba', c.rgba, 0, 0xffffffff, where);
    // 图集帧号：0..65535。
    c.frame = tableFieldInt(lc, tableIdx, 'frame', c.frame, 0, 65535, where);
    // 三个档位：blend 0..7 / vcolor 0..3 / tex_alpha 0..1。
    c.blend = tableFieldInt(lc, tableIdx, 'blend', c.blend, 0, 7, where);
    c.vcolor = tableFieldInt(lc, tableIdx, 'vcolor', c.vcolor, 0, 3, where);
    c.texAlpha = tableFieldInt(lc, tableIdx, 'tex_alpha', c.texAlpha, 0, 1, where);
    // 运动模式与组号：0..255。
    c.motion = tableFieldInt(lc, tableIdx, 'motion', c.motion, 0, 255, where);
    // 组号只在 spawn 时可设（replace 的不可变字段由调用方处理）。
    if (isSpawn) {
        c.group = tableFieldInt(lc, tableIdx, 'group', c.group, 0, 255, where);
        // 类 id：0..65535。
        c.classId = tableFieldInt(lc, tableIdx, 'class', c.classId, 0, 65535, where);
        // 图片句柄：0..0xFFFFFFFF（img 是 u32）。
        c.img = tableFieldInt(lc, tableIdx, 'img', c.img, 0, 0xffffffff, where);
        // 层（整数，默认 0）：原生 spawn 会读它。
        c.layer = tableFieldInt(lc, tableIdx, 'layer', c.layer, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, where);
        // 是否参与碰撞。
        const collides = tableFieldBoolean(lc, tableIdx, 'collides');
        c.collides = collides === true ? 1 : 0;
        // 是否可见（默认 true）。
        const visible = tableFieldBoolean(lc, tableIdx, 'visible');
        c.visible = visible === false ? 0 : 1;
    } else {
        // 可见：布尔。
        const visible = tableFieldBoolean(lc, tableIdx, 'visible');
        if (visible !== undefined) {
            c.visible = visible ? 1 : 0;
        }
    }
}

/// 注册 wag.container。
export function installContainerApi(ctx: ApiContext): void {
    // 取 Lua 上下文与容器池集合。
    const lc = ctx.luaCtx;
    const set = ctx.engine.containers;
    // 新建 container 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册函数。
    installFunctions(lc, {
        // set_dispatcher(fn | nil) —— 命令
        //
        // 【语义】安装库层分派器（唯一入口）；nil 表示清空。
        //   同一个函数重复设置是幂等的；换成另一个函数要先清空（R24.1）。
        // 【级别（D116）】参数类型不对 / 已装时换不同函数 ⇒ **L2**（记录后继续，
        //   不改变状态）；与原生 `fail_script` 一致，不是 L3。
        set_dispatcher: () => {
            // 取第 1 个参数的类型。
            const t = lc.api.lua_type(lc.L, 1);
            // nil 或缺失：清空。
            if (t === 0 || t === -1) {
                // 释放旧引用。
                if (ctx.engine.dispatcherRef !== null) {
                    lc.api.luaL_unref(lc.L, -10000, ctx.engine.dispatcherRef);
                    ctx.engine.dispatcherRef = null;
                }
                return 0;
            }
            // 必须是函数（否则 L2，不改状态）。
            if (t !== 6) {
                ctx.engine.log.warn('script', 'set_dispatcher 的参数必须是函数或 nil', ctx.now());
                return 0;
            }
            // 已安装：判断是否同一个函数。
            if (ctx.engine.dispatcherRef !== null) {
                // 取旧函数。
                lc.api.lua_rawgeti(lc.L, -10000, ctx.engine.dispatcherRef);
                // 比较（rawequal）。
                const same = lc.api.lua_rawequal(lc.L, -1, 1) !== 0;
                // 弹掉旧函数。
                lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                // 同一个：幂等返回。
                if (same) {
                    return 0;
                }
                // 不同：L2，不改变当前分派器（R24.1）。
                ctx.engine.log.warn('script', '分派器已安装；要替换请先 set_dispatcher(nil)', ctx.now());
                return 0;
            }
            // 把函数压栈再取引用。
            lc.api.lua_pushvalue(lc.L, 1);
            // 存进 registry。
            ctx.engine.dispatcherRef = lc.api.luaL_ref(lc.L, -10000);
            // 命令：无返回值。
            return 0;
        },
        // register_class(id, table) —— 命令
        //
        // 【语义】只登记“有没有回调”的存在位；函数留在库层。
        // 【级别（D116）】class id 越界 / 回调不是函数 / 重复注册 ⇒ **L2**
        //   （记录后继续，不改变已有登记）；缺分派器 ⇒ **L3**（R24.2）。
        register_class: () => {
            // 类 id 必须是 0..65535 的整数。
            const id = argNumber(lc, 1);
            // 缺失或不是数字：L2（与原生 fail_script 一致）。
            if (id === undefined) {
                ctx.engine.log.warn('script', 'register_class 的 class id 必须是数字', ctx.now());
                return 0;
            }
            // 越界或非整数：L2。
            if (!Number.isInteger(id) || id < 0 || id > 65535) {
                ctx.engine.log.warn('script', 'register_class 的 class id 必须在 0..65535', ctx.now());
                return 0;
            }
            // 第二个参数必须是表：L3（类型不合法，未生效；与原生 luaL_checktype 一致）。
            if (lc.api.lua_type(lc.L, 2) !== 5) {
                return luaFail(lc, '[L3] register_class 的第二个参数必须是表');
            }
            // 没有分派器：报错（顺序要求，R24.2）。
            if (ctx.engine.dispatcherRef === null) {
                return luaFail(lc, '[L3] register_class 的调用顺序: 先 wag.container.set_dispatcher(dispatch)');
            }
            // 回调名与位。
            const names: Array<[string, ClassCallback]> = [
                ['init', ClassCallback.Init],
                ['frame', ClassCallback.Frame],
                ['render', ClassCallback.Render],
                ['colli', ClassCallback.Colli],
                ['kill', ClassCallback.Kill],
                ['del', ClassCallback.Del],
            ];
            // 位掩码。
            let mask = 0;
            // 逐个检查回调。
            for (const [name, cb] of names) {
                // 取字段。
                lc.api.lua_getfield(lc.L, 2, name);
                // 不是 nil 也不是函数：L2（记录后不改变登记）。
                if (lc.api.lua_type(lc.L, -1) !== 0 && lc.api.lua_type(lc.L, -1) !== -1 && lc.api.lua_type(lc.L, -1) !== 6) {
                    // 弹掉字段。
                    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                    // 记 L2。
                    ctx.engine.log.warn('script', `register_class 的 ${name} 必须是函数`, ctx.now());
                    // 不登记。
                    return 0;
                }
                // 是函数：置位。
                if (lc.api.lua_type(lc.L, -1) === 6) {
                    mask |= ClassRegistry.callbackBit(cb);
                }
                // 弹掉字段。
                lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
            }
            // 已注册：L2（R24.4，不改变已有登记）。
            if (set.classRegistry().isRegistered(id)) {
                ctx.engine.log.warn('script', `类 ${id} 已注册（重复注册）`, ctx.now());
                return 0;
            }
            // 登记位掩码。
            set.classRegistry().registerClass(id, mask);
            // 命令：无返回值。
            return 0;
        },
        // new_pool(name) -> { pool = id }
        new_pool: () => {
            // 名字必须是字符串。
            const name = argString(lc, 1);
            // 缺失：报错。
            if (name === undefined) {
                return luaFail(lc, `[L3] new_pool 的 name: 需要字符串，got ${typeName(lc, 1)}`);
            }
            // 池数上限：报 L3（不是内部错误）。
            if (set.poolCount() >= 4096) {
                return luaFail(lc, '[L3] new_pool: 容器池数量已达上限 4096');
            }
            // 建池。
            const id = set.createPool(name);
            // 按 D8 返回记录表。
            pushTable(lc, { pool: id });
            // 返回一个值。
            return 1;
        },
        // spawn(pool_id, params) -> { handle = h }
        spawn: () => {
            // 池 id。
            const poolId = requirePoolId(ctx, 1, 'spawn 的 pool id');
            // 第二个参数必须是表。
            if (lc.api.lua_type(lc.L, 2) !== 5) {
                return luaFail(lc, '[L3] spawn 的第二个参数必须是表');
            }
            // 拒绝未知键。
            checkSpawnKeys(ctx, 2);
            // 池必须存在。
            if (poolId >= set.poolCount()) {
                return luaFail(lc, `[L3] spawn 的 pool id: 池 ${poolId} 不存在`);
            }
            // 默认值：与原生一致。
            const c: Container = {
                layer: 0, x: 0, y: 0, vx: 0, vy: 0, rot: 0, sx: 1, sy: 1,
                rgba: 0xffffffff, img: 0, z: 0, frame: 0, blend: 0, collides: 0,
                visible: 1, motion: 0, group: 0, classId: 0, vcolor: 0, texAlpha: 0,
            };
            // 读字段。
            readContainerFields(ctx, 2, c, true, 'spawn');
            // 类必须已注册。
            if (!set.classRegistry().isRegistered(c.classId)) {
                return luaFail(lc, `[L3] spawn 的 class: ${c.classId}（未注册）`);
            }
            // 读 hit（可选）。
            lc.api.lua_getfield(lc.L, 2, 'hit');
            // 是否给了 hit。
            let hasHit = false;
            let hit: HitEntry | null = null;
            // nil：没有 hit。
            if (lc.api.lua_type(lc.L, -1) === 0 || lc.api.lua_type(lc.L, -1) === -1) {
                // 弹掉 nil。
                lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
            } else if (lc.api.lua_type(lc.L, -1) === 5) {
                // 表：解析 hit。
                hit = parseHit(ctx, lc.api.lua_gettop(lc.L), 'spawn 的 hit');
                hasHit = true;
                // 弹掉 hit 表。
                lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
            } else {
                // 既不是 nil 也不是表：报错。
                lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                return luaFail(lc, '[L3] spawn 的 hit 必须是表或 nil');
            }
            // collides=true 但没有 hit：报错（两个问题都必须显式回答）。
            if (c.collides !== 0 && !hasHit) {
                return luaFail(lc, '[L3] collides=true 但没有 hit');
            }
            // 尝试分配（满池 ⇒ L3）。
            const pool = set.pool(poolId);
            const r = pool.tryAllocate();
            if (r === null) {
                return luaFail(lc, `[L3] spawn 的 pool id（池已满）: ${pool.fullMessage()}`);
            }
            // 写入字段。
            Object.assign(r.container, c);
            // 有 hit：写侧表。
            if (hasHit && hit !== null) {
                pool.sideTable().add(handleIndex(r.handle), hit);
            }
            // 按 D8 返回记录表。
            pushTable(lc, { handle: r.handle });
            // 返回一个值。
            return 1;
        },
        // write(handle, params) —— 命令
        //
        // 【语义】只写可变字段（不碰 img / class / group / collides）。
        write: () => {
            // 句柄。
            const h = requireHandle(ctx, 1, 'write 的 handle');
            // 第二个参数必须是表。
            if (lc.api.lua_type(lc.L, 2) !== 5) {
                return luaFail(lc, '[L3] write 的第二个参数必须是表');
            }
            // 取容器（无效句柄 ⇒ L3）。
            const c = set.tryGet(h);
            if (c === null) {
                return luaFail(lc, `[L3] write 的 handle: 句柄 ${h} 无效`);
            }
            // 读可变字段（不可变字段不读）。
            readContainerFields(ctx, 2, c, false, 'write');
            // 命令：无返回值。
            return 0;
        },
        // write_batch(pool, n, flat) —— 命令
        //
        // 【flat 布局】每对象 17 个数：
        //   handle, x, y, vx, vy, rot, sx, sy, z, rgba, frame, blend, motion,
        //   visible, layer, vcolor, tex_alpha
        write_batch: () => {
            // 池 id。
            const poolId = requirePoolId(ctx, 1, 'write_batch 的 pool id');
            // 行数。
            const n = argNumber(lc, 2);
            // 缺失或不是数字：报错。
            if (n === undefined) {
                return luaFail(lc, '[L3] write_batch 的 n 必须是数字');
            }
            // 必须是整数且非负。
            if (!Number.isInteger(n) || n < 0) {
                return luaFail(lc, '[L3] write_batch 的行数必须是非负整数');
            }
            // 第三个参数必须是表。
            if (lc.api.lua_type(lc.L, 3) !== 5) {
                return luaFail(lc, '[L3] write_batch 的第三个参数必须是表');
            }
            // 池必须存在。
            if (poolId >= set.poolCount()) {
                return luaFail(lc, `[L3] write_batch 的 pool id: 池 ${poolId} 不存在`);
            }
            // 需要的元素个数。
            const need = n * 17;
            // flat 长度不足：报错。
            const len = lc.api.lua_objlen(lc.L, 3);
            if (len < need) {
                return luaFail(lc, `[L3] write_batch：flat 长度不足（需要 ${need} 个数）`);
            }
            // 逐行读取并写入（第一趟校验、第二趟写入；这里简化为一次，先校验后写）。
            // 说明：原生分两趟保证“报错在副作用之前”；这里先解析全部行，
            //   任何一行非法都抛错，不做任何写入（同样满足“事务未生效”）。
            const rows: Array<{ c: Container; fields: number[] }> = [];
            for (let i = 0; i < n; i++) {
                // 行基址（1 基）。
                const b = i * 17 + 1;
                // 读句柄。
                lc.api.lua_rawgeti(lc.L, 3, b);
                const rawH = lc.api.lua_tonumber(lc.L, -1);
                lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                // 句柄必须是精确整数。
                if (!Number.isInteger(rawH) || rawH < 0) {
                    return luaFail(lc, '[L3] write_batch 的 handle 不是精确整数');
                }
                // 取容器（死句柄 ⇒ L3）。
                const c = set.tryGet(rawH);
                if (c === null) {
                    return luaFail(lc, `[L3] write_batch 的 handle: 句柄 ${rawH} 无效`);
                }
                // 读 16 个字段（下标 2..17）。
                const fields: number[] = [];
                for (let k = 1; k <= 16; k++) {
                    // 读一个数。
                    lc.api.lua_rawgeti(lc.L, 3, b + k);
                    const v = lc.api.lua_tonumber(lc.L, -1);
                    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                    // 记录。
                    fields.push(v);
                }
                // 校验三个档位（越界 ⇒ L3）。
                const blend = fields[10];
                const vcolor = fields[14];
                const texAlpha = fields[15];
                if (!Number.isInteger(blend) || blend < 0 || blend > 7 ||
                    !Number.isInteger(vcolor) || vcolor < 0 || vcolor > 3 ||
                    !Number.isInteger(texAlpha) || texAlpha < 0 || texAlpha > 1) {
                    return luaFail(lc, `[L3] write_batch 的 flat（三态）: 第 ${i} 行 blend=${blend} vcolor=${vcolor} tex_alpha=${texAlpha}`);
                }
                // 入列。
                rows.push({ c, fields });
            }
            // 第二趟：统一写入（此时不会失败）。
            for (const row of rows) {
                // 取字段。
                const f = row.fields;
                // 逐字段写。
                row.c.x = f[0];
                row.c.y = f[1];
                row.c.vx = f[2];
                row.c.vy = f[3];
                row.c.rot = f[4];
                row.c.sx = f[5];
                row.c.sy = f[6];
                row.c.z = f[7];
                row.c.rgba = f[8];
                row.c.frame = f[9];
                row.c.blend = f[10];
                row.c.motion = f[11];
                row.c.visible = f[12] !== 0 ? 1 : 0;
                row.c.layer = f[13];
                row.c.vcolor = f[14];
                row.c.texAlpha = f[15];
            }
            // 命令：无返回值。
            return 0;
        },
        // kill(handle) —— 命令
        kill: () => {
            // 句柄。
            const h = requireHandle(ctx, 1, 'kill 的 handle');
            // 取容器（无效 ⇒ L3）。
            const c = set.tryGet(h);
            if (c === null) {
                return luaFail(lc, `[L3] kill 的 handle: 句柄 ${h} 无效`);
            }
            // 取出所属池与下标，移掉侧表条目。
            const pool = set.pool(handlePool(h));
            const idx = handleIndex(h);
            if (pool.sideTable().find(idx) !== undefined) {
                pool.sideTable().remove(idx);
            }
            // 标记 dead（帧末回收）。
            set.kill(h);
            // 命令：无返回值。
            return 0;
        },
        // alive(handle) -> { value = bool }
        alive: () => {
            // 句柄（这里不校验精确性：非法句柄返回 false 更自然，与原生一致）。
            const n = argNumber(lc, 1);
            // 缺失或不是数字：报错。
            if (n === undefined) {
                return luaFail(lc, `[L3] alive 的参数: 需要数字，got ${typeName(lc, 1)}`);
            }
            // 精确整数才查表。
            const ok = Number.isInteger(n) && n >= 0 && set.tryGet(n) !== null;
            // 返回记录表。
            pushTable(lc, { value: ok });
            // 返回一个值。
            return 1;
        },
        // count_live(pool, group?) -> { count = n }
        count_live: () => {
            // 池 id 与可选组号。
            const poolId = requirePoolId(ctx, 1, 'count_live 的 pool');
            const group = optionalGroup(ctx, 2, 'count_live 的 group');
            // 池必须存在。
            if (poolId >= set.poolCount()) {
                return luaFail(lc, `[L3] count_live 的 pool: 池 ${poolId} 不存在`);
            }
            // 取计数。
            pushTable(lc, { count: set.countObjects(poolId, group).live });
            // 返回一个值。
            return 1;
        },
        // count_occupied(pool, group?) -> { count = n }
        count_occupied: () => {
            // 池 id 与可选组号。
            const poolId = requirePoolId(ctx, 1, 'count_occupied 的 pool');
            const group = optionalGroup(ctx, 2, 'count_occupied 的 group');
            // 池必须存在。
            if (poolId >= set.poolCount()) {
                return luaFail(lc, `[L3] count_occupied 的 pool: 池 ${poolId} 不存在`);
            }
            // 取计数。
            pushTable(lc, { count: set.countObjects(poolId, group).occupied });
            // 返回一个值。
            return 1;
        },
        // count_renderable(pool, group?) -> { count = n }
        count_renderable: () => {
            // 池 id 与可选组号。
            const poolId = requirePoolId(ctx, 1, 'count_renderable 的 pool');
            const group = optionalGroup(ctx, 2, 'count_renderable 的 group');
            // 池必须存在。
            if (poolId >= set.poolCount()) {
                return luaFail(lc, `[L3] count_renderable 的 pool: 池 ${poolId} 不存在`);
            }
            // 取计数。
            pushTable(lc, { count: set.countObjects(poolId, group).renderable });
            // 返回一个值。
            return 1;
        },
        // count_live_all(group?) -> { count = n }
        count_live_all: () => {
            // 可选组号。
            const group = optionalGroup(ctx, 1, 'count_live_all 的 group');
            // 取计数。
            pushTable(lc, { count: set.countObjectsAll(group).live });
            // 返回一个值。
            return 1;
        },
        // count_occupied_all(group?) -> { count = n }
        count_occupied_all: () => {
            // 可选组号。
            const group = optionalGroup(ctx, 1, 'count_occupied_all 的 group');
            // 取计数。
            pushTable(lc, { count: set.countObjectsAll(group).occupied });
            // 返回一个值。
            return 1;
        },
        // count_renderable_all(group?) -> { count = n }
        count_renderable_all: () => {
            // 可选组号。
            const group = optionalGroup(ctx, 1, 'count_renderable_all 的 group');
            // 取计数。
            pushTable(lc, { count: set.countObjectsAll(group).renderable });
            // 返回一个值。
            return 1;
        },
        // set_hit(handle, hit) —— 命令
        set_hit: () => {
            // 句柄。
            const h = requireHandle(ctx, 1, 'set_hit 的 handle');
            // 第二个参数必须是表。
            if (lc.api.lua_type(lc.L, 2) !== 5) {
                return luaFail(lc, '[L3] set_hit 的第二个参数必须是表');
            }
            // 取容器（无效 ⇒ L3）。
            const c = set.tryGet(h);
            if (c === null) {
                return luaFail(lc, `[L3] set_hit 的 handle: 句柄 ${h} 无效`);
            }
            // collides=false 不能设 hit（与原生一致）。
            if (c.collides === 0) {
                return luaFail(lc, '[L3] collides=false 的容器不能设 hit');
            }
            // 解析 hit。
            const hit = parseHit(ctx, 2, 'set_hit 的 hit');
            // 写侧表（有则更新，无则新增）。
            const pool = set.pool(handlePool(h));
            const idx = handleIndex(h);
            if (pool.sideTable().find(idx) !== undefined) {
                pool.sideTable().update(idx, hit);
            } else {
                pool.sideTable().add(idx, hit);
            }
            // 命令：无返回值。
            return 0;
        },
        // replace(old_handle, params) -> { handle = new_h }
        //
        // 【语义】先建后毁；旧句柄立即失效；不可变字段拒绝。
        replace: () => {
            // 旧句柄。
            const oldH = requireHandle(ctx, 1, 'replace 的 old_handle');
            // 第二个参数必须是表。
            if (lc.api.lua_type(lc.L, 2) !== 5) {
                return luaFail(lc, '[L3] replace 的第二个参数必须是表');
            }
            // 旧容器必须有效。
            const oldC = set.tryGet(oldH);
            if (oldC === null) {
                return luaFail(lc, `[L3] replace 的 old_handle: 句柄 ${oldH} 无效`);
            }
            // 不可变字段：出现就拒绝（L2：只记录，不改任何东西）。
            for (const key of ['class', 'group', 'collides']) {
                // 取字段。
                lc.api.lua_getfield(lc.L, 2, key);
                // 存在（非 nil）：记录并拒绝。
                const present = lc.api.lua_type(lc.L, -1) !== 0 && lc.api.lua_type(lc.L, -1) !== -1;
                // 弹掉字段。
                lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                if (present) {
                    // 记 L2 日志（不抛；与原生 fail_script 一致）。
                    ctx.engine.log.warn('script', `replace 不接受 ${key}（创建后不可变）`, ctx.now());
                    // 按原生：记录后继续（不改变任何东西）——这里直接返回。
                    return 0;
                }
            }
            // 新容器：拷贝旧字段。
            const nc: Container = { ...oldC };
            // 读可变字段（不可变字段不读）。
            readContainerFields(ctx, 2, nc, false, 'replace');
            // 换图：img 在 replace 里可改（原生 read_container_img）。
            const newImg = tableFieldInt(lc, 2, 'img', nc.img, 0, 0xffffffff, 'replace');
            nc.img = newImg;
            // 换图后 frame 越界 ⇒ 回落 0（与原生一致；无帧表信息时保持）。
            // 找旧容器所在池。
            const oldPool = set.pool(handlePool(oldH));
            // 池必须存在。
            if (oldPool === undefined) {
                return luaFail(lc, '[L3] replace 的 old_handle: 池不存在');
            }
            // 读新 hit（可选）。
            lc.api.lua_getfield(lc.L, 2, 'hit');
            // 是否给了 hit。
            let newHit: HitEntry | null = null;
            if (lc.api.lua_type(lc.L, -1) === 5) {
                // 表：解析 hit。
                newHit = parseHit(ctx, lc.api.lua_gettop(lc.L), 'replace 的 hit');
            } else if (lc.api.lua_type(lc.L, -1) !== 0 && lc.api.lua_type(lc.L, -1) !== -1) {
                // 既不是 nil 也不是表：报错。
                lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                return luaFail(lc, '[L3] replace 的 hit 必须是表或 nil');
            }
            // 弹掉 hit 字段。
            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
            // collides=false 但给了 hit：L2（记录、不改）。
            if (nc.collides === 0 && newHit !== null) {
                ctx.engine.log.warn('script', 'replace：collides=false 的容器不能给 hit', ctx.now());
                return 0;
            }
            // 取旧判定（若旧容器 collides 且有侧表条目）。
            const oldIdx = handleIndex(oldH);
            const oldHit = oldPool.sideTable().find(oldIdx);
            // collides=true 但没有旧判定也没有新 hit：内部不变量被破坏。
            if (nc.collides !== 0 && newHit === null && oldHit === undefined) {
                return luaFail(lc, '[L3] replace：collides=true 但旧容器没有判定条目');
            }
            // 先建：尝试分配（满池 ⇒ L3，旧容器不丢）。
            const r = oldPool.tryAllocate();
            if (r === null) {
                return luaFail(lc, `[L3] replace 的 old_handle: ${oldPool.fullMessage()}`);
            }
            // 写入新容器。
            Object.assign(r.container, nc);
            // 碰撞条目：新条目先加，旧条目随旧容器移除（与原生一致）。
            if (nc.collides !== 0) {
                // 用新 hit；没给就沿用旧判定。
                const useHit = newHit ?? oldHit!;
                oldPool.sideTable().add(handleIndex(r.handle), { ...useHit });
            }
            if (oldHit !== undefined) {
                oldPool.sideTable().remove(oldIdx);
            }
            // 后毁：旧句柄立即失效。
            set.kill(oldH);
            // 按 D8 返回记录表。
            pushTable(lc, { handle: r.handle });
            // 返回一个值。
            return 1;
        },
    });
    // 把 container 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'container');
    // 说明：POOL_CAPACITY / makeHandle 预留（编译期常量与句柄工具）。
    void POOL_CAPACITY;
    void makeHandle;
}
