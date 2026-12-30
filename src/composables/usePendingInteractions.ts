/**
 * 输入框上方「待处理交互」导航的数据源：当前分支可见的交互卡 ∩ 各扩展 pending 账本。
 *
 * - 卡片来源：chatMessages 中注册了 message-block 视图的 custom_message.content.interaction，
 *   归属扩展由视图清单解析（不写死扩展 ID）；
 * - pending 来源：按扩展批量 GET /api/extensions/:id/sessions/:sessionId/interactions，
 *   与可见卡片取交集后才进入列表（其它分支 / 已离开历史的交互不显示）；
 * - 刷新触发（事件驱动，无定时轮询，也不订阅具体扩展事件名）：
 *   切会话或网关、消息历史整体替换/清空（useChatState 的 settledRevision：含扩展通用
 *   refreshMessages 广播促成的补拉）、busy → idle、排队队列变化（撤回/清空未投递的回答）、
 *   卡片或其归属变化、回到前台。
 *   流式逐字增量只写 chatStream，不触碰下列任一触发源。
 */
import { computed, getCurrentScope, onScopeDispose, watch, type ComputedRef } from 'vue'
import { apiGet } from './api-client'
import { gatewayEpoch } from './extensions/extension-runtime'
import { createPendingInteractionsTracker, type PendingInteractionsTarget } from './pending-interactions'
import { useChatState } from './useChatState'
import { findMessageBlockView } from '../extensions/extension-registry'
import { useUiSettingsStore } from '../stores/setting'
import {
    collectInteractionCards,
    groupCardsByExtension,
    interactionCardsSignature,
    intersectPendingInteractions,
    type InteractionCard,
} from '../utils/chat-interactions'

const fetchExtensionInteractions = (extensionId: string, sessionId: string, signal: AbortSignal) =>
    apiGet<unknown>(
        `/api/extensions/${encodeURIComponent(extensionId)}/sessions/${encodeURIComponent(sessionId)}/interactions`,
        true,
        signal,
    )

export function usePendingInteractions(): { items: ComputedRef<InteractionCard[]> } {
    const chatState = useChatState()
    const settings = useUiSettingsStore()
    const tracker = createPendingInteractionsTracker(fetchExtensionInteractions)

    const cards = computed(() => collectInteractionCards(
        chatState.chatMessages,
        customType => findMessageBlockView(customType)?.extensionId,
    ))
    // 作用域 = 网关身份（epoch + 网关 id + API 地址，不含明文 token）+ 会话 + 实际分支：切分支即换账本
    const target = computed<PendingInteractionsTarget>(() => ({
        scope: JSON.stringify([gatewayEpoch.value, settings.activeGatewayId, settings.apiBaseUrl, chatState.sessionKey, chatState.settledBranchId]),
        sessionId: chatState.sessionKey,
        groups: groupCardsByExtension(cards.value),
    }))
    const items = computed(() => intersectPendingInteractions(cards.value, tracker.pending.value))

    // 同一 flush 内多个触发源同时命中（切会话同时改作用域与 settledRevision）只加载一次：
    // 否则第二次起命中在飞态只落为 queued 补拉，多拉一轮纯冗余
    let refreshQueued = false
    const refresh = () => {
        if (refreshQueued) return
        refreshQueued = true
        queueMicrotask(() => {
            if (!refreshQueued) return
            refreshQueued = false
            tracker.load(target.value)
        })
    }

    // 立即作废旧分支账本（即使继承历史的卡片 ID 完全相同）。新查询等本轮状态全部更新。
    watch([() => target.value.scope, () => settings.token], () => tracker.dispose(), { flush: 'sync' })

    // 作用域变化 / 卡片增删或归属变化（新卡片实时到达、切分支、ui-manifest 晚于消息）
    watch(
        () => JSON.stringify([target.value.scope, interactionCardsSignature(cards.value)]),
        refresh,
        { immediate: true },
    )
    watch(() => settings.token, refresh)
    // 消息历史整体替换 / 清空：done 补拉、abort 快照、切分支、/reset，以及扩展通用
    // refreshMessages 广播促成的补拉（都由 useChatState 计入 settledRevision）
    watch(() => chatState.settledRevision, refresh)
    // busy → idle：run 收尾（含被停止、排队回答未投递的情况）
    watch(() => chatState.chatSending || Boolean(chatState.chatRunId), (busy, wasBusy) => {
        if (wasBusy && !busy) refresh()
    })
    // 排队队列变化：撤回 / 清空尚未投递的回答后，面板回到待回答
    watch(() => chatState.pendingQueue, refresh)

    // 回到前台：切回标签页 / 窗口重新获得焦点（移动端 WebView 同样触发 visibilitychange）
    const onVisibilityChange = () => {
        if (document.visibilityState === 'visible') refresh()
    }
    const hasDocument = typeof document !== 'undefined'
    const hasWindow = typeof window !== 'undefined'
    if (getCurrentScope()) {
        if (hasDocument) document.addEventListener('visibilitychange', onVisibilityChange)
        if (hasWindow) window.addEventListener('focus', refresh)
        onScopeDispose(() => {
            if (hasDocument) document.removeEventListener('visibilitychange', onVisibilityChange)
            if (hasWindow) window.removeEventListener('focus', refresh)
            refreshQueued = false
            tracker.dispose()
        })
    }

    return { items }
}
