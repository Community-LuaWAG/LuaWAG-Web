// =============================================================================
//  src/image/image-decoder.ts
//
//  同步图片解码（stb_image 的独立 WASM 模块）。
//
//  【为什么不用浏览器解码】`createImageBitmap` / `Image` 都是异步的，
//    而 `wag.image.load_from_file` 在 Lua 里是同步调用（D12）。stb_image 编成
//    独立 WASM 后，JS 侧用 `_malloc` / `_img_decode_rgba` 同步解出 RGBA8。
//
//  【初始化时机】WASM 实例的加载是异步的。boot() 是 async（D12 允许），
//    所以启动时 await `ImageDecoder.create(url)`，此后 `decode()` 同步。
//
//  【输出】RGBA8（4 字节/像素，自上而下）；宽高从解码结果读取。
// =============================================================================

/// stb_image 模块工厂（Emscripten ES6 默认导出）。
type ImageModuleFactory = (options?: Record<string, unknown>) => Promise<ImageModule>;

/// 我们用到的 stb_image 模块成员。
interface ImageModule {
    /// 8 位堆视图（解码后从 WASM 堆拷出像素）。
    HEAPU8: Uint8Array;
    /// 32 位堆视图（读探测出的宽高）。
    HEAP32: Int32Array;
    /// 分配字节。
    _malloc(size: number): number;
    /// 释放字节。
    _free(ptr: number): void;
    /// 探测宽高与通道数。
    _img_probe(data: number, len: number, w: number, h: number, comp: number): number;
    /// 解码为 RGBA8，返回缓冲指针（0 = 失败）。
    _img_decode_rgba(data: number, len: number, w: number, h: number): number;
    /// 释放解码出的像素缓冲。
    _img_free(pixels: number): void;
    /// 最近一次失败原因（C 字符串指针）。
    _img_last_error(): number;
    /// 把 C 字符串转成 JS 字符串。
    UTF8ToString(ptr: number): string;
}

/// 解码结果。
export interface DecodedImage {
    /// 宽（像素）。
    width: number;
    /// 高（像素）。
    height: number;
    /// RGBA8 像素（自上而下，4 字节/像素）。
    pixels: Uint8Array;
}

/// 同步图片解码器。
export class ImageDecoder {
    /// 已初始化的 WASM 模块。
    private readonly mod: ImageModule;

    /// 构造（私有：用 create 异步初始化）。
    private constructor(mod: ImageModule) {
        // 保存模块。
        this.mod = mod;
    }

    /// 异步初始化：加载并实例化解码器 WASM。
    ///
    /// 【在启动序列里 await】之后所有 decode 调用都是同步的。
    static async create(moduleUrl: string): Promise<ImageDecoder> {
        // 动态导入模块工厂（Vite 会把它当 ES 模块处理）。
        const factory = (await import(/* @vite-ignore */ moduleUrl)) as { default: ImageModuleFactory };
        // 实例化（SINGLE_FILE：WASM 内嵌在模块里，不再请求 .wasm）。
        const mod = await factory.default({});
        // 包装。
        return new ImageDecoder(mod);
    }

    /// 同步解码一张图片。
    ///
    /// 【失败】抛 Error：格式不认识 / 文件损坏（调用方映射成 L3 的措辞）。
    decode(bytes: Uint8Array): DecodedImage {
        // 模块。
        const m = this.mod;
        // 分配输入缓冲区。
        const inPtr = m._malloc(Math.max(1, bytes.length));
        // 宽、高两个输出槽。
        const wPtr = m._malloc(4);
        const hPtr = m._malloc(4);
        // 解码出的像素缓冲指针（初始 0）。
        let pixelsPtr = 0;
        try {
            // 拷贝输入字节（必须放在分配之后，堆可能已增长）。
            m.HEAPU8.set(bytes, inPtr);
            // 先探测：坏图在解码前就报错，错误信息更明确。
            const probeRc = m._img_probe(inPtr, bytes.length, wPtr, hPtr, 0);
            // 探测失败：取 stb 的失败原因。
            if (probeRc !== 0) {
                throw new Error(`图片打不开（${m.UTF8ToString(m._img_last_error())}）`);
            }
            // 解码为 RGBA8。
            pixelsPtr = m._img_decode_rgba(inPtr, bytes.length, wPtr, hPtr);
            // 解码失败：取 stb 的失败原因。
            if (pixelsPtr === 0) {
                throw new Error(`图片解码失败（${m.UTF8ToString(m._img_last_error())}）`);
            }
            // 读宽高。
            const width = m.HEAP32[wPtr >> 2]!;
            const height = m.HEAP32[hPtr >> 2]!;
            // 尺寸必须为正（stb 成功时保证，这里再确认一次）。
            if (!(width > 0) || !(height > 0)) {
                throw new Error(`图片尺寸无效（${width}x${height}）`);
            }
            // 从 WASM 堆拷出像素（RGBA8，4 字节/像素）。
            const pixels = new Uint8Array(width * height * 4);
            // 注意：解码可能触发堆增长，必须在解码之后再取 HEAPU8。
            pixels.set(m.HEAPU8.subarray(pixelsPtr, pixelsPtr + pixels.length));
            // 返回。
            return { width, height, pixels };
        } finally {
            // 释放解码出的像素缓冲。
            if (pixelsPtr !== 0) {
                m._img_free(pixelsPtr);
            }
            // 释放输入与输出槽。
            m._free(inPtr);
            m._free(wPtr);
            m._free(hPtr);
        }
    }
}
