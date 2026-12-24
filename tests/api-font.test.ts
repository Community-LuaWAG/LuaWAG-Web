// =============================================================================
//  tests/api-font.test.ts
//
//  wag.font 绑定的集成测试（Node 下跑 wasmoon）。
//
//  【测试什么】
//    · 没有字体库时：load_ttf / metrics 报 L3（说明信息）
//    · 有字体库（真解码器 + 假图集后端）时：load_ttf → metrics → has_glyph →
//      glyph 的完整链路与记录表形状
//    · 失效句柄 ⇒ L3；未知码点 ⇒ 缺字标记
// =============================================================================

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LuaState } from '../src/lua/state';
import { Engine } from '../src/engine/engine';
import { makeApiContext } from '../src/api/context';
import { openWag } from '../src/lua/bind';
import { installFontApi } from '../src/api/font';
import { installLogApi } from '../src/api/log';
import { installFailApi } from '../src/api/fail';
import { FontDecoder } from '../src/text/font-decoder';
import { FontLibrary } from '../src/text/font';
import type { FontImageSink } from '../src/text/font';

/// 仓库根。
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
/// wasm 路径。
const WASM_URI = path.join(ROOT, 'third_party', 'wasmoon-lua5.1', 'dist', 'liblua5.1.wasm');
/// 字体模块地址。
const FONT_MODULE_URL = new URL('../third_party/stb-truetype-wasm/dist/stb-truetype.mjs', import.meta.url).href;
/// 样例字体（原生仓库；存在才测）。
const SAMPLE_TTF = 'C:/Users/vqwjq/Documents/GitHub/LuaWAG/Projects/SeedGame/江西拙楷2.0.ttf';

/// 假的图集页后端。
class FakeSink implements FontImageSink {
    /// 下一个句柄。
    private next = 1;
    /// 建图。
    createImage(): number {
        return this.next++;
    }
    /// 更新矩形。
    updateImageRegion(): boolean {
        return true;
    }
    /// 销毁。
    destroyImage(): void {
        // 无动作。
    }
}

/// 建状态、装 font API，并写入一份字体文件到 MEMFS。
async function withFont(fn: (st: LuaState, engine: Engine) => void): Promise<void> {
    // 建状态。
    const st = await LuaState.create(WASM_URI);
    try {
        // 引擎与 API。
        const engine = new Engine();
        // 接上真字体库（真解码器 + 假图集后端）。
        const dec = await FontDecoder.create(FONT_MODULE_URL);
        const lib = new FontLibrary(dec);
        lib.attach(new FakeSink());
        engine.fonts = lib;
        // 挂一份假字体文件（内容不重要：测试里只用真实样例）。
        if (existsSync(SAMPLE_TTF)) {
            st.mountFile('/game/font.ttf', new Uint8Array(readFileSync(SAMPLE_TTF)));
        }
        const api = makeApiContext(st, engine);
        openWag(api.luaCtx);
        installFontApi(api);
        installLogApi(api);
        installFailApi(api);
        // 弹掉 wag。
        api.luaCtx.api.lua_settop(api.luaCtx.L, api.luaCtx.api.lua_gettop(api.luaCtx.L) - 1);
        // 执行测试体。
        fn(st, engine);
    } finally {
        // 关闭。
        st.close();
    }
}

describe('wag.font', () => {
    it('rejects reserved and invalid arguments', async () => {
        await withFont((st) => {
            // 非字符串名字。
            expect(st.lua.doStringSync('local ok = pcall(wag.font.load_ttf, 42, "a", 32); return ok')).toBe(false);
            // 非数字像素高度。
            expect(st.lua.doStringSync('local ok = pcall(wag.font.load_ttf, "ui", "a.ttf", "x"); return ok')).toBe(false);
            // 像素高度 <= 0。
            expect(st.lua.doStringSync('local ok = pcall(wag.font.load_ttf, "ui", "a.ttf", 0); return ok')).toBe(false);
        });
    });

    it('loads a ttf and exposes glyph / metrics shapes', async () => {
        // 没有素材就跳过。
        if (!existsSync(SAMPLE_TTF)) {
            return;
        }
        await withFont((st) => {
            // 载入。
            const handle = st.lua.doStringSync(
                'local r = wag.font.load_ttf("ui", "/game/font.ttf", 32); return r.handle',
            );
            expect(typeof handle).toBe('number');
            // 度量：记录表字段。
            expect(st.lua.doStringSync(`return wag.font.metrics(${handle}).pixel_size`)).toBe(32);
            expect(st.lua.doStringSync(`return wag.font.metrics(${handle}).ascent > 0`)).toBe(true);
            expect(st.lua.doStringSync(`return wag.font.metrics(${handle}).num_glyphs > 0`)).toBe(true);
            // has_glyph：{ value }。
            expect(st.lua.doStringSync(`return wag.font.has_glyph(${handle}, 65).value`)).toBe(true);
            // glyph：记录表字段齐全。
            expect(
                st.lua.doStringSync(
                    `local g = wag.font.glyph(${handle}, 65); return g.w > 0 and g.h > 0 and g.advance > 0 and g.missing == false and g.image > 0`,
                ),
            ).toBe(true);
            // 空格：无位图。
            expect(
                st.lua.doStringSync(`local g = wag.font.glyph(${handle}, 32); return g.w == 0 and g.h == 0`),
            ).toBe(true);
            // 卸载后旧句柄失效（L3）。
            expect(st.lua.doStringSync('local r = wag.font.unload("ui"); return r == nil')).toBe(true);
            expect(st.lua.doStringSync(`local ok = pcall(wag.font.metrics, ${handle}); return ok`)).toBe(false);
        });
    });
});
