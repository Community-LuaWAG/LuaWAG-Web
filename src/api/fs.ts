// =============================================================================
//  src/api/fs.ts
//
//  wag.fs 绑定：list_files / download / pick / poll。
//
//  【形状（D8 / D9 / D10）】
//    查询返回**记录表**，数组包在语义字段里：
//      wag.fs.list_files(dir, recursive) -> { files = { "a.lua", ... } }
//      wag.fs.pick()                     -> { id = n }（请求，结果靠 poll 取）
//      wag.fs.poll()                     -> { results = { { id, ok, value, error }, ... } }
//      wag.fs.download(name, content)    -> 无返回值（命令）
//    与原生（直接返回数组）不同；接入 content 时 WagLib/resolve.lua 已同步改为
//    读 `.files`（见《开发记录》§8）。
//
//  【文件存取（D146–D152）】download / pick / poll 是 Web 扩展：手动存成下载
//    文件、手动选择文件读回来，不做自动持久化（IndexedDB / OPFS）。
//
//  【实现（D14）】用预载清单 + MEMFS 现有文件合并：
//    · 清单描述 content/ 的预载文件；
//    · 运行期新写的文件（如 replay）不在清单里，但 MEMFS 里存在；
//    · 所以这里遍历 MEMFS（`FS.readdir`），不用清单 —— 清单只用于预载。
//    这是对 D14 的实现细化：D14 定的是“用预载清单”，但清单是静态的，
//    列不出运行期文件；见《开发记录》的待定项。
// =============================================================================

import type { ApiContext } from './context';
import { installFunctions, requireString, argString, argBoolean, luaFail, typeName, pushTable } from '../lua/bind';
import type { FieldTable, TableField } from '../lua/bind';
import type { FileResult } from '../platform/file-transfer';

/// 递归列出一个目录下的文件（相对路径、`/` 分隔、字典序）。
///
/// 【为什么不跟随符号链接】MEMFS 没有符号链接；原生也是跳过。
function listFiles(ctx: ApiContext, dir: string, recursive: boolean): string[] {
    // 取 wasmoon 暴露的 FS 接口。
    const fs = (ctx.lua.api.module as unknown as { FS: { readdir(p: string): string[]; readdirSync?: unknown } }).FS;
    // 规范化：去掉末尾斜杠。
    const root = dir.replace(/\/+$/, '');
    // 结果数组。
    const out: string[] = [];
    // 递归遍历。
    const walk = (current: string, rel: string): void => {
        // 目录不存在（readdir 抛错）⇒ 返回空。
        let entries: string[];
        try {
            entries = fs.readdir(current);
        } catch {
            // 不存在或不是目录：当作空。
            return;
        }
        // 逐项处理。
        for (const name of entries) {
            // 跳过 . 与 ..
            if (name === '.' || name === '..') {
                continue;
            }
            // 拼接路径。
            const full = `${current}/${name}`;
            const sub = rel === '' ? name : `${rel}/${name}`;
            // 尝试当作目录继续。
            let isDir = false;
            try {
                // readdir 成功说明是目录（失败说明是文件）。
                fs.readdir(full);
                isDir = true;
            } catch {
                // 不是目录。
                isDir = false;
            }
            // 目录：递归（只有 recursive 才进）。
            if (isDir) {
                if (recursive) {
                    walk(full, sub);
                }
                continue;
            }
            // 文件：记录相对路径。
            out.push(sub);
        }
    };
    // 从根开始遍历。
    walk(root, '');
    // 字典序排序（与原生一致）。
    out.sort();
    // 返回。
    return out;
}

/// 注册 wag.fs。
export function installFsApi(ctx: ApiContext): void {
    // 取 Lua 上下文。
    const lc = ctx.luaCtx;
    // 新建 fs 子表。
    lc.api.lua_createtable(lc.L, 0, 0);
    // 注册函数。
    installFunctions(lc, {
        // list_files(dir, recursive?) -> { files = {...} }
        list_files: () => {
            // 第一个参数：目录（字符串）。
            const dir = requireString(lc, 1, 'wag.fs.list_files 的 dir');
            // 第二个参数：是否递归（可选，默认 false）。
            const recursive = argBoolean(lc, 2) ?? false;
            // 列出文件。
            const files = listFiles(ctx, dir, recursive);
            // 按 D8/D9 返回 `{ files = {...} }`（1 基数组）。
            pushTable(lc, { files });
            // 返回一个值。
            return 1;
        },
        // download(name, content) —— 命令：把字符串存成下载文件（D147 / D148）。
        download: () => {
            // 第一个参数：建议文件名（非空字符串）。
            const name = argString(lc, 1);
            // 缺失或为空：L3。
            if (name === undefined || name === '') {
                return luaFail(lc, `[L3] wag.fs.download 的 name: 需要非空字符串，got ${typeName(lc, 1)}`);
            }
            // 第二个参数：内容（必须是字符串；数字不隐式转换，与 requireString 同判据）。
            const content = argString(lc, 2);
            // 不是字符串：L3。
            if (content === undefined) {
                return luaFail(lc, `[L3] wag.fs.download 的 content: 需要字符串，got ${typeName(lc, 2)}`);
            }
            // 交给桥（无宿主时静默无操作）。
            ctx.engine.file?.download(name, content);
            // 命令：无返回值。
            return 0;
        },
        // pick() —— 请求：弹文件选择框，返回 { id }（D147 / D149）。
        pick: () => {
            // 不接受参数：多余参数忽略（与其余零参查询同判据）。
            // 发起请求（无桥时按无宿主处理：id 0）。
            const id = ctx.engine.file?.pick() ?? 0;
            // 记录表。
            pushTable(lc, { id });
            // 返回一个值。
            return 1;
        },
        // poll() —— 查询：取走结果（D147）。
        poll: () => {
            // 取走结果（没有桥 = 空队列）。
            const results = ctx.engine.file?.poll() ?? [];
            // 逐条转成字段表。
            const list: TableField[] = [];
            // 遍历。
            for (const r of results) {
                // 追加。
                list.push(toFileResultTable(r));
            }
            // 压记录表。
            pushTable(lc, { results: list });
            // 返回一个值。
            return 1;
        },
    });
    // 把 fs 表挂到 wag 下。
    lc.api.lua_setfield(lc.L, -2, 'fs');
    // 说明：luaFail/typeName 已由 download/pick 使用。
    void luaFail;
    void typeName;
}

/// 把一条文件结果转成字段表。
///
/// 【形状（D11）】成功时 `error` 仍是表（两字段为 nil），失败时 `value` 为 nil。
function toFileResultTable(r: FileResult): FieldTable {
    // 字段表。
    const out: FieldTable = {
        id: r.id,
        ok: r.ok,
    };
    // value：有才写（没有即 nil）。
    if (r.value !== undefined) {
        // 文件名与内容。
        out.value = { name: r.value.name, content: r.value.content };
    }
    // error：永远是一张表（成功时两字段为 nil）。
    if (r.error !== null) {
        // 失败：写两个字段。
        out.error = { type: r.error.type, message: r.error.message };
    } else {
        // 成功：空表（字段都是 nil，但 error 本身存在）。
        out.error = {};
    }
    // 返回。
    return out;
}
