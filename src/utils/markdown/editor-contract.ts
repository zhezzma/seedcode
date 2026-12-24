export interface MarkdownEditorOptions {
    content: string
    readonly?: boolean
    locale?: string
    onChange?: (content: string) => void
    uploadImage?: (file: File) => Promise<string>
    onError?: (error: Error) => void
    /** Optional host-scoped image resolution; document source stays unchanged. */
    resolveImage?: (src: string, signal: AbortSignal) => Promise<{ url: string; release?: () => void } | null>
}
export interface MarkdownEditorHandle {
    getMarkdown(): string
    setMarkdown(content: string): void
    setReadonly(value: boolean): void
    insertImage(file: File): Promise<void>
    destroy(): Promise<void>
}
export interface MarkdownEditorRuntime {
    mountMarkdownEditor(container: HTMLElement, options: MarkdownEditorOptions): Promise<MarkdownEditorHandle>
}
