// =============================================================================
//  tests/platform-geometry.test.ts
//
//  平台几何的单元测试：显示器近似、全屏控制器、R24 的 L2 对齐（D113–D116）。
//
//  【测试什么】
//    · makeDisplayProvider：screen × DPR 的 bounds / workArea（输出像素）
//    · FullscreenController：请求成功、拒绝回退、Esc 回写、去重
//    · R24：换不同分派器 / 重复注册 ⇒ L2 且 pcall 成功、状态不变
// =============================================================================

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDisplayProvider } from '../src/platform/display';
import { FullscreenController } from '../src/platform/fullscreen';
import { boot, type ContentProvider } from '../src/boot/boot';
import { LuaState } from '../src/lua/state';
import { Engine } from '../src/engine/engine';
import { makeApiContext } from '../src/api/context';
import { openWag } from '../src/lua/bind';
import { installContainerApi } from '../src/api/container';
import { installLogApi } from '../src/api/log';
import { installFailApi } from '../src/api/fail';

/// 仓库根与 wasm 路径。
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const WASM_URI = path.join(ROOT, 'third_party', 'wasmoon-lua5.1', 'dist', 'liblua5.1.wasm');

/// 用 Node fs 读仓库内文件的提供者。
const fsProvider: ContentProvider = {
    async read(source: string): Promise<string> {
        // 读仓库根下的文件（UTF-8 文本）。
        return readFileSync(path.join(ROOT, source), 'utf8');
    },
};

/// 假的全屏宿主。
class FakeHost {
    /// 当前是否全屏。
    public fullscreen = false;
    /// request 的调用次数。
    public requests = 0;
    /// exit 的调用次数。
    public exits = 0;
    /// 下一次 request 是否失败。
    public failRequest = false;

    isFullscreen(): boolean {
        return this.fullscreen;
    }

    request(): Promise<void> {
        this.requests++;
        if (this.failRequest) {
            return Promise.reject(new Error('无用户手势'));
        }
        this.fullscreen = true;
        return Promise.resolve();
    }

    exit(): Promise<void> {
        this.exits++;
        this.fullscreen = false;
        return Promise.resolve();
    }
}

/// 收集日志。
describe('display approximation', () => {
    it('scales screen bounds and work area by DPR', () => {
        // 假 screen：1920×1080，可用区 1920×1040，DPR=2。
        const p = makeDisplayProvider(
            { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, availLeft: 0, availTop: 0 },
            2,
        );
        // bounds 按 DPR 放大。
        expect(p.bounds()).toEqual({ x: 0, y: 0, w: 3840, h: 2160 });
        // 工作区按 avail*。
        expect(p.workArea()).toEqual({ x: 0, y: 0, w: 3840, h: 2080 });
    });

    it('falls back to scale 1 and zero for missing avail offsets', () => {
        // DPR 非法 ⇒ 1；availLeft/Top 缺失 ⇒ 0。
        const p = makeDisplayProvider({ width: 100, height: 50, availWidth: 90, availHeight: 40 }, 0);
        expect(p.bounds()).toEqual({ x: 0, y: 0, w: 100, h: 50 });
        expect(p.workArea()).toEqual({ x: 0, y: 0, w: 90, h: 40 });
    });
});

describe('fullscreen controller', () => {
    it('requests fullscreen once per mode change', async () => {
        // 假宿主。
        const host = new FakeHost();
        // 日志。
        const logs: string[] = [];
        // 控制器。
        const ctl = new FullscreenController(host, (_level, message) => logs.push(message));
        // 请求 borderless。
        ctl.sync('borderless');
        // 同值重复：不再调平台。
        ctl.sync('borderless');
        // 等微任务。
        await Promise.resolve();
        // 只请求了一次。
        expect(host.requests).toBe(1);
        // 已应用模式。
        expect(ctl.appliedMode()).toBe('borderless');
        // 有成功日志。
        expect(logs.some((m) => m.includes('已进入'))).toBe(true);
    });

    it('reverts to none when the request is rejected', async () => {
        // 假宿主：请求会失败。
        const host = new FakeHost();
        host.failRequest = true;
        // 日志。
        const logs: string[] = [];
        // 控制器。
        const ctl = new FullscreenController(host, (level, message) => logs.push(`${level}:${message}`));
        // 请求 borderless。
        ctl.sync('borderless');
        // 等 Promise 拒绝处理。
        await Promise.resolve();
        await Promise.resolve();
        // 回退为 none。
        expect(ctl.appliedMode()).toBe('none');
        // 记了一条 L2。
        expect(logs.some((m) => m.startsWith('warn:'))).toBe(true);
    });

    it('reports the non-none mode when the user exits fullscreen externally', () => {
        // 假宿主。
        const host = new FakeHost();
        // 控制器。
        const ctl = new FullscreenController(host, () => undefined);
        // 进入 exclusive（浏览器里等价于 borderless）。
        ctl.sync('exclusive');
        // 用户按 Esc：平台报告已退出。
        const mode = ctl.onExternalChange(false);
        // 回写 none。
        expect(mode).toBe('none');
        // 已应用值同步。
        expect(ctl.appliedMode()).toBe('none');
        // 最近的非 none 模式记着 exclusive。
        expect(ctl.lastNonNoneMode()).toBe('exclusive');
    });
});

describe('R24 severity alignment', () => {
    it('logs L2 and keeps the dispatcher when replacing it without clearing', async () => {
        // 裸状态 + 容器 API。
        const st = await LuaState.create(WASM_URI);
        try {
            // 引擎与 API。
            const engine = new Engine();
            const api = makeApiContext(st, engine);
            openWag(api.luaCtx);
            installContainerApi(api);
            installLogApi(api);
            installFailApi(api);
            // 弹掉 wag 表。
            api.luaCtx.api.lua_settop(api.luaCtx.L, api.luaCtx.api.lua_gettop(api.luaCtx.L) - 1);
            // 换不同分派器：pcall 成功（L2），分派器不变。
            const r = st.lua.doStringSync(`
                wag.container.set_dispatcher(function() end)
                local ok = pcall(wag.container.set_dispatcher, function() end)
                return tostring(ok)
            `);
            // pcall 成功。
            expect(r).toBe('true');
            // 日志里有 L2。
            expect(engine.log.toText()).toContain('分派器已安装');
        } finally {
            // 关闭。
            st.close();
        }
    });

    it('logs L2 and keeps the registration on duplicate register_class', async () => {
        // 裸状态 + 容器 API。
        const st = await LuaState.create(WASM_URI);
        try {
            // 引擎与 API。
            const engine = new Engine();
            const api = makeApiContext(st, engine);
            openWag(api.luaCtx);
            installContainerApi(api);
            installLogApi(api);
            installFailApi(api);
            // 弹掉 wag 表。
            api.luaCtx.api.lua_settop(api.luaCtx.L, api.luaCtx.api.lua_gettop(api.luaCtx.L) - 1);
            // 重复注册：pcall 成功（L2），已有登记不变。
            const r = st.lua.doStringSync(`
                wag.container.set_dispatcher(function() end)
                wag.container.register_class(7, { frame = function() end })
                local ok = pcall(wag.container.register_class, 7, { del = function() end })
                return tostring(ok)
            `);
            // pcall 成功。
            expect(r).toBe('true');
            // 日志里有 L2。
            expect(engine.log.toText()).toContain('已注册（重复注册）');
        } finally {
            // 关闭。
            st.close();
        }
    });

    it('still raises L3 when register_class has no dispatcher', async () => {
        // 启动（引导脚本已装 Lumi 分派器；先清空）。
        const { lua } = await boot(WASM_URI, fsProvider);
        try {
            // 清空分派器后注册：L3。
            const r = lua.lua.doStringSync(`
                wag.container.set_dispatcher(nil)
                local ok = pcall(wag.container.register_class, 9, {})
                return tostring(ok)
            `);
            expect(r).toBe('false');
        } finally {
            // 关闭。
            lua.close();
        }
    });
});
