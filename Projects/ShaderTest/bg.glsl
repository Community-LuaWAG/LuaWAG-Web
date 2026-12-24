#version 330 core
// shadertest / 背景：渐变 + 随时间移动的亮带 + u_params 色调
in vec2 v_uv;
in vec4 v_color;
uniform float u_time;
uniform vec2 u_resolution;
uniform vec4 u_params;
out vec4 frag_color;

void main() {
    // 基础渐变（上暗下亮）。
    vec3 top = vec3(0.05, 0.07, 0.14);
    vec3 bottom = vec3(0.35, 0.30, 0.45);
    vec3 col = mix(bottom, top, v_uv.y);

    // 移动亮带：x 方向按 u_time 平移。
    float band = smoothstep(0.08, 0.0, abs(v_uv.y - 0.5 - 0.3 * sin(u_time + v_uv.x * 4.0)));
    col += u_params.rgb * band * 0.35 * u_params.a;

    frag_color = vec4(col, 1.0);
}
