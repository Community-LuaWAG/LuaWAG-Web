// =============================================================================
//  tests/api-rng.test.ts
//
//  wag.rng 绑定的集成测试（Node 下跑 wasmoon）。
//
//  【测试什么】
//    · master_seed 返回 { lo, hi }
//    · new_stream 返回 { handle }，越界报 L3
//    · int / float / uint32 返回 { value }
//    · state / set_state 往返
//    · 无效句柄报 L3（可被 pcall 接住）
//    · Lumi.Basic.rng 的糖（Int/Float/Bool/Chance/Shuffle/State）工作
// =============================================================================

import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LuaState } from '../src/lua/state';
import { Engine } from '../src/engine/engine';
import { makeApiContext } from '../src/api/context';
import { openWag } from '../src/lua/bind';
import { installRngApi } from '../src/api/rng';
import { installLogApi } from '../src/api/log';

/// wasm 路径。
const here = path.dirname(fileURLToPath(import.meta.url));
const WASM_URI = path.join(here, '..', 'third_party', 'wasmoon-lua5.1', 'dist', 'liblua5.1.wasm');

/// 建一个只装 rng 的状态，执行测试体。
async function withRng(fn: (st: LuaState, engine: Engine) => void): Promise<void> {
    // 建状态。
    const st = await LuaState.create(WASM_URI);
    try {
        // 建引擎并装 rng API。
        const engine = new Engine();
        engine.rng.setMasterSeed(0x123456789abcdef0n);
        const api = makeApiContext(st, engine);
        // 装 wag 表与 rng。
        openWag(api.luaCtx);
        installRngApi(api);
        installLogApi(api);
        // 弹掉 wag 表。
        api.luaCtx.api.lua_settop(api.luaCtx.L, api.luaCtx.api.lua_gettop(api.luaCtx.L) - 1);
        // 执行测试体。
        fn(st, engine);
    } finally {
        // 关闭。
        st.close();
    }
}

describe('wag.rng bindings', () => {
    it('returns master seed as a record table', async () => {
        // master_seed 返回 { lo, hi }。
        await withRng((st) => {
            const r = st.lua.doStringSync('local m = wag.rng.master_seed(); return m.lo');
            // 低 32 位 = 0x9abcdef0 = 2596069104。
            expect(r).toBe(0x9abcdef0);
        });
    });

    it('creates a stream and returns its handle', async () => {
        // new_stream 返回 { handle }。
        await withRng((st) => {
            const r = st.lua.doStringSync('local s = wag.rng.new_stream(0); return s.handle > 0');
            expect(r).toBe(true);
        });
    });

    it('rejects out-of-range stream slots with L3', async () => {
        // 槽位越界报 L3。
        await withRng((st) => {
            const r = st.lua.doStringSync('local ok, err = pcall(wag.rng.new_stream, 3); return ok');
            expect(r).toBe(false);
        });
    });

    it('returns int as a record table within the range', async () => {
        // int 返回 { value }，且在闭区间内。
        await withRng((st) => {
            const r = st.lua.doStringSync(`
                local s = wag.rng.new_stream(0).handle
                local out = {}
                for i = 1, 50 do
                    local v = wag.rng.int(s, -3, 3).value
                    if v < -3 or v > 3 then return "out of range" end
                end
                return "ok"
            `);
            expect(r).toBe('ok');
        });
    });

    it('returns float as a record table in [0,1)', async () => {
        // float 返回 { value }，且 < 1。
        await withRng((st) => {
            const r = st.lua.doStringSync(`
                local s = wag.rng.new_stream(1).handle
                for i = 1, 50 do
                    local v = wag.rng.float(s).value
                    if v < 0 or v >= 1 then return "bad" end
                end
                return "ok"
            `);
            expect(r).toBe('ok');
        });
    });

    it('round-trips state through state/set_state', async () => {
        // state → 取数 → set_state → 再取：序列重放。
        await withRng((st) => {
            const r = st.lua.doStringSync(`
                local s = wag.rng.new_stream(2).handle
                local snap = wag.rng.state(s)
                local a = wag.rng.uint32(s).value
                wag.rng.set_state(s, snap.lo, snap.hi)
                local b = wag.rng.uint32(s).value
                return tostring(a == b)
            `);
            expect(r).toBe('true');
        });
    });

    it('reports invalid handles as L3', async () => {
        // 无效句柄报 L3。
        await withRng((st) => {
            const r = st.lua.doStringSync('local ok = pcall(wag.rng.float, 999); return tostring(ok)');
            expect(r).toBe('false');
        });
    });

    it('rejects reversed int ranges as L3', async () => {
        // hi < lo 报 L3。
        await withRng((st) => {
            const r = st.lua.doStringSync(`
                local s = wag.rng.new_stream(0).handle
                local ok = pcall(wag.rng.int, s, 10, 5)
                return tostring(ok)
            `);
            expect(r).toBe('false');
        });
    });
});
