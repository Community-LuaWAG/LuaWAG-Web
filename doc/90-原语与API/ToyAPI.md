# Toy API

> B 站 Toy 平台的官方 JS SDK 在 Lua 侧的对接层。
> 与原生 LuaWAG 的 Steam 对接同型：**独立构建**（有 Toy 构建与普通构建），
> 普通构建下 `wag.toy` 表仍在，但所有能力不可用（`available()` 为 false）。
>
> 当前版本**只做 Web 端**（`www.bilibili.com/toy/<slug>/`，PC 浏览器）。
> 仅 B 站 App 内可用的能力（容器控制、播放器控制、页面关闭通知、相册、分享）
> **当前版本不支持**；脚本用 `wag.toy.is_support(...)` 判断，Web 端恒为 false。

---

## 一、两种构建

| 构建 | 命令 | SDK | `wag.toy.available()` |
|---|---|---|---|
| 普通构建 | `npm run build` | 不加载 | `false` |
| Toy 构建 | `npm run build:toy` | 页面静态加载 `toy-sdk.js` | `true`（SDK 就绪后） |

- Toy 构建在启动时等 SDK 就绪，**最多 10 秒**；等不到直接报错退出（错误页）；
- 普通构建不读 `window.toy`，`wag.toy` 的请求一律立刻得到
  `ok = false, error.type = "unsupported"`；
- Toy 页面跑在 `/toy/<slug>/` 子路径下，Toy 构建用相对 base（`base: './'`）。

---

## 二、调用模型：请求 → 轮询

Lua 侧调用是同步的，而 SDK 全部是 Promise。所以：

1. 发起调用，**立刻**拿到请求 id；
2. 结果在帧与帧之间到达，进桥的队列；
3. 脚本在帧钩子里用 `wag.toy.poll()` 取走。

```lua
local id = wag.toy.user_profile().id

function ExtFrameFunc(info)
    for _, r in ipairs(wag.toy.poll().results) do
        if r.id == id then
            if r.ok then
                -- r.value = { avatar, nickname, level?, toyOpenId? }
            else
                -- r.error = { type, code, message }
            end
        end
    end
end
```

- **引擎不会把结果直接回调给 Lua**（不新增钩子、不新增阶段）；
- `poll()` 取走即空；任何钩子里都能调；
- 结果在帧内不会变化（rAF 回调是同步的），一帧之内重复 `poll()` 是安全的；
- 队列上限 **256** 条，满则丢最旧（首次丢记一条 L2）；
- 每个请求 **15 秒**超时（`error.type = "timeout"`），超时后迟到的结果丢弃。

### 结果表

```lua
r = {
    id = 3,                    -- 请求 id（单调递增，永不复用）
    ok = true,                 -- 成功 / 失败
    value = ...,               -- SDK 返回值的原样 JSON 形态；失败时 nil
    error = { type, code, message },  -- 成功时三字段均为 nil
}
```

- `value` 的字段名与官方 SDK 一致（例如 `toyOpenId`、`scoreNote`）；
- 成功时 `error` 仍是表（三字段为 nil），失败时 `value` 为 nil；
- `error.type` 用 SDK 的粗分类（`unsupported` / `not_logged_in` / `user_denied` /
  `invalid_param` / `http_error`（限流 `code = 307044`）/ `no_permission` / `not_found` …）；
  `message` 保留原文（含 `[ToySDK]` 前缀）。

---

## 三、API 一览（v1）

```lua
wag.toy.available()             -- { value = bool }（同步）
wag.toy.is_support(ability)     -- { id } → value = bool
wag.toy.user_profile()          -- { id } → value = { avatar, nickname, level?, toyOpenId? }
wag.toy.cloud_get(keys?)        -- { id } → value = { [key] = string }
wag.toy.cloud_set(items)        -- { id } → value = nil
wag.toy.cloud_remove(keys)      -- { id } → value = nil
wag.toy.rank_submit(req)        -- { id } → value = { score = n }
wag.toy.rank_list(req?)         -- { id } → value = { { rank, score, nickname, avatar, scoreNote }, ... }
wag.toy.rank_my(req?)           -- { id } → value = { ranked, rank, score, scoreNote }
wag.toy.rank_clear(req?)        -- { id } → value = nil
wag.toy.poll()                  -- { results = { ... } }
```

### `available()`

```lua
local ok = wag.toy.available().value
```

- 同步查询；`true` = Toy 构建且 SDK 已就绪；
- 普通构建恒 `false`；它不发起加载、不等待。

### `is_support(ability)`

```lua
local id = wag.toy.is_support("getUserProfile").id
-- 之后 r.value = true | false
```

- `ability` 是字符串，名字与官方 SDK 一致（如 `"getUserProfile"`、`"getCloudStorage"`、
  `"submitScore"`）；传非字符串或空串 ⇒ L3；
- 普通构建下结果 `ok = false, type = "unsupported"`（不是 `value = false`）；
- **`is_support` 只是 SDK 能力声明**，宿主页版本过旧时个别能力仍可能在调用时
  返回 `unsupported`（官方 SDK 文档的说明，例如 `getRankInfo`）。

### `user_profile()`

```lua
local id = wag.toy.user_profile().id
-- r.value = { avatar, nickname, level?, toyOpenId? }
```

- 需要用户已登录；未登录 ⇒ `type = "not_logged_in"`；
- 用户拒绝授权 ⇒ `type = "user_denied"`；
- **不预检用户手势**：已授权过的重复调用不需要手势；首次调用由平台按授权状态决定
  是否弹确认框（在用户手势后的几秒内调用最稳）；
- `level` 可能缺失（老版本 SDK / 拿不到），**缺失按“无法判断”处理，不要当 LV0**；
- `toyOpenId` 只在当前 Toy 内关联用户，不得写入埋点或公开日志；
- 外部手机浏览器调用会先被引导打开 App，然后 reject `unsupported`。

### 云存储

```lua
local id = wag.toy.cloud_get({ "best", "coins" }).id
-- r.value = { best = "120", coins = "5" }（未命中的 key 不出现）

wag.toy.cloud_set({ best = "120", coins = "5" })
wag.toy.cloud_remove({ "coins" })
```

- 按「登录用户 + Toy」隔离，需已登录；
- key 只能含字母、数字、下划线、短横线，≤128 字节；value 必须是字符串
  （存对象自己 `JSON.stringify`）；
- `cloud_get()` 不传 = 读全部；
- 写是批量 upsert（同 key 覆盖）；
- 失败语义：未登录 `not_logged_in`；用户撤回云存档授权后平台弹窗请求重新授权，
  拒绝 ⇒ `user_denied`；限流 `http_error` + `code = 307044`；
- **云存储当存档用，不要当内存**：游玩中先放页面内存，只在结算/过关/页面隐藏时落盘；
  一次调用带多个键值，不要 for 循环逐个调用。

### 排行榜

```lua
wag.toy.rank_submit({ score = 120, board = 1 })   -- → { score = 120 }（总榜历史最高）
wag.toy.rank_list({ board = 1, period = "week", limit = 20 })  -- → 数组
wag.toy.rank_my({ board = 1, period = "week" })   -- → { ranked, rank, score, scoreNote }
wag.toy.rank_clear({ boards = { 1 } })
```

- `board`：1..5（不传默认 1）；`period`：`"all"` / `"month"` / `"week"` / `"day"`（默认 `"all"`）；
- `limit`：不传按后端默认（≤100）；
- `withScoreNote = true` 时每条带 `scoreNote`；不传则 `scoreNote` 为空串；
- `rank_submit` 的 `score` 是**绝对成绩**，整数 −16777216..16777215；`scoreNote` ≤200 字符；
- `rank_my` 是否上榜必须看 `ranked`（分数允许 0 / 负）；
- `rank_list` 游客可读；`rank_submit` / `rank_my` / `rank_clear` 需登录；
- **按事件提交**：结算时提交一次即可；重复提交同分不覆盖但消耗额度；
- 不要轮询榜单；读一次后本地复用，刷新交给玩家手动触发；
- 限流 `http_error` + `code = 307044` ⇒ 退避后重试，不要立刻原样重试。

### 关于用户手势

官方 SDK 中 `navigate`、`openChargePanel`、`requestCamera`、`requestMicrophone`
要求 `navigator.userActivation.isActive`（用户手势后的瞬时窗口，约几秒）。
**这些能力当前版本未接**；将来接入时桥会在调用前预检，不在窗口内直接返回
`error.type = "not_activated"`，而不是让 SDK 抛错。v1 的 `user_profile` 不预检。

---

## 四、错误与边界

| 情况 | 结果 |
|---|---|
| 参数类型/取值错（如 `is_support(1)`、`cloud_set("x")`） | L3 抛出（`pcall` 可接） |
| SDK 调用失败 | 结果 `ok = false`，`error.type` 原样 |
| 普通构建 / SDK 缺失 | 结果 `ok = false`，`type = "unsupported"` |
| 桥内超时（15 秒） | 结果 `ok = false`，`type = "timeout"` |
| 结果队列满（256） | 丢最旧，首次记 L2 |
| Toy 构建等 SDK 超 10 秒 | 启动失败（错误页），引擎不进入帧循环 |
| `is_support` 返回 true 但调用失败 | 正常：以调用的 `error` 为准 |

**不把 SDK 的运行时状态当引擎错误**：未登录、用户拒绝、限流都是正常结果，
不抛 L3、不终止引擎。

---

## 五、与 Steam 对接的对照

| 项 | Steam（原生） | Toy（Web） |
|---|---|---|
| 形态 | 原生 SDK 链接进引擎 | 页面里的 JS SDK（`window.toy`） |
| 构建 | 独立 Steam 构建 | 独立 Toy 构建（`build:toy`） |
| 初始化 | 早于 Lua | Toy 构建等 SDK 就绪（10 秒） |
| 结果 | 多数同步；`poll()` 取事件 | 全部异步；`poll()` 取结果 |
| 失败 | 布尔 / nil | 结果表 `ok` + `error.type` |
| 能力探测 | 无 | `is_support` |
| 暂停源 | `steam_overlay` | 无（容器/播放器未接） |

---

## 六、检查表

- [ ] 先 `available()`，再决定是否走 Toy 功能；
- [ ] 用 `is_support` 判断能力，不要靠“Web 版应该支持”猜；
- [ ] 请求发出后，在帧钩子里 `poll()` 取结果，不要在渲染钩子里发起请求；
- [ ] 每个请求的 `id` 自己记着（结果可能与其他请求混在同一批里）；
- [ ] 云存储只在关键节点落盘，批量读写；
- [ ] 排行榜结算时提交一次，不轮询、不立即重试限流；
- [ ] 不在 `toyOpenId` 里写埋点或公开日志。
