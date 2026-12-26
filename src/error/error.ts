// =============================================================================
//  src/error/error.ts
//
//  错误架构：级别、类别、错误值、文本格式。
//
//  【一句话总纲】
//      **一个决策点 + 两个入口。** 不是两套报错路径。
//
//  【为什么必须只有一个决策点】
//      若引擎与脚本各有各的报错路径，两条路径会各自演化，迟早出现
//      “同一种错在两处行为不同”。而那种分歧只在罕见的错误路径上暴露 ——
//      是最难查的一类缺陷。
//
//  【三条正交轴】
//      ① 类别：这是什么性质的错
//      ② 严重级别：该怎么反应
//      ③ 上下文：定位所需
//      只有 ② 决定行为，① 决定“谁来报”，③ 决定“报什么”。
//
//  【与原生版的差异（D11 / 决策记录 02）】
//      原生 L4 终止进程；浏览器无进程可终止，改为停止帧循环并显示错误界面。
//      L1–L3 语义不变：L1 只记日志，L2 钩体截断后继续，L3 抛 Lua error。
// =============================================================================

// -----------------------------------------------------------------------------
//  级别
// -----------------------------------------------------------------------------

/// 严重级别（与原版 log::severity 一一对应）。
export enum Severity {
    /// L1：只写日志，不通知、不终止。
    Record = 1,
    /// L2：脚本错误 / 接口误用；记录后继续推进帧结构。
    Warn = 2,
    /// L3：拒绝调用；错误交还调用者，本次调用不生效。
    Raise = 3,
    /// L4：终止（Web 端转为停止帧循环并显示错误界面）。
    Terminate = 4,
}

/// 级别的协议名。
///
/// 【为什么要有名字】日志与错误文本里用的是协议名，不是数字；
///   两边必须一致，否则“级别”就变成两种写法。
export function severityName(s: Severity): string {
    // 按级别返回协议名。
    switch (s) {
        case Severity.Record:
            return 'record';
        case Severity.Warn:
            return 'warn';
        case Severity.Raise:
            return 'raise';
        case Severity.Terminate:
            return 'terminate';
    }
    // 不可达：返回问号，表示“不知道”。
    return '?';
}

/// 错误文本前缀：`[L2]` / `[L3]` 等。
///
/// 【为什么用级别前缀】脚本 pcall 拿到的是文本，日志里也要能一眼看出级别；
///   前缀是唯一不用额外通道就能携带级别的方式。
export function severityTag(s: Severity): string {
    // 级别编号即数字 1..4，直接拼成 [L1]..[L4]。
    return `[L${s}]`;
}

// -----------------------------------------------------------------------------
//  类别
// -----------------------------------------------------------------------------

/// 错误的类别（与原版 error_class 一一对应）。
export enum ErrorClass {
    /// 调用者数据不合法，副作用之前。
    BoundaryValidation = 'boundary_validation',
    /// 引擎自己算出的东西不成立。
    InternalInvariant = 'internal_invariant',
    /// 资源失败：加载失败、内存不足、设备丢失。
    ResourceFailure = 'resource_failure',
    /// 关闭序列里的错误。
    ShutdownError = 'shutdown_error',
    /// 用户脚本自身的错。
    ScriptError = 'script_error',
    /// 引擎接口误用。
    ApiMisuse = 'api_misuse',
}

/// 类别 → 严重级别的映射。
///
/// 【这是决策表的唯一落点】改动它等于改动整个引擎的报错行为。
export function classSeverity(c: ErrorClass): Severity {
    // 逐类映射；与原生版 class_severity 保持一致。
    switch (c) {
        // 调用者数据非法、且报错在副作用之前 ⇒ 事务未生效 ⇒ 可交还。
        case ErrorClass.BoundaryValidation:
            return Severity.Raise;
        // 引擎自证不成立 ⇒ 世界不可信 ⇒ 终止。
        case ErrorClass.InternalInvariant:
            return Severity.Terminate;
        // 资源失败默认不可降级，但结构未损 ⇒ 可交还。
        case ErrorClass.ResourceFailure:
            return Severity.Raise;
        // 关闭序列出错时已经回不到脚本，只记日志。
        case ErrorClass.ShutdownError:
            return Severity.Record;
        // 脚本错误：记录后继续。
        case ErrorClass.ScriptError:
            return Severity.Warn;
        // 接口误用：与脚本错误同行为，分类更准确。
        case ErrorClass.ApiMisuse:
            return Severity.Warn;
    }
    // 未知类别：当作内部不变量被破坏。
    return Severity.Terminate;
}

// -----------------------------------------------------------------------------
//  错误值
// -----------------------------------------------------------------------------

/// 一条错误的结构化描述。
///
/// 【为什么是结构而不是字符串】where / got / want / sentence 各自承担
///   定位、现场、期望、完整句子；拼文本是最后一步，不是唯一形态。
export interface ErrorValue {
    /// 类别；默认脚本错误。
    cls?: ErrorClass;
    /// 定位（哪个 API / 哪处检查）。
    where?: string;
    /// 实际拿到的值。
    got?: string;
    /// 期望的值。
    want?: string;
    /// 完整句子；给了它就不再拼 where/got/want。
    sentence?: string;
    /// 显式级别；不给则按 cls 推导。
    level?: Severity;
}

/// 主句：优先用完整句子，否则由 where + 通用后缀拼出。
export function subjectOf(e: ErrorValue): string {
    // 有完整句子就直接用它。
    if (e.sentence !== undefined && e.sentence !== '') {
        return e.sentence;
    }
    // 否则用 where 作为主句。
    let s = e.where ?? '';
    // 有 got 或 want 时补上“值不合法”。
    if ((e.got !== undefined && e.got !== '') || (e.want !== undefined && e.want !== '')) {
        s += ' 的值不合法';
    }
    // 返回主句。
    return s;
}

/// 细节：`got = … , want = …`。
export function detailOf(e: ErrorValue): string {
    // 逐段拼接，避免空段产生多余的分隔符。
    let d = '';
    // 有 got 就加 got 段。
    if (e.got !== undefined && e.got !== '') {
        d += `got = ${e.got}`;
    }
    // 有 want 就加 want 段；两段之间用逗号分隔。
    if (e.want !== undefined && e.want !== '') {
        if (d !== '') {
            d += ', ';
        }
        d += `want = ${e.want}`;
    }
    // 返回细节文本。
    return d;
}

/// 把错误值格式化成带级别前缀的文本。
///
/// 【为什么统一在这里拼】日志与 pcall 拿到的文本必须同源，
///   否则“同一条错误”在日志和脚本里会长得不一样。
export function formatError(e: ErrorValue): string {
    // 先确定级别：显式给的优先，否则按类别推导。
    const level = e.level ?? classSeverity(e.cls ?? ErrorClass.ScriptError);
    // 前缀 + 主句。
    let text = `${severityTag(level)} ${subjectOf(e)}`;
    // 有细节就附在后面。
    const detail = detailOf(e);
    if (detail !== '') {
        text += `: ${detail}`;
    }
    // 返回最终文本。
    return text;
}

// -----------------------------------------------------------------------------
//  抛出
// -----------------------------------------------------------------------------

/// 内部错误类型：携带级别，便于外层区分 L3 与 L2。
///
/// 【为什么不用普通 Error】外层需要知道级别来决定“是否继续帧循环”；
///   把级别挂在错误对象上比解析文本更可靠。
export class WagError extends Error {
    /// 错误的严重级别。
    public readonly level: Severity;
    /// 错误的结构化描述。
    public readonly value: ErrorValue;

    /// 构造：同时保留 message 与结构化字段。
    constructor(e: ErrorValue) {
        // 先算文本，再交给 Error 基类。
        const text = formatError(e);
        super(text);
        this.name = 'WagError';
        // 级别与结构化值都保存下来。
        this.level = e.level ?? classSeverity(e.cls ?? ErrorClass.ScriptError);
        this.value = e;
    }
}

/// 拒绝一次调用（L3）：抛出 Lua error，本次调用不生效。
///
/// 【诊断导出（D100）】这里**不**写 errors.jsonl。原生 E11 的规则是
///   “L3 未捕获才写”：写记录发生在捕获点（`capture_error` / 钩子 pcall 失败），
///   被脚本自己的 pcall 接住的 L3 不留记录。Web 端的捕获点也在 `HookCaller`
///   与 `LuaState.doStringSync`，见那里的 `[L3]` 分类记录。
export function failBoundary(e: ErrorValue): never {
    // 缺省类别是边界校验；若调用方给了类别则以它为准。
    const value: ErrorValue = {
        ...e,
        cls: e.cls ?? ErrorClass.BoundaryValidation,
        level: e.level ?? Severity.Raise,
    };
    // 抛出；外层 Lua pcall 会接住。
    throw new WagError(value);
}

/// 内部不变量被破坏（L4）：浏览器内转为停止帧循环。
///
/// 【诊断导出（D100）】L4 的 terminate 行统一在 reportFatal 里写（D106）：
///   这里、桥接层、`wag.fail{level=4}` 都走同一条路，避免多处各写一份。
export function failInternal(message: string): never {
    // 内部不变量固定走 L4。
    const value: ErrorValue = {
        cls: ErrorClass.InternalInvariant,
        level: Severity.Terminate,
        sentence: message,
    };
    // 统一上报：诊断行 + 引擎层致命标记（D106）。
    reportFatal(value);
    // 抛出。
    throw new WagError(value);
}

// -----------------------------------------------------------------------------
//  诊断记录钩子（D100）
// -----------------------------------------------------------------------------

/// 诊断记录回调：把一条错误交给诊断导出器（写 errors.jsonl）。
///
/// 【为什么用模块级钩子】`failBoundary` 在绑定层与容器层都会调用，那里
///   没有 engine 引用；原生用 `set_boundary_raiser` 也是同一个形状。
///   钩子由 boot 注入；未注入时什么都不做（错误行为不变）。
export type DiagnosticErrorRecorder = (value: ErrorValue, level: Severity) => void;

/// 当前钩子（null = 未注入）。
let diagnosticRecorder: DiagnosticErrorRecorder | null = null;

/// 注入诊断记录钩子。
export function setDiagnosticRecorder(fn: DiagnosticErrorRecorder | null): void {
    // 保存。
    diagnosticRecorder = fn;
}

/// 把一条错误交给诊断导出器（内部用）。
///
/// 【只记有类别的错误】`ErrorValue` 的 level 缺省时按 cls 推导，与错误行为
///   同一条决策表；这里只负责“抄一份给导出器”。
function recordDiagnosticError(value: ErrorValue): void {
    // 没有钩子：不记。
    if (diagnosticRecorder === null) {
        return;
    }
    // 推导级别（与 classSeverity 同一条）。
    const level = value.level ?? classSeverity(value.cls ?? ErrorClass.ScriptError);
    // 交给钩子。
    diagnosticRecorder(value, level);
}

// -----------------------------------------------------------------------------
//  致命错误（L4）回调（D106）
// -----------------------------------------------------------------------------

/// 致命错误回调：引擎层用它把 L4 转成“停帧循环 + 记日志”。
///
/// 【为什么要有它】`failInternal` 在容器层与绑定层都会调用，那里拿不到引擎；
///   而 Web 端的 L4 落点是“停 rAF + 显示错误页”，需要引擎状态机。
///   与诊断钩子同型：由 boot 注入，未注入时只保留抛出行为。
export type FatalHandler = (value: ErrorValue, level: Severity) => void;

/// 当前致命回调（null = 未注入）。
let fatalHandler: FatalHandler | null = null;

/// 注入致命回调。
export function setFatalHandler(fn: FatalHandler | null): void {
    // 保存。
    fatalHandler = fn;
}

/// 上报一条致命错误：写诊断行 + 通知引擎层（D106）。
///
/// 【只在这里做两件事】诊断行交给 recordDiagnosticError（与 D100 同一个落点）；
///   引擎层的“停循环”由注入的回调完成。两者都不写日志，日志由回调写。
export function reportFatal(value: ErrorValue): void {
    // 诊断行（terminate 行；门禁关闭时是空操作）。
    recordDiagnosticError(value);
    // 通知引擎层（未注入时什么都不做，仍会由抛出点抛出）。
    if (fatalHandler !== null) {
        // 级别缺省按类别推导，与错误行为同一条决策表。
        fatalHandler(value, value.level ?? classSeverity(value.cls ?? ErrorClass.ScriptError));
    }
}

// -----------------------------------------------------------------------------
//  校验辅助
// -----------------------------------------------------------------------------

/// 一个数是否是有限值（既不是 NaN 也不是无穷）。
export function isFiniteNumber(v: number): boolean {
    // Number.isFinite 正好排除 NaN 与 ±Infinity。
    return Number.isFinite(v);
}

/// 校验一个数有限；否则抛 L3。
///
/// 【为什么不能省略】NaN/无穷对“坐标”这种语义没有意义，
///   它们属于数据矛盾，必须在边界拒绝。
export function requireFinite(v: number, where: string): number {
    // 不有限就抛边界错误。
    if (!Number.isFinite(v)) {
        failBoundary({
            where,
            got: String(v),
            want: '一个有限数',
        });
    }
    // 有限则原样返回。
    return v;
}

/// 校验一组数全部有限；否则抛 L3。
///
/// 【粒度】结构化/数组参数在边界整批查一次。
export function requireAllFinite(values: number[], where: string): void {
    // 逐个数检查；第一处不有限就报错。
    for (let i = 0; i < values.length; i++) {
        // 索引转成人类可读的序号。
        if (!Number.isFinite(values[i])) {
            failBoundary({
                where,
                got: `${where}[${i}] = ${values[i]}`,
                want: '一组有限数',
            });
        }
    }
}
