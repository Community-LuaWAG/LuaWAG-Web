// =============================================================================
//  src/gfx/renderer.ts
//
//  渲染器：内部目标、清屏、绘制收集、排序、批处理、present。
//
//  【这一章解决什么】
//    · 内部渲染目标恒在（D17）；场景先画到它，再 present 到输出
//    · 每帧两次清屏（D43）：内部目标整屏信箱黑 → 视口盒哨兵蓝
//    · present 保留原算法（D44）：默认帧缓冲清信箱黑 → fitInto → 全屏四边形
//    · 绘制项按 stage → layer → z → source → blend → sequence 稳定排序
//    · 快照走 readPixels（D45）
//
//  【与原生版的差异】
//    · 快照用 readPixels 到 CPU，不用 staged FBO（D45）
//    · 光照已砍（D6），没有 light pass
//    · 自定义着色器按需编译（最小骨架先只支持主着色器）
// =============================================================================

import type { GL, RenderTarget } from './gl';
import {
    createContext,
    createProgram,
    createRenderTarget,
    createTexture,
    createWhiteTexture,
    destroyRenderTarget,
} from './gl';
import {
    MAIN_VERTEX_SHADER,
    PRESENT_FRAGMENT_SHADER,
    PRESENT_VERTEX_SHADER,
    mainFragmentSource,
} from './shaders';
import { framebufferBoxFor, fitInto } from '../space/rect';

// -----------------------------------------------------------------------------
//  常量
// -----------------------------------------------------------------------------

/// 信箱色：黑色。
export const MAILBOX_COLOR: [number, number, number, number] = [0, 0, 0, 1];

/// 场景底色：纯蓝（哨兵色）。
export const SCENE_COLOR: [number, number, number, number] = [0, 0, 1, 1];

/// 每批最大顶点数（与原版一致的量级）。
const BATCH_VERTEX_CAPACITY = 8192;

// -----------------------------------------------------------------------------
//  绘制项
// -----------------------------------------------------------------------------

/// 一个顶点（与原生 vertex 一致：位置/深度/像素 UV/ARGB 颜色）。
export interface Vertex {
    /// 位置 x（逻辑坐标）。
    x: number;
    /// 位置 y（逻辑坐标）。
    y: number;
    /// 深度（+z 向前）。
    z: number;
    /// 纹理坐标 u（像素，原点左上）。
    u: number;
    /// 纹理坐标 v（像素，向下增大）。
    v: number;
    /// 颜色（ARGB u32）。
    color: number;
}

/// 绘制阶段：scene（场景）与 ext（叠加层）。
export enum DrawStage {
    /// 场景阶段。
    Scene = 0,
    /// Ext 阶段（画在最上面）。
    Ext = 1,
}

/// 一个绘制项（一次 draw 调用收集到的顶点）。
export interface DrawItem {
    /// 阶段。
    stage: DrawStage;
    /// 层（整数，越大越后画）。
    layer: number;
    /// 层内顺序键（精确相等才可合并）。
    z: number;
    /// 图片来源（0 = 白纹理）。
    image: number;
    /// 顶点列表。
    vertices: Vertex[];
    /// 是否用扇形三角化（true）还是三角形列表（false）。
    fan: boolean;
    /// 收集序号（稳定排序的最后键）。
    sequence: number;
}

/// 图片资源：纹理 + 像素尺寸。
export interface ImageResource {
    /// 纹理对象。
    tex: WebGLTexture;
    /// 宽（像素）。
    w: number;
    /// 高（像素）。
    h: number;
}

// -----------------------------------------------------------------------------
//  渲染器
// -----------------------------------------------------------------------------

/// 渲染器：持有 GL 上下文、内部目标、绘制项与批处理状态。
export class Renderer {
    /// GL 上下文（唯一持有者）。
    public readonly gl: GL;
    /// 内部渲染目标（RGBA8）。
    private target: RenderTarget;
    /// 主程序（Mul + Normal + 无雾）。
    private mainProgram: WebGLProgram;
    /// Present 程序。
    private presentProgram: WebGLProgram;
    /// Present 的顶点数组。
    private presentVao: WebGLVertexArrayObject | null;
    /// 白色纹理（image=0 用）。
    private whiteTex: WebGLTexture;
    /// 图片表：句柄 → 资源。
    private images = new Map<number, ImageResource>();
    /// 下一个图片句柄。
    private nextImageHandle = 1;
    /// 本帧收集的绘制项。
    private items: DrawItem[] = [];
    /// 收集序号。
    private sequence = 0;
    /// 本帧逻辑→目标窗口的变换（列主序 2×3；与原生 transform_ 同义）。
    private logicalToWindow = { m00: 1, m01: 0, m10: 0, m11: 1, m02: 0, m12: 0 };
    /// 本帧逻辑→像素的变换矩阵（列主序 3×3）。
    private pixelToNdc = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    /// 本帧内部目标尺寸。
    private fbW = 1920;
    /// 本帧内部目标尺寸。
    private fbH = 1080;
    /// 本帧视口盒（帧缓冲坐标）。
    private viewportBox = { x: 0, y: 0, w: 1920, h: 1080 };
    /// 是否请求了快照（D45）。
    private snapshotRequested = false;
    /// 最近一次快照（CPU 副本：RGBA8）。
    private snapshotData: Uint8Array | null = null;
    /// 快照宽。
    private snapshotW = 0;
    /// 快照高。
    private snapshotH = 0;
    /// 当前是否在渲染相位（绘制闸）。
    private drawPhase = false;
    /// 当前收集阶段。
    private collectStage: DrawStage = DrawStage.Scene;
    /// 逻辑时间帧（给 u_time 用；最小骨架先不用）。
    private logicFrame = 0;

    /// 构造：创建 GL 资源。
    private constructor(gl: GL) {
        // 保存上下文。
        this.gl = gl;
        // 创建内部目标（默认 1920×1080）。
        this.target = createRenderTarget(gl, 1920, 1080);
        // 编译主程序与 present 程序。
        this.mainProgram = createProgram(gl, MAIN_VERTEX_SHADER, mainFragmentSource(0, 0, 0), 'main');
        this.presentProgram = createProgram(gl, PRESENT_VERTEX_SHADER, PRESENT_FRAGMENT_SHADER, 'present');
        // 创建 present 的 VAO（一个全屏四边形）。
        this.presentVao = this.createPresentVao();
        // 创建白色纹理。
        this.whiteTex = createWhiteTexture(gl);
    }

    /// 创建并初始化渲染器。
    static create(canvas: HTMLCanvasElement): Renderer {
        // 取 WebGL2 上下文。
        const gl = createContext(canvas);
        // 不支持 WebGL2：报错（L4：启动失败界面）。
        if (gl === null) {
            throw new Error('[L4] 无法创建 WebGL2 上下文');
        }
        // 构造渲染器。
        return new Renderer(gl);
    }

    /// 创建 present 的全屏四边形 VAO。
    private createPresentVao(): WebGLVertexArrayObject | null {
        // 取 gl。
        const gl = this.gl;
        // 创建 VAO。
        const vao = gl.createVertexArray();
        // 创建缓冲区。
        const buf = gl.createBuffer();
        // 创建失败：不致命（present 会退化为全屏 drawArrays 的默认属性）。
        if (vao === null || buf === null) {
            return null;
        }
        // 绑定 VAO 与缓冲区。
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        // 四个角点（[0,1] 范围，TRIANGLE_STRIP）。
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
        // 属性 0：vec2。
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        // 解绑。
        gl.bindVertexArray(null);
        // 返回。
        return vao;
    }

    // -------------------------------------------------------------------------
    //  尺寸与帧开始
    // -------------------------------------------------------------------------

    /// 设置内部目标尺寸（尺寸变了就重建 FBO）。
    resizeTarget(w: number, h: number): void {
        // 尺寸没变：直接返回。
        if (this.target.w === w && this.target.h === h) {
            return;
        }
        // 销毁旧目标。
        destroyRenderTarget(this.gl, this.target);
        // 建新目标。
        this.target = createRenderTarget(this.gl, w, h);
    }

    /// 帧开始：绑定内部目标、两次清屏、算 pixel→NDC。
    ///
    /// @param renderW 内部目标宽
    /// @param renderH 内部目标高
    /// @param viewport 屏幕矩形（逻辑 render 映射后的目标窗口盒；getViewportRect）
    /// @param transform 逻辑→目标窗口的变换（getTransform）
    beginFrame(
        renderW: number,
        renderH: number,
        viewport: { l: number; b: number; w: number; h: number },
        transform: { m00: number; m01: number; m10: number; m11: number; m02: number; m12: number },
    ): void {
        // 取 gl。
        const gl = this.gl;
        // 记录本帧的逻辑→窗口变换（收集顶点时用）。
        this.logicalToWindow = transform;
        // 确保内部目标尺寸正确。
        this.resizeTarget(renderW, renderH);
        // 记录本帧帧缓冲尺寸。
        this.fbW = renderW;
        this.fbH = renderH;
        // 清空本帧绘制项。
        this.items.length = 0;
        this.sequence = 0;
        // 绑定内部目标。
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.target.fbo);
        // 关 scissor，设视口为整个内部目标。
        gl.disable(gl.SCISSOR_TEST);
        gl.viewport(0, 0, renderW, renderH);
        // 第一段清屏：整屏信箱黑。
        gl.clearColor(MAILBOX_COLOR[0], MAILBOX_COLOR[1], MAILBOX_COLOR[2], MAILBOX_COLOR[3]);
        gl.clear(gl.COLOR_BUFFER_BIT);
        // 视口盒：逻辑 render 矩形 → 内部帧缓冲坐标。
        const box = framebufferBoxFor(viewport, renderW, renderH);
        // 记录视口盒。
        this.viewportBox = { x: box.x, y: box.y, w: box.w, h: box.h };
        // 夹到帧缓冲范围。
        let vx = box.x;
        let vy = box.y;
        let vw = box.w;
        let vh = box.h;
        if (vx < 0) { vw += vx; vx = 0; }
        if (vy < 0) { vh += vy; vy = 0; }
        if (vx + vw > renderW) { vw = renderW - vx; }
        if (vy + vh > renderH) { vh = renderH - vy; }
        if (vw < 0) { vw = 0; }
        if (vh < 0) { vh = 0; }
        // 设视口与 scissor 为视口盒。
        gl.viewport(vx, vy, vw, vh);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(box.x, box.y, box.w, box.h);
        // 第二段清屏：视口盒清成哨兵蓝。
        gl.clearColor(SCENE_COLOR[0], SCENE_COLOR[1], SCENE_COLOR[2], SCENE_COLOR[3]);
        gl.clear(gl.COLOR_BUFFER_BIT);
        // 算 pixel→NDC（与原生同式）。
        if (vw > 0 && vh > 0) {
            // 列主序 3×3：x 与 y 各自映射。
            const a = 2 / vw;
            const c = (-2 * vx) / vw - 1;
            const d = -2 / vh;
            const f = (2 * (renderH - vy)) / vh - 1;
            // 写矩阵（列主序：m00=a, m11=d, m02=c, m12=f）。
            this.pixelToNdc = new Float32Array([a, 0, 0, 0, d, 0, c, f, 1]);
        }
        // 打开绘制闸。
        this.drawPhase = true;
        this.collectStage = DrawStage.Scene;
    }

    /// 切到 Ext 阶段（画在最上层）。
    beginExtStage(): void {
        // 只切收集阶段；绘制闸保持打开。
        this.collectStage = DrawStage.Ext;
    }

    /// 关闭绘制闸（渲染相位结束）。
    endDrawPhase(): void {
        // 关闭。
        this.drawPhase = false;
    }

    /// 是否允许绘制（给绘制原语的相位守卫用）。
    drawsAllowed(): boolean {
        // 返回闸状态。
        return this.drawPhase;
    }

    /// 本帧逻辑时间帧。
    setLogicFrame(frame: number): void {
        // 记录。
        this.logicFrame = frame;
    }

    /// 读逻辑时间帧。
    timeFrame(): number {
        // 返回。
        return this.logicFrame;
    }

    // -------------------------------------------------------------------------
    //  图片
    // -------------------------------------------------------------------------

    /// 用 RGBA8 像素数据创建一张图片，返回句柄。
    createImageFromPixels(width: number, height: number, pixels: Uint8Array): number {
        // 创建纹理（线性过滤）。
        const tex = createTexture(this.gl, width, height, this.gl.LINEAR, pixels);
        // 分配句柄。
        const handle = this.nextImageHandle++;
        // 登记。
        this.images.set(handle, { tex, w: width, h: height });
        // 返回。
        return handle;
    }

    /// 查询图片；不存在返回 undefined。
    getImage(handle: number): ImageResource | undefined {
        // 查表。
        return this.images.get(handle);
    }

    /// 按名字查询图片（最小骨架先按句柄；名字表在后续接）。
    unloadImage(handle: number): void {
        // 取出资源。
        const img = this.images.get(handle);
        // 不存在：忽略。
        if (img === undefined) {
            return;
        }
        // 删纹理并从表里移除。
        this.gl.deleteTexture(img.tex);
        this.images.delete(handle);
    }

    // -------------------------------------------------------------------------
    //  绘制收集
    // -------------------------------------------------------------------------

    /// 收集一次 draw_image。
    ///
    /// @param image 图片句柄（0 = 白纹理）
    /// @param layer 层
    /// @param z 层内顺序键
    /// @param x 位置 x
    /// @param y 位置 y
    /// @param w 宽
    /// @param h 高
    /// 把逻辑坐标变换成目标窗口坐标（与原生 transform_.apply_* 同义）。
    ///
    /// 【为什么在收集时做】原版 draw_vertices / draw_image 在收集顶点时就把
    ///   逻辑坐标映到目标窗口坐标（renderer.cpp 的 `t.apply_x`）；之后
    ///   pixel→NDC 只管窗口坐标 → NDC。少这一步，画面会挤在左上角。
    private toWindow(x: number, y: number): { x: number; y: number } {
        // 取本帧变换。
        const t = this.logicalToWindow;
        // 按仿射公式映射。
        return {
            x: t.m00 * x + t.m01 * y + t.m02,
            y: t.m10 * x + t.m11 * y + t.m12,
        };
    }

    /// @param src 取图矩形（可选）
    drawImage(
        image: number,
        layer: number,
        z: number,
        x: number,
        y: number,
        w: number,
        h: number,
        src?: { u: number; v: number; w: number; h: number },
    ): void {
        // 查图片尺寸（image=0 时 1×1）。
        const img = image === 0 ? undefined : this.images.get(image);
        // 图片不存在：L3（由调用方转；这里直接抛）。
        if (image !== 0 && img === undefined) {
            throw new Error(`[L3] draw_image: 图片句柄 ${image} 不存在`);
        }
        // 源矩形：给了就用，否则整张图。
        const su = src?.u ?? 0;
        const sv = src?.v ?? 0;
        const sw = src?.w ?? img?.w ?? 1;
        const sh = src?.h ?? img?.h ?? 1;
        // 目标矩形：四个角先按逻辑坐标算，再映射到目标窗口坐标。
        // 逻辑坐标 y 向上：左下 (x0,y0)、右下 (x1,y0)、右上 (x1,y1)、左上 (x0,y1)。
        const x0 = x;
        const x1 = x + w;
        const y0 = y;
        const y1 = y + h;
        // 四个角映射到目标窗口坐标（与原生一致：收集时变换）。
        const w0 = this.toWindow(x0, y0);
        const w1 = this.toWindow(x1, y0);
        const w2 = this.toWindow(x1, y1);
        const w3 = this.toWindow(x0, y1);
        // 顶点（像素 UV，原点左上；y 向下，所以底部 v 更大）。
        const p0: Vertex = { x: w0.x, y: w0.y, z, u: su, v: sv + sh, color: 0xffffffff };
        const p1: Vertex = { x: w1.x, y: w1.y, z, u: su + sw, v: sv + sh, color: 0xffffffff };
        const p2: Vertex = { x: w2.x, y: w2.y, z, u: su + sw, v: sv, color: 0xffffffff };
        const p3: Vertex = { x: w3.x, y: w3.y, z, u: su, v: sv, color: 0xffffffff };
        // 展开成两个三角形（p0,p1,p2）与（p0,p2,p3）。
        const verts: Vertex[] = [p0, p1, p2, p0, p2, p3];
        // 入列。
        this.items.push({
            stage: this.collectStage,
            layer,
            z,
            image,
            vertices: verts,
            fan: false,
            sequence: this.sequence++,
        });
    }

    /// 收集一次 draw_vertices。
    drawVertices(image: number, layer: number, z: number, verts: Vertex[], fan: boolean): void {
        // 顶点不足 3 个：静默（与原版一致）。
        if (verts.length < 3) {
            return;
        }
        // 先把逻辑坐标映射到目标窗口坐标（与原生一致：收集时变换）。
        const mapped: Vertex[] = verts.map((v) => {
            // 取映射后的位置。
            const p = this.toWindow(v.x, v.y);
            // 返回新顶点（UV 与颜色原样）。
            return { ...v, x: p.x, y: p.y };
        });
        // 扇形：展开成三角形列表；列表：原样。
        const expanded: Vertex[] = [];
        if (fan) {
            // (v0, vk, vk+1)
            for (let k = 0; k + 2 < mapped.length; k++) {
                expanded.push(mapped[0], mapped[k + 1], mapped[k + 2]);
            }
        } else {
            // 三角形列表：直接拷贝。
            expanded.push(...mapped);
        }
        // 入列。
        this.items.push({
            stage: this.collectStage,
            layer,
            z,
            image,
            vertices: expanded,
            fan: false,
            sequence: this.sequence++,
        });
    }

    /// 收集一个容器的四边形（emit_containers 用）。
    ///
    /// 【语义（与原生 draw_container_quad 一致）】
    ///   · 尺寸取图片尺寸 × |sx| / |sy|；负缩放 = 镜像（只翻 UV，不改位置）；
    ///   · 位置 (x, y) 是**左下角**，中心 = (x + w/2, y - h/2)；
    ///   · 四角绕中心旋转 rot；颜色是容器的 rgba；
    ///   · 颜色/UV 原样透传，坐标按 transform 映到目标窗口。
    drawContainerQuad(
        image: number,
        x: number,
        y: number,
        sx: number,
        sy: number,
        rot: number,
        layer: number,
        z: number,
        rgba: number,
    ): void {
        // 取图片尺寸（不存在 ⇒ 跳过；调用方应保证 img 有效）。
        const img = this.images.get(image);
        if (img === undefined) {
            return;
        }
        // 尺寸：图片宽高 × |sx| / |sy|。
        const w = img.w * Math.abs(sx);
        const h = img.h * Math.abs(sy);
        // 中心：左下角 (x, y) 加半宽、减半高（逻辑坐标 y 向上）。
        const cx = x + w * 0.5;
        const cy = y - h * 0.5;
        // 旋转的余弦与正弦。
        const cr = Math.cos(rot);
        const sr = Math.sin(rot);
        // 四个角的局部偏移（与原生一致：左上、右上、右下、左下）。
        const ox = [-w * 0.5, w * 0.5, w * 0.5, -w * 0.5];
        const oy = [h * 0.5, h * 0.5, -h * 0.5, -h * 0.5];
        // UV：整张图；负缩放交换两对边（镜像）。
        let u0 = 0;
        let u1 = img.w;
        let v0 = 0;
        let v1 = img.h;
        if (sx < 0) {
            // 镜像：交换 u。
            u0 = img.w;
            u1 = 0;
        }
        if (sy < 0) {
            // 镜像：交换 v。
            v0 = img.h;
            v1 = 0;
        }
        // 四角的 UV。
        const uu = [u0, u1, u1, u0];
        const vv = [v0, v0, v1, v1];
        // 生成顶点。
        const quad: Vertex[] = [];
        for (let i = 0; i < 4; i++) {
            // 绕中心旋转后平移。
            const wx = cx + ox[i] * cr - oy[i] * sr;
            const wy = cy + ox[i] * sr + oy[i] * cr;
            // 映到目标窗口坐标。
            const p = this.toWindow(wx, wy);
            // 顶点：位置、z=0、像素 UV、颜色。
            quad.push({ x: p.x, y: p.y, z: 0, u: uu[i], v: vv[i], color: rgba });
        }
        // 展开成两个三角形。
        const verts: Vertex[] = [quad[0], quad[1], quad[2], quad[0], quad[2], quad[3]];
        // 入列。
        this.items.push({
            stage: this.collectStage,
            layer,
            z,
            image,
            vertices: verts,
            fan: false,
            sequence: this.sequence++,
        });
    }

    // -------------------------------------------------------------------------
    //  帧结束：排序 + 绘制
    // -------------------------------------------------------------------------

    /// 帧结束：排序并按批绘制。
    endFrame(): void {
        // 取 gl。
        const gl = this.gl;
        // 稳定排序：stage → layer → z → image → sequence。
        this.items.sort((a, b) => {
            if (a.stage !== b.stage) return a.stage - b.stage;
            if (a.layer !== b.layer) return a.layer - b.layer;
            if (a.z !== b.z) return a.z - b.z;
            if (a.image !== b.image) return a.image - b.image;
            return a.sequence - b.sequence;
        });
        // 使用主程序。
        gl.useProgram(this.mainProgram);
        // 设置 pixel→NDC 矩阵。
        const locMat = gl.getUniformLocation(this.mainProgram, 'u_pixel_to_ndc');
        gl.uniformMatrix3fv(locMat, false, this.pixelToNdc);
        // 纹理单元 0。
        gl.activeTexture(gl.TEXTURE0);
        gl.uniform1i(gl.getUniformLocation(this.mainProgram, 'u_texture'), 0);
        // 雾：默认关闭（颜色 0、范围 0..1、强度 0）。
        gl.uniform3f(gl.getUniformLocation(this.mainProgram, 'u_fog_color'), 0, 0, 0);
        gl.uniform2f(gl.getUniformLocation(this.mainProgram, 'u_fog_range'), 0, 1);
        gl.uniform1f(gl.getUniformLocation(this.mainProgram, 'u_fog_strength'), 0);
        // 打开混合（固定功能：src alpha / 1-src alpha）。
        gl.enable(gl.BLEND);
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        // 逐批绘制。
        let batch: Vertex[] = [];
        let batchImage = -1;
        // 提交当前批的闭包。
        const flush = (): void => {
            // 空批：跳过。
            if (batch.length === 0) {
                return;
            }
            // 选纹理。
            const img = batchImage === 0 ? undefined : this.images.get(batchImage);
            gl.bindTexture(gl.TEXTURE_2D, img?.tex ?? this.whiteTex);
            // 设置 1/纹理尺寸（给像素 UV 归一化）。
            const inv = gl.getUniformLocation(this.mainProgram, 'u_tex_inv_size');
            gl.uniform2f(inv, 1 / (img?.w ?? 1), 1 / (img?.h ?? 1));
            // 上传顶点并绘制。
            this.drawBatch(batch);
            // 清空批。
            batch = [];
        };
        // 遍历排序后的绘制项。
        for (const it of this.items) {
            // 图片变了：先提交当前批。
            if (it.image !== batchImage) {
                flush();
                batchImage = it.image;
            }
            // 加入本项顶点。
            batch.push(...it.vertices);
        }
        // 提交最后一批。
        flush();
        // 关闭混合（present 自己会控制）。
        gl.disable(gl.BLEND);
        // 解绑纹理。
        gl.bindTexture(gl.TEXTURE_2D, null);
        // 关闭绘制闸。
        this.drawPhase = false;
    }

    /// 把一批顶点上传并绘制。
    private drawBatch(verts: Vertex[]): void {
        // 取 gl。
        const gl = this.gl;
        // 每个顶点 9 个 float：x,y,z,u,v,B,G,R,A（颜色 B,G,R,A 与着色器 .bgr 配对）。
        const data9 = new Float32Array(verts.length * 9);
        // 逐顶点填充。
        for (let i = 0; i < verts.length; i++) {
            // 取顶点。
            const v = verts[i];
            // 位置与深度。
            data9[i * 9 + 0] = v.x;
            data9[i * 9 + 1] = v.y;
            data9[i * 9 + 2] = v.z;
            // 像素 UV。
            data9[i * 9 + 3] = v.u;
            data9[i * 9 + 4] = v.v;
            // 颜色分量：ARGB u32 拆成 B,G,R,A 四个归一化分量。
            const a = (v.color >>> 24) & 0xff;
            const r = (v.color >>> 16) & 0xff;
            const g = (v.color >>> 8) & 0xff;
            const b = v.color & 0xff;
            // 写 B,G,R,A。
            data9[i * 9 + 5] = b / 255;
            data9[i * 9 + 6] = g / 255;
            data9[i * 9 + 7] = r / 255;
            data9[i * 9 + 8] = a / 255;
        }
        // 创建 VAO 与 VBO。
        const vao = gl.createVertexArray();
        const vbo = gl.createBuffer();
        // 创建失败：跳过（最小骨架不抛）。
        if (vao === null || vbo === null) {
            return;
        }
        // 绑定并上传。
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, data9, gl.STATIC_DRAW);
        // 属性 0：位置（vec2，偏移 0）。
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 36, 0);
        // 属性 1：UV（vec2，偏移 12）。
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 36, 12);
        // 属性 2：颜色（vec4，偏移 20；B,G,R,A 顺序）。
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 36, 20);
        // 属性 3：深度（float，偏移 8）。
        gl.enableVertexAttribArray(3);
        gl.vertexAttribPointer(3, 1, gl.FLOAT, false, 36, 8);
        // 绘制（三角形列表）。
        gl.drawArrays(gl.TRIANGLES, 0, verts.length);
        // 解绑并清理（最小骨架直接删）。
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        gl.deleteBuffer(vbo);
        gl.deleteVertexArray(vao);
    }

    // -------------------------------------------------------------------------
    //  Present 与快照
    // -------------------------------------------------------------------------

    /// Present：内部目标 → 默认帧缓冲（letterbox / stretch）。
    presentFrame(presentMode: 'letterbox' | 'stretch', presentFilter: 'nearest' | 'linear'): void {
        // 取 gl。
        const gl = this.gl;
        // 解绑内部目标，绑默认帧缓冲。
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        // 关 scissor、关混合。
        gl.disable(gl.SCISSOR_TEST);
        gl.disable(gl.BLEND);
        // 输出尺寸（canvas backing）。
        const outW = gl.drawingBufferWidth;
        const outH = gl.drawingBufferHeight;
        // 清成信箱黑。
        gl.viewport(0, 0, outW, outH);
        gl.clearColor(MAILBOX_COLOR[0], MAILBOX_COLOR[1], MAILBOX_COLOR[2], MAILBOX_COLOR[3]);
        gl.clear(gl.COLOR_BUFFER_BIT);
        // 算呈现矩形（fitInto）。
        const fit = fitInto(this.target.w, this.target.h, outW, outH, presentMode === 'stretch');
        // 取整。
        const dx = Math.trunc(fit.l + 0.5);
        const dy = Math.trunc(fit.b + 0.5);
        const dw = Math.trunc(fit.w + 0.5);
        const dh = Math.trunc(fit.h + 0.5);
        // 设置视口并画全屏四边形。
        gl.viewport(dx, dy, dw, dh);
        gl.useProgram(this.presentProgram);
        // 绑定内部目标纹理。
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.target.tex);
        // 设置过滤（nearest/linear）。
        const filter = presentFilter === 'nearest' ? gl.NEAREST : gl.LINEAR;
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
        // 采样器 uniform。
        gl.uniform1i(gl.getUniformLocation(this.presentProgram, 'u_tex'), 0);
        // 画四边形。
        gl.bindVertexArray(this.presentVao);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        // 恢复状态。
        gl.bindVertexArray(null);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.viewport(0, 0, outW, outH);
    }

    /// 请求快照（D45：显式请求；present 之后、rAF 返回前 readPixels）。
    requestSnapshot(): void {
        // 置请求标志。
        this.snapshotRequested = true;
    }

    /// 是否有待处理的快照请求。
    isSnapshotRequested(): boolean {
        // 返回标志。
        return this.snapshotRequested;
    }

    /// 捕获快照：present 之后调用（读默认帧缓冲到 CPU）。
    captureSnapshot(): void {
        // 没有请求：返回。
        if (!this.snapshotRequested) {
            return;
        }
        // 取 gl。
        const gl = this.gl;
        // 读输出尺寸。
        const w = gl.drawingBufferWidth;
        const h = gl.drawingBufferHeight;
        // 读像素（RGBA8）。
        const data = new Uint8Array(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data);
        // 保存 CPU 副本。
        this.snapshotData = data;
        this.snapshotW = w;
        this.snapshotH = h;
        // 清请求标志。
        this.snapshotRequested = false;
    }

    /// 最近一次快照（CPU 副本）。
    getSnapshot(): { data: Uint8Array; w: number; h: number } | null {
        // 没有快照：返回 null。
        if (this.snapshotData === null) {
            return null;
        }
        // 返回副本。
        return { data: this.snapshotData, w: this.snapshotW, h: this.snapshotH };
    }

    /// 上下文丢失后的重建（D46）。
    ///
    /// 【最小骨架先只重建程序与内部目标】纹理等资源由调用方重新加载。
    rebuildAfterContextLoss(): void {
        // 取 gl（上下文恢复后同一个对象）。
        const gl = this.gl;
        // 重新编译程序。
        this.mainProgram = createProgram(gl, MAIN_VERTEX_SHADER, mainFragmentSource(0, 0, 0), 'main');
        this.presentProgram = createProgram(gl, PRESENT_VERTEX_SHADER, PRESENT_FRAGMENT_SHADER, 'present');
        // 重建 present VAO 与白纹理。
        this.presentVao = this.createPresentVao();
        this.whiteTex = createWhiteTexture(gl);
        // 重建内部目标。
        this.target = createRenderTarget(gl, this.target.w, this.target.h);
    }
}
