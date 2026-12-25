<script lang="ts">
/**
 * 模块级递增代际号：`<Transition>` 离开动画期间旧实例尚未卸载，若此时快速重开新实例，
 * 旧实例延迟清理时不得误清已被新实例占用的全局 `trace:` A2UI surface。
 */
let latestTraceDrawerGen = 0
</script>

<script setup lang="ts">
/**
 * ExtensionTraceDrawer — 通用只读轨迹回放抽屉原语（零具体扩展知识，通过调用方注入的
 * fetchEntries / subscribeDelta / headerView 驱动）。
 *
 * 由 ExtensionOverlayHost 配合 defineAsyncComponent + v-if="activeTraceDrawer" 按需懒加载与挂载。
 */
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { XMarkIcon } from '@heroicons/vue/24/outline'
import { createHostContext } from '../../composables/extensions/extension-runtime'
import type { ActiveTraceDrawerState } from '../../extensions/extension-registry'
import type { TraceDrawerDeltaPayload } from '../../extensions/types'
import ExtensionViewHost from './ExtensionViewHost.vue'
import MessageBubble from '../chat/MessageBubble.vue'
import { createContentConverter } from '../../composables/useChatMessages'
import type { DisplayMessage } from '../../types/chat'
import { clearSurfacesByPrefix, deleteSurface } from '../../composables/useA2UISurfaces'
import { useTTS } from '../../composables/useTTS'
import { writeClipboard } from '../../utils/clipboard'
import { createTraceMessageProjector } from '../../utils/trace-messages'

const props = defineProps<{
    drawer: ActiveTraceDrawerState
}>()

const emit = defineEmits<{
    close: []
}>()

const { t, te } = useI18n()
const { readAloud: ttsReadAloud } = useTTS()

// ── 通用只读 TraceDrawer 状态机 ──────────────────────────────────────────────
const TERMINAL_TRACE_STATUSES = new Set(['completed', 'error', 'aborted', 'interrupted', 'idle'])
const RECONCILE_INTERVAL_MS = 8000
/** 展示窗口上限：防止万条长轨迹无限累积 DOM 节点导致页面卡死 */
const MAX_TRACE_MESSAGES = 500

const activeTraceTabId = ref('')
const traceLoading = ref(false)
const traceLoadError = ref('')
const traceErrorStatus = ref(0)
const traceMessages = shallowRef<DisplayMessage[]>([])
const traceOmittedCount = ref(0)
const traceOffset = ref(0)
const traceTabStatusOverride = ref<string | undefined>(undefined)
const traceTabStatusMap = reactive<Record<string, string>>({})
const traceTabTurnsOverride = ref<number | undefined>(undefined)
const traceTabTurnsMap = reactive<Record<string, number>>({})
const traceTabDone = ref<boolean | undefined>(undefined)
const traceScrollRef = ref<HTMLElement | null>(null)
const traceFollowTail = ref(true)

const instanceGen = ++latestTraceDrawerGen

let unmounted = false
let traceUnsubDelta: (() => void) | null = null
let traceDrawerDisposers = new Set<() => void>()
let traceReconcileTimer: ReturnType<typeof setInterval> | null = null
let traceFetchSeq = 0
let traceIncrementalInFlight = false
let traceDeltaPending = false
let traceRenderedSurfaces = new Set<string>()
const traceProjector = createTraceMessageProjector({
    convertContent: createContentConverter(traceRenderedSurfaces, { namespacePrefix: 'trace:' }),
    maxMessages: MAX_TRACE_MESSAGES,
    onDropMessages(dropped) {
        const retained = new Set<string>()
        for (const msg of traceProjector.getSnapshot().messages) {
            for (const b of msg.blocks) {
                if (b.a2uiSurfaceId) retained.add(b.a2uiSurfaceId)
            }
        }
        for (const msg of dropped) {
            for (const b of msg.blocks) {
                const sid = b.a2uiSurfaceId
                if (sid && sid.startsWith('trace:') && !retained.has(sid)) {
                    deleteSurface(sid)
                    traceRenderedSurfaces.delete(sid)
                }
            }
        }
    },
})
const traceLiveStatusSeq = new Map<string, number>()
const traceLiveTurnsSeq = new Map<string, number>()

const activeTraceTab = computed(() => {
    const opts = props.drawer.options
    if (!opts.tabs.length) return null
    return opts.tabs.find((tab) => tab.id === activeTraceTabId.value) ?? opts.tabs[0]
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
    const st = effectiveTraceStatus.value
    if (st && TERMINAL_TRACE_STATUSES.has(st)) return false
    return typeof traceTabDone.value === 'boolean' ? !traceTabDone.value : Boolean(st)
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
        case 'aborted':
            return { label, cls: 'badge-error' }
        case 'interrupted':
            return { label, cls: 'badge-warning' }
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
            props.drawer.options.headerView
            || activeTraceStatusBadge.value
            || activeTraceTurns.value > 0
            || activeTraceTab.value.subtitle
        ),
    ),
)

function resetTraceProjection() {
    traceRenderedSurfaces = new Set<string>()
    traceProjector.reset(createContentConverter(traceRenderedSurfaces, { namespacePrefix: 'trace:' }))
    traceOmittedCount.value = 0
    traceMessages.value = []
}

/**
 * 增量投影：委托给 createTraceMessageProjector，仅消费新增 fresh 条目并滚动维护展示窗口上限。
 */
function appendTraceEntries(fresh: readonly any[]): boolean {
    if (!traceProjector.append(fresh)) return false
    const snap = traceProjector.getSnapshot()
    traceOmittedCount.value = snap.omittedCount
    traceMessages.value = snap.messages
    return true
}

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
    if (unmounted || !traceActive.value) return
    traceReconcileTimer = setInterval(() => {
        if (unmounted || !traceActive.value) {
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
    if (typeof meta.status === 'string' && TERMINAL_TRACE_STATUSES.has(meta.status)) {
        // 终态状态优先级高于 done 标记：防止异常推送 { status: 'idle', done: false } 锁死在活跃轮询
        traceTabDone.value = true
    } else if (typeof meta.done === 'boolean') {
        traceTabDone.value = meta.done
    } else if (typeof meta.status === 'string') {
        // 纯 status 推送不含 done 时，按收敛终态集同步 done（续跑恢复非终态时解除锁死）
        traceTabDone.value = TERMINAL_TRACE_STATUSES.has(meta.status)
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
        if (appendTraceEntries(fresh)) {
            scrollTraceToBottom()
        }
    } else if (endOffset > traceOffset.value) {
        // 服务端声明 total 推进但推送未带新条目，交由增量 GET 补齐
        return false
    }
    traceOffset.value = Math.max(traceOffset.value, endOffset)
    return true
}

async function loadTraceEntries(tabId: string, reset: boolean) {
    const opts = props.drawer.options
    if (unmounted || !tabId || props.drawer.isCurrent?.() === false) return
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
        resetTraceProjection()
        traceOffset.value = 0
        traceLoadError.value = ''
        traceErrorStatus.value = 0
        traceTabStatusOverride.value = undefined
        traceTabTurnsOverride.value = undefined
        traceTabDone.value = undefined
        traceFollowTail.value = true
        traceLoading.value = true
    } else {
        traceIncrementalInFlight = true
    }
    try {
        const res = await opts.fetchEntries(tabId, reqOffset)
        if (unmounted || seq !== traceFetchSeq || props.drawer.isCurrent?.() === false) return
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
            resetTraceProjection()
            if (incoming.length > 0) {
                if (appendTraceEntries(incoming)) {
                    scrollTraceToBottom()
                }
            }
            traceOffset.value = typeof res?.total === 'number' ? res.total : incoming.length
        } else if (reportedTotal >= traceOffset.value) {
            // 仅当响应未落后于本地已消费游标时才合并，防止并发推送推进游标后被陈旧 GET 截断覆写
            if (incoming.length > 0) {
                const skip = Math.max(0, traceOffset.value - reqOffset)
                const fresh = incoming.slice(skip)
                if (fresh.length > 0) {
                    if (appendTraceEntries(fresh)) {
                        scrollTraceToBottom()
                    }
                }
            }
            traceOffset.value = Math.max(traceOffset.value, reportedTotal)
        }
        if (reset) syncTraceReconcile()
    } catch (e: any) {
        if (unmounted || seq !== traceFetchSeq || props.drawer.isCurrent?.() === false) return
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
            if (!unmounted && traceDeltaPending && activeTraceTabId.value === tabId) {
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
    if (instanceGen === latestTraceDrawerGen) {
        clearSurfacesByPrefix('trace:')
    }
    for (const fn of [...traceDrawerDisposers]) {
        try { fn() } catch { /* ignore */ }
    }
    traceDrawerDisposers.clear()
}

watch(
    () => props.drawer,
    (next) => {
        cleanupTraceSubscription()
        resetTraceProjection()
        traceFetchSeq++
        traceOffset.value = 0
        traceLoadError.value = ''
        traceErrorStatus.value = 0
        traceTabStatusOverride.value = undefined
        traceTabTurnsOverride.value = undefined
        traceTabDone.value = undefined
        traceLoading.value = false
        traceIncrementalInFlight = false
        traceDeltaPending = false
        for (const k of Object.keys(traceTabStatusMap)) delete traceTabStatusMap[k]
        for (const k of Object.keys(traceTabTurnsMap)) delete traceTabTurnsMap[k]
        traceLiveStatusSeq.clear()
        traceLiveTurnsSeq.clear()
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
                isCurrent: next.isCurrent,
            })
            // 忽略注册瞬间同步重放的缓存事件（刚发出的 reset=true 全量拉取已覆盖 offset=0）
            let subscribing = true
            try {
                traceUnsubDelta = next.options.subscribeDelta((tabId, delta) => {
                    if (subscribing || unmounted || next.isCurrent?.() === false) return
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
                console.warn('[ExtensionTraceDrawer] subscribeDelta failed:', e)
                cleanupTraceSubscription()
            }
            subscribing = false
        }
    },
    { immediate: true },
)

function tabStatusDotClass(tab: { id: string; status?: string }): string {
    const st = traceTabStatusMap[tab.id] ?? tab.status
    switch (st) {
        case 'completed': return 'bg-success'
        case 'error':
        case 'aborted': return 'bg-error'
        case 'interrupted': return 'bg-warning'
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

onBeforeUnmount(() => {
    cleanup()
})

function cleanup() {
    if (unmounted) return
    unmounted = true
    traceFetchSeq++
    cleanupTraceSubscription()
}

defineExpose({ cleanup })
</script>

<template>
    <div class="fixed inset-0 z-[125] flex items-end sm:items-stretch sm:justify-end">
        <div class="fixed inset-0 app-backdrop" @click="emit('close')"></div>
        <div class="relative z-10 w-full rounded-t-2xl sm:rounded-none sm:h-full sm:w-[680px] bg-base-100 border-t sm:border-t-0 sm:border-l border-base-300 shadow-2xl flex flex-col overflow-hidden"
             :class="drawer.options.footerView ? 'h-[85dvh]' : 'h-[85vh]'">
            <!-- 移动端顶部拖拽关闭条 -->
            <div class="sm:hidden flex justify-center pt-2.5 pb-1 shrink-0 cursor-pointer"
                role="button"
                :aria-label="$t('common.close')"
                @click="emit('close')">
                <span class="h-1 w-10 rounded-full bg-base-content/25"></span>
            </div>
            <div class="flex items-center justify-between gap-2 px-4 py-3 border-b border-base-300 shrink-0">
                <div class="flex items-center gap-2 min-w-0">
                    <h3 class="font-semibold text-base truncate">
                        {{ drawer.options.title || activeTraceTab?.label || 'Trace' }}
                    </h3>
                    <span
                        v-if="drawer.options.tabs.length === 1 && activeTraceTab?.label && drawer.options.title && activeTraceTab.label !== drawer.options.title"
                        class="badge badge-sm badge-ghost font-mono truncate max-w-[14rem]"
                        :title="activeTraceTab.label"
                    >
                        {{ activeTraceTab.label }}
                    </span>
                </div>
                <button type="button" class="btn btn-ghost btn-xs btn-circle shrink-0" @click="emit('close')">
                    <XMarkIcon class="w-4 h-4" />
                </button>
            </div>

            <!-- 多 Tab 栏 -->
            <div v-if="drawer.options.tabs.length > 1"
                class="flex items-center gap-1 px-3 py-2 border-b border-base-300 overflow-x-auto shrink-0">
                <button v-for="tab in drawer.options.tabs" :key="tab.id" type="button"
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
                    v-if="drawer.options.headerView && effectiveTraceTab"
                    class="contents"
                    :module="drawer.options.headerView"
                    :extension-id="drawer.extensionId"
                    view-id="trace-header"
                    :view-props="{ tab: effectiveTraceTab }"
                    :existing-scope-ref="drawer.scopeRef"
                    :is-current="drawer.isCurrent"
                    :isolated="Boolean(drawer.isolated)"
                    :from-global-view="Boolean(drawer.fromGlobalView)"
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
                <div v-if="traceOmittedCount > 0"
                    class="text-center text-xs text-base-content/50 py-1 px-2 rounded bg-base-200/60 font-mono">
                    {{ $t('agentTrace.omittedCount', { omitted: traceOmittedCount, shown: traceMessages.length }) }}
                </div>
                <div
                    v-for="(m, mi) in traceMessages"
                    :key="m.id"
                    class="trace-message-item"
                >
                    <MessageBubble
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
            <div v-if="drawer.options.footerView && effectiveTraceTab" class="shrink-0">
                <ExtensionViewHost
                    :module="drawer.options.footerView"
                    :extension-id="drawer.extensionId"
                    view-id="trace-footer"
                    :view-props="{ tab: effectiveTraceTab }"
                    :existing-scope-ref="drawer.scopeRef"
                    :is-current="drawer.isCurrent"
                    :isolated="Boolean(drawer.isolated)"
                    :from-global-view="Boolean(drawer.fromGlobalView)"
                />
            </div>
        </div>
    </div>
</template>

<style scoped>
.trace-message-item {
    content-visibility: auto;
    contain-intrinsic-size: auto 96px;
}
.trace-message-item:last-child {
    content-visibility: visible;
}
</style>
