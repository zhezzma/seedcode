import { NEW_SESSION_PATH } from './route-helpers.ts'

export type ExtensionStartPage = `/ext/${string}/${string}`
export type StartPage = 'last' | 'home' | ExtensionStartPage

function isExtensionPage(value: unknown): value is ExtensionStartPage {
    return typeof value === 'string' && /^\/ext\/[a-z0-9][a-z0-9_-]*\/(?!\.{1,2}$)[^/?#\\\s]+$/.test(value)
}

export function normalizeStartPage(value: unknown): StartPage {
    return value === 'last' || isExtensionPage(value) ? value : 'home'
}

// Restore standalone pages, not setup, search jumps or pairing fragments.
// Keep only the extension item ID needed to reopen a specific space.
export function normalizeLastPage(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined
    if ([NEW_SESSION_PATH, '/settings', '/logs', '/agents', '/models', '/extensions', '/prompts', '/mcp'].includes(value)) return value
    if (/^\/chat\/[\w-]+$/.test(value) || isExtensionPage(value)) return value
    const [path, query] = value.split('?', 2)
    if (isExtensionPage(path) && query && /^id=[\w.-]+$/.test(query)) return `${path}?${query}`
    return undefined
}
