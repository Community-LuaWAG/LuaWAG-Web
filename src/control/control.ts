// =============================================================================
//  src/control/control.ts
//
//  控制通道（D117–D121）：命令入口 + state.json 出口。
//
//  【它是什么】一条**只搬运字符串**的入口 + 一个**键值出口**（照原生
//    engine/control.cpp 移植）：
//      · 入口：读 `command.txt`（tail 语义：只记偏移，不删不改文件），
//        一行一条 `动词 参数`（第一个空格前是动词，之后整体是参数）；
//        `#` 开头是注释，空行忽略。
//      · 出口：脚本 `publish(k, v)` 标键值，1 Hz 写 `<install_root>/debug/state.json`。
//
//  【它不解释什么】引擎不认识结点、不解释动词；只有“一行里第一个空格”。
//
//  【默认关闭】没有显式开启时一个字节也不读写（原生 `--control` 没给 ⇒
//    本类一个字节也不读写）。关闭时 `poll/take/publish/flushState` 全是空操作。
//
//  【为什么单独一个文件】纯 TS，不依赖 wasmoon/DOM；Node 测试直接注入假文件
//    系统即可验证 tail、上限、1 Hz 节拍等规则。
// =============================================================================

/// 文件系统的最小形状（MEMFS 子集；测试里可替换）。
export interface ControlFs {
    /// 读文件字节（不存在会抛）。
    readBytes(path: string): Uint8Array;
    /// 写文件（覆盖）。
    writeText(path: string, text: string): void;
    /// 取文件大小（不存在返回 null）。
    sizeOf(path: string): number | null;
    /// 建目录（已存在会抛；调用方吞错）。
    mkdir(path: string): void;
}

/// 一条已到达的命令：动词 + 参数（都是原样字符串，不解释）。
export interface ControlCommand {
    /// 动词。
    verb: string;
    /// 参数（没有空格时为空串）。
    arg: string;
}

/// 协议额度（与原生 control.hpp 逐项一致）。
export const CONTROL_MAX_FILE_BYTES = 4 * 1024;
export const CONTROL_MAX_LINE_BYTES = 512;
export const CONTROL_MAX_PER_FRAME = 8;
export const CONTROL_MAX_QUEUE = 512;
export const CONTROL_STATE_INTERVAL_SECONDS = 1.0;

/// 日志回调（L2 用）。
export type ControlLogger = (message: string) => void;

/// 记录级日志回调（L1 用；通道开启时记一条“控制通道已开启”）。
export type ControlRecorder = (message: string) => void;

/// 去掉行首尾空白（与原生 trim_ascii 同型）。
function trimAscii(s: string): string {
    // 首尾的空白 / \r 都去掉。
    return s.replace(/^[ \t\r]+/, '').replace(/[ \t\r]+$/, '');
}

/// JSON 字符串转义（只处理必须处理的几类；与原生 json_escape 同型）。
function jsonEscape(s: string): string {
    // 逐字符拼。
    let out = '';
    for (let i = 0; i < s.length; i++) {
        // 取字符。
        const c = s.charCodeAt(i);
        // 按类别处理。
        if (c === 0x22) {
            out += '\\"';
        } else if (c === 0x5c) {
            out += '\\\\';
        } else if (c === 0x0a) {
            out += '\\n';
        } else if (c === 0x0d) {
            out += '\\r';
        } else if (c === 0x09) {
            out += '\\t';
        } else if (c < 0x20) {
            // 其余控制字符：\u00XX。
            out += `\\u${c.toString(16).toUpperCase().padStart(4, '0')}`;
        } else {
            // 普通字符。
            out += s[i];
        }
    }
    // 返回。
    return out;
}

/// 判断一个值是不是“数字形态”（用于 state.json 不加引号；与原生 looks_numeric 同型）。
///
/// 【为什么不问脚本要类型】publish 收的是 Lua number 或 string，原语层已把它转成
///   字符串；这里只按形态判断：能完整解析成有限数字的才算数字。
///
/// 【与原生 strtod 的差异】`Number()` 接受十六进制与 `Infinity`（后者被
///   `isFinite` 挡掉），与 C99 `strtod` 一致；但 `Number()` 会**去掉尾部空白**，
///   而原生 `strtod` 留下尾部空白让 `*end != '\0'` ⇒ 判成非数字。这里显式
///   拒绝尾部空白，保持与原生一致。
export function looksNumeric(s: string): boolean {
    // 空串不算。
    if (s === '') {
        return false;
    }
    // 尾部空白：原生会判成非数字。
    if (/[ \t\r\n]$/.test(s)) {
        return false;
    }
    // 用 Number 判断（要求整串是数字）。
    const n = Number(s);
    // 有限才算。
    return Number.isFinite(n);
}

/// 字节长度（UTF-8；原生按字节计上限）。
function utf8ByteLength(s: string): number {
    // TextEncoder 在浏览器与 Node 都有；逐个编码再取长度。
    return new TextEncoder().encode(s).length;
}

/// 控制通道。
export class ControlChannel {
    /// 是否开启。
    private enabled = false;
    /// 命令文件路径（`<controlDir>/command.txt`）。
    private commandPath = '';
    /// 状态文件路径（`<installRoot>/debug/state.json`）。
    private statePath = '';
    /// `--start-node` 的原样值（空串 = 没给）。
    private startNode = '';
    /// 已消费到的字节偏移（只增；文件变小则归零）。
    private offset = 0;
    /// 命令队列。
    private queue: ControlCommand[] = [];
    /// 本帧已取计数。
    private takenThisFrame = 0;
    /// 已发布的键值（同键覆盖，保持首次出现顺序）。
    private published: Array<[string, string]> = [];
    /// 是否有未写内容。
    private dirty = false;
    /// 上次写 state.json 的单调秒（-1 = 从未写）。
    private lastWrite = -1;
    /// 文件系统。
    private readonly fs: ControlFs;
    /// 日志回调（L2）。
    private readonly logWarn: ControlLogger;
    /// 记录级日志回调（L1；可缺省）。
    private readonly logRecord: ControlRecorder;
    /// 各“异常”只报一次（避免每帧刷屏）。
    private warnedFileTooBig = false;
    private warnedLongLine = false;
    private warnedBacklog = false;
    /// 是否已建过 debug 目录。
    private dirReady = false;
    /// 最近一次写出的 state.json 文本（从未写过为 null）。
    ///
    /// 【为什么留一份】浏览器没有“打开 debug/ 目录”的路径；测试与工具要读它，
    ///   由 main.ts 的只读句柄转出去（与 `__luawagDiagnostics.files()` 同型）。
    private lastStateText: string | null = null;

    /// 构造。
    constructor(fs: ControlFs, logWarn: ControlLogger, logRecord?: ControlRecorder) {
        // 保存。
        this.fs = fs;
        this.logWarn = logWarn;
        // L1 记录器：没有注入时退化成 L2（保证“已开启”至少留一条痕迹）。
        this.logRecord = logRecord ?? logWarn;
    }

    /// 配置通道（D120）。
    ///
    /// @param controlDir 控制台目录（空串 = 关闭；Web 端固定 `/game/control`）
    /// @param startNode  `--start-node` 原样值（空串 = 没给）
    /// @param installRoot 安装根（`state.json` 写到 `<installRoot>/debug/`）
    configure(controlDir: string, startNode: string, installRoot: string): void {
        // 记录 start_node（与是否开启无关；`wag.argv.start_node()` 总能读）。
        this.startNode = startNode;
        // 目录为空 ⇒ 关闭。
        this.enabled = controlDir !== '';
        // 关闭：不碰任何路径。
        if (!this.enabled) {
            return;
        }
        // 拼路径。
        this.commandPath = `${controlDir.replace(/\/+$/, '')}/command.txt`;
        this.statePath = `${installRoot.replace(/\/+$/, '')}/debug/state.json`;
        // 启动时把偏移推到文件末尾：不吃历史命令（原生同型）。
        const sz = this.fs.sizeOf(this.commandPath);
        this.offset = sz === null ? 0 : sz;
        // 记一条 L1（与原生 configure 里的“控制通道已开启”同型，只记一次）。
        this.logRecord(`控制通道已开启：命令文件 ${this.commandPath}（启动时跳过已有 ${this.offset} 字节）`);
    }

    /// 是否开启。
    isEnabled(): boolean {
        // 返回开关。
        return this.enabled;
    }

    /// `--start-node` 的原样值（没给为空串）。
    startNodeValue(): string {
        // 返回。
        return this.startNode;
    }

    /// 每帧一次（阶段 1）：收新命令、重置“本帧已取”计数（D121）。
    poll(): void {
        // 关闭：空操作。
        if (!this.enabled) {
            return;
        }
        // 重置本帧计数。
        this.takenThisFrame = 0;
        // 收新命令。
        this.readNewCommands();
    }

    /// 读新命令（tail 语义；D120）。
    private readNewCommands(): void {
        // 文件大小（不存在 ⇒ 正常，什么也不做）。
        const sz = this.fs.sizeOf(this.commandPath);
        if (sz === null) {
            return;
        }
        // 空文件：偏移归零。
        if (sz === 0) {
            this.offset = 0;
            return;
        }
        // 超过 4 KB：整份不读，L2 一次（不改、不删、不截断）。
        if (sz > CONTROL_MAX_FILE_BYTES) {
            if (!this.warnedFileTooBig) {
                this.warnedFileTooBig = true;
                this.logWarn(`命令文件超过上限（整份忽略）：${this.commandPath} 有 ${sz} 字节，上限 ${CONTROL_MAX_FILE_BYTES}`);
            }
            return;
        }
        // 文件变小（被清空 / 重写）：从头读。
        if (sz < this.offset) {
            this.offset = 0;
        }
        // 没有新增：返回。
        if (sz === this.offset) {
            return;
        }
        // 读整份字节（简单起见：MEMFS 文件 ≤ 4 KB，整份读再切片）。
        const bytes = this.fs.readBytes(this.commandPath);
        // 切出新增部分。
        const chunk = bytes.subarray(this.offset, sz);
        // 只消费到最后一个换行：半行留给下一次。
        let lastNl = -1;
        for (let i = chunk.length - 1; i >= 0; i--) {
            if (chunk[i] === 0x0a) {
                lastNl = i;
                break;
            }
        }
        if (lastNl < 0) {
            // 还没有完整行。
            return;
        }
        // 消费到的长度。
        const consumed = lastNl + 1;
        // 解码为文本（按字节切行，UTF-8 解码整段）。
        const text = new TextDecoder().decode(chunk.subarray(0, consumed));
        // 逐行解析。
        for (const rawLine of text.split('\n')) {
            // 去掉 \r 与首尾空白。
            const line = trimAscii(rawLine);
            // 空行 / 注释行：跳过。
            if (line === '' || line.startsWith('#')) {
                continue;
            }
            // 单行超过 512 B：跳过，L2 一次（按字节计，与原生一致）。
            const lineBytes = utf8ByteLength(line);
            if (lineBytes > CONTROL_MAX_LINE_BYTES) {
                if (!this.warnedLongLine) {
                    this.warnedLongLine = true;
                    this.logWarn(`命令太长（该行跳过）：一行 ${lineBytes} 字节，上限 ${CONTROL_MAX_LINE_BYTES}`);
                }
                continue;
            }
            // 队列满：丢弃后续，L2 一次。
            if (this.queue.length >= CONTROL_MAX_QUEUE) {
                if (!this.warnedBacklog) {
                    this.warnedBacklog = true;
                    this.logWarn(`命令队列已满：丢弃后续命令（上限 ${CONTROL_MAX_QUEUE} 条）`);
                }
                break;
            }
            // 切出动词与参数（第一个空格）。
            const sp = line.indexOf(' ');
            if (sp < 0) {
                // 没有空格：只有动词。
                this.queue.push({ verb: line, arg: '' });
            } else {
                // 有空格：后面整体是参数（再去首尾空白）。
                this.queue.push({ verb: line.slice(0, sp), arg: trimAscii(line.slice(sp + 1)) });
            }
        }
        // 偏移前进。
        this.offset += consumed;
    }

    /// 取一条命令（D118）。
    ///
    /// 【上限】本帧已取满 8 条或队列空 ⇒ null；第 9 条留到下一帧（限流，不报错）。
    take(): ControlCommand | null {
        // 关闭 / 队列空 / 已达本帧上限：没有。
        if (!this.enabled || this.queue.length === 0 || this.takenThisFrame >= CONTROL_MAX_PER_FRAME) {
            return null;
        }
        // 取队首。
        const c = this.queue.shift()!;
        // 计数。
        this.takenThisFrame++;
        // 返回。
        return c;
    }

    /// 标记一个键值（D119）。
    ///
    /// 【规则】关闭或 key 为空 ⇒ 不发布；同键覆盖、保持首次出现的顺序。
    publish(key: string, value: string): void {
        // 关闭 / 空 key：不发布。
        if (!this.enabled || key === '') {
            return;
        }
        // 同键覆盖。
        for (const kv of this.published) {
            if (kv[0] === key) {
                kv[1] = value;
                this.dirty = true;
                return;
            }
        }
        // 新键：追加。
        this.published.push([key, value]);
        // 标记脏。
        this.dirty = true;
    }

    /// 每帧一次：有未写内容且距上次 ≥ 1 秒 ⇒ 写 state.json（D121）。
    ///
    /// @param nowSeconds 单调时钟秒（调用方给，便于测试）
    flushState(nowSeconds: number): void {
        // 关闭 / 没脏 / 未到节拍：返回。
        if (!this.enabled || !this.dirty) {
            return;
        }
        if (this.lastWrite >= 0 && nowSeconds - this.lastWrite < CONTROL_STATE_INTERVAL_SECONDS) {
            return;
        }
        // 建 debug 目录（错）。
        if (!this.dirReady) {
            // 取目录部分。
            const dir = this.statePath.slice(0, this.statePath.lastIndexOf('/'));
            try {
                // 建目录。
                this.fs.mkdir(dir);
            } catch {
                // 已存在：忽略。
            }
            // 标记。
            this.dirReady = true;
        }
        // 拼 JSON 文本（与原生格式逐字一致：两空格缩进、尾换行）。
        let text = '{\n';
        for (let i = 0; i < this.published.length; i++) {
            // 取键值。
            const [k, v] = this.published[i];
            // 写键。
            text += `  "${jsonEscape(k)}": `;
            // 数字形态不加引号，否则加。
            if (looksNumeric(v)) {
                text += v;
            } else {
                text += `"${jsonEscape(v)}"`;
            }
            // 逗号或换行。
            text += i + 1 === this.published.length ? '\n' : ',\n';
        }
        text += '}\n';
        // 写文件（覆盖）。
        try {
            this.fs.writeText(this.statePath, text);
            // 记下最近一次写出的文本（供只读句柄取用）。
            this.lastStateText = text;
        } catch {
            // 写失败：只报一次（lastWrite < 0 表示还没成功过）。
            if (this.lastWrite < 0) {
                this.logWarn(`state.json 写入失败：${this.statePath}`);
            }
        }
        // 记录节拍并清脏（无论成败，与原生一致）。
        this.lastWrite = nowSeconds;
        this.dirty = false;
    }

    /// 已发布的键值（测试/诊断用）。
    publishedValues(): ReadonlyArray<[string, string]> {
        // 返回只读视图。
        return this.published;
    }

    /// 队列长度（测试用）。
    queueLength(): number {
        // 返回长度。
        return this.queue.length;
    }

    /// 最近一次写出的 state.json 文本（从未写过 ⇒ null）。
    lastStateTextValue(): string | null {
        // 返回。
        return this.lastStateText;
    }
}
