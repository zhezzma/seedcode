<script setup lang="ts">
/**
 * ExtensionOverlayHost — 宿主统一托管的扩展弹层与通用只读轨迹抽屉。
 *
 * 1. activeModal：桌面端居中弹窗 / 移动端适配弹层；
 * 2. activeDrawer：桌面端右侧滑出 Drawer / 移动端全屏层；
 * 3. activeTraceDrawer：通用只读轨迹回放抽屉原语（零具体扩展知识，通过调用方注入的
 *    fetchEntries / subscribeDelta / headerView 驱动）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { XMarkIcon } from '@heroicons/vue/24/outline'
import {
    activeDrawer,
    activeModal,
    activeTraceDrawer,
    createHostContext,
} from '../../extensions/extension-runtime'
import { hasOpenNativeDialog } from '../../extensions/host-capabilities'
import ExtensionViewHost from './ExtensionViewHost.vue'
import MessageBubble from '../chat/MessageBubble.vue'
import { createContentConverter, type DisplayMessage } from '../../composables/useChatMessages'
import { clearSurfacesByPrefix } from '../../composables/useA2UISurfaces'
import { useTTS } from '../../composables/useTTS'
import { useMediaPreview } from '../../composables/useMediaPreview'
import { writeClipboard } from '../../utils/clipboard'
import { projectTraceEntriesToMessages } from '../../utils/trace-messages'
import type { TraceDrawerDeltaPayload } from '../../extensions/types'

const { t, te } = useI18n()
const { readAloud: ttsReadAloud } = useTTS()
const { lightboxOpen, fileViewerOpen } = useMediaPreview()

const modalSizeClass = computed(() => {
    switch (activeModal.value?.size) {
        case 'sm': return 'max-w-sm'
        case 'md': return 'max-w-md'
        case 'xl': return 'max-w-4xl'
        default: return 'max-w-2xl'
    }
})

const drawerWidthClass = computed(() => {
    switch (activeDrawer.value?.width) {
        case 'md': return 'w-full sm:w-[420px]'
        case 'xl': return 'w-full sm:w-[760px]'
        default: return 'w-full sm:w-[560px]'
    }
})

// ── 通用只读 TraceDrawer 状态机 ──────────────────────────────────────────────
const TERMINAL_TRACE_STATUSES = new Set(['completed', 'error', 'failed', 'aborted', 'idle', 'orphaned', 'faulted'])
const RECONCILE_INTERVAL_MS = 8000

const activeTraceTabId = ref('')
const traceLoading = ref(false)
const traceLoadError = ref('')
const traceErrorStatus = ref(0)
const traceRawEntries = shallowRef<any[]>([])
const traceOffset = ref(0)
const traceTabStatusOverride = ref<string | undefined>(undefined)
const traceTabStatusMap = reactive<Record<string, string>>({})
const traceTabTurnsOverride = ref<number | undefined>(undefined)
const traceTabTurnsMap = reactive<Record<string, number>>({})
const traceTabDone = ref(false)
const traceScrollRef = ref<HTMLElement | null>(null)
const traceFollowTail = ref(true)

let traceUnsubDelta: (() => void) | null = null
let traceDrawerDisposers = new Set<() => void>()
let traceReconcileTimer: ReturnType<typeof setInterval> | null = null
let traceFetchSeq = 0
let traceIncrementalInFlight = false
let traceDeltaPending = false
const traceLiveStatusSeq = new Map<string, number>()
const traceLiveTurnsSeq = new Map<string, number>()

const activeTraceTab = computed(() => {
    const opts = activeTraceDrawer.value?.options
    if (!opts || !opts.tabs.length) return null
    return opts.tabs.find((t) => t.id === activeTraceTabId.value) ?? opts.tabs[0]
})

const effectiveTraceStatus = computed(() =>
    traceTabStatusOverride.value
    ?? (activeTraceTabId.value ? traceTabStatusMap[activeTraceTabId.value] : undefined)
    ?? activeTraceTab.value?.status,
)

const effectiveTraceTab = computed(() => {
    const tab = activeTraceTab.value
    if (!tab) return null
    const status = effectiveTraceStatus.value
    const turns = traceTabTurnsOverride.value ?? traceTabTurnsMap[tab.id] ?? tab.turns
    return {
        ...tab,
        ...(status !== undefined ? { status } : {}),
        ...(turns !== undefined ? { turns } : {}),
    }
})

const traceActive = computed(() => {
    if (traceTabDone.value) return false
    const st = effectiveTraceStatus.value
    return Boolean(st && !TERMINAL_TRACE_STATUSES.has(st))
})

const activeTraceStatusBadge = computed<{ label: string; cls: string } | null>(() => {
    const st = effectiveTraceStatus.value
    if (!st) return null
    const i18nKey = `agentTrace.status.${st}`
    const label = te(i18nKey) ? t(i18nKey) : st
    switch (st) {
        case 'completed':
            return { label, cls: 'badge-success' }
        case 'error':
        case 'failed':
        case 'aborted':
            return { label, cls: 'badge-error' }
        case 'thinking':
        case 'working':
        case 'running':
            return { label, cls: 'badge-info' }
        case 'tool_running':
            return { label, cls: 'badge-warning' }
        default:
            return { label, cls: 'badge-ghost' }
    }
})

const activeTraceTurns = computed(() => {
    const raw = traceTabTurnsOverride.value
        ?? (activeTraceTabId.value ? traceTabTurnsMap[activeTraceTabId.value] : undefined)
        ?? activeTraceTab.value?.turns
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0
})

const showTraceSubHeader = computed(() =>
    Boolean(
        activeTraceTab.value && (
            activeTraceDrawer.value?.options.headerView
            || activeTraceStatusBadge.value
            || activeTraceTurns.value > 0
            || activeTraceTab.value.subtitle
        ),
    ),
)

const traceMessages = computed<DisplayMessage[]>(() => {
    const renderedSurfaces = new Set<string>()
    const convert = createContentConverter(renderedSurfaces, { namespacePrefix: 'trace:' })
    return projectTraceEntriesToMessages(traceRawEntries.value, convert)
})

function scrollTraceToBottom() {
    if (!traceFollowTail.value) return
    void nextTick(() => {
        const el = traceScrollRef.value
        if (el) el.scrollTop = el.scrollHeight
    })
}

function onTraceScroll() {
    const el = traceScrollRef.value
    if (!el) return
    traceFollowTail.value = el.scrollHeight - el.scrollTop - el.clientHeight < 60
}

function stopTraceReconcile() {
    if (traceReconcileTimer) {
        clearInterval(traceReconcileTimer)
        traceReconcileTimer = null
    }
}

function syncTraceReconcile() {
    stopTraceReconcile()
    const opts = activeTraceDrawer.value?.options
    if (!opts || !traceActive.value) return
    traceReconcileTimer = setInterval(() => {
        if (!activeTraceDrawer.value || !traceActive.value) {
            stopTraceReconcile()
            return
        }
        if (traceLoading.value || traceIncrementalInFlight || !activeTraceTabId.value) return
        void loadTraceEntries(activeTraceTabId.value, false)
    }, RECONCILE_INTERVAL_MS)
}

function applyTraceMetaUpdate(meta: { status?: string; done?: boolean; turns?: number }, tabId = activeTraceTabId.value): boolean {
    const wasActive = traceActive.value
    const prevStatus = traceTabStatusOverride.value
    const prevDone = traceTabDone.value
    const prevTurns = traceTabTurnsOverride.value
    if (typeof meta.status === 'string') {
        if (tabId) traceTabStatusMap[tabId] = meta.status
        if (tabId === activeTraceTabId.value) {
            traceTabStatusOverride.value = meta.status
        }
    }
    if (typeof meta.turns === 'number' && Number.isFinite(meta.turns)) {
        if (tabId) traceTabTurnsMap[tabId] = meta.turns
        if (tabId === activeTraceTabId.value) {
            traceTabTurnsOverride.value = meta.turns
        }
    }
    if (meta.done === true) {
        traceTabDone.value = true
    } else if (meta.done === false) {
        traceTabDone.value = false
    } else if (typeof meta.status === 'string' && !TERMINAL_TRACE_STATUSES.has(meta.status)) {
        // 后台子代理续跑恢复非终态时解除 done 锁死
        traceTabDone.value = false
    }
    if (!traceActive.value) {
        stopTraceReconcile()
    } else if (!wasActive && traceActive.value) {
        syncTraceReconcile()
    }
    return (
        traceTabStatusOverride.value !== prevStatus
        || traceTabDone.value !== prevDone
        || traceTabTurnsOverride.value !== prevTurns
    )
}

function applyPushedTraceDelta(tabId: string, delta: TraceDrawerDeltaPayload): boolean {
    const metaChanged = (delta.status !== undefined || delta.done !== undefined || delta.turns !== undefined)
        ? applyTraceMetaUpdate(delta)
        : false
    if (!Array.isArray(delta.entries)) {
        // 纯元信息推送（如 ext.subagent_state 无 entries/total）：仅在状态或终态发生变化时触发一次对账 GET，
        // 状态未变时直接返回 true 避免无效轮询风暴
        if (delta.baseOffset === undefined && delta.total === undefined) {
            return !metaChanged
        }
        return false
    }
    const baseOffset = typeof delta.baseOffset === 'number' ? delta.baseOffset : traceOffset.value
    const endOffset = typeof delta.total === 'number' ? delta.total : baseOffset + delta.entries.length
    // 严格游标不变式（对齐原 resolveTraceDelta）：
    // 1. 缺口（baseOffset > local）或服务端收缩（total < local，如 compaction）→ 全量重拉对齐
    if (baseOffset > traceOffset.value || (typeof delta.total === 'number' && delta.total < traceOffset.value)) {
        if (typeof delta.total === 'number' && delta.total < traceOffset.value) {
            void loadTraceEntries(tabId, true)
            return true
        }
        return false
    }
    // 2. 陈旧/重复推送（endOffset <= local）→ noop，绝不截断或倒退已有条目
    if (endOffset <= traceOffset.value) {
        return true
    }
    // 3. 仅截取未消费的新后缀 delta.entries.slice(local - baseOffset) 追加
    const skip = Math.max(0, traceOffset.value - baseOffset)
    const fresh = delta.entries.slice(skip)
    if (fresh.length > 0) {
        traceRawEntries.value = [...traceRawEntries.value, ...fresh]
        scrollTraceToBottom()
    } else if (endOffset > traceOffset.value) {
        // 服务端声明 total 推进但推送未带新条目，交由增量 GET 补齐
        return false
    }
    traceOffset.value = Math.max(traceOffset.value, endOffset)
    return true
}

async function loadTraceEntries(tabId: string, reset: boolean) {
    const opts = activeTraceDrawer.value?.options
    if (!opts || !tabId) return
    if (!reset && (traceLoading.value || traceIncrementalInFlight)) {
        traceDeltaPending = true
        return
    }
    const seq = ++traceFetchSeq
    const reqOffset = reset ? 0 : traceOffset.value
    const startStatusSeq = traceLiveStatusSeq.get(tabId) ?? 0
    const startTurnsSeq = traceLiveTurnsSeq.get(tabId) ?? 0
    if (reset) {
        stopTraceReconcile()
        traceIncrementalInFlight = false
        traceDeltaPending = false
        traceRawEntries.value = []
        traceOffset.value = 0
        traceLoadError.value = ''
        traceErrorStatus.value = 0
        traceTabStatusOverride.value = undefined
        traceTabTurnsOverride.value = undefined
        traceTabDone.value = false
        traceFollowTail.value = true
        traceLoading.value = true
    } else {
        traceIncrementalInFlight = true
    }
    try {
        const res = await opts.fetchEntries(tabId, reqOffset)
        if (seq !== traceFetchSeq) return
        traceLoadError.value = ''
        traceErrorStatus.value = 0
        // 避免陈旧的 fetchEntries 响应覆盖在途期间已到达的实时 subscribeDelta 状态/终态/轮次
        const metaPatch: { status?: string; done?: boolean; turns?: number } = {}
        if ((traceLiveStatusSeq.get(tabId) ?? 0) === startStatusSeq) {
            if (res?.status !== undefined) metaPatch.status = res.status
            if (res?.done !== undefined) metaPatch.done = res.done
        }
        if ((traceLiveTurnsSeq.get(tabId) ?? 0) === startTurnsSeq) {
            if (res?.turns !== undefined) metaPatch.turns = res.turns
        }
        if (metaPatch.status !== undefined || metaPatch.done !== undefined || metaPatch.turns !== undefined) {
            applyTraceMetaUpdate(metaPatch, tabId)
        }
        if (!reset && typeof res?.total === 'number' && res.total < reqOffset) {
            // total 收缩（如 compaction）：全量重拉以重新对齐游标
            traceIncrementalInFlight = false
            void loadTraceEntries(tabId, true)
            return
        }
        const incoming = Array.isArray(res?.entries) ? res.entries : []
        const reportedTotal = typeof res?.total === 'number' ? res.total : reqOffset + incoming.length
        if (reset) {
            clearSurfacesByPrefix('trace:')
            traceRawEntries.value = incoming
            traceOffset.value = typeof res?.total === 'number' ? res.total : incoming.length
            if (incoming.length > 0) scrollTraceToBottom()
        } else if (reportedTotal >= traceOffset.value) {
            // 仅当响应未落后于本地已消费游标时才合并，防止并发推送推进游标后被陈旧 GET 截断覆写
            if (incoming.length > 0) {
                const skip = Math.max(0, traceOffset.value - reqOffset)
                const fresh = incoming.slice(skip)
                if (fresh.length > 0) {
                    traceRawEntries.value = [...traceRawEntries.value, ...fresh]
                    scrollTraceToBottom()
                }
            }
            traceOffset.value = Math.max(traceOffset.value, reportedTotal)
        }
        if (reset) syncTraceReconcile()
    } catch (e: any) {
        if (seq !== traceFetchSeq) return
        traceLoadError.value = e?.message || t('agentTrace.loadFailed')
        traceErrorStatus.value = typeof e?.code === 'number' ? e.code : 0
        // 首拉遇到瞬时网络错误（非 404）且任务仍活跃时继续启动定时对账，避免抽屉永久停摆
        if (reset && traceErrorStatus.value !== 404 && traceActive.value) {
            syncTraceReconcile()
        }
    } finally {
        if (seq === traceFetchSeq) {
            if (reset) traceLoading.value = false
            else traceIncrementalInFlight = false
            if (traceDeltaPending && activeTraceDrawer.value && activeTraceTabId.value === tabId) {
                traceDeltaPending = false
                void loadTraceEntries(tabId, false)
            }
        }
    }
}

function cleanupTraceSubscription() {
    stopTraceReconcile()
    traceUnsubDelta?.()
    traceUnsubDelta = null
    clearSurfacesByPrefix('trace:')
    for (const fn of [...traceDrawerDisposers]) {
        try { fn() } catch { /* ignore */ }
    }
    traceDrawerDisposers.clear()
}

watch(
    () => activeTraceDrawer.value,
    (next) => {
        cleanupTraceSubscription()
        traceFetchSeq++
        traceLoading.value = false
        traceIncrementalInFlight = false
        traceDeltaPending = false
        for (const k of Object.keys(traceTabStatusMap)) delete traceTabStatusMap[k]
        for (const k of Object.keys(traceTabTurnsMap)) delete traceTabTurnsMap[k]
        traceLiveStatusSeq.clear()
        traceLiveTurnsSeq.clear()
        if (!next) {
            activeTraceTabId.value = ''
            traceRawEntries.value = []
            traceOffset.value = 0
            traceLoadError.value = ''
            traceErrorStatus.value = 0
            traceTabStatusOverride.value = undefined
            traceTabTurnsOverride.value = undefined
            traceTabDone.value = false
            return
        }
        for (const tab of next.options.tabs) {
            if (tab.status) traceTabStatusMap[tab.id] = tab.status
            if (typeof tab.turns === 'number' && Number.isFinite(tab.turns)) traceTabTurnsMap[tab.id] = tab.turns
        }
        const firstTabId = next.options.activeTabId || next.options.tabs[0]?.id || ''
        activeTraceTabId.value = firstTabId
        if (firstTabId) void loadTraceEntries(firstTabId, true)
        if (next.options.subscribeDelta) {
            // 为 TraceDrawer 构造绑定自身生命周期的 drawerCtx，防止源工具卡在虚拟列表滚出卸载时断开实时订阅
            const drawerCtx = createHostContext(next.extensionId, {
                instanceDisposers: traceDrawerDisposers,
                existingScopeRef: next.scopeRef,
                isolatedScope: next.isolated,
                fromGlobalView: next.fromGlobalView,
            })
            // 忽略注册瞬间同步重放的缓存事件（刚发出的 reset=true 全量拉取已覆盖 offset=0）
            let subscribing = true
            try {
                traceUnsubDelta = next.options.subscribeDelta((tabId, delta) => {
                    if (subscribing) return
                    if (typeof delta?.status === 'string' || typeof delta?.done === 'boolean') {
                        traceLiveStatusSeq.set(tabId, (traceLiveStatusSeq.get(tabId) ?? 0) + 1)
                    }
                    if (typeof delta?.status === 'string') {
                        traceTabStatusMap[tabId] = delta.status
                    }
                    if (typeof delta?.turns === 'number' && Number.isFinite(delta.turns)) {
                        traceLiveTurnsSeq.set(tabId, (traceLiveTurnsSeq.get(tabId) ?? 0) + 1)
                        traceTabTurnsMap[tabId] = delta.turns
                    }
                    if (tabId !== activeTraceTabId.value) return
                    if (traceLoading.value || traceIncrementalInFlight) {
                        if (delta) applyTraceMetaUpdate(delta, tabId)
                        traceDeltaPending = true
                        return
                    }
                    if (delta && applyPushedTraceDelta(tabId, delta)) {
                        return
                    }
                    void loadTraceEntries(tabId, false)
                }, drawerCtx)
            } catch (e) {
                console.warn('[ExtensionOverlayHost] subscribeDelta failed:', e)
                cleanupTraceSubscription()
            }
            subscribing = false
        }
    },
)

function tabStatusDotClass(tab: { id: string; status?: string }): string {
    const st = traceTabStatusMap[tab.id] ?? tab.status
    switch (st) {
        case 'completed': return 'bg-success'
        case 'error':
        case 'failed':
        case 'aborted': return 'bg-error'
        case 'tool_running': return 'bg-warning animate-pulse'
        case 'thinking':
        case 'working':
        case 'running':
        case 'initializing': return 'bg-info animate-pulse'
        default: return 'bg-base-content/30'
    }
}

function selectTraceTab(tabId: string) {
    if (tabId === activeTraceTabId.value) return
    activeTraceTabId.value = tabId
    void loadTraceEntries(tabId, true)
}

function copyTraceMessage(msg: DisplayMessage) {
    const text = msg.blocks
        .filter((b) => b.type === 'text')
        .map((b) => b.text || '')
        .join('\n')
    writeClipboard(text)
}

function readAloudTraceMessage(msg: DisplayMessage) {
    const text = msg.blocks
        .filter((b) => b.type === 'text')
        .map((b) => b.text || '')
        .join('\n')
    ttsReadAloud(msg.id, text)
}

const onGlobalKeydown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return
    // 让位给更高层级的原生 <dialog open>（如 ConfirmPlugin）或媒体预览/文件查看弹层；
    // hasOpenNativeDialog 含扩展 shadowRoot 穿探，避免与隔离挂载扩展内的 dialog 双重关闭
    if (hasOpenNativeDialog() || lightboxOpen.value || fileViewerOpen.value) return
    if (activeTraceDrawer.value) {
        activeTraceDrawer.value = null
        e.preventDefault()
        e.stopImmediatePropagation()
    } else if (activeModal.value) {
        activeModal.value = null
        e.preventDefault()
        e.stopImmediatePropagation()
    } else if (activeDrawer.value) {
        activeDrawer.value = null
        e.preventDefault()
        e.stopImmediatePropagation()
    }
}

onMounted(() => {
    document.addEventListener('keydown', onGlobalKeydown)
})

onBeforeUnmount(() => {
    document.removeEventListener('keydown', onGlobalKeydown)
    cleanupTraceSubscription()
})
</script>

<template>
    <!-- 1. 宿主托管 Modal（!z-[120] 覆盖 DaisyUI .modal 默认 999，确保层级低于 TraceDrawer/Lightbox） -->
    <div v-if="activeModal" class="modal modal-open !z-[120]">
        <div class="modal-box w-full max-h-[90vh] flex flex-col" :class="modalSizeClass">
            <div class="flex items-center justify-between gap-2 pb-3 border-b border-base-300 shrink-0">
                <h3 class="font-bold text-base truncate">{{ activeModal.title }}</h3>
                <button type="button" class="btn btn-ghost btn-xs btn-circle" @click="activeModal = null">
                    <XMarkIcon class="w-4 h-4" />
                </button>
            </div>
            <div class="flex-1 min-h-0 overflow-y-auto pt-3">
                <ExtensionViewHost
                    :key="`${activeModal.extensionId}:${activeModal.id}`"
                    :module="activeModal.view"
                    :extension-id="activeModal.extensionId"
                    :view-id="activeModal.id"
                    :view-props="activeModal.props"
                    :existing-scope-ref="activeModal.scopeRef"
                    :isolated="Boolean(activeModal.isolated)"
                    :from-global-view="Boolean(activeModal.fromGlobalView)"
                    :close-self="() => { activeModal = null }"
                />
            </div>
        </div>
        <div class="modal-backdrop" @click="activeModal = null"></div>
    </div>

    <!-- 2. 宿主托管右侧 Drawer（移动端自动全宽） -->
    <div v-if="activeDrawer" class="fixed inset-0 z-[115] flex justify-end">
        <div class="fixed inset-0 bg-black/40" @click="activeDrawer = null"></div>
        <div class="relative z-10 h-full bg-base-100 border-l border-base-300 shadow-2xl flex flex-col" :class="drawerWidthClass">
            <div class="flex items-center justify-between gap-2 px-4 py-3 border-b border-base-300 shrink-0">
                <h3 class="font-semibold text-base truncate">{{ activeDrawer.title }}</h3>
                <button type="button" class="btn btn-ghost btn-xs btn-circle" @click="activeDrawer = null">
                    <XMarkIcon class="w-4 h-4" />
                </button>
            </div>
            <div class="flex-1 min-h-0 overflow-y-auto p-4">
                <ExtensionViewHost
                    :key="`${activeDrawer.extensionId}:${activeDrawer.id}`"
                    :module="activeDrawer.view"
                    :extension-id="activeDrawer.extensionId"
                    :view-id="activeDrawer.id"
                    :view-props="activeDrawer.props"
                    :existing-scope-ref="activeDrawer.scopeRef"
                    :isolated="Boolean(activeDrawer.isolated)"
                    :from-global-view="Boolean(activeDrawer.fromGlobalView)"
                    :close-self="() => { activeDrawer = null }"
                />
            </div>
        </div>
    </div>

    <!-- 3. 通用只读 TraceDrawer 原语（桌面右侧滑出 / 移动端 85vh 底部半屏圆角弹出 + 顶部拖拽关闭热区） -->
    <Transition
        enter-active-class="transition-opacity duration-200"
        leave-active-class="transition-opacity duration-200"
        enter-from-class="opacity-0"
        leave-to-class="opacity-0"
    >
        <div v-if="activeTraceDrawer" class="fixed inset-0 z-[125] flex items-end sm:items-stretch sm:justify-end">
            <div class="fixed inset-0 bg-black/40" @click="activeTraceDrawer = null"></div>
            <div class="relative z-10 w-full h-[85vh] rounded-t-2xl sm:rounded-none sm:h-full sm:w-[680px] bg-base-100 border-t sm:border-t-0 sm:border-l border-base-300 shadow-2xl flex flex-col overflow-hidden">
                <!-- 移动端顶部拖拽关闭条 -->
                <div class="sm:hidden flex justify-center pt-2.5 pb-1 shrink-0 cursor-pointer"
                    role="button"
                    :aria-label="$t('common.close')"
                    @click="activeTraceDrawer = null">
                    <span class="h-1 w-10 rounded-full bg-base-content/25"></span>
                </div>
                <div class="flex items-center justify-between gap-2 px-4 py-3 border-b border-base-300 shrink-0">
                    <div class="flex items-center gap-2 min-w-0">
                        <h3 class="font-semibold text-base truncate">
                            {{ activeTraceDrawer.options.title || activeTraceTab?.label || 'Trace' }}
                        </h3>
                        <span
                            v-if="activeTraceDrawer.options.tabs.length === 1 && activeTraceTab?.label && activeTraceDrawer.options.title && activeTraceTab.label !== activeTraceDrawer.options.title"
                            class="badge badge-sm badge-ghost font-mono truncate max-w-[14rem]"
                            :title="activeTraceTab.label"
                        >
                            {{ activeTraceTab.label }}
                        </span>
                    </div>
                    <button type="button" class="btn btn-ghost btn-xs btn-circle shrink-0" @click="activeTraceDrawer = null">
                        <XMarkIcon class="w-4 h-4" />
                    </button>
                </div>

                <!-- 多 Tab 栏 -->
                <div v-if="activeTraceDrawer.options.tabs.length > 1"
                    class="flex items-center gap-1 px-3 py-2 border-b border-base-300 overflow-x-auto shrink-0">
                    <button v-for="tab in activeTraceDrawer.options.tabs" :key="tab.id" type="button"
                        class="btn btn-xs shrink-0 gap-1.5"
                        :class="tab.id === activeTraceTab?.id ? 'btn-primary' : 'btn-ghost'"
                        @click="selectTraceTab(tab.id)">
                        <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="tabStatusDotClass(tab)"></span>
                        <span>{{ tab.label }}</span>
                    </button>
                </div>

                <!-- 通用次级头：扩展自定义头视图（前置，如运行配置）+ 通用状态徽标、轮次与任务摘要 -->
                <div v-if="showTraceSubHeader"
                    class="relative z-20 flex flex-wrap items-center gap-2 px-4 py-2 border-b border-base-300 bg-base-200/50 text-xs shrink-0">
                    <ExtensionViewHost
                        v-if="activeTraceDrawer.options.headerView && effectiveTraceTab"
                        class="contents"
                        :module="activeTraceDrawer.options.headerView"
                        :extension-id="activeTraceDrawer.extensionId"
                        view-id="trace-header"
                        :view-props="{ tab: effectiveTraceTab }"
                        :existing-scope-ref="activeTraceDrawer.scopeRef"
                        :isolated="Boolean(activeTraceDrawer.isolated)"
                        :from-global-view="Boolean(activeTraceDrawer.fromGlobalView)"
                    />
                    <span v-if="activeTraceStatusBadge" class="badge badge-sm" :class="activeTraceStatusBadge.cls">
                        {{ activeTraceStatusBadge.label }}
                    </span>
                    <span v-if="activeTraceTurns > 0" class="text-base-content/50">
                        Turn {{ activeTraceTurns }}
                    </span>
                    <span v-if="activeTraceTab?.subtitle" class="text-base-content/65 truncate max-w-full" :title="activeTraceTab.subtitle">
                        {{ activeTraceTab.subtitle }}
                    </span>
                </div>

                <!-- 只读轨迹消息流 -->
                <div ref="traceScrollRef" class="flex-1 min-h-0 overflow-y-auto p-4 space-y-3" @scroll.passive="onTraceScroll">
                    <div v-if="traceLoadError" class="text-xs text-error bg-error/10 rounded p-2">
                        {{ traceLoadError }}<template v-if="traceErrorStatus === 404">{{ $t('agentTrace.cleaned') }}</template>
                    </div>
                    <div v-if="traceLoading && traceMessages.length === 0" class="flex justify-center py-8">
                        <span class="loading loading-spinner loading-md text-primary"></span>
                    </div>
                    <div v-else-if="!traceLoading && traceMessages.length === 0 && !traceLoadError"
                        class="text-center py-8 text-sm text-base-content/50">
                        {{ $t('agentTrace.empty') }}
                    </div>
                    <MessageBubble
                        v-for="(m, mi) in traceMessages"
                        :key="m.id"
                        :message="m"
                        :readonly="true"
                        :is-busy="traceActive"
                        :is-loading="traceActive && mi === traceMessages.length - 1"
                        :agent-name="activeTraceTab?.agentName"
                        @copy="copyTraceMessage"
                        @read-aloud="readAloudTraceMessage"
                    />
                </div>
            </div>
        </div>
    </Transition>
</template>
