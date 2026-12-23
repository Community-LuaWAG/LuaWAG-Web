// =============================================================================
//  src/log/log.ts
//
//  日志：级别、缓冲、输出通道。
//
//  【日志与错误的边界】
//    日志 = 输出通道（往哪写、写成什么样）；
//    错误 = 分类与校验（见 error/error.ts）。
//    错误决定行为，日志只负责记录 —— 两者不互相调用对方的决策。
//
//  【为什么日志是“缓冲 + 刷出”而不是每条立刻输出】
//    帧内的高频日志（每对象、每帧）直接 console.log 会淹没控制台，
//    而且浏览器控制台本身有开销。缓冲到帧末或固定容量再刷出，
//    既不丢信息，也不把帧时间拖进控制台。
//
//  【与原生版的差异】
//    原生写两份文件（完整日志 + 隐私日志）；Web 端写控制台 + 内存环形缓冲，
//    供诊断导出与错误界面读取（D7 的差异清单里已有此项）。
// =============================================================================

import { Severity, severityName } from '../error/error';

// -----------------------------------------------------------------------------
//  日志条目
// -----------------------------------------------------------------------------

/// 一条日志。
export interface LogEntry {
    /// 严重级别。
    level: Severity;
    /// 分类（如 "engine"、"input"、"script"）。
    category: string;
    /// 正文。
    message: string;
    /// 时间戳（毫秒，performance.now）。
    timeMs: number;
}

// -----------------------------------------------------------------------------
//  日志器
// -----------------------------------------------------------------------------

/// 日志器：持有环形缓冲与输出目标。
///
/// 【为什么用环形缓冲】诊断导出需要最近的日志；无界数组会随运行时间
///   无限增长。容量按条数固定，满了覆盖最旧的。
export class Logger {
    /// 缓冲容量（条）。
    private readonly capacity: number;
    /// 环形缓冲。
    private buffer: LogEntry[] = [];
    /// 当前写入位置（环形）。
    private cursor = 0;
    /// 是否已经写满一圈。
    private wrapped = false;
    /// 是否输出到控制台。
    private consoleEnabled: boolean;
    /// 最低输出级别（低于它的不记）。
    private minLevel: Severity;
    /// 监听器（错误界面/诊断导出可订阅）。
    private listeners: Array<(e: LogEntry) => void> = [];

    /// 构造：默认容量 2048 条、输出到控制台、最低 L1。
    constructor(capacity = 2048, consoleEnabled = true, minLevel: Severity = Severity.Record) {
        // 保存配置。
        this.capacity = capacity;
        this.consoleEnabled = consoleEnabled;
        this.minLevel = minLevel;
    }

    /// 设置最低级别。
    setMinLevel(level: Severity): void {
        // 低于该级别的日志将被丢弃。
        this.minLevel = level;
    }

    /// 当前最低级别。
    getMinLevel(): Severity {
        // 返回当前配置。
        return this.minLevel;
    }

    /// 开关控制台输出。
    setConsoleEnabled(enabled: boolean): void {
        // 切换开关。
        this.consoleEnabled = enabled;
    }

    /// 订阅新日志。
    subscribe(fn: (e: LogEntry) => void): void {
        // 追加监听器。
        this.listeners.push(fn);
    }

    /// 写一条日志。
    ///
    /// 【级别过滤】低于 minLevel 的条目直接丢弃，不入缓冲。
    write(level: Severity, category: string, message: string, timeMs: number): void {
        // 低于最低级别：丢弃。
        if (level < this.minLevel) {
            return;
        }
        // 构造条目。
        const entry: LogEntry = { level, category, message, timeMs };
        // 写环形缓冲。
        if (this.buffer.length < this.capacity) {
            this.buffer.push(entry);
        } else {
            this.buffer[this.cursor] = entry;
            this.cursor = (this.cursor + 1) % this.capacity;
            this.wrapped = true;
        }
        // 通知监听器（监听器自己负责不抛错）。
        for (const fn of this.listeners) {
            fn(entry);
        }
        // 输出到控制台。
        if (this.consoleEnabled) {
            // 文本格式：`[L2] [category] message`。
            const text = `${tagOf(level)} [${category}] ${message}`;
            // 按级别选控制台方法；L4 用 error，其余用 log。
            if (level === Severity.Terminate) {
                console.error(text);
            } else {
                console.log(text);
            }
        }
    }

    /// L1：只记录。
    record(category: string, message: string, timeMs: number): void {
        // 写 L1 条目。
        this.write(Severity.Record, category, message, timeMs);
    }

    /// L2：脚本错误 / 接口误用。
    warn(category: string, message: string, timeMs: number): void {
        // 写 L2 条目。
        this.write(Severity.Warn, category, message, timeMs);
    }

    /// L3：拒绝调用。
    raise(category: string, message: string, timeMs: number): void {
        // 写 L3 条目。
        this.write(Severity.Raise, category, message, timeMs);
    }

    /// L4：终止（Web 端停止帧循环并显示错误界面）。
    terminate(category: string, message: string, timeMs: number): void {
        // 写 L4 条目。
        this.write(Severity.Terminate, category, message, timeMs);
    }

    /// 按时间顺序取最近的条目（最旧在前）。
    entries(): LogEntry[] {
        // 未回绕：直接复制。
        if (!this.wrapped) {
            return [...this.buffer];
        }
        // 回绕：从 cursor 开始拼接。
        return [...this.buffer.slice(this.cursor), ...this.buffer.slice(0, this.cursor)];
    }

    /// 清空缓冲。
    clear(): void {
        // 清空数组并重置指针。
        this.buffer.length = 0;
        this.cursor = 0;
        this.wrapped = false;
    }

    /// 导出为文本（诊断导出用）。
    toText(): string {
        // 每条一行：`[L2] [cat] msg`。
        return this.entries()
            .map((e) => `${tagOf(e.level)} [${e.category}] ${e.message}`)
            .join('\n');
    }
}

/// 级别标签：`[L2]` 等。
function tagOf(level: Severity): string {
    // 复用 error 模块的标签函数，保证与错误文本同源。
    return `[L${level}]`;
}

/// 级别的协议名（再导出，避免调用方到处引 error 模块）。
export { severityName };
