// =============================================================================
//  tests/diagnostics-wiring.test.ts
//
//  诊断导出与帧管线 / 错误架构的接线测试（Node 下跑 wasmoon）。
//
//  【测试什么】
//    · boot({ diagnostics: true }) 生成 session.json 并开启开关
//    · 帧管线每帧写一行 perf_log；每 60 帧写一行 pool_log；暂停帧也写 perf
//    · perf 行的字段值来自引擎（target_fps / containers / draw_calls）
//    · L3 抛出（pcall 接住）写一行 errors.jsonl 的 raise
//    · wag.fail{level=terminate} 写一行 terminate
//    · 关闭诊断时一行都不写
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

/// 解析 JSONL 文本为对象数组。
function parseLines(text: string): Array<Record<string, unknown>> {
    return text
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('diagnostics wiring', () => {
    it('writes session.json and one perf line per frame', async () => {
        // 开启诊断启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider, { diagnostics: true });
        try {
            // 开启后已有 session.json。
            const session = engine.diagnostics.files()['session.json'];
            expect(session).not.toBe('');
            expect(JSON.parse(session).version).toBe(1);
            // 跑三帧（无渲染器）。
            const host = new EngineHost(engine, lua, null);
            host.runFrame(1000);
            host.runFrame(2000);
            host.runFrame(3000);
            // 三行 perf。
            const perf = parseLines(engine.diagnostics.files()['perf_log.jsonl']);
            expect(perf.length).toBe(3);
            // 帧号递增。
            expect(perf.map((p) => p.frame)).toEqual([1, 2, 3]);
            // 字段齐全（与原生一致）。
            for (const key of [
                'version', 'session', 't', 'frame', 'target_fps', 'containers',
                'draw_calls', 'frame_ms', 'light_lights', 'light_occluders',
                'light_commits', 'light_fill_ratio', 'light_exposure', 'light_bands',
                'light_cpu_ms', 'light_mask_ms', 'light_composite_ms',
            ]) {
                expect(perf[0]).toHaveProperty(key);
            }
            // target_fps 是声明的 60。
            expect(perf[0].target_fps).toBe(60);
            // session 字段与会话 id 一致。
            expect(perf[0].session).toBe(engine.diagnostics.sessionId());
            // 没有 pool 行（帧数未到 60）。
            expect(engine.diagnostics.files()['pool_log.jsonl']).toBe('');
        } finally {
            lua.close();
        }
    });

    it('writes pool_log every 60 frames and not on paused repeats', async () => {
        // 开启诊断启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider, { diagnostics: true });
        try {
            // 建一个池，便于看 active。
            lua.lua.doStringSync('wag.container.new_pool("diag_pool")');
            // 跑 60 帧。
            const host = new EngineHost(engine, lua, null);
            for (let i = 0; i < 60; i++) {
                host.runFrame(1000 + i * 16);
            }
            // 恰好一行 pool。
            const pools = parseLines(engine.diagnostics.files()['pool_log.jsonl']);
            expect(pools.length).toBe(1);
            // 第 60 帧。
            expect(pools[0].frame).toBe(60);
            // 含我们建的池。
            const rows = pools[0].pools as Array<Record<string, unknown>>;
            expect(rows.some((r) => r.name === 'diag_pool')).toBe(true);
            // 容量固定 32767。
            const row = rows.find((r) => r.name === 'diag_pool')!;
            expect(row.capacity).toBe(32767);
            expect(row.active).toBe(0);
            // 再跑暂停帧（帧号不变）：不应重复写 pool 行。
            engine.state.requestPause();
            // 第一帧仍是 normal（暂停帧末生效）⇒ 帧号到 61。
            host.runFrame(5000);
            // 第二帧才是 paused（帧号停在 61）。
            host.runFrame(5100);
            const pools2 = parseLines(engine.diagnostics.files()['pool_log.jsonl']);
            expect(pools2.length).toBe(1);
            // 暂停帧仍写 perf（帧号停在 61）。
            const perf = parseLines(engine.diagnostics.files()['perf_log.jsonl']);
            expect(perf.length).toBe(62);
            expect(perf[60].frame).toBe(61);
            expect(perf[61].frame).toBe(61);
        } finally {
            lua.close();
        }
    });

    it('records only uncaught L3 raises and L4 terminates in errors.jsonl', async () => {
        // 开启诊断启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider, { diagnostics: true });
        try {
            // 1) 被 pcall 接住的 L3：不写（原生 E11：未捕获才写）。
            const caught = lua.lua.doStringSync(
                'local ok, err = pcall(wag.draw.draw_image, "x", 0, 0, 0, 0, 10, 10); return tostring(ok)',
            );
            expect(caught).toBe('false');
            expect(engine.diagnostics.files()['errors.jsonl']).toBe('');
            // 2) 钩子里未捕获的 L3：写一行 raise。
            lua.lua.doStringSync(
                'wag.hook.on_frame_main = function(info) wag.draw.draw_image("x", 0, 0, 0, 0, 10, 10) end',
            );
            const host = new EngineHost(engine, lua, null);
            host.runFrame(1000);
            // 3) 触发一条 L4：wag.fail{ level = 4 }（pcall 接住也是 L4）。
            lua.lua.doStringSync(
                'pcall(wag.fail, { level = 4, where = "diag", got = "x", want = "y", sentence = "诊断终止测试" })',
            );
            // 两行 errors。
            const errors = parseLines(engine.diagnostics.files()['errors.jsonl']);
            expect(errors.length).toBe(2);
            // 第一行是 raise（来自钩子里的未捕获 L3）。
            expect(errors[0].level).toBe('raise');
            expect(errors[0].cls).toBe('boundary_validation');
            expect(errors[0].where).toBe('on_frame_main');
            // 第二行是 terminate，且带我们给的字段。
            expect(errors[1].level).toBe('terminate');
            expect(errors[1].sentence).toBe('诊断终止测试');
            expect(errors[1].where).toBe('diag');
            expect(errors[1].got).toBe('x');
            expect(errors[1].want).toBe('y');
            // 每条都有 sentence 与 file/line 字段（可空）。
            for (const e of errors) {
                expect(typeof e.sentence).toBe('string');
                expect('file' in e).toBe(true);
                expect('line' in e).toBe(true);
            }
        } finally {
            lua.close();
        }
    });

    it('writes nothing when diagnostics are off', async () => {
        // 默认关闭启动。
        const { lua, engine } = await boot(WASM_URI, fsProvider);
        try {
            // 跑几帧并触发一条错误。
            const host = new EngineHost(engine, lua, null);
            host.runFrame(1000);
            lua.lua.doStringSync('pcall(wag.draw.draw_image, "x", 0, 0, 0, 0, 10, 10)');
            // 开关关着，四类文本都是空。
            const files = engine.diagnostics.files();
            expect(files['session.json']).toBe('');
            expect(files['errors.jsonl']).toBe('');
            expect(files['perf_log.jsonl']).toBe('');
            expect(files['pool_log.jsonl']).toBe('');
        } finally {
            lua.close();
        }
    });
});
