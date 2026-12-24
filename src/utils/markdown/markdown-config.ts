import MarkdownIt from 'markdown-it'
import mila from 'markdown-it-link-attributes'
import mk from "@vscode/markdown-it-katex";
import mdhljs from 'markdown-it-highlightjs/core.js'
import mdct from './markdown-it-code-title.ts'
import hljs from './hljs.ts'
import markdownItMermaid from "./markdown-it-mermaid.ts"
import markdownItCarousel from "./markdown-it-carousel.ts"

const katexPlugin = typeof mk === 'function'
    ? mk
    : (mk as unknown as { default: typeof mk }).default

const MAX_HIGHLIGHT_CACHE_ENTRIES = 256
const MAX_HIGHLIGHT_CACHE_CHARS = 2 * 1024 * 1024
const highlightCache = new Map<string, string>()
let highlightCacheChars = 0

/** 代码高亮有界 LRU 包装：流式输出前序代码块与虚拟列表重挂载命中 O(1)，避免重复跑 highlight.js */
function wrapHighlightWithLru(
    baseHighlight: NonNullable<MarkdownIt['options']['highlight']>,
): NonNullable<MarkdownIt['options']['highlight']> {
    return (code: string, lang: string, attrs: string): string => {
        const key = `${lang}\0${code}`
        const cached = highlightCache.get(key)
        if (cached !== undefined) {
            highlightCache.delete(key)
            highlightCache.set(key, cached)
            return cached
        }
        const highlighted = baseHighlight(code, lang, attrs)
        const entryChars = key.length + highlighted.length
        // 单块超预算不写入缓存，防止单条大块代码挤空整个 LRU
        if (entryChars <= MAX_HIGHLIGHT_CACHE_CHARS / 4) {
            highlightCache.set(key, highlighted)
            highlightCacheChars += entryChars
            while (
                highlightCache.size > MAX_HIGHLIGHT_CACHE_ENTRIES ||
                highlightCacheChars > MAX_HIGHLIGHT_CACHE_CHARS
            ) {
                const oldest = highlightCache.entries().next().value
                if (!oldest) break
                highlightCache.delete(oldest[0])
                highlightCacheChars -= oldest[0].length + oldest[1].length
            }
        }
        return highlighted
    }
}



export interface MarkdownConfigOptions {
    portable?: boolean
    onCopySuccess?: (text: string, element: HTMLElement) => void
    onFullscreen?: (text: string, element: HTMLElement) => void
}

export function createMarkdownItInstance(options: MarkdownConfigOptions = {}): MarkdownIt {
    const md = new MarkdownIt({
        linkify: true,
        breaks: true,
    }).disable('code') // disable('code')告诉 markdown-it 实例，让它忽略"缩进代码块"的解析规则。

    if (!options.portable) md.use(mdct, {
        svg: `<svg fill="none" viewBox="0 0 24 24" width="1em" height="1em"><path fill="currentColor" d="M2 2h13v5.5h-2V4H4v9h3.5v2H2V2zm7 7h13v13H9V9zm2 2v9h9v-9h-9z"></path></svg>`,
        onCopySuccess: options.onCopySuccess,
        onFullscreen: options.onFullscreen,
    })
    md.use(mdhljs, { hljs, auto: false, ignoreIllegals: true })
    if (md.options.highlight) {
        md.options.highlight = wrapHighlightWithLru(md.options.highlight)
    }
    md.use(mila, { attrs: { target: '_blank', rel: 'noopener' } })
    const mathOptions = { throwOnError: false, errorColor: " #cc0000", enableBareBlocks: true, enableMathBlockInHtml: false, enableMathInlineInHtml: false, enableFencedBlocks: true, ...(options.portable ? { output: "mathml" } : {}) }
    md.use(katexPlugin, mathOptions)
    if (!options.portable) {
        md.use(markdownItMermaid)
        md.use(markdownItCarousel)
    }

    return md
}