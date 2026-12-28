// =============================================================================
//  tests/api-fs.test.ts
//
//  `wag.fs` 文件存取绑定测试（D146–D152，Node 下跑 wasmoon）。
//
//  【测试什么】
//    · 无宿主启动：表存在、pick() 立刻 unsupported、download 不报错
//    · 注入假宿主：pick() → poll 拿到 { id, ok, value = { name, content }, error }
//    · 记录表形状（D8 / D11）：{ id }、{ results }、结果表字段固定
//    · poll 取走即空
//    · 参数校验 L3：download 缺 name / 空 name / content 非字符串
//    · download 原样把 name / content 交给宿主
// =============================================================================

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot, type ContentProvider } from '../src/boot/boot';
import type { FileHost, PickedFile } from '../src/platform/file-transfer';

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

/// 假宿主：记录下载，pick 立刻成功。
function makeFakeHost(): {
    host: FileHost;
    downloads: { name: string; content: string }[];
} {
    // 下载记录。
    const downloads: { name: string; content: string }[] = [];
    // 假宿主。
    const host: FileHost = {
        download: (name, content) => {
            downloads.push({ name, content });
        },
        pick: async (): Promise<PickedFile> => ({ name: 'seedgame.rep', content: 'seedgame-rep 2\n0\n0\n' }),
    };
    return { host, downloads };
}

describe('wag.fs (no host)', () => {
    it('registers file functions with unsupported pick and no-op download', async () => {
        // 无宿主启动（Node 不传 fileHost）。
        const { lua } = await boot(WASM_URI, fsProvider);
        try {
            // 表存在，三个函数都是函数。
            expect(lua.lua.doStringSync('return type(wag.fs.download)')).toBe('function');
            expect(lua.lua.doStringSync('return type(wag.fs.pick)')).toBe('function');
            expect(lua.lua.doStringSync('return type(wag.fs.poll)')).toBe('function');
            // pick 立刻得到 id，结果 unsupported（一次 poll 取走，检查同一结果）。
            expect(lua.lua.doStringSync('return wag.fs.pick().id')).toBe(1);
            expect(
                lua.lua.doStringSync(
                    'local r = wag.fs.poll().results[1]; return (not r.ok) and r.error.type == "unsupported"',
                ),
            ).toBe(true);
            // poll 取走即空。
            expect(lua.lua.doStringSync('return #wag.fs.poll().results')).toBe(0);
            // download 无操作、不报错。
            expect(lua.lua.doStringSync('local ok = pcall(wag.fs.download, "a.txt", "x"); return ok')).toBe(true);
        } finally {
            lua.close();
        }
    });
});

describe('wag.fs (with fake host)', () => {
    it('picks a file through poll() with fixed record-table shape', async () => {
        // 假宿主。
        const { host } = makeFakeHost();
        // 启动。
        const { lua } = await boot(WASM_URI, fsProvider, { fileHost: host });
        try {
            // 发起选择：{ id = 1 }。
            expect(lua.lua.doStringSync('return wag.fs.pick().id')).toBe(1);
            // 等 Promise 完成（微任务）。
            await Promise.resolve();
            // poll：成功结果形状。
            expect(
                lua.lua.doStringSync(
                    'local r = wag.fs.poll().results[1]; return r.ok and r.value.name == "seedgame.rep" and r.value.content == "seedgame-rep 2\\n0\\n0\\n" and r.error ~= nil and r.error.type == nil',
                ),
            ).toBe(true);
            // poll 取走即空。
            expect(lua.lua.doStringSync('return wag.fs.poll().results[1] == nil')).toBe(true);
        } finally {
            lua.close();
        }
    });

    it('passes download name and content through to the host', async () => {
        // 假宿主。
        const { host, downloads } = makeFakeHost();
        // 启动。
        const { lua } = await boot(WASM_URI, fsProvider, { fileHost: host });
        try {
            // 调用命令。
            lua.lua.doStringSync('return wag.fs.download("seedgame.rep", "seedgame-rep 2\\n1\\n1\\n0 0 0\\n")');
            // 宿主收到原样参数。
            expect(downloads).toEqual([{ name: 'seedgame.rep', content: 'seedgame-rep 2\n1\n1\n0 0 0\n' }]);
        } finally {
            lua.close();
        }
    });

    it('rejects bad arguments with L3', async () => {
        // 假宿主。
        const { host } = makeFakeHost();
        // 启动。
        const { lua } = await boot(WASM_URI, fsProvider, { fileHost: host });
        try {
            // 缺 name：L3。
            expect(lua.lua.doStringSync('return pcall(wag.fs.download)')).toBe(false);
            // 空 name：L3。
            expect(lua.lua.doStringSync('return pcall(wag.fs.download, "", "x")')).toBe(false);
            // name 不是字符串：L3。
            expect(lua.lua.doStringSync('return pcall(wag.fs.download, 1, "x")')).toBe(false);
            // 缺 content：L3。
            expect(lua.lua.doStringSync('return pcall(wag.fs.download, "a.txt")')).toBe(false);
            // content 是数字：L3。
            expect(lua.lua.doStringSync('return pcall(wag.fs.download, "a.txt", 1)')).toBe(false);
            // 错误文本带 [L3]。
            const msg = lua.lua.doStringSync(
                'local ok, err = pcall(wag.fs.download, "a.txt", 1); return tostring(err)',
            ) as string;
            expect(msg).toContain('[L3]');
        } finally {
            lua.close();
        }
    });
});
