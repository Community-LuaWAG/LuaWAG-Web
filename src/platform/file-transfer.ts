// =============================================================================
//  src/platform/file-transfer.ts
//
//  文件存取桥：请求 → 结果队列（D146–D152）。
//
//  【它做什么】把浏览器宿主的“下载文件 / 选择文件”收成 Lua 能轮询的结果；
//    负责请求 id、瞬时激活预检、单次选择互斥、错误归一化与队列上限。
//
//  【为什么不让宿主回调 Lua】文件选择是 Promise；结果在任意微任务里完成。
//    直接回调脚本会破坏帧内时序（公理 14：引擎回调脚本的位置是封闭清单）。
//    轮询把“何时看到结果”交给脚本，和 Toy 桥同型（D137）。
//
//  【为什么纯 TS、不碰 DOM】Node 测试注入假宿主即可验证；浏览器实现放在
//    file-transfer-browser.ts，只有入口层才引用它。
//
//  【为什么不做通用持久化】用户明确只要“该存 rep 就存 rep”：下载 / 选择是
//    浏览器现成能力，不需要 IndexedDB / OPFS 存储层（D146）。
// =============================================================================

/// 选中的文件（文本形态）。
export interface PickedFile {
    /// 文件名（浏览器给的，不一定等于建议名）。
    name: string;
    /// 文件内容（UTF-8 解码后的字符串）。
    content: string;
}

/// 归一化后的文件错误。
export interface FileError {
    /// 粗分类：cancelled / not_activated / read_failed / unsupported / busy。
    type: string;
    /// 原文。
    message: string;
}

/// 一次请求的结果（poll() 的一项）。
export interface FileResult {
    /// 请求 id（单调递增，永不复用）。
    id: number;
    /// 是否成功。
    ok: boolean;
    /// 成功时的文件（失败时为 undefined）。
    value?: PickedFile;
    /// 失败时的错误；成功时为 null。
    error: FileError | null;
}

/// 文件宿主能力（真实实现是浏览器；测试里可替换）。
export interface FileHost {
    /// 把字符串存成下载文件（同步调用；失败由宿主抛错，桥记 L2）。
    download(name: string, content: string): void;
    /// 打开文件选择框；用户取消 / 读取失败时 reject。
    pick(): Promise<PickedFile>;
}

/// 桥的配置。
export interface FileTransferOptions {
    /// 结果队列上限；默认 16。
    queueCap?: number;
    /// L2 日志回调（队列满丢最旧 / 下载宿主抛错时记）。
    log?: (message: string) => void;
    /// 当前是否有用户手势的瞬时激活（测试可注入；默认读 navigator）。
    activationActive?: () => boolean;
}

/// 结果队列上限（D149）。
export const FILE_RESULT_QUEUE_CAP = 16;

/// 默认的瞬时激活检查（D149 / D152）。
///
/// 【为什么没有 navigator.userActivation 时返回 true】D152：老浏览器没有这个
///   字段时不做预检，直接尝试打开选择框，由浏览器决定是否允许；预检只在能
///   读到明确 `isActive === false` 时拒绝。
function defaultActivationActive(): boolean {
    // Node / 非浏览器：没有 navigator ⇒ 不做预检。
    if (typeof navigator === 'undefined') {
        return true;
    }
    // 读 userActivation（可能不存在）。
    const ua = (navigator as unknown as { userActivation?: { isActive?: boolean } }).userActivation;
    // 字段不存在：不做预检。
    if (ua === undefined) {
        return true;
    }
    // 明确为 false ⇒ 拒绝；true ⇒ 放行。
    return ua.isActive === true;
}

/// 把宿主抛出的错误归一化。
///
/// 【判据】宿主用 `{ type, message }` 表示取消；普通 Error 归为 read_failed。
export function normalizeFileError(e: unknown): FileError {
    // 对象形态：取 type / message。
    if (e !== null && typeof e === 'object') {
        // 强转读取。
        const o = e as { type?: unknown; message?: unknown };
        // type：字符串才用，否则按读取失败。
        const type = typeof o.type === 'string' && o.type !== '' ? o.type : 'read_failed';
        // message：字符串才用；否则 String(e)。
        const message = typeof o.message === 'string' ? o.message : String(e);
        // 返回归一化结果。
        return { type, message };
    }
    // 非对象：读取失败。
    return { type: 'read_failed', message: String(e) };
}

/// 文件存取桥。
export class FileTransfer {
    /// 宿主（null = 非浏览器 / 未注入）。
    private readonly host: FileHost | null;
    /// 结果队列上限。
    private readonly queueCap: number;
    /// L2 日志。
    private readonly log: (message: string) => void;
    /// 瞬时激活检查。
    private readonly activationActive: () => boolean;
    /// 下一个请求 id（从 1 开始）。
    private nextId = 1;
    /// 结果队列（poll 取走）。
    private queue: FileResult[] = [];
    /// 队列满丢最旧的 L2 是否已记过。
    private droppedLogged = false;
    /// 是否有一次文件选择尚未完成（D152：同一时刻只允许一次）。
    private pendingPick = false;
    /// 是否已释放（释放后迟到的 Promise 结果丢弃）。
    private disposed = false;

    /// 构造。
    constructor(host: FileHost | null, options?: FileTransferOptions) {
        // 保存宿主。
        this.host = host;
        // 队列上限。
        this.queueCap = options?.queueCap ?? FILE_RESULT_QUEUE_CAP;
        // 日志。
        this.log = options?.log ?? (() => undefined);
        // 激活检查。
        this.activationActive = options?.activationActive ?? defaultActivationActive;
    }

    /// 把字符串存成下载文件（命令；无返回值）。
    ///
    /// 【为什么吞掉宿主异常】下载是命令（D10）：浏览器是否真的保存由浏览器
    ///   决定，脚本拿不到结果；宿主抛错只记 L2，不让异常打断当前帧。
    download(name: string, content: string): void {
        // 没有宿主：静默无操作（D149）。
        if (this.host === null) {
            return;
        }
        // 调宿主；异常记 L2。
        try {
            // 触发下载。
            this.host.download(name, content);
        } catch (e) {
            // 归一化消息。
            const message = e instanceof Error ? e.message : String(e);
            // 记 L2。
            this.log(`文件下载失败：${message}`);
        }
    }

    /// 请求选择文件（返回请求 id；结果进队列）。
    ///
    /// 【顺序】无宿主 ⇒ unsupported；已有未完成选择 ⇒ busy；无手势 ⇒
    ///   not_activated；否则才真正调用宿主。
    pick(): number {
        // 分配 id。
        const id = this.nextId++;
        // 无宿主：立刻失败。
        if (this.host === null) {
            this.push({ id, ok: false, error: { type: 'unsupported', message: '当前环境没有文件宿主' } });
            return id;
        }
        // 已有一次选择未完成：不排队（D152）。
        if (this.pendingPick) {
            this.push({ id, ok: false, error: { type: 'busy', message: '已有一次文件选择尚未完成' } });
            return id;
        }
        // 没有瞬时激活：不弹框（D149）。
        if (!this.activationActive()) {
            this.push({ id, ok: false, error: { type: 'not_activated', message: '文件选择需要用户手势' } });
            return id;
        }
        // 标记有一次选择未完成。
        this.pendingPick = true;
        // 调宿主；同步抛错也按失败处理。
        let promise: Promise<PickedFile>;
        try {
            // 用 Promise.resolve 包一层，宿主返回非 Promise 时也不逃出。
            promise = Promise.resolve(this.host.pick());
        } catch (e) {
            // 同步失败：清标记并推结果。
            this.pendingPick = false;
            this.push({ id, ok: false, error: normalizeFileError(e) });
            return id;
        }
        // 等结果。
        promise.then(
            (file) => {
                // 清标记。
                this.pendingPick = false;
                // 已释放：丢弃迟到结果。
                if (this.disposed) {
                    return;
                }
                // 成功结果。
                this.push({ id, ok: true, value: { name: file.name, content: file.content }, error: null });
            },
            (e: unknown) => {
                // 清标记。
                this.pendingPick = false;
                // 已释放：丢弃迟到结果。
                if (this.disposed) {
                    return;
                }
                // 失败结果（错误归一化）。
                this.push({ id, ok: false, error: normalizeFileError(e) });
            },
        );
        // 返回 id。
        return id;
    }

    /// 把一条结果推进队列；满了丢最旧并记一次 L2。
    private push(r: FileResult): void {
        // 满了：丢最旧。
        if (this.queue.length >= this.queueCap) {
            // 丢最旧。
            this.queue.shift();
            // 只记一次 L2。
            if (!this.droppedLogged) {
                // 置标记。
                this.droppedLogged = true;
                // 记日志。
                this.log(`文件结果队列已满（上限 ${this.queueCap} 条），丢弃最旧的结果`);
            }
        }
        // 入队。
        this.queue.push(r);
    }

    /// 取走全部结果（取走即空）。
    poll(): FileResult[] {
        // 换出队列。
        const out = this.queue;
        // 清空。
        this.queue = [];
        // 返回。
        return out;
    }

    /// 释放：清掉队列与未完成标记（关闭 / 测试收尾用）。
    ///
    /// 【为什么不能取消宿主选择】浏览器没有可靠的“关闭文件框”API；这里只
    ///   丢弃迟到结果，不强行关闭用户正在看的对话框。
    dispose(): void {
        // 置释放标记。
        this.disposed = true;
        // 清队列。
        this.queue = [];
        // 清未完成标记。
        this.pendingPick = false;
    }
}
