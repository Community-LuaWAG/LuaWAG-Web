// =============================================================================
//  tests/container.test.ts
//
//  容器池、句柄与碰撞几何的单元测试。
//
//  【测试什么】
//    · 53 位句柄的编解码往返
//    · 池分配 / 句柄失效 / 帧末回收（代号推进）
//    · dead 槽在帧末之前不算空位
//    · 侧表 swap-remove
//    · 碰撞几何的精确与保守情形
// =============================================================================

import { describe, expect, it } from 'vitest';
import {
    GEN_BITS,
    handleGen,
    handleIndex,
    handlePool,
    makeContainer,
    makeHandle,
    nextGen,
    POOL_CAPACITY,
} from '../src/container/container';
import { ContainerPoolSet, HandleFailure } from '../src/container/pool';
import { HitKind, hitOverlap, hitWorldAabb } from '../src/container/hit';

/// 句柄编码。
describe('handle encoding', () => {
    it('round-trips pool, index and generation', () => {
        // 取几个边界值做往返。
        const h = makeHandle(7, 1234, 56);
        expect(handlePool(h)).toBe(7);
        expect(handleIndex(h)).toBe(1234);
        expect(handleGen(h)).toBe(56);
    });

    it('fits in 53 bits', () => {
        // 最大句柄必须能被 Lua 的 double 精确表示。
        const h = makeHandle((1 << 12) - 1, (1 << 15) - 1, (1 << GEN_BITS) - 1);
        expect(h <= Number.MAX_SAFE_INTEGER).toBe(true);
    });

    it('advances generation but skips zero', () => {
        // 代号推进；越过上限时跳过 0。
        expect(nextGen(1)).toBe(2);
        expect(nextGen((1 << GEN_BITS) - 1)).toBe(1);
    });
});

/// 池。
describe('ContainerPoolSet', () => {
    it('allocates a handle in a fresh pool', () => {
        // 新池分配：句柄非零，池 id 为 0，下标为 0。
        const set = new ContainerPoolSet();
        const id = set.createPool('bullets');
        expect(id).toBe(0);
        const { handle } = set.allocate(id);
        expect(handle).not.toBe(0);
        expect(handlePool(handle)).toBe(0);
        expect(handleIndex(handle)).toBe(0);
    });

    it('allocates sequentially and reports counts', () => {
        // 连续分配三个：句柄下标递增。
        const set = new ContainerPoolSet();
        const id = set.createPool('p');
        const a = set.allocate(id).handle;
        const b = set.allocate(id).handle;
        const c = set.allocate(id).handle;
        expect(handleIndex(a)).toBe(0);
        expect(handleIndex(b)).toBe(1);
        expect(handleIndex(c)).toBe(2);
        // 计数：三个存活。
        expect(set.countObjects(id, undefined).live).toBe(3);
    });

    it('reports Dead for a killed handle before recycle and after', () => {
        // kill 之后、帧末回收之前：句柄是 Dead。
        const set = new ContainerPoolSet();
        const id = set.createPool('p');
        const h = set.allocate(id).handle;
        set.kill(h);
        expect(set.probe(h)).toBe(HandleFailure.Dead);
        // 帧末回收后槽位回空闲（state=0）⇒ 原生同样报 Dead（先看状态再看代号）。
        set.recycleDead();
        expect(set.probe(h)).toBe(HandleFailure.Dead);
        // 代号确实推进了：同下标的新句柄代号不同。
        const h2 = set.allocate(id).handle;
        expect(handleGen(h2)).not.toBe(handleGen(h));
    });

    it('does not reuse a dead slot before the frame ends', () => {
        // 帧内杀一个再建一个：新句柄不能复用已标记 dead 的槽。
        const set = new ContainerPoolSet();
        const id = set.createPool('p');
        const h1 = set.allocate(id).handle;
        set.kill(h1);
        // 再分配：必须拿到另一个下标。
        const h2 = set.allocate(id).handle;
        expect(handleIndex(h2)).not.toBe(handleIndex(h1));
    });

    it('recycles the slot after the frame and increments generation', () => {
        // 回收后：同一下标可再分配，但代号必须不同。
        const set = new ContainerPoolSet();
        const id = set.createPool('p');
        const h1 = set.allocate(id).handle;
        set.kill(h1);
        set.recycleDead();
        // 再分配一次（空闲表是栈，会先给出该槽）。
        const h2 = set.allocate(id).handle;
        // 同一个下标。
        expect(handleIndex(h2)).toBe(handleIndex(h1));
        // 代号不同。
        expect(handleGen(h2)).not.toBe(handleGen(h1));
    });

    it('records class and handle for del dispatch', () => {
        // 回收记录带 class id 与回收前的句柄。
        const set = new ContainerPoolSet();
        const id = set.createPool('p');
        const { container, handle } = set.allocate(id);
        container.classId = 42;
        set.kill(handle);
        set.recycleDead();
        const recs = set.recycledRecords();
        expect(recs.length).toBe(1);
        expect(recs[0].classId).toBe(42);
        expect(recs[0].handle).toBe(handle);
    });

    it('reports the failure reason for invalid handles', () => {
        // 0 → InvalidHandle；池不存在 → BadPool。
        const set = new ContainerPoolSet();
        set.createPool('p');
        expect(set.probe(0)).toBe(HandleFailure.InvalidHandle);
        expect(set.probe(makeHandle(99, 0, 1))).toBe(HandleFailure.BadPool);
    });

    it('tracks the renderable count', () => {
        // renderable = 存活 && visible && img。
        const set = new ContainerPoolSet();
        const id = set.createPool('p');
        const a = set.allocate(id).container;
        a.img = 1;
        // 默认 visible=1、img=0 ⇒ 不可渲染。
        set.allocate(id);
        expect(set.countObjects(id, undefined).renderable).toBe(1);
    });

    it('finds colliding pairs between groups', () => {
        // 两个 group=1 的矩形互相重叠 ⇒ 命中一对。
        const set = new ContainerPoolSet();
        const id = set.createPool('p');
        const a = set.allocate(id).container;
        const b = set.allocate(id).container;
        // 两者都在 group=1、collides=1、中心重合。
        a.group = 1;
        a.collides = 1;
        b.group = 1;
        b.collides = 1;
        // 向侧表写判定（下标 0 与 1，对应上面的两次分配）。
        const side = set.pool(id).sideTable();
        side.add(0, { container: 0, kind: HitKind.Rect, a: 10, b: 10, ox: 0, oy: 0 });
        side.add(1, { container: 1, kind: HitKind.Rect, a: 10, b: 10, ox: 0, oy: 0 });
        // 检查命中。
        const hits = set.checkGroups(1, 1);
        expect(hits.length).toBe(1);
    });
});

/// 碰撞几何。
describe('hit geometry', () => {
    it('detects point inside a circle', () => {
        // 点在圆内。
        const circle = { container: 0, kind: HitKind.Ellipse, a: 5, b: 5, ox: 0, oy: 0 };
        const point = { container: 0, kind: HitKind.Point, a: 0, b: 0, ox: 0, oy: 0 };
        expect(hitOverlap(circle, 0, 0, 0, point, 3, 0, 0)).toBe(true);
        expect(hitOverlap(circle, 0, 0, 0, point, 6, 0, 0)).toBe(false);
    });

    it('detects two overlapping rectangles', () => {
        // 两个 10x10 矩形，中心相距 5 ⇒ 重叠；相距 20 ⇒ 不重叠。
        const rect = { container: 0, kind: HitKind.Rect, a: 10, b: 10, ox: 0, oy: 0 };
        expect(hitOverlap(rect, 0, 0, 0, rect, 5, 0, 0)).toBe(true);
        expect(hitOverlap(rect, 0, 0, 0, rect, 20, 0, 0)).toBe(false);
    });

    it('computes the world AABB of a rotated rectangle', () => {
        // 10x20 矩形旋转 45°：AABB 半宽 = (|10·cos45| + |20·sin45|)/2。
        const rect = { container: 0, kind: HitKind.Rect, a: 10, b: 20, ox: 0, oy: 0 };
        const box = hitWorldAabb(rect, 0, 0, Math.PI / 4);
        const expected = (10 * Math.cos(Math.PI / 4) + 20 * Math.sin(Math.PI / 4)) / 2;
        expect(box.maxX).toBeCloseTo(expected, 5);
        expect(box.minX).toBeCloseTo(-expected, 5);
    });

    it('keeps the native square shortcut (no trig for squares)', () => {
        // 原生对正方形跳过三角函数：AABB 直接取半边长（与旋转无关）。
        const rect = { container: 0, kind: HitKind.Rect, a: 10, b: 10, ox: 0, oy: 0 };
        const box = hitWorldAabb(rect, 0, 0, Math.PI / 4);
        expect(box.maxX).toBeCloseTo(5, 5);
    });

    it('applies the local offset after rotation', () => {
        // ox/oy 是局部偏移：旋转 90° 后，偏移 (1,0) 应转到 (0,1)。
        const rect = { container: 0, kind: HitKind.Rect, a: 2, b: 2, ox: 1, oy: 0 };
        // 中心在 (0,0)，旋转 90°。
        const box = hitWorldAabb(rect, 0, 0, Math.PI / 2);
        // 中心应移到 (0,1) 附近。
        expect((box.minX + box.maxX) / 2).toBeCloseTo(0, 5);
        expect((box.minY + box.maxY) / 2).toBeCloseTo(1, 5);
    });
});

/// 默认容器字段。
describe('makeContainer', () => {
    it('uses the documented defaults', () => {
        // sx/sy 为 1，颜色白，可见。
        const c = makeContainer();
        expect(c.sx).toBe(1);
        expect(c.sy).toBe(1);
        expect(c.rgba).toBe(0xffffffff);
        expect(c.visible).toBe(1);
        expect(c.img).toBe(0);
    });
});

/// 容量常量。
describe('pool constants', () => {
    it('keeps the fixed capacity', () => {
        // 每池容量固定 32767。
        expect(POOL_CAPACITY).toBe(32767);
    });
});
