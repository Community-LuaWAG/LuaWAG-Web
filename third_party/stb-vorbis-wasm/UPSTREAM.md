# stb-vorbis-wasm（vendored 构建产物）

## 来源

- 上游：<https://github.com/nothings/stb> 的 `stb_vorbis.c`（v1.24，公共域）
- 来源文件：`LuaWAG/third_party/stb_vorbis.c`（与原生引擎同一份）
- 本目录同时提交 `stb_vorbis.c` 源码与 `decoder.c` 外壳，便于复现。

## 目录内容

| 文件 | 说明 |
|---|---|
| `stb_vorbis.c` | 上游解码器（未修改） |
| `decoder.c` | 同步解码外壳：`wv_probe` / `wv_decode` / `wv_last_error` |
| `dist/stb-vorbis.mjs` | Emscripten ES6 模块工厂 |
| `dist/stb-vorbis.wasm` | WASM 二进制 |

## 为什么单列一个 WASM 模块

- 浏览器自带的 `decodeAudioData` 是异步的，而 `wag.audio.load` 在 Lua 里是
  同步调用（D12：异步只发生在 JS 编排层）。
- wasmoon 的 `dist/` 是 vendored 上游产物，不往里加导出；单独编一个模块
  既保持 wasmoon 干净，也方便以后换解码器。

## 接口

```c
int wv_probe(const unsigned char* data, int len,
             int* out_channels, int* out_rate, int* out_frames);
int wv_decode(const unsigned char* data, int len, short* out_shorts, int max_shorts,
              int* out_frames, int* out_channels, int* out_rate);
int wv_last_error(void);
```

返回 0 成功，非 0 为 `stb_vorbis` 错误码。内存由 JS 侧用 `_malloc` / `_free`
管理；`HEAPU8` / `HEAP16` / `HEAP32` 由 `EXPORTED_RUNTIME_METHODS` 导出。

## 构建流程（复现用）

前置：Emscripten 6.0.11、Node 24。**必须设置 `EMCC_TEMP_DIR`**，否则 emcc 会
在系统临时目录里建目录，沙箱下写不进去（报 `permission denied`）。

```powershell
$env:EMSDK = "C:\Users\vqwjq\emsdk"
$env:EMSDK_NODE = "C:\Users\vqwjq\emsdk\node\24.18.0_64bit\bin\node.exe"
$env:EMSDK_PYTHON = "C:\Users\vqwjq\emsdk\python\3.13.3_64bit\python.exe"
$env:PATH = "C:\Users\vqwjq\emsdk\upstream\emscripten;C:\Users\vqwjq\emsdk\upstream\bin;$env:PATH"
# 编译对象（emcc 直接编译可以工作）
emcc -c third_party/stb-vorbis-wasm/decoder.c -I third_party/stb-vorbis-wasm -O2 -o build/tmp/decoder.o
# 链接（必须给 EMCC_TEMP_DIR 一个已存在的目录，并开 EMCC_DEBUG 走固定临时目录）
$env:EMCC_TEMP_DIR = "C:\...\LuaWAG-Web\build\tmp\emcc2"
$env:EMCC_DEBUG = "1"
emcc build/tmp/decoder.o -O2 -s MODULARIZE=1 -s EXPORT_ES6=1 -s ENVIRONMENT=web,node `
  -s ALLOW_MEMORY_GROWTH=1 `
  -s EXPORTED_FUNCTIONS=_wv_probe,_wv_decode,_wv_last_error,_malloc,_free `
  -s EXPORTED_RUNTIME_METHODS=HEAPU8,HEAP16,HEAP32,UTF8ToString `
  -o third_party/stb-vorbis-wasm/dist/stb-vorbis.mjs
```

## 本机环境备忘（2026-12-24）

- emsdk 里的 Python 实际是 `3.13.3_64bit`（不是 3.11）。
- 沙箱下 emcc 链接阶段会 `tempfile.mkdtemp` 到系统临时目录，写不进去；
  设 `EMCC_TEMP_DIR` 指向工作区内已存在的目录即可（`EMCC_DEBUG=1` 时走固定目录）。
- 直接用 emcc 编译（带输出路径）会因同一原因失败；先 `emcc -c` 到工作区再链接。
