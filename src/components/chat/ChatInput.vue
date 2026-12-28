<script setup lang="ts">
import { ref, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'

import {
    CameraIcon,
    PaperClipIcon,
    MicrophoneIcon,
    CheckIcon,
    PaperAirplaneIcon,
    StopIcon,
    ChevronUpIcon,
    CommandLineIcon,
    CpuChipIcon,
    LightBulbIcon,
    BoltIcon,
    InboxArrowDownIcon,
    XMarkIcon,
    SparklesIcon,
    FolderIcon,
    DocumentIcon,
    UserCircleIcon,
} from '@heroicons/vue/24/outline'
import { useChatInput, COMMANDS, type CommandItem } from '../../composables/useChatInput'
import { extractClipboardFiles } from '../../utils/clipboard-files'
import { useModelsState } from '../../composables/useModelsState'
import { useChatState, type ChatSendOverrides } from '../../composables/useChatState'
import type { CommandInfo } from '../../composables/useCommandState'
import { getSessionCapabilities, isSessionCommandAllowed } from '../../composables/useSessionsState'
import { useUiSettingsStore, type BusySendBehavior } from '../../stores/setting'
import { useCommandState } from '../../composables/useCommandState'
import { isCommandInvocation, isResourceCommand } from '../../utils/command-invocation'
import { THINKING_LEVELS, type ThinkingLevel } from '../../utils/thinking-levels'
import { isClientInterceptedCommand } from '../../composables/clientCommands'
import { computed } from 'vue'
import { useMediaPreview } from '../../composables/useMediaPreview'
import {
    clearExtensionGhostSuggestion,
    getExtensionGhostSuggestion,
    getExtensionViewsBySlot,
} from '../../extensions/extension-registry'
import { readStateSnapshot } from '../../composables/extensions/extension-runtime'
import ExtensionViewHost from '../extensions/ExtensionViewHost.vue'
import ModelSelectMenuContent from '../models/ModelSelectMenuContent.vue'
import { isNewSession } from '../../utils/route-helpers'
import { formatAttachmentSize, isSendableImageAttachment } from '../../utils/attachment-markers'
import { resolveMediaUrl } from '../../utils/media-url'
import { useToast } from '../../composables/useToast'
import {
    hasOpenModalDialog,
    isInteractiveClickTarget,
    shouldAutoFocusChatInput,
    shouldRefocusOnWindowKeydown,
} from '../../utils/chat-input-focus'

const props = defineProps<{
    isBusy: boolean
    disabled: boolean
    /** 新会话页居中布局：去掉外层 padding/border，顶部预留 agent 选择插槽 */
    centered?: boolean
    /** 被全屏覆盖层（如 WorkspaceViewer）遮挡时暂停自动回焦与按键捕获 */
    overlayActive?: boolean
}>()

const route = useRoute()
const chatState = useChatState()
const settingsStore = useUiSettingsStore()
const { availableModels } = useModelsState()
const { t } = useI18n()
// busy 单源：useChatMessages.ts 的 isBusy（发送中/运行中信号）经 HomeView props 传入。
// 不在此本地重推——busy 语义变更（如纳入 compacting）只改 useChatMessages 一处
const isBusy = computed(() => props.isBusy)
const emit = defineEmits<{
    (e: 'send', mode?: BusySendBehavior): void
    (e: 'stop'): void
}>()
// busy 双通道主色高亮跟随设置：'steer' → 「插入」主色；默认 'follow' → 「排队」主色。
// busySendBehavior 决定发送键的默认通道（HomeView 无 mode 时回落该设置），发送键本身见 设置 › 输入框 › 发送快捷键；此处仅管视觉
const busySteerEmphasized = computed(() => settingsStore.busySendBehavior === 'steer')
// 通用 messaging 会话（默认 false）：独立消息通道，服务端决定 pending/delivered/unsent。
const isMessaging = computed(() => chatState.currentSession?.interactionMode === 'messaging')
// Stop also cancels a pending batch before it is delivered.
const hasUnflushedMessaging = computed(() =>
    (chatState.messagingQueue?.items ?? []).some(item => item.status === 'pending'),
)

const { allCommands, isLoaded: commandsLoaded } = useCommandState()

const {
    inputText,
    voiceState,
    isRecording,
    isTranscribing,
    commandDropdownOpen,
    modelDropdownOpen,
    attachments,
    selectCommand,
    handleMicClick,
    handleInputFocus,
    stopRecording,
    cancelRecording,
    cancelPendingTranscription,
    handleKeydown,
    handleCompositionEnd,
    closeDropdowns,
    addAttachment,
    removeAttachment,
    commandSuggestionsVisible,
    commandSuggestionsEnabled,
    commandSuggestions,
    commandSuggestionIndex,
    confirmCommandSuggestion,
    closeSuggestions,
    clientCommands,
    pathMentionVisible,
    pathMentionEntries,
    pathMentionIndex,
    updatePathMention,
    confirmPathMention,
    closePathMention,
    triggerCompletionVisible,
    triggerCompletionTitle,
    triggerCompletionItems,
    triggerCompletionIndex,
    updateTriggerCompletion,
    confirmTriggerCompletion,
    closeTriggerCompletion,
    setTextareaResolver,
} = useChatInput()

// busy 时输入的是命令调用 → 显示原发送按钮而非双胶囊：命令在 HomeView Case 2
// 先于 mode 分流被拦截（命令语义优先），胶囊标签会与实际行为矛盾。
// 谓词覆盖 HomeView.handleSend 的全部「mode 不消费」拦截点，与之同源：
// - HomeView 顶部对输入 trim() 后才路由，此处同样取整段修剪文本（前导空白粘贴不漂移）；
// - 服务端命令：startsWith('/') 门禁（! 前缀不算，仍走 mode）+ 命令表精确匹配
//   首 token（isCommandInvocation，表未加载时保守回退为「是命令」）；
// - 客户端命令：从 clientCommands 注册表派生（isClientInterceptedCommand，
//   按 intercept 标注匹配 exact/prefix），新增命令只改注册表，UI 自动跟随。
//   isCommandInvocation 镜像后端语义、另有调用方（自动命名守卫等），
//   客户端命令只在 UI 谓词合并，不写入 util。
// 资源命令（prompt 模板 / skill，如 /handoff）例外：busy 时与普通文本同交互——
// HomeView.handleSend Case 2 把它落到 steer/follow-up 同路径，故此处返回 false
// 显双胶囊（mode 被消费），而非原发送按钮。按命令表 source 判定，表未加载时
// 保守不判（回落到下方 isCommandInvocation，与旧行为一致）。
const knownCommandNames = computed<string[] | null>(() =>
    commandsLoaded.value ? allCommands.value.map(cmd => cmd.name) : null,
)

const busyCommandText = computed(() => {
    const text = inputText.value.trim()
    if (!text.startsWith('/')) return false
    if (commandsLoaded.value && isResourceCommand(text, allCommands.value)) return false
    return isCommandInvocation(text, knownCommandNames.value)
        || isClientInterceptedCommand(text)
})

// 本地指令分区条目：响应式聚合核心本地命令与扩展动态注册命令，供「命令」按钮下拉渲染；
// 扩展热启停时自动增删，与 / 补全实时一致
const clientCommandItems = computed<CommandItem[]>(() =>
    clientCommands.value.filter(cmd => isSessionCommandAllowed(sessionCapabilities.value, cmd)).map(cmd => ({
        label: cmd.dropdownLabel || `/${cmd.name}`,
        value: `/${cmd.name}`,
        autoSend: cmd.autoSend,
    })),
)

// 新会话页(centered)：禁用 `/` 触发命令补全浮层。必须在状态源头关，
// 否则内部 Enter 仍会走“确认补全”而非发送。响应式跟随 props.centered 变更，防止原地复用时状态滞后。
watch(
    () => props.centered,
    (isCentered) => {
        commandSuggestionsEnabled.value = !isCentered
        if (!commandSuggestionsEnabled.value) closeSuggestions()
    },
    { immediate: true },
)

// 命令来源徽章：类名与文案集中在这张表，模板只消费——
// 避免 class/label 两处平行三元链各自演化、分支漂移；未知来源回退扩展样式
const SOURCE_BADGES: Record<NonNullable<CommandInfo['source']>, { cls: string, label: string }> = {
    builtin: { cls: 'badge-ghost', label: '内置' },
    skill: { cls: 'badge-accent', label: '技能' },
    prompt: { cls: 'badge-secondary badge-outline', label: 'Prompt' },
    extension: { cls: 'badge-primary badge-outline', label: '扩展' },
    client: { cls: 'badge-ghost', label: '本地' },
}
const sourceBadge = (source: CommandInfo['source']) =>
    (source && SOURCE_BADGES[source]) || { cls: 'badge-primary badge-outline', label: '扩展' }

const fileInputRef = ref<HTMLInputElement | null>(null)
const textareaRef = ref<HTMLTextAreaElement | null>(null)
const commandSuggestionsPanelRef = ref<HTMLDivElement | null>(null)
const pathMentionPanelRef = ref<HTMLDivElement | null>(null)

// 注入聊天输入框定位器：useChatInput 确认补全后的回焦/光标定位用它，
// 避免全局 document.querySelector('textarea') 命中消息区更靠前的 扩展面板字段
setTextareaResolver(() => textareaRef.value)

const { openLightbox } = useMediaPreview()


const thinkingDropdownOpen = ref(false)

// 新会话（/new）：模型/思考选择不即时下发，只记录到本地，随首条消息一并提交
const isPendingMode = computed(() => isNewSession(route))
const pendingModel = ref('')
const pendingThinkingLevel = ref<ThinkingLevel | null>(null)

// 当前模型：优先从 session 获取，否则从 agent 默认值获取
// 使用 computed 而非 ref + watch，确保 session 属性变更时能正确响应
const currentModel = computed(() => {
    if (isPendingMode.value && pendingModel.value) {
        return pendingModel.value
    }
    const session = chatState.currentSession
    if (session && session.modelProvider && session.model) {
        return `${session.modelProvider}/${session.model}`
    }
    const agent = chatState.currentAgent
    if (agent && agent.defaultProvider && agent.defaultModel) {
        return `${agent.defaultProvider}/${agent.defaultModel}`
    }
    return ''
})

const currentModelMatch = computed(() => {
    const value = currentModel.value
    if (!value) return null
    for (const group of availableModels.value) {
        const model = group.models.find((m) => `${group.provider}/${m.id}` === value)
        if (model) return { group, model }
    }
    return null
})

const currentModelLabel = computed(() => {
    const match = currentModelMatch.value
    return match ? `${match.group.name}/${match.model.name}` : currentModel.value
})

// 当前模型的完整配置（reasoning / thinkingLevelMap），用于按能力过滤思考等级
const currentModelInfo = computed(() => currentModelMatch.value?.model)

// 复刻上游 pi-ai getSupportedThinkingLevels：
// - 非 reasoning 模型只有 off；
// - thinkingLevelMap 中 null 表示该级别禁用；
// - xhigh/max 需显式映射才视为支持（否则 pi 会 clamp 到 high）。
// 找不到模型配置时回退为全部级别，避免误屏蔽。
const supportedThinkingLevels = computed<readonly ThinkingLevel[]>(() => {
    const model = currentModelInfo.value
    if (!model) return THINKING_LEVELS
    if (!model.reasoning) return ['off']
    return THINKING_LEVELS.filter((level) => {
        const mapped = model.thinkingLevelMap?.[level]
        if (mapped === null) return false
        if (level === 'xhigh' || level === 'max') return mapped !== undefined
        return true
    })
})

// 思考级别：优先从 session 获取，否则从 agent 默认值获取
// 使用 computed 确保 /thinking 命令修改 session.thinkingLevel 后能正确响应
const thinkingLevel = computed<ThinkingLevel>(() => {
    if (isPendingMode.value && pendingThinkingLevel.value) {
        return pendingThinkingLevel.value
    }
    const session = chatState.currentSession
    const sessionLevel = session?.thinkingLevel
    if (sessionLevel && (THINKING_LEVELS as readonly string[]).includes(sessionLevel)) {
        return sessionLevel as ThinkingLevel
    }

    const agent = chatState.currentAgent
    const agentLevel = agent?.defaultThinkingLevel || 'off'
    return (THINKING_LEVELS as readonly string[]).includes(agentLevel) ? (agentLevel as ThinkingLevel) : 'off'
})



const selectThinkingLevel = (level: ThinkingLevel) => {
    thinkingDropdownOpen.value = false
    // 新会话：仅本地记录，等首条消息一起提交（服务端在 /chat 时应用）
    if (isPendingMode.value) {
        pendingThinkingLevel.value = level
        focusInput(true)
        return
    }
    // 既有会话：直接请求服务端切换（不产生命令消息、不开 SSE），失败由 setter 回滚乐观更新
    chatState.setSessionThinkingLevel(level)
    focusInput(true)
}

const getThinkingLabel = () => t(`chat.thinkingLevels.${thinkingLevel.value}`)

const adjustHeight = () => {
    if (textareaRef.value) {
        textareaRef.value.style.height = 'auto'
        textareaRef.value.style.height = textareaRef.value.scrollHeight + 'px'
    }
}

// 会话能力矩阵（由服务端 origin provider 声明，缺省全 true）
const currentSessionRow = computed(() => chatState.currentSession)
const sessionCapabilities = computed(() => getSessionCapabilities(currentSessionRow.value))
const commonCommandItems = computed(() => COMMANDS.filter(item => {
    const command = allCommands.value.find(cmd => cmd.name.toLowerCase() === item.value.slice(1).toLowerCase())
    return !command || isSessionCommandAllowed(sessionCapabilities.value, command)
}))
const inputActionViews = computed(() =>
    getExtensionViewsBySlot('chat-input-action', {
        sessionOwner: currentSessionRow.value?.ownerExtensionId,
        sessionCategory: currentSessionRow.value?.sessionCategory,
    }),
)

// textarea 输入事件：把光标位置交给路径补全（按 capabilities.workspace 门控）
// 与通用扩展触发补全引擎（TriggerCompletionEngine）；高度调整由下方 watch(inputText)
// 统一经 nextTick 执行，避免单次击键触发双次强制回流。
const onTextareaInput = (e: Event) => {
    const el = e.target as HTMLTextAreaElement
    if (sessionCapabilities.value.workspace) {
        updatePathMention(el.selectionStart, chatState.currentAgent?.id ?? null)
    } else {
        closePathMention()
    }
    updateTriggerCompletion(el.selectionStart, readStateSnapshot())
}

// Watch input text changes to adjust height (handles clearing)
watch(inputText, () => {
    nextTick(() => {
        adjustHeight()
    })
})

// 键盘切换命令建议高亮时，确保对应条目滚动到可视区。
// 否则高亮索引已经变化，但面板滚动位置不动，用户会误以为没有切换到底部/顶部。
watch(commandSuggestionIndex, () => {
    nextTick(() => {
        const panel = commandSuggestionsPanelRef.value
        if (!panel || !commandSuggestionsVisible.value) return

        const activeItem = panel.querySelector<HTMLElement>('[data-command-suggestion-active="true"]')
        activeItem?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    })
})

// @ 路径补全同款：键盘切高亮时滚到可视区（与命令建议同一模式）
watch(pathMentionIndex, () => {
    nextTick(() => {
        const panel = pathMentionPanelRef.value
        if (!panel || !pathMentionVisible.value) return

        const activeItem = panel.querySelector<HTMLElement>('[data-path-mention-active="true"]')
        activeItem?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    })
})

// 通用触发补全同款：键盘切高亮时滚到可视区
const triggerCompletionPanelRef = ref<HTMLDivElement | null>(null)
watch(triggerCompletionIndex, () => {
    nextTick(() => {
        const panel = triggerCompletionPanelRef.value
        if (!panel || !triggerCompletionVisible.value) return

        const activeItem = panel.querySelector<HTMLElement>('[data-trigger-completion-active="true"]')
        activeItem?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    })
})

const triggerFileInput = () => {
    fileInputRef.value?.click()
}

const hasUploadingAttachments = computed(() => attachments.value.some((att) => att.uploading === true))

const attachmentPreviewSrc = (att: { previewUrl?: string; url?: string }): string =>
    att.previewUrl || (att.url ? resolveMediaUrl(att.url, settingsStore.apiBaseUrl) : '') || ''

const isCoarsePointer = () =>
    typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(pointer: coarse)').matches

const focusInput = (force = false) => {
    nextTick(() => {
        const el = textareaRef.value
        if (!el || props.disabled || props.overlayActive || voiceState.value !== 'idle') return
        const hasSelection = typeof window !== 'undefined' && Boolean(window.getSelection()?.toString())
        if (!force && document.querySelector('[data-editing]')) return
        if (!force && !shouldAutoFocusChatInput({
            disabled: props.disabled,
            isRecording: voiceState.value !== 'idle',
            activeElement: document.activeElement,
            textarea: el,
            hasOpenDialog: hasOpenModalDialog(document),
            hasTextSelection: hasSelection,
        })) {
            return
        }
        el.focus({ preventScroll: true })
        if (force) {
            const end = el.value.length
            el.setSelectionRange(end, end)
        }
    })
}

const handleWindowKeydown = (e: KeyboardEvent) => {
    if (props.overlayActive || voiceState.value !== 'idle' || document.querySelector('[data-editing]')) return
    const el = textareaRef.value
    if (!shouldRefocusOnWindowKeydown(e, el, document.activeElement, hasOpenModalDialog(document))) {
        return
    }
    el?.focus({ preventScroll: true })
}

const handleContainerClick = (event: MouseEvent) => {
    if (isInteractiveClickTarget(event.target)) return
    const hasSelection = typeof window !== 'undefined' && Boolean(window.getSelection()?.toString())
    if (hasSelection) return
    focusInput(true)
}

const handleRemoveAttachment = (id: string) => {
    removeAttachment(id)
    focusInput(true)
}

watch(() => chatState.sessionKey, () => {
    if (!isCoarsePointer()) focusInput()
})

watch(() => props.disabled, (disabled) => {
    if (!disabled && !isCoarsePointer()) focusInput()
})

watch(() => props.overlayActive, (active) => {
    if (!active && !isCoarsePointer()) focusInput()
})

onMounted(() => {
    if (!isCoarsePointer()) focusInput()
    window.addEventListener('keydown', handleWindowKeydown)
})

const handleFileChange = (e: Event) => {
    const target = e.target as HTMLInputElement
    if (target.files && target.files.length > 0) {
        for (const file of Array.from(target.files)) {
            void addAttachment(file, {
                allowImages: sessionCapabilities.value.imageAttachments,
                sessionId: isPendingMode.value ? '' : chatState.sessionKey,
            })
        }
        // Reset input so same file can be selected again if needed
        target.value = ''
    }
    focusInput(true)
}

const onSend = (mode?: BusySendBehavior) => {
    if (voiceState.value !== 'idle') {
        void cancelRecording()
    } else {
        cancelPendingTranscription()
    }
    emit('send', mode)
    focusInput(true)
}

// 独立停止按钮：不消费输入框内容、不取消录音（与发送键完全分离）
const onStop = () => {
    emit('stop')
    focusInput(true)
}

onUnmounted(() => {
    window.removeEventListener('keydown', handleWindowKeydown)
    if (voiceState.value !== 'idle') {
        void cancelRecording()
    } else {
        cancelPendingTranscription()
    }
})

const micButtonTitle = computed(() => {
    if (isTranscribing.value) return t('chat.voiceTranscribing')
    if (isRecording.value) return t('chat.voiceRecording')
    return t('chat.voiceInput')
})

const handleMicButtonClick = () => {
    void handleMicClick({
        onAutoSend: () => {
            if (!props.disabled && !hasUploadingAttachments.value && inputText.value.trim()) {
                emit('send')
                if (!isCoarsePointer()) focusInput(true)
            }
        },
    })
}

const handleCommandSelect = (cmd: CommandItem) => {
    if (!selectCommand(cmd.value)) return
    if (settingsStore.autoSendCommands && cmd.autoSend !== false) {
        nextTick(() => {
            onSend()
        })
        return
    }
    focusInput(true)
}

/** 取走新会话页暂存的模型/思考选择并清空（仅在发送首条消息时调用） */
const consumePendingOverrides = (): ChatSendOverrides => {
    const overrides: ChatSendOverrides = {
        model: pendingModel.value || undefined,
        thinkingLevel: pendingThinkingLevel.value || undefined,
    }
    pendingModel.value = ''
    pendingThinkingLevel.value = null
    return overrides
}

const handleModelSelect = (modelId: string) => {
    modelDropdownOpen.value = false
    // 新会话：仅本地记录，等首条消息一起提交（服务端在 /chat 时应用）
    if (isPendingMode.value) {
        pendingModel.value = modelId
        focusInput(true)
        return
    }
    // 既有会话：直接请求服务端切换（不产生命令消息、不开 SSE），失败由 setter 回滚乐观更新
    chatState.setSessionModel(modelId)
    focusInput(true)
}

// Persist setting when toggled
watch(() => settingsStore.autoSendCommands, () => {
    settingsStore.persist()
})

const handlePaste = (e: ClipboardEvent) => {
    const files = extractClipboardFiles(e.clipboardData)
    if (!files.length) return
    e.preventDefault()
    for (const file of files) {
        void addAttachment(file, {
            allowImages: sessionCapabilities.value.imageAttachments,
            sessionId: isPendingMode.value ? '' : chatState.sessionKey,
        })
    }
}

const handleInputKeydown = (e: KeyboardEvent) => {
    // ghost 建议填入：唯一新增的 keydown 拦截——仅建议可见且输入为空时 Tab 填入
    // （否则 Tab 保持原生焦点移动/命令补全路由）；不拦截 Enter，不做 Esc
    if (e.key === 'Tab' && ghostText.value) {
        e.preventDefault()
        applySuggestion()
        return
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && hasUploadingAttachments.value) {
        e.preventDefault()
        useToast().warning(t('chat.attachmentUploading'))
        return
    }
    handleKeydown(e, onSend)
}

// ——— 通用扩展幽灵建议（ctx.input.setGhostSuggestion 驱动） ———
const ghostText = computed(() => {
    if (isBusy.value || inputText.value) return ''
    return getExtensionGhostSuggestion(chatState.sessionKey || undefined)
})

// 填入（Tab 与 sparkles 按钮共用）：填入 → 清状态 → 聚焦 → 光标到尾
const applySuggestion = () => {
    const text = ghostText.value
    if (!text) return
    clearExtensionGhostSuggestion(chatState.sessionKey || undefined)
    inputText.value = text
    nextTick(() => {
        const el = textareaRef.value
        if (!el) return
        el.focus()
        const end = el.value.length
        el.setSelectionRange(end, end)
    })
}

// Close dropdowns when clicking outside toolbar
const handleToolbarClickOutside = (event: MouseEvent) => {
    const target = event.target as HTMLElement
    if (!target.closest('[data-host-dropdown="true"]')) {
        closeDropdowns()
        thinkingDropdownOpen.value = false
    }
    // 点击外部时关闭命令补全浮层与 @ 路径补全浮层
    if (!target.closest('.command-suggestions-panel') && !target.closest('textarea')) {
        closeSuggestions()
    }
    if (!target.closest('.path-mention-panel') && !target.closest('.trigger-completion-panel') && !target.closest('textarea')) {
        closePathMention()
        closeTriggerCompletion()
    }
    if (!isCoarsePointer() && !isInteractiveClickTarget(target)) {
        focusInput()
    }
}

defineExpose({
    inputText,
    attachments,
    consumePendingOverrides,
    handleToolbarClickOutside
})
</script>

<template>
    <div :class="centered ? 'p-0 bg-transparent' : 'p-4 border-t border-base-300 bg-base-100/40 dark:border-base-300/60 dark:bg-base-100'">
        <div @click="handleContainerClick"
            class="bg-base-200/50 dark:bg-neutral rounded-[2rem] p-2 pr-2 shadow-sm border border-base-300 dark:border-base-content/10 flex flex-col gap-1 relative focus-within:ring-2 focus-within:ring-primary/20 focus-within:border-primary/50 transition-all duration-300">
            <!-- Preview Area -->
            <div v-if="attachments.length > 0"
                class="flex gap-2 px-3 pt-2 overflow-x-auto pb-2 scrollbar-thin scrollbar-thumb-base-300 scrollbar-track-transparent">
                <div v-for="att in attachments" :key="att.id" class="relative group flex-shrink-0">
                    <!-- Image Preview -->
                    <div v-if="isSendableImageAttachment(att.name, att.mimeType, att.size) && attachmentPreviewSrc(att)" class="relative cursor-pointer"
                        @click="openLightbox(attachmentPreviewSrc(att))">
                        <img :src="attachmentPreviewSrc(att)" class="h-16 w-16 object-cover rounded-lg border border-base-300"
                            :class="{ 'opacity-60': att.uploading }" :title="att.name" />
                        <div v-if="att.uploading"
                            class="absolute inset-0 flex items-center justify-center rounded-lg bg-black/30">
                            <span class="loading loading-spinner loading-xs text-white"></span>
                        </div>
                    </div>
                    <!-- File Preview -->
                    <div v-else
                        class="h-16 min-w-16 max-w-36 bg-base-300 rounded-lg flex flex-col items-center justify-center px-2 py-1 border border-base-content/10 relative"
                        :class="{ 'opacity-60': att.uploading }" :title="`${att.name} (${formatAttachmentSize(att.size)})`">
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5"
                            stroke="currentColor" class="w-6 h-6 opacity-50 shrink-0">
                            <path stroke-linecap="round" stroke-linejoin="round"
                                d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" />
                        </svg>
                        <span class="text-[10px] w-full truncate text-center opacity-80 leading-tight mt-0.5">{{ att.name }}</span>
                        <span class="text-[9px] opacity-50 leading-tight">{{ formatAttachmentSize(att.size) }}</span>
                        <div v-if="att.uploading"
                            class="absolute inset-0 flex items-center justify-center rounded-lg bg-black/25">
                            <span class="loading loading-spinner loading-xs text-primary"></span>
                        </div>
                    </div>

                    <button @click="handleRemoveAttachment(att.id)"
                        class="absolute -top-1.5 -right-1.5 btn btn-circle btn-xs bg-base-100 hover:bg-base-200 border-base-300 shadow-sm text-base-content/70 z-10 transition-transform hover:scale-110">
                        <XMarkIcon class="h-3 w-3" />
                    </button>
                </div>
            </div>

            <!-- Top slot: 新会话页放 agent 选择下拉，与输入框同一张卡片 -->
            <slot name="top"></slot>

            <!-- 命令补全浮层 -->
            <div v-if="commandSuggestionsVisible"
                class="absolute left-3 right-3 bottom-full mb-2 w-auto max-w-[calc(100vw-1.5rem)] sm:right-auto sm:w-96 sm:max-w-none max-h-64 bg-base-100 border border-base-300 rounded-xl shadow-xl z-[200] overflow-hidden flex flex-col">
                <div
                    class="px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-base-content/40 border-b border-base-300 shrink-0">
                    命令建议
                </div>
                <div ref="commandSuggestionsPanelRef"
                    class="command-suggestions-panel p-1 flex flex-col overflow-y-auto hover:scrollbar-thin scrollbar-thumb-base-300 scrollbar-track-transparent">
                    <button v-for="(cmd, idx) in commandSuggestions" :key="cmd.name"
                        @mousedown.prevent="confirmCommandSuggestion(cmd)" @mouseenter="commandSuggestionIndex = idx"
                        :title="cmd.description" :data-command-suggestion-active="idx === commandSuggestionIndex"
                        class="flex items-center gap-2 w-full overflow-hidden rounded-lg py-2 px-3 text-left transition-colors shrink-0"
                        :class="idx === commandSuggestionIndex ? 'bg-primary/10 text-primary' : 'hover:bg-base-content/10'">
                        <span
                            class="font-mono font-semibold text-sm whitespace-nowrap shrink-0 max-w-[9rem] overflow-hidden text-ellipsis">/{{
                                cmd.name }}</span>
                        <span v-if="cmd.description"
                            class="text-xs opacity-60 whitespace-nowrap overflow-hidden text-ellipsis flex-1 min-w-0">{{
                                cmd.description }}</span>
                        <span v-if="cmd.source" class="ml-auto badge badge-xs shrink-0"
                            :class="sourceBadge(cmd.source).cls">
                            {{ sourceBadge(cmd.source).label }}
                        </span>
                    </button>
                </div>
            </div>


            <!-- @ 文件补全浮层（与命令建议同锚点同结构；互斥不会同屏）。
                 path-mention-panel 类挂外层（含标题栏）：点击外部关闭的 closest 判定
                 需覆盖标题栏，否则点自己面板的头部会把自己关掉 -->
            <div v-if="pathMentionVisible"
                class="path-mention-panel absolute left-3 right-3 bottom-full mb-2 w-auto max-w-[calc(100vw-1.5rem)] sm:right-auto sm:w-96 sm:max-w-none max-h-64 bg-base-100 border border-base-300 rounded-xl shadow-xl z-[200] overflow-hidden flex flex-col">
                <div
                    class="px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-base-content/40 border-b border-base-300 shrink-0">
                    {{ $t('chat.fileMentionTitle') }}
                </div>
                <div ref="pathMentionPanelRef"
                    class="p-1 flex flex-col overflow-y-auto hover:scrollbar-thin scrollbar-thumb-base-300 scrollbar-track-transparent">
                    <button v-for="(entry, idx) in pathMentionEntries" :key="entry.path"
                        @mousedown.prevent="confirmPathMention(entry)" @mouseenter="pathMentionIndex = idx"
                        :title="entry.path" :data-path-mention-active="idx === pathMentionIndex"
                        class="flex items-center gap-2 w-full overflow-hidden rounded-lg py-2 px-3 text-left transition-colors shrink-0"
                        :class="idx === pathMentionIndex ? 'bg-primary/10 text-primary' : 'hover:bg-base-content/10'">
                        <FolderIcon v-if="entry.type === 'dir'" class="h-4 w-4 shrink-0 opacity-70" />
                        <DocumentIcon v-else class="h-4 w-4 shrink-0 opacity-70" />
                        <span
                            class="font-mono text-sm whitespace-nowrap shrink-0 max-w-[9rem] overflow-hidden text-ellipsis">{{
                                entry.name }}</span>
                        <span v-if="entry.type === 'dir'" class="text-sm opacity-50 shrink-0">/</span>
                        <span class="ml-auto text-xs opacity-50 whitespace-nowrap overflow-hidden text-ellipsis min-w-0">{{
                                entry.path }}</span>
                    </button>
                </div>
            </div>

            <!-- 通用扩展触发补全浮层（TriggerCompletionEngine：如扩展注册的 @ 提及等） -->
            <div v-if="triggerCompletionVisible"
                class="trigger-completion-panel absolute left-3 right-3 bottom-full mb-2 w-auto max-w-[calc(100vw-1.5rem)] sm:right-auto sm:w-80 sm:max-w-none max-h-64 bg-base-100 border border-base-300 rounded-xl shadow-xl z-[200] overflow-hidden flex flex-col">
                <div v-if="triggerCompletionTitle"
                    class="px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-base-content/40 border-b border-base-300 shrink-0">
                    {{ triggerCompletionTitle }}
                </div>
                <div ref="triggerCompletionPanelRef"
                    class="p-1 flex flex-col overflow-y-auto hover:scrollbar-thin scrollbar-thumb-base-300 scrollbar-track-transparent">
                    <button v-for="(item, idx) in triggerCompletionItems" :key="item.id"
                        @mousedown.prevent="confirmTriggerCompletion(item)" @mouseenter="triggerCompletionIndex = idx"
                        :data-trigger-completion-active="idx === triggerCompletionIndex"
                        class="flex items-center gap-2 w-full overflow-hidden rounded-lg py-2 px-3 text-left transition-colors shrink-0"
                        :class="idx === triggerCompletionIndex ? 'bg-primary/10 text-primary' : 'hover:bg-base-content/10'">
                        <UserCircleIcon class="h-4 w-4 shrink-0 opacity-70" />
                        <span class="text-sm font-medium whitespace-nowrap shrink-0">{{ item.label }}</span>
                        <span v-if="item.description"
                            class="text-xs opacity-55 truncate flex-1 min-w-0">{{ item.description }}</span>
                        <span v-if="item.badge" class="badge badge-xs badge-ghost ml-auto shrink-0">{{ item.badge }}</span>
                    </button>
                </div>
            </div>


            <textarea ref="textareaRef" v-model="inputText" rows="1"
                :placeholder="ghostText || (centered ? $t('chat.inputPlaceholderHome') : $t('chat.inputPlaceholder'))"
                class="textarea textarea-ghost w-full resize-none focus:outline-none focus:bg-transparent text-base min-h-[44px] max-h-[200px] px-3 py-3 leading-6 placeholder:text-base-content/40 hide-scrollbar"
                @keydown="handleInputKeydown" @focus="handleInputFocus" @input="onTextareaInput" @paste="handlePaste"
                @compositionend="handleCompositionEnd"
                :disabled="disabled"></textarea>

            <!-- Toolbar Bottom -->
            <div class="flex items-center justify-between pb-1">
                <!-- Left Actions -->
                <div class="flex items-center gap-1 text-base-content/70">
                    <!-- Attach（支持多选，全类型文件，图片多模态通道由 capabilities.imageAttachments 门控） -->
                    <input type="file" ref="fileInputRef" multiple class="hidden" @change="handleFileChange" />
                    <button @click="triggerFileInput"
                        class="btn btn-ghost btn-circle btn-sm hover:bg-base-300 dark:hover:bg-base-content/10 hover:text-primary transition-colors"
                        :title="$t('chat.uploadAttachment')">
                        <CameraIcon v-if="sessionCapabilities.imageAttachments" class="h-5 w-5" />
                        <PaperClipIcon v-else class="h-5 w-5" />
                    </button>

                    <!-- Command（新会话页居中卡片不显示；群会话保留——下拉里服务端命令段
                         隐藏（群里不可用，见 useChatInput 群过滤），只列客户端面板命令） -->
                    <div v-if="!centered" data-host-dropdown="true" class="dropdown dropdown-top "
                        :class="{ 'dropdown-open': commandDropdownOpen }">
                        <button
                            @click="commandDropdownOpen = !commandDropdownOpen; modelDropdownOpen = false; thinkingDropdownOpen = false"
                            class="btn btn-ghost btn-sm  gap-1 font-normal rounded-full border border-base-content/20 hover:border-base-content/40 hover:bg-base-300 dark:hover:bg-base-content/10  transition-all"
                            :title="$t('chat.commands')">
                            <CommandLineIcon class="h-4 w-4 hidden sm:inline" />
                            <span class="sm:inline">{{ $t('chat.commands') }}</span>
                            <ChevronUpIcon class="h-3 w-3 ml-0.5 opacity-50" />
                        </button>
                        <ul v-if="commandDropdownOpen"
                            class="dropdown-content menu p-2 shadow-xl bg-base-100 rounded-box w-56 border border-base-300 mb-2 z-[100]">
                            <template v-if="sessionCapabilities.builtinCommands">
                                <li class="menu-title"><span>{{ $t('chat.commonCommands') }}</span></li>
                                <li v-for="cmd in commonCommandItems" :key="cmd.value">
                                    <a @click="handleCommandSelect(cmd)" class="rounded-lg">{{ cmd.label }}</a>
                                </li>
                            </template>
                            <!-- 本地指令：客户端命令注册表派生（/taskbar /tree），不经服务端。
                                 群聊里这是唯一命令段（常用命令段被上方 template 隐藏），
                                 标题恒显示——裸列无分组标题（v7.4.3 评审③M3） -->
                            <li v-if="clientCommandItems.length" class="menu-title">
                                <span>{{ $t('chat.clientCommands') }}</span>
                            </li>
                            <li v-for="cmd in clientCommandItems" :key="cmd.value">
                                <a @click="handleCommandSelect(cmd)" class="rounded-lg">{{ cmd.label }}</a>
                            </li>
                            <!-- Divider -->
                            <li class="my-1 border-t border-base-300"></li>
                            <!-- Auto Send Toggle -->
                            <li class="p-0">
                                <label
                                    class="label cursor-pointer justify-between py-2 px-4 hover:bg-base-content/10 rounded-lg active:bg-base-content/15 transition-colors">
                                    <span class="text-xs opacity-70 label-text">{{ $t('chat.autoSend') }}</span>
                                    <input type="checkbox" class="toggle toggle-xs toggle-primary"
                                        v-model="settingsStore.autoSendCommands" />
                                </label>
                            </li>
                        </ul>
                    </div>

                    <!-- 动态扩展输入栏动作（chat-input-action 插槽） -->
                    <template v-for="v in inputActionViews" :key="`${v.extensionId}:${v.id}:${v.hash ?? ''}`">
                        <ExtensionViewHost
                            class="contents"
                            :entry="v"
                            :view-props="{ sessionKey: chatState.sessionKey, isPendingMode, capabilities: sessionCapabilities }"
                        />
                    </template>

                    <!-- Model（按 capabilities.modelConfig 门控） -->
                    <div v-if="sessionCapabilities.modelConfig" data-host-dropdown="true" class="dropdown dropdown-top" :class="{ 'dropdown-open': modelDropdownOpen }">
                        <button
                            @click="() => { modelDropdownOpen = !modelDropdownOpen; commandDropdownOpen = false; thinkingDropdownOpen = false }"
                            class="btn btn-ghost btn-sm gap-1 font-normal rounded-full border border-base-content/20 hover:border-base-content/40 hover:bg-base-300 dark:hover:bg-base-content/10 transition-all"
                            :title="$t('chat.models')">
                            <CpuChipIcon class="h-4 w-4 hidden sm:inline" />
                            <span class="sm:inline">{{ $t('chat.models') }}<span
                                    v-if="currentModelLabel" class="hidden sm:inline">({{ currentModelLabel }})</span></span>
                            <ChevronUpIcon class="h-3 w-3 ml-0.5 opacity-50" />
                        </button>
                        <div v-if="modelDropdownOpen"
                            class="dropdown-content shadow-xl bg-base-100 rounded-box border border-base-300 z-[100] max-h-96 overflow-hidden flex flex-col flex-nowrap fixed left-4 right-4 bottom-24 sm:absolute sm:left-0 sm:right-auto sm:bottom-[100%] sm:mb-2 sm:w-80">
                            <ModelSelectMenuContent :available-models="availableModels" :current-model="currentModel"
                                @select="handleModelSelect" />
                        </div>
                    </div>



                    <!-- Thinking Level（按 capabilities.modelConfig 门控） -->
                    <div v-if="sessionCapabilities.modelConfig" data-host-dropdown="true" class="dropdown dropdown-top" :class="{ 'dropdown-open': thinkingDropdownOpen }">
                        <button
                            @click="thinkingDropdownOpen = !thinkingDropdownOpen; commandDropdownOpen = false; modelDropdownOpen = false"
                            class="btn btn-sm gap-1 font-normal rounded-full transition-all duration-300 border-primary/20 dark:border-base-content/20 dark:hover:border-base-content/40 btn-ghost hover:bg-base-300 dark:hover:bg-base-content/10"
                            :title="$t('chat.thinkingLevel')">
                            <LightBulbIcon class="h-4 w-4 hidden sm:inline" />
                            <span class="sm:inline">{{ $t('chat.thinking') }}<span class="hidden sm:inline">({{
                                getThinkingLabel()
                                    }})</span></span>
                            <ChevronUpIcon class="h-3 w-3 ml-0.5 opacity-50" />
                        </button>
                        <ul v-if="thinkingDropdownOpen"
                            class="dropdown-content menu p-2 shadow-xl bg-base-100 rounded-box w-36 border border-base-300 mb-2 z-[100]">
                            <li class="menu-title"><span>{{ $t('chat.thinkingLevel') }}</span></li>
                            <li v-for="level in supportedThinkingLevels" :key="level">
                                <a @click="selectThinkingLevel(level)" class="flex items-center gap-2 rounded-lg"
                                    :class="{ 'bg-primary/10 text-primary': thinkingLevel === level }">
                                    <span class="flex-1">{{ $t(`chat.thinkingLevels.${level}`) }}</span>
                                    <CheckIcon v-if="thinkingLevel === level" class="h-4 w-4 shrink-0" />
                                    <span v-else class="w-4 h-4 shrink-0"></span>
                                </a>
                            </li>
                        </ul>
                    </div>


                </div>

                <!-- Right Actions -->
                <div class="flex items-center gap-2">
                    <!-- Mic -->
                    <button v-if="settingsStore.isCurrentAsrConfigured" type="button" @click="handleMicButtonClick"
                        class="btn btn-circle btn-sm transition-all duration-300 relative overflow-hidden"
                        :class="{
                            'btn-success text-success-content scale-110 shadow-md shadow-success/40 border-success': voiceState === 'recording',
                            'bg-success/20 text-success border border-success/50': voiceState === 'transcribing',
                            'btn-ghost bg-base-300/50 hover:bg-base-300 dark:bg-base-content/10 dark:hover:bg-base-content/15': voiceState === 'idle',
                        }"
                        :title="micButtonTitle"
                        :aria-label="micButtonTitle"
                        :aria-busy="isTranscribing">
                        <span v-if="isTranscribing" class="loading loading-spinner loading-xs relative z-10"></span>
                        <MicrophoneIcon v-else class="h-5 w-5 relative z-10" />
                        <span v-if="isRecording" class="absolute inset-0 bg-white/20 animate-ping rounded-full"></span>
                    </button>
                    <!-- 回复预测填入：随 ghost 建议显隐，发送键左侧，与 Tab 同一填入动作；
                         全平台显示（触屏无 Tab 键的唯一入口） -->
                    <button v-if="ghostText" @click="applySuggestion"
                        class="btn btn-ghost btn-sm rounded-full hover:bg-base-300 dark:hover:bg-base-content/10 transition-colors"
                        :disabled="disabled"
                        :title="$t('chat.suggestionFill')" :aria-label="$t('chat.suggestionFill')">
                        <SparklesIcon class="h-4 w-4" />
                    </button>
                    <!-- Send / Stop / busy 双通道 -->
                    <!-- 通用 messaging 会话（默认 false）：独立停止按钮 + 永远纸飞机发送按钮 -->
                    <template v-if="isMessaging">
                        <button v-if="isBusy || hasUnflushedMessaging" @mousedown.prevent @click="onStop"
                            class="btn btn-circle btn-sm btn-ghost border border-base-content/20 hover:border-base-content/40 hover:bg-base-300 dark:hover:bg-base-content/10 transition-all"
                            :disabled="disabled" :title="$t('chat.messaging.stopTitle')" :aria-label="$t('chat.messaging.stopTitle')"
                            data-testid="messaging-stop">
                            <StopIcon class="h-5 w-5" />
                        </button>
                        <button @mousedown.prevent @click="onSend()"
                            class="btn btn-circle btn-sm btn-primary shadow-md hover:shadow-lg transition-all hover:scale-105 active:scale-95 dark:disabled:bg-secondary dark:disabled:text-primary-content dark:disabled:border-transparent"
                            :disabled="disabled || hasUploadingAttachments || (!inputText.trim() && attachments.length === 0)"
                            data-testid="messaging-send">
                            <PaperAirplaneIcon class="h-5 w-5 -rotate-45 translate-x-0.5 translate-y-px" />
                        </button>
                    </template>
                    <!-- 普通会话：以下 markup 与 messaging 无关，完全不变 -->
                    <template v-else>
                        <!-- busy + 输入框有文字或附件 + 非命令文本：显式双选——「插入」立即注入当前回复(steer) /
                             「排队」作为后续追问(follow-up)。主色跟随 busySendBehavior 设置；
                             小屏（<sm）退化为纯图标。发送键（由设置决定）不携带 mode，默认通道由设置决定。
                             命令文本（/xxx）走既有命令分支，mode 不被消费 → 回退下方原发送按钮 -->
                        <template v-if="isBusy && (inputText.trim() || attachments.length > 0) && !busyCommandText">
                            <button v-if="sessionCapabilities.steer" @mousedown.prevent @click="onSend('steer')"
                                class="btn btn-sm rounded-full gap-1 font-normal transition-all hover:scale-105 active:scale-95 w-8 p-0 sm:w-auto sm:px-3"
                                :class="busySteerEmphasized ? 'btn-warning shadow-md hover:shadow-lg' : 'btn-ghost border border-base-content/20 hover:border-base-content/40 hover:bg-base-300'"
                                :disabled="disabled || hasUploadingAttachments" :title="$t('chat.busySend.steerTitle')" :aria-label="$t('chat.busySend.steerTitle')">
                                <BoltIcon class="h-4 w-4" />
                                <span class="hidden sm:inline">{{ $t('chat.busySend.steer') }}</span>
                            </button>
                            <button @mousedown.prevent @click="onSend('follow')"
                                class="btn btn-sm rounded-full gap-1 font-normal transition-all hover:scale-105 active:scale-95 w-8 p-0 sm:w-auto sm:px-3"
                                :class="(!busySteerEmphasized || !sessionCapabilities.steer) ? 'btn-primary shadow-md hover:shadow-lg' : 'btn-ghost border border-base-content/20 hover:border-base-content/40 hover:bg-base-300'"
                                :disabled="disabled || hasUploadingAttachments" :title="$t('chat.busySend.followTitle')" :aria-label="$t('chat.busySend.followTitle')">
                                <InboxArrowDownIcon class="h-4 w-4" />
                                <span class="hidden sm:inline">{{ $t('chat.busySend.follow') }}</span>
                            </button>
                        </template>
                        <!-- idle 发送 / busy+空输入停止：保持原单按钮（v-else 分支） -->
                        <button v-else @mousedown.prevent @click="onSend()"
                            class="btn btn-circle btn-sm btn-primary shadow-md hover:shadow-lg transition-all hover:scale-105 active:scale-95 dark:disabled:bg-secondary dark:disabled:text-primary-content dark:disabled:border-transparent"
                            :disabled="disabled || hasUploadingAttachments || ((!inputText.trim() && attachments.length === 0) && !isBusy)">
                            <StopIcon v-if="isBusy && !inputText.trim() && attachments.length === 0" class="h-5 w-5" />
                            <PaperAirplaneIcon v-else class="h-5 w-5 -rotate-45 translate-x-0.5 translate-y-px" />
                        </button>
                    </template>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
.hide-scrollbar::-webkit-scrollbar {
    display: none;
}

.hide-scrollbar {
    -ms-overflow-style: none;
    scrollbar-width: none;
}

textarea:focus,
input:focus {
    box-shadow: none;
}
</style>
