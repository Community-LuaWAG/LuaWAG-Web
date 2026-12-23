-- =============================================================================
--  Projects/Smoke/main.lua
--
--  最小烟雾测试工程：验证钩子、词汇映射与绘制链路。
--
--  【它验证什么】
--    · GameInit / MainFrameFunc / MainRenderFunc 这些用户词汇经 vocab 生效
--    · wag.draw.draw_image 在渲染相位被接受并画出白矩形
--    · 帧管线按 normal 帧推进
--
--  【为什么用 image=0】0 表示白纹理：不加载图片也能验证绘制通路。
-- =============================================================================

-- 已跑过的逻辑帧数（只做计数，证明 on_frame_main 被调用）。
local frames = 0

--- 初始化（层装载完成后由引导层调用）。
function GameInit()
    wag.log.info("smoke", "init")
end

--- 主逻辑钩子：每 normal 帧一次。
function MainFrameFunc(info)
    -- 累加帧数。
    frames = frames + 1
end

--- 主渲染钩子：每 normal 帧一次（渲染相位内）。
function MainRenderFunc(info)
    -- 画一个居中偏左上的白色矩形：image=0 是白纹理。
    -- 参数：image, layer, z, x, y, w, h
    wag.draw.draw_image(0, 0, 0, -200, -100, 400, 200)
end
