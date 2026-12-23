// =============================================================================
//  tests/lua-state.test.ts
//
//  Lua 状态封装与 bit 库的集成测试（Node 下跑 wasmoon）。
//
//  【测试什么】
//    · LuaState.create 能创建状态并装库
//    · debug 折中为只含 traceback
//    · os.execute / io.popen / package.loadlib 被封成报错
//    · bit 库可用
//    · 13 个钩子槽预置为空函数
//    · 脚本执行错误带 L3 前缀
//
//  【注意】wasmoon 的 doStringSync 只返回**第一个**返回值；
//    需要多值时用脚本拼成字符串，或分开查询。
// =============================================================================

import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LuaState, HOOK_NAMES } from '../src/lua/state';

/// wasm 的绝对路径（相对本测试文件定位仓库根）。
const here = path.dirname(fileURLToPath(import.meta.url));
const WASM_URI = path.join(here, '..', 'third_party', 'wasmoon-lua5.1', 'dist', 'liblua5.1.wasm');

/// 创建状态、跑测试、关闭。
async function withState(fn: (st: LuaState) => void): Promise<void> {
    // 创建状态。
    const st = await LuaState.create(WASM_URI);
    try {
        // 执行测试体。
        fn(st);
    } finally {
        // 无论成败都关闭。
        st.close();
    }
}

/// 跑一段脚本并返回单个值。
function run(st: LuaState, script: string): unknown {
    // doStringSync 只取第一个返回值。
    return st.lua.doStringSync(script);
}

describe('LuaState', () => {
    it('creates a state with the expected libraries', async () => {
        // 创建后检查几个库是否存在。
        await withState((st) => {
            // 拼成一个字符串：每个库的类型。
            const r = run(
                st,
                'return table.concat({ type(string), type(table), type(math), type(io), type(os), type(package) }, ",")',
            );
            // 六个库都是表。
            expect(r).toBe('table,table,table,table,table,table');
        });
    });

    it('keeps only debug.traceback', async () => {
        // debug 只剩 traceback。
        await withState((st) => {
            const r = run(st, 'return type(debug) .. "," .. type(debug.traceback) .. "," .. tostring(debug.getregistry)');
            expect(r).toBe('table,function,nil');
        });
    });

    it('seals unavailable functions into error functions', async () => {
        // os.execute / io.popen / package.loadlib 都抛错。
        await withState((st) => {
            const r = run(
                st,
                `local out = {}
                 for i, f in ipairs({ function() os.execute("x") end,
                                      function() io.popen("x") end,
                                      function() package.loadlib("a", "b") end }) do
                     local ok = pcall(f)
                     out[i] = tostring(ok)
                 end
                 return table.concat(out, ",")`,
            );
            // 三次调用都失败。
            expect(r).toBe('false,false,false');
        });
    });

    it('installs the bit library', async () => {
        // bit.band / bor / lshift 可用。
        await withState((st) => {
            const r = run(st, 'return bit.band(0xff, 0x0f) .. "," .. bit.bor(1, 2, 4) .. "," .. bit.lshift(1, 4)');
            expect(r).toBe('15,7,16');
        });
    });

    it('presets all 13 hook slots to noop functions', async () => {
        // wag.hook 下 13 个名字都是函数。
        await withState((st) => {
            // 逐个检查。
            for (const name of HOOK_NAMES) {
                const r = run(st, `return type(wag.hook.${name})`);
                expect(r).toBe('function');
            }
        });
    });

    it('wraps script errors with an L3 prefix', async () => {
        // 脚本语法错误要带 L3 前缀。
        await withState((st) => {
            // 直接调 doStringSync，错误应被包装。
            expect(() => st.doStringSync('this is not lua', 'bad.lua')).toThrow(/\[L3\] bad\.lua/);
        });
    });

    it('mounts files into MEMFS and runs them', async () => {
        // 挂载一个脚本文件并同步执行。
        await withState((st) => {
            st.mountFile('/game/test.lua', 'return 42');
            const r = st.lua.doFileSync('/game/test.lua');
            expect(r).toBe(42);
        });
    });
});
