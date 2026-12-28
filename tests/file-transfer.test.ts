// =============================================================================
//  tests/file-transfer.test.ts
//
//  文件存取桥（src/platform/file-transfer.ts）的纯 TS 测试（D146–D152）。
//
//  【测试什么】
//    · 无宿主（Node / 非浏览器）：pick 立刻 unsupported、download 无操作
//    · 成功：宿主 Promise 解析后进队列，poll 取到 { id, ok, value }
//    · 取消 / 读取失败：错误归一化进 error
//    · 宿主同步抛错：同样变成失败结果（不让异常逃出）
//    · 无瞬时激活：不调宿主，直接 not_activated
//    · 并发：一次未完成的 pick 期间再调 ⇒ busy，且不调宿主
//    · 队列上限：满则丢最旧，只记一次 L2
//    · download 宿主抛错：只记 L2，不抛出
//    · dispose：迟到结果丢弃
// =============================================================================

import { describe, expect, it } from 'vitest';
import { FileTransfer, normalizeFileError, FILE_RESULT_QUEUE_CAP } from '../src/platform/file-transfer';
import type { FileHost, PickedFile } from '../src/platform/file-transfer';

/// 造一个假宿主：记录调用，pick 的结果可控。
function makeHost(): {
    host: FileHost;
    downloads: { name: string; content: string }[];
    pickCalls: number;
    resolvePick: (f: PickedFile) => void;
    rejectPick: (e: unknown) => void;
} {
    // 下载记录。
    const downloads: { name: string; content: string }[] = [];
    // pick 调用次数。
    let pickCalls = 0;
    // pick 的 Promise 控制器。
    let resolvePick!: (f: PickedFile) => void;
    let rejectPick!: (e: unknown) => void;
    // 每次 pick 新建一个 Promise，测试手动控制它。
    const host: FileHost = {
        download: (name, content) => {
            downloads.push({ name, content });
        },
        pick: () => {
            pickCalls++;
            return new Promise<PickedFile>((res, rej) => {
                resolvePick = res;
                rejectPick = rej;
            });
        },
    };
    return {
        host,
        downloads,
        get pickCalls() {
            return pickCalls;
        },
        resolvePick: (f) => resolvePick(f),
        rejectPick: (e) => rejectPick(e),
    } as {
        host: FileHost;
        downloads: { name: string; content: string }[];
        pickCalls: number;
        resolvePick: (f: PickedFile) => void;
        rejectPick: (e: unknown) => void;
    };
}

describe('FileTransfer (no host)', () => {
    it('pick fails with unsupported and download is a no-op', () => {
        // 无宿主。
        const bridge = new FileTransfer(null);
        // 发起选择：立刻得到 id。
        const id = bridge.pick();
        expect(id).toBe(1);
        // poll：立刻有结果，type = unsupported。
        const results = bridge.poll();
        expect(results).toHaveLength(1);
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error?.type).toBe('unsupported');
        // poll 取走即空。
        expect(bridge.poll()).toHaveLength(0);
        // 下载：不抛错，也没有宿主可调。
        expect(() => bridge.download('a.txt', 'x')).not.toThrow();
    });
});

describe('FileTransfer (fake host)', () => {
    it('resolves a pick into the queue and poll takes it', async () => {
        // 假宿主。
        const h = makeHost();
        // 桥（激活检查默认放行：Node 没有 navigator）。
        const bridge = new FileTransfer(h.host);
        // 发起选择。
        expect(bridge.pick()).toBe(1);
        // 宿主真的被调了。
        expect(h.pickCalls).toBe(1);
        // 解析。
        h.resolvePick({ name: 'seedgame.rep', content: 'seedgame-rep 2\n' });
        // 等微任务。
        await Promise.resolve();
        // poll 取到结果。
        const results = bridge.poll();
        expect(results).toHaveLength(1);
        expect(results[0]).toEqual({
            id: 1,
            ok: true,
            value: { name: 'seedgame.rep', content: 'seedgame-rep 2\n' },
            error: null,
        });
        // 取走即空。
        expect(bridge.poll()).toHaveLength(0);
    });

    it('normalizes cancellation and read failures', async () => {
        // 假宿主。
        const h = makeHost();
        // 桥。
        const bridge = new FileTransfer(h.host);
        // 第一次：用户取消。
        bridge.pick();
        // 宿主按约定 reject `{ type: 'cancelled' }`。
        h.rejectPick({ type: 'cancelled', message: '用户取消' });
        await Promise.resolve();
        // 第一次结果。
        const first = bridge.poll();
        expect(first[0]?.ok).toBe(false);
        expect(first[0]?.error?.type).toBe('cancelled');
        // 第二次：普通 Error ⇒ read_failed。
        bridge.pick();
        // 普通错误。
        h.rejectPick(new Error('磁盘读失败'));
        await Promise.resolve();
        // 第二次结果。
        const second = bridge.poll();
        expect(second[0]?.ok).toBe(false);
        expect(second[0]?.error?.type).toBe('read_failed');
        expect(second[0]?.error?.message).toContain('磁盘读失败');
    });

    it('turns a synchronous host throw into a failed result', async () => {
        // 同步抛错的宿主。
        const host: FileHost = {
            download: () => undefined,
            pick: () => {
                throw new Error('宿主炸了');
            },
        };
        // 桥。
        const bridge = new FileTransfer(host);
        // 发起选择：不抛，进队列。
        expect(bridge.pick()).toBe(1);
        // 立刻有结果。
        const results = bridge.poll();
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error?.type).toBe('read_failed');
    });

    it('rejects when there is no transient activation', () => {
        // 假宿主。
        const h = makeHost();
        // 桥：激活检查恒 false。
        const bridge = new FileTransfer(h.host, { activationActive: () => false });
        // 发起选择。
        bridge.pick();
        // 不弹框（宿主未被调）。
        expect(h.pickCalls).toBe(0);
        // 结果 not_activated。
        const results = bridge.poll();
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error?.type).toBe('not_activated');
    });

    it('rejects a second pick while one is pending', async () => {
        // 假宿主。
        const h = makeHost();
        // 桥。
        const bridge = new FileTransfer(h.host);
        // 第一次。
        expect(bridge.pick()).toBe(1);
        // 第二次：busy，且不再调宿主。
        expect(bridge.pick()).toBe(2);
        expect(h.pickCalls).toBe(1);
        // 先取到 busy 结果。
        const results = bridge.poll();
        expect(results).toHaveLength(1);
        expect(results[0]?.id).toBe(2);
        expect(results[0]?.error?.type).toBe('busy');
        // 完成第一次。
        h.resolvePick({ name: 'a', content: 'b' });
        await Promise.resolve();
        // 现在可以再次选择。
        expect(bridge.pick()).toBe(3);
        expect(h.pickCalls).toBe(2);
        // 收尾。
        h.resolvePick({ name: 'c', content: 'd' });
        await Promise.resolve();
        expect(bridge.poll()).toHaveLength(2);
    });

    it('downloads through the host and swallows host errors as L2', () => {
        // 下载记录。
        const downloads: { name: string; content: string }[] = [];
        // 抛错宿主。
        const host: FileHost = {
            download: (name, content) => {
                downloads.push({ name, content });
                throw new Error('下载被阻止');
            },
            pick: () => Promise.reject(new Error('unused')),
        };
        // 日志记录。
        const logs: string[] = [];
        // 桥。
        const bridge = new FileTransfer(host, { log: (m) => logs.push(m) });
        // 下载：不抛错。
        expect(() => bridge.download('seedgame.rep', 'seedgame-rep 2\n')).not.toThrow();
        // 宿主收到了参数。
        expect(downloads).toEqual([{ name: 'seedgame.rep', content: 'seedgame-rep 2\n' }]);
        // 记了一条 L2。
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain('下载失败');
    });

    it('caps the queue and logs once when dropping the oldest', () => {
        // 日志记录。
        const logs: string[] = [];
        // 无宿主：每次 pick 立刻入队，方便灌满队列。
        const bridge = new FileTransfer(null, { queueCap: 3, log: (m) => logs.push(m) });
        // 灌 5 条。
        for (let i = 0; i < 5; i++) {
            bridge.pick();
        }
        // 只剩最后 3 条（id 3..5）。
        const results = bridge.poll();
        expect(results).toHaveLength(3);
        expect(results.map((r) => r.id)).toEqual([3, 4, 5]);
        // 只记一次 L2。
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain('队列已满');
    });

    it('default cap is 16', () => {
        // 默认常量。
        expect(FILE_RESULT_QUEUE_CAP).toBe(16);
        // 无宿主灌 20 条。
        const bridge = new FileTransfer(null);
        for (let i = 0; i < 20; i++) {
            bridge.pick();
        }
        // 剩 16 条。
        expect(bridge.poll()).toHaveLength(16);
    });

    it('drops late results after dispose', async () => {
        // 假宿主。
        const h = makeHost();
        // 桥。
        const bridge = new FileTransfer(h.host);
        // 发起选择。
        bridge.pick();
        // 释放。
        bridge.dispose();
        // 宿主迟到解析。
        h.resolvePick({ name: 'late', content: 'x' });
        await Promise.resolve();
        // 没有结果进队列。
        expect(bridge.poll()).toHaveLength(0);
    });
});

describe('normalizeFileError', () => {
    it('keeps known type and defaults to read_failed', () => {
        // 已知 type。
        expect(normalizeFileError({ type: 'cancelled', message: 'm' })).toEqual({ type: 'cancelled', message: 'm' });
        // 未知形态：read_failed。
        expect(normalizeFileError(new Error('x'))).toEqual({ type: 'read_failed', message: 'x' });
        // 非对象。
        expect(normalizeFileError('oops')).toEqual({ type: 'read_failed', message: 'oops' });
    });
});
