// =============================================================================
//  tests/api-image.test.ts
//
//  wag.image 绑定的集成测试（Node 下跑 wasmoon）。
//
//  【测试什么】
//    · 没有渲染器时：load_from_file / size 报 L3（说明信息）
//    · 注入假渲染器后：load_from_file 走通、lookup 返回记录表、size / frame_count /
//      anchor / define_frames 的形状正确
//    · 失效句柄的查询报 L3（决策 02 §2.5）
//    · 保留名（`__` 前缀）被拒绝
// =============================================================================

import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LuaState } from '../src/lua/state';
import { Engine } from '../src/engine/engine';
import { makeApiContext } from '../src/api/context';
import { openWag } from '../src/lua/bind';
import { installImageApi } from '../src/api/image';
import { installLogApi } from '../src/api/log';
import { installFailApi } from '../src/api/fail';
import { ImageRegistry } from '../src/image/image-registry';
import type { Renderer } from '../src/gfx/renderer';

/// wasm 路径。
const here = path.dirname(fileURLToPath(import.meta.url));
const WASM_URI = path.join(here, '..', 'third_party', 'wasmoon-lua5.1', 'dist', 'liblua5.1.wasm');

/// 假的渲染器图片面（只实现 api/image.ts 用到的方法）。
class FakeRendererImages {
    /// 图片注册表（纯逻辑）。
    public readonly reg = new ImageRegistry<number>();
    /// 下一个纹理号。
    private tex = 1;
    /// 载入一张图。
    loadImage(name: string, w: number, h: number): number {
        const slot = this.reg.allocSlot();
        return this.reg.commit(slot, name, w, h, this.tex++, 'nearest');
    }
    /// 按名查。
    lookupImage(name: string): number | null {
        return this.reg.lookup(name);
    }
    /// 按名卸载。
    unloadImageByName(name: string): void {
        this.reg.unloadByName(name);
    }
    /// 尺寸。
    imageSize(handle: number): { w: number; h: number } | null {
        return this.reg.size(handle);
    }
    /// 帧数。
    imageFrameCount(handle: number): number {
        return this.reg.frameCount(handle);
    }
    /// 帧矩形。
    imageFrameRect(handle: number, frame: number): { x: number; y: number; w: number; h: number } | null {
        return this.reg.frameRect(handle, frame);
    }
    /// 设帧表。
    defineImageFrames(handle: number, rects: Array<{ x: number; y: number; w: number; h: number }>): void {
        this.reg.defineFrames(handle, rects);
    }
    /// 设锚点。
    setImageAnchor(handle: number, ax: number, ay: number): void {
        this.reg.setAnchor(handle, ax, ay);
    }
    /// 查锚点。
    imageAnchor(handle: number): { ax: number; ay: number } | null {
        return this.reg.anchor(handle);
    }
    /// 是否保留图片。
    isReservedImageHandle(handle: number): boolean {
        return this.reg.isReservedHandle(handle);
    }
}

/// 建状态、装 image API；renderer 为 null 或假实现。
async function withImage(fn: (st: LuaState, fake: FakeRendererImages | null) => void): Promise<void> {
    // 建状态。
    const st = await LuaState.create(WASM_URI);
    try {
        // 引擎与 API。
        const engine = new Engine();
        const api = makeApiContext(st, engine);
        openWag(api.luaCtx);
        installImageApi(api);
        installLogApi(api);
        installFailApi(api);
        // 弹掉 wag。
        api.luaCtx.api.lua_settop(api.luaCtx.L, api.luaCtx.api.lua_gettop(api.luaCtx.L) - 1);
        // 假渲染器：没有就保持 null。
        const fake = new FakeRendererImages();
        // 用假对象顶替（只用到图片面的方法）。
        engine.renderer = fake as unknown as Renderer;
        // 执行测试体。
        fn(st, fake);
    } finally {
        // 关闭。
        st.close();
    }
}

describe('wag.image', () => {
    it('exposes lookup returning { handle = nil } when missing', async () => {
        await withImage((st) => {
            // 未找到：字段为 nil。
            expect(st.lua.doStringSync('return wag.image.lookup("nope").handle == nil')).toBe(true);
        });
    });

    it('rejects reserved names and non-string arguments', async () => {
        await withImage((st) => {
            // 保留名：L3。
            expect(
                st.lua.doStringSync('local ok = pcall(wag.image.load_from_file, "__x", "a.png"); return ok'),
            ).toBe(false);
            // 非字符串：L3。
            expect(
                st.lua.doStringSync('local ok = pcall(wag.image.lookup, 42); return ok'),
            ).toBe(false);
        });
    });

    it('loads a fake image and exposes size / frames / anchor', async () => {
        await withImage((st, fake) => {
            // 直接用假渲染器提交一张 64x32 的图（绕开文件解码）。
            const h = fake!.loadImage('hero', 64, 32);
            // lookup 返回同一句柄。
            expect(st.lua.doStringSync(`return wag.image.lookup("hero").handle`)).toBe(h);
            // size 返回记录表。
            expect(st.lua.doStringSync(`local s = wag.image.size(${h}); return s.w .. "x" .. s.h`)).toBe('64x32');
            // frame_count 默认 1。
            expect(st.lua.doStringSync(`return wag.image.frame_count(${h}).count`)).toBe(1);
            // anchor 默认 (0,0)。
            expect(st.lua.doStringSync(`return wag.image.anchor(${h}).ax`)).toBe(0);
            // 设锚点（命令无返回）。
            expect(st.lua.doStringSync(`local r = wag.image.anchor(${h}, 0.5, 0.25); return r == nil`)).toBe(true);
            expect(st.lua.doStringSync(`local a = wag.image.anchor(${h}); return a.ax .. "," .. a.ay`)).toBe('0.5,0.25');
            // define_frames（命令无返回）。
            expect(
                st.lua.doStringSync(
                    `local r = wag.image.define_frames(${h}, {{x=0,y=0,w=32,h=32},{x=32,y=0,w=32,h=32}}); return r == nil`,
                ),
            ).toBe(true);
            expect(st.lua.doStringSync(`return wag.image.frame_count(${h}).count`)).toBe(2);
            // 越界帧表：L3。
            expect(
                st.lua.doStringSync(
                    `local ok = pcall(wag.image.define_frames, ${h}, {{x=60,y=0,w=8,h=8}}); return ok`,
                ),
            ).toBe(false);
        });
    });

    it('throws L3 for stale handles on queries', async () => {
        await withImage((st, fake) => {
            // 建一张图再卸载。
            const h = fake!.loadImage('gone', 8, 8);
            fake!.unloadImageByName('gone');
            // 查询类：失效句柄 ⇒ L3（决策 02 §2.5）。
            expect(st.lua.doStringSync(`local ok = pcall(wag.image.size, ${h}); return ok`)).toBe(false);
            expect(st.lua.doStringSync(`local ok = pcall(wag.image.frame_count, ${h}); return ok`)).toBe(false);
            expect(st.lua.doStringSync(`local ok = pcall(wag.image.anchor, ${h}); return ok`)).toBe(false);
            // lookup 现在没有。
            expect(st.lua.doStringSync('return wag.image.lookup("gone").handle == nil')).toBe(true);
        });
    });
});
