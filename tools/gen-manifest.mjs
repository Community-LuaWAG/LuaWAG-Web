// =============================================================================
//  tools/gen-manifest.mjs
//
//  扫描 content/ 与选定的 Projects/<name>，生成预载清单（TS 模块）。
//
//  【为什么是 TS 模块而不是 JSON】
//    D67：构建期生成 TS 模块，直接进 bundle，运行时不必再拉一次。
//
//  【清单里放什么】
//    `{ virtual, source }` 两条路径：
//      · virtual = MEMFS 里相对安装根的路径（`Luminosa/WagLib/init.lua`）
//      · source  = 仓库里相对仓库根的路径（`content/Luminosa/WagLib/init.lua`）
//    文件字节由调用方在启动时读入（浏览器 raw 导入 / Node fs）。
//
//  【为什么 Projects 不在 content/ 里】
//    D64：content/ 只放运行时脚本（WagLib 与 Lumi）；示例工程放仓库根
//    Projects/。构建时按 `--project <name>` 把一个工程挂成
//    `Luminosa/Project/`，与原生目录结构一致。
//
//  【用法】node tools/gen-manifest.mjs [--project Smoke]
// =============================================================================

import { readdirSync, statSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// 仓库根 = 本文件上一级。
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
// 内容目录与输出文件。
const contentDir = join(root, 'content');
const projectsDir = join(root, 'Projects');
const outFile = join(root, 'src', 'generated', 'preload-manifest.ts');

// 解析命令行参数：--project <name>。
const args = process.argv.slice(2);
let projectName = null;
const pi = args.indexOf('--project');
if (pi >= 0 && pi + 1 < args.length) {
    projectName = args[pi + 1];
}

// 递归收集文件（相对 base 的路径，统一用 `/`）。
function walk(dir, base, out) {
    // 逐项读取。
    for (const name of readdirSync(dir)) {
        // 完整路径。
        const full = join(dir, name);
        // 目录则递归。
        if (statSync(full).isDirectory()) {
            walk(full, base, out);
        } else {
            // 文件：转成相对路径、统一分隔符。
            out.push(relative(base, full).replaceAll('\\', '/'));
        }
    }
}

// 收集 content/。
const contentFiles = [];
walk(contentDir, contentDir, contentFiles);
contentFiles.sort();

// 收集选定的工程（若给了 --project）。
const projectFiles = [];
if (projectName !== null) {
    const projectDir = join(projectsDir, projectName);
    // 工程不存在：报错（不静默生成空清单）。
    if (!existsSync(projectDir)) {
        console.error(`project not found: ${projectDir}`);
        process.exit(1);
    }
    // 收集文件。
    walk(projectDir, projectDir, projectFiles);
    projectFiles.sort();
}

// 组装条目：content 与 Project 两层。
const entries = [];
// content/ 下的文件 → 虚拟根下同名路径。
for (const f of contentFiles) {
    entries.push({ virtual: f, source: `content/${f}` });
}
// Project/ 下的文件 → Luminosa/Project/ 下同名路径。
for (const f of projectFiles) {
    entries.push({ virtual: `Luminosa/Project/${f}`, source: `Projects/${projectName}/${f}` });
}

// 生成 TS 模块内容。
const body = `// 本文件由 tools/gen-manifest.mjs 生成；不要手改。
// 生成时间见 git 历史；内容 = content/ + Projects/${projectName ?? '(none)'} 的预载条目。
export interface PreloadEntry {
    /** MEMFS 里相对安装根的路径（例如 Luminosa/WagLib/init.lua）。 */
    virtual: string;
    /** 仓库里相对仓库根的路径（例如 content/Luminosa/WagLib/init.lua）。 */
    source: string;
}

export const PRELOAD_ENTRIES: readonly PreloadEntry[] = [
${entries.map((e) => `    { virtual: '${e.virtual}', source: '${e.source}' },`).join('\n')}
];
`;

// 写盘（目录不存在则创建）。
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, body, 'utf8');
// 打印结果。
console.log(`manifest: ${entries.length} entries (project=${projectName ?? 'none'}) -> ${outFile}`);
