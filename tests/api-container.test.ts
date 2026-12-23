// =============================================================================
//  tests/api-container.test.ts
//
//  wag.container 绑定的集成测试（Node 下跑 wasmoon）。
//
//  【测试什么】
//    · new_pool 返回 { pool }
//    · spawn 返回 { handle }，未知键 / 未注册类报 L3
//    · write 只改可变字段
//    · write_batch 批量回写
//    · kill / alive / 计数
//    · set_dispatcher / register_class 的顺序约束
//    · replace 先建后毁
//    · set_hit 与 collides 约束
// =============================================================================

import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LuaState } from '../src/lua/state';
import { Engine } from '../src/engine/engine';
import { makeApiContext } from '../src/api/context';
import { openWag } from '../src/lua/bind';
import { installContainerApi } from '../src/api/container';
import { installLogApi } from '../src/api/log';
import { installFailApi } from '../src/api/fail';

/// wasm 路径。
const here = path.dirname(fileURLToPath(import.meta.url));
const WASM_URI = path.join(here, '..', 'third_party', 'wasmoon-lua5.1', 'dist', 'liblua5.1.wasm');

/// 建一个装了 container 的状态，执行测试体。
async function withContainer(fn: (st: LuaState, engine: Engine) => void): Promise<void> {
    // 建状态。
    const st = await LuaState.create(WASM_URI);
    try {
        // 建引擎并装 API。
        const engine = new Engine();
        const api = makeApiContext(st, engine);
        openWag(api.luaCtx);
        installContainerApi(api);
        installLogApi(api);
        installFailApi(api);
        // 弹掉 wag 表。
        api.luaCtx.api.lua_settop(api.luaCtx.L, api.luaCtx.api.lua_gettop(api.luaCtx.L) - 1);
        // 执行测试体。
        fn(st, engine);
    } finally {
        // 关闭。
        st.close();
    }
}

/// 一段公共的 Lua 前置：装分派器、注册类 1、建池。
const PRELUDE = `
    wag.container.set_dispatcher(function(kind, h) end)
    wag.container.register_class(1, {})
    _G.pool = wag.container.new_pool("test").pool
`;

describe('wag.container bindings', () => {
    it('creates a pool and returns its id in a record table', async () => {
        // new_pool 返回 { pool }。
        await withContainer((st) => {
            const r = st.lua.doStringSync(`
                wag.container.set_dispatcher(function() end)
                local p = wag.container.new_pool("a")
                return type(p) == "table" and p.pool == 0
            `);
            expect(r).toBe(true);
        });
    });

    it('spawns a container and returns its handle', async () => {
        // spawn 返回 { handle }。
        await withContainer((st) => {
            const r = st.lua.doStringSync(`
                ${PRELUDE}
                local h = wag.container.spawn(pool, { x = 10, y = 20, class = 1 }).handle
                return h > 0 and wag.container.alive(h).value
            `);
            expect(r).toBe(true);
        });
    });

    it('rejects unknown spawn keys with L3', async () => {
        // 未知键报 L3。
        await withContainer((st) => {
            const r = st.lua.doStringSync(`
                ${PRELUDE}
                local ok = pcall(wag.container.spawn, pool, { class = 1, bogus = 1 })
                return tostring(ok)
            `);
            expect(r).toBe('false');
        });
    });

    it('rejects unregistered classes with L3', async () => {
        // 未注册类报 L3。
        await withContainer((st) => {
            const r = st.lua.doStringSync(`
                ${PRELUDE}
                local ok = pcall(wag.container.spawn, pool, { class = 999 })
                return tostring(ok)
            `);
            expect(r).toBe('false');
        });
    });

    it('writes mutable fields with write', async () => {
        // write 改位置，引擎侧读得到。
        await withContainer((st, engine) => {
            const r = st.lua.doStringSync(`
                ${PRELUDE}
                local h = wag.container.spawn(pool, { class = 1, x = 0, y = 0 }).handle
                wag.container.write(h, { x = 42, y = 7 })
                return h
            `);
            // 直接查引擎里的容器。
            const c = engine.containers.tryGet(r as number);
            expect(c).not.toBeNull();
            expect(c!.x).toBe(42);
            expect(c!.y).toBe(7);
        });
    });

    it('writes a batch through write_batch', async () => {
        // write_batch 写两行。
        await withContainer((st, engine) => {
            const r = st.lua.doStringSync(`
                ${PRELUDE}
                local h1 = wag.container.spawn(pool, { class = 1 }).handle
                local h2 = wag.container.spawn(pool, { class = 1 }).handle
                -- flat 布局：handle, x, y, vx, vy, rot, sx, sy, z, rgba, frame,
                -- blend, motion, visible, layer, vcolor, tex_alpha
                local flat = {
                    h1, 1, 2, 0, 0, 0, 1, 1, 0, 0xFFFFFFFF, 0, 0, 0, 1, 0, 0, 0,
                    h2, 3, 4, 0, 0, 0, 1, 1, 0, 0xFFFFFFFF, 0, 0, 0, 1, 0, 0, 0,
                }
                wag.container.write_batch(pool, 2, flat)
                return h1 .. "," .. h2
            `);
            // 拆出两个句柄。
            const [h1, h2] = String(r).split(',').map(Number);
            // 检查写入结果。
            expect(engine.containers.tryGet(h1)!.x).toBe(1);
            expect(engine.containers.tryGet(h1)!.y).toBe(2);
            expect(engine.containers.tryGet(h2)!.x).toBe(3);
            expect(engine.containers.tryGet(h2)!.y).toBe(4);
        });
    });

    it('kills a container and reports it dead', async () => {
        // kill 之后 alive 为 false。
        await withContainer((st) => {
            const r = st.lua.doStringSync(`
                ${PRELUDE}
                local h = wag.container.spawn(pool, { class = 1 }).handle
                wag.container.kill(h)
                return tostring(wag.container.alive(h).value)
            `);
            expect(r).toBe('false');
        });
    });

    it('counts live containers per pool and in total', async () => {
        // 计数。
        await withContainer((st) => {
            const r = st.lua.doStringSync(`
                ${PRELUDE}
                wag.container.spawn(pool, { class = 1 })
                wag.container.spawn(pool, { class = 1 })
                local a = wag.container.count_live(pool).count
                local b = wag.container.count_live_all().count
                return a .. "," .. b
            `);
            expect(r).toBe('2,2');
        });
    });

    it('requires a dispatcher before register_class', async () => {
        // 没装分派器就注册类：报 L3。
        await withContainer((st) => {
            const r = st.lua.doStringSync(`
                local ok = pcall(wag.container.register_class, 5, {})
                return tostring(ok)
            `);
            expect(r).toBe('false');
        });
    });

    it('replaces a container and invalidates the old handle', async () => {
        // replace 之后旧句柄失效、新句柄有效。
        await withContainer((st) => {
            const r = st.lua.doStringSync(`
                ${PRELUDE}
                local h = wag.container.spawn(pool, { class = 1, x = 5 }).handle
                local nh = wag.container.replace(h, { x = 6 }).handle
                return tostring(wag.container.alive(h).value) .. "," .. tostring(wag.container.alive(nh).value)
            `);
            expect(r).toBe('false,true');
        });
    });

    it('sets a hit shape on a colliding container', async () => {
        // collides=true + hit；set_hit 改判定。
        await withContainer((st) => {
            const r = st.lua.doStringSync(`
                ${PRELUDE}
                local h = wag.container.spawn(pool, {
                    class = 1,
                    collides = true,
                    hit = { kind = "rect", w = 10, h = 10 },
                }).handle
                wag.container.set_hit(h, { kind = "ellipse", rx = 4, ry = 4 })
                return tostring(h > 0)
            `);
            expect(r).toBe('true');
        });
    });

    it('rejects set_hit on a non-colliding container', async () => {
        // collides=false 的容器不能设 hit。
        await withContainer((st) => {
            const r = st.lua.doStringSync(`
                ${PRELUDE}
                local h = wag.container.spawn(pool, { class = 1 }).handle
                local ok = pcall(wag.container.set_hit, h, { kind = "point" })
                return tostring(ok)
            `);
            expect(r).toBe('false');
        });
    });
});
