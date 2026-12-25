#version 330 core
// meshtest / 仅用于触发 draw_mesh 的“拒绝自定义着色器”分支
in vec2 v_uv;
in vec4 v_color;
out vec4 frag_color;

void main() {
    frag_color = vec4(1.0, 0.0, 1.0, 1.0);
}
