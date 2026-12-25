// =============================================================================
//  tests/diagnostics.test.ts
//
//  诊断 JSONL 格式（src/diagnostics/diagnostics.ts）的单元测试。
//
//  【测试什么】
//    · 四类文本的字段顺序与原生 diagnostics.cpp 逐字一致
//    · 可空字段（file / line）写成 null；external 只在 true 时出现
//    · 数字格式：%.2f / %.3f；非有限值写 0
//    · 字符串转义：引号 / 反斜杠 / 换行 / 制表 / 控制字符 / 中文直通
//    · 开关关闭时不写；开启后 session 与缓冲
// =============================================================================

import { describe, expect, it } from 'vitest';
import {
    DIAG_VERSION,
    Diagnostics,
    formatErrorLine,
    formatPerfLine,
    formatPoolLine,
    formatSessionJson,
    jsonDouble,
    jsonInt,
    jsonString,
    type ErrorRecord,
    type PerfSample,
    type PoolRow,
    type SessionInfo,
} from '../src/diagnostics/diagnostics';

/// 测试用会话信息。
const INFO: SessionInfo = {
    project: 'Luminosa',
    engine: 'luawag-web 0.1.0',
    lightCap: 4096,
    bandCap: 64,
    fillBudgetK: 32,
};

describe('jsonString', () => {
    it('escapes quotes, backslashes and control characters', () => {
        // 引号与反斜杠。
        expect(jsonString('a"b')).toBe('"a\\"b"');
        expect(jsonString('a\\b')).toBe('"a\\\\b"');
        // 换行 / 回车 / 制表。
        expect(jsonString('a\nb\rc\td')).toBe('"a\\nb\\rc\\td"');
        // 控制字符转 \u00xx。
        expect(jsonString('\u0001')).toBe('"\\u0001"');
        // 普通文本原样。
        expect(jsonString('hello')).toBe('"hello"');
    });

    it('keeps UTF-8 characters unescaped', () => {
        // 中文直通（不转 \uXXXX）。
        expect(jsonString('中文')).toBe('"中文"');
        // 混合。
        expect(jsonString('日志"引号"')).toBe('"日志\\"引号\\""');
    });
});

describe('jsonDouble / jsonInt', () => {
    it('formats with fixed digits', () => {
        // 两位小数。
        expect(jsonDouble(60, 2)).toBe('60.00');
        expect(jsonDouble(1.23456, 3)).toBe('1.235');
        // 零。
        expect(jsonDouble(0, 3)).toBe('0.000');
    });

    it('writes 0 for non-finite values', () => {
        // NaN / ±Infinity 都写 0（JSON 没有这些字面量）。
        expect(jsonDouble(Number.NaN, 3)).toBe('0');
        expect(jsonDouble(Number.POSITIVE_INFINITY, 3)).toBe('0');
        expect(jsonDouble(Number.NEGATIVE_INFINITY, 3)).toBe('0');
        // 整数版本同样。
        expect(jsonInt(Number.NaN)).toBe('0');
    });

    it('truncates integers', () => {
        // 取整。
        expect(jsonInt(42)).toBe('42');
        expect(jsonInt(42.9)).toBe('42');
        expect(jsonInt(-3.2)).toBe('-3');
    });
});

describe('formatErrorLine', () => {
    /// 一条最小错误记录。
    const rec: ErrorRecord = {
        level: 'warn',
        cls: 'script_error',
        where: 'on_frame_main',
        got: 'nil',
        want: 'number',
        sentence: '脚本钩子执行出错',
        file: 'Luminosa/Project/main.lua',
        line: 42,
    };

    it('matches the native field order', () => {
        // 格式化。
        const line = formatErrorLine(rec, 1700000000000, 1700000000123, 7);
        // 逐字段核对（顺序就是原生的顺序）。
        expect(line).toBe(
            '{"version":1,"session":1700000000000,"t":1700000000123,"frame":7' +
                ',"level":"warn","cls":"script_error","where":"on_frame_main"' +
                ',"got":"nil","want":"number","file":"Luminosa/Project/main.lua"' +
                ',"line":42,"sentence":"脚本钩子执行出错"}\n',
        );
        // 以换行结尾。
        expect(line.endsWith('\n')).toBe(true);
    });

    it('writes null for missing file and line', () => {
        // 没有位置。
        const line = formatErrorLine({ ...rec, file: null, line: null }, 1, 2, 3);
        // file / line 是 null。
        expect(line).toContain('"file":null');
        expect(line).toContain('"line":null');
    });

    it('adds external only when true', () => {
        // 不设 external：不出现。
        const without = formatErrorLine(rec, 1, 2, 3);
        expect(without).not.toContain('external');
        // 设为 true：出现。
        const withExternal = formatErrorLine({ ...rec, external: true }, 1, 2, 3);
        expect(withExternal).toContain('"external":true');
        // 顺序在 line 之后、sentence 之前。
        const idxLine = withExternal.indexOf('"line":');
        const idxExt = withExternal.indexOf('"external":true');
        const idxSent = withExternal.indexOf('"sentence":');
        expect(idxLine).toBeLessThan(idxExt);
        expect(idxExt).toBeLessThan(idxSent);
    });

    it('escapes string fields', () => {
        // 带引号的句子。
        const line = formatErrorLine({ ...rec, sentence: '他说"不"' }, 1, 2, 3);
        // 引号被转义（解析回来是同一句）。
        expect(JSON.parse(line).sentence).toBe('他说"不"');
    });
});

describe('formatPerfLine', () => {
    it('matches the native field order and number formats', () => {
        // 一个样本。
        const sample: PerfSample = { targetFps: 60, containers: 3, drawCalls: 2, frameMs: 1.23456 };
        const line = formatPerfLine(sample, 100, 200, 9);
        // 逐字段核对。
        expect(line).toBe(
            '{"version":1,"session":100,"t":200,"frame":9' +
                ',"target_fps":60.00,"containers":3,"draw_calls":2,"frame_ms":1.235' +
                ',"light_lights":0,"light_occluders":0,"light_commits":0' +
                ',"light_fill_ratio":0.000,"light_exposure":0.000,"light_bands":0' +
                ',"light_cpu_ms":0.000,"light_mask_ms":0.000,"light_composite_ms":0.000}\n',
        );
    });

    it('writes 0 for a non-finite frame time', () => {
        // frame_ms 是 NaN ⇒ 写 0（保持合法 JSON）。
        const line = formatPerfLine({ targetFps: 60, containers: 0, drawCalls: 0, frameMs: Number.NaN }, 1, 2, 3);
        expect(line).toContain('"frame_ms":0');
        // 整行是合法 JSON。
        expect(() => JSON.parse(line)).not.toThrow();
    });
});

describe('formatPoolLine', () => {
    it('formats rows in the native order', () => {
        // 两个池。
        const rows: PoolRow[] = [
            { name: 'enemy', capacity: 32767, active: 12 },
            { name: 'bullet', capacity: 32767, active: 0 },
        ];
        const line = formatPoolLine(rows, 1, 2, 60);
        // 逐字段核对。
        expect(line).toBe(
            '{"version":1,"session":1,"t":2,"frame":60,"pools":[' +
                '{"name":"enemy","capacity":32767,"active":12},' +
                '{"name":"bullet","capacity":32767,"active":0}]}\n',
        );
    });

    it('handles an empty pool list', () => {
        // 没有池：pools 是空数组。
        const line = formatPoolLine([], 1, 2, 3);
        expect(line).toContain('"pools":[]');
        // 合法 JSON。
        expect(JSON.parse(line).pools).toEqual([]);
    });
});

describe('formatSessionJson', () => {
    it('matches the native session.json shape', () => {
        // 格式化。
        const text = formatSessionJson(INFO, 1234, 1700000000000);
        // 逐字段核对。
        expect(text).toBe(
            '{"version":1,"pid":1234,"started_at":1700000000000' +
                ',"project":"Luminosa","engine":"luawag-web 0.1.0"' +
                ',"light":{"cap":4096,"bands":64,"fill_k":32}}\n',
        );
        // 合法 JSON。
        expect(JSON.parse(text).started_at).toBe(1700000000000);
    });
});

describe('Diagnostics', () => {
    it('does nothing while disabled', () => {
        // 新实例：默认关闭。
        const d = new Diagnostics();
        expect(d.isEnabled()).toBe(false);
        // 写三类都无效果。
        d.writeError({ level: 'warn', cls: 'script_error', where: '', got: '', want: '', sentence: 'x', file: null, line: null });
        d.writePerf({ targetFps: 60, containers: 0, drawCalls: 0, frameMs: 0 });
        d.writePool([]);
        // 缓冲为空。
        const snap = d.snapshot();
        expect(snap.session).toBeNull();
        expect(snap.errors).toEqual([]);
        expect(snap.perf).toEqual([]);
        expect(snap.pools).toEqual([]);
    });

    it('writes session and lines once enabled', () => {
        // 开启。
        const d = new Diagnostics();
        d.beginSession(INFO, 7, 1000);
        expect(d.isEnabled()).toBe(true);
        expect(d.sessionId()).toBe(1000);
        // 写三类。
        d.setFrame(5);
        d.writeError({ level: 'warn', cls: 'script_error', where: 'w', got: 'g', want: 'n', sentence: 's', file: null, line: null }, 1100);
        d.writePerf({ targetFps: 60, containers: 1, drawCalls: 2, frameMs: 3 }, 1100);
        d.writePool([{ name: 'p', capacity: 32767, active: 1 }], 1100);
        // 快照。
        const snap = d.snapshot();
        // session.json 已生成。
        expect(snap.session).not.toBeNull();
        expect(JSON.parse(snap.session!).version).toBe(DIAG_VERSION);
        // 每类一行。
        expect(snap.errors.length).toBe(1);
        expect(snap.perf.length).toBe(1);
        expect(snap.pools.length).toBe(1);
        // 帧号写进了行里。
        expect(snap.perf[0]).toContain('"frame":5');
        // 会话 id 写进了行里。
        expect(snap.perf[0]).toContain('"session":1000');
    });

    it('passes lines to the sink with append / overwrite modes', () => {
        // 记录调用的假 sink。
        const calls: Array<{ path: string; text: string; mode: string }> = [];
        const d = new Diagnostics();
        d.setSink({ writeFile: (p, t, m) => calls.push({ path: p, text: t, mode: m }) });
        // 开启：session.json 用 overwrite。
        d.beginSession(INFO, 1, 2000);
        expect(calls.length).toBe(1);
        expect(calls[0].path).toBe('debug/session.json');
        expect(calls[0].mode).toBe('overwrite');
        // perf 用 append。
        d.writePerf({ targetFps: 60, containers: 0, drawCalls: 0, frameMs: 0 }, 2100);
        expect(calls[1].path).toBe('debug/perf_log.jsonl');
        expect(calls[1].mode).toBe('append');
        // errors / pool 路径正确。
        d.writeError({ level: 'warn', cls: 'script_error', where: '', got: '', want: '', sentence: 'x', file: null, line: null }, 2100);
        d.writePool([], 2100);
        expect(calls[2].path).toBe('debug/errors.jsonl');
        expect(calls[3].path).toBe('debug/pool_log.jsonl');
    });

    it('files() returns all four texts', () => {
        // 开启并写一行。
        const d = new Diagnostics();
        d.beginSession(INFO, 1, 3000);
        d.writePerf({ targetFps: 60, containers: 0, drawCalls: 0, frameMs: 0 }, 3100);
        const f = d.files();
        // 四个键都在。
        expect(Object.keys(f).sort()).toEqual(['errors.jsonl', 'perf_log.jsonl', 'pool_log.jsonl', 'session.json']);
        // perf 有内容；errors / pool 为空。
        expect(f['perf_log.jsonl'].length).toBeGreaterThan(0);
        expect(f['errors.jsonl']).toBe('');
        expect(f['pool_log.jsonl']).toBe('');
    });

    it('disable() stops writing', () => {
        // 开启写一行，然后关闭再写。
        const d = new Diagnostics();
        d.beginSession(INFO, 1, 4000);
        d.writePerf({ targetFps: 60, containers: 0, drawCalls: 0, frameMs: 0 }, 4100);
        d.disable();
        d.writePerf({ targetFps: 60, containers: 0, drawCalls: 0, frameMs: 0 }, 4200);
        // 只有一行。
        expect(d.snapshot().perf.length).toBe(1);
    });
});
