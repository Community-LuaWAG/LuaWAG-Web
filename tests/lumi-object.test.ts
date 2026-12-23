// =============================================================================
//  tests/lumi-object.test.ts
//
//  Lumi.Basic.object 的集成测试（走完整 boot：WagLib + Lumi 全部装载）。
//
//  【测试什么】
//    · object 模块能装载（wag.container 已接）
//    · register / new / step / kill 的完整流程
//    · 句柄失效与计数
//    · 引擎侧容器字段确实被 write_batch 回写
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

describe('Lumi.Basic.object', () => {
    it('registers, spawns, steps and kills objects', async () => {
        // 启动（会装载 WagLib 与 Lumi）。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 装载 object 模块（它已在层装载时被 require 过，这里是取缓存）。
            const r = lua.lua.doStringSync(`
                local object = require("Lumi.Basic.object")
                -- 注册一个类（class id 是 0..65535 的整数）：没有回调，只有初始字段。
                object.register(1, {})
                -- 造两个对象。
                local a = object.new(1, { x = 10, y = 20 })
                local b = object.new(1, { x = 30, y = 40 })
                -- 步进一帧（会把字段回写到引擎）。
                object.step(1/60)
                -- 数一数对象。
                local n = object.count()
                -- 杀掉一个。
                object.kill(a.handle)
                -- 返回计数与句柄。
                return n .. "," .. tostring(a.handle) .. "," .. tostring(b.handle)
            `);
            // 三个值拼在一起。
            const parts = String(r).split(',');
            // 计数是 2。
            expect(parts[0]).toBe('2');
            // 两个句柄都非零。
            expect(Number(parts[1])).toBeGreaterThan(0);
            expect(Number(parts[2])).toBeGreaterThan(0);
            // 杀掉一个之后，引擎侧存活容器应为 1（kill 只标记 dead，不算 live）。
            expect(engine.containers.countObjectsAll(undefined).live).toBe(1);
        } finally {
            // 关闭。
            lua.close();
        }
    });

    it('writes fields back through write_batch', async () => {
        // step 之后，引擎侧容器的 x/y 应等于 Lua 表里的值。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 造对象、改位置、步进。
            const h = lua.lua.doStringSync(`
                local object = require("Lumi.Basic.object")
                object.register(2, {})
                local a = object.new(2, { x = 0, y = 0 })
                a.x = 123
                a.y = 456
                object.step(1/60)
                return a.handle
            `);
            // 引擎侧容器。
            const c = engine.containers.tryGet(h as number);
            expect(c).not.toBeNull();
            expect(c!.x).toBe(123);
            expect(c!.y).toBe(456);
        } finally {
            // 关闭。
            lua.close();
        }
    });
});
