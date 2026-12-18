import { computed, ref } from 'vue'
import { ensureFileExtension, getImageExtension, getMediaExtension, saveBlob, saveUrlToSystemFile } from '../utils/fileDownload.ts'
import { useToast } from './useToast.ts'
import { isMobile, isTauri } from '../utils/environment.ts'
import { mediaKindFromPath } from '../utils/media-kind.ts'

// ==================== Image Lightbox State ====================

const isMobileDevice = isMobile()

/** 兑底命名的同一毫秒并发防重：同秒双击两个无扩展名 URL 会重名互相覆写，加自增序号 */
let fallbackNameSeq = 0
const nextFallbackStamp = () => `${Date.now()}-${++fallbackNameSeq}`

const lightboxOpen = ref(false)
const lightboxSrc = ref('')
const sessionImageSources = ref<string[]>([])
const lightboxSources = ref<string[]>([])
const lightboxIndex = ref(-1)
const canNavigateLightbox = computed(() => lightboxSources.value.length > 1)

const imgScale = ref(1)
const imgTranslateX = ref(0)
const imgTranslateY = ref(0)
const isDragging = ref(false)

// Zoom & Pan state variables
let lastDistance = 0
let lastX = 0
let lastY = 0
let lastTap = 0
// Mobile Safari / Chromium may emit a synthetic dblclick right after a touch double tap.
// Track the touch-driven zoom time so we can ignore that follow-up event without affecting desktop dblclick.
let lastTouchDoubleTapAt = 0
const isMouseDragging = ref(false)
let lastMouseX = 0
let lastMouseY = 0
let pendingTranslateX = 0
let pendingTranslateY = 0
let dragRafId: number | null = null

const cancelDragRaf = () => {
    if (dragRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(dragRafId)
    }
    dragRafId = null
}

const flushDragTranslate = () => {
    dragRafId = null
    imgTranslateX.value = pendingTranslateX
    imgTranslateY.value = pendingTranslateY
}

const queueDragTranslate = (dx: number, dy: number) => {
    if (dragRafId === null) {
        pendingTranslateX = imgTranslateX.value
        pendingTranslateY = imgTranslateY.value
    }
    pendingTranslateX += dx
    pendingTranslateY += dy
    if (typeof requestAnimationFrame !== 'function') {
        flushDragTranslate()
        return
    }
    if (dragRafId === null) {
        dragRafId = requestAnimationFrame(flushDragTranslate)
    }
}

const resetZoomState = () => {
    cancelDragRaf()
    pendingTranslateX = 0
    pendingTranslateY = 0
    imgScale.value = 1
    imgTranslateX.value = 0
    imgTranslateY.value = 0
    isDragging.value = false
    isMouseDragging.value = false
}

const toggleZoom = () => {
    if (imgScale.value > 1) {
        resetZoomState()
    } else {
        imgScale.value = 2.5
    }
}

const setLightboxSources = (sources: string[]) => {
    sessionImageSources.value = Array.from(new Set(sources.filter(Boolean)))

    if (!lightboxOpen.value) return

    const currentIndex = sessionImageSources.value.indexOf(lightboxSrc.value)
    if (currentIndex >= 0) {
        lightboxSources.value = sessionImageSources.value
        lightboxIndex.value = currentIndex
    }
}

const openLightbox = (src: string) => {
    resetZoomState()

    const sessionIndex = sessionImageSources.value.indexOf(src)
    lightboxSources.value = sessionIndex >= 0
        ? sessionImageSources.value
        : [src]
    lightboxIndex.value = sessionIndex >= 0 ? sessionIndex : 0
    lightboxSrc.value = src
    lightboxOpen.value = true
}

const switchLightboxImage = (offset: -1 | 1) => {
    if (!canNavigateLightbox.value) return

    const imageCount = lightboxSources.value.length
    const nextIndex = (lightboxIndex.value + offset + imageCount) % imageCount
    lightboxIndex.value = nextIndex
    lightboxSrc.value = lightboxSources.value[nextIndex]
    resetZoomState()
}

const showPreviousImage = () => switchLightboxImage(-1)
const showNextImage = () => switchLightboxImage(1)

const handleLightboxKeydown = (event: KeyboardEvent) => {
    if (!lightboxOpen.value || !canNavigateLightbox.value) return

    if (event.key === 'ArrowLeft') {
        event.preventDefault()
        showPreviousImage()
    } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        showNextImage()
    }
}

const closeLightbox = () => {
    lightboxOpen.value = false
    lightboxSrc.value = ''
    lightboxSources.value = []
    lightboxIndex.value = -1
    resetZoomState()
}

// ==================== Image Share (Web Share API) ====================

/** 能力检测：桌面（WebView2/WKWebView/浏览器）有 Web Share API 就用它；
 *  Android WebView 不实现 navigator.share（iOS WKWebView 弱实现），
 *  移动 Tauri 走 sharekit 原生分享面板（按钮显示条件包含原生路径可用性）。 */
const canShareImage =
    (typeof navigator !== 'undefined' && typeof navigator.share === 'function') ||
    (isTauri() && isMobileDevice)

/** 从图片 src 提取底部展示与分享共用的文件名：http(s) 取 URL 路径末段；
 *  data URL 按 MIME 推扩展名，命名沿用 downloadImage 的 image-{timestamp} 规则。
 *  两处共用本函数，保证分享出去的名字与界面显示一致。纯函数，便于测试。 */
export const getLightboxImageName = (src: string): string => {
    if (/^https?:/i.test(src)) {
        try {
            const { pathname } = new URL(src)
            // 以 / 结尾指向目录而非文件，直接走兜底命名
            if (!pathname.endsWith('/')) {
                const lastSegment = decodeURIComponent(pathname.split('/').filter(Boolean).pop() || '')
                if (lastSegment) return lastSegment
            }
        } catch {
            // 非法 URL 落入下方兜底命名
        }
    }
    const mime = /^data:([^;,]+)/.exec(src)?.[1]
    const extension = mime && mime.startsWith('image/') ? getImageExtension(mime) : 'png'
    return `image-${nextFallbackStamp()}.${extension}`
}

const lightboxImageName = computed(() => getLightboxImageName(lightboxSrc.value))

/** 下载媒体文件名：http(s) 取 URL 路径末段（带扩展名直接用，与后端 /assets 唯一
 *  命名 sound-{timestamp}-{uuid}.mp3 对齐）；末段无扩展名或非 http URL 时按 MIME
 *  推展名 + 前缀兑底。与 getLightboxImageName 同款结构，供 downloadMedia 使用。
 *  末段在返回前剥离路径分隔符：URL 解码后可能是 a%2F..%2F..%2Fx.mp3 这类注入形态，
 *  直接用作文件名会被 API 写入 Download 目录时展开成路径穿越（同 shareImageNative
 *  落盘名的同款处理）。纯函数，便于测试。 */
export const getMediaFileName = (src: string, mimeType: string, fallbackPrefix = 'media'): string => {
    if (/^https?:/i.test(src)) {
        try {
            const { pathname } = new URL(src)
            if (!pathname.endsWith('/')) {
                const lastSegment = decodeURIComponent(pathname.split('/').filter(Boolean).pop() || '')
                if (/\.[a-z0-9]+$/i.test(lastSegment)) return lastSegment.replace(/[\\/]+/g, '_')
            }
        } catch {
            // 非法 URL 落入下方兑底命名
        }
    }
    return `${fallbackPrefix}-${nextFallbackStamp()}.${getMediaExtension(mimeType)}`
}

/** Tauri 移动端原生分享：仅处理 data URL（base64 嵌入图，没有 URL 可分享，只能发文件）。
 *  落盘走自家命令 write_share_cache_file（app_cache_dir 的 share/ 子目录）：fs 插件 scope 的
 *  $CACHE 在 Android 解析到外部缓存（getExternalCacheDir），与 app_cache_dir（内部
 *  getCacheDir）是两个目录，写必 forbidden path，自家命令不经插件权限面；且必须写
 *  子目录——sharekit 会把源文件拷到 cacheDir 根同名临时文件，同名同目录先 truncate
 *  源再自拷贝，分享 0 字节空图。http 图不走这里：上层直接 shareText(src) 分享链接，
 *  零 IO 零等待，浏览器/聊天目标拿到的都是 URL。返回的绝对路径拼规范 file:// URL，
 *  兼容 iOS URL(string:) 与 Android Uri.parse。 */
const shareImageNative = async (src: string) => {
    const { shareFile } = await import('@choochmeque/tauri-plugin-sharekit-api')
    const { invoke } = await import('@tauri-apps/api/core')

    // (?:;[^;,]*)* 兼容中间参数（如 data:image/png;charset=utf-8;base64,...）
    const match = /^data:([^;,]*)(?:;[^;,]*)*;base64,(.*)$/s.exec(src)
    if (!match) throw new Error('Non-base64 data URL is not supported')
    const mimeType = match[1] || 'image/png'
    const base64Data = match[2]

    // 展示名与分享名共用同一来源（见 getLightboxImageName）；落盘名剥离分隔符防路径穿越
    const displayName = src === lightboxSrc.value ? lightboxImageName.value : getLightboxImageName(src)
    const fileName = displayName.replace(/[\\/]+/g, '_')
    const filePath = await invoke<string>('write_share_cache_file', { fileName, base64Data })
    // file:// URL 按段百分号编码：裸空格/# 会截断 iOS URL(string:) 与 Android Uri.parse 的路径
    const fileUrl = 'file://' + filePath.split('/').map(encodeURIComponent).join('/')
    await shareFile(fileUrl, { mimeType, title: fileName })
}

const shareImage = async (src: string) => {
    const toast = useToast()
    // 注意需带 index.ts：本函数会被 node 单测直接执行，node ESM 不支持目录导入（Vite 两者皆可）
    const { i18n } = await import('../i18n/index.ts')
    const _t = (key: string, named?: Record<string, unknown>) => named ? i18n.global.t(key, named) : i18n.global.t(key)

    try {
        if (isTauri() && isMobileDevice) {
            // http 图直接分享 URL 链接：零 IO 零等待，浏览器/聊天目标拿到的都是链接；
            // 仅 base64 嵌入图（没有 URL 可言）才落盘走文件分享
            if (/^https?:/i.test(src)) {
                const { shareText } = await import('@choochmeque/tauri-plugin-sharekit-api')
                await shareText(src)
                return
            }
            await shareImageNative(src)
            return
        }

        if (/^https?:/i.test(src)) {
            await navigator.share({ url: src })
            return
        }

        const response = await fetch(src)
        const blob = await response.blob()
        // 展示名（computed 随 src 缓存）与分享名共用，避免兜底命名两次 Date.now() 不一致
        const fileName = src === lightboxSrc.value ? lightboxImageName.value : getLightboxImageName(src)
        const file = new File([blob], fileName, { type: blob.type })
        // canShare({ files }) 复检：部分 WebView 只支持 share() 文本/链接，不支持文件分享
        if (!navigator.canShare?.({ files: [file] })) {
            throw new Error('File sharing is not supported in this context')
        }
        await navigator.share({ files: [file] })
    } catch (error) {
        // 用户在系统分享面板主动取消不算失败，不打错误 toast
        // （Web Share 抛 AbortError；sharekit 原生端 Android/iOS 均 reject "Share cancelled" 字符串）
        if (error instanceof DOMException && error.name === 'AbortError') return
        const message = error instanceof Error ? error.message : String(error)
        if (/share cancelled/i.test(message)) {
            console.info('[lightbox] share cancelled by user')
            return
        }
        console.error('Share image failed:', error)
        // 安卓 WebView 的 console 不进 logcat，走 plugin-log 落系统日志便于真机排查
        try {
            const { error: logError } = await import('@tauri-apps/plugin-log')
            await logError(`[lightbox] share failed: ${message}`)
        } catch { /* log 插件不可用时忽略（纯 Web 环境） */ }
        // 失败详情随 toast 透出：原生链路（fetch/写盘/插件 invoke）任一环失败都靠它定位
        toast.error(_t('chat.shareImageFailed', { detail: message }))
    }
}

const getDistance = (touches: TouchList) => {
    const dx = touches[0].clientX - touches[1].clientX
    const dy = touches[0].clientY - touches[1].clientY
    return Math.sqrt(dx * dx + dy * dy)
}

const handleTouchStart = (e: TouchEvent) => {
    if (e.touches.length === 2) {
        lastDistance = getDistance(e.touches)
    } else if (e.touches.length === 1) {
        isDragging.value = true
        lastX = e.touches[0].clientX
        lastY = e.touches[0].clientY
    }
}

const handleTouchMove = (e: TouchEvent) => {
    if (e.touches.length === 2) {
        const currentDistance = getDistance(e.touches)
        if (lastDistance > 0 && currentDistance > 0) {
            const scaleChange = currentDistance / lastDistance
            imgScale.value = Math.min(Math.max(1, imgScale.value * scaleChange), 5)
        }
        lastDistance = currentDistance
    } else if (e.touches.length === 1 && isDragging.value && imgScale.value > 1) {
        const currentX = e.touches[0].clientX
        const currentY = e.touches[0].clientY
        queueDragTranslate(currentX - lastX, currentY - lastY)
        lastX = currentX
        lastY = currentY
    }
}

const handleTouchEnd = (e: TouchEvent) => {
    if (e.touches.length < 2) {
        lastDistance = 0
    }
    if (e.touches.length === 0) {
        if (dragRafId !== null) {
            cancelDragRaf()
            flushDragTranslate()
        }
        isDragging.value = false
        if (imgScale.value <= 1) {
            resetZoomState()
        }

        // Handle double tap
        const currentTime = Date.now()
        const tapLength = currentTime - lastTap
        if (tapLength < 300 && tapLength > 0) {
            toggleZoom()
            lastTouchDoubleTapAt = currentTime
        }
        lastTap = currentTime
    }
}

const handleWheel = (e: WheelEvent) => {
    e.preventDefault()
    const zoomIntensity = 0.1
    let newScale = imgScale.value + (e.deltaY < 0 ? zoomIntensity : -zoomIntensity)
    imgScale.value = Math.min(Math.max(1, newScale), 5)
    if (imgScale.value <= 1) {
        resetZoomState()
    }
}

const handleImageDblClick = (e: Event) => {
    e.stopPropagation()

    // Ignore the synthetic dblclick some mobile browsers dispatch immediately
    // after touch-based double tap, otherwise the zoom toggles twice and flickers.
    if (Date.now() - lastTouchDoubleTapAt < 350) {
        return
    }

    toggleZoom()
}

const handleMouseDown = (e: MouseEvent) => {
    e.stopPropagation()
    if (imgScale.value > 1) {
        isMouseDragging.value = true
        lastMouseX = e.clientX
        lastMouseY = e.clientY
    }
}

const handleMouseMove = (e: MouseEvent) => {
    if (isMouseDragging.value && imgScale.value > 1) {
        e.preventDefault()
        const currentX = e.clientX
        const currentY = e.clientY
        queueDragTranslate(currentX - lastMouseX, currentY - lastMouseY)
        lastMouseX = currentX
        lastMouseY = currentY
    }
}

const handleMouseUp = (_e: MouseEvent) => {
    if (isMouseDragging.value) {
        if (dragRafId !== null) {
            cancelDragRaf()
            flushDragTranslate()
        }
        isMouseDragging.value = false
    }
}

const isAllowedDirectExtension = (fileName: string, mode: 'image' | 'media'): boolean => {
    if (!/[^.\s]\.[a-z0-9]+$/i.test(fileName)) return false
    const kind = mediaKindFromPath(fileName)
    return mode === 'image' ? kind === 'image' : kind !== null
}

/** 仅当 http(s) URL 末段自带白名单扩展名（或显式 defaultName 带白名单扩展名）时，可走流式直下
 *  saveUrlToSystemFile 跳过整文件 blob 驻堆；否则仍走 fetch → blob 按 MIME 推展名再 saveBlob。
 *  若调用方传了无扩展名 explicitName（如 'my-photo'），不跳过它改用 URL 末段覆盖，直接返回 null
 *  回退 blob 按真实 MIME 补全扩展名。 */
export const resolveDirectHttpFileName = (
    src: string,
    mode: 'image' | 'media' = 'media',
    explicitName?: string,
): string | null => {
    if (!/^https?:/i.test(src)) return null
    if (explicitName !== undefined) {
        const sanitized = explicitName.replace(/[\\/]+/g, '_')
        return isAllowedDirectExtension(sanitized, mode) ? sanitized : null
    }
    try {
        const { pathname } = new URL(src)
        if (!pathname.endsWith('/')) {
            const lastSegment = decodeURIComponent(pathname.split('/').filter(Boolean).pop() || '')
            const sanitized = lastSegment.replace(/[\\/]+/g, '_')
            if (isAllowedDirectExtension(sanitized, mode)) return sanitized
        }
    } catch { /* 非法 URL 回退 blob 路径 */ }
    return null
}

const isStreamingBodyUnavailableError = (error: unknown): boolean =>
    error instanceof Error && /Streaming response body is unavailable/i.test(error.message)

const downloadImage = async (src: string, defaultName?: string) => {
    const toast = useToast()
    const { i18n } = await import('../i18n')
    const _t = (key: string, named?: Record<string, unknown>) => named ? i18n.global.t(key, named) : i18n.global.t(key)
    if (activeDownloads.has(src)) {
        // 静默 no-op 会让用户以为点击无效；明确提示下载已在进行
        toast.info(_t('chat.downloadInProgress'))
        return
    }
    activeDownloads.add(src)

    try {
        const directFileName = resolveDirectHttpFileName(src, 'image', defaultName)
        let savedPath: string | null = null
        if (directFileName) {
            try {
                savedPath = await saveUrlToSystemFile(src, undefined, directFileName)
            } catch (error) {
                if (!isStreamingBodyUnavailableError(error)) throw error
            }
        }
        if (savedPath === null) {
            const response = await fetch(src)
            // 非 2xx（404/500 页）也会得到 blob：不查 ok 会把 JSON 错误体存成 .png 并报成功
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const blob = await response.blob()
            const extension = getImageExtension(blob.type)
            const fileName = ensureFileExtension(defaultName || `image-${nextFallbackStamp()}`, extension)
            // 落盘逻辑与任意文件下载共用 saveBlob：Tauri 写 Download 目录、浏览器走锚点。
            savedPath = await saveBlob(blob, fileName)
        }
        toast.success(_t('chat.downloadImageSuccess', { path: savedPath }))
    } catch (error) {
        console.error('Download failed:', error)
        toast.error(_t('chat.downloadImageFailed'))
    } finally {
        activeDownloads.delete(src)
    }
}

/** 下载中的地址（防重入）：双击/连点会并发拉两份大文件到内存与磁盘。downloadImage 与
 *  downloadMedia 共用（审核修复：此前只有媒体侧有，图片侧双击会并发两份落盘）。 */
const activeDownloads = new Set<string>()

/** 下载音频/视频（markdown 内嵌播放器的 hover 下载按钮）：文件名优先 URL 末段
 *  （保留后端唯一命名 sound-*.mp3），与 downloadImage 的差异只在命名与 toast 文案。 */
const downloadMedia = async (src: string) => {
    if (activeDownloads.has(src)) {
        const toast = useToast()
        const { i18n } = await import('../i18n')
        toast.info(i18n.global.t('chat.downloadInProgress'))
        return
    }
    activeDownloads.add(src)
    const toast = useToast()
    const { i18n } = await import('../i18n')
    const _t = (key: string, named?: Record<string, unknown>) => named ? i18n.global.t(key, named) : i18n.global.t(key)

    try {
        const directFileName = resolveDirectHttpFileName(src, 'media')
        let savedPath: string | null = null
        if (directFileName) {
            try {
                savedPath = await saveUrlToSystemFile(src, undefined, directFileName)
            } catch (error) {
                if (!isStreamingBodyUnavailableError(error)) throw error
            }
        }
        if (savedPath === null) {
            const response = await fetch(src)
            // 非 2xx（404/413/500）也会得到 blob：不查 ok 会把 JSON 错误体存成 .mp3 并报成功
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const blob = await response.blob()
            const fileName = getMediaFileName(src, blob.type || 'application/octet-stream')
            savedPath = await saveBlob(blob, fileName)
        }
        toast.success(_t('chat.downloadMediaSuccess', { path: savedPath }))
    } catch (error) {
        console.error('Media download failed:', error)
        toast.error(_t('chat.downloadMediaFailed'))
    } finally {
        activeDownloads.delete(src)
    }
}

// Tauri 桌面端走原生剪贴板写入（WebView 的 Clipboard API 写入不进 Windows 剪贴板历史）。
// 走 Tauri 原始二进制 IPC（Uint8Array 直接作请求体 + x-width/x-height 头），
// 避免把大尺寸 RGBA 像素数组序列化成 JSON 数字数组阻塞 WebView 主线程。
const writeImageToClipboardNative = async (blob: Blob) => {
    const bitmap = await createImageBitmap(blob)
    try {
        const canvas = document.createElement('canvas')
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(bitmap, 0, 0)
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const { invoke } = await import('@tauri-apps/api/core')
        await invoke('write_clipboard_image', new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength), {
            headers: {
                'x-width': String(imageData.width),
                'x-height': String(imageData.height),
            },
        })
    } finally {
        bitmap.close()
    }
}

const copyImageToClipboard = async (src: string) => {
    const toast = useToast()
    const { i18n } = await import('../i18n')
    const _t = (key: string) => i18n.global.t(key)
    try {
        const response = await fetch(src)
        const blob = await response.blob()

        // Tauri 桌面端优先原生写入；移动端直接回退 WebView API（避免无谓 RGBA 读取与必拒的 #[cfg(mobile)] IPC）
        if (isTauri() && !isMobileDevice) {
            try {
                await writeImageToClipboardNative(blob)
                toast.success(_t('common.copied'))
                return
            } catch (error) {
                console.warn('Native clipboard write failed, fallback to WebView API:', error)
            }
        }

        // The Clipboard API requires image/png. Convert if needed.
        let pngBlob = blob
        if (blob.type !== 'image/png') {
            pngBlob = await convertToPng(blob)
        }

        await navigator.clipboard.write([
            new ClipboardItem({ 'image/png': pngBlob })
        ])
        toast.success(_t('common.copied'))
    } catch (error) {
        console.error('Copy image failed:', error)
        toast.error(_t('chat.copyImageFailed'))
    }
}

const convertToPng = (blob: Blob): Promise<Blob> => {
    return new Promise((resolve, reject) => {
        const img = new Image()
        const objectUrl = URL.createObjectURL(blob)
        img.onload = () => {
            try {
                const canvas = document.createElement('canvas')
                canvas.width = img.naturalWidth
                canvas.height = img.naturalHeight
                const ctx = canvas.getContext('2d')!
                ctx.drawImage(img, 0, 0)
                canvas.toBlob(b => {
                    if (b) resolve(b)
                    else reject(new Error('Canvas toBlob failed'))
                }, 'image/png')
            } catch (err) {
                reject(err)
            } finally {
                URL.revokeObjectURL(objectUrl)
            }
        }
        img.onerror = (err) => {
            URL.revokeObjectURL(objectUrl)
            reject(err)
        }
        img.src = objectUrl
    })
}

// ==================== File Content Viewer State ====================

const fileViewerOpen = ref(false)
const fileViewerName = ref('')
const fileViewerContent = ref('')

const openFileViewer = (fileName: string, content: string) => {
    fileViewerName.value = fileName
    fileViewerContent.value = content
    fileViewerOpen.value = true
}

const closeFileViewer = () => {
    fileViewerOpen.value = false
    fileViewerName.value = ''
    fileViewerContent.value = ''
}

// ==================== Export (singleton) ====================

const _mediaPreviewState = {
    // Environment
    isMobileDevice,
    // Image lightbox
    lightboxOpen,
    lightboxSrc,
    lightboxSources,
    lightboxIndex,
    canNavigateLightbox,
    imgScale,
    imgTranslateX,
    imgTranslateY,
    isDragging,
    isMouseDragging,
    openLightbox,
    closeLightbox,
    setLightboxSources,
    showPreviousImage,
    showNextImage,
    handleLightboxKeydown,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
    handleWheel,
    handleImageDblClick,
    handleMouseDown,
    handleMouseMove,
    handleMouseUp,
    downloadImage,
    downloadMedia,
    copyImageToClipboard,
    // Image share
    canShareImage,
    lightboxImageName,
    shareImage,
    // File viewer
    fileViewerOpen,
    fileViewerName,
    fileViewerContent,
    openFileViewer,
    closeFileViewer,
}

export function useMediaPreview() {
    return _mediaPreviewState
}
