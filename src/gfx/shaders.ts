// =============================================================================
//  src/gfx/shaders.ts
//
//  GLSL ES 3.00 着色器源码（从原版的 GLSL 330 机械迁移，D49）。
//
//  【迁移点】
//    · `#version 330 core` → `#version 300 es`
//    · 片元着色器补 `precision highp float;`
//    · 其余语法（in/out、texture()、layout(location=)）ES 3.00 都支持
//
//  【保留的契约】
//    · 顶点色是 ARGB u32，小端上传 ⇒ 分量顺序 B,G,R,A ⇒ 着色器里 `.bgr`
//      换回 R,G,B（与原版一致）
//    · 像素 UV（原点左上）在顶点着色器里除以纹理尺寸
//    · 混合公式、混合档位、顶点色模式、纹理 alpha 档、雾，与原版一致
//
//  【为什么宏用字符串拼接而不是 #define】与原版一致：编译前插入，
//    启动时预编译各变体。
// =============================================================================

// -----------------------------------------------------------------------------
//  主顶点着色器
// -----------------------------------------------------------------------------

/// 主顶点着色器（像素坐标 → NDC）。
///
/// 【u_pixel_to_ndc】列主序 3×3：把像素坐标映到 NDC。
/// 【u_tex_inv_size】1/纹理尺寸：把像素 UV 归一化。
export const MAIN_VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec2 a_uv;
layout(location = 2) in vec4 a_color;
layout(location = 3) in float a_z;
uniform mat3 u_pixel_to_ndc;
uniform vec2 u_tex_inv_size;
out vec2 v_uv;
out vec4 v_color;
out float v_dist;
void main() {
    vec3 p = u_pixel_to_ndc * vec3(a_pos, 1.0);
    gl_Position = vec4(p.xy, 0.0, 1.0);
    v_uv = a_uv * u_tex_inv_size;
    v_color = a_color;
    v_dist = a_z;
}
`;

// -----------------------------------------------------------------------------
//  主片元着色器
// -----------------------------------------------------------------------------

/// 主片元着色器头（uniform 与 varying 声明）。
export const MAIN_FRAGMENT_HEADER = `#version 300 es
precision highp float;
in vec2 v_uv;
in vec4 v_color;
in float v_dist;
uniform sampler2D u_texture;
uniform vec3 u_fog_color;
uniform vec2 u_fog_range;
uniform float u_fog_strength;
out vec4 frag_color;
`;

/// 主片元着色器主体（宏在编译前插入）。
///
/// 【三个宏】
///   VCOL_MODE       0=Mul / 1=Add / 2=Sub / 3=Alphablend
///   TEX_ALPHA_REPLACE 0=Normal / 1=Replace
///   FOG_ON          0=无雾 / 1=线性雾
///
/// 【次序】采样 → 顶点色模式 → 雾 → 固定功能混合；雾不改 alpha。
export const MAIN_FRAGMENT_BODY = `
void main() {
    vec4 t = texture(u_texture, v_uv);
    vec3 vc = v_color.bgr;
    float a = (TEX_ALPHA_REPLACE != 0) ? v_color.a : (t.a * v_color.a);
#if VCOL_MODE == 0
    vec3 rgb = t.rgb * vc;
#elif VCOL_MODE == 1
    vec3 rgb = t.rgb + vc;
#elif VCOL_MODE == 2
    vec3 rgb = max(vec3(0.0), t.rgb - vc);
#else
    vec3 rgb = vc;
#endif
#if FOG_ON
    float f = clamp((v_dist - u_fog_range.x) /
                        (u_fog_range.y - u_fog_range.x), 0.0, 1.0) *
              u_fog_strength;
    rgb = mix(rgb, u_fog_color, f);
#endif
    frag_color = vec4(rgb, a);
}
`;

/// 拼出某个宏组合的片元着色器源码。
export function mainFragmentSource(vcolMode: number, texAlphaReplace: number, fogOn: number): string {
    // 宏用 #define 插在头与主体之间。
    return `${MAIN_FRAGMENT_HEADER}
#define VCOL_MODE ${vcolMode}
#define TEX_ALPHA_REPLACE ${texAlphaReplace}
#define FOG_ON ${fogOn}
${MAIN_FRAGMENT_BODY}`;
}

// -----------------------------------------------------------------------------
//  Present 着色器
// -----------------------------------------------------------------------------

/// Present 顶点着色器：全屏四边形（顶点是 [0,1] 的角点）。
export const PRESENT_VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 a_corner;
out vec2 v_uv;
void main() {
    v_uv = a_corner;
    gl_Position = vec4(a_corner * 2.0 - 1.0, 0.0, 1.0);
}
`;

/// Present 片元着色器：直接采样内部目标。
export const PRESENT_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
out vec4 frag;
void main() {
    frag = texture(u_tex, v_uv);
}
`;

// -----------------------------------------------------------------------------
//  自定义着色器（脚本提供片元，引擎提供顶点）
// -----------------------------------------------------------------------------

/// 自定义着色器的顶点着色器（与原版一致）。
///
/// 【为什么顶点由引擎固定】脚本只写片元；顶点 ABI 固定，才能与批处理对接。
export const CUSTOM_VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec2 a_uv;
layout(location = 2) in vec4 a_color;
layout(location = 3) in float a_z;
uniform mat3 u_pixel_to_ndc;
uniform vec2 u_tex_inv_size;
out vec2 v_uv;
out vec4 v_color;
out float v_dist;
out vec2 v_pos;
void main() {
    vec3 p = u_pixel_to_ndc * vec3(a_pos, 1.0);
    gl_Position = vec4(p.xy, 0.0, 1.0);
    v_uv = a_uv * u_tex_inv_size;
    v_color = a_color;
    v_dist = a_z;
    v_pos = a_pos;
}
`;
