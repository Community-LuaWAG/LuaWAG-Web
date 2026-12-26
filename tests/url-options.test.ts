// =============================================================================
//  tests/url-options.test.ts
//
//  URL 开关解析的单元测试（D96 / D117 / D120）。
//
//  【测试什么】
//    · diagnostics：`?diagnostics=1` / `true` 或 `#diagnostics`
//    · control：`?control=1` / `true`；默认关
//    · startNode：`?start_node=` / `?start-node=` 原样值；没有 ⇒ 空串
// =============================================================================

import { describe, expect, it } from 'vitest';
import { parseUrlOptions } from '../src/platform/url-options';

describe('parseUrlOptions', () => {
    it('defaults to everything off', () => {
        // 空查询：三项都是默认。
        expect(parseUrlOptions('', '')).toEqual({ diagnostics: false, control: false, startNode: '' });
    });

    it('parses diagnostics from query or hash', () => {
        // 查询参数。
        expect(parseUrlOptions('?diagnostics=1', '').diagnostics).toBe(true);
        // true 写法。
        expect(parseUrlOptions('?diagnostics=true', '').diagnostics).toBe(true);
        // 哈希写法（既有行为）。
        expect(parseUrlOptions('', '#diagnostics').diagnostics).toBe(true);
        // 其它值不算开。
        expect(parseUrlOptions('?diagnostics=0', '').diagnostics).toBe(false);
    });

    it('parses the control switch', () => {
        // 1 / true 开启。
        expect(parseUrlOptions('?control=1', '').control).toBe(true);
        expect(parseUrlOptions('?control=true', '').control).toBe(true);
        // 其它值不开。
        expect(parseUrlOptions('?control=0', '').control).toBe(false);
    });

    it('parses start node under both spellings, raw and undecoded-as-is', () => {
        // 下划线写法。
        expect(parseUrlOptions('?start_node=forest_01', '').startNode).toBe('forest_01');
        // 连字符写法。
        expect(parseUrlOptions('?start-node=forest_01', '').startNode).toBe('forest_01');
        // 空格与百分号编码按查询参数解码（原样交给脚本）。
        expect(parseUrlOptions('?start_node=forest%2001', '').startNode).toBe('forest 01');
        // 都没给 ⇒ 空串。
        expect(parseUrlOptions('', '').startNode).toBe('');
    });
});
