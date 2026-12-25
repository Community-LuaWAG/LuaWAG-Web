// =============================================================================
//  src/gfx/renderer.ts
//
//  渲染器：内部目标、清屏、绘制收集、排序、批处理、present。
//
//  【这一章解决什么】
//    · 内部渲染目标恒在（D17）；场景先画到它，再 present 到输出
//    · 每帧两次清屏（D43）：内部目标整屏信箱黑 → 视口盒哨兵蓝
//    · present 保留原算法（D44）：默认帧缓冲清信箱黑 → fitInto → 全屏四边形
//    · 绘制项按 stage → layer → z → source → blend → sequence 稳定排序（D83）
//    · 绘制状态六维（D76）：blend / texture_alpha / vertex_color / fog / shader / shader_params
//    · 内建变体 16 个（D77）；自定义着色器按需编译（D78 / D79）
//    · 快照走 readPixels（D45）
//
//  【与原生版的差异】
//    · 快照用 readPixels 到 CPU，不用 staged FBO（D45）
//    · 光照已砍（D6），没有 light pass
// =============================================================================

import type { GL, RenderTarget } from './gl';
import {
    createContext,
    createProgram,
    createRenderTarget,
    createTexture,
    createWhiteTexture,
    destroyRenderTarget,
    compileShader,
} from './gl';
import {
    CUSTOM_VERTEX_SHADER,
    MAIN_VERTEX_SHADER,
    PRESENT_FRAGMENT_SHADER,
    PRESENT_VERTEX_SHADER,
    mainFragmentSource,
    migrateFragmentShader,
} from './shaders';
import { DrawState, BLEND_FACTORS, BLEND_COUNT, TEX_ALPHA_COUNT, VERTEX_COLOR_COUNT, fogEquals, makeFog, shaderUvInvSize } from './draw-state';
import type { FogState } from './draw-state';
import { ShaderRegistry, RETIRED_SHADER_CAPACITY, SHADER_SLOT_CAPACITY } from './shader-registry';
import { findVertexDefect, clampUvOrDefect, MESH_VERTEX_LIMIT } from './vertex-validate';
import { framebufferBoxFor, fitInto } from '../space/rect';
import { ImageRegistry, blitPixels } from '../image/image-registry';
import type { FrameRect, ImageFilter } from '../image/image-registry';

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
///
/// 【为什么把状态抄进每一项】状态是“收集时”的生效值（D76）：收集之后再改
///   脚本状态不影响本帧已收集的项。原生 collect_primitive_ 也做同一件事。
export interface DrawItem {
    /// 阶段。
    stage: DrawStage;
    /// 层（整数，越大越后画）。
    layer: number;
    /// 层内顺序键（精确相等才可合并）。
    z: number;
    /// 来源：0 = 容器，1 = 脚本绘制（原生 draw_item::source）。
    source: number;
    /// 图片来源（已解析的纹理对象；D86）。
    ///
    /// 【为什么不是图片句柄】卸载 / 同名覆盖后句柄立即失效，但本帧已收集的
    ///   绘制项仍要画完；直接存纹理对象，帧末销毁纹理之前都有效。
    /// 【为什么可为 null】上下文丢失期间登记的图片还没有纹理（D95），
    ///   此时收集的绘制项在 endFrame 会因丢失标志被整体丢弃，不会用到它。
    tex: WebGLTexture | null;
    /// 顶点列表。
    vertices: Vertex[];
    /// 是否用扇形三角化（true）还是三角形列表（false）。
    fan: boolean;
    /// 收集序号（稳定排序的最后键）。
    sequence: number;
    /// 混合档（0..7，D77）。
    blend: number;
    /// 纹理 alpha 档（0..1，D77）。
    texAlpha: number;
    /// 顶点色模式（0..3，D77）。
    vcolor: number;
    /// 雾（容器恒关闭；脚本取状态生效值）。
    fog: FogState;
    /// 自定义着色器程序（null = 内建变体）。
    ///
    /// 【为什么存 program 而不是句柄】卸载后句柄立即失效，但本帧已收集的项
    ///   仍要能画完 ⇒ 存 program（它活到帧末）。
    shader: WebGLProgram | null;
    /// shader_params 是否已设置。
    paramsSet: boolean;
    /// 四个参数（u_params）。
    params: [number, number, number, number];
    /// UV 归一化的倒数（u_tex_inv_size）。
    ///
    /// 【为什么不是 1/纹理尺寸】自定义着色器模式下 `v_uv` 归一化到四边形
    ///   （D80）；内建变体才是 1/纹理尺寸。收集时就把这个值算好抄进项里。
    invW: number;
    /// UV 归一化的倒数（y）。
    invH: number;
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

/// 自定义着色器的 uniform 位置缓存（每个程序一套）。
///
/// 【为什么缓存】uniform 位置只在链接后查一次；每次绘制都查是浪费。
/// 【-1 的含义】片元没用到该 uniform 时 GL 会把它裁掉，查询返回 null（这里存 -1）。
///   对 -1 调 uniform* 是 no-op 但产生 GL 错误，所以送 uniform 前要判 >= 0。
export interface ShaderUniforms {
    /// 像素 → NDC 矩阵。
    pixelToNdc: WebGLUniformLocation | null;
    /// UV 归一化倒数。
    texInvSize: WebGLUniformLocation | null;
    /// 逻辑秒。
    time: WebGLUniformLocation | null;
    /// 整帧像素尺寸。
    resolution: WebGLUniformLocation | null;
    /// 四个参数。
    params: WebGLUniformLocation | null;
    /// 视口盒（整帧像素，y 自下而上）。
    box: WebGLUniformLocation | null;
    /// 纹理像素尺寸。
    texSize: WebGLUniformLocation | null;
}

/// 变体下标：vcolor 在外、texAlpha 在中、fog 在内（与原生 variant_index 一致）。
export function variantIndex(vcolor: number, texAlpha: number, fogOn: boolean): number {
    // 公式照抄原生：(vcolor * texAlphaCount + texAlpha) * fogCount + fogOn。
    return (vcolor * TEX_ALPHA_COUNT + texAlpha) * 2 + (fogOn ? 1 : 0);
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
    /// 内建变体程序：下标 = variantIndex(vcolor, texAlpha, fogOn)。
    ///
    /// 【为什么 16 个】顶点色 ×4 × 纹理 alpha ×2 × 雾 ×2（D77）。
    ///   启动时全部预编译，避免“第一次切到某效果时掉帧”。
    private variants: WebGLProgram[] = [];
    /// Present 程序。
    private presentProgram: WebGLProgram;
    /// Present 的顶点数组。
    private presentVao: WebGLVertexArrayObject | null;
    /// 白色纹理（image=0 用）。
    private whiteTex: WebGLTexture;
    /// 图片注册表：句柄编码、名字表、帧表、锚点、过滤方式。
    private images = new ImageRegistry<WebGLTexture>();
    /// 绘制状态（粘性、三态；D76）。
    public readonly state = new DrawState();
    /// 自定义着色器登记表（纯逻辑；program 由本类创建与销毁）。
    private shaders = new ShaderRegistry<WebGLProgram, ShaderUniforms>();
    /// 本帧退役的自定义着色器程序（帧末删除；D79）。
    private retiredShaders: WebGLProgram[] = [];
    /// 本帧退役是否已经提醒过（只提醒一次）。
    private retiredShaderWarned = false;
    /// 本帧挂起的待销毁纹理（D86：卸载/覆盖后活到帧末再删）。
    private pendingDestroyTextures: WebGLTexture[] = [];
    /// 上下文是否处于丢失状态（D89）。
    ///
    /// 【丢失中】所有 GL 调用都跳过：帧循环已被停掉，正常情况下不会有人
    ///   调 endFrame / present；这里再加一道闸，防止脚本或平台层在丢失
    ///   期间误调 GL（会产生大量 GL 错误与噪音）。
    private contextLost = false;
    /// 本帧提交次数（glDrawArrays 次数；D101 的 draw_calls）。
    private statSubmissions = 0;
    /// 本帧 flush 次数。
    private statFlushes = 0;
    /// 本帧提交的顶点数。
    private statVertices = 0;
    /// 本帧图元数（一笔形状）。
    private statPrimitives = 0;
    /// 上下文丢失回调（由 main.ts 注入：停循环 / 重启循环）。
    ///
    /// 【为什么用回调而不是在这里直接停】渲染器不知道 rAF 循环怎么停；
    ///   “丢失 ⇒ 停循环”属于宿主接线（D89）。
    private onContextLost: (() => void) | null = null;
    /// 上下文恢复回调（重建完成后调用：重启循环）。
    private onContextRestored: (() => void) | null = null;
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
    /// 逻辑时间帧（帧管线每帧写入；u_time 与 wag.time 的“游戏帧号”来源）。
    private logicFrame = 0;
    /// 游戏帧号偏移（wag.time.set 改它；gameFrame = logicFrame - timeOffset）。
    private timeOffset = 0;

    /// 构造：创建 GL 资源。
    private constructor(gl: GL) {
        // 保存上下文。
        this.gl = gl;
        // 创建内部目标（默认 1920×1080）。
        this.target = createRenderTarget(gl, 1920, 1080);
        // 编译 16 个内建变体与 present 程序。
        this.compileVariants();
        this.presentProgram = createProgram(gl, PRESENT_VERTEX_SHADER, PRESENT_FRAGMENT_SHADER, 'present');
        // 创建 present 的 VAO（一个全屏四边形）。
        this.presentVao = this.createPresentVao();
        // 创建白色纹理。
        this.whiteTex = createWhiteTexture(gl);
    }

    /// 编译全部 16 个内建变体（D77）。
    ///
    /// 【顺序】下标必须与 variantIndex 一致：vcolor 在外、texAlpha 在中、fog 在内。
    private compileVariants(): void {
        // 取 gl。
        const gl = this.gl;
        // 清空旧数组。
        this.variants = [];
        // 顶点色在外层。
        for (let vc = 0; vc < VERTEX_COLOR_COUNT; vc++) {
            // 纹理 alpha 在中层。
            for (let ta = 0; ta < TEX_ALPHA_COUNT; ta++) {
                // 雾在内层。
                for (let fog = 0; fog < 2; fog++) {
                    // 编译并链接。
                    const prog = createProgram(
                        gl,
                        MAIN_VERTEX_SHADER,
                        mainFragmentSource(vc, ta, fog),
                        `main[vcol=${vc},alpha=${ta},fog=${fog}]`,
                    );
                    // 按公式放入数组。
                    this.variants[variantIndex(vc, ta, fog === 1)] = prog;
                }
            }
        }
    }

    /// 创建并初始化渲染器。
    ///
    /// 【上下文丢失监听挂在这里】渲染器是 WebGL 上下文的唯一持有者，
    ///   所以 `webglcontextlost` / `webglcontextrestored` 也由它接（D89）；
    ///   宿主只需要通过 `setContextCallbacks` 收到“该停循环 / 该重启”的通知。
    static create(canvas: HTMLCanvasElement): Renderer {
        // 取 WebGL2 上下文。
        const gl = createContext(canvas);
        // 不支持 WebGL2：报错（L4：启动失败界面）。
        if (gl === null) {
            throw new Error('[L4] 无法创建 WebGL2 上下文');
        }
        // 构造渲染器。
        const renderer = new Renderer(gl);
        // 监听上下文丢失：阻止默认行为（否则不会恢复）+ 标记 + 通知宿主停循环。
        canvas.addEventListener('webglcontextlost', (ev) => {
            // 必须 preventDefault，浏览器才会在之后触发 restored。
            ev.preventDefault();
            // 进入丢失状态并通知宿主。
            renderer.handleContextLost();
        });
        // 监听上下文恢复：重建全部 GPU 资源 + 通知宿主重启循环。
        canvas.addEventListener('webglcontextrestored', () => {
            // 重建并通知宿主。
            renderer.handleContextRestored();
        });
        // 返回。
        return renderer;
    }

    /// 注入上下文丢失 / 恢复回调（宿主用来停 / 重启帧循环）。
    setContextCallbacks(callbacks: { onLost?: () => void; onRestored?: () => void }): void {
        // 保存回调（可以为空）。
        this.onContextLost = callbacks.onLost ?? null;
        this.onContextRestored = callbacks.onRestored ?? null;
    }

    /// 当前是否处于上下文丢失状态。
    isContextLost(): boolean {
        // 返回标志。
        return this.contextLost;
    }

    /// 处理上下文丢失（监听器调用）。
    ///
    /// 【做什么】置丢失标志、通知宿主停循环；**不**在这里重建（要等 restored）。
    private handleContextLost(): void {
        // 置标志。
        this.contextLost = true;
        // 通知宿主。
        this.onContextLost?.();
    }

    /// 处理上下文恢复（监听器调用）：重建资源后通知宿主。
    ///
    /// 【顺序】先重建（此时 GL 可用），清掉丢失标志，再通知宿主重启循环。
    ///   这样宿主重启的第一帧看到的是完整可用的渲染器。
    private handleContextRestored(): void {
        // 重建 GPU 资源。
        this.rebuildAfterContextLoss();
        // 清掉丢失标志。
        this.contextLost = false;
        // 通知宿主重启循环。
        this.onContextRestored?.();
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
        // 上下文丢失中：什么都不做（D95；帧循环已停，正常不会走到这里）。
        if (this.contextLost) {
            return;
        }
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
        // 夹到帧缓冲范围（vx/vy/vw/vh 是“实际画进帧缓冲的盒”）。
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
        // 记录视口盒（夹过的；原生 frame_box_ 用的就是夹过的 vx/vy/vw/vh，
        //   u_box 与自定义着色器批次恢复视口都用它）。
        this.viewportBox = { x: vx, y: vy, w: vw, h: vh };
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

    /// 本帧逻辑时间帧（帧管线每帧写入）。
    setLogicFrame(frame: number): void {
        // 记录。
        this.logicFrame = frame;
    }

    /// 读逻辑时间帧（引擎帧号，不是游戏帧号）。
    timeFrame(): number {
        // 返回。
        return this.logicFrame;
    }

    /// 当前游戏帧号 = 逻辑帧号 − 偏移（D82；`wag.time.get()` 读它）。
    gameFrame(): number {
        // 返回游戏帧号。
        return this.logicFrame - this.timeOffset;
    }

    /// 把“当前帧”重新定义为游戏第 n 帧（D82；`wag.time.set(n)`）。
    ///
    /// 【只挪零点】帧号本身不跳，只改偏移；暂停时帧号不推进 ⇒ u_time 冻结。
    setTimeFrame(n: number): void {
        // 偏移 = 当前逻辑帧号 − n。
        this.timeOffset = this.logicFrame - Math.trunc(n);
    }

    /// 当前逻辑时间（秒）= 游戏帧号 × 1/60（D82；着色器的 u_time）。
    logicTime(): number {
        // 与原生一致：帧号 × 固定步长 1/60。
        return this.gameFrame() / 60;
    }

    // -------------------------------------------------------------------------
    //  图片
    // -------------------------------------------------------------------------

    /// 用 RGBA8 像素数据创建一张**带名字**的图片（字体图集页用），返回句柄。
    ///
    /// 【过滤】默认线性（字形覆盖率需要平滑采样，与原生 create_image_from_rgba 一致）。
    /// 【名字】字体图集页用保留名 `__font:<字体>:p<i>`；保留名的图片不允许脚本
    ///   挂帧表 / 设锚点（与原生 is_reserved_image_handle 一致）。
    createImage(name: string, width: number, height: number, pixels: Uint8Array, filter: ImageFilter = 'linear'): number {
        // 同名覆盖：先卸载旧的（句柄立即失效、槽位立即回空闲表）。
        const old = this.images.unloadByName(name);
        // 旧纹理进挂起队列（帧末销毁；D86）。
        if (old !== null) {
            this.pendingDestroyTextures.push(old);
        }
        // 创建纹理（上下文丢失中：跳过，只登记 CPU 副本，等恢复时统一上传，D95）。
        const tex = this.contextLost
            ? null
            : createTexture(this.gl, width, height, filter === 'nearest' ? this.gl.NEAREST : this.gl.LINEAR, pixels);
        // 分配槽位并提交（保存 CPU 副本，D91）。
        const slot = this.images.allocSlot();
        return this.images.commit(slot, name, width, height, tex, filter, pixels.slice());
    }

    /// 销毁一张图片（字体图集页卸载用）。
    destroyImage(name: string): void {
        // 与按名卸载同一条路。
        this.unloadImageByName(name);
    }

    /// 把一张已解码的图片登记为带名字的图片，返回句柄。
    ///
    /// 【过滤】文件图片默认最近邻（像素风/锐利，与原生一致）。
    loadImage(name: string, width: number, height: number, pixels: Uint8Array, filter: ImageFilter = 'nearest'): number {
        // 同名覆盖：先卸载旧的（代数 +1，旧句柄立即失效）。
        const old = this.images.unloadByName(name);
        // 旧纹理进挂起队列（帧末销毁；D86）。
        if (old !== null) {
            this.pendingDestroyTextures.push(old);
        }
        // 创建新纹理（过滤按参数；上下文丢失中跳过上传，D95）。
        const tex = this.contextLost
            ? null
            : createTexture(this.gl, width, height, filter === 'nearest' ? this.gl.NEAREST : this.gl.LINEAR, pixels);
        // 分配槽位。
        const slot = this.images.allocSlot();
        // 提交（保存 CPU 副本，D91）。
        return this.images.commit(slot, name, width, height, tex, filter, pixels.slice());
    }

    /// 从最近一次快照（CPU 副本）裁切一块，建成带名字的图片，返回句柄。
    ///
    /// 【快照是最终输出】含 letterbox，尺寸为输出尺寸（D45）。
    /// 【坐标】x/y 是逻辑坐标（中心点），w/h 是逻辑尺寸；与原生
    ///   load_image_from_snapshot 的取法一致：先映射到内部目标，再按
    ///   present 盒缩放到输出，最后按最近整数取整。
    /// 【过滤】快照是“照片”，用线性过滤（与原生一致）。
    loadImageFromSnapshot(name: string, x: number, y: number, w: number, h: number): number {
        // 取快照。
        const snap = this.getSnapshot();
        // 没有快照：抛错（调用方转 L3）。
        if (snap === null) {
            throw new Error('快照尚未生成（至少跑过一帧并调用过 capture_snapshot）');
        }
        // 坐标/尺寸必须是有限实数，且 w/h > 0。
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || !(w > 0) || !(h > 0)) {
            throw new Error('x/y/w/h 必须是有限实数，且 w/h > 0');
        }
        // 逻辑矩形 → 内部目标坐标（中心点 + 半宽高）。
        const t = this.logicalToWindow;
        // 中心在内部目标里的位置。
        const cxTarget = t.m00 * x + t.m01 * y + t.m02;
        const cyTarget = t.m10 * x + t.m11 * y + t.m12;
        // 尺寸按变换缩放（取绝对值，负缩放也按大小算）。
        const hwTarget = Math.abs(t.m00) * w * 0.5;
        const hhTarget = Math.abs(t.m11) * h * 0.5;
        // 内部目标 → 输出的缩放（与 present 的 fitInto 一致）。
        const scaleX = snap.w / this.target.w;
        const scaleY = snap.h / this.target.h;
        // 输出的四条边（y 向下）。
        const left = cxTarget * scaleX - hwTarget * scaleX;
        const right = cxTarget * scaleX + hwTarget * scaleX;
        const top = cyTarget * scaleY - hhTarget * scaleY;
        const bottom = cyTarget * scaleY + hhTarget * scaleY;
        // 在 double 域先判界（与原生一致：不静默裁剪）。
        if (!Number.isFinite(left) || !Number.isFinite(right) || !Number.isFinite(top) || !Number.isFinite(bottom)) {
            throw new Error('取图矩形映射后不是有限值');
        }
        if (left < 0 || top < 0 || right > snap.w || bottom > snap.h) {
            throw new Error(
                `取图矩形越出快照（边缘 [${left.toFixed(2)}..${right.toFixed(2)}]x[${top.toFixed(2)}..${bottom.toFixed(2)}]，快照 ${snap.w}x${snap.h}）`,
            );
        }
        // 取整（最近整数）。
        const x0 = Math.round(left);
        const x1 = Math.round(right);
        const y0 = Math.round(top);
        const y1 = Math.round(bottom);
        // 取整后仍要防零宽/零高。
        if (x1 <= x0 || y1 <= y0) {
            throw new Error('取整后取图矩形为空（亚像素矩形无法取图）');
        }
        // 裁切。
        const pxW = x1 - x0;
        const pxH = y1 - y0;
        const pixels = new Uint8Array(pxW * pxH * 4);
        for (let row = 0; row < pxH; row++) {
            // 源行（快照自上而下存储：snap 是 readPixels 的 framebuffer 空间，原点左下）。
            // 【y 翻转】readPixels 给的是自下而上；图片 UV 是左上原点 ⇒ 这里翻成自上而下。
            const srcRow = snap.h - 1 - (y0 + row);
            // 拷贝一行。
            const srcOff = (srcRow * snap.w + x0) * 4;
            pixels.set(snap.data.subarray(srcOff, srcOff + pxW * 4), row * pxW * 4);
        }
        // 建图并登记（线性过滤）。
        return this.loadImage(name, pxW, pxH, pixels, 'linear');
    }

    /// 查询图片；不存在（含失效句柄）返回 undefined。
    getImage(handle: number): ImageResource | undefined {
        // 解析句柄。
        const s = this.images.resolve(handle);
        // 失效或没有纹理：不存在。
        if (s === null || s.tex === null) {
            return undefined;
        }
        // 组装资源视图。
        return { tex: s.tex, w: s.w, h: s.h };
    }

    /// 按名查询句柄；不存在返回 null。
    lookupImage(name: string): number | null {
        // 查注册表。
        return this.images.lookup(name);
    }

    /// 按名卸载图片（幂等）。
    unloadImageByName(name: string): void {
        // 卸载并拿到旧纹理。
        const old = this.images.unloadByName(name);
        // 旧纹理进挂起队列（帧末销毁；D86）。
        if (old !== null) {
            this.pendingDestroyTextures.push(old);
        }
    }

    /// 按句柄卸载图片（幂等）。
    unloadImage(handle: number): void {
        // 卸载并拿到旧纹理。
        const old = this.images.unloadHandle(handle);
        // 旧纹理进挂起队列（帧末销毁；D86）。
        if (old !== null) {
            this.pendingDestroyTextures.push(old);
        }
    }

    /// 取图片尺寸；失效句柄返回 null。
    imageSize(handle: number): { w: number; h: number } | null {
        // 查注册表。
        return this.images.size(handle);
    }

    /// 给图片挂帧表（边界校验在注册表里）。
    defineImageFrames(handle: number, rects: FrameRect[]): void {
        // 转给注册表。
        this.images.defineFrames(handle, rects);
    }

    /// 帧数：失效句柄返回 0；普通图片 = 1。
    imageFrameCount(handle: number): number {
        // 查注册表。
        return this.images.frameCount(handle);
    }

    /// 取某一帧的矩形；失效或越界返回 null。
    imageFrameRect(handle: number, frame: number): FrameRect | null {
        // 查注册表。
        return this.images.frameRect(handle, frame);
    }

    /// 设锚点。
    setImageAnchor(handle: number, ax: number, ay: number): void {
        // 转给注册表。
        this.images.setAnchor(handle, ax, ay);
    }

    /// 查锚点；失效句柄返回 null。
    imageAnchor(handle: number): { ax: number; ay: number } | null {
        // 查注册表。
        return this.images.anchor(handle);
    }

    /// 句柄是否是保留图片（字体图集页）。
    isReservedImageHandle(handle: number): boolean {
        // 查注册表。
        return this.images.isReservedHandle(handle);
    }

    /// 更新图片的一个矩形区域（字体图集页增量上传用）。
    ///
    /// 【返回】false = 句柄失效或越界（调用方按原生一样报内部错误）。
    updateImageRegion(handle: number, x: number, y: number, w: number, h: number, rgba: Uint8Array): boolean {
        // 取资源。
        const s = this.images.resolve(handle);
        // 失效 / 尺寸非正 / 越界：失败。
        if (s === null || !(w > 0) || !(h > 0)) {
            return false;
        }
        if (x < 0 || y < 0 || x + w > s.w || y + h > s.h) {
            return false;
        }
        // 上下文丢失中：只更新 CPU 副本（D95；不碰 GL，等恢复时统一上传）。
        if (this.contextLost) {
            // 有 CPU 副本就同步写入。
            if (s.pixels !== null) {
                // 写一块（纯函数，见 image-registry.ts）。
                blitPixels(s.pixels, s.w, x, y, w, h, rgba);
            }
            // 当作成功（恢复后会补传）。
            return true;
        }
        // 没有纹理（理论上只有丢失期间会出现）：失败。
        if (s.tex === null) {
            return false;
        }
        // 绑定纹理并做 texSubImage2D。
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, s.tex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        gl.bindTexture(gl.TEXTURE_2D, null);
        // 同步更新 CPU 副本（D91：重建时用完整副本重传，不能丢增量更新）。
        if (s.pixels !== null) {
            // 写一块（纯函数）。
            blitPixels(s.pixels, s.w, x, y, w, h, rgba);
        }
        // 成功。
        return true;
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

    /// 收集一次 draw_image。
    ///
    /// @param image 图片句柄（0 = 白纹理）
    /// @param layer 层
    /// @param z 层内顺序键
    /// @param x 位置 x
    /// @param y 位置 y
    /// @param w 宽
    /// @param h 高
    /// @param src 取图矩形（可选）
    ///
    /// 【拒绝自定义着色器】draw_image 用逻辑坐标与锚点，与“shader 模式下顶点是
    ///   整帧像素”的语义冲突 ⇒ 直接 L3，不静默画错（D80）。
    /// 【校验】x/y/w/h 与取图矩形必须有限（D85）；顶点有限值与 UV 越界由
    ///   collectScriptVertices 统一兜底。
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
        // shader 状态：拒绝（原生 reject_shader_state_("draw_image")）。
        if (this.state.effectiveShader() !== 0) {
            throw new Error(
                '[L3] draw_image 不接受自定义着色器；先 wag.draw.set_state{shader=0}，或用 draw_vertices（像素坐标）',
            );
        }
        // 标量有限值检查（D85；原生 draw_image 在拼顶点之前逐个查）。
        const finite = (name: string, v: number): void => {
            // 非有限值（NaN / ±Infinity）⇒ L3。
            if (!Number.isFinite(v)) {
                throw new Error(`[L3] draw_image 的 ${name} 不是有限值（got = ${v}）`);
            }
        };
        // 位置与尺寸。
        finite('x', x);
        finite('y', y);
        finite('w', w);
        finite('h', h);
        // 取图矩形（给了才查）。
        if (src !== undefined) {
            finite('取图矩形 u', src.u);
            finite('取图矩形 v', src.v);
            finite('取图矩形 w', src.w);
            finite('取图矩形 h', src.h);
        }
        // 查图片尺寸（image=0 时 1×1）。
        const img = image === 0 ? undefined : this.images.resolve(image);
        // 图片不存在：L3（由调用方转；这里直接抛）。
        if (image !== 0 && img === null) {
            throw new Error(`[L3] draw_image: 图片句柄 ${image} 不存在`);
        }
        // 源矩形：给了就用，否则整张图。
        const su = src?.u ?? 0;
        const sv = src?.v ?? 0;
        const sw = src?.w ?? img?.w ?? 1;
        const sh = src?.h ?? img?.h ?? 1;
        // 锚点：默认 (0,0) = 左上（只有 draw_image 消费锚点）。
        const ax = img?.ax ?? 0;
        const ay = img?.ay ?? 0;
        // 左上角：left = x - ax*w，top = y + ay*h（逻辑 y 向上）。
        const left = x - ax * w;
        const top = y + ay * h;
        // 四角（逻辑坐标，TL → TR → BR → BL；顶点 z 恒 0，排序键是参数 z）。
        const quad: Vertex[] = [
            { x: left, y: top, z: 0, u: su, v: sv, color: 0xffffffff },
            { x: left + w, y: top, z: 0, u: su + sw, v: sv, color: 0xffffffff },
            { x: left + w, y: top - h, z: 0, u: su + sw, v: sv + sh, color: 0xffffffff },
            { x: left, y: top - h, z: 0, u: su, v: sv + sh, color: 0xffffffff },
        ];
        // 交给共用收集（变换 / 展开 / 状态快照都在那里）。
        this.collectScriptVertices(image, layer, z, quad, true, 'draw_image', false);
    }

    /// 校验一批脚本顶点：有限值 +（非 shader 模式）UV 越界。
    ///
    /// 【为什么独立出来】`draw_glyphs` 要在**收集任何图元之前**把整批查完
    ///   （事务性：不能前几个字形已经入列、后面一个坏图元才报错）。
    /// 【只查不改】钳制在 collectScriptVertices 的变换阶段做。
    private validateScriptVertices(
        verts: readonly Vertex[],
        texW: number,
        texH: number,
        shaderMode: boolean,
        what: string,
    ): void {
        // 整批有限值。
        const d = findVertexDefect(verts);
        // 有缺陷：整批不发（L3）。
        if (d !== null) {
            throw new Error(
                `[L3] ${what} 第 ${d.index + 1} 个顶点的 ${d.field} 不是有限值（got = ${d.value}）—— 整批不发`,
            );
        }
        // shader 模式跳过 UV 钳制（UV 是四边形局部像素，与纹理尺寸无关）。
        if (shaderMode) {
            return;
        }
        // 逐顶点查 UV。
        for (let i = 0; i < verts.length; i++) {
            // 按纹理尺寸校验并夹取。
            const c = clampUvOrDefect(verts[i].u, verts[i].v, texW, texH);
            // 超出容差：整批不发（L3），带定位与纹理尺寸。
            if (!c.ok) {
                throw new Error(
                    `[L3] ${what} 第 ${i + 1} 个顶点的 ${c.field} 越界（got = ${c.value}，纹理 ${texW}x${texH}）—— 整批不发`,
                );
            }
        }
    }

    /// 收集一次脚本绘制（draw_image / draw_glyphs / draw_quad / draw_vertices / draw_mesh 共用）。
    ///
    /// 【这里做什么】
    ///   ① z 有限值检查（排序键）；
    ///   ② 解析着色器状态（失效句柄 ⇒ L3）；
    ///   ③ 图片校验；
    ///   ④ 顶点有限值与 UV 越界校验（D85）；
    ///   ⑤ 顶点变换：shader 模式按整帧像素直通，否则做逻辑→窗口变换（D80）；
    ///   ⑥ 扇形展开成三角形列表；
    ///   ⑦ 把当前状态的**生效值**抄进绘制项（D76）。
    ///
    /// 【顶点 z】`keepZ=false` 时统一写 0（与原生 draw_vertices 一致：它不把
    ///   脚本顶点的 z 抄进 GPU 顶点）；`keepZ=true` 只在 `draw_mesh` 用
    ///   （原生 draw_mesh 透传 z，是脚本侧唯一让雾距离非零的入口，D84）。
    private collectScriptVertices(
        image: number,
        layer: number,
        z: number,
        verts: Vertex[],
        fan: boolean,
        what: string,
        keepZ: boolean,
    ): void {
        // z 必须是有限实数（排序键；NaN 会让排序不可信）。
        if (!Number.isFinite(z)) {
            throw new Error(`[L3] ${what} 的 z 不是有限值（got = ${z}）`);
        }
        // 图片尺寸（image=0 时 1×1）与纹理对象。
        let texW = 1;
        let texH = 1;
        let tex: WebGLTexture | null = this.whiteTex;
        // 校验图片。
        if (image !== 0) {
            // 解析图片。
            const img = this.images.resolve(image);
            // 失效：抛错（原生在 draw_vertices 里也是 L3）。
            //   注意：上下文丢失期间登记、尚未上传的图片 tex 为 null，
            //   这不算失效（句柄仍有效，D95）。
            if (img === null) {
                throw new Error(`[L3] ${what}: 图片句柄 ${image} 不存在`);
            }
            // 记尺寸（内建变体的 UV 归一化要用）。
            texW = img.w;
            texH = img.h;
            // 记纹理对象（D86：绘制项存纹理，不存句柄；丢失中可为 null）。
            tex = img.tex;
        }
        // 解析着色器状态：null = 内建变体；失效句柄在这里抛 L3。
        const shader = this.resolveDrawShader();
        // 是否 shader 模式。
        const shaderMode = shader !== null;
        // 整批校验（有限值 + UV 越界）。
        this.validateScriptVertices(verts, texW, texH, shaderMode, what);
        // 顶点变换。
        const mapped: Vertex[] = verts.map((v, i) => {
            // shader 模式：像素直通；否则逻辑→窗口变换。
            const p = shaderMode ? { x: v.x, y: v.y } : this.toWindow(v.x, v.y);
            // UV：非 shader 模式按纹理尺寸夹取（容差内夹、超差已在上面报错）。
            let u = v.u;
            let vv = v.v;
            if (!shaderMode) {
                // 再夹一次（纯函数，结果确定）。
                const c = clampUvOrDefect(v.u, v.v, texW, texH);
                // 上面已查过，这里必成功；失败只是防御。
                if (c.ok) {
                    u = c.u;
                    vv = c.v;
                }
            }
            // 顶点 z：draw_mesh 透传；其余入口写 0（见方法注释）。
            return { ...v, x: p.x, y: p.y, z: keepZ ? v.z : 0, u, v: vv };
        });
        // 扇形展开成三角形列表；列表原样。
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
        // UV 归一化倒数：内建变体 = 1/纹理尺寸；shader 模式 = 1/UV 包围盒（D80）。
        let invW = texW > 0 ? 1 / texW : 1;
        let invH = texH > 0 ? 1 / texH : 1;
        if (shaderMode) {
            // 包围盒倒数（纯函数，见 draw-state.ts）。
            const inv = shaderUvInvSize(mapped);
            invW = inv.invW;
            invH = inv.invH;
        }
        // 状态快照：生效值抄进绘制项（收集后再改状态不影响本帧）。
        const sp = this.state.getShaderParams();
        // 入列（source=1：脚本绘制）。
        this.items.push({
            stage: this.collectStage,
            layer,
            z,
            source: 1,
            tex,
            vertices: expanded,
            fan: false,
            sequence: this.sequence++,
            blend: this.state.effectiveBlend(),
            texAlpha: this.state.effectiveTexAlpha(),
            vcolor: this.state.effectiveVertexColor(),
            fog: { ...this.state.effectiveFog() },
            shader: shader === null ? null : shader.program,
            paramsSet: sp.set,
            params: sp.value,
            invW,
            invH,
        });
    }

    /// 解析当前着色器状态：返回程序与 uniform 位置；内建变体返回 null。
    ///
    /// 【失效句柄 ⇒ L3】不静默回退到内建变体：那会让“已卸载的着色器”
    ///   静默画成另一个效果（原生 resolve_draw_shader_ 同一条）。
    private resolveDrawShader(): { program: WebGLProgram; uniforms: ShaderUniforms } | null {
        // 取生效句柄。
        const handle = this.state.effectiveShader();
        // 0 = 内建变体。
        if (handle === 0) {
            return null;
        }
        // 查登记表。
        const slot = this.shaders.resolve(handle);
        // 失效：抛错。
        if (slot === null || slot.program === null || slot.uniforms === null) {
            throw new Error(
                `[L3] 绘制状态里的自定义着色器句柄 ${handle} 已失效（卸载或同名覆盖后旧句柄失效）；先 set_state{shader=0} 或重新 load_shader`,
            );
        }
        // 返回程序与位置。
        return { program: slot.program, uniforms: slot.uniforms };
    }

    /// 收集一次 draw_glyphs（已排好的字形四边形，每图元 9 个数）。
    ///
    /// 【与 draw_image 的区别】引擎不查字体、不排版；这里只把
    ///   `x,y,w,h,u,v,uw,uh,color` 变成四边形，坐标按逻辑→窗口变换。
    ///
    /// 【事务性】先把全部图元校验完，再逐个收集（D85）。
    drawGlyphs(image: number, layer: number, z: number, flat: number[]): void {
        // 图片必须有效（0 = 白纹理）。
        let texW = 1;
        let texH = 1;
        if (image !== 0) {
            const img = this.images.resolve(image);
            // 失效：抛错（调用方按 L2/L3 处理）。
            if (img === null) {
                throw new Error(`[L3] draw_glyphs: 图片句柄 ${image} 不存在`);
            }
            // 记尺寸（UV 校验要用）。
            texW = img.w;
            texH = img.h;
        }
        // 每图元 9 个数。
        const per = 9;
        // 空数组：什么都不画（不是错误）。
        if (flat.length === 0) {
            return;
        }
        // 长度必须是 9 的倍数。
        if (flat.length % per !== 0) {
            throw new Error(`[L3] draw_glyphs 的数组长度必须是 9 的倍数，got ${flat.length}`);
        }
        // 先构出全部四边形（此时还不收集）。
        const quads: Vertex[][] = [];
        for (let k = 0; k < flat.length; k += per) {
            // 取九个参数。
            const gx = flat[k];
            const gy = flat[k + 1];
            const gw = flat[k + 2];
            const gh = flat[k + 3];
            const gu = flat[k + 4];
            const gv = flat[k + 5];
            const guw = flat[k + 6];
            const guh = flat[k + 7];
            const gcolor = flat[k + 8];
            // 四边形（TL → TR → BR → BL；y 向上，矩形向下展开）。
            quads.push([
                { x: gx, y: gy, z: 0, u: gu, v: gv, color: gcolor },
                { x: gx + gw, y: gy, z: 0, u: gu + guw, v: gv, color: gcolor },
                { x: gx + gw, y: gy - gh, z: 0, u: gu + guw, v: gv + guh, color: gcolor },
                { x: gx, y: gy - gh, z: 0, u: gu, v: gv + guh, color: gcolor },
            ]);
        }
        // 是否 shader 模式（决定 UV 是否校验；失效句柄在这里就会抛）。
        const shaderMode = this.resolveDrawShader() !== null;
        // 整批预校验（有限值 + UV）。
        for (const q of quads) {
            this.validateScriptVertices(q, texW, texH, shaderMode, 'draw_glyphs');
        }
        // 校验全部通过后再逐个收集（一个图元一个绘制项，与原生逐图元调用 draw_vertices 等价）。
        for (const q of quads) {
            this.collectScriptVertices(image, layer, z, q, true, 'draw_glyphs', false);
        }
    }

    /// 收集一次 draw_quad（四个任意点 + 整张图）。
    ///
    /// @param points 12 个数：x1,y1,z1 … x4,y4,z4（逐顶点 z 不参与排序）
    drawQuad(image: number, layer: number, z: number, points: number[]): void {
        // 图片必须有效（0 = 白纹理）。
        const img = image === 0 ? undefined : this.images.resolve(image);
        // 失效：抛错。
        if (image !== 0 && img === null) {
            throw new Error(`[L3] draw_quad: 图片句柄 ${image} 不存在`);
        }
        // 整张图的 UV。
        const texW = img?.w ?? 1;
        const texH = img?.h ?? 1;
        // 四个顶点（原生 draw_quad 的顶点顺序：四个点 + 整图 UV）。
        const uvs: Array<[number, number]> = [
            [0, 0],
            [texW, 0],
            [texW, texH],
            [0, texH],
        ];
        // 组装顶点（逐顶点 z 不参与排序：顶点 z 恒 0，排序键是参数 z）。
        const quad: Vertex[] = [0, 1, 2, 3].map((i) => ({
            x: points[i * 3],
            y: points[i * 3 + 1],
            z: 0,
            u: uvs[i][0],
            v: uvs[i][1],
            color: 0xffffffff,
        }));
        // 交给共用收集。
        this.collectScriptVertices(image, layer, z, quad, true, 'draw_quad', false);
    }

    /// 收集一次 draw_vertices。
    drawVertices(image: number, layer: number, z: number, verts: Vertex[], fan: boolean): void {
        // 顶点不足 3 个：静默（与原版一致）。
        if (verts.length < 3) {
            return;
        }
        // 交给共用收集（校验 / 变换 / 展开 / 状态快照）。
        this.collectScriptVertices(image, layer, z, verts, fan, 'draw_vertices', false);
    }

    /// 收集一次 draw_mesh（三角形列表；D84）。
    ///
    /// 【与 draw_vertices 的区别】
    ///   · 顶点数上限 65535（draw_vertices 是 32）；
    ///   · 顶点 z **透传**（draw_vertices 写 0）⇒ 雾距离可以非零；
    ///   · 拒绝自定义着色器状态（逐三角形走世界变换与 UV 钳制）。
    drawMesh(image: number, layer: number, z: number, verts: Vertex[]): void {
        // 拒绝自定义着色器（原生 reject_shader_state_("draw_mesh")）。
        if (this.state.effectiveShader() !== 0) {
            throw new Error(
                '[L3] draw_mesh 不接受自定义着色器；先 wag.draw.set_state{shader=0}，或用 draw_vertices（像素坐标）',
            );
        }
        // 上限防御（绑定层已查；这里防内部调用传错）。
        if (verts.length > MESH_VERTEX_LIMIT) {
            throw new Error(`[L3] draw_mesh 的顶点个数 ${verts.length} 超过上限 ${MESH_VERTEX_LIMIT}`);
        }
        // 不足 3 个：静默。
        if (verts.length < 3) {
            return;
        }
        // 三角形列表 + 保留顶点 z。
        this.collectScriptVertices(image, layer, z, verts, false, 'draw_mesh', true);
    }

    /// 收集一个容器的四边形（emit_containers 用）。
    ///
    /// 【语义（与原生 draw_container_quad 一致）】
    ///   · 尺寸取**帧矩形** × |sx| / |sy|；负缩放 = 镜像（只翻 UV，不改位置）；
    ///   · 位置 (x, y) 是**左下角**，中心 = (x + w/2, y - h/2)；
    ///   · 四角绕中心旋转 rot；颜色是容器的 rgba；
    ///   · 帧号越界 ⇒ L3（不静默取第 0 帧）；
    ///   · 颜色/UV 原样透传，坐标按 transform 映到目标窗口。
    ///
    /// 【绘制状态取容器字段，不取脚本状态】（R27 / D80）
    ///   · blend / vcolor / tex_alpha 三维来自容器（各 8 / 4 / 2 档）；
    ///   · 雾恒关闭、着色器恒为空（容器不吃脚本的 set_state）。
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
        frame = 0,
        blend = 0,
        vcolor = 0,
        texAlpha = 0,
    ): void {
        // 解析图片（失效 ⇒ 抛错：容器还在引用已卸载的图片）。
        const img = this.images.resolve(image);
        if (img === null) {
            throw new Error(`[L3] 容器发射：图片句柄 ${image} 不可用（已被卸载/覆盖）`);
        }
        // 取帧矩形（越界 ⇒ L3）。
        const fr = this.images.frameRect(image, frame);
        if (fr === null) {
            throw new Error(`[L3] 容器发射：帧 ${frame} 越界（该图帧数 ${this.images.frameCount(image)}）`);
        }
        // 档位越界兜底（API 层已校验；这里防内部调用传错）。
        if (
            !Number.isInteger(blend) || blend < 0 || blend >= BLEND_COUNT ||
            !Number.isInteger(vcolor) || vcolor < 0 || vcolor >= VERTEX_COLOR_COUNT ||
            !Number.isInteger(texAlpha) || texAlpha < 0 || texAlpha >= TEX_ALPHA_COUNT
        ) {
            throw new Error(`[L3] 容器发射：绘制状态档位越界（blend=${blend} vcolor=${vcolor} tex_alpha=${texAlpha}）`);
        }
        // 尺寸：帧宽高 × |sx| / |sy|。
        const w = fr.w * Math.abs(sx);
        const h = fr.h * Math.abs(sy);
        // 中心：左下角 (x, y) 加半宽、减半高（逻辑坐标 y 向上）。
        const cx = x + w * 0.5;
        const cy = y - h * 0.5;
        // 旋转的余弦与正弦。
        const cr = Math.cos(rot);
        const sr = Math.sin(rot);
        // 四个角的局部偏移（与原生一致：左上、右上、右下、左下）。
        const ox = [-w * 0.5, w * 0.5, w * 0.5, -w * 0.5];
        const oy = [h * 0.5, h * 0.5, -h * 0.5, -h * 0.5];
        // UV 取帧矩形；负缩放交换两对边（镜像）。
        let u0 = fr.x;
        let u1 = fr.x + fr.w;
        let v0 = fr.y;
        let v1 = fr.y + fr.h;
        if (sx < 0) {
            // 镜像：交换 u。
            u0 = fr.x + fr.w;
            u1 = fr.x;
        }
        if (sy < 0) {
            // 镜像：交换 v（对称于上面交换 u 的写法）。
            v0 = fr.y + fr.h;
            v1 = fr.y;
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
        // 入列（source=0：容器；状态取容器字段）。
        this.items.push({
            stage: this.collectStage,
            layer,
            z,
            source: 0,
            // 纹理对象（D86；上下文丢失期间登记的图片 tex 为 null，
            //   本帧的 endFrame 会因丢失标志整体丢弃，不会用到）。
            tex: img.tex ?? this.whiteTex,
            vertices: verts,
            fan: false,
            sequence: this.sequence++,
            blend,
            texAlpha,
            vcolor,
            fog: { ...makeFog() },
            shader: null,
            paramsSet: false,
            params: [0, 0, 0, 0],
            // 内建变体：UV 归一化按整张纹理（不是帧矩形）。
            invW: img.w > 0 ? 1 / img.w : 1,
            invH: img.h > 0 ? 1 / img.h : 1,
        });
    }

    // -------------------------------------------------------------------------
    //  帧结束：排序 + 绘制
    // -------------------------------------------------------------------------

    /// 帧结束：排序并按批绘制。
    ///
    /// 【排序键（D83）】stage → layer → z → source → blend → sequence；
    ///   **不把 image 放进排序键**（原生也不进）：换纹理只触发 flush，
    ///   不改变同键内各项的先后。
    /// 【状态组】同一次 flush 的所有顶点共用：程序（内建变体或自定义）、纹理、
    ///   UV 归一化倒数、混合、顶点色模式、纹理 alpha、雾、shader_params。
    ///   任一变化都先 flush 已攒的批。
    endFrame(): void {
        // 上下文丢失中：丢弃本帧绘制项并返回（D95；不调任何 GL）。
        if (this.contextLost) {
            this.items.length = 0;
            this.drawPhase = false;
            return;
        }
        // 取 gl。
        const gl = this.gl;
        // 稳定排序（相等键保持收集序 = 后收集的在后 = 在上）。
        this.items.sort((a, b) => {
            if (a.stage !== b.stage) return a.stage - b.stage;
            if (a.layer !== b.layer) return a.layer - b.layer;
            if (a.z !== b.z) return a.z - b.z;
            if (a.source !== b.source) return a.source - b.source;
            if (a.blend !== b.blend) return a.blend - b.blend;
            return a.sequence - b.sequence;
        });
        // 打开混合（每批都会重设因子；这里只开开关）。
        gl.enable(gl.BLEND);
        // 纹理单元 0。
        gl.activeTexture(gl.TEXTURE0);
        // 当前批的状态（与原生 pending_* 同形）。
        let batch: Vertex[] = [];
        let batchProgram: WebGLProgram | null = null;
        let batchTex: WebGLTexture | null = null;
        let batchInvW = 1;
        let batchInvH = 1;
        let batchBlend = 0;
        let batchTexAlpha = 0;
        let batchVColor = 0;
        let batchFog: FogState = makeFog();
        let batchParamsSet = false;
        let batchParams: [number, number, number, number] = [0, 0, 0, 0];
        let batchCustom = false;

        // 提交当前批的闭包。
        const flush = (): void => {
            // 空批：跳过。
            if (batch.length === 0) {
                return;
            }
            // 绑定纹理（D86：绘制项存的是已解析的纹理对象，卸载后仍有效）。
            gl.bindTexture(gl.TEXTURE_2D, batchTex ?? this.whiteTex);
            // 选程序：自定义着色器程序优先；否则按三维选内建变体。
            const program = batchProgram ?? this.variants[variantIndex(batchVColor, batchTexAlpha, batchFog.enabled)];
            gl.useProgram(program);
            // 采样器 uniform（自定义着色器也声明了 u_texture，位置可能为 null）。
            gl.uniform1i(gl.getUniformLocation(program, 'u_texture'), 0);
            // 像素 → NDC 矩阵（每个程序一套位置，每批都设）。
            gl.uniformMatrix3fv(gl.getUniformLocation(program, 'u_pixel_to_ndc'), false, this.pixelToNdc);
            // UV 归一化倒数。
            gl.uniform2f(gl.getUniformLocation(program, 'u_tex_inv_size'), batchInvW, batchInvH);
            if (batchCustom) {
                // 自定义着色器：它自己的 uniform。
                gl.uniform1f(gl.getUniformLocation(program, 'u_time'), this.logicTime());
                gl.uniform2f(gl.getUniformLocation(program, 'u_resolution'), this.fbW, this.fbH);
                gl.uniform4f(
                    gl.getUniformLocation(program, 'u_params'),
                    batchParams[0],
                    batchParams[1],
                    batchParams[2],
                    batchParams[3],
                );
                // u_box：视口盒（整帧像素，y 自下而上）—— 与原生 frame_box_ 同值。
                gl.uniform4f(
                    gl.getUniformLocation(program, 'u_box'),
                    this.viewportBox.x,
                    this.viewportBox.y,
                    this.viewportBox.w,
                    this.viewportBox.h,
                );
                // u_tex_size：纹理像素尺寸（由倒数反推；没有纹理时 1×1）。
                gl.uniform2f(
                    gl.getUniformLocation(program, 'u_tex_size'),
                    batchInvW > 0 ? 1 / batchInvW : 1,
                    batchInvH > 0 ? 1 / batchInvH : 1,
                );
            } else {
                // 内建变体：雾参数（仅启用的变体里存在这些 uniform）。
                if (batchFog.enabled) {
                    // 颜色：ARGB 整数 → RGB 浮点（alpha 不用）。
                    gl.uniform3f(
                        gl.getUniformLocation(program, 'u_fog_color'),
                        ((batchFog.color >>> 16) & 0xff) / 255,
                        ((batchFog.color >>> 8) & 0xff) / 255,
                        (batchFog.color & 0xff) / 255,
                    );
                    // 起止距离。
                    gl.uniform2f(
                        gl.getUniformLocation(program, 'u_fog_range'),
                        batchFog.nearZ,
                        batchFog.farZ,
                    );
                    // 强度。
                    gl.uniform1f(gl.getUniformLocation(program, 'u_fog_strength'), batchFog.strength);
                }
            }
            // 混合状态（每次 flush 都显式重设，不做“变了才设”的缓存）。
            this.applyBlendState(batchBlend);
            // 自定义着色器批次可能覆盖整帧（含信箱边）：临时改成整帧视口并关 scissor。
            if (batchCustom) {
                gl.viewport(0, 0, this.fbW, this.fbH);
                gl.disable(gl.SCISSOR_TEST);
            }
            // 上传顶点并绘制。
            this.drawBatch(batch);
            // 恢复视口与 scissor（后续内建变体仍被裁到盒内）。
            if (batchCustom) {
                gl.viewport(this.viewportBox.x, this.viewportBox.y, this.viewportBox.w, this.viewportBox.h);
                gl.enable(gl.SCISSOR_TEST);
            }
            // 清空批。
            batch = [];
        };

        // 遍历排序后的绘制项。
        for (const it of this.items) {
            // 这一项用的程序：自定义优先，否则内建变体。
            const program = it.shader ?? this.variants[variantIndex(it.vcolor, it.texAlpha, it.fog.enabled)];
            // 这一项是否自定义着色器。
            const custom = it.shader !== null;
            // 是否与当前批的状态不同。
            const paramsChanged =
                it.paramsSet !== batchParamsSet ||
                (it.paramsSet &&
                    (it.params[0] !== batchParams[0] ||
                        it.params[1] !== batchParams[1] ||
                        it.params[2] !== batchParams[2] ||
                        it.params[3] !== batchParams[3]));
            const changed =
                batch.length === 0 ||
                program !== batchProgram ||
                it.tex !== batchTex ||
                it.invW !== batchInvW ||
                it.invH !== batchInvH ||
                it.blend !== batchBlend ||
                it.texAlpha !== batchTexAlpha ||
                it.vcolor !== batchVColor ||
                !fogEquals(it.fog, batchFog) ||
                paramsChanged;
            // 状态变了：先提交当前批。
            if (changed && batch.length > 0) {
                flush();
            }
            // 更新当前批状态（缓冲区为空时也必须更新）。
            batchProgram = program;
            batchTex = it.tex;
            batchInvW = it.invW;
            batchInvH = it.invH;
            batchBlend = it.blend;
            batchTexAlpha = it.texAlpha;
            batchVColor = it.vcolor;
            batchFog = it.fog;
            batchParamsSet = it.paramsSet;
            batchParams = it.params;
            batchCustom = custom;
            // 图元计数：一个绘制项 = 一笔形状（与原生 stat_primitives_ 同口径）。
            this.statPrimitives += 1;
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
        // 帧末回收：退役的着色器程序与绘制项（本帧已画完，可以删了）。
        this.flushRetiredShaders();
        // 帧末回收：挂起的旧图片纹理（D86；卸载/覆盖延迟到本帧画完再生效）。
        this.flushPendingDestroyTextures();
        this.items.length = 0;
    }

    /// 取走本帧渲染统计并清零（D101；perf_log 的 draw_calls 来源）。
    ///
    /// 【为什么取走即清零】与原生 take_draw_stats 一致：一份基线，避免
    ///   多个读者各自记基线。帧管线每帧末调一次。
    takeDrawStats(): { submissions: number; flushes: number; vertices: number; primitives: number } {
        // 拷贝。
        const out = {
            submissions: this.statSubmissions,
            flushes: this.statFlushes,
            vertices: this.statVertices,
            primitives: this.statPrimitives,
        };
        // 清零。
        this.statSubmissions = 0;
        this.statFlushes = 0;
        this.statVertices = 0;
        this.statPrimitives = 0;
        // 返回。
        return out;
    }

    /// 帧末销毁挂起的图片纹理（D86）。
    ///
    /// 【为什么必须在所有批画完之后】本帧已收集的绘制项持有纹理对象；
    ///   提前删会让帧末的 bindTexture 绑到已删除纹理（静默黑图/白图）。
    private flushPendingDestroyTextures(): void {
        // 没有挂起：直接返回。
        if (this.pendingDestroyTextures.length === 0) {
            return;
        }
        // 逐个删除。
        for (const tex of this.pendingDestroyTextures) {
            this.gl.deleteTexture(tex);
        }
        // 清空队列。
        this.pendingDestroyTextures.length = 0;
    }

    /// 按混合档设置固定功能混合状态（D77）。
    ///
    /// 【alpha 通道固定】表里只定义 RGB 的因子；alpha 恒为
    ///   (ONE, ONE_MINUS_SRC_ALPHA) + ADD，与原生 apply_blend_state_ 一致。
    private applyBlendState(blend: number): void {
        // 取 gl。
        const gl = this.gl;
        // 越界防御（调用方已校验；这里夹到 Normal）。
        const idx = blend >= 0 && blend < BLEND_FACTORS.length ? blend : 0;
        // 取因子描述。
        const f = BLEND_FACTORS[idx];
        // 名字 → GL 常量。
        const factor = (name: string): number => {
            switch (name) {
                case 'SRC_ALPHA':
                    return gl.SRC_ALPHA;
                case 'ONE_MINUS_SRC_ALPHA':
                    return gl.ONE_MINUS_SRC_ALPHA;
                case 'ONE':
                    return gl.ONE;
                case 'ZERO':
                    return gl.ZERO;
                case 'SRC_COLOR':
                    return gl.SRC_COLOR;
                case 'DST_COLOR':
                    return gl.DST_COLOR;
                default:
                    return gl.ONE;
            }
        };
        // 方程名 → GL 常量。
        const equation = (name: string): number => {
            switch (name) {
                case 'FUNC_SUBTRACT':
                    return gl.FUNC_SUBTRACT;
                case 'FUNC_REVERSE_SUBTRACT':
                    return gl.FUNC_REVERSE_SUBTRACT;
                default:
                    return gl.FUNC_ADD;
            }
        };
        // 设 RGB 因子与方程（alpha 固定）。
        gl.blendFuncSeparate(factor(f.src), factor(f.dst), gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.blendEquationSeparate(equation(f.equation), gl.FUNC_ADD);
    }

    /// 帧末回收退役的自定义着色器程序（D79）。
    private flushRetiredShaders(): void {
        // 逐个删除。
        for (const prog of this.retiredShaders) {
            this.gl.deleteProgram(prog);
        }
        // 清空队列。
        this.retiredShaders.length = 0;
        // 清掉提醒标志。
        this.retiredShaderWarned = false;
    }

    /// 把一批顶点上传并绘制。
    ///
    /// 【统计（D101）】每批一次 `glDrawArrays` ⇒ submissions / flushes 各 +1，
    ///   顶点数按传入的顶点数累加；帧末由 `takeDrawStats()` 取走并清零。
    private drawBatch(verts: Vertex[]): void {
        // 取 gl。
        const gl = this.gl;
        // 统计：一次提交、一次 flush、N 个顶点。
        this.statSubmissions += 1;
        this.statFlushes += 1;
        this.statVertices += verts.length;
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
        // 上下文丢失中：什么都不做（D95）。
        if (this.contextLost) {
            return;
        }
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
        // 上下文丢失中：保留请求，等恢复后的第一帧再读（D94）。
        if (this.contextLost) {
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
    /// 【重建什么】16 个内建变体、present 程序、present VAO、白纹理、内部目标；
    ///   仍活动的自定义着色器用保存的（已迁移）源码重编译，句柄保持不变（D79）。
    ///   纹理等由调用方重新加载。
    rebuildAfterContextLoss(): void {
        // 取 gl（上下文恢复后同一个对象）。
        const gl = this.gl;
        // 重新编译 16 个变体与 present 程序。
        this.compileVariants();
        this.presentProgram = createProgram(gl, PRESENT_VERTEX_SHADER, PRESENT_FRAGMENT_SHADER, 'present');
        // 重建 present VAO 与白纹理。
        this.presentVao = this.createPresentVao();
        this.whiteTex = createWhiteTexture(gl);
        // 重建内部目标。
        this.target = createRenderTarget(gl, this.target.w, this.target.h);
        // 退役表里的程序随上下文一起消失：直接清空。
        this.retiredShaders.length = 0;
        // 挂起的旧纹理也随上下文一起消失：清空队列（D86）。
        this.pendingDestroyTextures.length = 0;
        // 仍活动的自定义着色器：逐个重编译（句柄不变）。
        this.shaders.forEachActive((slot) => {
            // 重新编译片元并链接。
            const program = this.compileCustomProgram(slot.source, slot.name);
            // 换上新程序与新 uniform 位置。
            slot.program = program;
            slot.uniforms = this.locateCustomUniforms(program);
        });
        // 仍活动的图片：逐个用 CPU 副本重新上传（D91；句柄不变）。
        this.images.forEachActive((slot) => {
            // 没有 CPU 副本（旧数据 / 测试用假图）：无法重建，标为不可用。
            if (slot.pixels === null) {
                // 置空：之后 getImage / 绘制会按“失效”处理（不静默画错）。
                slot.tex = null;
                return;
            }
            // 重新上传（失败 ⇒ 标为不可用，不抛：重建不应该因为一张图失败而中断）。
            try {
                slot.tex = createTexture(
                    gl,
                    slot.w,
                    slot.h,
                    slot.filter === 'nearest' ? gl.NEAREST : gl.LINEAR,
                    slot.pixels,
                );
            } catch {
                // 上传失败：标为不可用。
                slot.tex = null;
            }
        });
    }

    // -------------------------------------------------------------------------
    //  自定义着色器（D78 / D79 / D80）
    // -------------------------------------------------------------------------

    /// 编译一份自定义片元着色器并链接成程序。
    ///
    /// 【失败 ⇒ L3】与原生一致：编译 / 链接失败是“这台环境跑不了本引擎”的
    ///   资源失败，不降级、不静默（错误文本带 GL info log）。
    private compileCustomProgram(fragmentSource: string, label: string): WebGLProgram {
        // 取 gl。
        const gl = this.gl;
        // 迁移源码（D49：版本行 + 精度声明 + texture2D）。
        const migrated = migrateFragmentShader(fragmentSource);
        // 编译顶点（内嵌）与片元。
        const vs = compileShader(gl, gl.VERTEX_SHADER, CUSTOM_VERTEX_SHADER, `${label}.vs`);
        let fs: WebGLShader;
        try {
            // 片元编译失败：清掉已编的顶点。
            fs = compileShader(gl, gl.FRAGMENT_SHADER, migrated, `${label}.fs`);
        } catch (e) {
            gl.deleteShader(vs);
            throw e;
        }
        // 链接（失败时清掉两个阶段对象）。
        const prog = gl.createProgram();
        if (prog === null) {
            gl.deleteShader(vs);
            gl.deleteShader(fs);
            throw new Error(`[L3] 着色器 ${label}: gl.createProgram 返回 null`);
        }
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        // 阶段对象挂上后可以删。
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        // 链接失败：删程序并抛 L3（带 info log）。
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
            const log = gl.getProgramInfoLog(prog) ?? '(无日志)';
            gl.deleteProgram(prog);
            throw new Error(`[L3] 着色器 ${label} 链接失败：${log}`);
        }
        // 返回程序。
        return prog;
    }

    /// 查询并缓存一个自定义着色器程序的 uniform 位置。
    private locateCustomUniforms(program: WebGLProgram): ShaderUniforms {
        // 取 gl。
        const gl = this.gl;
        // 逐个查询（没用到时返回 null，之后送 uniform 前会判）。
        return {
            pixelToNdc: gl.getUniformLocation(program, 'u_pixel_to_ndc'),
            texInvSize: gl.getUniformLocation(program, 'u_tex_inv_size'),
            time: gl.getUniformLocation(program, 'u_time'),
            resolution: gl.getUniformLocation(program, 'u_resolution'),
            params: gl.getUniformLocation(program, 'u_params'),
            box: gl.getUniformLocation(program, 'u_box'),
            texSize: gl.getUniformLocation(program, 'u_tex_size'),
        };
    }

    /// 加载一份自定义片元着色器，返回句柄（D78 / D79）。
    ///
    /// @param name 逻辑名（卸载用；同名覆盖）
    /// @param source 片元源码（从 MEMFS 读出的原文）
    /// @returns 句柄（正整数；0 永远不会是合法句柄）
    /// @throws 编译 / 链接失败、槽满时抛 L3
    loadShader(name: string, source: string): number {
        // 同名覆盖：先卸载旧的（原生 unload → load 是同一个操作）。
        this.unloadShader(name);
        // 槽满：先报“槽满”，不浪费一次编译（原生在编译前就查）。
        if (!this.shaders.hasFreeSlot()) {
            throw new Error(
                `[L3] 着色器数量已达上限（${SHADER_SLOT_CAPACITY} 个活动槽）；请先卸载一个不再使用的着色器`,
            );
        }
        // 先编译成功再占槽位（失败不应该消耗槽位）。
        const program = this.compileCustomProgram(source, name);
        // 分配槽位（槽满会抛错）。
        let slot: number;
        try {
            slot = this.shaders.allocSlot();
        } catch (e) {
            // 槽满：清掉刚编译的程序再抛。
            this.gl.deleteProgram(program);
            throw e;
        }
        // 查询 uniform 位置。
        const uniforms = this.locateCustomUniforms(program);
        // 提交并拿句柄（迁移后的源码留一份给上下文丢失重建）。
        return this.shaders.commit(slot, name, program, migrateFragmentShader(source), uniforms);
    }

    /// 卸载一份自定义着色器（句柄立即失效，程序活到帧末；D79）。
    ///
    /// 【幂等】卸载不存在的东西不算错（与原生一致）。
    /// 【退役上限】单帧超过 128 个 ⇒ L3（不无限占 GPU 内存）。
    /// 【失败时旧着色器仍在】容量检查必须在“从登记表摘掉”之前（原生也是先查
    ///   退役队列再 push）；否则一次失败的 unload 会把旧着色器弄没，而调用方
    ///   看到的是“卸载失败”—— 那是最难查的半生效状态。
    unloadShader(name: string): void {
        // 先看名字是否真的存在（不存在 = 幂等返回，不查退役上限）。
        if (this.shaders.lookup(name) === null) {
            return;
        }
        // 退役队列上限检查（在摘掉旧着色器之前）。
        if (this.retiredShaders.length >= RETIRED_SHADER_CAPACITY) {
            throw new Error(
                `[L3] 本帧退役的自定义着色器已达上限（${RETIRED_SHADER_CAPACITY} 个）；本帧少卸载一些（它们要活到帧末）`,
            );
        }
        // 卸载并拿旧程序。
        const program = this.shaders.unloadByName(name);
        // 理论上必有（上面查过名字）；防御性判空。
        if (program === null) {
            return;
        }
        // 入退役队列（帧末删除）。
        this.retiredShaders.push(program);
    }

    /// 自定义着色器是否有效（给 set_state 的跨边界校验用）。
    isValidShaderHandle(handle: number): boolean {
        // 查登记表。
        return this.shaders.isValid(handle);
    }
}
