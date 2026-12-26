// =============================================================================
//  tests/frame-recycle.test.ts
//
//  帧末回收与 del 派发的集成测试（D103 / D104 / D107）。
//
//  【测试什么】
//    · kill 之后跑一帧：槽位回收、alive 归零
//    · 声明了 del 的类在回收后收到一次派发（参数 "del" / handle / 0 / 0）
//    · 没声明 del 的类：回收照常，不派发
//    · 没有分派器：回收照常，不派发、不报错
//    · del 回调抛错：记 L2，后续记录继续派发
//    · check_one 声明后同帧 kill：runFrame 不抛、请求被清空、标记致命
//    · 诊断 perf 的 containers 是回收后的数
// =============================================================================

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot, type ContentProvider } from '../src/boot/boot';
import { EngineHost } from '../src/engine/loop';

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

/// 前置：装一个记录型分派器、注册类、建池。
///
/// 【为什么先 set_dispatcher(nil)】引导脚本已加载 Lumi.Basic.object 并装了
///   它自己的分派器；要换成测试用的，必须先清空（与原生规则一致）。
function prelude(className: string, withDel: boolean): string {
    // 类表：带 del 时声明回调。
    const cls = withDel ? '{ del = function(b) end }' : '{}';
    // 返回一段 Lua。
    return `
        wag.container.set_dispatcher(nil)
        _G.delCount = 0
        _G.delHandles = {}
        _G.delKinds = {}
        wag.container.set_dispatcher(function(kind, h, a, b)
            delCount = delCount + 1
            delKinds[#delKinds + 1] = tostring(kind)
            delHandles[#delHandles + 1] = h
        end)
        wag.container.register_class(${className}, ${cls})
        _G.pool = wag.container.new_pool("recycle").pool
    `;
}

describe('frame-end recycle and del dispatch', () => {
    it('recycles dead slots at frame end and dispatches del once per record', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 生成 10 个带 del 的容器并全部 kill。
            lua.lua.doStringSync(`
                ${prelude("1", true)}
                _G.handles = {}
                for i = 1, 10 do
                    local h = wag.container.spawn(pool, { class = 1 }).handle
                    handles[#handles + 1] = h
                end
                for i = 1, #handles do
                    wag.container.kill(handles[i])
                end
            `);
            // kill 当帧：存活数（live）已是 0，但槽位还没回收（occupied 仍为 10）。
            expect(engine.containers.countObjectsAll(undefined).live).toBe(0);
            // 跑一帧：帧末回收。
            host.runFrame(1000);
            // 回收后：占用为 0。
            expect(engine.containers.countObjectsAll(undefined).occupied).toBe(0);
            // 10 次 del 派发。
            expect(lua.lua.doStringSync('return delCount')).toBe(10);
            // kind 都是 "del"。
            expect(lua.lua.doStringSync('return delKinds[1]')).toBe('del');
            // 句柄与回收前的句柄一致。
            expect(lua.lua.doStringSync('return delHandles[1] == handles[1]')).toBe(true);
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('does not dispatch del for classes without a del callback', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 生成并 kill 一个没有 del 的类。
            lua.lua.doStringSync(`
                ${prelude("2", false)}
                _G.h = wag.container.spawn(pool, { class = 2 }).handle
                wag.container.kill(h)
            `);
            // 跑一帧。
            host.runFrame(1000);
            // 槽位回收了，但没有 del 派发。
            expect(engine.containers.countObjectsAll(undefined).occupied).toBe(0);
            expect(lua.lua.doStringSync('return delCount')).toBe(0);
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('recycles without dispatching when no dispatcher is installed', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 装一个临时分派器并注册带 del 的类，然后清空分派器再 kill。
            lua.lua.doStringSync(`
                ${prelude("3", true)}
                wag.container.set_dispatcher(nil)
                _G.h = wag.container.spawn(pool, { class = 3 }).handle
                wag.container.kill(h)
            `);
            // 跑一帧：不抛错。
            expect(() => host.runFrame(1000)).not.toThrow();
            // 槽位回收了，没有派发。
            expect(engine.containers.countObjectsAll(undefined).occupied).toBe(0);
            expect(lua.lua.doStringSync('return delCount')).toBe(0);
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('logs an L2 and keeps dispatching when a del callback throws', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 分派器对第一个句柄抛错。
            lua.lua.doStringSync(`
                wag.container.set_dispatcher(nil)
                _G.seen = 0
                wag.container.set_dispatcher(function(kind, h)
                    seen = seen + 1
                    if seen == 1 then error("del boom") end
                end)
                wag.container.register_class(4, { del = function(b) end })
                _G.pool = wag.container.new_pool("recycle4").pool
                _G.handles = {}
                for i = 1, 2 do
                    local h = wag.container.spawn(pool, { class = 4 }).handle
                    handles[#handles + 1] = h
                end
                for i = 1, 2 do
                    wag.container.kill(handles[i])
                end
            `);
            // 跑一帧：不抛。
            expect(() => host.runFrame(1000)).not.toThrow();
            // 两条都派发了（第一条抛错不影响第二条）。
            expect(lua.lua.doStringSync('return seen')).toBe(2);
            // 日志里有 L2。
            expect(engine.log.toText()).toContain('del 回调报错');
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('reports post-recycle container counts in perf diagnostics', async () => {
        // 开启诊断启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider, { diagnostics: true });
        try {
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 生成并 kill 一个容器。
            lua.lua.doStringSync(`
                ${prelude("5", false)}
                _G.h = wag.container.spawn(pool, { class = 5 }).handle
                wag.container.kill(h)
            `);
            // 跑一帧。
            host.runFrame(1000);
            // 读 perf 行。
            const perf = engine.diagnostics.files()['perf_log.jsonl']
                .split('\n')
                .filter((l) => l.trim() !== '')
                .map((l) => JSON.parse(l) as Record<string, unknown>);
            // containers 是回收后的 0。
            expect(perf[0].containers).toBe(0);
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('survives check_one followed by kill in the same frame', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 声明 check_one 后同帧 kill（原生语义是执行期 L4）。
            lua.lua.doStringSync(`
                ${prelude("6", false)}
                _G.selfH = wag.container.spawn(pool, {
                    class = 6, group = 1, collides = true,
                    hit = { kind = "rect", w = 10, h = 10 },
                }).handle
                _G.otherH = wag.container.spawn(pool, {
                    class = 6, group = 1, collides = true,
                    hit = { kind = "rect", w = 10, h = 10 },
                }).handle
                wag.hook.on_frame_main = function(info)
                    wag.collide.check_one(selfH, 1, function(flat) end)
                    wag.container.kill(selfH)
                end
            `);
            // 跑一帧：不抛到调用方（D107 兜底）。
            expect(() => host.runFrame(1000)).not.toThrow();
            // 致命已标记（执行期 L4）。
            expect(engine.state.hasFatalError()).toBe(true);
            // 请求被清空（不会跨帧残留）。
            expect(engine.collisionRequests.length).toBe(0);
            // 再跑一帧：仍不抛。
            expect(() => host.runFrame(2000)).not.toThrow();
        } finally {
            // 关闭。
            lua.close();
        }
    });
});
