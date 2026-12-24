import { createMarkdownItInstance } from './markdown-config'
import type MarkdownIt from 'markdown-it'

// Isolated documents share parsing, highlighting and math, not host chat controls.
let renderer: MarkdownIt | undefined
const styles = `<style>
.seed-markdown { line-height:1.65; overflow-wrap:anywhere; color:inherit }
.seed-markdown h1,.seed-markdown h2,.seed-markdown h3,.seed-markdown h4 { line-height:1.3; margin:1.1em 0 .5em }
.seed-markdown p,.seed-markdown ul,.seed-markdown ol { margin:.65em 0 }
.seed-markdown ol,.seed-markdown ul { padding-inline-start:1.65em }
.seed-markdown a { color:var(--color-info,#0366d6); text-decoration:underline }
.seed-markdown blockquote { margin:1em 0; padding:.2em 1em; border-inline-start:3px solid var(--space-border,#aaa); opacity:.85 }
.seed-markdown pre { background:var(--color-base-200,#eee); padding:1em; border-radius:8px; overflow:auto; white-space:pre }
.seed-markdown code { font-family:ui-monospace,monospace; font-size:.9em }
.seed-markdown :not(pre)>code { background:var(--color-base-200,#eee); padding:.15em .35em; border-radius:4px }
.seed-markdown table { border-collapse:collapse; display:block; max-width:100%; overflow:auto }
.seed-markdown th,.seed-markdown td { border:1px solid var(--space-border,#aaa); padding:.4em .7em }
.seed-markdown th { background:var(--color-base-200,#eee); text-align:left }
.seed-markdown img { max-width:100%; height:auto }
.seed-markdown hr { border:0; border-top:1px solid var(--space-border,#aaa) }
.seed-markdown .katex-block { overflow:auto; text-align:center }
.seed-markdown .hljs-keyword,.seed-markdown .hljs-selector-tag,.seed-markdown .hljs-literal { color:#b52a55 }
.seed-markdown .hljs-string,.seed-markdown .hljs-attr { color:#16805a }
.seed-markdown .hljs-number,.seed-markdown .hljs-title { color:#356dc0 }
.seed-markdown .hljs-comment { color:var(--space-muted,#777) }
[data-theme="dark"] .seed-markdown .hljs-keyword,[data-theme="dark"] .seed-markdown .hljs-literal { color:#ff88aa }
[data-theme="dark"] .seed-markdown .hljs-string,[data-theme="dark"] .seed-markdown .hljs-attr { color:#8ad9aa }
[data-theme="dark"] .seed-markdown .hljs-number,[data-theme="dark"] .seed-markdown .hljs-title { color:#92baff }
</style>`
export function renderPortableMarkdown(content: string): string {
    if (typeof content !== 'string' || content.length > 512 * 1024) {
        throw new Error('Markdown must be a string of at most 512 Ki characters')
    }
    renderer ??= createMarkdownItInstance({ portable: true })
    return styles + '<div class="seed-markdown">' + renderer.render(content, { source: content }) + '</div>'
}
