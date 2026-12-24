// =============================================================================
//  src/gfx/shader-registry.ts
//
//  自定义着色器的纯逻辑登记表：名字 ↔ 槽位、代数句柄、已迁移源码。
//
//  【为什么与渲染器分开】
//    · 句柄失效、同名覆盖、槽满、退役队列上限这些规则与 GL 无关；
//    · 拆成纯 TS 后能在 Node 测试里直接验证，不需要 WebGL 上下文；
//    · 渲染器只负责“编译 / 链接 / 删除 program”，把 program 对象交给本表保管。
//
//  【句柄编码（沿用原生）】`(代数 << 6) | (槽位 + 1)`
//    · 低 6 位 = 槽位下标 + 1（0 表示“没有”）；高 26 位 = 代数；
//    · 活动容量 32（槽位下标 0..31 ⇒ 低 6 位 1..32，不会撞上“0 = 没有”）；
//    · 同名覆盖 / 卸载 ⇒ 代数 +1，旧句柄立即失效；
//    · 槽位复用后代数继续递增，不重置回 1（否则旧句柄会复活）。
//    ⚠️ 与图片族的 `(代数 << 21) | 槽位` 不同：着色器低 6 位放的是“槽位 + 1”，
//      所以句柄 0 永远不会是合法句柄，可以拿 0 当“内建变体”。
//
//  【退役队列】卸载时句柄立刻失效，但 program 要活到帧末（本帧已收集的绘制项
//    还持有它）。渲染器把 program 放进自己的退役表，帧末统一删除；本表只负责
//    计数与上限（128）—— 超过就报错，不无限占 GPU 内存。
// =============================================================================

/// 活动着色器槽位上限（与原生 shader_capacity 一致）。
export const SHADER_SLOT_CAPACITY = 32;

/// 单帧退役队列上限（与原生 retired_shader_cap 一致）。
export const RETIRED_SHADER_CAPACITY = 128;

/// 单帧退役达到这个数时提醒一次（与原生 retired_shader_warn 一致）。
export const RETIRED_SHADER_WARN = 32;

/// 句柄低 6 位的掩码。
const SLOT_BITS_MASK = 0x3f;

/// 一个着色器槽位。
export interface ShaderSlot<T, U> {
    /// 代数（0 = 从未用过；新槽从 1 起）。
    gen: number;
    /// 是否在用（program 非空）。
    used: boolean;
    /// 逻辑名（同名覆盖用；卸载也按它找）。
    name: string;
    /// 程序对象（由调用方创建与销毁）。
    program: T | null;
    /// 已迁移的片元源码（上下文丢失后重编译用）。
    source: string;
    /// uniform 位置缓存（由渲染器填；类型由调用方定）。
    uniforms: U | null;
}

/// 自定义着色器登记表。
export class ShaderRegistry<T, U> {
    /// 全部槽位（下标即槽位号；卸载后保留对象以保存代数）。
    private readonly slots: Array<ShaderSlot<T, U>> = [];
    /// 空闲槽位（后进先出）。
    private readonly free: number[] = [];
    /// 名字 → 槽位下标。
    private readonly byName = new Map<string, number>();

    /// 当前活动着色器数（诊断用）。
    count(): number {
        // 名字表大小就是在用数量。
        return this.byName.size;
    }

    /// 当前已分配的槽位总数（含空闲）。
    slotCount(): number {
        // 槽位数组长度。
        return this.slots.length;
    }

    /// 把一个槽位的代数与句柄算出来。
    private makeHandle(slotIndex: number, slot: ShaderSlot<T, U>): number {
        // 低 6 位 = 槽位 + 1；高 26 位 = 代数。
        return slot.gen * (SLOT_BITS_MASK + 1) + (slotIndex + 1);
    }

    /// 把句柄拆成槽位与代数；不合法返回 null。
    private decode(handle: number): { index: number; gen: number } | null {
        // 句柄必须是安全范围内的非负整数。
        if (!Number.isInteger(handle) || handle < 0 || handle > Number.MAX_SAFE_INTEGER) {
            return null;
        }
        // 低 6 位是“槽位 + 1”。
        const code = handle % (SLOT_BITS_MASK + 1);
        // 0 = 没有（内建变体），不是合法句柄。
        if (code === 0) {
            return null;
        }
        // 槽位下标。
        const index = code - 1;
        // 高 26 位是代数。
        const gen = Math.floor(handle / (SLOT_BITS_MASK + 1));
        // 槽位必须存在。
        if (index >= this.slots.length) {
            return null;
        }
        // 返回拆解结果。
        return { index, gen };
    }

    /// 解析句柄；槽位不在用或代数不匹配返回 null。
    resolve(handle: number): ShaderSlot<T, U> | null {
        // 先拆句柄。
        const d = this.decode(handle);
        // 拆不出来：无效。
        if (d === null) {
            return null;
        }
        // 取槽位。
        const s = this.slots[d.index];
        // 槽位不存在、不在用、代数不符：都算失效。
        if (s === undefined || !s.used || s.gen !== d.gen) {
            return null;
        }
        // 返回槽位。
        return s;
    }

    /// 句柄是否有效。
    isValid(handle: number): boolean {
        // 解析成功即有效。
        return this.resolve(handle) !== null;
    }

    /// 按名查句柄；未找到返回 null。
    lookup(name: string): number | null {
        // 查名字表。
        const index = this.byName.get(name);
        // 没有：返回 null。
        if (index === undefined) {
            return null;
        }
        // 取槽位并算句柄。
        const s = this.slots[index];
        if (s === undefined || !s.used) {
            return null;
        }
        // 返回句柄。
        return this.makeHandle(index, s);
    }

    /// 是否还有可用槽位（空闲槽或未到容量）。
    ///
    /// 【为什么要有它】原生在“读文件 / 编译”之前先查容量（槽满 ⇒ L3），
    ///   这样满槽时的错误是“槽满”而不是恰好一起发生的编译错误。
    hasFreeSlot(): boolean {
        // 有回收槽，或总槽数未达上限。
        return this.free.length > 0 || this.slots.length < SHADER_SLOT_CAPACITY;
    }

    /// 分配一个槽位（复用空闲槽优先，否则新开）。
    ///
    /// 【为什么不在这里检查容量】调用方要先编译成功再“提交”，
    ///   编译失败不应该消耗槽位；所以分配与提交分两步，容量检查在 allocSlot。
    allocSlot(): number {
        // 先看空闲表。
        const reused = this.free.pop();
        // 有就复用。
        if (reused !== undefined) {
            return reused;
        }
        // 没有空闲：看容量。
        if (this.slots.length >= SHADER_SLOT_CAPACITY) {
            // 满了：抛错（调用方映射成 L3）。
            throw new Error(
                `着色器数量已达上限（${SHADER_SLOT_CAPACITY} 个活动槽）；请先卸载一个不再使用的着色器`,
            );
        }
        // 新开一个槽位：代数从 1 起。
        const index = this.slots.length;
        this.slots.push({ gen: 1, used: false, name: '', program: null, source: '', uniforms: null });
        // 返回槽位号。
        return index;
    }

    /// 把一份已编译的程序提交进槽位，返回句柄。
    ///
    /// 【前置条件】槽位已由 allocSlot 分配且当前不在用。
    commit(slotIndex: number, name: string, program: T, source: string, uniforms: U): number {
        // 取槽位。
        const s = this.slots[slotIndex];
        // 槽位不存在或已在用：内部错误。
        if (s === undefined || s.used) {
            throw new Error(`着色器注册表：槽位 ${slotIndex} 不可提交`);
        }
        // 写字段。
        s.used = true;
        s.name = name;
        s.program = program;
        s.source = source;
        s.uniforms = uniforms;
        // 登记名字（同名覆盖前调用方已先卸载，所以这里不会撞名）。
        this.byName.set(name, slotIndex);
        // 返回句柄。
        return this.makeHandle(slotIndex, s);
    }

    /// 提交失败时的回滚：把刚分配的槽位还回空闲表（不改代数）。
    abortSlot(slotIndex: number): void {
        // 取槽位。
        const s = this.slots[slotIndex];
        // 不存在或已在用：忽略。
        if (s === undefined || s.used) {
            return;
        }
        // 归还空闲表（后进先出）。
        this.free.push(slotIndex);
    }

    /// 按名卸载，返回旧程序（没有则 null）；同时把槽位代数 +1。
    ///
    /// 【调用方负责】删除返回的 program；本表只做登记层面的卸载。
    unloadByName(name: string): T | null {
        // 查名字。
        const index = this.byName.get(name);
        // 不存在：幂等，返回 null。
        if (index === undefined) {
            return null;
        }
        // 卸载槽位。
        return this.unloadSlot(index);
    }

    /// 卸载槽位（内部）：代数 +1、清字段、归还空闲表。
    private unloadSlot(index: number): T | null {
        // 取槽位。
        const s = this.slots[index];
        // 不存在或不在用：返回 null。
        if (s === undefined || !s.used) {
            return null;
        }
        // 从名字表移除。
        if (s.name !== '') {
            this.byName.delete(s.name);
        }
        // 交出程序对象。
        const program = s.program;
        // 清空字段（source 保留：上下文丢失重建只对活动槽有意义，退役的不需要）。
        s.used = false;
        s.name = '';
        s.program = null;
        s.source = '';
        s.uniforms = null;
        // 代数 +1：旧句柄立即失效。
        s.gen += 1;
        // 归还空闲表（后进先出）。
        this.free.push(index);
        // 返回旧程序。
        return program;
    }

    /// 清空整张表（上下文丢失重建 / 热重载边界用）。
    ///
    /// 【返回值】所有活动程序，调用方负责删除（上下文丢失时它们已经随上下文消失，
    ///   调用方可以不删，但清空表是必须的）。
    clear(): T[] {
        // 收集所有活动程序。
        const programs: T[] = [];
        // 逐槽位清。
        for (const s of this.slots) {
            if (s.used && s.program !== null) {
                programs.push(s.program);
            }
            // 代数继续递增，保证旧句柄不会复活。
            if (s.gen === 0) {
                s.gen = 1;
            } else {
                s.gen += 1;
            }
            // 清字段。
            s.used = false;
            s.name = '';
            s.program = null;
            s.source = '';
            s.uniforms = null;
        }
        // 名字表清空。
        this.byName.clear();
        // 空闲表重建（全部槽位都空闲，倒序压入以保持后进先出）。
        this.free.length = 0;
        for (let i = this.slots.length - 1; i >= 0; i--) {
            this.free.push(i);
        }
        // 返回旧程序。
        return programs;
    }

    /// 遍历所有活动槽位（上下文丢失后重编译用）。
    forEachActive(fn: (slot: ShaderSlot<T, U>, index: number) => void): void {
        // 逐槽位。
        for (let i = 0; i < this.slots.length; i++) {
            // 取槽位。
            const s = this.slots[i];
            // 只处理活动的。
            if (s.used) {
                fn(s, i);
            }
        }
    }
}
