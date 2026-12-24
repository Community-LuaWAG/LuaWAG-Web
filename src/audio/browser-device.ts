// =============================================================================
//  src/audio/browser-device.ts
//
//  浏览器音频设备：AudioContext + AudioWorkletNode。
//
//  【自动播放策略】浏览器在用户手势之前不允许出声（AudioContext 处于
//    suspended）。处理方式：
//    · 启动不依赖它出声：AudioContext 建好即可用，命令照常发给 worklet；
//    · 首次用户手势后 resume()；
//    · resume 之前命令在 worklet 端口排队，解锁后从队列里开始播放
//      （而不是把 play 判成失败返回 nil）。
//
//  【为什么“可用”与“已解锁”分开】
//    · available()：AudioContext 创建成功（可以收命令）；
//    · unlocked()：已真正开始出声（AudioContext 状态 running）。
//    AudioSystem 用 available() 决定 play 是否返回 0；创建失败时才进入
//    静音模式（与原版“设备打不开 ⇒ 静音模式”一致：失败禁音，不终止）。
// =============================================================================

import type { AudioCommand, AudioDevice, AudioReceipt } from './device';

/// 处理器的名字（与 worklet.ts 一致）。
const PROCESSOR_NAME = 'luawag-audio-mixer';

/// 浏览器音频设备。
export class BrowserAudioDevice implements AudioDevice {
    /// 收到渲染端消息时调用。
    public onMessage: ((receipt: AudioReceipt) => void) | null = null;
    /// AudioContext。
    private readonly context: AudioContext;
    /// 混音节点。
    private readonly node: AudioWorkletNode;
    /// 是否已解锁（用户手势后 resume 成功）。
    private hasUnlocked = false;

    /// 构造（私有：用 create 异步初始化）。
    private constructor(context: AudioContext, node: AudioWorkletNode) {
        // 保存。
        this.context = context;
        this.node = node;
        // 监听节点消息（回执）。
        this.node.port.onmessage = (event: MessageEvent) => {
            // 转发给 AudioSystem。
            this.onMessage?.(event.data as AudioReceipt);
        };
        // 节点接到输出。
        this.node.connect(context.destination);
    }

    /// 异步初始化：建 AudioContext、加载 worklet、建节点。
    ///
    /// @param workletUrl 编译后的 worklet 模块 URL
    /// 【失败】抛 Error；调用方进入静音模式（不终止）。
    static async create(workletUrl: string): Promise<BrowserAudioDevice> {
        // 建 AudioContext。
        // 【为什么固定 44100】PCM 素材是 44100 Hz（与原版一致），混音器按
        //   采样帧推进；若让 AudioContext 用设备默认采样率（常见 48000），
        //   输出就会变调、变速。固定 44100 后由浏览器负责与设备采样率转换，
        //   等价于原生“设备格式不同由 SDL 转换”。
        const context = new AudioContext({ latencyHint: 'interactive', sampleRate: 44100 });
        // 加载 worklet 模块。
        await context.audioWorklet.addModule(workletUrl);
        // 建节点（2 声道输出）。
        const node = new AudioWorkletNode(context, PROCESSOR_NAME, {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
        });
        // 包装。
        return new BrowserAudioDevice(context, node);
    }

    /// 设备是否可用（AudioContext 已创建且未关闭）。
    available(): boolean {
        // 状态不是 closed 即可用。
        return this.context.state !== 'closed';
    }

    /// 是否已解锁（真正在出声）。
    unlocked(): boolean {
        // 运行中即已解锁。
        return (this.context.state as string) === 'running';
    }

    /// 在用户手势里调用：尝试恢复 AudioContext。
    ///
    /// 【返回】resume 是否成功；成功则后续命令才会真正出声。
    async unlock(): Promise<boolean> {
        // 已是 running：直接成功。
        if ((this.context.state as string) === 'running') {
            this.hasUnlocked = true;
            return true;
        }
        try {
            // 请求恢复（必须在用户手势内调用）。
            await this.context.resume();
            // 记下解锁。
            this.hasUnlocked = (this.context.state as string) === 'running';
            return this.hasUnlocked;
        } catch {
            // 失败：保持未解锁。
            return false;
        }
    }

    /// 提交一批命令到 worklet。
    commit(commands: AudioCommand[], transfer: ArrayBuffer[]): void {
        // 发消息（转移 PCM 缓冲所有权）。
        this.node.port.postMessage({ type: 'commands', commands }, transfer);
    }

    /// 关闭设备。
    shutdown(): void {
        // 断开节点。
        this.node.disconnect();
        // 关闭上下文（异步，忽略失败）。
        void this.context.close();
    }

    /// 当前 AudioContext 状态（诊断用）。
    contextState(): string {
        // 返回状态字符串。
        return this.context.state;
    }
}
