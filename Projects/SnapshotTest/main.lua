-- =============================================================================
--  Projects/SnapshotTest/main.lua
--
--  快照链路验证工程：capture_snapshot + load_from_snapshot。
--
--  【验证什么】
--    · wag.draw.capture_snapshot() 置请求，present 之后 readPixels
--    · wag.image.load_from_snapshot(name, x, y, w, h) 从 CPU 副本裁切
--    · 快照的 y 翻转（readPixels 自下而上 → 图片自上而下）
--    · 快照包含 letterbox（是最终输出，不是内部目标）
--
--  【怎么判断方向】原图是四象限（左上红 / 右上绿 / 左下青蓝 / 右下白）。
--    先把它画在屏幕正中；拍快照后把整张快照缩小画在左侧。
--    左侧小图里的四象限方向必须与中间原图一致（红在左上）。
-- =============================================================================

-- 原图句柄。
local img = nil
-- 快照派生的图片句柄。
local snap = nil
-- 是否已经请求过快照。
local requested = false

-- 初始化：加载原图。
function GameInit()
    -- 安装根（/game）。
    local root = wag.install_root
    -- 同步解码 PNG。
    img = wag.image.load_from_file("quad", root .. "/Luminosa/Project/quadrants.png").handle
    wag.log.info("snapshottest", string.format("img=%d", img))
end

-- 主渲染钩子。
function MainRenderFunc(info)
    if img == nil then
        return
    end
    -- 原图：屏幕正中 320×320。
    wag.draw.draw_image(img, 0, 0, 0, 0, 320, 320)
    -- 第 2 帧：请求本帧 present 之后拍快照（下一帧起可读）。
    if not requested and info.frame >= 2 then
        wag.draw.capture_snapshot()
        requested = true
        wag.log.info("snapshottest", "capture requested at frame " .. tostring(info.frame))
    end
    -- 第 4 帧起：尝试从快照裁切（整屏逻辑矩形 1920×1080，中心在 (0,0)）。
    if requested and snap == nil and info.frame >= 4 then
        local ok, r = pcall(wag.image.load_from_snapshot, "snap", 0, 0, 1920, 1080)
        if ok then
            snap = r.handle
            local s = wag.image.size(snap)
            wag.log.info("snapshottest", string.format(
                "snapshot loaded handle=%d size=%dx%d", snap, s.w, s.h))
        else
            wag.log.warn("snapshottest", "snapshot load failed: " .. tostring(r))
        end
    end
    -- 有快照就把它缩小画在左侧（640×360 逻辑单位 = 320×180 像素）。
    if snap ~= nil then
        wag.draw.draw_image(snap, 0, 1, -640, 0, 640, 360)
    end
end
