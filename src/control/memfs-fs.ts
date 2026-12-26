// =============================================================================
//  src/control/memfs-fs.ts
//
//  把 wasmoon 的 MEMFS 适配成控制通道要的 `ControlFs`（D120）。
//
//  【为什么单独一层】`control.ts` 只依赖最小文件系统接口，Node 测试注入假
//    实现；这里负责把 wasmoon 暴露的 `FS` 子集翻译过去（路径固定、吞错规则
//    也在这里集中说明）。
//  【为什么不直接用 diagnostics 的 MemFsLike】诊断 sink 只需要 mkdir /
//    writeFile / readFile(utf8)；控制通道还要 stat（每帧取文件大小）与按字节
//    读（tail 切片），子集不同。
// =============================================================================

import type { ControlFs } from './control';

/// wasmoon 暴露的 FS 子集（控制通道用到的部分）。
export interface ControlMemFs {
    /// 取文件状态（不存在会抛）。
    stat(path: string): { size: number };
    /// 读文件字节（不存在会抛）。
    readFile(path: string): Uint8Array;
    /// 写文件（覆盖）。
    writeFile(path: string, data: string): void;
    /// 建目录（已存在会抛）。
    mkdir(path: string): void;
}

/// 把 wasmoon 的 FS 包成 `ControlFs`。
export function makeControlFs(fs: ControlMemFs): ControlFs {
    // 返回最小接口实现。
    return {
        // 按字节读。
        readBytes: (path) => fs.readFile(path),
        // 写文本（覆盖）。
        writeText: (path, text) => fs.writeFile(path, text),
        // 取大小；不存在 ⇒ null（每帧都会调，不能用异常当正常路径）。
        sizeOf: (path) => {
            // 先 stat。
            try {
                // 返回大小。
                return fs.stat(path).size;
            } catch {
                // 文件不存在（或路径不可达）：当作“没有文件”。
                return null;
            }
        },
        // 建目录（已存在由调用方吞错；这里原样抛）。
        mkdir: (path) => fs.mkdir(path),
    };
}
