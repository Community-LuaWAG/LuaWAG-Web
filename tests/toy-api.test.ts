// =============================================================================
//  tests/toy-api.test.ts
//
//  `wag.toy` 绑定测试（D137–D145，Node 下跑 wasmoon）。
//
//  【测试什么】
//    · 非 Toy 启动：wag.toy 表存在、available() = false、请求立刻 unsupported
//    · 注入假 SDK 启动：available() = true；请求 → poll 拿到值
//    · 记录表形状（D8）：{ id }、{ results }、结果表 { id, ok, value, error }
//    · 参数校验 L3：is_support(1)、cloud_set 值非字符串、rank_submit 缺 score 等
//    · 参数原样传给 SDK：cloud_get / rank_list / rank_my / rank_clear
// =============================================================================

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot, type ContentProvider } from '../src/boot/boot';
import type { ToySdkLike } from '../src/toy/sdk';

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

/// 假 SDK：记录调用，返回值可控。
function makeFakeSdk(): {
    sdk: ToySdkLike;
    calls: { method: string; args: unknown[] }[];
} {
    // 调用记录。
    const calls: { method: string; args: unknown[] }[] = [];
    // 假 SDK（方法都立刻解析，方便测形状）。
    const sdk: ToySdkLike = {
        isSupport: async (a) => {
            calls.push({ method: 'isSupport', args: [a] });
            return true;
        },
        getUserProfile: async () => {
            calls.push({ method: 'getUserProfile', args: [] });
            return { avatar: 'https://x/a.png', nickname: 'n', level: 3, toyOpenId: 'o1' };
        },
        getCloudStorage: async (keys) => {
            calls.push({ method: 'getCloudStorage', args: [keys] });
            return { best: '120' };
        },
        setCloudStorage: async (items) => {
            calls.push({ method: 'setCloudStorage', args: [items] });
        },
        removeCloudStorage: async (keys) => {
            calls.push({ method: 'removeCloudStorage', args: [keys] });
        },
        submitScore: async (req) => {
            calls.push({ method: 'submitScore', args: [req] });
            return { score: 120 };
        },
        getRankList: async (req) => {
            calls.push({ method: 'getRankList', args: [req] });
            return [{ rank: 1, score: 120, nickname: 'n', avatar: 'a', scoreNote: '' }];
        },
        getMyRank: async (req) => {
            calls.push({ method: 'getMyRank', args: [req] });
            return { ranked: true, rank: 1, score: 120, scoreNote: '' };
        },
        clearScore: async (req) => {
            calls.push({ method: 'clearScore', args: [req] });
        },
    };
    return { sdk, calls };
}

describe('wag.toy (non-Toy)', () => {
    it('registers the table with available()=false and unsupported requests', async () => {
        // 非 Toy 启动。
        const { lua } = await boot(WASM_URI, fsProvider);
        try {
            // 表存在。
            expect(lua.lua.doStringSync('return type(wag.toy)')).toBe('table');
            // available = false。
            expect(lua.lua.doStringSync('return wag.toy.available().value')).toBe(false);
            // 请求立刻进队列（unsupported）。
            expect(lua.lua.doStringSync('return wag.toy.is_support("x").id')).toBe(1);
            expect(lua.lua.doStringSync('return wag.toy.poll().results[1].ok')).toBe(false);
            expect(lua.lua.doStringSync('return wag.toy.poll().results[1] == nil')).toBe(true);
            // poll 取走即空。
            expect(lua.lua.doStringSync('return #wag.toy.poll().results')).toBe(0);
        } finally {
            lua.close();
        }
    });
});

describe('wag.toy (with fake SDK)', () => {
    it('reports available and returns request results through poll()', async () => {
        // 假 SDK。
        const { sdk, calls } = makeFakeSdk();
        // 启动。
        const { lua } = await boot(WASM_URI, fsProvider, { toy: sdk });
        try {
            // 可用。
            expect(lua.lua.doStringSync('return wag.toy.available().value')).toBe(true);
            // 用户资料：{ id = 1 }。
            expect(lua.lua.doStringSync('return wag.toy.user_profile().id')).toBe(1);
            // 等 Promise 完成（微任务）。
            await Promise.resolve();
            // poll：结果表形状。
            expect(lua.lua.doStringSync('local r = wag.toy.poll().results[1]; return r.id')).toBe(1);
            expect(lua.lua.doStringSync('return wag.toy.poll().results[1] == nil')).toBe(true);
            // 需要重新发起并等微任务后检查字段。
            lua.lua.doStringSync('return wag.toy.user_profile().id');
            await Promise.resolve();
            const r = lua.lua.doStringSync(
                'local r = wag.toy.poll().results[1]; return r.ok and r.value.nickname and r.value.level and r.error ~= nil and r.error.type == nil',
            );
            expect(r).toBe(true);
            // 调用记录。
            expect(calls[0]).toEqual({ method: 'getUserProfile', args: [] });
        } finally {
            lua.close();
        }
    });

    it('passes table arguments through to the SDK', async () => {
        // 假 SDK。
        const { sdk, calls } = makeFakeSdk();
        // 启动。
        const { lua } = await boot(WASM_URI, fsProvider, { toy: sdk });
        try {
            // 云存储读取（带 keys）。
            lua.lua.doStringSync('return wag.toy.cloud_get({ "a", "b" }).id');
            // 云存储写入。
            lua.lua.doStringSync('return wag.toy.cloud_set({ best = "120" }).id');
            // 提交成绩。
            lua.lua.doStringSync('return wag.toy.rank_submit({ score = 120, board = 2, scoreNote = "note" }).id');
            // 榜单。
            lua.lua.doStringSync('return wag.toy.rank_list({ board = 1, period = "week", limit = 20, withScoreNote = true }).id');
            // 我的名次。
            lua.lua.doStringSync('return wag.toy.rank_my({ board = 3, period = "day" }).id');
            // 清除。
            lua.lua.doStringSync('return wag.toy.rank_clear({ boards = { 1, 3 } }).id');
            // 等微任务（逐个 Promise 解析）。
            for (let i = 0; i < 8; i++) {
                await Promise.resolve();
            }
            // 检查参数。
            expect(calls.find((c) => c.method === 'getCloudStorage')?.args[0]).toEqual(['a', 'b']);
            expect(calls.find((c) => c.method === 'setCloudStorage')?.args[0]).toEqual({ best: '120' });
            expect(calls.find((c) => c.method === 'submitScore')?.args[0]).toEqual({
                score: 120,
                board: 2,
                scoreNote: 'note',
            });
            expect(calls.find((c) => c.method === 'getRankList')?.args[0]).toEqual({
                board: 1,
                period: 'week',
                limit: 20,
                withScoreNote: true,
            });
            expect(calls.find((c) => c.method === 'getMyRank')?.args[0]).toEqual({ board: 3, period: 'day' });
            expect(calls.find((c) => c.method === 'clearScore')?.args[0]).toEqual({ boards: [1, 3] });
        } finally {
            lua.close();
        }
    });

    it('returns an array value as a 1-based Lua array', async () => {
        // 假 SDK。
        const { sdk } = makeFakeSdk();
        // 启动。
        const { lua } = await boot(WASM_URI, fsProvider, { toy: sdk });
        try {
            // 榜单请求。
            lua.lua.doStringSync('return wag.toy.rank_list().id');
            // 等微任务。
            await Promise.resolve();
            // 数组是 1 基（D9）：第 1 项有 rank 字段。
            expect(lua.lua.doStringSync('local r = wag.toy.poll().results[1]; return r.value[1].rank')).toBe(1);
        } finally {
            lua.close();
        }
    });

    it('rejects bad arguments with L3', async () => {
        // 假 SDK。
        const { sdk } = makeFakeSdk();
        // 启动。
        const { lua } = await boot(WASM_URI, fsProvider, { toy: sdk });
        try {
            // is_support(1)：L3。
            const a = lua.lua.doStringSync(
                'local ok, err = pcall(wag.toy.is_support, 1); return ok and "ok" or tostring(err)',
            ) as string;
            expect(a).toContain('[L3]');
            // is_support("")：L3。
            expect(lua.lua.doStringSync('return pcall(wag.toy.is_support, "")')).toBe(false);
            // cloud_set("x")：L3。
            expect(lua.lua.doStringSync('return pcall(wag.toy.cloud_set, "x")')).toBe(false);
            // cloud_set({ k = 1 })：值不是字符串 ⇒ L3。
            const b = lua.lua.doStringSync(
                'local ok, err = pcall(wag.toy.cloud_set, { k = 1 }); return ok and "ok" or tostring(err)',
            ) as string;
            expect(b).toContain('[L3]');
            // cloud_remove()：缺 keys ⇒ L3。
            expect(lua.lua.doStringSync('return pcall(wag.toy.cloud_remove)')).toBe(false);
            // rank_submit()：缺表 ⇒ L3。
            expect(lua.lua.doStringSync('return pcall(wag.toy.rank_submit)')).toBe(false);
            // rank_submit({})：缺 score ⇒ L3。
            expect(lua.lua.doStringSync('return pcall(wag.toy.rank_submit, {})')).toBe(false);
            // rank_submit({ score = 1.5 })：非整数 ⇒ L3。
            expect(lua.lua.doStringSync('return pcall(wag.toy.rank_submit, { score = 1.5 })')).toBe(false);
            // rank_list({ period = "year" })：非法周期 ⇒ L3。
            expect(lua.lua.doStringSync('return pcall(wag.toy.rank_list, { period = "year" })')).toBe(false);
            // rank_clear({ boards = { 6 } })：越界 ⇒ L3。
            expect(lua.lua.doStringSync('return pcall(wag.toy.rank_clear, { boards = { 6 } })')).toBe(false);
        } finally {
            lua.close();
        }
    });
});
