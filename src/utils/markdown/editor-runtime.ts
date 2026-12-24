// This entry is bundled once for both the host DOM and sandboxed Spaces.
import { CrepeBuilder } from '@milkdown/crepe/builder'
import { listenerConfigCtx } from '@milkdown/kit/plugin/listener'
import { uploadConfig, uploadPlugin } from '@milkdown/kit/plugin/upload'
import { editorViewCtx } from '@milkdown/kit/core'
import { blockEdit } from '@milkdown/crepe/feature/block-edit'
import { cursor } from '@milkdown/crepe/feature/cursor'
import { listItem } from '@milkdown/crepe/feature/list-item'
import { table } from '@milkdown/crepe/feature/table'
import { toolbar } from '@milkdown/crepe/feature/toolbar'
import { frontmatter } from '@milkdown/crepe/feature/frontmatter'
import { placeholder } from '@milkdown/crepe/feature/placeholder'
import { linkTooltip } from '@milkdown/crepe/feature/link-tooltip'
import { latex } from '@milkdown/crepe/feature/latex'
import { codeMirror } from '@milkdown/crepe/feature/code-mirror'
import { imageSchema } from '@milkdown/kit/preset/commonmark'
import { $view } from '@milkdown/kit/utils'
import '@milkdown/crepe/theme/common/style.css'
import '@milkdown/crepe/theme/frame.css'
import './editor-theme.css'
import type { MarkdownEditorHandle, MarkdownEditorOptions } from './editor-contract'

export async function mountMarkdownEditor(container: HTMLElement, options: MarkdownEditorOptions): Promise<MarkdownEditorHandle> {
    if (!(container instanceof HTMLElement) || typeof options?.content !== 'string') throw new Error('Invalid Markdown editor options')
    const zh = options.locale?.startsWith('zh')
    let disposed = false
    let ready = false
    let last = options.content
    const crepe = new CrepeBuilder({
        root: container, defaultValue: options.content, preserveSource: true,
        ariaLabel: zh ? 'Markdown 编辑器' : 'Markdown editor',
        locale: zh ? {
            'placeholder.text': '开始输入…', 'format.bold': '加粗', 'format.italic': '斜体',
            'format.strikethrough': '删除线', 'format.inlineCode': '行内代码', 'format.link': '链接',
            'block.paragraph': '正文', 'block.heading1': '一级标题', 'block.heading2': '二级标题',
            'block.bulletList': '无序列表', 'block.orderedList': '有序列表', 'block.taskList': '任务列表',
            'block.table': '表格', 'block.codeBlock': '代码块', 'block.quote': '引用',
            'block.heading3': '三级标题', 'block.heading4': '四级标题', 'block.heading5': '五级标题', 'block.heading6': '六级标题',
            'block.divider': '分隔线', 'block.mathBlock': '数学公式', 'block.frontmatter': '文档属性',
            'format.inlineMath': '行内公式', 'format.footnote': '脚注', 'blockHandle.add': '新增内容块',
            'slashMenu.textGroup': '文本', 'slashMenu.listGroup': '列表', 'slashMenu.advancedGroup': '高级',
            'slashMenu.text': '正文', 'slashMenu.bulletList': '无序列表', 'slashMenu.orderedList': '有序列表',
            'slashMenu.taskList': '任务列表', 'slashMenu.codeBlock': '代码块', 'slashMenu.math': '公式',
            'code.searchLanguage': '搜索语言', 'code.noResult': '无结果', 'code.noLanguage': '纯文本', 'code.copy': '复制',
            'code.edit': '编辑', 'code.hide': '隐藏', 'code.preview': '预览', 'code.previewLoading': '加载中…',
            'table.addRow': '添加行', 'table.addColumn': '添加列', 'table.deleteRow': '删除行', 'table.deleteColumn': '删除列',
            'table.alignLeft': '左对齐', 'table.alignCenter': '居中', 'table.alignRight': '右对齐',
            'frontmatter.source': '源代码', 'frontmatter.addProperty': '添加属性', 'frontmatter.propertyName': '属性名称',
            'frontmatter.empty': '无属性', 'frontmatter.type.text': '文本', 'frontmatter.type.number': '数字',
            'frontmatter.type.checkbox': '复选框', 'frontmatter.type.date': '日期', 'frontmatter.type.datetime': '日期和时间',
            'frontmatter.type.list': '列表', 'frontmatter.removeProperty': '删除 {key}',
            'footnote.goToDefinition': '前往脚注', 'footnote.goToReference': '返回正文', 'footnote.addDefinition': '添加脚注内容',
            'footnote.removeReference': '移除脚注', 'footnote.content': '脚注内容', 'footnote.menu': '脚注',
            'link.placeholder': '粘贴链接…', 'link.copy': '复制链接', 'link.edit': '编辑链接',
            'link.remove': '移除链接', 'common.confirm': '确认',
        } : undefined,
    })
    crepe.addFeature(cursor).addFeature(listItem).addFeature(table).addFeature(codeMirror).addFeature(latex, { katexOptions: { trust: false } })
        .addFeature(frontmatter).addFeature(linkTooltip).addFeature(blockEdit).addFeature(toolbar).addFeature(placeholder)
    if (options.resolveImage) {
        const resolveImage = options.resolveImage
        crepe.editor.use($view(imageSchema.node, () => node => {
            const dom = document.createElement('img')
            dom.alt = node.attrs.alt
            dom.title = node.attrs.title
            dom.loading = 'lazy'
            const abort = new AbortController()
            let release: (() => void) | undefined
            void resolveImage(node.attrs.src, abort.signal).then(result => {
                if (!result) return
                if (abort.signal.aborted) { result.release?.(); return }
                release = result.release
                dom.src = result.url
            }).catch(() => {})
            return {
                dom,
                ignoreMutation: () => true,
                update(next) {
                    if (next.type !== node.type || next.attrs.src !== node.attrs.src) return false
                    dom.alt = next.attrs.alt; dom.title = next.attrs.title
                    return true
                },
                destroy() { abort.abort(); release?.() },
            }
        }))
    }
    const uploadImage = options.uploadImage
    if (uploadImage) {
        crepe.editor.config(ctx => ctx.update(uploadConfig.key, prev => ({
            ...prev, enableHtmlFileUploader: true,
            uploader: async (files, schema) => {
                const nodes = []
                for (const file of Array.from(files)) {
                    try {
                        const src = await uploadImage(file)
                        if (!disposed) nodes.push(schema.nodes.image.create({ src, alt: file.name, title: '' }))
                    } catch (error) { options.onError?.(error instanceof Error ? error : new Error(String(error))) }
                }
                return nodes
            },
        }))).use(uploadPlugin)
    }
    crepe.editor.config(ctx => ctx.set(listenerConfigCtx, { debounce: 0 }))
    crepe.on(listener => {
        listener.markdownUpdated((_ctx, markdown, _previous, info) => {
            if (disposed || !ready || markdown === last || (info.origins.length > 0 && info.origins.every(origin => origin === 'host'))) return
            last = markdown
            options.onChange?.(markdown)
        })
    })
    try {
        await crepe.create()
        crepe.setReadonly(Boolean(options.readonly))
        ready = true
    } catch (error) {
        await crepe.destroy()
        throw error
    }
    return {
        getMarkdown: () => crepe.getMarkdown(),
        setMarkdown(content) {
            if (disposed || typeof content !== 'string') return
            last = content
            if (crepe.getMarkdown() !== content) crepe.setMarkdown(content, { origin: 'host' })
        },
        setReadonly(value) { if (!disposed) crepe.setReadonly(value) },
        async insertImage(file) {
            if (disposed || crepe.readonly || !uploadImage) throw new Error('Image upload unavailable')
            const src = await uploadImage(file)
            if (disposed || crepe.readonly) return
            crepe.editor.action(ctx => {
                const view = ctx.get(editorViewCtx)
                const node = view.state.schema.nodes.image.create({ src, alt: file.name, title: '' })
                view.dispatch(view.state.tr.replaceSelectionWith(node).scrollIntoView())
                view.focus()
            })
        },
        async destroy() { if (!disposed) { disposed = true; await crepe.destroy() } },
    }
}
