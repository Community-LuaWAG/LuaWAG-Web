// =============================================================================
//  src/rng/rng.ts
//
//  可序列化的随机流：splitmix64 与流登记表。
//
//  【为什么在引擎侧，而不是纯 Lua】
//    · 状态是 u64，而 Lua 的数字是 double（只有 53 位精确）
//      ⇒ u64 状态一旦经过 Lua 就会丢位 ⇒ 序列静默改变 ⇒ 回放失效
//    · “同一个种子 ⇒ 同一串数”是回放承诺的一部分，属于引擎规格
//    ⇒ 所以：算法与状态都在引擎侧，Lua 只拿一个整数句柄。
//
//  【三条流的存在理由 —— 不是“三种随机”，而是“一条真随机 + 两个隔离槽”】
//      main  ：唯一的真随机。它的序列是回放的一部分。
//      pause ：隔离槽。给暂停菜单 / 暂停特效用，防止它们去动主流。
//      ext   ：隔离槽。给与种子无关的背景随机用。
//    ⇒ 隔离的目的：让“不影响回放的随机”有指定去处，而不去污染主流。
//    ⇒ 唯一纪律：main 只许在 on_frame_main 里消耗。
//
//  【为什么是 splitmix64】
//    · 一个 u64 状态 ⇒ 存档只要 8 字节
//    · 5 条运算一个数 ⇒ 每帧几百次的量级绰绰有余
//    · 它同时能当“种子展开器”（把主种子展开成三条流的初始状态）
//    ⇒ 少一个算法 = 少一处要维护的回放承诺
// =============================================================================

// -----------------------------------------------------------------------------
//  常量
// -----------------------------------------------------------------------------

/// 黄金分割增量：2^64 / φ（取奇数）。
///
/// 【为什么是它】连续调用时状态在 2^64 上均匀铺开，
///   不会像 state += 1 那样让低位变化极慢。
const K_GAMMA = 0x9e3779b97f4a7c15n;

/// 两个混合常数（splitmix64 原版，经过统计检验）。
const K_MIX1 = 0xbf58476d1ce4e5b9n;
const K_MIX2 = 0x94d049bb133111ebn;

/// 64 位掩码：BigInt 没有自动截断，乘法后必须手动按位与。
const MASK64 = 0xffffffffffffffffn;

/// 流槽位的数量：0 = main，1 = pause，2 = ext。
///
/// 【为什么是编译期常量】“三条流”是平台层预设，不是运行期可变的配置。
///   ⇒ 槽位越界（index >= 3）属于调用方写错，由 Lua 层转 L3。
export const STREAM_COUNT = 3;

// -----------------------------------------------------------------------------
//  splitmix64 单步
// -----------------------------------------------------------------------------

/// splitmix64 单步：推进 state 并返回一个混合后的 u64。
///
/// 【标准形态】
///     state += 0x9E3779B97F4A7C15
///     z = 混合三次（两次 >> + 大奇数乘，最后一次只异或 >>31）
/// 【周期】2^64（状态就是一个计数器）。
export function splitmix64Next(state: bigint): { state: bigint; value: bigint } {
    // 先加增量；按 64 位截断，模拟无符号整数溢出。
    const nextState = (state + K_GAMMA) & MASK64;
    // 第一轮混合：异或右移 30 位后乘第一个常数。
    let z = nextState;
    z = ((z ^ (z >> 30n)) * K_MIX1) & MASK64;
    // 第二轮混合：异或右移 27 位后乘第二个常数。
    z = ((z ^ (z >> 27n)) * K_MIX2) & MASK64;
    // 最后一轮只异或右移 31 位，不再乘常数。
    z = z ^ (z >> 31n);
    // 返回新状态与混合后的值：状态是流的位置，值是取数结果。
    return { state: nextState, value: z };
}

// -----------------------------------------------------------------------------
//  流登记表
// -----------------------------------------------------------------------------

/// 流的登记表：持有主种子与所有活的流。
///
/// 【为什么句柄是“单调递增的 id”而不是“槽位下标”】
///   下标会被复用 ⇒ 重载脚本后，一个旧句柄会悄悄指向一条新流 ⇒ 静默错乱。
///   单调 id 永不复用 ⇒ 旧句柄要么还在（同一条流），要么查不到（明确的失效）。
///
/// 【与脚本重载的关系】
///   脚本重载时由引导脚本调 reset() ⇒ 表清空 ⇒ 旧句柄查不到 ⇒ 调用方转 L3。
///   这就是“重建而非复用”的落地形态。
export class RngRegistry {
    /// 主种子：这一局的起点，不是当前流状态。
    private master = 0n;

    /// 下一个要发的 id。从 1 开始：0 保留表示“无效句柄”。
    private nextId = 1;

    /// 句柄 → 流状态（u64）。
    private streams = new Map<number, bigint>();

    /// 设定主种子。【调用点】启动序列，且必须在脚本装载之前。
    setMasterSeed(seed: bigint): void {
        // 只保存 64 位；调用方传入的值按无符号截断。
        this.master = seed & MASK64;
    }

    /// 取主种子（给 wag.rng.master_seed() 拆 lo/hi 用）。
    masterSeed(): bigint {
        // 返回当前保存的 u64 主种子。
        return this.master;
    }

    /// 按槽位派生一条新流，返回句柄；槽位越界返回 0。
    ///
    /// 【派生方式】master ^ (kGamma * (index + 1)) 再走一次 splitmix64。
    ///   ⇒ 三条流互不相关（初始状态经过完整混合，彼此没有代数关系）。
    newStream(index: number): number {
        // 槽位越界：返回 0，由调用方转 L3（本模块不报错）。
        if (index >= STREAM_COUNT) {
            return 0;
        }
        // 先把“主种子 + 槽位”混成一个计数器。
        // 用 index+1 而不是 index：避免 index=0 时乘出来是 0，
        // 也避免三条流的输入只差 0/1/2 这种可预测的相邻关系。
        let counter = (this.master ^ (K_GAMMA * BigInt(index + 1))) & MASK64;
        // 取两次：第一次丢掉（它是计数器的线性函数），第二次作为流的状态。
        counter = splitmix64Next(counter).state;
        const derived = splitmix64Next(counter).value;
        // 分配单调句柄并登记。
        const handle = this.nextId++;
        this.streams.set(handle, derived);
        // 返回句柄，0 永远不表示有效流。
        return handle;
    }

    /// 清空所有流（句柄全部失效）。【调用点】脚本重载。
    reset(): void {
        // id 不回收：nextId 继续往上走 ⇒ 旧句柄即使被“重新发明”也不会撞上。
        this.streams.clear();
    }

    /// 查询一条流；找不到返回 undefined。
    private find(handle: number): bigint | undefined {
        // Map 查找即可；句柄是单调 id，不需要额外的有效性表。
        return this.streams.get(handle);
    }

    /// 取 32 位随机数；句柄无效返回 null。
    nextU32(handle: number): number | null {
        // 先确认句柄有效，无效时明确返回 null（由调用方转 L3）。
        const state = this.find(handle);
        if (state === undefined) {
            return null;
        }
        // 取高 32 位：高位比低位更均匀，是通用惯例。
        const step = splitmix64Next(state);
        this.streams.set(handle, step.state);
        return Number((step.value >> 32n) & 0xffffffffn);
    }

    /// 区间 [lo, hi]，含两端；hi < lo 或句柄无效返回 null。
    nextInt(handle: number, lo: number, hi: number): number | null {
        // 先确认句柄有效。
        const state = this.find(handle);
        if (state === undefined) {
            return null;
        }
        // 区间反向：返回 null，由调用方转 L3（不自动交换）。
        if (hi < lo) {
            return null;
        }
        // 区间长度 = hi - lo + 1；用 BigInt 算，避免大数溢出。
        const span = BigInt(hi - lo) + 1n;
        // 取一个 u64 再取模；量级 = span / 2^64，偏置可忽略。
        const step = splitmix64Next(state);
        this.streams.set(handle, step.state);
        const offset = step.value % span;
        // 结果 = lo + offset。
        return lo + Number(offset);
    }

    /// [0, 1)，53 位精度，不会返回 1.0；句柄无效返回 null。
    nextFloat(handle: number): number | null {
        // 先确认句柄有效。
        const state = this.find(handle);
        if (state === undefined) {
            return null;
        }
        // 取高 53 位再乘 2^-53：double 的尾数正好 53 位，结果一定小于 1。
        const step = splitmix64Next(state);
        this.streams.set(handle, step.state);
        const high53 = step.value >> 11n;
        return Number(high53) * 2 ** -53;
    }

    /// 读取流状态，拆成 lo/hi 两个 32 位；句柄无效返回 null。
    getState(handle: number): { lo: number; hi: number } | null {
        // 先确认句柄有效。
        const state = this.find(handle);
        if (state === undefined) {
            return null;
        }
        // 低 32 位与高 32 位分别取出，供 Lua 侧存盘。
        const lo = Number(state & 0xffffffffn);
        const hi = Number((state >> 32n) & 0xffffffffn);
        // 返回两个 32 位片段。
        return { lo, hi };
    }

    /// 从 lo/hi 恢复流状态；句柄无效返回 false。
    setState(handle: number, lo: number, hi: number): boolean {
        // 先确认句柄有效。
        if (!this.streams.has(handle)) {
            return false;
        }
        // 拼回 u64：hi 在高位，lo 在低位。
        const state = (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
        this.streams.set(handle, state);
        // 成功写入返回 true。
        return true;
    }

    /// 当前活着的流数量（诊断用）。
    streamCount(): number {
        // Map 的大小就是活着的流数量。
        return this.streams.size;
    }
}
