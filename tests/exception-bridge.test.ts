// =============================================================================
//  tests/exception-bridge.test.ts
//
//  C 函数异常桥接与 L4 落点的集成测试（D105 / D106 / D107）。
//
//  【测试什么】
//    · 绑定层抛出的 JS Error 被转成 Lua error，脚本 pcall 能接住（文本带 [L3]）
//    · 桥接之后 Lua 状态仍可用（后续 pcall 正常）
//    · failInternal 的 L4：pcall 能看见文本，同时引擎被标记致命
//    · wag.fail{level=4}：标记致命、写 terminate 诊断行
//    · 绑定层 [L4] 文本（非 WagError）走桥接时也标记致命
// =============================================================================

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot, type ContentProvider } from '../src/boot/boot';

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

describe('C-function exception bridge', () => {
    it('lets pcall catch a JS Error thrown inside a binding', async () => {
        // 启动。
        const { lua } = await boot(WASM_URI, fsProvider);
        try {
            // 让绑定层在参数校验阶段抛错：draw_image 在渲染相位外被调用会
            //   走渲染器（JS throw）还是 luaFail？这里用 kill 一个无效句柄，
            //   它走 requireHandle → luaFail（longjmp），不是 JS throw。
            //   改为构造一个真实的 JS throw：用音频 play 的无效句柄（API 内部
            //   catch 后 luaFail）也不够。这里直接用 wag.container 的池 id 越界
            //   触发 requirePoolId 的 luaFail 也不行。
            //
            // 可靠的 JS throw 来源：`wag.image.load_from_file` 传入不存在的
            //   文件会走 luaFail；`wag.draw.load_shader` 读文件失败也是 luaFail。
            //   因此这里用底层模块：`LuaState.doStringSync` 里没有 JS throw。
            //
            // 【本用例验证桥接本身】用一个测试用的 C 函数注册到 wag 下（走
            //   同一套 pushCFunction），它故意 throw。
            const api = lua.api;
            const lc = { api, L: lua.L };
            // 压一个函数到全局 probe_boom。
            const bind = await import('../src/lua/bind');
            api.lua_getglobal(lua.L, 'wag');
            bind.pushCFunction(lc, (): number => {
                throw new Error('[L3] probe boom');
            });
            api.lua_setfield(lua.L, -2, 'probe_boom');
            api.lua_settop(lua.L, api.lua_gettop(lua.L) - 1);
            // 脚本 pcall 能接住。
            const r = lua.lua.doStringSync(`
                local ok, err = pcall(wag.probe_boom)
                return tostring(ok) .. "|" .. tostring(err)
            `);
            expect(r).toBe('false|[L3] probe boom');
            // 状态仍可用。
            expect(lua.lua.doStringSync('return 1 + 1')).toBe(2);
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('marks the engine fatal when a binding throws L4 text', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 注册一个抛 [L4] 文本的 C 函数。
            const api = lua.api;
            const lc = { api, L: lua.L };
            const bind = await import('../src/lua/bind');
            api.lua_getglobal(lua.L, 'wag');
            bind.pushCFunction(lc, (): number => {
                throw new Error('[L4] probe fatal');
            });
            api.lua_setfield(lua.L, -2, 'probe_fatal');
            api.lua_settop(lua.L, api.lua_gettop(lua.L) - 1);
            // pcall 能看见文本。
            const r = lua.lua.doStringSync(`
                local ok, err = pcall(wag.probe_fatal)
                return tostring(ok) .. "|" .. tostring(err)
            `);
            expect(r).toBe('false|[L4] probe fatal');
            // 引擎已被标记致命。
            expect(engine.state.hasFatalError()).toBe(true);
            expect(engine.state.fatalError()).toContain('[L4] probe fatal');
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('marks fatal for failInternal and keeps the text visible to pcall', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 注册一个调用 failInternal 的 C 函数（模拟可达的 L4 站点）。
            const api = lua.api;
            const lc = { api, L: lua.L };
            const bind = await import('../src/lua/bind');
            const err = await import('../src/error/error');
            api.lua_getglobal(lua.L, 'wag');
            bind.pushCFunction(lc, (): number => {
                // 抛 L4（WagError）；failInternal 是 never，这里补一个 return 只为类型检查。
                err.failInternal('probe internal invariant');
                return 0;
            });
            api.lua_setfield(lua.L, -2, 'probe_internal');
            api.lua_settop(lua.L, api.lua_gettop(lua.L) - 1);
            // pcall 能接住（桥接把 WagError 转成 Lua error）。
            const r = lua.lua.doStringSync(`
                local ok, err = pcall(wag.probe_internal)
                return tostring(ok) .. "|" .. tostring(err)
            `);
            // 文本带 L4 前缀。
            expect(String(r)).toBe('false|[L4] probe internal invariant');
            // 引擎被标记致命。
            expect(engine.state.hasFatalError()).toBe(true);
            // 致命文本带 L4 前缀。
            expect(engine.state.fatalError()).toBe('[L4] probe internal invariant');
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('marks fatal for wag.fail{level=4} and records a terminate line', async () => {
        // 开启诊断启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider, { diagnostics: true });
        try {
            // 触发 L4。
            lua.lua.doStringSync(
                'pcall(wag.fail, { level = 4, where = "diag", sentence = "probe terminate" })',
            );
            // 致命已标记。
            expect(engine.state.hasFatalError()).toBe(true);
            // 诊断里有一行 terminate。
            const errors = engine.diagnostics.files()['errors.jsonl']
                .split('\n')
                .filter((l) => l.trim() !== '')
                .map((l) => JSON.parse(l) as Record<string, unknown>);
            expect(errors.some((e) => e.level === 'terminate' && e.sentence === 'probe terminate')).toBe(true);
        } finally {
            // 关闭。
            lua.close();
        }
    });
});
