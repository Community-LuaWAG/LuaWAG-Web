// =============================================================================
//  src/api/image.ts
//
//  wag.image 绑定：图片加载 / 卸载 / 查询 / 帧表 / 锚点。
//
//  【形状（D8 / D9 / D11）】
//    · load_from_file(name, path) → { handle }
//    · load_from_snapshot(name, x, y, w, h) → { handle }
//    · lookup(name) → { handle = handle | nil }（查询的“没有”）
//    · size(handle) → { w = , h = }
//    · frame_count(handle) → { count = n }
//    · anchor(handle) → { ax = , ay = }（两参 = 设锚点，命令无返回）
//    · unload(name) / define_frames(handle, rects) 是命令（无返回）
//    · 句柄失效 = 查询失败 ⇒ 抛 L3（决策 02 §2.5）
//
//  【与原生版的差异】原生直接返回句柄 / 多个数字 / 布尔；这里统一成记录表（D8）。
//    content 里 Lumi.Basic.atlas 的调用点已按 `.handle` 适配（见《开发记录》§8）。
// =============================================================================

import type { ApiContext } from './context';
import {
    installFunctions,
    argString,
    argNumber,
    luaFail,
    typeName,
    pushTable,
    tableFieldNumber,
} from '../lua/bind';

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

/// 注册 wag.image。
export function installImageApi(ctx: ApiContext): void {
    // 取 Lua 上下文与引擎。
    const lc = ctx.luaCtx;
    const eng = ctx.engine;
    // 新建 image 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册函数。
    installFunctions(lc, {
        // load_from_file(name, path) -> { handle }
        load_from_file: () => {
            // 两个必填字符串。
            const name = argString(lc, 1);
            const path = argString(lc, 2);
            if (name === undefined || name === '') {
                return luaFail(lc, '[L3] wag.image.load_from_file 的 name: 需要非空字符串');
            }
            if (path === undefined || path === '') {
                return luaFail(lc, '[L3] wag.image.load_from_file 的 path: 需要非空字符串');
            }
            // 保留名（`__` 前缀）禁止脚本使用。
            if (name.startsWith('__')) {
                return luaFail(lc, `[L3] image.load_from_file 拒绝引擎保留名（__ 前缀）：${name}`);
            }
            // 渲染器与解码器必须就绪。
            if (eng.renderer === null) {
                return luaFail(lc, '[L3] wag.image.load_from_file：渲染器尚未创建');
            }
            if (eng.imageDecoder === null) {
                return luaFail(lc, '[L3] wag.image.load_from_file：图片解码器不可用（启动时未提供 imageModuleUrl）');
            }
            // 读文件字节。
            let bytes: Uint8Array;
            try {
                bytes = readVirtualFile(ctx, path);
            } catch {
                return luaFail(lc, `[L3] wag.image.load_from_file 的 ${name}（${path}）：文件不可读`);
            }
            // 同步解码（失败 ⇒ L3）。
            try {
                const decoded = eng.imageDecoder.decode(bytes);
                // 上传并登记。
                const handle = eng.renderer.loadImage(name, decoded.width, decoded.height, decoded.pixels, 'nearest');
                // 返回记录表。
                pushTable(lc, { handle });
                return 1;
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                return luaFail(lc, `[L3] wag.image.load_from_file 的 ${name}（${path}）：${msg}`);
            }
        },
        // load_from_snapshot(name, x, y, w, h) -> { handle }
        load_from_snapshot: () => {
            // 名字。
            const name = argString(lc, 1);
            if (name === undefined || name === '') {
                return luaFail(lc, '[L3] wag.image.load_from_snapshot 的 name: 需要非空字符串');
            }
            if (name.startsWith('__')) {
                return luaFail(lc, `[L3] image.load_from_snapshot 拒绝引擎保留名（__ 前缀）：${name}`);
            }
            // 四个数字。
            const x = argNumber(lc, 2);
            const y = argNumber(lc, 3);
            const w = argNumber(lc, 4);
            const h = argNumber(lc, 5);
            if (x === undefined || y === undefined || w === undefined || h === undefined) {
                return luaFail(lc, '[L3] wag.image.load_from_snapshot 的 x/y/w/h 必须是数字');
            }
            // 渲染器必须就绪。
            if (eng.renderer === null) {
                return luaFail(lc, '[L3] wag.image.load_from_snapshot：渲染器尚未创建');
            }
            // 从 CPU 快照裁切并建图。
            try {
                const handle = eng.renderer.loadImageFromSnapshot(name, x, y, w, h);
                pushTable(lc, { handle });
                return 1;
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                return luaFail(lc, `[L3] wag.image.load_from_snapshot 的 ${name}：${msg}`);
            }
        },
        // unload(name)：命令（幂等）。
        unload: () => {
            // 名字。
            const name = argString(lc, 1);
            if (name === undefined || name === '') {
                return luaFail(lc, '[L3] wag.image.unload 的 name: 需要非空字符串');
            }
            if (name.startsWith('__')) {
                return luaFail(lc, `[L3] image.unload 拒绝引擎保留名（__ 前缀）：${name}`);
            }
            // 转给渲染器。
            eng.renderer?.unloadImageByName(name);
            return 0;
        },
        // lookup(name) -> { handle = handle | nil }
        lookup: () => {
            // 名字。
            const name = argString(lc, 1);
            if (name === undefined || name === '') {
                return luaFail(lc, '[L3] wag.image.lookup 的 name: 需要非空字符串');
            }
            // 查渲染器（没有渲染器 ⇒ 没有图）。
            const handle = eng.renderer === null ? null : eng.renderer.lookupImage(name);
            // 返回同形表（字段为 nil 表示没有）。
            pushTable(lc, { handle: handle === null ? undefined : handle });
            return 1;
        },
        // size(handle) -> { w = , h = }（失效句柄 ⇒ L3）
        size: () => {
            // 句柄。
            const handle = requireHandle(ctx, 1, 'wag.image.size 的 handle');
            // 渲染器必须就绪。
            if (eng.renderer === null) {
                return luaFail(lc, '[L3] wag.image.size：渲染器尚未创建');
            }
            // 查尺寸。
            const size = eng.renderer.imageSize(handle);
            // 失效句柄：查询失败 ⇒ L3（决策 02 §2.5）。
            if (size === null) {
                return luaFail(lc, `[L3] wag.image.size 的 handle：已失效的图片句柄（${handle}）`);
            }
            // 返回。
            pushTable(lc, { w: size.w, h: size.h });
            return 1;
        },
        // define_frames(handle, rects)：命令（无返回）。
        define_frames: () => {
            // 句柄。
            const handle = requireHandle(ctx, 1, 'wag.image.define_frames 的 handle');
            // 第二个参数必须是数组表。
            if (lc.api.lua_type(lc.L, 2) !== 5) {
                return luaFail(lc, `[L3] define_frames 的第 2 个参数必须是表，got ${typeName(lc, 2)}`);
            }
            // 渲染器必须就绪。
            if (eng.renderer === null) {
                return luaFail(lc, '[L3] wag.image.define_frames：渲染器尚未创建');
            }
            // 保留图片（字体图集页）禁止挂帧表。
            if (eng.renderer.isReservedImageHandle(handle)) {
                return luaFail(lc, '[L3] define_frames 拒绝引擎保留图片（字体图集页）');
            }
            // 逐帧读出 { x, y, w, h }。
            const n = lc.api.lua_objlen(lc.L, 2);
            const rects: Array<{ x: number; y: number; w: number; h: number }> = [];
            for (let k = 1; k <= n; k++) {
                // 取第 k 帧。
                lc.api.lua_rawgeti(lc.L, 2, k);
                // 必须是表。
                if (lc.api.lua_type(lc.L, -1) !== 5) {
                    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                    return luaFail(lc, `[L3] define_frames 的第 ${k} 帧必须是表 { x, y, w, h }`);
                }
                // 表在栈顶（-1）；读四个数字字段。
                const fx = tableFieldNumber(lc, -1, 'x');
                const fy = tableFieldNumber(lc, -1, 'y');
                const fw = tableFieldNumber(lc, -1, 'w');
                const fh = tableFieldNumber(lc, -1, 'h');
                // 弹掉帧表。
                lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
                // 四个字段都必须是 [0,65535] 内的整数。
                for (const [fname, val] of [
                    ['x', fx],
                    ['y', fy],
                    ['w', fw],
                    ['h', fh],
                ] as Array<[string, number | undefined]>) {
                    if (val === undefined) {
                        return luaFail(lc, `[L3] define_frames 的第 ${k} 帧缺少数字字段 ${fname}`);
                    }
                    if (!Number.isInteger(val) || val < 0 || val > 65535) {
                        return luaFail(lc, `[L3] define_frames 的第 ${k} 帧的 ${fname} 必须是 [0, 65535] 内的整数，got ${val}`);
                    }
                }
                // 记下这一帧。
                rects.push({ x: fx!, y: fy!, w: fw!, h: fh! });
            }
            // 转给渲染器（越界 / 空表 ⇒ L3）。
            try {
                eng.renderer.defineImageFrames(handle, rects);
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                return luaFail(lc, `[L3] wag.image.define_frames：${msg}`);
            }
            // 命令：无返回。
            return 0;
        },
        // frame_count(handle) -> { count = n }（失效句柄 ⇒ L3）
        frame_count: () => {
            // 句柄。
            const handle = requireHandle(ctx, 1, 'wag.image.frame_count 的 handle');
            // 渲染器必须就绪。
            if (eng.renderer === null) {
                return luaFail(lc, '[L3] wag.image.frame_count：渲染器尚未创建');
            }
            // 帧数（失效句柄为 0）。
            const n = eng.renderer.imageFrameCount(handle);
            if (n === 0) {
                return luaFail(lc, `[L3] wag.image.frame_count 的 handle：已失效的图片句柄（${handle}）`);
            }
            // 返回。
            pushTable(lc, { count: n });
            return 1;
        },
        // anchor(handle) -> { ax, ay }；anchor(handle, ax, ay) 是命令。
        anchor: () => {
            // 句柄。
            const handle = requireHandle(ctx, 1, 'wag.image.anchor 的 handle');
            // 渲染器必须就绪。
            if (eng.renderer === null) {
                return luaFail(lc, '[L3] wag.image.anchor：渲染器尚未创建');
            }
            // 保留图片禁止设锚点。
            if (eng.renderer.isReservedImageHandle(handle)) {
                return luaFail(lc, '[L3] image.anchor 拒绝引擎保留图片（字体图集页）');
            }
            // 参数个数：只有句柄 = 查询。
            const top = lc.api.lua_gettop(lc.L);
            if (top <= 1) {
                // 查锚点。
                const a = eng.renderer.imageAnchor(handle);
                if (a === null) {
                    return luaFail(lc, `[L3] wag.image.anchor 的 handle：已失效的图片句柄（${handle}）`);
                }
                // 返回。
                pushTable(lc, { ax: a.ax, ay: a.ay });
                return 1;
            }
            // 设置形态：ax、ay 都必须是有限实数。
            const ax = argNumber(lc, 2);
            const ay = argNumber(lc, 3);
            if (ax === undefined || ay === undefined) {
                return luaFail(lc, '[L3] anchor(handle, ax, ay) 的 ax / ay 必须是数字');
            }
            if (!Number.isFinite(ax) || !Number.isFinite(ay)) {
                return luaFail(lc, `[L3] anchor 的 ax / ay 必须是有限实数，got ax=${ax} ay=${ay}`);
            }
            // 设锚点。
            try {
                eng.renderer.setImageAnchor(handle, ax, ay);
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                return luaFail(lc, `[L3] wag.image.anchor：${msg}`);
            }
            // 命令：无返回。
            return 0;
        },
    });
    // 把 image 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'image');
}
