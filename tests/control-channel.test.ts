// =============================================================================
//  tests/control-channel.test.ts
//
//  控制通道的单元测试（D117–D121）。
//
//  【测试什么】
//    · 通道默认关闭：take 恒 null、publish 无操作、一个字节也不读写
//    · tail 语义：启动时跳过已有内容；只消费完整行；文件变小则从头读
//    · 协议额度：每帧最多 8 条、单行 512 B、整份 4 KB、队列 512 条
//    · publish：同键覆盖、保持首次顺序；state.json 1 Hz 节流与格式
//    · looksNumeric：数字形态不加引号、尾部空白算非数字
// =============================================================================

import { describe, expect, it } from 'vitest';
import { ControlChannel, looksNumeric } from '../src/control/control';
import type { ControlFs } from '../src/control/control';

/// 内存文件系统（记录调用次数，便于断言“关闭时零 IO”）。
class FakeFs implements ControlFs {
    /// 路径 → 内容字节。
    public files = new Map<string, Uint8Array>();
    /// 读次数。
    public reads = 0;
    /// 写次数。
    public writes = 0;
    /// stat 次数。
    public stats = 0;
    /// mkdir 次数。
    public mkdirs = 0;

    readBytes(path: string): Uint8Array {
        this.reads++;
        const f = this.files.get(path);
        if (f === undefined) {
            throw new Error('No such file or directory');
        }
        return f;
    }

    writeText(path: string, text: string): void {
        this.writes++;
        this.files.set(path, new TextEncoder().encode(text));
    }

    sizeOf(path: string): number | null {
        this.stats++;
        const f = this.files.get(path);
        return f === undefined ? null : f.length;
    }

    mkdir(path: string): void {
        this.mkdirs++;
        // 已存在抛错（与 MEMFS 同型；通道会吞掉）。
        if (path === '/game/debug' && this.files.has('/game/debug/state.json')) {
            throw new Error('File exists');
        }
    }

    /// 写一个文本文件（测试用，不算 IO 次数）。
    put(path: string, text: string): void {
        this.files.set(path, new TextEncoder().encode(text));
    }

    /// 读回文本（测试用，不算 IO 次数）。
    text(path: string): string | undefined {
        const f = this.files.get(path);
        return f === undefined ? undefined : new TextDecoder().decode(f);
    }
}

/// 建一个开启的通道（命令文件先不存在，偏移为 0）。
function makeChannel(fs: FakeFs, startNode = ''): ControlChannel {
    const ch = new ControlChannel(fs, () => {}, () => {});
    ch.configure('/game/control', startNode, '/game');
    return ch;
}

describe('control channel: disabled by default', () => {
    it('does no IO and take is always null when disabled', () => {
        // 关闭：目录传空串。
        const fs = new FakeFs();
        const ch = new ControlChannel(fs, () => {}, () => {});
        ch.configure('', 'forest_01', '/game');
        // 不开启。
        expect(ch.isEnabled()).toBe(false);
        // start_node 仍然可读（与开关无关）。
        expect(ch.startNodeValue()).toBe('forest_01');
        // poll / take / publish / flush 都不碰文件系统。
        ch.poll();
        expect(ch.take()).toBeNull();
        ch.publish('node', 'forest_01');
        ch.flushState(100);
        // 零 IO。
        expect(fs.stats).toBe(0);
        expect(fs.reads).toBe(0);
        expect(fs.writes).toBe(0);
        expect(fs.mkdirs).toBe(0);
        // 没写出任何文本。
        expect(ch.lastStateTextValue()).toBeNull();
    });
});

describe('control channel: tail parsing', () => {
    it('parses verb/arg split at the first space and ignores comments and blanks', () => {
        // 建通道（文件不存在 ⇒ 偏移 0）。
        const fs = new FakeFs();
        const ch = makeChannel(fs);
        // 写命令文件：注释、空行、带空格参数、无参数、首尾空白。
        fs.put('/game/control/command.txt', '# 注释\n\njump forest 01\n  quit  \nnoarg\n');
        // 收命令。
        ch.poll();
        // 逐条取。
        expect(ch.take()).toEqual({ verb: 'jump', arg: 'forest 01' });
        expect(ch.take()).toEqual({ verb: 'quit', arg: '' });
        expect(ch.take()).toEqual({ verb: 'noarg', arg: '' });
        // 取完为空。
        expect(ch.take()).toBeNull();
    });

    it('skips the history at startup and only reads appended lines', () => {
        // 先写历史命令。
        const fs = new FakeFs();
        fs.put('/game/control/command.txt', 'old 1\nold 2\n');
        // 建通道：偏移推到文件末尾。
        const ch = makeChannel(fs);
        // 历史不读。
        ch.poll();
        expect(ch.take()).toBeNull();
        // 追加一条。
        fs.put('/game/control/command.txt', 'old 1\nold 2\nnew 3\n');
        // 只读到新的。
        ch.poll();
        expect(ch.take()).toEqual({ verb: 'new', arg: '3' });
        expect(ch.take()).toBeNull();
    });

    it('does not consume a trailing half line until the newline arrives', () => {
        // 建通道。
        const fs = new FakeFs();
        const ch = makeChannel(fs);
        // 写两行：第二行没有换行。
        fs.put('/game/control/command.txt', 'jump a\njump b');
        // 只取到第一行。
        ch.poll();
        expect(ch.take()).toEqual({ verb: 'jump', arg: 'a' });
        expect(ch.take()).toBeNull();
        // 补上换行。
        fs.put('/game/control/command.txt', 'jump a\njump b\n');
        // 第二行到达。
        ch.poll();
        expect(ch.take()).toEqual({ verb: 'jump', arg: 'b' });
    });

    it('rereads from the start when the file shrinks', () => {
        // 建通道。
        const fs = new FakeFs();
        const ch = makeChannel(fs);
        // 写两条并取走。
        fs.put('/game/control/command.txt', 'one 1\ntwo 2\n');
        ch.poll();
        expect(ch.take()).toEqual({ verb: 'one', arg: '1' });
        expect(ch.take()).toEqual({ verb: 'two', arg: '2' });
        // 重写成更短的内容（模拟控制台清空 / 重写）。
        fs.put('/game/control/command.txt', 'three 3\n');
        // 偏移归零重读。
        ch.poll();
        expect(ch.take()).toEqual({ verb: 'three', arg: '3' });
    });

    it('limits to 8 commands per frame and keeps the rest for the next frame', () => {
        // 建通道。
        const fs = new FakeFs();
        const ch = makeChannel(fs);
        // 写 10 条。
        let text = '';
        for (let i = 1; i <= 10; i++) {
            text += `cmd ${i}\n`;
        }
        fs.put('/game/control/command.txt', text);
        // 第一帧：最多 8 条。
        ch.poll();
        const first: string[] = [];
        for (let i = 0; i < 10; i++) {
            const c = ch.take();
            if (c !== null) {
                first.push(`${c.verb} ${c.arg}`);
            }
        }
        expect(first.length).toBe(8);
        expect(first[7]).toBe('cmd 8');
        // 第二帧：重置计数，剩 2 条。
        ch.poll();
        expect(ch.take()).toEqual({ verb: 'cmd', arg: '9' });
        expect(ch.take()).toEqual({ verb: 'cmd', arg: '10' });
        expect(ch.take()).toBeNull();
    });

    it('ignores the whole file over 4 KB and warns once', () => {
        // 收集日志。
        const logs: string[] = [];
        const fs = new FakeFs();
        const ch = new ControlChannel(fs, (m) => logs.push(m), () => {});
        ch.configure('/game/control', '', '/game');
        // 写超过 4 KB 的文件（含一条合法命令）。
        fs.put('/game/control/command.txt', 'ok\n' + 'x'.repeat(4200));
        // 第一次 poll：整份不读 + 一条 L2。
        ch.poll();
        expect(ch.take()).toBeNull();
        expect(logs.length).toBe(1);
        expect(logs[0]).toContain('命令文件超过上限');
        // 第二次 poll：不重复报。
        ch.poll();
        expect(logs.length).toBe(1);
    });

    it('skips a line over 512 B and warns once, keeping other lines', () => {
        // 收集日志。
        const logs: string[] = [];
        const fs = new FakeFs();
        const ch = new ControlChannel(fs, (m) => logs.push(m), () => {});
        ch.configure('/game/control', '', '/game');
        // 一条超长行 + 一条正常行 + 另一条超长行。
        fs.put('/game/control/command.txt', 'x'.repeat(513) + '\nok 1\n' + 'y'.repeat(513) + '\n');
        // poll：只收 ok。
        ch.poll();
        expect(ch.take()).toEqual({ verb: 'ok', arg: '1' });
        expect(ch.take()).toBeNull();
        // 只报一次。
        expect(logs.length).toBe(1);
        expect(logs[0]).toContain('命令太长');
    });

    it('drops commands beyond the 512 queue limit and warns once', () => {
        // 收集日志。
        const logs: string[] = [];
        const fs = new FakeFs();
        const ch = new ControlChannel(fs, (m) => logs.push(m), () => {});
        ch.configure('/game/control', '', '/game');
        // 写 600 条。
        let text = '';
        for (let i = 0; i < 600; i++) {
            text += `c ${i}\n`;
        }
        fs.put('/game/control/command.txt', text);
        // poll：队列封顶 512。
        ch.poll();
        expect(ch.queueLength()).toBe(512);
        expect(logs.length).toBe(1);
        expect(logs[0]).toContain('命令队列已满');
    });
});

describe('control channel: publish and state.json', () => {
    it('overwrites the same key, keeps first-appearance order and throttles to 1 Hz', () => {
        // 建通道。
        const fs = new FakeFs();
        const ch = makeChannel(fs);
        // 发布两个键。
        ch.publish('node', 'forest_01');
        ch.publish('day', '3');
        // 同键覆盖：顺序不变。
        ch.publish('node', 'forest_02');
        // 1 Hz 节拍：第一次立即写。
        ch.flushState(100);
        const first = ch.lastStateTextValue();
        expect(first).toBe('{\n  "node": "forest_02",\n  "day": 3\n}\n');
        // 写入 MEMFS 的内容与返回值一致。
        expect(fs.text('/game/debug/state.json')).toBe(first);
        // 刚写完 0.5 秒：即使有新 publish 也不写。
        ch.publish('node', 'forest_03');
        ch.flushState(100.5);
        expect(ch.lastStateTextValue()).toBe(first);
        // 满 1 秒：写出新值。
        ch.flushState(101.0);
        expect(ch.lastStateTextValue()).toBe('{\n  "node": "forest_03",\n  "day": 3\n}\n');
    });

    it('does not write when nothing was published', () => {
        // 建通道。
        const fs = new FakeFs();
        const ch = makeChannel(fs);
        // 没 publish：flush 不写文件。
        ch.flushState(100);
        expect(fs.writes).toBe(0);
        expect(ch.lastStateTextValue()).toBeNull();
    });

    it('escapes JSON strings and leaves numeric-looking values unquoted', () => {
        // 建通道。
        const fs = new FakeFs();
        const ch = makeChannel(fs);
        // 发布带引号 / 反斜杠 / 换行的字符串。
        ch.publish('s', 'a"b\\c\nd');
        // 数字形态。
        ch.publish('n', '42');
        // 浮点。
        ch.publish('f', '3.5');
        // 尾部带空格的“数字”按字符串处理。
        ch.publish('t', '42 ');
        // 写。
        ch.flushState(100);
        // 检查内容。
        expect(ch.lastStateTextValue()).toBe('{\n  "s": "a\\"b\\\\c\\nd",\n  "n": 42,\n  "f": 3.5,\n  "t": "42 "\n}\n');
    });
});

describe('looksNumeric', () => {
    it('matches the native looks_numeric rules', () => {
        // 数字。
        expect(looksNumeric('42')).toBe(true);
        expect(looksNumeric('3.5')).toBe(true);
        expect(looksNumeric('-1e3')).toBe(true);
        // 空串与空白。
        expect(looksNumeric('')).toBe(false);
        expect(looksNumeric(' ')).toBe(false);
        expect(looksNumeric('42 ')).toBe(false);
        // 非数字。
        expect(looksNumeric('forest_01')).toBe(false);
        expect(looksNumeric('NaN')).toBe(false);
        expect(looksNumeric('Infinity')).toBe(false);
    });
});
