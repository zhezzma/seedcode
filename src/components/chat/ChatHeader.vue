<script setup lang="ts">
import { ref, computed } from 'vue'
import { useRouter } from 'vue-router'
import {
    Bars3Icon,
    SunIcon,
    MoonIcon,
    PlusIcon,
    PhoneIcon,
    ArrowPathIcon,
    ArrowsPointingInIcon,
    RectangleGroupIcon,
    QueueListIcon
} from '@heroicons/vue/24/outline'
import { isConnected } from '../../composables/notify-server-connection'
import { useWorkspacePanel } from '../../composables/useWorkspacePanel'

import ViewHeader from '../ViewHeader.vue'
import SessionCompactionModal from './SessionCompactionModal.vue'
import { NEW_SESSION_ROUTE_NAME } from '../../utils/route-helpers'
import { useChatState } from '../../composables/useChatState'
import { useSessionsState, getSessionCapabilities } from '../../composables/useSessionsState'
import { getExtensionConnectionTooltipLines, getExtensionViewsBySlot } from '../../extensions/extension-runtime'
import ExtensionViewHost from '../extensions/ExtensionViewHost.vue'

defineProps<{
    sessionName?: string
    /** Workspace 面板可见时（占据窗口右侧全高），悬浮窗口键压在面板上而非顶栏，无需预留 */
    panelVisible?: boolean
}>()


const emit = defineEmits<{
    (e: 'start-voice-chat'): void
    (e: 'open-session-tree'): void
}>()

const router = useRouter()
const chatState = useChatState()
const panel = useWorkspacePanel()


const showStatusTip = ref(false)
/** 会话名 tooltip：点击 agent icon/name 切换（移动端顶栏不显示会话名，靠这里看 title） */
const showTitleTip = ref(false)
/** 会话级压缩设置弹窗（pi-durable 1.5.1；仅既有会话可开——新会话页无 sessionId）。 */
const compactionModalOpen = ref(false)

const isSession = computed(() => Boolean(chatState.sessionKey))

const sessionsState = useSessionsState()
const currentSessionRow = computed(() => {
    const key = chatState.sessionKey
    return key ? sessionsState.findSessionLocal(key) : undefined
})
const sessionCapabilities = computed(() => getSessionCapabilities(currentSessionRow.value))

const createNewSession = () => {
    router.push({ name: NEW_SESSION_ROUTE_NAME })
}

const startVoiceChat = () => {
    emit('start-voice-chat')
}

const refreshPage = () => {
    window.location.reload()
}

// Close tooltip when clicking outside
const handleClickOutside = (event: MouseEvent) => {
    showStatusTip.value = false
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
const sessionIconSvg = computed(() => currentSessionRow.value?.iconSvg || '')

/** avatar 字段可能是 URL/base64（可作 img src）或 emoji 文字——判定同 MessageBubble.isAvatarUrl */
const agentIconUrl = computed(() => {
    const a = chatState.currentAgent?.avatar
    return a && (a.startsWith('http') || a.startsWith('data:') || a.startsWith('/')) ? a : ''
})
const agentIconEmoji = computed(() => (agentIconUrl.value ? '' : chatState.currentAgent?.avatar || ''))

// ---- 顶栏连接状态 tooltip 扩展行（纯渲染零拼接，由扩展视图通过 setConnectionTooltipLines 注入） ----

/** Tooltip 各行内容（空数组 = 只显示连接状态；由扩展 headless 视图通过 setConnectionTooltipLines 注入） */
const statusTipLines = computed<string[]>(() => getExtensionConnectionTooltipLines(chatState.sessionKey))

const activeSessionOwner = computed(() => {
    const key = chatState.sessionKey
    if (!key) return undefined
    const row = sessionsState.findSessionLocal(key) as { ownerExtensionId?: string } | undefined
    return row?.ownerExtensionId
})

const headerActionViews = computed(() =>
    getExtensionViewsBySlot('chat-header-action', { sessionOwner: activeSessionOwner.value }),
)

defineExpose({
    handleClickOutside
})
</script>

<template>
    <ViewHeader :show-border="isSession" :wc-pad="!panelVisible">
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
            <div class="flex-1 flex items-center min-w-0">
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

        <!-- Actions -->
        <template #actions>
            <div class="flex items-center lg:gap-5">
                <!-- Connection Status Indicator -->
                <div class="relative group flex items-center" @click.stop="showTitleTip = false; showStatusTip = !showStatusTip" role="button"
                    tabindex="0" :aria-expanded="showStatusTip"
                    :aria-label="isConnected ? $t('common.connected') : $t('common.disconnected')"
                    @keydown.enter.prevent.stop="showTitleTip = false; showStatusTip = !showStatusTip"
                    @keydown.space.prevent.stop="showTitleTip = false; showStatusTip = !showStatusTip" @keydown.escape="showStatusTip = false">
                    <div class="w-3 h-3 rounded-full transition-colors duration-300 cursor-pointer" aria-hidden="true"
                        :class="isConnected ? 'bg-success' : 'bg-error/50'"></div>
                    <!-- Multi-line tooltip: hover (PC) + click (mobile) -->
                    <div role="tooltip" class="absolute top-full mt-2 right-0
                                transition-opacity duration-200
                                bg-base-300 text-base-content border border-base-content/15 text-xs rounded-lg px-3 py-2
                                shadow-xl whitespace-nowrap z-50"
                        :class="showStatusTip ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 pointer-events-none'">
                        <div class="font-medium">{{ isConnected ? $t('common.connected') : $t('common.disconnected') }}</div>
                        <div v-for="(line, i) in statusTipLines" :key="i" class="text-base-content/75">{{ line }}
                        </div>
                    </div>
                </div>



                <!-- 移动端  -->
                <button @click="refreshPage" class="btn btn-ghost btn-circle btn-xs lg:hidden"
                    :title="$t('common.refresh')">
                    <ArrowPathIcon class="h-5 w-5" />
                </button>

                <!-- <button @click="createNewSession" class="btn btn-ghost btn-circle btn-xs lg:hidden"
                    :title="$t('chat.newChat')">
                    <PlusIcon class="h-5 w-5" />
                </button> -->



                <!-- PC -->


                <!-- PC 与移动端共用 -->

                <!-- Voice button -->
                <!-- <button v-if="settingsStore.isCurrentAsrConfigured && settingsStore.isCurrentTtsConfigured" @click="startVoiceChat"
                        class="btn btn-ghost btn-circle btn-xs" :title="$t('chat.voiceChat')">
                        <PhoneIcon class="h-5 w-5" />
                </button> -->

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

                <!-- Session compaction settings -->
                <button v-if="isSession && sessionCapabilities.compaction" @click="compactionModalOpen = true"
                    class="btn btn-ghost btn-circle btn-xs" :title="$t('chat.compaction.title')">
                    <ArrowsPointingInIcon class="h-5 w-5" />
                </button>

                <!-- Workspace panel toggle: 按 capabilities.workspace 门控 -->
                <button v-if="chatState.agentsSelectedId && sessionCapabilities.workspace" @click="panel.toggle()"
                    class="btn btn-ghost btn-circle btn-xs" :class="{ 'text-primary': panel.isOpen.value }"
                    :title="$t('workspace.toggle')">
                    <RectangleGroupIcon class="h-5 w-5" />
                </button>
            </div>
        </template>
    </ViewHeader>

    <!-- 会话级压缩设置（pi-durable 1.5.1）：按钮在上方 actions 区，弹窗挂在页尾 -->
    <SessionCompactionModal :open="compactionModalOpen" :session-id="chatState.sessionKey ?? ''"
        @close="compactionModalOpen = false" />
</template>
