<script setup lang="ts">
/**
 * Viewer 模式容器：替换聊天区显示文件内容或 diff。
 *
 * 头部：
 * - 返回上一文件 / 关闭全部（均带 dirty 确认）
 * - 面包屑（dirty 圆点提示）
 * - file 模式：Save 按钮（dirty 时高亮，readOnly 时禁用）+（按需）Preview
 * - diff 模式：unstaged/untracked 可编辑 → Save 按钮（dirty 高亮）；（按需）Preview
 *   （预览 after 新侧）；Split/Inline toggle
 *
 * 快捷键：
 * - Esc 逐级返回（带 dirty 确认）
 * - Ctrl/Cmd+S 保存（file 与可编辑 diff 均可：子组件 monaco command + viewer 级监听双路径处理）
 *
 * 路由：
 * - target.type === 'file' → WorkspaceFileView (默认就能编辑，VSCode 风格)
 * - target.type === 'diff' → WorkspaceDiffEditor (monaco diff editor)
 */
import { onMounted, onUnmounted, computed, ref, watch, nextTick, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { useUiSettingsStore } from '../../stores/setting'
import { resolveChatDraftKeyFromPath, useChatInput } from '../../composables/useChatInput'
import {
    ArrowLeftIcon,
    DocumentCheckIcon,
    EyeIcon,
    EyeSlashIcon,
    CodeBracketIcon,
    DocumentTextIcon,
    PencilSquareIcon,
    ViewColumnsIcon,
    Bars3Icon,
    EllipsisVerticalIcon,
    XMarkIcon,
    ChatBubbleLeftEllipsisIcon,
} from '@heroicons/vue/24/outline'
import WorkspaceFileView from './WorkspaceFileView.vue'
import WorkspaceDiffEditor from './WorkspaceDiffEditor.vue'
import ViewHeader from '../ViewHeader.vue'
import { previewableExt } from '../../composables/workspace-api'
import { useWorkspaceViewer } from '../../composables/useWorkspaceViewer'
import { useMediaPreview } from '../../composables/useMediaPreview'
import { useConfirm } from '../../composables/useConfirm'
import { useContextMenu } from '../../composables/useContextMenu'
import { appendViewerSelection, buildViewerMenuItems, resolveViewerSelectionPath } from '../../composables/useViewerActions'
import { useToast } from '../../composables/useToast'
import { useAgentsState } from '../../composables/useAgentsState'

const props = defineProps<{
    agentId: string
    /** Workspace 面板可见时（占据窗口右侧全高），悬浮窗口键压在面板上而非 viewer 顶栏，无需预留（同 ChatHeader） */
    panelVisible?: boolean
}>()
const viewer = useWorkspaceViewer()
const confirmation = useConfirm()
const { confirm } = confirmation
const { t } = useI18n()

const rootRef = ref<HTMLDivElement | null>(null)
const fileViewRef = useTemplateRef<InstanceType<typeof WorkspaceFileView>>('fileViewRef')
const diffViewRef = useTemplateRef<InstanceType<typeof WorkspaceDiffEditor>>('diffViewRef')

const target = computed(() => viewer.current.value)
const agentRoot = computed(() => useAgentsState().agentsList.find(a => a.id === props.agentId))
const sourcePath = computed(() => viewer.invalidated.value ? null : resolveViewerSelectionPath(props.agentId, target.value))
watch(() => agentRoot.value?.additionalDirectories?.map(d=>({id:d.id,path:d.path})) ?? [], (next, previous) => {
    for(const old of previous ?? []) if(!next.some(d=>d.id===old.id&&d.path===old.path)){
        const current=viewer.current.value
        if((current?.type==='file'||current?.type==='diff')&&current.directoryId===old.id&&viewer.dirty.value)
            useToast().warning(t('workspace.sourcePathChanged'))
        viewer.invalidateDirectory(old.id)
    }
}, {flush:'sync'})


/** file / agent-file / absolute / text 共用同一个 WorkspaceFileView 实例，
 *  避免跨 scope / text 切换时反复销毁重建 Monaco Editor。 */
const fileViewProps = computed(() => {
    const tgt = target.value
    if (!tgt) return null
    if (tgt.type === 'file') {
        return {
            agentId: props.agentId,
            path: tgt.path,
            sourcePath: sourcePath.value,
            scope: 'workspace' as const,
            directoryId: tgt.directoryId,
            initialPreview: tgt.preview,
            content: undefined,
            language: undefined,
            readonly: false,
        }
    }
    if (tgt.type === 'agent-file') {
        return {
            agentId: props.agentId,
            path: tgt.path,
            sourcePath: sourcePath.value,
            scope: 'agent' as const,
            initialPreview: tgt.preview,
            content: undefined,
            language: undefined,
            readonly: false,
        }
    }
    if (tgt.type === 'absolute') {
        // absolute：任意绝对路径（工具调用返回）或 /assets URL，不需要 agentId；
        // 文本走 /api/files/open，图片由 fetchRawFile 分流（/assets 直连公开端点）
        return {
            agentId: '',
            path: tgt.path,
            sourcePath: sourcePath.value,
            scope: 'absolute' as const,
            initialPreview: tgt.preview,
            content: undefined,
            language: undefined,
            readonly: false,
        }
    }
    if (tgt.type === 'text') {
        // text：纯文本只读预览（工具结果 / 代码块全屏），复用 WorkspaceFileView + readonly，无路径/agentId
        return {
            agentId: '',
            path: '',
            sourcePath: null,
            scope: 'workspace' as const,
            content: tgt.content,
            language: tgt.language,
            readonly: true,
        }
    }
    return null
})

const breadcrumb = computed(() => {
    const tgt = target.value
    if (!tgt) return ''
    if (tgt.type === 'file') return tgt.directoryId ? `${agentRoot.value?.additionalDirectories?.find(d=>d.id===tgt.directoryId)?.name ?? tgt.directoryId} / ${tgt.path}` : tgt.path
    if (tgt.type === 'agent-file') return `agent / ${tgt.path}`
    if (tgt.type === 'absolute') return tgt.path
    if (tgt.type === 'text') return tgt.title || t('fileViewer.preview')
    if (tgt.type === 'diff') {
        const sha = tgt.ref ? ` @ ${tgt.ref.slice(0, 7)}` : ''
        // 根仓库（"."）不显示 ". /" 前缀（repoJoin 同语义）；子仓保留 "repo / file" 排版
        const prefix=tgt.directoryId ? `${agentRoot.value?.additionalDirectories?.find(d=>d.id===tgt.directoryId)?.name ?? tgt.directoryId} / ` : ''
        return prefix + (tgt.repo === '.' ? `${tgt.file}${sha}` : `${tgt.repo} / ${tgt.file}${sha}`)
    }
    return ''
})

/** 移动端面包屑：只显示文件名（全路径在窄屏截断后可读性差）；PC 端仍显示全路径。 */
const breadcrumbShort = computed(() => {
    const tgt = target.value
    if (!tgt) return ''
    if (tgt.type === 'text') return tgt.title || t('fileViewer.preview')
    const p = tgt.type === 'diff' ? tgt.file : tgt.path
    const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
    const short=i === -1 ? p : p.slice(i + 1)
    return (tgt.type === 'file'||tgt.type === 'diff') && tgt.directoryId ? `${agentRoot.value?.additionalDirectories?.find(d=>d.id===tgt.directoryId)?.name ?? tgt.directoryId} / ${short}` : short
})

// ── file 模式按钮状态：通过 fileViewRef.value 直接读 expose 的 ref ──
const isFileMode = computed(() =>
    target.value?.type === 'file' || target.value?.type === 'agent-file' || target.value?.type === 'absolute',
)
const fileIsDirty = computed(() => fileViewRef.value?.isDirty ?? false)
const fileIsSaving = computed(() => fileViewRef.value?.isSaving ?? false)
const fileIsReadOnly = computed(() => fileViewRef.value?.isReadOnly ?? false)
const fileSaveDisabled = computed(() =>
    viewer.invalidated.value || fileIsReadOnly.value || fileIsSaving.value || !fileIsDirty.value,
)

// 预览按钮：仅在当前文件是 .html/.htm/.md/.markdown/.svg 时显示。
// 避免按钮常驻 disable 造成视觉噪音。
// previewableExt 从 workspace-api 导入，与子组件 togglePreview 共用同一权威源。
const previewKind = computed(() => {
    const tgt = target.value
    if (!tgt || (tgt.type !== 'file' && tgt.type !== 'agent-file' && tgt.type !== 'absolute')) return null
    return previewableExt(tgt.path)
})
const showPreviewButton = computed(() => !viewer.invalidated.value && previewKind.value !== null)
const filePreviewMode = computed(() => fileViewRef.value?.previewMode ?? false)
const fileVisualMarkdown = computed(() => fileViewRef.value?.visualMarkdown ?? false)
const filePreviewLabel = computed(() => previewKind.value === 'md' && !fileIsReadOnly.value
    ? (filePreviewMode.value ? t('workspace.markdownSource') : t('workspace.markdownReader'))
    : (filePreviewMode.value ? t('workspace.previewExit') : t('workspace.preview')))

// diff 模式预览按钮：file 是 repo 相对路径，扩展名命中（html/md/svg）即可预览 after（新）侧；
// staged/commit 只读 diff 同样可预览（after = index/commit 版本），
// 避免按钮常驻 disable 造成视觉噪音（同 file 模式）。
const diffPreviewKind = computed(() => {
    const tgt = target.value
    if (tgt?.type !== 'diff') return null
    return previewableExt(tgt.file)
})
const showDiffPreviewButton = computed(() => !viewer.invalidated.value && diffPreviewKind.value !== null)
const diffPreviewMode = computed(() => diffViewRef.value?.previewMode ?? false)

// ── diff 模式按钮状态 ──
const diffSideBySide = computed(() => diffViewRef.value?.sideBySide ?? true)
// diff 可编辑后的保存态（unstaged/untracked 才 expose isEditable=true）；
// 只读 diff（staged/commit）不显示 Save。与 file 模式同一套 disabled 逻辑。
const diffIsEditable = computed(() => diffViewRef.value?.isEditable ?? false)
const diffIsReadOnly = computed(() => diffViewRef.value?.isReadOnly ?? true)
const diffIsDirty = computed(() => diffViewRef.value?.isDirty ?? false)
const diffIsSaving = computed(() => diffViewRef.value?.isSaving ?? false)
const diffSaveDisabled = computed(() =>
    viewer.invalidated.value || diffIsReadOnly.value || diffIsSaving.value || !diffIsDirty.value)

async function confirmDiscardIfDirty(): Promise<boolean> {
    if (isFileMode.value) {
        if (!fileIsDirty.value) return true
        return await confirm(t('workspace.unsavedChanges'), t('common.confirm'))
    }
    // diff 可编辑后（unstaged/untracked）同样有未保存改动，丢弃前必须确认
    if (target.value?.type === 'diff' && diffIsDirty.value) {
        return await confirm(t('workspace.unsavedChanges'), t('common.confirm'))
    }
    return true
}

async function close(back = false, afterClose?: () => void, beforeClose?: () => boolean): Promise<void> {
    // 保存进行中先等落地：此时 isDirty 仍为 true，直接弹「丢弃确认」的话，
    // 用户确认丢弃的却是已写盘的改动（保存续体照常完成）—— 语义矛盾。
    // 轮询等待即可（本地保存通常亚秒级）；上限 10s 防网络挂起永久卡住关闭。
    // 快照发起关闭时的目标：等待期间用户可能已从树点开新文件（旧文件的 dirty
    // 确认后切 path）——关闭意图已被新操作取代，保存落地后不能把用户刚打开的
    // 新文件关掉。
    const startTarget = viewer.current.value
    let waitMs = 0
    while ((fileViewRef.value?.isSaving === true || diffViewRef.value?.isSaving === true) && waitMs < 10_000) {
        await new Promise(r => setTimeout(r, 50))
        waitMs += 50
        if (viewer.current.value !== startTarget) return
    }
    if (viewer.current.value !== startTarget) return
    if (!await confirmDiscardIfDirty()) return
    if (viewer.current.value !== startTarget) return
    if (beforeClose && !beforeClose()) return
    if (back) viewer.back()
    else viewer.close()
    afterClose?.()
}

async function onClickSave() {
    if (!fileViewRef.value) return
    await fileViewRef.value.save()
}

/** diff 模式保存（unstaged/untracked 的 modified 侧 → 工作区文件）。 */
async function onClickSaveDiff() {
    if (!diffViewRef.value) return
    await diffViewRef.value.save()
}

// ── ⋮ 更多菜单：复用单例 ContextMenu（与文件树 kebab 同链路），菜单工厂见 useViewerActions ──
const ctxMenu = useContextMenu()
watch(viewer.invalidated, invalid => { if (invalid) ctxMenu.close() })

/** 内容 getter 取编辑器实时值（含未保存修改）；onClose 走本组件 confirm-aware close，
 *  发送类动作关 viewer 时 dirty buffer 不静默丢弃。 */
function onMoreMenuClick(e: MouseEvent) {
    const tgt = target.value
    if (!tgt || viewer.invalidated.value) return
    ctxMenu.openAtElement(
        buildViewerMenuItems({
            agentId: props.agentId,
            target: tgt,
            fileContent: () => fileViewRef.value?.getContent?.() ?? fileViewRef.value?.content ?? '',
            diffContent: () => diffViewRef.value?.getContent?.() ?? diffViewRef.value?.content ?? '',
            getUnifiedDiff: () => diffViewRef.value?.getUnifiedDiff() ?? Promise.resolve(''),
            onClose: close,
        }),
        e.currentTarget as HTMLElement,
    )
}

const selected = computed(() => target.value?.type === 'diff'
    ? diffViewRef.value?.selection ?? null : fileViewRef.value?.selection ?? null)
const selectionBusy = ref(false)
const route = useRoute()
const settings = useUiSettingsStore()
const chatInput = useChatInput()
let draftEpoch = 0
// Synchronous scope epoch catches even a switch away and back while confirming unsaved edits.
watch([() => route.path, () => props.agentId, () => chatInput.getDraftKey(),
    () => settings.activeGatewayId, () => settings.apiBaseUrl, () => settings.token,
    () => agentRoot.value?.workspaceDir, () => agentRoot.value?.agentDir],
    () => { draftEpoch += 1 }, { flush: 'sync' })
async function onReferenceSelection() {
    if (selectionBusy.value) return
    const tgt = target.value
    if (!tgt) return
    const agentId = props.agentId
    const draftKey = chatInput.getDraftKey()
    const epoch = draftEpoch
    if (resolveChatDraftKeyFromPath(route.path, settings.activeGatewayId) !== draftKey) {
        useToast().error(t('workspace.menu.selectionExpired'))
        return
    }
    const current = tgt.type === 'diff' ? diffViewRef.value?.getSelection() : fileViewRef.value?.getSelection()
    const path = current?.sourcePath
    if (!current || !path || !sourcePath.value) {
        useToast().error(t('workspace.menu.selectionExpired'))
        return
    }
    selectionBusy.value = true
    try {
        // Capture before closing: successful close unmounts the model. Cancellation changes neither draft nor selection.
        await close(false, () => {
            if (!appendViewerSelection(tgt, path, current)) useToast().error(t('workspace.menu.selectionExpired'))
        }, () => {
            if (epoch === draftEpoch && agentId === props.agentId && draftKey === chatInput.getDraftKey()) return true
            useToast().error(t('workspace.menu.selectionExpired'))
            return false
        })
    } finally { selectionBusy.value = false }
}
function onClickPreview() {
    // .html / .md / .svg 都可切换；子组件根据当前文件选渲染分支。
    if (previewKind.value === null) return
    fileViewRef.value?.togglePreview()
}

function onClickToggleSplit() {
    diffViewRef.value?.toggleSideBySide()
}

function onClickDiffPreview() {
    // .html / .md / .svg 都可切换；子组件预览 after（新）侧内容。
    if (diffPreviewKind.value === null) return
    diffViewRef.value?.togglePreview()
}

async function onEscape(e: KeyboardEvent) {
    if (e.key !== 'Escape') return
    if (e.isComposing) return
    // ⋮ 菜单打开时 Esc 只关菜单（分层关闭，同 ChatInput 下拉惯例）：ContextMenu 是
    // 文档级单例且先注册，菜单自己会关；这里必须让位，否则菜单后面的 viewer 也被
    // 连带关掉（dirty 时还会弹丢弃确认）。
    // A native confirmation dialog owns Escape until the user resolves it.
    // 媒体预览/文本附件浮层（z-[140]）持有更高层：Esc 分层先关媒体层再关 Viewer
    //（两者现状无自身 Esc 处理，Viewer 让位会导致 Esc 失效，agy 验收遗留风险）。
    const media = useMediaPreview()
    if (media.lightboxOpen.value) {
        media.closeLightbox()
        e.preventDefault()
        return
    }
    if (media.fileViewerOpen.value) {
        media.closeFileViewer()
        e.preventDefault()
        return
    }
    if (ctxMenu.visible || confirmation.show) return
    const tag = (e.target as HTMLElement | null)?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA') return
    e.preventDefault()
    await close(true)
}

/** 全局 Ctrl/Cmd+S：monaco 的 addCommand 仅在 editor 获焦时生效，
 *  用户点过面包屑 / Save 按钮区 / 刚切完 tree 等场景下焦点不在 editor，
 *  默认 Ctrl+S 会被浏览器吃授成“保存网页”，这里在 viewer 范围内兼负。 */
async function onSaveShortcut(e: KeyboardEvent) {
    if (!(e.ctrlKey || e.metaKey)) return
    if (e.key !== 's' && e.key !== 'S') return
    if (e.isComposing) return
    // 可编辑 diff 也要走 viewer 级 Ctrl+S：焦点不在 editor 时 monaco command 不生效
    if (!isFileMode.value && !diffIsEditable.value) return
    e.preventDefault()
    if (isFileMode.value) {
        await fileViewRef.value?.save()
    } else {
        await diffViewRef.value?.save()
    }
}

async function focusRoot() {
    await nextTick()
    rootRef.value?.focus()
}

const unregisterCloseHandler = viewer.registerCloseHandler(close)

onMounted(() => {
    document.addEventListener('keydown', onEscape)
    document.addEventListener('keydown', onSaveShortcut)
    focusRoot()
})
onUnmounted(() => {
    unregisterCloseHandler()
    document.removeEventListener('keydown', onEscape)
    document.removeEventListener('keydown', onSaveShortcut)
})

// 切换 target 时重新 focus，避免中途用户点过 ChatInput textarea 导致 Esc 被 textarea 吞掉。
watch(target, () => {
    if (target.value) focusRoot()
})
</script>

<template>
    <div ref="rootRef" tabindex="-1" role="region" :aria-label="breadcrumb || $t('workspace.tabFiles')"
        class="flex flex-col h-full bg-base-100 outline-none">
        <!-- 顶栏复用 ViewHeader：wcPad 避让右上角悬浮窗口键组（pr-[144px]），
             桌面端自带 drag region（拖动/双击最大化），规格与全局顶栏统一 -->
        <ViewHeader :wc-pad="!panelVisible">
            <template #left>
                <button class="btn btn-ghost btn-sm btn-circle" :title="$t('common.back')" @click="close(true)">
                    <ArrowLeftIcon class="h-5 w-5" />
                </button>
            </template>
            <template #title>
                <!-- max-w：移动端标题视觉上限（同 ChatHeader）；正确性由 ViewHeader 左区容器
                     min-w-0 兜底（容器可缩 → 截断必生效，按钮不会被挤出视口）。
                     dirty 点放 truncate 元素外（shrink-0），路径截断时不被一起裁掉。
                     移动端只显示文件名（全路径截断后可读性差），PC 端显示全路径 -->
                <div class="flex-1 min-w-0 flex items-center gap-1 max-w-[150px] lg:max-w-none">
                    <span class="min-w-0 truncate text-sm font-mono text-base-content/70 lg:hidden" :title="sourcePath ?? breadcrumbShort">{{ breadcrumbShort }}</span>
                    <span class="min-w-0 truncate text-sm font-mono text-base-content/70 hidden lg:inline" :title="sourcePath ?? breadcrumb">{{ breadcrumb }}</span>
                    <span v-if="(isFileMode && fileIsDirty) || diffIsDirty" class="text-warning shrink-0">●</span>
                </div>
            </template>
            <template #actions>
                <button v-if="selected" type="button" class="btn btn-ghost btn-sm btn-circle shrink-0"
                    :disabled="selectionBusy" :title="$t('workspace.menu.referenceSelection')"
                    :aria-label="$t('workspace.menu.referenceSelection')"
                    @pointerdown.prevent @mousedown.prevent @click="onReferenceSelection">
                    <ChatBubbleLeftEllipsisIcon class="h-5 w-5" />
                </button>
                <!-- file 模式：Save + （按需）Preview；workspace 与 agent 两种 scope 共用 -->
                <template v-if="isFileMode">
                    <button v-if="showPreviewButton" class="btn btn-ghost btn-sm btn-circle shrink-0"
                        :title="filePreviewLabel" :aria-label="filePreviewLabel"
                        @click="onClickPreview">
                        <CodeBracketIcon v-if="previewKind === 'md' && !fileIsReadOnly && filePreviewMode" class="h-5 w-5" />
                        <DocumentTextIcon v-else-if="previewKind === 'md' && !fileIsReadOnly" class="h-5 w-5" />
                        <EyeSlashIcon v-else-if="filePreviewMode" class="h-5 w-5" />
                        <EyeIcon v-else class="h-5 w-5" />
                    </button>
                    <button v-if="showPreviewButton && previewKind === 'md' && !fileIsReadOnly && filePreviewMode"
                        class="btn btn-ghost btn-sm btn-circle shrink-0"
                        :title="fileVisualMarkdown ? $t('workspace.markdownReader') : $t('workspace.markdownVisual')"
                        :aria-label="fileVisualMarkdown ? $t('workspace.markdownReader') : $t('workspace.markdownVisual')"
                        @click="fileVisualMarkdown ? fileViewRef?.showMarkdownReader() : fileViewRef?.showMarkdownVisual()">
                        <EyeIcon v-if="fileVisualMarkdown" class="h-5 w-5" />
                        <PencilSquareIcon v-else class="h-5 w-5" />
                    </button>
                    <button class="btn btn-ghost btn-sm btn-circle shrink-0"
                        :disabled="fileSaveDisabled" :title="$t('workspace.save') + ' (Ctrl+S)'" :aria-label="fileIsSaving ? $t('workspace.saving') : $t('workspace.save')"
                        @click="onClickSave">
                        <DocumentCheckIcon class="h-5 w-5" />
                    </button>
                </template>

                <!-- diff 模式按钮：Preview（按需）+ Save（仅可编辑）+ Split / Inline 切换；
                     复制类动作在下方 ⋮ 菜单（复制路径/diff/内容、下载 .patch） -->
                <template v-else-if="target?.type === 'diff'">
                    <button v-if="showDiffPreviewButton" class="btn btn-ghost btn-sm btn-circle shrink-0"
                        :title="diffPreviewMode ? $t('workspace.previewExit') : $t('workspace.preview')"
                        :aria-label="diffPreviewMode ? $t('workspace.previewExit') : $t('workspace.preview')"
                        @click="onClickDiffPreview">
                        <EyeSlashIcon v-if="diffPreviewMode" class="h-5 w-5" />
                        <EyeIcon v-else class="h-5 w-5" />
                    </button>
                    <button v-if="diffIsEditable" class="btn btn-ghost btn-sm btn-circle shrink-0"
                        :disabled="diffSaveDisabled" :title="$t('workspace.save') + ' (Ctrl+S)'" :aria-label="diffIsSaving ? $t('workspace.saving') : $t('workspace.save')"
                        @click="onClickSaveDiff">
                        <DocumentCheckIcon class="h-5 w-5" />
                    </button>
                    <button class="btn btn-ghost btn-sm btn-circle shrink-0"
                        :title="diffSideBySide ? $t('workspace.diffInline') : $t('workspace.diffSplitSelectOriginal')"
                        :aria-label="diffSideBySide ? $t('workspace.diffInline') : $t('workspace.diffSplitSelectOriginal')"
                        @click="onClickToggleSplit">
                        <ViewColumnsIcon v-if="!diffSideBySide" class="h-5 w-5" />
                        <Bars3Icon v-else class="h-5 w-5" />
                    </button>
                </template>

                <!-- ⋮ 更多：复制/发送/下载/本地打开（file、diff、text 各自组菜单，见 useViewerActions）。
                     复用单例 ContextMenu（与文件树 kebab 同链路）；a11y 同 FileTreeNode kebab -->
                <button type="button" class="btn btn-ghost btn-sm btn-circle shrink-0"
                    :aria-label="$t('workspace.menu.more')" :title="$t('workspace.menu.more')"
                    aria-haspopup="menu" :disabled="viewer.invalidated.value" @click="onMoreMenuClick">
                    <EllipsisVerticalIcon class="h-5 w-5" />
                </button>
                <button type="button" class="btn btn-ghost btn-sm btn-circle shrink-0"
                    :aria-label="$t('common.close')" :title="$t('common.close')" @click="close()">
                    <XMarkIcon class="h-5 w-5" />
                </button>
            </template>
        </ViewHeader>

        <div class="flex-1 min-h-0 overflow-hidden">
            <WorkspaceFileView v-if="fileViewProps" ref="fileViewRef" v-bind="fileViewProps" />
            <WorkspaceDiffEditor v-else-if="target?.type === 'diff'" ref="diffViewRef" :agent-id="agentId"
                :repo="target.repo" :directory-id="target.directoryId" :mode="target.mode" :file="target.file" :ref-sha="target.ref" :source-path="sourcePath" />
        </div>
    </div>
</template>
