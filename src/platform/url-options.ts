// =============================================================================
//  src/platform/url-options.ts
//
//  浏览器入口的 URL 开关（D96 / D117 / D120）。
//
//  【为什么单独一个文件】`main.ts` 是浏览器入口（顶层 await、window、DOM），
//    Node 测试跑不了；把“查询参数 → 选项”的解析抽成纯函数，测试就能直接覆盖。
//  【形状与原生 CLI 的对应】
//    · `?diagnostics=1` / `#diagnostics` ⇒ `--diagnostics`（D96）
//    · `?control=1` ⇒ `--control=<dir>`（D120；目录固定 `/game/control`）
//    · `?start_node=` / `?start-node=` ⇒ `--start-node=<id>`（D117）
// =============================================================================

/// URL 开关的解析结果。
export interface UrlOptions {
    /// 是否开启诊断导出。
    diagnostics: boolean;
    /// 是否开启控制通道。
    control: boolean;
    /// `--start-node` 的原样值（没给为空串）。
    startNode: string;
}

/// 从 `location.search` 与 `location.hash` 解析开关。
///
/// 【为什么把 hash 也收进来】诊断开关早先支持 `#diagnostics`（D96 的既有行为），
///   这里保持原样；控制通道与 start_node 只看查询参数。
export function parseUrlOptions(search: string, hash: string): UrlOptions {
    // 解析查询参数（空串也能解析）。
    const params = new URLSearchParams(search);
    // 诊断：`?diagnostics=1` / `true` 或 `#diagnostics`。
    const diagParam = params.get('diagnostics');
    const diagnostics = diagParam === '1' || diagParam === 'true' || hash === '#diagnostics';
    // 控制通道：`?control=1` / `true`。
    const controlParam = params.get('control');
    const control = controlParam === '1' || controlParam === 'true';
    // start_node：两种写法都认；都没有 ⇒ 空串。
    const startNode = params.get('start_node') ?? params.get('start-node') ?? '';
    // 返回。
    return { diagnostics, control, startNode };
}
