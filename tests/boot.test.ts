// =============================================================================
//  tests/boot.test.ts
//
//  启动编排的集成测试：用 Node fs 提供内容，跑完引导脚本。
//
//  【测试什么】
//    · 能建状态、挂内容、装 API、跑完引导脚本
//    · wag.install_root 是虚拟根
//    · package.path 已前置虚拟根
//    · 引导脚本走到步骤 6（wag.boot.run 置上帧循环标志）
//    · 缺失的原语（如 wag.container）只产生 L2，不中断启动
// =============================================================================

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot, INSTALL_ROOT, type ContentProvider } from '../src/boot/boot';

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

describe('boot', () => {
    it('runs the bootstrap script to step 6', async () => {
        // 启动。
        const result = await boot(WASM_URI, fsProvider);
        try {
            // 1) install_root 是虚拟根。
            expect(result.lua.lua.doStringSync('return wag.install_root')).toBe(INSTALL_ROOT);
            // 2) package.path 已前置虚拟根。
            const pp = result.lua.lua.doStringSync('return package.path') as string;
            expect(pp.startsWith(`${INSTALL_ROOT}/Luminosa/?.lua`)).toBe(true);
            // 3) 引导脚本跑到了步骤 6：帧循环标志已置上。
            expect(result.engine.state.frameLoopWasRequested()).toBe(true);
            // 4) 日志里有步骤 6 的记录。
            expect(result.engine.log.toText()).toContain('步骤 6：请求进入帧循环');
            // 5) wag 表已建立。
            expect(result.lua.lua.doStringSync('return type(wag)')).toBe('table');
        } finally {
            // 关闭状态。
            result.lua.close();
        }
    });

    it('loads all Lumi.Basic modules after container/collide/rng bindings', async () => {
        // 启动。
        const result = await boot(WASM_URI, fsProvider);
        try {
            // 所有 Lumi.Basic 模块都应能 require（已随层装载，这里走缓存）。
            const mods = [
                'Lumi.Basic.atlas',
                'Lumi.Basic.drag_pause',
                'Lumi.Basic.font',
                'Lumi.Basic.node',
                'Lumi.Basic.object',
                'Lumi.Basic.rng',
                'Lumi.Basic.shader',
                'Lumi.Basic.text',
            ];
            // 逐个检查。
            for (const m of mods) {
                const r = result.lua.lua.doStringSync(
                    `local ok, err = pcall(require, ${JSON.stringify(m)}); if not ok then return tostring(err) end; return "ok"`,
                );
                expect(r).toBe('ok');
            }
            // 引导脚本仍跑完（帧循环标志已置）。
            expect(result.engine.state.frameLoopWasRequested()).toBe(true);
            // container 原语已接。
            expect(result.lua.lua.doStringSync('return type(wag.container)')).toBe('table');
            // audio 原语已接，且 WagLib.audio 能装载（之前因缺 wag.audio 而失败）。
            expect(result.lua.lua.doStringSync('return type(wag.audio)')).toBe('table');
            const audio = result.lua.lua.doStringSync(
                'local ok, err = pcall(require, "WagLib.audio"); if not ok then return tostring(err) end; return "ok"',
            );
            expect(audio).toBe('ok');
            // 日志里不应再有模块装载失败。
            expect(result.engine.log.toText()).not.toContain('模块装载失败');
            // input 原语已接（之前写了 installInputApi 但没在 boot 里调用）。
            expect(result.lua.lua.doStringSync('return type(wag.input)')).toBe('table');
            // 查询返回记录表：down 需要 scancode 参数。
            expect(result.lua.lua.doStringSync('return wag.input.down(0).value')).toBe(false);
            // 坐标查询返回 { x, y }。
            expect(result.lua.lua.doStringSync('return type(wag.input.mouse_pos().x)')).toBe('number');
            // 手柄列表返回 { devices } 且是 1 基数组（D9）。
            expect(result.lua.lua.doStringSync('return type(wag.input.gamepad_devices().devices)')).toBe('table');
            // image / font 原语已接。
            expect(result.lua.lua.doStringSync('return type(wag.image)')).toBe('table');
            expect(result.lua.lua.doStringSync('return type(wag.font)')).toBe('table');
            // draw 的 draw_glyphs 已接。
            expect(result.lua.lua.doStringSync('return type(wag.draw.draw_glyphs)')).toBe('function');
            // draw 的状态与着色器函数已接（§29）。
            for (const fn of ['get_state', 'reset_state', 'load_shader', 'unload_shader', 'set_state']) {
                expect(result.lua.lua.doStringSync(`return type(wag.draw.${fn})`)).toBe('function');
            }
            // lookup 的形状：未找到时字段为 nil（D11）。
            expect(result.lua.lua.doStringSync('return wag.image.lookup("nope").handle == nil')).toBe(true);
            // WagLib 的字体/图集库能装载（之前因缺 wag.image / wag.font 而失败）。
            for (const m of ['Lumi.Basic.atlas', 'Lumi.Basic.font', 'Lumi.Basic.text']) {
                const r = result.lua.lua.doStringSync(
                    `local ok, err = pcall(require, ${JSON.stringify(m)}); if not ok then return tostring(err) end; return "ok"`,
                );
                expect(r).toBe('ok');
            }
            // 日志里仍然没有模块装载失败。
            expect(result.engine.log.toText()).not.toContain('模块装载失败');
        } finally {
            // 关闭状态。
            result.lua.close();
        }
    });
});
