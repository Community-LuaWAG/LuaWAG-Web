// =============================================================================
//  tests/image-registry.test.ts
//
//  图片注册表（纯逻辑）的单元测试。
//
//  【测试什么】
//    · 句柄编码：低 21 位槽位、高 43 位代数
//    · 同名覆盖 / 卸载 ⇒ 旧句柄立即失效（代数 +1）
//    · 槽位复用后代数不重置（旧句柄不复活）
//    · 帧表：默认 1 帧、越界 / 空表 / 超 65535 / 越出纹理都抛错
//    · 锚点：默认 (0,0)、可设任意有限值、失效句柄抛错
//    · 保留名（`__` 前缀）识别
// =============================================================================

import { describe, expect, it } from 'vitest';
import { ImageRegistry } from '../src/image/image-registry';

/// 建一个带一张图的小注册表。
function withImage(): { reg: ImageRegistry<number>; handle: number } {
    // 建注册表。
    const reg = new ImageRegistry<number>();
    // 分配并提交。
    const slot = reg.allocSlot();
    const handle = reg.commit(slot, 'hero', 64, 32, 1, 'nearest');
    return { reg, handle };
}

describe('ImageRegistry', () => {
    it('encodes handle as gen<<21 | slot', () => {
        const { reg, handle } = withImage();
        // 槽位 0、代数 1 ⇒ 1 << 21 = 2097152。
        expect(handle).toBe(2097152);
        // 能解析回同一槽位。
        expect(reg.resolve(handle)?.name).toBe('hero');
    });

    it('invalidates old handle on same-name overwrite', () => {
        const { reg, handle } = withImage();
        // 同名覆盖：卸载旧图，再分配提交。
        reg.unloadByName('hero');
        const slot = reg.allocSlot();
        const handle2 = reg.commit(slot, 'hero', 16, 16, 2, 'nearest');
        // 旧句柄失效、新句柄有效。
        expect(reg.resolve(handle)).toBeNull();
        expect(reg.resolve(handle2)?.name).toBe('hero');
        // 复用同一槽位 ⇒ 代数 +1。
        expect(Math.floor(handle2 / 2097152)).toBe(2);
    });

    it('unload is idempotent and returns the texture', () => {
        const { reg, handle } = withImage();
        // 第一次卸载返回纹理。
        expect(reg.unloadByName('hero')).toBe(1);
        // 第二次卸载没有东西。
        expect(reg.unloadByName('hero')).toBeNull();
        // 句柄已失效。
        expect(reg.resolve(handle)).toBeNull();
        // 按句柄再卸载也是幂等。
        expect(reg.unloadHandle(handle)).toBeNull();
    });

    it('lookup returns null when missing', () => {
        const { reg } = withImage();
        // 不存在的名字。
        expect(reg.lookup('nope')).toBeNull();
        // 存在的名字返回句柄。
        expect(reg.lookup('hero')).not.toBeNull();
    });

    it('size returns null for a stale handle', () => {
        const { reg, handle } = withImage();
        // 有效时返回尺寸。
        expect(reg.size(handle)).toEqual({ w: 64, h: 32 });
        // 卸载后返回 null。
        reg.unloadHandle(handle);
        expect(reg.size(handle)).toBeNull();
    });

    it('frames default to one and reject out-of-range', () => {
        const { reg, handle } = withImage();
        // 默认 1 帧，第 0 帧是整张图。
        expect(reg.frameCount(handle)).toBe(1);
        expect(reg.frameRect(handle, 0)).toEqual({ x: 0, y: 0, w: 64, h: 32 });
        // 第 1 帧越界。
        expect(reg.frameRect(handle, 1)).toBeNull();
        // 挂两帧。
        reg.defineFrames(handle, [
            { x: 0, y: 0, w: 32, h: 32 },
            { x: 32, y: 0, w: 32, h: 32 },
        ]);
        expect(reg.frameCount(handle)).toBe(2);
        expect(reg.frameRect(handle, 1)).toEqual({ x: 32, y: 0, w: 32, h: 32 });
        // 第 2 帧越界。
        expect(reg.frameRect(handle, 2)).toBeNull();
    });

    it('defineFrames rejects empty, oversize and out-of-texture rects', () => {
        const { reg, handle } = withImage();
        // 空表。
        expect(() => reg.defineFrames(handle, [])).toThrow(/为空/);
        // 越出纹理。
        expect(() => reg.defineFrames(handle, [{ x: 50, y: 0, w: 32, h: 32 }])).toThrow(/越出纹理/);
        // 宽为 0。
        expect(() => reg.defineFrames(handle, [{ x: 0, y: 0, w: 0, h: 8 }])).toThrow(/宽高必须为正/);
        // 超 65535 帧。
        const many = Array.from({ length: 65536 }, () => ({ x: 0, y: 0, w: 1, h: 1 }));
        expect(() => reg.defineFrames(handle, many)).toThrow(/65535/);
    });

    it('anchor defaults to (0,0) and can be set to any finite value', () => {
        const { reg, handle } = withImage();
        // 默认左上。
        expect(reg.anchor(handle)).toEqual({ ax: 0, ay: 0 });
        // 设中心。
        reg.setAnchor(handle, 0.5, 0.5);
        expect(reg.anchor(handle)).toEqual({ ax: 0.5, ay: 0.5 });
        // 允许 0..1 之外。
        reg.setAnchor(handle, 1.5, -0.25);
        expect(reg.anchor(handle)).toEqual({ ax: 1.5, ay: -0.25 });
        // 失效句柄抛错 / 返回 null。
        reg.unloadHandle(handle);
        expect(() => reg.setAnchor(handle, 0, 0)).toThrow(/失效/);
        expect(reg.anchor(handle)).toBeNull();
    });

    it('reserved names start with double underscore', () => {
        expect(ImageRegistry.isReservedName('__font:ui:p0')).toBe(true);
        expect(ImageRegistry.isReservedName('_one')).toBe(false);
        expect(ImageRegistry.isReservedName('hero')).toBe(false);
    });

    it('capacity is enforced', () => {
        const reg = new ImageRegistry<number>();
        // 填满 1024 个槽位。
        for (let i = 0; i < 1024; i++) {
            const slot = reg.allocSlot();
            reg.commit(slot, `img${i}`, 1, 1, i, 'nearest');
        }
        // 第 1025 个分配失败。
        expect(() => reg.allocSlot()).toThrow(/已满/);
        // 卸载一个后又能分配（复用槽位）。
        reg.unloadByName('img0');
        expect(() => reg.allocSlot()).not.toThrow();
    });

    it('keeps the CPU pixel copy and iterates active slots', () => {
        const reg = new ImageRegistry<number>();
        // 提交一张带 CPU 副本的图。
        const pixels = new Uint8Array(4 * 4 * 4);
        pixels[0] = 7;
        const slot = reg.allocSlot();
        const handle = reg.commit(slot, 'hero', 4, 4, 1, 'linear', pixels);
        // 副本被保存（不是同一引用也没关系，内容相同）。
        const s = reg.resolve(handle);
        expect(s?.pixels).not.toBeNull();
        expect(s?.pixels?.[0]).toBe(7);
        // 遍历只看到活动槽位。
        const seen: string[] = [];
        reg.forEachActive((slot2) => seen.push(slot2.name));
        expect(seen).toEqual(['hero']);
        // 卸载后副本被清掉、遍历为空。
        reg.unloadHandle(handle);
        expect(reg.forEachActive(() => {})).toBeUndefined();
        const seen2: string[] = [];
        reg.forEachActive((slot2) => seen2.push(slot2.name));
        expect(seen2).toEqual([]);
    });

    it('accepts a null texture while the context is lost', () => {
        const reg = new ImageRegistry<number>();
        // 上下文丢失期间登记：tex 可以为 null（D95）。
        const slot = reg.allocSlot();
        const handle = reg.commit(slot, 'hero', 4, 4, null, 'nearest', new Uint8Array(4 * 4 * 4));
        // 句柄有效、尺寸可查。
        expect(reg.resolve(handle)?.name).toBe('hero');
        expect(reg.size(handle)).toEqual({ w: 4, h: 4 });
        expect(reg.resolve(handle)?.tex).toBeNull();
    });
});
