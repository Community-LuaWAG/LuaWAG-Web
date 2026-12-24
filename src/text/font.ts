// =============================================================================
//  src/text/font.ts
//
//  字体库：名字 → 字体；每个字体一张（或几张）字形图集页。
//
//  【它是什么】把“字体文件 + 像素高度”变成一个可查询的字形供给器：
//      输入：码点
//      输出：{ 图集页句柄, UV 矩形, 推进, 轴承, 位图尺寸, 缺字标记 }
//
//  【它不做什么】
//    · 不排版（换行/对齐/字距在 Lua 侧）
//    · 不缺字策略（只给 missing 标记；L1 由 Lua 记录）
//    · 不做回退链（多字体 = 多个句柄）
//
//  【句柄编码】与图片族同源：`(代数 << 21) | 槽位`（D71）。
//    同名覆盖 / 卸载 ⇒ 代数 +1，旧句柄立即失效。
//
//  【为什么图集在引擎侧】像素数据如果经过 Lua 再上传，会多一次拷贝与一次
//    解释器开销；而“CPU 像素 → GPU 纹理”只该有一条路。这里通过注入的
//    `FontImageSink` 建图集页，渲染器提供实现，测试可注入假的。
// =============================================================================

import type { FontDecoder, FontMetrics, GlyphBitmap } from './font-decoder';

/// 图集页边长（像素）。1024² RGBA8 = 4 MB/页（与原生一致）。
export const FONT_PAGE_SIZE = 1024;

/// 每个字体最多几页。到上限 ⇒ 停画新字 + 记一条 L2（只记一次）。
export const FONT_MAX_PAGES = 8;

/// 字形之间的边距（避免双线性采样串色）。
const FONT_PAD = 1;

/// 句柄低 21 位的掩码（槽位下标范围）。
const SLOT_MASK = 0x1fffff;

/// 一个字形在图集里的全部信息（调用方拷走；本结构由调用方持有）。
export interface GlyphInfo {
    /// 图集页的图片句柄（直接喂 draw_glyphs）。
    image: number;
    /// 纹理像素矩形（左上）。
    u: number;
    /// 纹理像素矩形（上）。
    v: number;
    /// 纹理像素宽。
    uw: number;
    /// 纹理像素高。
    uh: number;
    /// 水平推进（已按像素高度缩放）。
    advance: number;
    /// 相对笔位的偏移（像素）。
    bearingX: number;
    /// 相对基线的偏移（像素）。
    bearingY: number;
    /// 位图宽（像素）；空格等无位图字形是 0。
    w: number;
    /// 位图高（像素）。
    h: number;
    /// true = 这是 .notdef（缺字，画出来是豆腐块）。
    missing: boolean;
}

/// 字体度量（全部已按像素高度缩放）。
export interface FontMetricsOut {
    /// 像素高度。
    pixelSize: number;
    /// 上伸。
    ascent: number;
    /// 下伸（正数）。
    descent: number;
    /// 行间距。
    lineGap: number;
    /// 行高 = ascent + descent + lineGap。
    lineHeight: number;
    /// 字形数。
    numGlyphs: number;
}

/// 图集页的图像后端（渲染器实现；测试注入假实现）。
export interface FontImageSink {
    /// 建一张图片（保留名），返回图片句柄。
    createImage(name: string, width: number, height: number, pixels: Uint8Array): number;
    /// 增量更新一块矩形；失败返回 false。
    updateImageRegion(handle: number, x: number, y: number, w: number, h: number, rgba: Uint8Array): boolean;
    /// 按名销毁图片（卸载字体时用）。
    destroyImage(name: string): void;
}

/// 字体槽位里的图集页。
interface FontPage {
    /// 图片句柄（喂 draw_glyphs）。
    image: number;
    /// 保留名 `__font:<字体>:p<i>`。
    name: string;
    /// 页的 CPU 镜像（RGBA8）。
    cpu: Uint8Array;
    /// 当前 shelf 的 y。
    shelfY: number;
    /// 当前 shelf 的高度（该行最高的字）。
    shelfH: number;
    /// 当前 shelf 的写入位置。
    x: number;
}

/// 一个字体槽位。
interface FontSlot {
    /// 代数（0 = 从未用过）。
    gen: number;
    /// 是否在用。
    used: boolean;
    /// 字体名。
    name: string;
    /// 解码器里的字体槽位（-1 = 已卸载）。
    moduleSlot: number;
    /// 像素高度。
    pixelSize: number;
    /// 度量（载入时算好）。
    metrics: FontMetricsOut;
    /// 图集页。
    pages: FontPage[];
    /// 字形缓存（码点 → 字形）。
    cache: Map<number, GlyphInfo>;
    /// 放过一次但放不下的字（页满）：不再重复栅格化。
    rejected: Set<number>;
    /// 页数上限的 L2 只记一次。
    pageCapLogged: boolean;
}

// -----------------------------------------------------------------------------
//  sfnt 白名单（与原生一致）
// -----------------------------------------------------------------------------

/// sfnt 风格。
type SfntFlavor = 'true_type' | 'cff' | 'cff2' | 'collection' | 'typ1' | 'unknown';

/// 读大端 32 位整数。
function readBe32(bytes: Uint8Array, offset: number): number {
    // 四字节拼装（无符号）。
    return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

/// 读大端 16 位整数。
function readBe16(bytes: Uint8Array, offset: number): number {
    // 两字节拼装。
    return ((bytes[offset] << 8) | bytes[offset + 1]) & 0xffff;
}

/// 扫描表目录，看有没有 glyf / CFF / CFF2。
function scanTables(bytes: Uint8Array): { glyf: boolean; cff: boolean; cff2: boolean } {
    // 结果。
    const out = { glyf: false, cff: false, cff2: false };
    // 表数量（偏移 4）。
    const count = readBe16(bytes, 4);
    // 逐个表目录项（每项 16 字节，从偏移 12 起）。
    for (let i = 0; i < count; i++) {
        // 目录项偏移。
        const off = 12 + i * 16;
        // 越界：停止（损坏文件）。
        if (off + 16 > bytes.length) {
            break;
        }
        // 表标签（大端四字符）。
        const tag = readBe32(bytes, off);
        // 比对四个标签：glyf / 'CFF ' / 'CFF2'。
        if (tag === 0x676c7966) {
            out.glyf = true;
        } else if (tag === 0x43464620) {
            out.cff = true;
        } else if (tag === 0x43464632) {
            out.cff2 = true;
        }
    }
    // 返回。
    return out;
}

/// 判断 sfnt 风格（与原生 detect_sfnt_flavor 一致）。
function detectSfntFlavor(bytes: Uint8Array): SfntFlavor {
    // 至少要有 12 字节头。
    if (bytes.length < 12) {
        return 'unknown';
    }
    // 首个 4 字节是风格标签。
    const tag = readBe32(bytes, 0);
    // TrueType 轮廓。
    if (tag === 0x00010000 || tag === 0x74727565) {
        return 'true_type';
    }
    // CFF 轮廓（OTTO）。
    if (tag === 0x4f54544f) {
        // 扫描表目录。
        const t = scanTables(bytes);
        // 有 CFF2 没有 CFF：可变字体轮廓（stb 不支持）。
        if (!t.cff && t.cff2) {
            return 'cff2';
        }
        // 其余按 CFF 处理（缺表由调用方判）。
        return 'cff';
    }
    // 字体集合。
    if (tag === 0x74746366) {
        return 'collection';
    }
    // PostScript Type 1。
    if (tag === 0x74797031) {
        return 'typ1';
    }
    // 未知。
    return 'unknown';
}

/// 白名单校验：只接受 glyf 或 CFF 的单个字体（与原生一致）。
function validateFontBytes(bytes: Uint8Array): void {
    // 判风格。
    const flavor = detectSfntFlavor(bytes);
    // 逐个拒绝并给出明确原因。
    if (flavor === 'collection') {
        throw new Error('字体集合（ttcf）不被接受：需要单个 .ttf / .otf（不支持 .ttc 集合）');
    }
    if (flavor === 'typ1') {
        throw new Error('typ1（PostScript Type 1）不被接受：需要 TrueType 轮廓（glyf）或 CFF 轮廓（OTTO）的字体');
    }
    if (flavor === 'unknown') {
        throw new Error('未知的 sfnt 版本 / 损坏文件：需要 TrueType 轮廓（glyf）或 CFF 轮廓（OTTO）的字体');
    }
    if (flavor === 'cff2') {
        throw new Error('CFF2（可变字体轮廓）不被接受：需要 CFF 或 TrueType（glyf）的静态字体');
    }
    // TrueType 必须含 glyf 表。
    if (flavor === 'true_type') {
        const t = scanTables(bytes);
        if (!t.glyf) {
            throw new Error('字体缺少 glyf / loca 表：需要 TrueType 轮廓（glyf + loca）的字体');
        }
    }
    // CFF 必须含 CFF 表。
    if (flavor === 'cff') {
        const t = scanTables(bytes);
        if (!t.cff) {
            throw new Error("字体缺少 CFF / CFF2 表：需要 CFF 轮廓（'CFF ' 表）的字体");
        }
    }
}

// -----------------------------------------------------------------------------
//  字体库
// -----------------------------------------------------------------------------

/// 字体库：名字 → 字体；每个字体一张（或几张）图集页。
export class FontLibrary {
    /// 字形栅格化器（WASM 模块的 TS 包装）。
    private readonly decoder: FontDecoder;
    /// 图集页图像后端（渲染器；null = 还没接上）。
    private sink: FontImageSink | null = null;
    /// 全部槽位。
    private readonly slots: FontSlot[] = [];
    /// 空闲槽位（后进先出）。
    private readonly free: number[] = [];
    /// 名字 → 槽位下标。
    private readonly byName = new Map<string, number>();

    /// 构造：绑定栅格化器。
    constructor(decoder: FontDecoder) {
        // 保存栅格化器。
        this.decoder = decoder;
    }

    /// 接上图集页后端（引擎构造时一次）。
    attach(sink: FontImageSink | null): void {
        // 保存后端。
        this.sink = sink;
    }

    /// 已载入的字体数（诊断用）。
    size(): number {
        // 名字表大小。
        return this.byName.size;
    }

    /// 把一个槽位的代数与句柄算出来。
    private makeHandle(index: number, slot: FontSlot): number {
        // 低 21 位槽位，高 43 位代数（用乘法避免 32 位位移溢出）。
        return slot.gen * (SLOT_MASK + 1) + index;
    }

    /// 解析句柄；失效返回 null。
    private resolve(handle: number): FontSlot | null {
        // 必须是安全范围内的非负整数。
        if (!Number.isInteger(handle) || handle < 0 || handle > Number.MAX_SAFE_INTEGER) {
            return null;
        }
        // 拆槽位与代数。
        const index = handle % (SLOT_MASK + 1);
        const gen = Math.floor(handle / (SLOT_MASK + 1));
        // 取槽位。
        const s = this.slots[index];
        // 不存在 / 不在用 / 代数不符：失效。
        if (s === undefined || !s.used || s.gen !== gen) {
            return null;
        }
        // 返回槽位。
        return s;
    }

    /// 句柄是否仍有效（不取字形、不栅格化）。
    valid(handle: number): boolean {
        // 解析即可。
        return this.resolve(handle) !== null;
    }

    /// 按名卸载（幂等）：图集页也一并销毁。
    unload(name: string): void {
        // 查名字。
        const index = this.byName.get(name);
        // 不存在：幂等。
        if (index === undefined) {
            return;
        }
        // 取槽位。
        const s = this.slots[index];
        // 从名字表移除。
        this.byName.delete(name);
        // 不在用：返回。
        if (!s.used) {
            return;
        }
        // 销毁图集页。
        if (this.sink !== null) {
            for (const p of s.pages) {
                this.sink.destroyImage(p.name);
            }
        }
        // 卸载解码器里的字体字节。
        if (s.moduleSlot >= 0) {
            this.decoder.unload(s.moduleSlot);
            s.moduleSlot = -1;
        }
        // 清空字段。
        s.pages = [];
        s.cache.clear();
        s.rejected.clear();
        s.name = '';
        s.used = false;
        // 代数 +1：旧句柄立即失效。
        s.gen += 1;
        // 归还空闲表。
        this.free.push(index);
    }

    /// 关闭序列：释放全部字体与页。
    shutdown(): void {
        // 复制名字再卸载（避免遍历时改表）。
        const names = Array.from(this.byName.keys());
        // 逐个卸载。
        for (const name of names) {
            this.unload(name);
        }
    }

    /// 载入一份字体，返回句柄。
    ///
    /// 【失败】抛 Error（调用方映射成 L3）。
    load(name: string, bytes: Uint8Array, pixelSize: number): number {
        // 参数检查。
        if (name === '') {
            throw new Error('字体载入的 name 为空');
        }
        if (!(pixelSize > 0)) {
            throw new Error('字体载入的 pixel_size <= 0');
        }
        // 图集后端必须已接上。
        if (this.sink === null) {
            throw new Error('字体库还没接上渲染器（启动次序被改了？）');
        }
        // 白名单校验（轮廓形态）。
        validateFontBytes(bytes);
        // 解码器登记字体字节（内部会拷一份）。
        const moduleSlot = this.decoder.load(bytes, pixelSize);
        // 取度量。
        let m: FontMetrics;
        try {
            m = this.decoder.metrics(moduleSlot);
        } catch (e) {
            // 度量失败：回收字体。
            this.decoder.unload(moduleSlot);
            throw e;
        }
        // 同名覆盖：先卸旧的（代数 +1，旧句柄失效）。
        this.unload(name);
        // 取槽位。
        let index: number;
        const reused = this.free.pop();
        if (reused !== undefined) {
            // 复用空闲槽位（代数已在卸载时 +1）。
            index = reused;
        } else {
            // 新槽位：代数从 1 起。
            index = this.slots.length;
            this.slots.push({
                gen: 1,
                used: false,
                name: '',
                moduleSlot: -1,
                pixelSize: 0,
                metrics: {
                    pixelSize: 0,
                    ascent: 0,
                    descent: 0,
                    lineGap: 0,
                    lineHeight: 0,
                    numGlyphs: 0,
                },
                pages: [],
                cache: new Map(),
                rejected: new Set(),
                pageCapLogged: false,
            });
        }
        // 写槽位。
        const s = this.slots[index];
        s.used = true;
        s.name = name;
        s.moduleSlot = moduleSlot;
        s.pixelSize = pixelSize;
        s.metrics = {
            pixelSize: m.pixelSize,
            ascent: m.ascent,
            descent: m.descent,
            lineGap: m.lineGap,
            lineHeight: m.lineHeight,
            numGlyphs: m.numGlyphs,
        };
        s.pages = [];
        s.cache = new Map();
        s.rejected = new Set();
        s.pageCapLogged = false;
        // 登记名字。
        this.byName.set(name, index);
        // 返回句柄。
        return this.makeHandle(index, s);
    }

    /// 字体度量；失效句柄返回 null。
    metrics(handle: number): FontMetricsOut | null {
        // 解析。
        const s = this.resolve(handle);
        // 失效。
        if (s === null) {
            return null;
        }
        // 返回副本。
        return { ...s.metrics };
    }

    /// 有没有这个字（= .notdef 之外的字形）；失效句柄返回 false。
    hasGlyph(handle: number, codepoint: number): boolean {
        // 解析。
        const s = this.resolve(handle);
        // 失效。
        if (s === null) {
            return false;
        }
        // 码点范围。
        if (!Number.isInteger(codepoint) || codepoint < 0 || codepoint > 0x10ffff) {
            return false;
        }
        // 转给解码器。
        return this.decoder.hasGlyph(s.moduleSlot, codepoint);
    }

    /// 给字体开一张新的图集页。
    private openPage(s: FontSlot): boolean {
        // 页数上限。
        if (s.pages.length >= FONT_MAX_PAGES) {
            // L2 只记一次（这里没有日志器，调用方/上层可查 pageCapLogged）。
            s.pageCapLogged = true;
            return false;
        }
        // 没有后端：失败。
        if (this.sink === null) {
            return false;
        }
        // 页名：`__font:<字体>:p<i>`。
        const name = `__font:${s.name}:p${s.pages.length}`;
        // CPU 镜像：白 RGB + 透明 alpha（着色器的 Mul 模式 × 顶点色 ⇒ 字形按覆盖率上色）。
        const cpu = new Uint8Array(FONT_PAGE_SIZE * FONT_PAGE_SIZE * 4);
        for (let i = 0; i < cpu.length; i += 4) {
            cpu[i] = 255;
            cpu[i + 1] = 255;
            cpu[i + 2] = 255;
            cpu[i + 3] = 0;
        }
        // 建图片（保留名）。
        const image = this.sink.createImage(name, FONT_PAGE_SIZE, FONT_PAGE_SIZE, cpu);
        // 失败（句柄 0 不可能，但防御）。
        if (image === 0) {
            return false;
        }
        // 记下页。
        s.pages.push({
            image,
            name,
            cpu,
            shelfY: 0,
            shelfH: 0,
            x: 0,
        });
        // 成功。
        return true;
    }

    /// 把缺的字形栅格化并放进图集（命中缓存时不会调用）。
    private rasterizeAndCache(s: FontSlot, codepoint: number): GlyphInfo | null {
        // 栅格化。
        const g: GlyphBitmap = this.decoder.glyph(s.moduleSlot, codepoint);
        // 构造字形信息（默认无位图）。
        const info: GlyphInfo = {
            image: 0,
            u: 0,
            v: 0,
            uw: 0,
            uh: 0,
            advance: g.advance,
            bearingX: 0,
            bearingY: 0,
            w: 0,
            h: 0,
            missing: g.missing,
        };
        // 无位图字形（空格等）：不是缺字，只是没有像素。
        if (g.bitmap === 0 || g.w <= 0 || g.h <= 0) {
            if (g.bitmap !== 0) {
                this.decoder.freeGlyphBitmap(g.bitmap);
            }
            s.cache.set(codepoint, info);
            return info;
        }
        // 位图像素。
        const pixels = this.decoder.readBitmap(g.bitmap, g.w, g.h);
        // 读完立刻释放模块里的位图。
        this.decoder.freeGlyphBitmap(g.bitmap);
        // 找一块能放下的矩形（shelf 分配，与原生一致）。
        let page: FontPage | null = null;
        let gx = 0;
        let gy = 0;
        for (;;) {
            // 还没有页：开一页。
            if (s.pages.length === 0) {
                if (!this.openPage(s)) {
                    return null;
                }
            }
            // 取当前最后一页。
            page = s.pages[s.pages.length - 1];
            // 这一页还没开过 shelf：初始化。
            if (page.shelfH === 0) {
                page.shelfY = 0;
                page.shelfH = g.h + FONT_PAD * 2;
                page.x = FONT_PAD;
            }
            // 当前行放得下。
            if (page.x + g.w + FONT_PAD <= FONT_PAGE_SIZE) {
                gx = page.x;
                gy = page.shelfY + FONT_PAD;
                page.x += g.w + FONT_PAD * 2;
                // 这一行来了个更高的字：把 shelf 抬高，避免压到下一行。
                if (g.h + FONT_PAD * 2 > page.shelfH) {
                    page.shelfH = g.h + FONT_PAD * 2;
                }
                break;
            }
            // 换行。
            page.x = FONT_PAD;
            page.shelfY += page.shelfH;
            page.shelfH = g.h + FONT_PAD * 2;
            // 换行后超出页底：开新页再试。
            if (page.shelfY + page.shelfH + FONT_PAD > FONT_PAGE_SIZE) {
                if (!this.openPage(s)) {
                    return null;
                }
                continue;
            }
            // 放得下：记位置。
            gx = page.x;
            gy = page.shelfY + FONT_PAD;
            page.x += g.w + FONT_PAD * 2;
            break;
        }
        // 写进页的 CPU 镜像（白 RGB + 覆盖率 alpha）。
        const sub = new Uint8Array(g.w * g.h * 4);
        for (let row = 0; row < g.h; row++) {
            // 目标行。
            const ty = gy + row;
            for (let col = 0; col < g.w; col++) {
                // 目标列。
                const tx = gx + col;
                // 覆盖率。
                const a = pixels[row * g.w + col];
                // 写 CPU 镜像。
                const dst = (ty * FONT_PAGE_SIZE + tx) * 4;
                page.cpu[dst] = 255;
                page.cpu[dst + 1] = 255;
                page.cpu[dst + 2] = 255;
                page.cpu[dst + 3] = a;
                // 写上传用的小块。
                const si = (row * g.w + col) * 4;
                sub[si] = 255;
                sub[si + 1] = 255;
                sub[si + 2] = 255;
                sub[si + 3] = a;
            }
        }
        // 上传这一小块（失败 ⇒ 内部错误）。
        if (this.sink === null || !this.sink.updateImageRegion(page.image, gx, gy, g.w, g.h, sub)) {
            throw new Error('字体图集页的上传失败（句柄失效或越界）');
        }
        // 填字形信息。
        info.image = page.image;
        info.u = gx;
        info.v = gy;
        info.uw = g.w;
        info.uh = g.h;
        info.bearingX = g.xoff;
        info.bearingY = g.yoff;
        info.w = g.w;
        info.h = g.h;
        // 缓存并返回。
        s.cache.set(codepoint, info);
        return info;
    }

    /// 取一个字形。
    ///
    /// 【失效句柄】返回 null（调用方报 L3）。
    /// 【缺字】不是失败：返回字形且 missing = true。
    /// 【页满】返回 null（L2 条件；调用方跳过这个字形）。
    glyph(handle: number, codepoint: number): GlyphInfo | null {
        // 解析。
        const s = this.resolve(handle);
        // 失效。
        if (s === null) {
            return null;
        }
        // 码点必须是非负整数且在 Unicode 范围内。
        if (!Number.isInteger(codepoint) || codepoint < 0 || codepoint > 0x10ffff) {
            return null;
        }
        // 命中缓存。
        const hit = s.cache.get(codepoint);
        if (hit !== undefined) {
            return { ...hit };
        }
        // 之前已因页满放过一次：不再重复栅格化。
        if (s.rejected.has(codepoint)) {
            return null;
        }
        // 栅格化。
        const g = this.rasterizeAndCache(s, codepoint);
        // 页满：记下并返回 null。
        if (g === null) {
            s.rejected.add(codepoint);
            return null;
        }
        // 返回副本。
        return { ...g };
    }
}
