<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import {
    CheckIcon, ChevronDownIcon, Cog6ToothIcon, CpuChipIcon, LightBulbIcon,
    MagnifyingGlassIcon, PencilIcon, PlusIcon, StarIcon, TrashIcon, UserGroupIcon, UsersIcon, XMarkIcon,
} from '@heroicons/vue/24/outline'
import ViewHeader from '@/components/ViewHeader.vue'
import AgentAvatar from '@/components/agents/AgentAvatar.vue'
import TeamMemberFields from '@/components/chat/TeamMemberFields.vue'
import ModelSelectMenuContent from '@/components/models/ModelSelectMenuContent.vue'
import { useAgentsState, type AgentInfo } from '@/composables/useAgentsState'
import { useModelsState } from '@/composables/useModelsState'
import { useSessionsState, type TeamGroupExecutionMode, type TeamGroupMemberInput, type TeamHubDefaults } from '@/composables/useSessionsState'
import { useToast } from '@/composables/useToast'
import { useFloatingMenu, useFloatingMenuGroup } from '@/composables/useFloatingMenu'
import { HUB_AGENT_ID, THINKING_LEVELS, buildInlineSource, loadHubSkillsOnce, loadHubToolsOnce, newTeamMemberRow, teamMemberValid, type TeamMemberRow } from '@/utils/team-member'
import {
    addAgentToMembers,
    hasDuplicateAgentMembers,
    makeMemberOwner,
    removeDraftMember,
} from '@/utils/team-group-draft'

const router = useRouter()
const { t } = useI18n()
const toast = useToast()
const agentsState = useAgentsState()
const modelsState = useModelsState()
const sessionsState = useSessionsState()

const groupName = ref(t('sidebar.groupNameDefault'))
// 首位成员 = 群主：与旧向导同源，初始是一行空白 inline 成员由用户填写
//（名字+人格，或切换 agent 引用）——绝不自动选 Agent 当默认群主
const ownerRow = newTeamMemberRow()
ownerRow.name = t('sidebar.groupDefaultOwnerName')
// 群主默认持续会话：主持人需要跨回合记住讨论脉络
ownerRow.persistent = true
// 群主人格预填（可改可清空）：给用户一个起点，不是必填项
ownerRow.systemPrompt = t('sidebar.groupDefaultOwnerPrompt')
const members = ref<TeamMemberRow[]>([ownerRow])
const agentQuery = ref('')
const creating = ref(false)
const moreOpen = ref(false)
const bulletin = ref('')
const executionMode = ref<TeamGroupExecutionMode>('sequential')
const hubModel = ref('')
const hubThinkingLevel = ref('')

const agentsLoaded = ref(agentsState.agentsList.length > 0)
// agentsList 未加载时不下结论（否则首屏会短暂显示 hub 默认模型选择器）
const hubMissing = computed(() => agentsLoaded.value && !agentsState.agentsList.some(agent => agent.id === HUB_AGENT_ID))
const availableModels = computed(() => modelsState.availableModels.value)

// ── 成员编辑弹窗（AgentGroupManage 同款形态）：简卡点击进入，modal 内
// TeamMemberFields 全字段面；草稿副本隔离——取消不动行，保存才回写 ──
const editFormOpen = ref(false)
const editRowId = ref<number | null>(null)
const editDraft = ref<TeamMemberRow>(newTeamMemberRow())
/** 本次弹窗来自「添加自定义成员」时记下该行 id：取消即移除这行空白成员，不留无效卡 */
const removeOnCancelRowId = ref<number | null>(null)
const editFormValid = computed(() => teamMemberValid(editDraft.value))

const hubModelMenu = useFloatingMenu()
const hubThinkingMenu = useFloatingMenu()
const {
    open: hubModelMenuOpen, triggerRef: hubModelTriggerRef,
    panelRef: hubModelPanelRef, menuStyle: hubModelMenuStyle,
} = hubModelMenu
const {
    open: hubThinkingMenuOpen, triggerRef: hubThinkingTriggerRef,
    panelRef: hubThinkingPanelRef, menuStyle: hubThinkingMenuStyle,
} = hubThinkingMenu
useFloatingMenuGroup([hubModelMenu, hubThinkingMenu])

const toggleHubModelMenu = () => {
    hubModelMenu.toggle()
    if (hubModelMenuOpen.value) hubThinkingMenu.close()
}
const toggleHubThinkingMenu = () => {
    hubThinkingMenu.toggle()
    if (hubThinkingMenuOpen.value) hubModelMenu.close()
}
const hubModelLabel = computed(() => {
    if (!hubModel.value) return t('sidebar.hubDefaultFollowSystem')
    for (const group of availableModels.value) {
        const matched = group.models.find(model => `${group.provider}/${model.id}` === hubModel.value)
        if (matched) return `${group.provider} / ${matched.name}`
    }
    return hubModel.value
})
const onHubModelSelect = (value: string) => {
    hubModelMenu.close()
    hubModel.value = value
}
const onHubThinkingSelect = (value: string) => {
    hubThinkingMenu.close()
    hubThinkingLevel.value = value
}
const duplicateAgents = computed(() => hasDuplicateAgentMembers(members.value))
// 创建按钮禁用原因（照 McpView enabledHint 的 title 惯例）；valid 由它派生，单一真相源
const createDisabledReason = computed(() => {
    if (!groupName.value.trim()) return t('sidebar.groupNameRequired')
    if (members.value.length === 0) return t('sidebar.groupMembersRequired')
    const seenNames = new Set<string>()
    for (const member of members.value) {
        const trimmed = member.name.trim()
        if (!trimmed) return t('sidebar.groupMemberIncomplete', { name: t('sidebar.groupUnnamedMember') })
        const lower = trimmed.toLowerCase()
        if (seenNames.has(lower)) return t('sidebar.groupDuplicateMemberName', { name: trimmed })
        seenNames.add(lower)
        if (member.type === 'agent' && !member.agentId) return t('sidebar.groupMemberAgentRequired', { name: member.name })
    }
    if (duplicateAgents.value) return t('sidebar.groupDuplicateAgent')
    return ''
})
const valid = computed(() => createDisabledReason.value === '')
/** 可选 Agent = 全量剔除 hub（hub 自身不可作为成员引用，服务端 invalidMembersReason 会 400）。
 *  徽标分母、空态与 filteredAgents 同源：此前分母/空态读 agentsList，存在 hub 时显示 3/4，
 *  仅有 hub 时误显「无搜索结果」而非「暂无智能体」 */
const selectableAgents = computed(() => agentsState.agentsList.filter(agent => agent.id !== HUB_AGENT_ID))
const filteredAgents = computed(() => {
    const query = agentQuery.value.trim().toLocaleLowerCase()
    const selectable = selectableAgents.value
    if (!query) return selectable
    return selectable.filter(agent =>
        [agent.name, agent.description, agent.id]
            .some(value => value?.toLocaleLowerCase().includes(query)),
    )
})
const addedAgentIds = computed(() => new Set(
    members.value
        .filter(member => member.type === 'agent' && member.agentId)
        .map(member => member.agentId),
))

const isAdded = (agentId: string) => addedAgentIds.value.has(agentId)

const agentsLoadFailed = ref(false)
const loadAgents = async () => {
    agentsLoadFailed.value = false
    try {
        if (!agentsState.agentsList.length) await agentsState.loadAgents()
        agentsLoaded.value = true
    } catch (error) {
        console.error('[GroupCreateView] load agents failed:', error)
        agentsLoadFailed.value = true
    }
}
onMounted(() => {
    if (modelsState.providers.value.length === 0) {
        // loadModels 失败会重新抛出（useModelsState）：浮动 Promise 不 catch = Unhandled Rejection；
        // 失败仅影响成员弹窗的模型下拉（空列表），静默即可
        void modelsState.loadModels().catch(() => { })
    }
    void loadAgents()
})

const addAgent = (agent: AgentInfo) => {
    members.value = addAgentToMembers(members.value, agent)
}

const setOwner = (rowId: number) => {
    members.value = makeMemberOwner(members.value, rowId)
}

const removeMember = (rowId: number) => {
    if (members.value.length <= 1) return
    if (editRowId.value === rowId) {
        editFormOpen.value = false
        editRowId.value = null
        removeOnCancelRowId.value = null
    }
    members.value = removeDraftMember(members.value, rowId)
}

const cloneRow = (row: TeamMemberRow): TeamMemberRow => ({
    ...row,
    enabledTools: [...row.enabledTools],
    enabledSkills: [...row.enabledSkills],
    selectedExtensions: [...row.selectedExtensions],
})

const openEdit = (member: TeamMemberRow, newlyAdded = false) => {
    editRowId.value = member._rowId ?? null
    editDraft.value = cloneRow(member)
    removeOnCancelRowId.value = newlyAdded ? member._rowId ?? null : null
    editFormOpen.value = true
    // 弹窗打开后聚焦首个输入框：Esc（挂 dialog 上）与键盘可达性都依赖焦点进弹窗
    void nextTick(() => {
        document.querySelector<HTMLTextAreaElement | HTMLInputElement>('dialog.modal-open input, dialog.modal-open textarea')?.focus()
    })
}

const closeEdit = () => {
    if (removeOnCancelRowId.value != null) {
        members.value = removeDraftMember(members.value, removeOnCancelRowId.value)
    }
    editFormOpen.value = false
    editRowId.value = null
    removeOnCancelRowId.value = null
}

const saveEdit = () => {
    if (!editFormValid.value || editRowId.value == null) return
    const rowId = editRowId.value
    members.value = members.value.map(member =>
        member._rowId === rowId ? { ...editDraft.value, _rowId: rowId } : member)
    editFormOpen.value = false
    editRowId.value = null
    removeOnCancelRowId.value = null
}

const addCustomMember = () => {
    const member = newTeamMemberRow()
    members.value = [...members.value, member]
    openEdit(member, true)
}

const AGENT_DRAG_TYPE = 'application/x-seedcode-agent-id'
const dragActive = ref(false)
let dragDepth = 0

const onAgentDragStart = (event: DragEvent, agent: AgentInfo) => {
    if (isAdded(agent.id)) {
        event.preventDefault()
        return
    }
    if (!event.dataTransfer) return
    event.dataTransfer.effectAllowed = 'copy'
    event.dataTransfer.setData(AGENT_DRAG_TYPE, agent.id)
    event.dataTransfer.setData('text/plain', agent.id)
}

/** 只认自定义 MIME 的拖拽（与 onAgentDrop 同口径）：拖入任意文本/文件时落区不高亮 */
const isAgentDrag = (event: DragEvent): boolean =>
    Array.from(event.dataTransfer?.types ?? []).includes(AGENT_DRAG_TYPE)

const onAgentDragEnter = (event: DragEvent) => {
    if (!isAgentDrag(event)) return
    event.preventDefault()
    dragDepth += 1
    dragActive.value = true
}

const onAgentDragOver = (event: DragEvent) => {
    if (!isAgentDrag(event)) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
}

const onAgentDragLeave = (event: DragEvent) => {
    if (!isAgentDrag(event)) return
    dragDepth = Math.max(0, dragDepth - 1)
    if (dragDepth === 0) dragActive.value = false
}

/** 源行 dragend（松手 / Esc 取消 / 落到窗外）：无条件复位，dragleave 不成对的边缘场景不残留高亮 */
const onAgentDragEnd = () => {
    dragDepth = 0
    dragActive.value = false
}

const onAgentDrop = (event: DragEvent) => {
    dragDepth = 0
    dragActive.value = false
    // 只认自定义 MIME：text/plain 兜底会让任意选中文本拖入时误匹配 agentId
    const id = (event.dataTransfer?.getData(AGENT_DRAG_TYPE) || '').trim()
    if (!id) return
    const agent = agentsState.agentsList.find(agent => agent.id === id)
    if (agent) addAgent(agent)
}

const submit = async () => {
    if (creating.value || !valid.value) return
    creating.value = true
    try {
        // hub 工具/技能全集（buildInlineSource 差集计算用）：模块级共享加载器，
        // 失败返空集合——新建成员无 _pending 差集，投影与旧向导同语义
        // hub 全集只对「inline 成员处于 custom 模式」有意义（差集计算）；
        // inherit/none 不读全集——首建群时 hub agent 尚不存在，无条件门控会把
        // 第一个群永远拦死，故按需加载
        const needTools = members.value.some(m => m.type === 'inline' && m.toolsMode === 'custom')
        const needSkills = members.value.some(m => m.type === 'inline' && m.skillsMode === 'custom')
        const [tools, skills] = await Promise.all([
            needTools ? loadHubToolsOnce() : Promise.resolve(null),
            needSkills ? loadHubSkillsOnce() : Promise.resolve(null),
        ])
        // 清单加载失败时不能提交：custom 模式的差集会用空全集回算成「全放行」，
        // 权限面被静默扩大（C-I3）。保留草稿，提示重试
        if ((tools && !tools.ok) || (skills && !skills.ok)) {
            toast.error(t(hubMissing.value ? 'sidebar.groupHubNotInitialized' : 'sidebar.groupHubCatalogUnavailable'), 5000)
            return
        }
        const hubTools = tools?.items ?? []
        const hubSkills = skills?.items ?? []
        const payload: {
            name: string
            members: TeamGroupMemberInput[]
            bulletin?: string
            executionMode?: TeamGroupExecutionMode
            hubDefaults?: TeamHubDefaults
        } = {
            name: groupName.value.trim(),
            members: members.value.map(member => ({
                name: member.name.trim(),
                ...(member.description?.trim() ? { description: member.description.trim() } : {}),
                source: member.type === 'agent'
                    ? { type: 'agent' as const, agentId: member.agentId }
                    : buildInlineSource(member, hubTools, hubSkills),
                persistent: member.persistent,
            })),
            executionMode: executionMode.value,
        }
        if (bulletin.value.trim()) payload.bulletin = bulletin.value.trim()
        // 与旧创建链一致：仅首建 hub 时携带，provider/model 按首个 / 拆分。
        if (hubMissing.value && (hubModel.value.includes('/') || hubThinkingLevel.value)) {
            const slash = hubModel.value.indexOf('/')
            payload.hubDefaults = {
                ...(hubModel.value.includes('/') ? {
                    provider: hubModel.value.slice(0, slash),
                    model: hubModel.value.slice(slash + 1),
                } : {}),
                ...(hubThinkingLevel.value ? { thinkingLevel: hubThinkingLevel.value } : {}),
            }
        }
        const result = await sessionsState.createTeamGroup(payload)
        if (result?.shellSessionId) {
            await router.replace({ name: 'chat', params: { sessionkey: result.shellSessionId } })
        }
    } catch (error) {
        console.error('[GroupCreateView] create group failed:', error)
        toast.error((error as Error)?.message || t('sidebar.createGroupFailed'), 5000)
    } finally {
        creating.value = false
    }
}
</script>

<template>
    <div class="flex flex-col h-full">
        <ViewHeader :title="$t('sidebar.newGroup')" is-main-page wc-pad>
            <template #actions>
                <button class="btn btn-primary btn-sm" :disabled="!valid || creating"
                    :title="valid ? '' : createDisabledReason" @click="submit">
                    <span v-if="creating" class="loading loading-spinner loading-xs"></span>
                    {{ $t('sidebar.createGroup') }}
                </button>
            </template>
        </ViewHeader>

        <div class="flex-1 overflow-y-auto p-4 md:p-6">
            <div class="space-y-6">
                <!-- 群信息（卡片壳同 AgentGroupManage 成员卡 / PromptCard） -->
                <section class="card bg-base-200 border border-base-300 shadow-sm">
                    <div class="card-body p-4">
                        <div class="flex flex-col gap-3 sm:flex-row sm:items-end">
                            <div class="form-control min-w-0 flex-1">
                                <label class="label" for="group-name">
                                    <span class="label-text">{{ $t('sidebar.groupName') }}</span>
                                </label>
                                <input id="group-name" v-model="groupName" type="text" class="input input-bordered w-full"
                                    :placeholder="$t('sidebar.groupNamePh')" />
                            </div>
                            <button class="btn btn-ghost btn-sm gap-1" :aria-expanded="moreOpen"
                                @click="moreOpen = !moreOpen">
                                <Cog6ToothIcon class="w-4 h-4" />
                                {{ $t('sidebar.groupMoreSettings') }}
                                <ChevronDownIcon class="w-4 h-4 transition-transform" :class="{ 'rotate-180': moreOpen }" />
                            </button>
                        </div>

                        <div v-show="moreOpen" class="mt-4 space-y-4 border-t border-base-300 pt-4">
                            <div class="form-control">
                                <label class="label" for="group-bulletin">
                                    <span class="label-text">{{ $t('sidebar.groupBulletin') }}</span>
                                </label>
                                <textarea id="group-bulletin" v-model="bulletin" class="textarea textarea-bordered w-full"
                                    rows="3" :placeholder="$t('sidebar.groupBulletinHint')"></textarea>
                            </div>

                            <div class="form-control">
                                <label class="label" for="group-exec-mode">
                                    <span class="label-text">{{ $t('sidebar.groupExecutionMode') }}</span>
                                </label>
                                <select id="group-exec-mode" v-model="executionMode" class="select select-bordered select-sm w-full">
                                    <option value="sequential">{{ $t('sidebar.executionSequential') }}</option>
                                    <option value="parallel">{{ $t('sidebar.executionParallel') }}</option>
                                </select>
                            </div>

                            <div v-if="hubMissing" class="form-control w-full">
                                <label class="label">
                                    <span class="label-text font-medium">{{ $t('sidebar.hubDefaultModel') }}</span>
                                </label>
                                <div class="grid gap-3 sm:grid-cols-2">
                                    <button ref="hubModelTriggerRef" type="button" @click.stop="toggleHubModelMenu"
                                        class="btn btn-sm h-8 min-h-8 w-full justify-between gap-1 rounded-lg border border-base-300 bg-base-200 px-2 font-normal transition-all hover:border-base-content/40 hover:bg-base-300"
                                        :title="$t('provider.selectModel')">
                                        <CpuChipIcon class="w-3.5 h-3.5 shrink-0" />
                                        <span class="min-w-0 flex-1 truncate text-left">{{ hubModelLabel }}</span>
                                        <ChevronDownIcon class="w-3 h-3 shrink-0 opacity-50 transition-transform"
                                            :class="{ 'rotate-180': hubModelMenuOpen }" />
                                    </button>
                                    <button ref="hubThinkingTriggerRef" type="button" @click.stop="toggleHubThinkingMenu"
                                        class="btn btn-sm h-8 min-h-8 w-full justify-between gap-1 rounded-lg border border-base-300 bg-base-200 px-2 font-normal transition-all hover:border-base-content/40 hover:bg-base-300">
                                        <LightBulbIcon class="w-3.5 h-3.5 shrink-0" />
                                        <span class="min-w-0 flex-1 truncate text-left">{{ hubThinkingLevel
                                            ? $t(`chat.thinkingLevels.${hubThinkingLevel}`) : $t('sidebar.hubDefaultFollowSystem') }}</span>
                                        <ChevronDownIcon class="w-3 h-3 shrink-0 opacity-50 transition-transform"
                                            :class="{ 'rotate-180': hubThinkingMenuOpen }" />
                                    </button>
                                </div>
                                <p class="mt-2 text-xs text-base-content/60">{{ $t('sidebar.hubDefaultHint') }}</p>
                            </div>
                        </div>
                    </div>
                </section>

                <!-- 双栏（AgentsView master-detail 同构）：宽屏 Agent 库左 / 成员右；
                     窄屏单列成员在上、Agent 库在下，拖拽非必需 -->
                <div class="flex flex-col gap-6 lg:flex-row lg:items-start">
                <!-- Agent 库：宽屏左侧窄栏（AgentsView 侧栏同构 w-96），AgentSidebar 列表行同款；
                     窄屏单列 2 栏网格 -->
                <section class="order-2 flex w-full flex-col gap-4 lg:order-1 lg:w-96 lg:shrink-0">
                    <h3 class="text-lg font-bold flex items-center gap-2">
                        <UsersIcon class="w-5 h-5 text-primary" />
                        {{ $t('sidebar.groupAgentsSection') }}
                        <span class="badge badge-neutral badge-sm">{{ filteredAgents.length }}/{{ selectableAgents.length }}</span>
                    </h3>
                    <!-- 搜索框（ModelSelectMenuContent 同款：relative + 绝对定位放大镜） -->
                    <div class="relative">
                        <input v-model="agentQuery" type="text" :placeholder="$t('sidebar.groupAgentSearch')"
                            class="input input-sm input-bordered w-full pl-8" />
                        <MagnifyingGlassIcon class="w-4 h-4 absolute left-2.5 top-2.5 opacity-50" />
                    </div>
                    <div v-if="agentsLoadFailed" class="flex flex-col items-center justify-center gap-3 p-8 text-base-content/50">
                        <p class="text-center italic text-sm">{{ $t('sidebar.groupAgentsLoadFailed') }}</p>
                        <button class="btn btn-ghost btn-sm" @click="loadAgents">{{ $t('common.refresh') }}</button>
                    </div>
                    <div v-else-if="selectableAgents.length === 0" class="flex flex-col items-center justify-center p-8 text-base-content/50">
                        <div class="text-4xl mb-4">🤖</div>
                        <p class="text-center italic text-sm">{{ $t('sidebar.groupNoAgents') }}</p>
                    </div>
                    <div v-else-if="filteredAgents.length === 0" class="text-center py-8 opacity-50">
                        {{ $t('common.noResults') }}
                    </div>
                    <div v-else class="flex flex-col">
                        <div v-for="agent in filteredAgents" :key="agent.id"
                            class="group flex items-stretch pl-4 transition-colors"
                            :class="[isAdded(agent.id) ? '' : 'cursor-grab hover:bg-base-300 active:cursor-grabbing']"
                            :draggable="!isAdded(agent.id)" @dragstart="onAgentDragStart($event, agent)" @dragend="onAgentDragEnd">
                            <div class="self-center shrink-0 my-3 mr-3">
                                <AgentAvatar :avatar="agent.avatar" :name="agent.name || agent.id" size="sm" />
                            </div>
                            <div class="flex flex-1 items-center py-3 pr-4 border-b border-base-300 min-w-0 group-last:border-none">
                                <div class="flex-1 min-w-0">
                                    <div class="font-bold text-[15px] text-base-content truncate">{{ agent.name || agent.id }}</div>
                                    <div class="text-xs text-base-content/50 truncate">
                                        {{ agent.description || agent.id }}
                                    </div>
                                </div>
                                <span v-if="isAdded(agent.id)" class="badge badge-primary badge-outline badge-xs shrink-0 ml-2">
                                    <CheckIcon class="w-3 h-3" />{{ $t('sidebar.groupAgentAdded') }}
                                </span>
                                <button v-else class="btn btn-ghost btn-circle btn-xs shrink-0 ml-2"
                                    :title="$t('sidebar.groupAddAgent')" :aria-label="$t('sidebar.groupAddAgent')"
                                    @click="addAgent(agent)">
                                    <PlusIcon class="w-5 h-5" />
                                </button>
                            </div>
                        </div>
                    </div>
                </section>
                <section class="order-1 flex min-w-0 flex-1 flex-col gap-4 lg:order-2" @dragenter="onAgentDragEnter($event)"
                    @dragover="onAgentDragOver($event)" @dragleave="onAgentDragLeave($event)" @drop.prevent="onAgentDrop">
                    <div class="flex justify-between items-center">
                        <h3 class="text-lg font-bold flex items-center gap-2">
                            <UserGroupIcon class="w-5 h-5 text-primary" />
                            {{ $t('sidebar.groupMembersSection') }}
                            <span class="badge badge-neutral badge-sm">{{ members.length }}</span>
                        </h3>
                        <button class="btn btn-ghost btn-circle btn-xs" :title="$t('sidebar.groupCustomMember')"
                            :aria-label="$t('sidebar.groupCustomMember')" @click="addCustomMember">
                            <PlusIcon class="w-5 h-5" />
                        </button>
                    </div>
                    <div v-if="duplicateAgents" class="alert alert-error py-2 text-sm">
                        {{ $t('sidebar.groupDuplicateAgent') }}
                    </div>

                    <div class="flex flex-col gap-4 transition-colors"
                        :class="dragActive ? 'rounded-xl bg-primary/10 ring-2 ring-primary/40' : ''">
                        <div v-for="(member, index) in members" :key="member._rowId"
                            class="card bg-base-200 border border-base-300 shadow-sm cursor-pointer hover:border-primary transition-colors hover:shadow-md"
                            @click="openEdit(member)">
                            <div class="card-body p-3 sm:p-4">
                                <div class="flex items-center justify-between gap-2">
                                    <div class="flex items-center gap-2 min-w-0">
                                        <div class="w-2 h-2 rounded-full shrink-0"
                                            :class="index === 0 ? 'bg-primary' : 'bg-base-content/30'"></div>
                                        <h4 class="font-bold text-sm truncate">{{ member.name || $t('sidebar.groupUnnamedMember') }}</h4>
                                    </div>
                                    <div class="flex items-center gap-1 shrink-0">
                                        <div v-if="index === 0" class="badge badge-primary badge-xs">{{ $t('sidebar.groupOwnerBadge') }}</div>
                                        <div class="badge badge-ghost badge-xs font-mono">{{ member.type === 'agent' ? (member.agentId ?? 'agent') : $t('sidebar.groupInlineBadge') }}</div>
                                        <div v-if="member.model" class="badge badge-outline badge-xs font-mono">{{ member.model.slice(member.model.indexOf('/') + 1) }}</div>
                                        <div v-if="member.thinkingLevel" class="badge badge-outline badge-xs">{{ $t(`chat.thinkingLevels.${member.thinkingLevel}`) }}</div>
                                    </div>
                                </div>
                                <p v-if="member.description" class="text-xs text-base-content/80 line-clamp-2">
                                    {{ member.description }}
                                </p>
                                <p v-else-if="member.type === 'inline'" class="text-xs opacity-60 line-clamp-2">
                                    {{ member.systemPrompt || $t('sidebar.groupOwnerEmptyHint') }}
                                </p>
                                <div class="flex items-center justify-between pt-2 border-t border-base-300" @click.stop>
                                    <label class="label cursor-pointer gap-1.5 text-xs py-0" :title="t('sidebar.persistentHint')">
                                        <span class="label-text">{{ $t('sidebar.persistentToggle') }}</span>
                                        <input v-model="member.persistent" type="checkbox" class="toggle toggle-xs toggle-primary"
                                            :aria-label="$t('sidebar.persistentToggle')" />
                                    </label>
                                    <div class="flex items-center gap-1">
                                        <button class="btn btn-ghost btn-xs gap-1" @click="openEdit(member)">
                                            <PencilIcon class="w-3.5 h-3.5" />
                                            {{ $t('common.edit') }}
                                        </button>
                                        <button v-if="index !== 0" class="btn btn-ghost btn-xs gap-1" :title="$t('sidebar.groupSetOwner')"
                                            @click="setOwner(member._rowId!)">
                                            <StarIcon class="w-3.5 h-3.5" />
                                            {{ $t('sidebar.groupSetOwner') }}
                                        </button>
                                        <button class="btn btn-ghost btn-xs btn-square text-error/50 hover:text-error"
                                            :disabled="members.length === 1" :title="$t('sidebar.groupRemoveMember')"
                                            :aria-label="$t('sidebar.groupRemoveMember')" @click="removeMember(member._rowId!)">
                                            <TrashIcon class="w-3.5 h-3.5" />
                                        </button>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </section>
                </div>
            </div>
        </div>

        <Teleport to="body">
            <!-- 成员编辑弹窗：简卡点击进入，全字段面在 modal 内（AgentGroupManage 同款） -->
            <dialog v-if="editFormOpen" class="modal modal-open z-[210]" @keydown.esc.stop="closeEdit">
                <button class="modal-backdrop" type="button" :aria-label="$t('sidebar.cancel')" @click="closeEdit"></button>
                <div class="modal-box max-w-lg bg-base-100 w-full p-4">
                    <div class="flex justify-between items-center mb-4">
                        <h3 class="font-bold text-lg">{{ $t('sidebar.groupEditMember') }}</h3>
                        <button class="btn btn-sm btn-circle btn-ghost" :aria-label="$t('sidebar.cancel')" @click="closeEdit">
                            <XMarkIcon class="w-5 h-5" />
                        </button>
                    </div>
                    <TeamMemberFields :member="editDraft" />
                    <div class="modal-action mt-4">
                        <button class="btn btn-ghost" @click="closeEdit">{{ $t('sidebar.cancel') }}</button>
                        <button class="btn btn-primary" :disabled="!editFormValid" @click="saveEdit">{{ $t('common.save') }}</button>
                    </div>
                </div>
            </dialog>
            <div v-if="hubModelMenuOpen" ref="hubModelPanelRef" :style="hubModelMenuStyle"
                class="z-[300] flex flex-col overflow-hidden rounded-box border border-base-300 bg-base-100 shadow-xl">
                <button type="button" @click="onHubModelSelect('')"
                    class="flex shrink-0 items-center gap-2 border-b border-base-300 px-4 py-2 text-left text-xs transition-colors hover:bg-base-200"
                    :class="{ 'bg-primary/10 text-primary': !hubModel }">
                    {{ $t('sidebar.hubDefaultFollowSystem') }}
                </button>
                <ModelSelectMenuContent :available-models="availableModels"
                    :current-model="hubModel" @select="onHubModelSelect" />
            </div>
            <ul v-if="hubThinkingMenuOpen" ref="hubThinkingPanelRef" :style="hubThinkingMenuStyle"
                class="z-[300] menu overflow-y-auto rounded-box border border-base-300 bg-base-100 p-2 shadow-xl">
                <li>
                    <a @click="onHubThinkingSelect('')" class="flex items-center gap-2 rounded-lg"
                        :class="{ 'bg-primary/10 text-primary': !hubThinkingLevel }">
                        <span class="flex-1">{{ $t('sidebar.hubDefaultFollowSystem') }}</span>
                        <CheckIcon v-if="!hubThinkingLevel" class="h-4 w-4 shrink-0" />
                    </a>
                </li>
                <li v-for="level in THINKING_LEVELS" :key="level">
                    <a @click="onHubThinkingSelect(level)" class="flex items-center gap-2 rounded-lg"
                        :class="{ 'bg-primary/10 text-primary': level === hubThinkingLevel }">
                        <span class="flex-1">{{ $t(`chat.thinkingLevels.${level}`) }}</span>
                        <CheckIcon v-if="level === hubThinkingLevel" class="h-4 w-4 shrink-0" />
                    </a>
                </li>
            </ul>
        </Teleport>
    </div>
</template>
