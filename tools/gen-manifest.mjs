// =============================================================================
//  tools/gen-manifest.mjs
//
//  扫描 content/ 生成预载清单（TS 模块）。
//
//  【为什么是 TS 模块而不是 JSON】
//    D67：构建期生成 TS 模块，直接进 bundle，运行时不必再拉一次。
//
//  【清单里放什么】
//    只有相对路径（统一 `/`，字典序）。文件字节由调用方在启动时读入
//    （浏览器 fetch / Node fs）—— 清单只描述“有哪些文件”。
//
//  【用法】node tools/gen-manifest.mjs
// =============================================================================

import { readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// 仓库根 = 本文件上一级。
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
// 内容目录与输出文件。
const contentDir = join(root, 'content');
const outFile = join(root, 'src', 'generated', 'preload-manifest.ts');

// 递归收集文件（相对 content/ 的路径，统一用 `/`）。
function walk(dir, out) {
    // 逐项读取。
    for (const name of readdirSync(dir)) {
        // 完整路径。
        const full = join(dir, name);
        // 目录则递归。
        if (statSync(full).isDirectory()) {
            walk(full, out);
        } else {
            // 文件：转成相对路径、统一分隔符。
            out.push(relative(contentDir, full).replaceAll('\\', '/'));
        }
    }
}

// 收集并排序。
const files = [];
walk(contentDir, files);
files.sort();

// 生成 TS 模块内容。
const body = `// 本文件由 tools/gen-manifest.mjs 生成；不要手改。
// 生成时间见 git 历史；内容 = content/ 下的相对路径（字典序）。
export const CONTENT_FILES: readonly string[] = [
${files.map((f) => `    '${f}',`).join('\n')}
];
`;

// 写盘（目录不存在则创建）。
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, body, 'utf8');
// 打印结果。
console.log(`manifest: ${files.length} files -> ${outFile}`);
