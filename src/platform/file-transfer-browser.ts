// =============================================================================
//  src/platform/file-transfer-browser.ts
//
//  浏览器文件宿主：`<a download>` 与 `<input type=file>`（D146–D152）。
//
//  【为什么单独一个文件】`FileTransfer` 是纯 TS、Node 可测；真正的 DOM 调用
//    收在这里，只有浏览器入口（main.ts）才引用它，Node 测试不碰 DOM。
//
//  【为什么用 <a download> + Blob】这是浏览器里不需要服务器、不需要存储层的
//    保存方式；位置与重名处理交给浏览器（D148）。
//
//  【为什么选择框用隐藏的 input】页面没有现成的文件输入控件；临时建一个、
//    触发 click、用完移除。取消走 `cancel` 事件（Chromium 113+ / Firefox 91+）；
//    没有该事件的老浏览器只能等用户选文件或关页面（D149 已注明不设超时）。
// =============================================================================

import type { FileHost, PickedFile } from './file-transfer';

/// 取消时的错误形态（`FileTransfer` 按 `{ type, message }` 归一化）。
function cancelError(): { type: string; message: string } {
    // 归一化器认识 type 字段。
    return { type: 'cancelled', message: '用户取消了文件选择' };
}

/// 浏览器文件宿主。
export class BrowserFileHost implements FileHost {
    /// 把字符串存成下载文件。
    download(name: string, content: string): void {
        // 新建文本 Blob（UTF-8）。
        const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
        // 生成对象 URL。
        const url = URL.createObjectURL(blob);
        // 新建临时链接。
        const a = document.createElement('a');
        // 建议文件名。
        a.download = name;
        // 指向对象 URL。
        a.href = url;
        // 隐藏（不占布局）。
        a.style.display = 'none';
        // 挂到 body（部分浏览器要求链接在文档里）。
        document.body.appendChild(a);
        // 触发下载。
        a.click();
        // 移除链接。
        a.remove();
        // 稍后释放对象 URL（立刻 revoke 在部分浏览器会取消下载）。
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    /// 打开文件选择框。
    pick(): Promise<PickedFile> {
        // 返回 Promise。
        return new Promise<PickedFile>((resolve, reject) => {
            // 新建隐藏的 input。
            const input = document.createElement('input');
            // 文件选择。
            input.type = 'file';
            // 只选一个（D146：一次一个文件）。
            input.multiple = false;
            // 隐藏。
            input.style.display = 'none';
            // 已完成标记（避免 change 与 cancel 双触发）。
            let settled = false;
            // 收尾：移除 input。
            const cleanup = (): void => {
                // 移除监听。
                input.removeEventListener('change', onChange);
                input.removeEventListener('cancel', onCancel);
                // 移除元素。
                input.remove();
            };
            // 选择完成。
            const onChange = (): void => {
                // 只处理一次。
                if (settled) {
                    return;
                }
                // 置标记。
                settled = true;
                // 取文件。
                const file = input.files?.[0];
                // 收尾。
                cleanup();
                // 没有文件（异常情况）：按取消处理。
                if (file === undefined) {
                    reject(cancelError());
                    return;
                }
                // 读文本（UTF-8）。
                file.text().then(
                    (content) => {
                        // 成功：返回文件名与内容。
                        resolve({ name: file.name, content });
                    },
                    (e: unknown) => {
                        // 读取失败：按 read_failed 归一化。
                        reject({ type: 'read_failed', message: e instanceof Error ? e.message : String(e) });
                    },
                );
            };
            // 取消。
            const onCancel = (): void => {
                // 只处理一次。
                if (settled) {
                    return;
                }
                // 置标记。
                settled = true;
                // 收尾。
                cleanup();
                // 按取消失败。
                reject(cancelError());
            };
            // 挂监听。
            input.addEventListener('change', onChange);
            input.addEventListener('cancel', onCancel);
            // 挂到 body（部分浏览器要求元素在文档里才能 click）。
            document.body.appendChild(input);
            // 打开选择框。
            input.click();
        });
    }
}
