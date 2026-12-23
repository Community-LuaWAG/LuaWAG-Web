// =============================================================================
//  tests/frame.test.ts
//
//  帧循环的集成测试：启动 → 挂钩子 → 跑帧 → 验证钩子被调用。
//
//  【测试什么】
//    · 引擎宿主能把帧管线与 Lua 钩子接起来
//    · on_frame_main 在 normal 帧被调用、暂停帧改调 on_frame_pause
//    · info 表带 dtg / frame / has_focus
//    · 钩子抛错只记 L2，帧继续
//    · 退出请求与帧循环请求由状态机记住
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

/// 用 Node fs 读仓库内文件的提供者（source 是相对仓库根的路径）。
const fsProvider: ContentProvider = {
    async read(source: string): Promise<string> {
        // 读仓库根下的文件（UTF-8 文本）。
        return readFileSync(path.join(ROOT, source), 'utf8');
    },
};

describe('frame loop', () => {
    it('calls on_frame_main each normal frame with an info table', async () => {
        // 启动。
        const { lua, engine, api } = await boot(WASM_URI, fsProvider);
        try {
            // 挂一个主逻辑钩子：累加计数并记录 info。
            lua.lua.doStringSync(`
                _G.frameCount = 0
                _G.lastInfo = nil
                wag.hook.on_frame_main = function(info)
                    frameCount = frameCount + 1
                    lastInfo = info
                end
            `);
            // 建宿主（无渲染器）。
            const host = new EngineHost(engine, lua, null);
            // 跑三帧。
            host.runFrame(1000);
            host.runFrame(2000);
            host.runFrame(3000);
            // 钩子被调三次。
            expect(lua.lua.doStringSync('return frameCount')).toBe(3);
            // info 表带 frame 与 dtg。
            expect(lua.lua.doStringSync('return lastInfo.frame')).toBe(3);
            expect(lua.lua.doStringSync('return lastInfo.dtg')).toBeCloseTo(1 / 60, 6);
            // 帧号只在 normal 帧递增。
            expect(host.pipeline.fs.frameCount).toBe(3);
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('calls on_frame_pause on paused frames and does not increment frame', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 挂主逻辑与暂停钩子。
            lua.lua.doStringSync(`
                _G.mainCount = 0
                _G.pauseCount = 0
                wag.hook.on_frame_main = function(info) mainCount = mainCount + 1 end
                wag.hook.on_frame_pause = function(info) pauseCount = pauseCount + 1 end
            `);
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 跑一帧（normal）。
            host.runFrame(1000);
            // 请求暂停并应用（直接调状态机，模拟帧末生效）。
            engine.state.requestPause();
            engine.state.applyPendingState();
            // 跑两帧（暂停）。
            host.runFrame(2000);
            host.runFrame(3000);
            // main 只被调一次，pause 两次。
            expect(lua.lua.doStringSync('return mainCount')).toBe(1);
            expect(lua.lua.doStringSync('return pauseCount')).toBe(2);
            // 帧号仍是 1（暂停帧不递增）。
            expect(host.pipeline.fs.frameCount).toBe(1);
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('logs an L2 and keeps running when a hook throws', async () => {
        // 启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 挂一个会抛错的钩子。
            lua.lua.doStringSync(`
                wag.hook.on_frame_main = function(info) error("boom") end
            `);
            // 建宿主。
            const host = new EngineHost(engine, lua, null);
            // 跑一帧：不应抛到调用方。
            expect(() => host.runFrame(1000)).not.toThrow();
            // 日志里有一条 L2。
            expect(engine.log.toText()).toContain('[L2]');
            // 帧号仍推进。
            expect(host.pipeline.fs.frameCount).toBe(1);
        } finally {
            // 关闭。
            lua.close();
        }
    });
});
