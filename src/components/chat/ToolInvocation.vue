<script lang="ts">
// 模块级缓存：跨所有 ToolInvocation 卡片共享（<script setup> 顶层是每实例的，
// 长对话每张卡会各自拉一遍 fetchTree/fetchRepos）。值为 Promise 兼做并发去重；
// 失败即从缓存删除，下次点击可重试。status 不缓存（diff 模式判定要新鲜数据）。
const wsRootCache = new Map<string, Promise<string>>()
const reposCache = new Map<string, Promise<{ path: string }[]>>()
</script>

<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import {
    WrenchScrewdriverIcon,
    CheckCircleIcon,
    ExclamationCircleIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    EyeIcon,
} from '@heroicons/vue/24/outline'
import { useWorkspaceViewer } from '../../composables/useWorkspaceViewer'
import { useChatState } from '../../composables/useChatState'
import { fetchRawFile, fetchRepos, fetchStatus, fetchTree } from '../../composables/workspace-api.ts'
import {
    extractArgsPaths,
    findRepoFor,
    isAbsolutePath,
    isAssetUrl,
    joinPath,
    pickDiffMode,
    toRepoRelative,
    toSlash,
    toWorkspaceRelative,
} from '../../utils/tool-file-paths.ts'
import {
    diffEdits,
    extractEdits,
    extractWriteContent,
    toAddDiffLines,
    type DiffLine,
} from '../../utils/tool-diff.ts'
import ToolDiffView from './ToolDiffView.vue'
import { extractToolResultImages, extractAbsoluteToolResultImagePaths, toolResultText } from '../../utils/tool-result-media.ts'
import { useUiSettingsStore } from '../../stores/setting'
import { findToolCardView } from '../../extensions/extension-runtime'
import ExtensionViewHost from '../extensions/ExtensionViewHost.vue'

const props = defineProps<{
    toolName: string
    args: Record<string, any>
    result?: any
    state?: 'calling' | 'success' | 'error'
    errorMessage?: string
    details?: any
}>()

const { t } = useI18n()
const wsViewer = useWorkspaceViewer()
const chatState = useChatState()
const settings = useUiSettingsStore()

/** 动态扩展 tool-card 匹配：命中即交由扩展自渲染，未命中走默认通用工具卡 */
const extToolCardEntry = computed(() => findToolCardView(props.toolName, props.details))
const extToolCardProps = computed(() => ({
    toolName: props.toolName,
    args: props.args,
    result: props.result,
    state: props.state,
    errorMessage: props.errorMessage,
    details: props.details,
}))

const isOpen = ref(false)

const toggleOpen = () => {
    isOpen.value = !isOpen.value
}

const statusText = computed(() => {
    switch (props.state) {
        case 'calling':
            return t('tool.calling', { toolName: props.toolName })
        case 'success':
            return t('tool.used', { toolName: props.toolName })
        case 'error':
            return t('tool.failed', { toolName: props.toolName })
        default:
            return props.toolName
    }
})

const formatJson = (data: any) => {
    try {
        if (typeof data === 'string') {
            // Try to parse if it looks like JSON object/array
            if (data.trim().startsWith('{') || data.trim().startsWith('[')) {
                return JSON.stringify(JSON.parse(data), null, 2)
            }
            return data
        }
        return JSON.stringify(data, null, 2)
    } catch (e) {
        return String(data)
    }
}

/**
 * 结果文本部分（纯函数提取，见 utils/tool-result-media.ts）：全文本拼接；
 * 含 image 块的结果取文本部分（图片由 resultImages 缩略图渲染，base64 不再
 * JSON 序列化成巨块——read 读图曾整 MB 塞进 <pre>）；null = 回退 JSON 显示。
 */
const textResultContent = computed(() => toolResultText(props.result))

/**
 * 绝对路径 image url（服务端磁盘路径，view_image 传入）→ objectURL：webview
 * 无法直接当 URL 渲染（盘符被当协议、根路径被拼 apiBaseUrl 后 404），走
 * fetchRawFile absolute scope（/api/files/raw?path=… 带 auth 拉字节，与
 * WorkspaceFileView 媒体分支同链路）；拉不到（文件不存在/超限）就少一张，
 * 不出裂图。watch 源用 join 串比较：流式期间 result 引用每次变化不重拉
 * 相同内容。agentId 不参与（absolute scope 不用 agent 前缀），无切 agent 竞态。 */
const absoluteImagePaths = computed(() => extractAbsoluteToolResultImagePaths(props.result))
const absoluteImageUrls = ref<string[]>([])
let absoluteImageAbort: AbortController | null = null

watch(() => extToolCardEntry.value ? '' : absoluteImagePaths.value.join('\n'), async (joined) => {
    absoluteImageAbort?.abort()
    for (const u of absoluteImageUrls.value) URL.revokeObjectURL(u)
    absoluteImageUrls.value = []
    if (!joined) return
    const abort = new AbortController()
    absoluteImageAbort = abort
    const urls: string[] = []
    for (const p of joined.split('\n')) {
        try {
            // 预览大小硬顶与 WorkspaceFileView 媒体分支一致；超限抛错 → catch → 不显示
            const blob = await fetchRawFile('', p, 'absolute', abort.signal, {
                maxBytes: 64 * 1024 * 1024,
            })
            urls.push(URL.createObjectURL(blob))
        } catch { /* 拉不到就不显示（不能显示就不显示） */ }
    }
    // 过期守卫：重拉/卸载已把本次作废 → 丢弃（不赋值，新值已由新轮回滚为空）
    if (abort.signal.aborted) {
        for (const u of urls) URL.revokeObjectURL(u)
        return
    }
    absoluteImageUrls.value = urls
}, { immediate: true })

onUnmounted(() => {
    absoluteImageAbort?.abort()
    for (const u of absoluteImageUrls.value) URL.revokeObjectURL(u)
    absoluteImageUrls.value = []
})

/**
 * 结果 image 块 → 可渲染 src（view_image url 形式经 resolveMediaUrl 拼
 * apiBaseUrl；read 等 inline base64 拼 data URI；磁盘绝对路径由上方
 * absoluteImageUrls 拉字节后并入）
 */
const resultImages = computed(() => [
    ...extractToolResultImages(props.result, settings.apiBaseUrl),
    ...absoluteImageUrls.value,
])

/**
 * 从文本中提取合法的文件路径（支持 Unix 和 Windows 路径）
 * Unix:    /home/user/file.txt
 * Windows: D:\folder\file.ts  D:\\folder\\file.ts  D:/folder/file.ts
 * 排除 URL 和 JSON 转义序列（\n \t \r 等）
 */
function extractPaths(text: string): string[] {
    if (!text) return []
    // 1. 移除 URL，防止 URL 路径被误提取
    let cleaned = text.replace(/(?:https?|ftp|wss?):\/\/[^\s"'`,;[\]{}()]+/gi, '')
    // 2. 移除 JSON 转义序列（\n \t \r 等），防止 \n 被视为路径
    //    使用负向后瞻 (?<!\\) 确保不会破坏路径中的 \\t (如 \\test_xxx.txt)
    //    注意：不包含 0，因为 \0 在路径中常见（如 \00-剧情总纲.md）
    cleaned = cleaned.replace(/(?<!\\)\\[nrtbfv]/g, ' ')
    const patterns = [
        // Windows: D:\ or D:\\ or D:/ 后跟路径段，最终以 .ext 结尾（文件名）
        /[A-Za-z]:[\\\/](?:[^\s"'`,;\[\]{}()]*[\\\/])*[^\s"'`,;\[\]{}()\\\/]+\.[A-Za-z0-9_]{1,20}/g,
        // Unix absolute: /xxx/... 至少 1 段目录，支持 Unicode（如中文），lookbehind 防止误匹配 a/b/c
        /(?<=^|[\s"'`,;\[\]{}()])\/(?:[\w.\-@\p{L}]+\/)+\.?[\w\-@\p{L}]+(?:\.[\w]{1,20})?/gmu,
    ]
    const results = new Set<string>()
    for (const regex of patterns) {
        const matches = cleaned.match(regex) || []
        for (const m of matches) {
            // 清理尾部的标点符号（但保留 .ext）
            const trimmed = m.replace(/[,;:!?)\]]+$/, '')
            // 确保仍然有扩展名，或者是 .dotfile（以点开头的文件名，如 .env .todos.json）
            if (trimmed.length > 2 && (/\.\w+$/.test(trimmed) || /\/\.\w/.test(trimmed))) results.add(trimmed)
        }
    }
    return [...results]
}

/** 获取路径的文件名（basename） */
function basename(path: string): string {
    const parts = path.replace(/\\/g, '/').split('/')
    return parts[parts.length - 1] || path
}

/** Args 中按参数键名提取的路径（path / url / images[]，不做正则文本扫描） */
const argsPaths = computed(() => {
    return extractArgsPaths(props.args)
})

/** Result 中提取到的路径 */
const resultPaths = computed(() => {
    const text = textResultContent.value ?? formatJson(props.result)
    return extractPaths(text)
})

/** 点击路径按钮 — 全屏打开（复用 WorkspaceViewer，与 workspace 打开文件体验一致；结果路径按钮用）*/
function openFilePath(path: string) {
    wsViewer.openAbsolute(path)
}

// ─── args 路径 → git diff 优先打开 ─────────────────────────

function ensureWorkspaceRoot(agentId: string): Promise<string> {
    let p = wsRootCache.get(agentId)
    if (!p) {
        p = fetchTree(agentId, '').then(t => {
            const root = t.root || ''
            if (!root) throw new Error('workspace root unavailable')
            return root
        })
        wsRootCache.set(agentId, p)
        p.catch(() => wsRootCache.delete(agentId))
    }
    return p
}

function ensureRepos(agentId: string): Promise<{ path: string }[]> {
    let p = reposCache.get(agentId)
    if (!p) {
        p = fetchRepos(agentId).then(r => r.repos || [])
        reposCache.set(agentId, p)
        p.catch(() => reposCache.delete(agentId))
    }
    return p
}

/**
 * 点击 args 路径按钮：优先打开该文件的 git 工作区 diff（agent 改了什么）；
 * 不可 diff（/assets URL / 在 workspace 外 / 不在任何 repo / 文件干净）或接口失败时回退直接打开。
 */
async function openPathWithDiff(rawPath: string) {
    const agentId = chatState.agentsSelectedId || ''
    // /assets/... 是公开静态 URL（generate_image 产物），不是 workspace 文件
    if (isAssetUrl(rawPath) || !agentId) {
        wsViewer.openAbsolute(rawPath)
        return
    }
    try {
        // tree 与 repos 互不依赖：并行取（各有页面级缓存，仅页面加载后首次点击付 RTT）。
        // repos 接口默认不 fetch 远程（fetch 只在 git 面板显式 refresh=1 时发生），
        // 所以这条点击链路全程不碰网络 git 操作。
        const [root, repos] = await Promise.all([ensureWorkspaceRoot(agentId), ensureRepos(agentId)])
        const abs = isAbsolutePath(rawPath) ? toSlash(rawPath) : joinPath(root, rawPath)
        const wsRel = toWorkspaceRelative(root, abs)
        if (!wsRel) {
            wsViewer.openAbsolute(abs) // workspace 外
            return
        }
        const repo = findRepoFor(wsRel, repos)
        if (!repo) {
            wsViewer.openAbsolute(abs) // 不在任何 git 仓库
            return
        }
        const repoRel = toRepoRelative(repo, wsRel)
        const status = await fetchStatus(agentId, repo)
        const mode = pickDiffMode(status, repoRel)
        if (!mode) {
            wsViewer.openAbsolute(abs) // 文件干净，无 diff 可看
            return
        }
        // 删除态按选中组查（staged-D 且文件仍留在盘上时 git 会另列 untracked 行，
        // 该组不该算删除）；untracked 组不可能是 D
        const deleted = mode !== 'untracked'
            && status[mode].some((c) => c.path === repoRel && c.status === 'D')
        // 多次 await 期间用户可能已切到别的 agent：diff 视图按当前选中 agent 的 workspace
        // 解析 repo/file，旧 agent 的解析结果会张冠李戴 → 回退 agent 无关的直接打开
        if (chatState.agentsSelectedId !== agentId) {
            wsViewer.openAbsolute(abs)
            return
        }
        wsViewer.openDiff({ repo, mode, file: repoRel, deleted })
    } catch {
        // 接口失败回退：绝对路径直接打开；相对路径退 workspace 作用域打开
        // （此时 agent 已切换则放弃 —— openFile 按当前 agent 的 workspace 解析会错位）
        if (isAbsolutePath(rawPath)) wsViewer.openAbsolute(toSlash(rawPath))
        else if (chatState.agentsSelectedId === agentId) wsViewer.openFile(toSlash(rawPath))
    }
}

/** 预览内容 — 全屏只读展示（复用 WorkspaceViewer 的 text 模式，与打开文件体验一致）*/
function previewContent(content: string) {
    wsViewer.openText(content)
}

// ── write/edit 工具卡 diff 视图（纯客户端自算，见 utils/tool-diff.ts）───
/** edit：args.edits 的 oldText→newText 自算行级 diff；args 不可解析（流式未拼完）为 null */
const editDiffLines = computed<DiffLine[] | null>(() => {
    if (props.toolName !== 'edit') return null
    const edits = extractEdits(props.args)
    return edits ? diffEdits(edits) : null
})
/** write：args.content 整体即新增（全绿 + 行号 1..N）；args 不可解析为 null */
const writeDiffLines = computed<DiffLine[] | null>(() => {
    if (props.toolName !== 'write') return null
    const content = extractWriteContent(props.args)
    return content === null ? null : toAddDiffLines(content)
})
/** 当前卡应显示 diff 视图时的行数据（edit/write 之外恒为 null） */
const fileDiffLines = computed<DiffLine[] | null>(() => editDiffLines.value ?? writeDiffLines.value)
</script>

<template>
    <ExtensionViewHost
        v-if="extToolCardEntry"
        :entry="extToolCardEntry"
        :view-props="extToolCardProps"
    />
    <div v-else class="card bg-base-200 overflow-hidden">
        <!-- Header -->
        <div @click="toggleOpen"
            class="flex items-center gap-2 px-3 py-2 cursor-pointer select-none bg-base-200 text-sm">
            <!-- Status Icon -->
            <div class="flex-none">
                <span v-if="state === 'calling'" class="loading loading-spinner loading-xs text-primary"></span>
                <CheckCircleIcon v-else-if="state === 'success'" class="w-5 h-5 text-success" />
                <ExclamationCircleIcon v-else-if="state === 'error'" class="w-5 h-5 text-error" />
                <WrenchScrewdriverIcon v-else class="w-5 h-5 text-base-content/70" />
            </div>

            <!-- Title -->
            <div class="flex-1 min-w-0 break-words font-medium text-base-content/80">
                {{ statusText }}
            </div>

            <!-- Toggle Icon -->
            <div class="flex-none text-base-content/50">
                <ChevronDownIcon v-if="isOpen" class="w-4 h-4" />
                <ChevronRightIcon v-else class="w-4 h-4" />
            </div>
        </div>

        <!-- Details Body -->
        <div v-if="isOpen" class="px-3 py-2 pt-0 space-y-2">
                <!-- Arguments -->
                <div>
                    <div class="flex items-center gap-2 mb-1 flex-wrap">
                        <div class="text-xs font-semibold text-base-content/50 uppercase tracking-wider">{{
                            $t('tool.args') }}</div>
                        <!-- Preview button -->
                        <button class="btn btn-ghost btn-xs gap-0.5 text-base-content/50 hover:text-primary"
                            @click="previewContent(formatJson(args))" :title="$t('tool.preview')">
                            <EyeIcon class="w-3.5 h-3.5" />
                        </button>
                        <!-- Path buttons（点击优先 git diff，回退直接打开） -->
                        <button v-for="p in argsPaths" :key="p"
                            class="btn btn-ghost btn-xs font-mono text-primary/80 hover:text-primary hover:bg-primary/10"
                            :title="p" @click="openPathWithDiff(p)">
                            {{ basename(p) }}
                        </button>
                    </div>
                    <!-- write/edit：diff 视图（客户端自算，替换转义 JSON 的可读性升级）；
                         args 不可解析（仅流式拼接期间）回退原始 JSON -->
                    <ToolDiffView v-if="fileDiffLines" :lines="fileDiffLines" />
                    <pre v-else
                        class="bg-base-300 p-2 rounded text-xs font-mono overflow-x-auto">{{ formatJson(args) }}</pre>
                </div>

                <!-- Result -->
                <div v-if="result">
                    <div class="flex items-center gap-2 mb-1 flex-wrap">
                        <div class="text-xs font-semibold text-base-content/50 uppercase tracking-wider">{{
                            $t('tool.result') }}</div>
                        <!-- Preview button -->
                        <button class="btn btn-ghost btn-xs gap-0.5 text-base-content/50 hover:text-primary"
                            @click="previewContent(textResultContent ?? formatJson(result))"
                            :title="$t('tool.preview')">
                            <EyeIcon class="w-3.5 h-3.5" />
                        </button>
                        <!-- Path buttons -->
                        <button v-for="p in resultPaths" :key="p"
                            class="btn btn-ghost btn-xs font-mono text-primary/80 hover:text-primary hover:bg-primary/10"
                            :title="p" @click="openFilePath(p)">
                            {{ basename(p) }}
                        </button>
                    </div>

                    <!-- 结果图片（view_image url 形式 / read inline base64）：缩略图渲染，
                         base64 不再 JSON 序列化成巨块 -->
                    <div v-if="resultImages.length" class="flex flex-wrap gap-2">
                        <img v-for="(src, i) in resultImages" :key="i" :src="src" :alt="`tool result image ${i + 1}`"
                            class="max-h-60 max-w-full rounded border border-base-300 object-contain" />
                    </div>

                    <!-- 文本部分直接展示 -->
                    <div v-if="textResultContent !== null"
                        class="bg-base-300 p-2 rounded text-xs text-base-content/80 whitespace-pre-wrap break-words leading-relaxed overflow-x-auto max-h-96">
                        {{ textResultContent }}
                    </div>

                    <!-- 无图片且非文本形状时回退原始 JSON -->
                    <pre v-else-if="resultImages.length === 0"
                        class="bg-base-300 p-2 rounded text-xs font-mono overflow-x-auto max-h-60">{{ formatJson(result) }}</pre>
                </div>

                <!-- Error -->
                <div v-if="errorMessage">
                    <div class="text-xs font-semibold text-error mb-1 uppercase tracking-wider">{{ $t('tool.error') }}
                    </div>
                    <pre
                        class="bg-error/10 text-error p-2 rounded text-xs font-mono overflow-x-auto">{{ errorMessage }}</pre>
                </div>
        </div>
    </div>
</template>