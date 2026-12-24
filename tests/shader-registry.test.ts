// =============================================================================
//  tests/shader-registry.test.ts
//
//  自定义着色器登记表（src/gfx/shader-registry.ts）的单元测试。
//
//  【测试什么】
//    · 句柄编码 `(代数 << 6) | (槽位 + 1)`：0 永远不是合法句柄
//    · 同名覆盖 / 卸载 ⇒ 代数 +1，旧句柄立即失效
//    · 槽位复用后代数继续递增（旧句柄不复活）
//    · 槽满 32 ⇒ 抛错
//    · 提交失败可回滚（不占槽）
//    · clear() 清空表并把所有旧句柄作废
// =============================================================================

import { describe, expect, it } from 'vitest';
import { SHADER_SLOT_CAPACITY, ShaderRegistry } from '../src/gfx/shader-registry';

describe('ShaderRegistry', () => {
    it('encodes handles as (gen << 6) | (slot + 1)', () => {
        // 新登记表。
        const reg = new ShaderRegistry<number, null>();
        // 第一个槽：gen=1、slot=0 ⇒ 1*64 + 1 = 65。
        const slot = reg.allocSlot();
        const h = reg.commit(slot, 'a', 1, 'src', null);
        expect(h).toBe(65);
        // 能解析回来。
        expect(reg.resolve(h)?.program).toBe(1);
        expect(reg.isValid(h)).toBe(true);
        // 0 永远不是合法句柄（内建变体的保留值）。
        expect(reg.isValid(0)).toBe(false);
        expect(reg.resolve(0)).toBeNull();
    });

    it('invalidates old handles on unload and does not revive them on reuse', () => {
        // 登记两个。
        const reg = new ShaderRegistry<number, null>();
        const s0 = reg.allocSlot();
        const h0 = reg.commit(s0, 'a', 10, 'src', null);
        // 卸载：返回旧程序，句柄立即失效。
        expect(reg.unloadByName('a')).toBe(10);
        expect(reg.isValid(h0)).toBe(false);
        // 再加载同名：复用槽位，但代数 +1 ⇒ 新句柄不同。
        const s1 = reg.allocSlot();
        expect(s1).toBe(s0);
        const h1 = reg.commit(s1, 'a', 20, 'src', null);
        expect(h1).not.toBe(h0);
        // 旧句柄仍然无效（不复活）。
        expect(reg.isValid(h0)).toBe(false);
        expect(reg.isValid(h1)).toBe(true);
        // 新句柄能解析到新程序。
        expect(reg.resolve(h1)?.program).toBe(20);
    });

    it('enforces the 32-slot capacity and allows rollback before commit', () => {
        // 填满容量。
        const reg = new ShaderRegistry<number, null>();
        for (let i = 0; i < SHADER_SLOT_CAPACITY; i++) {
            const s = reg.allocSlot();
            reg.commit(s, `s${i}`, i, 'src', null);
        }
        // 已满：再分配抛错（消息含容量）。
        expect(() => reg.allocSlot()).toThrow(/上限/);
        // 卸一个 ⇒ 又能分配（复用）。
        reg.unloadByName('s0');
        const s = reg.allocSlot();
        expect(s).toBe(0);
        // 回滚：刚分配的槽位还回去，数量不变。
        reg.abortSlot(s);
        expect(reg.slotCount()).toBe(SHADER_SLOT_CAPACITY);
        expect(reg.count()).toBe(SHADER_SLOT_CAPACITY - 1);
    });

    it('reports name lookup and counts', () => {
        // 空表。
        const reg = new ShaderRegistry<number, null>();
        expect(reg.lookup('nope')).toBeNull();
        expect(reg.count()).toBe(0);
        // 加一个。
        const s = reg.allocSlot();
        const h = reg.commit(s, 'bg', 7, 'src', null);
        expect(reg.lookup('bg')).toBe(h);
        expect(reg.count()).toBe(1);
        // 同名覆盖前调用方会先卸载；这里只测登记表本身。
        expect(reg.unloadByName('bg')).toBe(7);
        expect(reg.lookup('bg')).toBeNull();
        expect(reg.count()).toBe(0);
    });

    it('clear() invalidates every handle and returns the programs', () => {
        // 两个活动着色器。
        const reg = new ShaderRegistry<number, null>();
        const h0 = reg.commit(reg.allocSlot(), 'a', 1, 'src', null);
        const h1 = reg.commit(reg.allocSlot(), 'b', 2, 'src', null);
        // 清空。
        const progs = reg.clear();
        // 返回所有程序。
        expect(progs).toEqual([1, 2]);
        // 旧句柄全部失效。
        expect(reg.isValid(h0)).toBe(false);
        expect(reg.isValid(h1)).toBe(false);
        // 名字表清空，但槽位数保留（代数继续递增）。
        expect(reg.count()).toBe(0);
        expect(reg.slotCount()).toBe(2);
        // 复用槽位后得到的新句柄与旧的不同。
        const h2 = reg.commit(reg.allocSlot(), 'a', 3, 'src', null);
        expect(h2).not.toBe(h0);
        expect(h2).not.toBe(h1);
    });

    it('reports whether a slot is free before compiling', () => {
        // 空表：有可用槽。
        const reg = new ShaderRegistry<number, null>();
        expect(reg.hasFreeSlot()).toBe(true);
        // 填满容量。
        for (let i = 0; i < SHADER_SLOT_CAPACITY; i++) {
            reg.commit(reg.allocSlot(), `s${i}`, i, 'src', null);
        }
        // 满了。
        expect(reg.hasFreeSlot()).toBe(false);
        // 卸一个 ⇒ 又有可用槽（复用）。
        reg.unloadByName('s0');
        expect(reg.hasFreeSlot()).toBe(true);
    });

    it('iterates active slots only', () => {
        // 两个槽，卸一个。
        const reg = new ShaderRegistry<number, null>();
        reg.commit(reg.allocSlot(), 'a', 1, 'src', null);
        reg.commit(reg.allocSlot(), 'b', 2, 'src', null);
        reg.unloadByName('a');
        // 只应看到 b。
        const seen: string[] = [];
        reg.forEachActive((slot) => seen.push(slot.name));
        expect(seen).toEqual(['b']);
    });
});
