import { getExtensionViewsBySlot } from './extension-registry.ts'
import { resolveLocalizedLabel } from './types.ts'
import type { ExtensionStartPage } from '../utils/start-page.ts'

export function extensionStartPages(locale: string) {
    const pages = getExtensionViewsBySlot('page').filter(view => view.mode === 'bundle')
    const options = new Map<string, { value: ExtensionStartPage; label: string }>()
    for (const entry of [...getExtensionViewsBySlot('sidebar-page'), ...getExtensionViewsBySlot('sidebar-section')]) {
        if (entry.mode !== 'bundle' || options.has(entry.extensionId)) continue
        // A section is an embedded widget, not a route. Prefer its home page
        // (e.g. Spaces), never guess between multiple detail pages.
        let target = entry
        if (entry.slot === 'sidebar-section') {
            const owned = pages.filter(page => page.extensionId === entry.extensionId)
            const home = owned.find(page => page.id === 'home') ?? (owned.length === 1 ? owned[0] : undefined)
            if (!home) continue
            target = home
        }
        // A view may be named after an action rather than the extension. Only
        // use its translations when they actually describe the extension name.
        const name = entry.extensionName || entry.extensionId
        const localizedName = typeof entry.label === 'object' && entry.label && Object.values(entry.label).includes(name)
            ? resolveLocalizedLabel(entry.label, locale, name)
            : name
        options.set(entry.extensionId, {
            value: `/ext/${entry.extensionId}/${encodeURIComponent(target.id)}`,
            label: localizedName,
        })
    }
    return [...options.values()]
}
