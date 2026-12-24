-- =============================================================================
--  Projects/ContainerTest/main.lua
--
--  容器 / 帧表 / 锚点 / 镜像验证工程：Lumi.Basic.object + wag.image 帧表。
--
--  【验证什么】
--    · wag.image.define_frames 给图片挂帧表
--    · object.new 的 img_id / frame / sx / sy / rot / rgba
--    · wag.draw.emit_containers 按帧矩形画图（帧号越界是 L3）
--    · 负缩放 = 镜像（只翻 UV，不改位置）
--
--  【素材】sheet.png（64×32）：左帧黄底红块，右帧品红底蓝块。
-- =============================================================================

local object = require("Lumi.Basic.object")

-- 容器类号（只属于本工程）。
local CLASS = 1

-- 初始化：加载帧图、挂帧表、注册类、生成几个容器。
function GameInit()
    -- 安装根（/game）。
    local root = wag.install_root
    -- 同步解码 PNG。
    local img = wag.image.load_from_file("sheet", root .. "/Luminosa/Project/sheet.png").handle
    -- 挂两帧：左半 32×32、右半 32×32。
    wag.image.define_frames(img, {
        { x = 0, y = 0, w = 32, h = 32 },
        { x = 32, y = 0, w = 32, h = 32 },
    })
    -- 帧数（记录表）。
    local n = wag.image.frame_count(img).count
    wag.log.info("containertest", string.format("img=%d frames=%d", img, n))
    -- 注册类（无回调：只走默认发射）。
    object.register(CLASS, {})
    -- ① 第 0 帧，正常大小，放在左上。
    object.new(CLASS, {
        img_id = img, frame = 0,
        x = -500, y = 200, sx = 2, sy = 2,
        layer = 0, z = 0,
    })
    -- ② 第 1 帧，放在右上。
    object.new(CLASS, {
        img_id = img, frame = 1,
        x = 100, y = 200, sx = 2, sy = 2,
        layer = 0, z = 0,
    })
    -- ③ 第 0 帧，水平镜像（负 sx）。
    object.new(CLASS, {
        img_id = img, frame = 0,
        x = -500, y = -100, sx = -2, sy = 2,
        layer = 0, z = 0,
    })
    -- ④ 第 1 帧，旋转 45 度。
    object.new(CLASS, {
        img_id = img, frame = 1,
        x = 100, y = -100, sx = 2, sy = 2,
        rot = math.rad(45),
        layer = 0, z = 0,
    })
    -- ⑤ 半透明红色调（rgba = 0x80FF0000）。
    object.new(CLASS, {
        img_id = img, frame = 0,
        x = -200, y = 0, sx = 3, sy = 3,
        rgba = 0x80FF0000,
        layer = 0, z = 0,
    })
end

-- 主逻辑钩子：object.step 批量回写（默认不移动，但要走一次写回）。
function MainFrameFunc(info)
    object.step(1 / 60)
end

-- 主渲染钩子：默认发射。
function MainRenderFunc(info)
    object.draw()
end
