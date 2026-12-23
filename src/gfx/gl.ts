// =============================================================================
//  src/gfx/gl.ts
//
//  WebGL2 的唯一出口：上下文创建、着色器编译、纹理/FBO 封装。
//
//  【为什么只有这一个文件碰 WebGL2RenderingContext】
//    上下文丢失重建、shader 迁移、调试都需要一个集中的地方；
//    其余模块只调这里的函数，不直接持有 gl 对象。
//
//  【它不做的事】
//    · 不管绘制语义（收集/排序/批处理在 renderer.ts）
//    · 不管窗口/尺寸（在 platform/canvas.ts）
//    · 不做多后端 RHI 抽象（D4 只考虑 WebGL2）
// =============================================================================

/// WebGL2 上下文类型别名。
export type GL = WebGL2RenderingContext;

// -----------------------------------------------------------------------------
//  上下文
// -----------------------------------------------------------------------------

/// 创建 WebGL2 上下文。
///
/// 【属性（D40）】alpha:false, depth:false, stencil:false, antialias:false,
///   premultipliedAlpha:false, preserveDrawingBuffer:false。
///   与原生不透明输出、无 MSAA 一致；快照在同一 rAF 回调内读取，所以
///   preserveDrawingBuffer 不需要开。
export function createContext(canvas: HTMLCanvasElement): GL | null {
    // 按 D40 的属性请求上下文。
    const gl = canvas.getContext('webgl2', {
        alpha: false,
        depth: false,
        stencil: false,
        antialias: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
    });
    // 浏览器可能返回 null（不支持 WebGL2）。
    return gl as GL | null;
}

// -----------------------------------------------------------------------------
//  着色器
// -----------------------------------------------------------------------------

/// 编译一个着色器；失败时抛出带日志的错误。
export function compileShader(gl: GL, type: number, source: string, label: string): WebGLShader {
    // 创建着色器对象。
    const sh = gl.createShader(type);
    // 创建失败：报错。
    if (sh === null) {
        throw new Error(`[L4] ${label}: gl.createShader 返回 null`);
    }
    // 设置源码并编译。
    gl.shaderSource(sh, source);
    gl.compileShader(sh);
    // 检查编译结果。
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        // 取日志并抛出（先删掉失败的对象）。
        const log = gl.getShaderInfoLog(sh) ?? '(无日志)';
        gl.deleteShader(sh);
        throw new Error(`[L4] ${label} 编译失败：${log}`);
    }
    // 返回着色器。
    return sh;
}

/// 链接一个程序；失败时抛出带日志的错误。
export function linkProgram(gl: GL, vs: WebGLShader, fs: WebGLShader, label: string): WebGLProgram {
    // 创建程序对象。
    const prog = gl.createProgram();
    // 创建失败：报错。
    if (prog === null) {
        throw new Error(`[L4] ${label}: gl.createProgram 返回 null`);
    }
    // 挂上两个着色器并链接。
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    // 检查链接结果。
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        // 取日志并抛出。
        const log = gl.getProgramInfoLog(prog) ?? '(无日志)';
        gl.deleteProgram(prog);
        throw new Error(`[L4] ${label} 链接失败：${log}`);
    }
    // 返回程序。
    return prog;
}

/// 编译并链接一个程序（从两个源码字符串）。
export function createProgram(gl: GL, vsSource: string, fsSource: string, label: string): WebGLProgram {
    // 先编译两个着色器。
    const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource, `${label}.vs`);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource, `${label}.fs`);
    // 再链接。
    const prog = linkProgram(gl, vs, fs, label);
    // 着色器对象挂到程序上后可以删掉（程序持有引用）。
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    // 返回程序。
    return prog;
}

// -----------------------------------------------------------------------------
//  纹理
// -----------------------------------------------------------------------------

/// 创建一张 2D 纹理并设置参数。
///
/// 【为什么一律 CLAMP_TO_EDGE】缺省是 REPEAT，而图集上 REPEAT 会绕回采到
///   别的精灵（静默错图）。所以这里显式设 clamp。
export function createTexture(
    gl: GL,
    width: number,
    height: number,
    filter: number,
    pixels: ArrayBufferView | null = null,
): WebGLTexture {
    // 创建纹理对象。
    const tex = gl.createTexture();
    // 创建失败：报错。
    if (tex === null) {
        throw new Error('[L4] gl.createTexture 返回 null');
    }
    // 绑定到 0 号单元。
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    // 上传空纹理（RGBA8）。
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    // 设置过滤与包裹方式。
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // 解绑。
    gl.bindTexture(gl.TEXTURE_2D, null);
    // 返回纹理。
    return tex;
}

/// 创建一张 1×1 的白色纹理（image == 0 时用）。
export function createWhiteTexture(gl: GL): WebGLTexture {
    // 像素数据：一个白色 RGBA 像素。
    const px = new Uint8Array([255, 255, 255, 255]);
    // 创建并上传。
    const tex = createTexture(gl, 1, 1, gl.NEAREST, px);
    // 返回。
    return tex;
}

// -----------------------------------------------------------------------------
//  帧缓冲（内部渲染目标）
// -----------------------------------------------------------------------------

/// 内部渲染目标：颜色纹理 + FBO。
export interface RenderTarget {
    /// 颜色纹理。
    tex: WebGLTexture;
    /// 帧缓冲对象。
    fbo: WebGLFramebuffer;
    /// 宽度（像素）。
    w: number;
    /// 高度（像素）。
    h: number;
}

/// 创建内部渲染目标（RGBA8，D50 只保留这一种）。
export function createRenderTarget(gl: GL, width: number, height: number): RenderTarget {
    // 创建颜色纹理（线性过滤）。
    const tex = createTexture(gl, width, height, gl.LINEAR, null);
    // 创建 FBO。
    const fbo = gl.createFramebuffer();
    // 创建失败：报错。
    if (fbo === null) {
        throw new Error('[L4] gl.createFramebuffer 返回 null');
    }
    // 绑定并挂上颜色附件。
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    // 检查完整性。
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        // 不完整：清掉并报错。
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        throw new Error(`[L4] 内部渲染目标 FBO 不完整（${width}x${height}）`);
    }
    // 解绑。
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    // 返回目标描述。
    return { tex, fbo, w: width, h: height };
}

/// 销毁一个渲染目标。
export function destroyRenderTarget(gl: GL, target: RenderTarget): void {
    // 删除纹理与 FBO。
    gl.deleteTexture(target.tex);
    gl.deleteFramebuffer(target.fbo);
}
