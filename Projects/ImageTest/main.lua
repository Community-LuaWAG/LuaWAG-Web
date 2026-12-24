-- =============================================================================
--  Projects/ImageTest/main.lua
--
--  图片链路验证工程：加载 / 尺寸 / 锚点 / 镜像 / draw_quad。
--
--  【验证什么】
--    · wag.image.load_from_file 同步解码 PNG 并返回 { handle }
--    · wag.image.size / lookup / anchor 的形状
--    · 锚点 (0.5, 0.5) 让 (x, y) 落在图片中心
--    · 负宽高 = 镜像（只翻 UV，不改位置）
--    · wag.draw.draw_quad 的 12 个数字（四个任意点 + 整张图）
--
--  【素材】quadrants.png（64×64）：左上红 / 右上绿 / 左下青蓝 / 右下白。
--    方向错了一眼就能看出来（上下颠倒或左右翻转）。左下用青蓝而不是纯蓝，
--    是因为场景底色是哨兵蓝，纯蓝象限会与底色融在一起看不出来。
-- =============================================================================

-- 图片句柄（GameInit 里填）。
local img = nil

-- 初始化：加载图片并设中心锚点。
function GameInit()
    -- 安装根（/game）。
    local root = wag.install_root
    -- 同步解码 PNG（D8：返回 { handle }）。
    local r = wag.image.load_from_file("quad", root .. "/Luminosa/Project/quadrants.png")
    -- 取句柄。
    img = r.handle
    -- 尺寸查询（记录表）。
    local s = wag.image.size(img)
    -- 日志：证明加载成功。
    wag.log.info("imagetest", string.format("loaded handle=%d size=%dx%d", img, s.w, s.h))
    -- 中心锚点：draw_image 的 (x, y) 变成图片中心。
    wag.image.anchor(img, 0.5, 0.5)
    -- 查回锚点（记录表）。
    local a = wag.image.anchor(img)
    wag.log.info("imagetest", string.format("anchor=%.1f,%.1f", a.ax, a.ay))
    -- lookup 能查到同一个句柄。
    local found = wag.image.lookup("quad")
    wag.log.info("imagetest", string.format("lookup=%s", tostring(found.handle)))
end

-- 主渲染钩子。
function MainRenderFunc(info)
    if img == nil then
        return
    end
    -- ① 居中：320×320 逻辑单位（锚点中心 ⇒ 中心在 (0,0)）。
    wag.draw.draw_image(img, 0, 0, 0, 0, 320, 320)
    -- ② 左侧镜像：负宽（锚点仍在中心，只翻 UV）。
    wag.draw.draw_image(img, 0, 1, -640, 0, -160, 160)
    -- ③ 右侧 draw_quad：四个任意点 + 整张图（左上、右上、右下、左下）。
    wag.draw.draw_quad(img, 0, 2,
        400, 80, 0,
        560, 80, 0,
        560, -80, 0,
        400, -80, 0)
    -- ④ 白纹理矩形（image=0），证明 0 号图仍然可用。
    wag.draw.draw_image(0, 0, 3, 0, -300, 200, 100)
end
