// =============================================================================
//  tests/api-draw-mesh.test.ts
//
//  wag.draw 的 draw_mesh 与绘制入口错误传播的集成测试（Node 下跑 wasmoon）。
//
//  【测试什么】
//    · draw_mesh 的签名与参数传递（image / layer / z / 顶点表）
//    · 顶点不足 3 个静默；超过 65535 在读表之前报 L3
//    · 顶点字段缺失 / color 越界 / 非表 ⇒ L3
//    · draw_vertices 的单笔上限 32（读表之前判定）
//    · 渲染器抛出的错误被绑定层转成 Lua 错误（pcall 能接住，D87）
// =============================================================================

import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LuaState } from '../src/lua/state';
import { Engine } from '../src/engine/engine';
import { makeApiContext } from '../src/api/context';
import { openWag } from '../src/lua/bind';
import { installDrawApi } from '../src/api/draw';
import type { Renderer } from '../src/gfx/renderer';

/// wasm 路径。
const here = path.dirname(fileURLToPath(import.meta.url));
const WASM_URI = path.join(here, '..', 'third_party', 'wasmoon-lua5.1', 'dist', 'liblua5.1.wasm');

/// 一次 draw_mesh 调用的记录。
interface MeshCall {
    image: number;
    layer: number;
    z: number;
    verts: Array<{ x: number; y: number; z: number; u: number; v: number; color: number }>;
}

/// 假渲染器：记录绘制调用；可选让某个入口抛错。
class FakeDrawRenderer {
    /// 收到的 draw_mesh 调用。
    public meshCalls: MeshCall[] = [];
    /// 收到的 draw_vertices 调用次数。
    public vertexCalls = 0;
    /// 是否让 drawImage 抛错（测试错误传播）。
    public failDrawImage = false;

    /// 渲染相位守卫。
    drawsAllowed(): boolean {
        return true;
    }

    /// draw_mesh。
    drawMesh(image: number, layer: number, z: number, verts: MeshCall['verts']): void {
        this.meshCalls.push({ image, layer, z, verts });
    }

    /// draw_vertices。
    drawVertices(): void {
        this.vertexCalls++;
    }

    /// draw_image（可选抛错）。
    drawImage(): void {
        if (this.failDrawImage) {
            throw new Error('[L3] draw_image 不接受自定义着色器；先 wag.draw.set_state{shader=0}');
        }
    }

    /// draw_quad（未用）。
    drawQuad(): void {
        // 无动作。
    }

    /// draw_glyphs（未用）。
    drawGlyphs(): void {
        // 无动作。
    }

    /// 容器发射（未用）。
    drawContainerQuad(): void {
        // 无动作。
    }

    /// 渲染器状态占位（draw API 只读它做 shader 校验；本文件不触发）。
    state = {} as never;
}

/// 建状态、装 draw API，并注入假渲染器。
async function withDraw(fn: (st: LuaState, fake: FakeDrawRenderer) => void): Promise<void> {
    // 建状态。
    const st = await LuaState.create(WASM_URI);
    try {
        // 引擎与 API。
        const engine = new Engine();
        const api = makeApiContext(st, engine);
        openWag(api.luaCtx);
        installDrawApi(api);
        // 弹掉 wag 表。
        api.luaCtx.api.lua_settop(api.luaCtx.L, api.luaCtx.api.lua_gettop(api.luaCtx.L) - 1);
        // 假渲染器顶替。
        const fake = new FakeDrawRenderer();
        engine.renderer = fake as unknown as Renderer;
        // 执行测试体。
        fn(st, fake);
    } finally {
        // 关闭。
        st.close();
    }
}

/// 一个合法顶点表的 Lua 字面量。
function v(x: number, y: number, z: number, u: number, vv: number, color = 0xffffffff): string {
    // 注意：颜色用十进制写，避免 Lua 5.1 十六进制字面量在负数上的歧义。
    return `{ x = ${x}, y = ${y}, z = ${z}, u = ${u}, v = ${vv}, color = ${color} }`;
}

describe('wag.draw.draw_mesh', () => {
    it('passes image, layer, z and vertices through to the renderer', async () => {
        await withDraw((st, fake) => {
            // 两个三角形 = 6 个顶点。
            const src = `wag.draw.draw_mesh(0, 7, 1.5, ${v(0, 0, 0, 0, 0)}, ${v(10, 0, 0, 10, 0)}, ${v(10, 10, 500, 10, 10)}, ${v(0, 0, 0, 0, 0)}, ${v(10, 10, 500, 10, 10)}, ${v(0, 10, 1000, 0, 10)})`;
            // 调用。
            st.lua.doStringSync(src);
            // 恰好一次。
            expect(fake.meshCalls.length).toBe(1);
            // 参数正确。
            expect(fake.meshCalls[0].image).toBe(0);
            expect(fake.meshCalls[0].layer).toBe(7);
            expect(fake.meshCalls[0].z).toBe(1.5);
            // 顶点数与顶点 z 透传。
            expect(fake.meshCalls[0].verts.length).toBe(6);
            expect(fake.meshCalls[0].verts[2].z).toBe(500);
            expect(fake.meshCalls[0].verts[5].z).toBe(1000);
        });
    });

    it('is silent with fewer than three vertices', async () => {
        await withDraw((st, fake) => {
            // 0 / 1 / 2 个顶点都静默。
            st.lua.doStringSync('wag.draw.draw_mesh(0, 0, 0)');
            st.lua.doStringSync(`wag.draw.draw_mesh(0, 0, 0, ${v(0, 0, 0, 0, 0)})`);
            st.lua.doStringSync(`wag.draw.draw_mesh(0, 0, 0, ${v(0, 0, 0, 0, 0)}, ${v(1, 0, 0, 1, 0)})`);
            // 渲染器一次都没被调。
            expect(fake.meshCalls.length).toBe(0);
        });
    });

    it('accepts more than 32 vertices (mesh limit is 65535, unlike draw_vertices)', async () => {
        await withDraw((st, fake) => {
            // 33 个顶点：draw_mesh 接受（≤65535）；draw_vertices 会因 >32 被拒。
            const args: string[] = [];
            for (let i = 0; i < 33; i++) {
                args.push(v(i, 0, 0, 0, 0));
            }
            // draw_mesh 成功，且渲染器收到 33 个顶点。
            st.lua.doStringSync(`wag.draw.draw_mesh(0, 0, 0, ${args.join(', ')})`);
            expect(fake.meshCalls.length).toBe(1);
            expect(fake.meshCalls[0].verts.length).toBe(33);
            // draw_vertices 同数量的顶点报“上限 32”，且不调渲染器。
            const r = st.lua.doStringSync(
                `local ok, err = pcall(wag.draw.draw_vertices, 0, 0, 0, ${args.join(', ')}); return tostring(ok) .. "|" .. tostring(err)`,
            ) as string;
            expect(r.startsWith('false|')).toBe(true);
            expect(r).toContain('上限 32');
            expect(fake.vertexCalls).toBe(0);
        });
    });

    it('rejects draw_vertices with more than 32 vertices before reading tables', async () => {
        await withDraw((st, fake) => {
            // 传 33 个“非表”数字：若先读表会报“必须是表”；先查上限则报“超过上限”。
            const args = new Array(33).fill('1').join(', ');
            const r = st.lua.doStringSync(
                `local ok, err = pcall(wag.draw.draw_vertices, 0, 0, 0, ${args}); return tostring(ok) .. "|" .. tostring(err)`,
            ) as string;
            // 失败，且错误提到上限 32（不是“必须是表”）。
            expect(r.startsWith('false|')).toBe(true);
            expect(r).toContain('上限 32');
            expect(r).not.toContain('必须是表');
            // 渲染器没有被调。
            expect(fake.vertexCalls).toBe(0);
        });
    });

    it('rejects missing fields, non-table vertices and out-of-range colors', async () => {
        await withDraw((st, fake) => {
            // 缺 v 字段。
            const r1 = st.lua.doStringSync(
                `return pcall(wag.draw.draw_mesh, 0, 0, 0, { x = 0, y = 0, z = 0, u = 0, color = 0xFFFFFFFF }, ${v(1, 0, 0, 0, 0)}, ${v(0, 1, 0, 0, 0)})`,
            );
            expect(r1).toBe(false);
            // 非表顶点。
            const r2 = st.lua.doStringSync(`return pcall(wag.draw.draw_mesh, 0, 0, 0, 1, 2, 3)`);
            expect(r2).toBe(false);
            // color 越界（负）。
            const r3 = st.lua.doStringSync(
                `return pcall(wag.draw.draw_mesh, 0, 0, 0, ${v(0, 0, 0, 0, 0, -1)}, ${v(1, 0, 0, 0, 0)}, ${v(0, 1, 0, 0, 0)})`,
            );
            expect(r3).toBe(false);
            // 没有任何调用被记录。
            expect(fake.meshCalls.length).toBe(0);
        });
    });

    it('rejects non-number layer/z and wrong arg counts', async () => {
        await withDraw((st) => {
            // layer 非数字。
            expect(st.lua.doStringSync(`return pcall(wag.draw.draw_mesh, 0, "x", 0)`)).toBe(false);
            // z 非数字。
            expect(st.lua.doStringSync(`return pcall(wag.draw.draw_mesh, 0, 0, "x")`)).toBe(false);
            // 参数不足（image/layer/z 缺）。
            expect(st.lua.doStringSync('return pcall(wag.draw.draw_mesh, 0, 0)')).toBe(false);
        });
    });
});

describe('draw error propagation (D87)', () => {
    it('converts renderer L3 errors into Lua errors', async () => {
        await withDraw((st, fake) => {
            // 让假渲染器的 drawImage 抛错。
            fake.failDrawImage = true;
            // pcall 应返回 false，错误文本保留 [L3] 前缀。
            const r = st.lua.doStringSync(
                'local ok, err = pcall(wag.draw.draw_image, 0, 0, 0, 0, 0, 10, 10); return tostring(ok) .. "|" .. tostring(err)',
            ) as string;
            expect(r.startsWith('false|')).toBe(true);
            expect(r).toContain('[L3]');
            expect(r).toContain('draw_image');
        });
    });
});
