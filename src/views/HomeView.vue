<script setup lang="ts">
import { apiPost } from "../composables/api-client";
import { hasOpenNativeDialog } from "../utils/dialog-registry";
import { ref, computed, onMounted, onUnmounted, watch, nextTick, defineAsyncComponent } from 'vue'
import { useMediaQuery } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { useUiSettingsStore, type BusySendBehavior } from '../stores/setting'
import { ChevronDoubleDownIcon, ChevronDownIcon, CheckIcon, FolderIcon, FolderOpenIcon } from '@heroicons/vue/24/outline'

import { useChatMessages } from '../composables/useChatMessages'
import type { ChatAttachment, DisplayMessage, EditMessageSubmission } from '../types/chat'
import { useMediaPreview } from '../composables/useMediaPreview'
import { useScrollManager } from '../composables/useScrollManager'
import type { BranchInfo } from '../components/chat/MessageBubble.vue'
import { useTTS } from '../composables/useTTS'
import ChatHeader from '../components/chat/ChatHeader.vue'
import VirtualMessageList from '../components/chat/VirtualMessageList.vue'
import ChatInput from '../components/chat/ChatInput.vue'
import ChatDockArea from '../components/chat/ChatDockArea.vue'
import SessionTreeModal from '../components/chat/SessionTreeModal.vue'
import SessionTreeRail from '../components/chat/SessionTreeRail.vue'
import WorkspacePanel from '../components/workspace/WorkspacePanel.vue'
const WorkspaceViewer = defineAsyncComponent(() => import('../components/workspace/WorkspaceViewer.vue'))
import WorkspaceContextMenu from '../components/workspace/ContextMenu.vue'
import AgentFormModal from '../components/agents/AgentFormModal.vue'

import { isNewSession, NEW_SESSION_PATH } from '../utils/route-helpers'
import { tryExecuteExtensionCommand, getAllClientCommands } from '../composables/clientCommands'
import { collectExtensionPromptOptions, getExtensionViewsBySlot } from '../extensions/extension-registry'
import { gatewayEpoch } from '../composables/extensions/extension-runtime'
import ExtensionViewHost from '../components/extensions/ExtensionViewHost.vue'
import { writeClipboard } from '../utils/clipboard.ts'
import { useChatState, splitModelId, type ChatSendOverrides } from '../composables/useChatState'
import { useChatInput, uploadPendingAttachments, revokeAttachmentPreviews } from '../composables/useChatInput'
import { useCommandState } from '../composables/useCommandState'
import { SessionRow, useSessionsState, getSessionCapabilities, isSessionCommandAllowed, explicitUnreadSelection } from '../composables/useSessionsState'
import { useAgentsState } from '../composables/useAgentsState'
import { useToast } from '../composables/useToast'
import { useWorkspacePanel } from '../composables/useWorkspacePanel'
import { useWorkspaceViewer } from '../composables/useWorkspaceViewer'
import { collectSessionImageSources } from '../utils/session-image-gallery'
import { buildBranchIndexes, findLeafId as findBranchLeafId, getBranchInfo as resolveBranchInfo } from '../utils/chatBranchNavigation'
import { buildSessionTreeItems } from '../utils/sessionTreeItems'
import { findSearchMessageBubble } from '../utils/session-message-search'
import { isCommandInvocation, isResourceCommand, DELIVERY_COMMANDS } from '../utils/command-invocation'
import { extractAttachmentsFromText, isSendableImageAttachment } from '../utils/attachment-markers'

const route = useRoute()
const router = useRouter()
const { t } = useI18n()
const settingsStore = useUiSettingsStore()


const chatState = useChatState()
const { setSessionKeyResolver, restoreSessionDraft, applyPendingPrefillForSession } = useChatInput()
setSessionKeyResolver(() => chatState.sessionKey)
const sessionsState = useSessionsState()
const agentsState = useAgentsState()
const { loadCommands, setCurrentAgent, allCommands, isLoaded } = useCommandState()

const wsPanel = useWorkspacePanel()
const wsViewer = useWorkspaceViewer()

// 投递类命令（DELIVERY_COMMANDS：/steer /follow-up /abort）走控制 API，收口在 utils/command-invocation.ts，
// 服务端命令表为权威，新增/改名只改常量（tests/busy-send-pills.test.ts 锚定）。
const deliveryCommandPattern = new RegExp(`^\\/(${DELIVERY_COMMANDS.join('|')})(?:\\s+([\\s\\S]*))?$`, 'i')

// busy 时仍放行的命令谓词：resource 命令（prompt 模板 / skill）——服务端 followUp 入队 + 短回执，
// 按命令表 source 判定。表未加载时保守不放行（回落到原 busy 拦截）。
const isBusyAllowedCommand = (text: string): boolean => {
    if (!isLoaded.value) return false
    return isResourceCommand(text, allCommands.value)
}

const currentSessionOwner = computed(() => chatState.currentSession?.ownerExtensionId)
const isOwnerExtensionDisabled = computed(() => Boolean(chatState.currentSession?.ownerDisabled))
const messageFooterViews = computed(() =>
    getExtensionViewsBySlot('chat-message-footer', { sessionOwner: currentSessionOwner.value, sessionCategory: chatState.currentSession?.sessionCategory }),
)

// Refs
const messagesContainerRef = ref<HTMLDivElement | null>(null)
const chatHeaderRef = ref<InstanceType<typeof ChatHeader> | null>(null)
const chatInputRef = ref<InstanceType<typeof ChatInput> | null>(null)
const virtualMessageListRef = ref<InstanceType<typeof VirtualMessageList> | null>(null)
const welcomeAgentDropdownRef = ref<HTMLDetailsElement | null>(null)

// 欢迎页 agent 下拉选择（与原 ChatHeader 下拉行为一致：selectAgent + 命令列表跟随）
// 明确选择会持久化到 settingsStore 的激活网关条目：/new 与冷启动兜底优先复用它，
// 而不是永远第一个。按条目隔离：各服务器 agent id 命名空间互不相通
const selectWelcomeAgent = async (agentId: string) => {
    if (reusableNewSession && reusableNewSession.agentId !== agentId) {
        reusableNewSession = null
    }
    chatState.selectAgent(agentId)
    setCurrentAgent(agentId)
    settingsStore.setLastNewSessionAgentId(agentId)
    await loadCommands(agentId)
    if (welcomeAgentDropdownRef.value) {
        welcomeAgentDropdownRef.value.open = false
    }
}

// 「选择文件夹」入口直接打开智能体创建弹窗（创建弹窗内嵌路径校验与预填）
const showAgentFormModal = ref(false)

const onWorkspaceCreated = async (agentId: string) => {
    await agentsState.loadAgents()
    await selectWelcomeAgent(agentId)
}

// Chat messages composable
const {
    processedMessages,
    settledMessages,
    isLoading,
    isBusy,
} = useChatMessages(chatState as any)

const currentUnreadReply = computed(() => {
    const session = chatState.currentSession, id = chatState.sessionKey
    if (!id || route.name !== 'chat' || route.params.sessionkey !== id || wsViewer.current.value ||
        session?.hiddenFromListings || session?.ownerDisabled || session?.deleted || !session?.unread ||
        !session.replyEntryId) return undefined
    return String(session.replyEntryId)
})
const observableReply = computed(() => {
    const entryId = currentUnreadReply.value
    if (!entryId || isLoading.value || isBusy.value || !Number.isSafeInteger(chatState.settledBranchId)) return undefined
    return chatState.chatMessages.some(m => m.role === 'assistant' && m.entryId === entryId) ? entryId : undefined
})
const readInFlight=new Set<string>()
let readAttempt:{key:string;at:number}|undefined
function onReplyVisible(entryId: string) {
    if (observableReply.value !== entryId || !document.hasFocus()) return
    return acknowledgeReply(entryId, chatState.settledBranchId, false)
}
async function acknowledgeReply(entryId: string, branchId: number | undefined, explicit: boolean) {
    if (currentUnreadReply.value !== entryId || document.visibilityState !== 'visible' || hasOpenNativeDialog()) return
    const sessionId = chatState.sessionKey
    if (!sessionId || !branchId || !Number.isSafeInteger(branchId)) return
    const identity=[gatewayEpoch.value,settingsStore.activeGatewayId,settingsStore.apiBaseUrl,settingsStore.token].join('\0')
    const key=identity+"\0"+sessionId+"\0"+entryId+"\0"+branchId
    if(readInFlight.has(key)||(!explicit&&readAttempt?.key===key&&Date.now()-readAttempt.at<3000))return
    readAttempt={key,at:Date.now()}
    readInFlight.add(key)
    try{
        const result=await apiPost<{readEntryId:number}>(`/api/sessions/${encodeURIComponent(sessionId)}/read`,{entryId:Number(entryId),branchId},true)
        if(identity!==[gatewayEpoch.value,settingsStore.activeGatewayId,settingsStore.apiBaseUrl,settingsStore.token].join('\0'))return
        const current=sessionsState.findSessionLocal(sessionId)
        if(result?.readEntryId===Number(entryId)&&current?.replyEntryId===Number(entryId))
            sessionsState.updateSessionLocal(sessionId,{readEntryId:Number(entryId),unread:false})
    }catch{/* Server rejects stale branches/answers; next authoritative refresh may retry. */}
    finally{readInFlight.delete(key)}
}


const { setLightboxSources } = useMediaPreview()
const { lightboxOpen } = useMediaPreview()

// 仅在可能改变画廊的输入变化时才重算，避免流式输出逐 chunk 全量解析 Markdown。
// 流式期间且灯箱未打开时直接短路，待流式结束或灯箱打开再立即同步完整画廊。
// 签名覆盖：API 基址、消息数量、末条 id/块数/文本长度（流式增长的主要信号）。
const gallerySignature = computed(() => {
    if (isBusy.value && !lightboxOpen.value) return ''
    const messages = processedMessages.value
    const last = messages[messages.length - 1]
    const lastTextLen = last?.blocks?.reduce(
        (sum, b) => sum + ((b.type === 'text' || b.type === 'thinking') ? (b.text?.length ?? 0) : 0),
        0,
    ) ?? 0
    return `${settingsStore.apiBaseUrl}|${messages.length}|${last?.id ?? ''}|${last?.blocks?.length ?? 0}|${lastTextLen}`
})

const LIGHTBOX_STREAM_SYNC_THROTTLE_MS = 350
let lightboxSyncTimer: ReturnType<typeof setTimeout> | null = null

const clearLightboxSyncTimer = () => {
    if (lightboxSyncTimer !== null) {
        clearTimeout(lightboxSyncTimer)
        lightboxSyncTimer = null
    }
}

const syncLightboxGallery = () => setLightboxSources(
    collectSessionImageSources(processedMessages.value, settingsStore.apiBaseUrl),
)

watch(
    gallerySignature,
    (sig, oldSig) => {
        if (!sig) {
            clearLightboxSyncTimer()
            return
        }
        // 流式活跃且灯箱已持续打开时节流同步，防止逐 chunk 反复扫描消息树
        if (isBusy.value && lightboxOpen.value && oldSig) {
            if (lightboxSyncTimer === null) {
                lightboxSyncTimer = setTimeout(() => {
                    lightboxSyncTimer = null
                    if (gallerySignature.value) syncLightboxGallery()
                }, LIGHTBOX_STREAM_SYNC_THROTTLE_MS)
            }
            return
        }
        clearLightboxSyncTimer()
        syncLightboxGallery()
    },
    { immediate: true },
)

// 滚动管理 composable
const {
    userScrolledUp,
    scrollToBottom,
    scheduleDelayedScrollToBottom,
    setupScrollWatchers,
    restoreIfSaved,
} = useScrollManager({
    containerRef: messagesContainerRef,
    messages: processedMessages,
    isLoading,
    isBusy,
    state: chatState as any,
})

// TTS
const { currentReadingMsgId, readAloud: ttsReadAloud } = useTTS()

// 欢迎页 agent 下拉的显示名（顶栏下拉已移除，输入卡片内提供 agent 选择）
const selectedAgentName = computed(() => chatState.currentAgent?.name || '')

// 是否处于新会话欢迎页（模板与发送逻辑共用）
const isNewSessionPage = computed(() => isNewSession(route))

// 按当前时段生成问候语（新会话欢迎页）
const greetingKey = computed(() => {
    const hour = new Date().getHours()
    if (hour < 6) return 'home.greetingNight'
    if (hour < 12) return 'home.greetingMorning'
    if (hour < 18) return 'home.greetingAfternoon'
    return 'home.greetingEvening'
})

// 当前会话名称（currentSession 是 findSessionLocal 的 derived computed，patchSession / triggerSessionRename 实时同步）
const currentSessionName = computed(() => {
    const session = chatState.currentSession
    if (!session) return ''
    return session.name || '新对话'
})

const isCreatingSession = ref(false)
/** /new 创建会话成功但附件上传失败时暂存已建好的 sessionKey，重试发送时复用，避免反复生成孤儿空会话 */
let reusableNewSession: { key: string; agentId: string } | null = null
const showSessionTreeModal = ref(false)
const activeTreeJumps = ref(new Set<string>())
let treeJumpDisposed = false
const treeJumpScope = () => JSON.stringify([gatewayEpoch.value, settingsStore.activeGatewayId, settingsStore.apiBaseUrl, settingsStore.token, chatState.sessionKey])
const sessionTreeBusy = computed(() => activeTreeJumps.value.has(treeJumpScope()))

// 桌面端左侧 rail 的数据：与已落盘消息气泡 1:1（user / 合并后 AI 轮，伪消息无 entryId 不成项），
// rail 不可见时直接短路，且仅依赖 settledMessages 避免流式期间高频重建
const sessionTreeItems = computed(() => {
    if (!settingsStore.isSessionTreeRailVisible) return []
    return buildSessionTreeItems(settledMessages.value)
})

// 跳转定位闪光：rail / 树跳转落点气泡短暂高亮
const flashEntryId = ref<string | null>(null)
let flashTimer: ReturnType<typeof setTimeout> | null = null
const flashEntry = (entryId: string) => {
    flashEntryId.value = entryId
    if (flashTimer) clearTimeout(flashTimer)
    flashTimer = setTimeout(() => {
        flashEntryId.value = null
        flashTimer = null
    }, 950)
}

const openSessionTree = async () => {
    if (!chatState.sessionKey || !currentSessionCaps.value.branching) return
    const scope = treeJumpScope()
    await chatState.fetchSessionTree()
    if (!treeJumpDisposed && scope === treeJumpScope()) showSessionTreeModal.value = true
}

const handleJumpToTreeEntry = async (entryId: string, searchCurrent?: () => boolean) => {
    const scope = treeJumpScope()
    const seq = routeWatchSeq
    const current = () => !treeJumpDisposed && scope === treeJumpScope() && seq === routeWatchSeq && (!searchCurrent || searchCurrent())
    if (!current()) return
    if (activeTreeJumps.value.has(scope)) {
        if (searchCurrent) useToast().warning(t('chat.searchJumpBusy'))
        return
    }

    activeTreeJumps.value.add(scope)
    try {
        if (searchCurrent && !chatState.chatMessages.some(message => message.entryId === entryId)) {
            await chatState.fetchSessionTree()
            if (!current()) return
        }
        const entries = chatState.sessionTree ?? []
        const entryById = new Map(entries.map(entry => [entry.id, entry]))

        // 1. 是否在当前分支：以本地消息列表为准——chatMessages 在所有路径（load /
        //    attach 快照 / navigate）都是服务端当前分支的权威全量替换，不存在失步。
        //    不能用 sessionLeafId→root 的树路径判定：树只在 load/done/abort/navigate
        //    时刷新，运行中的 attach 增量（deltaMessages）与 load→attach 间隙会把新
        //    持久化的 entryId 先补进消息列表，rail 随之渲染出这些短横；点击时树里
        //    还没有它们，会被误判成「别的分支」→ isBusy 拦截，弹出与点击意图无关的
        //    「请等待当前消息发送完成」。
        //    也不用 processedMessages：被合并 / 空内容 / 工具结果的 entry 不会出现在
        //    可见气泡里，会漏判成「别的分支」而错误触发 navigate；raw 列表含全部条目。
        const currentBranchIds = new Set(
            chatState.chatMessages
                .map(message => message.entryId)
                .filter((id): id is string => Boolean(id)),
        )

        // 2. 不在当前分支 → 先切到目标所在分支的叶子，让虚拟列表真正渲染出这条消息。
        if (!currentBranchIds.has(entryId)) {
            if (searchCurrent && !entryById.has(entryId)) {
                useToast().error(t('chat.searchJumpUnavailable'))
                return
            }
            if (isBusy.value) {
                useToast().warning(t('chat.waitMessage'))
                return
            }
            const leafId = findBranchLeafId(entryId, branchIndexes.value)
            const navigated = await chatState.navigateBranch(leafId)
            if (!current()) return
            // 切分支失败（网络错误 / 后端未返回 messages）时早退：保留弹窗与提示，避免「弹窗关了但没切也没滚」的静默失败。
            if (!navigated) {
                useToast().error(t('chat.treeJumpFailed'))
                return
            }
            await nextTick()
        }

        if (!current()) return
        showSessionTreeModal.value = false
        await nextTick()
        if (!current()) return

        // 3. 找目标 entry 对应的可见气泡：若目标本身没有气泡（被合并 / 空内容 / 工具结果），
        //    沿 parent 链向上找最近一个有气泡的祖先（与 TUI findNearestVisible 一致）。
        const visibleIds = new Set(
            processedMessages.value
                .map(message => message.entryId)
                .filter((id): id is string => Boolean(id))
        )
        let target: string | null = entryId
        while (target && !visibleIds.has(target)) {
            target = entryById.get(target)?.parentId ?? null
        }
        if (searchCurrent) {
            if (!current()) return
            const matched = chatState.chatMessages.some(message => message.entryId === entryId)
            // Only the rendering projection knows which entries actually share a bubble.
            target = findSearchMessageBubble(entryId, processedMessages.value)
            if (!matched || !target) {
                useToast().error(t('chat.searchJumpUnavailable'))
                return
            }
        }
        if (target) {
            const located = await virtualMessageListRef.value?.scrollToEntry(target, current)
            if (!current()) return
            if (located) flashEntry(target)
            else useToast().error(t(searchCurrent ? 'chat.searchJumpUnavailable' : 'chat.treeJumpFailed'))
        }
    } finally {
        activeTreeJumps.value.delete(scope)
    }
}

/** 附件列表状态检查（是否有上传中项、是否含多模态图片、是否有有效项） */
const inspectAttachments = (rawAttachments: ChatAttachment[]) => {
    const hasUploading = rawAttachments.some((att) => att.uploading === true)
    const hasImages = rawAttachments.some((att) =>
        isSendableImageAttachment(att.name, att.mimeType, att.size),
    )
    const readyCount = rawAttachments.filter((att) => Boolean(att.url || att.pendingFile)).length
    return { hasUploading, hasImages, readyCount }
}

/** 将输入框恢复到发送前内容（busy 发送失败回滚共用） */
const restoreChatInput = (inputText: string, rawAttachments: ChatAttachment[]) => {
    if (!chatInputRef.value) return
    chatInputRef.value.inputText = inputText
    chatInputRef.value.attachments = rawAttachments
}

/** 校验待发送附件（上传中 / 空内容 / 禁止多模态图片）；返回 false 表示已 toast 提示并拦截 */
const validateAttachmentsForSend = (
    text: string,
    rawAttachments: ChatAttachment[],
    emptyHint: () => void,
): boolean => {
    const { hasUploading, hasImages, readyCount } = inspectAttachments(rawAttachments)
    if (hasUploading) {
        useToast().warning(t('chat.attachmentUploading'))
        return false
    }
    if (!text.trim() && readyCount === 0) {
        emptyHint()
        return false
    }
    if (hasImages && !currentSessionCaps.value.imageAttachments) {
        useToast().warning(t('chat.imageAttachmentRejected'))
        return false
    }
    return true
}

/**
 * 解析并执行控制命令：/follow-up | /steer | /abort。
 * 一律走专用 API，不经 POST /chat。
 * 调用前尚未清空输入框：先同步校验，通过后再清空并记录输入历史，避免与上传中回调竞态。
 * @returns true 表示已处理（含参数错误），调用方应直接 return
 */
const trySendDeliveryCommand = async (
    inputText: string,
    rawAttachments: ChatAttachment[] = [],
    pushHistory?: (text: string) => void,
): Promise<boolean> => {
    const match = inputText.match(deliveryCommandPattern)
    if (!match) return false

    const cmd = match[1].toLowerCase()
    const rawDeliveryText = (match[2] || '').trim()

    if (cmd === 'abort') {
        pushHistory?.(inputText)
        if (chatInputRef.value) {
            chatInputRef.value.inputText = ''
        }
        await chatState.abortChat()
        return true
    }

    if (!validateAttachmentsForSend(rawDeliveryText, rawAttachments, () => {
        useToast().warning(cmd === 'steer' ? '用法: /steer <text>' : '用法: /follow-up <text>')
    })) {
        return true
    }

    pushHistory?.(inputText)
    if (chatInputRef.value) {
        chatInputRef.value.inputText = ''
        chatInputRef.value.attachments = []
    }

    const sent = cmd === 'steer'
        ? await chatState.steerMessage(rawDeliveryText, undefined, rawAttachments)
        : await chatState.followMessage(rawDeliveryText, undefined, rawAttachments)
    if (!sent) {
        restoreChatInput(inputText, rawAttachments)
        return true
    }
    revokeAttachmentPreviews(rawAttachments)
    scrollToBottom(true)
    return true
}

// Send message handler
const handleSend = async (mode?: BusySendBehavior) => {
    if (isCreatingSession.value || chatState.editReconciling) return
    let inputText = chatInputRef.value?.inputText?.trim() || ''
    // 用户原始输入快照（不含后续追加的附件文本），用于自动命名触发判断
    //（标题源固定为会话第一条消息，见下方 triggerSessionRename）
    const originalUserText = inputText
    // Check if there are any attachments
    const rawAttachments = chatInputRef.value?.attachments ?? []
    const hasAttachments = rawAttachments.length > 0
    // 通用 messaging 会话（默认 false）：空输入不触发停止（停止由独立按钮显式触发），
    // 快捷键发送不会意外变成停止；非命令文本走独立 POST /messages 消息通道。
    const isMessagingSession = chatState.currentSession?.interactionMode === 'messaging'

    if (!inputText && !hasAttachments && !isBusy.value) return
    if (isMessagingSession && !inputText && !hasAttachments) return

    if (isMessagingSession && !hasAttachments && inputText.startsWith('/') && !isLoaded.value) {
        const targetKey = chatState.sessionKey
        await loadCommands(chatState.agentsSelectedId || undefined, { silent: true })
        if (targetKey !== chatState.sessionKey || (chatInputRef.value?.inputText?.trim() || '') !== inputText) return
        if (!isLoaded.value) { useToast().warning(t('sidebar.commandFailed')); return }
    }

    // /tree：客户端命令——打开会话树弹窗，不经服务端。
    // 纯 UI（只读）操作在 busy 时也放行（同 /taskbar）；若要跳转节点，
    // handleJumpToTreeEntry 内部已有独立的 busy/分支守卫，不会误切运行中的会话。
    if (!hasAttachments && inputText.startsWith('/')) {
        const head = (inputText.slice(1).split(/\s/)[0] ?? '').toLowerCase()
        const command = [...(isLoaded.value ? allCommands.value : []), ...getAllClientCommands()].find(cmd => cmd.name.toLowerCase() === head)
        if (command && !isSessionCommandAllowed(currentSessionCaps.value, command)) {
            useToast().info(t('chat.commandBlocked'), 3000)
            return
        }
    }
    const isTreeCommand = inputText.trim().toLowerCase() === '/tree'
    if (isTreeCommand && !hasAttachments) {
        if (chatInputRef.value) {
            chatInputRef.value.inputText = ''
        }
        await openSessionTree()
        return
    }

    // 扩展动态注册的本地斜杠命令（通过 ctx.commands.register 注册）
    if (!hasAttachments && inputText.trim().startsWith('/')) {
        try {
            if (await tryExecuteExtensionCommand(inputText)) {
                if (chatInputRef.value) {
                    chatInputRef.value.inputText = ''
                }
                return
            }
        } catch (err: any) {
            useToast().error(err?.message || String(err))
            return
        }
    }

    // /compact 不在此拦截：与其它命令统一走 /chat 命令路径（服务端 streamCommandDeferred
    // 先开流发 compaction_start 驱动瞬态压缩行，完成后回执「会话已压缩」并持久化，
    // 展示与其它命令回执一致）。此前拦截到专用端点 + toast 反馈，交互不统一。


    // 命令表命令名（builtin+extension+prompt）：null 表示未加载，isCommandInvocation 会保守回退为 startsWith 判断
    const knownCommandNames = isLoaded.value ? allCommands.value.map(cmd => cmd.name) : null
    // 斜杠/! 命令继续走原 /chat 控制通道（普通会话完全不变，不硬编码具体扩展）。
    const isCommandText = !hasAttachments && (isMessagingSession && knownCommandNames?.length === 0
        ? inputText.trimStart().startsWith('!') : isCommandInvocation(inputText, knownCommandNames))

    const { pushInputHistory } = useChatInput()

    // Case 1: Busy + no text & no attachments → abort（普通会话；messaging 由独立停止按钮显式触发）
    if (!isMessagingSession && isBusy.value && !inputText && !hasAttachments) {
        await chatState.abortChat()
        return
    }

    // 控制命令（/follow-up /steer /abort）：先校验再清空，避免清空窗口与上传完成回调竞态
    if ((!isMessagingSession || !hasAttachments) && inputText && await trySendDeliveryCommand(inputText, rawAttachments, pushInputHistory)) return

    // 先做全部同步前置校验（先于 pushInputHistory 与清空输入框）：
    // 防止上传中按快捷键触发清空→微任务竞态导致附件永久转圈与预览失效
    if (isBusy.value && inputText && inputText.startsWith('/') && (isMessagingSession ? isCommandText : isCommandInvocation(inputText, knownCommandNames)) && !isBusyAllowedCommand(inputText)) {
        useToast().warning(t('home.commandNotAvailableWhileBusy'))
        return
    }

    if (!validateAttachmentsForSend(inputText, rawAttachments, () => {
        if (hasAttachments) {
            useToast().warning(t('chat.emptyAttachment'))
        }
    })) {
        return
    }

    const isNew = isNewSession(route)
    if (!isBusy.value && isNew && !chatState.agentsSelectedId) {
        useToast().warning('请先创建一个智能体')
        return
    }

    // 统一记录输入历史：凡从输入框发出（普通发送 / steer 插入 / follow-up 排队 / 命令）
    // 都进历史，可被上下键调出。走当前 sessionKey（与上下键翻阅同一来源）；
    // 新会话首条消息此刻 key 为空，由下方 Case 3 创建会话后补记。空文本由 pushHistory 跳过。
    pushInputHistory(inputText)

    // Optimistic UI update: Clear input immediately
    if (chatInputRef.value) {
        chatInputRef.value.inputText = ''
        chatInputRef.value.attachments = []
    }

    // Case 2m: 通用 messaging 通道（非命令文本，已有会话）：独立 requestId 乐观气泡 +
    // POST /messages，服务端决定 pending/delivered/unsent（忙时插话只入下一轮）。
    // 新会话页（/new）无服务端能力声明，首条仍走原 /chat 创建路径。
    if (isMessagingSession && !isNew && !isCommandText) {
        if (!chatState.sendMessagingMessage(inputText, rawAttachments)) {
            restoreChatInput(inputText, rawAttachments)
            return
        }
        revokeAttachmentPreviews(rawAttachments)
        scrollToBottom(true)
        return
    }

    // Case 2: Busy + has text or attachments
    if (isBusy.value && (inputText || hasAttachments)) {
        const rawMode = mode === 'steer' || mode === 'follow' ? mode : settingsStore.busySendBehavior
        const sendMode = currentSessionCaps.value.steer ? rawMode : 'follow'
        const sent = sendMode === 'follow'
            ? await chatState.followMessage(inputText, undefined, rawAttachments)
            : await chatState.steerMessage(inputText, undefined, rawAttachments)
        if (!sent) {
            restoreChatInput(inputText, rawAttachments)
            return
        }
        revokeAttachmentPreviews(rawAttachments)
        scrollToBottom(true)
        return
    }

    // Case 3: Not busy → normal send
    let targetSessionKey = chatState.sessionKey
    let chatOverrides: ChatSendOverrides | undefined
    let attachmentsToSend: ChatAttachment[] = rawAttachments

    if (isNew) {
        const agentId = chatState.agentsSelectedId!
        isCreatingSession.value = true
        try {
            const reusableRow = reusableNewSession && reusableNewSession.agentId === agentId
                ? sessionsState.findSessionLocal(reusableNewSession.key)
                : undefined
            if (reusableRow && !reusableRow.deleted) {
                targetSessionKey = reusableNewSession!.key
            } else {
                reusableNewSession = null
                targetSessionKey = await sessionsState.commitNewSession(agentId, inputText)
                reusableNewSession = { key: targetSessionKey, agentId }
            }
        } catch (e) {
            isCreatingSession.value = false
            console.error('Failed to create session', e)
            if (isNewSession(route) && chatInputRef.value) {
                chatInputRef.value.inputText = inputText
                chatInputRef.value.attachments = rawAttachments
            }
            useToast().error(t('home.createSessionFailed'))
            return
        }

        // /new 首轮附件延迟上传：拿到 sessionId 后并发 PUT 上传，失败则中止发送并保留附件与文本
        if (rawAttachments.some((att) => !att.url && att.pendingFile)) {
            try {
                attachmentsToSend = await uploadPendingAttachments(targetSessionKey, rawAttachments)
            } catch (e: any) {
                isCreatingSession.value = false
                console.error('Failed to upload pending attachments for new session', e)
                if (isNewSession(route) && chatInputRef.value) {
                    chatInputRef.value.inputText = inputText
                    chatInputRef.value.attachments = rawAttachments
                } else {
                    revokeAttachmentPreviews(rawAttachments)
                }
                const failedName = rawAttachments.find((att) => !att.url)?.name || 'attachment'
                useToast().error(e?.message || t('chat.attachmentUploadFailed', { name: failedName }))
                return
            }
        }

        reusableNewSession = null
        chatOverrides = chatInputRef.value?.consumePendingOverrides()
        const overridePatch: Partial<SessionRow> = {}
        const overrideSplit = chatOverrides?.model ? splitModelId(chatOverrides.model) : null
        if (overrideSplit) {
            overridePatch.modelProvider = overrideSplit.provider
            overridePatch.model = overrideSplit.model
        }
        if (chatOverrides?.thinkingLevel) {
            overridePatch.thinkingLevel = chatOverrides.thinkingLevel
        }
        if (Object.keys(overridePatch).length > 0) {
            chatState.patchSessionRowEverywhere(targetSessionKey, overridePatch)
        }
    }

    // 统一在发消息前收集所有扩展注册的顶层 prompt 参数（覆盖新会话与已有会话，与 SDK 契约一致）
    const extPromptOpts = collectExtensionPromptOptions()
    if (Object.keys(extPromptOpts).length > 0) {
        chatOverrides = { ...(chatOverrides ?? {}), ...extPromptOpts }
    }

    if (isNew) pushInputHistory(inputText, targetSessionKey)

    // 发送前/发送成功后释放本地 blob: ObjectURL 防止内存泄漏
    revokeAttachmentPreviews(rawAttachments)

    // Send message with explicit sessionKey (+ 已上传附件元数据 + 新会话页暂存的模型/思考覆盖)
    await chatState.sendMessage(inputText, attachmentsToSend, targetSessionKey, chatOverrides)

    // 自动命名策略：仅当消息非空、不会被后端当作命令、且 session 还没有 name 时触发。
    // 后端只拦截已知命令，未知的 /xxx（如路径开头）会作为普通消息发给模型，
    // 故按命令表精确匹配首 token；命令表未加载时保守回退为 startsWith 判断
    const trimmedUserText = originalUserText.trimStart()
    const isCommand = isCommandInvocation(trimmedUserText, knownCommandNames)
    const currentSession = targetSessionKey ? sessionsState.findSessionLocal(targetSessionKey) : undefined
    if (targetSessionKey && originalUserText && !isCommand && !currentSession?.titleSet) {
        sessionsState
            // 单参：标题源在服务端转录首条 user 消息，客户端不传触发文本
            .triggerSessionRename(targetSessionKey)
            .catch(err => {
                console.error('Auto-rename failed', err)
            })
    }

    // Navigate to the chat session immediately（若异步上传期间用户已切到其他会话则不强拉）
    if (isNew) {
        if (isNewSession(route)) {
            await router.push({ name: 'chat', params: { sessionkey: targetSessionKey } })
        }
        isCreatingSession.value = false
    }

    scrollToBottom(true)
}


// Message actions（用户消息剥离系统附件标记行，仅复制/朗读纯正文）
const extractMessagePlainText = (msg: DisplayMessage) => {
    const raw = msg.blocks
        .filter(b => b.type === 'text')
        .map(b => b.text || '')
        .join('\n')
    return msg.role === 'user' ? extractAttachmentsFromText(raw).text : raw
}

const copyMessage = (msg: DisplayMessage) => {
    writeClipboard(extractMessagePlainText(msg))
}

const readAloud = (msg: DisplayMessage) => {
    ttsReadAloud(msg.id, extractMessagePlainText(msg))
}

// ==================== Retry / Branch ====================

// 分支锚点记忆（会话隔离）：siblingId -> 离开该分支时停靠的 entryId，
// 切回时优先恢复离开时的视图状态（见 navigateBranch）；按最近写入维护 200 条上界防止长期运行无界增长
const MAX_BRANCH_ANCHORS = 200
const branchAnchors = new Map<string, string>()

const rememberBranchAnchor = (key: string, entryId: string) => {
    if (branchAnchors.has(key)) branchAnchors.delete(key)
    branchAnchors.set(key, entryId)
    while (branchAnchors.size > MAX_BRANCH_ANCHORS) {
        const oldestKey = branchAnchors.keys().next().value
        if (oldestKey === undefined) break
        branchAnchors.delete(oldestKey)
    }
}

// Session tree data for branch navigation
const sessionTreeEntries = computed(() => chatState.sessionTree)
const branchIndexes = computed(() => buildBranchIndexes(sessionTreeEntries.value))

const getBranchInfo = (msg: DisplayMessage): BranchInfo | null => {
    return resolveBranchInfo(msg, branchIndexes.value)
}

const retryMessage = async (msg: DisplayMessage) => {
    if (!msg.entryId) return
    await chatState.retryMessage(msg.entryId)
    // retry 逻辑同上，chatState 会接管

    // 自动命名补触发：retry 同样把 user 消息重发给模型，titleSet 未置位的会话
    // 补一次命名机会。标题源在服务端转录（retry 不改变首条消息），内部自带
    // titleSet 守卫与在途去重
    if (chatState.sessionKey) {
        sessionsState
            .triggerSessionRename(chatState.sessionKey)
            .catch(err => {
                console.error('Auto-rename failed', err)
            })
    }
}

// 通用 messaging 失败条目重试：复用同一 requestId 与请求体（服务端幂等）
const retryMessagingMessage = (requestId: string) => {
    chatState.retryMessagingMessage(requestId)
}

// 独立停止按钮：中止当前 run（不消费输入框内容）
const handleStop = async () => {
    await chatState.abortChat()
    scrollToBottom(true)
}

const forkMessage = async (msg: DisplayMessage) => {
    // 合并气泡（assistantMsgMerge）显示为一整条，fork 应锚定组内最后一条 entry；
    // 未合并气泡无 lastEntryId，回落 entryId
    const entryId = msg.lastEntryId ?? msg.entryId
    if (!entryId) return
    // 从该条消息处分叉新会话（含该消息），成功后 chatState 会切换过去
    await chatState.forkFromEntry(entryId)
}

const editMessage = async (msg: DisplayMessage, submission: EditMessageSubmission, complete: (accepted: boolean) => void) => {
    if (!msg.entryId || msg.entryId !== submission.request.entryId) {
        complete(false)
        return
    }
    const accepted = await chatState.editMessage(submission)
    complete(accepted)
    if (!accepted) return
    const newText = submission.request.newText

    // 自动命名补触发：编辑以新文本重发 user 消息，titleSet 未置位的会话补一次
    // 命名机会；新文本是命令则跳过（与 handleSend 的命令守卫一致）。标题源在
    // 服务端转录，客户端不传触发文本
    // 命令表命令名（与 handleSend 相同）：null 表示未加载，isCommandInvocation 保守回退
    const knownCommandNames = isLoaded.value ? allCommands.value.map(cmd => cmd.name) : null
    if (submission.sessionId && newText && !isCommandInvocation(newText.trimStart(), knownCommandNames)) {
        sessionsState
            .triggerSessionRename(submission.sessionId)
            .catch(err => {
                console.error('Auto-rename failed', err)
            })
    }
}

const navigateBranch = async (msg: DisplayMessage, direction: 'prev' | 'next') => {
    const info = getBranchInfo(msg)
    if (!info) return

    // 循环导航：末支向右绕回首支，首支向左绕到末支（9 → 右 → 1，1 → 左 → 9）。
    // 渲染门控保证 siblings.length > 1，取模不会出现自导航。
    const count = info.siblings.length
    const newIndex = direction === 'prev'
        ? (info.currentIndex - 1 + count) % count
        : (info.currentIndex + 1) % count

    // 分支锚点记忆：离开某分支时记录停靠条目，切回时优先回到离开时的样子
    // （否则一律下钻到分支最新叶子——fork 停靠在裸 user 消息时会被替换成
    //  原始回复，用户困惑）。会话隔离键；锚点已不在树里则回退默认下钻。
    const anchorKey = (siblingId: string) => `${chatState.sessionKey ?? ''}:${siblingId}`
    const currentSibling = info.siblings[info.currentIndex]
    const leavingEntryId = [...chatState.chatMessages].reverse().find(m => m.entryId)?.entryId
    if (currentSibling && leavingEntryId) {
        rememberBranchAnchor(anchorKey(currentSibling), leavingEntryId)
    }

    const targetSibling = info.siblings[newIndex]
    const anchor = branchAnchors.get(anchorKey(targetSibling))
    const anchorValid = anchor !== undefined && (chatState.sessionTree ?? []).some(entry => entry.id === anchor)

    // 目标分支停靠点：有锚点回到离开时位置，否则下钻到该分支最新叶子
    const leafId = anchorValid
        ? anchor
        : findBranchLeafId(targetSibling, branchIndexes.value)
    const navigated = await chatState.navigateBranch(leafId)
    if (!navigated) {
        // 运行中导航按钮已隐藏，走到这里只剩渲染竞态/网络失败（服务端 streaming 409 等）
        useToast().error(t('chat.treeJumpFailed'))
        return
    }
    // 切换后强制滚动到底部（延迟对齐收口至 useScrollManager，切会话时自动回收防跨会话误滚）
    scrollToBottom(true)
    scheduleDelayedScrollToBottom(200, true)
}

// 原有的复杂 Session Tree 监听逻辑全部移除
// chatState 内部现在负责在合适时机更新 sessionTree
// HomeView 只需要响应式消费 chatState.sessionTree 即可

// Close dropdown when clicking outside
const handleClickOutside = (event: MouseEvent) => {
    chatHeaderRef.value?.handleClickOutside(event)
    chatInputRef.value?.handleToolbarClickOutside(event)
    if (welcomeAgentDropdownRef.value && !welcomeAgentDropdownRef.value.contains(event.target as Node)) {
        welcomeAgentDropdownRef.value.open = false
    }
}

// Workspace panel 快捷键：
// - Ctrl/Cmd+B 切换面板
// - Ctrl/Cmd+Shift+G 打开面板并切到 Git tab
// - Ctrl/Cmd+Shift+E 打开面板并切到 Files tab
// 在输入框 / contentEditable / IME 输入中不拦截，避免冲突用户编辑。
function handleWorkspaceShortcut(e: KeyboardEvent) {
    if (e.isComposing) return
    const tag = (e.target as HTMLElement | null)?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement | null)?.isContentEditable) return
    if (!(e.ctrlKey || e.metaKey)) return
    if (!e.shiftKey && (e.key === 'b' || e.key === 'B')) {
        e.preventDefault()
        wsPanel.toggle()
        return
    }
    if (e.shiftKey && (e.key === 'g' || e.key === 'G')) {
        e.preventDefault()
        wsPanel.open()
        wsPanel.setTab('git')
        return
    }
    if (e.shiftKey && (e.key === 'e' || e.key === 'E')) {
        e.preventDefault()
        wsPanel.open()
        wsPanel.setTab('files')
    }
}

// Workspace Panel 可见性：
// - 需要已选中 agent（面板内容依赖 agent workspace）
// - canShow 不含 isOpen：供移动端 drawer DOM 始终挂载，让 daisyUI drawer-toggle
//   动画能走；isOpen 仅影响 PC 内联 panel 是否 mount。
const currentSessionCaps = computed(() => getSessionCapabilities(chatState.currentSession))

const canShowWorkspacePanel = computed(() =>
    Boolean(chatState.agentsSelectedId) && currentSessionCaps.value.workspace,
)
const showWorkspacePanel = computed(() =>
    wsPanel.isOpen.value && canShowWorkspacePanel.value,
)

// 移动端判断与 tailwind lg 断点一致（1024px）
const isMobile = useMediaQuery('(max-width: 1023px)')
const mobileTopViews = computed(() => isMobile.value && chatState.sessionKey
    ? getExtensionViewsBySlot('chat-mobile-top', { sessionOwner: currentSessionOwner.value, sessionCategory: chatState.currentSession?.sessionCategory })
    : [])
const overlayHeader = computed(() => mobileTopViews.value.some(v => v.overlayHeader === true))
const showWorkspaceViewer = computed(() => wsViewer.isActive.value)

// 移动端：viewer 打开 / 切换 target 时自动关 drawer。
// drawer 是从右侧滑出占满屏的，viewer 也是全屏替代主区，不关会被 drawer 盖不可见。
// 这里 watch viewer.current（而非 isActive）以便同样在从一个文件切到另一个时也生效。
watch(() => wsViewer.current.value, (curr) => {
    if (curr && isMobile.value) {
        wsPanel.close()
    }
})

// 移动端 drawer 内容懒加载：只有用户第一次打开过（isOpen 变 true）才挂载 WorkspacePanel，
// 之后保持挂载利用缓存。这样未访问过 drawer 的用户不会付出任何 tree/repos 请求代价。
// daisyUI 的动画作用于 drawer-side > *:first-child，包一层 v-if 不影响滑入动画。
// 注意：声明必须在下面的 isMobile watch 之前——watch 带 immediate: true，回调在
// 注册点同步执行，前向引用会触发 TDZ ReferenceError（桌面端 isMobile 初值 false
// 必走赋值分支）。
const mobilePanelMounted = ref(false)
// 移动端进入时强制收起 drawer：
// store.workspacePanel.open 是跨会话持久化的，适合 PC 记忆侧栏布局，
// 但移动端不应该在加载 / 视口变窄时默认展开盖住全屏。
// 规则：只要 isMobile 由 false→true（含初始）且 drawer 是开的 → close 一次。
// 回桌面时卸载 drawer 实例：否则 PC panel（lg 以上可见）与 drawer 内的 panel
// 双实例同时挂载，各自 onMounted / 响应式订阅常驻后台重复拉数据。store 是
// 模块级单例，卸载不丢缓存，重挂载近零成本。
watch(isMobile, (mobile) => {
    if (mobile && wsPanel.isOpen.value) {
        wsPanel.close()
    }
    if (!mobile) mobilePanelMounted.value = false
}, { immediate: true })
// 懒加载置位仅限移动端：桌面端打开的是 PC 实例（!isMobile），这里置 true 会把
// drawer 里被 lg:hidden CSS 隐藏的第二个实例也挂出来——双份 onMounted / 订阅 /
// 请求，且这个隐藏实例要等到下一次 isMobile 翻转才会被卸载。
watch(() => wsPanel.isOpen.value, (open) => {
    if (open && isMobile.value) mobilePanelMounted.value = true
}, { immediate: true })

// Session / Agent 切换时关闭 viewer：
// - 设计决定（与用户确认）：切 session 一律关 viewer，不区分是否同 agent。
//   理由是 viewer 全屏占据主区，切换 session 通常意味着想看另一个会话上下文。
// - 同时监听 agentId：覆盖 /new 路由上用 ChatHeader dropdown 切 agent（sessionKey 不变但
//   workspace 换了）的场景，避免遗留一个针对旧 workspace 的 viewer 路径。
// - dirty 提示：有未保存改动 toast 告知，但不阻塞切换（已经发生）。
// - watch 默认非 immediate，mount 时不会误触发，无需 prev 守卫。
watch(
    [() => chatState.sessionKey, () => chatState.agentsSelectedId],
    ([nextSession, nextAgent], [prevSession, prevAgent]) => {
        if (nextSession === prevSession && nextAgent === prevAgent) return
        if (!wsViewer.isActive.value) return
        const dirty = wsViewer.dirty.value
        if (dirty) {
            useToast().warning(t('workspace.discardedDirty', { path: dirty.path }))
        }
        wsViewer.close()
    },
)

onMounted(() => {
    document.addEventListener('click', handleClickOutside)
    window.addEventListener('keydown', handleWorkspaceShortcut)
    setupScrollWatchers()
    // 重新挂载时恢复滚动位置（从智能体等非 HomeView 路由返回时需要）
    // 路由 watcher (immediate) 在 setup 阶段触发时 session 切换 watcher 尚未注册，
    // 需要在 onMounted 时兜底恢复。
    restoreIfSaved()
})

onUnmounted(() => {
    treeJumpDisposed = true
    readSelectionDisposed=true
    if(activeReadSelection===explicitUnreadSelection.value)explicitUnreadSelection.value=undefined
    routeWatchSeq++
    activeTreeJumps.value.clear()
    document.removeEventListener('click', handleClickOutside)
    window.removeEventListener('keydown', handleWorkspaceShortcut)
    clearLightboxSyncTimer()
    if (flashTimer !== null) {
        clearTimeout(flashTimer)
        flashTimer = null
    }
    setLightboxSources([])
})



let routeWatchSeq = 0
const routeSessionLoads = new Map<string, { gateway: string; promise: Promise<void> }>()

// Deliberate navigation is a separate, one-shot read gesture. Android WebView may
// report no focus even after a user tap; an offscreen virtual-list sentinel is
// also not proof that the user failed to open the conversation. Automatic read
// still uses the strict existing visibility/focus/geometry check.
let readSelectionDisposed=false
let activeReadSelection:typeof explicitUnreadSelection.value
const readGatewayKey=()=>JSON.stringify([gatewayEpoch.value,settingsStore.activeGatewayId,settingsStore.apiBaseUrl,settingsStore.token])
watch([explicitUnreadSelection,()=>route.fullPath,readGatewayKey],async ([intent])=>{
    if(!intent)return
    activeReadSelection=intent
    const current=()=>!readSelectionDisposed&&explicitUnreadSelection.value===intent&&intent.gateway===readGatewayKey()&&
        intent.routePath===route.fullPath&&route.name==='chat'&&route.params.sessionkey===intent.sessionId&&Date.now()<intent.expiresAt
    const clear=()=>{if(explicitUnreadSelection.value===intent)explicitUnreadSelection.value=undefined}
    if(!current()){clear();return}
    try{
        await nextTick()
        const pending=routeSessionLoads.get(intent.sessionId)
        if(pending)await pending.promise
        const entryId = String(intent.entryId)
        if (!current() || currentUnreadReply.value !== entryId) return
        // The next queued run can already be streaming. Verify the tapped reply
        // against its persisted branch without replacing live messages/tool state.
        const snapshot = await chatState.loadChatHistory(intent.sessionId, 'read')
        await nextTick()
        if (!current() || !snapshot?.messages?.some(m => m.role === 'assistant' && m.entryId === entryId)) return
        await acknowledgeReply(entryId, snapshot.branchId, true)
    }catch{/* History/navigation failures cannot acknowledge a reply. */}finally{clear()}
},{flush:'post',immediate:true})


// 路由变化 → 切换会话（核心路由处理逻辑）；query.agent 入 watch 源：
// 已在 /new 页时点击其他 agent 的分组「+」按钮也能重新选中目标 agent
watch(() => [route.params.sessionkey, route.path, route.query.agent, route.query.entry, route.query.searchJump], async ([sessionkey]) => {
    const seq = ++routeWatchSeq
    const entry = typeof route.query.entry === 'string' && /^\d+$/.test(route.query.entry) ? route.query.entry : null
    const gatewayKey = () => JSON.stringify([gatewayEpoch.value, settingsStore.activeGatewayId, settingsStore.apiBaseUrl, settingsStore.token])
    const gateway = gatewayKey()
    const stillCurrent = () => !treeJumpDisposed && seq === routeWatchSeq && chatState.sessionKey === sessionkey && gatewayKey() === gateway
    const jumpSearch = async () => {
        if (!entry || !stillCurrent()) return
        await nextTick()
        if (stillCurrent()) await handleJumpToTreeEntry(entry, stillCurrent)
    }
    // 路由切换（离开 /new、变更 query.agent 或切走会话）立即作废未发送成功的复用会话引用
    reusableNewSession = null

    // /new 路由 → 创建新会话
    if (isNewSession(route)) {
        // ?agent=<id>（侧栏分组组头「+」按钮入口）最优先，仅当其存在于列表时生效。
        // 其二：复用用户上次在欢迎页下拉里明确选过的 agent（settingsStore 按网关模式
        // 分字段持久化，已删除则跳过）。两者都没有时才回落第一个 agent。
        // 注意不沿用「上一个会话的 agent」：只有下拉里的显式选择才被记住
        // （+ 入口的 ?agent= 仅当次生效，不写回存储，避免改变默认选择）。
        const requestedAgent = typeof route.query.agent === 'string' ? route.query.agent : ''
        const knownRequested = requestedAgent && agentsState.agentsList.some(a => a.id === requestedAgent)
        const rememberedAgent = settingsStore.activeGateway?.lastNewSessionAgentId ?? ''
        const knownRemembered = rememberedAgent && agentsState.agentsList.some(a => a.id === rememberedAgent)
        const defaultAgentId = agentsState.agentsList[0]?.id ?? ''
        const targetAgentId = knownRequested ? requestedAgent : (knownRemembered ? rememberedAgent : defaultAgentId)
        if (targetAgentId) {
            chatState.selectAgent(targetAgentId)
            setCurrentAgent(targetAgentId)
            await loadCommands(targetAgentId)
            if (seq !== routeWatchSeq || !isNewSession(route)) return
        }
        await chatState.createNewSession()
        // 恢复 /new 页遗留的输入草稿
        restoreSessionDraft()
        return
    }

    // 路由中有 sessionKey → 切换到该会话（setSessionKey 内部会处理 currentSession / currentAgent）
    if (sessionkey && typeof sessionkey === 'string') {
        // 优化：如果 sessionKey 未变则跳过加载，但恢复滚动位置
        // （从首页/消息等路由返回时，HomeView 不会卸载，scrollTop 可能已重置）
        const previousLoad = routeSessionLoads.get(sessionkey)
        const pending = previousLoad?.gateway === gateway ? previousLoad.promise : undefined
        const sameSession = chatState.sessionKey === sessionkey
        if (sameSession && !pending) {
            applyPendingPrefillForSession(sessionkey)
            if (entry) await jumpSearch()
            else restoreIfSaved()
            return
        }
        // setSessionKey synchronously updates sessionKey before history is loaded. A second
        // result in the same session must await that load instead of navigating an empty branch.
        if (sameSession && pending) {
            await pending
        } else {
            const promise = (async () => {
                await chatState.setSessionKey(sessionkey)
                if (pending) await pending
            })()
            const load = { gateway, promise }
            routeSessionLoads.set(sessionkey, load)
            try { await promise }
            finally {
                if (routeSessionLoads.get(sessionkey) === load) routeSessionLoads.delete(sessionkey)
            }
        }
        if (!stillCurrent()) return
        // 恢复该会话的输入草稿
        restoreSessionDraft()
        setCurrentAgent(chatState.agentsSelectedId || undefined)
        await loadCommands(chatState.agentsSelectedId || undefined)
        await jumpSearch()
        return
    }

    // 没有指定 sessionKey，执行默认行为
    await applyDefaultSessionBehavior()

}, { immediate: true })



// 首页默认行为：始终打开新会话页
async function applyDefaultSessionBehavior() {
    router.replace({ path: NEW_SESSION_PATH })
}
</script>

<template>
    <div class="h-full w-full flex">
        <!-- 移动端侧栏抽屉已上提到 MobileLayout（全视图共享），HomeView 不再挂自己的副本 -->

        <!-- Chat Area：viewer 打开时以全屏覆盖层盖住整列（header/主区/输入框），
             聊天区 DOM 始终保持挂载 -->
        <div data-seed-content-area="chat" class="relative flex-1 flex flex-col h-full min-w-0">

            <!-- Header：panel toggle / 主题 / 会话树 / 通知都依赖它；viewer 打开时被覆盖 -->
            <div :class="overlayHeader ? 'chat-header-overlay absolute inset-x-0 top-0 z-20 pointer-events-none' : 'contents'">
            <ChatHeader ref="chatHeaderRef" @open-session-tree="openSessionTree"
                :session-name="currentSessionName" :panel-visible="showWorkspacePanel"
                :hide-border="mobileTopViews.some(v => v.hideHeaderBorder === true)" />
            <ExtensionViewHost v-for="v in mobileTopViews" :key="v.extensionId + ':' + v.id + ':' + (v.hash ?? '')"
                class="shrink-0 w-full min-w-0" :entry="v" :view-props="{ sessionKey: chatState.sessionKey, agentId: chatState.agentsSelectedId }" />
            </div>

            <!-- Main content area: chat messages -->
            <div class="relative flex-1 flex flex-col min-h-0">
                <!-- 桌面端 session tree rail（minimap）：仅消息列表分支显示，
                     绝对定位在非滚动祖先上，不随消息区滚动 -->
                <SessionTreeRail
                    v-if="settingsStore.isSessionTreeRailVisible && !showWorkspaceViewer && !isLoading && !isNewSessionPage && !isCreatingSession && sessionTreeItems.length > 0"
                    :items="sessionTreeItems"
                    :active-entry-id="virtualMessageListRef?.activeEntryId ?? null"
                    @jump-to-entry="handleJumpToTreeEntry" />
                <!-- Loading state -->
                <div v-if="isLoading" class="flex-1 flex items-center justify-center">
                    <span class="loading loading-spinner loading-lg"></span>
                </div>

                <!-- 新会话欢迎页：居中问候语 + agent 下拉 + 输入框 -->
                <div v-else-if="isNewSessionPage || isCreatingSession"
                    class="welcome-scene relative flex-1 flex flex-col items-center  px-4 py-6 overflow-y-auto">
                    <!-- 氛围光晕改为容器背景绘制（.welcome-scene，见 main.css），不再用独立装饰层 -->
                    <!-- 内层撑满高度（flex-1）：让下面的空隙按“高度”参与布局，
                         输入框才能像会话页那样锚定底边、向上扩展（见两处空隙注释） -->
                    <div class="relative w-full max-w-2xl sm:max-w-3xl lg:max-w-4xl flex-1 flex flex-col">
                        <!-- 上方弹性空隙：与下方空隙一起把「图标+问候语」居中在输入框上方空间 -->
                        <div class="flex-1" aria-hidden="true"></div>
                        <img src="/welcome-s.png" alt="" aria-hidden="true" class="welcome-s-icon mx-auto w-24 h-24 sm:w-40 sm:h-40" />
                        <h1 class="welcome-title text-xl sm:text-3xl font-bold text-center mt-8">{{ $t(greetingKey) }}</h1>

                        <!-- 弹性空隙：输入框长高时收缩这里，使输入框底边不动、向上扩展，
                             与会话页底栏输入框行为一致；移动端键盘(resizes-content)弹出时
                             整个 flex 链变矮，输入框随之上浮，不会被键盘盖住 -->
                        <div class="flex-1 min-h-4" aria-hidden="true"></div>

                        <ChatInput ref="chatInputRef" centered class="welcome-fade welcome-delay" :is-busy="isBusy"
                            :disabled="isCreatingSession" :overlay-active="showWorkspaceViewer" @send="handleSend" @stop="handleStop">
                            <template #top>
                                <details ref="welcomeAgentDropdownRef" class="dropdown px-2 pt-1.5">
                                    <summary class="btn btn-ghost btn-sm gap-1.5 list-none px-2 h-auto min-h-0 font-normal">
                                        <FolderIcon class="h-4 w-4 opacity-70" />
                                        <span class="font-medium">{{ agentsState.agentsList.length ? (selectedAgentName || $t('agent.assistant')) : $t('agent.noAgents') }}</span>
                                        <ChevronDownIcon class="h-3.5 w-3.5 shrink-0 opacity-60" />
                                    </summary>
                                    <ul
                                        class="dropdown-content menu bg-base-100 rounded-box z-50 w-52 p-2 shadow-lg border border-base-300">
                                        <li v-for="agent in agentsState.agentsList" :key="agent.id">
                                            <a @click="selectWelcomeAgent(agent.id)"
                                                class="flex justify-between items-center"
                                                :class="{ 'active': chatState.agentsSelectedId === agent.id }">
                                                <span>{{ agent.name }}</span>
                                                <CheckIcon v-if="chatState.agentsSelectedId === agent.id"
                                                    class="h-4 w-4" />
                                            </a>
                                        </li>
                                        <li class="mt-1 border-t border-base-300 pt-1">
                                            <a @click="showAgentFormModal = true"
                                                class="flex items-center gap-2 text-base-content/80">
                                                <FolderOpenIcon class="h-4 w-4 opacity-70" />
                                                <span>{{ $t('agent.addTitle') }}</span>
                                            </a>
                                        </li>
                                    </ul>
                                </details>
                            </template>
                        </ChatInput>

                        <!-- 底部固定空隙（约屏高 1/3）：锚定输入框底边的视觉位置。
                             必须是固定值而非 flex：只有它不随输入框长高而变化，
                             增高才会全部向上释放；百分比基于高度，键盘弹出视口变矮时随之收缩 -->
                        <div class="h-[40%] sm:h-[45%]" aria-hidden="true"></div>
                    </div>
                </div>

                <!-- Chat messages - only this area scrolls（viewer 打开时保持挂载，仅被覆盖层遮盖） -->
                <div v-else ref="messagesContainerRef" class="flex-1 overflow-y-auto p-2 md:p-4 relative" :class="overlayHeader && 'pt-14 md:pt-16'">
                    <!-- lg:pl-4：给左侧 SessionTreeRail 预留列空间，避免与消息内容重叠；rail 关闭时同步取消 -->
                    <div class="mx-auto w-full" :class="{ 'lg:pl-4': settingsStore.isSessionTreeRailVisible }">
                        <VirtualMessageList ref="virtualMessageListRef" :messages="processedMessages" :settled-messages="settledMessages" :is-busy="isBusy"
                            :scroll-container="messagesContainerRef" :flash-entry-id="flashEntryId" :read-entry-id="observableReply" @reply-visible="onReplyVisible"
                            :get-branch-info="getBranchInfo" @copy="copyMessage" @read-aloud="readAloud"
                            @retry="retryMessage" @edit="editMessage"
                            @fork="forkMessage" @navigate-branch="navigateBranch" @messaging-retry="retryMessagingMessage" @messaging-dismiss="chatState.dismissMessagingMessage" />
                        <!-- 通用消息流底部扩展槽位（chat-message-footer，如群聊成员等待气泡） -->
                        <template v-for="v in messageFooterViews" :key="`${v.extensionId}:${v.id}:${v.hash ?? ''}`">
                            <ExtensionViewHost
                                :entry="v"
                                :view-props="{ sessionKey: chatState.sessionKey }"
                            />
                        </template>
                    </div>

                    <!-- Scroll to bottom FAB -->
                    <Transition name="fade-up">
                        <button v-if="userScrolledUp" @click="scrollToBottom(true)"
                            class="sticky bottom-4 left-1/2 -translate-x-1/2 btn btn-circle btn-sm bg-base-200 hover:bg-base-300 text-base-content border border-base-300 shadow-lg opacity-90 hover:opacity-100 transition-all duration-200 z-10"
                            :title="$t('common.scrollToBottom')">
                            <ChevronDoubleDownIcon class="h-4 w-4" />
                        </button>
                    </Transition>
                </div>
            </div>

            <!-- 输入框上方扩展 dock 区（各 widget 自决定显隐，新会话页不挂载） -->
            <ChatDockArea v-if="!isNewSessionPage && !isCreatingSession" />

            <!-- 归属扩展已禁用时的通用只读提示条（零具体扩展特判） -->
            <div v-if="!isNewSessionPage && !isCreatingSession && isOwnerExtensionDisabled"
                class="mx-auto w-full max-w-3xl px-3 pb-1">
                <div class="alert alert-warning text-xs py-2 px-3">
                    <span>{{ $t('extensions.ownerDisabledBanner', { id: currentSessionOwner || '' }) }}</span>
                </div>
            </div>

            <!-- ChatInput：非新会话页固定在底部（新会话页的输入框居中展示在欢迎区）。viewer 打开时被覆盖 -->
            <ChatInput v-if="!isNewSessionPage && !isCreatingSession" ref="chatInputRef" :is-busy="isBusy"
                :disabled="isOwnerExtensionDisabled || chatState.editReconciling" :overlay-active="showWorkspaceViewer" @send="handleSend" @stop="handleStop" />

            <!-- Workspace Viewer：常态内联覆盖 Chat Area 列（absolute inset-0 z-30，保持聊天区挂载与 scrollTop，
                 保留侧栏/WorkspacePanel/WindowControls 与移动端抽屉 z-[100]）；从扩展弹层（TraceDrawer/Modal/Drawer）内打开时
                 提升为全视口 fixed inset-0 z-[135]（位于 TraceDrawer z-[125] 之上、MediaPreviewOverlay z-[140] 之下） -->
            <WorkspaceViewer v-if="showWorkspaceViewer" :agent-id="chatState.agentsSelectedId || ''"
                :panel-visible="wsViewer.elevated.value || showWorkspacePanel"
                :class="wsViewer.elevated.value ? 'fixed inset-0 z-[135]' : 'absolute inset-0 z-30'" />

            <!-- MediaPreviewOverlay 已提升至 MainLayout 全局挂载，供任意路由与扩展弹层复用 -->

            <SessionTreeModal :open="showSessionTreeModal" :entries="chatState.sessionTree"
                :leaf-id="chatState.sessionLeafId" :busy="sessionTreeBusy"
                @close="showSessionTreeModal = false" @jump-to-entry="handleJumpToTreeEntry" />
        </div>

        <WorkspacePanel v-if="showWorkspacePanel && !isMobile" :agent-id="chatState.agentsSelectedId || ''"
            class="hidden lg:contents" />

        <!-- Workspace Panel (移动端右侧 drawer，与 AppSidebar 左侧 drawer 的模式一致)
             drawer-end 让它从右侧滑出。canShow 不含 isOpen： DOM 常驻才能走 daisyUI 动画。
             :checked 反映 store 状态、@change 接住点击 overlay 隐含的 toggle。
             内层 v-if="mobilePanelMounted" 实现懒加载：未访问过 drawer 的用户不走任何 fetch。 -->
        <div v-if="canShowWorkspacePanel" class="drawer drawer-end lg:hidden absolute inset-0 pointer-events-none z-[100]">
            <input id="workspace-drawer" type="checkbox" class="drawer-toggle pointer-events-auto"
                :checked="wsPanel.isOpen.value"
                @change="(e: Event) => (e.target as HTMLInputElement).checked ? wsPanel.open() : wsPanel.close()" />
            <div class="drawer-side pointer-events-auto h-full">
                <label for="workspace-drawer" :aria-label="$t('common.close')" class="drawer-overlay app-backdrop"></label>
                <!-- 90vw：四 tab（群/智能体/文件/Git）图标+文字在移动端不换行；500px 上限防平板过宽 -->
                <div class="h-full bg-base-100" style="width: min(90vw, 500px)">
                    <WorkspacePanel v-if="mobilePanelMounted" :agent-id="chatState.agentsSelectedId || ''"
                        :mobile="true" />
                </div>
            </div>
        </div>
        <!-- Workspace context menu (PC 右键 + 移动端 kebab 共用同一实例，
             Teleport 到 body 上避免被 panel / drawer 的 overflow-hidden 裁切) -->
        <WorkspaceContextMenu />

        <!-- 「选择文件夹」入口直接打开智能体创建弹窗（创建弹窗内嵌路径校验与预填） -->
        <AgentFormModal v-if="showAgentFormModal" :show="showAgentFormModal" mode="add" @close="showAgentFormModal = false"
            @saved="onWorkspaceCreated" />
    </div>
</template>

<style scoped>
.chat-header-overlay :deep(:is(button, a, input, select, textarea, label, [role="button"], [role="link"], [role="tooltip"][aria-hidden="false"]):not(.pointer-events-none)) {
    pointer-events: auto;
}
</style>
