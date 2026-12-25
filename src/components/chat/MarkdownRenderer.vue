<script lang="ts">
import { useMediaPreview } from '../../composables/useMediaPreview'

/**
 * 绝对路径 markdown 图片模块级有界 LRU 缓存（跨虚拟列表行卸载/重挂载复用，不反复重拉）：
 * - 切 apiBaseUrl 时整体清空并 revoke 全部 objectURL，防旧 origin 污染；
 * - 超出上限按最久未使用驱逐并 revokeObjectURL 释放内存；
 * - 当前灯箱正在展示的 lightboxSrc 跳过驱逐并移到末尾保活，避免看图点下载/复制时已被提前 revoke。
 */
const MAX_ABSOLUTE_IMAGE_CACHE = 100
const absoluteImageObjectUrls = new Map<string, string>()
let absoluteImageCacheBaseUrl = ''

/** 跨气泡共享的在途绝对路径图片请求与拉取中止器（仅切 apiBaseUrl 时中止，单气泡卸载绝不波及他泡） */
const absoluteImageInflight = new Map<string, Promise<string>>()
let absoluteImageFetchAbort: AbortController | null = null

const abortSharedAbsoluteImageFetches = (): void => {
    absoluteImageFetchAbort?.abort()
    absoluteImageFetchAbort = null
    absoluteImageInflight.clear()
}

const getSharedAbsoluteImageFetchAbort = (): AbortController => {
    if (!absoluteImageFetchAbort || absoluteImageFetchAbort.signal.aborted) {
        absoluteImageFetchAbort = new AbortController()
    }
    return absoluteImageFetchAbort
}

/**
 * 静态 Markdown HTML 模块级有界 LRU 缓存（虚拟列表行卸载/重挂载免重复解析与高亮）：
 * - 按 `${theme}\0${markdown}` 建键，隔离亮/暗主题下内联 Mermaid SVG 差异；
 * - 跳过含 `mermaid-loading` 的未完结 HTML，避免异步渲染完成后仍命中旧占位态。
 */
const MAX_RENDERED_HTML_CACHE_ENTRIES = 128
const MAX_RENDERED_HTML_CACHE_CHARS = 2 * 1024 * 1024
const renderedHtmlCache = new Map<string, string>()
let renderedHtmlCacheChars = 0

const getCachedRenderedHtml = (key: string): string | undefined => {
    const html = renderedHtmlCache.get(key)
    if (html === undefined) return undefined
    renderedHtmlCache.delete(key)
    renderedHtmlCache.set(key, html)
    return html
}

const setCachedRenderedHtml = (key: string, html: string): void => {
    const entryChars = key.length + html.length
    if (entryChars > MAX_RENDERED_HTML_CACHE_CHARS / 4) return
    const existing = renderedHtmlCache.get(key)
    if (existing !== undefined) {
        renderedHtmlCacheChars -= key.length + existing.length
        renderedHtmlCache.delete(key)
    }
    renderedHtmlCache.set(key, html)
    renderedHtmlCacheChars += entryChars
    while (
        renderedHtmlCache.size > MAX_RENDERED_HTML_CACHE_ENTRIES ||
        renderedHtmlCacheChars > MAX_RENDERED_HTML_CACHE_CHARS
    ) {
        const oldest = renderedHtmlCache.entries().next().value
        if (!oldest) break
        renderedHtmlCache.delete(oldest[0])
        renderedHtmlCacheChars -= oldest[0].length + oldest[1].length
    }
}

const getCachedAbsoluteImageUrl = (diskPath: string): string | undefined => {
    const url = absoluteImageObjectUrls.get(diskPath)
    if (!url) return undefined
    absoluteImageObjectUrls.delete(diskPath)
    absoluteImageObjectUrls.set(diskPath, url)
    return url
}

const setCachedAbsoluteImageUrl = (diskPath: string, url: string): void => {
    const activeLightboxSrc = useMediaPreview().lightboxSrc.value
    const existing = absoluteImageObjectUrls.get(diskPath)
    if (existing && existing !== url && existing !== activeLightboxSrc) {
        URL.revokeObjectURL(existing)
    }
    absoluteImageObjectUrls.delete(diskPath)
    absoluteImageObjectUrls.set(diskPath, url)
    let scanned = 0
    while (absoluteImageObjectUrls.size > MAX_ABSOLUTE_IMAGE_CACHE && scanned < absoluteImageObjectUrls.size) {
        const oldest = absoluteImageObjectUrls.entries().next().value
        if (!oldest) break
        scanned++
        if (activeLightboxSrc && oldest[1] === activeLightboxSrc) {
            // 灯箱正在展示此 blob URL：移到末尾保活，不提前 revoke
            absoluteImageObjectUrls.delete(oldest[0])
            absoluteImageObjectUrls.set(oldest[0], oldest[1])
            continue
        }
        absoluteImageObjectUrls.delete(oldest[0])
        URL.revokeObjectURL(oldest[1])
    }
}

const clearAbsoluteImageCache = (): void => {
    const activeLightboxSrc = useMediaPreview().lightboxSrc.value
    for (const u of absoluteImageObjectUrls.values()) {
        if (activeLightboxSrc && u === activeLightboxSrc) continue
        URL.revokeObjectURL(u)
    }
    absoluteImageObjectUrls.clear()
}
</script>

<script setup lang="ts">
import { ref, watch, onMounted, onUnmounted, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import '../../style/code-title.css'
import md from '../../composables/markdown'
import { resolveMarkdownResourceUrls } from '../../utils/media-url'
import { resolveMarkdownFilePath, matchAdditionalDirectory, type MarkdownFileSource, type MarkdownFileTarget } from '../../utils/markdown-file-path'
import { useToast } from '../../composables/useToast'
import { useWorkspaceViewer } from '../../composables/useWorkspaceViewer'
import { useConfirm } from '../../composables/useConfirm'
import { useUiSettingsStore } from '../../stores/setting'
import { fetchRawFile, mediaKindFromPath } from '../../composables/workspace-api'
import { useAgentsState } from '../../composables/useAgentsState'
import { getImageDimensionKey, reservedImageStyle, recordImageElementDimensions } from '../../utils/imageDimensions'
import { pauseOtherChatMedia } from '../../utils/chat-media'
import {
    applyCarouselLabels,
    captureCarouselState,
    enhanceRenderedCarousels,
    handleCarouselClick,
    handleCarouselKeydown,
} from '../../utils/markdown/carousel-controller'

const props = defineProps<{
    content: string
    streaming?: boolean
    /** 文件预览使用源文档；主会话使用服务端 cwd 或 agent 工作区根。 */
    fileSource?: MarkdownFileSource
}>()
const viewer = useWorkspaceViewer()
const { confirm } = useConfirm()
const toast = useToast()

const settings = useUiSettingsStore()
const { t, locale } = useI18n()
const { openLightbox, downloadImage, downloadMedia } = useMediaPreview()
const renderedHtml = ref('')
const contentElement = ref<HTMLElement | null>(null)
let renderSeq = 0
let mermaidThemeSeq = 0
let pendingRenderRafId: number | null = null
let pendingRenderTimerId: ReturnType<typeof setTimeout> | null = null
let lastRenderAt = 0

/** 长文本流式更新自适应节流：短消息维持每帧 rAF，长消息拉大重排/高亮间隔并在停止后保证最终帧落地 */
const getRenderThrottleMs = (length: number): number => {
    if (length > 20_000) return 160
    if (length > 8_000) return 100
    if (length > 2_048) return 50
    return 0
}

const cancelScheduledRender = () => {
    if (pendingRenderTimerId !== null) {
        clearTimeout(pendingRenderTimerId)
        pendingRenderTimerId = null
    }
    if (pendingRenderRafId !== null) {
        if (typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(pendingRenderRafId)
        }
        pendingRenderRafId = null
    }
}

const scheduleRenderFrame = () => {
    if (pendingRenderRafId !== null) return
    if (typeof requestAnimationFrame === 'undefined') {
        void renderContent(props.content)
        return
    }
    pendingRenderRafId = requestAnimationFrame(() => {
        pendingRenderRafId = null
        void renderContent(props.content)
    })
}

const scheduleRender = () => {
    if (pendingRenderRafId !== null || pendingRenderTimerId !== null) return
    const throttleMs = getRenderThrottleMs(props.content.length)
    if (throttleMs > 0 && lastRenderAt > 0) {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
        const remaining = throttleMs - (now - lastRenderAt)
        if (remaining > 0) {
            pendingRenderTimerId = setTimeout(() => {
                pendingRenderTimerId = null
                scheduleRenderFrame()
            }, remaining)
            return
        }
    }
    scheduleRenderFrame()
}

const downloadIcon = '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" /></svg>'

const enhanceRenderedImages = () => {
    if (!renderedHtml.value.includes('<img')) return
    const container = contentElement.value
    if (!container) return

    container.querySelectorAll<HTMLImageElement>('img').forEach(image => {
        // 尺寸缓存：v-html 每次重渲染都是全新 <img>，从 0 高度重新异步加载——
        // 不预留空间会让行高在 0 → 全高之间跳变（图片密集会话滚动被拽的根因）。
        // 已加载完的记录尺寸；未加载的挂一次性 load 记录；命中缓存立即预留。
        // 绝对路径图按 data-absolute-src 建键（getImageDimensionKey），不以 1x1 占位或临时 blob: 污染 LRU。
        const dimKey = getImageDimensionKey(image)
        if (image.complete && image.naturalWidth > 0) {
            recordImageElementDimensions(image)
        } else {
            image.addEventListener('load', () => {
                recordImageElementDimensions(image)
                // 同 src 被复用但内容重生成（自然尺寸变化）：用新比率即时修正
                // inline 预留，避免过期 aspect-ratio 拉伸变形直到下次重渲染
                const fresh = reservedImageStyle(getImageDimensionKey(image))
                image.style.aspectRatio = fresh ? fresh.aspectRatio : ''
            }, { once: true })
        }
        const reserved = reservedImageStyle(dimKey)
        if (reserved) image.style.aspectRatio = reserved.aspectRatio

        if (image.closest('.markdown-image-preview')) return

        const linkedImage = image.closest('a')
        const previewTarget = linkedImage || image
        const parent = previewTarget.parentNode
        if (!parent) return

        const wrapper = document.createElement('span')
        wrapper.className = 'markdown-image-preview'
        parent.insertBefore(wrapper, previewTarget)
        wrapper.appendChild(previewTarget)

        if (!linkedImage) {
            image.tabIndex = 0
            image.setAttribute('role', 'button')
            image.setAttribute('aria-label', image.alt || t('common.clickToView'))
        }

        const downloadButton = document.createElement('button')
        downloadButton.type = 'button'
        downloadButton.dataset.markdownImageDownload = ''
        downloadButton.setAttribute('aria-label', t('chat.downloadImage'))
        downloadButton.innerHTML = downloadIcon
        wrapper.appendChild(downloadButton)
    })
}

/** 流式重渲染的播放器保活：v-html 重写会销毁重建 <audio>/<video>（流式期间每个
 *  chunk 一次、同步/异步渲染双发）。重建的元素要重拉 metadata（时长从 0:00 闪回）、
 *  播放态在 paused/playing 间闪烁、控件在未加载/已加载间高度跳变——表现为播放器
 *  持续抖动。快照续接只能保进度，元素还是新的；改为把旧 wrapper 摘下保活，
 *  新 DOM 升级完成后同 src 直接移植回来：元素从未死亡，零闪变。 */
interface DetachedMedia {
    src: string
    wasPlaying: boolean
    wrapper: HTMLElement
}

let hasMountedMediaWrappers = false

const detachMediaWrappers = (): DetachedMedia[] => {
    if (!hasMountedMediaWrappers) return []
    hasMountedMediaWrappers = false
    const container = contentElement.value
    if (!container) return []
    return Array.from(container.querySelectorAll<HTMLElement>('.markdown-media-preview')).flatMap(wrapper => {
        const media = wrapper.querySelector('audio, video')
        if (!(media instanceof HTMLMediaElement)) return []
        const detached: DetachedMedia = {
            src: media.currentSrc || media.src,
            wasPlaying: !media.paused,
            wrapper,
        }
        // 摘下保活：引用在我们手里，v-html 重写烧不掉；音频脱离文档继续出声
        wrapper.remove()
        return [detached]
    })
}

const disposeDetachedMedia = (items: DetachedMedia[] | null | undefined) => {
    if (!items || items.length === 0) return
    for (const item of items) {
        const media = item.wrapper.querySelector('audio, video')
        if (media instanceof HTMLMediaElement) {
            media.pause()
        }
    }
}

const transplantMediaWrappers = (detached: DetachedMedia[]) => {
    if (detached.length === 0) return
    const container = contentElement.value
    if (!container) return
    const unmatched = [...detached]
    container.querySelectorAll<HTMLElement>('.markdown-media-preview').forEach(fresh => {
        const media = fresh.querySelector('audio, video')
        if (!(media instanceof HTMLMediaElement)) return
        const idx = unmatched.findIndex(d => d.src === (media.currentSrc || media.src))
        if (idx === -1) return
        const old = unmatched.splice(idx, 1)[0]
        // 旧节点顶替新节点：位置取新 DOM 的（内容在生长，位置以新为准）；旧元素
        // 的播放态/已加载的 metadata/进度/互斥监听器全部原样带过来
        fresh.replaceWith(old.wrapper)
        // 保险：个别引擎摘除文档时会暂停播放；播放中的补续播（无手势环境可能被拒，
        // 与旧快照续接同款语义——进度与时长显示已保住）
        const survivor = old.wrapper.querySelector('audio, video')
        if (old.wasPlaying && survivor instanceof HTMLMediaElement && survivor.paused) {
            void survivor.play().catch(() => undefined)
        }
    })
    // unmatched 剩余 = 新内容里不再出现的媒体（链接被后续编辑掉），先暂停再弃置交给 GC
    disposeDetachedMedia(unmatched)
}

/** Markdown 音视频链接就地升级为原生播放器（generate_sound 产物 / 会话里粘贴的
 *  媒体 URL）。图片靠 <img> 原生渲染 + enhanceRenderedImages 包装；音视频链接若
 *  保持 <a target=_blank> 形态，点击会跳出聊天上下文——这里换成 <audio>/<video>
 *  控件直接长在气泡里：preload=metadata 翻历史不拉全量字节、/assets 不可变强缓存
 *  二次播放瞬时命中、判定复用 workspace-api 的 mediaKindFromPath（与后端
 *  media-whitelist 同步的清单）。与图片共用 .markdown-image-preview 包装，
 *  复用同一套 hover 下载按钮样式与交互。 */
const enhanceRenderedMedia = () => {
    // apiBaseUrl 为空时保持 <a> 链接形态：升级成 <audio src> 会拼出指向当前
    // origin（tauri://localhost）的死链，链接至少可见可诊断（与图片渲染同等待遇）
    if (!settings.apiBaseUrl.trim()) return
    if (!renderedHtml.value.includes('<a')) return
    const container = contentElement.value
    if (!container) return

    container.querySelectorAll<HTMLAnchorElement>('a[href]').forEach(link => {
        // 已包装的链接图片（enhanceRenderedImages 先跑）不在此列
        if (link.closest('.markdown-image-preview')) return
        const kind = mediaKindFromPath(link.getAttribute('href') || '')
        // 仅音视频：图片链接（[文本](x.png)）交给 enhanceRenderedImages 的 linked-image
        // 分支（lightbox 预览），不在这里内联——createElement('image') 是无效标签
        if (kind !== 'audio' && kind !== 'video') return

        // href 已过 resolveMarkdownResourceUrls（apiBaseUrl 拼接）；DOM property
        // 再由浏览器按当前 origin 归一为绝对地址，与图片 enhance 的 src 同源语义
        const src = link.href
        const media = document.createElement(kind)
        media.src = src
        media.controls = true
        media.preload = 'metadata'
        if (media instanceof HTMLVideoElement) media.playsInline = true
        media.setAttribute('aria-label', link.textContent?.trim() || kind)
        // 一次只播一个：全局单播走 chat-media 单点（选择器覆盖 markdown 内嵌 + 音乐
        // 回执卡音频，document 作用域跨 MarkdownRenderer 实例互斥；聊天外音频——
        // 语音聊天/TTS——不在选择器内不受影响）。全局单播是预期 UX。
        media.addEventListener('play', () => {
            pauseOtherChatMedia(media)
        })

        const wrapper = document.createElement('span')
        // 额外标记类：音视频 wrapper 转 block（CSS .markdown-media-preview）。
        // 根因：inline-block shrink-to-fit 与 audio width:100% 循环参照，播放器
        // 塌缩成 ~30px 的内在最小宽度（preload=metadata 未加载时尤甚）→ 界面呈现
        // 为一片空白；block 让 width:100% 拿到确定的参照宽度（气泡内容宽）。
        wrapper.className = 'markdown-image-preview markdown-media-preview'
        link.parentNode?.insertBefore(wrapper, link)
        wrapper.appendChild(media)

        const downloadButton = document.createElement('button')
        downloadButton.type = 'button'
        downloadButton.dataset.markdownImageDownload = ''
        downloadButton.setAttribute('aria-label', t('chat.downloadMedia'))
        downloadButton.innerHTML = downloadIcon
        wrapper.appendChild(downloadButton)

        // 链接使命完成（链接文本转为播放器 aria-label），避免重复升级（a 不存在即幂等）
        link.remove()
        hasMountedMediaWrappers = true
    })
}

const getCarouselLabels = () => ({
    previous: t('chat.carouselPrevious'),
    next: t('chat.carouselNext'),
    slideLabel: (n: number) => t('chat.carouselSlide', { n }),
})

let pendingDetachedMedia: DetachedMedia[] | null = null
let pendingCarouselState: Map<string, number> | null = null

const setRenderedHtml = async (html: string, seq: number, force = false) => {
    const resolved = resolveMarkdownResourceUrls(html, settings.apiBaseUrl, props.fileSource)
    // v-html 值未变化且无在途暂存时直接早退：Vue 不会重绘 DOM，若贸然先摘除
    // 播放器 wrapper，后续 enhanceRenderedMedia 找不到 <a> 可升级，播放器凭空消失
    if (!force && resolved === renderedHtml.value && pendingDetachedMedia === null && pendingCarouselState === null) {
        return
    }
    // 摘除必须在 v-html 重写前（旧 DOM 还在）；新 DOM 升级完成后移植回来。
    // 同 tick 重入时仅首轮捕获，避免次轮覆盖已摘除的空 DOM / 未恢复的轮播页码；
    // 最终胜出的 seq === renderSeq 消费并清空暂存。
    // 整链（赋值→patch→enhance→移植）都在微任务里跑完，浏览器不会画出中间态帧。
    if (pendingCarouselState === null) {
        pendingCarouselState = renderedHtml.value.includes('md-carousel')
            ? captureCarouselState(contentElement.value)
            : new Map<string, number>()
    }
    if (pendingDetachedMedia === null) {
        pendingDetachedMedia = detachMediaWrappers()
    }
    // force=true 且 resolved 未变（如仅含 data-absolute-src 绝对路径图片，切换
    // apiBaseUrl 后占位 HTML 字符串一致，但旧 DOM 里已写入已撤销的 blob: 或失败被删）：
    // 先置空再恢复，迫使 Vue 重建 DOM，清空旧失效 blob: 并允许后续重新 hydrate
    if (force && resolved === renderedHtml.value) {
        renderedHtml.value = ''
        await nextTick()
        if (seq !== renderSeq) return
    }
    renderedHtml.value = resolved
    await nextTick()
    if (seq !== renderSeq) return
    const savedCarouselState = pendingCarouselState ?? new Map<string, number>()
    const detached = pendingDetachedMedia ?? []
    pendingCarouselState = null
    pendingDetachedMedia = null
    enhanceRenderedImages()
    enhanceRenderedMedia()
    transplantMediaWrappers(detached)
    if (resolved.includes('md-carousel')) {
        enhanceRenderedCarousels(contentElement.value, savedCarouselState, getCarouselLabels())
    }
    // 绝对路径图片拉字节替换（异步不阻塞渲染；占位 1x1 先行，拉到后替换）
    if (resolved.includes('data-absolute-src') || resolved.includes('data-markdown-file-src')) {
        void hydrateAbsoluteImages()
    }
}

/** 绝对路径 markdown 图片（resolveMarkdownResourceUrls 打的 data-absolute-src
 *  标，src 为透明占位）→ fetchRawFile absolute scope（/api/files/raw?path=…
 *  带 auth，与 ToolInvocation 的 view_image 绝对路径同链路）拉 blob →
 *  objectURL 替换。拉不到（文件不存在/超限）连 hover wrapper 一起静默移除，
 *  不出裂图。objectURL 与在途 Promise 均存模块级（跨气泡去重 + 虚拟列表行卸载重挂载零重拉）；
 *  切换 apiBaseUrl 时中止模块级 fetch 并清空缓存；实例级 AbortController 仅阻断自身 DOM 赋值。 */
let absoluteImageAbort: AbortController | null = null

const abortInstanceAbsoluteImages = () => {
    absoluteImageAbort?.abort()
    absoluteImageAbort = null
}

const imageGatewayScope = () => JSON.stringify([settings.activeGatewayId,settings.apiBaseUrl,settings.token])
const resetAbsoluteImages = () => {
    abortInstanceAbsoluteImages()
    if (absoluteImageCacheBaseUrl !== imageGatewayScope()) {
        abortSharedAbsoluteImageFetches()
        clearAbsoluteImageCache()
        absoluteImageCacheBaseUrl = imageGatewayScope()
    }
}

const rootsFor=(agentId:string)=>useAgentsState().agentsList.find(a=>a.id===agentId)?.additionalDirectories??[]
const directoryRoot=(agentId:string,directoryId?:string)=>directoryId?rootsFor(agentId).find(d=>d.id===directoryId)?.path:undefined
const loadAbsoluteImage = (diskPath: string, fetchAbort: AbortController, source?: MarkdownFileSource, target?: MarkdownFileTarget): Promise<string> => {
    const key = target && source ? JSON.stringify([target.scope, source.agentId, target.directoryId, target.path, directoryRoot(source.agentId,target.directoryId)]) : diskPath
    const existing = absoluteImageInflight.get(key)
    if (existing) return existing
    const baseAtRequest = imageGatewayScope()
    const task = (async () => {
        // 预览大小硬顶与 ToolInvocation / WorkspaceFileView 媒体分支一致；
        // 超限/不存在抛错 → catch → 静默移除
        const options = { maxBytes: 64 * 1024 * 1024, directoryId: target?.directoryId }
        const blob = target && source
            ? await fetchRawFile(source.agentId, target.path, target.scope, fetchAbort.signal, options)
            : await fetchRawFile('', diskPath, 'absolute', fetchAbort.signal, options)
        if (fetchAbort.signal.aborted || imageGatewayScope() !== baseAtRequest) {
            throw new DOMException('Aborted', 'AbortError')
        }
        const url = URL.createObjectURL(blob)
        setCachedAbsoluteImageUrl(key, url)
        return url
    })().finally(() => {
        if (absoluteImageInflight.get(key) === task) {
            absoluteImageInflight.delete(key)
        }
    })
    absoluteImageInflight.set(key, task)
    return task
}

const hydrateAbsoluteImages = async () => {
    const container = contentElement.value
    if (!container) return
    const targets = Array.from(container.querySelectorAll<HTMLImageElement>('img[data-absolute-src], img[data-markdown-file-src]'))
    if (targets.length === 0) return
    if (absoluteImageCacheBaseUrl !== imageGatewayScope()) {
        abortSharedAbsoluteImageFetches()
        clearAbsoluteImageCache()
        absoluteImageCacheBaseUrl = imageGatewayScope()
    }
    if (!absoluteImageAbort || absoluteImageAbort.signal.aborted) {
        absoluteImageAbort = new AbortController()
    }
    const abort = absoluteImageAbort
    const fetchAbort = getSharedAbsoluteImageFetchAbort()
    await Promise.all(targets.map(async (image) => {
        // 属性值已由 resolveMarkdownResourceUrls 剥百分号编码（浏览器解析时还原
        // 实体），此处拿到的就是 raw 端点直接可查的磁盘路径
        const diskPath = image.getAttribute('data-absolute-src')
        const relative = image.getAttribute('data-markdown-file-src')
        const source = props.fileSource
        const scopedAbsolute = diskPath && source ? matchAdditionalDirectory(diskPath,rootsFor(source.agentId)) : null
        const target = relative && source ? resolveMarkdownFilePath(relative, source,rootsFor(source.agentId))
            : scopedAbsolute ? {...scopedAbsolute,scope:'workspace' as const} : null
        const path = target?.path ?? diskPath
        if (!path) {
            image.closest('.markdown-image-preview')?.remove()
            return
        }
        const key = target && source ? JSON.stringify([target.scope, source.agentId, target.directoryId, path, directoryRoot(source.agentId,target.directoryId)]) : path
        if (target) image.setAttribute('data-markdown-image-key', key)
        let url = getCachedAbsoluteImageUrl(key)
        if (!url) {
            try {
                url = await loadAbsoluteImage(diskPath ?? '', fetchAbort, source, target ?? undefined)
                if (abort.signal.aborted || fetchAbort.signal.aborted) return
            } catch {
                // 中止≠拉取失败：实例卸载或切换 apiBaseUrl 中止在途请求时退出不动 DOM，
                // 避免把仍存活的节点误移除
                if (abort.signal.aborted) return
                if (fetchAbort.signal.aborted) return
                // 拉不到就不显示（不能显示就不显示）：已包装的连 wrapper 一起移除
                const wrapper = image.closest('.markdown-image-preview')
                if (wrapper) wrapper.remove()
                else image.remove()
                return
            }
        }
        if (abort.signal.aborted || !image.isConnected) return
        const syncDimensions = () => {
            recordImageElementDimensions(image)
            const fresh = reservedImageStyle(getImageDimensionKey(image))
            image.style.aspectRatio = fresh ? fresh.aspectRatio : ''
        }
        // 先挂 load 监听再设 src，防止已缓存 blob URL 同步完成漏触发；已就绪时同步补录尺寸
        image.addEventListener('load', syncDimensions, { once: true })
        image.src = url
        if (image.complete && image.naturalWidth > 0) {
            syncDimensions()
        }
    }))
}

/** 统一文档/聊天的本地文件点击，保护未保存编辑及异步确认后的会话切换。 */
async function openLinkedFile(file: MarkdownFileTarget) {
    const start = viewer.current.value
    const seq = renderSeq
    if (viewer.dirty.value && !await confirm(t('workspace.unsavedChanges'), t('common.confirm'))) return
    if (viewer.current.value !== start || renderSeq !== seq) return
    if (file.scope === 'agent') viewer.openAgentFile(file.path, true)
    else if (file.scope === 'workspace') viewer.openFile(file.path, true, file.directoryId)
    else viewer.openAbsolute(file.path, true)
}

const handleContentClick = (event: MouseEvent) => {
    const target = event.target
    if (!(target instanceof Element)) return

    if (handleCarouselClick(target)) {
        event.preventDefault()
        event.stopPropagation()
        return
    }

    const downloadButton = target.closest('[data-markdown-image-download]')
    if (downloadButton) {
        event.preventDefault()
        event.stopPropagation()
        const image = downloadButton.parentElement?.querySelector('img')
        if (image instanceof HTMLImageElement) {
            downloadImage(image.currentSrc || image.src)
            return
        }
        // 音视频播放器同款按钮：img 之后回退查 <audio>/<video>（media.src 为已解析的绝对地址）
        const media = downloadButton.parentElement?.querySelector('audio, video')
        if (media instanceof HTMLMediaElement) {
            downloadMedia(media.currentSrc || media.src)
        }
        return
    }

    const fileLink = target.closest('a[data-markdown-file-link]')
    if (fileLink && props.fileSource) {
        event.preventDefault()
        event.stopPropagation()
        const href = fileLink.getAttribute('data-markdown-file-link') || ''
        const file = resolveMarkdownFilePath(href, props.fileSource,rootsFor(props.fileSource.agentId))
        if (file) void openLinkedFile(file)
        else toast.error(t('fileViewer.loadFailed') + ': ' + href)
        return
    }

    if (!(target instanceof HTMLImageElement)) return

    event.preventDefault()
    openLightbox(target.currentSrc || target.src)
}

const handleContentKeydown = (event: KeyboardEvent) => {
    const target = event.target
    if (target instanceof Element && handleCarouselKeydown(target, event.key, event)) {
        event.preventDefault()
        return
    }

    if (event.key !== 'Enter' && event.key !== ' ') return

    if (!(target instanceof Element) || target.closest('[data-markdown-image-download]')) return

    if (target.closest('a[data-markdown-file-link]') && props.fileSource) {
        // Enter 走原生 anchor click；Space 也支持打开文件。
        if (event.key === ' ') {
            event.preventDefault()
            target.closest<HTMLAnchorElement>('a[data-markdown-file-link]')?.click()
        }
        return
    }
    const image = target instanceof HTMLImageElement
        ? target
        : target instanceof HTMLAnchorElement && target.parentElement?.classList.contains('markdown-image-preview')
            ? target.querySelector('img')
            : null
    if (!(image instanceof HTMLImageElement)) return

    event.preventDefault()
    openLightbox(image.currentSrc || image.src)
}

const renderContent = async (text: string, force = false) => {
    const seq = ++renderSeq
    const themeSeq = mermaidThemeSeq
    const normalizedText = text || ''
    try {
        // 先同步渲染确保立即可见；命中静态 HTML 有界 LRU 免重复解析，无待渲染 mermaid 图表时单次渲染直接结束
        const cacheKey = `${settings.isDark ? 'd' : 'l'}\0${normalizedText}`
        let syncHtml = props.streaming ? undefined : getCachedRenderedHtml(cacheKey)
        if (syncHtml === undefined) {
            syncHtml = md.renderSync(normalizedText)
            if (!props.streaming && !syncHtml.includes('mermaid-loading')) {
                setCachedRenderedHtml(cacheKey, syncHtml)
            }
        }
        lastRenderAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
        await setRenderedHtml(syncHtml, seq, force)
        if (seq !== renderSeq || !syncHtml.includes('mermaid-loading')) return

        // 仅含待渲染 mermaid 图表时按需在已挂载 DOM 原地填充 .mermaid-diagram，
        // 避免二次整段 v-html 重写导致图片/播放器/轮播重建
        const container = contentElement.value
        if (container) {
            await md.renderMermaidInContainer(container, () => seq !== renderSeq || themeSeq !== mermaidThemeSeq)
        }
    } catch (error) {
        if (seq === renderSeq) {
            disposeDetachedMedia(pendingDetachedMedia)
            pendingDetachedMedia = null
            pendingCarouselState = null
        }
        console.error('Markdown render error:', error)
    }
}

watch(() => props.content, () => {
    scheduleRender()
})

watch([() => props.fileSource?.scope, () => props.fileSource?.agentId, () => props.fileSource?.path, () => props.fileSource?.directory, () => props.fileSource?.directoryId, () => props.fileSource ? rootsFor(props.fileSource.agentId).map(d=>d.id+":"+d.path).join("|") : ""], () => {
    cancelScheduledRender()
    ++renderSeq
    abortInstanceAbsoluteImages()
    void renderContent(props.content, true)
})

watch(imageGatewayScope, (newBase, oldBase) => {
    // 服务器切换：缓存 blob 来自旧 origin，全部作废重拉（否则命中旧图）；
    // 在途旧请求与已排队的 rAF 一并中止——否则完成后把旧 origin 的 objectURL 写回缓存
    if (oldBase !== undefined && oldBase !== newBase) {
        cancelScheduledRender()
        ++renderSeq
        resetAbsoluteImages()
        void renderContent(props.content, true)
    }
})

watch(() => settings.isDark, () => {
    const container = contentElement.value
    if (!container || !renderedHtml.value.includes('mermaid-diagram')) return
    // 原地强制重绘已渲染的 Mermaid 图表（跳过 v-html 重写，同时修复首次切换主题因 renderedHtml
    // 仍含 mermaid-loading 字符串而早退导致的不重绘 Bug）
    const seq = renderSeq
    const themeSeq = ++mermaidThemeSeq
    const isStale = () => seq !== renderSeq || themeSeq !== mermaidThemeSeq
    void import('../../composables/mermaid-render').then(({ renderMermaidInContainer }) => {
        if (isStale() || !container.isConnected) return
        return renderMermaidInContainer(container, isStale, { force: true })
    }).catch((error) => {
        console.error('Mermaid theme re-render error:', error)
    })
})

watch(locale, () => {
    if (renderedHtml.value.includes('md-carousel')) {
        applyCarouselLabels(contentElement.value, getCarouselLabels())
    }
})

onMounted(() => {
    cancelScheduledRender()
    void renderContent(props.content)
})

onUnmounted(() => {
    cancelScheduledRender()
    ++renderSeq
    hasMountedMediaWrappers = false
    disposeDetachedMedia(pendingDetachedMedia)
    pendingDetachedMedia = null
    pendingCarouselState = null
    abortInstanceAbsoluteImages()
})
</script>

<template>
    <div ref="contentElement" class="markdown-body" v-html="renderedHtml" @click="handleContentClick"
        @keydown="handleContentKeydown"></div>
</template>

<style scoped>
.markdown-body :deep(.markdown-image-preview) {
    position: relative;
    display: inline-block;
    max-width: 100%;
    vertical-align: top;
}

.markdown-body :deep(.markdown-image-preview img) {
    display: block;
    cursor: pointer;
}

/* 音视频 wrapper 转 block：inline-block 的 shrink-to-fit 会与 audio 的 width:100%
   循环参照，播放器塌缩到内在最小宽度（手机上呈现为空白）；block 撑满气泡内容宽。
   图片 wrapper 维持 inline-block（与文字混排语义）。 */
.markdown-body :deep(.markdown-media-preview) {
    display: block;
}

/* 音视频内嵌播放器：宽度跟随气泡、限制最大宽度避免长播放条撜满整行；
   高度固定（audio ~54px），不像图片有 0→全高跳变，无需 aspect-ratio 预留 */
.markdown-body :deep(.markdown-image-preview audio) {
    display: block;
    width: 100%;
    max-width: 26rem;
}

/* 音频下载按钮出播放器盒：图片式右上角浮层假设角落是空的，而 audio 只有
   ~54px 高、原生控件横贯整条，右端正是系统「⋮ 更多」菜单——手机端按钮
   常显，把 ⋮ 整个盖住。仅音频 wrapper 转 flex 行，按钮 position: static
   作常规 flex 项落在右侧独立槽位；视频控件在底边、右上角是空画面区域，
   维持浮层不动。 */
.markdown-body :deep(.markdown-media-preview:has(audio)) {
    display: flex;
    align-items: center;
    gap: 0.5rem;
}

/* flex 子项默认 min-width:auto = 固有宽（~300px），窄气泡里顶住不让位给
   按钮；归零后播放器收进剩余宽度（表格内由下方 16rem 规则接管）。 */
.markdown-body :deep(.markdown-media-preview:has(audio) audio) {
    flex: 1;
    min-width: 0;
}

.markdown-body :deep(.markdown-media-preview:has(audio) [data-markdown-image-download]) {
    position: static;
    flex: none;
}

/* 表格内播放器塌缩修复：github-markdown.css 的表格是 display:block +
   width:max-content + overflow:auto（GitHub 滚动表格风格），td 列宽由表格
   的 max-content 布局决定——上面的 width:100% 参照又回到待定态，播放器
   塌缩成 ~28px 竖条（inline-block 塌缩的表格版；display:block 的修复依赖
   气泡内容宽这个确定参照，在 td 里不再到达）。min-width 给内在尺寸计算
   一个确定贡献，列宽得以撑起；超出表格可视宽时由表格自身的 overflow:auto
   横向滚动兑底（GitHub 表格语义）。表格外不受影响。
   选择器叠加 .markdown-media-preview 抬高特异性到 (0,4,2)：上方音频 flex
   规则带 :has(audio) 已是 (0,3,2)，若只靠源顺序接管，规则调序即静默失效。 */
.markdown-body :deep(table .markdown-image-preview.markdown-media-preview audio),
.markdown-body :deep(table .markdown-image-preview.markdown-media-preview video) {
    min-width: 16rem;
}

.markdown-body :deep(.markdown-image-preview video) {
    display: block;
    width: 100%;
    max-width: 35rem;
    border-radius: 0.5rem;
}

.markdown-body :deep([data-markdown-image-download]) {
    position: absolute;
    top: 0.5rem;
    right: 0.5rem;
    z-index: 10;
    width: 1.75rem;
    height: 1.75rem;
    padding: 0.375rem;
    border: 1px solid rgb(255 255 255 / 20%);
    border-radius: 9999px;
    color: white;
    background: rgb(0 0 0 / 60%);
    cursor: pointer;
    transition: opacity 0.2s, background-color 0.2s;
}

.markdown-body :deep([data-markdown-image-download] svg) {
    width: 1rem;
    height: 1rem;
}

.markdown-body :deep([data-markdown-image-download]:hover) {
    background: rgb(0 0 0 / 75%);
}

@media (min-width: 768px) {
    .markdown-body :deep([data-markdown-image-download]) {
        opacity: 0;
    }

    .markdown-body :deep(.markdown-image-preview:hover [data-markdown-image-download]),
    .markdown-body :deep(.markdown-image-preview:focus-within [data-markdown-image-download]) {
        opacity: 1;
    }
}

.markdown-body :deep(.md-carousel) {
    margin: 16px 0;
    border-radius: 10px;
    outline: none;
}

.markdown-body :deep(.md-carousel:focus-visible) {
    outline: 2px solid var(--color-accent-fg);
    outline-offset: 4px;
}

.markdown-body :deep(.md-carousel-header) {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 10px;
}

.markdown-body :deep(.md-carousel-nav) {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 4px 12px;
    border: none;
    border-radius: 9999px;
    -webkit-appearance: none;
    appearance: none;
    font-size: 0.8125rem;
    font-weight: 500;
    line-height: 1.4;
    color: var(--color-fg-default);
    background-color: color-mix(in oklab, var(--color-fg-default) 8%, transparent);
    cursor: pointer;
    user-select: none;
    transition: background-color 0.15s ease, color 0.15s ease, opacity 0.15s ease;
}

.markdown-body :deep(.md-carousel-nav:hover:not(:disabled)) {
    background-color: color-mix(in oklab, var(--color-fg-default) 14%, transparent);
}

.markdown-body :deep(.md-carousel-nav:disabled) {
    opacity: 0.4;
    cursor: not-allowed;
}

.markdown-body :deep(.md-carousel-nav:focus-visible),
.markdown-body :deep(.md-carousel-dot:focus-visible) {
    outline: 2px solid var(--color-accent-fg);
    outline-offset: 2px;
}

.markdown-body :deep(.md-carousel-dots) {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
}

.markdown-body :deep(.md-carousel-dot) {
    position: relative;
    width: 6px;
    height: 6px;
    padding: 0;
    border: none;
    border-radius: 9999px;
    -webkit-appearance: none;
    appearance: none;
    background-color: color-mix(in oklab, var(--color-fg-default) 24%, transparent);
    cursor: pointer;
    transition: width 0.2s ease, background-color 0.2s ease;
}

.markdown-body :deep(.md-carousel-dot::after) {
    content: '';
    position: absolute;
    inset: -8px -4px;
}

.markdown-body :deep(.md-carousel-dot:hover:not(.is-active)) {
    background-color: color-mix(in oklab, var(--color-fg-default) 45%, transparent);
}

.markdown-body :deep(.md-carousel-dot.is-active) {
    width: 16px;
    background-color: var(--color-fg-default);
}

.markdown-body :deep(.md-carousel-slide) {
    display: none;
}

.markdown-body :deep(.md-carousel-slide.is-active) {
    display: block;
}

.markdown-body :deep(.md-carousel-slide.is-active.is-entering) {
    animation: md-carousel-fade-in 0.18s ease-out;
}

@keyframes md-carousel-fade-in {
    from {
        opacity: 0;
    }
    to {
        opacity: 1;
    }
}

@media (prefers-reduced-motion: reduce) {
    .markdown-body :deep(.md-carousel-slide.is-active.is-entering) {
        animation: none;
    }
}

.markdown-body :deep(.md-carousel-figure) {
    margin: 0;
}

.markdown-body :deep(.md-carousel-frame) {
    display: flex;
    justify-content: center;
    align-items: center;
    padding: 8px;
    border: 1px solid var(--color-border-muted);
    border-radius: 10px;
    background-color: var(--color-canvas-default);
    overflow: hidden;
}

.markdown-body :deep(.md-carousel-frame .markdown-image-preview) {
    display: inline-block;
    max-width: 100%;
}

.markdown-body :deep(.md-carousel-frame img) {
    display: block;
    max-width: 100%;
    height: auto;
    border-radius: 6px;
}

.markdown-body :deep(.md-carousel-caption) {
    margin-top: 8px;
    font-size: 0.85rem;
    line-height: 1.5;
    color: var(--color-fg-muted);
    text-align: center;
    overflow-wrap: anywhere;
}

.markdown-body :deep(.md-carousel-card) {
    padding: 14px 16px;
    border: 1px solid var(--color-border-muted);
    border-radius: 10px;
    background-color: var(--color-canvas-default);
    overflow-x: auto;
}

.markdown-body :deep(.md-carousel-card > *:first-child) {
    margin-top: 0;
}

.markdown-body :deep(.md-carousel-card > *:last-child) {
    margin-bottom: 0;
}
</style>
