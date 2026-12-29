/**
 * PDF.js 按需加载器：只在真正要内嵌渲染 PDF 时才动态 import。
 *
 * - pdf.js 核心库（legacy 构建）与 worker 是两个独立资源：本模块只被 PdfJsViewer（异步组件块）引用，
 *   所以不打开 PDF 的用户不会下载任何 pdf.js 字节
 * - 用 legacy 构建（而非默认的现代构建）：默认构建直接调用 Promise.try / Uint8Array.toBase64 等
 *   近两年的 Chromium API，更新滞后的安卓 System WebView 会在渲染路径上抛 TypeError；legacy 构建
 *   自带语法降级与这些 API 的兜底，体积只多约 12%
 * - worker 以 ?url 引入：Vite 把 pdf.worker.min.mjs 原样发成静态资源并返回 URL（哈希文件名，
 *   落在 /static 长缓存目录），不打包进 JS chunk，也不走 eval / importScripts 包装；pdf.js 5.x 起库内
 *   已无 new Function / eval 的编译快路径（旧的 isEvalSupported 选项随之移除）
 * - CMap / 标准字体 / ICC / wasm 由 vite 插件以带版本号的稳定路径发成静态资源（见 vite.config.ts
 *   的 pdfJsAssets），目录名取自其导出的 virtual:seed-pdfjs-assets，是路径的唯一权威源
 * - 运行期 URL 一律解析成绝对地址（absoluteUrl）：桌面打包从 seedui://localhost/（Windows 为
 *   http://seedui.localhost/）、安卓 WebView 从 http://tauri.localhost/ 或同源托管的 http://127.0.0.1:端口/、
 *   Web 端从站点 origin 加载，裸的 /static/... 根相对路径只在 http(s) 下可靠
 * - 资源由谁取按协议判定（workerFetchSupported）：http(s) 下 worker 自己 fetch（ICC 色彩管理、JBig2 / JPEG2000
 *   的 wasm 解码都在 worker 内走这条路）；自定义协议下 worker 内 fetch 不可靠，改由主线程代取再转交 worker。
 *   pdf.js 5.x 在 useWorkerFetch=false 时会连带不启用 ICC（qcms wasm 只走 worker fetch），所以不能一刀切关掉
 */
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
import { assetPath } from 'virtual:seed-pdfjs-assets'

/** pdf.js 公共 API（类型取自主入口声明）。 */
export type PdfJs = typeof import('pdfjs-dist')

export interface PdfJsRuntime {
    pdfjs: PdfJs
    /** 以字节打开文档。data 会被 pdf.js 转移（detach）给 worker，调用方不要复用该缓冲区。 */
    openDocument: (data: ArrayBuffer) => ReturnType<PdfJs['getDocument']>
}

let runtimePromise: Promise<PdfJsRuntime> | null = null

/** 把构建期给出的站内路径解析为绝对 URL。以 document.baseURI 为基准而不是 import.meta.url：workerUrl / assetPath
 *  与 Vite BASE_URL 同基准（相对应用根），而 import.meta.url 指向 /static/ 下的本 chunk。WHATWG URL 解析对
 *  seedui://localhost/index.html 这类带主机的自定义协议同样成立，根相对路径在该协议下也能得到可请求的绝对地址。 */
function absoluteUrl(path: string): string {
    return new URL(path, document.baseURI).href
}

/** 仅 http(s) 让 worker 自己取资源；其它协议（桌面 seedui://）由主线程代取。非法 URL 视为不支持。 */
function workerFetchSupported(baseUrl: string): boolean {
    try {
        return /^https?:$/.test(new URL(baseUrl).protocol)
    } catch {
        return false
    }
}

/** 加载 pdf.js 并配置 worker 与运行期资源；失败时清空缓存，下次打开 PDF 可重试。 */
export function loadPdfJs(): Promise<PdfJsRuntime> {
    return (runtimePromise ??= import('pdfjs-dist/legacy/build/pdf.min.mjs').then((pdfjs): PdfJsRuntime => {
        pdfjs.GlobalWorkerOptions.workerSrc = absoluteUrl(workerUrl)
        const base = absoluteUrl(`${import.meta.env.BASE_URL}${assetPath}`)
        const useWorkerFetch = workerFetchSupported(base)
        return {
            pdfjs,
            openDocument: data => pdfjs.getDocument({
                data,
                // 各目录 URL 必须以 / 结尾（pdf.js 的硬性约定），运行期按「目录 + 文件名」逐个请求
                cMapUrl: `${base}cmaps/`,
                cMapPacked: true,
                standardFontDataUrl: `${base}standard_fonts/`,
                iccUrl: `${base}iccs/`,
                wasmUrl: `${base}wasm/`,
                // http(s)：worker 内 fetch（ICC / wasm 可用）；自定义协议：主线程取回 CMap / 字体 / wasm 再转交 worker
                useWorkerFetch,
            }),
        }
    }).catch((error: unknown) => {
        runtimePromise = null
        throw error
    }))
}
