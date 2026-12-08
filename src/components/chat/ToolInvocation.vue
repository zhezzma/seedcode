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
    CommandLineIcon
} from '@heroicons/vue/24/outline'
import { useWorkspaceViewer } from '../../composables/useWorkspaceViewer'
import { useAgentTrace } from '../../composables/useAgentTrace'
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
import { sortAgentRows } from '../../utils/agent-rows-sort.ts'
import { extractToolResultImages, extractAbsoluteToolResultImagePaths, toolResultText } from '../../utils/tool-result-media.ts'
import {
    extractAgentTraceResults,
    formatAgentCardStatusText,
    isSubagentWaiting,
    isToolCardAborted,
    isToolHeaderExpandable,
    normalizeAgentTraceRows,
    subagentWaitingText,
} from '../../utils/agent-trace-card.ts'
import { useUiSettingsStore } from '../../stores/setting'

const props = defineProps<{
    toolName: string
    args: Record<string, any>
    result?: any
    state?: 'calling' | 'success' | 'error'
    errorMessage?: string
    details?: any  // 代理委托进度详情（subagent / acp_* 等复用 SubagentDetails 契约）
}>()

const { t } = useI18n()
const wsViewer = useWorkspaceViewer()
const traceViewer = useAgentTrace()
const chatState = useChatState()
const settings = useUiSettingsStore()

const isOpen = ref(false)

const toggleOpen = () => {
    isOpen.value = !isOpen.value
}

// ─── 终态判定（耗时展示用：终态且有 endedAt 显示静态耗时，否则计时）───
function isTerminalStatus(status?: string) {
    return status === 'completed' || status === 'error' || status === 'aborted'
}

// ─── 代理委托卡 / Subagent 相关 ─────────────────────────
/** subagent 扩展工具本体：排队态目标解析与受管运行配置（/subagents/:subId/config）仅它拥有 */
const isSubagentTool = computed(() => {
    return props.toolName === 'subagent'
})

/** 已失败工具卡是否源自明确中止（pi-durable `<harness>` abort 诊断 / 消息级 abort），避免中止后的残留非终态行误判为 error */
const cardAborted = computed(() => {
    return props.state === 'error' && isToolCardAborted(props.result, props.errorMessage)
})

/** 委托代理结果列表（严格校验 SubagentDetails 契约，并按卡片结算态归一化残留非终态，使行/排序/抽屉与头部同口径） */
const agentTraceResults = computed(() => {
    return normalizeAgentTraceRows(extractAgentTraceResults(props.details), props.details?.mode, props.state, cardAborted.value)
})

/** 是否按「代理进度卡 + 轨迹抽屉」渲染：由 SubagentDetails 契约驱动（覆盖 subagent 与
 *  acp_<alias>/acp_<group>/acp_fanout 等复用同契约的委托工具，不误伤 web_search/memory_search/acp_status/acp_login） */
const hasAgentTraceCard = computed(() => {
    return isSubagentTool.value || agentTraceResults.value.length > 0
})

/** 展示序：运行中置顶 + 最近活动倒序（status 全量清单的历史工人不再把运行中的埋底；
 *  与 BgAgentsBar 同规则，utils/agent-rows-sort 单一事实源）。数据源/抽屉定位
 *  仍用 agentTraceResults（顺序无关）。 */
const agentTraceRows = computed(() => sortAgentRows(agentTraceResults.value as any[]))

/** 获取代理状态对应的图标（前台 pending→…；后台 working/idle 由 status 动作 traceResults 随行） */
function getStatusIcon(status?: string) {
    switch (status) {
        case 'pending': return '⏳'
        case 'initializing': return '⏳'
        case 'thinking': return '🧠'
        case 'tool_running': return '🔧'
        case 'working': return '⏳'
        case 'idle': return '💤'
        case 'completed': return '✅'
        case 'error': return '❌'
        case 'aborted': return '⛔'
        default: return '⏳'
    }
}

/** 获取状态对应的 CSS 颜色类（working 同 thinking 信息色、idle 同默认弱化色，与 AgentTraceDrawer 徽标对齐） */
function getStatusColorClass(status?: string) {
    switch (status) {
        case 'thinking': return 'text-info'
        case 'tool_running': return 'text-warning'
        case 'working': return 'text-info'
        case 'completed': return 'text-success'
        case 'error': return 'text-error'
        case 'aborted': return 'text-error'
        default: return 'text-base-content/60'
    }
}

/** 格式化状态文字（后台 working/idle 文案与 i18n chat.backgroundAgents.status.* 一致） */
function getStatusLabel(status?: string) {
    switch (status) {
        case 'pending': return '等待中'
        case 'initializing': return '初始化中'
        case 'thinking': return '思考中'
        case 'tool_running': return '执行工具'
        case 'working': return '运行中'
        case 'idle': return '空闲'
        case 'completed': return '已完成'
        case 'error': return '出错'
        case 'aborted': return '已中止'
        default: return '运行中'
    }
}

/** 格式化耗时；endedAt 存在时显示静态时长（完成后不再随当前时间增长，下限 0 防时钟偏差出负数） */
function formatElapsed(startedAt?: number, endedAt?: number) {
    if (!startedAt) return ''
    const elapsed = Math.max(0, Math.round(((endedAt ?? Date.now()) - startedAt) / 1000))
    if (elapsed < 60) return `${elapsed}s`
    const min = Math.floor(elapsed / 60)
    const sec = elapsed % 60
    return `${min}m ${sec}s`
}

const statusText = computed(() => {
    // 对带代理进度结果的卡片始终显示富状态（运行中与完成后保持一致的结构与文案）。
    // 前台多结果（如 acp_fanout / race）按全体汇总，单行/后台清单取置顶行
    if (hasAgentTraceCard.value && agentTraceRows.value.length > 0) {
        return formatAgentCardStatusText(props.toolName, agentTraceRows.value, props.details?.mode, getStatusIcon, getStatusLabel, props.state, cardAborted.value)
    }
    // 排队态（calling 且尚无进度 details）：本轮被 pi-durable 转串行时（含任一 sequential 工具，
    // 如 MCP destructive 工具），其余 subagent 调用在 checkpoint.pending 里等前一个跑完，
    // 没有 start/details——不能只显示「正在调用 subagent...」，至少要能看出是哪个子代理
    if (isSubagentTool.value && isSubagentWaiting(props.state, agentTraceResults.value)) {
        return subagentWaitingText(props.toolName, props.args, getStatusLabel('pending'), getStatusIcon('pending'))
    }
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

watch(() => absoluteImagePaths.value.join('\n'), async (joined) => {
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

// ─── 代理轨迹查看 ─────────────────────────
/** 任一代理结果带回 subagentSessionId 即可查看落盘轨迹 */
const canViewTrace = computed(() => {
    return hasAgentTraceCard.value && agentTraceResults.value.some((r: any) => r?.subagentSessionId)
})

/** 打开轨迹抽屉（全局状态，抽屉在 HomeView 挂载；点在哪个代理行上就定位哪个 tab） */
function openTrace(subId?: string) {
    // 优先用服务端随 details 下发的 sessionId（轨迹真实落盘归属）：会话树内切分支后
    // 当前会话 id（树根）与工具运行的分支 conversation id 会分叉，旧卡片无此字段时
    // 回落当前会话 id（根分支场景两者一致，兼容历史）
    const parentSessionId = props.details?.sessionId || chatState.currentSession?.id
    if (!parentSessionId) return
    // 非 subagent 工具（如 acp_*）不经 subagents 运行配置端点管理，关闭 managedConfig 避免抽屉 GET /config 404
    traceViewer.open(parentSessionId, agentTraceResults.value, subId, isSubagentTool.value ? undefined : { managedConfig: false })
}

/** 头部可展开（有 body 可看）：普通工具卡恒可；代理轨迹卡仅在无轨迹可开时——resume 清单、
 *  排队中（整轮被转串行、尚无 start/details）、运行中但尚未拿到 subagentSessionId、失败兜底。
 *  此前仅 error 才可展开：排队中的 subagent 卡既是「正在调用 subagent...」占位又是点击死区。 */
const headerExpandable = computed(() => isToolHeaderExpandable(hasAgentTraceCard.value, canViewTrace.value))

/** 头部点击：代理轨迹卡有轨迹直接打开轨迹，否则展开/收起（看 args / 错误）；其他工具卡展开/收起 */
function onHeaderClick() {
    if (canViewTrace.value) {
        openTrace(agentTraceRows.value.find((r) => r?.subagentSessionId)?.subagentSessionId)
        return
    }
    toggleOpen()
}
</script>

<template>
    <div class="card   bg-base-200  overflow-hidden  ">
        <!-- Header（代理轨迹卡有轨迹时点击直接开轨迹、无展开体；其余与普通工具卡一样展开/收起） -->
        <div @click="onHeaderClick"
            class="flex items-center gap-2 px-3 py-2 cursor-pointer select-none  bg-base-200  text-sm">
            <!-- Status Icon -->
            <div class="flex-none">
                <span v-if="state === 'calling'" class="loading loading-spinner loading-xs text-primary"></span>
                <CheckCircleIcon v-else-if="state === 'success'" class="w-5 h-5 text-success" />
                <ExclamationCircleIcon v-else-if="state === 'error'" class="w-5 h-5 text-error" />
                <WrenchScrewdriverIcon v-else class="w-5 h-5 text-base-content/70" />
            </div>

            <!-- Title（min-w-0 允许被长 agent 名压缩，否则 flex 默认 min-width:auto 会把右侧按钮挤出容器） -->
            <div class="flex-1 min-w-0 break-words font-medium text-base-content/80">
                {{ statusText }}
            </div>

            <!-- Toggle Icon（代理轨迹卡有轨迹可开时不显示——点击直接开轨迹；无轨迹时与展开体同条件显示） -->
            <div v-if="headerExpandable" class="flex-none text-base-content/50">
                <ChevronDownIcon v-if="isOpen" class="w-4 h-4" />
                <ChevronRightIcon v-else class="w-4 h-4" />
            </div>
        </div>

        <!-- Agent Trace Progress (运行中与完成后均可见，保持一致结构) -->
        <div v-if="hasAgentTraceCard && agentTraceResults.length > 0" class="px-3 py-2 pt-0">
            <div v-for="(r, idx) in agentTraceRows" :key="r.subagentSessionId || r.bgName || idx"
                class="flex items-center gap-2 py-1" :class="{ 'border-t border-base-300 mt-1 pt-1': Number(idx) > 0 }">
                <!-- Status icon -->
                <span class="text-sm flex-none">{{ getStatusIcon(r.status) }}</span>
                <!-- bg 名徽标（status 清单随行：bg-N 是用户/模型可寻址名，与 ephemeral 子代理名对不上号，置首对上提问） -->
                <span v-if="r.bgName" class="badge badge-ghost badge-xs shrink-0 font-normal"
                    :title="r.bgName">{{ r.bgName }}</span>
                <!-- Agent name（min-w-0 + break-all：长名收缩换行，保住右侧状态/耗时/轨迹入口） -->
                <span class="font-mono text-xs font-semibold min-w-0 break-all" :class="getStatusColorClass(r.status)">{{ r.agent }}</span>
                <!-- Status label -->
                <span class="text-xs" :class="getStatusColorClass(r.status)">{{ getStatusLabel(r.status) }}</span>
                <!-- 恢复来源徽标（action:"resume" fork 续跑的子代理，resumedFrom = 源子会话） -->
                <span v-if="r.resumedFrom" class="text-xs text-info/80 flex-none"
                    :title="$t('tool.resumedFrom') + ' ' + r.resumedFrom">↻ {{ r.resumedFrom }}</span>
                <!-- Current tool (if running) -->
                <span v-if="r.status === 'tool_running' && r.currentTool" class="text-xs text-warning/80 font-mono">→ {{ r.currentTool }}</span>
                <!-- Turn info -->
                <span v-if="Number(r.usage?.turns) > 0" class="text-xs text-base-content/40">Turn {{ r.usage.turns }}</span>
                <!-- Elapsed（运行中显示动态耗时；结算后仅 endedAt 存在时显示静态时长，避免历史/残留行计时器无限增长） -->
                <span v-if="r.startedAt && ((state === 'calling' && !isTerminalStatus(r.status)) || r.endedAt)" class="text-xs text-base-content/40 ml-auto">{{ formatElapsed(r.startedAt, r.endedAt) }}</span>
                <!-- 轨迹入口：点击直接定位到该代理的 tab -->
                <button v-if="r.subagentSessionId"
                    class="btn btn-ghost btn-xs btn-circle flex-none text-base-content/40 hover:text-primary"
                    :title="$t('agentTrace.viewAgentTrace', { agent: r.agent })" @click.stop="openTrace(r.subagentSessionId)">
                    <CommandLineIcon class="w-3 h-3" />
                </button>
            </div>
            <!-- Streaming text preview -->
            <div v-if="state === 'calling' && agentTraceResults.length === 1 && agentTraceResults[0].streamingText && agentTraceResults[0].status === 'thinking'"
                class="mt-1 text-xs text-base-content/50 font-mono truncate max-w-full">
                <span class="opacity-60">▸ </span>{{ agentTraceResults[0].streamingText.slice(-150) }}
            </div>
        </div>

        <!-- Details Body（与 headerExpandable 同条件：代理轨迹卡仅无轨迹可开时展开 args/结果/错误） -->
        <div v-if="isOpen && headerExpandable" class="px-3 py-2 pt-0 space-y-2" >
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