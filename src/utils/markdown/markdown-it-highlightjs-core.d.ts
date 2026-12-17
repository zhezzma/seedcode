declare module 'markdown-it-highlightjs/core.js' {
    import type MarkdownIt from 'markdown-it'
    import type { HLJSApi, LanguageFn } from 'highlight.js'

    export interface HighlightOptions {
        auto?: boolean
        code?: boolean
        register?: Record<string, LanguageFn>
        registerAliases?: Record<string, string | string[]>
        inline?: boolean
        hljs?: HLJSApi
        ignoreIllegals?: boolean
    }

    const core: ((md: MarkdownIt, opts?: HighlightOptions) => void) & {
        defaults: {
            auto: boolean
            code: boolean
            inline: boolean
            ignoreIllegals: boolean
        }
    }

    export default core
}
