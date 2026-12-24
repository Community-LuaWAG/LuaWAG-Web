# stb-image-wasm（vendored 构建产物）

## 来源

- 上游：<https://github.com/nothings/stb> 的 `stb_image.h`（v2.30，公共域）
- 来源文件：本机 `LuaSTG-Sub&aex/Selen2D/3rd_party/stb_image/stb_image.h`
  （与上游 v2.30 同版；原生仓库用的是 SDL3 自带的 PNG/BMP 解码器，
  但浏览器里 `createImageBitmap` 是异步的，必须自带同步解码器，见 D69/D76）。

## 目录内容

| 文件 | 说明 |
|---|---|
| `stb_image.h` | 上游解码器（未修改） |
| `decoder.c` | 同步解码外壳：`img_probe` / `img_decode_rgba` / `img_free` / `img_last_error` |
| `dist/stb-image.mjs` | Emscripten ES6 模块工厂（WASM 单文件内嵌） |

## 接口

```c
int img_probe(const unsigned char* data, int len, int* w, int* h, int* comp);
unsigned char* img_decode_rgba(const unsigned char* data, int len, int* w, int* h);
void img_free(unsigned char* pixels);
const char* img_last_error(void);
```

输出固定 RGBA8（4 字节/像素，自上而下）。返回 0 成功；解码失败返回 NULL。

## 构建流程（复现用）

前置：Emscripten 6.0.11。与 stb_vorbis 同一条路（见
`third_party/stb-vorbis-wasm/UPSTREAM.md`）：**必须设置 `EMCC_TEMP_DIR`**，
先 `emcc -c` 到工作区再链接。

```powershell
emcc -c third_party/stb-image-wasm/decoder.c -I third_party/stb-image-wasm -O2 -o build/tmp/imgdec.o
$env:EMCC_TEMP_DIR = "C:\...\LuaWAG-Web\build\tmp\emcc2"
$env:EMCC_DEBUG = "1"
emcc build/tmp/imgdec.o -O2 -s MODULARIZE=1 -s EXPORT_ES6=1 -s SINGLE_FILE=1 `
  -s ALLOW_MEMORY_GROWTH=1 `
  -s EXPORTED_FUNCTIONS=_img_probe,_img_decode_rgba,_img_free,_img_last_error,_malloc,_free `
  -s EXPORTED_RUNTIME_METHODS=HEAPU8,HEAP32,UTF8ToString `
  -o third_party/stb-image-wasm/dist/stb-image.mjs
```
