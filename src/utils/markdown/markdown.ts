import type MarkdownIt from 'markdown-it'
import { createMarkdownItInstance } from './markdown-config'
import { useToast } from '../../composables/useToast'
import { useWorkspaceViewer } from '../../composables/useWorkspaceViewer'

let syncRenderer: MarkdownIt | null = null

const getSyncRenderer = (): MarkdownIt => {
    if (!syncRenderer) {
        syncRenderer = createMarkdownItInstance({
            onCopySuccess: (_text, _element) => { useToast().success("复制成功!") },
            onFullscreen: (code: string, element: HTMLElement) => {
                // 从代码块头部取声明的语言（.code-language），透传给 openText 让 monaco 按语言高亮；
                // 无语言（空 fence）则交回 WorkspaceFileView 的内容猜。不拼到 history.state，走内存 target。
                const lang = element.closest('.code-header')?.querySelector('.code-language')?.textContent?.trim() || undefined
                useWorkspaceViewer().openText(code, undefined, lang)
            }
        })
    }
    return syncRenderer
}

const renderMermaidInContainer = async (container: HTMLElement, isStale?: () => boolean): Promise<void> => {
    const { initializeMermaid, renderMermaidInContainer: fillContainer } = await import('./mermaid-render')
    initializeMermaid()
    await fillContainer(container, isStale)
}

const md = {
    // 已挂载容器原地填充 .mermaid-diagram，避免整段 v-html 重写与媒体/轮播重建
    renderMermaidInContainer,

    // 同步渲染方法（不处理mermaid图表，首次调用惰性初始化渲染器）
    renderSync: (text: string): string => {
        return getSyncRenderer().render(text || "", { source: text })
    }
}

export default md
