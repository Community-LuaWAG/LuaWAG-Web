// =============================================================================
//  src/api/draw.ts
//
//  wag.draw 绑定：draw_image / draw_vertices / draw_quad / emit_containers /
//  load_shader / unload_shader / set_state / capture_snapshot。
//
//  【最小骨架范围】
//    · draw_image / draw_vertices：已接（走渲染器的收集）
//    · draw_quad：最小骨架先按 draw_vertices 的糖实现（四个点）
//    · capture_snapshot：置快照请求（D45）
//    · emit_containers / load_shader / unload_shader / set_state：先做空壳或最小实现
//
//  【形状】
//    · 绘制命令无返回值（D10）；
//    · 快照请求是命令。
// =============================================================================

import type { ApiContext } from './context';
import {
    installFunctions,
    argNumber,
    argString,
    luaFail,
    typeName,
    pushValue,
} from '../lua/bind';
import type { Vertex } from '../gfx/renderer';

/// 读一个顶点表（字段 x,y,z,u,v,color 都是数字）。
function readVertex(ctx: ApiContext, tableIdx: number, index: number): Vertex {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 必须是表。
    if (lc.api.lua_type(lc.L, tableIdx) !== 5) {
        luaFail(lc, `[L3] draw_vertices 的第 ${index} 个顶点必须是表，got ${typeName(lc, tableIdx)}`);
    }
    // 读字段的辅助。
    const num = (field: string): number => {
        // 取字段。
        lc.api.lua_getfield(lc.L, tableIdx, field);
        // 必须是数字。
        if (lc.api.lua_type(lc.L, -1) !== 3) {
            // 弹掉字段再报错。
            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
            return luaFail(lc, `[L3] draw_vertices 的第 ${index} 个顶点缺少数字字段 ${field}`) as number;
        }
        // 取值。
        const v = lc.api.lua_tonumber(lc.L, -1);
        // 弹掉字段。
        lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
        // 返回。
        return v;
    };
    // 读六个字段。
    const x = num('x');
    const y = num('y');
    const z = num('z');
    const u = num('u');
    const v = num('v');
    const color = num('color');
    // 返回顶点。
    return { x, y, z, u, v, color };
}

/// 注册 wag.draw。
export function installDrawApi(ctx: ApiContext): void {
    // 取 Lua 上下文与引擎。
    const lc = ctx.luaCtx;
    const eng = ctx.engine;
    // 新建 draw 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册函数。
    installFunctions(lc, {
        // draw_image(image, layer, z, x, y, w, h [, u, v, w, h])
        draw_image: () => {
            // 相位守卫。
            if (!eng.renderer?.drawsAllowed()) {
                return luaFail(lc, '[L3] draw_image 在渲染相位之外被调用');
            }
            // 七个数字参数。
            const image = argNumber(lc, 1);
            const layer = argNumber(lc, 2);
            const z = argNumber(lc, 3);
            const x = argNumber(lc, 4);
            const y = argNumber(lc, 5);
            const w = argNumber(lc, 6);
            const h = argNumber(lc, 7);
            // 缺参数或非数字：报错。
            if (image === undefined || layer === undefined || z === undefined || x === undefined || y === undefined || w === undefined || h === undefined) {
                return luaFail(lc, '[L3] draw_image 的参数必须是数字');
            }
            // 取图矩形：要么四个都给、要么一个都不给。
            const top = lc.api.lua_gettop(lc.L);
            let src: { u: number; v: number; w: number; h: number } | undefined;
            if (top > 7) {
                // 多出的参数必须恰好四个。
                if (top !== 11) {
                    return luaFail(lc, '[L3] draw_image 的取图矩形要么四个都给、要么一个都不给');
                }
                // 读四个数字。
                const su = argNumber(lc, 8);
                const sv = argNumber(lc, 9);
                const sw = argNumber(lc, 10);
                const sh = argNumber(lc, 11);
                if (su === undefined || sv === undefined || sw === undefined || sh === undefined) {
                    return luaFail(lc, '[L3] draw_image 的取图矩形必须是数字');
                }
                // 组装。
                src = { u: su, v: sv, w: sw, h: sh };
            }
            // 收集绘制。
            eng.renderer?.drawImage(image, Math.trunc(layer), z, x, y, w, h, src);
            // 命令。
            return 0;
        },
        // draw_vertices(image, layer, z, v1, v2, ...)
        draw_vertices: () => {
            // 相位守卫。
            if (!eng.renderer?.drawsAllowed()) {
                return luaFail(lc, '[L3] draw_vertices 在渲染相位之外被调用');
            }
            // 前三个参数。
            const image = argNumber(lc, 1);
            const layer = argNumber(lc, 2);
            const z = argNumber(lc, 3);
            if (image === undefined || layer === undefined || z === undefined) {
                return luaFail(lc, '[L3] draw_vertices 的前三个参数必须是数字');
            }
            // 顶点个数 = 参数总数 - 3。
            const top = lc.api.lua_gettop(lc.L);
            const count = top - 3;
            // 不足 3 个顶点：静默。
            if (count < 3) {
                return 0;
            }
            // 逐个读顶点。
            const verts: Vertex[] = [];
            for (let i = 0; i < count; i++) {
                verts.push(readVertex(ctx, 4 + i, i + 1));
            }
            // 收集（扇形）。
            eng.renderer?.drawVertices(image, Math.trunc(layer), z, verts, true);
            // 命令。
            return 0;
        },
        // draw_quad(image, layer, z, x1, y1, z1, ... x4, y4, z4)
        // 恰好 12 个数字：四个任意点 + 整张图的 UV。
        draw_quad: () => {
            // 相位守卫。
            if (!eng.renderer?.drawsAllowed()) {
                return luaFail(lc, '[L3] draw_quad 在渲染相位之外被调用');
            }
            // 前三个参数：图片句柄 / 层 / z。
            const image = argNumber(lc, 1);
            const layer = argNumber(lc, 2);
            const z = argNumber(lc, 3);
            if (image === undefined || layer === undefined || z === undefined) {
                return luaFail(lc, '[L3] draw_quad 的前三个参数必须是数字');
            }
            // 剩余参数必须恰好 12 个。
            const top = lc.api.lua_gettop(lc.L);
            if (top - 3 !== 12) {
                return luaFail(lc, `[L3] draw_quad 需要 12 个数字（x1,y1,z1 … x4,y4,z4），got ${top - 3} 个参数`);
            }
            // 读十二个数字。
            const pts: number[] = [];
            for (let k = 0; k < 12; k++) {
                const v = argNumber(lc, 4 + k);
                if (v === undefined) {
                    return luaFail(lc, `[L3] draw_quad 的第 ${k + 1} 个数必须是数字`);
                }
                pts.push(v);
            }
            // 交给渲染器收集（内部查图片有效性）。
            try {
                eng.renderer?.drawQuad(image, Math.trunc(layer), z, pts);
            } catch (e) {
                // 失效句柄等：转成 Lua 错误（L3）。
                return luaFail(lc, e instanceof Error ? e.message : String(e));
            }
            // 命令。
            return 0;
        },
        // draw_glyphs(image, layer, z, flat)
        // 每图元 9 个数：x, y, w, h, u, v, uw, uh, color。
        draw_glyphs: () => {
            // 相位守卫。
            if (!eng.renderer?.drawsAllowed()) {
                return luaFail(lc, '[L3] draw_glyphs 在渲染相位之外被调用');
            }
            // 前三个参数。
            const image = argNumber(lc, 1);
            const layer = argNumber(lc, 2);
            const z = argNumber(lc, 3);
            if (image === undefined || layer === undefined || z === undefined) {
                return luaFail(lc, '[L3] draw_glyphs 的前三个参数必须是数字');
            }
            // 第四个参数必须是数组表。
            if (lc.api.lua_type(lc.L, 4) !== 5) {
                return luaFail(lc, `[L3] draw_glyphs 的第 4 个参数必须是数组，got ${typeName(lc, 4)}`);
            }
            // 数组长度。
            const n = lc.api.lua_objlen(lc.L, 4);
            // 长度必须是 9 的倍数（空数组合法：什么都不画）。
            if (n % 9 !== 0) {
                return luaFail(lc, `[L3] draw_glyphs 的数组长度必须是 9 的倍数（每图元 x,y,w,h,u,v,uw,uh,color），got ${n}`);
            }
            // 逐个读出。
            const flat: number[] = [];
            for (let i = 1; i <= n; i++) {
                // 取第 i 个元素。
                lc.api.lua_rawgeti(lc.L, 4, i);
                // 必须是数字。
                if (lc.api.lua_type(lc.L, -1) !== 3) {
                    const tn = lc.api.lua_typename(lc.L, lc.api.lua_type(lc.L, -1));
                    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                    return luaFail(lc, `[L3] draw_glyphs 的第 ${i} 个数必须是数字，got ${tn}`);
                }
                // 读数字并弹掉。
                const v = lc.api.lua_tonumber(lc.L, -1);
                lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                // 每 9 个的最后一个 = 颜色（0xAARRGGBB），必须落在 uint32 范围。
                if (i % 9 === 0 && !(v >= 0 && v <= 4294967295)) {
                    return luaFail(lc, `[L3] draw_glyphs 的第 ${i / 9} 个图元的 color 超出 ARGB 范围 [0, 4294967295]，got ${v}`);
                }
                // 收集。
                flat.push(v);
            }
            // 交给渲染器收集。
            try {
                eng.renderer?.drawGlyphs(image, Math.trunc(layer), z, flat);
            } catch (e) {
                // 失效句柄 / 长度问题：转成 Lua 错误（L3）。
                return luaFail(lc, e instanceof Error ? e.message : String(e));
            }
            // 命令。
            return 0;
        },
        // emit_containers()：把存活且可见的容器发射成四边形。
        //
        // 【语义（与原生一致）】
        //   · 遍历所有池的存活容器；
        //   · visible=0 或 img=0 的跳过；
        //   · 位置/缩放/旋转/颜色/层/z 来自容器字段；
        //   · 坐标在收集时按逻辑→窗口变换。
        emit_containers: () => {
            // 相位守卫。
            if (!eng.renderer?.drawsAllowed()) {
                return luaFail(lc, '[L3] emit_containers 在渲染相位之外被调用');
            }
            // 遍历所有池。
            for (let p = 0; p < eng.containers.poolCount(); p++) {
                // 取池。
                const pool = eng.containers.pool(p);
                // 遍历存活容器。
                pool.forEachLive((c) => {
                    // 不可见或无贴图：跳过。
                    if (c.visible === 0 || c.img === 0) {
                        return;
                    }
                    // 收集四边形（带帧号；越界由渲染器报 L3）。
                    eng.renderer?.drawContainerQuad(c.img, c.x, c.y, c.sx, c.sy, c.rot, c.layer, c.z, c.rgba, c.frame);
                });
            }
            // 命令：无返回值。
            return 0;
        },
        // load_shader(name, path)：最小骨架先不实现（自定义着色器在后续）。
        load_shader: () => {
            // 返回 0（表示失败？不 —— 原版返回句柄；这里明确报错，避免静默）。
            return luaFail(lc, '[L3] draw.load_shader 尚未在 Web 端实现');
        },
        // unload_shader(name)：空壳。
        unload_shader: () => {
            // 静默跳过。
            return 0;
        },
        // set_state(table)：最小骨架先只接受空表。
        set_state: () => {
            // 只接受表参数。
            if (lc.api.lua_type(lc.L, 1) !== 5) {
                return luaFail(lc, '[L3] draw.set_state: 需要表');
            }
            // 静默跳过（状态在后续接）。
            return 0;
        },
        // capture_snapshot()：请求快照（D45）。
        capture_snapshot: () => {
            // 置请求；present 之后捕获。
            eng.renderer?.requestSnapshot();
            // 命令。
            return 0;
        },
    });
    // 把 draw 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'draw');
    // 说明：argString/pushValue 预留。
    void argString;
    void pushValue;
}
