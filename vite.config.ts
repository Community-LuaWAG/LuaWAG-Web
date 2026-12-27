import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';

/// Toy SDK 的静态脚本地址（D139：用户确认静态 `<script>`，不动态注入）。
const TOY_SDK_URL = '//s1.hdslb.com/bfs/seed/toy/app/sdk/toy-sdk.js';

/// Toy 构建的 index.html 插件：在 `<head>` 里静态加 SDK 脚本。
///
/// 【为什么只在 Toy 构建加】D135：普通构建不加载 SDK、不打包 Toy 适配层；
///   脚本标签只在 Toy 构建出现（D139）。
function toySdkScript(): Plugin {
    return {
        name: 'luawag-toy-sdk',
        transformIndexHtml(html: string): string {
            // 插到 `<head>` 之后（SDK 需要在入口模块之前开始加载）。
            return html.replace(
                '</title>',
                `</title>\n    <script src="${TOY_SDK_URL}"></script>`,
            );
        },
    };
}

export default defineConfig(({ mode }) => {
    // 是否 Toy 构建（D139）。
    const isToy = mode === 'toy';
    return {
        // Toy 页面跑在 `/toy/<slug>/` 子路径下（D136）：相对 base。
        base: isToy ? './' : '/',
        // 构建期常量（D139）。
        define: {
            __WAG_TOY__: JSON.stringify(isToy),
        },
        // Toy 构建才加 SDK 脚本标签。
        plugins: isToy ? [toySdkScript()] : [],
        server: {
            port: 5173,
            strictPort: false,
        },
        build: {
            target: 'es2022',
            sourcemap: true,
        },
        test: {
            environment: 'node',
            include: ['tests/**/*.test.ts'],
        },
    };
});
