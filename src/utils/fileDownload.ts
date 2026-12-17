import { invoke } from '@tauri-apps/api/core'
import { isTauri } from './environment.ts'

/**
 * 文件 / 图片下载共用工具：
 * - 文件名 / 扩展名归一：getImageExtension / ensureFileExtension
 * - WebView 下载兜底判定：shouldUseWebDownloadFallbackForUserAgent
 * - 落盘 / 触发下载：saveBlob
 *   - Tauri（桌面 + Android）：统一走 write_download_chunk 4MB 分块落盘至系统 Download 目录
 *   - 浏览器：创建 <a download> 锚点触发；iOS/Android WebView 退回 location.href
 *   返回落盘的目标描述（path），供调用方做 toast 提示。
 */

/** MIME → 图片扩展名。image/jpeg 归一为 jpg；非图片或无法解析返回 bin。 */
export const getImageExtension = (mimeType: string) => {
    if (mimeType === 'image/jpeg') return 'jpg'

    if (mimeType.startsWith('image/')) {
        const subtype = mimeType.slice('image/'.length).split(';', 1)[0].trim().toLowerCase()
        const normalizedSubtype = subtype.split('+', 1)[0]

        if (/^[a-z0-9.-]+$/i.test(normalizedSubtype) && normalizedSubtype.length > 0) {
            return normalizedSubtype
        }
    }

    return 'bin'
}

/** 音视频 MIME → 扩展名特判表：subtype 与文件扩展名不一致的（audio/mpeg 实为 .mp3）
 *  在此归一；其余直接用 subtype（wav/ogg/flac/webm…）。非 AVMIME 返回 bin。 */
const AV_MIME_EXT: Record<string, string> = {
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/aac': 'aac',
    'audio/ogg': 'ogg',
    'audio/webm': 'weba',
    'video/quicktime': 'mov',
    'video/x-matroska': 'mkv',
    'video/3gpp': '3gp',
}

/** MIME → 媒体扩展名（图片沿用 getImageExtension；音视频走特判表 + subtype）。
 *  仅作 URL 末段无扩展名时的兑底命名；正常路径（/assets 媒体 URL 末段自带
 *  扩展名）不会走到这里。 */
export const getMediaExtension = (mimeType: string) => {
    if (mimeType.startsWith('image/')) return getImageExtension(mimeType)

    if (mimeType.startsWith('audio/') || mimeType.startsWith('video/')) {
        if (AV_MIME_EXT[mimeType]) return AV_MIME_EXT[mimeType]
        const subtype = mimeType.split('/', 2)[1]?.split(';', 1)[0].trim().toLowerCase() || ''
        if (/^[a-z0-9-]+$/i.test(subtype)) return subtype
    }

    return 'bin'
}

/** 文件名已带扩展名则原样返回，否则补上给定扩展名。 */
export const ensureFileExtension = (fileName: string, extension: string) => {
    return /\.[a-z0-9]+$/i.test(fileName) ? fileName : `${fileName}.${extension}`
}

/** iOS / Android WebView 下 <a download> 不可靠，需退回 location.href 兜底。 */
export const shouldUseWebDownloadFallbackForUserAgent = (userAgent: string) => {
    const isIOS = /iPad|iPhone|iPod/i.test(userAgent)
    const isAndroidWebView = /; wv\)/i.test(userAgent)

    return isIOS || isAndroidWebView
}

const shouldUseWebDownloadFallback = () => {
    if (typeof navigator === 'undefined') return false
    return shouldUseWebDownloadFallbackForUserAgent(navigator.userAgent || '')
}

const downloadBlobInBrowser = (blob: Blob, fileName: string) => {
    const url = window.URL.createObjectURL(blob)

    if (shouldUseWebDownloadFallback()) {
        window.location.href = url
        setTimeout(() => window.URL.revokeObjectURL(url), 30000)
        return
    }

    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    setTimeout(() => window.URL.revokeObjectURL(url), 5000)
}

/** Blob → 纯 base64 串（剥掉 data URL 的 data:*;base64, 前缀）。FileReader 原生异步转码，
 *  不占 JS 主线程；产物体积 4/3 原文，远小于 JSON 数字数组的 3-4 倍膨胀。 */
const blobToBase64 = (blob: Blob): Promise<string> =>
    new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
            const dataUrl = reader.result as string
            resolve(dataUrl.slice(dataUrl.indexOf(',') + 1))
        }
        reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'))
        reader.readAsDataURL(blob)
    })

/** 流式分块中转的单块大小：4MB 原始字节 → base64 后 ~5.3MB IPC 载荷。
 *  块太小（网络分片级 64KB）237MB 文件要发 ~3800 次 invoke，往返开销吃掉吞吐；
 *  块太大（整文件）就退回 OOM 老路。4MB ≈ 60 次 invoke，JS 堆峰值 ~13MB。 */
const STREAM_CHUNK_BYTES = 4 * 1024 * 1024

/** 为单次下载生成唯一传输 ID（仅含 [A-Za-z0-9_-]，长度 1..=64，供 Rust 侧写入
 *  `<safe_name>.<transferId>.part` 隔离并发同名下载）。 */
const createTransferId = () =>
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

/** 静默清理中断下载残留的 `.part` 文件，不掩盖原始下载异常。 */
const abortDownloadSilently = async (fileName: string, transferId: string) => {
    try {
        await invoke('abort_download', { fileName, transferId })
    } catch { /* 残片清理失败不阻断上层错误处理 */ }
}

/** 落盘 Blob，返回保存路径（供 toast）。
 *  Tauri（桌面 + Android）统一走自家 write_download_chunk 命令按 4MB 分块传 base64 写入
 *  `.part` 临时文件，全部完成后由 finalize_download 原子重命名并返回最终绝对路径（冲突自动顺延），
 *  异常中断则由 abort_download 静默清理残片；浏览器走 <a download> 锚点下载。 */
export async function saveBlob(blob: Blob, fileName: string): Promise<string> {
    if (isTauri()) {
        const transferId = createTransferId()
        try {
            if (blob.size === 0) {
                await invoke<string>('write_download_chunk', {
                    fileName,
                    transferId,
                    base64Data: '',
                    append: false,
                })
            } else {
                for (let offset = 0; offset < blob.size; offset += STREAM_CHUNK_BYTES) {
                    const slice = blob.slice(offset, offset + STREAM_CHUNK_BYTES)
                    await invoke<string>('write_download_chunk', {
                        fileName,
                        transferId,
                        base64Data: await blobToBase64(slice),
                        append: offset > 0,
                    })
                }
            }
            return await invoke<string>('finalize_download', { fileName, transferId })
        } catch (err) {
            await abortDownloadSilently(fileName, transferId)
            throw err
        }
    }
    downloadBlobInBrowser(blob, fileName)
    return fileName
}

/** 流式下载 URL 到系统下载目录（Tauri 走分块中转，浏览器退回锚点），返回落盘路径。
 *  替代「整文件 blob → base64 → 一次 invoke」的旧路：237MB debug APK 那种大文件
 *  旧路在 WebView 渲染进程堆峰值 ~3.7×文件大小（blob + base64 串 + IPC 序列化
 *  副本），Android 直接 OOM 崩溃；本路 fetch 流式读取、4MB 分块经
 *  write_download_chunk 逐块写入 `.part` 临时文件，完成后 finalize_download 原子落盘，
 *  失败时 abort_download 清理残片，内存峰值与文件大小无关。
 *  非 2xx 时解析服务端 JSON 错误消息，行为对齐 workspace-api.fetchDownload。 */
export async function saveUrlToSystemFile(
    url: string,
    headers: Record<string, string> | undefined,
    fileName: string,
): Promise<string> {
    const response = await fetch(url, { method: 'GET', headers })
    if (!response.ok) {
        let msg = `HTTP ${response.status}`
        try {
            const body = await response.json()
            if (body?.error) msg = body.error
        } catch { /* 二进制响应不是 JSON，忽略 */ }
        throw new Error(msg)
    }
    if (!isTauri()) {
        // 浏览器：整块 + <a download> 锚点（浏览器自带下载管理器，无 WebView 的堆约束）
        return saveBlob(await response.blob(), fileName)
    }
    const reader = response.body?.getReader()
    if (!reader) {
        throw new Error('Streaming response body is unavailable')
    }
    const transferId = createTransferId()
    let append = false
    let pending: Uint8Array[] = []
    let pendingBytes = 0
    const flush = async () => {
        const chunk = new Uint8Array(pendingBytes)
        let offset = 0
        for (const part of pending) {
            chunk.set(part, offset)
            offset += part.length
        }
        pending = []
        pendingBytes = 0
        await invoke<string>('write_download_chunk', {
            fileName,
            transferId,
            base64Data: await blobToBase64(new Blob([chunk])),
            append,
        })
        append = true
    }
    try {
        while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value || value.length === 0) continue
            pending.push(value)
            pendingBytes += value.length
            if (pendingBytes >= STREAM_CHUNK_BYTES) await flush()
        }
        // 空文件也要建出来：一次 append=false 的空块调用即截断建文件
        if (pendingBytes > 0 || !append) await flush()
        return await invoke<string>('finalize_download', { fileName, transferId })
    } catch (err) {
        await abortDownloadSilently(fileName, transferId)
        throw err
    }
}
