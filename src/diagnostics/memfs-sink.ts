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
export class MemFsDiagnosticSink implements DiagnosticSink {
    /// 底层 FS。
    private readonly fs: MemFsLike;
    /// 安装根（虚拟路径，如 `/game`）。
    private readonly installRoot: string;
    /// 是否已建过目录（只建一次）。
    private dirReady = false;
    /// 各类文件的内容（追加写入在 MEMFS 里用“读-拼-写”实现）。
    ///
    /// 【为什么不在 MEMFS 里追加】MEMFS 的 writeFile 是覆盖写，没有
    ///   Node 风格的 append 模式；这里保留一份内存副本，每次写都拼上再写回。
    private contents = new Map<string, string>();

    /// 构造。
    constructor(fs: MemFsLike, installRoot: string) {
        // 保存。
        this.fs = fs;
        this.installRoot = installRoot;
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
    writeFile(relativePath: string, text: string, mode: 'append' | 'overwrite'): void {
        // 惰性建目录。
        this.ensureDir();
        // 完整虚拟路径。
        const full = `${this.installRoot}/${relativePath}`;
        // 覆盖：直接写。
        if (mode === 'overwrite') {
            // 记内存副本。
            this.contents.set(full, text);
            // 写盘。
            this.fs.writeFile(full, text);
            return;
        }
        // 追加：读旧内容（内存副本优先）再拼。
        const old = this.contents.get(full) ?? '';
        // 拼接。
        const next = old + text;
        // 记内存副本。
        this.contents.set(full, next);
        // 写盘。
        this.fs.writeFile(full, next);
    }

    /// 读一个已写的文件（冒烟 / 人工导出用；不存在返回空串）。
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
        // 返回副本。
        const out: Record<string, string> = {};
        for (const [k, v] of this.contents) {
            out[k] = v;
        }
        return out;
    }
}
