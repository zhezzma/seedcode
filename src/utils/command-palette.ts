import type { Component } from "vue"

export type PaletteMode = "messages" | "commands"

export interface PaletteItem {
    id: string
    label: string
    detail?: string
    keywords?: string
    icon?: Component
}

export function filterPaletteItems<T extends PaletteItem>(items: readonly T[], query: string): T[] {
    const words = query.normalize("NFKC").toLowerCase().trim().split(/\s+/).filter(Boolean)
    return items.filter(item => {
        const text = [item.label, item.detail, item.keywords].filter(Boolean).join(" ").normalize("NFKC").toLowerCase()
        return words.every(word => text.includes(word))
    })
}

export function nextPaletteIndex(index: number, delta: -1 | 1, length: number): number {
    if (!length) return -1
    if (index < 0 || index >= length) return delta === 1 ? 0 : length - 1
    return (index + delta + length) % length
}
