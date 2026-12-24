// =============================================================================
//  src/gfx/draw-state.ts
//
//  绘制状态（wag.draw.set_state / get_state / reset_state）的纯逻辑模型。
//
//  【为什么单独一个文件】
//    · 状态的规则（三态、粘性、名字表、fog 字段）与 GL 无关；
//    · 拆成纯 TS 后可以在 Node 测试里直接验证，不需要 WebGL 上下文；
//    · 渲染器只读“生效值”，绑定层只调 setter —— 两边都不再各自维护一份状态。
//
//  【三态（与原生 draw_state_override 一致）】
//    · 未设置 ⇒ 用该维默认值；
//    · 已显式设置 ⇒ 一直生效，直到再改或 reset（粘性：不帧末重置）。
//    `get_state` 只报告“已显式设置”的维，所以“未设置”与“设置成默认值”可区分。
//
//  【各维取值域（与原生名字表逐字一致，大小写敏感）】
//    blend          8 档：Normal / Add / AddNoAlpha / Sub / SubNoAlpha /
//                         RevSub / MulAlpha / MulColor
//    texture_alpha  2 档：Normal / Replace
//    vertex_color   4 档：Mul / Add / Sub / Alphablend
//    fog            false 或 { color, near, far, strength }
//    shader         句柄；0 / nil 表示内建变体
//    shader_params  4 个浮点 → u_params（vec4）
//
//  【shader 的 reset 语义】原生 reset_state() 清的是 blend / texture_alpha /
//    vertex_color / fog 四维，**不清 shader**（shader 必须显式 set_state{shader=0}）。
//    这里保持同一条：resetAll 不动 shader 与 shader_params。
// =============================================================================

// -----------------------------------------------------------------------------
//  名字表与解析
// -----------------------------------------------------------------------------

/// 混合状态的协议名（下标即枚举值）。
export const BLEND_NAMES = [
    'Normal',
    'Add',
    'AddNoAlpha',
    'Sub',
    'SubNoAlpha',
    'RevSub',
    'MulAlpha',
    'MulColor',
] as const;

/// 混合状态数量。
export const BLEND_COUNT = BLEND_NAMES.length;

/// 纹理 alpha 档的协议名。
export const TEX_ALPHA_NAMES = ['Normal', 'Replace'] as const;

/// 纹理 alpha 档数量。
export const TEX_ALPHA_COUNT = TEX_ALPHA_NAMES.length;

/// 顶点色模式的协议名。
export const VERTEX_COLOR_NAMES = ['Mul', 'Add', 'Sub', 'Alphablend'] as const;

/// 顶点色模式数量。
export const VERTEX_COLOR_COUNT = VERTEX_COLOR_NAMES.length;

/// 混合档的因子描述（名字用 GL 常量的名字，具体数值由渲染器映射）。
///
/// 【为什么名字放在这里、数值放在渲染器】
///   本文件要能在 Node 里跑（没有 WebGL 常量）；渲染器持有 gl 对象，负责把
///   名字翻成常量。两边的下标必须同序，靠 BLEND_NAMES 的长度与这张表同长来保证。
export interface BlendFactors {
    /// RGB 的源因子名。
    src: 'SRC_ALPHA' | 'ONE_MINUS_SRC_ALPHA' | 'ONE' | 'ZERO' | 'SRC_COLOR' | 'DST_COLOR';
    /// RGB 的目标因子名。
    dst: 'SRC_ALPHA' | 'ONE_MINUS_SRC_ALPHA' | 'ONE' | 'ZERO' | 'SRC_COLOR' | 'DST_COLOR';
    /// RGB 的方程名（alpha 通道固定 ADD，不在这张表里）。
    equation: 'FUNC_ADD' | 'FUNC_SUBTRACT' | 'FUNC_REVERSE_SUBTRACT';
}

/// 8 档混合的因子表（逐项照抄原生 kBlendStates）。
///
/// 【名字与方程的原生对应关系】
///   · Sub    = reverse subtract（结果 = dst·dstFactor − src·srcFactor）
///   · RevSub = subtract（结果 = src·srcFactor − dst·dstFactor）
///   名字看起来反直觉，但这是原生的表；这里不“修正”，否则画面会和原版不同。
export const BLEND_FACTORS: readonly BlendFactors[] = [
    { src: 'SRC_ALPHA', dst: 'ONE_MINUS_SRC_ALPHA', equation: 'FUNC_ADD' }, // Normal
    { src: 'SRC_ALPHA', dst: 'ONE', equation: 'FUNC_ADD' }, // Add
    { src: 'ONE', dst: 'ONE', equation: 'FUNC_ADD' }, // AddNoAlpha
    { src: 'SRC_ALPHA', dst: 'ONE_MINUS_SRC_ALPHA', equation: 'FUNC_REVERSE_SUBTRACT' }, // Sub
    { src: 'ONE', dst: 'ONE', equation: 'FUNC_REVERSE_SUBTRACT' }, // SubNoAlpha
    { src: 'SRC_ALPHA', dst: 'ONE_MINUS_SRC_ALPHA', equation: 'FUNC_SUBTRACT' }, // RevSub
    { src: 'ZERO', dst: 'SRC_COLOR', equation: 'FUNC_ADD' }, // MulAlpha
    { src: 'DST_COLOR', dst: 'ZERO', equation: 'FUNC_ADD' }, // MulColor
];

/// 混合状态名字 → 下标；不认识返回 null（大小写敏感）。
export function parseBlendState(name: string): number | null {
    // 线性查表：只有 8 项，不需要 Map。
    const i = BLEND_NAMES.indexOf(name as (typeof BLEND_NAMES)[number]);
    // 找不到：null（调用方负责报 L3 并列出合法名字）。
    return i < 0 ? null : i;
}

/// 纹理 alpha 名字 → 下标；不认识返回 null。
export function parseTexAlpha(name: string): number | null {
    // 线性查表。
    const i = TEX_ALPHA_NAMES.indexOf(name as (typeof TEX_ALPHA_NAMES)[number]);
    // 找不到：null。
    return i < 0 ? null : i;
}

/// 顶点色模式名字 → 下标；不认识返回 null。
export function parseVertexColor(name: string): number | null {
    // 线性查表。
    const i = VERTEX_COLOR_NAMES.indexOf(name as (typeof VERTEX_COLOR_NAMES)[number]);
    // 找不到：null。
    return i < 0 ? null : i;
}

/// 混合状态名字清单（报错文本用）。
export function blendCatalog(): string {
    // 用 " / " 连接，与原生一致。
    return BLEND_NAMES.join(' / ');
}

/// 纹理 alpha 名字清单（报错文本用）。
export function texAlphaCatalog(): string {
    // 连接。
    return TEX_ALPHA_NAMES.join(' / ');
}

/// 顶点色模式名字清单（报错文本用）。
export function vertexColorCatalog(): string {
    // 连接。
    return VERTEX_COLOR_NAMES.join(' / ');
}

// -----------------------------------------------------------------------------
//  雾
// -----------------------------------------------------------------------------

/// 一维雾状态（与原生 fog_state 同形，但颜色存 ARGB 整数）。
///
/// 【为什么颜色存整数】脚本给的是 0xAARRGGBB；存整数后 get_state 可以原样
///   返回，不必在“浮点 0..1”与“整数 0..255”之间来回舍入。渲染器在送 uniform
///   时再拆成 RGB 浮点。
export interface FogState {
    /// 启用位（唯一决定是否进着色器变体的字段）。
    enabled: boolean;
    /// 雾色（ARGB；只用 RGB，alpha 被忽略）。
    color: number;
    /// 起止距离（顶点 z 的数值；允许 near > far）。
    nearZ: number;
    /// 终点距离。
    farZ: number;
    /// 强度（乘在 f 上；不夹取）。
    strength: number;
}

/// 默认雾（关闭、黑、0..1000、强度 1）—— 与原生 fog_state 的默认值一致。
export const DEFAULT_FOG: Readonly<FogState> = Object.freeze({
    enabled: false,
    color: 0x000000,
    nearZ: 0,
    farZ: 1000,
    strength: 1,
});

/// 新建一份雾状态（复制默认值，避免共享可变对象）。
export function makeFog(): FogState {
    // 复制默认值。
    return { ...DEFAULT_FOG };
}

/// 两份雾是否逐字段相等（批状态比较用；精确相等，不做容差）。
export function fogEquals(a: FogState, b: FogState): boolean {
    // 五个字段全部比较。
    return (
        a.enabled === b.enabled &&
        a.color === b.color &&
        a.nearZ === b.nearZ &&
        a.farZ === b.farZ &&
        a.strength === b.strength
    );
}

/// 自定义着色器模式下的 UV 归一化倒数（D80）。
///
/// 【算什么】取所有顶点 u/v 的包围盒，返回 { invW, invH } = 1 / 包围盒尺寸；
///   尺寸为 0（或负）时取 1，避免除零。与原生 draw_vertices 里
///   `du > 0 ? 1/du : 1` 的判据逐字一致。
/// 【为什么抽出来】它是纯函数（只依赖顶点数组），可以在 Node 里直接测；
///   渲染器只负责把它算好的值抄进绘制项。
/// 【为什么不是 1/纹理尺寸】shader 模式的 v_uv 归一化到“这个四边形”，
///   不是到纹理（D80）。内建变体才用 1/纹理尺寸。
export function shaderUvInvSize(
    verts: readonly { u: number; v: number }[],
): { invW: number; invH: number } {
    // 没有顶点：退化值（与“尺寸为 0”同一条）。
    if (verts.length === 0) {
        return { invW: 1, invH: 1 };
    }
    // 包围盒。
    let minU = Infinity;
    let minV = Infinity;
    let maxU = -Infinity;
    let maxV = -Infinity;
    // 逐顶点扩展。
    for (const v of verts) {
        if (v.u < minU) minU = v.u;
        if (v.v < minV) minV = v.v;
        if (v.u > maxU) maxU = v.u;
        if (v.v > maxV) maxV = v.v;
    }
    // 尺寸。
    const du = maxU - minU;
    const dv = maxV - minV;
    // 尺寸 > 0 才取倒数（否则 1）。
    return {
        invW: du > 0 ? 1 / du : 1,
        invH: dv > 0 ? 1 / dv : 1,
    };
}

// -----------------------------------------------------------------------------
//  状态容器
// -----------------------------------------------------------------------------

/// 绘制状态的当前值（粘性、三态）。
export class DrawState {
    /// blend 是否已显式设置。
    blendSet = false;
    /// blend 的当前值（下标）。
    blend = 0;
    /// texture_alpha 是否已显式设置。
    texAlphaSet = false;
    /// texture_alpha 的当前值（下标）。
    texAlpha = 0;
    /// vertex_color 是否已显式设置。
    vcolorSet = false;
    /// vertex_color 的当前值（下标）。
    vcolor = 0;
    /// fog 是否已显式设置。
    fogSet = false;
    /// fog 的当前值。
    fog: FogState = makeFog();
    /// shader 是否已显式设置（0 / nil 会清掉它）。
    shaderSet = false;
    /// shader 句柄（0 = 内建变体）。
    shader = 0;
    /// shader_params 是否已显式设置。
    paramsSet = false;
    /// 四个浮点参数。
    params: [number, number, number, number] = [0, 0, 0, 0];

    // ---- blend ----

    /// 设置 blend（调用方已校验下标）。
    setBlend(index: number): void {
        // 写入值并置“已设置”。
        this.blend = index;
        this.blendSet = true;
    }

    /// 读 blend 的三态：{ set, value }。
    getBlend(): { set: boolean; value: number } {
        // 返回副本。
        return { set: this.blendSet, value: this.blend };
    }

    /// 清除 blend（回到“未设置”）。
    resetBlend(): void {
        // 值回默认、标志清掉。
        this.blend = 0;
        this.blendSet = false;
    }

    // ---- texture_alpha ----

    /// 设置 texture_alpha。
    setTexAlpha(index: number): void {
        // 写入值并置位。
        this.texAlpha = index;
        this.texAlphaSet = true;
    }

    /// 读 texture_alpha 的三态。
    getTexAlpha(): { set: boolean; value: number } {
        // 返回副本。
        return { set: this.texAlphaSet, value: this.texAlpha };
    }

    /// 清除 texture_alpha。
    resetTexAlpha(): void {
        // 值回默认、标志清掉。
        this.texAlpha = 0;
        this.texAlphaSet = false;
    }

    // ---- vertex_color ----

    /// 设置 vertex_color。
    setVertexColor(index: number): void {
        // 写入值并置位。
        this.vcolor = index;
        this.vcolorSet = true;
    }

    /// 读 vertex_color 的三态。
    getVertexColor(): { set: boolean; value: number } {
        // 返回副本。
        return { set: this.vcolorSet, value: this.vcolor };
    }

    /// 清除 vertex_color。
    resetVertexColor(): void {
        // 值回默认、标志清掉。
        this.vcolor = 0;
        this.vcolorSet = false;
    }

    // ---- fog ----

    /// 设置整组雾参数。
    setFog(f: FogState): void {
        // 复制一份，避免调用方之后改到内部状态。
        this.fog = { ...f };
        this.fogSet = true;
    }

    /// 读雾的三态。
    getFog(): { set: boolean; value: FogState } {
        // 返回副本。
        return { set: this.fogSet, value: { ...this.fog } };
    }

    /// 清除雾（回到“未设置”）。
    resetFog(): void {
        // 值回默认、标志清掉。
        this.fog = makeFog();
        this.fogSet = false;
    }

    // ---- shader / shader_params ----

    /// 设置着色器句柄（调用方已校验句柄有效）。
    setShader(handle: number): void {
        // 写入句柄并置位。
        this.shader = handle;
        this.shaderSet = true;
    }

    /// 读 shader 的三态。
    getShader(): { set: boolean; value: number } {
        // 返回副本。
        return { set: this.shaderSet, value: this.shader };
    }

    /// 清除 shader：句柄归零、标志清掉、参数也回到未设置（与原生一致）。
    resetShader(): void {
        // 句柄与标志清掉。
        this.shader = 0;
        this.shaderSet = false;
        // 参数标志一起清掉（原生 reset_shader 也做这件事）。
        this.paramsSet = false;
    }

    /// 设置四个着色器参数。
    setShaderParams(p: readonly [number, number, number, number]): void {
        // 逐个写入。
        this.params = [p[0], p[1], p[2], p[3]];
        // 置“已设置”。
        this.paramsSet = true;
    }

    /// 读 shader_params 的三态。
    getShaderParams(): { set: boolean; value: [number, number, number, number] } {
        // 返回副本。
        return { set: this.paramsSet, value: [this.params[0], this.params[1], this.params[2], this.params[3]] };
    }

    // ---- 生效值（未设置时取该维默认） ----

    /// 生效的 blend 下标。
    effectiveBlend(): number {
        // 已设置用设置值，否则 Normal（0）。
        return this.blendSet ? this.blend : 0;
    }

    /// 生效的 texture_alpha 下标。
    effectiveTexAlpha(): number {
        // 已设置用设置值，否则 Normal（0）。
        return this.texAlphaSet ? this.texAlpha : 0;
    }

    /// 生效的 vertex_color 下标。
    effectiveVertexColor(): number {
        // 已设置用设置值，否则 Mul（0）。
        return this.vcolorSet ? this.vcolor : 0;
    }

    /// 生效的雾。
    effectiveFog(): FogState {
        // 已设置用设置值，否则默认（关闭）。返回内部对象，调用方不得修改。
        return this.fogSet ? this.fog : DEFAULT_FOG;
    }

    /// 生效的着色器句柄（0 = 内建变体）。
    effectiveShader(): number {
        // 已设置用设置值，否则 0。
        return this.shaderSet ? this.shader : 0;
    }

    // ---- 供 get_state 使用的描述 ----

    /// 描述“已显式设置”的维（未设置的维不出现字段）。
    ///
    /// 【fog 的出现条件】只有 fog 已设置且 enabled 为真时才出现（原生如此：
    ///   fog = false 设置过也不会出现在 get_state 里）。
    /// 【shader / shader_params 不出现】与原生一致（待确认项见决策记录 D81）。
    describe(): {
        blend?: string;
        texture_alpha?: string;
        vertex_color?: string;
        fog?: { color: number; near: number; far: number; strength: number };
    } {
        // 结果对象。
        const out: {
            blend?: string;
            texture_alpha?: string;
            vertex_color?: string;
            fog?: { color: number; near: number; far: number; strength: number };
        } = {};
        // blend。
        if (this.blendSet) {
            out.blend = BLEND_NAMES[this.blend];
        }
        // texture_alpha。
        if (this.texAlphaSet) {
            out.texture_alpha = TEX_ALPHA_NAMES[this.texAlpha];
        }
        // vertex_color。
        if (this.vcolorSet) {
            out.vertex_color = VERTEX_COLOR_NAMES[this.vcolor];
        }
        // fog（仅启用时出现）。
        if (this.fogSet && this.fog.enabled) {
            out.fog = {
                color: this.fog.color,
                near: this.fog.nearZ,
                far: this.fog.farZ,
                strength: this.fog.strength,
            };
        }
        // 返回。
        return out;
    }

    /// 清掉四维（blend / texture_alpha / vertex_color / fog）；不动 shader。
    ///
    /// 【为什么不清 shader】原生 reset_state() 的“无参清全部”只列了这四维，
    ///   shader 由作者显式 set_state{shader=0} 清。保持同一行为，免得脚本
    ///   在 reset_state() 之后“意外地”回到内建变体。
    resetAll(): void {
        // 逐个清除。
        this.resetBlend();
        this.resetTexAlpha();
        this.resetVertexColor();
        this.resetFog();
    }
}
