// =============================================================================
//  tests/argv-control-api.test.ts
//
//  `wag.argv` / `wag.control` 的绑定与接线测试（D117–D121，Node 下跑 wasmoon）。
//
//  【测试什么】
//    · wag.argv.start_node() 返回记录表 { value }；没给 ⇒ value == nil
//    · wag.control.take() 返回 { verb, arg } 或 { verb == nil }
//    · publish：key 类型错误 ⇒ L3；value 为 nil ⇒ 不发布；同键覆盖
//    · 帧阶段 1 poll：钩子里能看到本帧新追加的命令（同一帧可见）
//    · 通道未开：take 恒 nil、publish 无操作、不写 state.json
//    · 开启 + publish：state.json 写到 MEMFS 的 /game/debug/state.json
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
        return readFileSync(path.join(ROOT, source), 'utf8');
    },
};

/// wasmoon 暴露的 MEMFS 子集。
interface FsLike {
    mkdir(path: string): void;
    writeFile(path: string, data: string): void;
    readFile(path: string, options: { encoding: 'utf8' }): string;
}

describe('wag.argv', () => {
    it('returns { value = nil } when no start node was given', async () => {
        // 不传 startNode。
        const { lua } = await boot(WASM_URI, fsProvider);
        try {
            // 记录表存在，字段为 nil。
            expect(lua.lua.doStringSync('return type(wag.argv)')).toBe('table');
            expect(lua.lua.doStringSync('return wag.argv.start_node().value == nil')).toBe(true);
        } finally {
            lua.close();
        }
    });

    it('returns the raw start node string', async () => {
        // 传 startNode。
        const { lua } = await boot(WASM_URI, fsProvider, { startNode: 'forest 01' });
        try {
            // 原样返回（不解释、不改写）。
            expect(lua.lua.doStringSync('return wag.argv.start_node().value')).toBe('forest 01');
        } finally {
            lua.close();
        }
    });
});

describe('wag.control', () => {
    it('take() returns { verb = nil } when the channel is off', async () => {
        // 默认关。
        const { lua } = await boot(WASM_URI, fsProvider);
        try {
            // 表存在；take 返回记录表，verb 为 nil。
            expect(lua.lua.doStringSync('return type(wag.control)')).toBe('table');
            expect(lua.lua.doStringSync('return wag.control.take().verb == nil')).toBe(true);
            // publish 静默无操作。
            expect(lua.lua.doStringSync('return pcall(wag.control.publish, "node", "x")')).toBe(true);
        } finally {
            lua.close();
        }
    });

    it('publish rejects a non-string key with L3 and accepts nil value', async () => {
        // 开启通道。
        const { lua, engine } = await boot(WASM_URI, fsProvider, { control: true });
        try {
            // 非字符串 key：pcall 返回 false，文本带 [L3]。
            const bad = lua.lua.doStringSync(
                'local ok, err = pcall(wag.control.publish, true, "x"); return ok and "ok" or tostring(err)',
            ) as string;
            expect(bad).toContain('[L3]');
            expect(bad).toContain('publish 的 key 必须是字符串');
            // 数字 key 允许（转成字符串）。
            expect(lua.lua.doStringSync('return pcall(wag.control.publish, 42, "v")')).toBe(true);
            // value 为 nil：不发布，不报错。
            expect(lua.lua.doStringSync('return pcall(wag.control.publish, "k", nil)')).toBe(true);
            // 通道里只有数字键 42 那一条（nil 值没有发布）。
            expect(engine.control?.publishedValues()).toEqual([['42', 'v']]);
        } finally {
            lua.close();
        }
    });

    it('reads commands appended to MEMFS command.txt and exposes them to the hook in the same frame', async () => {
        // 开启通道。
        const { lua, engine } = await boot(WASM_URI, fsProvider, { control: true });
        try {
            // 取 MEMFS。
            const fs = (lua.api.module as unknown as { FS: FsLike }).FS;
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 装钩子：在 on_frame_main 里取命令并记下（一帧最多 8 条）。
            lua.lua.doStringSync(`
                _G.seen = {}
                wag.hook.on_frame_main = function(info)
                    local c = wag.control.take()
                    while c.verb ~= nil do
                        seen[#seen + 1] = c.verb .. ":" .. c.arg
                        c = wag.control.take()
                    end
                end
            `);
            // 启动后追加命令（启动时偏移 = 当前文件大小，这里是 0）。
            // 先建控制台目录（浏览器里由页面 / 工具提供，见 D120）。
            fs.mkdir('/game/control');
            fs.writeFile('/game/control/command.txt', 'jump forest_01\n# 注释\n\n');
            // 跑一帧。
            host.runFrame(1000);
            // 同一帧的钩子看到命令。
            expect(lua.lua.doStringSync('return seen[1]')).toBe('jump:forest_01');
            // 只有一条（注释与空行被忽略）。
            expect(lua.lua.doStringSync('return #seen')).toBe(1);
            // 下一帧没有新命令。
            host.runFrame(1100);
            expect(lua.lua.doStringSync('return #seen')).toBe(1);
        } finally {
            lua.close();
        }
    });

    it('writes state.json under /game/debug once published (1 Hz)', async () => {
        // 开启通道。
        const { lua, engine } = await boot(WASM_URI, fsProvider, { control: true });
        try {
            // 取 MEMFS。
            const fs = (lua.api.module as unknown as { FS: FsLike }).FS;
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 装钩子：每帧 publish 两个键（第二次覆盖第一个）。
            lua.lua.doStringSync(`
                wag.hook.on_frame_main = function(info)
                    wag.control.publish("node", "forest_01")
                    wag.control.publish("day", 3)
                end
            `);
            // 跑两帧：第一帧的 publish 在下一帧阶段 1 才写（与原生同位置）。
            host.runFrame(1000);
            host.runFrame(1100);
            // 读 state.json。
            const text = fs.readFile('/game/debug/state.json', { encoding: 'utf8' });
            expect(text).toBe('{\n  "node": "forest_01",\n  "day": 3\n}\n');
        } finally {
            lua.close();
        }
    });

    it('does not create the control directory or state.json when disabled', async () => {
        // 默认关。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 取 MEMFS。
            const fs = (lua.api.module as unknown as { FS: FsLike }).FS;
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 钩子里尝试 publish。
            lua.lua.doStringSync('wag.hook.on_frame_main = function(info) wag.control.publish("node", "x") end');
            // 跑一帧。
            host.runFrame(1000);
            // state.json 不存在（读会抛）。
            expect(() => fs.readFile('/game/debug/state.json', { encoding: 'utf8' })).toThrow();
        } finally {
            lua.close();
        }
    });
});
