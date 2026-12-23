// =============================================================================
//  src/container/pool.ts
//
//  单池（ContainerPool）+ 多池（ContainerPoolSet）+ 类表。
//
//  【本模块负责什么】
//    池负责容器的身份、分配、回收和句柄有效性。
//    没有池，spawn / kill / replace / 碰撞条目都无从谈起。
//
//  【三条固定规则】
//    · 每池容量固定为 32767，不可配置、不可扩容；存活数超过上限 ⇒ L3。
//    · 已标记 dead 的槽在帧末之前不算空位，不能复用。
//    · 存活数达到 80% 时记一次 L1；回落后再升上来才会再记。
//
//  【为什么“多池”是结构，而不是可选优化】
//    32767 是硬上限，10 万个对象至少需要 4 个池。
//    池 id 单调分配、永不复用；池对象建立后不销毁。
//
//  【与原生版的差异】
//    原生用定长数组保证缓存行对齐；TS 侧用数组 + 显式空闲表，
//    规则（容量、句柄、帧末回收）照抄，性能特征不作承诺。
// =============================================================================

import type { Container } from './container';
import {
    INVALID_HANDLE,
    MAX_POOLS,
    POOL_CAPACITY,
    handleGen,
    handleIndex,
    handlePool,
    makeContainer,
    makeHandle,
    nextGen,
} from './container';
import type { HitEntry } from './hit';
import { hitOverlap, hitWorldAabb } from './hit';
import { failBoundary, failInternal } from '../error/error';

// -----------------------------------------------------------------------------
//  侧表
// -----------------------------------------------------------------------------

/// 判定侧表：slot[容量] + entries[]。
///
/// 【为什么需要它】宽相要按 AABB 把容器塞进格子，而 AABB 需要判定形状；
///   引擎侧留一份投影：创建时写、销毁时删。
/// 【为什么销毁是 swap-remove】entries 是密集数组；换进来的那条要同步回它的 slot。
export class ContainerSideTable {
    /// 无条目的哨兵值。
    public static readonly NONE = 0xffff;

    /// 槽位表：下标 → entries 下标（或 NONE）。
    private slot: Uint16Array;
    /// 密集条目数组。
    private entries: HitEntry[] = [];

    /// 构造：槽位表长度 = 池容量，全部置 NONE。
    constructor() {
        // 一次性分配，不扩容。
        this.slot = new Uint16Array(POOL_CAPACITY).fill(ContainerSideTable.NONE);
    }

    /// 新增一条；该下标已有条目 ⇒ L4（不变量被破坏）。
    add(index: number, e: HitEntry): void {
        // 已有条目说明状态不一致，直接报内部错误。
        if (this.slot[index] !== ContainerSideTable.NONE) {
            failInternal(`判定侧表：下标 ${index} 已有条目`);
        }
        // 新条目追加到密集数组末尾。
        this.entries.push({ ...e, container: index });
        // 记录映射。
        this.slot[index] = this.entries.length - 1;
    }

    /// 删除一条（swap-remove）；没有条目 ⇒ L4（不静默）。
    remove(index: number): void {
        // 取出该下标对应的条目位置。
        const pos = this.slot[index];
        // 不存在就报内部错误。
        if (pos === ContainerSideTable.NONE) {
            failInternal(`判定侧表：下标 ${index} 没有条目可删`);
        }
        // 把最后一条换到当前位置。
        const last = this.entries.length - 1;
        this.entries[pos] = this.entries[last];
        // 同步被换过来那条的槽位映射。
        this.slot[this.entries[pos].container] = pos;
        // 弹出末尾并清掉该槽映射。
        this.entries.pop();
        this.slot[index] = ContainerSideTable.NONE;
    }

    /// 原地更新（下标必须已有条目）。
    update(index: number, e: HitEntry): void {
        // 取出条目位置。
        const pos = this.slot[index];
        // 不存在就报内部错误。
        if (pos === ContainerSideTable.NONE) {
            failInternal(`判定侧表：下标 ${index} 没有条目可更新`);
        }
        // 覆盖条目内容，保留 container 下标。
        this.entries[pos] = { ...e, container: index };
    }

    /// 查询；没有条目返回 undefined。
    find(index: number): HitEntry | undefined {
        // 槽位表给出 entries 下标。
        const pos = this.slot[index];
        // 没有条目返回 undefined。
        if (pos === ContainerSideTable.NONE) {
            return undefined;
        }
        // 返回条目。
        return this.entries[pos];
    }

    /// 条目数。
    size(): number {
        // 密集数组长度。
        return this.entries.length;
    }

    /// 按下标取条目（不校验，热路径用）。
    at(i: number): HitEntry {
        // 直接返回密集数组元素。
        return this.entries[i];
    }
}

// -----------------------------------------------------------------------------
//  计数与回收记录
// -----------------------------------------------------------------------------

/// 容器计数的三个口径。
export interface ObjectCounts {
    /// state == 1。
    live: number;
    /// state != 0（含帧末待回收）。
    occupied: number;
    /// state == 1 且 visible 且 img。
    renderable: number;
}

/// 帧末回收时记下的一条（del 派发需要 class 与回收前的句柄）。
export interface RecycledRecord {
    /// 类 id。
    classId: number;
    /// 回收前的句柄（gen 尚未 +1）。
    handle: number;
}

/// 句柄失效的原因。
export enum HandleFailure {
    /// 有效。
    None = 0,
    /// 句柄为 0。
    InvalidHandle,
    /// 池 id 不存在或与所属池不符。
    BadPool,
    /// 下标越界。
    BadIndex,
    /// 容器已销毁。
    Dead,
    /// 代号不匹配（旧句柄）。
    StaleGeneration,
}

/// 失效原因的可读名。
export function handleFailureName(f: HandleFailure): string {
    // 逐项映射到中文描述。
    switch (f) {
        case HandleFailure.None:
            return '有效';
        case HandleFailure.InvalidHandle:
            return '句柄为 0（invalid_handle）';
        case HandleFailure.BadPool:
            return '池 id 不存在，或与所属池不符';
        case HandleFailure.BadIndex:
            return '下标越界';
        case HandleFailure.Dead:
            return '容器已销毁';
        case HandleFailure.StaleGeneration:
            return '代号不匹配（旧句柄）';
    }
    // 未知原因。
    return '未知的失效原因';
}

// -----------------------------------------------------------------------------
//  单池
// -----------------------------------------------------------------------------

/// 单个容器池：固定容量 32767，一次性分配。
export class ContainerPool {
    /// 池 id（单调分配，永不复用）。
    private readonly id: number;
    /// 池名（只用于诊断）。
    private readonly name: string;
    /// 容器数据。
    private data: Container[];
    /// 槽位代号与状态（0 空闲 / 1 存活 / 2 已标记 dead）。
    private state: Uint8Array;
    /// 槽位代号（从 1 起）。
    private gen: Uint32Array;
    /// 空闲下标（栈）。
    private free: number[];
    /// 本帧标记 dead 的下标。
    private dead: number[] = [];
    /// 存活数 = 存活 + 已标记 dead。
    private alive = 0;
    /// 历史峰值。
    private peak = 0;
    /// 进入 80% 区间的次数。
    private warnEntries = 0;
    /// 当前是否已在 80% 区间内。
    private warned = false;
    /// 判定侧表。
    private side = new ContainerSideTable();

    /// 构造：一次性分配容量，填充空闲表。
    constructor(poolId: number, name: string) {
        // 保存 id 与名字。
        this.id = poolId;
        this.name = name;
        // 预分配容器数组与元数据数组。
        this.data = new Array<Container>(POOL_CAPACITY);
        this.state = new Uint8Array(POOL_CAPACITY);
        this.gen = new Uint32Array(POOL_CAPACITY).fill(1);
        // 空闲表从大到小填，back() 先给出下标 0。
        this.free = new Array<number>(POOL_CAPACITY);
        for (let i = 0; i < POOL_CAPACITY; i++) {
            this.free[i] = POOL_CAPACITY - 1 - i;
        }
    }

    /// 池 id。
    poolId(): number {
        // 只读返回。
        return this.id;
    }

    /// 池名。
    nameOf(): string {
        // 只读返回。
        return this.name;
    }

    /// 存活数（含已标记 dead、尚未回收）。
    aliveCount(): number {
        // 返回当前计数。
        return this.alive;
    }

    /// 容量。
    capacity(): number {
        // 容量固定。
        return POOL_CAPACITY;
    }

    /// 判定侧表。
    sideTable(): ContainerSideTable {
        // 返回侧表引用。
        return this.side;
    }

    /// 尝试分配；池满返回 null（不报错）。
    tryAllocate(): { container: Container; handle: number } | null {
        // 没有空位：全活或全活+待回收，都算满。
        if (this.free.length === 0) {
            return null;
        }
        // 从空闲表弹出一个下标。
        const idx = this.free.pop()!;
        // 标记为存活。
        this.state[idx] = 1;
        // 重置容器字段。
        const c = makeContainer();
        this.data[idx] = c;
        // 存活数加一，并更新峰值。
        this.alive++;
        if (this.alive > this.peak) {
            this.peak = this.alive;
        }
        // 生成句柄。
        const handle = makeHandle(this.id, idx, this.gen[idx]);
        // 检查 80% 预警。
        this.checkWarning();
        // 返回容器与句柄。
        return { container: c, handle };
    }

    /// 分配；池满 ⇒ L4。
    allocate(): { container: Container; handle: number } {
        // 先尝试分配。
        const r = this.tryAllocate();
        // 失败则报错（带池名 / 容量 / 存活数）。
        if (r === null) {
            failInternal(this.fullMessage());
        }
        // 成功则返回。
        return r;
    }

    /// 池满时的标准错误文本。
    fullMessage(): string {
        // 信息含池名 / 容量 / 当前存活数。
        return `[池] ${this.name} 已满：容量 ${POOL_CAPACITY}，存活 ${this.alive}（多池是强制的结构：请为该类容器另开一池）`;
    }

    /// 查询；句柄无效返回 null（不报错）。
    tryGet(h: number): Container | null {
        // 先判 0。
        if (h === INVALID_HANDLE) {
            return null;
        }
        // 池 id 必须与本池一致。
        if (handlePool(h) !== this.id) {
            return null;
        }
        // 下标必须在容量内。
        const idx = handleIndex(h);
        if (idx >= POOL_CAPACITY) {
            return null;
        }
        // 槽位必须存活。
        if (this.state[idx] !== 1) {
            return null;
        }
        // 代号必须匹配。
        if (this.gen[idx] !== handleGen(h)) {
            return null;
        }
        // 返回容器。
        return this.data[idx];
    }

    /// 查询；句柄无效 ⇒ L4（旧句柄被使用必须报错）。
    get(h: number): Container {
        // 先尝试取。
        const c = this.tryGet(h);
        if (c !== null) {
            return c;
        }
        // 逐种原因报清楚。
        if (h === INVALID_HANDLE) {
            this.failBadHandle(h, '句柄为 0（invalid_handle）');
        }
        if (handlePool(h) !== this.id) {
            this.failBadHandle(h, '池 id 与本池不符');
        }
        const idx = handleIndex(h);
        if (idx >= POOL_CAPACITY) {
            this.failBadHandle(h, '下标越界');
        }
        if (this.state[idx] !== 1) {
            this.failBadHandle(h, '容器已销毁');
        }
        // 剩下只能是代号不匹配。
        this.failBadHandle(h, '代号不匹配（旧句柄）');
    }

    /// 失效原因；有效返回 None。不报错、不改状态。
    probe(h: number): HandleFailure {
        // 分支顺序必须与 get() 完全一致。
        if (h === INVALID_HANDLE) {
            return HandleFailure.InvalidHandle;
        }
        if (handlePool(h) !== this.id) {
            return HandleFailure.BadPool;
        }
        const idx = handleIndex(h);
        if (idx >= POOL_CAPACITY) {
            return HandleFailure.BadIndex;
        }
        if (this.state[idx] !== 1) {
            return HandleFailure.Dead;
        }
        if (this.gen[idx] !== handleGen(h)) {
            return HandleFailure.StaleGeneration;
        }
        // 有效。
        return HandleFailure.None;
    }

    /// 标记 dead；无效句柄或重复销毁 ⇒ L4。
    kill(h: number): void {
        // 经 get 校验：无效句柄在这里就报错。
        this.get(h);
        // 取出下标。
        const idx = handleIndex(h);
        // 同一帧重复 kill：第二次是脚本错误，必须报出来。
        if (this.state[idx] === 2) {
            failInternal(`容器被重复销毁：池「${this.name}」，下标 ${idx}（同一帧 kill 两次）`);
        }
        // 标记 dead 并记入本帧待回收列表。
        this.state[idx] = 2;
        this.dead.push(idx);
        // alive 不变：dead 槽在帧末回收前仍占用。
    }

    /// 帧末回收：dead 槽真正放回空闲表（代号 +1）。
    recycleDead(out: RecycledRecord[] | null): void {
        // 逐个回收本帧标记 dead 的槽。
        for (const idx of this.dead) {
            // 回收记录用“回收前仍有效的句柄”（gen 尚未 +1）。
            if (out !== null) {
                out.push({ classId: this.data[idx].classId, handle: makeHandle(this.id, idx, this.gen[idx]) });
            }
            // 状态回空闲，代号推进，下标回到空闲表。
            this.state[idx] = 0;
            this.gen[idx] = nextGen(this.gen[idx]);
            this.free.push(idx);
            this.alive--;
        }
        // 清空待回收列表。
        this.dead.length = 0;
        // 回收后可能离开 80% 区间，检查一次。
        this.checkWarning();
    }

    /// 本帧待回收下标（诊断/测试用）。
    deadIndices(): readonly number[] {
        // 返回只读视图。
        return this.dead;
    }

    /// 三个口径的计数；group 为 undefined 表示全组。
    countObjects(group: number | undefined): ObjectCounts {
        // 初始化计数。
        const n: ObjectCounts = { live: 0, occupied: 0, renderable: 0 };
        // 扫描全部槽位。
        for (let i = 0; i < POOL_CAPACITY; i++) {
            // 空闲槽跳过。
            const st = this.state[i];
            if (st === 0) {
                continue;
            }
            // 容器。
            const c = this.data[i];
            // 指定组时过滤。
            if (group !== undefined && c.group !== group) {
                continue;
            }
            // 占用数 +1。
            n.occupied++;
            // 存活槽再算 live 与 renderable。
            if (st === 1) {
                n.live++;
                if (c.visible !== 0 && c.img !== 0) {
                    n.renderable++;
                }
            }
        }
        // 返回计数。
        return n;
    }

    /// 遍历存活容器（渲染发射用）。
    forEachLive(fn: (c: Container) => void): void {
        // 只回调 state == 1 的槽。
        for (let i = 0; i < POOL_CAPACITY; i++) {
            if (this.state[i] === 1) {
                fn(this.data[i]);
            }
        }
    }

    /// 按池内下标取容器（不校验句柄）。
    at(index: number): Container {
        // 直接返回。
        return this.data[index];
    }

    /// 按下标取代号。
    generationOf(index: number): number {
        // 返回槽位代号。
        return this.gen[index];
    }

    /// 槽位状态（0/1/2）。
    stateOf(index: number): number {
        // 返回状态字节。
        return this.state[index];
    }

    /// 历史峰值。
    peakAlive(): number {
        // 返回峰值。
        return this.peak;
    }

    /// 进入 80% 区间的次数。
    warnEntryCount(): number {
        // 返回计数。
        return this.warnEntries;
    }

    /// 报坏句柄的内部错误。
    private failBadHandle(h: number, why: string): never {
        // 拼出含池名、下标、原因、句柄的错误。
        failInternal(`容器句柄失效：池「${this.name}」，下标 ${handleIndex(h)}，${why}（handle=${h}）`);
    }

    /// 80% 预警：进入该区间只记一次。
    private checkWarning(): void {
        // 阈值：32767 × 0.8 向上取整。
        const threshold = Math.ceil((POOL_CAPACITY * 8) / 10);
        // 达到阈值且此前未记过。
        if (this.alive >= threshold) {
            if (!this.warned) {
                this.warned = true;
                this.warnEntries++;
                // 这里只计数；日志由引擎侧统一接出。
            }
        } else {
            // 回落后允许再次预警。
            this.warned = false;
        }
    }
}

// -----------------------------------------------------------------------------
//  类表
// -----------------------------------------------------------------------------

/// 六个回调。
export enum ClassCallback {
    /// 出生时。
    Init = 0,
    /// 每逻辑帧。
    Frame = 1,
    /// 渲染（库层用）。
    Render = 2,
    /// 碰撞。
    Colli = 3,
    /// 被 kill 时。
    Kill = 4,
    /// 帧末真正回收时。
    Del = 5,
}

/// 类表：引擎侧只存“回调存在位”，不存任何 Lua 函数。
///
/// 【为什么只有位】引擎手里只有 (class_id, handle)，拿不到 self，
///   它只需要知道“这个类有没有某个回调”。
export class ClassRegistry {
    /// 已注册位。
    private static readonly REGISTERED = 0x01;
    /// 类 id 容量：u16 ⇒ 65536 项。
    public static readonly CAPACITY = 65536;

    /// 每个类的位掩码。
    private bits: Uint8Array;

    /// 构造：全部清零。
    constructor() {
        // 一次性分配 65536 字节。
        this.bits = new Uint8Array(ClassRegistry.CAPACITY);
    }

    /// 回调 → 位（bit1..6）。
    static callbackBit(cb: ClassCallback): number {
        // 回调序号 + 1 位。
        return 1 << (cb + 1);
    }

    /// 注册/覆盖：mask 只含回调位，“已注册”位强制置上。
    registerClass(id: number, mask: number): void {
        // 保存并置注册位。
        this.bits[id] = (mask | ClassRegistry.REGISTERED) & 0xff;
    }

    /// 是否已注册。
    isRegistered(id: number): boolean {
        // 检查注册位。
        return (this.bits[id] & ClassRegistry.REGISTERED) !== 0;
    }

    /// 是否有某个回调。
    has(id: number, cb: ClassCallback): boolean {
        // 检查对应位。
        return (this.bits[id] & ClassRegistry.callbackBit(cb)) !== 0;
    }

    /// 取位掩码。
    mask(id: number): number {
        // 返回该类的位掩码。
        return this.bits[id];
    }

    /// 清空（只给状态重建用）。
    clear(): void {
        // 全部清零。
        this.bits.fill(0);
    }
}

// -----------------------------------------------------------------------------
//  多池
// -----------------------------------------------------------------------------

/// 多池集合：池 id 单调分配、永不复用。
export class ContainerPoolSet {
    /// 池数组；下标即池 id。
    private pools: ContainerPool[] = [];
    /// 本帧回收的记录。
    private recycled: RecycledRecord[] = [];
    /// 类表。
    private classes = new ClassRegistry();

    /// 新建一个池并分配 id；达到 4096 ⇒ L4。
    createPool(name: string): number {
        // 当前池数就是新池 id。
        const id = this.pools.length;
        // 达到上限报错。
        if (id >= MAX_POOLS) {
            failInternal('容器池数量已达上限 4096（池 id 为 u12，且永不复用）');
        }
        // 新建池并追加。
        this.pools.push(new ContainerPool(id, name));
        // 返回 id。
        return id;
    }

    /// 在指定池分配；池 id 不存在或池满 ⇒ L4。
    allocate(poolId: number): { container: Container; handle: number } {
        // 池 id 必须存在。
        if (poolId >= this.pools.length) {
            failInternal(`容器池 id 不存在：${poolId}（当前池数 ${this.pools.length}）`);
        }
        // 委托给单池。
        return this.pools[poolId].allocate();
    }

    /// 按句柄路由到所属池；任何无效 ⇒ L4。
    get(h: number): Container {
        // 取出池 id。
        const id = handlePool(h);
        // 池不存在报错。
        if (id >= this.pools.length) {
            failInternal(`容器句柄失效：池 id ${id} 不存在（handle=${h}）`);
        }
        // 委托给单池。
        return this.pools[id].get(h);
    }

    /// 按句柄路由；无效返回 null（不报错）。
    tryGet(h: number): Container | null {
        // 取出池 id。
        const id = handlePool(h);
        // 池不存在返回 null。
        if (id >= this.pools.length) {
            return null;
        }
        // 委托给单池。
        return this.pools[id].tryGet(h);
    }

    /// 按句柄路由并回答失效原因。
    probe(h: number): HandleFailure {
        // 先判 0。
        if (h === INVALID_HANDLE) {
            return HandleFailure.InvalidHandle;
        }
        // 取出池 id。
        const id = handlePool(h);
        // 池不存在。
        if (id >= this.pools.length) {
            return HandleFailure.BadPool;
        }
        // 委托给单池。
        return this.pools[id].probe(h);
    }

    /// 按句柄路由并标记 dead。
    kill(h: number): void {
        // 取出池 id。
        const id = handlePool(h);
        // 池不存在报错。
        if (id >= this.pools.length) {
            failInternal(`容器句柄失效：池 id ${id} 不存在（handle=${h}）`);
        }
        // 委托给单池。
        this.pools[id].kill(h);
    }

    /// 帧末回收所有池，并记录本帧回收的 (class, 句柄)。
    recycleDead(): void {
        // 先清空上次记录。
        this.recycled.length = 0;
        // 每个池依次回收。
        for (const p of this.pools) {
            p.recycleDead(this.recycled);
        }
    }

    /// 本帧回收记录。
    recycledRecords(): readonly RecycledRecord[] {
        // 返回只读视图。
        return this.recycled;
    }

    /// 类表。
    classRegistry(): ClassRegistry {
        // 返回类表引用。
        return this.classes;
    }

    /// 池数。
    poolCount(): number {
        // 返回池数组长度。
        return this.pools.length;
    }

    /// 指定池；池 id 非法 ⇒ L4。
    pool(id: number): ContainerPool {
        // 越界报错。
        if (id >= this.pools.length) {
            failInternal(`容器池 id 不存在：${id}（当前池数 ${this.pools.length}）`);
        }
        // 返回池。
        return this.pools[id];
    }

    /// 指定池的三个口径计数。
    countObjects(poolId: number, group: number | undefined): ObjectCounts {
        // 委托给单池。
        return this.pool(poolId).countObjects(group);
    }

    /// 所有池求和；空池跳过。
    countObjectsAll(group: number | undefined): ObjectCounts {
        // 初始化总计。
        const total: ObjectCounts = { live: 0, occupied: 0, renderable: 0 };
        // 逐个池累加。
        for (const p of this.pools) {
            if (p.aliveCount() === 0) {
                continue;
            }
            const n = p.countObjects(group);
            total.live += n.live;
            total.occupied += n.occupied;
            total.renderable += n.renderable;
        }
        // 返回总计。
        return total;
    }

    /// 热重载代际边界：销毁全部池并重置池 id 空间。
    clearAll(): void {
        // 不派发 del/kill：旧 Lua 即将关闭，回调没有落脚点。
        this.pools.length = 0;
        this.recycled.length = 0;
    }

    /// 热重载代际边界：清空类存在位。
    resetClasses(): void {
        // 只清类表。
        this.classes.clear();
    }

    /// 碰撞检查：两组之间（按 group 过滤）。
    ///
    /// 【语义】遍历两池中 group 匹配的存活且 collides 的容器，
    ///   用侧表里的判定做窄相；命中回调由调用方处理。
    checkGroups(groupA: number, groupB: number): Array<{ a: number; b: number }> {
        // 收集两组的候选。
        const listA = this.collectGroup(groupA);
        const listB = this.collectGroup(groupB);
        // 结果对列表。
        const hits: Array<{ a: number; b: number }> = [];
        // 逐个组合检查。
        for (const a of listA) {
            // A 的 AABB，用于快速剔除。
            const aabbA = hitWorldAabb(a.hit, a.x, a.y, a.rot);
            for (const b of listB) {
                // 同一个对象不和自己碰。
                if (a.handle === b.handle) {
                    continue;
                }
                // 组对相同时，无序对只报告一次（原生网格候选对是 i<j）。
                // 组对不同时，(groupA, groupB) 的顺序就是声明顺序，不去重。
                if (groupA === groupB && a.handle > b.handle) {
                    continue;
                }
                // B 的 AABB。
                const aabbB = hitWorldAabb(b.hit, b.x, b.y, b.rot);
                // AABB 不相交则跳过（宽相）。
                if (aabbA.maxX < aabbB.minX || aabbB.maxX < aabbA.minX || aabbA.maxY < aabbB.minY || aabbB.maxY < aabbA.minY) {
                    continue;
                }
                // 窄相。
                if (hitOverlap(a.hit, a.x, a.y, a.rot, b.hit, b.x, b.y, b.rot)) {
                    hits.push({ a: a.handle, b: b.handle });
                }
            }
        }
        // 返回命中对。
        return hits;
    }

    /// 收集某组里可碰撞的存活容器（含句柄与判定）。
    private collectGroup(group: number): Array<{ handle: number; hit: HitEntry; x: number; y: number; rot: number }> {
        // 结果数组。
        const out: Array<{ handle: number; hit: HitEntry; x: number; y: number; rot: number }> = [];
        // 逐个池扫描。
        for (const p of this.pools) {
            // 池内每个下标。
            for (let i = 0; i < POOL_CAPACITY; i++) {
                // 只看存活槽。
                if (p.stateOf(i) !== 1) {
                    continue;
                }
                // 容器与侧表条目。
                const c = p.at(i);
                if (c.group !== group || c.collides === 0) {
                    continue;
                }
                const hit = p.sideTable().find(i);
                if (hit === undefined) {
                    continue;
                }
                // 生成句柄并入列。
                out.push({ handle: makeHandle(p.poolId(), i, p.generationOf(i)), hit, x: c.x, y: c.y, rot: c.rot });
            }
        }
        // 返回候选。
        return out;
    }

    /// 单个容器 vs 一组的碰撞检查（check_one 的引擎侧实现）。
    ///
    /// 【语义】只报 (self, other)，不报 (other, self)；不跳过自己。
    /// 【与原生一致】不走网格（扫描全部条目），因此候选数 = 条目数。
    checkOne(handle: number, groupB: number): number[] {
        // 取自身容器（无效 ⇒ 抛 L4；调用方先校验过）。
        const self = this.get(handle);
        // 自身的池与下标。
        const poolId = handlePool(handle);
        const index = handleIndex(handle);
        // 取自身判定条目。
        const selfHit = this.pool(poolId).sideTable().find(index);
        // 没有条目 ⇒ 内部不变量被破坏（调用方保证 collides=true）。
        if (selfHit === undefined) {
            failInternal(`checkOne：句柄 ${handle} 没有判定条目（collides=false 或侧表未同步）`);
        }
        // 结果：扁平数组 [a1,b1,a2,b2,...]。
        const out: number[] = [];
        // 扫描所有池的存活容器。
        for (const p of this.pools) {
            // 逐下标。
            for (let i = 0; i < POOL_CAPACITY; i++) {
                // 只看存活槽。
                if (p.stateOf(i) !== 1) {
                    continue;
                }
                // 跳过自己。
                const h = makeHandle(p.poolId(), i, p.generationOf(i));
                if (h === handle) {
                    continue;
                }
                // 取容器。
                const c = p.at(i);
                // 组号必须匹配。
                if (c.group !== groupB) {
                    continue;
                }
                // 取判定条目。
                const hit = p.sideTable().find(i);
                if (hit === undefined) {
                    continue;
                }
                // 窄相。
                if (hitOverlap(selfHit, self.x, self.y, self.rot, hit, c.x, c.y, c.rot)) {
                    // 报 (self, other)。
                    out.push(handle, h);
                }
            }
        }
        // 返回扁平数组。
        return out;
    }
}

// -----------------------------------------------------------------------------
//  校验辅助（供 API 层调用）
// -----------------------------------------------------------------------------

/// 校验类 id 在 0..65535。
export function requireClassId(id: number): number {
    // 必须是非负整数且不超过 65535。
    if (!Number.isInteger(id) || id < 0 || id > 65535) {
        failBoundary({
            where: 'container 的 class id',
            got: String(id),
            want: '0..65535 的整数',
        });
    }
    // 原样返回。
    return id;
}

/// 校验组号在 0..255。
export function requireGroup(group: number): number {
    // 必须是非负整数且不超过 255。
    if (!Number.isInteger(group) || group < 0 || group > 255) {
        failBoundary({
            where: 'container 的 group',
            got: String(group),
            want: '0..255 的整数',
        });
    }
    // 原样返回。
    return group;
}

/// 校验句柄是精确的非负整数（≤ 2^53-1）。
export function requireHandle(value: number, where: string): number {
    // 必须是有限、非负、整数且在 2^53 内。
    if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER || !Number.isInteger(value)) {
        failBoundary({
            where,
            got: String(value),
            want: '一个精确的非负整数句柄',
        });
    }
    // 原样返回。
    return value;
}
