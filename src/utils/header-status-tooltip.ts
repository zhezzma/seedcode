type HorizontalBounds = { left: number; right: number }
type ViewportBounds = HorizontalBounds & { top: number; bottom: number }
type IndicatorBounds = HorizontalBounds & { top: number; bottom: number }

const MARGIN = 8
const GAP = 6

/** Fit the natural-width tooltip inside both the visible viewport and the chat header. */
export function statusTooltipSpace(header: HorizontalBounds & { bottom: number }, viewport: ViewportBounds, indicator: IndicatorBounds) {
    const minX = Math.max(header.left, viewport.left) + MARGIN
    const maxX = Math.max(minX, Math.min(header.right, viewport.right) - MARGIN)
    const top = Math.max(header.bottom + GAP, indicator.bottom + GAP, viewport.top + MARGIN)
    const indicatorVisible = indicator.right > viewport.left && indicator.left < viewport.right &&
        indicator.bottom > viewport.top && indicator.top < viewport.bottom
    return {
        minX, maxX, top,
        width: Math.max(0, maxX - minX),
        height: indicatorVisible ? Math.max(0, viewport.bottom - MARGIN - top) : 0,
    }
}

/** Center directly under the indicator, shifting only when the bounds require it. */
export function statusTooltipLeft(indicator: HorizontalBounds, space: Pick<ReturnType<typeof statusTooltipSpace>, 'minX' | 'maxX'>, width: number) {
    const maxLeft = Math.max(space.minX, space.maxX - width)
    return Math.max(space.minX, Math.min((indicator.left + indicator.right - width) / 2, maxLeft))
}
