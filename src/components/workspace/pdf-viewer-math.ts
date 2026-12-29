/**
 * 内嵌 PDF 查看器（PdfJsViewer）的纯几何计算：连续滚动布局下的页面定位、缩放锚点换算、
 * 滚轮缩放系数。无 DOM 依赖，便于单测；布局常量须与 PdfJsViewer 的 .pdf-pages / .pdf-page 样式一致。
 */

/** 页间距与内容区四周留白（CSS px，不随缩放变化）。 */
export const PAGE_GAP = 12
export const PAGE_PADDING = 12
/** 缩放范围（相对 PDF 原始尺寸，1 = 每 PDF 点一个 CSS 像素，即 72dpi）。 */
export const MIN_SCALE = 0.25
export const MAX_SCALE = 5
/** 滚轮 / 触控板缩放系数：deltaY=100（滚轮一格）放大 1.25 倍；取指数使放大与缩小互逆。 */
const WHEEL_ZOOM_SENSITIVITY = Math.log(1.25) / 100

/** 单页在 scale=1 时的尺寸（CSS px）。 */
export interface PageSize {
    width: number
    height: number
}

/** default：页宽适配且不超过 100%；fit-width：严格按宽度适配；custom：用户手动缩放过。 */
export type ZoomMode = 'default' | 'fit-width' | 'custom'

export function clampScale(scale: number): number {
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale))
}

/** 内容区总宽：至少铺满可视宽度；最宽的页更宽时按它撑开，交给横向滚动。 */
export function contentWidth(sizes: readonly PageSize[], scale: number, viewportWidth: number): number {
    let widest = 0
    for (const size of sizes) widest = Math.max(widest, size.width)
    return Math.max(viewportWidth, widest * scale + 2 * PAGE_PADDING)
}

/** 第 page 页（1 起）的顶边在内容坐标系中的偏移：只取决于它前面各页的高度。 */
export function pageTop(sizes: readonly PageSize[], page: number, scale: number): number {
    let top = PAGE_PADDING
    for (let index = 0; index < page - 1; index++) top += (sizes[index]?.height ?? 0) * scale + PAGE_GAP
    return top
}

/** 第 page 页（1 起）在内容坐标系中的左上角。窄页在内容区内水平居中，宽页贴左留白。 */
export function pageOrigin(sizes: readonly PageSize[], page: number, scale: number, viewportWidth: number): { left: number; top: number } {
    const free = contentWidth(sizes, scale, viewportWidth) - 2 * PAGE_PADDING - (sizes[page - 1]?.width ?? 0) * scale
    return { left: PAGE_PADDING + Math.max(0, free / 2), top: pageTop(sizes, page, scale) }
}

/** 内容坐标系的纵向偏移落在第几页（1 起）：页间空隙算上一页，越过末尾算最后一页；无页返回 0。 */
export function pageAtOffset(sizes: readonly PageSize[], offset: number, scale: number): number {
    let top = PAGE_PADDING
    for (let index = 0; index < sizes.length; index++) {
        top += sizes[index]!.height * scale
        if (offset < top + PAGE_GAP) return index + 1
        top += PAGE_GAP
    }
    return sizes.length
}

/** 可用宽度 = 可视宽度 − 左右留白；页面尺寸非法时退回 100%，避免 NaN 传进样式。 */
function usableScale(pageWidth: number, viewportWidth: number): number {
    const usable = viewportWidth - 2 * PAGE_PADDING
    return Number.isFinite(pageWidth) && pageWidth > 0 && usable > 0 ? clampScale(usable / pageWidth) : 1
}

/** 默认缩放：页宽适配可视宽度，但不超过 100%——同 Chrome/Edge 原生查看器的默认档位，
 *  宽面板下不把页面放大到整栏宽，正文保持 1:1 的可读尺寸。 */
export function defaultScale(pageWidth: number, viewportWidth: number): number {
    return Math.min(usableScale(pageWidth, viewportWidth), 1)
}

/** 「适应宽度」缩放：严格按宽度适配，允许超过 100%（用户显式选择）。 */
export function fitWidthScale(pageWidth: number, viewportWidth: number): number {
    return usableScale(pageWidth, viewportWidth)
}

/** 内容坐标系中的不动点：缩放前锚点落在第几页、距该页左上角多远（可落在页间空隙里）。 */
export interface ZoomAnchor {
    page: number
    offsetX: number
    offsetY: number
}

/** 把滚动容器客户区内的一个点（anchorX/Y 相对容器左上角）换算成内容锚点。 */
export function anchorAt(
    sizes: readonly PageSize[], scale: number, viewportWidth: number,
    scrollLeft: number, scrollTop: number, anchorX: number, anchorY: number,
): ZoomAnchor {
    const x = scrollLeft + anchorX
    const y = scrollTop + anchorY
    const page = Math.max(1, pageAtOffset(sizes, y, scale))
    const origin = pageOrigin(sizes, page, scale, viewportWidth)
    return { page, offsetX: x - origin.left, offsetY: y - origin.top }
}

/** 缩放到 newScale 后，让同一内容点仍落在容器内同一位置所需的滚动偏移（不为负）。 */
export function scrollForAnchor(
    sizes: readonly PageSize[], anchor: ZoomAnchor, oldScale: number, newScale: number,
    viewportWidth: number, anchorX: number, anchorY: number,
): { left: number; top: number } {
    const ratio = newScale / oldScale
    const origin = pageOrigin(sizes, anchor.page, newScale, viewportWidth)
    return {
        left: Math.max(0, origin.left + anchor.offsetX * ratio - anchorX),
        top: Math.max(0, origin.top + anchor.offsetY * ratio - anchorY),
    }
}

/** 滚动锚点：视口中点处的内容点（所在页 + 距该页顶边的偏移）。页尺寸回填会改变其后所有页的位置，
 *  回填前后各算一次即可把 scrollTop 补回去，让视口里正在看的内容保持不动（页码也随之不错位）。 */
export interface ScrollAnchor {
    page: number
    offsetY: number
}

/** 记录视口中点所在的内容点（无页时按第 1 页计，退化为原样返回）。 */
export function scrollAnchorAt(sizes: readonly PageSize[], scrollTop: number, viewportHeight: number, scale: number): ScrollAnchor {
    const y = scrollTop + viewportHeight / 2
    const page = Math.max(1, pageAtOffset(sizes, y, scale))
    return { page, offsetY: y - pageTop(sizes, page, scale) }
}

/** 页尺寸变化后，让 anchor 记录的内容点仍落在视口中点所需的 scrollTop（不为负）。 */
export function scrollTopForAnchor(sizes: readonly PageSize[], anchor: ScrollAnchor, viewportHeight: number, scale: number): number {
    return Math.max(0, pageTop(sizes, anchor.page, scale) + anchor.offsetY - viewportHeight / 2)
}

/** 滚轮 / 触控板捏合的缩放系数：deltaMode 为行（1）×16、页（2）×100 归一到像素。 */
export function wheelZoomFactor(deltaY: number, deltaMode: number): number {
    const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? 100 : 1
    return Math.exp(-deltaY * unit * WHEEL_ZOOM_SENSITIVITY)
}
