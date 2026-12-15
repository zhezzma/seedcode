<script setup lang="ts">
import { computed, ref, onDeactivated, onBeforeUnmount } from 'vue'
import { useToast } from '../../../composables/useToast'

import { useModelsState } from '../../../composables/useModelsState'
import { AgentInfo, useAgentsState } from '../../../composables/useAgentsState'
import { useI18n } from 'vue-i18n'
import {
    FingerPrintIcon,
    ExclamationTriangleIcon,
    CpuChipIcon,
    ChevronUpIcon,
} from '@heroicons/vue/24/outline'
import ModelSelectMenuContent from '../../models/ModelSelectMenuContent.vue'
import WorkspaceBindDialog from '../../workspace/WorkspaceBindDialog.vue'
import { useWorkspaceTree } from '../../../composables/useWorkspaceTree'
import { useWorkspaceGit } from '../../../composables/useWorkspaceGit'
import { useAgentFiles } from '../../../composables/useAgentFiles'
import { useWorkspaceViewer } from '../../../composables/useWorkspaceViewer'
import { useWorkspacePanel } from '../../../composables/useWorkspacePanel'
import { clearWorkspacePathCaches } from '../../../utils/open-workspace-path'


// Props
const props = defineProps<{
    agent: AgentInfo
    /** 嵌入窄容器（workspace 面板）时置 true：布局用移动端规格（视口断点管不到容器宽度） */
    compact?: boolean
}>()

const emit = defineEmits<{
    (e: 'deleted'): void
}>()

const toast = useToast()
const agentsState = useAgentsState()
const modelsState = useModelsState()

const { t } = useI18n()

// Workspace rebind dialog
const showWorkspaceDialog = ref(false)
// 改绑 workspace 后强制失效 workspace store：ensureAgent 只认 agentId，
// 同 agent 改绑（W1→W2）是 no-op，旧 workspace 的树/git 缓存会一直活到手动刷新。
const wsTree = useWorkspaceTree()
const wsGit = useWorkspaceGit()
const wsAgentFiles = useAgentFiles()
const wsPanelStore = useWorkspacePanel()
const wsViewer = useWorkspaceViewer()
const onWorkspaceUpdated = async () => {
    await agentsState.loadAgents()
    // 仅清归属是该 agent 的（别的 agent 的数据本就不在缓存里，不用陪葬）。
    const id = props.agent?.id
    if (id) {
        // viewer 是全局单槽：还开着旧 workspace 的文件时，改绑后同相对路径会指向
        // 新 workspace 的另一个文件，保存会写错地方。dirty 时提示（buffer 内容
        // 随关闭丢弃，与 HomeView 切 agent 的处理一致）。
        if (wsViewer.current.value) {
            if (wsViewer.dirty.value) {
                toast.warning(t('workspace.discardedDirty', { path: wsViewer.dirty.value.path }))
            }
            wsViewer.close()
        }
        if (wsGit.currentAgentId === id) wsGit.reset()
        if (wsTree.currentAgentId === id) wsTree.reset()
        if (wsAgentFiles.currentAgentId === id) wsAgentFiles.reset()
        // 旧 workspace 里记住的仓库选择一并清除，避免 Git tab 对着不存在的仓库报错。
        wsPanelStore.clearRepoForAgent(id)
        // 清工具卡与扩展共享的 workspace root / repos 路径缓存，防止继续解析到旧 workspace
        clearWorkspacePathCaches()
    }
    toast.success(t('workspaceBinding.rebindDone'))
}



// Current model binding — uses agent.defaultModel via updateAgent API
const currentModel = computed({
    get: () => {
        if (props.agent?.defaultProvider && props.agent?.defaultModel) {
            return `${props.agent.defaultProvider}/${props.agent.defaultModel}`
        }
        return ''
    },
    set: async (val: string) => {
        try {
            const [provider, ...rest] = val.split('/')
            const model = rest.join('/')
            await agentsState.updateAgent({
                agentId: props.agent.id,
                defaultModel: model,
                defaultProvider: provider
            })
        } catch (err: any) {
            toast.error(err.message || String(err))
        }
    }
})

// Top-level alias so Vue auto-unwraps in template
const availableModels = modelsState.availableModels

const isCurrentModelAvailable = computed(() => {
    const val = currentModel.value
    if (!val) return true
    for (const group of availableModels.value) {
        if (group.models.some((m: any) => `${group.provider}/${m.id}` === val)) return true
    }
    return false
})

const modelDropdownOpen = ref(false)
const modelDropdownRef = ref<HTMLElement | null>(null)
const modelTriggerRef = ref<HTMLElement | null>(null)
const modelDropdownStyle = ref<Record<string, string>>({})

const currentModelLabel = computed(() => {
    const val = currentModel.value
    if (!val) return t('agent.selectModel')

    for (const group of availableModels.value) {
        const matched = group.models.find((m: any) => `${group.provider}/${m.id}` === val)
        if (matched) return matched.name
    }

    return `${val} (${t('agent.unknownModel')})`
})

const updateModelDropdownPosition = () => {
    if (window.innerWidth >= 640) {
        modelDropdownStyle.value = {}
        return
    }

    const rect = modelTriggerRef.value?.getBoundingClientRect()
    if (!rect) return

    modelDropdownStyle.value = {
        bottom: `${window.innerHeight - rect.top + 8}px`
    }
}

let dropdownListenersBound = false

const bindDropdownListeners = () => {
    if (dropdownListenersBound) return
    dropdownListenersBound = true
    document.addEventListener('click', handleDocumentClick)
    window.addEventListener('resize', handleViewportChange)
    window.addEventListener('scroll', handleViewportChange, true)
}

const unbindDropdownListeners = () => {
    if (!dropdownListenersBound) return
    dropdownListenersBound = false
    document.removeEventListener('click', handleDocumentClick)
    window.removeEventListener('resize', handleViewportChange)
    window.removeEventListener('scroll', handleViewportChange, true)
}

const closeModelDropdown = () => {
    modelDropdownOpen.value = false
    unbindDropdownListeners()
}

const toggleModelDropdown = () => {
    if (modelDropdownOpen.value) {
        closeModelDropdown()
    } else {
        modelDropdownOpen.value = true
        updateModelDropdownPosition()
        bindDropdownListeners()
    }
}

const handleAgentModelSelect = (modelId: string) => {
    closeModelDropdown()
    currentModel.value = modelId
}

const handleDocumentClick = (event: MouseEvent) => {
    const target = event.target as Node | null
    if (!modelDropdownOpen.value || !target) return
    if (!modelDropdownRef.value?.contains(target)) {
        closeModelDropdown()
    }
}

const handleViewportChange = () => {
    if (modelDropdownOpen.value) {
        updateModelDropdownPosition()
    }
}

onDeactivated(closeModelDropdown)
onBeforeUnmount(closeModelDropdown)


const defaultThinkingLevel = computed({
    get: () => props.agent?.defaultThinkingLevel || 'high',
    set: async (val: string) => {
        try {
            await agentsState.updateAgent({
                agentId: props.agent.id,
                defaultThinkingLevel: val
            })
        } catch (err: any) {
            toast.error(err.message || String(err))
        }
    }
})

// 队列/执行模式回退值对齐服务端 DEFAULT_AGENT_CONFIG / 框架默认
// （steering/followUp 缺省 one-at-a-time，toolExecution 缺省 parallel）
const steeringMode = computed({
    get: () => props.agent?.steeringMode || 'one-at-a-time',
    set: async (val: string) => {
        try {
            await agentsState.updateAgent({
                agentId: props.agent.id,
                steeringMode: val
            })
        } catch (err: any) {
            toast.error(err.message || String(err))
        }
    }
})

const followUpMode = computed({
    get: () => props.agent?.followUpMode || 'one-at-a-time',
    set: async (val: string) => {
        try {
            await agentsState.updateAgent({
                agentId: props.agent.id,
                followUpMode: val
            })
        } catch (err: any) {
            toast.error(err.message || String(err))
        }
    }
})

// 回退值对齐服务端 DEFAULT_AGENT_CONFIG（afterFailedRun 缺省 keep：对齐上游 pi 默认，
// run 失败后排队消息留队等下一条输入到达；可在面板切 continue 自动续跑 / withdraw 撤回）
const afterFailedRun = computed({
    get: () => props.agent?.afterFailedRun || 'keep',
    set: async (val: string) => {
        try {
            await agentsState.updateAgent({
                agentId: props.agent.id,
                afterFailedRun: val
            })
        } catch (err: any) {
            toast.error(err.message || String(err))
        }
    }
})

const toolExecution = computed({
    get: () => props.agent?.toolExecution || 'parallel',
    set: async (val: string) => {
        try {
            await agentsState.updateAgent({
                agentId: props.agent.id,
                toolExecution: val
            })
        } catch (err: any) {
            toast.error(err.message || String(err))
        }
    }
})

// 崩溃重启上限（服务端默认 5）。数字输入的清空/非整数值不落盘（v-model.number
// 清空得 ''，非法输入不发请求，输入框随后由服务端回显值拉回真值）。
const restartLimit = computed({
    get: () => props.agent?.restartLimit ?? 5,
    set: async (val: number | '') => {
        if (typeof val !== 'number' || !Number.isInteger(val) || val <= 0) return
        try {
            await agentsState.updateAgent({
                agentId: props.agent.id,
                restartLimit: val
            })
        } catch (err: any) {
            toast.error(err.message || String(err))
        }
    }
})

// 会话级轮数上限（pi-durable 1.5.0，缺省 = 不限；与 goal 的自动轮数封顶是两个
// 概念）。关键差异：留空是合法终态——清空输入框发 null 哨兵显式解除上限
//（deepMerge 跳过 undefined，清除意图必须经 null 到服务端 merge 站点 delete）。
// 由此三个必须：
// 1) .lazy：中间态不提交。type=number 对 "1."/"-" 等未完成输入在 DOM 层规范为
//    空串，逐击键（input 事件）会把「正在输入」误读成「主动清空」而误发 null
//    （敲 1.5："1"→设 1，"."→解除上限）。change（失焦/回车）才触达 setter。
// 2) 0/负/非整数宁拒不吞，toast 明示——与 restartLimit 的静默拒绝不同：那里有
//    服务端回显把框拉回真值，本字段的成功路径才回显，失败路径不拉。
// 3) 失败回拉：PATCH 失败时 agentsList 不变、无重渲染，输入框会停在错误的空态
//    （显示「不限」而上限仍在），故 catch 里重拉列表回到服务端真值。
const maxTurns = computed({
    get: () => props.agent?.maxTurns ?? '',
    set: async (val: number | '') => {
        if (val === '') {
            try {
                await agentsState.updateAgent({
                    agentId: props.agent.id,
                    maxTurns: null
                })
            } catch (err: any) {
                toast.error(err.message || String(err))
                agentsState.loadAgents().catch(() => { })
            }
            return
        }
        if (typeof val !== 'number' || !Number.isInteger(val) || val <= 0) {
            toast.error(t('agent.maxTurnsInvalid'))
            return
        }
        try {
            await agentsState.updateAgent({
                agentId: props.agent.id,
                maxTurns: val
            })
        } catch (err: any) {
            toast.error(err.message || String(err))
            agentsState.loadAgents().catch(() => { })
        }
    }
})

// 模型/思考档位生效范围：session = 切换后全部分支生效；branch = 各分支独立记忆
const modelScope = computed({
    get: () => props.agent?.modelScope || 'session',
    set: async (val: string) => {
        try {
            await agentsState.updateAgent({
                agentId: props.agent.id,
                modelScope: val
            })
        } catch (err: any) {
            toast.error(err.message || String(err))
        }
    }
})

// 崩溃恢复策略（agent 重新打开时对崩溃遗留任务的处理；回退值对齐服务端/框架默认 resume）
const startupInterruptedTasks = computed({
    get: () => props.agent?.startup?.interruptedForegroundTasks || 'resume',
    set: async (val: string) => {
        try {
            await agentsState.updateAgent({
                agentId: props.agent.id,
                startup: { interruptedForegroundTasks: val }
            })
        } catch (err: any) {
            toast.error(err.message || String(err))
        }
    }
})

const compactionModal = ref<HTMLDialogElement | null>(null)
const compactionSettings = ref<{
    enabled: boolean;
    reserveTokens: number;
    keepRecentTokens: number;
}>({
    enabled: false,
    reserveTokens: 16384,
    keepRecentTokens: 20000
})

const openCompactionModal = () => {
    // 回退值对齐服务端 DEFAULT_AGENT_CONFIG（compaction.enabled 默认 true）
    const c = props.agent?.compaction;
    compactionSettings.value = {
        enabled: c?.enabled ?? true,
        reserveTokens: c?.reserveTokens ?? 16384,
        keepRecentTokens: c?.keepRecentTokens ?? 20000
    }
    compactionModal.value?.showModal()
}

const saveCompaction = async () => {
    try {
        // 主字段归一：清空 = 省略该字段（服务端 deepMerge 保持已存值；从未存过则框架
        // 默认生效），避免 v-model.number 清空后拿到 '' 原样落盘（'' 在阈值算式里按 0 计）
        const reserveTokens = toNumOrUndefined(compactionSettings.value.reserveTokens)
        const keepRecentTokens = toNumOrUndefined(compactionSettings.value.keepRecentTokens)
        await agentsState.updateAgent({
            agentId: props.agent.id,
            compaction: {
                enabled: compactionSettings.value.enabled,
                ...(reserveTokens !== undefined ? { reserveTokens } : {}),
                ...(keepRecentTokens !== undefined ? { keepRecentTokens } : {})
            }
        })
        toast.success(t('common.savedSuccess'))
        compactionModal.value?.close()
    } catch (err: any) {
        toast.error(err.message || String(err))
    }
}

const retryModal = ref<HTMLDialogElement | null>(null)
const retrySettings = ref<{
    enabled: boolean;
    maxRetries: number;
    baseDelayMs: number;
    maxAgentDelayMs: number;
}>({
    enabled: true,
    maxRetries: 3,
    baseDelayMs: 2000,
    maxAgentDelayMs: 60000
})

/** number input 清空时 v-model.number 会得到 ''，统一归一为 undefined（不写该字段） */
const toNumOrUndefined = (v: number | '' | undefined): number | undefined =>
    (v === undefined || v === '' || Number.isNaN(v)) ? undefined : v

const openRetryModal = () => {
    // 回退值对齐 pi DEFAULT_RETRY_POLICY（enabled/maxRetries/baseDelayMs 与
    // 服务端 DEFAULT_AGENT_CONFIG 同值；旧客户端写入的 maxDelayMs 是无效字段，不读）
    const r = props.agent?.retry;
    retrySettings.value = {
        enabled: r?.enabled ?? true,
        maxRetries: r?.maxRetries ?? 3,
        baseDelayMs: r?.baseDelayMs ?? 2000,
        maxAgentDelayMs: r?.maxAgentDelayMs ?? 60000
    }
    retryModal.value?.showModal()
}

const saveRetry = async () => {
    try {
        // 主字段归一：清空 = 省略该字段（服务端 deepMerge 保持已存值；从未存过则 pi 默认生效）
        const maxRetries = toNumOrUndefined(retrySettings.value.maxRetries)
        const baseDelayMs = toNumOrUndefined(retrySettings.value.baseDelayMs)
        const maxAgentDelayMs = toNumOrUndefined(retrySettings.value.maxAgentDelayMs)
        await agentsState.updateAgent({
            agentId: props.agent.id,
            retry: {
                enabled: retrySettings.value.enabled,
                ...(maxRetries !== undefined ? { maxRetries } : {}),
                ...(baseDelayMs !== undefined ? { baseDelayMs } : {}),
                ...(maxAgentDelayMs !== undefined ? { maxAgentDelayMs } : {})
            }
        })
        toast.success(t('common.savedSuccess'))
        retryModal.value?.close()
    } catch (err: any) {
        toast.error(err.message || String(err))
    }
}

const progressModal = ref<HTMLDialogElement | null>(null)
const progressSettings = ref<{
    partialIntervalMs: number;
    outputIntervalMs: number;
    persistWithinMs: number;
}>({
    partialIntervalMs: 100,
    outputIntervalMs: 100,
    persistWithinMs: 1000
})

const openProgressModal = () => {
    // 回退值对齐 pi DEFAULT_PROGRESS_POLICY（100/100/1000；persistWithinMs 为
    // 1.5.0 新增的延迟提交最迟落盘间隔，与两个节流间隔不同类）
    const p = props.agent?.progress;
    progressSettings.value = {
        partialIntervalMs: p?.partialIntervalMs ?? 100,
        outputIntervalMs: p?.outputIntervalMs ?? 100,
        persistWithinMs: p?.persistWithinMs ?? 1000
    }
    progressModal.value?.showModal()
}

const saveProgress = async () => {
    try {
        // 主字段归一：清空 = 省略该字段（服务端 deepMerge 保持已存值；从未存过则框架默认生效）
        const partialIntervalMs = toNumOrUndefined(progressSettings.value.partialIntervalMs)
        const outputIntervalMs = toNumOrUndefined(progressSettings.value.outputIntervalMs)
        const persistWithinMs = toNumOrUndefined(progressSettings.value.persistWithinMs)
        await agentsState.updateAgent({
            agentId: props.agent.id,
            progress: {
                ...(partialIntervalMs !== undefined ? { partialIntervalMs } : {}),
                ...(outputIntervalMs !== undefined ? { outputIntervalMs } : {}),
                ...(persistWithinMs !== undefined ? { persistWithinMs } : {})
            }
        })
        toast.success(t('common.savedSuccess'))
        progressModal.value?.close()
    } catch (err: any) {
        toast.error(err.message || String(err))
    }
}

// Delete Agent Logic
import { useConfirm } from '../../../composables/useConfirm'
import { useChatState } from '../../../composables/useChatState'

const chatState = useChatState()
const { confirm } = useConfirm()
const isDeleting = ref(false)

const handleDeleteAgent = async () => {
    if (!await confirm(t('agent.deleteConfirm', { name: props.agent.name }))) {
        return
    }

    isDeleting.value = true
    try {
        const agentId = props.agent.id
        await agentsState.deleteAgent({ agentId }, () => {
            // 在同一微任务内（v-if="agent" 卸载 AgentOverview 前）完成选择清理、提示与事件上报
            if (chatState.agentsSelectedId === agentId) {
                chatState.selectAgent('')
            }

            toast.success(t('agent.deleteSuccess'))

            // 通知宿主处理删除后导航/面板回退（AgentsView 回列表，WorkspacePanel 切回文件 tab，不踢离聊天页）
            emit('deleted')
        })
    } catch (err: any) {
        console.error('Failed to delete agent:', err)
        toast.error(t('agent.deleteFailed', { error: String(err.message || err) }))
    } finally {
        isDeleting.value = false
    }
}
</script>

<template>
    <div>
        <div class="space-y-6" :class="compact ? 'pb-6' : 'pb-20 md:pb-6'">
            <div class="space-y-2">
                <h4 class="text-sm font-medium text-base-content/60 px-2 flex items-center gap-2">
                    <FingerPrintIcon class="w-4 h-4" />
                    {{ $t('agent.basicInfo') }}
                </h4>
                <div class="card bg-base-200 shadow-sm overflow-visible">
                    <ul class="divide-y divide-base-300">
                        <li class="flex items-center justify-between p-4 bg-base-200 gap-2">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.workspace') }}</span>
                            <div class="flex items-center gap-2 min-w-0">
                                <div class="font-mono text-xs bg-base-300 px-2 py-1 rounded text-base-content/70 truncate max-w-[160px] md:max-w-sm"
                                    :title="agent.workspaceDir">
                                    {{ agent.workspaceDir || '-' }}
                                </div>
                                <button class="btn btn-ghost btn-xs shrink-0"
                                    @click="showWorkspaceDialog = true">{{ $t('workspaceBinding.editBinding') }}</button>
                            </div>
                        </li>
                        <li class="flex items-center justify-between p-4 bg-base-200">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.agentDir') }}</span>
                            <div class="font-mono text-xs bg-base-300 px-2 py-1 rounded text-base-content/70 truncate max-w-[200px] md:max-w-md"
                                :title="agent.agentDir">
                                {{ agent.agentDir || '-' }}
                            </div>
                        </li>
                        <li class="flex items-center justify-between p-4 bg-base-200">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.mainModel') }}</span>

                            <div ref="modelDropdownRef" class="flex-1 min-w-0 max-w-[250px] flex flex-col items-end gap-1 relative">
                                <button ref="modelTriggerRef" @click.stop="toggleModelDropdown"
                                    class="btn btn-ghost btn-sm gap-2 font-normal rounded-full border border-base-content/20 hover:border-base-content/40 hover:bg-base-300 transition-all w-full justify-between"
                                    :title="$t('agent.selectModel')">
                                    <span class="flex items-center gap-2 min-w-0 flex-1">
                                        <CpuChipIcon class="h-4 w-4 shrink-0" />
                                        <span class="truncate">{{ currentModelLabel }}</span>
                                    </span>
                                    <ChevronUpIcon class="h-3 w-3 shrink-0 opacity-50 transition-transform"
                                        :class="{ 'rotate-180': modelDropdownOpen }" />
                                </button>

                                <div v-if="modelDropdownOpen" :style="modelDropdownStyle"
                                    class="fixed left-4 right-4 shadow-xl bg-base-100 rounded-box border border-base-300 z-[120] max-h-96 overflow-hidden flex flex-col sm:absolute sm:left-auto sm:right-0 sm:top-full sm:mt-2 sm:w-[22rem] sm:max-w-[calc(100vw-2rem)]">
                                    <ModelSelectMenuContent
                                        :available-models="availableModels"
                                        :current-model="currentModel"
                                        :show-unknown-current="!isCurrentModelAvailable && !!currentModel"
                                        @select="handleAgentModelSelect" />
                                </div>
                            </div>
                        </li>
                        <li class="flex items-center justify-between p-4 bg-base-200">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('chat.thinkingLevel') }}</span>
                            <div class="flex-1 max-w-[250px] flex flex-col items-end gap-1">
                                <select v-model="defaultThinkingLevel" class="select select-bordered select-sm w-full font-sans">
                                    <option value="off">{{ $t('chat.thinkingLevels.off') }}</option>
                                    <option value="minimal">{{ $t('chat.thinkingLevels.minimal') }}</option>
                                    <option value="low">{{ $t('chat.thinkingLevels.low') }}</option>
                                    <option value="medium">{{ $t('chat.thinkingLevels.medium') }}</option>
                                    <option value="high">{{ $t('chat.thinkingLevels.high') }}</option>
                                    <option value="xhigh">{{ $t('chat.thinkingLevels.xhigh') }}</option>
                                    <option value="max">{{ $t('chat.thinkingLevels.max') }}</option>
                                </select>
                            </div>
                        </li>
                        <li class="flex items-center justify-between p-4 bg-base-200">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.steeringMode') }}</span>
                            <div class="flex-1 max-w-[250px] flex flex-col items-end gap-1">
                                <select v-model="steeringMode" class="select select-bordered select-sm w-full font-sans">
                                    <option value="all">{{ $t('agent.modeAll') }}</option>
                                    <option value="one-at-a-time">{{ $t('agent.modeOneAtATime') }}</option>
                                </select>
                            </div>
                        </li>
                        <li class="flex items-center justify-between p-4 bg-base-200">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.followUpMode') }}</span>
                            <div class="flex-1 max-w-[250px] flex flex-col items-end gap-1">
                                <select v-model="followUpMode" class="select select-bordered select-sm w-full font-sans">
                                    <option value="all">{{ $t('agent.modeAll') }}</option>
                                    <option value="one-at-a-time">{{ $t('agent.modeOneAtATime') }}</option>
                                </select>
                            </div>
                        </li>
                        <li class="flex items-center justify-between p-4 bg-base-200">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.afterFailedRun') }}</span>
                            <div class="flex-1 max-w-[250px] flex flex-col items-end gap-1">
                                <select v-model="afterFailedRun" class="select select-bordered select-sm w-full font-sans">
                                    <option value="keep">{{ $t('agent.afterFailedRunKeep') }}</option>
                                    <option value="continue">{{ $t('agent.afterFailedRunContinue') }}</option>
                                    <option value="withdraw">{{ $t('agent.afterFailedRunWithdraw') }}</option>
                                </select>
                            </div>
                        </li>
                        <li class="flex items-center justify-between p-4 bg-base-200">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.restartLimit') }}</span>
                            <div class="flex-1 max-w-[250px] flex flex-col items-end gap-1">
                                <input v-model.number="restartLimit" type="number" min="1" step="1"
                                    class="input input-bordered input-sm w-24 text-right font-sans" />
                            </div>
                        </li>
                        <li class="flex items-center justify-between p-4 bg-base-200" :title="$t('agent.maxTurnsHint')">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.maxTurns') }}</span>
                            <div class="flex-1 max-w-[250px] flex flex-col items-end gap-1">
                                <input v-model.number.lazy="maxTurns" type="number" min="1" step="1"
                                    :placeholder="$t('agent.maxTurnsUnlimited')"
                                    class="input input-bordered input-sm w-24 text-right font-sans" />
                            </div>
                        </li>
                        <li class="flex items-center justify-between p-4 bg-base-200">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.toolExecution') }}</span>
                            <div class="flex-1 max-w-[250px] flex flex-col items-end gap-1">
                                <select v-model="toolExecution" class="select select-bordered select-sm w-full font-sans">
                                    <option value="parallel">{{ $t('agent.toolExecutionParallel') }}</option>
                                    <option value="sequential">{{ $t('agent.toolExecutionSequential') }}</option>
                                </select>
                            </div>
                        </li>
                        <li class="flex items-center justify-between p-4 bg-base-200">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.modelScope') }}</span>
                            <div class="flex-1 max-w-[250px] flex flex-col items-end gap-1">
                                <select v-model="modelScope" class="select select-bordered select-sm w-full font-sans">
                                    <option value="session">{{ $t('agent.modelScopeSession') }}</option>
                                    <option value="branch">{{ $t('agent.modelScopeBranch') }}</option>
                                </select>
                            </div>
                        </li>
                        <li class="flex items-center justify-between p-4 bg-base-200">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.startupSettings') }}</span>
                            <div class="flex-1 max-w-[250px] flex flex-col items-end gap-1">
                                <select v-model="startupInterruptedTasks" class="select select-bordered select-sm w-full font-sans">
                                    <option value="resume">{{ $t('agent.startupInterruptedResume') }}</option>
                                    <option value="settle">{{ $t('agent.startupInterruptedSettle') }}</option>
                                </select>
                            </div>
                        </li>
                        <li class="flex items-center justify-between p-4 bg-base-200">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.compactionSettings') }}</span>
                            <button class="btn btn-sm btn-outline font-sans" @click="openCompactionModal">{{ $t('common.settings') }}</button>
                        </li>
                        <li class="flex items-center justify-between p-4 bg-base-200">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.retrySettings') }}</span>
                            <button class="btn btn-sm btn-outline font-sans" @click="openRetryModal">{{ $t('common.settings') }}</button>
                        </li>
                        <li class="flex items-center justify-between p-4 bg-base-200">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.progressSettings') }}</span>
                            <button class="btn btn-sm btn-outline font-sans" @click="openProgressModal">{{ $t('common.settings') }}</button>
                        </li>
                    </ul>
                </div>
            </div>

            <dialog ref="compactionModal" class="modal">
                <div class="modal-box">
                    <h3 class="font-bold text-lg mb-2">{{ $t('agent.compactionSettings') }}</h3>
                    <p class="text-sm text-base-content/70 mb-4">{{ $t('agent.compactionSettingsDesc') }}</p>

                    <div class="form-control w-full mb-4">
                        <label class="label cursor-pointer justify-start gap-4">
                            <input type="checkbox" v-model="compactionSettings.enabled" class="toggle toggle-primary" />
                            <span class="label-text">{{ $t('agent.compactionEnabled') }}</span>
                        </label>
                    </div>

                    <div class="form-control w-full mb-4">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.compactionReserveTokens') }}</span>
                        </label>
                        <input type="number" v-model.number="compactionSettings.reserveTokens"
                            class="input input-bordered w-full" :disabled="!compactionSettings.enabled" />
                    </div>

                    <div class="form-control w-full mb-6">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.compactionKeepRecentTokens') }}</span>
                        </label>
                        <input type="number" v-model.number="compactionSettings.keepRecentTokens"
                            class="input input-bordered w-full" :disabled="!compactionSettings.enabled" />
                    </div>

                    <div class="modal-action mt-0">
                        <form method="dialog">
                            <button class="btn btn-ghost mr-2">{{ $t('common.cancel') }}</button>
                        </form>
                        <button class="btn btn-primary px-8" @click="saveCompaction">{{ $t('common.save') }}</button>
                    </div>
                </div>
                <form method="dialog" class="modal-backdrop">
                    <button>close</button>
                </form>
            </dialog>

            <dialog ref="retryModal" class="modal">
                <div class="modal-box">
                    <h3 class="font-bold text-lg mb-2">{{ $t('agent.retrySettings') }}</h3>
                    <p class="text-sm text-base-content/70 mb-4">{{ $t('agent.retrySettingsDesc') }}</p>

                    <div class="form-control w-full mb-4">
                        <label class="label cursor-pointer justify-start gap-4">
                            <input type="checkbox" v-model="retrySettings.enabled" class="toggle toggle-primary" />
                            <span class="label-text">{{ $t('agent.retryEnabled') }}</span>
                        </label>
                    </div>

                    <div class="form-control w-full mb-4">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.retryMaxRetries') }}</span>
                        </label>
                        <input type="number" v-model.number="retrySettings.maxRetries"
                            class="input input-bordered w-full" :disabled="!retrySettings.enabled" />
                    </div>

                    <div class="form-control w-full mb-4">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.retryBaseDelayMs') }}</span>
                        </label>
                        <input type="number" v-model.number="retrySettings.baseDelayMs"
                            class="input input-bordered w-full" :disabled="!retrySettings.enabled" />
                    </div>

                    <div class="form-control w-full mb-6">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.retryMaxAgentDelayMs') }}</span>
                        </label>
                        <input type="number" v-model.number="retrySettings.maxAgentDelayMs"
                            class="input input-bordered w-full" :disabled="!retrySettings.enabled" />
                    </div>

                    <div class="modal-action mt-0">
                        <form method="dialog">
                            <button class="btn btn-ghost mr-2">{{ $t('common.cancel') }}</button>
                        </form>
                        <button class="btn btn-primary px-8" @click="saveRetry">{{ $t('common.save') }}</button>
                    </div>
                </div>
                <form method="dialog" class="modal-backdrop">
                    <button>close</button>
                </form>
            </dialog>

            <dialog ref="progressModal" class="modal">
                <div class="modal-box">
                    <h3 class="font-bold text-lg mb-2">{{ $t('agent.progressSettings') }}</h3>
                    <p class="text-sm text-base-content/70 mb-4">{{ $t('agent.progressSettingsDesc') }}</p>

                    <div class="form-control w-full mb-4">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.progressPartialIntervalMs') }}</span>
                        </label>
                        <input type="number" v-model.number="progressSettings.partialIntervalMs"
                            class="input input-bordered w-full" />
                    </div>

                    <div class="form-control w-full mb-4">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.progressOutputIntervalMs') }}</span>
                        </label>
                        <input type="number" v-model.number="progressSettings.outputIntervalMs"
                            class="input input-bordered w-full" />
                    </div>

                    <div class="form-control w-full mb-6">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.progressPersistWithinMs') }}</span>
                        </label>
                        <input type="number" v-model.number="progressSettings.persistWithinMs"
                            class="input input-bordered w-full" />
                    </div>

                    <div class="modal-action mt-0">
                        <form method="dialog">
                            <button class="btn btn-ghost mr-2">{{ $t('common.cancel') }}</button>
                        </form>
                        <button class="btn btn-primary px-8" @click="saveProgress">{{ $t('common.save') }}</button>
                    </div>
                </div>
                <form method="dialog" class="modal-backdrop">
                    <button>close</button>
                </form>
            </dialog>

            <WorkspaceBindDialog :show="showWorkspaceDialog" :agent-id="agent.id"
                @close="showWorkspaceDialog = false" @updated="onWorkspaceUpdated" />

            <!-- Danger Zone -->
            <div class="space-y-2 pt-6 border-t border-base-300">
                <h4 class="text-sm font-medium text-error/80 px-2 flex items-center gap-2">
                    <ExclamationTriangleIcon class="w-4 h-4" />
                    {{ $t('agent.dangerZone') }}
                </h4>
                <div class="card bg-base-200 border border-error/20 shadow-sm overflow-hidden">
                    <div class="p-4 flex flex-col items-start justify-between gap-4"
                        :class="compact ? '' : 'md:flex-row md:items-center'">
                        <div>
                            <h3 class="font-medium text-base-content">{{ $t('agent.deleteAgent') }}</h3>
                            <p class="text-sm text-base-content/60 mt-1">
                                {{ $t('agent.deleteAgentDesc') }}
                            </p>
                        </div>
                        <button class="btn btn-error btn-outline" :class="compact ? '' : 'md:btn-wide'" @click="handleDeleteAgent"
                            :disabled="isDeleting">
                            <span v-if="isDeleting" class="loading loading-spinner loading-sm"></span>
                            {{ isDeleting ? $t('agent.deleting') : $t('agent.deleteAgent') }}
                        </button>
                    </div>
                </div>
            </div>
        </div>


    </div>
</template>
