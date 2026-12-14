const MAX_MERMAID_CACHE_ENTRIES = 100

export const mermaidCache = new Map<string, string>() // key: `${isDark ? 'dark' : 'light'}:${code}`, value: svg html

export function setMermaidCache(key: string, svg: string): void {
  if (!mermaidCache.has(key) && mermaidCache.size >= MAX_MERMAID_CACHE_ENTRIES) {
    const oldestKey = mermaidCache.keys().next().value
    if (oldestKey !== undefined) {
      mermaidCache.delete(oldestKey)
    }
  }
  mermaidCache.set(key, svg)
}

export const mermaidState = {
  isDark: false,
}

export function isMermaidDarkTheme(): boolean {
  if (typeof document !== 'undefined') {
    const theme = document.documentElement?.getAttribute('data-theme')
    if (theme === 'dark') return true
    if (theme === 'light') return false
  }
  return mermaidState.isDark
}
