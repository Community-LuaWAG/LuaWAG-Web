// =============================================================================
//  src/diagnostics/diagnostics.ts
//
//  诊断 JSONL 导出：与原生 diagnostics.cpp 的格式逐字一致（D96–D102）。
//
//  【它做什么】
//    · 三类 JSONL（errors / perf_log / pool_log）与 session.json 的格式化
//    · 会话 id（started_at）、帧号、写入缓冲
//    · 惰性建目录：关闭时不建目录、不写文件（D96）
//
//  【为什么单独一个模块】
//    诊断是“只输出、不改行为”的旁路（原生 diagnostics 的三条准入判据）；
//    把它与日志器分开，才能保证关掉时引擎行为逐字节相同。
//
//  【与原生版的差异（D99）】
//    原生写磁盘文件（64 MB 轮转 + .previous 归档）；Web 写 MEMFS 的
//    `<install_root>/debug/`，同时保留一份内存缓冲供导出。本轮不做轮转、
//    不做 OPFS 持久化、不做自动下载。
// =============================================================================

import type { Severity } from '../error/error';
import { severityName } from '../error/error';

// -----------------------------------------------------------------------------
//  常量
// -----------------------------------------------------------------------------

/// 格式版本（原生 diagnostics.cpp 里每行都写 `"version":1`）。
export const DIAG_VERSION = 1;

/// 内存缓冲上限（条）；超出后丢弃最旧的（原生靠 64 MB 轮转，Web 简化）。
export const DIAG_BUFFER_CAP = 4096;

/// 池记录行频率（每多少帧一行；原生约 1 Hz）。
export const POOL_LOG_INTERVAL_FRAMES = 60;

/// 会话信息（session.json 用；字段与原生 session_info 一致）。
export interface SessionInfo {
    /// 工程目录名。
    project: string;
    /// 引擎版本。
    engine: string;
    /// 光源上限（光照已砍；保留默认值以保持格式）。
    lightCap: number;
    /// 带数量上限。
    bandCap: number;
    /// 填充预算倍数。
    fillBudgetK: number;
}

/// 默认会话信息（与原生 session_info 的默认值一致）。
export const DEFAULT_SESSION_INFO: Readonly<SessionInfo> = Object.freeze({
    project: 'Luminosa',
    engine: 'luawag-web 0.1.0',
    lightCap: 4096,
    bandCap:64,
    fillBudgetK: 32,
});

// -----------------------------------------------------------------------------
//  JSON 片段
// -----------------------------------------------------------------------------

/// 把字符串按 JSON 规则转义（与原生 append_json_string 同一条：>= 0x80 直通）。
///
/// 【为什么 >= 0x80 直通】输入是 UTF-8；JSON 允许非转义的 UTF-8 字节。
///   逐字节转义会把中文变成一堆 \uXXXX，人就没法直接读了。
export function jsonString(s: string): string {
    // 结果。
    let out = '"';
    // 逐字符（JS 字符串按码元遍历；中文在 UTF-16 里是一个码元，直通）。
    for (let i = 0; i < s.length; i++) {
        // 取字符。
        const ch = s[i];
        // 取码元值。
        const code = s.charCodeAt(i);
        // 逐项转义。
        switch (ch) {
            case '"':
                out += '\\"';
                break;
            case '\\':
                out += '\\\\';
                break;
            case '\n':
                out += '\\n';
                break;
            case '\r':
                out += '\\r';
                break;
            case '\t':
                out += '\\t';
                break;
            default:
                // 控制字符转 \u00xx。
                if (code < 0x20) {
                    out += `\\u${code.toString(16).padStart(4, '0')}`;
                } else {
                    out += ch;
                }
                break;
        }
    }
    // 收尾。
    return out + '"';
}

/// 把一个 double 按给定格式写成 JSON 数字（非有限值写 0）。
///
/// 【为什么要兜非有限值】JSON 没有 NaN / Inf 字面量；写出去就是非法 JSON，
///   下游整行读失败。宁可写 0，也不写坏文件（与原生 append_double 一致）。
export function jsonDouble(v: number, digits: number): string {
    // 非有限：0。
    if (!Number.isFinite(v)) {
        return '0';
    }
    // 按小数位数固定格式（与 printf %.Nf 一致）。
    return v.toFixed(digits);
}

/// 一个整数（写原样）。
export function jsonInt(n: number): string {
    // 非有限 / 非整数：0（防御；调用方应给整数）。
    if (!Number.isFinite(n)) {
        return '0';
    }
    // 取整后写。
    return String(Math.trunc(n));
}

// -----------------------------------------------------------------------------
//  记录类型
// -----------------------------------------------------------------------------

/// 一条错误记录（errors.jsonl 一行）。
///
/// 【字段与原生 error_record 对应】可空字段用 null 表示（file / line）。
export interface ErrorRecord {
    /// 级别（协议名：record / warn / raise / terminate）。
    level: string;
    /// 类别名（错误类别的协议名）。
    cls: string;
    /// 定位。
    where: string;
    /// 实际值。
    got: string;
    /// 期望值。
    want: string;
    /// 完整句子（永远有）。
    sentence: string;
    /// 脚本文件名（相对安装根）；null = 没有。
    file: string | null;
    /// 脚本行号；null = 没有。
    line: number | null;
    /// 文件在安装根之外（只写 basename）。
    external?: boolean;
}

/// 一帧性能样本（perf_log.jsonl 一行）。
export interface PerfSample {
    /// 声明的目标帧率。
    targetFps: number;
    /// 帧末存活容器数（各池之和）。
    containers: number;
    /// 本帧批次数（glDrawArrays 调用数）。
    drawCalls: number;
    /// 本帧工作耗时（毫秒；不含阶段 2 等待）。
    frameMs: number;
}

/// 一个池的占用（pool_log.jsonl 的 pools[] 一项）。
export interface PoolRow {
    /// 池名。
    name: string;
    /// 容量。
    capacity: number;
    /// 当前存活数（含已标 dead 未回收）。
    active: number;
}

// -----------------------------------------------------------------------------
//  行格式化
// -----------------------------------------------------------------------------

/// 公共前缀：`{"version":1,"session":N,"t":N,"frame":N`。
function linePrefix(session: number, tMs: number, frame: number): string {
    // 与原生逐字段顺序一致。
    return `{"version":${DIAG_VERSION},"session":${jsonInt(session)},"t":${jsonInt(tMs)},"frame":${jsonInt(frame)}`;
}

/// 格式化一行 errors.jsonl。
///
/// 【字段顺序】与原生 write_error_line 完全一致：level / cls / where / got /
///   want / file / line / [external] / sentence。可选现场字段本轮不写。
export function formatErrorLine(
    rec: ErrorRecord,
    session: number,
    tMs: number,
    frame: number,
): string {
    // 前缀。
    let s = linePrefix(session, tMs, frame);
    // level / cls / where / got / want。
    s += `,"level":${jsonString(rec.level)}`;
    s += `,"cls":${jsonString(rec.cls)}`;
    s += `,"where":${jsonString(rec.where)}`;
    s += `,"got":${jsonString(rec.got)}`;
    s += `,"want":${jsonString(rec.want)}`;
    // file / line：唯一可空的两个字段。
    s += `,"file":${rec.file === null ? 'null' : jsonString(rec.file)}`;
    s += `,"line":${rec.line === null ? 'null' : jsonInt(rec.line)}`;
    // external 只在 true 时出现。
    if (rec.external === true) {
        s += ',"external":true';
    }
    // sentence 最后。
    s += `,"sentence":${jsonString(rec.sentence)}}`;
    // 一行一个对象。
    return s + '\n';
}

/// 格式化一行 perf_log.jsonl。
///
/// 【字段顺序】与原生 write_perf_line 一致（光照字段保留为 0，D101）。
export function formatPerfLine(
    sample: PerfSample,
    session: number,
    tMs: number,
    frame: number,
): string {
    // 前缀。
    let s = linePrefix(session, tMs, frame);
    // target_fps：%.2f。
    s += `,"target_fps":${jsonDouble(sample.targetFps, 2)}`;
    // containers / draw_calls。
    s += `,"containers":${jsonInt(sample.containers)}`;
    s += `,"draw_calls":${jsonInt(sample.drawCalls)}`;
    // frame_ms：%.3f。
    s += `,"frame_ms":${jsonDouble(sample.frameMs, 3)}`;
    // 光照字段：D6 砍掉光照，字段保留为 0（与原生格式对齐）。
    s += ',"light_lights":0';
    s += ',"light_occluders":0';
    s += ',"light_commits":0';
    s += ',"light_fill_ratio":0.000';
    s += ',"light_exposure":0.000';
    s += ',"light_bands":0';
    s += ',"light_cpu_ms":0.000';
    s += ',"light_mask_ms":0.000';
    s += ',"light_composite_ms":0.000';
    // 收尾。
    s += '}';
    return s + '\n';
}

/// 格式化一行 pool_log.jsonl。
export function formatPoolLine(
    rows: readonly PoolRow[],
    session: number,
    tMs: number,
    frame: number,
): string {
    // 前缀。
    let s = linePrefix(session, tMs, frame);
    // pools 数组。
    s += ',"pools":[';
    for (let i = 0; i < rows.length; i++) {
        // 逗号分隔。
        if (i !== 0) {
            s += ',';
        }
        // 一项。
        const r = rows[i];
        s += `{"name":${jsonString(r.name)},"capacity":${jsonInt(r.capacity)},"active":${jsonInt(r.active)}}`;
    }
    // 收尾。
    s += ']}';
    return s + '\n';
}

/// 格式化 session.json 内容。
export function formatSessionJson(
    info: SessionInfo,
    pid: number,
    startedAt: number,
): string {
    // 与原生 begin_session 的字段顺序一致。
    let s = `{"version":${DIAG_VERSION},"pid":${jsonInt(pid)},"started_at":${jsonInt(startedAt)}`;
    s += `,"project":${jsonString(info.project)}`;
    s += `,"engine":${jsonString(info.engine)}`;
    s += `,"light":{"cap":${jsonInt(info.lightCap)},"bands":${jsonInt(info.bandCap)},"fill_k":${jsonInt(info.fillBudgetK)}}}`;
    // 换行（原生也写 \n）。
    return s + '\n';
}

// -----------------------------------------------------------------------------
//  记录器（纯逻辑 + 可注入的落盘）
// -----------------------------------------------------------------------------

/// 落盘接口（浏览器写 MEMFS；测试注入内存实现）。
export interface DiagnosticSink {
    /// 写一个文件（覆盖或追加由实现决定；这里只有追加与覆盖两种）。
    writeFile(relativePath: string, text: string, mode: 'append' | 'overwrite'): void;
    /// 把缓冲的待写内容落盘（可选；没有实现就当已同步）。
    flush?(): void;
}

/// 诊断导出器：持有开关、会话、缓冲与落盘接口。
///
/// 【开关与惰性】关闭时 `write*` 全部直接返回：不建目录、不碰文件（D96）。
export class Diagnostics {
    /// 是否开启。
    private enabled = false;
    /// 会话 id（started_at）。
    private session = 0;
    /// 当前帧号。
    private frame = 0;
    /// 落盘接口（null = 只进内存缓冲）。
    private sink: DiagnosticSink | null = null;
    /// 内存缓冲：errors / perf / pool 三类各一份。
    private errorsBuf: string[] = [];
    /// perf 行缓冲。
    private perfBuf: string[] = [];
    /// pool 行缓冲。
    private poolBuf: string[] = [];
    /// session.json 文本（开启后生成）。
    private sessionText: string | null = null;
    /// 本次开启的时间（用于 started_at）。
    private startedAt = 0;

    /// 是否已开启。
    isEnabled(): boolean {
        // 返回开关。
        return this.enabled;
    }

    /// 当前会话 id（未开启为 0）。
    sessionId(): number {
        // 返回会话 id。
        return this.session;
    }

    /// 注入落盘接口（测试或浏览器 MEMFS）。
    setSink(sink: DiagnosticSink | null): void {
        // 保存。
        this.sink = sink;
    }

    /// 开启诊断导出并写 session.json（D96 / D98）。
    ///
    /// @param info 会话信息
    /// @param pid 进程号（浏览器没有 pid；传 0 或 1）
    /// @param nowMs 当前时间（Unix 毫秒；默认 Date.now）
    beginSession(
        info: SessionInfo,
        pid: number,
        nowMs: number = Date.now(),
    ): void {
        // 记录会话 id 与时间。
        this.session = nowMs;
        this.startedAt = nowMs;
        // 生成 session.json 文本。
        this.sessionText = formatSessionJson(info, pid, nowMs);
        // 开启开关。
        this.enabled = true;
        // 落盘（第一次写入才建目录；sink 自己负责）。
        this.sink?.writeFile('debug/session.json', this.sessionText, 'overwrite');
    }

    /// 关闭诊断导出（测试用；之后不再写）。
    disable(): void {
        // 关开关。
        this.enabled = false;
    }

    /// 设置当前帧号（帧管线每帧调用）。
    setFrame(frame: number): void {
        // 记录。
        this.frame = frame;
    }

    /// 写一行 errors.jsonl。
    writeError(rec: ErrorRecord, nowMs: number = Date.now()): void {
        // 关闭：不写。
        if (!this.enabled) {
            return;
        }
        // 格式化。
        const line = formatErrorLine(rec, this.session, nowMs, this.frame);
        // 进缓冲（超出上限丢最旧的）。
        pushCapped(this.errorsBuf, line, DIAG_BUFFER_CAP);
        // 落盘（追加）。
        this.sink?.writeFile('debug/errors.jsonl', line, 'append');
    }

    /// 写一行 perf_log.jsonl。
    writePerf(sample: PerfSample, nowMs: number = Date.now()): void {
        // 关闭：不写。
        if (!this.enabled) {
            return;
        }
        // 格式化。
        const line = formatPerfLine(sample, this.session, nowMs, this.frame);
        // 进缓冲。
        pushCapped(this.perfBuf, line, DIAG_BUFFER_CAP);
        // 落盘。
        this.sink?.writeFile('debug/perf_log.jsonl', line, 'append');
    }

    /// 写一行 pool_log.jsonl。
    writePool(rows: readonly PoolRow[], nowMs: number = Date.now()): void {
        // 关闭：不写。
        if (!this.enabled) {
            return;
        }
        // 格式化。
        const line = formatPoolLine(rows, this.session, nowMs, this.frame);
        // 进缓冲。
        pushCapped(this.poolBuf, line, DIAG_BUFFER_CAP);
        // 落盘。
        this.sink?.writeFile('debug/pool_log.jsonl', line, 'append');
    }

    /// 把待写内容刷到落盘（帧末调用；MEMFS sink 的追加是攒批的）。
    flush(): void {
        // 转发给 sink（没有 flush 的 sink 忽略）。
        this.sink?.flush?.();
    }

    /// 读内存缓冲（导出用）。
    snapshot(): {
        session: string | null;
        errors: string[];
        perf: string[];
        pools: string[];
    } {
        // 返回副本。
        return {
            session: this.sessionText,
            errors: [...this.errorsBuf],
            perf: [...this.perfBuf],
            pools: [...this.poolBuf],
        };
    }

    /// 三类 JSONL 拼成文本（导出用）。
    ///
    /// 【先 flush】MEMFS sink 的追加是攒批的；导出前必须把待写刷掉，
    ///   否则导出的文本会缺最后一段（与文件里的不一致）。
    files(): {
        'session.json': string;
        'errors.jsonl': string;
        'perf_log.jsonl': string;
        'pool_log.jsonl': string;
    } {
        // 先刷待写。
        this.flush();
        // 返回拼好的文本。
        return {
            'session.json': this.sessionText ?? '',
            'errors.jsonl': this.errorsBuf.join(''),
            'perf_log.jsonl': this.perfBuf.join(''),
            'pool_log.jsonl': this.poolBuf.join(''),
        };
    }

    /// 开始时间（Unix 毫秒）。
    startedAtMs(): number {
        // 返回。
        return this.startedAt;
    }
}

/// 往有界缓冲里压一行（满了丢最旧的）。
function pushCapped(buf: string[], line: string, cap: number): void {
    // 满了：移掉最旧的。
    if (buf.length >= cap) {
        buf.shift();
    }
    // 追加。
    buf.push(line);
}

/// 把错误级别转成协议名（与 errors.jsonl 的 level 字段一致）。
export function levelName(level: Severity): string {
    // 复用 error 模块的协议名。
    return severityName(level);
}
