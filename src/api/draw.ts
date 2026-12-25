// =============================================================================
//  src/api/draw.ts
//
//  wag.draw 绑定：draw_image / draw_vertices / draw_quad / draw_glyphs /
//  emit_containers / load_shader / unload_shader / set_state / get_state /
//  reset_state / capture_snapshot。
//
//  【绘制状态（D76）】set_state 的键：blend / texture_alpha / vertex_color /
//    fog / shader / shader_params；未知键一律 L3，不静默忽略。
//    get_state 只返回已显式设置的维（原生如此）；reset_state 只清四维。
//
//  【自定义着色器（D78 / D79）】load_shader(name, path) 从 MEMFS 读片元文本，
//    返回 { handle }（D8）；unload_shader(name) 是命令。
//
//  【形状】
//    · 绘制命令无返回值（D10）；
//    · 快照请求是命令；
//    · load_shader 是“产生句柄”的查询类 ⇒ 返回记录表（D8）。
// =============================================================================

import type { ApiContext } from './context';
import {
    installFunctions,
    argNumber,
    argString,
    luaFail,
    typeName,
    pushTable,
} from '../lua/bind';
import type { Vertex } from '../gfx/renderer';
import {
    blendCatalog,
    texAlphaCatalog,
    vertexColorCatalog,
    parseBlendState,
    parseTexAlpha,
    parseVertexColor,
} from '../gfx/draw-state';
import type { FogState } from '../gfx/draw-state';
import { SHAPE_VERTEX_LIMIT, MESH_VERTEX_LIMIT } from '../gfx/vertex-validate';

/// 从 MEMFS 读一个文本文件（同步）；失败抛 Error。
function readVirtualText(ctx: ApiContext, path: string): string {
    // 取 wasmoon 暴露的 FS。
    const fs = (ctx.lua.api.module as unknown as {
        FS: { readFile(p: string): Uint8Array };
    }).FS;
    // 读取字节。
    const bytes = fs.readFile(path);
    // 按 UTF-8 解码（片元是文本；wasmoon 的 readFile 给的是 Uint8Array）。
    return new TextDecoder('utf-8').decode(bytes);
}

/// 读一个顶点表（字段 x,y,z,u,v,color 都是数字）。
///
/// @param what 入口名（draw_vertices / draw_mesh），用于错误文本。
/// @param tableIdx 顶点表在栈上的绝对下标。
/// @param index 第几个顶点（1 基）。
function readVertex(ctx: ApiContext, what: string, tableIdx: number, index: number): Vertex {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 必须是表。
    if (lc.api.lua_type(lc.L, tableIdx) !== 5) {
        luaFail(lc, `[L3] ${what} 的第 ${index} 个顶点必须是表，got ${typeName(lc, tableIdx)}`);
    }
    // 读字段的辅助。
    const num = (field: string): number => {
        // 取字段。
        lc.api.lua_getfield(lc.L, tableIdx, field);
        // 必须是数字。
        if (lc.api.lua_type(lc.L, -1) !== 3) {
            // 弹掉字段再报错。
            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
            return luaFail(lc, `[L3] ${what} 的第 ${index} 个顶点缺少数字字段 ${field}`) as number;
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
    // 颜色必须落在 ARGB 范围 [0, 2^32-1]（原生在绑定层查，D85）。
    if (!(color >= 0 && color <= 4294967295)) {
        return luaFail(lc, `[L3] ${what} 的第 ${index} 个顶点的 color 超出 ARGB 范围 [0, 4294967295]，got ${color}`) as unknown as Vertex;
    }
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
            // 收集绘制（渲染器的校验错误必须转成 Lua 错误，D87）。
            try {
                eng.renderer?.drawImage(image, Math.trunc(layer), z, x, y, w, h, src);
            } catch (e) {
                // 渲染器抛出的 [L3] 错误：交给 pcall 接住。
                return luaFail(lc, e instanceof Error ? e.message : String(e));
            }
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
            // 上限：单笔 ≤ 32（读任何顶点表之前先查，D85）。
            if (count > SHAPE_VERTEX_LIMIT) {
                return luaFail(lc, `[L3] draw_vertices 的单笔图元顶点数是 ${count}，超过上限 ${SHAPE_VERTEX_LIMIT}（溢出报错，不自动拆分 —— 批边界由调用方决定）`);
            }
            // 不足 3 个顶点：静默。
            if (count < 3) {
                return 0;
            }
            // 逐个读顶点。
            const verts: Vertex[] = [];
            for (let i = 0; i < count; i++) {
                verts.push(readVertex(ctx, 'draw_vertices', 4 + i, i + 1));
            }
            // 收集（扇形；渲染器校验错误转 Lua 错误，D87）。
            try {
                eng.renderer?.drawVertices(image, Math.trunc(layer), z, verts, true);
            } catch (e) {
                return luaFail(lc, e instanceof Error ? e.message : String(e));
            }
            // 命令。
            return 0;
        },
        // draw_mesh(image, layer, z, v1, v2, ...) —— 三角形列表（D84）
        draw_mesh: () => {
            // 相位守卫。
            if (!eng.renderer?.drawsAllowed()) {
                return luaFail(lc, '[L3] draw_mesh 在渲染相位之外被调用');
            }
            // 前三个参数：图片 / 层 / z。
            const image = argNumber(lc, 1);
            const layer = argNumber(lc, 2);
            const z = argNumber(lc, 3);
            if (image === undefined || layer === undefined || z === undefined) {
                return luaFail(lc, '[L3] draw_mesh 的前三个参数必须是数字');
            }
            // 顶点个数 = 参数总数 - 3。
            const top = lc.api.lua_gettop(lc.L);
            const count = top - 3;
            // 上限：≤ 65535（读任何顶点表之前先查）。
            if (count > MESH_VERTEX_LIMIT) {
                return luaFail(lc, `[L3] draw_mesh 的顶点个数是 ${count}，超过上限 ${MESH_VERTEX_LIMIT}（= 2^16 - 1；超限报错，不静默截断）`);
            }
            // 不足 3 个顶点：静默（与原生一致，先于读表）。
            if (count < 3) {
                return 0;
            }
            // 逐个读顶点（65535 个表；读进 TS 数组，事务性：全部读完才交给渲染器）。
            const verts: Vertex[] = [];
            for (let i = 0; i < count; i++) {
                verts.push(readVertex(ctx, 'draw_mesh', 4 + i, i + 1));
            }
            // 交给渲染器收集（三角形列表；顶点 z 透传；拒绝着色器状态）。
            try {
                eng.renderer?.drawMesh(image, Math.trunc(layer), z, verts);
            } catch (e) {
                return luaFail(lc, e instanceof Error ? e.message : String(e));
            }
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
            // 遍历所有池（渲染器错误必须转成 Lua 错误，D87）。
            try {
                for (let p = 0; p < eng.containers.poolCount(); p++) {
                    // 取池。
                    const pool = eng.containers.pool(p);
                    // 遍历存活容器。
                    pool.forEachLive((c) => {
                        // 不可见或无贴图：跳过。
                        if (c.visible === 0 || c.img === 0) {
                            return;
                        }
                        // 收集四边形（带帧号与容器自己的三维绘制状态；R27）。
                        eng.renderer?.drawContainerQuad(
                            c.img,
                            c.x,
                            c.y,
                            c.sx,
                            c.sy,
                            c.rot,
                            c.layer,
                            c.z,
                            c.rgba,
                            c.frame,
                            c.blend,
                            c.vcolor,
                            c.texAlpha,
                        );
                    });
                }
            } catch (e) {
                return luaFail(lc, e instanceof Error ? e.message : String(e));
            }
            // 命令：无返回值。
            return 0;
        },
        // load_shader(name, path) -> { handle }（D78 / D79 / D8）
        load_shader: () => {
            // 两个必填字符串。
            const name = argString(lc, 1);
            const path = argString(lc, 2);
            // 缺参数或类型不对：L3。
            if (name === undefined || name === '') {
                return luaFail(lc, '[L3] wag.draw.load_shader 的 name: 需要非空字符串');
            }
            if (path === undefined || path === '') {
                return luaFail(lc, '[L3] wag.draw.load_shader 的 path: 需要非空字符串');
            }
            // 渲染器必须就绪（片元编译要 GL）。
            if (eng.renderer === null) {
                return luaFail(lc, '[L3] wag.draw.load_shader：渲染器尚未创建');
            }
            // 从 MEMFS 读片元文本（读不到 ⇒ L3）。
            let source: string;
            try {
                source = readVirtualText(ctx, path);
            } catch {
                return luaFail(lc, `[L3] wag.draw.load_shader 的 ${name}（${path}）：文件不可读`);
            }
            // 编译并登记（失败 / 槽满 ⇒ L3）。
            try {
                const handle = eng.renderer.loadShader(name, source);
                // 按 D8 返回记录表。
                pushTable(lc, { handle });
                return 1;
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                // 消息可能已带 [L3] 前缀；统一以 [L3] 开头。
                return luaFail(lc, msg.startsWith('[L3]') ? msg : `[L3] wag.draw.load_shader 的 ${name}：${msg}`);
            }
        },
        // unload_shader(name)：命令（幂等；帧末回收程序）
        unload_shader: () => {
            // 名字。
            const name = argString(lc, 1);
            // 类型不对：L3。
            if (name === undefined || name === '') {
                return luaFail(lc, '[L3] wag.draw.unload_shader 的 name: 需要非空字符串');
            }
            // 渲染器必须就绪。
            if (eng.renderer === null) {
                return luaFail(lc, '[L3] wag.draw.unload_shader：渲染器尚未创建');
            }
            // 卸载（退役队列满 ⇒ L3）。
            try {
                eng.renderer.unloadShader(name);
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                return luaFail(lc, msg.startsWith('[L3]') ? msg : `[L3] wag.draw.unload_shader 的 ${name}：${msg}`);
            }
            // 命令：无返回值。
            return 0;
        },
        // set_state(table)：六维绘制状态（D76）
        set_state: () => {
            // 必须是表参数。
            if (lc.api.lua_type(lc.L, 1) !== 5) {
                return luaFail(lc, `[L3] wag.draw.set_state 的参数必须是表，got ${typeName(lc, 1)}`);
            }
            // 渲染器必须就绪（状态住在渲染器上）。
            if (eng.renderer === null) {
                return luaFail(lc, '[L3] wag.draw.set_state：渲染器尚未创建');
            }
            // 状态对象。
            const st = eng.renderer.state;
            // 用 lua_next 遍历表的键值。
            lc.api.lua_pushnil(lc.L);
            while (lc.api.lua_next(lc.L, 1) !== 0) {
                // 键必须在栈顶下面一格；必须是字符串。
                if (lc.api.lua_type(lc.L, -2) !== 4) {
                    // 弹掉键值再报错。
                    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                    return luaFail(lc, '[L3] wag.draw.set_state 的键必须是字符串');
                }
                // 读键名。
                const key = lc.api.lua_tostring(lc.L, -2);
                // 按维分派。
                switch (key) {
                    // blend：8 档名字（大小写敏感）。
                    case 'blend': {
                        // 必须是字符串。
                        if (lc.api.lua_type(lc.L, -1) !== 4) {
                            const tn = typeName(lc, -1);
                            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                            return luaFail(lc, `[L3] wag.draw.set_state 的 blend 必须是字符串，got ${tn}（8 种：${blendCatalog()}）`);
                        }
                        // 取名字并解析。
                        const name = lc.api.lua_tostring(lc.L, -1);
                        const idx = parseBlendState(name);
                        // 不认识：报错并列出合法值。
                        if (idx === null) {
                            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                            return luaFail(lc, `[L3] wag.draw.set_state 的 blend 不认识 ${name}；合法值（大小写敏感）：${blendCatalog()}`);
                        }
                        // 写入状态。
                        st.setBlend(idx);
                        break;
                    }
                    // texture_alpha：2 档名字。
                    case 'texture_alpha': {
                        // 必须是字符串。
                        if (lc.api.lua_type(lc.L, -1) !== 4) {
                            const tn = typeName(lc, -1);
                            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                            return luaFail(lc, `[L3] wag.draw.set_state 的 texture_alpha 必须是字符串，got ${tn}（2 种：${texAlphaCatalog()}）`);
                        }
                        // 取名字并解析。
                        const name = lc.api.lua_tostring(lc.L, -1);
                        const idx = parseTexAlpha(name);
                        // 不认识：报错。
                        if (idx === null) {
                            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                            return luaFail(lc, `[L3] wag.draw.set_state 的 texture_alpha 不认识 ${name}；合法值（大小写敏感）：${texAlphaCatalog()}`);
                        }
                        // 写入状态。
                        st.setTexAlpha(idx);
                        break;
                    }
                    // vertex_color：4 档名字。
                    case 'vertex_color': {
                        // 必须是字符串。
                        if (lc.api.lua_type(lc.L, -1) !== 4) {
                            const tn = typeName(lc, -1);
                            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                            return luaFail(lc, `[L3] wag.draw.set_state 的 vertex_color 必须是字符串，got ${tn}（4 种：${vertexColorCatalog()}）`);
                        }
                        // 取名字并解析。
                        const name = lc.api.lua_tostring(lc.L, -1);
                        const idx = parseVertexColor(name);
                        // 不认识：报错。
                        if (idx === null) {
                            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                            return luaFail(lc, `[L3] wag.draw.set_state 的 vertex_color 不认识 ${name}；合法值（大小写敏感）：${vertexColorCatalog()}`);
                        }
                        // 写入状态。
                        st.setVertexColor(idx);
                        break;
                    }
                    // shader：句柄或 0 / nil（0 或 nil = 回到内建变体）。
                    case 'shader': {
                        // 栈顶值的类型。
                        const t = lc.api.lua_type(lc.L, -1);
                        // nil：清除。
                        //
                        // 【注意】Lua 表里放不下 nil：`{ shader = nil }` 实际是空表，
                        //   这个分支只在“表被别的方式改出 nil 槽位”时才可能到（防御）。
                        //   脚本清状态请写 `shader = 0`。
                        if (t === 0 || t === -1) {
                            st.resetShader();
                            break;
                        }
                        // 非数字：报错。
                        if (t !== 3) {
                            const tn = typeName(lc, -1);
                            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                            return luaFail(lc, `[L3] wag.draw.set_state 的 shader 必须是句柄或 nil，got ${tn}`);
                        }
                        // 读句柄。
                        const raw = lc.api.lua_tonumber(lc.L, -1);
                        // 0：清除（回到内建变体）。
                        if (raw === 0) {
                            st.resetShader();
                            break;
                        }
                        // 必须是非负整数（句柄在 Lua 里是 number）。
                        if (!Number.isFinite(raw) || raw < 1 || raw > 4294967295 || Math.floor(raw) !== raw) {
                            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                            return luaFail(lc, `[L3] wag.draw.set_state 的 shader 不是合法句柄（got shader=${raw}）；需要一个正整数句柄，或 0/nil 表示内建变体`);
                        }
                        // 必须仍有效（失效 ⇒ L3，绝不静默回退到内建变体）。
                        if (!eng.renderer.isValidShaderHandle(raw)) {
                            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                            return luaFail(lc, `[L3] wag.draw.set_state 的 shader 使用失效的着色器句柄（handle=${raw}）；需要一个仍有效的 load_shader 句柄（0/nil = 内建）`);
                        }
                        // 写入状态。
                        st.setShader(raw);
                        break;
                    }
                    // shader_params：4 个浮点的数组。
                    case 'shader_params': {
                        // 必须是表。
                        if (lc.api.lua_type(lc.L, -1) !== 5) {
                            const tn = typeName(lc, -1);
                            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                            return luaFail(lc, `[L3] wag.draw.set_state 的 shader_params 必须是表，got ${tn}`);
                        }
                        // 读 1..4 四个元素（缺的或非数字的补 0，与原生一致）。
                        const p: [number, number, number, number] = [0, 0, 0, 0];
                        // 记表在栈上的绝对下标（-1 在 lua_rawgeti 之后会变）。
                        const tblIdx = lc.api.lua_gettop(lc.L);
                        for (let k = 1; k <= 4; k++) {
                            lc.api.lua_rawgeti(lc.L, tblIdx, k);
                            if (lc.api.lua_type(lc.L, -1) === 3) {
                                p[k - 1] = lc.api.lua_tonumber(lc.L, -1);
                            }
                            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                        }
                        // 写入状态。
                        st.setShaderParams(p);
                        break;
                    }
                    // fog：false 或 { color, near, far, strength }。
                    case 'fog': {
                        // 栈顶值的类型。
                        const t = lc.api.lua_type(lc.L, -1);
                        // 布尔：enabled 位。
                        if (t === 1) {
                            const on = lc.api.lua_toboolean(lc.L, -1) !== 0;
                            // 【与原版一致】布尔写法构造一份**全新默认值**的雾，
                            //   只改 enabled（原生 `fog_state f{}; f.enabled = ...`）。
                            //   所以 `fog = false` 会把 color/near/far/strength 一并
                            //   重置为默认；之后再 `fog = true` 是黑雾 0..1000。
                            const f: FogState = { enabled: on, color: 0x000000, nearZ: 0, farZ: 1000, strength: 1 };
                            st.setFog(f);
                            break;
                        }
                        // 非表：报错。
                        if (t !== 5) {
                            const tn = typeName(lc, -1);
                            lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                            return luaFail(lc, `[L3] wag.draw.set_state 的 fog 必须是表或布尔，got ${tn}（表字段：color / near / far / strength）`);
                        }
                        // 表在栈上的绝对下标。
                        const tblIdx = lc.api.lua_gettop(lc.L);
                        // 从默认值起（缺省：黑、0、1000、1）。
                        const f: FogState = { enabled: true, color: 0x000000, nearZ: 0, farZ: 1000, strength: 1 };
                        // color（ARGB 整数，只用 RGB）。
                        lc.api.lua_getfield(lc.L, tblIdx, 'color');
                        if (lc.api.lua_type(lc.L, -1) === 3) {
                            f.color = Math.trunc(lc.api.lua_tonumber(lc.L, -1)) >>> 0;
                        }
                        lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                        // near。
                        lc.api.lua_getfield(lc.L, tblIdx, 'near');
                        if (lc.api.lua_type(lc.L, -1) === 3) {
                            f.nearZ = lc.api.lua_tonumber(lc.L, -1);
                        }
                        lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                        // far。
                        lc.api.lua_getfield(lc.L, tblIdx, 'far');
                        if (lc.api.lua_type(lc.L, -1) === 3) {
                            f.farZ = lc.api.lua_tonumber(lc.L, -1);
                        }
                        lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                        // strength。
                        lc.api.lua_getfield(lc.L, tblIdx, 'strength');
                        if (lc.api.lua_type(lc.L, -1) === 3) {
                            f.strength = lc.api.lua_tonumber(lc.L, -1);
                        }
                        lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                        // 写入状态。
                        st.setFog(f);
                        break;
                    }
                    // 未知键：报错并列出支持的键。
                    default: {
                        lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 2);
                        return luaFail(
                            lc,
                            `[L3] wag.draw.set_state 不认识的键 ${key}；当前支持 blend（8 种：${blendCatalog()}）/ texture_alpha（2 种：${texAlphaCatalog()}）/ vertex_color（4 种：${vertexColorCatalog()}）/ fog（表或布尔）/ shader / shader_params`,
                        );
                    }
                }
                // 弹掉值，保留键给下一次 lua_next。
                lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
            }
            // 命令：无返回值。
            return 0;
        },
        // get_state() -> { blend?, texture_alpha?, vertex_color?, fog? }（D81）
        get_state: () => {
            // 渲染器必须就绪。
            if (eng.renderer === null) {
                return luaFail(lc, '[L3] wag.draw.get_state：渲染器尚未创建');
            }
            // 取已设置维的描述（未设置的维不出现）。
            const d = eng.renderer.state.describe();
            // 新建表并逐字段写入（字段缺席即 nil，符合 D11）。
            lc.api.lua_createtable(lc.L, 0, 4);
            // blend。
            if (d.blend !== undefined) {
                lc.api.lua_pushstring(lc.L, d.blend);
                lc.api.lua_setfield(lc.L, -2, 'blend');
            }
            // texture_alpha。
            if (d.texture_alpha !== undefined) {
                lc.api.lua_pushstring(lc.L, d.texture_alpha);
                lc.api.lua_setfield(lc.L, -2, 'texture_alpha');
            }
            // vertex_color。
            if (d.vertex_color !== undefined) {
                lc.api.lua_pushstring(lc.L, d.vertex_color);
                lc.api.lua_setfield(lc.L, -2, 'vertex_color');
            }
            // fog（仅启用时出现）。
            if (d.fog !== undefined) {
                pushTable(lc, {
                    color: d.fog.color,
                    near: d.fog.near,
                    far: d.fog.far,
                    strength: d.fog.strength,
                });
                lc.api.lua_setfield(lc.L, -2, 'fog');
            }
            // 返回一个值。
            return 1;
        },
        // reset_state([name])：无参清四维；给名字只清那一维（D81）
        reset_state: () => {
            // 渲染器必须就绪。
            if (eng.renderer === null) {
                return luaFail(lc, '[L3] wag.draw.reset_state：渲染器尚未创建');
            }
            // 状态对象。
            const st = eng.renderer.state;
            // 有参数：必须是字符串或 nil。
            const top = lc.api.lua_gettop(lc.L);
            if (top >= 1) {
                // 取类型。
                const t = lc.api.lua_type(lc.L, 1);
                // nil：等价无参。
                if (t === 0 || t === -1) {
                    st.resetAll();
                    return 0;
                }
                // 非字符串：报错。
                if (t !== 4) {
                    return luaFail(lc, `[L3] wag.draw.reset_state 的参数必须是字符串或 nil，got ${typeName(lc, 1)}`);
                }
                // 取名字并分派。
                const key = lc.api.lua_tostring(lc.L, 1);
                switch (key) {
                    case 'blend':
                        st.resetBlend();
                        return 0;
                    case 'texture_alpha':
                        st.resetTexAlpha();
                        return 0;
                    case 'vertex_color':
                        st.resetVertexColor();
                        return 0;
                    case 'fog':
                        st.resetFog();
                        return 0;
                    default:
                        // shader 不在 reset_state 的名单里（原生如此；D81）。
                        return luaFail(lc, `[L3] wag.draw.reset_state 不认识 ${key}；当前可清 blend / texture_alpha / vertex_color / fog`);
                }
            }
            // 无参：清四维。
            st.resetAll();
            // 命令。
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
    // 说明：argString 已用于 load_shader / unload_shader；其余导入都已使用。
    void argString;
}
