-- =============================================================================
--  Projects/AtlasText/main.lua
--
--  图集文字验证工程：wag.image + Lumi.Basic.atlas + Lumi.Basic.text。
--
--  【验证什么】
--    · atlas.load 加载图片并切成 16×6 的 16px 字形格
--    · text.label 把一串字符排成字形四边形交给 wag.draw.draw_glyphs
--    · 对齐（center / left / right）与缩放
--
--  【素材】glyphs.png（256×96）：每格深灰底 + 左上白点 + 一条边条，
--    用来看字形是否上下/左右翻转。
-- =============================================================================

local atlas = require("Lumi.Basic.atlas")
local text = require("Lumi.Basic.text")

-- 字体表（atlas.load 的返回值）。
local glyph_font = nil

-- 初始化：加载图集并切格。
function GameInit()
    -- 安装根（/game）。
    local root = wag.install_root
    -- 一步到位：加载图片 + 切分（16 列 × 6 行，第一个格子是 ASCII 32）。
    glyph_font = atlas.load {
        name = "atlas",
        path = root .. "/Luminosa/Project/glyphs.png",
        w = 256, h = 96,
        cols = 16, rows = 6,
        first = 32,
    }
    -- 日志：证明切分成功。
    wag.log.info("atlastext", string.format(
        "atlas loaded image=%d line_height=%.1f",
        glyph_font.image, glyph_font.line_height))
end

-- 主渲染钩子。
function MainRenderFunc(info)
    if glyph_font == nil then
        return
    end
    -- ① 居中（默认 align=center）。
    text.label(glyph_font, "Hello", 0, 0, 2.0, "#FFFFFF", "center", 0, 0)
    -- ② 左对齐。
    text.label(glyph_font, "Left", -400, -100, 1.5, "#FFFF00", "left", 0, 0)
    -- ③ 右对齐。
    text.label(glyph_font, "Right", 400, -100, 1.5, "#00FFFF", "right", 0, 0)
    -- ④ 放大 4 倍（看字形是否被放大）。
    text.label(glyph_font, "AB", 0, 200, 4.0, "#FF00FF", "center", 0, 0)
end
