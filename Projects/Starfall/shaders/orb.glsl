#version 330 core
// starfall / 发光圆形：玩家、星星、陨石都用它（颜色由 u_params 给）
in vec2 v_uv;
in vec4 v_color;
uniform sampler2D u_texture;
uniform float u_time;
uniform vec2 u_resolution;
uniform vec4 u_box;
uniform vec4 u_params;
out vec4 frag_color;

void main() {
    // v_uv 是 0..1 覆盖这个四边形；映射到 -1..1 圆心。
    vec2 p = v_uv * 2.0 - 1.0;
    float d = length(p);
    // 圆外丢弃。
    if (d > 1.0) {
        discard;
    }
    // 边缘抗锯齿 + 外圈光晕 + 内芯。
    float outer = smoothstep(1.0, 0.94, d);
    float rim = smoothstep(0.72, 0.98, d) * (1.0 - smoothstep(0.98, 1.0, d));
    float core = 1.0 - smoothstep(0.0, 0.72, d);

    vec3 base = u_params.rgb;
    vec3 col = mix(base * 0.5, base * 1.25, core);
    col = mix(col, vec3(1.0), rim * 0.5);
    // 左上高光。
    float spec = smoothstep(0.38, 0.0, length(p - vec2(-0.28, 0.28)));
    col += vec3(1.0) * spec * 0.22;

    // alpha：外缘 × u_params.a（脚本用 alpha 控制闪烁/淡出）。
    frag_color = vec4(col, outer * u_params.a);
}
