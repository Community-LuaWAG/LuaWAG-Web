-- =============================================================================
--  Projects/ShaderTest/main.lua
--
--  绘制状态与自定义着色器验证工程（D76–D83）。
--
--  【验证什么】
--    · Lumi.Basic.shader.load：读 MEMFS 里的 .glsl、迁移版本行、编译链接
--    · draw_fullscreen：整帧像素坐标（盖住视口，含信箱边）
--    · 片元可见的 u_time / u_resolution / u_params / u_box / v_uv / v_color
--    · set_state 的 blend / vertex_color / texture_alpha / fog / shader_params
--    · get_state / reset_state 的三态与粘性
--    · 着色器状态用完必须清（否则后面的图会被着色器吃掉）
--
--  【画面布局】（逻辑 1920×1080，y 向上，原点居中）
--    · 整屏：bg.glsl（渐变 + 随时间移动的亮带；u_params 控制色调）
--    · 上左：四象限图，Add 混合（叠在背景上变亮）
--    · 上右：四象限图，vertex_color = Sub（变暗）
--    · 下左：字形图集，texture_alpha = Replace（不透明格子）
--    · 下中：字形图集，texture_alpha = Normal（只有字点）
--    · 下右：四象限图 + 雾（near=-1000, far=1000 ⇒ 顶点 z=0 时 50% 雾）
--
--  【两个容易踩的坑（写进注释，避免下次再踩）】
--    ① wag.space.get_frame_size() 在 Web 端按 D8 返回记录表 { w, h }，
--       不是原生的两个返回值。照抄 `local fw, fh = ...` 会让 fh 变 nil，
--       继而顶点表的 v 字段消失（报“缺少数字字段 v”）。
--    ② draw_vertices 是变长参数：顶点表逐个传，不是包成一个数组。
-- =============================================================================

-- 引入库。
local shader = require("Lumi.Basic.shader")

-- 背景着色器句柄。
local bg = nil
-- 标记层着色器句柄（验证 u_resolution / u_box / v_color）。
local marker = nil
-- 四象限图句柄。
local quad = nil
-- 字形图集句柄（带透明像素，用来区分 texture_alpha 两档）。
local glyphs = nil
-- 带透明度的四象限图（验证 alpha 混合与 texture_alpha）。
local alpha = nil
-- 计时（由 MainFrameFunc 推进）。
local t = 0.0
-- 是否已经完成加载。
local loaded = false

-- 初始化。
function GameInit()
    -- 安装根。
    local root = wag.install_root
    -- 加载背景片元（原版 330 写法；迁移由引擎做）。
    bg = shader.load("bg", root .. "/Luminosa/Project/bg.glsl")
    -- 加载标记层片元（用 u_resolution / u_box / v_color）。
    marker = shader.load("marker", root .. "/Luminosa/Project/marker.glsl")
    -- 加载四象限图、字形图集与带透明度的四象限图。
    quad = wag.image.load_from_file("quad", root .. "/Luminosa/Project/quadrants.png").handle
    glyphs = wag.image.load_from_file("glyphs", root .. "/Luminosa/Project/glyphs.png").handle
    alpha = wag.image.load_from_file("alpha", root .. "/Luminosa/Project/alpha.png").handle
    -- 打日志（句柄与状态自检）。
    wag.log.info("shadertest", string.format("bg=%s quad=%d glyphs=%d alpha=%d", tostring(bg), quad, glyphs, alpha))
    loaded = true
end

-- 每帧推进时间（逻辑秒）。
function MainFrameFunc(info)
    if not loaded then
        return
    end
    -- 按帧步长推进。
    t = t + ((type(info) == "table") and tonumber(info.dtg) or (1.0 / 60.0))
end

-- 渲染钩子。
function MainRenderFunc(info)
    if not loaded then
        return
    end
    -- 整帧像素尺寸（记录表，见文件头坑①）。
    local fs = wag.space.get_frame_size()
    local fw, fh = fs.w, fs.h
    -- 背景：整帧铺满（u_params = 色调三原色 + 强度）。
    shader.draw_fullscreen(bg, fw, fh, { 0.9, 0.4, 0.7, 1.0 }, -10000, 0.0)

    -- 标记层：整帧网格 + 视口盒边框（验证 u_resolution / u_box / v_color）。
    --    网格 120px 一格（整帧像素），边框沿渲染盒四边内缩 4px。
    shader.draw_fullscreen(marker, fw, fh, nil, -9000, 0.0)

    -- ① Add 混合（上左）：四象限图叠在背景上应当变亮。
    wag.draw.set_state { blend = "Add" }
    wag.draw.draw_image(quad, -100, 0.0, -760, 420, 320, 320)
    wag.draw.reset_state("blend")

    -- ② vertex_color = Sub（上右）：贴图色减顶点色（白）⇒ 全黑。
    --    【为什么用 Sub 而不是 Add】白矩形 + Add 的结果还是白，看不出差别；
    --    Sub 会变成纯黑，一眼就能确认顶点色模式进了着色器变体。
    wag.draw.set_state { vertex_color = "Sub" }
    wag.draw.draw_image(quad, -100, 0.0, 240, 420, 320, 320)
    wag.draw.reset_state("vertex_color")

    -- ③ texture_alpha = Replace（下左）：字形图集 + 白色顶点色。
    --    图集里透明格子的 t.a=0；Replace 让 alpha 取顶点色（=1）⇒ 整格不透明，
    --    会看到 16×6 的暗灰格子与白点；Normal 则只看到白点（对照在下中）。
    wag.draw.set_state { texture_alpha = "Replace" }
    wag.draw.draw_image(glyphs, -100, 0.0, -760, -160, 256, 96)
    wag.draw.reset_state("texture_alpha")

    -- ④ texture_alpha = Normal（下中）：只看到白点与色条。
    wag.draw.draw_image(glyphs, -100, 0.0, -440, -160, 256, 96)

    -- ⑤ 带透明度的四象限：左为 Normal（右下象限半透明白 → 与背景混色），
    --    右为 Replace（左下全透明变不透明青蓝；右下白变不透明）。
    wag.draw.draw_image(alpha, -100, 0.0, -760, -360, 160, 160)
    wag.draw.set_state { texture_alpha = "Replace" }
    wag.draw.draw_image(alpha, -100, 0.0, -560, -360, 160, 160)
    wag.draw.reset_state("texture_alpha")

    -- ⑥ 雾（下右）：near=-1000、far=1000、白色、强度 1。
    --    顶点 z 恒为 0（原生口径，D77）⇒ f = (0-(-1000))/(1000-(-1000)) = 0.5
    --    ⇒ 图像被混入 50% 白（明显发白）。若 near=0 则 f=0，什么都看不出。
    wag.draw.set_state { fog = { color = 0xFFFFFFFF, near = -1000, far = 1000, strength = 1 } }
    wag.draw.draw_image(quad, -100, 0.0, 240, -160, 320, 320)
    wag.draw.reset_state("fog")

    -- ⑥ 每帧自检 get_state 的三态（只打前 3 帧，免得刷屏）。
    if info.frame <= 3 then
        local st = wag.draw.get_state()
        wag.log.info("shadertest", string.format(
            "frame=%d get_state: blend=%s tex_alpha=%s vcolor=%s fog=%s",
            info.frame, tostring(st.blend), tostring(st.texture_alpha),
            tostring(st.vertex_color), tostring(st.fog)))
    end
end
