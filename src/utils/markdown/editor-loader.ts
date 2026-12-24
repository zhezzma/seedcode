import type { MarkdownEditorRuntime } from './editor-contract'

declare global {
    interface Window { __seedMarkdownEditorRuntime?: MarkdownEditorRuntime }
}
let assets: Promise<{ script: string; style: string }> | undefined
let runtime: Promise<MarkdownEditorRuntime> | undefined

/** Only the packaged static files are retrieved; no app code is evaluated in the host. */
export function getMarkdownEditorAssets() {
    return assets ??= import('virtual:seed-markdown-editor-assets').then(async ({ scriptUrl, styleUrl }) => {
        const [script, style] = await Promise.all([scriptUrl, styleUrl].map(async url => {
            const response = await fetch(url)
            if (!response.ok) throw new Error('Markdown editor asset unavailable')
            return response.text()
        }))
        return { script, style }
    }).catch(error => { assets = undefined; throw error })
}

/** Host loads the exact same bundled script as Spaces, from the app's own origin. */
export function loadMarkdownEditor(): Promise<MarkdownEditorRuntime> {
    return runtime ??= import('virtual:seed-markdown-editor-assets').then(async ({ scriptUrl, styleUrl }) => {
        await Promise.all([
            new Promise<void>((resolve, reject) => {
                const link = document.createElement('link')
                link.rel = 'stylesheet'; link.href = styleUrl
                link.onload = () => resolve()
                link.onerror = () => { link.remove(); reject(new Error('Markdown editor style unavailable')) }
                document.head.append(link)
            }),
            new Promise<void>((resolve, reject) => {
                const script = document.createElement('script')
                script.src = scriptUrl
                script.onload = () => resolve()
                script.onerror = () => { script.remove(); reject(new Error('Markdown editor runtime unavailable')) }
                document.head.append(script)
            }),
        ])
        if (!window.__seedMarkdownEditorRuntime) throw new Error('Markdown editor initialization failed')
        return window.__seedMarkdownEditorRuntime
    }).catch(error => { runtime = undefined; throw error })
}
