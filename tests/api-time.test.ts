// =============================================================================
//  tests/api-time.test.ts
//
//  wag.time 绑定的集成测试（Node 下跑 wasmoon）。
//
//  【测试什么】
//    · D82：有渲染器时 get 读渲染器的 gameFrame()，set 调 setTimeFrame(n)
//    · 没有渲染器时退回模块内的逻辑帧号（Node 测试行为不变）
//    · set_target_fps 的取值校验（> 0；非数字 / 0 / 负数 ⇒ L3）
// =============================================================================

import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LuaState } from '../src/lua/state';
import { Engine } from '../src/engine/engine';
import { makeApiContext } from '../src/api/context';
import { openWag } from '../src/lua/bind';
import { installTimeApi, setLogicFrame } from '../src/api/time';
import type { Renderer } from '../src/gfx/renderer';

/// wasm 路径。
const here = path.dirname(fileURLToPath(import.meta.url));
const WASM_URI = path.join(here, '..', 'third_party', 'wasmoon-lua5.1', 'dist', 'liblua5.1.wasm');

/// 假的渲染器：只实现时间这一面。
class FakeTimeRenderer {
    /// 逻辑帧号（引擎每帧写）。
    public logic = 0;
    /// 偏移（set 改）。
    public offset = 0;

    /// 游戏帧号 = 逻辑帧号 − 偏移。
    gameFrame(): number {
        return this.logic - this.offset;
    }

    /// 把当前帧重新定义为游戏第 n 帧。
    setTimeFrame(n: number): void {
        this.offset = this.logic - Math.trunc(n);
    }
}

describe('wag.time', () => {
    it('reads the renderer game frame and shifts the offset on set', async () => {
        const st = await LuaState.create(WASM_URI);
        try {
            // 引擎与 API。
            const engine = new Engine();
            const api = makeApiContext(st, engine);
            openWag(api.luaCtx);
            installTimeApi(api);
            api.luaCtx.api.lua_settop(api.luaCtx.L, api.luaCtx.api.lua_gettop(api.luaCtx.L) - 1);
            // 假渲染器。
            const fake = new FakeTimeRenderer();
            engine.renderer = fake as unknown as Renderer;
            // 逻辑帧 100、偏移 0 ⇒ 游戏帧 100。
            fake.logic = 100;
            expect(st.lua.doStringSync('return wag.time.get().frame')).toBe(100);
            // set(10)：当前帧重新定义为游戏第 10 帧 ⇒ 偏移 90，游戏帧 10。
            st.lua.doStringSync('wag.time.set(10)');
            expect(fake.offset).toBe(90);
            expect(st.lua.doStringSync('return wag.time.get().frame')).toBe(10);
            // 帧号继续走：逻辑帧 105 ⇒ 游戏帧 15（u_time 跟着走）。
            fake.logic = 105;
            expect(st.lua.doStringSync('return wag.time.get().frame')).toBe(15);
        } finally {
            st.close();
        }
    });

    it('falls back to the module logic frame without a renderer', async () => {
        const st = await LuaState.create(WASM_URI);
        try {
            // 没有渲染器。
            const engine = new Engine();
            const api = makeApiContext(st, engine);
            openWag(api.luaCtx);
            installTimeApi(api);
            api.luaCtx.api.lua_settop(api.luaCtx.L, api.luaCtx.api.lua_gettop(api.luaCtx.L) - 1);
            // 帧管线写模块变量。
            setLogicFrame(42);
            expect(st.lua.doStringSync('return wag.time.get().frame')).toBe(42);
            // set 直接写模块变量（取整）。
            st.lua.doStringSync('wag.time.set(7.9)');
            expect(st.lua.doStringSync('return wag.time.get().frame')).toBe(7);
        } finally {
            st.close();
        }
    });

    it('validates set_target_fps', async () => {
        const st = await LuaState.create(WASM_URI);
        try {
            const engine = new Engine();
            const api = makeApiContext(st, engine);
            openWag(api.luaCtx);
            installTimeApi(api);
            api.luaCtx.api.lua_settop(api.luaCtx.L, api.luaCtx.api.lua_gettop(api.luaCtx.L) - 1);
            // 合法：只置请求。
            expect(st.lua.doStringSync('return pcall(wag.time.set_target_fps, 30)')).toBe(true);
            expect(engine.state.getTargetFps()).toBe(60); // 帧末才生效
            engine.state.applyPendingState();
            expect(engine.state.getTargetFps()).toBe(30);
            // 0 / 负数 / 非数字 ⇒ L3。
            expect(st.lua.doStringSync('return pcall(wag.time.set_target_fps, 0)')).toBe(false);
            expect(st.lua.doStringSync('return pcall(wag.time.set_target_fps, -1)')).toBe(false);
            expect(st.lua.doStringSync('return pcall(wag.time.set_target_fps, "x")')).toBe(false);
            expect(st.lua.doStringSync('return pcall(wag.time.set_target_fps)')).toBe(false);
        } finally {
            st.close();
        }
    });
});
