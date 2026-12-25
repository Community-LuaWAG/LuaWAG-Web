#version 330 core
// starfall / 背景：深空渐变 + 缓慢漂移的星点 + 底部地平线光晕
in vec2 v_uv;
in vec4 v_color;
uniform sampler2D u_texture;
uniform float u_time;
uniform vec2 u_resolution;
uniform vec4 u_box;
uniform vec4 u_params;
out vec4 frag_color;

float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), u.x),
               mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x), u.y);
}

void main() {
    // v_uv：0..1 覆盖整帧（y 向上）。
    vec2 uv = v_uv;

    // 深空底色：上深蓝下偏紫。
    vec3 top = vec3(0.020, 0.028, 0.075);
    vec3 bottom = vec3(0.10, 0.055, 0.14);
    vec3 col = mix(bottom, top, smoothstep(0.0, 1.0, uv.y));

    // 星点：两层不同尺度，随 u_time 缓慢漂移（向上）。
    float t = u_time * 0.01;
    for (int i = 0; i < 2; ++i) {
        float fi = float(i);
        vec2 p = uv * vec2(28.0, 16.0) + vec2(fi * 13.7, -t * (3.0 + fi * 2.0));
        vec2 cell = floor(p);
        vec2 f = fract(p);
        float rnd = hash12(cell + fi * 31.0);
        // 只有 12% 的格子有星。
        float has = step(0.88, rnd);
        // 星点：中心亮、边缘淡。
        vec2 d = abs(f - 0.5);
        float star = smoothstep(0.22, 0.02, max(d.x, d.y)) * has;
        // 亮度随行号与时间微闪。
        float twinkle = 0.55 + 0.45 * sin(u_time * 1.7 + rnd * 40.0);
        col += vec3(0.75, 0.82, 1.0) * star * twinkle * (0.55 - fi * 0.2);
    }

    // 底部地平线光晕（接住星星的“防线”就在附近）。
    float horizon = smoothstep(0.30, 0.0, uv.y);
    col += vec3(0.22, 0.14, 0.34) * horizon * 0.55;
    // 一条细亮线（防线位置 y ≈ 0.12）。
    float line = smoothstep(0.012, 0.0, abs(uv.y - 0.12));
    col += vec3(0.45, 0.55, 0.9) * line * 0.35;

    frag_color = vec4(col, 1.0);
}
