<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useAgentsState } from '../../composables/useAgentsState'
import { useI18n } from 'vue-i18n'
import { useToast } from '../../composables/useToast'
import { PencilIcon, ArrowLeftIcon, Squares2X2Icon, WrenchIcon, PuzzlePieceIcon, DocumentTextIcon } from '@heroicons/vue/24/outline'
import ViewHeader from '../ViewHeader.vue'

// Tab components
import AgentOverview from './tabs/AgentOverview.vue'
import AgentTools from './tabs/AgentTools.vue'
import AgentSkills from './tabs/AgentSkills.vue'
import AgentPrompts from './tabs/AgentPrompts.vue'
import AgentFormModal from './AgentFormModal.vue'
import AgentAvatar from './AgentAvatar.vue'
import {
    fetchExtensionViewsForAgent,
    manifestVersion,
    readCachedExtensionViewsForAgent,
} from '../../composables/extensions/extension-runtime'
import { areManifestViewsEqual } from '../../extensions/manifest-cache'
import { resolveLocalizedLabel, type ExtensionUiManifestEntry } from '../../extensions/types'
import { useUiSettingsStore } from '../../stores/setting'
import ExtensionViewHost from '../extensions/ExtensionViewHost.vue'
import { resetWorkspaceStateForAgent } from '../../composables/useWorkspaceRefresh'

const props = withDefaults(defineProps<{
    agentId: string
    /** 嵌入 workspace 面板等非顶层容器时置 false：隐藏整条 ViewHeader（标题/拖拽区/返回键均由容器承担） */
    showHeader?: boolean
    /** 嵌入窄容器（workspace 面板）时置 true：透传给内容 tab 组件，布局用移动端规格
     *  （网格退单列等；胶囊 tab 条自身已容器查询自适应，不消费本参数）。视口断点管不到容器宽度，
     *  桌面开面板时 lg:/md: 前缀仍生效，不传会撑爆窄面板 */
    compact?: boolean
}>(), { showHeader: true })

const emit = defineEmits<{
    (e: 'back'): void
    (e: 'deleted', agentId: string): void
}>()

const agentsState = useAgentsState()
const { t } = useI18n()
const toast = useToast()
const settingsStore = useUiSettingsStore()

// Get raw agent data for editing
const rawAgentData = computed(() => {
    const list = agentsState.agentsList || []
    return list.find((a: any) => a.id === props.agentId)
})

// Get full agent object from agentsState（复用 rawAgentData 避免重复 .find()）
const agent = computed(() => {
    const rawAgent = rawAgentData.value
    if (!rawAgent) return null

    return {
        ...rawAgent,
        name: rawAgent.name || rawAgent.id,
        description: (rawAgent as any).description || '',
    }
})

// Tab navigation state
const activeTab = ref('overview')

// 按当前编辑的 props.agentId 独立拉取 agent-tab 清单并始终以隔离作用域挂载，
// 避免聊天页切换 Agent 引发 agent-tab 重复拉取与整页卸载重建。
const agentScopedTabs = ref<ExtensionUiManifestEntry[]>([])
let loadedForAgentId = ''
let agentTabsSeq = 0

watch(
    [() => props.agentId, manifestVersion],
    async ([targetAgentId]) => {
        const seq = ++agentTabsSeq
        if (!targetAgentId) {
            agentScopedTabs.value = []
            loadedForAgentId = ''
            return
        }
        if (targetAgentId !== loadedForAgentId) {
            // 切换 Agent 时先同步读缓存预填，避免扩展 Tab 闪烁消失后再出现
            agentScopedTabs.value = readCachedExtensionViewsForAgent(targetAgentId, 'agent-tab')
            loadedForAgentId = ''
        }
        try {
            const views = await fetchExtensionViewsForAgent(targetAgentId, 'agent-tab')
            if (seq !== agentTabsSeq) return
            loadedForAgentId = targetAgentId
            if (!areManifestViewsEqual(agentScopedTabs.value, views)) {
                agentScopedTabs.value = views
            }
        } catch {
            if (seq !== agentTabsSeq) return
            loadedForAgentId = ''
            agentScopedTabs.value = []
        }
    },
    { immediate: true },
)

const extensionAgentTabs = computed(() => agentScopedTabs.value)

const isAgentTabEntryActive = (entry: ExtensionUiManifestEntry) =>
    extensionAgentTabs.value.some(
        (v) => v.extensionId === entry.extensionId && v.id === entry.id && (v.hash ?? '') === (entry.hash ?? ''),
    )

const makeAgentTabActiveCheck = (entry: ExtensionUiManifestEntry) => () => isAgentTabEntryActive(entry)

const tabs = computed<Array<{
    id: string
    label: string
    icon?: any
    iconSvg?: string
    component?: any
    extEntry?: ExtensionUiManifestEntry
}>>(() => [
    { id: 'overview', label: t('agent.tab.overview'), icon: Squares2X2Icon, component: AgentOverview },
    { id: 'tools', label: t('agent.tab.tools'), icon: WrenchIcon, component: AgentTools },
    { id: 'skills', label: t('agent.tab.skills'), icon: PuzzlePieceIcon, component: AgentSkills },
    ...extensionAgentTabs.value.map((v) => ({
        id: `ext:${v.extensionId}:${v.id}`,
        label: resolveLocalizedLabel(v.label, settingsStore.language || 'zh-CN', v.id),
        iconSvg: v.iconSvg,
        extEntry: v,
    })),
    { id: 'prompts', label: t('agent.tab.prompts'), icon: DocumentTextIcon, component: AgentPrompts },
])

const activeTabItem = computed(() => tabs.value.find((tab) => tab.id === activeTab.value) ?? tabs.value[0])

watch(tabs, (nextTabs) => {
    if (!nextTabs.some((tab) => tab.id === activeTab.value)) {
        activeTab.value = 'overview'
    }
})

// Edit modal state
const showEditModal = ref(false)
const focusDirectories = ref(false)
let editBaselineWorkspace: { workspaceDir?: string; workspaceDirRaw?: string | null } | null = null

const openEditModal = () => {
    focusDirectories.value = false
    editBaselineWorkspace = {
        workspaceDir: rawAgentData.value?.workspaceDir,
        workspaceDirRaw: rawAgentData.value?.workspaceDirRaw,
    }
    showEditModal.value = true
}

const openDirectoriesModal = () => {
    openEditModal()
    focusDirectories.value = true
}

const closeEditModal = () => {
    showEditModal.value = false
    editBaselineWorkspace = null
}

watch(() => props.agentId, () => {
    closeEditModal()
})

const handleAgentSaved = () => {
    // AgentFormModal (mode="edit") 调用 updateAgent 已就地更新 agentsState.agentsList[index]，无需重拉全量列表；
    // 若编辑修改/清空了 workspaceDir，同步执行与 AgentOverview.onWorkspaceUpdated 一致的工作区清理。
    const next = rawAgentData.value
    const prev = editBaselineWorkspace
    editBaselineWorkspace = null
    if (
        prev
        && next
        && (next.workspaceDir !== prev.workspaceDir || next.workspaceDirRaw !== prev.workspaceDirRaw)
    ) {
        resetWorkspaceStateForAgent(next.id, {
            onDirtyViewer: (path) => toast.warning(t('workspace.discardedDirty', { path })),
        })
    }
    showEditModal.value = false
}
</script>

<template>
    <div class="h-full w-full relative flex flex-col">
        <!-- 顶栏：标题 + 拖拽区 + 窗口键预留；← 返回键仅移动端显示（PC 端经侧栏切换智能体）。
             嵌入 workspace 面板时不渲染：面板自己的 tab 栏承担拖拽，智能体名在内容区大头像旁已有 -->
        <ViewHeader v-if="showHeader" :title="agent?.name || 'Agent'" wc-pad>
            <template #left>
                <button class="btn btn-ghost btn-sm btn-circle lg:hidden" @click="$emit('back')" :aria-label="$t('common.back')">
                    <ArrowLeftIcon class="h-5 w-5" />
                </button>
            </template>
        </ViewHeader>
        <!-- scrollbar-gutter: stable：滚动条出现/消失不再挤压内容区宽度——
             下方 tab 条的 @sm 容器查询断点恰在边缘时，切 tab（内容长短不同
             →滚动条有无）会让整个 tab 条在「图标/图标+文字」形态间跳变；
             gutter 恒定占位后容器宽度恒定，形态稳定 -->
        <div class="flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable]">
            <div v-if="agent" class="min-h-full flex flex-col ">
                <!-- Detail Header -->
                <div class="px-2 lg:px-6 py-6 border-b border-base-300 sticky top-0 z-30  backdrop-blur-sm">
                    <div class="flex flex-col items-center gap-4">
                        <!-- Avatar with Edit Button -->
                        <div class="relative shrink-0 group">
                            <AgentAvatar :avatar="agent.avatar" :name="agent.name" size="lg"
                                class="shadow-sm ring-4 ring-base-100" />
                            <!-- Edit Button -->
                            <button @click="openEditModal" :aria-label="t('agent.editTitle')"
                                class="absolute -bottom-1 -right-1 btn btn-circle btn-xs btn-primary shadow-md group-hover:opacity-100 transition-opacity">
                                <PencilIcon class="w-3 h-3" />
                            </button>
                        </div>

                        <!-- Info -->
                        <div class="flex-1 text-center space-y-1.5 min-w-0">
                            <div class="flex flex-row items-center gap-2 justify-center">
                                <h1 class="text-xl lg:text-2xl font-bold tracking-tight truncate max-w-full">{{
                                    agent.name
                                    }}
                                </h1>
                                <!-- Compact ID Badge -->
                                <div class="flex items-center gap-2">
                                    <div class="badge badge-ghost badge-sm font-mono opacity-60 text-xs shrink-0 max-w-[10ch] overflow-hidden align-middle"
                                        :title="agent.id">
                                        <span class="block truncate whitespace-nowrap">{{ agent.id }}</span>
                                    </div>
                                </div>
                            </div>

                            <p class="text-base-content/60 text-sm leading-relaxed max-w-2xl mx-auto">{{
                                agent.description || '这个智能体还很神秘，没有描述。' }}</p>
                        </div>
                    </div>

                    <!-- Tabs：宽度与文字显隐都走容器查询（基准=本行容器，非视口断点），
                         侧边栏面板/移动端/整页同一套自适应：极窄(<@sm)占 90% 且只显图标，
                         中等宽度 90% 图标+文字（此时 60% 装不下图标+文字，中段回落会 truncate 咬字），
                         宽容器(≥@2xl)回落 60% 居中；各 tab flex-1 等宽平分自适应，间距 gap-1 固定 -->
                    <div class="mt-6 flex justify-center w-full @container">
                        <div role="tablist"
                            class="bg-base-300 p-1 rounded-full flex relative shadow-inner w-[90%] @2xl:w-[60%] gap-1">
                            <a role="tab" v-for="tab in tabs" :key="tab.id" :aria-label="tab.label"
                                @click="activeTab = tab.id"
                                class="flex-1 min-w-0 flex items-center justify-center gap-1.5 py-2 rounded-full text-sm font-semibold transition-all duration-300 ease-out cursor-pointer select-none"
                                :class="activeTab === tab.id ? 'bg-base-100 text-base-content shadow-sm scale-100' : 'text-base-content/55 hover:text-base-content'">
                                <span v-if="tab.iconSvg" class="h-4 w-4 shrink-0 inline-flex items-center justify-center [&>svg]:w-4 [&>svg]:h-4" v-html="tab.iconSvg"></span>
                                <component v-else-if="tab.icon" :is="tab.icon" class="h-4 w-4 shrink-0" />
                                <span class="hidden @sm:block truncate">{{ tab.label }}</span>
                            </a>
                        </div>
                    </div>
                </div>

                <!-- Content Area -->
                <div class="flex-1 bg-base-50/50 p-4 md:px-8 md:py-6">
                    <div class="w-full h-full max-w-6xl mx-auto">
                        <!-- 扩展注册的 agent-tab 插槽视图，或内置 tab -->
                        <ExtensionViewHost
                            v-if="activeTabItem?.extEntry"
                            :key="`${activeTabItem.id}:${agent.id}:${activeTabItem.extEntry.hash ?? ''}`"
                            :entry="activeTabItem.extEntry"
                            :is-active="makeAgentTabActiveCheck(activeTabItem.extEntry)"
                            :isolated="true"
                            :view-props="{ agentId: agent.id, agent, compact }"
                        />
                        <keep-alive v-else>
                            <component :is="activeTabItem?.component" :agent="agent"
                                :compact="compact" @deleted="$emit('deleted', agentId)" @edit-directories="openDirectoriesModal" />
                        </keep-alive>
                    </div>
                </div>
            </div>

            <!-- Empty State (Agent Not Found) -->
            <div v-else class="h-full flex items-center justify-center">
                <div class="text-center">
                    <h3 class="font-bold text-lg">{{ $t('agent.notFound') }}</h3>
                    <p class="text-base-content/60">{{ $t('agent.configNotFound', { id: agentId }) }}</p>
                </div>
            </div>

        </div>

        <!-- Edit Agent Modal -->
        <AgentFormModal v-if="showEditModal" :show="showEditModal" mode="edit" :agent-data="rawAgentData" :focus-directories="focusDirectories" @close="closeEditModal"
            @saved="handleAgentSaved" />
    </div>
</template>
