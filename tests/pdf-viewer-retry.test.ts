import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

// 执行 SFC 中真实的页渲染/重试函数，仅替换 DOM 与 pdf.js I/O。
// TextLayer.render() 像 pdf.js 的流读取失败一样首次 reject；update 仅重排旧文字，不重取文本。
const script = readFileSync(new URL('../src/components/workspace/PdfJsViewer.vue', import.meta.url), 'utf8')
    .match(/<script setup lang="ts">([\s\S]*?)<\/script>/)![1]
const parsed = ts.createSourceFile('viewer.ts', script, ts.ScriptTarget.Latest, true)
const functions = parsed.statements.filter((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && ['renderPage', 'retryPage', 'isLive'].includes(node.name?.text ?? ''))
assert.equal(functions.length, 3)
const source = ts.transpile(functions.map(node => node.getText(parsed)).join('\n'), { target: ts.ScriptTarget.ES2022 })

test('PDF 文本层首次流读取失败：页内重试创建新文本层，恢复真实文本而非仅重排旧层', async () => {
    const layers: Array<{ removed: boolean; text: string }> = []
    let renders = 0
    let updates = 0
    const firstRenderDone = { value: false }
    const failedPages = { value: new Map<number, string>() }
    const canvas = { width: 0, height: 0, dataset: {} as Record<string, unknown>, getContext: () => ({}) }
    const state = { canvas, textLayer: null, text: null, task: null, page: null, token: 0 }
    const activePages = new Map([[1, state]])
    const pdfPage = {
        getViewport: () => ({ width: 100, height: 100, userUnit: 1 }),
        render: () => ({ promise: Promise.resolve(), cancel() {} }),
        streamTextContent: () => ({}),
    }
    const document = {
        createElement() {
            const layer = { removed: false, text: '', className: '', style: { setProperty() {} },
                remove() { this.removed = true } }
            layers.push(layer)
            return layer
        },
    }
    const pdfjs = {
        OutputScale: class { sx = 1; sy = 1; scaled = false; limitCanvas() {} },
        TextLayer: class {
            config: { container: { text: string } }
            constructor(config: { container: { text: string } }) { this.config = config }
            async render() {
                if (++renders === 1) throw new Error('text stream failed')
                this.config.container.text = 'Recovered text'
            }
            update() { updates++ }
            cancel() {}
        },
        RenderingCancelledException: class extends Error {},
        AbortException: class extends Error {},
    }
    const api = new Function('env', `
        const { activePages, pageElements, runtime, pdfDocument, scale, maxCanvasPixels, MAX_CANVAS_EDGE,
            failedPages, firstRenderDone, disposed, document, console } = env;
        const activate = () => { throw new Error('expected active page') };
        ${source}
        return { renderPage, retryPage };
    `)({
        activePages, pageElements: new Map([[1, { append() {} }]]),
        runtime: { pdfjs }, pdfDocument: { getPage: async () => pdfPage },
        scale: { value: 1 }, maxCanvasPixels: 1024, MAX_CANVAS_EDGE: 8192,
        failedPages, firstRenderDone, disposed: false, document,
        console: { warn() {} },
    })
    await api.renderPage(1)
    assert.match(failedPages.value.get(1) ?? '', /text stream failed/)
    assert.equal(renders, 1)
    api.retryPage(1)
    for (let i = 0; i < 8; i++) await Promise.resolve()
    assert.equal(failedPages.value.has(1), false)
    assert.equal(renders, 2, '失败的文本流必须重新读取，update 无法恢复')
    assert.equal(updates, 0)
    assert.equal(layers[0].removed, true)
    assert.equal(layers[1].text, 'Recovered text')
})
