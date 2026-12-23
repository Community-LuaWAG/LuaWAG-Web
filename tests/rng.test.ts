// =============================================================================
//  tests/rng.test.ts
//
//  splitmix64 与流登记表的单元测试。
//
//  【测试什么】
//    · 单步算法的确定性（同状态同结果）
//    · 三条流的槽位约束（越界返回 0）
//    · int 的闭区间语义与 hi < lo 拒绝
//    · float 的 [0,1) 与 53 位精度
//    · 状态存取往返
// =============================================================================

import { describe, expect, it } from 'vitest';
import { RngRegistry, splitmix64Next, STREAM_COUNT } from '../src/rng/rng';

/// 单步算法：同状态同结果，且状态被推进。
describe('splitmix64Next', () => {
    it('is deterministic for the same state', () => {
        // 同一个初始状态跑两次，结果必须一致。
        const a = splitmix64Next(0n);
        const b = splitmix64Next(0n);
        expect(a.value).toBe(b.value);
        expect(a.state).toBe(b.state);
    });

    it('advances the state by the golden-ratio increment', () => {
        // 状态加固定增量（按 64 位截断）。
        const r = splitmix64Next(0n);
        expect(r.state).toBe(0x9e3779b97f4a7c15n);
    });

    it('produces a value different from the state', () => {
        // 混合后的值不等于状态本身。
        const r = splitmix64Next(0n);
        expect(r.value).not.toBe(r.state);
    });

    it('stays within 64 bits', () => {
        // 结果必须在 u64 范围内。
        const r = splitmix64Next(0xffffffffffffffffn);
        expect(r.state <= 0xffffffffffffffffn).toBe(true);
        expect(r.value <= 0xffffffffffffffffn).toBe(true);
    });
});

/// 流登记表。
describe('RngRegistry', () => {
    it('derives three distinct streams from one master seed', () => {
        // 同一主种子派生三条流，初始状态互不相同。
        const reg = new RngRegistry();
        reg.setMasterSeed(12345n);
        const handles = [0, 1, 2].map((i) => reg.newStream(i));
        // 三个句柄都非零且互不相同。
        expect(new Set(handles).size).toBe(3);
        // 三条流的状态彼此不同。
        const states = handles.map((h) => reg.getState(h));
        expect(states[0]).not.toEqual(states[1]);
        expect(states[1]).not.toEqual(states[2]);
    });

    it('rejects out-of-range stream slots with 0', () => {
        // 槽位越界返回 0（调用方转 L3）。
        const reg = new RngRegistry();
        expect(reg.newStream(STREAM_COUNT)).toBe(0);
        expect(reg.newStream(99)).toBe(0);
    });

    it('gives the same sequence for the same master seed', () => {
        // 两个登记表、同一主种子、同一槽位 ⇒ 序列相同（回放承诺）。
        const a = new RngRegistry();
        const b = new RngRegistry();
        a.setMasterSeed(42n);
        b.setMasterSeed(42n);
        const ha = a.newStream(0);
        const hb = b.newStream(0);
        // 连续取 10 个 float 必须一致。
        for (let i = 0; i < 10; i++) {
            expect(a.nextFloat(ha)).toBe(b.nextFloat(hb));
        }
    });

    it('returns null for invalid handles', () => {
        // 无效句柄：所有取数入口返回 null。
        const reg = new RngRegistry();
        expect(reg.nextU32(999)).toBeNull();
        expect(reg.nextInt(999, 0, 1)).toBeNull();
        expect(reg.nextFloat(999)).toBeNull();
        expect(reg.getState(999)).toBeNull();
        expect(reg.setState(999, 0, 0)).toBe(false);
    });

    it('returns null for a reversed int range', () => {
        // hi < lo：拒绝，不自动交换。
        const reg = new RngRegistry();
        const h = reg.newStream(0);
        expect(reg.nextInt(h, 10, 5)).toBeNull();
    });

    it('keeps int results inside the inclusive range', () => {
        // int 是闭区间：结果必须落在 [lo, hi] 内。
        const reg = new RngRegistry();
        const h = reg.newStream(0);
        for (let i = 0; i < 200; i++) {
            const v = reg.nextInt(h, -3, 3);
            expect(v).not.toBeNull();
            expect(v! >= -3 && v! <= 3).toBe(true);
        }
    });

    it('keeps float results in [0, 1)', () => {
        // float 必须 < 1（不能出现 1.0）。
        const reg = new RngRegistry();
        const h = reg.newStream(0);
        for (let i = 0; i < 200; i++) {
            const v = reg.nextFloat(h)!;
            expect(v >= 0 && v < 1).toBe(true);
        }
    });

    it('round-trips state through getState/setState', () => {
        // 存状态 → 取几个数 → 恢复状态 → 再取：序列必须重放。
        const reg = new RngRegistry();
        const h = reg.newStream(1);
        const saved = reg.getState(h)!;
        const first = reg.nextU32(h);
        // 恢复状态。
        expect(reg.setState(h, saved.lo, saved.hi)).toBe(true);
        // 再取一次必须等于第一次。
        expect(reg.nextU32(h)).toBe(first);
    });

    it('invalidates old handles after reset', () => {
        // 重载时 reset：旧句柄查不到。
        const reg = new RngRegistry();
        const h = reg.newStream(0);
        reg.reset();
        expect(reg.nextFloat(h)).toBeNull();
        expect(reg.streamCount()).toBe(0);
    });

    it('never reuses handles after reset', () => {
        // id 不回收：重置后新句柄必须大于旧句柄。
        const reg = new RngRegistry();
        const h1 = reg.newStream(0);
        reg.reset();
        const h2 = reg.newStream(0);
        expect(h2).toBeGreaterThan(h1);
    });
});
