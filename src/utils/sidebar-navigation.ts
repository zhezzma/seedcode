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
