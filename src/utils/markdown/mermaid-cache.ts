const MAX_MERMAID_CACHE_ENTRIES = 100
const MAX_MERMAID_CACHE_CHARS = 5 * 1024 * 1024

// key: `${isDark ? 'dark' : 'light'}:${code}`, value: svg html
const mermaidCache = new Map<string, string>()
let mermaidCacheChars = 0

export function getMermaidCache(key: string): string | undefined {
  const value = mermaidCache.get(key)
  if (value === undefined) return undefined
  // 真 LRU：命中时移到末尾保活
  mermaidCache.delete(key)
  mermaidCache.set(key, value)
  return value
}

export function setMermaidCache(key: string, svg: string): void {
  const entryChars = key.length + svg.length
  const existing = mermaidCache.get(key)
  if (existing !== undefined) {
    mermaidCacheChars -= key.length + existing.length
    mermaidCache.delete(key)
  }
  // 单条超预算时跳过写入，避免清空全部已有条目后仍超限
  if (entryChars > MAX_MERMAID_CACHE_CHARS) return
  mermaidCache.set(key, svg)
  mermaidCacheChars += entryChars
  while (mermaidCache.size > MAX_MERMAID_CACHE_ENTRIES || mermaidCacheChars > MAX_MERMAID_CACHE_CHARS) {
    const oldest = mermaidCache.entries().next().value
    if (!oldest) break
    mermaidCache.delete(oldest[0])
    mermaidCacheChars -= oldest[0].length + oldest[1].length
  }
}

export function isMermaidDarkTheme(): boolean {
  if (typeof document !== 'undefined') {
    return document.documentElement?.getAttribute('data-theme') === 'dark'
  }
  return false
}
