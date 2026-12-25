/** null = initial extension-only default; [] = intentionally unpinned all. */
export function normalizeSidebarPins(value: unknown): string[] | null {
    if (!Array.isArray(value)) return null
    return [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0))]
}

export function initialSidebarPins(entries: readonly { id: string; extension: boolean }[]): string[] {
    return entries.filter(entry => entry.extension).slice(0, 4).map(entry => entry.id)
}

export function toggleSidebarPin(pins: readonly string[], id: string): string[] {
    return pins.includes(id) ? pins.filter(pin => pin !== id) : [...pins, id]
}

/**
 * An extension-owned hidden chat has no separate sidebar session row.
 * Its unique sidebar-page is the destination, even after an entry page redirects to chat.
 * Do not guess between multiple sidebar pages or select a visible/disabled/deleted chat.
 */
export function hiddenSessionSidebarPage<T extends { extensionId: string }>(
    session: {
        ownerExtensionId?: string
        hiddenFromListings?: boolean
        ownerDisabled?: boolean
        deleted?: boolean
        sessionCategory?: string
        origin?: Readonly<Record<string, unknown>>
    } | null | undefined,
    pages: readonly T[],
): T | undefined {
    if (!session?.hiddenFromListings || session.ownerDisabled || session.deleted) return undefined
    // Shared sessions declare a bound owner. Native hidden sessions can instead
    // declare an origin/category with the extension's own identity (both must
    // agree; a category alone is not sufficient to identify the destination).
    const category = session.sessionCategory
    const nativeId = category && session.origin && Object.hasOwn(session.origin, category)
        && session.origin[category] != null ? category : undefined
    const owner = session.ownerExtensionId ?? nativeId
    if (!owner) return undefined
    const owned = pages.filter(page => page.extensionId === owner)
    return owned.length === 1 ? owned[0] : undefined
}

type MenuBounds = { left: number; top: number; width: number; height: number }

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max))

/** Prefer a side-aligned submenu; narrow visual viewports fall back above/below. */
export function sidebarMenuPlacement(anchor: MenuBounds, viewport: MenuBounds, contentHeight = 400) {
    const gap = 8
    const edgeX = Math.min(gap, viewport.width / 4)
    const edgeY = Math.min(gap, viewport.height / 4)
    const minX = viewport.left + edgeX
    const maxX = viewport.left + viewport.width - edgeX
    const minY = viewport.top + edgeY
    const maxY = viewport.top + viewport.height - edgeY
    const width = Math.max(0, Math.min(Math.max(anchor.width, 236), maxX - minX))
    const maxHeight = Math.max(0, Math.min(400, maxY - minY))
    const height = Math.min(contentHeight, maxHeight)
    const right = anchor.left + anchor.width + gap
    const left = anchor.left - gap - width
    if (right + width <= maxX || left >= minX) {
        return {
            width, maxHeight,
            left: clamp(right + width <= maxX ? right : left, minX, maxX - width),
            top: clamp(anchor.top, minY, maxY - height),
        }
    }

    const belowStart = clamp(anchor.top + anchor.height + gap, minY, maxY)
    const aboveEnd = clamp(anchor.top - gap, minY, maxY)
    const below = maxY - belowStart
    const above = aboveEnd - minY
    const showAbove = below < height && above > below
    const available = Math.min(maxHeight, showAbove ? above : below)
    return {
        width,
        maxHeight: available,
        left: clamp(anchor.left, minX, maxX - width),
        top: showAbove ? aboveEnd - Math.min(contentHeight, available) : belowStart,
    }
}
