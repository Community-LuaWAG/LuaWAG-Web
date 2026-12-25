// =============================================================================
//  src/image/image-registry.ts
//
//  图片族的纯逻辑注册表：名字 ↔ 槽位、代数句柄、帧表、锚点、过滤方式。
//
//  【为什么与渲染器分开】
//    · 句柄失效、同名覆盖、帧表越界、锚点读写这些规则与 GL 无关；
//    · 拆成纯 TS 后能在 Node 测试里直接验证，不需要 WebGL 上下文；
//    · 渲染器只负责“上传纹理 / 删除纹理 / 更新区域”，把纹理对象交给本表保管。
//
//  【句柄编码】沿用原生：`(代数 << 21) | 槽位`（见 D71）。
//    · 低 21 位是槽位下标；高 43 位是代数；
//    · 同名覆盖 / 卸载 ⇒ 代数 +1，旧句柄立即失效；
//    · 槽位复用后代数继续递增，不重置回 1（否则旧句柄会复活）。
//
//  【为什么纹理是泛型】渲染器用 `WebGLTexture`，测试用数字占位；
//    本表不关心纹理是什么，只保管它并在卸载时交还给调用方删除。
// =============================================================================

/// 槽位上限（与原生 image_family_capacity 一致）。
export const IMAGE_SLOT_CAPACITY = 1024;

/// 句柄低 21 位的掩码（槽位下标范围）。
const SLOT_MASK = 0x1fffff;

/// 帧矩形（与原生 frame_rect 一致：像素坐标，原点左上）。
export interface FrameRect {
    /// 左。
    x: number;
    /// 上。
    y: number;
    /// 宽。
    w: number;
    /// 高。
    h: number;
}

/// 纹理过滤方式（文件图片默认最近邻；快照与字体图集用线性）。
export type ImageFilter = 'nearest' | 'linear';

/// 一个图片槽位。
export interface ImageSlot<T> {
    /// 代数（0 = 从未用过；新槽从 1 起）。
    gen: number;
    /// 是否在用。
    used: boolean;
    /// 逻辑名（保留名以 `__` 开头，例如字体图集页）。
    name: string;
    /// 宽（像素）。
    w: number;
    /// 高（像素）。
    h: number;
    /// 纹理对象（由调用方创建与销毁）。
    tex: T | null;
    /// 帧表（空 = 整张图一帧）。
    frames: FrameRect[];
    /// 锚点 x（归一化，默认 0 = 左）。
    ax: number;
    /// 锚点 y（归一化，默认 0 = 上）。
    ay: number;
    /// 过滤方式。
    filter: ImageFilter;
    /// CPU 像素副本（RGBA8，自上而下；上下文丢失重建时重传用，D91）。
    ///
    /// 【为什么保存】WebGL 上下文丢失后纹理对象全部失效，只能从 CPU 副本
    ///   重新上传；不保存就只能让图片失效（与 D46“句柄保持稳定”冲突）。
    /// 【内存】1024×1024 的图集页 = 4 MB；图片族容量 1024，理论上限很大，
    ///   实际工程里图片不多；后续若内存吃紧，可只对可重载的图片保存或按需释放。
    pixels: Uint8Array | null;
}

/// 把一块 RGBA8 像素写入 CPU 镜像（D91：updateImageRegion 的增量要同步进副本）。
///
/// 【为什么抽成纯函数】渲染器的 updateImageRegion 与“上下文丢失期间的增量更新”
///   两处都要做同一件事；抽出来只有一份，且能在 Node 里测。
///
/// @param dst     目标像素（整张图，RGBA8，自上而下）
/// @param dstW    目标宽（像素）
/// @param x       目标左上 x
/// @param y       目标左上 y
/// @param w       块宽
/// @param h       块高
/// @param src     源像素（w×h，RGBA8，自上而下）
/// @returns 是否写入（尺寸不符时 false，不写半截）
export function blitPixels(
    dst: Uint8Array,
    dstW: number,
    x: number,
    y: number,
    w: number,
    h: number,
    src: Uint8Array,
): boolean {
    // 尺寸必须匹配（否则是调用方数据矛盾，不做部分写入）。
    if (!(w > 0) || !(h > 0) || src.length !== w * h * 4) {
        return false;
    }
    // 目标必须装得下。
    if (x < 0 || y < 0 || x + w > dstW || dst.length < dstW * (y + h) * 4) {
        return false;
    }
    // 逐行拷贝。
    for (let row = 0; row < h; row++) {
        // 目标偏移。
        const dstOff = ((y + row) * dstW + x) * 4;
        // 源偏移。
        const srcOff = row * w * 4;
        // 拷一行。
        dst.set(src.subarray(srcOff, srcOff + w * 4), dstOff);
    }
    // 成功。
    return true;
}

/// 图片注册表。
export class ImageRegistry<T> {
    /// 全部槽位（下标即槽位号；卸载后保留对象以保存代数）。
    private readonly slots: Array<ImageSlot<T>> = [];
    /// 空闲槽位（后进先出，与原生 free-list 一致）。
    private readonly free: number[] = [];
    /// 名字 → 槽位下标。
    private readonly byName = new Map<string, number>();

    /// 名字是否是引擎保留名（`__` 前缀）。
    static isReservedName(name: string): boolean {
        // 与原生 is_reserved_image_name 一致：前两个字符都是下划线。
        return name.startsWith('__');
    }

    /// 当前已占用的图片数（诊断用）。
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
    private makeHandle(slotIndex: number, slot: ImageSlot<T>): number {
        // 低 21 位槽位，高 43 位代数（用乘法避免 32 位位移溢出）。
        return slot.gen * (SLOT_MASK + 1) + slotIndex;
    }

    /// 把句柄拆成槽位与代数；不合法返回 null。
    private decode(handle: number): { index: number; gen: number } | null {
        // 句柄必须是安全范围内的非负整数。
        if (!Number.isInteger(handle) || handle < 0 || handle > Number.MAX_SAFE_INTEGER) {
            return null;
        }
        // 低 21 位是槽位，其余是代数。
        const index = handle % (SLOT_MASK + 1);
        const gen = Math.floor(handle / (SLOT_MASK + 1));
        // 槽位必须存在。
        if (index >= this.slots.length) {
            return null;
        }
        // 返回拆解结果。
        return { index, gen };
    }

    /// 解析句柄；槽位不在用或代数不匹配返回 null。
    resolve(handle: number): ImageSlot<T> | null {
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
        return this.makeHandle(index, s);
    }

    /// 卸载一个名字，返回旧纹理（没有则 null）。
    ///
    /// 【调用方负责】删除返回的纹理对象；本表只做登记层面的卸载。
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

    /// 卸载一个句柄，返回旧纹理（没有则 null）。
    unloadHandle(handle: number): T | null {
        // 解析句柄。
        const d = this.decode(handle);
        // 无效：返回 null。
        if (d === null) {
            return null;
        }
        // 取槽位。
        const s = this.slots[d.index];
        // 代数不符：无效。
        if (s === undefined || !s.used || s.gen !== d.gen) {
            return null;
        }
        // 卸载槽位。
        return this.unloadSlot(d.index);
    }

    /// 卸载槽位（内部）：代数 +1、清字段、归还空闲表。
    private unloadSlot(index: number): T | null {
        // 取槽位。
        const s = this.slots[index];
        // 不存在或不在用：返回 null。
        if (s === undefined || !s.used) {
            return null;
        }
        // 从名字表移除（只有非保留名才在名字表里）。
        if (s.name !== '') {
            this.byName.delete(s.name);
        }
        // 交出纹理对象。
        const tex = s.tex;
        // 清空字段。
        s.used = false;
        s.name = '';
        s.w = 0;
        s.h = 0;
        s.tex = null;
        s.frames = [];
        s.ax = 0;
        s.ay = 0;
        s.filter = 'nearest';
        s.pixels = null;
        // 代数 +1：旧句柄立即失效。
        s.gen += 1;
        // 归还空闲表（后进先出）。
        this.free.push(index);
        // 返回旧纹理。
        return tex;
    }

    /// 分配一个槽位（复用空闲槽优先，否则新开）。
    ///
    /// 【为什么单独一步】加载要先把纹理上传成功，再“提交”到槽位；
    ///   上传失败时不应该留下半个资源。所以分配与提交分成两步。
    allocSlot(): number {
        // 先看空闲表。
        const reused = this.free.pop();
        // 有就复用。
        if (reused !== undefined) {
            return reused;
        }
        // 没有空闲：看容量。
        if (this.slots.length >= IMAGE_SLOT_CAPACITY) {
            // 满了：抛错（调用方映射成 L3）。
            throw new Error(`图片族的槽位已满（容量 ${IMAGE_SLOT_CAPACITY}）；请先卸载一些图片`);
        }
        // 新开一个槽位：代数从 1 起。
        const index = this.slots.length;
        this.slots.push({
            gen: 1,
            used: false,
            name: '',
            w: 0,
            h: 0,
            tex: null,
            frames: [],
            ax: 0,
            ay: 0,
            filter: 'nearest',
            pixels: null,
        });
        // 返回槽位号。
        return index;
    }

    /// 把一张图片提交进槽位，返回句柄。
    ///
    /// 【前置条件】槽位已由 allocSlot 分配且当前不在用。
    /// 【pixels】CPU 副本（上下文丢失重建用，D91）；旧调用方可省略。
    /// 【tex 可为 null】上下文丢失期间登记图片时不创建纹理（D95），
    ///   恢复后由重建流程按 CPU 副本上传。
    commit(
        slotIndex: number,
        name: string,
        width: number,
        height: number,
        tex: T | null,
        filter: ImageFilter,
        pixels: Uint8Array | null = null,
    ): number {
        // 取槽位。
        const s = this.slots[slotIndex];
        // 槽位不存在或已在用：内部错误。
        if (s === undefined || s.used) {
            throw new Error(`图片注册表：槽位 ${slotIndex} 不可提交`);
        }
        // 写字段。
        s.used = true;
        s.name = name;
        s.w = width;
        s.h = height;
        s.tex = tex;
        s.filter = filter;
        s.pixels = pixels;
        // 复用槽位时清掉旧帧表与锚点（原生同一条：否则查询会说谎）。
        s.frames = [];
        s.ax = 0;
        s.ay = 0;
        // 登记名字。
        this.byName.set(name, slotIndex);
        // 返回句柄。
        return this.makeHandle(slotIndex, s);
    }

    /// 遍历所有活动槽位（上下文丢失重建用，D90）。
    ///
    /// 【回调不得修改槽位的 used/name/gen】只应写 `tex` / `pixels` 等 GPU 侧字段。
    forEachActive(fn: (slot: ImageSlot<T>, index: number) => void): void {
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

    /// 提交失败时的回滚：把刚分配的槽位还回空闲表（不改代数）。
    abortSlot(slotIndex: number): void {
        // 取槽位。
        const s = this.slots[slotIndex];
        // 不存在：忽略。
        if (s === undefined) {
            return;
        }
        // 归还空闲表（只针对还没提交的槽位）。
        this.free.push(slotIndex);
    }

    /// 取图片尺寸；句柄失效返回 null。
    size(handle: number): { w: number; h: number } | null {
        // 解析句柄。
        const s = this.resolve(handle);
        // 失效：返回 null。
        if (s === null) {
            return null;
        }
        // 返回尺寸。
        return { w: s.w, h: s.h };
    }

    /// 句柄是否是保留图片（字体图集页）。
    isReservedHandle(handle: number): boolean {
        // 解析句柄。
        const s = this.resolve(handle);
        // 失效或非保留：false。
        return s !== null && ImageRegistry.isReservedName(s.name);
    }

    /// 给图片挂帧表（调用方已校验输入类型；这里查边界）。
    ///
    /// 【失败】抛 Error（调用方映射成 L3）。
    defineFrames(handle: number, rects: FrameRect[]): void {
        // 解析句柄。
        const s = this.resolve(handle);
        // 失效句柄：抛错。
        if (s === null) {
            throw new Error('给已失效的图片句柄挂帧表');
        }
        // 空表：抛错（不想要帧表就不要调用本函数）。
        if (rects.length === 0) {
            throw new Error('define_frames 的帧表为空');
        }
        // 帧数上限：container.frame 是 u16。
        if (rects.length > 65535) {
            throw new Error(`define_frames 的帧数 ${rects.length} 超过 65535`);
        }
        // 逐帧查边界：w/h > 0 且整个矩形落在纹理内。
        for (let k = 0; k < rects.length; k++) {
            const f = rects[k];
            // 宽高必须为正。
            if (!(f.w > 0) || !(f.h > 0)) {
                throw new Error(`define_frames 的第 ${k} 帧宽高必须为正（w=${f.w} h=${f.h}）`);
            }
            // 矩形必须在图片范围内。
            if (f.x < 0 || f.y < 0 || f.x + f.w > s.w || f.y + f.h > s.h) {
                throw new Error(
                    `define_frames 的第 ${k} 帧越出纹理（x=${f.x} y=${f.y} w=${f.w} h=${f.h}，纹理 ${s.w}x${s.h}）`,
                );
            }
        }
        // 写入帧表。
        s.frames = rects.map((f) => ({ ...f }));
    }

    /// 帧数：失效句柄返回 0；没有帧表的普通图片 = 1。
    frameCount(handle: number): number {
        // 解析句柄。
        const s = this.resolve(handle);
        // 失效：0。
        if (s === null) {
            return 0;
        }
        // 没有帧表 = 1；有帧表 = 表长。
        return s.frames.length === 0 ? 1 : s.frames.length;
    }

    /// 取某一帧的矩形；失效句柄或越界返回 null。
    frameRect(handle: number, frame: number): FrameRect | null {
        // 解析句柄。
        const s = this.resolve(handle);
        // 失效：null。
        if (s === null) {
            return null;
        }
        // 帧号必须是非负整数。
        if (!Number.isInteger(frame) || frame < 0) {
            return null;
        }
        // 没有帧表：只允许第 0 帧，返回整张图。
        if (s.frames.length === 0) {
            if (frame !== 0) {
                return null;
            }
            return { x: 0, y: 0, w: s.w, h: s.h };
        }
        // 有帧表：越界返回 null。
        if (frame >= s.frames.length) {
            return null;
        }
        // 返回帧矩形副本。
        const f = s.frames[frame];
        return { x: f.x, y: f.y, w: f.w, h: f.h };
    }

    /// 设锚点（调用方已校验有限值）。
    setAnchor(handle: number, ax: number, ay: number): void {
        // 解析句柄。
        const s = this.resolve(handle);
        // 失效：抛错。
        if (s === null) {
            throw new Error('给已失效的图片句柄设锚点');
        }
        // 写入锚点（任意有限值，允许 0..1 之外）。
        s.ax = ax;
        s.ay = ay;
    }

    /// 查锚点；失效句柄返回 null。
    anchor(handle: number): { ax: number; ay: number } | null {
        // 解析句柄。
        const s = this.resolve(handle);
        // 失效：null。
        if (s === null) {
            return null;
        }
        // 返回锚点。
        return { ax: s.ax, ay: s.ay };
    }
}
