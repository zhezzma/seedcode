<script setup lang="ts">
/**
 * Workspace 文件预览面板（HTML / SVG / Markdown），供 WorkspaceFileView 与 WorkspaceDiffEditor 共用。
 *
 * 沙箱边界：
 * - HTML 预览：iframe srcdoc + sandbox="allow-scripts"（允许用户预览自己的 HTML 交互，但不允许同源）
 * - SVG 预览：包成完整 HTML 文档走 iframe srcdoc + 空 sandbox=""（禁用脚本与同源，杜绝 SVG XSS）
 * - Markdown 预览：复用 chat 的 MarkdownRenderer
 */
import { computed } from 'vue'
import MarkdownRenderer from '../chat/MarkdownRenderer.vue'
import type { MarkdownFileSource } from '../../utils/markdown-file-path'

const props = defineProps<{
    kind: 'html' | 'md' | 'svg'
    content: string
    title: string
    fileSource?: MarkdownFileSource
}>()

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

    <div v-else-if="kind === 'md'"
        class="absolute inset-0 overflow-auto bg-base-100 p-6">
        <MarkdownRenderer :content="content" :file-source="fileSource" />
    </div>
</template>
