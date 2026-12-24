<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import {
    Bars3Icon,
    ArrowPathIcon,
    // 保留给下方被注释的顶栏会话压缩按钮使用；优化代码严禁删除，功能一直存在
    ArrowsPointingInIcon,
    QueueListIcon
} from '@heroicons/vue/24/outline'
import SidebarToggleIcon from '../icons/SidebarToggleIcon.vue'
import { isConnected } from '../../composables/notify-server-connection'
import { useWorkspacePanel } from '../../composables/useWorkspacePanel'
import { statusTooltipSpace, statusTooltipLeft } from '../../utils/header-status-tooltip'

import ViewHeader from '../ViewHeader.vue'
import SessionCompactionModal from './SessionCompactionModal.vue'
import { useChatState } from '../../composables/useChatState'
import { getSessionCapabilities } from '../../composables/useSessionsState'
import { getExtensionConnectionTooltipLines, getExtensionViewsBySlot } from '../../extensions/extension-registry'
import { sanitizeExtensionSvg } from '../../extensions/extension-guards'
import ExtensionViewHost from '../extensions/ExtensionViewHost.vue'

const props = defineProps<{
    sessionName?: string
    /** Workspace 面板可见时（占据窗口右侧全高），悬浮窗口键压在面板上而非顶栏，无需预留 */
    panelVisible?: boolean
}>()


const emit = defineEmits<{
    (e: 'open-session-tree'): void
}>()

const chatState = useChatState()
const panel = useWorkspacePanel()


const showStatusTip = ref(false)
/** 会话名 tooltip：点击 agent icon/name 切换（移动端顶栏不显示会话名，靠这里看 title） */
const showTitleTip = ref(false)
/** 状态 tooltip 的 PC 悬停态：触屏忽略 pointer 事件（无 hover 语义，走点击开关），
 *  避免触屏 tap 合成 mouse 事件留下永不失效的 hover 态 */
const statusTipHover = ref(false)
const statusTipVisible = computed(() => showStatusTip.value || statusTipHover.value)
const onStatusPointerEnter = (e: PointerEvent) => { if (e.pointerType !== 'touch') statusTipHover.value = true }
const onStatusPointerLeave = (e: PointerEvent) => { if (e.pointerType !== 'touch') statusTipHover.value = false }
/** Measure the indicator in the full-width header, then clamp the natural-width bubble. */
const statusTipAnchor = ref<HTMLElement>()
const statusTipEl = ref<HTMLElement>()
let statusTipObserver: ResizeObserver | undefined
let statusTipFrame = 0

function positionStatusTip() {
    const anchor = statusTipAnchor.value, tip = statusTipEl.value
    const header = anchor?.closest<HTMLElement>('.navbar')
    if (!anchor || !tip || !header || !statusTipVisible.value) return
    const rect = anchor.getBoundingClientRect()
    const bounds = header.getBoundingClientRect()
    const viewport = window.visualViewport
    const left = viewport?.offsetLeft ?? 0
    const top = viewport?.offsetTop ?? 0
    const space = statusTooltipSpace(bounds, {
        left, right: left + (viewport?.width ?? document.documentElement.clientWidth),
        top, bottom: top + (viewport?.height ?? window.innerHeight),
    }, rect)
    if (space.width <= 0 || space.height <= 0) { tip.style.visibility = 'hidden'; return }
    tip.style.maxWidth = Math.min(space.width, 24 * parseFloat(getComputedStyle(document.documentElement).fontSize)) + 'px'
    tip.style.maxHeight = space.height + 'px'
    const width = tip.getBoundingClientRect().width
    tip.style.left = statusTooltipLeft(rect, space, width) - bounds.left - header.clientLeft + 'px'
    tip.style.top = space.top - bounds.top - header.clientTop + 'px'
    tip.style.visibility = 'visible'
}

function scheduleStatusTipPosition() {
    if (!statusTipVisible.value || statusTipFrame) return
    statusTipFrame = requestAnimationFrame(() => {
        statusTipFrame = 0
        positionStatusTip()
    })
}

function stopStatusTipPositioning() {
    if (statusTipFrame) cancelAnimationFrame(statusTipFrame)
    statusTipFrame = 0
    statusTipObserver?.disconnect()
    statusTipObserver = undefined
    window.removeEventListener('resize', scheduleStatusTipPosition)
    window.removeEventListener('scroll', scheduleStatusTipPosition, true)
    window.visualViewport?.removeEventListener('resize', scheduleStatusTipPosition)
    window.visualViewport?.removeEventListener('scroll', scheduleStatusTipPosition)
    if (statusTipEl.value) statusTipEl.value.style.visibility = 'hidden'
}

// ViewHeader moves the actions slot when its centered layout changes.
// Rebind even if the click-pinned visibility flag remains true.
watch([statusTipVisible, statusTipAnchor, statusTipEl], ([visible]) => {
    stopStatusTipPositioning()
    if (!visible) return
    const anchor = statusTipAnchor.value, tip = statusTipEl.value
    const header = anchor?.closest<HTMLElement>('.navbar')
    if (!anchor || !tip || !header) return
    if (typeof ResizeObserver !== 'undefined') {
        statusTipObserver = new ResizeObserver(scheduleStatusTipPosition)
        for (const el of [anchor, anchor.parentElement, header, tip]) if (el) statusTipObserver.observe(el)
    }
    window.addEventListener('resize', scheduleStatusTipPosition)
    window.addEventListener('scroll', scheduleStatusTipPosition, true)
    window.visualViewport?.addEventListener('resize', scheduleStatusTipPosition)
    window.visualViewport?.addEventListener('scroll', scheduleStatusTipPosition)
    positionStatusTip()
}, { flush: 'post' })
onBeforeUnmount(stopStatusTipPositioning)
/** 会话级压缩设置弹窗（pi-durable 1.5.1；仅既有会话可开——新会话页无 sessionId）。 */
const compactionModalOpen = ref(false)

const isSession = computed(() => Boolean(chatState.sessionKey))

const currentSessionRow = computed(() => chatState.currentSession)
const sessionCapabilities = computed(() => getSessionCapabilities(currentSessionRow.value))

const refreshPage = () => {
    window.location.reload()
}

// Close tooltip when clicking outside
const handleClickOutside = (event: MouseEvent) => {
    showStatusTip.value = false
    statusTipHover.value = false
    showTitleTip.value = false
}

// ---- Agent icon + name（title 区，badge 从 id 换为 name）----

/** 顶栏身份显示名：优先会话投影的 groupLabel / agentName（如扩展托管的内部托管会话），再回落 currentAgent / id */
const agentDisplayName = computed(() =>
    currentSessionRow.value?.groupLabel
    || currentSessionRow.value?.agentName
    || chatState.currentAgent?.name
    || chatState.agentsSelectedId
    || '',
)

/** 服务端投影的净化 SVG 图标（当无自定义 agent 头像时渲染） */
const sessionIconSvg = computed(() => sanitizeExtensionSvg(currentSessionRow.value?.iconSvg) || '')

/** avatar 字段可能是 URL/base64（可作 img src）或 emoji 文字——判定同 MessageBubble.isAvatarUrl */
const agentIconUrl = computed(() => {
    const a = chatState.currentAgent?.avatar
    return a && (a.startsWith('http') || a.startsWith('data:') || a.startsWith('/')) ? a : ''
})
const agentIconEmoji = computed(() => (agentIconUrl.value ? '' : chatState.currentAgent?.avatar || ''))

// ---- 顶栏连接状态 tooltip 扩展行（纯渲染零拼接，由扩展视图通过 setConnectionTooltipLines 注入） ----

/** Tooltip 各行内容（空数组 = 只显示连接状态；由扩展 headless 视图通过 setConnectionTooltipLines 注入） */
const statusTipLines = computed<string[]>(() => getExtensionConnectionTooltipLines(chatState.sessionKey))

const sessionViewMatch = computed(() => ({
    sessionOwner: currentSessionRow.value?.ownerExtensionId,
    sessionCategory: currentSessionRow.value?.sessionCategory,
}))

const headerActionViews = computed(() =>
    getExtensionViewsBySlot('chat-header-action', sessionViewMatch.value),
)

const headerCenterViews = computed(() =>
    isSession.value ? getExtensionViewsBySlot('chat-header-center', sessionViewMatch.value) : [],
)

defineExpose({
    handleClickOutside
})
</script>

<template>
    <ViewHeader :show-border="isSession" :wc-pad="!panelVisible" :centered="headerCenterViews.length > 0">
        <!-- Back Button or Hamburger -->
        <template #left>
            <div class="flex-none lg:hidden">
                <label for="sidebar-drawer" :aria-label="$t('common.openSidebar')" class="btn btn-ghost btn-xs btn-circle drawer-button">
                    <Bars3Icon class="h-5 w-5" />
                </label>
            </div>
        </template>

        <!-- Title（顶栏 agent 下拉已移除；新会话页不显示，会话页显示会话名 + agent 徽章） -->
        <template #title>
            <div v-if="!headerCenterViews.length" class="flex-1 flex items-center min-w-0">
                <div v-if="isSession" class="lg:pl-5 font-semibold flex items-center gap-2 min-w-0 flex-1">
                    <!-- Agent icon + name：点击弹出当前会话名 tooltip——
                         移动端顶栏不显示会话名（空间紧张），靠这里辨识当前会话 -->
                    <div v-if="chatState.agentsSelectedId"
                        class="relative group flex items-center gap-1.5 cursor-pointer select-none shrink-0"
                        role="button" tabindex="0" :aria-expanded="showTitleTip"
                        :aria-label="$t('chat.sessionTitle')"
                        @click.stop="showStatusTip = false; showTitleTip = !showTitleTip"
                        @keydown.enter.prevent.stop="showStatusTip = false; showTitleTip = !showTitleTip"
                        @keydown.space.prevent.stop="showStatusTip = false; showTitleTip = !showTitleTip"
                        @keydown.escape="showTitleTip = false">
                        <!-- icon：URL/base64 用图，其次会话 SVG 图标，其次 emoji，空则默认 🤖 -->
                        <img v-if="agentIconUrl" :src="agentIconUrl" :alt="agentDisplayName"
                            class="w-6 h-6 rounded-full object-cover shrink-0" />
                        <span v-else-if="sessionIconSvg" class="w-5 h-5 inline-flex items-center justify-center text-base-content/80 shrink-0 [&>svg]:w-5 [&>svg]:h-5"
                            v-html="sessionIconSvg" />
                        <span v-else class="text-base leading-none shrink-0">{{ agentIconEmoji || '🤖' }}</span>
                        <span class="text-sm truncate max-w-[12ch]">{{ agentDisplayName }}</span>
                        <!-- 当前会话名 tooltip：PC hover + 移动端点击（同状态指示器模式），
                             点外部经 handleClickOutside 链关闭 -->
                        <div v-if="sessionName" role="tooltip"
                            class="absolute top-full mt-2 left-0 z-50 transition-opacity duration-200
                                bg-base-300 text-base-content border border-base-content/15 text-xs font-normal rounded-lg px-3 py-2
                                shadow-xl truncate max-w-[70vw]"
                            :class="showTitleTip ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 pointer-events-none'">
                            {{ sessionName }}
                        </div>
                    </div>
                    <!-- 会话名仅 PC 显示：移动端顶栏空间紧张（新增压缩设置按钮后放不下），
                         移动端点击上方 agent 区看会话名 -->
                    <span class="truncate max-w-[300px] lg:max-w-none text-lg hidden lg:inline">{{ sessionName }}</span>
                </div>
            </div>
        </template>

        <template #center>
            <div v-if="headerCenterViews.length" class="min-w-0 flex items-center justify-center gap-1">
                <ExtensionViewHost v-for="v in headerCenterViews" :key="`${v.extensionId}:${v.id}:${v.hash ?? ''}`"
                    class="min-w-0" :entry="v" :view-props="{ sessionKey: chatState.sessionKey, agentId: chatState.agentsSelectedId }" />
            </div>
        </template>

        <!-- Actions -->
        <template #actions>
            <div class="flex items-center lg:gap-5">
                <!-- Connection Status Indicator -->
                <div ref="statusTipAnchor" class="flex items-center" @click.stop="showTitleTip = false; showStatusTip = !showStatusTip" role="button"
                    tabindex="0" :aria-expanded="statusTipVisible"
                    aria-describedby="chat-status-tooltip"
                    :aria-label="isConnected ? $t('common.connected') : $t('common.disconnected')"
                    @pointerenter="onStatusPointerEnter" @pointerleave="onStatusPointerLeave"
                    @keydown.enter.prevent.stop="showTitleTip = false; showStatusTip = !showStatusTip"
                    @keydown.space.prevent.stop="showTitleTip = false; showStatusTip = !showStatusTip"
                    @keydown.escape="showStatusTip = false; statusTipHover = false">
                    <div class="w-3 h-3 rounded-full transition-colors duration-300 cursor-pointer" aria-hidden="true"
                        :class="isConnected ? 'bg-success' : 'bg-error/50'"></div>
                </div>
                <!-- Multi-line tooltip: hover (PC) + click (mobile)。
                     包含块为 ViewHeader 全宽 .navbar（而非绿点或窄 actions 容器）：
                     w-max 保证短文本按自然宽度单行展开、不塌缩成窄列；
                     max-w 基于顶栏 100% 宽度钳制 + wrap-anywhere，长行/超长 token 均在容器内安全断行 -->
                <div id="chat-status-tooltip" role="tooltip" ref="statusTipEl" :aria-hidden="!statusTipVisible" @click.stop
                    style="visibility: hidden" class="absolute top-full left-2 w-max max-w-[calc(100%-1rem)] overflow-y-auto
                            transition-opacity duration-200
                            bg-base-300 text-base-content border border-base-content/15 text-xs rounded-lg px-3 py-2
                            shadow-xl wrap-anywhere z-50"
                    :class="[

                        showStatusTip
                            ? 'opacity-100'
                            : statusTipHover
                                ? 'opacity-100 pointer-events-none'
                                : 'opacity-0 pointer-events-none',
                    ]">
                    <div class="font-medium">{{ isConnected ? $t('common.connected') : $t('common.disconnected') }}</div>
                    <div v-for="(line, i) in statusTipLines" :key="i" class="text-base-content/75">{{ line }}
                    </div>
                </div>



                <!-- 移动端  -->
                <button @click="refreshPage" class="btn btn-ghost btn-circle btn-xs lg:hidden"
                    :title="$t('common.refresh')">
                    <ArrowPathIcon class="h-5 w-5" />
                </button>

                <!-- PC 与移动端共用 -->

                <!-- Session tree（仅移动端：桌面端用左侧 SessionTreeRail；群会话隐藏——
                     树全是 [custom] 空行，分支导航对群无意义） -->
                <button v-if="isSession && sessionCapabilities.branching" @click="emit('open-session-tree')"
                    class="btn btn-ghost btn-circle btn-xs lg:hidden" :title="$t('chat.openSessionTree')">
                    <QueueListIcon class="h-5 w-5" />
                </button>

                <!-- 动态扩展顶栏操作按钮（chat-header-action 插槽） -->
                <template v-for="v in headerActionViews" :key="`${v.extensionId}:${v.id}:${v.hash ?? ''}`">
                    <ExtensionViewHost class="contents" :entry="v" :view-props="{ sessionKey: chatState.sessionKey, agentId: chatState.agentsSelectedId }" />
                </template>

                <!-- Session compaction settings（暂不使用，故注释隐藏顶栏入口；
                     ⚠️ 优化/清理代码时严禁删除此注释及关联的 ArrowsPointingInIcon / compactionModalOpen / SessionCompactionModal，
                     会话压缩功能一直存在，随时可能恢复入口）
                <button v-if="isSession && sessionCapabilities.compaction" @click="compactionModalOpen = true"
                    class="btn btn-ghost btn-circle btn-xs" :title="$t('chat.compaction.title')">
                    <ArrowsPointingInIcon class="h-5 w-5" />
                </button>
                -->

                <!-- Workspace panel toggle: 按 capabilities.workspace 门控 -->
                <button v-if="chatState.agentsSelectedId && sessionCapabilities.workspace" @click="panel.toggle()"
                    class="btn btn-ghost btn-circle btn-xs" :class="{ 'text-primary': panel.isOpen.value }"
                    :title="$t('workspace.toggle')">
                    <SidebarToggleIcon side="right" :open="panel.isOpen.value" class="h-5 w-5" />
                </button>
            </div>
        </template>
    </ViewHeader>

    <!-- 会话级压缩设置（pi-durable 1.5.1）：按钮在上方 actions 区，弹窗挂在页尾 -->
    <SessionCompactionModal :open="compactionModalOpen" :session-id="chatState.sessionKey ?? ''"
        @close="compactionModalOpen = false" />
</template>
