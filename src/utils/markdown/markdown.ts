import { createMarkdownItInstance } from './markdown-config'
import { useToast } from '../../composables/useToast'
import { useWorkspaceViewer } from '../../composables/useWorkspaceViewer'

const syncRenderer = createMarkdownItInstance({
    onCopySuccess: (_text, _element) => { useToast().success("复制成功!") },
    onFullscreen: (code: string, element: HTMLElement) => {
        // 从代码块头部取声明的语言（.code-language），透传给 openText 让 monaco 按语言高亮；
        // 无语言（空 fence）则交回 WorkspaceFileView 的内容猜。不拼到 history.state，走内存 target。
        const lang = element.closest('.code-header')?.querySelector('.code-language')?.textContent?.trim() || undefined
        useWorkspaceViewer().openText(code, undefined, lang)
    }
})

const renderMermaidHtml = async (renderedHtml: string): Promise<string> => {
    if (!renderedHtml.includes('mermaid-loading')) {
        return renderedHtml
    }
    const { initializeMermaid, renderMermaidDiagrams } = await import('./mermaid-render')
    initializeMermaid()
    return renderMermaidDiagrams(renderedHtml)
}

const md = {
    // 异步渲染：先同步渲染，仅含待渲染 mermaid 图表时按需懒加载 mermaid 渲染模块
    render: async (text: string): Promise<string> => {
        const renderedHtml = syncRenderer.render(text || "", { source: text })
        return renderMermaidHtml(renderedHtml)
    },

    // 直接消费已有 syncHtml 做 mermaid 异步渲染，避免二次 markdown-it parse/highlight
    renderMermaidHtml,

    // 同步渲染方法（不处理mermaid图表）
    renderSync: (text: string): string => {
        return syncRenderer.render(text || "", { source: text })
    }
}

export default md
