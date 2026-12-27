// =============================================================================
//  src/toy/bridge.ts
//
//  Toy 桥：请求 → 结果队列（D137–D145）。
//
//  【它做什么】把 SDK 的 Promise 结果收进队列，让 Lua 用 `wag.toy.poll()` 取走；
//    负责请求 id、超时、错误归一化、队列上限与“非 Toy 构建”的 stub 行为。
//
//  【为什么不让引擎回调 Lua】Promise 在任意微任务里完成，直接回调脚本会破坏
//    帧内时序（公理 14：引擎回调脚本的位置是封闭清单）。轮询把“何时看到结果”
//    交给脚本，和原生 Steam 的 poll() 同型。
//
//  【为什么纯 TS、不碰 DOM】Node 测试直接注入假 SDK；浏览器里由 sdk.ts 从
//    window.toy 取。
// =============================================================================

import type { ToySdkLike } from './sdk';

/// 归一化后的 SDK 错误。
export interface ToyError {
    /// 粗分类（SDK 的 error.type；桥自己的失败用 unsupported / timeout）。
    type: string;
    /// SDK 错误码（没有为 null）。
    code: number | null;
    /// 原文（保留 [ToySDK] 前缀）。
    message: string;
}

/// 一次请求的结果（poll() 的一项）。
export interface ToyResult {
    /// 请求 id（单调递增，永不复用）。
    id: number;
    /// 是否成功。
    ok: boolean;
    /// 成功时的值（SDK 返回值的原样 JSON 形态）。
    value?: unknown;
    /// 失败时的错误；成功时为 null。
    error: ToyError | null;
}

/// 桥的配置。
export interface ToyBridgeOptions {
    /// 单请求超时（毫秒）；默认 15000。
    timeoutMs?: number;
    /// 结果队列上限；默认 256。
    queueCap?: number;
    /// L2 日志回调（队列满丢最旧时记一次）。
    log?: (message: string) => void;
}

/// 默认超时（毫秒）。SDK 自己的父页面握手超时是 10 秒，调用层留余量。
export const TOY_REQUEST_TIMEOUT_MS = 15000;

/// 结果队列上限。
export const TOY_RESULT_QUEUE_CAP = 256;

/// 把 SDK 抛出的错误归一化。
///
/// 【判据】SDK 的错误是 `{ type, code, message }`；普通 Error / 非对象按 unknown。
export function normalizeToyError(e: unknown): ToyError {
    // 对象形态：取 type / code / message。
    if (e !== null && typeof e === 'object') {
        const o = e as { type?: unknown; code?: unknown; message?: unknown };
        // type：字符串才用。
        const type = typeof o.type === 'string' && o.type !== '' ? o.type : 'unknown';
        // code：数字才用。
        const code = typeof o.code === 'number' && Number.isFinite(o.code) ? o.code : null;
        // message：字符串才用；否则 String(e)。
        const message = typeof o.message === 'string' ? o.message : String(e);
        return { type, code, message };
    }
    // 非对象：unknown。
    return { type: 'unknown', code: null, message: String(e) };
}

/// Toy 桥。
export class ToyBridge {
    /// SDK（null = 非 Toy 构建或 SDK 缺失）。
    private readonly sdk: ToySdkLike | null;
    /// 单请求超时。
    private readonly timeoutMs: number;
    /// 结果队列上限。
    private readonly queueCap: number;
    /// L2 日志。
    private readonly log: (message: string) => void;
    /// 下一个请求 id（从 1 开始）。
    private nextId = 1;
    /// 结果队列（poll 取走）。
    private queue: ToyResult[] = [];
    /// 队列满丢最旧的 L2 是否已记过。
    private droppedLogged = false;
    /// 未完成请求的定时器（id → timer）。
    private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();

    /// 构造。
    constructor(sdk: ToySdkLike | null, options?: ToyBridgeOptions) {
        this.sdk = sdk;
        this.timeoutMs = options?.timeoutMs ?? TOY_REQUEST_TIMEOUT_MS;
        this.queueCap = options?.queueCap ?? TOY_RESULT_QUEUE_CAP;
        this.log = options?.log ?? (() => undefined);
    }

    /// 是否可用（Toy 构建且 SDK 就绪）。
    available(): boolean {
        return this.sdk !== null;
    }

    /// 当前是否有用户手势的瞬时激活（D141；读 navigator.userActivation）。
    activationActive(): boolean {
        // Node / 老浏览器没有 navigator：false。
        if (typeof navigator === 'undefined') {
            return false;
        }
        // 读 userActivation（可能不存在）。
        const ua = (navigator as unknown as { userActivation?: { isActive?: boolean } }).userActivation;
        return ua?.isActive === true;
    }

    /// 发起一次请求：立刻返回 id，结果进队列。
    private submit(call: (sdk: ToySdkLike) => Promise<unknown>): number {
        // 分配 id。
        const id = this.nextId++;
        // 非 Toy：立刻给 unsupported（D144）。
        if (this.sdk === null) {
            this.push({ id, ok: false, error: { type: 'unsupported', code: null, message: '非 Toy 构建或 SDK 不可用' } });
            return id;
        }
        // 定时器：超时后若仍未完成，给 timeout。
        const timer = setTimeout(() => {
            // 已完成的定时器会被清掉；这里只处理仍未完成的。
            if (!this.timers.has(id)) {
                return;
            }
            // 移除定时器标记。
            this.timers.delete(id);
            // 推 timeout 结果。
            this.push({ id, ok: false, error: { type: 'timeout', code: null, message: `Toy 请求超时（${this.timeoutMs} ms）` } });
        }, this.timeoutMs);
        // 记录定时器。
        this.timers.set(id, timer);
        // 调用 SDK；同步抛错也按失败处理。
        let promise: Promise<unknown>;
        try {
            promise = call(this.sdk);
        } catch (e) {
            promise = Promise.reject(e);
        }
        // 等结果。
        promise.then(
            (value) => {
                // 已完成（超时或已处理）：丢弃迟到结果。
                if (!this.timers.has(id)) {
                    return;
                }
                // 清定时器。
                clearTimeout(this.timers.get(id));
                this.timers.delete(id);
                // 成功结果。
                this.push({ id, ok: true, value, error: null });
            },
            (e: unknown) => {
                // 已完成：丢弃。
                if (!this.timers.has(id)) {
                    return;
                }
                // 清定时器。
                clearTimeout(this.timers.get(id));
                this.timers.delete(id);
                // 失败结果（错误归一化）。
                this.push({ id, ok: false, error: normalizeToyError(e) });
            },
        );
        return id;
    }

    /// 把一条结果推进队列；满了丢最旧并记一次 L2。
    private push(r: ToyResult): void {
        // 满了：丢最旧。
        if (this.queue.length >= this.queueCap) {
            this.queue.shift();
            if (!this.droppedLogged) {
                this.droppedLogged = true;
                this.log(`Toy 结果队列已满（上限 ${this.queueCap} 条），丢弃最旧的结果`);
            }
        }
        // 入队。
        this.queue.push(r);
    }

    /// 能力探测（isSupport）。
    isSupport(ability: string): number {
        return this.submit((sdk) => sdk.isSupport(ability));
    }

    /// 当前用户资料。
    userProfile(): number {
        return this.submit((sdk) => sdk.getUserProfile());
    }

    /// 读云存储（不传 = 全部）。
    cloudGet(keys?: string[]): number {
        return this.submit((sdk) => sdk.getCloudStorage(keys));
    }

    /// 批量写云存储。
    cloudSet(items: Record<string, string>): number {
        return this.submit((sdk) => sdk.setCloudStorage(items));
    }

    /// 批量删云存储 key。
    cloudRemove(keys: string[]): number {
        return this.submit((sdk) => sdk.removeCloudStorage(keys));
    }

    /// 提交成绩。
    rankSubmit(req: Record<string, unknown>): number {
        return this.submit((sdk) => sdk.submitScore(req));
    }

    /// 读榜单。
    rankList(req?: Record<string, unknown>): number {
        return this.submit((sdk) => sdk.getRankList(req));
    }

    /// 读我的名次。
    rankMy(req?: Record<string, unknown>): number {
        return this.submit((sdk) => sdk.getMyRank(req));
    }

    /// 清除我的成绩。
    rankClear(req?: Record<string, unknown>): number {
        return this.submit((sdk) => sdk.clearScore(req));
    }

    /// 取走全部结果（取走即空）。
    poll(): ToyResult[] {
        // 换出队列。
        const out = this.queue;
        this.queue = [];
        return out;
    }

    /// 清掉所有未完成的定时器（关闭 / 测试收尾用）。
    dispose(): void {
        for (const t of this.timers.values()) {
            clearTimeout(t);
        }
        this.timers.clear();
        this.queue = [];
    }
}
