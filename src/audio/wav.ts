// =============================================================================
//  src/audio/wav.ts
//
//  WAV 解码（纯 TS，同步）。
//
//  【为什么自己解析】原生的 `SDL_LoadWAV` 在 Web 不存在；浏览器自带的
//    `decodeAudioData` 是异步的，而 `wag.audio.load` 是同步调用（D12）。
//    第一版只接受固定格式：44100 Hz / 2 声道 / 16bit PCM。
//
//  【为什么固定格式】与原版一致：不做重采样，素材格式不符 ⇒ L3
//    （明确报错，不静默改格式）。
//
//  【解析什么】只走 RIFF/WAVE 的常规块：`fmt ` 与 `data`。其余块跳过。
//    PCM 的 `data` 里就是交错 s16（小端）。
// =============================================================================

/// 固定采样率（与原版一致）。
export const SAMPLE_RATE = 44100;

/// 固定声道数（与原版一致）。
export const CHANNELS = 2;

/// 解码结果。
export interface DecodedAudio {
    /// 交错 s16（L,R,L,R…）。
    samples: Int16Array;
    /// 采样帧数。
    frames: number;
    /// 声道数（恒为 2）。
    channels: number;
    /// 采样率（恒为 44100）。
    rate: number;
}

/// 读取一个小端 u16。
function readU16(bytes: Uint8Array, offset: number): number {
    // 低字节 + 高字节。
    return bytes[offset]! | (bytes[offset + 1]! << 8);
}

/// 读取一个小端 u32（返回无符号数）。
function readU32(bytes: Uint8Array, offset: number): number {
    // 逐字节拼，最后转无符号。
    return (bytes[offset]! |
        (bytes[offset + 1]! << 8) |
        (bytes[offset + 2]! << 16) |
        (bytes[offset + 3]! << 24)) >>> 0;
}

/// 读取一个四字符块标识。
function chunkId(bytes: Uint8Array, offset: number): string {
    // 四个 ASCII 字符。
    return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}

/// 解码 WAV 字节。
///
/// 【失败】抛 Error，消息是“WAV 格式不符（…）”或“WAV 解码失败：…”，
///   由调用方决定映射成 L3 的措辞（与原版一致：格式不符 ⇒ 边界校验）。
export function decodeWav(bytes: Uint8Array): DecodedAudio {
    // 至少要能放下 RIFF 头与 WAVE 标识。
    if (bytes.length < 12 || chunkId(bytes, 0) !== 'RIFF' || chunkId(bytes, 8) !== 'WAVE') {
        // 不是 RIFF/WAVE。
        throw new Error('WAV 解码失败：不是 RIFF/WAVE 文件');
    }
    // 块遍历游标（从 12 开始，跳过 RIFF 头）。
    let cursor = 12;
    // 找到的 fmt 参数。
    let audioFormat = 0;
    let channels = 0;
    let rate = 0;
    let bitsPerSample = 0;
    let dataOffset = -1;
    let dataLength = 0;
    // 逐块扫描。
    while (cursor + 8 <= bytes.length) {
        // 块标识与长度。
        const id = chunkId(bytes, cursor);
        const size = readU32(bytes, cursor + 4);
        // 块数据起点。
        const body = cursor + 8;
        // fmt 块：解析格式参数。
        if (id === 'fmt ' && body + 16 <= bytes.length) {
            // 格式码（1 = PCM）。
            audioFormat = readU16(bytes, body);
            // 声道数、采样率、位深。
            channels = readU16(bytes, body + 2);
            rate = readU32(bytes, body + 4);
            bitsPerSample = readU16(bytes, body + 14);
        } else if (id === 'data') {
            // data 块：记下偏移与长度（长度可能被截断，用实际可用字节）。
            dataOffset = body;
            dataLength = Math.min(size, bytes.length - body);
        }
        // 游标推进（块长按偶数字节对齐）。
        cursor = body + size + (size & 1);
        // 已找到需要的两个块：可以停了。
        if (dataOffset >= 0 && audioFormat !== 0) {
            break;
        }
    }
    // 缺少 fmt 或 data：报错。
    if (audioFormat === 0 || dataOffset < 0) {
        // 没有 fmt 或 data 块。
        throw new Error('WAV 解码失败：缺少 fmt 或 data 块');
    }
    // 只接受 PCM。
    if (audioFormat !== 1) {
        // 非 PCM（例如 IEEE float）。
        throw new Error(`WAV 格式不符（format=0x${audioFormat.toString(16)}）`);
    }
    // 只接受 16bit。
    if (bitsPerSample !== 16) {
        // 位深不符。
        throw new Error(`WAV 格式不符（bits=${bitsPerSample}）`);
    }
    // 只接受 44100 Hz / 2 声道。
    if (rate !== SAMPLE_RATE || channels !== CHANNELS) {
        // 格式不符。
        throw new Error(`WAV 格式不符（channels=${channels} rate=${rate}）`);
    }
    // data 的字节数必须是 4 的倍数（2 声道 × 2 字节）。
    if (dataLength % 4 !== 0) {
        // 截断的 data 块。
        throw new Error('WAV 解码失败：data 块长度不是帧大小的整数倍');
    }
    // 帧数。
    const frames = dataLength / 4;
    // 复制到独立的 Int16Array（小端）。
    const samples = new Int16Array(frames * CHANNELS);
    // 逐样本读（用 DataView 保证小端）。
    const view = new DataView(bytes.buffer, bytes.byteOffset + dataOffset, dataLength);
    // 写入。
    for (let i = 0; i < samples.length; i++) {
        // 小端 s16。
        samples[i] = view.getInt16(i * 2, true);
    }
    // 返回。
    return { samples, frames, channels: CHANNELS, rate: SAMPLE_RATE };
}
