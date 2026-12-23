# wasmoon-lua5.1（vendored）

## 来源

- 上游：https://github.com/JX3BOX/wasmoon-lua5.1
- 基线 commit：`666406d18a9537574b73dc29a89e94e3736b8d89`（1.18.13）
- Lua 版本：PUC Lua 5.1.5
- 构建工具：Emscripten 6.0.11（与上游 CI 一致）

## 目录内容

只放构建产物，不放源码：

| 文件 | 说明 |
|---|---|
| `dist/index.js` | CommonJS 入口 |
| `dist/index.mjs` | ESM 入口 |
| `dist/index.d.ts` / `dist/index.d.mts` | 类型声明 |
| `dist/liblua5.1.wasm` | Lua 5.1.5 编译产物 |

## 为什么是 vendor 而不是 npm 依赖

- 构建不依赖 npm 上的版本漂移；产物是仓库里的固定资产。
- 上游的 `dist/` 需要自行构建（见下），npm 包与本地构建的产物一致性要人工核对。
- 需要改构建参数（如导出 `luaopen_bit`）时，改上游仓库、重新构建、再拷入即可。

## 构建流程（复现用）

前置：Emscripten 6.0.11、Node 24、Git Bash。

```bash
# 1. 装依赖
cd wasmoon-lua5.1
npm ci

# 2. 编译 Lua 5.1.5 → WASM
#    需要 emcc 在 PATH；在 Git Bash 里执行
./build.sh

# 3. 构建 JS 包
npm run build
```

产出在 `dist/`。本目录只保留 `dist/` 的 5 个文件。

## 本机环境备忘（2026-12-23）

- Emscripten 装在 `C:\Users\vqwjq\emsdk`（6.0.11），
  路径需自行加：`emsdk\upstream\emscripten`、`emsdk\upstream\bin`，
  并设 `EMSDK`、`EMSDK_NODE`、`EMSDK_PYTHON`。
- PowerShell 下 `npm.ps1` 受执行策略限制，用 `npm.cmd`。
- `emsdk.py` 的下载在中断后会重下并截断；重下时设 `EMSDK_KEEP_DOWNLOADS=1`，
  或用 curl 下到 `downloads/<hash>-wasm-binaries.zip` 再 `emsdk install`。
