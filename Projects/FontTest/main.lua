-- =============================================================================
--  Projects/FontTest/main.lua
--
--  字体链路验证工程：wag.font + Lumi.Basic.font（load / metrics / glyph）。
--
--  【验证什么】
--    · wag.font.load_ttf 同步解析 TTF 并返回 { handle }
--    · wag.font.metrics 的记录表字段
--    · wag.font.glyph 返回的图集页句柄 / UV / 推进
--    · wag.draw.draw_glyphs 把字形四边形画出来（Lumi.Basic.font.RenderTTF）
--    · 空格无位图但不是缺字
--
--  【素材】LiberationSansBold.ttf（SIL OFL，随附 LICENSE）。
-- =============================================================================

local font = require("Lumi.Basic.font")

-- 初始化：载入字体并记录度量。
function GameInit()
    -- 安装根（/game）。
    local root = wag.install_root
    -- 载入 48px 的字体（失败返回 false，原因已由引擎记 L3）。
    local ok = font.load("ui", root .. "/Luminosa/Project/LiberationSansBold.ttf", 48)
    wag.log.info("fonttest", "load=" .. tostring(ok))
    -- 度量（记录表）。
    local m = font.metrics("ui")
    if m ~= nil then
        wag.log.info("fonttest", string.format(
            "pixel=%.0f ascent=%.1f descent=%.1f line=%.1f glyphs=%d",
            m.pixel_size, m.ascent, m.descent, m.line_height, m.num_glyphs))
    end
    -- 直接查引擎：has_glyph 的形状是 { value }。
    local h = font.handle("ui")
    if h ~= nil then
        local has = wag.font.has_glyph(h, 65).value
        wag.log.info("fonttest", "has_glyph(A)=" .. tostring(has))
    end
end

-- 主渲染钩子。
function MainRenderFunc(info)
    -- 白色居中文字（baseline 对齐）。
    font.RenderTTF("ui", "Hello, LuaWAG-Web!", 0, 0, 0xFFFFFFFF, "center", 1.0, 10, 0)
    -- 第二行：黄色、左对齐、放大 1.5 倍。
    -- 颜色是 ARGB（0xAARRGGBB）：alpha 不能漏，漏了就是全透明（看不见）。
    font.RenderTTF("ui", "The quick brown fox", -400, -80, 0xFFFFFF00, "left", 1.5, 10, 0)
    -- 第三行：青色（0xFF00FFFF）—— 同样带满 alpha。
    font.RenderTTF("ui", "ASCII only: 0123456789", 0, 120, 0xFF00FFFF, "center", 1.0, 10, 0)
end
