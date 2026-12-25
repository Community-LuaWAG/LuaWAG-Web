// =============================================================================
//  src/diagnostics/memfs-sink.ts
//
//  诊断落盘到 MEMFS 的 `<install_root>/debug/`（D99）。
//
//  【为什么不直接写磁盘】浏览器没有同步文件系统；MEMFS 是同步的，
//    与原生 diagnostics.cpp 的 `fwrite + fflush` 形状一致。
//  【为什么不写 OPFS】OPFS 的同步接口只在 Worker 里可用；主线程用异步
//    API 会让诊断写入变成异步队列（本轮不做，见决策记录 13）。
//  【惰性建目录】第一次写入才 mkdir；关闭时不调用本类（D96）。
// =============================================================================

import type { DiagnosticSink } from './diagnostics';

/// wasmoon 暴露的 FS 子集（只需要读写文件与建目录）。
export interface MemFsLike {
    /// 建目录（已存在会抛；调用方负责查重或吞错）。
    mkdir(path: string): void;
    /// 写文件（字符串）。
    writeFile(path: string, data: string): void;
    /// 读文件（UTF-8）。
    readFile(path: string, options: { encoding: 'utf8' }): string;
}

/// 把诊断写到 MEMFS 的 sink。
///
/// 【为什么追加要攒批】MEMFS 的 `writeFile` 是覆盖写（flags 577 =
///   O_WRONLY|O_CREAT|O_TRUNC），没有 append 模式。每次追加都“读旧 + 拼 + 写回”
///   是 O(文件大小)；逐帧写 perf_log 会让开销随运行时间线性增长（实测 10 秒
///   就 170 KB 文件、每帧重写一次）。这里改成：追加先进内存待写队列，达到
///   字节阈值或显式 flush 时才写一次文件 —— 单次写入的开销有界，且写入时机
///   由 `Diagnostics` 控制（与原生 perf_log 每 60 行 flush 一次同粒度）。
export class MemFsDiagnosticSink implements DiagnosticSink {
    /// 底层 FS。
    private readonly fs: MemFsLike;
    /// 安装根（虚拟路径，如 `/game`）。
    private readonly installRoot: string;
    /// 是否已建过目录（只建一次）。
    private dirReady = false;
    /// 各类文件的内容（MEMFS 里的最新全文）。
    private contents = new Map<string, string>();
    /// 追加待写队列（路径 → 尚未写进 MEMFS 的文本）。
    private pending = new Map<string, string>();
    /// 待写字节阈值（达到就 flush 一次；默认 8 KB）。
    private readonly flushBytes: number;

    /// 构造。
    constructor(fs: MemFsLike, installRoot: string, flushBytes = 8192) {
        // 保存。
        this.fs = fs;
        this.installRoot = installRoot;
        this.flushBytes = flushBytes;
    }

    /// 建 debug 目录（只一次；已存在忽略）。
    private ensureDir(): void {
        // 已建过：返回。
        if (this.dirReady) {
            return;
        }
        // 目录路径。
        const dir = `${this.installRoot}/debug`;
        // 已存在会抛错（忽略）；不存在则建。
        try {
            this.fs.mkdir(dir);
        } catch {
            // 已存在：忽略。
        }
        // 标记已建。
        this.dirReady = true;
    }

    /// 写文件（相对安装根的路径，如 `debug/perf_log.jsonl`）。
    ///
    /// 【追加】先进待写队列；累计到阈值才真正写 MEMFS（见类注释）。
    /// 【覆盖】session.json 之类直接写。
    writeFile(relativePath: string, text: string, mode: 'append' | 'overwrite'): void {
        // 惰性建目录。
        this.ensureDir();
        // 完整虚拟路径。
        const full = `${this.installRoot}/${relativePath}`;
        // 覆盖：直接写。
        if (mode === 'overwrite') {
            // 记内存副本。
            this.contents.set(full, text);
            // 清掉待写（覆盖就是新内容）。
            this.pending.delete(full);
            // 写盘。
            this.fs.writeFile(full, text);
            return;
        }
        // 追加：进待写队列。
        const p = (this.pending.get(full) ?? '') + text;
        // 放回队列。
        this.pending.set(full, p);
        // 达到阈值：flush 这一份。
        if (p.length >= this.flushBytes) {
            this.flushFile(full);
        }
    }

    /// 把一份文件的待写内容写进 MEMFS。
    private flushFile(full: string): void {
        // 取待写。
        const p = this.pending.get(full);
        // 没有：返回。
        if (p === undefined || p === '') {
            return;
        }
        // 拼上已有全文（内存副本）。
        const next = (this.contents.get(full) ?? '') + p;
        // 记内存副本。
        this.contents.set(full, next);
        // 清待写。
        this.pending.delete(full);
        // 写盘。
        this.fs.writeFile(full, next);
    }

    /// 把全部待写内容写进 MEMFS（帧末或导出前调用）。
    flush(): void {
        // 逐份 flush。
        for (const full of Array.from(this.pending.keys())) {
            this.flushFile(full);
        }
    }

    /// 读一个已写的文件（冒烟 / 人工导出用；不存在返回空串）。
    ///
    /// 【注意】返回的是“已 flush 的部分”；调用方要完整内容先 `flush()`。
    readFile(relativePath: string): string {
        // 完整路径。
        const full = `${this.installRoot}/${relativePath}`;
        // 内存副本优先。
        const cached = this.contents.get(full);
        if (cached !== undefined) {
            return cached;
        }
        // 尝试读 MEMFS。
        try {
            return this.fs.readFile(full, { encoding: 'utf8' });
        } catch {
            // 不存在：空串。
            return '';
        }
    }

    /// 所有已写文件的内存副本（导出用）。
    allFiles(): Record<string, string> {
        // 先把待写刷掉（否则导出会缺最后一段）。
        this.flush();
        // 返回副本。
        const out: Record<string, string> = {};
        for (const [k, v] of this.contents) {
            out[k] = v;
        }
        return out;
    }
}
