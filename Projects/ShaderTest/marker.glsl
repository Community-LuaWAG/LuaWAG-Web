#version 330 core
// shadertest / 标记层：验证 u_resolution、u_box、v_color 三个自定义着色器接口
//
//  【画什么】
//    · 每 120 像素一条网格线（u_resolution 把 v_uv 换算成像素）
//    · 视口盒 u_box 的四边描边（u_box 是整帧像素、y 自下而上）
//    · 颜色取 v_color（顶点色，ARGB 字节序在片元里 .bgr 换回 RGB）
in vec2 v_uv;
in vec4 v_color;
uniform vec2 u_resolution;
uniform vec4 u_box;
out vec4 frag_color;

void main() {
    // v_uv 是 0..1（覆盖这个四边形），乘整帧像素得到像素坐标（y 自下而上）。
    vec2 px = v_uv * u_resolution;

    // 网格：每 120 像素一条，线宽约 1/4 格。
    vec2 g = abs(fract(px / 120.0) - 0.5);
    float grid = step(0.48, max(g.x, g.y));

    // 视口盒外框（u_box = x, y, w, h，y 自下而上）：外框内、内缩 4px 外。
    float outer = step(u_box.x, px.x) * step(px.x, u_box.x + u_box.z) *
                  step(u_box.y, px.y) * step(px.y, u_box.y + u_box.w);
    float inner = step(u_box.x + 4.0, px.x) * step(px.x, u_box.x + u_box.z - 4.0) *
                  step(u_box.y + 4.0, px.y) * step(px.y, u_box.y + u_box.w - 4.0);
    float border = outer * (1.0 - inner);

    // 颜色用顶点色（.bgr 换回 RGB）；alpha 取网格/边框的强度。
    float a = max(grid * 0.22, border * 0.9);
    frag_color = vec4(v_color.bgr, a);
}
