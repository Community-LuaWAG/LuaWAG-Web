-- =============================================================================
--  Project/seedgame/replay.lua
--
--  单槽 rep：只保存最后一次。
--  记录的是每个逻辑帧的三个输入边沿/状态：left / right / jump。
--  不记录暂停（暂停期间不推进逻辑），不记录渲染帧率。
--
--  【Web 移植 D146–D152】回放文件不再写 MEMFS：保存走 `wag.fs.download`
--  （浏览器下载），读取走 `wag.fs.pick` / `wag.fs.poll`（文件选择框）。
--  格式与解析逻辑不变，只是把读写从 io 换成字符串。
-- =============================================================================

local GRAINS_PER_SECOND = 60

local R = {
    frames = {},
    recording = false,
    playing = false,
    index = 1,
    saved_name = nil,
    pending_id = nil,
    elapsed_grains = 0,
    total_grains = 0,
}

-- 清空内存中的录像帧。
local function clear_frames()
    R.frames = {}
end

-- 开始记录一局。
function R.begin_recording()
    clear_frames()
    R.recording = true
    R.playing = false
    R.index = 1
    R.elapsed_grains = 0
    R.total_grains = 0
end

-- 记录一帧输入与时间颗粒。
function R.record(controls, dt)
    if not R.recording then
        return
    end
    local c = controls or {}
    R.frames[#R.frames + 1] = {
        left = c.left and true or false,
        right = c.right and true or false,
        jump = c.jump and true or false,
    }
    local step = tonumber(dt) or (1.0 / GRAINS_PER_SECOND)
    R.elapsed_grains = R.elapsed_grains + step * GRAINS_PER_SECOND
end

-- 把内存录像写成单槽 rep 文本，并交给浏览器下载。
function R.save()
    if not R.recording then
        return false, "not recording"
    end
    -- 【Web 移植 D146–D152】先拼成字符串，不再写 MEMFS。
    local grains = math.floor(R.elapsed_grains + 0.5)
    R.total_grains = grains
    local lines = { "seedgame-rep 2\n", tostring(#R.frames), "\n", tostring(grains), "\n" }
    for i = 1, #R.frames do
        local c = R.frames[i]
        lines[#lines + 1] = (c.left and "1" or "0") .. " " ..
            (c.right and "1" or "0") .. " " ..
            (c.jump and "1" or "0") .. "\n"
    end
    local text = table.concat(lines)
    -- 下载文件名（用户规定后缀随意；这里固定 .rep）。
    local name = "seedgame.rep"
    wag.fs.download(name, text)
    R.saved_name = name
    wag.log.info("seedgame", string.format("rep saved frames=%d", #R.frames))
    return true
end

-- 从文本解析 rep；成功时返回 true，失败时返回 false, 错误文本。
-- 【Web 移植 D146–D152】解析逻辑与原生相同，只是从字符串读，不再用 io。
local function parse(text)
    -- 换行统一成 LF（浏览器下载 / 手工编辑可能带 CRLF；否则头部 magic 会多出 \r）。
    text = text:gsub("\r\n", "\n"):gsub("\r", "\n")
    -- 按行切分（保留空行，交给下面的校验）。
    local lines = {}
    local pos = 1
    while true do
        local nl = text:find("\n", pos, true)
        if nl == nil then
            lines[#lines + 1] = text:sub(pos)
            break
        end
        lines[#lines + 1] = text:sub(pos, nl - 1)
        pos = nl + 1
    end

    local magic = lines[1]
    local count = tonumber(lines[2])
    if count == nil or count < 0 or
       (magic ~= "seedgame-rep 1" and magic ~= "seedgame-rep 2") then
        return false, "bad header"
    end

    local grains = count
    local next_line = 3
    if magic == "seedgame-rep 2" then
        grains = tonumber(lines[3])
        if grains == nil or grains < 0 then
            return false, "bad grains"
        end
        next_line = 4
    end

    local frames = {}
    for i = 1, count do
        local line = lines[next_line + i - 1]
        if line == nil then
            return false, "truncated"
        end
        local a, b, c = line:match("^([01])%s+([01])%s+([01])%s*$")
        if a == nil then
            return false, "bad frame " .. tostring(i)
        end
        frames[i] = { left = a == "1", right = b == "1", jump = c == "1" }
    end

    R.frames = frames
    R.total_grains = grains
    R.elapsed_grains = 0
    wag.log.info("seedgame", string.format("rep loaded frames=%d grains=%d",
        #frames, grains))
    return true
end

-- 是否正在等待文件选择结果。
function R.is_waiting()
    return R.pending_id ~= nil
end

-- 请求玩家选择 rep 文件（Web 移植：文件选择框是异步的）。
-- 返回请求 id；结果用 R.poll_load() 取。
function R.request_load()
    R.pending_id = wag.fs.pick().id
    return R.pending_id
end

-- 检查选择结果。
-- 返回 "pending"（还没选完）、"ok"（已加载）、"failed"（取消/读取失败/格式错）、
-- "idle"（没有待处理的请求）。
function R.poll_load()
    if R.pending_id == nil then
        return "idle"
    end
    local results = wag.fs.poll().results
    local result = nil
    for i = 1, #results do
        if results[i].id == R.pending_id then
            result = results[i]
        end
    end
    if result == nil then
        return "pending"
    end
    R.pending_id = nil
    if not result.ok then
        return "failed", result.error.type
    end
    local ok, err = parse(result.value.content)
    if not ok then
        return "failed", err
    end
    R.saved_name = result.value.name
    return "ok"
end

-- 开始回放已加载的录像。
function R.begin_playback()
    if #R.frames == 0 then
        return false
    end
    R.recording = false
    R.playing = true
    R.index = 1
    return true
end

-- 取下一条回放输入；读完返回 nil。
function R.next_controls()
    if not R.playing then
        return nil
    end
    local c = R.frames[R.index]
    if c == nil then
        return nil
    end
    R.index = R.index + 1
    return c
end

-- 停止记录/回放并回到起点。
function R.stop()
    R.recording = false
    R.playing = false
    R.index = 1
end

-- 当前是否正在回放。
function R.is_playing()
    return R.playing
end

-- 按逻辑时间计算回放进度百分比。
function R.progress(seconds)
    if R.total_grains <= 0 then
        return 0.0
    end
    local grains = math.floor((tonumber(seconds) or 0.0) * GRAINS_PER_SECOND + 0.5)
    local pct = grains / R.total_grains * 100.0
    if pct < 0.0 then pct = 0.0 end
    if pct > 100.0 then pct = 100.0 end
    return pct
end

return R



