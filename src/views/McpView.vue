<script setup lang="ts">
/**
 * McpView.vue — MCP 服务器管理页（侧边栏一级导航）。
 *
 * 契约：seedagent /api/mcp/servers*（api-client 已解包 { ok, payload }）。
 * 注意 payload 形状：列表是 { servers }、单点是 { server }、工具是 { tools, state }。
 * 状态：卡片列表（状态点/服务器信息/工具数/最后错误/stderr 尾部）、
 * 新增/编辑弹窗（stdio 与 http 表单切换 + agents 多选）、
 * 连接/断开（乐观开关 + 失败回滚）、工具抽屉（请求代次保护）、
 * OAuth 授权引导（openExternalLink + 按服务器轮询单点状态直至收敛）。
 */
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
    ServerStackIcon,
    PlusIcon,
    TrashIcon,
    PencilSquareIcon,
    LinkIcon,
    LinkSlashIcon,
    WrenchScrewdriverIcon,
    XMarkIcon,
    ExclamationTriangleIcon,
    KeyIcon,
    InformationCircleIcon,
    SignalIcon,
    DocumentDuplicateIcon,
    ChatBubbleLeftRightIcon,
    ClipboardDocumentCheckIcon,
    EllipsisVerticalIcon,
    AdjustmentsHorizontalIcon,
} from '@heroicons/vue/24/outline'
import ViewHeader from '../components/ViewHeader.vue'
import { apiGet, apiPost, apiPut, apiDelete } from '../composables/api-client'
import { useToast } from '../composables/useToast'
import { useConfirm } from '../composables/useConfirm'
import { useAgentsState } from '../composables/useAgentsState'
import { openExternalLink } from '../utils/external-link'
import {
    emptyForm,
    errorsForAuthMode,
    errorsForTransportKind,
    formFromItem,
    formToPayload,
    isOAuthServer,
    logLineClass,
    MCP_LOG_LEVELS,
    needsAuthPolling,
    needsConvergePolling,
    parseLogLines,
    POLL_INTERVAL_MS,
    SECRET_MASK,
    serverLogTone,
    stateTone,
    validateForm,
    type McpFormErrorKey,
    type McpServerCapabilitiesWire,
    type McpServerForm,
    type McpServerItem,
    type McpServerState,
    type McpToolInfo,
} from '../utils/mcp'

const { t } = useI18n()
const toast = useToast()
const { confirm } = useConfirm()
const agentsState = useAgentsState()

const rootRef = ref<HTMLElement | null>(null)
const servers = ref<McpServerItem[]>([])
const agents = computed(() => agentsState.agentsList)
const agentNameById = computed(() => {
    const map = new Map<string, string>()
    for (const a of agents.value) map.set(a.id, a.name || a.id)
    return map
})
const loading = ref(false)
const loadError = ref('')

// 弹窗：null=关闭；{ mode:'new' } 新增；{ mode:'edit', item } 编辑
const editing = ref<{ mode: 'new'; item?: undefined } | { mode: 'edit'; item: McpServerItem } | null>(null)
const editorDialogRef = ref<HTMLDialogElement | null>(null)
const toolsDialogRef = ref<HTMLDialogElement | null>(null)
const resourcesDialogRef = ref<HTMLDialogElement | null>(null)
const promptsDialogRef = ref<HTMLDialogElement | null>(null)

function focusDialog(dialogRef: { value: HTMLDialogElement | null }) {
    void nextTick(() => {
        dialogRef.value?.focus()
    })
}
const form = ref<McpServerForm>(emptyForm())
const saving = ref(false)
const formErrors = ref<McpFormErrorKey[]>([])
/** 编辑令牌：请求在飞时用户取消并改开另一个，回来的响应不得关掉新弹窗。 */
let editToken = 0

// 工具抽屉
const toolsTarget = ref<McpServerItem | null>(null)
const tools = ref<McpToolInfo[]>([])
const toolsState = ref<McpServerState>('disabled')
const toolsLoading = ref(false)
/** 工具请求代次：后发者覆盖先到者。 */
let toolsSeq = 0

// ─── 资源抽屉 ────────────────────────────────────────────

interface McpResourceWire {
    uri: string
    name?: string
    description?: string
    mimeType?: string
}

interface McpResourceTemplateWire {
    uriTemplate: string
    name?: string
    description?: string
    mimeType?: string
}

const resourcesTarget = ref<McpServerItem | null>(null)
const resources = ref<McpResourceWire[]>([])
const resourceTemplates = ref<McpResourceTemplateWire[]>([])
const resourcesLoading = ref(false)
let resourcesSeq = 0
/** 已展开读取内容的资源（uri → 内容 JSON 文本）。 */
const resourceContents = ref<Record<string, string>>({})
/** 已订阅的资源集合（键为 `${serverId}\0${uri}`，跨服务器隔离；本地跟踪不持久化）。 */
const subscribedUris = ref<Set<string>>(new Set())
const subscribeKey = (serverId: string, uri: string) => `${serverId}\0${uri}`
const isSubscribed = (uri: string) => {
    const id = resourcesTarget.value?.id
    return id ? subscribedUris.value.has(subscribeKey(id, uri)) : false
}

// ─── 提示抽屉 ────────────────────────────────────────────

interface McpPromptArgWire {
    name: string
    description?: string
    required?: boolean
}

interface McpPromptWire {
    name: string
    description?: string
    arguments?: McpPromptArgWire[]
}

const promptsTarget = ref<McpServerItem | null>(null)
const prompts = ref<McpPromptWire[]>([])
const promptsLoading = ref(false)
let promptsSeq = 0
/** 当前展开参数表单的 prompt 名与已渲染结果（name → messages JSON）。 */
const promptArgInputs = ref<Record<string, Record<string, string>>>({})
const promptResults = ref<Record<string, string>>({})
/** 参数补全候选缓存（`${serverId}/${promptName}/${argName}/${value}` → values），上限防长期输入无界增长。 */
const COMPLETION_CACHE_MAX = 200
const completionCache = new Map<string, string[]>()
/** 按字段（`${promptName}/${argName}`）防抖计时器与请求代次。 */
const completionTimers = new Map<string, ReturnType<typeof setTimeout>>()
const completionSeqs = new Map<string, number>()

function clearCompletionTimers() {
    for (const timer of completionTimers.values()) clearTimeout(timer)
    completionTimers.clear()
}

// ─── 服务器日志（notifications/message）─────────────────

interface McpServerLogWire {
    level: string
    logger?: string
    data: unknown
    timestamp: string
}

interface McpServerLogEntry extends McpServerLogWire {
    formattedData: string
}

const serverLogs = ref<Record<string, McpServerLogEntry[]>>({})
const pinging = ref<string | null>(null)
const invalidating = ref<string | null>(null)

// 按服务器 id 的轮询定时器（OAuth 授权中 / 连接收敛中）与最大时长上限（15 分钟）
const POLL_MAX_DURATION_MS = 15 * 60 * 1000
const pollTimers = new Map<string, ReturnType<typeof setInterval>>()
const pollDeadlines = new Map<string, number>()
// 正在飞的单点轮询集合（防慢网下 setInterval 重叠发包）
const pollingInFlight = new Set<string>()

const toneClass: Record<ReturnType<typeof stateTone>, string> = {
    ok: 'bg-success',
    warn: 'bg-warning',
    bad: 'bg-error',
    idle: 'bg-base-300',
}

const stateLabel = (state: McpServerState) => t(`mcp.state.${state}`)


// ─── 数据加载 ────────────────────────────────────────────────────

async function loadServers(silent = false) {
    if (!silent) {
        loading.value = true
        loadError.value = ''
    }
    try {
        // payload 是 { servers }，不是裸数组（服务端 reply(c, { servers })）
        const res = await apiGet<{ servers?: McpServerItem[] }>('/api/mcp/servers', silent)
        servers.value = Array.isArray(res?.servers) ? res.servers : []
    } catch {
        servers.value = []
        if (!silent) loadError.value = t('mcp.loadFailed')
    } finally {
        if (!silent) loading.value = false
    }
}

async function ensureAgentsLoaded() {
    if (agentsState.agentsList.length > 0) return
    try {
        await agentsState.loadAgents()
    } catch {
        // 静默降级：卡片 agentLabel 回退展示 id
    }
}

// ─── 增删改 ──────────────────────────────────────────────────────

function openNew() {
    form.value = emptyForm()
    formErrors.value = []
    editing.value = { mode: 'new' }
    focusDialog(editorDialogRef)
}

function openEdit(item: McpServerItem) {
    form.value = formFromItem(item)
    formErrors.value = []
    editing.value = { mode: 'edit', item }
    focusDialog(editorDialogRef)
}

function closeEdit() {
    editing.value = null
}

function setTransportKind(kind: 'stdio' | 'http') {
    if (form.value.transportKind === kind) return
    form.value.transportKind = kind
    // 切换传输类型后清掉属于旧类型的错误键（url / 鉴权 ↔ command）
    formErrors.value = errorsForTransportKind(form.value, formErrors.value)
}

function setAuthMode(mode: 'none' | 'apiKey' | 'oauth') {
    if (form.value.authMode === mode) return
    form.value.authMode = mode
    formErrors.value = errorsForAuthMode(form.value, formErrors.value)
}

async function submitForm() {
    const errors = validateForm(form.value)
    formErrors.value = errors
    if (errors.length > 0) return
    const token = ++editToken
    saving.value = true
    try {
        const payload = formToPayload(form.value)
        if (editing.value?.mode === 'new') {
            await apiPost('/api/mcp/servers', payload)
            toast.success(t('mcp.toast.created'))
        } else {
            await apiPut(`/api/mcp/servers/${encodeURIComponent(payload.id as string)}`, payload)
            toast.success(t('mcp.toast.updated'))
        }
        if (token !== editToken) return // 已被更新的编辑会话取代
        closeEdit()
        await loadServers(true)
        // 新连接可能走 OAuth/收敛：对非终态服务器起轮询
        for (const item of servers.value) {
            if (needsAuthPolling(item) || needsConvergePolling(item)) startPolling(item.id)
        }
    } catch {
        // api-client 已弹toast
    } finally {
        saving.value = false
    }
}

async function removeServer(item: McpServerItem) {
    if (!(await confirm(t('mcp.confirmDelete', { name: item.displayName })))) return
    try {
        await apiDelete(`/api/mcp/servers/${encodeURIComponent(item.id)}`)
        stopPolling(item.id)
        // 残留的粘贴输入可能含授权 code：随服务器一并清理
        delete callbackInputs.value[item.id]
        toast.success(t('mcp.toast.deleted'))
        await loadServers(true)
    } catch {
        // ignore
    }
}

async function toggleEnabled(item: McpServerItem) {
    const next = !item.enabled
    const previous = item.enabled
    item.enabled = next // 乐观更新，失败回滚（对齐 ExtensionsView）
    try {
        await apiPut(`/api/mcp/servers/${encodeURIComponent(item.id)}`, { enabled: next })
        // 后端对启停变更是异步 reconcile（断开/重连不阻塞 PUT 返回）：
        // 先单查一次（不必全量 loadServers(true)）；若因 pollingInFlight 跳过未刷新，
        // 或快照尚未收敛到目标态（停用时仍 connected / 启用时仍 idle/disconnected/disabled），
        // 再启动轮询跟进直至收敛。
        const refreshed = await pollServerOnce(item.id)
        const latest = servers.value.find((s) => s.id === item.id)
        const currentState: McpServerState | undefined = latest?.state
        const notConverged = !refreshed
            || (latest !== undefined && (
                needsAuthPolling(latest)
                || needsConvergePolling(latest)
                || (!next && currentState === 'connected')
                || (next && currentState === 'disabled')
            ))
        if (notConverged) startPolling(item.id)
    } catch {
        item.enabled = previous
    }
}

// ─── 连接控制 ────────────────────────────────────────────────────

async function connect(item: McpServerItem) {
    try {
        await apiPost(`/api/mcp/servers/${encodeURIComponent(item.id)}/connect`)
        await loadServers(true)
        // connecting/reconnecting 会自行收敛，auth_required 等用户授权——都需轮询兜底
        const latest = servers.value.find((s) => s.id === item.id)
        if (latest && (needsConvergePolling(latest) || needsAuthPolling(latest))) startPolling(item.id)
    } catch {
        // ignore
    }
}

async function disconnect(item: McpServerItem) {
    try {
        await apiPost(`/api/mcp/servers/${encodeURIComponent(item.id)}/disconnect`)
        stopPolling(item.id)
        await loadServers(true)
    } catch {
        // ignore
    }
}

// ─── 轮询（OAuth 授权 / 连接收敛）────────────────────────────────

function stopPolling(serverId: string) {
    const timer = pollTimers.get(serverId)
    if (timer !== undefined) {
        clearInterval(timer)
        pollTimers.delete(serverId)
    }
    pollDeadlines.delete(serverId)
}

function stopAllPolling() {
    for (const serverId of [...pollTimers.keys()]) stopPolling(serverId)
}

async function pollServerOnce(serverId: string, opts?: { restartTimer?: boolean }): Promise<boolean> {
    if (!alive || pollingInFlight.has(serverId)) return false
    pollingInFlight.add(serverId)
    try {
        // 单点查询，避免全量列表覆盖用户正在操作的列表状态
        const res = await apiGet<{ server?: McpServerItem }>(
            `/api/mcp/servers/${encodeURIComponent(serverId)}`,
            true,
        )
        if (!alive) return false
        const item = res?.server
        if (!item) {
            stopPolling(serverId) // 服务器被删：停轮询并全量刷新
            await loadServers(true)
            return true
        }
        const index = servers.value.findIndex((s) => s.id === serverId)
        if (index >= 0) servers.value[index] = item
        if (!needsAuthPolling(item) && !needsConvergePolling(item)) stopPolling(serverId)
        // 非收敛快照但定时器已被并发停掉（如补投成功后 stopPolling 与本在飞请求的竞态）：
        // 重启轮询自愈，否则卡片滞留假 auth_required 且无人再拉新状态；
        // openAuthorization 800ms 专属循环调用时传 restartTimer: false 避免并发双轮询，
        // 且 authStarting 匹配本服务器时禁止旧在飞请求拉活轮询
        else if (opts?.restartTimer !== false && authStarting.value !== serverId) startPolling(serverId)
        return true
    } catch {
        stopPolling(serverId)
        return false
    } finally {
        pollingInFlight.delete(serverId)
    }
}

function startPolling(serverId: string) {
    if (!alive || pollTimers.has(serverId)) return
    pollDeadlines.set(serverId, Date.now() + POLL_MAX_DURATION_MS)
    const timer = setInterval(() => {
        if (document.hidden || pollingInFlight.has(serverId)) return
        const deadline = pollDeadlines.get(serverId)
        if (deadline !== undefined && Date.now() >= deadline) {
            stopPolling(serverId)
            // 超时前做最后一次状态拉取（例如用户切后台超 15 分钟完成 OAuth 后切回前台首个 tick），
            // restartTimer: false 确保拉取后不再重启轮询；若已 connected 则自然收敛展示最新状态。
            void pollServerOnce(serverId, { restartTimer: false })
            return
        }
        void pollServerOnce(serverId)
    }, POLL_INTERVAL_MS)
    pollTimers.set(serverId, timer)
}

// ─── OAuth 授权引导 ──────────────────────────────────────────────

/** 正在拉起授权页的服务器 id：发现+动态注册需数秒公网往返，按钮转等待态，URL 就绪即自动打开。 */
const authStarting = ref<string | null>(null)

async function openAuthorization(item: McpServerItem) {
    if (authStarting.value !== null) return
    authStarting.value = item.id
    stopPolling(item.id)
    // 记录点击前的旧授权 URL：旧 URL 在新流程 resetOauth 完成前的快照里仍可见，
    // 须等「出现且不同于旧值」才开浏览器（旧链接的 state/端口已死，打开必败）
    const previousUrl = servers.value.find((s) => s.id === item.id)?.authorizationUrl
    try {
        // 服务端立即返回（授权流程后台推进，不再同步等待整个流程）
        await apiPost(`/api/mcp/servers/${encodeURIComponent(item.id)}/oauth/start`)
        await loadServers(true)
    } catch {
        // POST 失败（404/校验等）：api-client 已弹真实原因 toast，直接收场不空转
        authStarting.value = null
        const latest = servers.value.find((s) => s.id === item.id)
        if (latest && (needsAuthPolling(latest) || needsConvergePolling(latest))) startPolling(item.id)
        return
    }
    // 轮询等本轮新授权 URL（发现+动态注册是串行公网请求，给足 30s）：出现即自动打开；
    // connected 说明免浏览器自动完成（如 token 刷新直接授权成功），提前收场；
    // 超时按「仍在后台准备」软提示（流程失败本身会投影到卡片错误区）
    const deadline = Date.now() + 30_000
    while (alive && Date.now() < deadline) {
        const latest = servers.value.find((s) => s.id === item.id)
        const url = latest?.authorizationUrl
        if (url && url !== previousUrl) {
            // Tauri WebView 内 window.open 不可靠——用仓内统一的 openExternalLink
            if (!openExternalLink(url)) toast.error(t('mcp.authOpenFailed'))
            startPolling(item.id)
            authStarting.value = null
            return
        }
        if (latest?.state === 'connected') {
            authStarting.value = null
            return
        }
        await pollServerOnce(item.id, { restartTimer: false })
        if (!alive) break
        await new Promise((resolve) => setTimeout(resolve, 800))
    }
    authStarting.value = null
    if (alive) {
        toast.info(t('mcp.authOpenSlow'))
        const latest = servers.value.find((s) => s.id === item.id)
        if (latest && (needsAuthPolling(latest) || needsConvergePolling(latest))) startPolling(item.id)
    }
}

// ─── OAuth 回调手动补投（远程浏览器授权）────────────────────

/** 按服务器隔离的粘贴输入（同一页可能多台 auth_required）。 */
const callbackInputs = ref<Record<string, string>>({})
/** 提交中的服务器 id（同一时间只允许一次在飞，避免重复补投）。 */
const submittingCallback = ref<string | null>(null)

async function submitCallbackUrl(item: McpServerItem) {
    const url = (callbackInputs.value[item.id] ?? '').trim()
    if (url === '' || submittingCallback.value !== null) return
    submittingCallback.value = item.id
    try {
        // 后端对本地 callback server 重放粘贴 URL；返回补投后的服务器状态快照
        const res = await apiPost<{ server?: McpServerItem }>(
            `/api/mcp/servers/${encodeURIComponent(item.id)}/oauth/complete`,
            { url },
        )
        callbackInputs.value[item.id] = ''
        const server = res?.server
        if (server) {
            const index = servers.value.findIndex((s) => s.id === item.id)
            if (index >= 0) servers.value[index] = server
        }
        if (server?.state === 'connected') {
            stopPolling(item.id)
            toast.success(t('mcp.authCompleted'))
        } else {
            // token 交换/自动重连仍在途：轮询收敛
            startPolling(item.id)
            toast.info(t('mcp.authSubmitted'))
        }
    } catch {
        // api-client 已弹 toast（服务端返回的拒绝原因可直接阅读）
    } finally {
        submittingCallback.value = null
    }
}

// ─── 工具抽屉 ────────────────────────────────────────────────────

async function openTools(item: McpServerItem) {
    toolsTarget.value = item
    focusDialog(toolsDialogRef)
    const seq = ++toolsSeq
    toolsLoading.value = true
    tools.value = []
    toolsState.value = 'disabled'
    try {
        const res = await apiGet<{ tools?: McpToolInfo[]; state?: McpServerState }>(
            `/api/mcp/servers/${encodeURIComponent(item.id)}/tools`,
            true,
        )
        if (seq !== toolsSeq) return // 已被更新的请求取代
        tools.value = res?.tools ?? []
        toolsState.value = res?.state ?? 'disabled'
    } catch {
        if (seq === toolsSeq) {
            tools.value = []
        }
    } finally {
        if (seq === toolsSeq) toolsLoading.value = false
    }
}

// ─── 资源抽屉 ────────────────────────────────────────────────────

async function openResources(item: McpServerItem) {
    resourcesTarget.value = item
    focusDialog(resourcesDialogRef)
    const seq = ++resourcesSeq
    resourcesLoading.value = true
    resources.value = []
    resourceTemplates.value = []
    resourceContents.value = {}
    try {
        const res = await apiGet<{ resources?: McpResourceWire[]; resourceTemplates?: McpResourceTemplateWire[] }>(
            `/api/mcp/servers/${encodeURIComponent(item.id)}/resources`,
            true,
        )
        if (seq !== resourcesSeq) return
        resources.value = res?.resources ?? []
        resourceTemplates.value = res?.resourceTemplates ?? []
    } catch {
        if (seq === resourcesSeq) resources.value = []
    } finally {
        if (seq === resourcesSeq) resourcesLoading.value = false
    }
}

/** 展开/折叠资源内容；折叠后再次点击可重读。 */
async function toggleResourceContent(uri: string) {
    if (resourceContents.value[uri] !== undefined) {
        const next = { ...resourceContents.value }
        delete next[uri]
        resourceContents.value = next
        return
    }
    const id = resourcesTarget.value?.id
    if (!id) return
    try {
        const res = await apiPost<{ contents?: unknown[] }>(
            `/api/mcp/servers/${encodeURIComponent(id)}/resources/read`,
            { uri },
        )
        resourceContents.value = { ...resourceContents.value, [uri]: JSON.stringify(res?.contents ?? [], null, 2) }
    } catch {
        // api-client 已弹 toast
    }
}

async function toggleSubscribe(uri: string) {
    const id = resourcesTarget.value?.id
    if (!id) return
    const key = subscribeKey(id, uri)
    const subscribing = !subscribedUris.value.has(key)
    try {
        await apiPost(
            `/api/mcp/servers/${encodeURIComponent(id)}/resources/${subscribing ? 'subscribe' : 'unsubscribe'}`,
            { uri },
        )
        const next = new Set(subscribedUris.value)
        if (subscribing) next.add(key)
        else next.delete(key)
        subscribedUris.value = next
    } catch {
        // api-client 已弹 toast
    }
}

// ─── 提示抽屉 ────────────────────────────────────────────────────

function closePrompts() {
    promptsTarget.value = null
    clearCompletionTimers()
    completionSeqs.clear()
    completionCache.clear()
}

async function openPrompts(item: McpServerItem) {
    promptsTarget.value = item
    focusDialog(promptsDialogRef)
    const seq = ++promptsSeq
    promptsLoading.value = true
    prompts.value = []
    promptArgInputs.value = {}
    promptResults.value = {}
    completionValues.value = {}
    clearCompletionTimers()
    completionSeqs.clear()
    completionCache.clear()
    try {
        const res = await apiGet<{ prompts?: McpPromptWire[] }>(
            `/api/mcp/servers/${encodeURIComponent(item.id)}/prompts`,
            true,
        )
        if (seq !== promptsSeq) return
        prompts.value = res?.prompts ?? []
        // 参数输入模型按 prompt 预建（嵌套 v-model 需要已存在的对象）
        const inputs: Record<string, Record<string, string>> = {}
        for (const prompt of prompts.value) {
            if (prompt.arguments?.length) inputs[prompt.name] = {}
        }
        promptArgInputs.value = inputs
    } catch {
        if (seq === promptsSeq) prompts.value = []
    } finally {
        if (seq === promptsSeq) promptsLoading.value = false
    }
}

async function getPromptInDrawer(prompt: McpPromptWire) {
    const id = promptsTarget.value?.id
    if (!id) return
    const args = promptArgInputs.value[prompt.name] ?? {}
    try {
        const res = await apiPost<{ messages?: unknown[] }>(
            `/api/mcp/servers/${encodeURIComponent(id)}/prompts/get`,
            { name: prompt.name, arguments: args },
        )
        promptResults.value = { ...promptResults.value, [prompt.name]: JSON.stringify(res?.messages ?? [], null, 2) }
    } catch {
        // api-client 已弹 toast
    }
}

/** 参数补全候选（`<promptName>/<argName>` → values）；模板经 on-input 事件异步填充，不能在模板里 await。 */
const completionValues = ref<Record<string, string[]>>({})

function onPromptArgInput(prompt: McpPromptWire, argName: string) {
    const serverId = promptsTarget.value?.id
    if (!serverId || !promptsTarget.value?.capabilities?.completions) return
    const fieldKey = `${prompt.name}/${argName}`
    const prevTimer = completionTimers.get(fieldKey)
    if (prevTimer !== undefined) {
        clearTimeout(prevTimer)
        completionTimers.delete(fieldKey)
    }
    const seq = (completionSeqs.get(fieldKey) ?? 0) + 1
    completionSeqs.set(fieldKey, seq)
    const value = promptArgInputs.value[prompt.name]?.[argName] ?? ''
    const cacheKey = `${serverId}/${prompt.name}/${argName}/${value}`
    const cached = completionCache.get(cacheKey)
    if (cached) {
        completionValues.value = { ...completionValues.value, [fieldKey]: cached }
        return
    }
    const timer = setTimeout(async () => {
        completionTimers.delete(fieldKey)
        if (!alive || promptsTarget.value?.id !== serverId || completionSeqs.get(fieldKey) !== seq) return
        try {
            const res = await apiPost<{ values?: string[] }>(
                `/api/mcp/servers/${encodeURIComponent(serverId)}/complete`,
                { ref: { type: 'ref/prompt', name: prompt.name }, argument: { name: argName, value } },
                true,
            )
            if (!alive || promptsTarget.value?.id !== serverId || completionSeqs.get(fieldKey) !== seq) return
            const values = res?.values ?? []
            if (completionCache.size >= COMPLETION_CACHE_MAX) {
                const oldestKey = completionCache.keys().next().value
                if (oldestKey !== undefined) completionCache.delete(oldestKey)
            }
            completionCache.set(cacheKey, values)
            completionValues.value = { ...completionValues.value, [fieldKey]: values }
        } catch {
            // 不支持补全的服务器静默降级（参数输入仍可用）
        }
    }, 250)
    completionTimers.set(fieldKey, timer)
}

// ─── 服务器日志 / ping / 凭据失效 ─────────────────────────────

async function loadServerLogs(item: McpServerItem) {
    try {
        const res = await apiGet<{ messages?: McpServerLogWire[] }>(
            `/api/mcp/servers/${encodeURIComponent(item.id)}/logs`,
            true,
        )
        const formatted = (res?.messages ?? []).map((message): McpServerLogEntry => ({
            ...message,
            formattedData: typeof message.data === 'string' ? message.data : JSON.stringify(message.data),
        }))
        serverLogs.value = { ...serverLogs.value, [item.id]: formatted }
    } catch {
        serverLogs.value = { ...serverLogs.value, [item.id]: [] }
    }
}

/** 展开 stderr/服务器日志区时拉取（logging 能力位存在时）。 */
async function onLogsToggle(item: McpServerItem, event: Event) {
    const details = event.target as HTMLDetailsElement
    if (details.open && item.capabilities?.logging) await loadServerLogs(item)
}

async function setServerLogLevel(item: McpServerItem, level: string) {
    try {
        await apiPost(`/api/mcp/servers/${encodeURIComponent(item.id)}/logging/set-level`, { level })
        toast.success(t('mcp.logsLevelSet', { level }))
        await loadServerLogs(item)
    } catch {
        // api-client 已弹 toast（非法枚举/不可用原因可直接阅读）
    }
}

async function pingServer(item: McpServerItem) {
    if (pinging.value !== null) return
    pinging.value = item.id
    try {
        await apiPost(`/api/mcp/servers/${encodeURIComponent(item.id)}/ping`)
        toast.success(t('mcp.pingOk'))
    } catch {
        // api-client 已弹 toast
    } finally {
        pinging.value = null
    }
}

async function invalidateCredentials(item: McpServerItem) {
    if (!(await confirm(t('mcp.confirmInvalidate', { name: item.displayName })))) return
    if (invalidating.value !== null) return
    invalidating.value = item.id
    try {
        await apiPost(`/api/mcp/servers/${encodeURIComponent(item.id)}/oauth/invalidate`, { kind: 'all' })
        toast.success(t('mcp.toast.invalidated'))
        await loadServers(true)
        const latest = servers.value.find((s) => s.id === item.id)
        if (latest && (needsConvergePolling(latest) || needsAuthPolling(latest))) startPolling(item.id)
    } catch {
        // api-client 已弹 toast（非 OAuth 型/未连接会返回明确原因）
    } finally {
        invalidating.value = null
    }
}

/** details 型 dropdown 点选菜单项后不会自动收起：先关菜单再执行动作。 */
function withMenuClose(event: Event, action: () => void) {
    const details = (event.currentTarget as HTMLElement | null)?.closest('details')
    if (details) details.open = false
    action()
}

/** 点击菜单外任意处自动收起本视图内打开的 ⋮ 溢出菜单（details 原生不响应外部点击）。 */
function closeOpenDropdowns(event: Event) {
    const target = event.target as Node | null
    rootRef.value?.querySelectorAll('details.dropdown[open]').forEach((details) => {
        if (!details.contains(target)) (details as HTMLDetailsElement).open = false
    })
}

/** 滚动或窗口尺寸变更时收起所有打开的溢出菜单，避免 fixed 菜单与卡片脱离。 */
function closeAllDropdowns() {
    rootRef.value?.querySelectorAll('details.dropdown[open]').forEach((details) => {
        ;(details as HTMLDetailsElement).open = false
    })
}

/** 溢出菜单打开时以 fixed 脱离滚动容器裁切，并按视口上下可用空间自动向下或向上展开。 */
function onDropdownToggle(event: Event) {
    const details = event.currentTarget as HTMLDetailsElement | null
    if (!details) return
    const menu = details.querySelector<HTMLElement>('.dropdown-content')
    if (!details.open) {
        if (menu) menu.removeAttribute('style')
        return
    }
    rootRef.value?.querySelectorAll('details.dropdown[open]').forEach((other) => {
        if (other !== details) (other as HTMLDetailsElement).open = false
    })
    if (!menu) return
    const summary = details.querySelector<HTMLElement>('summary')
    const anchor = (summary ?? details).getBoundingClientRect()
    const gap = 4
    const margin = 8
    const viewportW = window.innerWidth
    const viewportH = window.innerHeight
    menu.style.position = 'fixed'
    menu.style.inset = 'auto'
    menu.style.margin = '0'
    // DaisyUI menu starts with column wrap and an opening scale animation.
    // Use untransformed layout dimensions and force vertical scrolling.
    const viewportMaxH = Math.max(1, viewportH - margin * 2)
    menu.style.flexWrap = 'nowrap'
    menu.style.maxWidth = `${Math.max(1, viewportW - margin * 2)}px`
    menu.style.maxHeight = 'none'
    menu.style.overflowX = 'hidden'
    menu.style.overflowY = 'auto'
    const menuW = menu.offsetWidth || 176
    const menuH = menu.scrollHeight + Math.max(0, menu.offsetHeight - menu.clientHeight)
    const spaceBelow = viewportH - anchor.bottom - margin
    const spaceAbove = anchor.top - margin
    const openUp = spaceBelow < menuH + gap && spaceAbove > spaceBelow
    const maxH = Math.min(viewportMaxH, Math.max(120, (openUp ? spaceAbove : spaceBelow) - gap))
    const clampedH = Math.min(menuH, maxH)
    const preferredTop = openUp ? anchor.top - clampedH - gap : anchor.bottom + gap
    const top = Math.max(margin, Math.min(preferredTop, viewportH - clampedH - margin))
    const left = Math.max(margin, Math.min(anchor.right - menuW, viewportW - menuW - margin))
    menu.style.maxHeight = `${maxH}px`
    menu.style.top = `${top}px`
    menu.style.left = `${left}px`
}

// ─── 展示辅助 ────────────────────────────────────────────────────

/** 能力位 → 展示名列表（tools 隐含不展示；undefined 能力返回空）。 */
function capabilityChips(caps?: McpServerCapabilitiesWire): string[] {
    if (!caps) return []
    const chips: string[] = []
    if (caps.resources) chips.push('resources')
    if (caps.prompts) chips.push('prompts')
    if (caps.logging) chips.push('logging')
    if (caps.completions) chips.push('completions')
    return chips
}

// 按 (serverId, stderrTail) 缓存解析结果，单台服务器更新时不重跑其余服务器的日志正则
const stderrParseCache = new Map<string, { raw: string; lines: ReturnType<typeof parseLogLines> }>()

const parsedStderrByServer = computed(() => {
    const map = new Map<string, ReturnType<typeof parseLogLines>>()
    const activeIds = new Set<string>()
    for (const item of servers.value) {
        if (!item.stderrTail) continue
        activeIds.add(item.id)
        const cached = stderrParseCache.get(item.id)
        if (cached && cached.raw === item.stderrTail) {
            map.set(item.id, cached.lines)
        } else {
            const lines = parseLogLines(item.stderrTail)
            stderrParseCache.set(item.id, { raw: item.stderrTail, lines })
            map.set(item.id, lines)
        }
    }
    for (const id of stderrParseCache.keys()) {
        if (!activeIds.has(id)) stderrParseCache.delete(id)
    }
    return map
})

function agentLabel(id: string): string {
    return agentNameById.value.get(id) ?? id
}

function transportSummary(item: McpServerItem): string {
    if (item.transport.type === 'stdio') {
        const args = (item.transport.args ?? []).join(' ')
        return args ? `${item.transport.command} ${args}` : item.transport.command
    }
    return item.transport.url
}

let alive = true

onMounted(async () => {
    document.addEventListener('click', closeOpenDropdowns)
    window.addEventListener('resize', closeAllDropdowns)
    await Promise.all([loadServers(), ensureAgentsLoaded()])
    if (!alive) return // 挂载后已卸载：不起定时器
    for (const item of servers.value) {
        if (needsAuthPolling(item) || needsConvergePolling(item)) startPolling(item.id)
    }
})

onUnmounted(() => {
    alive = false
    stopAllPolling()
    clearCompletionTimers()
    completionSeqs.clear()
    completionCache.clear()
    stderrParseCache.clear()
    document.removeEventListener('click', closeOpenDropdowns)
    window.removeEventListener('resize', closeAllDropdowns)
})
</script>

<template>
    <div ref="rootRef" class="flex flex-col h-full">
        <ViewHeader :title="t('mcp.title')" is-main-page wc-pad>
            <template #actions>
                <button class="btn btn-ghost btn-circle btn-xs" data-testid="mcp-add" :title="t('mcp.add')"
                    :aria-label="t('mcp.add')" @click="openNew">
                    <PlusIcon class="w-5 h-5" />
                </button>
            </template>
        </ViewHeader>

        <div class="flex-1 overflow-y-auto p-4 space-y-4" @scroll="closeAllDropdowns">
            <div v-if="loading" class="flex justify-center p-8">
                <span class="loading loading-spinner loading-lg text-primary"></span>
            </div>
            <div v-else-if="loadError" class="alert alert-error py-2 text-sm" data-testid="mcp-load-error">
                <ExclamationTriangleIcon class="w-4 h-4" />
                <span>{{ loadError }}</span>
                <button class="btn btn-ghost btn-xs" @click="loadServers()">{{ t('common.refresh') }}</button>
            </div>
            <div v-else-if="servers.length === 0" class="text-center py-8 text-base-content/50">
                <ServerStackIcon class="w-10 h-10 mx-auto mb-2 opacity-40" />
                <p class="text-sm">{{ t('mcp.empty') }}</p>
            </div>

            <div v-if="servers.length > 0" class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                <div v-for="item in servers" :key="item.id"
                    class="card bg-base-200 border border-base-300 shadow-sm hover:border-primary hover:shadow-md transition-colors h-full min-w-0"
                    :data-testid="`mcp-server-${item.id}`">
                    <div class="card-body p-4 gap-2 min-w-0">
                        <div class="flex items-start justify-between gap-2 mb-2">
                            <div class="flex items-center gap-2 min-w-0">
                                <div class="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                                    <ServerStackIcon class="w-4 h-4" />
                                </div>
                                <div class="min-w-0">
                                    <h3 class="font-bold text-sm truncate">{{ item.displayName }}</h3>
                                    <p class="text-xs text-base-content/50 font-mono truncate">{{ item.id }}</p>
                                </div>
                            </div>
                            <span class="badge badge-ghost badge-sm shrink-0 gap-1">
                                <span class="w-2 h-2 rounded-full shrink-0" :class="toneClass[stateTone(item.state)]"
                                    :title="stateLabel(item.state)" data-testid="mcp-state-dot" />
                                {{ stateLabel(item.state) }}
                            </span>
                        </div>

                        <div class="text-xs text-base-content/60 font-mono break-all">{{ transportSummary(item) }}</div>

                        <div class="flex flex-wrap gap-2 text-xs">
                            <span class="badge badge-outline badge-sm">
                                {{ item.agents === '*' ? t('mcp.allAgents') : t('mcp.agentsCount', { n: item.agents.length }) }}
                            </span>
                            <span v-for="agentId in (item.agents === '*' ? [] : item.agents)" :key="agentId"
                                class="badge badge-ghost badge-sm">
                                {{ agentLabel(agentId) }}
                            </span>
                            <span v-if="item.serverInfo" class="badge badge-outline badge-sm">
                                {{ item.serverInfo.name }} {{ item.serverInfo.version }}
                            </span>
                            <span v-if="item.protocolVersion" class="badge badge-outline badge-sm">
                                MCP {{ item.protocolVersion }}
                            </span>
                            <!-- 工具入口：工具数徽标本身即按钮（扳手图标提示可点），点开工具抽屉 -->
                            <button class="badge badge-outline badge-sm gap-1 cursor-pointer hover:bg-base-200"
                                :title="t('mcp.tools')" data-testid="mcp-tools" @click="openTools(item)">
                                <WrenchScrewdriverIcon class="w-3 h-3" />
                                {{ t('mcp.toolCount', { n: item.toolCount }) }}
                            </button>
                            <span v-if="item.resourceCount !== undefined" class="badge badge-ghost badge-sm">
                                {{ t('mcp.resourceCount', { n: item.resourceCount }) }}
                            </span>
                            <span v-if="item.promptCount !== undefined" class="badge badge-ghost badge-sm">
                                {{ t('mcp.promptCount', { n: item.promptCount }) }}
                            </span>
                            <!-- 能力位徽标：tools 隐含不展示，其余按声明展示 -->
                            <span v-for="cap in capabilityChips(item.capabilities)" :key="cap"
                                class="badge badge-ghost badge-sm opacity-70">
                                {{ t(`mcp.cap.${cap}`) }}
                            </span>
                        </div>

                        <!-- 服务器自述说明（instructions）：可折叠，默认收起 -->
                        <details v-if="item.instructions" class="text-xs" data-testid="mcp-instructions">
                            <summary class="cursor-pointer flex items-center gap-1 opacity-70 hover:opacity-100">
                                <InformationCircleIcon class="w-4 h-4" />
                                <span>{{ t('mcp.instructions') }}</span>
                            </summary>
                            <div class="mt-1 max-h-40 overflow-auto rounded bg-base-300/60 p-2 whitespace-pre-wrap">{{ item.instructions }}</div>
                        </details>

                        <div v-if="item.state === 'auth_required'" class="space-y-2">
                            <div class="alert alert-warning flex flex-wrap items-center gap-2 py-2 text-xs">
                                <KeyIcon class="w-4 h-4" />
                                <span>{{ t('mcp.authRequired') }}</span>
                                <button class="btn btn-warning btn-xs" data-testid="mcp-oauth-open"
                                    :disabled="authStarting !== null" @click="openAuthorization(item)">
                                    <span v-if="authStarting === item.id" class="loading loading-spinner loading-xs"></span>
                                    {{ authStarting === item.id ? t('mcp.authStarting') : t('mcp.openAuth') }}
                                </button>
                            </div>
                            <!-- 远程浏览器场景：127.0.0.1 回调在用户设备打不开——展示应到的回调地址，
                                 粘贴浏览器最终跳转 URL 由后端代为重放。
                                 注意不能用 daisyUI alert：它是 grid-auto-flow:column，多块内容会被排成竖排列 -->
                            <div v-if="item.oauthRedirectUrl" class="rounded-lg border border-warning/40 bg-warning/10 p-3 space-y-2 text-xs"
                                data-testid="mcp-oauth-paste">
                                <div class="break-all opacity-80">
                                    {{ t('mcp.authRedirectHint') }} <span class="font-mono">{{ item.oauthRedirectUrl }}</span>
                                </div>
                                <div class="opacity-70">{{ t('mcp.authPasteHint') }}</div>
                                <div class="flex gap-2">
                                    <input v-model="callbackInputs[item.id]" type="text"
                                        class="input input-bordered input-sm flex-1 min-w-0 font-mono text-xs"
                                        :placeholder="t('mcp.authPastePlaceholder')" data-testid="mcp-oauth-paste-input"
                                        @keyup.enter="submitCallbackUrl(item)" />
                                    <button class="btn btn-warning btn-sm shrink-0" data-testid="mcp-oauth-paste-submit"
                                        :disabled="submittingCallback !== null || (callbackInputs[item.id] ?? '').trim() === ''"
                                        @click="submitCallbackUrl(item)">
                                        <span v-if="submittingCallback === item.id" class="loading loading-spinner loading-xs"></span>
                                        {{ t('mcp.authPasteSubmit') }}
                                    </button>
                                </div>
                            </div>
                        </div>

                        <div v-if="item.lastError" class="alert flex items-start gap-2 py-2 text-xs"
                            :class="item.state === 'connected' ? 'alert-warning' : 'alert-error'"
                            data-testid="mcp-last-error">
                            <ExclamationTriangleIcon class="w-4 h-4" />
                            <span class="break-all">{{ item.lastError }}</span>
                        </div>

                        <details v-if="item.stderrTail || (item.capabilities?.logging && item.state === 'connected')"
                            class="text-xs" data-testid="mcp-stderr" @toggle="onLogsToggle(item, $event)">
                            <summary
                                class="cursor-pointer flex items-center gap-1 opacity-70 hover:opacity-100"
                                :title="t('mcp.logsHint')"
                            >
                                <InformationCircleIcon class="w-4 h-4" />
                                <span>{{ t('mcp.logs') }}</span>
                                <span v-if="item.stderrTail" class="badge badge-ghost badge-xs">{{ parsedStderrByServer.get(item.id)?.length ?? 0 }}</span>
                                <span v-if="serverLogs[item.id]?.length" class="badge badge-ghost badge-xs">
                                    {{ serverLogs[item.id].length }}
                                </span>
                            </summary>
                            <div class="mt-1 space-y-2">
                                <!-- 服务器协议日志（notifications/message；logging 能力）+ 级别控制 -->
                                <div v-if="item.capabilities?.logging && item.state === 'connected'" class="space-y-1">
                                    <div class="flex items-center gap-2 flex-wrap">
                                        <select class="select select-bordered select-xs"
                                            :aria-label="t('mcp.logsLevel')"
                                            @change="setServerLogLevel(item, ($event.target as HTMLSelectElement).value)">
                                            <option v-for="level in MCP_LOG_LEVELS" :key="level" :value="level">{{ level }}</option>
                                        </select>
                                        <span class="opacity-50">{{ t('mcp.logsLevelHint') }}</span>
                                    </div>
                                    <div v-if="serverLogs[item.id]?.length"
                                        class="max-h-40 overflow-auto rounded bg-base-300/60 p-2 font-mono leading-5">
                                        <div v-for="(message, i) in serverLogs[item.id]" :key="i"
                                            :class="serverLogTone(message.level)">
                                            <span class="opacity-50">[{{ message.timestamp }}] {{ message.level }}{{ message.logger ? `(${message.logger})` : '' }}</span>
                                            {{ message.formattedData }}
                                        </div>
                                    </div>
                                    <div v-else class="opacity-50">{{ t('mcp.noServerLogs') }}</div>
                                </div>
                                <!-- stdio stderr 尾部 -->
                                <div v-if="item.stderrTail"
                                    class="max-h-40 overflow-auto rounded bg-base-300/60 p-2 font-mono leading-5 whitespace-pre-wrap break-all">
                                    <div
                                        v-for="(line, i) in parsedStderrByServer.get(item.id)"
                                        :key="i"
                                        :class="logLineClass(line.level)"
                                    >{{ line.text || ' ' }}</div>
                                </div>
                            </div>
                        </details>

                        <!-- Operations follow the shared card-footer layout. -->
                        <div class="flex flex-wrap items-center justify-end gap-1 mt-auto pt-2 border-t border-base-300">
                            <label class="cursor-pointer label gap-1 mr-1" :title="t('mcp.enabledHint')">
                                <input type="checkbox" class="toggle toggle-success toggle-sm" :checked="item.enabled"
                                    @change="toggleEnabled(item)" />
                            </label>
                            <button class="btn btn-ghost btn-xs" :title="t('common.edit')" @click="openEdit(item)">
                                <PencilSquareIcon class="w-4 h-4" />
                                <span>{{ t('common.edit') }}</span>
                            </button>
                            <!-- 溢出菜单：details 型 dropdown 点选后不会自动收起，菜单项统一走 withMenuClose -->
                            <details class="dropdown dropdown-end" data-testid="mcp-more" @toggle="onDropdownToggle">
                                <summary class="btn btn-ghost btn-xs btn-circle list-none" :title="t('mcp.moreActions')">
                                    <EllipsisVerticalIcon class="w-4 h-4" />
                                </summary>
                                <ul class="dropdown-content menu z-50 w-44 rounded-lg border border-base-300 bg-base-100 p-2 shadow-lg">
                                    <li v-if="item.enabled && item.state !== 'connected'">
                                        <button @click="withMenuClose($event, () => connect(item))">
                                            <LinkIcon class="w-4 h-4" />
                                            {{ t('mcp.connect') }}
                                        </button>
                                    </li>
                                    <!-- OAuth 型服务器常驻授权入口（不再只在 auth_required 时出现）；任一启动中全局禁用（单飞）；禁用时隐藏 -->
                                    <li v-if="item.enabled && isOAuthServer(item)">
                                        <button data-testid="mcp-authorize" :disabled="authStarting !== null"
                                            @click="withMenuClose($event, () => openAuthorization(item))">
                                            <span v-if="authStarting === item.id" class="loading loading-spinner loading-xs"></span>
                                            <KeyIcon v-else class="w-4 h-4" />
                                            {{ t('mcp.authorize') }}
                                        </button>
                                    </li>
                                    <li v-if="item.state === 'connected'">
                                        <button @click="withMenuClose($event, () => disconnect(item))">
                                            <LinkSlashIcon class="w-4 h-4" />
                                            {{ t('mcp.disconnect') }}
                                        </button>
                                    </li>
                                    <!-- 协议层探活 -->
                                    <li v-if="item.state === 'connected'">
                                        <button data-testid="mcp-ping" @click="withMenuClose($event, () => pingServer(item))">
                                            <span v-if="pinging === item.id" class="loading loading-spinner loading-xs"></span>
                                            <SignalIcon v-else class="w-4 h-4" />
                                            {{ t('mcp.ping') }}
                                        </button>
                                    </li>
                                    <!-- 资源浏览器（已连接 + 能力位门控）：未连接时打开只会空手而归 -->
                                    <li v-if="item.state === 'connected' && item.capabilities?.resources">
                                        <button data-testid="mcp-resources" @click="withMenuClose($event, () => openResources(item))">
                                            <DocumentDuplicateIcon class="w-4 h-4" />
                                            {{ t('mcp.resources') }}
                                        </button>
                                    </li>
                                    <!-- 提示模板（已连接 + 能力位门控） -->
                                    <li v-if="item.state === 'connected' && item.capabilities?.prompts">
                                        <button data-testid="mcp-prompts" @click="withMenuClose($event, () => openPrompts(item))">
                                            <ChatBubbleLeftRightIcon class="w-4 h-4" />
                                            {{ t('mcp.prompts') }}
                                        </button>
                                    </li>
                                    <!-- OAuth 凭据失效（仅 OAuth 型） -->
                                    <li v-if="isOAuthServer(item)">
                                        <button class="text-warning" data-testid="mcp-invalidate"
                                            :disabled="invalidating !== null"
                                            @click="withMenuClose($event, () => invalidateCredentials(item))">
                                            <span v-if="invalidating === item.id" class="loading loading-spinner loading-xs"></span>
                                            <ClipboardDocumentCheckIcon v-else class="w-4 h-4" />
                                            {{ t('mcp.invalidate') }}
                                        </button>
                                    </li>
                                    <li>
                                        <button class="text-error" @click="withMenuClose($event, () => removeServer(item))">
                                            <TrashIcon class="w-4 h-4" />
                                            {{ t('common.delete') }}
                                        </button>
                                    </li>
                                </ul>
                            </details>
                        </div>
                    </div>
                </div>
            </div>
        </div>


        <!-- 新增/编辑弹窗 -->
        <dialog v-if="editing !== null" class="modal modal-open" open data-testid="mcp-editor" ref="editorDialogRef"
            tabindex="-1" @keydown.esc.prevent="closeEdit">
            <div class="modal-box w-full max-w-lg sm:max-w-2xl">
                <form method="dialog">
                    <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2" :title="t('common.close')"
                        @click="closeEdit">
                        <XMarkIcon class="w-4 h-4" />
                    </button>
                </form>
                <h3 class="font-bold text-lg mb-6 text-center">
                    {{ editing?.mode === 'edit' ? t('mcp.edit') : t('mcp.add') }}
                </h3>

                <div class="space-y-4 max-h-[70vh] overflow-y-auto overflow-x-hidden px-1 [&_.label]:whitespace-normal">
                    <div class="form-control w-full">
                        <label class="label">
                            <span class="label-text">{{ t('mcp.form.id') }} <span class="text-error">*</span></span>
                        </label>
                        <input v-model="form.id" type="text" :disabled="editing?.mode === 'edit'"
                            class="input input-bordered w-full font-mono" placeholder="filesystem"
                            data-testid="mcp-form-id" />
                        <label v-if="formErrors.includes('idRequired') || formErrors.includes('idPattern')"
                            class="label"><span class="label-text-alt text-error">{{ t('mcp.form.idError')
                            }}</span></label>
                        <label v-else class="label"><span class="label-text-alt opacity-50">{{ t('mcp.form.idHint')
                            }}</span></label>
                    </div>

                    <div class="form-control w-full">
                        <label class="label"><span class="label-text">{{ t('mcp.form.displayName') }}</span></label>
                        <input v-model="form.displayName" type="text" class="input input-bordered w-full"
                            :placeholder="t('mcp.form.displayNamePlaceholder')" />
                    </div>

                    <!-- 服务器一句话说明（下发空串 = 显式清除；连接前即可进 codemode namespace 摘要） -->
                    <div class="form-control w-full">
                        <label class="label"><span class="label-text">{{ t('mcp.form.description') }}<span
                                class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                        <textarea v-model="form.description" class="textarea textarea-bordered w-full" rows="2"
                            :placeholder="t('mcp.form.descriptionPlaceholder')" data-testid="mcp-form-description" />
                        <label class="label"><span class="label-text-alt opacity-50">{{ t('mcp.form.descriptionHint')
                            }}</span></label>
                    </div>

                    <div class="form-control w-full">
                        <label class="label"><span class="label-text">{{ t('mcp.form.transport') }}</span></label>
                        <div class="join w-full">
                            <input class="join-item btn flex-1" type="radio" name="mcp-transport" aria-label="stdio"
                                :checked="form.transportKind === 'stdio'" @click="setTransportKind('stdio')" />
                            <input class="join-item btn flex-1" type="radio" name="mcp-transport"
                                aria-label="Streamable HTTP" :checked="form.transportKind === 'http'"
                                @click="setTransportKind('http')" />
                        </div>
                    </div>

                    <!-- 协议选择（pi-mcp 1.8.0）：两种传输通用；缺省 auto，仅讲
                         无状态协议（MCP 2026-07-28）的 stdio 服务器需要显式指定 -->
                    <div class="form-control w-full">
                        <label class="label"><span class="label-text">{{ t('mcp.form.protocol') }}<span class="opacity-50">
                                （{{ t('common.optional') }}）</span></span></label>
                        <div class="join w-full">
                            <input class="join-item btn flex-1" type="radio" name="mcp-protocol"
                                :aria-label="t('mcp.form.protocolAuto')"
                                :checked="form.protocol === 'auto'" @click="form.protocol = 'auto'" />
                            <input class="join-item btn flex-1" type="radio" name="mcp-protocol"
                                :aria-label="t('mcp.form.protocolStateless')"
                                :checked="form.protocol === '2026-07-28'"
                                @click="form.protocol = '2026-07-28'" />
                        </div>
                        <label class="label"><span class="label-text-alt opacity-60 leading-4 break-words">{{
                            t('mcp.form.protocolHint') }}</span></label>
                    </div>

                    <template v-if="form.transportKind === 'stdio'">
                        <div class="form-control w-full">
                            <label class="label">
                                <span class="label-text">{{ t('mcp.form.command') }} <span
                                        class="text-error">*</span></span>
                            </label>
                            <input v-model="form.command" type="text" class="input input-bordered w-full font-mono"
                                placeholder="npx" data-testid="mcp-form-command" />
                            <label v-if="formErrors.includes('commandRequired')" class="label">
                                <span class="label-text-alt text-error">{{ t('mcp.form.commandError') }}</span>
                            </label>
                        </div>
                        <div class="form-control w-full">
                            <label class="label"><span class="label-text">{{ t('mcp.form.args') }}</span></label>
                            <input v-model="form.argsText" type="text" class="input input-bordered w-full font-mono"
                                placeholder="-y @modelcontextprotocol/server-filesystem /workspace" />
                            <label class="label"><span class="label-text-alt opacity-50">{{ t('mcp.form.argsHint')
                                }}</span></label>
                        </div>
                        <div class="form-control w-full">
                            <label class="label">
                                <span class="label-text">{{ t('mcp.form.cwd') }}<span class="opacity-50">
                                    （{{ t('common.optional') }}）</span></span>
                            </label>
                            <input v-model="form.cwd" type="text" class="input input-bordered w-full font-mono" />
                        </div>

                        <!-- 环境变量：键值对行编辑（空行保存时丢弃；值 *** 为服务端脱敏回显） -->
                        <div class="form-control w-full">
                            <label class="label"><span class="label-text">{{ t('mcp.form.env') }}<span
                                    class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                            <div v-for="(pair, index) in form.envPairs" :key="index"
                                class="flex gap-2 items-center mb-2 min-w-0">
                                <input v-model="pair.key" type="text"
                                    class="input input-bordered input-sm w-36 sm:w-40 shrink-0 font-mono" placeholder="API_KEY"
                                    data-testid="mcp-form-env-key" />
                                <input v-model="pair.value" type="text"
                                    class="input input-bordered input-sm flex-1 min-w-0 font-mono" placeholder="value"
                                    data-testid="mcp-form-env-value" />
                                <button class="btn btn-ghost btn-sm shrink-0" :title="t('common.delete')"
                                    @click="form.envPairs.splice(index, 1)">
                                    <XMarkIcon class="w-4 h-4" />
                                </button>
                            </div>
                            <button class="btn btn-ghost btn-xs" data-testid="mcp-form-env-add"
                                @click="form.envPairs.push({ key: '', value: '' })">
                                <PlusIcon class="w-3 h-3" />
                                {{ t('mcp.form.addEnv') }}
                            </button>
                            <label v-if="form.envPairs.some(p => p.value === SECRET_MASK)" class="label">
                                <span class="label-text-alt text-base-content/60">{{ t('mcp.form.envMaskedHint')
                                    }}</span>
                            </label>
                            <label v-else class="label"><span class="label-text-alt opacity-50">{{
                                t('mcp.form.envHint') }}</span></label>
                        </div>

                        <!-- 是否继承服务端环境变量（npx/uvx 需要 PATH；关闭可完全隔离） -->
                        <div class="form-control w-full">
                            <label class="label cursor-pointer justify-start gap-3">
                                <span class="label-text shrink-0">{{ t('mcp.form.inheritEnv') }}</span>
                                <input v-model="form.inheritEnv" type="checkbox" class="toggle toggle-primary toggle-sm shrink-0"
                                    data-testid="mcp-form-inherit-env" />
                            </label>
                            <label class="label pt-0">
                                <span class="label-text-alt opacity-50 leading-4 break-words">{{ t('mcp.form.inheritEnvHint') }}</span>
                            </label>
                        </div>
                    </template>

                    <template v-else>
                        <div class="form-control w-full">
                            <label class="label">
                                <span class="label-text">{{ t('mcp.form.url') }} <span
                                        class="text-error">*</span></span>
                            </label>
                            <input v-model="form.url" type="text" class="input input-bordered w-full font-mono"
                                placeholder="https://mcp.example.com/mcp" data-testid="mcp-form-url" />
                            <label v-if="formErrors.includes('urlRequired') || formErrors.includes('urlInvalid')"
                                class="label"><span class="label-text-alt text-error">{{ t('mcp.form.urlError')
                                }}</span></label>
                        </div>

                        <div class="form-control w-full">
                            <label class="label"><span class="label-text">{{ t('mcp.form.auth') }}</span></label>
                            <div class="join w-full">
                                <input class="join-item btn flex-1" type="radio" name="mcp-auth"
                                    :aria-label="t('mcp.form.authNone')" :checked="form.authMode === 'none'"
                                    @click="setAuthMode('none')" />
                                <input class="join-item btn flex-1" type="radio" name="mcp-auth"
                                    :aria-label="t('mcp.form.authApiKey')" :checked="form.authMode === 'apiKey'"
                                    @click="setAuthMode('apiKey')" />
                                <input class="join-item btn flex-1" type="radio" name="mcp-auth"
                                    :aria-label="t('mcp.form.authOAuth')" :checked="form.authMode === 'oauth'"
                                    @click="setAuthMode('oauth')" />
                            </div>
                        </div>

                        <template v-if="form.authMode === 'apiKey'">
                            <div class="flex flex-col sm:flex-row gap-2 min-w-0">
                                <div class="form-control w-full sm:w-40 shrink-0">
                                    <label class="label"><span class="label-text">{{ t('mcp.form.apiKeyHeader')
                                        }}</span></label>
                                    <input v-model="form.apiKeyHeader" type="text"
                                        class="input input-bordered w-full font-mono" placeholder="Authorization" />
                                </div>
                                <div class="form-control flex-1 min-w-0">
                                    <label class="label">
                                        <span class="label-text">{{ t('mcp.form.apiKeyValue') }} <span
                                                class="text-error">*</span></span>
                                    </label>
                                    <input v-model="form.apiKeyValue" type="text"
                                        class="input input-bordered w-full font-mono" placeholder="Bearer YOUR_API_KEY"
                                        data-testid="mcp-form-api-key" />
                                </div>
                            </div>
                            <label v-if="form.apiKeyValue === SECRET_MASK || form.extraHeaders.some(h => h.value === SECRET_MASK)"
                                class="label">
                                <span class="label-text-alt text-base-content/60">{{ t('mcp.form.apiKeyMaskedHint') }}</span>
                            </label>
                            <label v-if="formErrors.includes('apiKeyRequired')" class="label">
                                <span class="label-text-alt text-error">{{ t('mcp.form.apiKeyRequired') }}</span>
                            </label>
                            <div class="form-control w-full">
                                <label class="label"><span class="label-text">{{ t('mcp.form.extraHeaders')
                                    }}</span></label>
                                <div v-for="(header, index) in form.extraHeaders" :key="index"
                                    class="flex gap-2 items-center mb-2 min-w-0">
                                    <input v-model="header.key" type="text"
                                        class="input input-bordered input-sm w-36 shrink-0 font-mono"
                                        placeholder="X-Custom-Header" />
                                    <input v-model="header.value" type="text"
                                        class="input input-bordered input-sm flex-1 min-w-0 font-mono" placeholder="value" />
                                    <button class="btn btn-ghost btn-sm shrink-0" :title="t('common.delete')"
                                        @click="form.extraHeaders.splice(index, 1)">
                                        <XMarkIcon class="w-4 h-4" />
                                    </button>
                                </div>
                                <button class="btn btn-ghost btn-xs" @click="form.extraHeaders.push({ key: '', value: '' })">
                                    <PlusIcon class="w-3 h-3" />
                                    {{ t('mcp.form.addHeader') }}
                                </button>
                            </div>
                        </template>

                        <div v-else-if="form.authMode === 'oauth'" class="space-y-3">
                            <div class="alert py-2 text-xs opacity-80">
                                <span>{{ t('mcp.form.oauthHint') }}</span>
                            </div>

                            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                                <div class="form-control w-full min-w-0">
                                    <label class="label"><span class="label-text">{{ t('mcp.form.oauthClientId')
                                        }}<span class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                                    <input v-model="form.oauthClientId" type="text"
                                        class="input input-bordered w-full font-mono" data-testid="mcp-form-oauth-client-id" />
                                </div>
                                <div class="form-control w-full min-w-0">
                                    <label class="label"><span class="label-text">{{ t('mcp.form.oauthClientSecret')
                                        }}<span class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                                    <input v-model="form.oauthClientSecret" type="text"
                                        class="input input-bordered w-full font-mono"
                                        data-testid="mcp-form-oauth-client-secret" />
                                    <label v-if="form.oauthClientSecret === SECRET_MASK" class="label">
                                        <span class="label-text-alt text-base-content/60 leading-4 break-words">{{ t('mcp.form.oauthSecretMaskedHint')
                                            }}</span>
                                    </label>
                                    <label v-if="formErrors.includes('oauthSecretNeedsId')" class="label">
                                        <span class="label-text-alt text-error leading-4 break-words">{{ t('mcp.form.oauthSecretNeedsId') }}</span>
                                    </label>
                                </div>
                            </div>

                            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                                <div class="form-control w-full min-w-0">
                                    <label class="label"><span class="label-text">{{ t('mcp.form.callbackPort')
                                        }}<span class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                                    <input v-model="form.callbackPort" type="text" inputmode="numeric"
                                        class="input input-bordered w-full font-mono" data-testid="mcp-form-callback-port" />
                                    <label v-if="formErrors.includes('callbackPortInvalid')" class="label">
                                        <span class="label-text-alt text-error leading-4 break-words">{{ t('mcp.form.callbackPortInvalid') }}</span>
                                    </label>
                                </div>
                                <div class="form-control w-full min-w-0">
                                    <label class="label"><span class="label-text">{{ t('mcp.form.callbackTimeoutMs')
                                        }}<span class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                                    <input v-model="form.callbackTimeoutMs" type="text" inputmode="numeric"
                                        class="input input-bordered w-full font-mono" placeholder="900000"
                                        data-testid="mcp-form-callback-timeout" />
                                    <label v-if="formErrors.includes('callbackTimeoutInvalid')" class="label">
                                        <span class="label-text-alt text-error leading-4 break-words">{{ t('mcp.form.callbackTimeoutInvalid') }}</span>
                                    </label>
                                    <label v-else class="label"><span class="label-text-alt opacity-50 leading-4 break-words">{{
                                        t('mcp.form.callbackTimeoutMsHint') }}</span></label>
                                </div>
                            </div>

                            <div class="form-control w-full">
                                <label class="label"><span class="label-text">{{ t('mcp.form.callbackUrl')
                                    }}<span class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                                <input v-model="form.callbackUrl" type="text" class="input input-bordered w-full font-mono"
                                    placeholder="http://127.0.0.1:18099/callback" data-testid="mcp-form-callback-url" />
                                <label v-if="formErrors.includes('callbackUrlInvalid')" class="label">
                                    <span class="label-text-alt text-error">{{ t('mcp.form.callbackUrlInvalid') }}</span>
                                </label>
                                <label v-else-if="formErrors.includes('callbackPortMismatch')" class="label">
                                    <span class="label-text-alt text-error">{{ t('mcp.form.callbackPortMismatch') }}</span>
                                </label>
                                <label v-else-if="formErrors.includes('cimdCallbackUrl')" class="label">
                                    <span class="label-text-alt text-error">{{ t('mcp.form.cimdCallbackUrl') }}</span>
                                </label>
                                <label v-else class="label"><span class="label-text-alt opacity-50">{{
                                    t('mcp.form.callbackUrlHint') }}</span></label>
                            </div>

                            <div class="form-control w-full">
                                <label class="label"><span class="label-text">{{ t('mcp.form.oauthScope')
                                    }}<span class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                                <input v-model="form.oauthScope" type="text" class="input input-bordered w-full font-mono"
                                    placeholder="read write" data-testid="mcp-form-oauth-scope" />
                                <label class="label"><span class="label-text-alt opacity-50">{{ t('mcp.form.oauthScopeHint')
                                    }}</span></label>
                            </div>

                            <div class="form-control w-full">
                                <label class="label"><span class="label-text">{{ t('mcp.form.clientName')
                                    }}<span class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                                <input v-model="form.clientName" type="text" class="input input-bordered w-full"
                                    data-testid="mcp-form-client-name" />
                                <label class="label"><span class="label-text-alt opacity-50">{{ t('mcp.form.clientNameHint')
                                    }}</span></label>
                            </div>
                            <div class="form-control w-full">
                                <label class="label"><span class="label-text">{{ t('mcp.form.clientRegistration')
                                    }}<span class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                                <div class="join w-full">
                                    <input class="join-item btn flex-1" type="radio" name="mcp-oauth-reg"
                                        :aria-label="t('mcp.form.clientRegistrationDcr')"
                                        :checked="form.clientRegistration === 'dcr'"
                                        @click="form.clientRegistration = 'dcr'" />
                                    <input class="join-item btn flex-1" type="radio" name="mcp-oauth-reg"
                                        :aria-label="t('mcp.form.clientRegistrationCimd')"
                                        :checked="form.clientRegistration === 'cimd'"
                                        @click="form.clientRegistration = 'cimd'" />
                                </div>
                                <label v-if="formErrors.includes('cimdConflict')" class="label">
                                    <span class="label-text-alt text-error">{{ t('mcp.form.cimdConflict') }}</span>
                                </label>
                                <label v-else class="label"><span class="label-text-alt opacity-50">{{
                                    t('mcp.form.cimdHint') }}</span></label>
                            </div>

                            <div class="form-control w-full">
                                <label class="label"><span class="label-text">{{ t('mcp.form.authServerMetadataUrl')
                                    }}<span class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                                <input v-model="form.authServerMetadataUrl" type="text"
                                    class="input input-bordered w-full font-mono" data-testid="mcp-form-auth-metadata-url" />
                                <label v-if="formErrors.includes('authMetadataUrlInvalid')" class="label">
                                    <span class="label-text-alt text-error">{{ t('mcp.form.authMetadataUrlInvalid') }}</span>
                                </label>
                                <label v-else class="label"><span class="label-text-alt opacity-50">{{
                                    t('mcp.form.authServerMetadataUrlHint') }}</span></label>
                            </div>

                            <div class="form-control w-full">
                                <label class="label"><span class="label-text">{{ t('mcp.form.resourceMetadataUrl') }}
                                    <span class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                                <input v-model="form.resourceMetadataUrl" type="text"
                                    class="input input-bordered w-full font-mono"
                                    placeholder="https://mcp.example.com/.well-known/oauth-protected-resource"
                                    data-testid="mcp-form-resource-metadata-url" />
                                <label v-if="formErrors.includes('resourceMetadataUrlInvalid')" class="label">
                                    <span class="label-text-alt text-error">{{ t('mcp.form.resourceMetadataUrlInvalid') }}</span>
                                </label>
                                <label v-else class="label"><span class="label-text-alt opacity-50">{{
                                    t('mcp.form.resourceMetadataUrlHint') }}</span></label>
                            </div>

                            <div class="form-control w-full">
                                <label class="label cursor-pointer justify-start gap-3">
                                    <span class="label-text">{{ t('mcp.form.skipIssuerValidation') }}</span>
                                    <input v-model="form.skipIssuerValidation" type="checkbox"
                                        class="toggle toggle-warning toggle-sm" data-testid="mcp-form-skip-issuer" />
                                </label>
                                <label class="label"><span class="label-text-alt opacity-50">{{
                                    t('mcp.form.skipIssuerValidationHint') }}</span></label>
                            </div>
                        </div>
                    </template>

                    <!-- 高级参数（可选调优）：空 = 用服务端缺省；请求超时为顶层字段（两种传输通用），
                         其余随传输类型切换；所有非法值由前端提前拦（服务端仍是最终裁判） -->
                    <details class="rounded-lg border border-base-300 p-3 min-w-0 overflow-hidden" data-testid="mcp-form-advanced">
                        <summary class="cursor-pointer select-none text-sm font-medium flex items-center gap-1 opacity-80">
                            <AdjustmentsHorizontalIcon class="w-4 h-4 shrink-0" />
                            <span>{{ t('mcp.form.advanced') }}</span>
                        </summary>
                        <div class="mt-3 space-y-3 min-w-0">
                            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                                <div class="form-control w-full min-w-0">
                                    <label class="label"><span class="label-text">{{ t('mcp.form.requestTimeoutMs')
                                        }}<span class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                                    <input v-model="form.requestTimeoutMs" type="text" inputmode="numeric"
                                        class="input input-bordered w-full font-mono" placeholder="30000"
                                        data-testid="mcp-form-request-timeout" />
                                    <label v-if="formErrors.includes('requestTimeoutInvalid')" class="label">
                                        <span class="label-text-alt text-error leading-4 break-words">{{ t('mcp.form.requestTimeoutInvalid') }}</span>
                                    </label>
                                    <label v-else class="label"><span class="label-text-alt opacity-50 leading-4 break-words">{{
                                        t('mcp.form.requestTimeoutMsHint') }}</span></label>
                                </div>
                                <div class="form-control w-full min-w-0">
                                    <label class="label"><span class="label-text">{{ t('mcp.form.maxMessageBytes')
                                        }}<span class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                                    <input v-model="form.maxMessageBytes" type="text" inputmode="numeric"
                                        class="input input-bordered w-full font-mono" placeholder="1048576"
                                        data-testid="mcp-form-max-message-bytes" />
                                    <label v-if="formErrors.includes('maxMessageBytesInvalid')" class="label">
                                        <span class="label-text-alt text-error leading-4 break-words">{{ t('mcp.form.maxMessageBytesInvalid') }}</span>
                                    </label>
                                    <label v-else class="label"><span class="label-text-alt opacity-50 leading-4 break-words">{{
                                        t('mcp.form.maxMessageBytesHint') }}</span></label>
                                </div>
                            </div>

                            <template v-if="form.transportKind === 'stdio'">
                                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                                    <div class="form-control w-full min-w-0">
                                        <label class="label"><span class="label-text">{{ t('mcp.form.maxStderrBytes')
                                            }}<span class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                                        <input v-model="form.maxStderrBytes" type="text" inputmode="numeric"
                                            class="input input-bordered w-full font-mono" data-testid="mcp-form-max-stderr-bytes" />
                                        <label v-if="formErrors.includes('maxStderrBytesInvalid')" class="label">
                                            <span class="label-text-alt text-error leading-4 break-words">{{ t('mcp.form.maxStderrBytesInvalid') }}</span>
                                        </label>
                                        <label v-else class="label"><span class="label-text-alt opacity-50 leading-4 break-words">{{
                                            t('mcp.form.maxStderrBytesHint') }}</span></label>
                                    </div>
                                    <div class="form-control w-full min-w-0">
                                        <label class="label"><span class="label-text">{{ t('mcp.form.closeTimeoutMs')
                                            }}<span class="opacity-50">（{{ t('common.optional') }}）</span></span></label>
                                        <input v-model="form.closeTimeoutMs" type="text" inputmode="numeric"
                                            class="input input-bordered w-full font-mono" placeholder="2000"
                                            data-testid="mcp-form-close-timeout" />
                                        <label v-if="formErrors.includes('closeTimeoutInvalid')" class="label">
                                            <span class="label-text-alt text-error leading-4 break-words">{{ t('mcp.form.closeTimeoutInvalid') }}</span>
                                        </label>
                                        <label v-else class="label"><span class="label-text-alt opacity-50 leading-4 break-words">{{
                                            t('mcp.form.closeTimeoutMsHint') }}</span></label>
                                    </div>
                                </div>
                            </template>

                            <template v-else>
                                <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 items-start">
                                    <div class="form-control w-full min-w-0">
                                        <label class="label"><span class="label-text">{{
                                            t('mcp.form.reconnectInitialDelayMs') }}<span class="opacity-50">（{{
                                                t('common.optional') }}）</span></span></label>
                                        <input v-model="form.reconnectInitialDelayMs" type="text" inputmode="numeric"
                                            class="input input-bordered w-full font-mono" data-testid="mcp-form-reconnect-initial" />
                                    </div>
                                    <div class="form-control w-full min-w-0">
                                        <label class="label"><span class="label-text">{{
                                            t('mcp.form.reconnectMaxDelayMs') }}<span class="opacity-50">（{{
                                                t('common.optional') }}）</span></span></label>
                                        <input v-model="form.reconnectMaxDelayMs" type="text" inputmode="numeric"
                                            class="input input-bordered w-full font-mono" data-testid="mcp-form-reconnect-max-delay" />
                                    </div>
                                    <div class="form-control w-full min-w-0">
                                        <label class="label"><span class="label-text">{{
                                            t('mcp.form.reconnectMaxRetries') }}<span class="opacity-50">（{{
                                                t('common.optional') }}）</span></span></label>
                                        <input v-model="form.reconnectMaxRetries" type="text" inputmode="numeric"
                                            class="input input-bordered w-full font-mono" data-testid="mcp-form-reconnect-retries" />
                                    </div>
                                </div>
                                <label v-if="formErrors.includes('reconnectInvalid')" class="label -mt-2">
                                    <span class="label-text-alt text-error leading-4 break-words">{{ t('mcp.form.reconnectInvalid') }}</span>
                                </label>
                                <label v-else class="label -mt-2"><span class="label-text-alt opacity-50 leading-4 break-words">{{
                                    t('mcp.form.reconnectHint') }}</span></label>
                                <div class="form-control w-full">
                                    <label class="label cursor-pointer justify-start gap-3">
                                        <span class="label-text shrink-0">{{ t('mcp.form.openGetStream') }}</span>
                                        <input v-model="form.openGetStream" type="checkbox"
                                            class="toggle toggle-primary toggle-sm shrink-0" data-testid="mcp-form-open-get-stream" />
                                    </label>
                                    <label class="label pt-0"><span class="label-text-alt opacity-50 leading-4 break-words">{{
                                        t('mcp.form.openGetStreamHint') }}</span></label>
                                </div>
                            </template>
                        </div>
                    </details>

                    <div class="form-control w-full">
                        <label class="label cursor-pointer justify-start flex-wrap gap-x-3 gap-y-1">
                            <span class="label-text shrink-0">{{ t('mcp.allAgents') }}</span>
                            <input v-model="form.agentsAll" type="checkbox" class="toggle toggle-primary toggle-sm shrink-0" />
                            <span class="label-text-alt opacity-50 leading-4 break-words">{{ form.agentsAll ? t('mcp.agentsAllHint') : t('mcp.agentsPickHint')
                                }}</span>
                        </label>
                        <div v-if="!form.agentsAll" class="flex flex-wrap gap-2 mt-1">
                            <label v-for="a in agents" :key="a.id"
                                class="label cursor-pointer gap-2 rounded-full border px-3 py-2"
                                :class="form.agents.includes(a.id) ? 'border-primary bg-primary/10' : 'border-base-300'">
                                <input type="checkbox" class="checkbox checkbox-xs" :value="a.id"
                                    v-model="form.agents" />
                                <span class="label-text text-xs">{{ a.name || a.id }}</span>
                            </label>
                            <span v-if="agents.length === 0" class="text-xs opacity-60 self-center">
                                {{ t('mcp.form.agentsEmptyHint') }}
                            </span>
                        </div>
                        <label v-if="formErrors.includes('agentsRequired')" class="label">
                            <span class="label-text-alt text-error">{{ t('mcp.form.agentsError') }}</span>
                        </label>
                    </div>

                    <div class="form-control w-full">
                        <label class="label cursor-pointer justify-start gap-3">
                            <span class="label-text">{{ t('mcp.form.enabled') }}</span>
                            <input v-model="form.enabled" type="checkbox" class="toggle toggle-primary toggle-sm" />
                        </label>
                    </div>
                </div>

                <div class="modal-action">
                    <button class="btn" @click="closeEdit">{{ t('common.cancel') }}</button>
                    <button class="btn btn-primary" :disabled="saving" data-testid="mcp-form-submit" @click="submitForm">
                        <span v-if="saving" class="loading loading-spinner loading-xs"></span>
                        {{ t('common.save') }}
                    </button>
                </div>
            </div>
            <form method="dialog" class="modal-backdrop" @click="closeEdit">
                <button>close</button>
            </form>
        </dialog>

        <!-- 工具抽屉 -->
        <dialog v-if="toolsTarget !== null" class="modal modal-open" open data-testid="mcp-tools-modal"
            ref="toolsDialogRef" tabindex="-1" @keydown.esc.prevent="toolsTarget = null">
            <div class="modal-box w-full max-w-lg">
                <form method="dialog">
                    <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2" @click="toolsTarget = null">
                        <XMarkIcon class="w-4 h-4" />
                    </button>
                </form>
                <h3 class="font-bold text-lg mb-4 text-center">
                    {{ t('mcp.toolsOf', { name: toolsTarget?.displayName ?? '' }) }}
                </h3>
                <div v-if="toolsLoading" class="text-sm opacity-60">{{ t('common.loading') }}…</div>
                <div v-else-if="tools.length === 0" class="text-sm opacity-60 text-center py-4">
                    {{ toolsState === 'connected' ? t('mcp.noTools') : t('mcp.noToolsDisconnected') }}
                </div>
                <ul v-else class="space-y-2 max-h-[60vh] overflow-y-auto">
                    <li v-for="tool in tools" :key="tool.registeredName" class="border border-base-300 rounded-lg p-3">
                        <div class="font-mono text-sm break-all">{{ tool.registeredName }}</div>
                        <div v-if="tool.description" class="text-xs opacity-60 mt-1">{{ tool.description }}</div>
                    </li>
                </ul>
                <div class="modal-action">
                    <button class="btn" @click="toolsTarget = null">{{ t('common.close') }}</button>
                </div>
            </div>
            <form method="dialog" class="modal-backdrop" @click="toolsTarget = null">
                <button>close</button>
            </form>
        </dialog>

        <!-- 资源抽屉 -->
        <dialog v-if="resourcesTarget !== null" class="modal modal-open" open data-testid="mcp-resources-modal"
            ref="resourcesDialogRef" tabindex="-1" @keydown.esc.prevent="resourcesTarget = null">
            <div class="modal-box w-full max-w-lg">
                <form method="dialog">
                    <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2" @click="resourcesTarget = null">
                        <XMarkIcon class="w-4 h-4" />
                    </button>
                </form>
                <h3 class="font-bold text-lg mb-4 text-center">
                    {{ t('mcp.resourcesOf', { name: resourcesTarget?.displayName ?? '' }) }}
                </h3>
                <div v-if="resourcesLoading" class="text-sm opacity-60">{{ t('common.loading') }}…</div>
                <div v-else-if="resources.length === 0 && resourceTemplates.length === 0" class="text-sm opacity-60 text-center py-4">
                    {{ t('mcp.noResources') }}
                </div>
                <ul v-else class="space-y-2 max-h-[60vh] overflow-y-auto">
                    <li v-for="resource in resources" :key="resource.uri"
                        class="border border-base-300 rounded-lg p-3 space-y-2" :data-testid="`mcp-resource-${resource.uri}`">
                        <div class="flex items-center justify-between gap-2">
                            <div class="min-w-0 cursor-pointer" @click="toggleResourceContent(resource.uri)">
                                <div class="font-mono text-sm break-all">{{ resource.name || resource.uri }}</div>
                                <div v-if="resource.name" class="text-xs opacity-50 font-mono break-all">{{ resource.uri }}</div>
                                <div v-if="resource.mimeType" class="text-xs opacity-50">{{ resource.mimeType }}</div>
                            </div>
                            <button class="btn btn-ghost btn-xs shrink-0" :title="t('mcp.subscribe')"
                                :class="isSubscribed(resource.uri) ? 'text-success' : ''"
                                @click="toggleSubscribe(resource.uri)">
                                <span v-if="isSubscribed(resource.uri)">{{ t('mcp.subscribed') }}</span>
                                <span v-else>{{ t('mcp.subscribe') }}</span>
                            </button>
                        </div>
                        <pre v-if="resourceContents[resource.uri] !== undefined"
                            class="max-h-48 overflow-auto rounded bg-base-200/60 p-2 font-mono text-xs whitespace-pre-wrap break-all">{{ resourceContents[resource.uri] }}</pre>
                    </li>
                    <li v-if="resourceTemplates.length > 0" class="pt-2 text-xs opacity-60">{{ t('mcp.resourceTemplates') }}</li>
                    <li v-for="template in resourceTemplates" :key="template.uriTemplate"
                        class="border border-dashed border-base-300 rounded-lg p-3">
                        <div class="font-mono text-sm break-all">{{ template.name || template.uriTemplate }}</div>
                        <div class="text-xs opacity-50 font-mono break-all">{{ template.uriTemplate }}</div>
                        <div v-if="template.description" class="text-xs opacity-60 mt-1">{{ template.description }}</div>
                    </li>
                </ul>
                <div class="modal-action">
                    <button class="btn" @click="resourcesTarget = null">{{ t('common.close') }}</button>
                </div>
            </div>
            <form method="dialog" class="modal-backdrop" @click="resourcesTarget = null">
                <button>close</button>
            </form>
        </dialog>

        <!-- 提示抽屉 -->
        <dialog v-if="promptsTarget !== null" class="modal modal-open" open data-testid="mcp-prompts-modal"
            ref="promptsDialogRef" tabindex="-1" @keydown.esc.prevent="closePrompts">
            <div class="modal-box w-full max-w-lg">
                <form method="dialog">
                    <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2" @click="closePrompts">
                        <XMarkIcon class="w-4 h-4" />
                    </button>
                </form>
                <h3 class="font-bold text-lg mb-4 text-center">
                    {{ t('mcp.promptsOf', { name: promptsTarget?.displayName ?? '' }) }}
                </h3>
                <div v-if="promptsLoading" class="text-sm opacity-60">{{ t('common.loading') }}…</div>
                <div v-else-if="prompts.length === 0" class="text-sm opacity-60 text-center py-4">
                    {{ t('mcp.noPrompts') }}
                </div>
                <ul v-else class="space-y-2 max-h-[60vh] overflow-y-auto">
                    <li v-for="prompt in prompts" :key="prompt.name" class="border border-base-300 rounded-lg p-3 space-y-2"
                        :data-testid="`mcp-prompt-${prompt.name}`">
                        <div class="flex items-center justify-between gap-2">
                            <div class="min-w-0">
                                <div class="font-mono text-sm break-all">{{ prompt.name }}</div>
                                <div v-if="prompt.description" class="text-xs opacity-60 mt-0.5">{{ prompt.description }}</div>
                            </div>
                            <button class="btn btn-ghost btn-xs shrink-0" data-testid="mcp-prompt-get"
                                @click="getPromptInDrawer(prompt)">
                                {{ t('mcp.getPrompt') }}
                            </button>
                        </div>
                        <!-- 参数表单：按 prompt.arguments 声明展开；输入时经 completion/complete 拉候选（datalist） -->
                        <div v-if="prompt.arguments?.length" class="space-y-1">
                            <div v-for="arg in prompt.arguments" :key="arg.name" class="flex items-center gap-2">
                                <span class="text-xs opacity-70 w-20 sm:w-28 shrink-0 truncate" :title="arg.description">{{ arg.name }}</span>
                                <input v-model="promptArgInputs[prompt.name][arg.name]" type="text"
                                    class="input input-bordered input-sm flex-1 min-w-0 font-mono text-xs"
                                    :list="`mcp-completion-${prompt.name}-${arg.name}`"
                                    :placeholder="arg.description"
                                    @input="onPromptArgInput(prompt, arg.name)" />
                                <datalist :id="`mcp-completion-${prompt.name}-${arg.name}`">
                                    <option v-for="value in completionValues[`${prompt.name}/${arg.name}`] ?? []"
                                        :key="value" :value="value" />
                                </datalist>
                            </div>
                        </div>
                        <pre v-if="promptResults[prompt.name] !== undefined"
                            class="max-h-48 overflow-auto rounded bg-base-200/60 p-2 font-mono text-xs whitespace-pre-wrap break-all">{{ promptResults[prompt.name] }}</pre>
                    </li>
                </ul>
                <div class="modal-action">
                    <button class="btn" @click="closePrompts">{{ t('common.close') }}</button>
                </div>
            </div>
            <form method="dialog" class="modal-backdrop" @click="closePrompts">
                <button>close</button>
            </form>
        </dialog>
    </div>
</template>
