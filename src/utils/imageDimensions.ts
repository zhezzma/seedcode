/**
 * 图片自然尺寸缓存（模块级，应用生命周期内持久）。
 *
 * 背景：消息列表是虚拟列表，行随滚动在窗口边缘卸载/重挂载；重挂载时行内所有
 * <img> 是全新 DOM，加载完成前高度为 0（data URL 还要异步解码）。行高因此经历
 * 「0 → 逐张加载 → 全高」的多帧过程，scrollHeight 先塌缩再弹回，浏览器钳制/
 * 锚定把用户视口甩向底部——图片密集会话「向上滚动被拽回」的根因（纯文本会话
 * 行挂载即最终高度，无此问题）。
 *
 * 策略：图片首次加载记录 naturalWidth/Height；此后任何渲染/重挂载立即按缓存
 * 尺寸设置 aspect-ratio 预留空间（与 CSS 宽度约束联动，加载前即可算出高度），
 * 行挂载瞬间布局即最终布局。
 */

export interface ImageDimensions {
    width: number
    height: number
}

const MAX_DIMENSION_CACHE_SIZE = 500
const LONG_DATA_URL_THRESHOLD = 256

/** 强制生成独立短串副本，避免 V8 SlicedString / ConsString 反向持有整段 MB 级 data: URL 阻断 GC。 */
const detachShortString = (s: string): string => {
    const codes = new Array<number>(s.length)
    for (let i = 0; i < s.length; i++) {
        codes[i] = s.charCodeAt(i)
    }
    return String.fromCharCode(...codes)
}

/**
 * 为超长 data: URL 生成确定性短指纹 key（`data:${len}:${head}:${mid}:${tail}:${fnv1a}`），
 * 避免整串 base64 dataURL 直接挂在模块级 Map key 上长期滞留内存；短 URL / 普通 URL 原样作 key。
 */
const toCacheKey = (src: string): string => {
    if (src.length <= LONG_DATA_URL_THRESHOLD || !src.startsWith('data:')) {
        return src
    }
    const len = src.length
    const head = src.slice(0, 48)
    const midStart = Math.floor(len / 2) - 16
    const mid = src.slice(midStart, midStart + 32)
    const tail = src.slice(len - 32)
    let hash = 0x811c9dc5
    const step = Math.max(1, Math.floor(len / 1024))
    for (let i = 0; i < len; i += step) {
        hash ^= src.charCodeAt(i)
        hash = Math.imul(hash, 0x01000193)
    }
    const fnv1a = (hash >>> 0).toString(36)
    return detachShortString(`data:${len}:${head}:${mid}:${tail}:${fnv1a}`)
}

const dimensionCache = new Map<string, ImageDimensions>()

export const getCachedImageDimensions = (src: string): ImageDimensions | undefined => {
    if (!src) return undefined
    const key = toCacheKey(src)
    const dims = dimensionCache.get(key)
    if (!dims) return undefined
    // LRU 刷新访问序
    dimensionCache.delete(key)
    dimensionCache.set(key, dims)
    return dims
}

export const recordImageDimensions = (src: string, width: number, height: number): void => {
    if (!src) return
    if (!Number.isFinite(width) || !Number.isFinite(height)) return
    if (width <= 0 || height <= 0) return
    // 跳过 1x1 占位像素（如绝对路径图的透明 GIF 占位），避免把 1:1 脏比率写入缓存
    if (width <= 1 && height <= 1) return
    const key = toCacheKey(src)
    if (dimensionCache.has(key)) {
        dimensionCache.delete(key)
    }
    dimensionCache.set(key, { width: Math.round(width), height: Math.round(height) })
    while (dimensionCache.size > MAX_DIMENSION_CACHE_SIZE) {
        const oldestKey = dimensionCache.keys().next().value
        if (oldestKey === undefined) break
        dimensionCache.delete(oldestKey)
    }
}

/** 获取 <img> 的稳定尺寸缓存键：绝对路径图使用 `abs:${diskPath}`（不以临时 blob: URL 污染 LRU），
 *  普通图使用 currentSrc / src。 */
export const getImageDimensionKey = (img: HTMLImageElement): string => {
    const fileKey = img.getAttribute('data-markdown-image-key')
    if (fileKey) return 'file:' + fileKey
    const absPath = img.getAttribute('data-absolute-src')
    if (absPath) return `abs:${absPath}`
    return img.currentSrc || img.src
}

/** 从已加载的 <img> 记录尺寸（load 事件回调与渲染后扫描两路复用） */
export const recordImageElementDimensions = (img: HTMLImageElement): void => {
    if ((img.hasAttribute('data-absolute-src') || img.hasAttribute('data-markdown-file-src')) && img.naturalWidth <= 1 && img.naturalHeight <= 1) {
        return
    }
    recordImageDimensions(getImageDimensionKey(img), img.naturalWidth, img.naturalHeight)
}

/**
 * 按缓存尺寸给 <img> 生成预留空间的 style；未命中缓存返回 null（保持原状，
 * 首次加载仍会有一帧弹跳——此时才测得尺寸）。
 */
export const reservedImageStyle = (src: string): Record<string, string> | null => {
    const dims = getCachedImageDimensions(src)
    if (!dims) return null
    return { aspectRatio: `${dims.width} / ${dims.height}` }
}

/**
 * 虚拟列表 ResizeObserver 高度回退守卫：行内存在未加载完的图片时，行的真实
 * 高度是「加载中」的临时值，不允许把缓存高度改小——否则该行卸载后 spacer 按
 * 塌缩值渲染，scrollHeight 骤降触发浏览器钳制。
 */
export const shouldKeepCachedRowHeight = (
    cachedHeight: number | undefined,
    measuredHeight: number,
    hasIncompleteImages: boolean,
): boolean => {
    if (cachedHeight === undefined || !hasIncompleteImages) return false
    return measuredHeight < cachedHeight - 50
}
