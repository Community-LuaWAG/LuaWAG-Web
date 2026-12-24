// =============================================================================
//  src/api/audio.ts
//
//  wag.audio 绑定：资源句柄 + voice + 三组音量 + 频谱。
//
//  【形状（D8 / D9 / D10 / D11）】
//    · 查询返回记录表：
//        load(name, path) -> { handle }
//        lookup(name) -> { handle = handle | nil }
//        duration(handle) -> { seconds }
//        play(handle, opts) -> { voice = id | nil }
//        is_active(voice) -> { value = bool }
//        is_paused(voice) -> { value = bool }
//        current_music() -> { voice = , handle = }（没有时两个字段为 nil）
//        get_master_volume() / get_music_volume() / get_se_volume() -> { value }
//        fft_bins() -> { bins = { ... } }（32 个，1 基）
//        waveform() -> { points = { ... } }（128 个，1 基）
//    · 命令无返回值：unload / stop / pause / resume / pause_all / resume_all /
//      stop_all / set_volume / set_pan / set_master_volume / set_music_volume /
//      set_se_volume。
//
//  【与原生版的差异】
//    · 原生直接返回句柄 / voice_id / 布尔 / 秒数；这里统一成记录表（D8）。
//    · 原生 duration 对失效句柄返回 nil；这里按《决策记录 02》§2.6 抛 L3
//      （句柄失效 ⇒ 抛错）。
//    · 原生 fft_bins / waveform 复用同一张表；这里每次新建（决策 02 §3：
//      出参表每次新建，不跨调用复用）。
//    · 原生 play 在静音模式返回 nil；这里同样返回 `{ voice = nil }`。
// =============================================================================

import type { ApiContext } from './context';
import {
    installFunctions,
    argNumber,
    argString,
    luaFail,
    typeName,
    pushTable,
} from '../lua/bind';
import { decodeWav } from '../audio/wav';
import { SAMPLE_RATE } from '../audio/wav';

// -----------------------------------------------------------------------------
//  参数读取
// -----------------------------------------------------------------------------

/// 读第 idx 个参数（表）的字段（数字）；缺失或不是数字返回 undefined。
///
/// 【为什么不用 tableFieldNum】原生 play 对非数字字段是“忽略、用默认值”，
///   不是报错；这里保持同样的宽容。
function optNumber(ctx: ApiContext, tableIdx: number, field: string): number | undefined {
    // 取字段。
    const lc = ctx.luaCtx;
    lc.api.lua_getfield(lc.L, tableIdx, field);
    // 只有数字类型才读。
    const v = lc.api.lua_type(lc.L, -1) === 3 ? lc.api.lua_tonumber(lc.L, -1) : undefined;
    // 弹掉字段。
    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
    // 返回。
    return v;
}

/// 读第 idx 个参数（表）的字段（布尔）；缺失返回 undefined。
function optBoolean(ctx: ApiContext, tableIdx: number, field: string): boolean | undefined {
    // 取字段。
    const lc = ctx.luaCtx;
    lc.api.lua_getfield(lc.L, tableIdx, field);
    // 读布尔（Lua 的 nil/false 都是 false；但缺失要能区分）。
    const t = lc.api.lua_type(lc.L, -1);
    const v = t === 0 || t === -1 ? undefined : lc.api.lua_toboolean(lc.L, -1) !== 0;
    // 弹掉字段。
    lc.api.lua_settop(lc.L, lc.api.lua_gettop(lc.L) - 1);
    // 返回。
    return v;
}

/// 读一个必填的数字参数并校验是非负整数（voice id）。
function requireVoice(ctx: ApiContext, idx: number, where: string): number {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 读数字。
    const n = argNumber(lc, idx);
    // 缺失或不是数字：报错。
    if (n === undefined) {
        luaFail(lc, `[L3] ${where}: 需要数字，got ${typeName(lc, idx)}`);
    }
    // 必须是整数且在 32 位内。
    if (!Number.isInteger(n!) || n! < 0 || n! > 0xffffffff) {
        luaFail(lc, `[L3] ${where}: 需要 0..2^32-1 的整数`);
    }
    // 返回。
    return n!;
}

/// 读一个必填的句柄参数（53 位内的非负整数）。
function requireHandle(ctx: ApiContext, idx: number, where: string): number {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 读数字。
    const n = argNumber(lc, idx);
    // 缺失或不是数字：报错。
    if (n === undefined) {
        luaFail(lc, `[L3] ${where}: 需要数字，got ${typeName(lc, idx)}`);
    }
    // 必须是 53 位内的非负整数。
    if (!Number.isInteger(n!) || n! < 0 || n! > Number.MAX_SAFE_INTEGER) {
        luaFail(lc, `[L3] ${where}: 需要精确的非负整数句柄`);
    }
    // 返回。
    return n!;
}

/// 从 MEMFS 读一个文件（同步）；失败抛 Error。
function readVirtualFile(ctx: ApiContext, path: string): Uint8Array {
    // 取 wasmoon 暴露的 FS。
    const fs = (ctx.lua.api.module as unknown as {
        FS: { readFile(p: string): Uint8Array };
    }).FS;
    // 读取。
    return fs.readFile(path);
}

// -----------------------------------------------------------------------------
//  注册
// -----------------------------------------------------------------------------

/// 注册 wag.audio。
export function installAudioApi(ctx: ApiContext): void {
    // 取 Lua 上下文与音频系统。
    const lc = ctx.luaCtx;
    const sys = ctx.engine.audio;
    // 新建 audio 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册函数。
    installFunctions(lc, {
        // load(name, path) -> { handle }
        load: () => {
            // 两个必填字符串。
            const name = argString(lc, 1);
            const path = argString(lc, 2);
            // 缺失：报错（与原生一致：name/path 非空）。
            if (name === undefined || name === '') {
                return luaFail(lc, '[L3] wag.audio.load 的 name: 需要非空字符串');
            }
            if (path === undefined || path === '') {
                return luaFail(lc, '[L3] wag.audio.load 的 path: 需要非空字符串');
            }
            // 读文件字节。
            let bytes: Uint8Array;
            try {
                bytes = readVirtualFile(ctx, path);
            } catch {
                // 文件不可读。
                return luaFail(lc, `[L3] wag.audio.load 的 ${name}（${path}）：文件不可读`);
            }
            // 按扩展名分派（大小写不敏感）。
            const lower = path.toLowerCase();
            // 解码结果。
            let decoded: import('../audio/wav').DecodedAudio;
            try {
                if (lower.endsWith('.ogg')) {
                    // OGG：需要启动时加载的解码器。
                    const dec = ctx.engine.ogg;
                    if (dec === null) {
                        return luaFail(lc, '[L3] wag.audio.load：OGG 解码器不可用（启动时未提供 oggModuleUrl）');
                    }
                    // 同步解码。
                    decoded = dec.decode(bytes);
                } else if (lower.endsWith('.wav')) {
                    // WAV：纯 TS 同步解码。
                    decoded = decodeWav(bytes);
                } else {
                    // 不认识的扩展名：不猜格式。
                    return luaFail(lc, `[L3] wag.audio.load 的 ${name}（${path}）：只认识 .wav / .ogg（第一版不猜格式）`);
                }
            } catch (e) {
                // 解码失败（格式不符 / 文件损坏）。
                const msg = e instanceof Error ? e.message : String(e);
                return luaFail(lc, `[L3] wag.audio.load 的 ${name}（${path}）：${msg}`);
            }
            // 登记并取句柄。
            const handle = sys.register(name, decoded);
            // 返回记录表。
            pushTable(lc, { handle });
            // 返回一个值。
            return 1;
        },
        // unload(name) —— 命令
        unload: () => {
            // 读名字。
            const name = argString(lc, 1);
            // 缺失：报错。
            if (name === undefined) {
                return luaFail(lc, '[L3] wag.audio.unload 的 name: 需要字符串');
            }
            // 卸载（幂等）。
            sys.unload(name);
            // 命令：无返回值。
            return 0;
        },
        // lookup(name) -> { handle = handle | nil }
        lookup: () => {
            // 读名字。
            const name = argString(lc, 1);
            // 缺失：报错。
            if (name === undefined) {
                return luaFail(lc, '[L3] wag.audio.lookup 的 name: 需要字符串');
            }
            // 查句柄（找不到为 undefined ⇒ nil）。
            const handle = sys.lookup(name);
            // 返回记录表（同形表 + 字段 nil）。
            pushTable(lc, { handle });
            // 返回一个值。
            return 1;
        },
        // duration(handle) -> { seconds }
        duration: () => {
            // 读句柄。
            const handle = requireHandle(ctx, 1, 'wag.audio.duration 的 handle');
            // 查时长。
            const sec = sys.duration(handle);
            // 失效句柄：按决策 02 §2.6 抛 L3。
            if (sec < 0.0) {
                return luaFail(lc, '[L3] wag.audio.duration 的 handle: 句柄无效（同名覆盖 / 卸载后旧句柄失效）');
            }
            // 返回记录表。
            pushTable(lc, { seconds: sec });
            // 返回一个值。
            return 1;
        },
        // play(handle, opts) -> { voice = id | nil }
        play: () => {
            // 句柄。
            const handle = requireHandle(ctx, 1, 'wag.audio.play 的 handle');
            // 默认参数。
            let volume = 1.0;
            let pan = 0.0;
            let loop = false;
            let music = false;
            let loopStart = 0;
            let loopEnd = 0;
            let startFrame = 0;
            // 第二参数是表才读选项。
            if (lc.api.lua_type(lc.L, 2) === 5) {
                // 逐个读（缺失 / 非数字用默认值，与原生一致）。
                volume = optNumber(ctx, 2, 'volume') ?? volume;
                pan = optNumber(ctx, 2, 'pan') ?? pan;
                loop = optBoolean(ctx, 2, 'loop') ?? loop;
                music = optBoolean(ctx, 2, 'music') ?? music;
                loopStart = optNumber(ctx, 2, 'loop_start') ?? loopStart;
                loopEnd = optNumber(ctx, 2, 'loop_end') ?? loopEnd;
                startFrame = optNumber(ctx, 2, 'start_frame') ?? startFrame;
            }
            // 取整采样帧参数（负数按 0 处理？原生直接 static_cast，这里先取整）。
            loopStart = Math.trunc(loopStart);
            loopEnd = Math.trunc(loopEnd);
            startFrame = Math.trunc(startFrame);
            // 调用引擎；失败（句柄 / 区间非法）转 L3。
            let id: number;
            try {
                id = sys.play(handle, volume, pan, loop, music, loopStart, loopEnd, startFrame);
            } catch (e) {
                // 转成 Lua 错误文本。
                const msg = e instanceof Error ? e.message : String(e);
                return luaFail(lc, `[L3] ${msg}`);
            }
            // 静音模式 / 失败：voice 字段为 nil（同形表）。
            pushTable(lc, { voice: id === 0 ? undefined : id });
            // 返回一个值。
            return 1;
        },
        // stop(voice) —— 命令
        stop: () => {
            // 读 voice。
            const voice = requireVoice(ctx, 1, 'wag.audio.stop 的 voice');
            // 停止。
            sys.stop(voice);
            // 命令：无返回值。
            return 0;
        },
        // pause(voice) —— 命令
        pause: () => {
            // 读 voice。
            const voice = requireVoice(ctx, 1, 'wag.audio.pause 的 voice');
            // 暂停。
            sys.pause(voice);
            // 命令：无返回值。
            return 0;
        },
        // resume(voice) —— 命令
        resume: () => {
            // 读 voice。
            const voice = requireVoice(ctx, 1, 'wag.audio.resume 的 voice');
            // 继续。
            sys.resume(voice);
            // 命令：无返回值。
            return 0;
        },
        // pause_all() —— 命令
        pause_all: () => {
            // 暂停全部。
            sys.pauseAll();
            // 命令：无返回值。
            return 0;
        },
        // resume_all() —— 命令
        resume_all: () => {
            // 继续全部。
            sys.resumeAll();
            // 命令：无返回值。
            return 0;
        },
        // is_paused(voice) -> { value }
        is_paused: () => {
            // 读 voice。
            const voice = requireVoice(ctx, 1, 'wag.audio.is_paused 的 voice');
            // 返回记录表。
            pushTable(lc, { value: sys.isPaused(voice) });
            // 返回一个值。
            return 1;
        },
        // is_active(voice) -> { value }
        is_active: () => {
            // 读 voice。
            const voice = requireVoice(ctx, 1, 'wag.audio.is_active 的 voice');
            // 返回记录表。
            pushTable(lc, { value: sys.isActive(voice) });
            // 返回一个值。
            return 1;
        },
        // set_volume(voice, volume) —— 命令
        set_volume: () => {
            // 读 voice 与音量。
            const voice = requireVoice(ctx, 1, 'wag.audio.set_volume 的 voice');
            const v = argNumber(lc, 2);
            // 音量缺失：报错。
            if (v === undefined) {
                return luaFail(lc, `[L3] wag.audio.set_volume 的 volume: 需要数字，got ${typeName(lc, 2)}`);
            }
            // 设置。
            sys.setVoiceVolume(voice, v);
            // 命令：无返回值。
            return 0;
        },
        // set_pan(voice, pan) —— 命令
        set_pan: () => {
            // 读 voice 与平衡。
            const voice = requireVoice(ctx, 1, 'wag.audio.set_pan 的 voice');
            const p = argNumber(lc, 2);
            // 平衡缺失：报错。
            if (p === undefined) {
                return luaFail(lc, `[L3] wag.audio.set_pan 的 pan: 需要数字，got ${typeName(lc, 2)}`);
            }
            // 设置。
            sys.setVoicePan(voice, p);
            // 命令：无返回值。
            return 0;
        },
        // stop_all() —— 命令
        stop_all: () => {
            // 停止全部。
            sys.stopAll();
            // 命令：无返回值。
            return 0;
        },
        // current_music() -> { voice = , handle = }
        current_music: () => {
            // 读当前 BGM。
            const m = sys.currentMusic();
            // 没有（voice=0）：两个字段为 nil。
            pushTable(lc, {
                voice: m.voice === 0 ? undefined : m.voice,
                handle: m.handle === 0 ? undefined : m.handle,
            });
            // 返回一个值。
            return 1;
        },
        // set_master_volume(v) —— 命令
        set_master_volume: () => {
            // 读音量。
            const v = argNumber(lc, 1);
            // 缺失：报错。
            if (v === undefined) {
                return luaFail(lc, `[L3] wag.audio.set_master_volume: 需要数字，got ${typeName(lc, 1)}`);
            }
            // 设置。
            sys.setMasterVolume(v);
            // 命令：无返回值。
            return 0;
        },
        // get_master_volume() -> { value }
        get_master_volume: () => {
            // 返回记录表。
            pushTable(lc, { value: sys.masterVolumeValue() });
            // 返回一个值。
            return 1;
        },
        // set_music_volume(v) —— 命令
        set_music_volume: () => {
            // 读音量。
            const v = argNumber(lc, 1);
            // 缺失：报错。
            if (v === undefined) {
                return luaFail(lc, `[L3] wag.audio.set_music_volume: 需要数字，got ${typeName(lc, 1)}`);
            }
            // 设置。
            sys.setMusicVolume(v);
            // 命令：无返回值。
            return 0;
        },
        // get_music_volume() -> { value }
        get_music_volume: () => {
            // 返回记录表。
            pushTable(lc, { value: sys.musicVolumeValue() });
            // 返回一个值。
            return 1;
        },
        // set_se_volume(v) —— 命令
        set_se_volume: () => {
            // 读音量。
            const v = argNumber(lc, 1);
            // 缺失：报错。
            if (v === undefined) {
                return luaFail(lc, `[L3] wag.audio.set_se_volume: 需要数字，got ${typeName(lc, 1)}`);
            }
            // 设置。
            sys.setSeVolume(v);
            // 命令：无返回值。
            return 0;
        },
        // get_se_volume() -> { value }
        get_se_volume: () => {
            // 返回记录表。
            pushTable(lc, { value: sys.seVolumeValue() });
            // 返回一个值。
            return 1;
        },
        // fft_bins() -> { bins = {...} }（32 个，1 基）
        fft_bins: () => {
            // 读频谱。
            const f = sys.readSpectrum();
            // 转成普通数组（pushTable 负责 1 基）。
            pushTable(lc, { bins: Array.from(f.bands) });
            // 返回一个值。
            return 1;
        },
        // waveform() -> { points = {...} }（128 个，1 基）
        waveform: () => {
            // 读频谱。
            const f = sys.readSpectrum();
            // 转成普通数组。
            pushTable(lc, { points: Array.from(f.wave) });
            // 返回一个值。
            return 1;
        },
    });
    // 把 audio 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'audio');
    // 说明：SAMPLE_RATE 预留（WagLib 侧有同名常量）。
    void SAMPLE_RATE;
}
