// =============================================================================
//  tests/toy-bridge.test.ts
//
//  Toy 桥（src/toy/bridge.ts）的纯 TS 测试（D137–D145）。
//
//  【测试什么】
//    · 非 Toy（sdk = null）：available false、请求立刻 unsupported、poll 取走即空
//    · 成功：Promise 解析后进队列，poll 取到 { id, ok, value }
//    · 失败：SDK 的 { type, code, message } 归一化进 error
//    · 同步抛错：同样变成失败结果（不让异常逃出）
//    · 队列上限：满则丢最旧，只记一次 L2
//    · 超时：不 resolve 的请求在超时后给 timeout，迟到结果丢弃
//    · activationActive：Node 下无 navigator ⇒ false
// =============================================================================

import { describe, expect, it, vi } from 'vitest';
import { ToyBridge, normalizeToyError, TOY_REQUEST_TIMEOUT_MS } from '../src/toy/bridge';
import type { ToySdkLike } from '../src/toy/sdk';

/// 造一个最小的假 SDK：方法都返回可控制的 Promise。
function makeSdk(overrides?: Partial<ToySdkLike>): {
    sdk: ToySdkLike;
    calls: { method: string; args: unknown[] }[];
    resolveProfile: (v: unknown) => void;
    rejectProfile: (e: unknown) => void;
} {
    // 调用记录。
    const calls: { method: string; args: unknown[] }[] = [];
    // profile 的 Promise 控制器。
    let resolveProfile!: (v: unknown) => void;
    let rejectProfile!: (e: unknown) => void;
    const profile = new Promise<unknown>((res, rej) => {
        resolveProfile = res;
        rejectProfile = rej;
    });
    // 假 SDK。
    const sdk: ToySdkLike = {
        isSupport: (a: string) => {
            calls.push({ method: 'isSupport', args: [a] });
            return Promise.resolve(true);
        },
        getUserProfile: () => {
            calls.push({ method: 'getUserProfile', args: [] });
            return profile;
        },
        getCloudStorage: (keys?: string[]) => {
            calls.push({ method: 'getCloudStorage', args: [keys] });
            return Promise.resolve({});
        },
        setCloudStorage: (items: Record<string, string>) => {
            calls.push({ method: 'setCloudStorage', args: [items] });
            return Promise.resolve();
        },
        removeCloudStorage: (keys: string[]) => {
            calls.push({ method: 'removeCloudStorage', args: [keys] });
            return Promise.resolve();
        },
        submitScore: (req: Record<string, unknown>) => {
            calls.push({ method: 'submitScore', args: [req] });
            return Promise.resolve({ score: 1 });
        },
        getRankList: (req?: Record<string, unknown>) => {
            calls.push({ method: 'getRankList', args: [req] });
            return Promise.resolve([]);
        },
        getMyRank: (req?: Record<string, unknown>) => {
            calls.push({ method: 'getMyRank', args: [req] });
            return Promise.resolve({});
        },
        clearScore: (req?: Record<string, unknown>) => {
            calls.push({ method: 'clearScore', args: [req] });
            return Promise.resolve();
        },
        ...overrides,
    };
    return { sdk, calls, resolveProfile, rejectProfile };
}

describe('ToyBridge (non-Toy)', () => {
    it('available is false and requests immediately fail with unsupported', () => {
        // 非 Toy：sdk = null。
        const bridge = new ToyBridge(null);
        // 不可用。
        expect(bridge.available()).toBe(false);
        // 发起请求：立刻得到 id。
        const id = bridge.isSupport('getUserProfile');
        expect(id).toBe(1);
        // poll：立刻有结果，type = unsupported。
        const results = bridge.poll();
        expect(results).toHaveLength(1);
        expect(results[0].id).toBe(1);
        expect(results[0].ok).toBe(false);
        expect(results[0].error?.type).toBe('unsupported');
        // 取走即空。
        expect(bridge.poll()).toEqual([]);
    });

    it('ids increase monotonically and never reuse', () => {
        // 非 Toy 桥也能拿 id。
        const bridge = new ToyBridge(null);
        expect(bridge.userProfile()).toBe(1);
        expect(bridge.userProfile()).toBe(2);
        // 取走结果。
        bridge.poll();
        expect(bridge.userProfile()).toBe(3);
    });
});

describe('ToyBridge (with SDK)', () => {
    it('resolves a request into the queue', async () => {
        // 假 SDK。
        const { sdk, resolveProfile } = makeSdk();
        // 桥。
        const bridge = new ToyBridge(sdk);
        // 发起。
        const id = bridge.userProfile();
        // 立刻 poll：还没有结果（Promise 未完成）。
        expect(bridge.poll()).toEqual([]);
        // 解析 Promise。
        resolveProfile({ avatar: 'a', nickname: 'n' });
        // 等微任务。
        await Promise.resolve();
        // poll：取到结果。
        const results = bridge.poll();
        expect(results).toHaveLength(1);
        expect(results[0]).toEqual({ id, ok: true, value: { avatar: 'a', nickname: 'n' }, error: null });
    });

    it('normalizes a rejected SDK error', async () => {
        // 假 SDK。
        const { sdk, rejectProfile } = makeSdk();
        // 桥。
        const bridge = new ToyBridge(sdk);
        // 发起。
        const id = bridge.userProfile();
        // 拒绝（SDK 的错误形状）。
        rejectProfile({ type: 'not_logged_in', code: 0, message: '[ToySDK] not logged in' });
        // 等微任务。
        await Promise.resolve();
        // 结果。
        const r = bridge.poll()[0];
        expect(r.id).toBe(id);
        expect(r.ok).toBe(false);
        expect(r.value).toBeUndefined();
        expect(r.error).toEqual({ type: 'not_logged_in', code: 0, message: '[ToySDK] not logged in' });
    });

    it('turns a synchronous throw into a failed result', async () => {
        // 假 SDK：isSupport 同步抛错。
        const { sdk } = makeSdk({
            isSupport: () => {
                throw new Error('boom');
            },
        });
        // 桥。
        const bridge = new ToyBridge(sdk);
        // 发起。
        const id = bridge.isSupport('x');
        // 等微任务。
        await Promise.resolve();
        // 结果：失败，type = unknown（普通 Error 没有 type）。
        const r = bridge.poll()[0];
        expect(r.id).toBe(id);
        expect(r.ok).toBe(false);
        expect(r.error?.type).toBe('unknown');
        expect(r.error?.message).toBe('boom');
    });

    it('drops the oldest result and logs once when the queue is full', async () => {
        // 队列上限 2。
        const logs: string[] = [];
        const { sdk } = makeSdk();
        const bridge = new ToyBridge(sdk, { queueCap: 2, log: (m) => logs.push(m) });
        // 非 Toy 桥会立刻入队；用 null 桥来快速塞满（不依赖 SDK 时序）。
        const nullBridge = new ToyBridge(null, { queueCap: 2, log: (m) => logs.push(m) });
        // 塞 3 条。
        nullBridge.isSupport('a');
        nullBridge.isSupport('b');
        nullBridge.isSupport('c');
        // 只剩后两条。
        const results = nullBridge.poll();
        expect(results.map((r) => r.id)).toEqual([2, 3]);
        // L2 只记一次。
        expect(logs.filter((m) => m.includes('队列已满'))).toHaveLength(1);
        // 另外的桥没被污染。
        expect(bridge.poll()).toEqual([]);
    });

    it('times out a request that never settles and drops a late result', async () => {
        // 用假定时器。
        vi.useFakeTimers();
        try {
            // 假 SDK。
            const { sdk, resolveProfile } = makeSdk();
            // 短超时。
            const bridge = new ToyBridge(sdk, { timeoutMs: 1000 });
            // 发起。
            const id = bridge.userProfile();
            // 推进时间过超时。
            vi.advanceTimersByTime(1000);
            // 结果：timeout。
            const r = bridge.poll()[0];
            expect(r.id).toBe(id);
            expect(r.ok).toBe(false);
            expect(r.error?.type).toBe('timeout');
            // 迟到的结果：丢弃（队列仍空）。
            resolveProfile({ avatar: 'a' });
            await Promise.resolve();
            expect(bridge.poll()).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('passes the SDK arguments through', async () => {
        // 假 SDK。
        const { sdk, calls } = makeSdk();
        // 桥。
        const bridge = new ToyBridge(sdk);
        // 云存储：不传 keys ⇒ undefined；传 keys 原样。
        bridge.cloudGet();
        bridge.cloudGet(['a', 'b']);
        bridge.cloudSet({ k: 'v' });
        bridge.cloudRemove(['k']);
        // 排行榜。
        bridge.rankSubmit({ score: 5 });
        bridge.rankList({ board: 2 });
        bridge.rankMy();
        bridge.rankClear({ boards: [1] });
        // 等微任务。
        await Promise.resolve();
        await Promise.resolve();
        // 检查参数。
        expect(calls.map((c) => c.method)).toEqual([
            'getCloudStorage',
            'getCloudStorage',
            'setCloudStorage',
            'removeCloudStorage',
            'submitScore',
            'getRankList',
            'getMyRank',
            'clearScore',
        ]);
        expect(calls[0].args[0]).toBeUndefined();
        expect(calls[1].args[0]).toEqual(['a', 'b']);
        expect(calls[2].args[0]).toEqual({ k: 'v' });
        expect(calls[4].args[0]).toEqual({ score: 5 });
        expect(calls[7].args[0]).toEqual({ boards: [1] });
    });

    it('activationActive is false without a browser gesture', () => {
        // Node 下没有 navigator.userActivation ⇒ false。
        const bridge = new ToyBridge(null);
        expect(bridge.activationActive()).toBe(false);
    });
});

describe('normalizeToyError', () => {
    it('keeps type/code/message for SDK-shaped errors', () => {
        expect(normalizeToyError({ type: 'http_error', code: 307044, message: '[ToySDK] rate' })).toEqual({
            type: 'http_error',
            code: 307044,
            message: '[ToySDK] rate',
        });
    });

    it('falls back to unknown for non-objects', () => {
        expect(normalizeToyError('nope')).toEqual({ type: 'unknown', code: null, message: 'nope' });
        expect(normalizeToyError(null)).toEqual({ type: 'unknown', code: null, message: 'null' });
    });

    it('defaults timeout constant to 15s', () => {
        expect(TOY_REQUEST_TIMEOUT_MS).toBe(15000);
    });
});
