# stb-truetype-wasm（vendored 构建产物）

## 来源

- 上游：<https://github.com/nothings/stb> 的 `stb_truetype.h`（v1.28，公共域）
- 来源文件：原生引擎 `LuaWAG/third_party/stb_truetype.h`（与原生同一份）

## 目录内容

| 文件 | 说明 |
|---|---|
| `stb_truetype.h` | 上游栅格化器（未修改） |
| `decoder.c` | 同步栅格外壳：字体槽位、度量、字形位图、缺字判定 |
| `dist/stb-truetype.mjs` | Emscripten ES6 模块工厂（WASM 单文件内嵌） |

## 为什么单列一个 WASM 模块

- `wag.font.load_ttf` / `glyph` 在 Lua 里是同步调用（D12）；
- 浏览器没有同步的字体栅格化接口；
- stb_truetype 编成独立模块后，JS 侧可以同步取“位图 + 度量”。
- 图集页与句柄**不在本模块**：本模块只管字体字节与栅格化，图集由
  `src/text/font.ts` 管，纹理由 `src/gfx/image-store.ts` 管。

## 接口

```c
int font_load(const unsigned char* data, int len, double pixel_size);
int font_metrics(int slot, double* pixel_size, double* ascent, double* descent,
                 double* line_gap, int* num_glyphs);
int font_has_glyph(int slot, int codepoint);
unsigned char* font_glyph(int slot, int codepoint, int* w, int* h,
                          int* xoff, int* yoff, double* advance, int* missing);
void font_free_bitmap(unsigned char* bmp);
void font_unload(int slot);
const char* font_last_error(void);
```

`font_load` 返回内部槽位（0..63）；失败返回 -1。`font_glyph` 返回 8 位覆盖率位图
（空格等无位图字形返回 NULL 且 w/h=0）。`double` 输出用 JS 侧 `DataView` 从
WASM 内存读取（没有导出 HEAPF64）。

## 构建流程（复现用）

```powershell
emcc -c third_party/stb-truetype-wasm/decoder.c -I third_party/stb-truetype-wasm -O2 -o build/tmp/fontdec.o
$env:EMCC_TEMP_DIR = "C:\...\LuaWAG-Web\build\tmp\emcc2"
$env:EMCC_DEBUG = "1"
emcc build/tmp/fontdec.o -O2 -s MODULARIZE=1 -s EXPORT_ES6=1 -s SINGLE_FILE=1 `
  -s ALLOW_MEMORY_GROWTH=1 `
  -s EXPORTED_FUNCTIONS=_font_load,_font_metrics,_font_has_glyph,_font_glyph,_font_free_bitmap,_font_unload,_font_last_error,_malloc,_free `
  -s EXPORTED_RUNTIME_METHODS=HEAPU8,HEAP32,UTF8ToString `
  -o third_party/stb-truetype-wasm/dist/stb-truetype.mjs
```
