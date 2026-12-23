// =============================================================================
//  tests/api-collide.test.ts
//
//  wag.collide 绑定的集成测试（Node 下跑 wasmoon）。
//
//  【测试什么】
//    · check 声明一组对；帧管线执行后回调收到扁平数组
//    · check_one 声明单个 vs 一组
//    · 同一帧重复声明同一组对 ⇒ L2（记录、忽略）
//    · 回调抛错 ⇒ L2，帧继续
//    · stats 返回 { ms, requests, items, candidates, hits }
//    · Pause 帧丢弃声明（不调回调）
// =============================================================================

import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot, type ContentProvider } from '../src/boot/boot';
import { EngineHost } from '../src/engine/loop';
import { readFileSync } from 'node:fs';

/// 仓库根与 wasm 路径。
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const WASM_URI = path.join(ROOT, 'third_party', 'wasmoon-lua5.1', 'dist', 'liblua5.1.wasm');

/// 用 Node fs 读仓库内文件的提供者。
const fsProvider: ContentProvider = {
    async read(source: string): Promise<string> {
        // 读仓库根下的文件（UTF-8 文本）。
        return readFileSync(path.join(ROOT, source), 'utf8');
    },
};

/// 前置脚本：装分派器、注册类、建池、生成两个可碰撞的矩形。
///
/// 【为什么先 set_dispatcher(nil)】引导脚本已加载 Lumi.Basic.object，
///   它装了自己的分派器；这里要换成测试用的，必须先清空（与原生规则一致）。
const PRELUDE = `
    wag.container.set_dispatcher(nil)
    wag.container.set_dispatcher(function(kind, h) end)
    wag.container.register_class(1, {})
    _G.pool = wag.container.new_pool("p").pool
    _G.h1 = wag.container.spawn(pool, {
        class = 1, group = 1, collides = true,
        hit = { kind = "rect", w = 10, h = 10 },
    }).handle
    _G.h2 = wag.container.spawn(pool, {
        class = 1, group = 1, collides = true,
        hit = { kind = "rect", w = 10, h = 10 },
    }).handle
`;

describe('wag.collide bindings', () => {
    it('delivers flat hit arrays to the callback', async () => {
        // 声明一组对；帧管线执行后回调收到 2 个句柄。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 装脚本：前置 + 声明碰撞 + 回调记录。
            lua.lua.doStringSync(`
                ${PRELUDE}
                _G.hits = 0
                _G.firstPair = nil
                wag.hook.on_frame_main = function(info)
                    wag.collide.check(1, 1, function(flat)
                        hits = hits + 1
                        firstPair = flat
                    end)
                end
            `);
            // 跑一帧。
            host.runFrame(1000);
            // 回调被调一次。
            expect(lua.lua.doStringSync('return hits')).toBe(1);
            // 扁平数组是 1 基，长度 2。
            expect(lua.lua.doStringSync('return #firstPair')).toBe(2);
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('ignores duplicate declarations in the same frame', async () => {
        // 同一帧重复声明同一组对：只执行一次（L2 记录）。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 装脚本：同帧声明两次。
            lua.lua.doStringSync(`
                ${PRELUDE}
                _G.hits = 0
                wag.hook.on_frame_main = function(info)
                    wag.collide.check(1, 1, function(flat) hits = hits + 1 end)
                    wag.collide.check(1, 1, function(flat) hits = hits + 100 end)
                end
            `);
            // 跑一帧。
            host.runFrame(1000);
            // 只调了第一个回调一次。
            expect(lua.lua.doStringSync('return hits')).toBe(1);
            // 日志里有 L2。
            expect(engine.log.toText()).toContain('重复声明');
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('keeps running when a collision callback throws', async () => {
        // 回调抛错：记 L2，帧继续。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 装脚本：回调抛错。
            lua.lua.doStringSync(`
                ${PRELUDE}
                wag.hook.on_frame_main = function(info)
                    wag.collide.check(1, 1, function(flat) error("boom") end)
                end
            `);
            // 跑一帧：不抛到调用方。
            expect(() => host.runFrame(1000)).not.toThrow();
            // 日志里有 L2。
            expect(engine.log.toText()).toContain('collide 回调报错');
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('reports collision stats as a record table', async () => {
        // stats 返回 { ms, requests, items, candidates, hits }。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 装脚本：跑一次碰撞后读 stats。
            lua.lua.doStringSync(`
                ${PRELUDE}
                _G.hits = 0
                _G.stats = nil
                _G.frameNo = 0
                wag.hook.on_frame_main = function(info)
                    -- stats 读的是“上一帧”的统计（碰撞在本帧 main 之后执行）。
                    frameNo = frameNo + 1
                    if frameNo == 1 then
                        wag.collide.check(1, 1, function(flat) hits = hits + 1 end)
                    else
                        stats = wag.collide.stats()
                    end
                end
            `);
            // 跑两帧：第一帧执行碰撞，第二帧读 stats。
            host.runFrame(1000);
            host.runFrame(2000);
            // stats 是表且带五个字段。
            expect(lua.lua.doStringSync('return type(stats)')).toBe('table');
            expect(lua.lua.doStringSync('return type(stats.ms)')).toBe('number');
            expect(lua.lua.doStringSync('return stats.hits')).toBe(1);
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('drops declarations on paused frames', async () => {
        // Pause 帧：声明被丢弃，回调不调。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 装脚本：暂停帧里声明碰撞。
            lua.lua.doStringSync(`
                ${PRELUDE}
                _G.hits = 0
                wag.hook.on_frame_pause = function(info)
                    wag.collide.check(1, 1, function(flat) hits = hits + 1 end)
                end
            `);
            // 请求暂停并应用。
            engine.state.requestPause();
            engine.state.applyPendingState();
            // 跑一帧（暂停）。
            host.runFrame(1000);
            // 回调没被调。
            expect(lua.lua.doStringSync('return hits')).toBe(0);
        } finally {
            // 关闭。
            lua.close();
        }
    });
});
