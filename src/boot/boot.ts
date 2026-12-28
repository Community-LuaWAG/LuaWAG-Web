// =============================================================================
//  src/boot/boot.ts
//
//  启动编排：创建 Lua 状态 → 挂载 content 到 MEMFS → 装 wag.* →
//  设置 install_root 与 package.path → 运行引导脚本。
//
//  【为什么启动是异步的（D12）】
//    Lua.create 本身是异步的（wasm 加载）；进入帧循环之后，引擎到 Lua 的
//    调用全部同步。
//
//  【模型 A（D16）】
//    启动时把**文件字节**预载进 MEMFS，不预解码；脚本调用 load 时再解码。
//    本文件只负责把字节挂进去。
//
//  【为什么内容挂到 /game】
//    虚拟根 /game 是 wag.install_root 的返回值；content/Luminosa/... 映射为
//    /game/Luminosa/...，与原生目录结构一致。
// =============================================================================

import { LuaState } from '../lua/state';
import { Engine } from '../engine/engine';
import type { ApiContext } from '../api/context';
import { makeApiContext } from '../api/context';
import { PRELOAD_ENTRIES } from '../generated/preload-manifest';
import { installLogApi } from '../api/log';
import { installEngineApi } from '../api/engine';
import { installTimeApi } from '../api/time';
import { installSpaceApi } from '../api/space';
import { installFsApi } from '../api/fs';
import { installBootApi } from '../api/boot';
import { installFailApi } from '../api/fail';
import { installDrawApi } from '../api/draw';
import { installInputApi } from '../api/input';
import { installRngApi } from '../api/rng';
import { installContainerApi } from '../api/container';
import { installCollideApi } from '../api/collide';
import { installAudioApi } from '../api/audio';
import { installImageApi } from '../api/image';
import { installFontApi } from '../api/font';
import { OggDecoder } from '../audio/ogg';
import { ImageDecoder } from '../image/image-decoder';
import { FontDecoder } from '../text/font-decoder';
import { FontLibrary } from '../text/font';
import { openWag } from '../lua/bind';
import type { Renderer } from '../gfx/renderer';
import { DEFAULT_SESSION_INFO, levelName } from '../diagnostics/diagnostics';
import { MemFsDiagnosticSink } from '../diagnostics/memfs-sink';
import type { MemFsLike } from '../diagnostics/memfs-sink';
import { setDiagnosticRecorder, subjectOf } from '../error/error';
import { setFatalHandler } from '../error/error';
import type { DisplayProvider } from '../platform/display';
import { setUncaughtErrorRecorder } from '../lua/state';
import { ControlChannel } from '../control/control';
import { makeControlFs } from '../control/memfs-fs';
import type { ControlMemFs } from '../control/memfs-fs';
import { installArgvApi } from '../api/argv';
import { installControlApi } from '../api/control';
import { installToyApi } from '../api/toy';
import { ToyBridge } from '../toy/bridge';
import type { ToySdkLike } from '../toy/sdk';
import { FileTransfer } from '../platform/file-transfer';
import type { FileHost } from '../platform/file-transfer';

/// 虚拟安装根。
export const INSTALL_ROOT = '/game';

/// 内容提供者：把仓库里的路径变成文件内容。
///
/// 【为什么注入】Node 测试用 fs 读，浏览器用构建期导入；boot 不关心来源。
/// 【为什么允许二进制】模型 A（D16）挂的是文件字节，不解码；音频素材
///   （.wav / .ogg）是二进制，不能按文本读。
export interface ContentProvider {
    /// 取一个文件的内容（相对仓库根的路径，例如 `content/Luminosa/WagLib/init.lua`）。
    read(sourcePath: string): Promise<string | Uint8Array>;
}

/// 启动结果。
export interface BootResult {
    /// Lua 状态。
    lua: LuaState;
    /// 引擎门面。
    engine: Engine;
    /// 绑定上下文。
    api: ApiContext;
}

/// 同步解码器的模块地址（全部可选；不给则对应资源加载报 L3）。
///
/// 【为什么合成一个对象】三类解码器都是“启动时 await、此后同步”的同一种
///   形态（D69）；分开传位置参数会让调用点变成一长串 undefined。
export interface BootDecoders {
    /// OGG 解码器模块地址（stb_vorbis）。
    ogg?: string;
    /// 图片解码器模块地址（stb_image）。
    image?: string;
    /// 字体栅格化模块地址（stb_truetype）。
    font?: string;
}

/// 启动选项：解码器地址 + 可选的已建渲染器。
///
/// 【为什么渲染器要提前注入】`on_game_init`（步骤 5.7）在 `boot()` 内部执行，
///   而工程通常在那里 `wag.image.load_from_file` / `wag.font.load_ttf`。
///   若渲染器要等 `boot()` 返回后才建，这些调用会报“渲染器尚未创建”。
///   ⇒ 浏览器入口先建渲染器，再把它交给 boot；Node 测试不传（保持 null）。
export interface BootOptions extends BootDecoders {
    /// 已创建的渲染器（可选；浏览器入口传）。
    renderer?: Renderer;
    /// 是否开启诊断 JSONL 导出（D96；默认关）。
    ///
    /// 【为什么是启动期选项】与原生 `--diagnostics` 一样是“本次运行的性质”：
    ///   开一半的导出比没有更误导（原生 diagnostics.hpp 的原话）。
    diagnostics?: boolean;
    /// 显示器信息提供者（D115；浏览器入口传 screen 近似值）。
    display?: DisplayProvider;
    /// `--start-node` 的原样字符串（D117；浏览器入口从 URL 读；默认空）。
    startNode?: string;
    /// 是否开启控制通道（D120；浏览器入口 `?control=1`；默认关）。
    ///
    /// 【为什么默认关】与原生 `--control` 没给时同一判据：一个字节也不读写。
    control?: boolean;
    /// Toy SDK（D137–D145；浏览器 Toy 构建传 `window.toy`；普通构建与 Node 测试不传）。
    ///
    /// 【为什么从这里注入】桥要拿 SDK 与引擎日志；SDK 的等待在入口层做（D140），
    ///   boot 只接收“已经就绪的 SDK”或 null。
    toy?: ToySdkLike | null;
    /// 文件存取宿主（D146–D152；浏览器入口传 `BrowserFileHost`；Node 测试不传）。
    ///
    /// 【为什么从这里注入】`FileTransfer` 不碰 DOM；真正的下载 / 选择框由入口层
    ///   提供的宿主完成。不传 ⇒ 桥给出 unsupported / 无操作（D149）。
    fileHost?: FileHost | null;
}

/// 启动引擎：建状态、装 API、挂内容、跑引导脚本。
///
/// @param wasmUri liblua5.1.wasm 的地址
/// @param provider 内容提供者
/// @param options 解码器地址与可选渲染器
export async function boot(wasmUri: string, provider: ContentProvider, options?: BootOptions): Promise<BootResult> {
    // 1) 创建 Lua 状态（已装标准库、封堵、钩子槽）。
    const lua = await LuaState.create(wasmUri);
    // 2) 创建引擎门面。
    const engine = new Engine();
    // 2.1) 有渲染器就提前注入（见 BootOptions 的说明）。
    if (options?.renderer !== undefined) {
        engine.renderer = options.renderer;
    }
    // 2.2) 错误架构的诊断钩子（D100）：failBoundary / failInternal 抛错前写一行。
    //
    // 【为什么钩子可以先挂】诊断导出器默认关闭，钩子里的 writeError 在
    //   关闭时是空操作；真正开启在挂完内容之后（见 4.5）。
    setDiagnosticRecorder((value, level) => {
        // 只有开启时才写（writeError 内部也会判开关）。
        engine.diagnostics.writeError(
            {
                level: levelName(level),
                cls: value.cls ?? 'script_error',
                where: value.where ?? '',
                got: value.got ?? '',
                want: value.want ?? '',
                sentence: subjectOf(value),
                file: null,
                line: null,
            },
            Date.now(),
        );
    });
    // 2.3) 未捕获错误的诊断钩子（D100）：LuaState.doStringSync/doFileSync 的捕获点。
    setUncaughtErrorRecorder((level, where, message) =>
        engine.diagnostics.writeError(
            {
                level,
                cls: level === 'raise' ? 'boundary_validation' : 'script_error',
                where,
                got: '',
                want: '',
                sentence: message,
                file: null,
                line: null,
            },
            Date.now(),
        ),
    );
    // 2.4) 致命错误回调（D106）：L4 一律标记引擎致命，主循环据此停 rAF。
    //
    // 【为什么在 boot 里挂】`failInternal` 在容器层 / 绑定层都可能触发，那里
    //   拿不到引擎；用与诊断钩子同型的模块级回调，把“停循环”交给引擎状态机。
    //   【第一个为准】状态机自己保证不覆盖第一个文本，这里只负责转发与记日志。
    setFatalHandler((value, level) => {
        // 记一条 L4 日志（控制台 + 环形缓冲；与 wag.fail{level=4} 同一个出口）。
        engine.log.terminate('engine', subjectOf(value), Date.now());
        // 标记致命（文本带级别前缀，与其它 L4 文本一致）。
        engine.state.requestFatal(`[L${level}] ${subjectOf(value)}`);
    });
    // 2.5) 有解码器地址就异步初始化（D12：异步只发生在 JS 编排层）。
    if (options?.ogg !== undefined) {
        engine.ogg = await OggDecoder.create(options.ogg);
    }
    // 2.6) 图片解码器。
    if (options?.image !== undefined) {
        engine.imageDecoder = await ImageDecoder.create(options.image);
    }
    // 2.7) 字体库（栅格化器 + 图集页后端）。
    if (options?.font !== undefined) {
        const fontDecoder = await FontDecoder.create(options.font);
        engine.fonts = new FontLibrary(fontDecoder);
    }
    // 2.8) 字体图集页的图像后端：有渲染器就立刻接上（否则 on_game_init 里的
    //   font.load_ttf 会报“字体库还没接上渲染器”）。
    if (options?.renderer !== undefined) {
        engine.fonts?.attach(options.renderer);
    }
    // 3) 构造绑定上下文。
    const api = makeApiContext(lua, engine, options?.display);
    // 4) 把内容字节挂进 MEMFS（模型 A：只挂字节，不解码）。
    for (const entry of PRELOAD_ENTRIES) {
        // 读内容（文本或二进制）。
        const content = await provider.read(entry.source);
        // 挂到虚拟根下（mountFile 同时接受字符串与 ArrayBufferView）。
        lua.mountFile(`${INSTALL_ROOT}/${entry.virtual}`, content);
    }
    // 4.5) 诊断导出（D96 / D99）：在挂完内容之后开启。
    //
    // 【为什么必须在挂内容之后】MEMFS 的 `/game` 目录是挂第一个文件时由
    //   wasmoon 顺带建出来的；在那之前 mkdir('/game/debug') 会因父目录不存在
    //   而失败（实测：boot 抛 No such file or directory）。
    if (options?.diagnostics === true) {
        // 取 wasmoon 的 FS。
        const fs = (lua.api.module as unknown as { FS: MemFsLike }).FS;
        // 挂 sink。
        engine.diagnostics.setSink(new MemFsDiagnosticSink(fs, INSTALL_ROOT));
        // 开启会话（写 session.json）。
        engine.diagnostics.beginSession(DEFAULT_SESSION_INFO, 0, Date.now());
    }
    // 4.6) 控制通道（D117–D121）：在挂完内容之后建（`/game` 已存在）。
    //
    // 【为什么总是建通道对象】`wag.argv.start_node()` 不依赖开关（`--start-node`
    //   与 `--control` 互不要求）；通道对象持有 start_node 原样值。
    //   【关闭时】目录传空串 ⇒ 一个字节也不读写（D120 判据）。
    {
        // 取 wasmoon 的 FS。
        const fs = (lua.api.module as unknown as { FS: ControlMemFs }).FS;
        // 建通道（L2 走引擎日志的 control 类；L1 也走 control 类，与原生同名）。
        engine.control = new ControlChannel(
            makeControlFs(fs),
            (message) => engine.log.warn('control', message, Date.now()),
            (message) => engine.log.record('control', message, Date.now()),
        );
        // 配置：`?control=1` 才给目录；start_node 总是记录。
        engine.control.configure(
            options?.control === true ? `${INSTALL_ROOT}/control` : '',
            options?.startNode ?? '',
            INSTALL_ROOT,
        );
    }
    // 4.7) Toy 桥（D137–D145）：两种构建都建（非 Toy 传 null，桥自己给出 stub 行为）。
    //
    // 【为什么总是建桥】D144：非 Toy 构建下 `wag.toy` 表仍注册、请求一律
    //   unsupported；脚本不需要写两套分支。
    engine.toy = new ToyBridge(options?.toy ?? null, {
        // 队列满时记一条 L2（走引擎日志的 toy 类）。
        log: (message) => engine.log.warn('toy', message, Date.now()),
    });
    // 4.8) 文件存取桥（D146–D152）：两种构建都建（无宿主 ⇒ stub 行为）。
    //
    // 【为什么总是建桥】D149：`wag.fs` 表在 Node / 非浏览器下仍存在，
    //   `pick()` 得到 unsupported；脚本不需要写两套分支。
    engine.file = new FileTransfer(options?.fileHost ?? null, {
        // 队列满 / 下载失败时记一条 L2（走引擎日志的 fs 类）。
        log: (message) => engine.log.warn('fs', message, Date.now()),
    });
    // 5) 在全局 wag 表上注册所有 API。
    openWag(api.luaCtx);
    // 按分组注册。
    installEngineApi(api);
    installTimeApi(api);
    installLogApi(api);
    installSpaceApi(api);
    installFsApi(api);
    installBootApi(api);
    installFailApi(api);
    installDrawApi(api);
    installInputApi(api);
    installRngApi(api);
    installContainerApi(api);
    installCollideApi(api);
    installAudioApi(api);
    installImageApi(api);
    installFontApi(api);
    installArgvApi(api);
    installControlApi(api);
    installToyApi(api);
    // 弹掉 wag 表（openWag 留了一张在栈顶）。
    api.luaCtx.api.lua_settop(api.luaCtx.L, api.luaCtx.api.lua_gettop(api.luaCtx.L) - 1);
    // 6) 发布 install_root。
    publishInstallRoot(api);
    // 6.5) `os.exit` 等价于 `wag.engine.exit()`（D23 / D110）。
    //
    // 【为什么在这里】`LuaState.create` 时 `wag` 还不存在；D23 要求它请求退出，
    //   只能在装完 `wag.*` 之后替换。
    replaceOsExit(api);
    // 7) 设置 package.path（前置虚拟根）。
    setupPackagePath(api);
    // 8) 运行引导脚本。
    lua.doFileSync(`${INSTALL_ROOT}/Luminosa/WagLib/init.lua`);
    // 返回结果。
    return { lua, engine, api };
}

/// 把 install_root 写进 wag 表。
function publishInstallRoot(api: ApiContext): void {
    // 取 Lua 上下文。
    const lc = api.luaCtx;
    // 取全局 wag（栈顶 +1）。
    lc.api.lua_getglobal(lc.L, 'wag');
    // 压字符串。
    lc.api.lua_pushstring(lc.L, INSTALL_ROOT);
    // 设字段。
    lc.api.lua_setfield(lc.L, -2, 'install_root');
    // 弹掉 wag。
    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
}

/// 设置 package.path：前置 `<root>/Luminosa/?.lua` 与 `<root>/Luminosa/?/init.lua`。
function setupPackagePath(api: ApiContext): void {
    // 取 Lua 上下文（与 publishInstallRoot 同型）。
    const lc = api.luaCtx;
    // 用 Lua 代码拼接（与原生一致：读当前值再前置）。
    const code =
        `package.path = [=[${INSTALL_ROOT}/Luminosa/?.lua;${INSTALL_ROOT}/Luminosa/?/init.lua]=] .. ';' .. package.path`;
    // 执行（同步；失败抛错）。
    api.lua.doStringSync(code, 'package.path');
}

/// 把 `os.exit` 替换成请求退出（D23 / D110）。
///
/// 【为什么是请求而不是终止】浏览器里没有可终止的进程；`os.exit` 若真的结束
///   WASM 运行时，会绕过 `on_game_exit` 与帧末退出序列（D23 的原话）。
///   所以它等价于 `wag.engine.exit()`：置退出请求，帧末生效。
function replaceOsExit(api: ApiContext): void {
    // 用 Lua 代码包一层：保留 `os.exit` 的“接受一个参数”形状。
    //
    // 【为什么用 Lua 闭包而不是 C 函数】`os.exit` 允许 0 或 1 个参数（退出码）；
    //   用 Lua 包装最自然，也不必处理 C 函数的参数个数。
    api.lua.doStringSync(
        `
        local real_exit = os.exit
        os.exit = function(code)
            -- 请求引擎退出（帧末生效）；退出码在 Web 端没有意义，忽略。
            wag.engine.exit()
        end
        `,
        'os.exit',
    );
}
