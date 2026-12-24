// =============================================================================
//  tests/api-draw-state.test.ts
//
//  wag.draw 的绘制状态与自定义着色器绑定的集成测试（Node 下跑 wasmoon）。
//
//  【测试什么】
//    · set_state / get_state / reset_state 的形状与错误路径
//    · 没有渲染器时：set_state / get_state / reset_state / load_shader 报 L3
//    · 假渲染器上的 load_shader / unload_shader：读 MEMFS、句柄、失效检查
//    · shader_params 的 1..4 读数（缺字段补 0）
//    · 未知键 / 未知名字 / 大小写错误 / 非字符串一律 L3
//
//  【为什么用假渲染器】状态规则与着色器登记表是纯逻辑；真实 GL 编译
//    放到浏览器冒烟里验。这里只验“绑定层把什么交给渲染器”。
// =============================================================================

import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LuaState } from '../src/lua/state';
import { Engine } from '../src/engine/engine';
import { makeApiContext } from '../src/api/context';
import { openWag } from '../src/lua/bind';
import { installDrawApi } from '../src/api/draw';
import { installLogApi } from '../src/api/log';
import { installFailApi } from '../src/api/fail';
import { DrawState } from '../src/gfx/draw-state';
import { ShaderRegistry } from '../src/gfx/shader-registry';
import type { Renderer } from '../src/gfx/renderer';

/// wasm 路径。
const here = path.dirname(fileURLToPath(import.meta.url));
const WASM_URI = path.join(here, '..', 'third_party', 'wasmoon-lua5.1', 'dist', 'liblua5.1.wasm');

/// 假的渲染器：只实现绘制状态与着色器登记这两面。
///
/// 【为什么不用真 Renderer】真渲染器要 WebGL 上下文；Node 里没有。
class FakeRenderer {
    /// 状态（直接复用真状态类）。
    public readonly state = new DrawState();
    /// 着色器登记表（程序用数字占位）。
    public readonly shaders = new ShaderRegistry<number, null>();
    /// 下一个假程序号。
    private nextProgram = 1;
    /// 加载过的源码（按名）。
    public readonly sources = new Map<string, string>();
    /// 卸载过的名字。
    public readonly unloaded: string[] = [];

    /// 加载：把源码记下来并登记一个假程序。
    loadShader(name: string, source: string): number {
        // 同名覆盖：先卸载。
        this.unloadShader(name);
        // 记源码。
        this.sources.set(name, source);
        // 分配并提交。
        const slot = this.shaders.allocSlot();
        return this.shaders.commit(slot, name, this.nextProgram++, source, null);
    }

    /// 卸载。
    unloadShader(name: string): void {
        // 记名字。
        this.unloaded.push(name);
        // 登记表卸载。
        this.shaders.unloadByName(name);
    }

    /// 句柄是否有效。
    isValidShaderHandle(handle: number): boolean {
        return this.shaders.isValid(handle);
    }

    /// 渲染器是否就绪（给相位守卫用）。
    drawsAllowed(): boolean {
        return false;
    }
}

/// 建状态、装 draw API，并挂一份片元到 MEMFS。
async function withDraw(fn: (st: LuaState, fake: FakeRenderer) => void): Promise<void> {
    // 建状态。
    const st = await LuaState.create(WASM_URI);
    try {
        // 引擎与 API。
        const engine = new Engine();
        const api = makeApiContext(st, engine);
        openWag(api.luaCtx);
        installDrawApi(api);
        installLogApi(api);
        installFailApi(api);
        // 弹掉 wag 表。
        api.luaCtx.api.lua_settop(api.luaCtx.L, api.luaCtx.api.lua_gettop(api.luaCtx.L) - 1);
        // 假渲染器顶替。
        const fake = new FakeRenderer();
        engine.renderer = fake as unknown as Renderer;
        // 挂一份片元（load_shader 从 MEMFS 读）。
        st.mountFile('/game/shaders/test.fs', '#version 330 core\nout vec4 frag_color;\nvoid main(){frag_color=vec4(1.0);}\n');
        // 执行测试体。
        fn(st, fake);
    } finally {
        // 关闭。
        st.close();
    }
}

describe('wag.draw.set_state', () => {
    it('sets blend / texture_alpha / vertex_color and reports them via get_state', async () => {
        await withDraw((st) => {
            // 设三维。
            st.lua.doStringSync('wag.draw.set_state { blend = "Add", texture_alpha = "Replace", vertex_color = "Alphablend" }');
            // get_state 逐字段核对。
            expect(st.lua.doStringSync('return wag.draw.get_state().blend')).toBe('Add');
            expect(st.lua.doStringSync('return wag.draw.get_state().texture_alpha')).toBe('Replace');
            expect(st.lua.doStringSync('return wag.draw.get_state().vertex_color')).toBe('Alphablend');
            // 没设过的维不出现（字段为 nil）。
            expect(st.lua.doStringSync('return wag.draw.get_state().fog == nil')).toBe(true);
        });
    });

    it('is sticky and reset_state clears only the named dimension', async () => {
        await withDraw((st) => {
            // 设两维。
            st.lua.doStringSync('wag.draw.set_state { blend = "Add", vertex_color = "Add" }');
            // 只清 blend。
            st.lua.doStringSync('wag.draw.reset_state("blend")');
            // blend 回“未设置”（字段为 nil），vertex_color 仍在。
            expect(st.lua.doStringSync('return wag.draw.get_state().blend == nil')).toBe(true);
            expect(st.lua.doStringSync('return wag.draw.get_state().vertex_color')).toBe('Add');
            // 无参清全部。
            st.lua.doStringSync('wag.draw.reset_state()');
            expect(st.lua.doStringSync('return next(wag.draw.get_state()) == nil')).toBe(true);
        });
    });

    it('handles fog false and fog tables', async () => {
        await withDraw((st) => {
            // 显式关闭：get_state 不出现 fog（原生条件）。
            st.lua.doStringSync('wag.draw.set_state { fog = false }');
            expect(st.lua.doStringSync('return wag.draw.get_state().fog == nil')).toBe(true);
            // 打开并给全字段。
            st.lua.doStringSync('wag.draw.set_state { fog = { color = 0x112233, near = 10, far = 20, strength = 0.5 } }');
            expect(st.lua.doStringSync('return wag.draw.get_state().fog.color')).toBe(0x112233);
            expect(st.lua.doStringSync('return wag.draw.get_state().fog.near')).toBe(10);
            expect(st.lua.doStringSync('return wag.draw.get_state().fog.far')).toBe(20);
            expect(st.lua.doStringSync('return wag.draw.get_state().fog.strength')).toBe(0.5);
            // 只给 near：其余字段用默认（黑 / 1000 / 1）。
            st.lua.doStringSync('wag.draw.set_state { fog = { near = 5 } }');
            expect(st.lua.doStringSync('return wag.draw.get_state().fog.color')).toBe(0);
            expect(st.lua.doStringSync('return wag.draw.get_state().fog.far')).toBe(1000);
            expect(st.lua.doStringSync('return wag.draw.get_state().fog.strength')).toBe(1);
            // 布尔写法构造全新默认值（原生 fog_state f{}）：先设一组参数，
            //   再 fog = false，再 fog = true ⇒ 参数回到默认（黑 / 0 / 1000 / 1）。
            st.lua.doStringSync('wag.draw.set_state { fog = { color = 0x112233, near = 10, far = 20, strength = 0.5 } }');
            st.lua.doStringSync('wag.draw.set_state { fog = false }');
            st.lua.doStringSync('wag.draw.set_state { fog = true }');
            expect(st.lua.doStringSync('return wag.draw.get_state().fog.color')).toBe(0);
            expect(st.lua.doStringSync('return wag.draw.get_state().fog.near')).toBe(0);
            expect(st.lua.doStringSync('return wag.draw.get_state().fog.far')).toBe(1000);
            expect(st.lua.doStringSync('return wag.draw.get_state().fog.strength')).toBe(1);
        });
    });

    it('rejects unknown keys, unknown names and wrong types with L3', async () => {
        await withDraw((st) => {
            // 未知键。
            expect(st.lua.doStringSync('return pcall(wag.draw.set_state, { nope = 1 })')).toBe(false);
            // 未知混合名。
            expect(st.lua.doStringSync('return pcall(wag.draw.set_state, { blend = "Add2" })')).toBe(false);
            // 大小写错误。
            expect(st.lua.doStringSync('return pcall(wag.draw.set_state, { blend = "add" })')).toBe(false);
            // 非字符串 blend。
            expect(st.lua.doStringSync('return pcall(wag.draw.set_state, { blend = 1 })')).toBe(false);
            // 非表参数。
            expect(st.lua.doStringSync('return pcall(wag.draw.set_state, 1)')).toBe(false);
            // fog 类型错误。
            expect(st.lua.doStringSync('return pcall(wag.draw.set_state, { fog = "x" })')).toBe(false);
            // reset_state 未知名字。
            expect(st.lua.doStringSync('return pcall(wag.draw.reset_state, "nope")')).toBe(false);
            // shader 不在 reset_state 名单里（D81）。
            expect(st.lua.doStringSync('return pcall(wag.draw.reset_state, "shader")')).toBe(false);
            // 非表 shader_params。
            expect(st.lua.doStringSync('return pcall(wag.draw.set_state, { shader_params = 1 })')).toBe(false);
        });
    });

    it('fails with L3 when the renderer is missing', async () => {
        // 单独建一个不注入渲染器的状态。
        const st = await LuaState.create(WASM_URI);
        try {
            const engine = new Engine();
            const api = makeApiContext(st, engine);
            openWag(api.luaCtx);
            installDrawApi(api);
            api.luaCtx.api.lua_settop(api.luaCtx.L, api.luaCtx.api.lua_gettop(api.luaCtx.L) - 1);
            // 四个函数都报 L3。
            expect(st.lua.doStringSync('return pcall(wag.draw.set_state, {})')).toBe(false);
            expect(st.lua.doStringSync('return pcall(wag.draw.get_state)')).toBe(false);
            expect(st.lua.doStringSync('return pcall(wag.draw.reset_state)')).toBe(false);
            expect(st.lua.doStringSync('return pcall(wag.draw.load_shader, "a", "/x")')).toBe(false);
        } finally {
            st.close();
        }
    });
});

describe('wag.draw shader state', () => {
    it('accepts a valid handle, clears it with 0, and rejects stale handles', async () => {
        await withDraw((st, fake) => {
            // 加载一份着色器。
            const h = st.lua.doStringSync('return wag.draw.load_shader("bg", "/game/shaders/test.fs").handle') as number;
            // 句柄是正整数。
            expect(h).toBeGreaterThan(0);
            // 设进状态。
            st.lua.doStringSync(`wag.draw.set_state { shader = ${h} }`);
            expect(fake.state.getShader()).toEqual({ set: true, value: h });
            // 0 清掉。
            st.lua.doStringSync('wag.draw.set_state { shader = 0 }');
            expect(fake.state.getShader().set).toBe(false);
            // 注意：Lua 表里放不下 nil ⇒ `{ shader = nil }` 是空表，
            //   清状态必须写 0（这里顺便钉住“空表不改变状态”这条语义）。
            st.lua.doStringSync(`wag.draw.set_state { shader = ${h} }`);
            st.lua.doStringSync('wag.draw.set_state { shader = nil }');
            expect(fake.state.getShader()).toEqual({ set: true, value: h });
            // 卸载后旧句柄失效 ⇒ set_state 报 L3。
            st.lua.doStringSync('wag.draw.unload_shader("bg")');
            expect(st.lua.doStringSync(`return pcall(wag.draw.set_state, { shader = ${h} })`)).toBe(false);
            // 非法句柄（负数 / 小数 / 非整数）⇒ L3。
            expect(st.lua.doStringSync('return pcall(wag.draw.set_state, { shader = -1 })')).toBe(false);
            expect(st.lua.doStringSync('return pcall(wag.draw.set_state, { shader = 1.5 })')).toBe(false);
            expect(st.lua.doStringSync('return pcall(wag.draw.set_state, { shader = "x" })')).toBe(false);
        });
    });

    it('stores shader_params 1..4 with missing entries as zero', async () => {
        await withDraw((st, fake) => {
            // 只给两个数。
            st.lua.doStringSync('wag.draw.set_state { shader_params = { 0.5, 0.25 } }');
            // 1..2 有值，3..4 补 0。
            expect(fake.state.getShaderParams()).toEqual({ set: true, value: [0.5, 0.25, 0, 0] });
            // 多给的忽略；非数字的元素补 0。
            st.lua.doStringSync('wag.draw.set_state { shader_params = { 1, "x", 3, 4, 5 } }');
            expect(fake.state.getShaderParams()).toEqual({ set: true, value: [1, 0, 3, 4] });
        });
    });

    it('loads the fragment from MEMFS and passes its text through', async () => {
        await withDraw((st, fake) => {
            // 加载。
            st.lua.doStringSync('wag.draw.load_shader("bg", "/game/shaders/test.fs")');
            // 源码被读到并原样交给渲染器。
            expect(fake.sources.get('bg')).toContain('#version 330 core');
            expect(fake.sources.get('bg')).toContain('frag_color=vec4(1.0)');
            // 读不到的文件 ⇒ L3。
            expect(st.lua.doStringSync('return pcall(wag.draw.load_shader, "missing", "/game/nope.fs")')).toBe(false);
            // 参数类型错误 ⇒ L3。
            expect(st.lua.doStringSync('return pcall(wag.draw.load_shader, 1, "/game/shaders/test.fs")')).toBe(false);
            expect(st.lua.doStringSync('return pcall(wag.draw.load_shader, "bg")')).toBe(false);
            // 同名覆盖：再加载一次 ⇒ 登记表里仍只有一个活动项。
            st.lua.doStringSync('wag.draw.load_shader("bg", "/game/shaders/test.fs")');
            expect(fake.shaders.count()).toBe(1);
        });
    });

    it('unload_shader is idempotent and validates its argument', async () => {
        await withDraw((st, fake) => {
            // 卸载不存在的东西不算错。
            expect(st.lua.doStringSync('return pcall(wag.draw.unload_shader, "nope")')).toBe(true);
            // 参数类型错误 ⇒ L3。
            expect(st.lua.doStringSync('return pcall(wag.draw.unload_shader, 1)')).toBe(false);
            expect(st.lua.doStringSync('return pcall(wag.draw.unload_shader)')).toBe(false);
            // 加载后卸载：登记表清空。
            st.lua.doStringSync('wag.draw.load_shader("bg", "/game/shaders/test.fs")');
            st.lua.doStringSync('wag.draw.unload_shader("bg")');
            expect(fake.shaders.count()).toBe(0);
        });
    });
});
