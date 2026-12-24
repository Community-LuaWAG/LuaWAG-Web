// =============================================================================
//  src/audio/spectrum.ts
//
//  频谱（FFT）与时域波形——原生 `audio/spectrum.hpp` 的移植。
//
//  【它只做三件事】
//    ① 收集音乐槽的样本（单声道混合）
//    ② 每满 1024 帧算一次：Hann → FFT → 32 个对数频段；同时算 128 点峰值包络
//    ③ 发布一份完整快照，主线程只读
//
//  【与原生版的差异】
//    原生用双缓冲 + 原子序号，因为音频线程写、主线程读。Web 版是单线程，
//    没有真正的并发读写；但保留“发布完整一份”的形状，读到的永远是完整数组。
// =============================================================================

// -----------------------------------------------------------------------------
//  常量
// -----------------------------------------------------------------------------

/// 频段数（与原版一致）。
export const SPECTRUM_BANDS = 32;

/// 波形点数（与原版一致）。
export const SPECTRUM_WAVE_POINTS = 128;

/// FFT 点数（与原版一致）。
export const SPECTRUM_FFT_SIZE = 1024;

/// 每个波形点覆盖的采样帧数（1024 / 128）。
export const SPECTRUM_FRAMES_PER_POINT = SPECTRUM_FFT_SIZE / SPECTRUM_WAVE_POINTS;

/// 圆周率（与原版同精度）。
const PI = 3.14159265358979;

/// 平滑系数：攻击快、释放慢（看起来跟得上，但不会闪）。
const ATTACK = 0.55;
const RELEASE = 0.18;

// -----------------------------------------------------------------------------
//  快照
// -----------------------------------------------------------------------------

/// 一次快照的量。
export interface SpectrumFrame {
    /// 0..1（已做 dB 归一化 + 一阶平滑）。
    bands: Float32Array;
    /// 0..1（每点是该小段的峰值绝对值）。
    wave: Float32Array;
}

/// 构造一张全 0 快照。
export function makeSpectrumFrame(): SpectrumFrame {
    // 两个定长数组，初值为 0。
    return {
        bands: new Float32Array(SPECTRUM_BANDS),
        wave: new Float32Array(SPECTRUM_WAVE_POINTS),
    };
}

// -----------------------------------------------------------------------------
//  分析器
// -----------------------------------------------------------------------------

/// 频谱分析器：推入音乐槽的单声道样本，读最新快照。
export class SpectrumAnalyzer {
    /// Hann 窗。
    private readonly window = new Float32Array(SPECTRUM_FFT_SIZE);
    /// 待分析的样本。
    private readonly mono = new Float32Array(SPECTRUM_FFT_SIZE);
    /// FFT 实部。
    private readonly re = new Float32Array(SPECTRUM_FFT_SIZE);
    /// FFT 虚部。
    private readonly im = new Float32Array(SPECTRUM_FFT_SIZE);
    /// 33 条频段边界（FFT bin 下标）。
    private readonly bandBin = new Int32Array(SPECTRUM_BANDS + 1);
    /// 每个频段的上一帧平滑值。
    private readonly smoothed = new Float32Array(SPECTRUM_BANDS);
    /// 当前写入位置。
    private fill = 0;
    /// 已发布的快照（没有就是 null）。
    private published: SpectrumFrame | null = null;
    /// 发布回调（有就在每次发布后调用；Web 端用来把快照发回主线程）。
    private readonly onPublish: ((frame: SpectrumFrame) => void) | null;
    /// 构造：建窗与频段表。
    constructor(onPublish?: (frame: SpectrumFrame) => void) {
        // 保存发布回调（可省略）。
        this.onPublish = onPublish ?? null;
        // 建表。
        this.buildTables();
    }

    /// 建 Hann 窗与对数频段边界。
    private buildTables(): void {
        // Hann 窗。
        for (let i = 0; i < SPECTRUM_FFT_SIZE; i++) {
            // 0.5 - 0.5 cos(2π i / (N-1))。
            this.window[i] = 0.5 - 0.5 * Math.cos((2 * PI * i) / (SPECTRUM_FFT_SIZE - 1));
        }
        // 对数频段：40 Hz – 16 kHz，32 段（含两端，共 33 条边界）。
        const lo = 40.0;
        const hi = 16000.0;
        // 每段频率比。
        const ratio = Math.pow(hi / lo, 1.0 / SPECTRUM_BANDS);
        // 逐条边界算 bin。
        for (let i = 0; i <= SPECTRUM_BANDS; i++) {
            // 边界频率。
            const f = lo * Math.pow(ratio, i);
            // 对应 bin（向下取整）。
            let bin = Math.floor((f * SPECTRUM_FFT_SIZE) / 44100.0);
            // 夹到 1..N/2。
            if (bin < 1) {
                bin = 1;
            }
            if (bin > SPECTRUM_FFT_SIZE / 2) {
                bin = SPECTRUM_FFT_SIZE / 2;
            }
            // 写入边界表。
            this.bandBin[i] = bin;
        }
        // 保证每个频段至少有一个 bin（低音区边界会撞在一起）。
        for (let i = 1; i <= SPECTRUM_BANDS; i++) {
            // 单调递增。
            if (this.bandBin[i]! <= this.bandBin[i - 1]!) {
                this.bandBin[i] = this.bandBin[i - 1]! + 1;
            }
        }
    }

    /// 推入一个单声道样本。
    ///
    /// 【音频线程语义】每满 1024 个样本发布一次；调用方每渲染一帧音乐样本推一次。
    push(sample: number): void {
        // 写入当前槽。
        this.mono[this.fill] = sample;
        // 前进。
        this.fill++;
        // 满一窗：分析并发布，游标归零。
        if (this.fill >= SPECTRUM_FFT_SIZE) {
            // 计算并发布。
            this.publish();
            // 归零。
            this.fill = 0;
        }
    }

    /// 读最新一份快照（拷贝）；没算过就返回全 0。
    read(): SpectrumFrame {
        // 没有快照：返回全 0。
        if (this.published === null) {
            // 新建一张全 0。
            return makeSpectrumFrame();
        }
        // 拷贝一份（调用方可以随意持有）。
        return {
            bands: this.published.bands.slice(),
            wave: this.published.wave.slice(),
        };
    }

    /// 1024 点基-2 FFT（原地，复数）。
    private fft(re: Float32Array, im: Float32Array): void {
        // 位反转置换。
        for (let i = 1, j = 0; i < SPECTRUM_FFT_SIZE; i++) {
            // 从最高位往下找第一个 0。
            let bit = SPECTRUM_FFT_SIZE >> 1;
            for (; (j & bit) !== 0; bit >>= 1) {
                // 翻转这一位。
                j ^= bit;
            }
            // 翻转下一位。
            j ^= bit;
            // 只交换 i < j 的一对。
            if (i < j) {
                // 交换实部。
                const tr = re[i]!;
                re[i] = re[j]!;
                re[j] = tr;
                // 交换虚部。
                const ti = im[i]!;
                im[i] = im[j]!;
                im[j] = ti;
            }
        }
        // 逐级蝶形。
        for (let len = 2; len <= SPECTRUM_FFT_SIZE; len <<= 1) {
            // 本级的旋转角。
            const ang = (-2.0 * PI) / len;
            // 旋转因子步进的实部/虚部。
            const wr = Math.cos(ang);
            const wi = Math.sin(ang);
            // 每段。
            for (let i = 0; i < SPECTRUM_FFT_SIZE; i += len) {
                // 当前旋转因子。
                let cr = 1.0;
                let ci = 0.0;
                // 段内蝶形。
                for (let k = 0; k < len / 2; k++) {
                    // 两半的下标。
                    const a = i + k;
                    const b = a + len / 2;
                    // 乘旋转因子。
                    const xr = re[b]! * cr - im[b]! * ci;
                    const xi = re[b]! * ci + im[b]! * cr;
                    // 蝶形加减。
                    re[b] = re[a]! - xr;
                    im[b] = im[a]! - xi;
                    re[a] = re[a]! + xr;
                    im[a] = im[a]! + xi;
                    // 旋转因子前进。
                    const nr = cr * wr - ci * wi;
                    ci = cr * wi + ci * wr;
                    cr = nr;
                }
            }
        }
    }

    /// 每满一窗：算 FFT + 波形，并发布。
    private publish(): void {
        // ① 波形：每 8 帧取一个峰值。
        const wave = new Float32Array(SPECTRUM_WAVE_POINTS);
        // 逐点。
        for (let p = 0; p < SPECTRUM_WAVE_POINTS; p++) {
            // 本点峰值。
            let peak = 0.0;
            // 8 帧取绝对值最大。
            for (let k = 0; k < SPECTRUM_FRAMES_PER_POINT; k++) {
                // 绝对幅度。
                const a = Math.abs(this.mono[p * SPECTRUM_FRAMES_PER_POINT + k]!);
                // 取大者。
                if (a > peak) {
                    peak = a;
                }
            }
            // 写入。
            wave[p] = peak;
        }
        // ② FFT（Hann 窗）。
        for (let i = 0; i < SPECTRUM_FFT_SIZE; i++) {
            // 加窗。
            this.re[i] = this.mono[i]! * this.window[i]!;
            // 虚部清零。
            this.im[i] = 0.0;
        }
        // 变换。
        this.fft(this.re, this.im);
        // ③ 频段能量 → dB → 0..1 → 一阶平滑。
        const frame = makeSpectrumFrame();
        // 逐段。
        for (let b = 0; b < SPECTRUM_BANDS; b++) {
            // 本段最大幅度。
            let mag = 0.0;
            // 段边界。
            const lo = this.bandBin[b]!;
            const hi = this.bandBin[b + 1]!;
            // 逐 bin。
            for (let i = lo; i < hi; i++) {
                // 归一化幅度。
                const m = Math.sqrt(this.re[i]! * this.re[i]! + this.im[i]! * this.im[i]!) /
                    (SPECTRUM_FFT_SIZE * 0.5);
                // 取大者。
                if (m > mag) {
                    mag = m;
                }
            }
            // dB → 0..1（−60..0 dB）。
            const db = 20.0 * Math.log10(mag + 1e-6);
            // 归一化。
            let v = (db + 60.0) / 60.0;
            // 夹到 0..1。
            v = v < 0.0 ? 0.0 : (v > 1.0 ? 1.0 : v);
            // 一阶平滑：攻击快、释放慢。
            const prev = this.smoothed[b]!;
            const k = v > prev ? ATTACK : RELEASE;
            // 平滑并写回。
            this.smoothed[b] = prev + (v - prev) * k;
            // 写入快照。
            frame.bands[b] = this.smoothed[b]!;
        }
        // 波形写入快照。
        frame.wave.set(wave);
        // 发布（整份替换）。
        this.published = frame;
        // 通知监听者（若有）。
        if (this.onPublish !== null) {
            this.onPublish(frame);
        }
    }
}
