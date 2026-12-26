// =============================================================================
//  src/platform/dom-input.ts
//
//  DOM 输入采集：监听器只入队、不调脚本（D28）；阶段 4 冻结快照。
//
//  【职责】
//    · keydown/keyup → KeyDown/KeyUp（code → SDL scancode）
//    · mousedown/mouseup/mousemove → 鼠标事件（button + 1）
//    · wheel → 滚轮（deltaMode 换算，D57）
//    · gamepadconnected/disconnected → 连接事件
//    · gamepad 每帧轮询（D59）—— 边沿由输入层比较产生
//    · 焦点事件 → focus 暂停源 + 事件位（D29）
//    · pointer lock（set_mouse_relative，D58）
//
//  【它不做什么】
//    · 不解释游戏语义（动作映射在 WagLib/input.lua）
//    · 不做坐标换算到逻辑坐标（输入层 sample 做）
//    · 不处理 canvas 尺寸（platform/canvas.ts）
// =============================================================================

import type { Input } from '../input/input';
import type { InputEvent } from './input-event';
import { InputEventType, makeInputEvent } from './input-event';
import { codeToScancode } from './keymap';
import type { CanvasSurface } from './canvas';

// -----------------------------------------------------------------------------
//  滚轮换算
// -----------------------------------------------------------------------------

/// 把浏览器滚轮事件的 delta 换算成引擎单位（D57）。
///
/// 【deltaMode】0=pixel、1=line、2=page。
///   行按 ×16，页按视口尺寸；符号已由浏览器体现自然滚动方向，不再取反。
function normalizeWheel(e: WheelEvent, viewportH: number): { dx: number; dy: number } {
    // 按 deltaMode 取系数。
    let scale = 1;
    if (e.deltaMode === 1) {
        // 行：按 16 像素一行。
        scale = 16;
    } else if (e.deltaMode === 2) {
        // 页：按视口高度一页。
        scale = viewportH > 0 ? viewportH : 800;
    }
    // 换算并返回。
    return { dx: e.deltaX * scale, dy: e.deltaY * scale };
}

// -----------------------------------------------------------------------------
//  DOM 输入采集器
// -----------------------------------------------------------------------------

/// 焦点与卸载回调（由平台层注入；D112 / D109）。
export interface WindowCallbacks {
    /// 焦点状态变化（平台层据此写引擎的 `setPlatformFocus`）。
    onFocus?(hasFocus: boolean): void;
    /// 页面即将卸载（`beforeunload` / `pagehide`）。
    onUnload?(): void;
}

/// DOM 输入采集器：把浏览器事件翻译成引擎事件并入队。
export class DomInput {
    /// 输入状态机（事件写到这里）。
    private readonly input: Input;
    /// canvas 管理器（鼠标坐标换算用）。
    private readonly surface: CanvasSurface;
    /// 焦点与卸载回调。
    private callbacks: WindowCallbacks = {};
    /// 滚轮页尺寸（视口高度）。
    private viewportH = 1080;
    /// 是否开启了相对鼠标（pointer lock）。
    private relative = false;
    /// 相对鼠标的虚拟光标位置（backing 像素）。
    private relX = 0;
    /// 同上。
    private relY = 0;
    /// 焦点事件位（本帧是否有焦点变化）。
    private focusGained = false;
    /// 本帧是否失去焦点。
    private focusLost = false;
    /// 是否请求关闭（页面卸载）。
    private closeRequested = false;
    /// 手柄连接状态（上一帧的）。
    private gamepadConnected = new Map<number, boolean>();
    /// 手柄代号（每次重连递增）。
    private gamepadGeneration = new Map<number, number>();
    /// 事件监听器集合（卸载时移除）。
    private removers: Array<() => void> = [];

    /// 构造：持有输入状态机与 canvas。
    constructor(input: Input, surface: CanvasSurface) {
        // 保存引用。
        this.input = input;
        this.surface = surface;
        // 安装监听器。
        this.install();
    }

    /// 设置焦点/卸载回调（D112 / D109）。
    setWindowCallbacks(callbacks: WindowCallbacks): void {
        // 保存（覆盖）。
        this.callbacks = callbacks;
    }

    /// 设置滚轮页尺寸（视口高度，CSS 像素）。
    setViewportHeight(h: number): void {
        // 记录。
        this.viewportH = h;
    }

    /// 安装全部监听器。
    private install(): void {
        // 取 canvas。
        const canvas = this.surface.canvas;
        // 键盘：监听 window（焦点可能在页面任意处）。
        this.on(window, 'keydown', (e) => this.handleKey(e as KeyboardEvent, true));
        this.on(window, 'keyup', (e) => this.handleKey(e as KeyboardEvent, false));
        // 鼠标：监听 canvas。
        this.on(canvas, 'mousedown', (e) => this.handleMouseButton(e as MouseEvent, true));
        this.on(canvas, 'mouseup', (e) => this.handleMouseButton(e as MouseEvent, false));
        this.on(canvas, 'mousemove', (e) => this.handleMouseMove(e as MouseEvent));
        // 滚轮：passive:false 才能 preventDefault。
        this.on(canvas, 'wheel', (e) => this.handleWheel(e as WheelEvent), { passive: false });
        // 防止右键菜单（游戏里右键常用）。
        this.on(canvas, 'contextmenu', (e) => e.preventDefault());
        // 焦点：window 的 blur/focus（D29）。
        this.on(window, 'blur', () => this.handleBlur());
        this.on(window, 'focus', () => this.handleFocus());
        // 页面卸载：请求退出（D33）；同时尽力同步调 on_game_exit（D109）。
        this.on(window, 'beforeunload', () => {
            // 置关闭请求位（阶段 3 会转成退出请求）。
            this.closeRequested = true;
            // 通知平台层（尽力收尾）。
            this.callbacks.onUnload?.();
        });
        this.on(window, 'pagehide', () => {
            // 同上。
            this.closeRequested = true;
            // 通知平台层。
            this.callbacks.onUnload?.();
        });
        // 手柄连接/断开。
        this.on(window, 'gamepadconnected', (e) => this.handleGamepadConnect(e as GamepadEvent, true));
        this.on(window, 'gamepaddisconnected', (e) => this.handleGamepadConnect(e as GamepadEvent, false));
        // 指针锁退出：自动关闭相对鼠标（D58）。
        this.on(document, 'pointerlockchange', () => this.handlePointerLockChange());
    }

    /// 注册监听器并记录移除函数。
    private on(target: EventTarget, type: string, fn: (e: Event) => void, opts?: AddEventListenerOptions): void {
        // 注册。
        target.addEventListener(type, fn, opts);
        // 记录移除函数。
        this.removers.push(() => target.removeEventListener(type, fn, opts));
    }

    /// 卸载全部监听器。
    dispose(): void {
        // 逐个移除。
        for (const rm of this.removers) {
            rm();
        }
        // 清空。
        this.removers = [];
    }

    // -------------------------------------------------------------------------
    //  键盘
    // -------------------------------------------------------------------------

    /// 键盘事件 → 引擎事件。
    private handleKey(e: KeyboardEvent, down: boolean): void {
        // 转 scancode。
        const sc = codeToScancode(e.code);
        // 未知 code：忽略。
        if (sc === 0) {
            return;
        }
        // 对游戏用键 preventDefault（D54）。
        if (this.isGameKey(sc)) {
            e.preventDefault();
        }
        // 构造事件。
        const ev = makeInputEvent(down ? InputEventType.KeyDown : InputEventType.KeyUp);
        ev.scancode = sc;
        // repeat 标志。
        ev.flags = e.repeat ? 0x01 : 0;
        // 入队。
        this.input.feed(ev);
    }

    /// 是否属于“游戏用键”（需要 preventDefault 的那批）。
    private isGameKey(sc: number): boolean {
        // 方向键、空格、Tab、退格、F 键、小键盘。
        if (sc >= 58 && sc <= 69) return true; // F1..F12
        if (sc >= 79 && sc <= 82) return true; // 方向键
        if (sc === 43 || sc === 44 || sc === 42) return true; // Tab / Space / Backspace
        // 其余不阻止。
        return false;
    }

    // -------------------------------------------------------------------------
    //  鼠标
    // -------------------------------------------------------------------------

    /// 鼠标按钮事件。
    private handleMouseButton(e: MouseEvent, down: boolean): void {
        // 聚焦 canvas（这样键盘事件能进来）。
        this.surface.canvas.focus?.();
        // 构造事件。
        const ev = makeInputEvent(down ? InputEventType.MouseButtonDown : InputEventType.MouseButtonUp);
        // 浏览器 button 0..4 → 引擎 1..5。
        ev.button = e.button + 1;
        // 位置换算成 backing 像素。
        const p = this.surface.toBackingPixel(e.clientX, e.clientY);
        ev.x = p.x;
        ev.y = p.y;
        // 入队。
        this.input.feed(ev);
    }

    /// 鼠标移动事件。
    private handleMouseMove(e: MouseEvent): void {
        // 构造事件。
        const ev = makeInputEvent(InputEventType.MouseMove);
        // 相对鼠标：用 movementX/Y 累加虚拟位置（D58）。
        if (this.relative) {
            // 累加移动量（按 DPR 换算到 backing 像素）。
            this.relX += e.movementX * (window.devicePixelRatio || 1);
            this.relY += e.movementY * (window.devicePixelRatio || 1);
            // 写事件位置。
            ev.x = this.relX;
            ev.y = this.relY;
        } else {
            // 绝对位置：换算成 backing 像素。
            const p = this.surface.toBackingPixel(e.clientX, e.clientY);
            ev.x = p.x;
            ev.y = p.y;
        }
        // 入队。
        this.input.feed(ev);
    }

    /// 滚轮事件。
    private handleWheel(e: WheelEvent): void {
        // 阻止页面滚动。
        e.preventDefault();
        // 换算增量。
        const d = normalizeWheel(e, this.viewportH);
        // 构造事件（引擎约定 +y 向上，浏览器 deltaY 向下为正，这里取反）。
        const ev = makeInputEvent(InputEventType.Wheel);
        ev.wheelX = d.dx;
        ev.wheelY = -d.dy;
        // 入队。
        this.input.feed(ev);
    }

    /// 开启/关闭相对鼠标（D58 扩展）。
    setMouseRelative(on: boolean): void {
        // 状态没变：忽略。
        if (on === this.relative) {
            return;
        }
        // 置状态。
        this.relative = on;
        // 开启：请求 pointer lock。
        if (on) {
            // 取当前鼠标位置作为起点（如果拿不到就用中心）。
            const rect = this.surface.canvas.getBoundingClientRect();
            this.relX = (rect.width / 2) * (window.devicePixelRatio || 1);
            this.relY = (rect.height / 2) * (window.devicePixelRatio || 1);
            // 请求指针锁（需要用户手势；失败会被浏览器拒绝）。
            this.surface.canvas.requestPointerLock?.();
        } else {
            // 关闭：退出 pointer lock。
            document.exitPointerLock?.();
        }
    }

    /// 指针锁状态变化：退出时自动关闭相对鼠标（D58）。
    private handlePointerLockChange(): void {
        // 指针锁已退出但相对鼠标还开着：关掉。
        if (this.relative && document.pointerLockElement !== this.surface.canvas) {
            this.relative = false;
        }
    }

    // -------------------------------------------------------------------------
    //  焦点与关闭
    // -------------------------------------------------------------------------

    /// 失焦：置事件位并清键（D29 / D61）；同时报告焦点状态（D112）。
    private handleBlur(): void {
        // 置事件位。
        this.focusLost = true;
        // 清按键（避免“松开事件永远收不到”）。
        this.input.clearDown();
        // 报告焦点状态（平台层写引擎的 setPlatformFocus）。
        this.callbacks.onFocus?.(false);
    }

    /// 获焦：置事件位；同时报告焦点状态（D112）。
    private handleFocus(): void {
        // 置事件位。
        this.focusGained = true;
        // 报告焦点状态。
        this.callbacks.onFocus?.(true);
    }

    /// 取走本帧的窗口事件位（阶段 3 调用）。
    consumeWindowEvents(): { closeRequested: boolean; focusGained: boolean; focusLost: boolean } {
        // 取当前值。
        const r = {
            closeRequested: this.closeRequested,
            focusGained: this.focusGained,
            focusLost: this.focusLost,
        };
        // 清掉（取走即清零）。
        this.closeRequested = false;
        this.focusGained = false;
        this.focusLost = false;
        // 返回。
        return r;
    }

    // -------------------------------------------------------------------------
    //  手柄（轮询，D59）
    // -------------------------------------------------------------------------

    /// 手柄连接/断开事件。
    private handleGamepadConnect(e: GamepadEvent, connected: boolean): void {
        // 槽位 = 索引。
        const slot = e.gamepad.index;
        // 代号：连接时递增。
        const gen = connected ? (this.gamepadGeneration.get(slot) ?? 0) + 1 : (this.gamepadGeneration.get(slot) ?? 0);
        if (connected) {
            this.gamepadGeneration.set(slot, gen);
        }
        // 构造事件。
        const ev = makeInputEvent(connected ? InputEventType.GamepadAdded : InputEventType.GamepadRemoved);
        ev.device = slot;
        ev.generation = gen;
        // 入队。
        this.input.feed(ev);
    }

    /// 每帧轮询手柄状态，与上一帧比较产生边沿（D59）。
    pollGamepads(): void {
        // 浏览器可能没有 getGamepads。
        if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') {
            return;
        }
        // 取全部手柄。
        const pads = navigator.getGamepads();
        // 遍历 0..7。
        for (let slot = 0; slot < 8; slot++) {
            // 取手柄。
            const pad = pads[slot];
            // 无手柄：如果上一帧有，补一个断开事件（兜底）。
            if (pad === null) {
                if (this.gamepadConnected.get(slot) === true) {
                    // 断开。
                    this.gamepadConnected.set(slot, false);
                    const ev = makeInputEvent(InputEventType.GamepadRemoved);
                    ev.device = slot;
                    ev.generation = this.gamepadGeneration.get(slot) ?? 0;
                    this.input.feed(ev);
                }
                continue;
            }
            // 首次看到：补一个连接事件。
            if (this.gamepadConnected.get(slot) !== true) {
                // 递增代号。
                const gen = (this.gamepadGeneration.get(slot) ?? 0) + 1;
                this.gamepadGeneration.set(slot, gen);
                this.gamepadConnected.set(slot, true);
                const ev = makeInputEvent(InputEventType.GamepadAdded);
                ev.device = slot;
                ev.generation = gen;
                this.input.feed(ev);
            }
            // 取当前代号。
            const gen = this.gamepadGeneration.get(slot) ?? 0;
            // 轮询按钮与轴：直接喂“当前状态”事件（边沿由输入层比较）。
            // 按钮 0..25。
            for (let b = 0; b < pad.buttons.length && b < 26; b++) {
                // 按下。
                if (pad.buttons[b].pressed) {
                    const ev = makeInputEvent(InputEventType.GamepadButtonDown);
                    ev.device = slot;
                    ev.generation = gen;
                    ev.button = b;
                    this.input.feed(ev);
                } else {
                    // 松开（输入层只在按住过时产生 release 边沿）。
                    const ev = makeInputEvent(InputEventType.GamepadButtonUp);
                    ev.device = slot;
                    ev.generation = gen;
                    ev.button = b;
                    this.input.feed(ev);
                }
            }
            // 轴 0..5。
            for (let a = 0; a < pad.axes.length && a < 6; a++) {
                // 轴值。
                const ev = makeInputEvent(InputEventType.GamepadAxis);
                ev.device = slot;
                ev.generation = gen;
                ev.axis = a;
                ev.value = pad.axes[a];
                this.input.feed(ev);
            }
        }
    }
}
