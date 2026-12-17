<script setup lang="ts">
import { computed, ref } from 'vue'
import { useToast } from '../../../composables/useToast'

import { useModelsState } from '../../../composables/useModelsState'
import { AgentInfo, useAgentsState } from '../../../composables/useAgentsState'
import { useI18n } from 'vue-i18n'
import {
    FingerPrintIcon,
    ExclamationTriangleIcon,
} from '@heroicons/vue/24/outline'
import ModelSelectDropdown from '../../models/ModelSelectDropdown.vue'
import { isModelAvailable } from '../../models/model-label'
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



// 局部工厂：统一智能体单字段 PATCH + 错误 toast 样板
async function patchAgent(patch: Partial<Omit<AgentInfo, 'id' | 'maxTurns'>> & { maxTurns?: number | null }) {
    try {
        await agentsState.updateAgent({ agentId: props.agent.id, ...patch })
    } catch (err: any) {
        toast.error(err.message || String(err))
    }
}

function makeAgentSetting<
    K extends 'defaultThinkingLevel' | 'steeringMode' | 'followUpMode' | 'afterFailedRun' | 'toolExecution' | 'modelScope',
>(
    key: K,
    fallback: NonNullable<AgentInfo[K]>,
) {
    return computed<NonNullable<AgentInfo[K]>>({
        get: () => props.agent?.[key] ?? fallback,
        set: (val) => void patchAgent({ [key]: val } as Partial<Omit<AgentInfo, 'id' | 'maxTurns'>>),
    })
}

// Current model binding — uses agent.defaultModel via updateAgent API
const currentModel = computed({
    get: () => {
        if (props.agent?.defaultProvider && props.agent?.defaultModel) {
            return `${props.agent.defaultProvider}/${props.agent.defaultModel}`
        }
        return ''
    },
    set: (val: string) => {
        const [provider, ...rest] = val.split('/')
        const model = rest.join('/')
        void patchAgent({ defaultModel: model, defaultProvider: provider })
    }
})

// Top-level alias so Vue auto-unwraps in template
const availableModels = modelsState.availableModels

const isCurrentModelAvailable = computed(() =>
    isModelAvailable(availableModels.value, currentModel.value),
)

const handleAgentModelSelect = (modelId: string) => {
    currentModel.value = modelId
}

// 队列/执行/范围/思考等级回退值对齐服务端 DEFAULT_AGENT_CONFIG / 框架默认
// （steering/followUp 缺省 one-at-a-time，afterFailedRun 缺省 keep，toolExecution 缺省 parallel，modelScope 缺省 session）
const defaultThinkingLevel = makeAgentSetting('defaultThinkingLevel', 'high')
const steeringMode = makeAgentSetting('steeringMode', 'one-at-a-time')
const followUpMode = makeAgentSetting('followUpMode', 'one-at-a-time')
const afterFailedRun = makeAgentSetting('afterFailedRun', 'keep')
const toolExecution = makeAgentSetting('toolExecution', 'parallel')
const modelScope = makeAgentSetting('modelScope', 'session')

// 崩溃重启上限（服务端默认 5）。数字输入的清空/非整数值不落盘（v-model.number.lazy
// 仅在 change 时触达，清空得 ''，非法输入不发请求，输入框随后由服务端回显值拉回真值）。
const restartLimit = computed({
    get: () => props.agent?.restartLimit ?? 5,
    set: (val: number | '') => {
        if (typeof val !== 'number' || !Number.isInteger(val) || val <= 0) return
        void patchAgent({ restartLimit: val })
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

// 崩溃恢复策略（agent 重新打开时对崩溃遗留任务的处理；回退值对齐服务端/框架默认 resume）
const startupInterruptedTasks = computed<'settle' | 'resume'>({
    get: () => props.agent?.startup?.interruptedForegroundTasks || 'resume',
    set: (val) => void patchAgent({ startup: { interruptedForegroundTasks: val } })
})

/** number input 清空时 v-model.number 会得到 ''，统一归一为 null（显式通知服务端删键回落默认） */
const toNumOrNull = (v: number | '' | undefined): number | null =>
    (v === undefined || v === '' || Number.isNaN(v)) ? null : v

/** 非负安全整数校验（允许 null 表示删键回落默认）；非法值就地 toast 提示并阻断提交 */
const checkNonNegativeIntOrNull = (v: number | null, label: string): boolean => {
    if (v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) return true
    toast.error(`${label}: 必须为 >= 0 的整数`)
    return false
}

const compactionModal = ref<HTMLDialogElement | null>(null)
const compactionSettings = ref<{
    enabled: boolean;
    reserveTokens: number | '';
    keepRecentTokens: number | '';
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
        // 空输入框显式发送 null 给服务端删键回落默认（不再静默省略导致旧值复活）
        const reserveTokens = toNumOrNull(compactionSettings.value.reserveTokens)
        const keepRecentTokens = toNumOrNull(compactionSettings.value.keepRecentTokens)
        if (!checkNonNegativeIntOrNull(reserveTokens, t('agent.compactionReserveTokens'))) return
        if (!checkNonNegativeIntOrNull(keepRecentTokens, t('agent.compactionKeepRecentTokens'))) return
        await agentsState.updateAgent({
            agentId: props.agent.id,
            compaction: {
                enabled: compactionSettings.value.enabled,
                reserveTokens,
                keepRecentTokens,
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
    maxRetries: number | '';
    baseDelayMs: number | '';
    maxAgentDelayMs: number | '';
}>({
    enabled: true,
    maxRetries: 3,
    baseDelayMs: 2000,
    maxAgentDelayMs: 60000
})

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
        // 空输入框显式发送 null 给服务端删键回落默认（不再静默省略导致旧值复活）
        const maxRetries = toNumOrNull(retrySettings.value.maxRetries)
        const baseDelayMs = toNumOrNull(retrySettings.value.baseDelayMs)
        const maxAgentDelayMs = toNumOrNull(retrySettings.value.maxAgentDelayMs)
        if (!checkNonNegativeIntOrNull(maxRetries, t('agent.retryMaxRetries'))) return
        if (!checkNonNegativeIntOrNull(baseDelayMs, t('agent.retryBaseDelayMs'))) return
        if (!checkNonNegativeIntOrNull(maxAgentDelayMs, t('agent.retryMaxAgentDelayMs'))) return
        await agentsState.updateAgent({
            agentId: props.agent.id,
            retry: {
                enabled: retrySettings.value.enabled,
                maxRetries,
                baseDelayMs,
                maxAgentDelayMs,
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
    partialIntervalMs: number | '';
    outputIntervalMs: number | '';
    persistWithinMs: number | '';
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
        // 空输入框显式发送 null 给服务端删键回落默认（不再静默省略导致旧值复活）
        const partialIntervalMs = toNumOrNull(progressSettings.value.partialIntervalMs)
        const outputIntervalMs = toNumOrNull(progressSettings.value.outputIntervalMs)
        const persistWithinMs = toNumOrNull(progressSettings.value.persistWithinMs)
        if (!checkNonNegativeIntOrNull(partialIntervalMs, t('agent.progressPartialIntervalMs'))) return
        if (!checkNonNegativeIntOrNull(outputIntervalMs, t('agent.progressOutputIntervalMs'))) return
        if (!checkNonNegativeIntOrNull(persistWithinMs, t('agent.progressPersistWithinMs'))) return
        await agentsState.updateAgent({
            agentId: props.agent.id,
            progress: {
                partialIntervalMs,
                outputIntervalMs,
                persistWithinMs,
            }
        })
        toast.success(t('common.savedSuccess'))
        progressModal.value?.close()
    } catch (err: any) {
        toast.error(err.message || String(err))
    }
}

const imageCompressionModal = ref<HTMLDialogElement | null>(null)
const imageCompressionSettings = ref<{
    enabled: boolean;
    maxWidth: number | '';
    maxHeight: number | '';
    maxMb: number | '';
}>({
    enabled: true,
    maxWidth: 2000,
    maxHeight: 2000,
    maxMb: 4.5
})

// MB ↔ bytes 换算（同旧 image-gen 设置表单语义：maxBytes 是 base64 字符数，
// 表单按 MB 展示；展示侧取两位小数避免任意字节数出长尾小数）
const MB = 1024 * 1024
const bytesToMb = (bytes: number): number => Math.round((bytes / MB) * 100) / 100
const mbToBytes = (mb: number): number => Math.round(mb * MB)

const openImageCompressionModal = () => {
    // 回退值对齐服务端 DEFAULT_AGENT_CONFIG.imageCompression（2000×2000 / 4.5MB，默认启用）
    const c = props.agent?.imageCompression;
    imageCompressionSettings.value = {
        enabled: c?.enabled ?? true,
        maxWidth: c?.maxWidth ?? 2000,
        maxHeight: c?.maxHeight ?? 2000,
        maxMb: c?.maxBytes != null ? bytesToMb(c.maxBytes) : 4.5
    }
    imageCompressionModal.value?.showModal()
}

/** 镜像服务端校验（agents.ts 路由）：宽/高为整数 [1, 32768]，单图上限换算后落在 [1, 100MB]；
 *  null 表示删键回落默认；非法值就地 toast 提示并阻断提交 */
const checkImageCompressionField = (v: number | null, label: string): boolean => {
    if (v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= 32768)) return true
    toast.error(`${label}: 必须为 1-32768 的整数`)
    return false
}

const saveImageCompression = async () => {
    try {
        // 空输入框显式发送 null 给服务端删键回落默认（不再静默省略导致旧值复活）
        const maxWidth = toNumOrNull(imageCompressionSettings.value.maxWidth)
        const maxHeight = toNumOrNull(imageCompressionSettings.value.maxHeight)
        const maxMb = toNumOrNull(imageCompressionSettings.value.maxMb)
        if (!checkImageCompressionField(maxWidth, t('agent.imageCompressionMaxWidth'))) return
        if (!checkImageCompressionField(maxHeight, t('agent.imageCompressionMaxHeight'))) return
        if (maxMb !== null && !(typeof maxMb === 'number' && Number.isFinite(maxMb) && maxMb > 0 && maxMb <= 100)) {
            toast.error(`${t('agent.imageCompressionMaxMb')}: 必须为 (0, 100] 的数值`)
            return
        }
        const maxBytes = maxMb === null ? null : mbToBytes(maxMb)
        if (maxBytes !== null && maxBytes < 1) {
            toast.error(`${t('agent.imageCompressionMaxMb')}: 数值过小（换算后不足 1 字节）`)
            return
        }
        await agentsState.updateAgent({
            agentId: props.agent.id,
            imageCompression: {
                enabled: imageCompressionSettings.value.enabled,
                maxWidth,
                maxHeight,
                maxBytes,
            }
        })
        toast.success(t('common.savedSuccess'))
        imageCompressionModal.value?.close()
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

                            <ModelSelectDropdown :available-models="availableModels"
                                :model-value="currentModel"
                                variant="pill"
                                :placeholder="$t('agent.selectModel')"
                                :title="$t('agent.selectModel')"
                                :unknown-suffix="$t('agent.unknownModel')"
                                :show-unknown-current="!isCurrentModelAvailable && !!currentModel"
                                @select="handleAgentModelSelect" />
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
                                <input v-model.number.lazy="restartLimit" type="number" min="1" step="1"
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
                        <li class="flex items-center justify-between p-4 bg-base-200">
                            <span class="w-32 shrink-0 font-medium text-base-content/90">{{ $t('agent.imageCompressionSettings') }}</span>
                            <button class="btn btn-sm btn-outline font-sans" @click="openImageCompressionModal">{{ $t('common.settings') }}</button>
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
                        <input type="number" min="0" step="1" v-model.number="compactionSettings.reserveTokens"
                            class="input input-bordered w-full" :disabled="!compactionSettings.enabled" />
                    </div>

                    <div class="form-control w-full mb-6">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.compactionKeepRecentTokens') }}</span>
                        </label>
                        <input type="number" min="0" step="1" v-model.number="compactionSettings.keepRecentTokens"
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
                        <input type="number" min="0" step="1" v-model.number="retrySettings.maxRetries"
                            class="input input-bordered w-full" :disabled="!retrySettings.enabled" />
                    </div>

                    <div class="form-control w-full mb-4">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.retryBaseDelayMs') }}</span>
                        </label>
                        <input type="number" min="0" step="1" v-model.number="retrySettings.baseDelayMs"
                            class="input input-bordered w-full" :disabled="!retrySettings.enabled" />
                    </div>

                    <div class="form-control w-full mb-6">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.retryMaxAgentDelayMs') }}</span>
                        </label>
                        <input type="number" min="0" step="1" v-model.number="retrySettings.maxAgentDelayMs"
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
                        <input type="number" min="0" step="1" v-model.number="progressSettings.partialIntervalMs"
                            class="input input-bordered w-full" />
                    </div>

                    <div class="form-control w-full mb-4">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.progressOutputIntervalMs') }}</span>
                        </label>
                        <input type="number" min="0" step="1" v-model.number="progressSettings.outputIntervalMs"
                            class="input input-bordered w-full" />
                    </div>

                    <div class="form-control w-full mb-6">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.progressPersistWithinMs') }}</span>
                        </label>
                        <input type="number" min="0" step="1" v-model.number="progressSettings.persistWithinMs"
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

            <dialog ref="imageCompressionModal" class="modal">
                <div class="modal-box">
                    <h3 class="font-bold text-lg mb-2">{{ $t('agent.imageCompressionSettings') }}</h3>
                    <p class="text-sm text-base-content/70 mb-4">{{ $t('agent.imageCompressionSettingsDesc') }}</p>

                    <div class="form-control w-full mb-4">
                        <label class="label cursor-pointer justify-start gap-4">
                            <input type="checkbox" v-model="imageCompressionSettings.enabled" class="toggle toggle-primary" />
                            <span class="label-text">{{ $t('agent.imageCompressionEnabled') }}</span>
                        </label>
                    </div>

                    <div class="form-control w-full mb-4">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.imageCompressionMaxWidth') }}</span>
                        </label>
                        <input type="number" min="1" step="1" v-model.number="imageCompressionSettings.maxWidth"
                            class="input input-bordered w-full" :disabled="!imageCompressionSettings.enabled" />
                    </div>

                    <div class="form-control w-full mb-4">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.imageCompressionMaxHeight') }}</span>
                        </label>
                        <input type="number" min="1" step="1" v-model.number="imageCompressionSettings.maxHeight"
                            class="input input-bordered w-full" :disabled="!imageCompressionSettings.enabled" />
                    </div>

                    <div class="form-control w-full mb-6">
                        <label class="label">
                            <span class="label-text">{{ $t('agent.imageCompressionMaxMb') }}</span>
                        </label>
                        <input type="number" min="0.1" step="0.1" max="100" v-model.number="imageCompressionSettings.maxMb"
                            class="input input-bordered w-full" :disabled="!imageCompressionSettings.enabled" />
                    </div>

                    <div class="modal-action mt-0">
                        <form method="dialog">
                            <button class="btn btn-ghost mr-2">{{ $t('common.cancel') }}</button>
                        </form>
                        <button class="btn btn-primary px-8" @click="saveImageCompression">{{ $t('common.save') }}</button>
                    </div>
                </div>
                <form method="dialog" class="modal-backdrop">
                    <button>close</button>
                </form>
            </dialog>

            <WorkspaceBindDialog v-if="showWorkspaceDialog" :show="showWorkspaceDialog" :agent-id="agent.id"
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
