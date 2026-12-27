// =============================================================================
//  src/toy/sdk.ts
//
//  Toy SDK 的最小接口与读取/等待工具（D137 / D140 / D145）。
//
//  【为什么不 import 官方类型】官方 SDK 是页面里的全局脚本（`window.toy`），
//    没有 npm 包也没有 TS 类型依赖；这里只声明 v1 用到的 11 个方法，
//    其余能力不接（D138）。
//  【为什么不把 SDK 挂到 engine 上】桥只依赖这个最小接口，Node 测试可以注入
//    普通对象；浏览器里由 `readToySdk()` 从 `window.toy` 取。
// =============================================================================

/// v1 用到的 SDK 方法（其余能力本版不接，D138）。
export interface ToySdkLike {
    /// 判断当前环境是否支持某个能力。
    isSupport(ability: string): Promise<boolean>;
    /// 当前登录用户资料。
    getUserProfile(): Promise<unknown>;
    /// 读云存储；不传或空数组 = 读全部。
    getCloudStorage(keys?: string[]): Promise<Record<string, string>>;
    /// 批量写云存储（upsert）。
    setCloudStorage(items: Record<string, string>): Promise<void>;
    /// 批量删除云存储 key。
    removeCloudStorage(keys: string[]): Promise<void>;
    /// 提交成绩（绝对成绩）。
    submitScore(req: Record<string, unknown>): Promise<unknown>;
    /// 读榜单（游客可读）。
    getRankList(req?: Record<string, unknown>): Promise<unknown>;
    /// 读我的名次（需登录）。
    getMyRank(req?: Record<string, unknown>): Promise<unknown>;
    /// 清除我的成绩。
    clearScore(req?: Record<string, unknown>): Promise<void>;
}

/// 等 SDK 的超时（毫秒；D140：Toy 构建等 10 秒，等不到直接报错退出）。
export const TOY_SDK_WAIT_MS = 10000;

/// 从全局对象读 SDK；不存在或形状不对返回 null。
///
/// 【形状判据】`isSupport` 是函数就算 SDK 在（官方 SDK 一加载就挂 `window.toy`）。
export function readToySdk(): ToySdkLike | null {
    // 取全局 toy（浏览器里是 window.toy；Node 测试里可以是 globalThis.toy）。
    const g = globalThis as unknown as { toy?: unknown };
    // 取对象。
    const t = g.toy;
    // 不是对象：没有。
    if (t === null || typeof t !== 'object') {
        return null;
    }
    // 必须有 isSupport 函数。
    if (typeof (t as { isSupport?: unknown }).isSupport !== 'function') {
        return null;
    }
    // 按最小接口返回。
    return t as ToySdkLike;
}

/// 等 SDK 出现；超时 reject（D140：Toy 构建等 10 秒，等不到直接报错退出）。
///
/// 【为什么轮询而不是等脚本 load 事件】静态 `<script>` 在入口模块执行前可能已经
///   加载完、也可能还在路上；轮询对两种情况都成立。间隔 100ms 足够。
export function waitForToySdk(
    timeoutMs: number,
    options?: { intervalMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> },
): Promise<ToySdkLike> {
    // 取时钟（可注入，测试用）。
    const now = options?.now ?? (() => Date.now());
    // 取间隔。
    const intervalMs = options?.intervalMs ?? 100;
    // 取睡眠函数（可注入）。
    const sleep = options?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    // 起点。
    const start = now();
    // 轮询。
    return new Promise<ToySdkLike>((resolve, reject) => {
        // 单次尝试。
        const attempt = (): void => {
            // 先看有没有。
            const sdk = readToySdk();
            // 有：完成。
            if (sdk !== null) {
                resolve(sdk);
                return;
            }
            // 超时：报错（带等了多久）。
            if (now() - start >= timeoutMs) {
                reject(new Error(`[toy] 等待 Toy SDK 超时（${timeoutMs} ms）`));
                return;
            }
            // 等一会儿再试。
            void sleep(intervalMs).then(attempt);
        };
        // 第一次尝试（立刻）。
        attempt();
    });
}
