<script setup lang="ts">
/**
 * Workspace 文件预览面板（HTML / SVG / Markdown），供 WorkspaceFileView 与 WorkspaceDiffEditor 共用。
 *
 * 沙箱边界：
 * - HTML 预览：iframe srcdoc + sandbox="allow-scripts"（允许用户预览自己的 HTML 交互，但不允许同源）
 * - SVG 预览：包成完整 HTML 文档走 iframe srcdoc + 空 sandbox=""（禁用脚本与同源，杜绝 SVG XSS）
 * - Markdown 预览：复用 chat 的 MarkdownRenderer
 */
import { computed, onMounted, onBeforeUnmount, useTemplateRef, watch } from 'vue'
import MarkdownRenderer from '../chat/MarkdownRenderer.vue'
import type { MarkdownFileSource } from '../../utils/markdown-file-path'

const props = defineProps<{
    kind: 'html' | 'md' | 'svg'
    content: string
    title: string
    fileSource?: MarkdownFileSource
}>()

const emit = defineEmits<{ selectionChange: [text: string] }>()
const markdownRef = useTemplateRef<HTMLDivElement>('markdownRef')
function getSelectionText(): string {
    const selection = window.getSelection()
    const root = markdownRef.value
    if (!root || !selection || selection.isCollapsed || selection.rangeCount !== 1
        || !selection.anchorNode || !selection.focusNode
        || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return ''
    return selection.toString()
}
const onSelectionChange = () => emit('selectionChange', getSelectionText())
// Native handles remain authoritative. Some touch WebViews do not create a selection on a long press;
// in that case select the touched rendered paragraph, never infer its Markdown source lines.
let press: { id: number; x: number; y: number; time: number; block: Element; content: string } | undefined
let pressTimer: ReturnType<typeof setTimeout> | undefined
function cancelPress() {
    press = undefined
    if (pressTimer !== undefined) clearTimeout(pressTimer)
    pressTimer = undefined
}
function onMarkdownPointerDown(event: PointerEvent) {
    cancelPress()
    if (event.pointerType !== 'touch' || !event.isPrimary || !(event.target instanceof Element)) return
    const block = event.target.closest('p, li, h1, h2, h3, h4, h5, h6, pre, td, th, blockquote')
    if (block && markdownRef.value?.contains(block)) {
        press = { id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp, block, content: props.content }
    }
}
function onMarkdownPointerMove(event: PointerEvent) {
    if (press?.id === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8) cancelPress()
}
function onMarkdownPointerUp(event: PointerEvent) {
    const start = press
    cancelPress()
    if (!start || start.id !== event.pointerId || event.timeStamp - start.time < 500) return
    pressTimer = setTimeout(() => {
        pressTimer = undefined
        const selection = window.getSelection()
        if (!selection || getSelectionText() || props.content !== start.content || !markdownRef.value?.contains(start.block)) return
        const range = document.createRange()
        range.selectNodeContents(start.block)
        selection.removeAllRanges()
        selection.addRange(range)
        onSelectionChange()
    }, 0)
}
onMounted(() => document.addEventListener('selectionchange', onSelectionChange))
onBeforeUnmount(() => {
    cancelPress()
    document.removeEventListener('selectionchange', onSelectionChange)
})
watch(() => props.content, () => { cancelPress(); emit('selectionChange', '') })
defineExpose({ getSelectionText })
const svgSrcDoc = computed(() => {
    if (props.kind !== 'svg') return ''
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;"></head>
<body style="margin:0;height:100%;background:white;overflow:hidden;display:flex;align-items:center;justify-content:center;">${props.content}</body></html>`
})
</script>

<template>
    <iframe v-if="kind === 'html'"
        :srcdoc="content"
        sandbox="allow-scripts"
        class="absolute inset-0 h-full w-full bg-white border-0"
        :title="title" />

    <iframe v-else-if="kind === 'svg'"
        :srcdoc="svgSrcDoc"
        sandbox=""
        class="absolute inset-0 h-full w-full bg-white border-0"
        :title="title" />

    <div v-else-if="kind === 'md'" ref="markdownRef"
        @pointerdown="onMarkdownPointerDown" @pointermove="onMarkdownPointerMove"
        @pointerup="onMarkdownPointerUp" @pointercancel="cancelPress"
        class="absolute inset-0 overflow-auto bg-base-100 p-6 select-text">
        <MarkdownRenderer :content="content" :file-source="fileSource" />
    </div>
</template>
