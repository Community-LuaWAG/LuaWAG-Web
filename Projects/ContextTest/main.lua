-- =============================================================================
--  Projects/ContextTest/main.lua
--
--  WebGL 上下文丢失 / 恢复验证工程（D89–D95）。
--
--  【验证什么】
--    · 丢失后循环停下（不刷错误、不推进帧）
--    · 恢复后重建：16 个内建变体、present、内部目标、图片纹理（CPU 副本重传）
--    · Lua 句柄保持稳定（图片句柄在 GameInit 里拿一次，恢复后仍能用）
--    · 字体图集页也能恢复（页纹理经图片族重传）
--
--  【怎么触发】用 CDP 在页面里调 WEBGL_lose_context 扩展：
--    gl.getExtension('WEBGL_lose_context').loseContext()
--    过一会儿 restoreContext()；截图应在恢复后正常显示。
--
--  【画面】
--    · 中央：四象限图（用图片句柄画）
--    · 下方：一行文字（字体图集页，用 draw_glyphs）
--    · 左上：白色矩形（白纹理，image=0）
-- =============================================================================

-- 四象限图句柄（GameInit 里拿一次，之后一直用）。
local quad = nil
-- 字体句柄。
local font = nil
-- 字形页句柄（draw_glyphs 用）。
local page = nil
-- 一行字的字形数组。
local glyphs = nil

-- 初始化。
function GameInit()
    -- 安装根。
    local root = wag.install_root
    -- 加载四象限图。
    quad = wag.image.load_from_file("ctx_quad", root .. "/Luminosa/Project/quadrants.png").handle
    -- 加载字体并取一行字。
    local f = wag.font.load_ttf("ctx_font", root .. "/Luminosa/Project/font.ttf", 64)
    font = f.handle
    -- 取几个字形。
    local glyph = {}
    local x = -400
    for i = 1, #"CONTEXT" do
        -- 码点。
        local cp = string.byte("CONTEXT", i)
        -- 取字形。
        local g = wag.font.glyph(font, cp)
        -- 图集页句柄（第一个字拿一次）。
        if page == nil then
            page = g.image
        end
        -- 拼字形：x, y, w, h, u, v, uw, uh, color。
        glyph[#glyph + 1] = x
        glyph[#glyph + 1] = -260
        glyph[#glyph + 1] = g.w
        glyph[#glyph + 1] = g.h
        glyph[#glyph + 1] = g.u
        glyph[#glyph + 1] = g.v
        glyph[#glyph + 1] = g.uw
        glyph[#glyph + 1] = g.uh
        glyph[#glyph + 1] = 0xFFFFFFFF
        -- 前进。
        x = x + g.advance
    end
    glyphs = glyph
    -- 日志。
    wag.log.info("contexttest", string.format("quad=%d font=%s page=%d glyphs=%d", quad, tostring(font), page, #glyph))
end

-- 渲染钩子。
function MainRenderFunc(info)
    if quad == nil then
        return
    end
    -- 中央四象限（图片纹理）。
    wag.draw.draw_image(quad, 0, 0.0, -160, 160, 320, 320)
    -- 左上白矩形（白纹理）。
    wag.draw.draw_image(0, 0, 0.0, -760, 420, 320, 160)
    -- 下方文字（字体图集页）。
    wag.draw.draw_glyphs(page, 0, 0.0, glyphs)
    -- 前 3 帧打日志（恢复后帧号继续，便于确认循环重启）。
    if info.frame <= 3 then
        wag.log.info("contexttest", string.format("frame=%d", info.frame))
    end
end
