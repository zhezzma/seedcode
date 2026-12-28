import { reactive, shallowRef, computed, markRaw, type ComputedRef } from 'vue'

import { SessionRow, getSessionCapabilities, useSessionsState, registerSessionCacheEvictor } from './useSessionsState'
import { apiGet, apiPost, apiDelete } from './api-client'
import { startChatSSE, attachSessionSSE, startRetrySSE, startEditSSE, type ChatPromptBody, type SSEConnection, type SSEEventHandler } from './sse-client'
import { AgentInfo, useAgentsState } from './useAgentsState'
import { applyAttachMessageState, getLastMessageEntryId, markActiveStreamBlock, markContentIndex, markLiveStreamBlock, replayPartialBlocks, remountLocalReceipts, shouldAttachSession } from '../utils/chat-attach'
import {
    buildPromptAttachmentRefs,
    buildPromptImageBlocks,
} from '../utils/prompt-images'
import {
    buildAttachmentMarkerLine,
    isSendableImageAttachment,
} from '../utils/attachment-markers'
import { buildEditEchoSignature, buildOptimisticUserContent } from '../utils/edit-message'
import { blocksTextSignature, hasAssistantTextContent, hasAssistantToolCalls, solidifyAssistantContent } from '../utils/chat-solidify'
import { findToolBlockInMessages } from '../utils/tool-event-target'
import { useToast } from './useToast'
import { createRuntimeId } from '../utils/runtime-id.ts'
import { emitExtensionEvent, isExtensionEvent } from './extension-events'
import { onServerMessage } from './notify-server-connection'
import { i18n } from '../i18n'
import {
    applyQueueSnapshot,
    buildUserEchoKey,
    consumeQueueHead,
    consumeInFlightSend,
    extractUserImageCount,
    extractUserText,
    type ServerQueueEntry,
} from '../utils/pending-queue'
import { navigateTo } from '../utils/navigation-bridge'
import type {
    ChatAttachment,
    EditMessageIdentity,
    EditMessageSubmission,
    ChatMessage,
    ChatSessionData,
    LiveToolPatch,
    LocalReceipt,
    MessagingPostBody,
    MessagingQueueState,
    MessagingReceipt,
    MessagingSnapshot,
    PendingItem,
    PendingSendMode,
    PromptImageBlock,
    SessionTreeEntry,
} from '../types/chat'
import {
    addMessagingLocalItem,
    applyMessagingReceipt,
    applyMessagingSnapshot,
    buildMessagingDisplayText,
    createMessagingQueueState,
    dismissMessagingLocalItem,
    failMessagingLocalItem,
    messagingMessagesPaths,
    retryMessagingLocalItem,
} from '../utils/messaging-queue'

// ==================== Types ====================

export interface ChatState {
    sessionKey: string
    sessionsMap: Map<string, ChatSessionData>
    // 当前会话信息不再缓存行对象：同一 session 在列表桶与历史快照里可能存在多个
    // 行实例（列表刷新/upsert 会换新对象），缓存实例会让标签写入与读取源分叉。
    // currentSession 由 currentSession computed 按 sessionKey 实时从列表行推导（见 _methods）。
    // 当前选中的 Agent ID（新会话场景下由 UI 下拉菜单驱动）
    agentsSelectedId: string
}

// Per-session SSE connections
const sseConnections = new Map<string, SSEConnection>()

const state = reactive<ChatState>({
    sessionKey: '',
    sessionsMap: new Map<string, ChatSessionData>(),
    agentsSelectedId: '',
})

// ==================== Helpers ====================

function generateUUID(): string {
    return createRuntimeId('chat')
}

/** 标记大载荷对象（toolResult / toolDetails / arguments）为非响应式原始值，
 *  避免写入 chatStream / liveToolPatches 后被 Vue 深层 Proxy 递归包裹。 */
function markRawPayload<T>(value: T): T {
    return value !== null && typeof value === 'object' ? markRaw(value as object) as T : value
}

// ── 高频 text_delta / thinking_delta 单帧 rAF 合帧缓冲 ────────────────────────
// 浏览器环境下把同一渲染帧内到达的多个 delta 合并后在 rAF 统一写入 chatStream，
// 降低 processedMessages / MarkdownRenderer / 滚动对齐的重算频次；
// 任何非 delta 事件到达前同步 flush，保证严格事件时序；无 rAF 环境（如 Node 单测）直接同步落盘。
interface QueuedDelta {
    type: 'text' | 'thinking'
    delta: string
    contentIndex: number
}

interface SessionDeltaBuffer {
    items: QueuedDelta[]
    rafId: number | null
}

const deltaBuffers = new Map<string, SessionDeltaBuffer>()

function applySingleDelta(stream: any[], item: QueuedDelta): void {
    const contentKey = item.type
    let targetBlock = stream.find((b: any) => b._ci === item.contentIndex && b.type === item.type)
    if (!targetBlock) {
        targetBlock = { type: item.type, [contentKey]: item.delta }
        markContentIndex(targetBlock, item.contentIndex)
        stream.push(targetBlock)
    } else {
        targetBlock[contentKey] = (targetBlock[contentKey] || '') + item.delta
    }
    // 标记当前增长块（唯一）：展示层据此判定「该思考块仍在增长」,
    // 走纯文本直播而非 markdown 全量重渲（见 chat-attach.markLiveStreamBlock）
    markLiveStreamBlock(stream, targetBlock)
    // 活跃块单标记（覆盖式转移）：三点动画的「正在思考/输出」判定信号，
    // 见 chat-attach.markActiveStreamBlock——正文 delta 到达即把标记从
    // 思考块移走，思考三点随思考结束消失，不等 message_end
    markActiveStreamBlock(stream, targetBlock)
}

function flushDeltaBuffer(targetKey: string): void {
    const buf = deltaBuffers.get(targetKey)
    if (!buf) return
    if (buf.rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(buf.rafId)
    }
    deltaBuffers.delete(targetKey)
    if (buf.items.length === 0) return
    const sd = state.sessionsMap.get(targetKey)
    if (!sd) return
    if (!sd.chatStream) sd.chatStream = []
    const stream = sd.chatStream as any[]
    for (const item of buf.items) {
        applySingleDelta(stream, item)
    }
}

function clearDeltaBuffer(targetKey?: string): void {
    if (!targetKey) return
    const buf = deltaBuffers.get(targetKey)
    if (!buf) return
    if (buf.rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(buf.rafId)
    }
    deltaBuffers.delete(targetKey)
}

function enqueueDelta(targetKey: string, item: QueuedDelta): void {
    if (typeof requestAnimationFrame !== 'function') {
        const sd = getSessionData(targetKey)
        if (!sd.chatStream) sd.chatStream = []
        applySingleDelta(sd.chatStream as any[], item)
        return
    }
    let buf = deltaBuffers.get(targetKey)
    if (!buf) {
        buf = { items: [], rafId: null }
        deltaBuffers.set(targetKey, buf)
    }
    const last = buf.items[buf.items.length - 1]
    if (last && last.type === item.type && last.contentIndex === item.contentIndex) {
        last.delta += item.delta
    } else {
        buf.items.push(item)
    }
    if (buf.rafId === null) {
        buf.rafId = requestAnimationFrame(() => {
            flushDeltaBuffer(targetKey)
        })
    }
}

/** 重置会话的流状态（chatSending / chatRunId / chatStream / compacting / liveToolPatches） */
function resetStreamState(sd: ChatSessionData) {
    sd.chatSending = false
    sd.chatRunId = null
    sd.chatStream = null
    sd.liveToolPatches = {}
    // 压缩状态跟随 SSE 生命周期兑底清理：正常由 compaction_end 驱动，
    // 连接收尾/中断时事件可能缺失，残留会让压缩指示器永久亮着
    sd.compacting = false
    // 在途发送登记随 run 生命周期兑底清零：done/error/abort 后其回显要么已处理
    // 要么永不到来，残留会压制后续同文本 drain 回显的合法补齐（消息隐身至 done）
    sd.inFlightSendTexts = []
    sd.inFlightEditEcho = undefined
}

/** 绑定 SSE 连接的生命周期清理：done / catch 时统一重置状态并移除连接。
 *  cleanup 必须做身份校验：retry/edit/compact 是先 abort 旧流再绑新流，
 *  旧流的 done 在微任务里兑现时新流可能已完成绑定，若无校验会把新 run 的
 *  状态清零、并把新连接从 sseConnections 误删（导致连接配额耗尽问题复发）。 */
function bindSSELifecycle(sse: SSEConnection, targetKey: string) {
    sseConnections.set(targetKey, sse)
    const cleanup = () => {
        if (sseConnections.get(targetKey) !== sse) return
        clearDeltaBuffer(targetKey)
        const sd = state.sessionsMap.get(targetKey)
        if (sd) resetStreamState(sd)
        sseConnections.delete(targetKey)
        evictInactiveSessionsIfNeeded()
    }
    sse.done.then(cleanup).catch(cleanup)
}

/** 切走会话时断开该会话的本地 SSE 连接（attach / chat / retry / edit 流共用一个 Map）。
 *  背景：浏览器 HTTP/1.1 对同一 host 的并发连接上限为 6 条，此前切走会话不 abort，
 *  每个运行中的 session 长期占用一条连接，≥5 个运行中会话即耗尽配额，导致后续所有
 *  请求全局排队（Stalled），只有刷新页面才恢复。断开后客户端任意时刻只持有当前会话
 *  的 1~2 条连接，与运行中 session 数量解耦。
 *  语义：只断本地流，不请求服务端停止——服务端 run 继续跑完，切回时
 *  attachToSessionIfNeeded 以 afterEntryId 增量重放 + partialText 追平 UI。 */
function abortSessionSSE(targetKey: string) {
    clearDeltaBuffer(targetKey)
    const sse = sseConnections.get(targetKey)
    if (sse) {
        sse.abort()
        sseConnections.delete(targetKey)
        const sd = state.sessionsMap.get(targetKey)
        if (sd) resetStreamState(sd)
    }
}

// 各 session 最近一次完整历史加载（loadChatHistory 成功拉到 /messages）的时间。
// attach 对空闲会话立即回 message_state -> done，若历史刚全量加载过（间隔仅一个
// RTT），done 分支的消息/树重拉与这次加载完全重复，可据此跳过（见
// attachToSessionIfNeeded 的 skipSettledRefresh）。时间上远于窗口的 done、或 attach
// 期间见过流活动的真实流 done 不受影响。
// 用 performance.now()（单调时钟）：Date.now() 会被 NTP 回拨/休眠恢复拉长窗口，
// 危险方向是「非新鲜被误判为新鲜」，跳过本该追平离开期间变化的刷新。
const historyLoadedAt = new Map<string, number>()
const HISTORY_LOAD_FRESH_MS = 1500

function isHistoryLoadFresh(targetKey: string): boolean {
    const loadedAt = historyLoadedAt.get(targetKey)
    return loadedAt !== undefined && performance.now() - loadedAt < HISTORY_LOAD_FRESH_MS
}

// 导出供跨 composable 复用（扩展面板提交后服务端 steer 续跑 run 的流附着入口）。
// 语义：已有活跃 SSE 时跳过（shouldAttachSession）；且只为「当前会话」建流。
// 非当前会话不得建 attach（2026-11 状态条丢失 bug 根因）：attach 快照线只在
// 建流时发一次（服务端 chat.ts collect 一遍扩展现态），而切换会话的 watch 会
// 重置各扩展状态栏视图。若给非当前会话建流（WS 报告触发
// refreshSettledMessages、快速切换时 loadChatHistory 晚到调用），其快照被
// 键守卫拒收，连接却留在 sseConnections 占坑——切回时本函数命中注册表跳过
// 重挂，快照永不再来，三条 bar 全部丢失（直到下一次推送/再切一轮/刷新）。
// 守卫后非当前会话的消息照常静默重拉，切回时由此处正常 attach 拿全量快照。
export function attachToSessionIfNeeded(targetKey: string) {
    if (targetKey !== state.sessionKey) {
        return
    }
    if (!shouldAttachSession(sseConnections.has(targetKey))) {
        return
    }

    const sessionData = getSessionData(targetKey)
    const afterEntryId = getLastMessageEntryId(sessionData.chatMessages)
    // 是否见过流中信号：见过则后续 done 是真实流结束，必须全量刷新，不可跳过
    let attachSawStreaming = false
    // 是否已收到服务端权威 message_state（含全量 messages 或增量 deltaMessages，含空数组）：
    // 空闲缓存会话切回时据此确认消息列表已权威对齐，done 不再重复拉取 /messages 瀑布
    let attachHasAuthoritativeMessages = false
    // 权威 message_state 是否带来了消息变更（全量替换非空或增量非空）：用于决定跳过 /messages 时是否按需刷新 /entries
    let attachMessagesChanged = false
    const sse = attachSessionSSE(
        targetKey,
        (event) => {
            if (event.event === 'message_state') {
                clearDeltaBuffer(targetKey)
                const currentSessionData = getSessionData(targetKey)
                const msgState = event.data || {}
                const hasFullMessages = Array.isArray(msgState.messages)
                const hasDeltaMessages = Array.isArray(msgState.deltaMessages)
                if (hasFullMessages || hasDeltaMessages) {
                    attachHasAuthoritativeMessages = true
                    if (
                        (hasFullMessages && (msgState.messages.length > 0 || currentSessionData.chatMessages.length > 0))
                        || (hasDeltaMessages && msgState.deltaMessages.length > 0)
                    ) {
                        attachMessagesChanged = true
                    }
                }
                applyAttachMessageState(currentSessionData, msgState)
                // attach 快照携带服务端权威排队队列：刷新/切会话后与消息同帧恢复

                if (msgState.isStreaming || msgState.compacting) {
                    attachSawStreaming = true
                    currentSessionData.chatRunId = currentSessionData.chatRunId || generateUUID()
                }
                return
            }

            // 扩展事件（ext. 前缀契约，见 ./extension-events）：转发 extension-events 总线，不计入
            // 流活动证据（不影响空闲 done 的跳过判定——扩展状态推送不是 run 活动）。
            // 判别不依赖核心事件清单——服务端新增核心事件无需改本文件
            if (isExtensionEvent(event.event)) {
                emitExtensionEvent(event.event, event.data, targetKey)
                return
            }

            // 加固：message_state 之外的任何事件（delta/start/end/error 等）都是
            // 真实流活动的证据——快照说空闲但随后来了流事件，说明 attach 落在了
            // 运行间隙，其 done 必须刷新，不可按空闲 done 跳过
            if (event.event !== 'done') {
                attachSawStreaming = true
            }

            // 空闲 attach 的 done：
            // 1) 刚完成 loadChatHistory / abortChat（historyFresh）：/messages + /entries 刚刚落地，整体跳过；
            // 2) 缓存会话切回且已收到服务端权威 message_state（含全量或 deltaMessages）：消息已权威对齐，
            //    跳过冗余 /messages，仅在收到消息变更或缺失 sessionTree 时按需补拉 /entries。
            // 真实流 done（见过 streaming）与未收到权威 message_state 的降级路径不跳过，走完整 refreshSettledMessages。
            const historyFresh = isHistoryLoadFresh(targetKey)
            const caps = getSessionCapabilities(useSessionsState().findSessionLocal(targetKey))
            const missingRewriteIdentity = !caps.branching && caps.messageRewrite && getSessionData(targetKey).settledLeafId === undefined
            const skipSettledRefresh = event.event === 'done' && !attachSawStreaming
                && !missingRewriteIdentity && (historyFresh || attachHasAuthoritativeMessages)
            handleSSEEvent(event.event, event.data, targetKey, { skipSettledRefresh })
            if (skipSettledRefresh && !historyFresh) {
                const sd = state.sessionsMap.get(targetKey)
                const sessionRow = useSessionsState().findSessionLocal(targetKey)
                const supportsBranching = !sessionRow || getSessionCapabilities(sessionRow).branching
                if (sd && supportsBranching && (attachMessagesChanged || (sd.sessionTree === null && !sd.sessionTreeUnavailable))) {
                    fetchSessionTree(targetKey)
                }
            }
        },
        () => {
            clearDeltaBuffer(targetKey)
            resetStreamState(sessionData)
        },
        { afterEntryId }
    )

    bindSSELifecycle(sse, targetKey)
}

/** 尾部向前扫最后一条带 entryId 的 durable 消息（!! 回执登记锚用：尾部可能是
 *  无 entryId 的本地回执/乐观消息，getLastMessageEntryId 只看末条会误报无锚） */
function lastDurableEntryId(messages: ChatMessage[]): string | null {
    for (let i = messages.length - 1; i >= 0; i--) {
        const id = messages[i]?.entryId
        if (id) return id
    }
    return null
}

function createEmptySessionData(): ChatSessionData {
    return {
        chatMessages: [],
        liveToolPatches: {},
        pendingQueue: [],
        localReceipts: [],
        sessionTree: null,
        sessionLeafId: null,
        chatStream: null,
        chatSending: false,
        chatRunId: null,
        chatLoading: false,
        compacting: false,
        messagingQueue: createMessagingQueueState(),
    }
}

/** 只读空会话态：/new（sessionKey 为空）或会话尚未加载/刚被驱逐时供派生 computed 返回，
 *  避免读取 computed 产生向 sessionsMap 写入 '' 脏键或重建已删会话的副作用。 */
const EMPTY_SESSION_DATA: Readonly<ChatSessionData> = Object.freeze({
    ...createEmptySessionData(),
    chatMessages: Object.freeze([]) as unknown as ChatMessage[],
    liveToolPatches: Object.freeze({}) as Record<string, LiveToolPatch>,
    pendingQueue: Object.freeze([]) as unknown as PendingItem[],
    localReceipts: Object.freeze([]) as unknown as LocalReceipt[],
    messagingQueue: Object.freeze(createMessagingQueueState()) as unknown as MessagingQueueState,
})

/** 非活跃会话内存缓存 LRU 上限（当前会话、活跃 SSE、在飞 settled 刷新与历史加载永不驱逐）。 */
const MAX_CACHED_INACTIVE_SESSIONS = 20
/** 非响应式访问序记录（最旧在前、最新在后），避免每次 touch 触发 Vue Map 响应式通知。 */
const sessionAccessOrder = new Set<string>()
/** 会话缓存代际号：主动驱逐（删除/清空回收站）或 LRU 驱逐时递增，
 *  用于拦截在飞异步请求（refreshSettledMessages / loadChatHistory / fetchSessionTree）
 *  响应晚到时复活已驱逐的 sessionsMap 键或写入脏 historyLoadedAt。 */
const sessionCacheEpoch = new Map<string, number>()

function bumpSessionCacheEpoch(key: string): void {
    sessionCacheEpoch.set(key, (sessionCacheEpoch.get(key) ?? 0) + 1)
}

function touchSessionAccess(key: string): void {
    if (!key) return
    sessionAccessOrder.delete(key)
    sessionAccessOrder.add(key)
}

function isProtectedSession(key: string): boolean {
    return key === state.sessionKey
        || sseConnections.has(key)
        || settledRefreshInFlight.has(key)
        || settledRefreshPending.has(key)
        || state.sessionsMap.get(key)?.chatLoading === true
}

function evictInactiveSessionsIfNeeded(): void {
    let inactiveCount = 0
    for (const k of state.sessionsMap.keys()) {
        if (!isProtectedSession(k)) inactiveCount++
    }
    if (inactiveCount <= MAX_CACHED_INACTIVE_SESSIONS) return

    let toEvict = inactiveCount - MAX_CACHED_INACTIVE_SESSIONS
    for (const key of Array.from(sessionAccessOrder)) {
        if (toEvict <= 0) break
        if (!state.sessionsMap.has(key)) {
            sessionAccessOrder.delete(key)
            continue
        }
        if (isProtectedSession(key)) continue
        state.sessionsMap.delete(key)
        sessionAccessOrder.delete(key)
        historyLoadedAt.delete(key)
        bumpSessionCacheEpoch(key)
        toEvict--
    }
    if (toEvict > 0) {
        for (const key of Array.from(state.sessionsMap.keys())) {
            if (toEvict <= 0) break
            if (isProtectedSession(key)) continue
            state.sessionsMap.delete(key)
            sessionAccessOrder.delete(key)
            historyLoadedAt.delete(key)
            bumpSessionCacheEpoch(key)
            toEvict--
        }
    }
}

/**
 * 主动驱逐指定会话的本地内存缓存（删除会话 / 清空回收站时调用）。
 * 若该会话持有活跃本地 SSE 连接，先中止连接再安全清理 sessionsMap / historyLoadedAt / localReceipts。
 */
export function evictSessionCache(key: string): void {
    if (!key) return
    bumpSessionCacheEpoch(key)
    clearDeltaBuffer(key)
    abortSessionSSE(key)
    const sd = state.sessionsMap.get(key)
    if (sd) {
        sd.localReceipts = []
    }
    state.sessionsMap.delete(key)
    sessionAccessOrder.delete(key)
    historyLoadedAt.delete(key)
    settledRefreshInFlight.delete(key)
    settledRefreshPending.delete(key)
}

registerSessionCacheEvictor(evictSessionCache)

function createReactiveSessionData(): ChatSessionData {
    // 历史消息 / 会话树 / 排队队列 / 本地回执 / 在途文本均以整体不可变替换写入：
    // 用 shallowRef 挂在 reactive 容器内（Vue 自动解包读写），避免 sessionsMap 中多会话与
    // 长历史被深层 Proxy 递归包裹与追踪；仅 chatStream / liveToolPatches 保留深层响应式。
    return reactive({
        chatMessages: shallowRef<ChatMessage[]>([]),
        liveToolPatches: {} as Record<string, LiveToolPatch>,
        pendingQueue: shallowRef<PendingItem[]>([]),
        localReceipts: shallowRef<LocalReceipt[]>([]),
        inFlightSendTexts: shallowRef<string[]>([]),
        sessionTree: shallowRef<SessionTreeEntry[] | null>(null),
        sessionLeafId: null as string | null,
        chatStream: null as any[] | null,
        chatSending: false,
        chatRunId: null as string | null,
        chatLoading: false,
        compacting: false,
        messagingQueue: shallowRef<MessagingQueueState>(createMessagingQueueState()),
    }) as ChatSessionData
}

function getSessionData(key: string): ChatSessionData {
    let data = state.sessionsMap.get(key)
    if (!data) {
        data = createReactiveSessionData()
        state.sessionsMap.set(key, data)
        touchSessionAccess(key)
        evictInactiveSessionsIfNeeded()
    } else {
        touchSessionAccess(key)
    }
    return data
}

// ==================== Pending Queue（busy 期间 steer/follow-up 排队可视化） ====================
// 服务端权威：本地只维护内存视图，三个同步通道（attach 快照 / WS queue_state 广播 /
// DELETE 响应）到达即整体替换；回显命中仅做无 RTT 的即时出队，随后快照权威修正。

/** 入队（steer/follow API 成功后调用；id 为服务端账本签发的 entryId）。
 *  按 id 去重：服务端 registerQueued 的 WS 快照可能先于 HTTP 响应到达（跨连接无顺序
 *  保证），快照已含本条目时跳过 append，避免同一气泡出现两次。
 *  queueRev 门禁：本地已应用「比登记更新」的快照（消息入队后立即被 drain/删除），
 *  append 会复活已消费条目的幻影气泡，直接跳过（后续无快照修正它，不能加）。 */
function enqueuePendingItem(
    targetKey: string,
    id: string,
    text: string,
    mode: PendingSendMode,
    queueRev?: number,
    images?: PromptImageBlock[],
) {
    const sd = getSessionData(targetKey)
    const imageCount = images?.length ?? 0
    const existingIdx = sd.pendingQueue.findIndex(entry => entry.id === id)
    if (existingIdx >= 0) {
        // WS 快照早于 HTTP 响应落地时补挂本机缩略图，不重复新增条目
        const cur = sd.pendingQueue[existingIdx]
        const needImages = imageCount > 0 && !cur.images?.length
        if (needImages) {
            const next = [...sd.pendingQueue]
            next[existingIdx] = {
                ...cur,
                imageCount,
                images,
            }
            sd.pendingQueue = next
        }
        return
    }
    if (typeof queueRev === 'number' && typeof sd.queueRev === 'number' && sd.queueRev > queueRev) return
    sd.pendingQueue = [
        ...sd.pendingQueue,
        {
            id,
            text,
            ...(imageCount > 0 ? { imageCount, images } : {}),
            mode,
            timestamp: Date.now(),
        },
    ]
}

/** 将已上传非图片附件的标准标记行追加到消息文本末尾（send/steer/follow 共用，避免本地附件侧表） */
function optimisticAttachmentMarkers(attachments?: ChatAttachment[]): string[] {
    return (attachments ?? []).filter(
        (a) => Boolean(a?.url) && !isSendableImageAttachment(a.name, a.mimeType, a.size),
    ).map(a => buildAttachmentMarkerLine({
        name: a.name,
        size: a.size,
        path: a.path || a.url!,
        url: a.url!,
    }))
}

function appendAttachmentMarkersText(text: string, attachments?: ChatAttachment[]): string {
    return buildOptimisticUserContent(text, [], optimisticAttachmentMarkers(attachments)) as string
}

// ==================== Messaging（默认 false 能力，与 pendingQueue 完全分离） ====================
// 服务端权威：GET /messages 的可选 messaging 快照（revision 门禁 + requestId 对账）。
// 本地只维护一份当前待显示 items[]（含未确认的在途/失败乐观项），不长期保存
// server/local/delivered 三份状态。WS 提前/乱序/切换/相同文本全部按 requestId 收敛。

/** 把 GET /messages 携带的 messaging 快照对齐到会话状态（服务端只有 GET snapshot）。
 *  visibleEntryIds 取当次历史可见 entryId，一次性消掉已提交记录。 */
function applyMessagingSnapshotToSession(
    sd: ChatSessionData,
    snapshot: MessagingSnapshot | null | undefined,
): void {
    if (!snapshot || typeof snapshot.revision !== 'number') return
    const visibleEntryIds = new Set(
        sd.chatMessages.map(message => message.entryId).filter((id): id is string => Boolean(id)),
    )
    sd.messagingQueue = applyMessagingSnapshot(sd.messagingQueue ?? createMessagingQueueState(), snapshot, visibleEntryIds)
}

type MessagingMessagesResponse = { messages: ChatMessage[]; isStreaming?: boolean; branchId?: number; leafId?: string | null; messaging?: MessagingSnapshot }

function fetchMessagingMessages(targetKey: string, queue: MessagingQueueState | undefined, silent: boolean): Promise<MessagingMessagesResponse> {
    const paths = messagingMessagesPaths(targetKey, queue)
    const first = apiGet<MessagingMessagesResponse>(paths[0]!, silent)
    if (paths.length === 1) return first
    return first.then(async result => {
        if (!result.messaging) return result
        // Terminal receipts from each bounded batch remain valid. Retain the newest complete pending snapshot/history.
        const delivered = new Map(result.messaging.delivered.map(receipt => [receipt.requestId, receipt]))
        const cancelled = new Set(result.messaging.cancelled)
        const withdrawn = new Set(result.messaging.withdrawn)
        for (const path of paths.slice(1)) {
            const next = await apiGet<MessagingMessagesResponse>(path, silent)
            if (!next.messaging) continue
            for (const receipt of next.messaging.delivered) delivered.set(receipt.requestId, receipt)
            for (const id of next.messaging.cancelled) cancelled.add(id)
            for (const id of next.messaging.withdrawn) withdrawn.add(id)
            if (next.messaging.revision >= result.messaging!.revision) result = next
        }
        return { ...result, messaging: { ...result.messaging!, delivered: [...delivered.values()], cancelled: [...cancelled], withdrawn: [...withdrawn] } }
    })
}

/** 构造 POST /messages 请求体（与 /chat 同口径：prompt + images + attachments） */
function buildMessagingPostBody(
    requestId: string,
    text: string,
    imageBlocks: PromptImageBlock[],
    attachmentRefs: ReturnType<typeof buildPromptAttachmentRefs>,
): MessagingPostBody {
    const body: MessagingPostBody = { requestId, prompt: text }
    if (imageBlocks.length > 0) body.images = imageBlocks
    if (attachmentRefs.length > 0) body.attachments = attachmentRefs
    return body
}

/** POST /messages 回执对账：WS 提前/乱序时快照可能先于回执到达，旧回执不覆盖后到权威状态。 */
function postMessagingMessage(targetKey: string, body: MessagingPostBody): void {
    const epoch = sessionCacheEpoch.get(targetKey) ?? 0
    apiPost<MessagingReceipt>(`/api/chat/${encodeURIComponent(targetKey)}/messages`, body, true)
        .then((receipt) => {
            if (epoch !== (sessionCacheEpoch.get(targetKey) ?? 0)) return
            const sd = state.sessionsMap.get(targetKey)
            if (!sd) return
            sd.messagingQueue = applyMessagingReceipt(sd.messagingQueue ?? createMessagingQueueState(), receipt)
            // delivered 后主动刷新历史（服务端也会发 refreshMessages），让真实气泡上屏
            if (receipt?.status) void refreshSettledMessages(targetKey)
        })
        .catch((err: any) => {
            if (epoch !== (sessionCacheEpoch.get(targetKey) ?? 0)) return
            const sd = state.sessionsMap.get(targetKey)
            if (!sd) return
            sd.messagingQueue = failMessagingLocalItem(
                sd.messagingQueue ?? createMessagingQueueState(),
                body.requestId,
                err?.message || 'Failed to send message',
            )
            void refreshSettledMessages(targetKey)
        })
}

/**
 * 通用 messaging 发送：独立 requestId 乐观气泡 + POST /messages（服务端决定 pending/delivered/unsent）。
 * 命令文本走原 /chat 控制通道，不进本函数。POST 失败保留乐观气泡并明示 failed（可重试）。
 */
const sendMessagingMessage = (text: string, attachments?: ChatAttachment[], sessionKey?: string): boolean => {
    const targetKey = sessionKey || state.sessionKey
    if (!targetKey) {
        console.error('[useChatState] sendMessagingMessage called without sessionKey')
        return false
    }
    if (state.sessionsMap.get(targetKey)?.editReconciling) return false
    const imageBlocks = buildPromptImageBlocks(attachments)
    const attachmentRefs = buildPromptAttachmentRefs(attachments)
    if (!text.trim() && imageBlocks.length === 0 && attachmentRefs.length === 0) {
        if (attachments && attachments.length > 0) {
            useToast().error('Invalid attachment format', 5000)
        }
        return false
    }

    const requestId = createRuntimeId('msg')
    const body = buildMessagingPostBody(requestId, text, imageBlocks, attachmentRefs)
    const messagingAttachments = attachmentRefs.map(ref => ({ url: ref.url, name: ref.name, size: ref.size ?? 0 }))
    const sd = getSessionData(targetKey)
    // 乐观气泡：展示文本追加附件标记行（与落盘回显同口径），媒体独立保留
    sd.messagingQueue = addMessagingLocalItem(sd.messagingQueue ?? createMessagingQueueState(), {
        requestId,
        prompt: text,
        text: buildMessagingDisplayText(text, messagingAttachments),
        timestamp: Date.now(),
        ...(imageBlocks.length > 0 ? { images: imageBlocks } : {}),
        ...(messagingAttachments.length > 0 ? { attachments: messagingAttachments } : {}),
        status: 'pending',
        local: true,
        requestBody: body,
    })
    void postMessagingMessage(targetKey, body)
    return true
}

/** 重试失败的本地 messaging 条目：复用同一 requestId 与 requestBody（服务端同 id 同内容幂等）。 */
const retryMessagingMessage = (requestId: string, sessionKey?: string): boolean => {
    const targetKey = sessionKey || state.sessionKey
    if (!targetKey || useSessionsState().findSessionLocal(targetKey)?.interactionMode !== 'messaging') return false
    const sd = state.sessionsMap.get(targetKey)
    if (!sd?.messagingQueue || sd.editReconciling) return false
    const item = sd.messagingQueue.items.find(entry => entry.requestId === requestId)
    if (!item?.requestBody || !['failed', 'cancelled', 'unsent'].includes(item.status)) return false
    if (item.status === 'cancelled' || item.status === 'unsent') {
        if (sd.messagingQueue.items.some(next => next.requestBody?.retryOf === requestId)) return false
        const body = { ...item.requestBody, requestId: createRuntimeId('msg'), retryOf: item.status === 'unsent' ? requestId : undefined }
        const queue = item.status === 'cancelled' ? dismissMessagingLocalItem(sd.messagingQueue, requestId) : sd.messagingQueue
        sd.messagingQueue = addMessagingLocalItem(queue, {
            ...item, requestId: body.requestId, timestamp: Date.now(), status: 'pending', requestBody: body, error: undefined,
        })
        void postMessagingMessage(targetKey, body)
    } else {
        sd.messagingQueue = retryMessagingLocalItem(sd.messagingQueue ?? createMessagingQueueState(), requestId)
        void postMessagingMessage(targetKey, item.requestBody)
    }
    return true
}

const withdrawalsInFlight = new Set<string>()
const dismissMessagingMessage = async (requestId: string, sessionKey?: string): Promise<void> => {
    const targetKey = sessionKey || state.sessionKey
    if (!targetKey) return
    const sd = state.sessionsMap.get(targetKey)
    const item = sd?.messagingQueue?.items.find(entry => entry.requestId === requestId)
    if (!sd?.messagingQueue || !item || item.withdrawn) return
    if (item.status === 'failed' || item.status === 'cancelled') {
        sd.messagingQueue = dismissMessagingLocalItem(sd.messagingQueue, requestId)
        return
    }
    if (item.local || (item.status !== 'pending' && item.status !== 'unsent')) return
    const key = targetKey + '\0' + requestId
    if (withdrawalsInFlight.has(key)) return
    withdrawalsInFlight.add(key)
    const epoch = sessionCacheEpoch.get(targetKey) ?? 0
    try {
        const receipt = await apiDelete<MessagingReceipt>(`/api/chat/${encodeURIComponent(targetKey)}/messages/${encodeURIComponent(requestId)}`, true)
        if (epoch !== (sessionCacheEpoch.get(targetKey) ?? 0)) return
        const current = state.sessionsMap.get(targetKey)
        if (current?.messagingQueue) current.messagingQueue = applyMessagingReceipt(current.messagingQueue, receipt)
    } catch (error) {
        if (epoch === (sessionCacheEpoch.get(targetKey) ?? 0)) useToast().error(error instanceof Error ? error.message : String(error))
    } finally {
        withdrawalsInFlight.delete(key)
        if (epoch === (sessionCacheEpoch.get(targetKey) ?? 0)) refreshSettledMessages(targetKey)
    }
}


// ==================== Actions ====================

/**
 * 随消息一并提交给服务端的会话状态覆盖。
 * 新会话页的模型/思考选择不即时下发，在首条消息发送时一起生效。
 */
export interface ChatSendOverrides {
    /** 'provider/modelId' 格式 */
    model?: string
    thinkingLevel?: string
    /** 扩展通过 registerPromptOptionsProvider 附加的首条消息选项 */
    [key: string]: unknown
}

/** 拆分 'provider/modelId'；modelId 本身可含 '/'（如 openrouter 的 vendor 前缀），第一段为 provider */
export function splitModelId(model: string): { provider: string; model: string } | null {
    const sep = model.indexOf('/')
    if (sep <= 0) return null
    return { provider: model.slice(0, sep), model: model.slice(sep + 1) }
}

const sendMessage = async (message?: string, attachments?: ChatAttachment[], sessionKey?: string, overrides?: ChatSendOverrides) => {
    const targetKey = sessionKey || state.sessionKey
    if (!targetKey) {
        console.error('[useChatState] sendMessage called without sessionKey')
        return
    }

    if (state.sessionsMap.get(targetKey)?.editReconciling) return
    const text = message || ''
    const imageBlocks = buildPromptImageBlocks(attachments)
    const attachmentRefs = buildPromptAttachmentRefs(attachments)

    if (!text.trim() && imageBlocks.length === 0 && attachmentRefs.length === 0) {
        if (attachments && attachments.length > 0) {
            useToast().error('Invalid attachment format', 5000)
        }
        return
    }

    const sessionData = getSessionData(targetKey)
    const sessionId = targetKey

    // 乐观用户气泡文本：为非图片附件追加标准锚定标记行，使乐观气泡立即渲染附件卡片（与落盘回显一致）
    const optimisticContent = buildOptimisticUserContent(text, imageBlocks, optimisticAttachmentMarkers(attachments))

    // Add user message to per-session data
    if (!text.trim().startsWith('!!')) {
        sessionData.chatMessages = [...sessionData.chatMessages, {
            role: 'user',
            content: optimisticContent,
            timestamp: Date.now(),
            id: generateUUID()
        }]
    }

    // 在途本地发送登记：归一化 (plainText, imageCount, attachmentCount)，与服务端追加标记行后的回显精确匹配，杜绝双气泡
    sessionData.inFlightSendTexts = [buildUserEchoKey(text, imageBlocks.length, attachmentRefs.length)]

    const runId = generateUUID()
    clearDeltaBuffer(targetKey)
    sessionData.liveToolPatches = {}
    sessionData.chatSending = true
    sessionData.chatRunId = runId
    sessionData.chatStream = [] // Initialize as array

    // Start SSE
    const body: ChatPromptBody = { prompt: text }
    if (imageBlocks.length > 0) {
        body.images = imageBlocks
    }
    if (attachmentRefs.length > 0) {
        body.attachments = attachmentRefs
    }
    // 覆盖的模型格式见 splitModelId
    if (overrides?.model) {
        const split = splitModelId(overrides.model)
        if (split) {
            body.provider = split.provider
            body.model = split.model
        }
    }
    const RESERVED_PROMPT_KEYS = new Set(['prompt', 'images', 'attachments', 'provider', 'model', 'thinkingLevel'])
    if (overrides) {
        for (const [k, v] of Object.entries(overrides)) {
            if (RESERVED_PROMPT_KEYS.has(k) || v === undefined) continue
            body[k] = v
        }
    }
    if (overrides?.thinkingLevel) {
        body.thinkingLevel = overrides.thinkingLevel
    }

    // Abort any existing SSE for this session
    const existingSSE = sseConnections.get(targetKey)
    if (existingSSE) {
        existingSSE.abort()
    }

    // 流活动门闩（与 beginBranchRewriteSSE 的 sawStreamEvent 同构）：onError 不只在
    // 「HTTP 级失败、流未建立」时触发——2xx 建流、收到过流事件之后的中途断网/服务重启
    // 同样落到这里，但此时乐观 user 消息已被服务端持久化，回滚会误删已落盘的气泡，
    // 且半截流无人追平。见过流事件：只重置流状态并重挂 attach 以 message_state 对齐
    // 服务端真实状态；未见流事件：维持「回滚末条无 entryId 的 user 消息」的现有口径
    let sawStreamEvent = false
    let reportedStreamError = false

    const sse = startChatSSE(
        sessionId,
        body,
        (event) => {
            sawStreamEvent = true
            if (event.event === 'error') reportedStreamError = true
            handleSSEEvent(event.event, event.data, targetKey, { reportedStreamError })
        },
        (error) => {
            // 未见流事件 = HTTP 级失败（网络断开/服务重启/双窗口并发首发 409）：流未建立，
            // 乐观 user 消息从未被持久化——按 case 'error' 同规则回滚末条无 entryId 的 user
            // 消息并 toast，否则幻影气泡残留至下次 done 全量刷新（与流内 error 路径口径一致）
            clearDeltaBuffer(targetKey)
            resetStreamState(sessionData)
            if (sawStreamEvent) {
                // 先让出注册表坑位再 attach：此刻旧连接尚未 done（cleanup 未执行），
                // sseConnections 仍持有本连接，attachToSessionIfNeeded 会按「已有活跃
                // 连接」跳过。摘除后旧 done 兑现时 cleanup 命中身份校验安全早退
                // （clearDeltaBuffer / resetStreamState 已在上方完成）
                if (sseConnections.get(targetKey) === sse) {
                    sseConnections.delete(targetKey)
                }
                attachToSessionIfNeeded(targetKey)
            } else {
                const msgs = sessionData.chatMessages
                if (msgs.length > 0) {
                    const lastMsg = msgs[msgs.length - 1]
                    if (lastMsg.role === 'user' && !lastMsg.entryId) {
                        sessionData.chatMessages = msgs.slice(0, -1)
                    }
                }
            }
            useToast().error(localizeCompactError(error.message, (error as { errorCode?: string })?.errorCode), 5000)
        }
    )

    bindSSELifecycle(sse, targetKey)
}

// 处理 command_delta 事件的副作用
// 后端通过 command_delta 显式告知命令类型和数据，前端根据命令名执行对应的副作用。
// 注意：服务端仅对 SIDE_EFFECT_COMMANDS（chat-streaming.ts，与本 switch 的 case 集
// 人肉同步——问题 3 刻意不修的已知耦合面）发本事件，新增副作用命令需两端同步。
const handleCommandDelta = (data: any, targetKey: string) => {
    const sessionData = getSessionData(targetKey)
    const command = data?.command as string
    if (!command) return

    switch (command) {
        case 'model': {
            // /model 命令：更新当前会话的模型
            // 契约：handleModelCommand 的 data 恒含 provider + model，二者缺一即异常
            // 回声，跳过以免把 modelProvider 写成 undefined 导致标签回退 agent 默认值
            const model = data.data?.model
            const provider = data.data?.provider
            if (model && provider) {
                patchSessionRowEverywhere(targetKey, { model, modelProvider: provider })
            }
            break
        }
        case 'thinking': {
            // /thinking 命令：更新当前会话的思考状态（统一走双面写入出口）
            const thinking = data.data?.thinkingLevel
            if (thinking) {
                patchSessionRowEverywhere(targetKey, { thinkingLevel: thinking })
            }
            break
        }
        case 'reset':
            // /reset 命令：清空当前会话的所有消息（本地回执账本一并清——重置前的
            // bash-receipt 属被抹去的时代，不得在后续整体替换后复活）
            clearDeltaBuffer(targetKey)
            sessionData.chatMessages = []
            sessionData.settledLeafId = undefined
            sessionData.liveToolPatches = {}
            sessionData.chatStream = null
            sessionData.localReceipts = []
            // messaging 快照是 branch-scoped：reset 后本地队列一并清空，等新快照
            sessionData.messagingQueue = createMessagingQueueState()
            break
        case 'name': {
            // /name 命令：更新会话名称（后端已持久化，此处仅同步前端状态）
            const newName = data.data?.name
            if (newName) {
                patchSessionRowEverywhere(targetKey, { name: newName })
            }
            break
        }
        case 'new':
        case 'fork': {
            // /new、/fork 命令：服务端已创建/分叉新会话，前端切换过去
            const newSessionId = data.data?.sessionId
            if (newSessionId) {
                const sessionsState = useSessionsState()
                // 刷新会话列表（让新会话出现在侧边栏）
                sessionsState.loadSessions()
                // 仅通过路由跳转：由 HomeView 路由 watcher 统一执行 setSessionKey + 草稿/agent/命令刷新
                // （前置 setSessionKey 会触发 watcher `chatState.sessionKey === sessionkey` 早退而跳过它们）
                navigateTo({ name: 'chat', params: { sessionkey: newSessionId } })
            }
            break
        }
        default:
            // 其他命令暂无特殊前端副作用
            break
    }
}

/** 压缩失败文案本地化：按后端结构化 errorCode 映射 i18n 键；未命中返回原文，保留真实错误信息 */
const localizeCompactError = (raw: string, errorCode?: string): string => {
    if (errorCode === 'nothing_to_compact') return (i18n.global as any).t('chat.compactNothingToDo')
    if (errorCode === 'already_compacted') return (i18n.global as any).t('chat.compactAlreadyDone')
    return raw
}
/** settled 刷新并发合流（trailing-edge，v7.4.3 评审 C-I1）：同一会话在飞时
 *  后续触发（多成员逐条广播、SSE done 与 WS 通知同帧到达）置 dirty 标记、
 *  在飞 job 结束后补拉一轮——各自独立拉取会「后发先至」旧快照抹新快照；而
 *  纯丢弃（旧实现）则可能吞掉最后一条 report（ext.team_state 不触发消息重拉，
 *  「等下一次触发」的下一次可能永不到来——群回复气泡丢展示直到下条消息）。 */
const settledRefreshInFlight = new Map<string, Promise<void>>()
const settledRefreshPending = new Set<string>()

/** settled 刷新（SSE done 与 WS 报告通知共用收敛）：静默重拉 /messages 补齐
 *  entryId / 落盘终态（不设置 chatLoading，避免页面闪烁）；服务端发起的 run
 *  仍在进行（后台报告消化、goal 续跑）则附着 SSE 流——无流附着时续跑回复对
 *  客户端不可见，直到手动刷新。 */
const refreshSettledMessages = (targetKey: string): void => {
    if (state.sessionsMap.get(targetKey)?.editReconciling) return
    if (settledRefreshInFlight.has(targetKey)) {
        settledRefreshPending.add(targetKey) // 在飞期到达：trailing 补拉（job finally 消费）
        return
    }
    const epoch = sessionCacheEpoch.get(targetKey) ?? 0
    const job = (async () => {
        let result: { messages: ChatMessage[]; isStreaming?: boolean; branchId?:number; leafId?: string | null } | undefined
        try {
            result = await fetchMessagingMessages(targetKey, state.sessionsMap.get(targetKey)?.messagingQueue, true)
        } catch {
            return // 静默失败不影响使用
        }
        if (epoch !== (sessionCacheEpoch.get(targetKey) ?? 0)) return
        if (result?.messages) {
            const sd = getSessionData(targetKey)
            // 迟到回执防抹守卫（防御性）：服务端现已 done 前排空 run_end 收尾
            // 工作（回执先于 done 接序到达），但超时放行/边界路径下仍可能出现
            // 「回执已 SSE 追加、而本快照取于其落库之前」的乱序——整体替换会
            // 把它抹掉。替换前保留尾部未被快照覆盖的 custom 消息（按 entryId
            // 判重；落库后的下轮刷新会正常收录，此处只兑当轮窗口）。无 entryId
            // 的本地回执（bash-receipt）由 remountLocalReceipts 负责，不在此列。
            const fetchedIds = new Set(result.messages.map(m => m.entryId).filter(Boolean))
            const lateReceipts = sd.chatMessages.filter(m => m.type === 'custom_message' && m.entryId && !fetchedIds.has(m.entryId))
            sd.chatMessages = lateReceipts.length > 0 ? [...result.messages, ...lateReceipts] : result.messages
            sd.settledBranchId = result.isStreaming ? undefined : result.branchId
            sd.settledLeafId = result.isStreaming ? undefined : result.leafId
            // 本地回执（!!）不在 durable 内，替换后重挂
            remountLocalReceipts(sd)
            // 通用 messaging 快照（仅 messaging 会话，GET /messages 可选字段）：
            // 当次历史可见 id 一次性消掉已提交记录
            applyMessagingSnapshotToSession(sd, (result as { messaging?: MessagingSnapshot } | undefined)?.messaging)
            // Messages reloaded -> Tree structure definitely valid now
            fetchSessionTree(targetKey)
        }
        // 服务端发起的 run 仍在进行（如 /goal start|restart|resume：命令流
        // streamCommand 只发回执不订阅 run 事件，任务 run 是服务端 startRun
        // 另开的——无流附着则续跑回复/轮数推进对客户端全部不可见，直到手动
        // 刷新）。重拉发现 busy 且是当前会话则附着（快照线补回扩展状态如
        // GoalBar，推送线接上后续轮次）；非当前会话不附着（attachToSessionIfNeeded
        // 守卫拦下，避免后台流占住注册表导致切回时快照丢失），切回时由
        // setSessionKey 正常 attach 拿全量快照。已持活跃连接时幂等跳过；期间
        // 用户已开新流（sendMessage）同样跳过，无副作用。
        if (result?.isStreaming) {
            attachToSessionIfNeeded(targetKey)
        }
    })()
    settledRefreshInFlight.set(targetKey, job)
    void job.finally(() => {
        if (settledRefreshInFlight.get(targetKey) === job) settledRefreshInFlight.delete(targetKey)
        // 在飞期有新事件到达 → 补拉一轮（幂等多拉，覆盖「最后一条 report 落在
        // 在飞窗口内被跳过」的丢展示窗口）
        if (epoch === (sessionCacheEpoch.get(targetKey) ?? 0) && settledRefreshPending.delete(targetKey)) {
            refreshSettledMessages(targetKey)
        } else {
            evictInactiveSessionsIfNeeded()
        }
    }).catch(() => { /* 补拉自身静默 */ })
}

/** 不可变替换历史消息中命中的 toolCall block（配合 chatMessages shallowRef 触发浅响应重算） */
function replaceHistoryToolBlock(sd: ChatSessionData, origBlock: any, nextBlock: any): void {
    const msgs = sd.chatMessages
    for (let i = msgs.length - 1; i >= 0; i--) {
        const content = msgs[i]?.content
        if (!Array.isArray(content)) continue
        const blockIdx = content.lastIndexOf(origBlock)
        if (blockIdx >= 0) {
            const nextContent = content.slice()
            nextContent[blockIdx] = nextBlock
            const nextMsgs = msgs.slice()
            nextMsgs[i] = { ...msgs[i], content: nextContent }
            sd.chatMessages = nextMsgs
            return
        }
    }
}

// 处理 SSE 事件，更新会话状态
// 【重要】服务器协议说明：
// - 每次对话开始时，服务器会先通过 message_start/message_end 回显用户发送的消息（role: user）
// - 然后才开始推送 assistant 的响应（message_start + text_delta/thinking_delta + message_end）
// - Gemini 等模型可能在一个 turn 内发生多次 message_start/message_end（分别对应 thinking、工具调用、回复等）
const handleSSEEvent = (eventType: string, data: any, targetKey: string, options?: { skipSettledRefresh?: boolean; reportedStreamError?: boolean }) => {
    // 高频增量事件走单帧 rAF 合帧缓冲（无 rAF 环境直接同步落盘）；
    // 任意非增量事件到达前同步 flush，严格保持事件间顺序（含 message_end 固化与 tool_execution_start 活跃权转移）
    if (eventType === 'text_delta' || eventType === 'thinking_delta') {
        if (data?.delta && typeof data.contentIndex === 'number') {
            enqueueDelta(targetKey, {
                type: eventType === 'text_delta' ? 'text' : 'thinking',
                delta: data.delta,
                contentIndex: data.contentIndex,
            })
        }
        return
    }
    flushDeltaBuffer(targetKey)

    const sessionData = getSessionData(targetKey)
    // chatStream 为 null 时（如 message_end 后等待下一条消息），懒初始化为空数组
    // 这样后续的 delta 事件可以直接 push，无需额外判断
    if (!sessionData.chatStream) {
        sessionData.chatStream = []
    }
    const stream = sessionData.chatStream as any[]

    switch (eventType) {
        case 'message_start': {
            // 消息开始：服务器可能推送 user 消息回显或 assistant 消息开始
            // steer / follow-up 落盘时的 user 回显：命中本地 pending 队头 → 立即出队，
            // 回显内容直接 append 为正式气泡（无缝转正）；
            // sendMessage 正常路径的回显不命中（队列为空或文本不符）→ 忽略，乐观气泡已覆盖
            const echoMsg = data?.message
            if (echoMsg?.role === 'user') {
                const echoText = extractUserText(echoMsg.content)
                const echoImageCount = extractUserImageCount(echoMsg.content)
                const echoKey = buildUserEchoKey(echoText, echoImageCount)
                // 在途本地发送（sendMessage / retry / edit 登记）的回显：乐观气泡 / 乐观分支
                // 已覆盖，整个跳过——不得转正排队条目，也不得重复补齐。
                // 判别必须先于队头：否则 retry/edit 的历史消息与排队条目同内容时，队头误吃
                // 本回显并重复 append；sendMessage 的 busy 命令文本与排队同文本时同理误吃。
                // 条目未被消费时留在队内（服务端仍排队，自身 drain 回显照常转正）
                const editEcho = sessionData.inFlightEditEcho
                const exactEditEcho = !!editEcho
                    && (echoMsg.meta?.requestId === editEcho.requestId || data?.requestId === editEcho.requestId
                        || (editEcho.entryId && String(data?.entryId ?? echoMsg.entryId) === editEcho.entryId)
                        || (!editEcho.startSeen && !editEcho.endSeen && !data?.requestId && !echoMsg.meta?.requestId && !data?.entryId && !echoMsg.entryId
                            && buildEditEchoSignature(echoMsg.content) === editEcho.signature))
                if (exactEditEcho && editEcho) editEcho.startSeen = true
                const inFlightEcho = exactEditEcho || (echoKey ? consumeInFlightSend(sessionData, echoKey) : false)
                // 即时出队（无 RTT）；模板展开改写导致未命中时，由服务端 queue_state 快照权威修正
                const consumed = echoKey && !inFlightEcho
                    ? consumeQueueHead(sessionData.pendingQueue, echoText, echoImageCount)
                    : null
                if (consumed) {
                    sessionData.pendingQueue = consumed.rest
                    sessionData.chatMessages = [...sessionData.chatMessages, {
                        role: 'user',
                        content: echoMsg.content,
                        timestamp: typeof echoMsg.timestamp === 'number' ? echoMsg.timestamp : consumed.item.timestamp,
                        id: generateUUID(),
                    }]
                } else if (echoKey && !inFlightEcho) {
                    // 非本机在途发送的 user 回显（未被队头消费）：
                    // 1) WS queue_state 快照先于 SSE 回显到达导致条目已提前出队时的 drain 补齐；
                    // 2) 服务端自发提交的 user 条目（如 goal 续跑链的 turnMessage / 扩展 appendMessage）。
                    // 本机发送的回显恒被 inFlightEcho 拦下（乐观气泡已覆盖），无双气泡风险
                    sessionData.chatMessages = [...sessionData.chatMessages, {
                        role: 'user',
                        content: echoMsg.content,
                        timestamp: typeof echoMsg.timestamp === 'number' ? echoMsg.timestamp : Date.now(),
                        id: generateUUID(),
                    }]
                }
            }
            // assistant 首批播种：pi-durable 语义下首批文本只随 message_start 的 partial
            // 消息落位（后续 text_delta 由 viewOps 追加派生，与首批互斥），不播种则每条
            // live 观看的消息缺头（缺多少 = 首个 ~100ms flush 窗口的 token 量；
            // openai-completions/gemini 协议建块即带文本几乎必缺，anthropic/responses
            // 空块先落、首批跨 flush 边界才缺）。重放消息（message_start 携带全文）经此
            // 即时上屏，与 attach 快照重放同构（replayPartialBlocks）。
            if (echoMsg?.role === 'assistant') {
                // 防重：attach 快照重放 / 重发 message_start 已按 _ci 播种过的块不重复入流
                //（否则重复消息头部翻倍）；text_delta 路径本身有 _ci 查重，这里补齐播种侧
                for (const block of replayPartialBlocks(echoMsg.content)) {
                    const seededCi = (block as any)?._ci
                    if (typeof seededCi === 'number' && stream.some((b: any) => b._ci === seededCi)) continue
                    stream.push(block)
                }
            }
            break
        }
        case 'tool_execution_start':
            // 查重（与 update/end 的查找同规则）：重连/attach 场景下 toolCall block
            // 可能已存在于本地——服务端在 assistant message_end（消息落盘，含
            // toolCall block）之后才执行工具并发 start；而 loadChatHistory/attach
            // 快照拉回的正是落盘数据。此时再无条件 push 会产生同 id 双卡（历史卡
            // 永远转圈 calling + stream 卡正常跑完），直到 done 全量刷新才消失。
            // 正常 live 流不受影响：message_end 固化的是本地 stream（服务端只转发
            // text/thinking delta，本地 stream 无 toolCall block），start 到达时历史
            // 无同 id 卡，照常建卡。
            if (data.toolCallId) {
                const existing = stream.find(item => item.type === 'toolCall' && item.id === data.toolCallId)
                    || findToolBlockInMessages(sessionData.chatMessages, data.toolCallId)
                if (existing) break
            }
            // 添加新的工具调用 Block
            const toolBlock = {
                type: 'toolCall',
                id: data.toolCallId,
                name: data.toolName,
                toolState: 'calling',
                arguments: markRawPayload(data.args)
            }
            stream.push(toolBlock)
            // 思考结束于工具调用开始：活跃权转移到工具卡（非 thinking 块，无三点消费方）
            // → 思考三点随工具启动熄灭。否则 active 钉在思考块上，工具执行期间三点一直转，
            // 直到工具完后的下一条正文 delta 才灭（实测主力「不及时」场景：agent 会话
            // 工具动辄数十秒）。若同消息内后续又有 thinking_delta，活跃权自然拉回，三点复亮
            markActiveStreamBlock(stream, toolBlock)
            break
        case 'tool_execution_update':
            // 工具参数更新，支持 partialResult
            if (data) {
                let toolCallItem = data.toolCallId
                    ? stream.find(item => item.type === 'toolCall' && item.id === data.toolCallId)
                    : null
                const inStream = Boolean(toolCallItem)

                // 刷新重连场景：工具执行于 assistant message_end 之后（pi 落盘后清空
                // streamingMessage），toolCall block 只在历史消息里，chatStream 恒为空。
                // 服务端 attach 重放的快照与后续 live 事件经 liveToolPatches 叠加渲染，
                // 避免高频 partialResult 原地改写 chatMessages 击穿 settledResult 缓存
                if (!toolCallItem) {
                    toolCallItem = findToolBlockInMessages(sessionData.chatMessages, data.toolCallId)
                }

                if (toolCallItem) {
                    const target = inStream
                        ? toolCallItem
                        : (() => {
                            const patchId = toolCallItem.id || data.toolCallId
                            const patches = sessionData.liveToolPatches || (sessionData.liveToolPatches = {})
                            if (!patches[patchId]) {
                                patches[patchId] = { arguments: markRawPayload(toolCallItem.arguments) }
                            }
                            return patches[patchId]
                        })()

                    // Update arguments if present
                    if (data.args) {
                        // If args is string, append (for streaming args). If object, merge/replace.
                        if (typeof data.args === 'string') {
                            target.arguments = (target.arguments || '') + data.args
                        } else {
                            target.arguments = markRawPayload({ ...target.arguments, ...data.args })
                        }
                    }

                    // Update partial result (e.g. streaming output)
                    if (data.partialResult) {
                        target.toolResult = markRawPayload(data.partialResult.content)
                        // 存储 details（subagent 工具的进度数据）
                        if (data.partialResult.details) {
                            target.toolDetails = markRawPayload(data.partialResult.details)
                        }
                    }
                }
            }
            break
        case 'tool_execution_end': {
            // 1. Find the tool call item
            let toolCallItem = data.toolCallId
                ? stream.find(item => item.type === 'toolCall' && item.id === data.toolCallId)
                : null
            const inStream = Boolean(toolCallItem)

            // 刷新重连场景的历史 block 二级查找（同 tool_execution_update 的回退逻辑）
            if (!toolCallItem) {
                toolCallItem = findToolBlockInMessages(sessionData.chatMessages, data.toolCallId)
            }

            if (toolCallItem) {
                const origHistoryBlock = inStream ? null : toolCallItem
                if (!inStream) {
                    toolCallItem = { ...toolCallItem }
                }
                const patchId = toolCallItem.id || data.toolCallId
                if (patchId && sessionData.liveToolPatches && patchId in sessionData.liveToolPatches) {
                    const prevPatch = sessionData.liveToolPatches[patchId]
                    if (prevPatch?.arguments !== undefined) {
                        toolCallItem.arguments = markRawPayload(prevPatch.arguments)
                    }
                    if (!data.result?.details && prevPatch?.toolDetails !== undefined) {
                        toolCallItem.toolDetails = markRawPayload(prevPatch.toolDetails)
                    }
                    delete sessionData.liveToolPatches[patchId]
                }
                // Update final result and status（对齐 useChatMessages.ts toolResult 错误口径）
                const isDetailError = !data.isError && data.result?.details?.status === 'error'
                toolCallItem.toolResult = markRawPayload(data.result?.content)
                toolCallItem.toolError = data.isError
                    ? (typeof data.result?.content === 'string' ? data.result.content : JSON.stringify(data.result?.content))
                    : (isDetailError ? (data.result?.details?.error || 'Unknown error') : undefined)
                toolCallItem.toolState = (data.isError || isDetailError) ? 'error' : 'success'
                // 保存 details（最终结果详情）
                if (data.result?.details) {
                    toolCallItem.toolDetails = markRawPayload(data.result.details)
                }
                if (origHistoryBlock) {
                    replaceHistoryToolBlock(sessionData, origHistoryBlock, toolCallItem)
                }
            }

            break
        }
        case 'message_end': {
            // 【关键逻辑】仅当 stream 有实际内容（或服务端权威全文/错误信息在位）时，
            // 才将其固化为正式消息并重置 chatStream
            //
            // 背景：服务器在每次对话开始时会先发一对 message_start/message_end 来回显用户消息
            // （此时 stream 为空），随后才会开始推送 assistant 的内容；空 stream 不固化，
            // 避免 [] → null → [] 的状态跳变破坏 loading 动画连续性。
            //
            // 中断签名（abort，用户停止 / 扩展设计内中断如在线压缩前的 abort）语义是
            // 「有意中断」而非故障：空内容不产生气泡（压缩窗口由瞬态压缩行接管展示）；
            // 半截内容照常固化。errorMessage 始终如实保留（含未执行 toolCall 的终态
            // 标记依赖它），中性渲染由 processedMessages 按中断签名统一决定——流式与
            // 历史两路径同规则，不会出现流式无错、done 刷新后变红色错误的分叉
            const endMsg = data?.message
            const edited = sessionData.inFlightEditEcho
            if (endMsg?.role === 'user' && edited) {
                const eventEntryId = data?.entryId ?? endMsg.entryId
                const explicitEntryId = eventEntryId == null ? undefined : String(eventEntryId)
                if ((explicitEntryId && explicitEntryId === edited.entryId) || endMsg.meta?.requestId === edited.requestId
                    || data?.requestId === edited.requestId || (!explicitEntryId && !edited.endSeen
                        && !endMsg.meta?.requestId && !data?.requestId && buildEditEchoSignature(endMsg.content) === edited.signature)) {
                    edited.endSeen = true
                    const entryId = explicitEntryId ?? edited.entryId
                    sessionData.chatMessages = sessionData.chatMessages.map(msg => msg.id === edited.optimisticId
                        ? { ...msg, content: endMsg.content, ...(entryId ? { entryId } : {}) } : msg)
                }
            }
            const rawError = endMsg?.role === 'assistant' ? endMsg?.errorMessage : undefined
            const rawStopReason = endMsg?.role === 'assistant' && typeof endMsg?.stopReason === 'string'
                ? endMsg.stopReason
                : undefined
            const aborted = rawStopReason === 'aborted'
            const hasError = !!rawError && !aborted

            if (stream.length > 0 || hasError || hasAssistantTextContent(endMsg) || hasAssistantToolCalls(endMsg)) {
                // 用服务端权威全文修补本地拼接流后再固化（补首/末批与跨块首批；
                // 超短回复整条只在 message_end 落位的也经此上屏），详见 chat-solidify.ts。
                // 仅 assistant 消息提供权威全文；user 回显 / 旧服务端路径原样固化。
                const solidifyContent = solidifyAssistantContent(
                    stream,
                    endMsg?.role === 'assistant' ? endMsg?.content : undefined,
                    { isToolCallInHistory: (id) => !!findToolBlockInMessages(sessionData.chatMessages, id) },
                )
                // 有内容或有错误信息：固化为一条正式的 assistant 消息
                if (solidifyContent.length > 0 || hasError) {
                    // 防重放：同一 assistant message_end 重复到达（快照重放/重试流，含
                    // 播种后流非空的路径）不固化第二条——签名 = 文本签名 + 服务端
                    // 时间戳：同一消息重放两因子必相同；两条合法的连续同文回复时间戳
                    // 必不同，不会误杀。仅在服务端携带 timestamp 时生效（旧服务端
                    // 不具备新门禁，维持旧行为；误漏的重复由 done 全量刷新兑底）
                    if (!hasError && typeof endMsg?.timestamp === 'number') {
                        const signature = blocksTextSignature(solidifyContent)
                        // 有界窗口扫描而非只看末条：原消息与重放之间可能插入了
                        // custom 面板消息、回显气泡等非 assistant 条目
                        if (signature && sessionData.chatMessages.slice(-4).some((last: any) =>
                            last?.role === 'assistant'
                            && last.timestamp === endMsg.timestamp
                            && blocksTextSignature(last.content) === signature)) {
                            sessionData.chatStream = null
                            break
                        }
                    }
                    const msg: ChatMessage = {
                        role: 'assistant',
                        content: solidifyContent, // 深拷贝，防止引用被后续操作修改
                        timestamp: endMsg?.timestamp || Date.now(),
                        id: generateUUID(),
                        model: endMsg?.model,
                        provider: endMsg?.provider,
                        api: endMsg?.api,
                        ...(endMsg?.sender ? { sender: endMsg.sender } : {}),
                    }
                    if (rawStopReason) {
                        msg.stopReason = rawStopReason
                    }
                    if (rawError) {
                        msg.errorMessage = rawError
                    }
                    sessionData.chatMessages = [...sessionData.chatMessages, msg]
                }
                // 全部被去重淘汰时同样要重置流（残留块已无效，不能留在 chatStream 里
                // 继续双显）；空 stream + 无错误的回显路径保持 [] 不变（loading 连续性）
                sessionData.chatStream = null
            }
            // stream 为空且无错误（user 消息回显）：直接跳过，保持 chatStream 为 [] 不变
            // loading 动画得以保持连续，不产生闪烁
            break
        }
        case 'custom_message': {
            // 展示类 custom 条目（服务端通道归位：扩展面板、generated_image 等）：统一构造为与 /messages 投影完全一致的
            // { type: 'custom_message', role: 'assistant', customType, content, entryId }，
            // 展示层（useChatMessages 1.15）按 customType 决定并入前一条 assistant 气泡
            // 或独立成泡，done 全量刷新幂等。
            // 命令回执（command-response / bash-receipt）同通道到达：command-response 有
            // durable 副本由重拉无感替换；bash-receipt 无 durable（!! 排除≈不存档），
            // 追加外登记 localReceipts 供整体替换后重挂（锚 = 当前最后一条 durable 消息）。
            const panelMsg: ChatMessage = {
                type: 'custom_message',
                role: 'assistant',
                customType: data?.customType,
                content: data?.data ?? [],
                entryId: data?.entryId,
                timestamp: Date.now(),
            }
            if (data?.customType === 'bash-receipt') {
                const receipt: LocalReceipt = {
                    ...panelMsg,
                    id: generateUUID(),
                    anchor: lastDurableEntryId(sessionData.chatMessages),
                }
                sessionData.chatMessages = [...sessionData.chatMessages, receipt]
                sessionData.localReceipts = [...(sessionData.localReceipts ?? []), { ...receipt }]
            } else {
                sessionData.chatMessages = [...sessionData.chatMessages, panelMsg]
            }
            break
        }
        case 'command_delta':
            // 命令副作用信号（仅 model/thinking/reset/name/new/fork 六类，纯
            // {command, data} 无展示文本——展示统一走 custom_message 回执）
            handleCommandDelta(data, targetKey)
            break
        case 'compaction_start':
            // 上下文压缩开始（手动 /compact、阈值自动压缩、扩展在线压缩均适用）：
            // 压缩期间流内无任何内容事件（实测 26~89s），记录状态供消息列表尾部的
            // 瞬态压缩行展示，避免用户误判为卡死
            sessionData.compacting = true
            break
        case 'compaction_end':
            // 压缩结束：无条件清零（start 丢失/乱序时也能收敛）
            sessionData.compacting = false
            break
        case 'turn_end':
        case 'agent_end':
        case 'agent_settled':
            // agent_end 在重试场景中每轮都会触发（auto_retry）；
            // agent_settled 在重试/压缩/continuation 全部完成后触发。
            // SSE done 由服务端在 settled 后发送，客户端只在 done 里终止会话。
            break
        case 'auto_retry_start':
            // 服务器开始自动重试，确保 chatSending 保持为 true
            // （stream 在上一轮 message_end 已重置为 null，此处重新初始化）
            sessionData.chatStream = []
            break
        case 'error': {
            // 服务端错误：回滚乐观插入的用户消息并清理状态
            resetStreamState(sessionData)
            // 移除最后一条未被服务端确认的 user 消息（没有 entryId 说明从未被持久化）
            const msgs = sessionData.chatMessages
            if (msgs.length > 0) {
                const lastMsg = msgs[msgs.length - 1]
                if (lastMsg.role === 'user' && !lastMsg.entryId) {
                    sessionData.chatMessages = msgs.slice(0, -1)
                }
            }
            // 显示错误提示（按后端结构化 errorCode 本地化压缩类跳过文案）
            const errorMsg = localizeCompactError(data?.error || 'Unknown error', data?.errorCode)
            useToast().error(errorMsg, 5000)
            break
        }
        case 'done':
            // 会话彻底结束（包括所有重试完成后）
            resetStreamState(sessionData)
            const submission = data?.submission
            if (submission && data?.sessionId === targetKey) {
                // Transport completion is not an assistant reply. The native receipt decides.
                if (submission.status === 'unanswered' && submission.reason !== 'aborted' && !options?.reportedStreamError) {
                    const reason = typeof submission.reason === 'string' ? submission.reason.trim() : ''
                    const key = reason ? 'chat.submissionUnansweredReason' : 'chat.submissionUnanswered'
                    useToast().error((i18n.global as any).t(key, { reason }), 5000)
                }
            } else if (!submission && typeof data?.reason === 'string' && data.reason.trim()) {
                useToast().info(data.reason.trim(), 3000)
            }
            // 空闲 attach 的 done（见 attachToSessionIfNeeded）：历史刚全量加载过，
            // 下面的 /messages + /entries 重拉与 loadChatHistory 完全重复，跳过；
            // 真实流 done 必须刷新——最后一条消息、树都在这次落地（扩展状态由
            // 服务端扩展事件推送线实时到达，客户端无轮询通道）
            if (options?.skipSettledRefresh) {
                break
            }
            // 静默刷新消息，补上 entryId/parentEntryId（不设置 chatLoading，避免页面闪烁）
            refreshSettledMessages(targetKey)
            break
        default:
            // 扩展事件（ext. 前缀）转发客户端事件总线——各扩展 composable 按事件名
            // 订阅（./extension-events），核心零扩展知识。无前缀的未知事件（服务端
            // 新增、客户端尚无 case 的核心事件）维持静默忽略（与历史行为一致，由
            // done 全量刷新兑底）
            if (isExtensionEvent(eventType)) {
                emitExtensionEvent(eventType, data, targetKey)
            }
    }
}

const abortChat = async (sessionKey?: string) => {
    const targetKey = sessionKey || state.sessionKey
    if (state.sessionsMap.get(targetKey)?.editReconciling) return
    const epoch = targetKey ? (sessionCacheEpoch.get(targetKey) ?? 0) : 0
    const sse = sseConnections.get(targetKey)
    if (sse) {
        sse.abort()
        sseConnections.delete(targetKey)
        clearDeltaBuffer(targetKey)
    }
    if (targetKey) {
        const sd = getSessionData(targetKey)
        // 快照落地守卫：/abort 在途期间用户可能已 retry/edit/发新消息（新 run 的
        // chatRunId 会变、且会绑定新 SSE）。此刻的快照对新 run 是陈旧数据：落地会清掉
        // 新 run 的流状态、用旧分支消息覆盖 chatMessages（运行中带 entryId 的消息会让
        // 分支导航中途显形，进而在运行中切分支，把别的分支的流式气泡/思考占位符泄漏到
        // 目标分支视图）。新 run 的 SSE/done 自会刷新，整包丢弃。
        // 注意：被中止的 run 自身 chatRunId 恒非空，不能作为陈旧信号——必须比对
        // runId 是否发生变化（旧 SSE 的 cleanup 因身份校验不会 resetStreamState）。
        const runIdAtAbort = sd.chatRunId
        const abortSnapshotStale = () =>
            epoch !== (sessionCacheEpoch.get(targetKey) ?? 0)
            || sseConnections.has(targetKey)
            || sd.chatRunId !== runIdAtAbort
        try {
            const result = await apiPost<{ messages?: ChatMessage[], isStreaming?: boolean }>(`/api/chat/${targetKey}/abort`)
            if (abortSnapshotStale()) return
            // 服务端 /abort 已同步清空 steer/followUp 队列（含账本），本地排队视图一并清空
            if (sd.pendingQueue.length > 0) {
                sd.pendingQueue = []
            }
            if (result) {
                if (result.messages) {
                    sd.chatMessages = result.messages
                    sd.settledLeafId = undefined
                    // 本地回执（!!）不在 durable 内，替换后重挂
                    remountLocalReceipts(sd)
                    // 会话已空闲且刚落地完整快照：标记历史新鲜，消除紧随其后的 attach 空闲 done 重复拉取 /messages + /entries
                    if (!result.isStreaming) {
                        historyLoadedAt.set(targetKey, performance.now())
                    }
                }
                if (typeof result.isStreaming === 'boolean') {
                    sd.chatSending = result.isStreaming
                } else {
                    sd.chatSending = false
                }
            } else {
                sd.chatSending = false
            }
        } catch {
            // Ignore abort errors
            // 守卫同上：catch 路径的 chatSending=false / resetStreamState 同样不能压掉
            // 在途期间新启动 run 的状态
            if (abortSnapshotStale()) return
            sd.chatSending = false
        }
        clearDeltaBuffer(targetKey)
        resetStreamState(sd)

        // goal 状态兑底：abort 会连带停 goal（扩展 abort 收线 finalizer，off 语义：
        // 清 active、保留 resume），但发起停止的本端 SSE 已关（推送线不可达）——
        // 重新 attach 走快照线（extension-events collect 各 source 现态）拿
        // ext.goal_state(enabled=false)，GoalBar 即时转「已停止」。goal-agnostic：
        // attach 本就是空闲会话的常规姿态（shouldAttachSession = 无活跃 SSE 即附着）。
        attachToSessionIfNeeded(targetKey)

        // 停止后服务端把当前待提交 messaging 批次标记 unsent 并触发 refreshMessages；
        // 这里显式重拉 GET /messages 快照（WS 断连时也要对齐 unsent 明示）。
        void refreshSettledMessages(targetKey)

        // Refresh tree structure just in case the aborted message was saved
        fetchSessionTree(targetKey)
    }
}

const loadChatHistory = async (sessionKey?: string, purpose: 'open' | 'read' = 'open') => {
    const targetKey = sessionKey || state.sessionKey
    if (!targetKey) return
    const epoch = sessionCacheEpoch.get(targetKey) ?? 0
    const sd = getSessionData(targetKey)
    // A read gesture should refresh stale idle history, but must never reset an
    // active stream, its tool patches, or another load's progress indicator.
    const snapshotOnly = purpose === 'read' && (sd.chatLoading || sd.chatSending || !!sd.chatRunId)
    if (!snapshotOnly) sd.chatLoading = true
    try {
        const sessionId = targetKey
        const result = await fetchMessagingMessages(sessionId, sd.messagingQueue, purpose === 'read')
        if (epoch !== (sessionCacheEpoch.get(targetKey) ?? 0)) return
        if (snapshotOnly || (purpose === 'read' && (sd.chatSending || sd.chatRunId || result?.isStreaming))) {
            if (result?.isStreaming) attachToSessionIfNeeded(sessionId)
            return result
        }
        sd.chatMessages = result?.messages || []
        sd.settledBranchId = result?.isStreaming ? undefined : result?.branchId
        sd.settledLeafId = result?.isStreaming ? undefined : result?.leafId
        sd.liveToolPatches = {}
        // 本地回执（!!）不在 durable 内，替换后重挂
        remountLocalReceipts(sd)
        // 页面刷新/切会话恢复：messaging 快照（GET /messages 可选字段）与消息同帧对齐
        applyMessagingSnapshotToSession(sd, (result as { messaging?: MessagingSnapshot } | undefined)?.messaging)
        // 记录全量加载时间：紧随其后的 attach 若收到空闲 done，据此跳过重复刷新
        historyLoadedAt.set(sessionId, performance.now())
        // 页面刷新/切会话恢复：排队队列由紧随其后的 attach 快照（message_state）权威下发

        // 不再依赖 /messages.isStreaming 决定是否 attach。
        // 只要本地没有该 session 的活跃 SSE，就 attach 一次，让服务端决定
        // 是立即 done（空闲）还是继续附着到当前已有流。
        attachToSessionIfNeeded(sessionId)
        return result
    } catch (err: any) {
        console.error('Failed to load chat history:', err)
    } finally {
        if (!snapshotOnly) {
            sd.chatLoading = false
            if (epoch === (sessionCacheEpoch.get(targetKey) ?? 0)) {
                fetchSessionTree(targetKey)
            }
            evictInactiveSessionsIfNeeded()
        }
    }
}

/**
 * 切换到已有会话
 * 1. 设置 sessionKey
 * 2. 通过 getSessionById 获取 session 信息 → upsert 进列表桶（currentSession computed 随之收敛）
 * 3. 通过 session.agentId 推导 agentsSelectedId 和 currentAgent
 * 4. 加载聊天历史
 */
const setSessionKey = async (key: string) => {
    // 切换到不同会话：先断开旧会话的 SSE 连接（见 abortSessionSSE 说明）。
    // 首次进入（sessionKey 为空串）与原地重进同一会话不 abort，
    // 切回正在流式的会话时其现有 SSE 保留不动（attachToSessionIfNeeded 会跳过）。
    const previousKey = state.sessionKey
    if (previousKey && previousKey !== key) {
        abortSessionSSE(previousKey)
        touchSessionAccess(previousKey)
    }

    // 在设置 sessionKey 之前先判断是否需要加载历史
    const needsLoad = !state.sessionsMap.has(key)

    state.sessionKey = key
    touchSessionAccess(key)
    evictInactiveSessionsIfNeeded()

    // 获取 session 信息（未缓存时拉取并 upsert 进列表桶）。
    // currentSession 由 computed 从列表行推导，无需在此赋值。
    const sessionsState = useSessionsState()
    const session = await sessionsState.getSessionById(key, { forceRefresh: true })
    if (state.sessionKey !== key) return
    if (session?.agentId) {
        state.agentsSelectedId = session.agentId
    }

    if (needsLoad) {
        await loadChatHistory(key)
    } else {
        attachToSessionIfNeeded(key)
        // 缓存会话切回：attach message_state 不携带 messaging（服务端只有 GET snapshot），
        // messaging 会话需 GET 刷新快照，对齐离开期间的变化（其他窗口投递/flush/取消）。
        if (useSessionsState().findSessionLocal(key)?.interactionMode === 'messaging') {
            void refreshSettledMessages(key)
        }
    }
}

/**
 * 创建新会话（/new 页面）
 * 1. 清空 sessionKey（currentSession computed 随之归 null）
 * 2. currentAgent 由 agentsSelectedId 推导（用户通过下拉菜单选择）
 */
const createNewSession = async () => {
    // 返回 /new 页面：断开当前会话的 SSE 连接（同 setSessionKey，见 abortSessionSSE 说明）
    if (state.sessionKey) {
        abortSessionSSE(state.sessionKey)
        touchSessionAccess(state.sessionKey)
    }
    state.sessionKey = ''
    evictInactiveSessionsIfNeeded()

    // 新会话场景：currentAgent 将通过 getter 自动根据 agentsSelectedId 推导
}

/**
 * 选择 Agent（新会话下拉菜单触发）
 * 同时更新 agentsSelectedId 和 currentAgent
 */
const selectAgent = (agentId: string) => {
    state.agentsSelectedId = agentId
}

const steerMessage = async (
    message: string,
    sessionKey?: string,
    attachments?: ChatAttachment[],
): Promise<boolean> => {
    const targetKey = sessionKey || state.sessionKey
    if (!targetKey) {
        console.error('[useChatState] steerMessage called without sessionKey')
        return false
    }

    if (state.sessionsMap.get(targetKey)?.editReconciling) return false
    const imageBlocks = buildPromptImageBlocks(attachments)
    const attachmentRefs = buildPromptAttachmentRefs(attachments)
    if (!message.trim() && imageBlocks.length === 0 && attachmentRefs.length === 0) {
        if (attachments && attachments.length > 0) {
            useToast().error('Invalid attachment format', 5000)
        }
        return false
    }

    try {
        const payload: Record<string, unknown> = {
            text: message,
            requestId: createRuntimeId('req'),
        }
        if (imageBlocks.length > 0) {
            payload.images = imageBlocks
        }
        if (attachmentRefs.length > 0) {
            payload.attachments = attachmentRefs
        }
        const result = await apiPost<{ id?: string | null; queueRev?: number }>(`/api/chat/${targetKey}/steer`, payload)
        if (!result?.id) {
            // 未入队（立即执行）：不加排队气泡；若旧 SSE 刚结束已断开（或空闲态 /steer），补附着接上新 run
            attachToSessionIfNeeded(targetKey)
            return true
        }
        const optimisticText = appendAttachmentMarkersText(message, attachments)
        enqueuePendingItem(targetKey, result.id, optimisticText, 'steer', result.queueRev, imageBlocks)
    } catch (err: any) {
        console.error('Failed to steer:', err)
        if ([404, 409].includes(err?.code)) {
            useToast().error(err?.message, 5000)
        }
        return false
    }

    return true
}

const followMessage = async (
    message: string,
    sessionKey?: string,
    attachments?: ChatAttachment[],
): Promise<boolean> => {
    const targetKey = sessionKey || state.sessionKey
    if (!targetKey) {
        console.error('[useChatState] followMessage called without sessionKey')
        return false
    }

    if (state.sessionsMap.get(targetKey)?.editReconciling) return false
    const imageBlocks = buildPromptImageBlocks(attachments)
    const attachmentRefs = buildPromptAttachmentRefs(attachments)
    if (!message.trim() && imageBlocks.length === 0 && attachmentRefs.length === 0) {
        if (attachments && attachments.length > 0) {
            useToast().error('Invalid attachment format', 5000)
        }
        return false
    }

    try {
        const payload: Record<string, unknown> = {
            text: message,
            requestId: createRuntimeId('req'),
        }
        if (imageBlocks.length > 0) {
            payload.images = imageBlocks
        }
        if (attachmentRefs.length > 0) {
            payload.attachments = attachmentRefs
        }
        const result = await apiPost<{
            id?: string | null
            queueRev?: number
            managedExternally?: boolean
            reason?: string
        }>(`/api/chat/${targetKey}/follow-up`, payload)
        if (typeof result?.reason === 'string' && result.reason.trim()) {
            useToast().info(result.reason.trim(), 3000)
        }
        if (result?.managedExternally) {
            void refreshSettledMessages(targetKey)
            return true
        }
        if (!result?.id) {
            // 未入队（立即执行）：不加排队气泡；若旧 SSE 已断开（或空闲态 /follow-up），补附着接上新 run
            attachToSessionIfNeeded(targetKey)
            return true
        }
        const optimisticText = appendAttachmentMarkersText(message, attachments)
        enqueuePendingItem(targetKey, result.id, optimisticText, 'follow', result.queueRev, imageBlocks)
    } catch (err: any) {
        console.error('Failed to follow-up:', err)
        if ([404, 409].includes(err?.code)) {
            useToast().error(err?.message, 5000)
        }
        return false
    }

    return true
}

/** 删除排队单条：请求服务端从队列移除（真删除，消息不再发送），按响应快照对齐本地 */
const removePendingItem = async (id: string, sessionKey?: string) => {
    const targetKey = sessionKey || state.sessionKey
    if (!targetKey) return
    try {
        // 无论删除成功与否，响应都携带服务端权威快照（404 = 目标已不存在），照单同步
        const result = await apiDelete<{ deleted: boolean, queueRev?: number, entries: ServerQueueEntry[] }>(
            `/api/chat/${targetKey}/queue/${encodeURIComponent(id)}`,
        )
        applyQueueSnapshot(getSessionData(targetKey), result?.queueRev, result?.entries)
    } catch (err) {
        // 请求失败保持本地不变：服务端快照（WS 广播/attach）稍后会权威收敛
        console.error('[useChatState] removePendingItem failed:', err)
    }
}


// ==================== Retry / Branch ====================

/**
 * retry / edit 共用的「乐观改写分支 + 接线重写流」骨架（两路径唯一的状态机入口）。
 * 除两处差异外逐行一致，差异由调用方注入：
 *  - snapshot + beginOptimistic：两者均采用不可变数组更新（retry 截断、edit 仅浅克隆
 *    命中的单条消息后截断），均无需 O(N) 拷贝，直接保存原数组引用快照即可安全回滚；
 *  - startSSE：SSE 端点与请求体。
 * 错误回滚语义由 sawStreamEvent 门闩决定：流未建立（HTTP 级失败 400/409/5xx）
 * 恢复快照并 toast；流已建立说明服务端已改写树，不回滚，交由 done 重拉/attach 收敛。
 */
function beginBranchRewriteSSE(
    targetKey: string,
    opts: {
        /** 乐观改写前的消息快照（调用方按自身语义备好：引用 or 浅拷贝） */
        snapshot: { messages: ChatMessage[] }
        /** 乐观更新（只动 chatMessages） */
        beginOptimistic: (sd: ChatSessionData) => void
        /** 在途回显守卫文本（retry = 目标 user 消息原文；edit = 新文本）：乐观分支已
         * 覆盖该 user 消息的回显，命中排队条目/removedEcho 残留同文本时整个跳过回显处理，
         * 防止在乐观分支之外补第二个气泡 */
        inFlightEchoText?: string | null
        /** 差异化流入口：用传入的回调启动具体 SSE 端点；onOpen = response.ok（首字节前），
         * 对 /retry /edit 即导航已提交的确认信号 */
        startSSE: (onEvent: SSEEventHandler, onError: (error: Error) => void, onOpen?: () => void) => SSEConnection
        /** Edit replaces the draft only after the exact durable acceptance receipt. */
        awaitEditReceipt?: boolean
        editRequestId?: string
        onAdmission?: (accepted: boolean) => void
        onDisconnect?: () => void
    },
): void {
    const sessionData = getSessionData(targetKey)
    let sawStreamEvent = false
    let reportedStreamError = false
    let opened = false
    let finished = false
    let rejected = false
    let admitted = false
    let duplicateEdit = false

    const applyOptimisticRewrite = () => {
        sessionData.settledLeafId = undefined
        opts.beginOptimistic(sessionData)
        clearDeltaBuffer(targetKey)
        sessionData.liveToolPatches = {}
        sessionData.localReceipts = []
        // 分支改写后 messaging 快照是 branch-scoped：清空本地队列，等 done 重拉新分支快照
        sessionData.messagingQueue = createMessagingQueueState()
        if (opts.inFlightEchoText) sessionData.inFlightSendTexts = [opts.inFlightEchoText]
    }
    if (!opts.awaitEditReceipt) applyOptimisticRewrite()

    const runId = generateUUID()
    sessionData.chatSending = true
    sessionData.chatRunId = runId
    sessionData.chatStream = []

    // 在途回显守卫登记：本 run 的 user 回显凭乐观分支已覆盖的 user 消息兜底，整个跳过
    // 回显处理（见 message_start 分支）。整体替换：旧 run 的在途文本已死（其回显要么
    // 已处理要么永不到来）。必须在 startSSE 之前：回显最早随流首事件到达
    // Abort any existing SSE for this session
    const existingSSE = sseConnections.get(targetKey)
    if (existingSSE) {
        existingSSE.abort()
    }

    const sse = opts.startSSE(
        (event) => {
            sawStreamEvent = true
            if (event.event === 'done') finished = true
            if (event.event === 'error') reportedStreamError = true
            if (opts.awaitEditReceipt && event.event === 'edit_accepted') {
                if (event.data?.requestId !== opts.editRequestId || admitted) return
                admitted = true
                duplicateEdit = event.data.duplicate === true
                if (!duplicateEdit) {
                    applyOptimisticRewrite()
                    const echo = sessionData.inFlightEditEcho
                    if (echo && event.data.entryId != null) {
                        echo.entryId = String(event.data.entryId)
                        sessionData.chatMessages = sessionData.chatMessages.map(msg => msg.id === echo.optimisticId
                            ? { ...msg, entryId: echo.entryId } : msg)
                    }
                }
                opts.onAdmission?.(true)
                return
            }
            if (opts.awaitEditReceipt && (!admitted || duplicateEdit) && event.event !== 'done') return
            if (duplicateEdit && event.event === 'done') {
                resetStreamState(sessionData)
                return
            }
            handleSSEEvent(event.event, event.data, targetKey, { reportedStreamError })
        },
        (error) => {
            rejected = true
            if (opts.awaitEditReceipt) {
                clearDeltaBuffer(targetKey)
                resetStreamState(sessionData)
                if (!admitted) opts.onAdmission?.(false)
                const status = (error as { code?: number }).code
                if (!opened && typeof status === 'number' && status >= 400 && status < 500) {
                    // The server rejected the edit before admission; nothing in the
                    // conversation was replaced, and the inline editor retains its draft.
                    if (status !== 409) useToast().error(error.message, 5000)
                    else useToast().warning(i18n.global.t('chat.editStale'), 5000)
                } else {
                    // Lost headers/body may mean the edit did commit. Never restore a
                    // potentially obsolete branch: obtain authoritative messages instead.
                    useToast().warning(i18n.global.t('chat.editUnknown'), 5000)
                    if (sseConnections.get(targetKey) === sse) sseConnections.delete(targetKey)
                    opts.onDisconnect?.()
                }
                return
            }
            if (sawStreamEvent) {
                clearDeltaBuffer(targetKey)
                resetStreamState(sessionData)
                return
            }
            sessionData.chatMessages = opts.snapshot.messages
            useToast().error(error.message, 5000)
            clearDeltaBuffer(targetKey)
            resetStreamState(sessionData)
        },
        () => {
            opened = sawStreamEvent = true
        },
    )

    if (opts.awaitEditReceipt) {
        // fetchSSE absorbs AbortError. A disconnected/cancelled request must never
        // leave the editor waiting for an admission callback forever.
        void sse.done.then(() => {
            if (!admitted && !rejected) opts.onAdmission?.(false)
            if (!rejected && (duplicateEdit || !finished || !admitted) && sseConnections.get(targetKey) === sse) {
                sseConnections.delete(targetKey)
                resetStreamState(sessionData)
                opts.onDisconnect?.()
            }
        })
    }
    bindSSELifecycle(sse, targetKey)
}

const retryMessage = async (entryId: string, sessionKey?: string) => {
    const targetKey = sessionKey || state.sessionKey
    if (!targetKey) {
        console.error('[useChatState] retryMessage called without sessionKey')
        return
    }

    // 乐观删除前快照：流未建立的 HTTP 级失败（400/409/5xx）时恢复——
    // 否则回复气泡被乐观删除后不回滚（root 重试 400 时代的可见症状）。
    // 引用即可：本函数无就地改写消息对象，仅整体重赋值数组
    if (state.sessionsMap.get(targetKey)?.editReconciling) return
    const sessionData = getSessionData(targetKey)
    const snapshot = { messages: sessionData.chatMessages }

    // 回显守卫文本：/retry 重发目标 user 消息的原文（服务端 navigate 后重新 prompt，
    // 回显即该文本）。乐观分支已保留该 user 消息，其回显若与排队条目/残留缓存同文本，
    // 凭此登记整个跳过回显处理（否则在乐观分支之外补第二个气泡）。
    // 定位与 beginOptimistic 同源：user 条目即目标，assistant/toolResult 条目上溯最近 user 消息
    const entryIndex = sessionData.chatMessages.findIndex(m => m.entryId === entryId)
    let echoGuardText: string | null = null
    if (entryIndex >= 0) {
        let idx = entryIndex
        while (idx >= 0 && sessionData.chatMessages[idx].role !== 'user') idx--
        if (idx >= 0) {
            const targetContent = sessionData.chatMessages[idx].content
            echoGuardText = buildUserEchoKey(extractUserText(targetContent), extractUserImageCount(targetContent))
        }
    }

    beginBranchRewriteSSE(targetKey, {
        snapshot,
        inFlightEchoText: echoGuardText,
        beginOptimistic: (sd) => {
            // Remove the assistant message being retried from local state
            // (the server navigates back and re-prompts, creating a new branch)
            const entryIndex = sd.chatMessages.findIndex(m => m.entryId === entryId)
            if (entryIndex >= 0) {
                // Remove from the assistant entry onwards (it and any subsequent messages on this branch)
                // If the entry being retried is a user message, retain it.
                const isUserMsg = sd.chatMessages[entryIndex].role === 'user'
                if (isUserMsg) {
                    sd.chatMessages = sd.chatMessages.slice(0, entryIndex + 1)
                } else {
                    sd.chatMessages = sd.chatMessages.slice(0, entryIndex)
                }
            }
        },
        startSSE: (onEvent, onError, onOpen) => startRetrySSE(targetKey, { entryId }, onEvent, onError, onOpen),
    })
}

/** Read both CAS values from the same server snapshot at editor entry.
 * Never silently rebase an old edit onto another device's new active branch. */
const captureEditIdentity = async (entryId: string, targetKey: string): Promise<EditMessageIdentity | null> => {
    if (!targetKey) return null
    const sd = getSessionData(targetKey)
    if (sd.editReconciling) return null
    const epoch = sessionCacheEpoch.get(targetKey) ?? 0
    const caps = getSessionCapabilities(useSessionsState().findSessionLocal(targetKey))
    if (!caps.messageRewrite) return null
    const displayedBranchId = sd.settledBranchId
    const displayedLeafId = caps.branching ? (sd.sessionTree === null ? undefined : sd.sessionLeafId) : sd.settledLeafId
    try {
        const tree = await apiGet<{ branchId: number; leafId: string | null; entries: SessionTreeEntry[] }>(`/api/chat/${targetKey}/entries`, true)
        if (state.sessionKey !== targetKey || epoch !== (sessionCacheEpoch.get(targetKey) ?? 0)
            || sd.chatSending || sd.compacting || sd.editReconciling) return null
        if (!Number.isSafeInteger(tree?.branchId) || (tree.leafId !== null && typeof tree.leafId !== 'string')
            || !Array.isArray(tree.entries)) throw new Error('Missing edit identity')
        if (displayedBranchId !== tree.branchId || (!caps.branching && (displayedLeafId === undefined || displayedLeafId !== tree.leafId || sd.settledLeafId !== displayedLeafId || sd.settledBranchId !== displayedBranchId))
            || (caps.branching && displayedLeafId !== undefined && displayedLeafId !== tree.leafId && lastDurableEntryId(sd.chatMessages) !== tree.leafId)
            || (caps.branching && !tree.entries.some(entry => entry.id === entryId)) || !sd.chatMessages.some(msg => msg.entryId === entryId)) {
            useToast().warning(i18n.global.t('chat.editStale'))
            await reconcileEditAfterDisconnect(targetKey)
            return null
        }
        if (caps.branching) {
            sd.sessionTree = tree.entries
            sd.sessionLeafId = tree.leafId
        }
        return { expectedBranchId: tree.branchId, expectedTipId: tree.leafId }
    } catch {
        useToast().error(i18n.global.t('chat.editIdentityFailed'))
        return null
    }
}

/** An ambiguous edit transport is reconciled by a full snapshot, not local rollback. */
async function reconcileEditAfterDisconnect(targetKey: string): Promise<void> {
    const sd = getSessionData(targetKey)
    if (sd.editReconciling) return
    sd.editReconciling = true
    // Invalidate outstanding pre-edit message/tree reads, including a settled
    // refresh that started before the ambiguous request. Keep this lock until
    // both /messages and /entries finish.
    bumpSessionCacheEpoch(targetKey)
    const epoch = sessionCacheEpoch.get(targetKey) ?? 0
    const connection = sseConnections.get(targetKey)
    const current = () => epoch === (sessionCacheEpoch.get(targetKey) ?? 0)
        && state.sessionsMap.get(targetKey) === sd
    try {
        const result = await fetchMessagingMessages(targetKey, sd.messagingQueue, true)
        if (!current() || !Array.isArray(result?.messages)) return
        const newerConnection = sseConnections.get(targetKey)
        if (newerConnection && newerConnection !== connection) return
        if (result.branchId !== sd.settledBranchId) sd.localReceipts = []
        sd.chatMessages = result.messages
        sd.settledBranchId = result.isStreaming ? undefined : result.branchId
        sd.settledLeafId = result.isStreaming ? undefined : result.leafId
        sd.liveToolPatches = {}
        remountLocalReceipts(sd)
        applyMessagingSnapshotToSession(sd, (result as { messaging?: MessagingSnapshot } | undefined)?.messaging)
        if (result.isStreaming) {
            sd.chatSending = true
            sd.chatRunId ||= generateUUID()
        }
        await fetchSessionTree(targetKey)
    } finally {
        if (current()) {
            sd.editReconciling = false
            attachToSessionIfNeeded(targetKey)
        }
    }
}

const editMessage = async (submission: EditMessageSubmission): Promise<boolean> => {
    const { sessionId: targetKey, request, optimisticContent } = submission
    if (!targetKey || targetKey !== state.sessionKey) return false
    const sessionData = getSessionData(targetKey)
    if (sessionData.chatSending || sessionData.compacting || sessionData.editReconciling) return false
    if (!sessionData.chatMessages.some(msg => msg.entryId === request.entryId && msg.role === 'user')) return false
    const snapshot = { messages: sessionData.chatMessages }

    return new Promise<boolean>(resolve => beginBranchRewriteSSE(targetKey, {
        snapshot,
        awaitEditReceipt: true,
        editRequestId: request.requestId,
        onAdmission: resolve,
        onDisconnect: () => { void reconcileEditAfterDisconnect(targetKey).catch(() => {}) },
        beginOptimistic: (sd) => {
            const entryIndex = sd.chatMessages.findIndex(m => m.entryId === request.entryId)
            if (entryIndex < 0) return
            const targetMsg = sd.chatMessages[entryIndex]
            const id = generateUUID()
            sd.inFlightEditEcho = { requestId: request.requestId, signature: buildEditEchoSignature(optimisticContent), optimisticId: id }
            sd.chatMessages = [
                ...sd.chatMessages.slice(0, entryIndex),
                { role: 'user', content: optimisticContent, timestamp: Date.now(), parentEntryId: targetMsg.parentEntryId, id },
            ]
        },
        startSSE: (onEvent, onError, onOpen) => startEditSSE(targetKey, request, onEvent, onError, onOpen),
    }))
}

// ==================== Fork ====================

/**
 * 从指定消息处分叉出新会话（position:"at"，新会话包含该消息），成功后切换过去。
 * 用于用户/AI 消息下的“从此处分叉”按钮；原会话保留在侧边栏。
 */
const forkInFlight = reactive(new Set<string>())
const forkFromEntry = async (entryId: string, sessionKey?: string) => {
    const targetKey = sessionKey || state.sessionKey
    if (!targetKey) {
        console.error('[useChatState] forkFromEntry called without sessionKey')
        return
    }
    if (state.sessionsMap.get(targetKey)?.editReconciling) return
    // 防双击：请求在途时忽略重复触发，避免分叉出多个会话
    const forkKey = `${targetKey}:${entryId}`
    if (forkInFlight.has(forkKey)) return
    forkInFlight.add(forkKey)

    try {
        const result = await apiPost<{ sessionId?: string }>(
            `/api/sessions/${encodeURIComponent(targetKey)}/fork`,
            { entryId, position: 'at' }
        )
        const newSessionId = result?.sessionId
        if (!newSessionId) return

        const sessionsState = useSessionsState()
        sessionsState.loadSessions()
        // 仅通过路由跳转：由 HomeView 路由 watcher 统一执行 setSessionKey + 草稿/agent/命令刷新
        navigateTo({ name: 'chat', params: { sessionkey: newSessionId } })
    } catch (err: any) {
        console.error('[useChatState] forkFromEntry failed:', err)
        // 404/409 在 api-client 的 SILENT_CODES 中不弹全局 toast，这里显式提示，避免按钮静默失败
        // （ApiError 恒带 message，无需兑底文案）
        if ([404, 409].includes(err?.code)) {
            useToast().error(err?.message, 5000)
        }
    } finally {
        forkInFlight.delete(forkKey)
    }
}

/** 某条消息的分叉请求是否在途（供按钮展示 loading/禁用） */
const isForkingEntry = (entryId: string, sessionKey?: string): boolean => {
    const targetKey = sessionKey || state.sessionKey
    return !!targetKey && forkInFlight.has(`${targetKey}:${entryId}`)
}

/**
 * 会话偏好直改的在途请求记录（按 session 维护）。
 *
 * model / thinking 两类设置每次都改同一份 `SessionRow`（且 setModel 还会隐式重推
 * thinkingLevel），所以同一 session 的两次在途请求必须共用一个计数与一份确认态：
 *   - 无合并值的字段从当前行快照基准（视为「服务端已确认」；已被本批触碰的字段不补拍）；
 *   - 每次成功把响应的权威值合并进 confirmed（失败不合并）；
 *   - 在途数归零时把 confirmed 一次性写回缓存。
 *
 * 这样无论成功/失败如何交错，缓存最终要么是服务端确认的合成值，要么回退到
 * 最近一次确认值——不会停留在任何未被确认的乐观值（旧 seq 令牌方案在双失败
 * 交错时会落到 A 的未确认值上）。全局递增令牌还会把不同 session 的请求互相干扰，
 * 按 session 分桶一并解决。
 */
interface SessionSettingFlight {
    inflight: number
    /** 本批调用的发送序号（begin 递增），成功合并按此序号门闩，消除响应乱序影响 */
    seq: number
    confirmed: { modelProvider?: string; model?: string; thinkingLevel?: string }
    /** 各字段最后一次成功合并的发送序号 */
    mergedAt: { model: number; thinkingLevel: number }
    /** 本批是否有调用触碰过对应字段（settle 只写回触碰过的字段，不覆写外部并发修改） */
    dirty: { model: boolean; thinkingLevel: boolean }
}
const sessionSettingFlights = new Map<string, SessionSettingFlight>()

function beginSettingFlight(targetKey: string, targets: SessionRow[]): SessionSettingFlight {
    const session = targets[0] ?? null
    let entry = sessionSettingFlights.get(targetKey)
    if (!entry) {
        entry = {
            inflight: 0,
            seq: 0,
            confirmed: { modelProvider: undefined, model: undefined, thinkingLevel: undefined },
            mergedAt: { model: 0, thinkingLevel: 0 },
            dirty: { model: false, thinkingLevel: false },
        }
        sessionSettingFlights.set(targetKey, entry)
    }
    // 基准补拍（row 未就绪时延到后续调用）：只填「尚无合并值且未被本批触碰」的字段——
    // 已合并的权威值绝不能被晚到的基准快照覆盖；已被本批乐观补丁触碰的字段同样
    // 不能补拍，否则重叠双选全失败时会回滚到前一个 flight 的未确认乐观值
    // （dirty 由乐观补丁与成功合并共同置位，settle 后随记录一起销毁）
    if (entry.mergedAt.model === 0 && !entry.dirty.model) {
        entry.confirmed.modelProvider = session?.modelProvider
        entry.confirmed.model = session?.model
    }
    if (entry.mergedAt.thinkingLevel === 0 && !entry.dirty.thinkingLevel) {
        entry.confirmed.thinkingLevel = session?.thinkingLevel
    }
    entry.inflight++
    entry.seq++
    return entry
}

function endSettingFlight(targetKey: string, entry: SessionSettingFlight): void {
    entry.inflight--
    if (entry.inflight > 0) return
    sessionSettingFlights.delete(targetKey)
    // settle 时重新解析行实例：中途的列表刷新可能已把桶行换成新对象，
    // 确认值必须写进「现在还被 UI 读取」的实例
    const targets = resolveSettingTargets(targetKey)
    for (const session of targets) {
        if (entry.dirty.model) {
            session.modelProvider = entry.confirmed.modelProvider
            session.model = entry.confirmed.model
        }
        if (entry.dirty.thinkingLevel) {
            session.thinkingLevel = entry.confirmed.thinkingLevel
        }
    }
}

/**
 * 按 targetKey 解析写入目标。
 *
 * currentSession 是 derived computed（由 findSessionLocal(sessionKey) 实时推导），
 * 列表行即时唯一实例 —— 写入列表行即同时更新标签源与侧边栏，不再需要双写。
 * 会话未缓存（冷启动窗口）时返回空数组：请求照发，本地不写。
 */
function resolveSettingTargets(targetKey: string): SessionRow[] {
    const listed = useSessionsState().findSessionLocal(targetKey)
    return listed ? [listed] : []
}

/**
 * 等待目标行入桶（冷启动窗口：深链/刷新后 /info 在途，行尚未 upsert）。
 * 行出现前 begin flight 会因无写入目标而丢失本地确认值（settle 无处可写，
 * 记录随即删除）——表现为「切换成功但标签停在旧值」。故在 bounded 窗口内
 * 轮询等待；超时后照常继续（服务端仍会应用，本地标签待下次刷新收敛）。
 * 行已存在时为同步快速路径（零等待）。
 */
async function waitForSettingTargets(targetKey: string, timeoutMs = 2000): Promise<SessionRow[]> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
        const targets = resolveSettingTargets(targetKey)
        if (targets.length > 0) return targets
        if (Date.now() >= deadline) return []
        await new Promise((r) => setTimeout(r, 25))
    }
}

/**
 * 双写会话行的统一出口。
 *
 * 历史背景：同一 session 曾同时存在列表行与 currentSession 两个实例（upsert 双重
 * 展开所致），任何一个只能写单侧的写入方都会导致“切换/改名看起来没生效”。
 * 现在 currentSession 是 findSessionLocal 的 derived computed：写列表行即时同步
 * 标签源，本 helper 退化为语义占位，保证所有写入方走同一出口。
 */
const patchSessionRowEverywhere = (key: string, patch: Partial<SessionRow>): void => {
    useSessionsState().updateSessionLocal(key, patch)
}

/**
 * 直接切换当前会话模型（POST /model）：不写命令消息、不开 SSE。
 * 乐观回填本地 session 缓存让下拉标签立即切换；请求结束后由 flight 记录把缓存
 * 落定为服务端确认值（失败即回退基准快照）。
 * 404/409 是 api-client 的静默错误码，此处显式提示，其余失败 api-client 已 toast 过。
 * 响应携带服务端权威 thinkingLevel（setModel 会在 SDK 内按新模型隐式重推思考级别），
 * 成功后合并进确认态，避免标签停留在旧档位。
 */
const setSessionModel = async (modelId: string): Promise<boolean> => {
    const targetKey = state.sessionKey
    if (!targetKey) return false
    const split = splitModelId(modelId)
    if (!split) return false

    const targets = await waitForSettingTargets(targetKey)
    const entry = beginSettingFlight(targetKey, targets)
    const callSeq = entry.seq
    for (const session of targets) {
        session.modelProvider = split.provider
        session.model = split.model
    }
    if (targets.length > 0) {
        entry.dirty.model = true
    }

    try {
        const result = await apiPost<{ thinkingLevel?: string }>(`/api/chat/${targetKey}/model`, {
            provider: split.provider,
            model: split.model,
        })
        // 按发送序合并：响应乱序时旧调用的迟到合并不覆盖新调用已确认的值。
        // 合并即置 dirty —— dirty 的语义是「本批有值要落行」，不能只在 begin
        // 有目标时设置，否则冷启动/补拍批次里确认值到不了 settle
        if (callSeq > entry.mergedAt.model) {
            entry.mergedAt.model = callSeq
            entry.confirmed.modelProvider = split.provider
            entry.confirmed.model = split.model
            entry.dirty.model = true
        }
        if (result?.thinkingLevel && callSeq > entry.mergedAt.thinkingLevel) {
            entry.mergedAt.thinkingLevel = callSeq
            entry.confirmed.thinkingLevel = result.thinkingLevel
            // 服务端按新模型重推导的权威级别必须落行：置 dirty 才能通过 settle 写回，
            // 否则纯模型切换批次里该值永远停留在 confirmed（标签滞留旧档位）
            entry.dirty.thinkingLevel = true
        }
        return true
    } catch (err: any) {
        if ([404, 409].includes(err?.code)) {
            useToast().error(err?.message, 5000)
        }
        return false
    } finally {
        endSettingFlight(targetKey, entry)
    }
}

/**
 * 直接设置当前会话思考级别（POST /thinking-level）：语义同 setSessionModel，
 * 共用同一份 per-session flight 记录。
 */
const setSessionThinkingLevel = async (level: string): Promise<boolean> => {
    const targetKey = state.sessionKey
    if (!targetKey) return false

    const targets = await waitForSettingTargets(targetKey)
    const entry = beginSettingFlight(targetKey, targets)
    const callSeq = entry.seq
    for (const session of targets) {
        session.thinkingLevel = level
    }
    if (targets.length > 0) {
        entry.dirty.thinkingLevel = true
    }

    try {
        const result = await apiPost<{ thinkingLevel?: string }>(`/api/chat/${targetKey}/thinking-level`, {
            thinkingLevel: level,
        })
        // 以服务端 clamp 后的权威值为准（按发送序合并；合并即置 dirty，语义同上）
        if (result?.thinkingLevel && callSeq > entry.mergedAt.thinkingLevel) {
            entry.mergedAt.thinkingLevel = callSeq
            entry.confirmed.thinkingLevel = result.thinkingLevel
            entry.dirty.thinkingLevel = true
        }
        return true
    } catch (err: any) {
        if ([404, 409].includes(err?.code)) {
            useToast().error(err?.message, 5000)
        }
        return false
    } finally {
        endSettingFlight(targetKey, entry)
    }
}


const fetchSessionTree = async (sessionKey?: string): Promise<SessionTreeEntry[] | null> => {
    const targetKey = sessionKey || state.sessionKey
    if (!targetKey) return null

    const epoch = sessionCacheEpoch.get(targetKey) ?? 0
    const sessionRow = useSessionsState().findSessionLocal(targetKey)
    if (sessionRow && !getSessionCapabilities(sessionRow).branching) {
        const sd = getSessionData(targetKey)
        sd.sessionTree = null
        sd.sessionLeafId = null
        sd.sessionTreeUnavailable = true
        return null
    }

    try {
        // 服务端返回轻量 flat entries；客户端分支导航只依赖 id / parentId / type。
        // silent=true：若会话不支持 branching（如深链进入前本地列表尚未就绪），403 静默回落空树，不弹错误 toast
        const result = await apiGet<{ leafId?: string | null, entries?: SessionTreeEntry[] }>(`/api/chat/${targetKey}/entries`, true)
        if (epoch !== (sessionCacheEpoch.get(targetKey) ?? 0)) return null
        const entries = Array.isArray(result?.entries) ? result.entries : null

        // Update store state
        const sd = getSessionData(targetKey)
        sd.sessionTree = entries
        sd.sessionLeafId = result?.leafId ?? null
        sd.sessionTreeUnavailable = entries === null

        return entries
    } catch (err: any) {
        if (err?.code === 403 && epoch === (sessionCacheEpoch.get(targetKey) ?? 0)) {
            const sd = state.sessionsMap.get(targetKey)
            if (sd) {
                sd.sessionTree = null
                sd.sessionLeafId = null
                sd.sessionTreeUnavailable = true
            }
        }
        console.error('[useChatState] fetchSessionTree failed:', err)
        return null
    }
}

const navigateBranch = async (targetEntryId: string, sessionKey?: string): Promise<boolean> => {
    const targetKey = sessionKey || state.sessionKey
    if (!targetKey) return false
    if (state.sessionsMap.get(targetKey)?.editReconciling) return false
    const epoch = sessionCacheEpoch.get(targetKey) ?? 0

    try {
        const result = await apiPost<{
            messages: ChatMessage[],
            navigated: boolean,
            branchId?:number,
            extensionEvents?: Array<{ event: string; data: unknown }>,
        }>(
            `/api/chat/${targetKey}/navigate`,
            { entryId: targetEntryId }
        )
        if (epoch !== (sessionCacheEpoch.get(targetKey) ?? 0)) return false
        if (!result?.messages) return false

        // 直接用后端返回的消息列表更新 chatMessages；targetEntryId 是已解析出的分支 leaf。
        const sd = getSessionData(targetKey)
        sd.chatMessages = result.messages
        sd.settledBranchId = result.branchId
        sd.settledLeafId = undefined
        sd.liveToolPatches = {}
        // 本地回执重挂：锚点规则自动丢弃不在目标分支的回执（anchor 缺失即弃），
        // 不会把其它分支执行过的 !! 复活进本分支
        remountLocalReceipts(sd)
        // messaging 快照是 branch-scoped：切换分支后清空本地队列并重拉新分支快照
        sd.messagingQueue = createMessagingQueueState()
        void refreshSettledMessages(targetKey)
        sd.sessionLeafId = targetEntryId
        if (Array.isArray(result.extensionEvents)) {
            for (const ev of result.extensionEvents) {
                if (ev?.event && isExtensionEvent(ev.event)) {
                    emitExtensionEvent(ev.event, ev.data, targetKey)
                }
            }
        }
        // 切换 rebind 了服务端会话（fork 语义），树的作用域可能变化；
        // 不刷新会让后续分支切换用陈旧条目定位（服务端 404 → 「切换分支失败」）
        fetchSessionTree(targetKey)
        return true
    } catch (err: any) {
        console.error('[useChatState] navigateBranch failed:', err)
        return false
    }
}

// ==================== Derived Computeds（模块级，仅初始化一次）====================
const getCurrentSessionDataReadonly = (): Readonly<ChatSessionData> => {
    if (!state.sessionKey) return EMPTY_SESSION_DATA
    return state.sessionsMap.get(state.sessionKey) ?? EMPTY_SESSION_DATA
}
const chatMessages = computed(() => getCurrentSessionDataReadonly().chatMessages)
const liveToolPatches = computed(() => getCurrentSessionDataReadonly().liveToolPatches)
const sessionTree = computed(() => getCurrentSessionDataReadonly().sessionTree)
const sessionLeafId = computed(() => getCurrentSessionDataReadonly().sessionLeafId)
const settledBranchId=computed(()=>getCurrentSessionDataReadonly().settledBranchId)
const chatStream = computed(() => getCurrentSessionDataReadonly().chatStream)
// 当前会话信息：按 sessionKey 实时从会话列表桶推导。
// 不缓存行实例 —— 列表刷新/upsert 会把桶行换成新对象，缓存实例会让标签写入与
// 读取源分叉（历史 bug：切换模型/思考后标签不动，刷新页面才恢复）。
const currentSession = computed<SessionRow | null>(() => {
    if (!state.sessionKey) return null
    return useSessionsState().findSessionLocal(state.sessionKey) ?? null
})
const editReconciling = computed(() => getCurrentSessionDataReadonly().editReconciling === true)
const chatSending = computed(() => getCurrentSessionDataReadonly().chatSending || editReconciling.value)
const chatRunId = computed(() => getCurrentSessionDataReadonly().chatRunId)
const chatLoading = computed(() => getCurrentSessionDataReadonly().chatLoading)
const compacting = computed(() => getCurrentSessionDataReadonly().compacting === true)
const pendingQueue = computed(() => getCurrentSessionDataReadonly().pendingQueue)
// 通用 messaging 队列（默认 false 能力）：与 pendingQueue 完全分离的独立展示源
const messagingQueue = computed(() => getCurrentSessionDataReadonly().messagingQueue)
const currentAgent = computed(() => {
    const agentsState = useAgentsState()
    return agentsState.agentsList?.find(a => a.id === state.agentsSelectedId) || null
})

// 将 ComputedRef<T> 解包为 T，使 TypeScript 类型与 Vue reactive 自动解包行为一致
// Vue 运行时会自动解包 reactive 对象中的 ComputedRef，
// 但 TypeScript 静态分析感知不到这个行为，需要手动告知类型系统。
// 参见：https://vuejs.org/guide/essentials/reactivity-fundamentals.html#reactive-proxy-vs-original
type UnwrapComputed<T extends object> = {
    [K in keyof T]: T[K] extends ComputedRef<infer V> ? V : T[K]
}


// 预组装单例（模块加载时执行一次，避免每次调用 useChatState 重复创建 computed）
const _methods = {
    chatMessages, liveToolPatches, sessionTree, sessionLeafId, settledBranchId, chatStream,
    currentSession,
    chatSending, editReconciling, chatRunId, chatLoading, currentAgent,
    compacting,
    pendingQueue, removePendingItem, messagingQueue,
    sendMessagingMessage, retryMessagingMessage, dismissMessagingMessage,
    sendMessage, steerMessage, followMessage, abortChat, loadChatHistory,
    setSessionModel, setSessionThinkingLevel, patchSessionRowEverywhere,
    setSessionKey, createNewSession, selectAgent, getSessionData,
    retryMessage, editMessage, captureEditIdentity, fetchSessionTree, navigateBranch, forkFromEntry,
    isForkingEntry,
}
const _chatState = Object.assign(state, _methods) as unknown as typeof state & UnwrapComputed<typeof _methods>

// ==================== 服务端 WS 事件消费（模块级一次注册） ====================
// 全局 WS 广播的消费点，按事件名分发（与 useNotify 的 notification 监听器
// 并列，各自订阅自己的事件）。
//
// queue_state：服务端 steer/followUp 影子账本任何变更（入队登记 / 回显出账 /
// 删除 / abort 清账）都广播权威快照：多窗口收敛 + 断线重连后的陈旧视图修正。
// 本地不再持久化队列（无 localStorage），快照经 queueRev 门禁后整体替换。
//
// ext_event：服务端扩展旁路任务在 SSE 流关闭（done
// 后）才完成时的迟到通道（两仓同步契约，同 seedagent types.ts
// WsEventDataMap.ext_event）：转发回扩展事件总线——payload.sessionId 即归属
// key，各扩展 composable 的会话归属校验照常生效。与 SSE 线幂等共存：快线
// 先到时同值重复赋值无害。
let readRefresh:ReturnType<typeof setTimeout>|undefined
function refreshReadState(){
    if(readRefresh!==undefined)clearTimeout(readRefresh)
    readRefresh=setTimeout(()=>{
        readRefresh=undefined
        void useSessionsState().refreshReadLists().then(()=>{
            const key=state.sessionKey
            if(key&&useSessionsState().findSessionLocal(key)?.unread&&!getSessionData(key).chatSending)refreshSettledMessages(key)
        }).catch(()=>{})
    },100)
}
onServerMessage((msg: any) => {
    if (msg?.type !== 'event') return
    if(msg.event==='hello_ok'){
        refreshReadState()
        // Reconnect also reconciles the selected session's setting (including hidden sessions).
        if(state.sessionKey) void useSessionsState().refreshSessionInfoInPlace(state.sessionKey)
        return
    }
    if(msg.event==='session_reads_changed'){refreshReadState();return}

    if (msg.event === 'session_changed') {
        const { sessionId, interactionMode } = msg.payload ?? {}
        if (typeof sessionId !== 'string') return
        if (interactionMode === 'task' || interactionMode === 'messaging') {
            useSessionsState().observeInteractionMode(sessionId, interactionMode)
        }
        if (state.sessionsMap.has(sessionId)) refreshSettledMessages(sessionId)
        return
    }
    if (msg.event === 'queue_state') {
        const sessionId = msg.payload?.sessionId
        const sd = sessionId ? state.sessionsMap.get(sessionId) : undefined
        if (!sd) return
        applyQueueSnapshot(sd, msg.payload?.queueRev, msg.payload?.entries)
        return
    }

    if (msg.event === 'ext_event') {
        const { sessionId, event, data, refreshMessages } = msg.payload ?? {}
        if (typeof sessionId !== 'string' || typeof event !== 'string') return
        // 通用消息刷新信号（服务端扩展投递后台消息时携带 refreshMessages，替代硬编码事件名枚举）
        if (
            refreshMessages === 'always'
            && state.sessionsMap.has(sessionId)
        ) {
            refreshSettledMessages(sessionId)
        } else if (
            refreshMessages === 'when-idle'
            && state.sessionsMap.has(sessionId)
            && !sseConnections.has(sessionId)
        ) {
            refreshSettledMessages(sessionId)
        }
        if (!isExtensionEvent(event)) return
        emitExtensionEvent(event, data, sessionId)
    }
})

export function useChatState() {
    return _chatState
}

