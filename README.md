# LuaWAG-Web

LuaWAG 的浏览器移植：用 Lua 写游戏逻辑，引擎跑在 WebGL2 上。

原生 LuaWAG 是 C++20 + SDL3 + OpenGL 3.3 + LuaJIT 的 Windows-first 引擎。这一份把同样的帧线、钩子、容器、池、绘制原语搬到了浏览器：TypeScript + WebGL2 + wasmoon（PUC Lua 5.1.5）。脚本侧沿用原生那一套 `WagLib` / `Lumi` / `Project` 分层与用户词汇，写惯原生的人不需要重新学一套 API；只是查询类原语一律返回记录表（`{ value }` / `{ handle }` / `{ w, h }`），命令类没有返回值。

它不试图替开发者决定“世界应该是什么样”。引擎给帧循环、输入、音频、渲染原语和脚本边界；玩法、UI、物理、场景都在 Lua 侧。

> 这不是原生引擎的完整镜像：`wag.light`（2D 光照）和 Steam 集成当前版本不支持。完整清单见 [已知限制](#已知限制)。

## 技术栈

| 层 | 用什么 |
|---|---|
| 引擎核 | TypeScript（strict，ES2022），全部重写，不是 C++ 的包装 |
| Lua 运行时 | [wasmoon-lua5.1](https://github.com/JX3BOX/wasmoon-lua5.1)（PUC Lua 5.1.5，编成 WASM；vendored 产物） |
| 图形 | WebGL2 + GLSL ES 3.00（自定义片元 `#version 330 core` 由引擎机械迁移） |
| 窗口 / 帧循环 | `<canvas>` + `requestAnimationFrame`；固定 `dtg = 1/60`，节拍用原生同款 deadline 模型 |
| 输入 | DOM Keyboard / Mouse 事件 + Pointer Lock + Gamepad API |
| 音频 | Web Audio：AudioWorklet 里自写混音器；WAV 纯 TS 解码，OGG 用 vendored stb_vorbis |
| 图片 / 字体 | vendored stb_image / stb_truetype（同步解码，WASM 单文件内嵌） |
| 构建 | Vite + esbuild，类型检查 `tsc --noEmit` |
| 测试 | vitest（Node 环境，47 文件 / 349 条） |

**没有用 Emscripten。** 引擎核与绑定层是 TypeScript 重写（原 C++ 源码只作为行为规格），不存在“把 C++ 引擎编译到 WASM”这一步；构建和运行都不需要 Emscripten。仓库里的 WASM 全是第三方运行时的 vendored 产物：wasmoon 的 Lua VM 来自上游构建，stb_image / stb_vorbis / stb_truetype 是本仓库 `decoder.c` 外壳的构建产物；它们都以 `dist/` 提交进仓库（来源与复现步骤见 `third_party/*/UPSTREAM.md`）。所以克隆下来 `npm ci` 就能构建、能跑，不需要装 Emscripten 工具链。

## 快速开始

需要 Node（仓库开发用 Node 24）与一个支持 WebGL2 的现代浏览器。

```bash
npm ci
npm run dev          # http://localhost:5173/
```

默认跑的是 `Projects/Smoke`（最小烟雾测试：白矩形 + 钩子验证）。要换工程，先重新生成预载清单再启动：

```bash
node tools/gen-manifest.mjs --project Starfall
npm run dev
```

仓库里现成的卡带：

| 工程 | 是什么 |
|---|---|
| `Projects/Smoke` | 最小骨架：`GameInit` / `MainFrameFunc` / `MainRenderFunc`，画一个白矩形 |
| `Projects/Starfall` | 自写的小游戏（接星星 + 打陨石）：着色器、字体、输入、容器、碰撞、随机、音频都过一遍 |
| `Projects/SeedGame` | 原生 SeedGame 的轻度移植：菜单、玩法、暂停快照、录像回放；改动清单见 `Projects/SeedGame/PORTING.md` |
| `Projects/*Test` | 专项卡带（图片 / 字体 / 容器 / 快照 / 网格 / 着色器 / 上下文丢失） |

构建：

```bash
npm run build        # tsc --noEmit && vite build，产物在 dist/
npm run build:toy    # Toy 构建：静态加载 B 站 Toy SDK，相对 base（/toy/<slug>/ 用）
```

`dist/` 是纯静态文件，随便找个静态服务器就能跑；仓库自带一个：

```bash
node tools/serve-dist.mjs --port 4180
```

## 一个最小工程

```lua
-- Projects/MyGame/main.lua

function GameInit()
    wag.log.info("mygame", "init")
end

function MainFrameFunc(info)
    -- 每逻辑帧一次；info.dtg 恒为 1/60
end

function MainRenderFunc(info)
    wag.draw.draw_image(0, 0, 0, -200, -100, 400, 200)   -- 0 = 白纹理
end
```

放进 `Projects/MyGame/`，`node tools/gen-manifest.mjs --project MyGame` 生成清单，再 `npm run dev`。目录扫描、钩子名、层装载次序都与原生一致，详见 [doc/](doc/)。

## 仓库结构

```text
content/Luminosa/        运行时脚本（唯一会预载的脚本）
  WagLib/                引导层（init / hooks / boot / load / resolve …）
  Lumi/Basic/            官方基础库（object / rng / font / text / shader …）
Projects/                卡带工程（构建时按清单选一个挂到 Luminosa/Project）
Lumis/                   增强库源码区（不预载；当前为空，只有边界说明）
src/                     TypeScript 引擎（api / engine / gfx / audio / input / diagnostics …）
third_party/             vendored 构建产物（wasmoon、stb_image、stb_vorbis、stb_truetype）
doc/                     游戏开发者文档（按原生 doc/ 的目录结构）
tests/                   vitest（Node，47 个文件 / 349 条）
tools/                   清单生成、静态服务器、浏览器探针（截图 / 按键 / 性能）
```

`content/` 里只放 `WagLib` 与 `Lumi/Basic`；增强库和卡带都在仓库根，不进运行时。这是有意的边界，见 `Lumis/README.md`。

## 浏览器里多了什么

原生靠命令行开关，Web 版对应 URL 查询参数：

| URL | 对应原生 | 作用 |
|---|---|---|
| `?diagnostics=1`（或 `#diagnostics`） | `--diagnostics` | 写 `session.json` / `perf_log.jsonl` / `pool_log.jsonl` / `errors.jsonl` 到 MEMFS 的 `/game/debug/` |
| `?control=1` | `--control=<dir>` | 开控制通道：脚本 `wag.control.take()` 读 `/game/control/command.txt`，`publish()` 写 `/game/debug/state.json` |
| `?start_node=<id>` / `?start-node=<id>` | `--start-node=<id>` | 原样传给脚本（引擎不解释） |

诊断内容可以用 `window.__luawagDiagnostics.files()` 当场取出来；控制通道的只读句柄在 `window.__luawagControl`。

## 已知限制

这些是当前版本的真实状态，不是待办清单的修辞：

- **没有自动持久化。** 脚本读写的文件（回放、诊断、存档）都在 wasmoon 的 MEMFS 里，刷新页面就没了；OPFS / IndexedDB 没有接。需要跨会话保留的数据，用 `wag.fs.download` 手动存成下载文件、`wag.fs.pick` 选回来（只做文本，见 [文件存取](doc/90-原语与API/文件存取.md)）。
- **没有 `wag.light`、没有 `wag.steam`。** 光照与 Steam 是原生独有的两块，本移植未实现。
- **Toy 当前只支持 Web 端。** `npm run build:toy` 的 Toy 构建对接 B 站 Toy SDK（`wag.toy`），
  但仅做 Web 端（PC 浏览器）；App 专属能力（容器/播放器控制、页面关闭通知、相册、分享）
  当前版本不支持，也没有触屏输入。见 [Toy API](doc/90-原语与API/ToyAPI.md)。
- **没有 `--no-focus-pause`。** 失焦默认暂停源在 Web 版是有的，但没有启动开关去关掉它。
- **没有窗口拖拽。** `info.dragging` 恒为 `false`；`Lumi.Basic.drag_pause` 会装载但永远不会触发。
- **没有热重载。** 脚本改动要重建（开发时靠 Vite 的整页刷新）。
- **资产全量进 bundle。** `src/main.ts` 的 `import.meta.glob` 目前把 `Projects/**` 全部打进产物，与清单里选中的工程无关；按项目裁剪还没做。
- **日志没有文件轮转。** 内存环形缓冲（2048 条）+ 控制台；诊断缓冲 4096 条、无 64 MB 轮转、`file`/`line` 恒为 `null`。
- **真实 GPU / 真实音频的验证还不完整。** 现有冒烟大多在无头 Chrome（SwiftShader）里跑的；浏览器里出声、全屏手势、可见窗口性能仍需人工确认。

## 测试与探针

```bash
npm test             # vitest：47 文件 / 349 条（Node，不需要浏览器）
npm run typecheck    # tsc --noEmit
```

浏览器侧的验证走 `tools/` 里的小脚本（CDP，需要本机 Chrome / Edge）：

```bash
node tools/shot.mjs "http://127.0.0.1:4180/" "build/tmp/smoke.png" --wait 2000
node tools/play.mjs "http://127.0.0.1:4180/" "build/tmp/starfall" --script "right:600,space:100,wait:500,shot:1"
node tools/perf.mjs "http://127.0.0.1:4180/?diagnostics=1"
```

`tools/shot.mjs` 截图 + eval，`tools/play.mjs` 发键盘事件连拍，`tools/perf.mjs` 读 `perf_log` 算帧耗时。用法见各文件头。

## 文档

- 游戏开发者文档：[doc/](doc/)（索引在 `doc/00-索引.md`，症状速查在 `doc/01-常见症状速查.md`）。

文档与源码冲突时以源码为准。查询一律返回记录表、`?diagnostics=1` 这类 Web 契约差异，文档里只在与写法相关的地方点一句，不逐条罗列。

## 许可

代码按仓库根 [LICENSE](LICENSE)（Apache-2.0）处理。第三方组件（wasmoon、stb_image、stb_vorbis、stb_truetype）各自的许可与来源见 `third_party/*/UPSTREAM.md`。卡带工程里的字体、图片、音频素材不附带商业授权，见各自目录下的 `NOTICE.md`。
