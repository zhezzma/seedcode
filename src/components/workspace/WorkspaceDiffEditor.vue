<script setup lang="ts">
/**
 * VSCode 风格 git diff 编辑器，基于 monaco.editor.createDiffEditor。
 *
 * 设计：
 * - 拉双侧完整文本（fetchFileVersions），交给 monaco 自己计算行级 diff，体验跟 VSCode 一致。
 * - 默认 split（并排）；支持 split / inline 切换，状态持久化在 localStorage（跨 viewer 复用）。
 * - unstaged / untracked 模式下 modified 侧可编辑（VSCode 风格）：右侧即工作区文件，
 *   Ctrl+S / 父组件 Save 按钮走 saveFile 写回；staged / commit 的右侧分别是 index /
 *   commit 内容（不是工作区文件）→ 保持只读。original 侧恒只读。
 * - binary：显示占位；不进入 diff editor。truncated：强制只读（写入截断内容 = 丢数据）。
 * - mode=untracked / 新增文件：原侧为空，monaco 会把整个文件标为新增，符合预期。
 * - props 变化（切换 file/ref）即重拉。
 * - 预览模式（previewMode）：渲染 after（新）侧内容替换 diff 编辑器（html/svg iframe、
 *   md 走 MarkdownRenderer），渲染分支与沙箱策略同 WorkspaceFileView 的 file 模式预览；
 *   内容跟 modified 侧实时值（可编辑 diff 含未保存编辑）。
 *
 * 没有 unified-text fallback：spec 明确要求与 VSCode 风格一致。
 */
import { ref, watch, onMounted, onBeforeUnmount, useTemplateRef, computed, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import type * as monaco from 'monaco-editor'
import {
    fetchFileVersions,
    fetchDiff,
    saveFile,
    previewableExt,
    type FileVersions,
} from '../../composables/workspace-api'
import type { DiffMode } from '../../types/workspace.ts'
import { useWorkspaceGit } from '../../composables/useWorkspaceGit'
import { useToast } from '../../composables/useToast'
import { useWorkspaceViewer } from '../../composables/useWorkspaceViewer'
import { notifyGitFileSaved } from '../../utils/gitSaveRefresh'
import { languageFromPath } from './monaco-languages'
import { loadMonacoSetup, type MonacoSetup } from './monaco-loader'
import WorkspacePreviewPane from './WorkspacePreviewPane.vue'
import { useViewerSelection } from '../../composables/useViewerSelection'

const props = defineProps<{
    agentId: string
    repo: string
    directoryId?: string
    mode: DiffMode
    file: string
    refSha?: string
    sourcePath: string | null
}>()

const { t } = useI18n()
const toast = useToast()
const git = useWorkspaceGit()
const viewer = useWorkspaceViewer()

const containerRef = useTemplateRef<HTMLDivElement>('containerRef')
const loading = ref(false)
const error = ref<string | null>(null)
const result = ref<FileVersions | null>(null)

// split / inline 偏好持久化（跨 viewer 实例复用）
const RENDER_SIDE_BY_SIDE_KEY = 'workspace.diff.sideBySide'
function readSideBySidePref(): boolean {
    try {
        const v = localStorage.getItem(RENDER_SIDE_BY_SIDE_KEY)
        if (v === '0') return false
        if (v === '1') return true
    } catch { /* ignore */ }
    return true // default: split
}
const sideBySide = ref(readSideBySidePref())

let monacoSetup: MonacoSetup | null = null
let diffEditor: monaco.editor.IStandaloneDiffEditor | null = null
let originalModel: monaco.editor.ITextModel | null = null
let modifiedModel: monaco.editor.ITextModel | null = null
let modifiedDisposer: monaco.IDisposable | null = null
const selectionDisposers: monaco.IDisposable[] = []
let resizeObserver: ResizeObserver | null = null
let loadSeq = 0
let unmounted = false

// ── 编辑态（仅 editable 时有意义）──
const isSaving = ref(false)
const isDirty = ref(false)
/** 上一次 load / save 落地时的 modified model 版本号；O(1) 比对得 dirty。 */
let baselineVersionId = 0

const selected = useViewerSelection()
let loadedSourcePath: string | null = null
let loadedRequestedPath: string | null = null
watch(() => props.sourcePath, selected.clear, { flush: 'sync' })
const previewRef = useTemplateRef<InstanceType<typeof WorkspacePreviewPane>>('previewRef')
const canSelect = () => !!loadedSourcePath && !!loadedRequestedPath && loadedRequestedPath === props.sourcePath
    && !unmounted && !loading.value && !error.value && !!result.value && !result.value.binary
function onPreviewSelection(text: string) {
    if (!canSelect() || !previewMode.value || result.value?.after === null || !text) return selected.clear()
    const snapshot = content.value
    selected.set({ text, rendered: true, sourcePath: loadedSourcePath!, side: 'modified', dirty: isDirty.value, truncated: result.value?.truncated },
        () => canSelect() && previewMode.value && content.value === snapshot && previewRef.value?.getSelectionText() === text)
}

/** 可编辑门控：仅 unstaged / untracked 的右侧是工作区文件（可写回）；
 *  staged / commit 的右侧分别是 index / commit 内容 → 保持只读（同 VSCode）。
 *  binary 不进编辑器；truncated 内容不完整，写入 = 丢数据 → 强制只读。 */
const editable = computed(() =>
    (props.mode === 'unstaged' || props.mode === 'untracked')
    && !!result.value && !result.value.binary && !result.value.truncated && !error.value)
/** expose 给父组件的只读态：门控不可编辑即只读（binary/truncated/其他 mode）。 */
const isReadOnly = computed(() => !editable.value)

/** dirty 标识路径（= workspace 相对路径，与 breadcrumb 同拼法）：全局 viewer 单槽
 *  用于切换/关闭前的丢弃确认；save 也用它把 repo 内相对的 props.file 转成
 *  saveFile 需要的 workspace 相对路径（嵌套仓库必须拼 repo 前缀）。 */
const dirtyPath = computed(() =>
    props.repo === '.' ? props.file : `${props.repo}/${props.file}`)

async function ensureEditor(seq: number): Promise<MonacoSetup | null> {
    if (diffEditor && monacoSetup) return monacoSetup
    const setup = await loadMonacoSetup()
    if (unmounted || seq !== loadSeq || !containerRef.value) return null
    monacoSetup = setup
    setup.ensureMonacoThemeSync()
    if (!diffEditor) {
        diffEditor = setup.monaco.editor.createDiffEditor(containerRef.value, {
            ...setup.MONACO_FILE_EDITOR_OPTIONS,
            theme: setup.monacoThemeFromDaisy(),
            // 创建时 result 未到（editable=false）→ 只读；load 落地后按 editable 恢复。
            // fetch 期间保持只读，避免用户输入被随后的 setValue 打丢（同 WorkspaceFileView）。
            readOnly: !editable.value,
            originalEditable: false,
            renderSideBySide: sideBySide.value,
            // Honor the explicit split toggle even on a narrow touch screen: original lines remain selectable.
            useInlineViewWhenSpaceIsLimited: false,
            // diff 专属
            ignoreTrimWhitespace: false,
            renderOverviewRuler: true,
            maxComputationTime: 2500,
        })
        // Ctrl/Cmd+S → save（绑 modified 侧；original 恒只读无需快捷键）。
        // Monaco 默认把 Ctrl+S 给 cmd palette 用，addCommand 直接覆盖。
        diffEditor.getModifiedEditor().addCommand(setup.monaco.KeyMod.CtrlCmd | setup.monaco.KeyCode.KeyS, () => {
            void save()
        })
    }
    return setup
}

function disposeEditor() {
    for (const disposable of selectionDisposers.splice(0)) disposable.dispose()
    modifiedDisposer?.dispose()
    modifiedDisposer = null
    if (diffEditor) {
        diffEditor.dispose()
        diffEditor = null
    }
    originalModel?.dispose()
    modifiedModel?.dispose()
    originalModel = null
    modifiedModel = null
}

async function load() {
    selected.clear()
    loadedSourcePath = null
    loadedRequestedPath = null
    const sourcePathAtLoad = props.sourcePath
    for (const disposable of selectionDisposers.splice(0)) disposable.dispose()
    const seq = ++loadSeq
    loading.value = true
    error.value = null
    result.value = null
    diffEditor?.updateOptions({ readOnly: true })
    const localProps = {
        agentId: props.agentId,
        repo: props.repo,
        directoryId: props.directoryId,
        mode: props.mode,
        file: props.file,
        refSha: props.refSha,
    }
    try {
        const r = await fetchFileVersions(props.agentId, {
            repo: props.directoryId ? {directoryId:props.directoryId,path:props.repo} : props.repo,
            mode: props.mode,
            file: props.file,
            ref: props.refSha,
        })
        if (unmounted || seq !== loadSeq || !isCurrent(localProps)) return
        if (r.binary) {
            modifiedDisposer?.dispose()
            modifiedDisposer = null
            // 先解除编辑器对旧 model 的引用再 dispose，避免旧文本滞留内存与 TextModel got disposed
            diffEditor?.setModel(null)
            originalModel?.dispose()
            modifiedModel?.dispose()
            originalModel = null
            modifiedModel = null
            baselineVersionId = 0
            isDirty.value = false
            result.value = r
            content.value = ''
            return // 二进制：模板走占位分支，不喂 diff editor
        }

        const setup = await ensureEditor(seq)
        if (!setup || !diffEditor || !isCurrent(localProps)) return

        const lang = languageFromPath(props.file)
        const prevOriginal = originalModel
        const prevModified = modifiedModel
        let nextOriginal: monaco.editor.ITextModel | null = null
        let nextModified: monaco.editor.ITextModel | null = null
        try {
            nextOriginal = setup.monaco.editor.createModel(r.before ?? '', lang)
            nextModified = setup.monaco.editor.createModel(r.after ?? '', lang)
            diffEditor.setModel({ original: nextOriginal, modified: nextModified })
        } catch (err) {
            try {
                diffEditor.setModel(
                    prevOriginal && prevModified
                        ? { original: prevOriginal, modified: prevModified }
                        : null,
                )
            } catch { /* ignore */ }
            nextOriginal?.dispose()
            nextModified?.dispose()
            throw err
        }
        originalModel = nextOriginal
        modifiedModel = nextModified
        modifiedDisposer?.dispose()
        modifiedDisposer = null
        // 必须在 setModel 替换完成后再释放旧 model，否则 Monaco DiffEditor 会报 TextModel got disposed
        prevOriginal?.dispose()
        prevModified?.dispose()
        selectionDisposers.push(
            selected.bind(diffEditor.getOriginalEditor(), () => canSelect() && !previewMode.value && result.value?.before !== null,
                () => ({ sourcePath: loadedSourcePath!, dirty: false, truncated: result.value?.truncated, side: 'original' })),
            selected.bind(diffEditor.getModifiedEditor(), () => canSelect() && !previewMode.value && result.value?.after !== null,
                () => ({ sourcePath: loadedSourcePath!, dirty: isDirty.value, truncated: result.value?.truncated, side: 'modified' })),
        )
        result.value = r
        content.value = r.after ?? ''
        loadedRequestedPath = sourcePathAtLoad
        loadedSourcePath = r.sourcePath
        // load 落地后按门控恢复可编辑（创建时是只读，fetch 期间输入不被打丢）
        diffEditor.updateOptions({ readOnly: !editable.value })
        // dirty 基线重置：记录新 model 版本号；监听须在 createModel 之后 attach，
        // 避免 createModel 之外的早期内容变化被当成编辑。
        baselineVersionId = modifiedModel.getAlternativeVersionId()
        isDirty.value = false
        modifiedDisposer = modifiedModel.onDidChangeContent(() => {
            if (!modifiedModel) return
            isDirty.value = modifiedModel.getAlternativeVersionId() !== baselineVersionId
            if (previewMode.value) {
                content.value = modifiedModel.getValue()
            }
        })
    } catch (e: any) {
        if (unmounted || seq !== loadSeq || !isCurrent(localProps)) return
        result.value = null
        diffEditor?.updateOptions({ readOnly: true })
        error.value = e?.message || String(e)
    } finally {
        if (!unmounted && seq === loadSeq && isCurrent(localProps)) loading.value = false
    }
}

function isCurrent(snapshot: {
    agentId: string; repo: string; directoryId?: string; mode: DiffMode; file: string; refSha?: string
}): boolean {
    return snapshot.agentId === props.agentId
        && snapshot.repo === props.repo && snapshot.directoryId === props.directoryId
        && snapshot.mode === props.mode
        && snapshot.file === props.file
        && snapshot.refSha === props.refSha
}

function toggleSideBySide() {
    selected.clear()
    sideBySide.value = !sideBySide.value
    try { localStorage.setItem(RENDER_SIDE_BY_SIDE_KEY, sideBySide.value ? '1' : '0') } catch { /* ignore */ }
    diffEditor?.updateOptions({ renderSideBySide: sideBySide.value })
}

// ── 预览（html/svg iframe、md 渲染器）──
/** 预览模式：预览渲染替换 diff 编辑器，父组件通过 togglePreview() 控制。
 *  预览 after（新）侧：unstaged/untracked 是工作区文件（含未保存编辑，同 file 模式
 *  预览跟 dirty buffer 的语义）；staged/commit 是 index/commit 版本。 */
const previewMode = ref(false)
watch(viewer.invalidated, invalid => { if (invalid) previewMode.value = false })
watch([previewMode, isDirty], selected.clear)
/** modified 侧实时内容（onDidChangeContent 同步），预览渲染用。 */
const content = ref('')
// 预览切换：父组件 Preview 按钮调用；file 是 repo 相对路径，扩展名命中即可预览。
const previewKind = computed(() => previewableExt(props.file))

function togglePreview() {
    if (viewer.invalidated.value || previewKind.value === null) return
    const next = !previewMode.value
    if (next && !loading.value && modifiedModel) {
        content.value = modifiedModel.getValue()
    }
    previewMode.value = next
}

/** 按需读取 modified 侧实时全文（供父组件 ⋮ 菜单复制/发送用，避免每次击键 getValue()）。 */
function getContent(): string {
    if (loading.value || result.value?.binary || error.value !== null) return ''
    return modifiedModel?.getValue() ?? content.value
}

// 退出预览时以容器真实尺寸显式重排：display:none 往返后 monaco 的自我引用测量
// （读自己 root 的内联高度）不会感知外部尺寸变化，必须传 dimension 绕过；
// 也兜住预览期间容器尺寸变化（拖 splitter / 窗口缩放）的场景。
watch(previewMode, async (on) => {
    if (on) return
    await nextTick()
    const el = containerRef.value
    if (el && diffEditor) diffEditor.layout({ width: el.clientWidth, height: el.clientHeight })
})

/** 保存 modified 侧内容回工作区文件（仅 editable 且 dirty 时有效）。
 *  快照防过期：save 网络往返期间可能切文件 / 切 agent，落地前必须校验 props 未变，
 *  否则旧内容会覆到新路径（静默数据损坏，同 WorkspaceFileView.save 的防护）。 */
async function save(): Promise<boolean> {
    if (viewer.invalidated.value || !diffEditor || !editable.value || isSaving.value || loading.value) return false
    if (!modifiedModel) return false
    const savedVersionId = modifiedModel.getAlternativeVersionId()
    if (savedVersionId === baselineVersionId) return true
    const sourcePathAtStart = loadedSourcePath
    if (!sourcePathAtStart || !loadedRequestedPath || loadedRequestedPath !== props.sourcePath) {
        toast.error(t('workspace.sourcePathChanged'))
        return false
    }
    const requestedPathAtStart = loadedRequestedPath
    // Monaco keeps the original UTF-8 BOM in the text model, but omits it from getValue() by default.
    const next = modifiedModel.getValue(undefined, true)
    const agentAtStart = props.agentId
    const wsPathAtStart = dirtyPath.value
    const directoryAtStart = props.directoryId
    const seqAtStart = loadSeq
    const modelAtStart = modifiedModel
    isSaving.value = true
    try {
        await saveFile(agentAtStart, wsPathAtStart, next, sourcePathAtStart,directoryAtStart)
        if (
            !unmounted
            && seqAtStart === loadSeq
            && modifiedModel === modelAtStart
            && agentAtStart === props.agentId && directoryAtStart === props.directoryId && !viewer.invalidated.value
            && wsPathAtStart === dirtyPath.value
            && requestedPathAtStart === props.sourcePath
        ) {
            baselineVersionId = savedVersionId
            isDirty.value = modifiedModel.getAlternativeVersionId() !== baselineVersionId
            content.value = previewMode.value ? modifiedModel.getValue() : next
        }
        // git 刷新守门同 WorkspaceFileView：文件已成功落盘，即便期间切了 staged/commit
        // 或其他文件，只要 store 仍归属本 agent 就应刷新 git；若已切 agent（ensureAgent
        // → reset 过），旧 agent 的刷新不得写进新 agent 的 store。
        if (git.currentAgentId === agentAtStart) {
            notifyGitFileSaved({ git, agentId: agentAtStart, path: wsPathAtStart, directoryId: directoryAtStart })
        }
        toast.success(t('workspace.fileSaved'))
        return true
    } catch (e: any) {
        toast.error(e?.message || String(e))
        return false
    } finally {
        isSaving.value = false
    }
}

function setupResizeObserver() {
    if (!containerRef.value) return
    resizeObserver = new ResizeObserver((entries) => {
        // 0 尺寸守门：display:none（预览/二进制隐藏）时 RO 会报 0×0，若照常 layout()，
        // monaco 会把 0 钳成 5×5 并把 root 高度写成内联 height:5px，此后测量自我引用
        // （读自己 root 的 clientHeight=5）永久锁死，事后任何 layout() 都救不回。
        // → 0 尺寸直接跳过，保持最后一个有效布局；恢复可见时 RO 会以真实尺寸再次触发。
        const r = entries[0]?.contentRect
        if (!r || r.width === 0 || r.height === 0) return
        diffEditor?.layout()
    })
    resizeObserver.observe(containerRef.value)
}

const showEmptyDiff = computed(() => {
    if (!result.value) return false
    if (result.value.binary) return false
    return (result.value.before ?? '') === (result.value.after ?? '')
})

onMounted(() => {
    setupResizeObserver()
    load()
})

watch(
    () => [props.agentId, props.repo, props.directoryId, props.mode, props.file, props.refSha],
    () => {
        // 同步重置 dirty/baseline：避免上一个文件的 dirty 在 fetch await 窗口内
        // 以新路径写进全局 dirty 槽（fetch 失败时不重置则永久残留）。重拉落地后
        // 按新 baseline 重算。WorkspaceFileView 修过一模一样的 bug（同款防护）。
        isDirty.value = false
        baselineVersionId = 0
        // 预览模式与内容同步重置：避免切到不可预览文件后 Preview 按钮消失但 iframe 残留
        //（同 WorkspaceFileView 的 path 切换重置）。
        previewMode.value = false
        content.value = ''
        load()
    },
)

// dirty 接入全局 viewer 单槽：跨组件（session 切换 / workspace 树切换）检查未保存丢弃。
// props 变化（切文件）时 load() 会重置 isDirty → watch 同步清槽。
watch(
    [isDirty, dirtyPath],
    () => {
        viewer.setDirty(isDirty.value ? dirtyPath.value : null)
    },
    { immediate: true },
)

onBeforeUnmount(() => {
    unmounted = true
    loadSeq++
    // 组件卸载时主动清一次全局 dirty 槽（viewer.close() 也会干，这里是底）。
    viewer.setDirty(null)
    resizeObserver?.disconnect()
    disposeEditor()
})

/** 复制用：按需拉取 git 原生 unified diff 文本（与编辑器内的行级 diff 计算无关，
 *  以 git 输出为准）。失败抛错由调用方提示；后端有字节上限截断保护。 */
async function getUnifiedDiff(): Promise<string> {
    const r = await fetchDiff(props.agentId, {
        repo: props.directoryId ? {directoryId:props.directoryId,path:props.repo} : props.repo,
        mode: props.mode,
        file: props.file,
        ref: props.refSha,
    })
    return r.diff ?? ''
}

defineExpose({
    sideBySide,
    toggleSideBySide,
    previewMode,
    togglePreview,
    getUnifiedDiff,
    /** modified 侧内容（load/save/preview 时同步）；实时全文请优先调 getContent() */
    content,
    getContent,
    selection: selected.selection,
    getSelection: selected.get,
    isDirty,
    isSaving,
    save,
    isEditable: editable,
    isReadOnly,
})
</script>

<template>
    <div class="relative h-full w-full flex flex-col">
        <!-- 顶部 banner -->
        <div v-if="result?.binary" class="bg-warning/10 text-warning text-xs px-3 py-2 border-b border-warning/30 shrink-0">
            ⚠ {{ t('workspace.binaryFile') }}
        </div>
        <div v-else-if="result?.truncated"
            class="bg-warning/10 text-warning text-xs px-3 py-2 border-b border-warning/30 shrink-0">
            ⚠ {{ t('workspace.fileTruncated') }}
        </div>

        <div class="relative flex-1 min-h-0">
            <!-- 预览（after 侧实时内容，可编辑 diff 含未保存编辑）：复用共享 WorkspacePreviewPane -->
            <WorkspacePreviewPane v-if="previewMode && previewKind" ref="previewRef"
                @selection-change="onPreviewSelection"
                :kind="previewKind"
                :content="content"
                :title="file"
                :file-source="{ path: repo === '.' ? file : repo + '/' + file, scope: 'workspace', agentId, directoryId }" />

            <!-- 预览时用 hidden（display:none）+ 退出时显式 layout 补偿（见 previewMode watch）：
                 monaco 内部大量元素显式设置 visibility:visible，会击穿父容器的 visibility:hidden
                 （实测子树 400+ 元素可见），且其内部定位元素树序在预览层之后 → 会盖住预览。 -->
            <div ref="containerRef" class="h-full w-full"
                :class="{ hidden: result?.binary || previewMode }" />

            <div v-if="loading"
                class="absolute inset-0 flex items-center justify-center bg-base-100/60 pointer-events-none">
                <span class="loading loading-spinner loading-md text-primary" />
            </div>

            <div v-else-if="error" class="absolute inset-0 flex items-center justify-center p-4 bg-base-100">
                <div class="text-error text-sm font-mono wrap-anywhere">{{ error }}</div>
            </div>

            <div v-else-if="result?.binary"
                class="absolute inset-0 flex items-center justify-center text-base-content/60 text-sm">
                {{ t('workspace.binaryFile') }}
            </div>

            <div v-else-if="showEmptyDiff"
                class="absolute inset-0 flex items-center justify-center text-base-content/60 text-sm pointer-events-none">
                {{ t('workspace.diffNoChanges') }}
            </div>
        </div>
    </div>
</template>
