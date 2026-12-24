// =============================================================================
//  tools/serve-dist.mjs
//
//  极简静态服务器：把 dist/ 挂到 http://127.0.0.1:<port>/（只读）。
//
//  【为什么不用 vite preview】preview 会起它自己的 watcher / 端口探测；
//    这里只要“把 dist 发出去”，一个几十行的静态服务器更可控（也不占 5173）。
//
//  【用法】node tools/serve-dist.mjs [--port 4180] [--dir dist]
// =============================================================================

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// 仓库根。
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

// 解析参数。
const args = process.argv.slice(2);
let port = 4180;
let dir = join(root, 'dist');
for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port') port = Number(args[++i]);
    else if (args[i] === '--dir') dir = resolve(args[++i]);
}
if (!existsSync(dir)) {
    console.error(`目录不存在：${dir}（先构建）`);
    process.exit(2);
}

// MIME 表。
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.wasm': 'application/wasm',
    '.png': 'image/png',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
};

// 建服务器。
const server = createServer(async (req, res) => {
    try {
        // 取路径（去掉查询串）。
        const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
        // 目录 → index.html。
        let rel = urlPath === '/' ? '/index.html' : urlPath;
        // 规范化并限制在 dir 内（防目录穿越）。
        const file = resolve(join(dir, normalize(rel)));
        if (file !== dir && !file.startsWith(dir + sep)) {
            res.writeHead(403);
            res.end('forbidden');
            return;
        }
        // 读文件。
        const data = await readFile(file);
        // 设 MIME。
        res.writeHead(200, {
            'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
            'Cache-Control': 'no-store',
        });
        // 返回。
        res.end(data);
    } catch {
        // 404。
        res.writeHead(404);
        res.end('not found');
    }
});

// 监听。
server.listen(port, '127.0.0.1', () => {
    console.log(`serving ${dir} at http://127.0.0.1:${port}/`);
});
