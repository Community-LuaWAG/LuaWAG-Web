-- =============================================================================
--  Projects/MeshTest/main.lua
--
--  渲染收尾验证工程（D84–D87）。
--
--  【验证什么】
--    · draw_mesh：三角形列表、非仿射变形（四个角任意摆）、顶点 z 透传
--    · 雾：draw_mesh 的顶点 z 非零 ⇒ 顶边 z=0 不雾化、底边 z=1000 全白
--    · 图片延迟销毁：draw_image 之后立刻 unload，本帧仍应画出（D86）
--    · 校验：NaN 顶点 / UV 越界 / 着色器状态下 draw_mesh / 顶点超 32
--      全部被 L3 拒绝（pcall 接住并打日志）
--    · UV 容差内夹取：u = 宽 + 0.001 应成功（不报错）
--
--  【布局】（逻辑 1920×1080，y 向上，原点居中）
--    · 左上：变形四象限（draw_mesh）
--    · 左下：雾渐变（draw_mesh + fog）
--    · 右上：先画后卸的图片（延迟销毁）
--    · 右下：UV 容差夹取后的四象限（draw_vertices）
-- =============================================================================

-- 四象限图句柄（常驻，给 mesh / fog 用）。
local quad = nil
-- 每帧重建的图片名（延迟销毁验证用）。
local EPHEMERAL = "mesh_ephemeral"
-- 临时着色器句柄（验证 draw_mesh 拒绝 shader 状态）。
local dummy = nil
-- 一次性自检是否跑过。
local checked = false
-- 上一帧是否已加载临时图。
local ephemeralLoaded = false

-- 初始化。
function GameInit()
    -- 安装根。
    local root = wag.install_root
    -- 常驻四象限图。
    quad = wag.image.load_from_file("mesh_quad", root .. "/Luminosa/Project/quadrants.png").handle
    -- 临时着色器（只用来触发 draw_mesh 的拒绝分支）。
    dummy = wag.draw.load_shader("mesh_dummy", root .. "/Luminosa/Project/dummy.glsl").handle
    -- 日志。
    wag.log.info("meshtest", string.format("quad=%d dummy=%s", quad, tostring(dummy)))
end

-- 一次性校验自检（必须在渲染相位里跑，所以放在 MainRenderFunc）。
local function self_check()
    -- 1) NaN 顶点：整批不发。
    local ok1, err1 = pcall(wag.draw.draw_vertices, 0, 0, 0,
        { x = 0 / 0, y = 0, z = 0, u = 0, v = 0, color = 0xFFFFFFFF },
        { x = 10, y = 0, z = 0, u = 1, v = 0, color = 0xFFFFFFFF },
        { x = 0, y = 10, z = 0, u = 0, v = 1, color = 0xFFFFFFFF })
    -- 2) UV 越界（超出容差）：整批不发。
    local ok2, err2 = pcall(wag.draw.draw_vertices, quad, 0, 0,
        { x = 0, y = 0, z = 0, u = 1000, v = 0, color = 0xFFFFFFFF },
        { x = 10, y = 0, z = 0, u = 10, v = 0, color = 0xFFFFFFFF },
        { x = 0, y = 10, z = 0, u = 0, v = 10, color = 0xFFFFFFFF })
    -- 3) UV 容差内（宽 + 0.001）：应成功。
    local ok3 = pcall(wag.draw.draw_vertices, quad, 0, 0,
        { x = 0, y = 0, z = 0, u = 0, v = 0, color = 0xFFFFFFFF },
        { x = 10, y = 0, z = 0, u = 64.001, v = 0, color = 0xFFFFFFFF },
        { x = 0, y = 10, z = 0, u = 0, v = 10, color = 0xFFFFFFFF })
    -- 4) 着色器状态下 draw_mesh：应拒绝。
    wag.draw.set_state { shader = dummy }
    local ok4, err4 = pcall(wag.draw.draw_mesh, 0, 0, 0,
        { x = 0, y = 0, z = 0, u = 0, v = 0, color = 0xFFFFFFFF },
        { x = 10, y = 0, z = 0, u = 1, v = 0, color = 0xFFFFFFFF },
        { x = 0, y = 10, z = 0, u = 0, v = 1, color = 0xFFFFFFFF })
    wag.draw.set_state { shader = 0 }
    -- 5) 33 个顶点的 draw_vertices：应拒绝（上限 32）。
    local many = {}
    for i = 1, 33 do
        many[i] = { x = i, y = 0, z = 0, u = 0, v = 0, color = 0xFFFFFFFF }
    end
    local ok5, err5 = pcall(wag.draw.draw_vertices, 0, 0, 0,
        many[1], many[2], many[3], many[4], many[5], many[6], many[7], many[8],
        many[9], many[10], many[11], many[12], many[13], many[14], many[15], many[16],
        many[17], many[18], many[19], many[20], many[21], many[22], many[23], many[24],
        many[25], many[26], many[27], many[28], many[29], many[30], many[31], many[32],
        many[33])
    -- 汇总日志。
    wag.log.info("meshtest", string.format(
        "check nan=%s uvfar=%s uvclamp=%s meshshader=%s over32=%s",
        tostring(not ok1), tostring(not ok2), tostring(ok3), tostring(not ok4), tostring(not ok5)))
    wag.log.info("meshtest", string.format(
        "err1=%s | err2=%s | err4=%s | err5=%s",
        tostring(err1), tostring(err2), tostring(err4), tostring(err5)))
end

-- 渲染钩子。
function MainRenderFunc(info)
    -- 每帧重建临时图（先卸载上一帧的，再加载新的）。
    if ephemeralLoaded then
        wag.image.unload(EPHEMERAL)
        ephemeralLoaded = false
    end
    local root = wag.install_root
    local eph = wag.image.load_from_file(EPHEMERAL, root .. "/Luminosa/Project/quadrants.png").handle
    ephemeralLoaded = true

    -- 一次性自检（只跑一帧）。
    if not checked then
        checked = true
        self_check()
    end

    -- ① 变形四象限（左上）：四个角任意摆 ⇒ 非仿射。
    --    顶点顺序：TL → TR → BR → BL，两个三角形。
    wag.draw.draw_mesh(quad, 0, 0.0,
        { x = -820, y = 470, z = 0, u = 0,  v = 0,  color = 0xFFFFFFFF },
        { x = -220, y = 380, z = 0, u = 64, v = 0,  color = 0xFFFFFFFF },
        { x = -220, y = 80,  z = 0, u = 64, v = 64, color = 0xFFFFFFFF },
        { x = -820, y = 470, z = 0, u = 0,  v = 0,  color = 0xFFFFFFFF },
        { x = -220, y = 80,  z = 0, u = 64, v = 64, color = 0xFFFFFFFF },
        { x = -820, y = 20,  z = 0, u = 0,  v = 64, color = 0xFFFFFFFF })

    -- ② 雾渐变（左下）：顶边 z=0（不雾化），底边 z=1000（全白）。
    wag.draw.set_state { fog = { color = 0xFFFFFFFF, near = 0, far = 1000, strength = 1 } }
    wag.draw.draw_mesh(quad, 0, 0.0,
        { x = -820, y = -140, z = 0,    u = 0,  v = 0,  color = 0xFFFFFFFF },
        { x = -220, y = -140, z = 0,    u = 64, v = 0,  color = 0xFFFFFFFF },
        { x = -220, y = -460, z = 1000, u = 64, v = 64, color = 0xFFFFFFFF },
        { x = -820, y = -140, z = 0,    u = 0,  v = 0,  color = 0xFFFFFFFF },
        { x = -220, y = -460, z = 1000, u = 64, v = 64, color = 0xFFFFFFFF },
        { x = -820, y = -460, z = 1000, u = 0,  v = 64, color = 0xFFFFFFFF })
    wag.draw.reset_state("fog")

    -- ③ 先画后卸（右上）：本帧已收集的项必须仍能画出来（D86）。
    wag.draw.draw_image(eph, 0, 0.0, 260, 460, 320, 320)
    wag.image.unload(EPHEMERAL)
    ephemeralLoaded = false

    -- ④ UV 容差夹取（右下）：u = 宽 + 0.001 在容差内 ⇒ 夹到 64 正常画。
    wag.draw.draw_vertices(quad, 0, 0.0,
        { x = 260, y = -160, z = 0, u = 0,      v = 0,  color = 0xFFFFFFFF },
        { x = 580, y = -160, z = 0, u = 64.001, v = 0,  color = 0xFFFFFFFF },
        { x = 580, y = -480, z = 0, u = 64.001, v = 64, color = 0xFFFFFFFF },
        { x = 260, y = -480, z = 0, u = 0,      v = 64, color = 0xFFFFFFFF })
end
