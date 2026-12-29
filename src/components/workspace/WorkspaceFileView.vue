<script setup lang="ts">
/**
 * Workspace 专用文件编辑器，基于 monaco-editor。
 *
 * 设计原则（VSCode 体验）：
 * - 打开即可直接编辑，无 view/edit 模式切换
 * - Ctrl/Cmd+S 保存；父组件头部也提供 Save 按钮
 * - dirty 追踪：内容 vs baseline 比对，关闭/切换文件前由父组件 confirm
 * - 二进制 / 截断的文件强制 readOnly（编辑后保存会写入损坏 / 截断数据 → 安全约束，不是 UX 选项）
 * - 媒体文件（图片/音频/视频/PDF）走专用 raw 端点（workspace / agent / absolute）拿 blob 后
 *   用 <img>/<audio>/<video> 渲染，不走 monaco；音视频用原生 controls（播放/进度/音量/全屏）
 * - PDF 交给 pdf.js 内嵌查看器（PdfJsViewer：canvas + 文本层，连续滚动 / 缩放 / 下载）：安卓 WebView
 *   没有原生 PDF 查看器，桌面 / 安卓 / 移动 Web 统一走同一组件；查看器与 pdf.js 都是异步块，打开 PDF 才加载
 * - HTML 预览（previewMode）用 iframe srcdoc 盖在编辑器之上，内容跟 dirty buffer
 * - SVG 预览（previewMode）源码包成完整 HTML 文档走 iframe srcdoc + 空 sandbox
 *   （无 allow-scripts / allow-same-origin，内嵌脚本/事件处理器一律不执行，比 HTML 更严格）
 * - 普通 Markdown 默认只读渲染，按需切换 Milkdown 视觉编辑或 Monaco 源码。
 * - Markdown 只读预览复用 chat 的 MarkdownRenderer，与其共享同一个
 *   agent-output 信任边界：markdown-it 默认 html=false 转义裸 HTML / 禁 javascript: scheme，
 *   但 mermaid securityLevel:'loose'、v-html 渲染到主文档是已知风险点（跟 chat 等价）；
 *   文件预览携带源路径和 scope，使本地链接/图片按真实文件目录解析。
 *
 * defineExpose 给父组件用：
 *   isDirty / isSaving / isBinary / isTruncated / isReadOnly / mediaKind
 *   previewMode / togglePreview / content / getContent / save
 */
import { ref, watch, onMounted, onBeforeUnmount, useTemplateRef, computed, nextTick, h, defineAsyncComponent, defineComponent } from 'vue'
import { useI18n } from 'vue-i18n'
import type * as monaco from 'monaco-editor'
import {
    fetchFile, saveFile,
    fetchAgentFile, saveAgentFile,
    fetchAbsoluteFile, saveAbsoluteFile,
    fetchRawFile, mediaKindFromPath, previewableExt,
    type MediaKind,
} from '../../composables/workspace-api'
import { useToast } from '../../composables/useToast'
import { useWorkspaceViewer } from '../../composables/useWorkspaceViewer'
import { useWorkspaceGit } from '../../composables/useWorkspaceGit'
import { notifyGitFileSaved } from '../../utils/gitSaveRefresh'
import { languageFromPath, guessLanguageFromContent, resolveLanguageId } from './monaco-languages'
import { loadMonacoSetup, type MonacoSetup } from './monaco-loader'
import WorkspacePreviewPane from './WorkspacePreviewPane.vue'
import WorkspaceVisualMarkdown from './WorkspaceVisualMarkdown.vue'
import { useViewerSelection } from '../../composables/useViewerSelection'
import { buildAbsolutePath, runOpenerAction, shouldShowLocalOpenItems } from '../../composables/useFileActions'
import { downloadCurrentFile } from '../../composables/useViewerActions'
import { effectiveGatewayMode } from '../../composables/local-server'
import { isTauri } from '../../composables/notify-server-connection'
import { useAgentsState } from '../../composables/useAgentsState'

const props = defineProps<{
    /** agentId：workspace/agent scope 需要（走 agent-scoped API）；absolute/text 不用（传空串）。 */
    agentId: string
    /** workspace 相对路径 (scope=workspace) 或 agentDir 相对路径 (scope=agent)。
     *  text 模式无路径，传空串（isTextMode 由 content 判定，不走 loadFile）。 */
    path: string
    sourcePath: string | null
    /** 直接传入内容（text 只读预览模式），优先于 path：有 content 则跳过 fetch 直接展示。 */
    content?: string
    /** 默认 workspace；走 /file。agent 走 /agent-file，对应 paths.agentDir(id) 下的配置文件。
     *  absolute 走 /api/files/open，任意绝对路径（工具调用返回的真实文件系统路径）。 */
    scope?: 'workspace' | 'agent' | 'absolute'
    directoryId?: string
    /** 通过文档链接打开时，直接展示可预览格式。 */
    initialPreview?: boolean | 'visual'
    /** 强制只读（text 预览模式传 true）。默认 false，文件模式可编辑。 */
    readonly?: boolean
    /** text 模式的语言标签（markdown fence 的 info string，如 'python'）。
     *  优先于 guessLanguageFromContent：代码块全屏按声明的语言高亮，而非靠内容猜。 */
    language?: string
}>()

/** text 只读预览模式：传了 content 即走此分支，跳过 fetch/save/dirty/git。 */
const isTextMode = computed(() => props.content !== undefined)

const scope = computed(() => props.scope ?? 'workspace')
const fetchByScope = (id: string, p: string) =>
    scope.value === 'agent' ? fetchAgentFile(id, p)
        : scope.value === 'absolute' ? fetchAbsoluteFile(p)
            : fetchFile(id, p, props.directoryId)
const saveByScope = (id: string, p: string, content: string, expectedSourcePath: string) =>
    scope.value === 'agent' ? saveAgentFile(id, p, content, expectedSourcePath)
        : scope.value === 'absolute' ? saveAbsoluteFile(p, content)
            : saveFile(id, p, content, expectedSourcePath, props.directoryId)

const { t } = useI18n()
const toast = useToast()
const viewer = useWorkspaceViewer()
const git = useWorkspaceGit()

const containerRef = useTemplateRef<HTMLDivElement>('containerRef')
const loading = ref(false)
const error = ref<string | null>(null)

// 暴露给父组件的状态
const isSaving = ref(false)
const isBinary = ref(false)
const isTruncated = ref(false)
/** 媒体预览：图片/音频/视频/PDF 扩展名命中 → 走 raw 获取 blob URL 渲染（三个 scope 都支持）。 */
const mediaKind = ref<MediaKind | null>(null)
const mediaObjectUrl = ref<string | null>(null)
/** 异步块加载失败 / 超时后的重试：换 key 重新挂载异步组件包装器，loader 会重新执行。 */
const pdfViewerEpoch = ref(0)
/** PDF 查看器（异步块）：打开 PDF 时才下载查看器代码与 pdf.js。加载期间先铺转圈占位，避免先空白一拍；
 *  加载失败或超时（30s）渲染可见的错误态（含重试 / 下载），不能让界面一直空白。 */
const PdfJsViewer = defineAsyncComponent({
    loader: () => import('./PdfJsViewer.vue'),
    // 异步块加载期间的转圈占位；inheritAttrs:false → 不把 src / name 等透传属性写到占位元素上
    loadingComponent: defineComponent({
        inheritAttrs: false,
        setup: () => () => h('div', { class: 'absolute inset-0 flex items-center justify-center bg-base-100/60 pointer-events-none' },
            [h('span', { class: 'loading loading-spinner loading-md text-primary' })]),
    }),
    // 加载失败 / 超时：包装器以 { error } 渲染本组件（此时没有文档级错误 UI，必须自己可见）；下载与工具栏同一流程
    errorComponent: defineComponent({
        inheritAttrs: false,
        props: { error: { type: Error, default: null } },
        setup(props) {
            return () => h('div', { role: 'alert', class: 'absolute inset-0 flex flex-col items-center justify-center gap-2 bg-base-100 p-6 text-center text-sm text-error' }, [
                h('p', t('workspace.pdf.viewerLoadError')),
                props.error?.message ? h('p', { class: 'max-w-full wrap-anywhere font-mono text-xs opacity-60' }, props.error.message) : null,
                h('div', { class: 'flex gap-2' }, [
                    h('button', { type: 'button', class: 'btn btn-sm', onClick: () => { pdfViewerEpoch.value++ } }, t('common.retry')),
                    h('button', { type: 'button', class: 'btn btn-sm', onClick: downloadPdf }, t('workspace.menu.download')),
                ]),
            ])
        },
    }),
    delay: 0,
    timeout: 30_000,
})
/** PDF 查看器工具栏的「下载」：与 ⋮ 菜单的 Download 同一流程（服务端流式落盘，不受预览的 64MB 上限约束）。 */
function downloadPdf() {
    downloadCurrentFile(props.agentId, props.path, scope.value, props.directoryId)
}
/** PDF 查看器工具栏的「用系统程序打开」：门控与 ⋮ 菜单的本地打开一致——仅 Tauri 桌面 + 本地网关，
 *  且拿得到真实绝对路径（/assets URL 不是磁盘路径）。返回点击回调，不可用时为 null。 */
const pdfOpenLocally = computed<(() => void) | null>(() => {
    if (mediaKind.value !== 'pdf' || !shouldShowLocalOpenItems(isTauri, effectiveGatewayMode()) || props.path.startsWith('/assets/')) return null
    const agent = useAgentsState().agentsList.find(a => a.id === props.agentId)
    const root = scope.value === 'agent' ? agent?.agentDir
        : props.directoryId ? agent?.additionalDirectories?.find(d => d.id === props.directoryId)?.path : agent?.workspaceDir
    const absPath = scope.value === 'absolute' ? props.path : root ? buildAbsolutePath(root, props.path) : null
    return absPath ? () => void runOpenerAction('workspace.menu.openLocally', opener => opener.openPath(absPath)) : null
})
/** 预览模式（html/svg iframe、md 渲染器）—— true 时预览渲染替换编辑器。
 *  父组件通过 togglePreview() 控制。 */
const previewMode = ref(false)
const visualMarkdown = ref(false)
watch(viewer.invalidated, invalid => { if(invalid) previewMode.value=false })
/** 当前预览/加载内容（仅在 load/save 与 previewMode=true 时同步，避免每次击键 O(N) 拼接全文） */
const content = ref('')
/** dirty 态：O(1) 比对 model.getAlternativeVersionId() !== baselineVersionId */
const isDirty = ref(false)
let baselineVersionId = 0
let baselineMarkdown = ''
/** 只读条件：强制 readonly / 二进制 / 截断 / load 失败 / 媒体 */
const isReadOnly = computed(() => props.readonly || isBinary.value || isTruncated.value || mediaKind.value !== null || error.value !== null)

let monacoSetup: MonacoSetup | null = null
let editor: monaco.editor.IStandaloneCodeEditor | null = null
/** 当前媒体加载的中止器：切文件/卸载时 abort 旧下载。防两个泄露窗口：
 *  a) 卸载后 fetch 仍完成 → objectURL 无人 revoke（视频量级下被放大）；
 *  b) 快速切回同一文件时旧响应覆盖新 objectURL。
 *  abort 同时省掉卸载后无意义的整段下载。 */
let mediaAbort: AbortController | null = null
let selectionDisposer: monaco.IDisposable | null = null
let modelChangeDisposer: monaco.IDisposable | null = null
let resizeObserver: ResizeObserver | null = null
let loadSeq = 0
let unmounted = false

const selected = useViewerSelection()
let loadedSourcePath: string | null = null
let loadedRequestedPath: string | null = null
watch(() => props.sourcePath, selected.clear, { flush: 'sync' })
const previewRef = useTemplateRef<InstanceType<typeof WorkspacePreviewPane>>('previewRef')
const visualRef = useTemplateRef<InstanceType<typeof WorkspaceVisualMarkdown>>('visualRef')
function applyVisualContent(text: string) {
    if (!visualMarkdown.value || !previewMode.value || loading.value || isReadOnly.value || viewer.invalidated.value) return
    const model = editor?.getModel()
    if (!model) return
    const value = model.getValue(undefined, true).startsWith('\uFEFF') ? text.replace(/^\uFEFF/, '') : text
    if (model.getValue() !== value) {
        model.pushEditOperations([], [{ range: model.getFullModelRange(), text: value }], () => null)
    }
}
function flushVisualContent() {
    const value = visualRef.value?.getMarkdown()
    if (value !== undefined) applyVisualContent(value)
}
const canSelect = () => !!loadedSourcePath && !!loadedRequestedPath && loadedRequestedPath === props.sourcePath
    && !unmounted && !isTextMode.value && !loading.value && !error.value && !isBinary.value && !mediaKind.value
function onPreviewSelection(text: string) {
    if (!canSelect() || !previewMode.value || !text) return selected.clear()
    const snapshot = content.value
    selected.set({ text, rendered: true, sourcePath: loadedSourcePath!, dirty: isDirty.value, truncated: isTruncated.value },
        () => canSelect() && previewMode.value && content.value === snapshot && (visualMarkdown.value ? visualRef.value?.getSelectionText() : previewRef.value?.getSelectionText()) === text)
}
watch([previewMode, isDirty], selected.clear)

async function ensureEditor(seq: number): Promise<MonacoSetup | null> {
    if (editor && monacoSetup) return monacoSetup
    const setup = await loadMonacoSetup()
    if (unmounted || seq !== loadSeq || !containerRef.value) return null
    monacoSetup = setup
    setup.ensureMonacoThemeSync()
    if (!editor) {
        editor = setup.monaco.editor.create(containerRef.value, {
            value: '',
            language: 'plaintext',
            theme: setup.monacoThemeFromDaisy(),
            readOnly: false, // 默认就能编辑（VSCode 风格）
            ...setup.MONACO_FILE_EDITOR_OPTIONS,
        })
        // Ctrl/Cmd+S → save。Monaco 默认会把 Ctrl+S 给 cmd palette 用，addCommand 直接覆盖。
        selectionDisposer = selected.bind(editor, () => canSelect() && !previewMode.value, () => ({ sourcePath: loadedSourcePath!, dirty: isDirty.value, truncated: isTruncated.value }))
        editor.addCommand(setup.monaco.KeyMod.CtrlCmd | setup.monaco.KeyCode.KeyS, () => {
            save()
        })
    }
    return setup
}

function disposeEditor() {
    selectionDisposer?.dispose()
    selectionDisposer = null
    modelChangeDisposer?.dispose()
    modelChangeDisposer = null
    if (editor) {
        const model = editor.getModel()
        editor.dispose()
        model?.dispose()
        editor = null
    }
}

/** 清空已有 Monaco Model 文本与监听，避免切到媒体/二进制文件后旧大文本 buffer 滞留内存。 */
function clearEditorModel() {
    modelChangeDisposer?.dispose()
    modelChangeDisposer = null
    if (editor && monacoSetup) {
        const model = editor.getModel()
        if (model) {
            monacoSetup.monaco.editor.setModelLanguage(model, 'plaintext')
            model.setValue('')
        }
        editor.updateOptions({ readOnly: true })
    }
    isDirty.value = false
    baselineVersionId = 0
    content.value = ''
}

function attachModelChangeListener() {
    modelChangeDisposer?.dispose()
    if (!editor) return
    modelChangeDisposer = editor.onDidChangeModelContent(() => {
        const model = editor?.getModel()
        if (!model) return
        isDirty.value = previewableExt(props.path) === 'md'
            ? model.getValue(undefined, true) !== baselineMarkdown
            : model.getAlternativeVersionId() !== baselineVersionId
        if (previewMode.value) {
            content.value = model.getValue()
        }
    })
}

/** 按需读取实时全文（供父组件 ⋮ 菜单复制/发送用，避免每次击键 getValue()）。 */
function getContent(): string {
    if (loading.value || isBinary.value || mediaKind.value !== null || error.value !== null) return ''
    flushVisualContent()
    return editor?.getValue() ?? content.value
}

/** text 只读预览模式：直接用 props.content 初始化 model，不 fetch、不 save、不 dirty。
 *  由 isTextMode 分支调用（工具结果预览 / 代码块全屏）。 */
async function loadText() {
    selected.clear()
    loadedSourcePath = null
    loadedRequestedPath = null
    const seq = ++loadSeq
    loading.value = !editor || !monacoSetup
    const wasHidden = isBinary.value || mediaKind.value !== null || previewMode.value
    mediaAbort?.abort()
    mediaAbort = null
    mediaKind.value = null
    if (mediaObjectUrl.value) {
        URL.revokeObjectURL(mediaObjectUrl.value)
        mediaObjectUrl.value = null
    }
    error.value = null
    isBinary.value = false
    isTruncated.value = false
    previewMode.value = false
    isDirty.value = false
    baselineVersionId = 0
    content.value = ''
    try {
        if (wasHidden || !containerRef.value || containerRef.value.clientWidth === 0 || containerRef.value.clientHeight === 0) {
            await nextTick()
            if (unmounted || seq !== loadSeq) return
        }
        const setup = await ensureEditor(seq)
        if (!setup || !editor) return
        const text = props.content ?? ''
        const lang = props.language ? resolveLanguageId(props.language) : guessLanguageFromContent(text)
        modelChangeDisposer?.dispose()
        modelChangeDisposer = null
        let model = editor.getModel()
        if (model) {
            setup.monaco.editor.setModelLanguage(model, lang)
            model.setValue(text)
        } else {
            model = setup.monaco.editor.createModel(text, lang)
            editor.setModel(model)
        }
        baselineVersionId = model.getAlternativeVersionId()
        isDirty.value = false
        content.value = text
        attachModelChangeListener()
        editor.updateOptions({ readOnly: isReadOnly.value })
        editor.setScrollPosition({ scrollTop: 0 })
        const el = containerRef.value
        if (el && el.clientWidth > 0 && el.clientHeight > 0) {
            editor?.layout({ width: el.clientWidth, height: el.clientHeight })
        }
    } catch (e: any) {
        if (unmounted || seq !== loadSeq) return
        error.value = e?.message || String(e)
    } finally {
        if (!unmounted && seq === loadSeq) loading.value = false
    }
}

async function loadFile(path: string) {
    selected.clear()
    loadedSourcePath = null
    loadedRequestedPath = null
    const sourcePathAtLoad = props.sourcePath
    const seq = ++loadSeq
    if (!path) {
        loading.value = false
        mediaAbort?.abort()
        mediaAbort = null
        modelChangeDisposer?.dispose()
        modelChangeDisposer = null
        if (editor) editor.setValue('')
        isDirty.value = false
        baselineVersionId = 0
        content.value = ''
        return
    }
    loading.value = true
    error.value = null
    isBinary.value = false
    isTruncated.value = false
    // 重置媒体状态：切文件时上一个 object URL 要释放，避免泄露；
    // 同时中止上一文件还在途的媒体下载（见 mediaAbort 注释）。
    mediaAbort?.abort()
    mediaAbort = new AbortController()
    const abort = mediaAbort
    mediaKind.value = null
    if (mediaObjectUrl.value) {
        URL.revokeObjectURL(mediaObjectUrl.value)
        mediaObjectUrl.value = null
    }
    // 在 fetch 期间临时强制只读：避免用户在 await 窗口内的输入被随后的 setValue 打丢。
    // load 末尾会按 isReadOnly.value 恢复。
    editor?.updateOptions({ readOnly: true })

    // 媒体分支（图片/音频/视频/PDF）：扩展名命中即可，三个 scope 都走专用 raw 端点。
    //   workspace → /raw，agent → /agent-raw（后端带 workspace/sessions 顶层过滤），
    //   absolute → /api/files/raw。SVG 不在白名单：避免含脚本的 SVG 在同源下被执行。
    //   PDF 注意：/assets 公开端点不收文档类，absolute scope 必须传真实磁盘路径。
    const kind = mediaKindFromPath(path)
    if (kind) {
        try {
            // 预览大小硬顶：超限不整段 blob() 进 WebView 内存（移动端 OOM/长白屏），
            // 引导走下载（下载通道无限制）。音频产物远小于此，只拦工作区大视频。
            let blob = await fetchRawFile(props.agentId, path, scope.value, abort.signal, {
                directoryId: props.directoryId,
                maxBytes: 64 * 1024 * 1024,
            })
            // 过期响应守卫：卸载、被更新的加载取代或本次加载已被中止
            // → 丢弃响应，绝不 createObjectURL（否则无人 revoke）。
            if (unmounted || seq !== loadSeq || abort.signal.aborted) return
            if (kind === 'pdf') {
                // 显式定型为 application/pdf：HTTP 响应是信任边界，不依赖服务端 content-type。这份 object URL
                // 只交给 pdf.js 读字节，但类型写死后即使被别处以同源方式打开也不会被当成 HTML 执行。
                blob = new Blob([blob], { type: 'application/pdf' })
            }
            mediaKind.value = kind
            mediaObjectUrl.value = URL.createObjectURL(blob)
            // 媒体不过 monaco：复用与二进制分支同款的清理逻辑，避免旧大文本 buffer 滞留内存。
            clearEditorModel()
            return
        } catch (e: any) {
            // abort 抛出（AbortError）说明这次加载已被放弃，静默返回，不弹错误横幅。
            if (unmounted || seq !== loadSeq || abort.signal.aborted) return
            error.value = e?.message || String(e)
            return
        } finally {
            if (!unmounted && seq === loadSeq) loading.value = false
        }
    }

    try {
        const data = await fetchByScope(props.agentId, path)
        // await 期间可能切文件 / 切 agent / 切 scope / 切模式 / 卸载，用 seq 守卫防过期响应
        if (unmounted || seq !== loadSeq) return
        if (data.binary) {
            isBinary.value = true
            // 占位空内容 + 强制只读（若此前已创建 editor，清空其 model 避免旧文本滞留内存）
            clearEditorModel()
            return
        }
        const setup = await ensureEditor(seq)
        if (!setup || !editor) return
        const lang = languageFromPath(path)
        isTruncated.value = data.truncated
        modelChangeDisposer?.dispose()
        modelChangeDisposer = null
        let model = editor.getModel()
        if (model) {
            setup.monaco.editor.setModelLanguage(model, lang)
            model.setValue(data.content)
        } else {
            model = setup.monaco.editor.createModel(data.content, lang)
            editor.setModel(model)
        }
        baselineVersionId = model.getAlternativeVersionId()
        isDirty.value = false
        baselineMarkdown = model.getValue(undefined, true)
        // Monaco owns the BOM separately; don't pass it into the visual editor.
        content.value = model.getValue()
        loadedRequestedPath = sourcePathAtLoad
        loadedSourcePath = scope.value === 'absolute' ? data.path : data.sourcePath ?? null
        const kind = previewableExt(path)
        // Markdown opens in the rich read-only renderer unless visual edit or source
        // mode was explicitly selected in the navigation history.
        previewMode.value = !data.truncated && Boolean(kind === 'md' ? props.initialPreview !== false : props.initialPreview && kind)
        visualMarkdown.value = previewMode.value && kind === 'md' && props.initialPreview === 'visual' && !isReadOnly.value
        attachModelChangeListener()
        // truncated 文件强制只读，正常文件可编辑
        editor.updateOptions({ readOnly: isReadOnly.value })
        editor.setScrollPosition({ scrollTop: 0 })
    } catch (e: any) {
        if (unmounted || seq !== loadSeq) return
        error.value = e?.message || String(e)
    } finally {
        if (!unmounted && seq === loadSeq) loading.value = false
    }
}

async function save(): Promise<boolean> {
    // load 期间拒绝 save：此时 content/baseline 还是上一个文件的，但 props.path 已是新文件，
    // 直接取 editor.getValue() 写出去会把旧内容覆到新路径 → 静默数据损坏。
    if (!editor || isSaving.value || loading.value) return false
    if (isReadOnly.value) return false
    const sourcePathAtStart = loadedSourcePath
    if (!sourcePathAtStart || !loadedRequestedPath || loadedRequestedPath !== props.sourcePath) {
        toast.error(t('workspace.sourcePathChanged'))
        return false
    }
    flushVisualContent()
    if (!isDirty.value) return true
    const requestedPathAtStart = loadedRequestedPath
    const model = editor.getModel()
    if (!model) return false
    // 快照防过期：仅当 await 后未卸载、loadSeq/model/模式与 props 均未变，才可以把中途的 savedVersionId 记录为新 baseline。
    const pathAtStart = props.path
    const directoryAtStart = props.directoryId
    const agentAtStart = props.agentId
    const scopeAtStart = scope.value
    const seqAtStart = loadSeq
    const modelAtStart = model
    const savedVersionId = model.getAlternativeVersionId()
    // Monaco keeps the original UTF-8 BOM in the text model, but omits it from getValue() by default.
    const next = model.getValue(undefined, true)
    isSaving.value = true
    try {
        await saveByScope(agentAtStart, pathAtStart, next, sourcePathAtStart)
        if (
            !unmounted
            && seqAtStart === loadSeq
            && !isTextMode.value
            && editor?.getModel() === modelAtStart
            && pathAtStart === props.path && directoryAtStart === props.directoryId && !viewer.invalidated.value
            && agentAtStart === props.agentId
            && scopeAtStart === scope.value
            && requestedPathAtStart === props.sourcePath
        ) {
            baselineVersionId = savedVersionId
            baselineMarkdown = next
            isDirty.value = previewableExt(pathAtStart) === 'md'
                ? modelAtStart.getValue(undefined, true) !== baselineMarkdown
                : modelAtStart.getAlternativeVersionId() !== baselineVersionId
            content.value = previewMode.value ? modelAtStart.getValue() : next
        }
        // 通知 git store：保存改了 worktree → status 与 repos 下拉摘要都可能变。
        // 守门：仅 workspace scope（agent scope 与 git 无关）且 store 仍归属本
        // agent（save 网络往返期间可能已切 agent，此时组件已卸载、props 冻结）。
        // 归属门控与 fire-and-forget 语义见 notifyGitFileSaved（utils/gitSaveRefresh）。
        if (scopeAtStart === 'workspace' && git.currentAgentId === agentAtStart) {
            notifyGitFileSaved({ git, agentId: agentAtStart, path: pathAtStart, directoryId: directoryAtStart })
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

// 预览切换：父组件 Preview 按钮调用。
// .html/.md/.svg 都可切换；渲染分支由 WorkspacePreviewPane 按 previewKind 选择。
const previewKind = computed(() => previewableExt(props.path))

function togglePreview() {
    if (previewKind.value === null) return
    flushVisualContent()
    const next = !previewMode.value
    if (next && !loading.value && editor) {
        content.value = editor.getValue()
    }
    previewMode.value = next
    // Source toggles always return to the reader. Visual editing is explicit.
    visualMarkdown.value = false
    viewer.setPreviewMode(next)
}

function showMarkdownReader() {
    if (previewKind.value !== 'md' || loading.value) return
    flushVisualContent()
    content.value = editor?.getValue() ?? content.value
    visualMarkdown.value = false
    previewMode.value = true
    viewer.setPreviewMode(true)
}

function showMarkdownVisual() {
    if (previewKind.value !== 'md' || loading.value || isReadOnly.value) return
    content.value = editor?.getValue() ?? content.value
    visualMarkdown.value = true
    previewMode.value = true
    viewer.setPreviewMode('visual')
}

// 容器尺寸变化时（splitter 拖动 / 父级 flex 变化）通知 monaco 重排
function setupResizeObserver() {
    if (!containerRef.value) return
    resizeObserver = new ResizeObserver((entries) => {
        // 0 尺寸守门（同 WorkspaceDiffEditor）：display:none（二进制/媒体/预览隐藏）时 RO 会报 0×0，
        // 若照常 layout()，monaco 会把 0 钳成 5×5 并把 root 高度写成内联 height:5px 导致锁死。
        const r = entries[0]?.contentRect
        if (!r || r.width === 0 || r.height === 0) return
        editor?.layout({ width: r.width, height: r.height })
    })
    resizeObserver.observe(containerRef.value)
}

onMounted(() => {
    setupResizeObserver()
    if (isTextMode.value) void loadText()
    else loadFile(props.path)
})

// path / agentId / scope / 模式 变化即重拉
// 同步重置 isDirty/baselineVersionId/content：避免上一个文件的 dirty 状态在 fetch await 窗口内被
// `[isDirty, props.path]` watcher 误认为新文件的 dirty → viewer.dirty 错挂。
// 预览模式也重置：避免从 html 切到别的文件后 Preview 按钮消失但 iframe 残留。
watch(() => [props.agentId, props.path, scope.value, props.directoryId, isTextMode.value], () => {
    if (isTextMode.value) return // text 模式不 fetch
    isDirty.value = false
    baselineVersionId = 0
    content.value = ''
    previewMode.value = false
    loadFile(props.path)
})

// text 模式：content / language / 模式 变化重新展示（不 fetch）
watch(() => [props.content, props.language, isTextMode.value], () => {
    if (!isTextMode.value) return
    void loadText()
})

// 向全局 viewer dirty 同步：跨组件（HomeView session 切换 / workspace tree 切文件）检查未保存丢弃。
// path 变化同步重置，避免上一个文件的 dirty 状态泄露到新文件。
// viewer 是单槽语义（同一时刻只开一个文件），所有 scope（含 absolute）都写全局 store，
// 这样切文件 / session 时 confirm 才能拦住未保存改动；close() 会清理。
watch(
    [isDirty, () => props.path],
    ([dirty, path]) => {
        viewer.setDirty(dirty ? path : null)
    },
    { immediate: true },
)

onBeforeUnmount(() => {
    unmounted = true
    loadSeq++
    // 组件卸载（viewer.close 或切出 diff）时主动清一次；
    // viewer.close() 本身也会干这件事，这里是底，防不走 close 路径的卸载场景。
    viewer.setDirty(null)
    resizeObserver?.disconnect()
    // 卸载时中止在途媒体下载：否则 fetch 完成后 createObjectURL 的 URL 无人 revoke。
    mediaAbort?.abort()
    mediaAbort = null
    if (mediaObjectUrl.value) {
        URL.revokeObjectURL(mediaObjectUrl.value)
        mediaObjectUrl.value = null
    }
    disposeEditor()
})

defineExpose({
    isDirty,
    isSaving,
    isBinary,
    isTruncated,
    isReadOnly,
    mediaKind,
    previewMode,
    visualMarkdown,
    showMarkdownReader,
    showMarkdownVisual,
    togglePreview,
    content,
    getContent,
    selection: selected.selection,
    getSelection: selected.get,
    save,
})
</script>

<template>
    <div class="relative h-full w-full flex flex-col">
        <!-- 截断 / 二进制 banner：媒体不展示 banner（媒体需要走专用分支） -->
        <div v-if="isBinary && !mediaKind" class="bg-warning/10 text-warning text-xs px-3 py-2 border-b border-warning/30 shrink-0">
            ⚠ {{ $t('workspace.binaryFile') }}
        </div>
        <div v-else-if="isTruncated"
            class="bg-warning/10 text-warning text-xs px-3 py-2 border-b border-warning/30 shrink-0">
            ⚠ {{ $t('workspace.fileTruncated') }}
        </div>

        <div class="relative flex-1 min-h-0">
            <!-- 图片：独占容器，居中、等比缩放 -->
            <div v-if="mediaKind === 'image' && mediaObjectUrl"
                class="absolute inset-0 flex items-center justify-center overflow-auto p-4">
                <img :src="mediaObjectUrl" :alt="path"
                    class="max-w-full max-h-full object-contain" />
            </div>

            <!-- 音频：原生 <audio controls>（播放/进度/音量），居中限宽 -->
            <div v-else-if="mediaKind === 'audio' && mediaObjectUrl"
                class="absolute inset-0 flex items-center justify-center p-4">
                <audio :src="mediaObjectUrl" controls class="w-full max-w-xl" />
            </div>

            <!-- 视频：原生 <video controls>，居中、等比缩放到容器内 -->
            <div v-else-if="mediaKind === 'video' && mediaObjectUrl"
                class="absolute inset-0 flex items-center justify-center overflow-auto p-4">
                <video :src="mediaObjectUrl" controls playsinline class="max-w-full max-h-full" />
            </div>

            <!-- PDF：pdf.js 内嵌查看器（异步块，打开 PDF 才加载；桌面 / 安卓 WebView / 移动 Web 同一组件）。
                 blob 经认证 raw 端点取回并显式定型为 application/pdf；下载与「用系统程序打开」走服务端通道。 -->
            <PdfJsViewer v-else-if="mediaKind === 'pdf' && mediaObjectUrl" :src="mediaObjectUrl" :key="pdfViewerEpoch" :name="path"
                :can-open-locally="pdfOpenLocally !== null" @download="downloadPdf" @open-locally="pdfOpenLocally?.()" />

            <!-- HTML / SVG / Markdown 预览（统一沙箱策略见 WorkspacePreviewPane） -->
            <WorkspaceVisualMarkdown v-else-if="previewMode && visualMarkdown && previewKind === 'md'" ref="visualRef" :key="scope + ':' + agentId + ':' + (directoryId || '') + ':' + path"
                :content="content" :readonly="isReadOnly || viewer.invalidated.value"
                :file-source="{ path, scope, agentId, directoryId }" @change="applyVisualContent" @save="save" @selection-change="onPreviewSelection" />
            <WorkspacePreviewPane v-else-if="previewMode && previewKind" ref="previewRef"
                @selection-change="onPreviewSelection"
                :kind="previewKind"
                :content="content"
                :title="path"
                :file-source="{ path, scope, agentId, directoryId }" />

            <!-- 编辑器：默认容器；媒体 / previewMode 时隐藏，不卸载以避免重创建成本 -->
            <div ref="containerRef" class="h-full w-full"
                :class="{ hidden: isBinary || mediaKind !== null || previewMode }" />

            <!-- loading 半透明覆盖（不卸载 editor 容器，避免 layout 抖动）-->
            <div v-if="loading"
                class="absolute inset-0 flex items-center justify-center bg-base-100/60 pointer-events-none">
                <span class="loading loading-spinner loading-md text-primary" />
            </div>

            <div v-else-if="error" class="absolute inset-0 flex items-center justify-center p-4 bg-base-100">
                <div class="text-error text-sm font-mono wrap-anywhere">{{ error }}</div>
            </div>
        </div>
    </div>
</template>
