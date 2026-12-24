// 本文件由 tools/gen-manifest.mjs 生成；不要手改。
// 生成时间见 git 历史；内容 = content/ + Projects/ShaderTest 的预载条目。
export interface PreloadEntry {
    /** MEMFS 里相对安装根的路径（例如 Luminosa/WagLib/init.lua）。 */
    virtual: string;
    /** 仓库里相对仓库根的路径（例如 content/Luminosa/WagLib/init.lua）。 */
    source: string;
}

export const PRELOAD_ENTRIES: readonly PreloadEntry[] = [
    { virtual: 'Luminosa/Lumi/Basic/atlas.lua', source: 'content/Luminosa/Lumi/Basic/atlas.lua' },
    { virtual: 'Luminosa/Lumi/Basic/drag_pause.lua', source: 'content/Luminosa/Lumi/Basic/drag_pause.lua' },
    { virtual: 'Luminosa/Lumi/Basic/font.lua', source: 'content/Luminosa/Lumi/Basic/font.lua' },
    { virtual: 'Luminosa/Lumi/Basic/node.lua', source: 'content/Luminosa/Lumi/Basic/node.lua' },
    { virtual: 'Luminosa/Lumi/Basic/object.lua', source: 'content/Luminosa/Lumi/Basic/object.lua' },
    { virtual: 'Luminosa/Lumi/Basic/rng.lua', source: 'content/Luminosa/Lumi/Basic/rng.lua' },
    { virtual: 'Luminosa/Lumi/Basic/shader.lua', source: 'content/Luminosa/Lumi/Basic/shader.lua' },
    { virtual: 'Luminosa/Lumi/Basic/text.lua', source: 'content/Luminosa/Lumi/Basic/text.lua' },
    { virtual: 'Luminosa/WagLib/audio.lua', source: 'content/Luminosa/WagLib/audio.lua' },
    { virtual: 'Luminosa/WagLib/boot.lua', source: 'content/Luminosa/WagLib/boot.lua' },
    { virtual: 'Luminosa/WagLib/harden.lua', source: 'content/Luminosa/WagLib/harden.lua' },
    { virtual: 'Luminosa/WagLib/hooks.lua', source: 'content/Luminosa/WagLib/hooks.lua' },
    { virtual: 'Luminosa/WagLib/init.lua', source: 'content/Luminosa/WagLib/init.lua' },
    { virtual: 'Luminosa/WagLib/input.lua', source: 'content/Luminosa/WagLib/input.lua' },
    { virtual: 'Luminosa/WagLib/keycode.lua', source: 'content/Luminosa/WagLib/keycode.lua' },
    { virtual: 'Luminosa/WagLib/load.lua', source: 'content/Luminosa/WagLib/load.lua' },
    { virtual: 'Luminosa/WagLib/resolve.lua', source: 'content/Luminosa/WagLib/resolve.lua' },
    { virtual: 'Luminosa/WagLib/screen_presets.lua', source: 'content/Luminosa/WagLib/screen_presets.lua' },
    { virtual: 'Luminosa/WagLib/screen_select.lua', source: 'content/Luminosa/WagLib/screen_select.lua' },
    { virtual: 'Luminosa/WagLib/vocab.lua', source: 'content/Luminosa/WagLib/vocab.lua' },
    { virtual: 'Luminosa/Project/alpha.png', source: 'Projects/ShaderTest/alpha.png' },
    { virtual: 'Luminosa/Project/bg.glsl', source: 'Projects/ShaderTest/bg.glsl' },
    { virtual: 'Luminosa/Project/glyphs.png', source: 'Projects/ShaderTest/glyphs.png' },
    { virtual: 'Luminosa/Project/main.lua', source: 'Projects/ShaderTest/main.lua' },
    { virtual: 'Luminosa/Project/marker.glsl', source: 'Projects/ShaderTest/marker.glsl' },
    { virtual: 'Luminosa/Project/quadrants.png', source: 'Projects/ShaderTest/quadrants.png' },
];
