// =============================================================================
//  tests/exit-focus.test.ts
//
//  退出序列、`os.exit`、焦点暂停源的集成测试（D109 / D110 / D112）。
//
//  【测试什么】
//    · `os.exit()` 等价于 `wag.engine.exit()`（置退出请求，不报错）
//    · 裸 LuaState（没经过 boot）的 `os.exit` 仍是报错占位
//    · `on_game_exit` 幂等闸门：调一次之后不再调
//    · 焦点状态驱动 focus 暂停源：失焦 ⇒ 暂停；恢复 ⇒ 恢复
//    · 玩家自己的暂停不被焦点恢复解除（多源）
// =============================================================================

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot, type ContentProvider } from '../src/boot/boot';
import { EngineHost } from '../src/engine/loop';
import { LuaState } from '../src/lua/state';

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

describe('exit and focus', () => {
    it('treats os.exit as wag.engine.exit after boot', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 调用 os.exit()：不应报错，且置退出请求。
            lua.lua.doStringSync('os.exit()');
            expect(engine.state.exitWasRequested()).toBe(true);
            // 带退出码也接受。
            const r = lua.lua.doStringSync(`
                engine2 = nil
                local ok = pcall(os.exit, 3)
                return tostring(ok)
            `);
            expect(r).toBe('true');
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('keeps the error placeholder on a bare LuaState', async () => {
        // 裸状态（没经过 boot）：os.exit 仍是报错占位。
        const st = await LuaState.create(WASM_URI);
        try {
            // pcall 接住报错。
            const r = st.lua.doStringSync('local ok = pcall(os.exit); return tostring(ok)');
            expect(r).toBe('false');
        } finally {
            // 关闭。
            st.close();
        }
    });

    it('calls on_game_exit at most once', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 计数钩子。
            lua.lua.doStringSync(`
                _G.exitCount = 0
                wag.hook.on_game_exit = function() exitCount = exitCount + 1 end
            `);
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 第一次调用真的调了。
            expect(host.callExitHookOnce()).toBe(true);
            // 第二次跳过。
            expect(host.callExitHookOnce()).toBe(false);
            // 钩子只跑了一次。
            expect(lua.lua.doStringSync('return exitCount')).toBe(1);
            // 状态标记。
            expect(host.exitHookWasCalled()).toBe(true);
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('holds the focus pause source while the platform reports no focus', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 平台报告失焦。
            engine.setPlatformFocus(false);
            // 跑一帧：阶段 1 定格 hasFocus=false，阶段 3 按住，阶段 11 应用 ⇒ 暂停。
            host.runFrame(1000);
            expect(engine.state.stateName()).toBe('paused');
            // 下一帧是暂停帧。
            host.runFrame(2000);
            expect(host.pipeline.fs.mode).toBe('paused');
            // 日志里有焦点源的转移记录。
            expect(engine.log.toText()).toContain('焦点源：按住');
            // 平台恢复焦点。
            engine.setPlatformFocus(true);
            // 第一帧仍是 paused（阶段 1 定格的是旧状态），但阶段 3 松开、阶段 11 应用。
            host.runFrame(3000);
            // 下一帧恢复 normal。
            host.runFrame(4000);
            expect(engine.state.stateName()).toBe('normal');
            // 日志里有松开记录。
            expect(engine.log.toText()).toContain('焦点源：松开');
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('keeps the user pause when focus returns', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 玩家暂停 + 失焦。
            engine.state.requestPause();
            engine.setPlatformFocus(false);
            host.runFrame(1000);
            // 应用后是暂停。
            expect(engine.state.stateName()).toBe('paused');
            // 焦点恢复：焦点源松开，但 user 位还在。
            engine.setPlatformFocus(true);
            host.runFrame(2000);
            // 仍是暂停。
            expect(engine.state.stateName()).toBe('paused');
            // 玩家 resume 才恢复。
            engine.state.requestResume();
            host.runFrame(3000);
            expect(engine.state.stateName()).toBe('normal');
        } finally {
            // 关闭。
            lua.close();
        }
    });
});
