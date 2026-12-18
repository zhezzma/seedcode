import MarkdownIt from 'markdown-it'
import type { DisplayBlock, DisplayMessage } from '../composables/useChatMessages.ts'
import markdownItCarousel from './markdown/markdown-it-carousel.ts'
import { resolveMediaUrl } from './media-url.ts'

const galleryMarkdown = new MarkdownIt({ linkify: true, breaks: true })
    .disable('code')
    .use(markdownItCarousel)
const MARKDOWN_IMAGE_CACHE_MAX = 500
const markdownImageCache = new Map<string, string[]>()

/** 定长双 32-bit FNV-1a + length 指纹 Key：避免 500 篇整段长 Markdown 原文挂在模块级 Map key 上长期阻断 GC。 */
const fingerprintMarkdownText = (text: string): string => {
    let h1 = 0x811c9dc5
    let h2 = 0x050c5d1f
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i)
        h1 ^= c
        h1 = Math.imul(h1, 0x01000193)
        h2 ^= (c + i) & 0xffff
        h2 = Math.imul(h2, 0x01000193)
    }
    return `${text.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`
}

type MarkdownTokenLike = {
    type: string
    content: string
    children?: MarkdownTokenLike[] | null
    attrGet: (name: string) => string | null
}

const extractMarkdownImageSources = (text: string, writeCache = true): string[] => {
    // Markdown 图片语法（含 carousel 块与引用式图片）均包含 '!['，无此标记可安全跳过完整 AST 解析
    if (!text || !text.includes('![')) return []

    const cacheKey = fingerprintMarkdownText(text)
    const cached = markdownImageCache.get(cacheKey)
    if (cached) {
        // 刷新 LRU 热度，让当前会话的活跃历史块留在缓存中
        markdownImageCache.delete(cacheKey)
        markdownImageCache.set(cacheKey, cached)
        return cached
    }

    const sources: string[] = []

    const visit = (tokens: MarkdownTokenLike[]) => {
        for (const token of tokens) {
            if (token.type === 'image') {
                const source = token.attrGet('src')
                if (source) sources.push(source)
            }

            if (token.children) visit(token.children)
        }
    }

    visit(galleryMarkdown.parse(text, {}) as MarkdownTokenLike[])

    if (writeCache) {
        if (markdownImageCache.size >= MARKDOWN_IMAGE_CACHE_MAX) {
            const oldestKey = markdownImageCache.keys().next().value
            if (oldestKey !== undefined) markdownImageCache.delete(oldestKey)
        }
        markdownImageCache.set(cacheKey, sources)
    }
    return sources
}

/** 测试可见的缓存尺寸查询（用于验证流式活跃块不污染 LRU 缓存） */
export const getMarkdownImageCacheSize = (): number => markdownImageCache.size

export const resolveDisplayImageSrc = (
    source: DisplayBlock['source'],
    apiBaseUrl?: string,
): string => {
    if (!source || source.type !== 'url') return ''
    const url = source.url || ''
    if (!url) return ''
    return apiBaseUrl ? (resolveMediaUrl(url, apiBaseUrl) || '') : url
}

export const collectSessionImageSources = (
    messages: DisplayMessage[],
    apiBaseUrl: string,
): string[] => {
    const result: string[] = []
    const seen = new Set<string>()

    const append = (source: string | undefined) => {
        const resolved = resolveMediaUrl(source, apiBaseUrl) || ''
        if (!resolved || seen.has(resolved)) return
        seen.add(resolved)
        result.push(resolved)
    }

    for (const message of messages) {
        const isStreamingMessage = message.id === 'streaming-pending'
        for (const block of message.blocks || []) {
            if (block.type === 'image') {
                append(resolveDisplayImageSrc(block.source, apiBaseUrl))
                continue
            }

            if ((block.type === 'text' || block.type === 'thinking') && block.text) {
                const isLiveBlock = isStreamingMessage || block.streaming === true || block.active === true
                for (const source of extractMarkdownImageSources(block.text, !isLiveBlock)) {
                    append(source)
                }
            }
        }
    }

    return result
}
