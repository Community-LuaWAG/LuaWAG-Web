// =============================================================================
//  tests/shaders.test.ts
//
//  GLSL 源码与迁移函数（src/gfx/shaders.ts）的单元测试。
//
//  【测试什么】
//    · migrateFragmentShader：版本行、精度声明、texture2D、CRLF、缺版本行
//    · 迁移是幂等的（迁移过的再迁移不变）
//    · 主变体源码拼装：三个宏都进源码
//    · 自定义顶点着色器与原版一致（不输出 v_pos）
// =============================================================================

import { describe, expect, it } from 'vitest';
import {
    CUSTOM_VERTEX_SHADER,
    MAIN_FRAGMENT_BODY,
    MAIN_FRAGMENT_HEADER,
    mainFragmentSource,
    migrateFragmentShader,
} from '../src/gfx/shaders';

describe('migrateFragmentShader', () => {
    it('rewrites the version line and inserts precision', () => {
        // 原版风格的片元。
        const src = `#version 330 core
in vec2 v_uv;
out vec4 frag_color;
void main() { frag_color = vec4(v_uv, 0.0, 1.0); }
`;
        // 迁移。
        const out = migrateFragmentShader(src);
        // 版本行换成 300 es。
        expect(out).toContain('#version 300 es');
        expect(out).not.toContain('#version 330');
        // 精度声明在版本行之后。
        const vIdx = out.indexOf('#version 300 es');
        const pIdx = out.indexOf('precision highp float;');
        expect(pIdx).toBeGreaterThan(vIdx);
        // 其余内容保留。
        expect(out).toContain('in vec2 v_uv;');
        expect(out).toContain('out vec4 frag_color;');
    });

    it('accepts #version 330 without core and preserves existing precision', () => {
        // 无 core、已有精度声明。
        const src = `#version 330
precision mediump float;
in vec2 v_uv;
out vec4 c;
void main() { c = vec4(1.0); }
`;
        const out = migrateFragmentShader(src);
        // 版本行换掉。
        expect(out).toContain('#version 300 es');
        // 已有的精度声明保留，不重复插入。
        expect(out).toContain('precision mediump float;');
        expect(out).not.toContain('precision highp float;');
        // 只出现一次精度声明。
        expect(out.match(/precision\s+\w+\s+float;/g)?.length).toBe(1);
    });

    it('adds version and precision when the source has no version line', () => {
        // 没有版本行。
        const src = 'void main() {}\n';
        const out = migrateFragmentShader(src);
        // 版本行在最前面，精度紧随其后。
        expect(out.startsWith('#version 300 es\nprecision highp float;\n')).toBe(true);
        // 原文保留。
        expect(out).toContain('void main() {}');
    });

    it('replaces texture2D with texture', () => {
        // 旧式采样调用。
        const src = `#version 330 core
uniform sampler2D t;
in vec2 uv;
out vec4 c;
void main() { c = texture2D(t, uv); }
`;
        const out = migrateFragmentShader(src);
        // 调用被替换。
        expect(out).toContain('texture(t, uv)');
        expect(out).not.toContain('texture2D');
    });

    it('normalizes CRLF line endings', () => {
        // CRLF 版本行。
        const src = '#version 330 core\r\nprecision highp float;\r\nvoid main() {}\r\n';
        const out = migrateFragmentShader(src);
        // 不含 \r。
        expect(out).not.toContain('\r');
        // 版本行仍被识别（若没归一化，正则的 $ 会被 \r 干扰）。
        expect(out).toContain('#version 300 es');
    });

    it('is idempotent', () => {
        // 迁移两次结果相同。
        const src = '#version 330 core\nvoid main() { vec4 c = texture2D(s, v); }\n';
        const once = migrateFragmentShader(src);
        const twice = migrateFragmentShader(once);
        expect(twice).toBe(once);
        // 不会重复插精度声明。
        expect(once.match(/precision highp float;/g)?.length).toBe(1);
    });
});

describe('main fragment source', () => {
    it('injects all three macros', () => {
        // 拼一个变体。
        const src = mainFragmentSource(1, 1, 1);
        // 三个宏都在。
        expect(src).toContain('#define VCOL_MODE 1');
        expect(src).toContain('#define TEX_ALPHA_REPLACE 1');
        expect(src).toContain('#define FOG_ON 1');
        // 头与主体都在。
        expect(src).toContain(MAIN_FRAGMENT_HEADER);
        expect(src).toContain(MAIN_FRAGMENT_BODY);
    });

    it('has the ES 3.00 header and no legacy syntax', () => {
        // 主片元头。
        expect(MAIN_FRAGMENT_HEADER).toContain('#version 300 es');
        expect(MAIN_FRAGMENT_HEADER).toContain('precision highp float;');
        // 没有旧式写法。
        expect(MAIN_FRAGMENT_BODY).not.toContain('texture2D');
        expect(MAIN_FRAGMENT_BODY).not.toContain('gl_FragColor');
    });
});

describe('custom vertex shader', () => {
    it('matches the native outputs', () => {
        // 版本与精度。
        expect(CUSTOM_VERTEX_SHADER).toContain('#version 300 es');
        // 输出三个 varying，与原版 kCustomShaderVertexSource 一致。
        expect(CUSTOM_VERTEX_SHADER).toContain('out vec2 v_uv;');
        expect(CUSTOM_VERTEX_SHADER).toContain('out vec4 v_color;');
        expect(CUSTOM_VERTEX_SHADER).toContain('out float v_dist;');
        // 不多输出 v_pos。
        expect(CUSTOM_VERTEX_SHADER).not.toContain('v_pos');
        // 属性位置固定 0..3。
        expect(CUSTOM_VERTEX_SHADER).toContain('layout(location = 0) in vec2 a_pos;');
        expect(CUSTOM_VERTEX_SHADER).toContain('layout(location = 3) in float a_z;');
    });
});
