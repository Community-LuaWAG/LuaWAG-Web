// =============================================================================
//  src/lua/state.ts
//
//  Lua 运行时封装：创建状态、装标准库、环境封堵、钩子表、执行脚本。
//
//  【它负责什么】
//    · 创建 Lua 状态（wasmoon 的 Lua.create），关掉默认全量库装载
//    · 按 D18 的清单逐个装库（base/string/table/math/io/os/package）
//    · 装 bit 库（D19）、封 debug 只留 traceback（D20）、封死不可用函数（D21–D23）
//    · 预置 13 个钩子槽为空函数（步骤 0）
//    · 按路径执行脚本，错误带级别文本
//
//  【它不负责什么】
//    · 不实现 wag.* 的具体行为（那在 api/ 与各子系统）
//    · 不做启动编排（boot/ 负责）
//
//  【为什么用 luaApi 的栈 API 而不是 wasmoon 的 ctx 代理】
//    · 返回表必须是普通 Lua 表（D8）；ctx 代理会把它变成 LuaTable 对象
//    · 每次调用 ctx 都会新建 thread 并 pcall；逐对象回调不能走那条路
//    · 数组必须是 1 基（D9）；wasmoon 的 pushTable 对 JS 数组是 0 基
// =============================================================================

import { Lua, LuaApi, LuaType, LuaReturn } from '../../third_party/wasmoon-lua5.1/dist/index.mjs';
import { installBitLibrary } from './bit';
import { Severity } from '../error/error';

// -----------------------------------------------------------------------------
//  诊断钩子（D100）
// -----------------------------------------------------------------------------

/// 未捕获错误的诊断回调：`(级别, 位置, 文本)`。
export type UncaughtErrorRecorder = (level: 'raise' | 'warn', where: string, message: string) => void;

/// 当前钩子（null = 未注入）。
let uncaughtRecorder: UncaughtErrorRecorder | null = null;

/// 注入未捕获错误的诊断回调（boot 注入；未注入时什么都不做）。
export function setUncaughtErrorRecorder(fn: UncaughtErrorRecorder | null): void {
    // 保存。
    uncaughtRecorder = fn;
}

// -----------------------------------------------------------------------------
//  常量
// -----------------------------------------------------------------------------

/// 13 个钩子的名字（顺序即枚举顺序，不可改）。
export const HOOK_NAMES = [
    'on_game_init',
    'on_game_exit',
    'on_frame_ext',
    'on_frame_main',
    'on_frame_pause',
    'on_render_begin',
    'on_render_main',
    'on_render_pause',
    'on_render_ext',
    'on_render_end',
    'on_event',
    'on_focus_gain',
    'on_focus_lose',
] as const;

/// 钩子名类型。
export type HookName = (typeof HOOK_NAMES)[number];

/// 要装的标准库（D18；coroutine 随 base 带入）。
/// 另加 debug：先装完整 debug 再折中成只含 traceback（D20），
/// 否则 traceback 根本没有来源。
const STANDARD_LIBRARIES = ['base', 'string', 'table', 'math', 'io', 'os', 'package', 'debug'] as const;

// -----------------------------------------------------------------------------
//  Lua 状态封装
// -----------------------------------------------------------------------------

/// Lua 运行时封装。
export class LuaState {
    /// wasmoon 的 Lua 实例。
    public readonly lua: Lua;
    /// 底层 C API。
    public readonly api: LuaApi;
    /// 主状态地址（栈操作都针对它）。
    public readonly L: number;
    /// 是否已经关闭。
    private closed = false;

    /// 构造：持有 Lua 实例并缓存地址。
    private constructor(lua: Lua) {
        // 保存实例与 API。
        this.lua = lua;
        this.api = lua.luaApi;
        // 主状态地址：所有栈操作都针对全局状态。
        this.L = lua.global.address;
    }

    /// 创建并装配一个 Lua 状态。
    ///
    /// @param wasmUri liblua5.1.wasm 的地址（必须显式给，浏览器默认会去 unpkg 拉）
    static async create(wasmUri: string): Promise<LuaState> {
        // 关掉默认的全量库装载：debug 要折中，io/os 要封堵。
        const lua = await Lua.create({
            customWasmUri: wasmUri,
            openStandardLibs: false,
        });
        // 包装成 LuaState。
        const st = new LuaState(lua);
        // 按清单装库。
        st.installLibraries();
        // 装 bit 库。
        installBitLibrary(lua);
        // 环境封堵。
        st.sealEnvironment();
        // 预置钩子槽。
        st.installHookNoops();
        // 返回。
        return st;
    }

    /// 是否已关闭。
    isClosed(): boolean {
        // 记录关闭标志。
        return this.closed;
    }

    // -------------------------------------------------------------------------
    //  标准库
    // -------------------------------------------------------------------------

    /// 按清单逐个装库。
    ///
    /// 【为什么不用 luaL_openlibs】它会把完整的 debug 也装进来，
    ///   而 debug 要折中成只含 traceback。
    private installLibraries(): void {
        // 取 API 与状态地址。
        const api = this.api;
        const L = this.L;
        // 逐库安装：每库一个跳板函数。
        for (const name of STANDARD_LIBRARIES) {
            // 取对应的打开函数。
            const open = (api as unknown as Record<string, (l: number) => number>)[`luaopen_${name}`];
            // 生成 C 函数跳板：入参是 lua_State 指针。
            const ptr = api.module.addFunction((state: number) => {
                // 转发给对应的 luaopen_*。
                return open(state);
            }, 'ii');
            // 压 C 函数并调用（0 参 1 返回）。
            api.lua_pushcfunction(L, ptr);
            api.lua_call(L, 0, 1);
            // 弹掉返回值（模块表已由库自己设进全局）。
            api.lua_settop(L, api.lua_gettop(L) - 1);
        }
    }

    // -------------------------------------------------------------------------
    //  环境封堵
    // -------------------------------------------------------------------------

    /// 环境封堵：debug 只留 traceback；封死不可用函数。
    private sealEnvironment(): void {
        // 取 API 与状态地址。
        const api = this.api;
        const L = this.L;
        // ---- debug 折中：只留 traceback ----
        // 取全局 debug 表。
        api.lua_getglobal(L, 'debug');
        // 保存 traceback 字段（此时 debug 已被 luaopen_debug 装入）。
        api.lua_getfield(L, -1, 'traceback');
        // 新建一张表。
        api.lua_createtable(L, 0, 1);
        // 把 traceback 移到新表上方。
        api.lua_insert(L, -2);
        // 设进新表。
        api.lua_setfield(L, -2, 'traceback');
        // 设为全局 debug（替换旧表）。
        api.lua_setglobal(L, 'debug');
        // 弹掉栈上残留的旧 debug 表（global 已经取走新表，栈顶是旧表）。
        api.lua_settop(L, api.lua_gettop(L) - 1);
        // ---- package.loadlib 封成报错 ----
        this.sealFunction('package', 'loadlib', 'package.loadlib 在 Web 端不可用（WASM 无法加载 C 模块）');
        // ---- os.execute / io.popen 封成报错 ----
        this.sealFunction('os', 'execute', 'os.execute 在 Web 端不可用（浏览器无子进程）');
        this.sealFunction('io', 'popen', 'io.popen 在 Web 端不可用（浏览器无子进程）');
        // ---- os.exit 改成请求引擎退出 ----
        // 这里只装一个占位：真正的“请求引擎退出”由 boot/ 在装 wag 之后替换。
        // 占位直接报错，避免静默终止 WASM 运行时。
        this.sealFunction('os', 'exit', 'os.exit 已由引擎接管；请使用 wag.engine.exit()');
    }

    /// 把某个全局表里的函数替换为报错函数。
    ///
    /// 【为什么不是设成 nil】nil 会让 `package.loadlib` 之类的调用落到
    ///   “attempt to call a nil value”，指向不清；报错函数能给出原因。
    private sealFunction(table: string, field: string, message: string): void {
        // 取 API 与状态地址。
        const api = this.api;
        const L = this.L;
        // 生成报错函数指针。
        const ptr = api.module.addFunction((state: number) => {
            // 把错误消息压栈并抛出 Lua error。
            api.lua_pushstring(state, message);
            // lua_error 会抛出并终止当前调用（由外层 pcall 接住）。
            api.lua_error(state);
            // 不会到达。
            return 0;
        }, 'ii');
        // 取全局表。
        api.lua_getglobal(L, table);
        // 压报错函数。
        api.lua_pushcfunction(L, ptr);
        // 设到表里。
        api.lua_setfield(L, -2, field);
        // 弹掉表。
        api.lua_settop(L, api.lua_gettop(L) - 1);
    }

    // -------------------------------------------------------------------------
    //  钩子槽
    // -------------------------------------------------------------------------

    /// 预置 13 个钩子槽为空函数（步骤 0）。
    private installHookNoops(): void {
        // 取 API 与状态地址。
        const api = this.api;
        const L = this.L;
        // 取或建全局 wag 表。
        const t = api.lua_getglobal(L, 'wag');
        if (t !== LuaType.Table) {
            // 不是表：弹掉后新建。
            api.lua_settop(L, api.lua_gettop(L) - 1);
            api.lua_createtable(L, 0, 1);
            // 设为全局。
            api.lua_pushvalue(L, -1);
            api.lua_setglobal(L, 'wag');
        }
        // 新建 hook 子表。
        api.lua_createtable(L, 0, HOOK_NAMES.length);
        // 生成一个空函数指针（所有槽共用同一个实现即可）。
        const noop = api.module.addFunction(() => 0, 'ii');
        // 逐个槽写入空函数。
        for (const name of HOOK_NAMES) {
            // 压空函数。
            api.lua_pushcfunction(L, noop);
            // 设到 hook 表里。
            api.lua_setfield(L, -2, name);
        }
        // 把 hook 子表设到 wag 里。
        api.lua_setfield(L, -2, 'hook');
        // 弹掉 wag 表。
        api.lua_settop(L, api.lua_gettop(L) - 1);
    }

    // -------------------------------------------------------------------------
    //  执行脚本
    // -------------------------------------------------------------------------

    /// 执行一段脚本（同步，带 pcall）。
    ///
    /// 【返回】成功返回 undefined；失败抛出带错误文本的 Error。
    /// 【诊断（D100）】脚本自己没接住的 `[L3]` 在这里落盘（捕获点）。
    doStringSync(script: string, chunkName: string): void {
        // 用 wasmoon 的同步执行入口（内部走 pcall）。
        try {
            this.lua.doStringSync(script);
        } catch (e) {
            // 抛出的错误统一包装成带 chunk 名的文本。
            const msg = e instanceof Error ? e.message : String(e);
            // 诊断：捕获点落盘（未接住的 raise）。
            this.recordUncaught(chunkName, msg);
            throw new Error(`[L3] ${chunkName}: ${msg}`);
        }
    }

    /// 执行一个已挂载到 MEMFS 的脚本文件（同步）。
    doFileSync(path: string): void {
        // 用 wasmoon 的同步文件执行入口。
        try {
            this.lua.doFileSync(path);
        } catch (e) {
            // 抛出的错误统一包装成带路径的文本。
            const msg = e instanceof Error ? e.message : String(e);
            // 诊断：捕获点落盘。
            this.recordUncaught(path, msg);
            throw new Error(`[L3] ${path}: ${msg}`);
        }
    }

    /// 诊断：脚本未捕获的错误（D100）。
    ///
    /// 【规则】文本以 `[L3]` 开头 ⇒ `raise` 行；其余 ⇒ `warn` 行
    ///   （与原生 E11 的“L3 未捕获才写 raise，普通 Lua 报错写 warn”一致）。
    private recordUncaught(where: string, message: string): void {
        // 没有钩子：不记。
        if (uncaughtRecorder === null) {
            return;
        }
        // 分类。
        const level = message.startsWith('[L3]') ? 'raise' : 'warn';
        // 交给钩子。
        uncaughtRecorder(level, where, message);
    }

    /// 把一个字符串/字节内容挂进 MEMFS。
    mountFile(path: string, content: string | ArrayBufferView): void {
        // 转调 wasmoon 的挂载入口。
        this.lua.mountFile(path, content);
    }

    /// 关闭 Lua 状态。
    close(): void {
        // 只关一次。
        if (this.closed) {
            return;
        }
        // 置标志并关闭。
        this.closed = true;
        this.lua.global.close();
    }
}
