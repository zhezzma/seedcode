import { useUiSettingsStore } from "../stores/setting";
import { computed, reactive, shallowRef } from 'vue'

import { ApiError, apiGet, apiPost, apiDelete } from './api-client'
import { clearExtensionEventsForSession } from './extension-events'
import { clearSavedScrollPosition } from './useScrollManager'
import { useInputHistoryStore } from '../stores/inputHistory'
import type { SessionCategory } from './session-route-state'
import {
    mergeSessionToRouteState,
    moveSessionToRouteState,
    normalizeSessionRouteState,
    removeSessionFromExtensionBuckets,
    removeSessionFromResult,
    type SessionRouteState,
} from './session-route-state'
import { getExtensionViewsBySlot } from '../extensions/extension-registry'
import { isSafeApiEndpoint } from '../extensions/extension-guards'

import type { SessionCapabilities, SessionDeleteActionMeta } from '../extensions/types.ts'

// ==================== Types ====================
export const DEFAULT_SESSION_CAPABILITIES: SessionCapabilities = {
    branching: true,
    messageRewrite: true,
    steer: true,
    modelConfig: true,
    compaction: true,
    builtinCommands: true,
    workspace: true,
    imageAttachments: true,
    schedulable: true,
    rename: true,
    sessionInfo: true,
}

export function getSessionCapabilities(
    row: { capabilities?: Partial<SessionCapabilities> } | null | undefined,
): SessionCapabilities {
    if (!row?.capabilities) return DEFAULT_SESSION_CAPABILITIES
    return {
        branching: row.capabilities.branching !== false,
        messageRewrite: row.capabilities.messageRewrite ?? (row.capabilities.branching !== false),
        steer: row.capabilities.steer !== false,
        modelConfig: row.capabilities.modelConfig !== false,
        compaction: row.capabilities.compaction !== false,
        builtinCommands: row.capabilities.builtinCommands !== false,
        workspace: row.capabilities.workspace !== false,
        imageAttachments: row.capabilities.imageAttachments !== false,
        schedulable: row.capabilities.schedulable !== false,
        rename: row.capabilities.rename !== false,
        sessionInfo: row.capabilities.sessionInfo !== false,
    }
}

export function isSessionCommandAllowed(caps: SessionCapabilities, command: { source?: string; requiredCapability?: keyof SessionCapabilities }): boolean {
    if ((command.source === 'builtin' || command.source === 'extension') && !caps.builtinCommands) return false
    return !command.requiredCapability || caps[command.requiredCapability] === true
}

export interface SessionRow {
    replyEntryId?: number;
    readEntryId?: number;
    unread?: boolean;
    id: string
    agentId?: string
    agentName?: string
    created?: string
    cwd?: string
    /** 会话标题（永不为空——首条消息即占位标题，截断展示同旧 firstMessage 语义） */
    name?: string
    /** 标题是否已被正式设置（用户改名/AI 命名）；false = 占位标题，自动命名仍可触发 */
    titleSet?: boolean
    modelProvider?: string
    model?: string
    modified?: string
    path?: string
    thinkingLevel?: string
    sessionCategory?: SessionCategory
    /** Native session origin metadata, supplied by the server. */
    origin?: Readonly<Record<string, unknown>>
    /** 归属扩展 ID（由服务端 origin provider 声明，驱动扩展插槽按会话匹配） */
    ownerExtensionId?: string
    /** 归属扩展当前是否被全局或当前智能体禁用（由服务端 session-detail 统一计算） */
    ownerDisabled?: boolean
    /** 侧栏展示净化 SVG 图标（由服务端 session-detail 统一解析下发，零客户端图标名硬编码） */
    iconSvg?: string
    /** 侧栏分组显示名（由服务端 origin provider 声明） */
    groupLabel?: string
    /** 侧栏删除菜单文案与确认提示（由服务端 origin provider 声明） */
    deleteAction?: SessionDeleteActionMeta
    /** 会话能力矩阵（缺省全 true） */
    capabilities?: SessionCapabilities
    interactionMode?: 'task' | 'messaging'
    interactionModeEditable?: boolean
    archived?: boolean
    pinned?: boolean
    /** 软删（回收站桶标记；归档过再删的恢复后回归档桶，archived 独立保留） */
    deleted?: boolean
    /** 软删会话专属：被活会话 fork 链引用的次数（> 0 = 清空时会被保留） */
    referencedBy?: number
    /** 扩展声明从通用会话列表中隐藏（渠道绑定会话有专属视图） */
    hiddenFromListings?: boolean
}

/** A deliberate sidebar tap can acknowledge only the unread reply it displayed, once the selected history loads. */
export const explicitUnreadSelection = shallowRef<{ sessionId:string; entryId:number; gateway:string; routePath:string; expiresAt:number }>()

export interface SessionsResult {
    sessions: SessionRow[]
    total?: number
    page?: number
    pageSize?: number
}

// ==================== State ====================
export interface SessionsState {
    /** 普通会话（侧栏「对话」tab 数据源） */
    sessionsResult: SessionsResult | null
    /** 已归档会话（侧栏「归档」tab 数据源） */
    archivedSessionsResult: SessionsResult | null
    /** 回收站（侧栏「回收站」tab 数据源，软删会话） */
    deletedSessionsResult: SessionsResult | null
    /** 扩展声明式会话桶（sidebar-session-bucket，按 bucketKey 索引） */
    extensionBuckets: Record<string, SessionsResult | null>
    /** 脱离列表展示的会话（hiddenFromListings 或 ownerDisabled），仅用于当前打开详情/只读条渲染，不污染侧栏列表 */
    detachedSessions: Record<string, SessionRow>
}

const state = reactive<SessionsState>({
    sessionsResult: null,
    archivedSessionsResult: null,
    deletedSessionsResult: null,
    extensionBuckets: {},
    detachedSessions: {},
})

/** 从当前活跃扩展清单派生 category → bucketKey 映射（扩展热禁用后立即剔除，不留陈旧路由）。 */
const resolveCategoryBuckets = (): Record<string, string> => {
    const map: Record<string, string> = {}
    for (const v of getExtensionViewsBySlot('sidebar-session-bucket')) {
        if (v.mode === 'declarative' && v.category) {
            map[v.category] = `ext:${v.extensionId}:${v.id}`
        }
    }
    return map
}

// Session ID → SessionRow 的派生索引（同步 computed Map，消除异步 watch 延迟导致的刚 loadSessions 完读到陈旧项）
const sessionsIndex = computed(() => {
    const map = new Map<string, SessionRow>()
    state.sessionsResult?.sessions?.forEach(s => map.set(s.id, s))
    state.archivedSessionsResult?.sessions?.forEach(s => map.set(s.id, s))
    state.deletedSessionsResult?.sessions?.forEach(s => map.set(s.id, s))
    for (const bucket of Object.values(state.extensionBuckets)) {
        bucket?.sessions?.forEach(s => map.set(s.id, s))
    }
    for (const s of Object.values(state.detachedSessions)) {
        if (!map.has(s.id)) map.set(s.id, s)
    }
    return map
})

// ==================== Actions ====================

const upsertSessionByRouteState = (session: SessionRow, routeState?: SessionRouteState) => {
    const normalized = normalizeSessionRouteState(routeState ?? session)
    const nextSession = {
        ...session,
        ...normalized,
    }
    // merge（按 modified 定位插入）而非 move（置顶）：单查回填不得改变列表排序
    //（排序权威在服务端；点击会话/冷启动回填跳到最前是 bug，见回收站点击跳序）
    Object.assign(state, mergeSessionToRouteState(state, nextSession, normalized, resolveCategoryBuckets()))
}

const findSessionLocal = (id: string) => {
    return sessionsIndex.value.get(id)
}

const clearDetachedSessions = () => {
    state.detachedSessions = {}
}

// Only interactionMode is mutable across devices while list/detail requests are
// in flight. Retain the newest observation for that field in the current gateway.
type InteractionMode = NonNullable<SessionRow['interactionMode']>
let modeSequence = 0
let modeScope = { gateway: '', values: new Map<string, { sequence: number; mode: InteractionMode }>() }
const currentModeScope = () => {
    const settings = useUiSettingsStore()
    const gateway = [settings.activeGatewayId, settings.apiBaseUrl, settings.token].join('\0')
    if (modeScope.gateway !== gateway) modeScope = { gateway, values: new Map() }
    return modeScope
}
const beginModeObservation = () => ({ scope: currentModeScope(), sequence: ++modeSequence })
type ModeObservation = ReturnType<typeof beginModeObservation>

function reconcileMode(row: Pick<SessionRow, 'id' | 'interactionMode'>, observation: ModeObservation) {
    const previous = observation.scope.values.get(row.id)
    if (previous && previous.sequence > observation.sequence) {
        row.interactionMode = previous.mode
    } else if (row.interactionMode) {
        observation.scope.values.set(row.id, { sequence: observation.sequence, mode: row.interactionMode })
    }
}
function reconcileModes(result: SessionsResult, observation: ModeObservation) {
    for (const row of result.sessions ?? []) reconcileMode(row, observation)
}
const observeInteractionMode = (id: string, interactionMode: InteractionMode, observation = beginModeObservation()) => {
    if (observation.scope !== currentModeScope()) return
    const row = { id, interactionMode }
    reconcileMode(row, observation)
    updateSessionLocal(id, { interactionMode: row.interactionMode })
    return row.interactionMode
}
const changeInteractionMode = async (id: string, interactionMode: InteractionMode): Promise<void> => {
    const observation = beginModeObservation()
    const result = await apiPost<{ interactionMode: InteractionMode }>(
        `/api/chat/${encodeURIComponent(id)}/interaction-mode`, { interactionMode }, true,
    )
    const observed = observeInteractionMode(id, result.interactionMode, observation)
    // A later-started read may have reached the server before this write. In
    // that conflict, read current detail once rather than guessing execution order.
    if (observed && observed !== result.interactionMode) await refreshSessionInfoInPlace(id)
}

let sessionLoadSeq=0
const loadSessions = async (opts?: { silent?: boolean }) => {
    const seq=++sessionLoadSeq, observation=beginModeObservation()
    const result = await apiGet<SessionsResult>('/api/sessions', Boolean(opts?.silent))
    if(seq!==sessionLoadSeq||observation.scope!==currentModeScope())return
    const next = result || { sessions: [] }
    reconcileModes(next, observation)
    state.sessionsResult = next
    for (const s of next.sessions ?? []) {
        if (s.id in state.detachedSessions) {
            delete state.detachedSessions[s.id]
        }
    }
}

// 懒加载请求序号：本地桶搬迁时递增全部序号，防止晚到的懒加载旧响应覆写新状态
const bucketRequestIds = new Map<string, number>()
let archivedSessionsRequestId = 0
let deletedSessionsRequestId = 0

const invalidateLazyBucketRequests = () => {
    archivedSessionsRequestId++
    deletedSessionsRequestId++
    for (const key of [...bucketRequestIds.keys()]) {
        bucketRequestIds.set(key, (bucketRequestIds.get(key) ?? 0) + 1)
    }
}

/** 裁剪已禁用/切网关失效的扩展会话桶，避免陈旧桶会话残留在 sessionsIndex / findSessionLocal 中。 */
const pruneExtensionBuckets = (activeBucketKeys: Set<string>) => {
    let changed = false
    const nextBuckets: Record<string, SessionsResult | null> = {}
    for (const [k, v] of Object.entries(state.extensionBuckets)) {
        if (activeBucketKeys.has(k)) {
            nextBuckets[k] = v
        } else {
            bucketRequestIds.delete(k)
            changed = true
        }
    }
    if (changed) {
        state.extensionBuckets = nextBuckets
    }
}

/** 通用声明式会话桶加载器（供 sidebar-session-bucket 插槽使用，endpoint 由服务端扩展 manifest 声明） */
const loadExtensionBucketSessions = async (
    bucketKey: string,
    endpoint: string,
    page = 1,
    pageSize = 50,
    opts?: { silent?: boolean },
): Promise<SessionsResult | null> => {
    if (!isSafeApiEndpoint(endpoint)) {
        console.warn('[useSessionsState] Rejected unsafe extension bucket endpoint:', bucketKey, endpoint)
        return null
    }
    const requestId = (bucketRequestIds.get(bucketKey) ?? 0) + 1
    bucketRequestIds.set(bucketKey, requestId)
    const observation = beginModeObservation()
    try {
        const sep = endpoint.includes('?') ? '&' : '?'
        const result = await apiGet<SessionsResult>(
            `${endpoint}${sep}page=${page}&pageSize=${pageSize}`,
            Boolean(opts?.silent),
        )
        if (observation.scope !== currentModeScope()) return { sessions: [] }
        if (bucketRequestIds.get(bucketKey) !== requestId) return result || { sessions: [] }
        // 若在途期间该扩展桶被热禁用，放弃写回陈旧数据
        const isActiveBucket = getExtensionViewsBySlot('sidebar-session-bucket').some(
            (v) => v.mode === 'declarative' && `ext:${v.extensionId}:${v.id}` === bucketKey,
        )
        if (!isActiveBucket) return { sessions: [] }
        const normalized = result || { sessions: [] }
        reconcileModes(normalized, observation)
        state.extensionBuckets = { ...state.extensionBuckets, [bucketKey]: normalized }
        return normalized
    } catch (error) {
        console.error('Failed to load extension bucket sessions:', bucketKey, error)
        return null
    }
}

const loadArchivedSessions = async (page = 1, pageSize = 50): Promise<SessionsResult | null> => {
    const requestId = ++archivedSessionsRequestId, observation = beginModeObservation()
    try {
        const result = await apiGet<SessionsResult>(`/api/sessions/archived?page=${page}&pageSize=${pageSize}`)
        if (observation.scope !== currentModeScope()) return { sessions: [] }
        if (requestId !== archivedSessionsRequestId) return result || { sessions: [] }
        const next = result || { sessions: [] }
        reconcileModes(next, observation)
        state.archivedSessionsResult = next
        return next
    } catch (error) {
        console.error('Failed to load archived sessions', error)
        return null
    }
}

const loadDeletedSessions = async (page = 1, pageSize = 50): Promise<SessionsResult | null> => {
    const requestId = ++deletedSessionsRequestId, observation = beginModeObservation()
    try {
        const result = await apiGet<SessionsResult>(`/api/sessions/deleted?page=${page}&pageSize=${pageSize}`)
        if (observation.scope !== currentModeScope()) return { sessions: [] }
        if (requestId !== deletedSessionsRequestId) return result || { sessions: [] }
        const next = result || { sessions: [] }
        reconcileModes(next, observation)
        state.deletedSessionsResult = next
        return next
    } catch (error) {
        console.error('Failed to load deleted sessions', error)
        return null
    }
}

const patchSession = async (key: string, patch: { label?: string | null }) => {
    try {
        await apiPost(`/api/sessions/${encodeURIComponent(key)}/name`, { name: patch.label })
        const found = findSessionLocal(key)
        if (found) {
            found.name = patch.label || undefined
            // 后端 /name 走 renameSession→setName 置位 titleSet，本地同步置位；
            // 否则下条消息的自动命名守卫（!titleSet）通过，覆盖用户手动名
            found.titleSet = true
        }
    } catch (error) {
        console.error('Failed to rename session', error)
        throw error
    }
}

/**
 * 仅更新本地 session 数据，不发送 API 请求。
 * 用于后端已持久化的场景（如 /name 命令回调），只需同步前端响应式状态。
 */
const updateSessionLocal = (key: string, patch: Partial<SessionRow>) => {
    const found = findSessionLocal(key)
    if (found) {
        Object.assign(found, patch)
    }
}

/** 自动命名触发（守卫 !titleSet）。标题源在服务端：generate-title 接口自行
 *  从转录取首条 user 消息全文（= 创建时 firstMessage 原文，占位标题只存前
 *  100 字符不可用），客户端不传文本；转录无 user 消息时服务端 400，失败
 *  回滚下条消息可重试（等首条消息落地后成功）。 */
const triggerSessionRename = async (targetKey: string) => {
    const target = findSessionLocal(targetKey)
    // 守卫 + 乐观置位同步完成（首次 await 之前）：rename 在途（标题 LLM 调用耗时
    // 数秒）时，后续消息的守卫读到 true 不再重复触发；失败回滚，下条消息可重试
    if (!target || target.titleSet) return
    target.titleSet = true
    try {
        const result = await apiPost<{ sessionId: string; name: string }>(
            `/api/sessions/${encodeURIComponent(targetKey)}/generate-title`,
            undefined,
            // 预期失败路径（服务端 400：转录尚未落库的竞态 / 空会话）不弹全局
            // toast，由本地回滚自处，下条消息重试
            true,
        )
        const name = result?.name
        if (name && target) {
            target.name = name
        }
    } catch (e) {
        target.titleSet = false
        console.warn('Failed to auto-rename session', e)
    }
}

const archiveSession = async (id: string) => {
    await apiPost(`/api/sessions/${encodeURIComponent(id)}/archive`)
    invalidateLazyBucketRequests()

    const known = findSessionLocal(id)
    if (known) {
        const archivedSession = {
            ...known,
            // 服务端归档时会同步移除置顶，本地状态保持一致
            pinned: false,
            ...normalizeSessionRouteState({
                sessionCategory: known.sessionCategory,
                archived: true,
            }),
        }
        Object.assign(state, moveSessionToRouteState(state, archivedSession, archivedSession, resolveCategoryBuckets()))
    } else {
        state.sessionsResult = removeSessionFromResult(state.sessionsResult, id)
        state.extensionBuckets = removeSessionFromExtensionBuckets(state.extensionBuckets, id)
        state.archivedSessionsResult = removeSessionFromResult(state.archivedSessionsResult, id)
    }

    return { archived: true }
}

const unarchiveSession = async (id: string) => {
    await apiPost(`/api/sessions/${encodeURIComponent(id)}/unarchive`)
    invalidateLazyBucketRequests()

    const known = findSessionLocal(id)
    if (known) {
        const restoredSession = {
            ...known,
            ...normalizeSessionRouteState({
                sessionCategory: known.sessionCategory,
                archived: false,
            }),
        }
        Object.assign(state, moveSessionToRouteState(state, restoredSession, restoredSession, resolveCategoryBuckets()))
    } else {
        state.sessionsResult = removeSessionFromResult(state.sessionsResult, id)
        state.extensionBuckets = removeSessionFromExtensionBuckets(state.extensionBuckets, id)
        state.archivedSessionsResult = removeSessionFromResult(state.archivedSessionsResult, id)
    }

    return { archived: false }
}

const pinSession = async (id: string) => {
    await apiPost(`/api/sessions/${encodeURIComponent(id)}/pin`)
    // 置顶改变列表排序，重新拉取服务端排好序的列表（群行同桶同源）
    await loadSessions()
}

const unpinSession = async (id: string) => {
    await apiPost(`/api/sessions/${encodeURIComponent(id)}/unpin`)
    await loadSessions()
}

/** 软删本地搬迁：行搬进回收站桶（分类/归档字段原样保留，恢复回原桶）。
 *  deleteSession（普通删除）与 deleteTeamGroup（解散群）共用——行为对齐
 *  普通删除（含输入历史清理）。 */
const relocateSessionToTrashLocal = (key: string) => {
    invalidateLazyBucketRequests()
    const known = findSessionLocal(key)
    if (known) {
        const deletedSession = {
            ...known,
            ...normalizeSessionRouteState({
                sessionCategory: known.sessionCategory,
                archived: known.archived,
                deleted: true,
            }),
        }
        Object.assign(state, moveSessionToRouteState(state, deletedSession, deletedSession, resolveCategoryBuckets()))
    } else {
        state.sessionsResult = removeSessionFromResult(state.sessionsResult, key)
        state.extensionBuckets = removeSessionFromExtensionBuckets(state.extensionBuckets, key)
        state.archivedSessionsResult = removeSessionFromResult(state.archivedSessionsResult, key)
        state.deletedSessionsResult = removeSessionFromResult(state.deletedSessionsResult, key)
    }
    useInputHistoryStore().removeSessionHistory(key)
}

/**
 * 会话内存缓存驱逐钩子：由 useChatState 模块初始化时注入 evictSessionCache，
 * 以及 useChatInput 注入 cancelPendingDraftFor，
 * 避免 useSessionsState → useChatState / useChatInput → useSessionsState 的模块循环初始化环。
 */
let sessionCacheEvictor: ((key: string) => void) | null = null
let pendingDraftCanceler: ((key: string) => void) | null = null

export const registerSessionCacheEvictor = (evictor: (key: string) => void): void => {
    sessionCacheEvictor = evictor
}

export const registerPendingDraftCanceler = (canceler: (key: string) => void): void => {
    pendingDraftCanceler = canceler
}

const cleanupDeletedSessionCaches = (key: string): void => {
    pendingDraftCanceler?.(key)
    sessionCacheEvictor?.(key)
    clearSavedScrollPosition(key)
    clearExtensionEventsForSession(key)
}

const deleteSession = async (key: string) => {
    await apiDelete(`/api/sessions/${encodeURIComponent(key)}`)
    // 本地搬进回收站桶（服务端为软删，会话可恢复；归档/任务分类字段原样保留）
    relocateSessionToTrashLocal(key)
    cleanupDeletedSessionCaches(key)
    // 排队队列随服务端账本生命周期（abort/会话替换时已清），本地无持久化，无需额外清理
    return { deleted: true }
}

/** 恢复软删会话：本地从回收站桶搬回原桶（archived 独立字段决定回归对话/归档桶） */
const restoreSession = async (id: string) => {
    await apiPost(`/api/sessions/${encodeURIComponent(id)}/restore`)
    invalidateLazyBucketRequests()

    const known = findSessionLocal(id)
    if (known) {
        const restoredSession = {
            ...known,
            ...normalizeSessionRouteState({
                sessionCategory: known.sessionCategory,
                archived: known.archived,
                deleted: false,
            }),
        }
        Object.assign(state, moveSessionToRouteState(state, restoredSession, restoredSession, resolveCategoryBuckets()))
    } else {
        state.deletedSessionsResult = removeSessionFromResult(state.deletedSessionsResult, id)
    }

    return { restored: true }
}

/** 清空回收站：物理清理全部软删会话。返回逐 agent 报告（skipped busy 等）。
 *  被跳过 agent（busy）的软删会话仍在服务端——拉取后以服务端为准，不清空桶。 */
const purgeDeleted = async (): Promise<PurgeResult[]> => {
    const prevDeletedIds = (state.deletedSessionsResult?.sessions ?? []).map(s => s.id)
    const result = await apiPost<{ results: PurgeResult[] }>('/api/sessions/purge', {})
    await loadDeletedSessions()
    const remainingIds = new Set((state.deletedSessionsResult?.sessions ?? []).map(s => s.id))
    for (const id of prevDeletedIds) {
        if (!remainingIds.has(id)) {
            cleanupDeletedSessionCaches(id)
        }
    }
    return result?.results || []
}

export interface PurgeResult {
    agentId: string
    dryRun?: boolean
    skipped?: 'busy' | 'no-database' | 'schema-version'
    detail?: string
    deletedConversations: number
    deletedEntries?: number
    deletedTasks?: number
    deletedSubmissions?: number
    deletedDocuments?: number
}

const commitNewSession = async (agentId: string, inputText?: string): Promise<string> => {
    const body = inputText ? { firstMessage: inputText } : undefined
    const session = await apiPost<SessionRow>(`/api/sessions/${agentId}`, body)
    upsertSessionByRouteState(session)
    return session.id
}

const fetchSessionInfo = async (id: string, silent = false) => {
    const observation = beginModeObservation()
    const row = await apiGet<SessionRow>(`/api/sessions/${encodeURIComponent(id)}/info`, silent)
    if (!row || observation.scope !== currentModeScope()) return undefined
    reconcileMode(row, observation)
    return row
}

/** 静默就地刷新会话信息（archived / deleted / extensionBuckets 就地合并并清 detached 缓存；其余未在主列表中的会话写入 detachedSessions；404 时清除 detached 缓存）。 */
const refreshSessionInfoInPlace = async (id: string): Promise<void> => {
    try {
        const info = await fetchSessionInfo(id, true)
        if (!info) return
        // 在 await 返回后实时查找当前列表行，避免并发重载桶后将字段写到过期对象上
        const archivedHit = state.archivedSessionsResult?.sessions?.find((s) => s.id === id)
        const deletedHit = state.deletedSessionsResult?.sessions?.find((s) => s.id === id)
        let extHit: SessionRow | undefined
        for (const bucket of Object.values(state.extensionBuckets)) {
            const found = bucket?.sessions?.find((s) => s.id === id)
            if (found) {
                extHit = found
                break
            }
        }
        if (archivedHit || deletedHit || extHit) {
            if (archivedHit) Object.assign(archivedHit, info)
            if (deletedHit) Object.assign(deletedHit, info)
            if (extHit) Object.assign(extHit, info)
            delete state.detachedSessions[id]
        } else if (state.sessionsResult?.sessions?.some((s) => s.id === id)) {
            updateSessionLocal(id, { interactionMode: info.interactionMode, interactionModeEditable: info.interactionModeEditable })
            delete state.detachedSessions[id]
        } else {
            state.detachedSessions[id] = info
        }
    } catch (error: unknown) {
        if (error instanceof ApiError && error.code === 404) {
            delete state.detachedSessions[id]
        }
    }
}

const getSessionById = async (
    id: string,
    options?: { forceRefresh?: boolean; throwOnError?: boolean },
): Promise<SessionRow | undefined> => {
    // forceRefresh 绕过本地缓存，直接向后端确认 session 是否还存在（用于前台恢复场景）
    const cached = options?.forceRefresh ? undefined : sessionsIndex.value.get(id)
    if (cached) return cached

    try {
        const session = await fetchSessionInfo(id)
        if (!session) return undefined

        if (session.hiddenFromListings || session.ownerDisabled) {
            state.detachedSessions[session.id] = session
        } else {
            delete state.detachedSessions[session.id]
            upsertSessionByRouteState(session)
        }
        return sessionsIndex.value.get(id) || session
    } catch (error: unknown) {
        if (options?.throwOnError) {
            throw error
        }
        if (error instanceof ApiError && error.code === 404) {
            return undefined
        }
        console.warn('Failed to fetch session by id', id, error)
        return undefined
    }
}

const refreshReadLists=async()=>{
    await loadSessions({silent:true})
    if(state.archivedSessionsResult)await loadArchivedSessions()
    for(const view of getExtensionViewsBySlot('sidebar-session-bucket')){
        if(view.mode==='declarative'&&view.endpoint){
            const key=`ext:${view.extensionId}:${view.id}`
            if(key in state.extensionBuckets)await loadExtensionBucketSessions(key,view.endpoint)
        }
    }
}
const _sessionsState = Object.assign(state, {
    loadSessions,
    refreshReadLists,
    loadExtensionBucketSessions,
    pruneExtensionBuckets,
    loadArchivedSessions,
    loadDeletedSessions,
    patchSession,
    updateSessionLocal,
    observeInteractionMode,
    changeInteractionMode,
    archiveSession,
    unarchiveSession,
    pinSession,
    unpinSession,
    deleteSession,
    restoreSession,
    purgeDeleted,
    findSessionLocal,
    commitNewSession,
    triggerSessionRename,
    getSessionById,
    refreshSessionInfoInPlace,
    clearDetachedSessions,
})

export function useSessionsState() {
    return _sessionsState
}
