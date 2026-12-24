<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { loadMarkdownEditor } from '../../utils/markdown/editor-loader'
import type { MarkdownEditorHandle } from '../../utils/markdown/editor-contract'
import { fetchRawFile, mediaKindFromPath } from '../../composables/workspace-api'
import { isMarkdownFileReference, resolveMarkdownFilePath, type MarkdownFileSource } from '../../utils/markdown-file-path'
import { resolveMediaUrl } from '../../utils/media-url'
import { useAgentsState } from '../../composables/useAgentsState'
import { useUiSettingsStore } from '../../stores/setting'
import { useWorkspaceViewer } from '../../composables/useWorkspaceViewer'
import { useConfirm } from '../../composables/useConfirm'
import { openExternalLink } from '../../utils/external-link'


const props = defineProps<{ content: string; readonly: boolean; fileSource: MarkdownFileSource }>()
const emit = defineEmits<{ change: [content: string]; save: []; selectionChange: [text: string] }>()
const { locale, t } = useI18n()
const settings = useUiSettingsStore()
const viewer = useWorkspaceViewer()
const { confirm } = useConfirm()
const roots = () => useAgentsState().agentsList.find(agent => agent.id === props.fileSource.agentId)?.additionalDirectories ?? []
async function resolveImage(src: string, signal: AbortSignal) {
    if (!isMarkdownFileReference(src)) {
        const url = resolveMediaUrl(src, settings.apiBaseUrl)
        return url && /^(?:https?:\/\/|data:image\/|\/\/)/i.test(url) ? { url } : null
    }
    const target = resolveMarkdownFilePath(src, props.fileSource, roots())
    if (!target || mediaKindFromPath(target.path) !== 'image') return null
    const blob = await fetchRawFile(props.fileSource.agentId, target.path, target.scope, signal, {
        maxBytes: 64 * 1024 * 1024, directoryId: target.directoryId,
    })
    if (signal.aborted) return null
    const url = URL.createObjectURL(blob)
    return { url, release: () => URL.revokeObjectURL(url) }
}
async function onLinkClick(event: MouseEvent) {
    if (!(event.target instanceof Element)) return
    const link = event.target.closest('a[href]')
    if (!link || !root.value?.contains(link)) return
    event.preventDefault()
    // Normal click edits/positions the caret; Ctrl/Cmd-click follows the reference.
    if (!event.ctrlKey && !event.metaKey) return
    event.stopPropagation()
    const href = link.getAttribute('href') || ''
    if (!isMarkdownFileReference(href)) { openExternalLink(href); return }
    const target = resolveMarkdownFilePath(href, props.fileSource, roots())
    if (!target) return
    const start = viewer.current.value
    if (viewer.dirty.value && !await confirm(t('workspace.unsavedChanges'), t('common.confirm'))) return
    if (disposed || viewer.current.value !== start) return
    if (target.scope === 'workspace') viewer.openFile(target.path, true, target.directoryId)
    else if (target.scope === 'agent') viewer.openAgentFile(target.path, true)
    else viewer.openAbsolute(target.path, true)
}
const root = ref<HTMLElement | null>(null)
const error = ref('')
const loading = ref(true)
let handle: MarkdownEditorHandle | undefined
let disposed = false
function getSelectionText() {
    const selection = window.getSelection()
    if (!selection?.anchorNode || !selection.focusNode || !root.value?.contains(selection.anchorNode) || !root.value.contains(selection.focusNode)) return ''
    return selection.toString()
}
const selectionChanged = () => emit('selectionChange', getSelectionText())
function onKeydown(event: KeyboardEvent) {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault(); event.stopPropagation(); emit('save')
    }
}
onMounted(async () => {
    document.addEventListener('selectionchange', selectionChanged)
    try {
        const runtime = await loadMarkdownEditor()
        if (disposed || !root.value) return
        const mounted = await runtime.mountMarkdownEditor(root.value, {
            content: props.content, readonly: props.readonly, locale: locale.value, resolveImage,
            onChange: content => { if (!disposed) emit('change', content) },
        })
        if (disposed) { await mounted.destroy(); return }
        handle = mounted
        if (handle.getMarkdown() !== props.content) handle.setMarkdown(props.content)
        handle.setReadonly(props.readonly)
    } catch (err) {
        if (!disposed) error.value = err instanceof Error ? err.message : String(err)
    } finally { if (!disposed) loading.value = false }
})
watch(() => props.content, value => { if (handle && handle.getMarkdown() !== value) handle.setMarkdown(value) })
watch(() => props.readonly, value => handle?.setReadonly(value))
onBeforeUnmount(() => {
    disposed = true
    document.removeEventListener('selectionchange', selectionChanged)
    void handle?.destroy()
})
defineExpose({ getMarkdown: () => handle?.getMarkdown(), getSelectionText })
</script>
<template>
    <div class="absolute inset-0 overflow-auto bg-base-100" @keydown.capture="onKeydown" @click.capture="onLinkClick">
        <div ref="root" class="min-h-full" />
        <div v-if="loading" class="absolute inset-0 flex items-center justify-center pointer-events-none">
            <span class="loading loading-spinner loading-md text-primary" />
        </div>
        <div v-else-if="error" class="text-error p-4">{{ t('fileViewer.loadFailed') }}: {{ error }}</div>
    </div>
</template>
