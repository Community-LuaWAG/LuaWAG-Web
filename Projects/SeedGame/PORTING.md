# SeedGame 的 Web 移植说明

本目录是原生 `Projects/SeedGame/` 的 Web 移植（卡带工程，不进入 `content/`）。
玩法、菜单、结点、回放逻辑与素材均保持原样；只做了下表的形状适配。

## 修改点

| 文件 | 原生 | Web 版 | 原因 |
|---|---|---|---|
| `main.lua` | `GAME_DIR = "Luminosa/" .. PREFIX:gsub("%.", "/")` | `GAME_DIR = resolve.luminosa_dir() .. "/" .. PREFIX:gsub("%.", "/")` | Web 的 MEMFS 当前目录是 `/`，`load_shader` 直接读 MEMFS；相对路径读不到。`audio.set_dir` 与字体路径本来就接受绝对路径。 |
| `main.lua` | `wag.engine.get_state() == "paused"`（3 处） | `wag.engine.get_state().state == "paused"` | Web 的查询一律返回记录表。 |
| `main.lua` | `local verb, arg = wag.control.take()` | `local c = wag.control.take(); local verb, arg = c.verb, c.arg` | `take()` 返回 `{ verb, arg }` 记录表，不是多返回值。 |
| `main.lua` | `wag.audio.duration(game_music) or 0.0` | `wag.audio.duration(game_music).seconds or 0.0` | `duration()` 返回 `{ seconds }`。 |
| `main.lua` | `local ok, handle = pcall(wag.image.load_from_snapshot, ...)` | `local ok, result = pcall(...)`，成功取 `result.handle` | `load_from_snapshot` 成功返回 `{ handle }`。 |
| `main.lua` | `PauseRenderFunc` 里直接使用未声明的 `fw` / `fh` | 函数开头 `local fw, fh = S.frame_size()` | 原生缺陷：这两个局部变量在暂停渲染函数里不存在；补上后才能铺满暂停帧背景。 |
| `state.lua` | `local w, h = wag.space.get_frame_size()` | `local f = wag.space.get_frame_size(); local w, h = f.w, f.h` | `get_frame_size()` 返回 `{ w, h }`。 |
| `replay.lua` | `io.open("/game/seedgame.rep")` 读写 | 保存走 `wag.fs.download("seedgame.rep", text)`；读取走 `wag.fs.pick()` + `poll()`，`R.load()` 拆成 `request_load()` / `poll_load()`；新增 `R.is_waiting()`、`R.saved_name` | D146–D152：MEMFS 刷新即失，改为手动文件存取；解析逻辑不变，只把读写换成字符串。 |
| `main.lua` | `start_replay()` 同步 `replay.load()` | 先请求文件选择框，菜单帧轮询结果；等待期间不响应菜单输入 | D146–D152：文件选择是异步的。 |
| `main.lua` | 保存后无提示 | `M.menu_hint` 显示“回放已保存为下载文件”/读取失败原因 | D146–D152：下载结果由浏览器决定，至少告诉玩家发生了什么。 |
| `menu.lua` | 主菜单无提示行 | `M.menu_hint` 有值时在按钮下方画一行 | 同上。 |

其余文件（`game.lua`、`collision.lua`、5 个 GLSL、4 个音频、字体、`NOTICE.md`）与原生逐字节一致。

## 已知限制

- 回放不再写 MEMFS：保存触发浏览器下载 `seedgame.rep`，读取用文件选择框
  （`wag.fs.download` / `wag.fs.pick` / `wag.fs.poll`，D146–D152）。刷新页面后
  内存里的录像丢失，但已下载的文件还在；不做自动持久化。
- 本工程被 `tools/gen-manifest.mjs --project SeedGame` 挂到虚拟根 `Luminosa/Project/`；
  浏览器构建前需要手工生成清单。Node 测试固定使用 Smoke 清单。
- 字体/音频的授权见本目录 `NOTICE.md`（不附带商业授权）。

## 验证

`?control=1` 下 `publish("node", ...)` 写 `/game/debug/state.json`；
在 MEMFS 写入 `/game/control/command.txt` 一行 `jump seedgame:play` 后，当前结点切换。

回放文件存取：游玩中按 Esc 暂停 → 选“保存录像并回到主菜单” → 浏览器下载
`seedgame.rep` → 主菜单选“精彩回放” → 在文件选择框里选中刚下载的文件 → 开始回放。
下载与选择框都需要浏览器用户手势（按键 / 点击触发）。
