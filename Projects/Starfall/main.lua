-- =============================================================================
--  Projects/Starfall/main.lua
--
--  Starfall（星坠防线）—— 一个用 LuaWAG-Web 现有能力写的小游戏。
--
--  【玩法】
--    · 你是底部的一台接星器（左右移动，方向键或 A/D）；
--    · 星星从上方随机下落，接住一颗 +1 分（金色）；没接住（掉出屏幕）不扣分，
--      但“漏接数”会涨；
--    · 陨石（紫色）从上方砸下来：撞到玩家或越过防线（漏接）都扣 1 条命（共 3 条）；
--      用空格/回车发射激光把它打掉，+2 分；
--    · 分数每 10 分提升一级，下落速度与陨石频率随之上升；
--    · 命数归零 ⇒ 游戏结束，按 R 重开。
--
--  【它验证什么（在真实引擎上跑一遍）】
--    · 自定义着色器：bg.glsl 全屏背景（u_time / u_resolution / v_uv）
--      与 orb.glsl 发光圆（u_params 传颜色与 alpha）
--    · 字体：Lumi.Basic.font 的 RenderTTF 画分数 / 命数 / 提示
--    · 输入：WagLib.input 的按键绑定（左右、空格、R）
--    · 容器 + 碰撞：Lumi.Basic.object 的类注册 / spawn / step / write_batch
--      与 wag.collide.check（星星 vs 玩家）
--    · 随机：Lumi.Basic.rng 的流（星星与陨石的落点、种类）
--    · 音频：WagLib.audio 的音效（接住 / 激光 / 受伤）—— 无音频设备时静音不报错
--    · 状态机：wag.engine.pause / resume 与暂停渲染
--
--  【与原生 SeedGame 的关系】
--    不是移植；只是抄了它的写法（同一套 WagLib/Lumi 库、同样的着色器写法、
--    同样的容器碰撞代理思路）。素材只用仓库自带的 LiberationSansBold。
-- =============================================================================

-- 库。
local input = require("WagLib.input")
local audio = require("WagLib.audio")
local font = require("Lumi.Basic.font")
local shader = require("Lumi.Basic.shader")
local object = require("Lumi.Basic.object")
local rng = require("Lumi.Basic.rng")

-- 本地模块。
local G = require("Project.game")

-- 世界尺寸（逻辑坐标；y 向上，原点居中）。
local WORLD_W = 1920.0
local WORLD_H = 1080.0
-- 防线（玩家所在的水平线）。
local LINE_Y = -400.0

-- 共享状态。
local S = {
    ready = false,
    -- 模式："play" / "pause" / "over"
    mode = "play",
    -- 分数 / 命数 / 等级 / 漏接数。
    score = 0,
    lives = 3,
    level = 1,
    missed = 0,
    -- 玩家位置（x 为世界坐标；y 固定在防线上）。
    px = 0.0,
    -- 玩家开火的冷却（秒）。
    fire_cd = 0.0,
    -- 每帧累积时间（给背景与闪烁）。
    time = 0.0,
    -- 本帧是否已经发射过激光（冷却用）。
    laser_flash = 0.0,
    -- 随机流（main）。
    rng = nil,
    -- 资源句柄。
    bg = nil,
    orb = nil,
    -- 星星 / 陨石列表（逻辑对象；同时有容器句柄）。
    stars = {},
    rocks = {},
    -- 激光（最多一条；简单起见用矩形）。
    laser = nil,
}

-- 把世界坐标（中心）→ 整帧像素的左上角矩形（与 SeedGame 的 world_box 同式）。
-- 注意：Web 端 get_frame_size() 返回 { w, h } 记录表（D8），不是两个返回值。
local function world_box(x, y, w, h)
    local fs = wag.space.get_frame_size()
    local fw, fh = fs.w, fs.h
    local sx = (x - w * 0.5 + WORLD_W * 0.5) / WORLD_W * fw
    local sy = (WORLD_H * 0.5 - (y + h * 0.5)) / WORLD_H * fh
    return sx, sy, w / WORLD_W * fw, h / WORLD_H * fh
end

-- 画一个发光圆（着色器 + u_params）。
local function draw_orb(handle, x, y, r, color, alpha, layer)
    local sx, sy, sw, sh = world_box(x, y, r * 2.0, r * 2.0)
    shader.draw_box(handle, sx, sy, sw, sh, { color[1], color[2], color[3], alpha or 1.0 }, layer, 0.0)
end

-- 注册一个逻辑类（星星与陨石共用一个类，靠 kind 字段区分）。
local CLASS_STAR = 101
-- 玩家类。
local CLASS_PLAYER = 102

-- 星星/陨石类：只负责移动（不参与默认绘制，绘制用着色器）。
object.register(CLASS_STAR, {
    frame = function(b, dt)
        -- 竖直下落。
        b.y = b.y + b.vy * dt
        -- 轻微左右摆动（陨石更明显）。
        b.x = b.x + math.sin(b.wobble) * b.wobble_speed * dt
        b.wobble = b.wobble + dt * 2.2
        -- 掉出屏幕底部：标记死亡。
        if b.y < LINE_Y - 140.0 then
            b.dead = true
        end
    end,
})

-- 玩家类：仅占位（位置由脚本控制，写回用）。
object.register(CLASS_PLAYER, {
    frame = function(b, dt)
        -- 玩家本身不动（位置在 S.px 里维护，每帧写回）。
        b.x = S.px
        b.y = LINE_Y
    end,
})

-- 把一帧的输入与状态推进。
local function update(dt)
    -- 玩家移动。
    local dir = 0.0
    if input.down("left") then dir = dir - 1.0 end
    if input.down("right") then dir = dir + 1.0 end
    S.px = S.px + dir * 760.0 * dt
    -- 夹在屏幕内。
    local half = 64.0
    if S.px < -WORLD_W * 0.5 + half then S.px = -WORLD_W * 0.5 + half end
    if S.px > WORLD_W * 0.5 - half then S.px = WORLD_W * 0.5 - half end

    -- 开火冷却。
    if S.fire_cd > 0.0 then
        S.fire_cd = S.fire_cd - dt
    end
    -- 激光闪光衰减。
    if S.laser_flash > 0.0 then
        S.laser_flash = S.laser_flash - dt
    end

    -- 发射激光（空格或回车）。
    if (input.press("fire") or input.press("enter")) and S.fire_cd <= 0.0 then
        S.fire_cd = 0.16
        S.laser_flash = 0.10
        audio.play_se("laser.wav", { volume = 0.35 })
        -- 检查命中：离玩家最近、且在屏幕内的陨石。
        local best = nil
        local best_d = 1e9
        for i = 1, #S.rocks do
            local r = S.rocks[i]
            if not r.dead then
                local dx = r.x - S.px
                local dy = r.y - LINE_Y
                local d = dx * dx + dy * dy
                -- 只打上方 / 附近的陨石（半屏内）。
                if dy > 0.0 and dy < 900.0 and math.abs(dx) < 90.0 and d < best_d then
                    best_d = d
                    best = r
                end
            end
        end
        if best ~= nil then
            best.dead = true
            S.score = S.score + 2
            audio.play_se("hit.wav", { volume = 0.5 })
        end
    end

    -- 生成星星 / 陨石（按等级控制频率）。
    S.spawn_timer = (S.spawn_timer or 0.0) - dt
    if S.spawn_timer <= 0.0 then
        -- 等级越高越快。
        S.spawn_timer = math.max(0.28, 0.85 - S.level * 0.05)
        -- 30% 概率生成陨石（等级越高越多）。
        local rock_chance = math.min(0.55, 0.22 + S.level * 0.03)
        local is_rock = S.rng:Float() < rock_chance
        local x = S.rng:Range(-WORLD_W * 0.5 + 80.0, WORLD_W * 0.5 - 80.0)
        local speed = (is_rock and 340.0 or 260.0) + S.level * 18.0
        -- 用 object.new 建逻辑对象 + 容器句柄。
        local b = object.new(CLASS_STAR, {
            img_id = 0,
            x = x,
            y = WORLD_H * 0.5 + 60.0,
            vy = -speed,
            wobble = S.rng:Float() * 6.28,
            wobble_speed = is_rock and 40.0 or 18.0,
            kind = is_rock and "rock" or "star",
            radius = is_rock and 42.0 or 34.0,
            visible = false,
            group = is_rock and 2 or 1,
            collides = true,
            hit = { kind = "ellipse", rx = is_rock and 42.0 or 34.0, ry = is_rock and 42.0 or 34.0 },
            layer = 0,
            z = 0,
        })
        if is_rock then
            S.rocks[#S.rocks + 1] = b
        else
            S.stars[#S.stars + 1] = b
        end
    end

    -- 清理已死的（逻辑列表），容器由 object.step 统一 kill。
    local function prune(list)
        for i = #list, 1, -1 do
            if list[i].dead then
                table.remove(list, i)
            end
        end
    end

    -- 星星：掉到底部且接近玩家 ⇒ 接住。
    for i = #S.stars, 1, -1 do
        local b = S.stars[i]
        if not b.dead and b.y <= LINE_Y + 40.0 then
            if math.abs(b.x - S.px) < 78.0 then
                b.dead = true
                S.score = S.score + 1
                audio.play_se("catch.wav", { volume = 0.45 })
            elseif b.y < LINE_Y - 140.0 then
                -- 漏接（已经掉出屏幕，由 frame 标 dead）。
                S.missed = S.missed + 1
            end
        end
    end
    -- 陨石：碰到底部或撞到玩家 ⇒ 扣命；越过防线（漏接）也扣命（否则玩家不动就永不输）。
    for i = #S.rocks, 1, -1 do
        local b = S.rocks[i]
        if not b.dead then
            if b.y <= LINE_Y + 40.0 and math.abs(b.x - S.px) < 78.0 then
                b.dead = true
                S.lives = S.lives - 1
                audio.play_se("hurt.wav", { volume = 0.6 })
                wag.log.info("starfall", string.format("rock hit player lives=%d", S.lives))
            elseif b.y < LINE_Y - 60.0 then
                -- 漏掉的陨石越过防线：也扣 1 命（玩家不动就永不输，游戏结束太慢）。
                b.dead = true
                S.lives = S.lives - 1
                audio.play_se("hurt.wav", { volume = 0.6 })
                wag.log.info("starfall", string.format("rock missed line lives=%d", S.lives))
            end
            if S.lives <= 0 then
                S.mode = "over"
                -- 游戏结束：挂起引擎（这样不会继续下落，且 PauseFrameFunc 可接管）。
                wag.engine.pause()
                wag.log.info("starfall", string.format("game over score=%d", S.score))
            end
        end
    end
    -- 清掉已死的对象（逻辑表）。
    prune(S.stars)
    prune(S.rocks)

    -- 等级：每 10 分升一级。
    local new_level = 1 + math.floor(S.score / 10)
    if new_level ~= S.level then
        S.level = new_level
    end

    -- 逻辑步进（把位置写回容器，并触发类的 frame）。
    object.step(dt)
end

-- 绘制一帧。
local function render()
    -- 背景（整帧像素）。
    local fs = wag.space.get_frame_size()
    shader.draw_fullscreen(S.bg, fs.w, fs.h, { 1.0, 1.0, 1.0, 1.0 }, -10000, 0.0)

    -- 星星（金色）与陨石（紫色）。
    for i = 1, #S.stars do
        local b = S.stars[i]
        if not b.dead then
            draw_orb(S.orb, b.x, b.y, b.radius, { 1.0, 0.82, 0.32 }, 1.0, 10)
        end
    end
    for i = 1, #S.rocks do
        local b = S.rocks[i]
        if not b.dead then
            draw_orb(S.orb, b.x, b.y, b.radius, { 0.62, 0.38, 1.0 }, 1.0, 10)
        end
    end

    -- 玩家（青色）+ 一道“防线”。
    draw_orb(S.orb, S.px, LINE_Y, 64.0, { 0.35, 0.9, 1.0 }, 1.0, 20)
    -- 激光闪光：玩家正上方的细长矩形（Add 混合）。
    if S.laser_flash > 0.0 then
        wag.draw.set_state { blend = "Add" }
        local sx, sy, sw, sh = world_box(S.px, LINE_Y + 300.0, 18.0, 600.0)
        shader.draw_box(S.orb, sx, sy, sw, sh, { 0.6, 1.0, 1.0, 0.85 }, 30, 0.0)
        wag.draw.reset_state("blend")
    end

    -- HUD：分数 / 命数 / 等级 / 提示（字体）。
    local hud = string.format("SCORE %d   LIVES %d   LEVEL %d", S.score, S.lives, S.level)
    font.RenderTTF("ui", hud, 0, 470, 0xFFFFFFFF, "center", 1.0, 1000000, 0)
    if S.mode == "over" then
        font.RenderTTF("ui", "GAME OVER - press R", 0, 0, 0xFFFF6666, "center", 1.6, 1000000, 0)
    elseif S.mode == "pause" then
        font.RenderTTF("ui", "PAUSED - press P", 0, 0, 0xFFFFDD66, "center", 1.6, 1000000, 0)
    else
        font.RenderTTF("ui", "LEFT/RIGHT move   SPACE fire   P pause", 0, -470, 0xFFA0C0FF, "center", 0.9, 1000000, 0)
    end
end

-- 初始化。
function GameInit()
    -- 安装根。
    local root = wag.install_root
    -- 着色器。
    S.bg = shader.load("star_bg", root .. "/Luminosa/Project/shaders/bg.glsl")
    S.orb = shader.load("star_orb", root .. "/Luminosa/Project/shaders/orb.glsl")
    -- 字体。
    font.load("ui", root .. "/Luminosa/Project/LiberationSansBold.ttf", 40)
    -- 输入绑定。
    input.bind("left", { keys = { "LEFT", "A" } })
    input.bind("right", { keys = { "RIGHT", "D" } })
    input.bind("fire", { keys = { "SPACE" } })
    input.bind("enter", { keys = { "RETURN" } })
    input.bind("pause", { keys = { "P" } })
    input.bind("restart", { keys = { "R" } })
    -- 音频目录与音效（无设备时静音，不报错）。
    audio.set_dir(root .. "/Luminosa/Project/audio")
    -- 随机流（main 槽）。
    S.rng = rng.new("main")
    -- 玩家容器（占位，供碰撞用；不参与默认绘制）。
    object.new(CLASS_PLAYER, {
        img_id = 0,
        x = 0.0,
        y = LINE_Y,
        visible = false,
        group = 0,
        collides = false,
        layer = 0,
        z = 0,
    })
    -- 默认视口就是 1920×1080 / letterbox（WagLib.boot 已设）；这里不再重复设。
    wag.log.info("starfall", "init")
    S.ready = true
end

-- 每帧逻辑。
function MainFrameFunc(info)
    if not S.ready then
        return
    end
    -- 暂停 / 结束时的按键。
    if input.press("pause") then
        if S.mode == "play" then
            S.mode = "pause"
            wag.engine.pause()
            wag.log.info("starfall", "pause")
        end
    end
    if S.mode ~= "play" then
        return
    end
    local dt = (type(info) == "table") and tonumber(info.dtg) or (1.0 / 60.0)
    S.time = S.time + dt
    update(dt)
end

-- 暂停帧：只处理恢复按键（不推进世界）。
function PauseFrameFunc(info)
    if not S.ready then
        return
    end
    -- 暂停帧里 MainFrameFunc 不会被调用（帧管线改调本钩子）；
    -- 所以“按 P 恢复”与“游戏结束后按 R 重开”都必须在这里检查
    -- （第一次实测：放在 MainFrameFunc 里恢复不了 / 重开不了）。
    if S.mode == "over" then
        if input.press("restart") then
            -- 重开：清掉所有对象，重置数值。
            for i = 1, #S.stars do object.kill(S.stars[i].handle) end
            for i = 1, #S.rocks do object.kill(S.rocks[i].handle) end
            S.stars = {}
            S.rocks = {}
            S.score = 0
            S.lives = 3
            S.level = 1
            S.missed = 0
            S.px = 0.0
            S.fire_cd = 0.0
            S.mode = "play"
            wag.engine.resume()
            wag.log.info("starfall", "restart")
        end
    elseif input.press("pause") then
        S.mode = "play"
        wag.engine.resume()
        wag.log.info("starfall", "resume")
    end
    -- 把玩家容器位置同步一次（否则暂停时容器发射还是旧位置）。
    object.step(0.0)
end

-- 渲染。
function MainRenderFunc(info)
    if not S.ready then
        return
    end
    -- 默认绘制容器（玩家/星星/陨石都 visible=false，所以这里只画不可见的占位；
    -- 真正的形状由 render() 的着色器画）。
    render()
end

-- 暂停渲染：仍然画当前世界（不推进）。
function PauseRenderFunc(info)
    if not S.ready then
        return
    end
    render()
end

-- 退出清理（尽力而为）。
function GameExit()
    if not S.ready then
        return
    end
    audio.stop_all()
    wag.log.info("starfall", string.format("exit score=%d", S.score))
end
