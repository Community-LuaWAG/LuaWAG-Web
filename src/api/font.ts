// =============================================================================
//  src/api/font.ts
//
//  wag.font 绑定：字体载入 / 字形查询 / 度量 / 卸载。
//
//  【形状（D8 / D11）】
//    · load_ttf(name, path, pixel_size) → { handle }
//    · glyph(font, codepoint) → 字形记录表（字段见下）
//    · has_glyph(font, codepoint) → { value = bool }
//    · metrics(font) → { pixel_size, ascent, descent, line_gap, line_height,
//                       num_glyphs }
//    · unload(name) 是命令（无返回）
//    · 句柄失效 = 使用资源 ⇒ 抛 L3（决策 02 §2.5）
//
//  【与原生版的差异】原生直接返回句柄 / 布尔 / 多个数字；这里统一成记录表（D8）。
//    content 里 Lumi.Basic.font 的调用点已按 `.handle` / `.value` 适配（见《开发记录》§8）。
// =============================================================================

import type { ApiContext } from './context';
import {
    installFunctions,
    argString,
    argNumber,
    luaFail,
    typeName,
    pushTable,
} from '../lua/bind';
import type { GlyphInfo } from '../text/font';

/// 从 MEMFS 读一个文件（同步）；失败抛 Error。
function readVirtualFile(ctx: ApiContext, path: string): Uint8Array {
    // 取 wasmoon 暴露的 FS。
    const fs = (ctx.lua.api.module as unknown as {
        FS: { readFile(p: string): Uint8Array };
    }).FS;
    // 读取。
    return fs.readFile(path);
}

/// 读一个句柄参数（非负安全整数）。
function requireHandle(ctx: ApiContext, idx: number, where: string): number {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 读数字。
    const n = argNumber(lc, idx);
    // 缺失或不是数字：报错。
    if (n === undefined) {
        luaFail(lc, `[L3] ${where}: 需要数字，got ${typeName(lc, idx)}`);
    }
    // 必须是安全范围内的非负整数。
    if (!Number.isInteger(n!) || n! < 0 || n! > Number.MAX_SAFE_INTEGER) {
        luaFail(lc, `[L3] ${where}: 需要精确的非负整数句柄`);
    }
    // 返回。
    return n!;
}

/// 把一个字形转成记录表字段（字段名按语义，D8）。
function glyphTable(g: GlyphInfo): Record<string, number | boolean> {
    // 与原生字形表的字段一致（image, u, v, uw, uh, advance, bearing_x,
    // bearing_y, w, h, missing）。
    return {
        image: g.image,
        u: g.u,
        v: g.v,
        uw: g.uw,
        uh: g.uh,
        advance: g.advance,
        bearing_x: g.bearingX,
        bearing_y: g.bearingY,
        w: g.w,
        h: g.h,
        missing: g.missing,
    };
}

/// 注册 wag.font。
export function installFontApi(ctx: ApiContext): void {
    // 取 Lua 上下文与引擎。
    const lc = ctx.luaCtx;
    const eng = ctx.engine;
    // 新建 font 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册函数。
    installFunctions(lc, {
        // load_ttf(name, path, pixel_size) -> { handle }
        load_ttf: () => {
            // 名字与路径。
            const name = argString(lc, 1);
            const path = argString(lc, 2);
            if (name === undefined || name === '') {
                return luaFail(lc, '[L3] wag.font.load_ttf 的 name: 需要非空字符串');
            }
            if (path === undefined || path === '') {
                return luaFail(lc, '[L3] wag.font.load_ttf 的 path: 需要非空字符串');
            }
            // 像素高度。
            const size = argNumber(lc, 3);
            if (size === undefined) {
                return luaFail(lc, `[L3] wag.font.load_ttf 的 pixel_size: 需要数字，got ${typeName(lc, 3)}`);
            }
            if (!(size > 0)) {
                return luaFail(lc, `[L3] wag.font.load_ttf 的 pixel_size: 需要 > 0，got ${size}`);
            }
            // 字体库必须就绪。
            const fonts = eng.fonts;
            if (fonts === null) {
                return luaFail(lc, '[L3] wag.font.load_ttf：字体栅格化器不可用（启动时未提供 fontModuleUrl）');
            }
            // 读字体字节。
            let bytes: Uint8Array;
            try {
                bytes = readVirtualFile(ctx, path);
            } catch {
                return luaFail(lc, `[L3] wag.font.load_ttf 的字体文件 ${path}：文件不可读`);
            }
            // 载入（白名单 / 格式错误 ⇒ L3）。
            try {
                const handle = fonts.load(name, bytes, size);
                pushTable(lc, { handle });
                return 1;
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                return luaFail(lc, `[L3] wag.font.load_ttf 的 ${name}（${path}）：${msg}`);
            }
        },
        // glyph(font, codepoint) -> 字形记录表
        glyph: () => {
            // 字体句柄。
            const handle = requireHandle(ctx, 1, 'wag.font.glyph 的 font');
            // 码点。
            const cp = argNumber(lc, 2);
            if (cp === undefined) {
                return luaFail(lc, `[L3] wag.font.glyph 的 codepoint: 需要数字，got ${typeName(lc, 2)}`);
            }
            // 字体库必须就绪。
            const fonts = eng.fonts;
            if (fonts === null) {
                return luaFail(lc, '[L3] wag.font.glyph：字体栅格化器不可用（启动时未提供 fontModuleUrl）');
            }
            // 句柄失效：使用资源 ⇒ L3（与原生一致）。
            if (!fonts.valid(handle)) {
                return luaFail(lc, `[L3] wag.font.glyph 的 font：已失效的字体句柄（${handle}）`);
            }
            // 取字形。
            const g = fonts.glyph(handle, cp);
            // 页满（L2 条件）：返回 nil（调用方跳过这个字形）。
            if (g === null) {
                lc.api.lua_pushnil(lc.L);
                return 1;
            }
            // 返回记录表。
            pushTable(lc, glyphTable(g));
            return 1;
        },
        // has_glyph(font, codepoint) -> { value = bool }
        has_glyph: () => {
            // 字体句柄。
            const handle = requireHandle(ctx, 1, 'wag.font.has_glyph 的 font');
            // 码点。
            const cp = argNumber(lc, 2);
            if (cp === undefined) {
                return luaFail(lc, `[L3] wag.font.has_glyph 的 codepoint: 需要数字，got ${typeName(lc, 2)}`);
            }
            // 字体库必须就绪。
            const fonts = eng.fonts;
            if (fonts === null) {
                return luaFail(lc, '[L3] wag.font.has_glyph：字体栅格化器不可用（启动时未提供 fontModuleUrl）');
            }
            // 句柄失效：L3。
            if (!fonts.valid(handle)) {
                return luaFail(lc, `[L3] wag.font.has_glyph 的 font：已失效的字体句柄（${handle}）`);
            }
            // 查询并返回记录表。
            pushTable(lc, { value: fonts.hasGlyph(handle, cp) });
            return 1;
        },
        // metrics(font) -> { pixel_size, ascent, descent, line_gap, line_height, num_glyphs }
        metrics: () => {
            // 字体句柄。
            const handle = requireHandle(ctx, 1, 'wag.font.metrics 的 font');
            // 字体库必须就绪。
            const fonts = eng.fonts;
            if (fonts === null) {
                return luaFail(lc, '[L3] wag.font.metrics：字体栅格化器不可用（启动时未提供 fontModuleUrl）');
            }
            // 取度量。
            const m = fonts.metrics(handle);
            // 失效：L3。
            if (m === null) {
                return luaFail(lc, `[L3] wag.font.metrics 的 font：已失效的字体句柄（${handle}）`);
            }
            // 返回记录表（字段名与原生一致）。
            pushTable(lc, {
                pixel_size: m.pixelSize,
                ascent: m.ascent,
                descent: m.descent,
                line_gap: m.lineGap,
                line_height: m.lineHeight,
                num_glyphs: m.numGlyphs,
            });
            return 1;
        },
        // unload(name)：命令（幂等）。
        unload: () => {
            // 名字。
            const name = argString(lc, 1);
            if (name === undefined || name === '') {
                return luaFail(lc, '[L3] wag.font.unload 的 name: 需要非空字符串');
            }
            // 转给字体库。
            eng.fonts?.unload(name);
            // 命令：无返回。
            return 0;
        },
    });
    // 把 font 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'font');
}
