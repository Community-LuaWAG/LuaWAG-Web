// =============================================================================
//  tests/seedgame-replay.test.ts
//
//  SeedGame 回放模块（Projects/SeedGame/replay.lua）的文件存取流程测试
//  （D146–D152，Node 下跑 wasmoon）。
//
//  【测试什么】
//    · save() 调 wag.fs.download 交出文本，格式仍是 seedgame-rep 2
//    · request_load() / poll_load()：pending → ok（解析回帧）
//    · 取消 / 格式错误 ⇒ failed + 原因
//    · 旧版 seedgame-rep 1（没有 grains 行）仍能读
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

/// SeedGame 的 replay.lua 源码。
const REPLAY_SRC = readFileSync(path.join(ROOT, 'Projects', 'SeedGame', 'replay.lua'), 'utf8');

/// 假宿主：记录下载；pick 的 Promise 由测试控制。
function makeHost(): {
    host: FileHost;
    downloads: { name: string; content: string }[];
    resolvePick: (f: PickedFile) => void;
    rejectPick: (e: unknown) => void;
} {
    // 下载记录。
    const downloads: { name: string; content: string }[] = [];
    // 控制器。
    let resolvePick!: (f: PickedFile) => void;
    let rejectPick!: (e: unknown) => void;
    // 宿主。
    const host: FileHost = {
        download: (name, content) => {
            downloads.push({ name, content });
        },
        pick: () =>
            new Promise<PickedFile>((res, rej) => {
                resolvePick = res;
                rejectPick = rej;
            }),
    };
    return { host, downloads, resolvePick: (f) => resolvePick(f), rejectPick: (e) => rejectPick(e) };
}

/// 启动并把 replay.lua 挂到 Project 层。
async function bootWithReplay(host: FileHost): Promise<{
    lua: Awaited<ReturnType<typeof boot>>['lua'];
}> {
    // 启动（注入假宿主）。
    const { lua } = await boot(WASM_URI, fsProvider, { fileHost: host });
    // 挂到虚拟工程目录。
    lua.lua.mountFile('/game/Luminosa/Project/replay.lua', REPLAY_SRC);
    return { lua };
}

describe('SeedGame replay.lua (file transfer)', () => {
    it('save() downloads a seedgame-rep 2 text and poll_load() reads it back', async () => {
        // 假宿主。
        const h = makeHost();
        // 启动。
        const { lua } = await bootWithReplay(h.host);
        try {
            // 录两帧并保存。
            const saveResult = lua.lua.doStringSync(`
                local R = require('Project.replay')
                R.begin_recording()
                R.record({ left = true, right = false, jump = true }, 1 / 60)
                R.record({ left = false, right = true, jump = false }, 1 / 60)
                local ok, err = R.save()
                return tostring(ok) .. ' ' .. tostring(err)
            `);
            expect(saveResult).toBe('true nil');
            // 下载了一次，文件名固定。
            expect(h.downloads).toHaveLength(1);
            expect(h.downloads[0]?.name).toBe('seedgame.rep');
            // 文本头部正确，帧行正确。
            const text = h.downloads[0]?.content ?? '';
            expect(text.startsWith('seedgame-rep 2\n2\n2\n')).toBe(true);
            expect(text).toContain('1 0 1\n');
            expect(text).toContain('0 1 0\n');

            // 请求读取。
            expect(lua.lua.doStringSync('return require("Project.replay").request_load()')).toBe(1);
            // 还没选：pending。
            expect(lua.lua.doStringSync('return (require("Project.replay").poll_load())')).toBe('pending');
            // 宿主交回同一份文本。
            h.resolvePick({ name: 'seedgame.rep', content: text });
            await Promise.resolve();
            // 读回成功。
            expect(lua.lua.doStringSync('return (require("Project.replay").poll_load())')).toBe('ok');
            // 帧数与第一帧输入。
            expect(
                lua.lua.doStringSync(
                    'local R = require("Project.replay"); R.begin_playback(); local c = R.next_controls(); return tostring(c.left) .. tostring(c.right) .. tostring(c.jump)',
                ),
            ).toBe('truefalsetrue');
        } finally {
            lua.close();
        }
    });

    it('cancellation and bad format are reported as failed', async () => {
        // 假宿主。
        const h = makeHost();
        // 启动。
        const { lua } = await bootWithReplay(h.host);
        try {
            // 取消。
            lua.lua.doStringSync('require("Project.replay").request_load()');
            h.rejectPick({ type: 'cancelled', message: '用户取消' });
            await Promise.resolve();
            expect(lua.lua.doStringSync('local s, d = require("Project.replay").poll_load(); return s .. " " .. tostring(d)')).toBe(
                'failed cancelled',
            );
            // 格式错。
            lua.lua.doStringSync('require("Project.replay").request_load()');
            h.resolvePick({ name: 'bad.rep', content: 'not a rep\n' });
            await Promise.resolve();
            expect(lua.lua.doStringSync('local s, d = require("Project.replay").poll_load(); return s .. " " .. tostring(d)')).toBe(
                'failed bad header',
            );
        } finally {
            lua.close();
        }
    });

    it('still reads the older seedgame-rep 1 format', async () => {
        // 假宿主。
        const h = makeHost();
        // 启动。
        const { lua } = await bootWithReplay(h.host);
        try {
            // 请求读取。
            lua.lua.doStringSync('require("Project.replay").request_load()');
            // 旧格式：第二行是 grains，没有单独的 grains 行。
            h.resolvePick({ name: 'old.rep', content: 'seedgame-rep 1\n3\n1 0 0\n0 1 0\n0 0 1\n' });
            await Promise.resolve();
            expect(lua.lua.doStringSync('return (require("Project.replay").poll_load())')).toBe('ok');
            // 帧数与 grains 都来自旧格式。
            expect(lua.lua.doStringSync('local R = require("Project.replay"); return R.total_grains')).toBe(3);
        } finally {
            lua.close();
        }
    });
});
