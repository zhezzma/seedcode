import { computed, ref, watch, nextTick, toRaw } from 'vue'
import { SpeechRecognitionService } from '../utils/asr/speechRecognition'
import { VOICE_ACTIVITY_RMS_THRESHOLD } from '../utils/asr/audioProcessor'
import { takeAudioControl, releaseAudioControl } from '../utils/audioManager'
import { useUiSettingsStore } from '../stores/setting'
import { isSendShortcut, isImeCommitEnter } from '../utils/send-shortcut.ts'
import { useToast } from './useToast'
import { i18n } from '../i18n'
import { uploadSessionAttachment } from './api-client'
import {
    MAX_ATTACHMENT_BYTES,
    isSendableImageAttachment,
} from '../utils/attachment-markers.ts'
import { createRuntimeId } from '../utils/runtime-id.ts'
import { useCommandState, type CommandInfo } from './useCommandState'
import { getAllClientCommands, filterClientCommands } from './clientCommands'
import { useSessionsState, getSessionCapabilities, isSessionCommandAllowed, registerPendingDraftCanceler } from './useSessionsState'
import { registeredTriggerProviders } from '../extensions/extension-registry.ts'
import { resolveLocalizedLabel, type HostStateSnapshot, type TriggerCompletionItem } from '../extensions/types.ts'
import { sortByCommandMatchRank } from '../utils/command-name-match.ts'
import { useInputHistoryStore, newSessionDraftKeyFor } from '../stores/inputHistory'
import { decideArrowKeyPriority, shouldOpenCommandSuggestions } from '../utils/chat-input-key-routing.ts'
import {
    FILE_MENTION_TRIGGER,
    parseMentionToken,
    isAbsolutePathLike,
    splitDirPrefix,
    filterMentionEntries,
} from '../utils/path-mention.ts'
import { fetchTree, fetchAbsoluteTree, type TreeEntry } from './workspace-api.ts'
import { useAgentsState } from './useAgentsState'
import { matchAdditionalDirectory } from '../utils/markdown-file-path.ts'
import { toSlash } from '../utils/tool-file-paths.ts'
import { getMicrophoneErrorMessage } from '../utils/microphone-errors'

export interface CommandItem {
    label: string
    value: string
    autoSend?: boolean
}

export const COMMANDS: CommandItem[] = [
    { label: '/reset (会话重置)', value: '/reset' },
    { label: '/name (会话重命名)', value: '/name', autoSend: false },
    { label: '/compact (会话压缩)', value: '/compact' },
    { label: '/steer (干预插入消息)', value: '/steer', autoSend: false },
    { label: '/follow-up (排队后续消息)', value: '/follow-up', autoSend: false },
    { label: '/tools (工具列表)', value: '/tools' },
    { label: '/session (会话信息)', value: '/session' },
    { label: '/debug (调试信息)', value: '/debug' },
    { label: '/help (帮助)', value: '/help' }
]

// ==================== State（模块顶层，单例）====================

export interface InputAttachment {
    id: string
    name: string
    mimeType: string
    size: number
    /** 已上传至服务端的 /assets URL（/new 延迟上传态为空） */
    url?: string
    /** 已上传至服务端的绝对路径（供非媒体 open/download 使用） */
    path?: string
    /** 本地图片预览 objectURL */
    previewUrl?: string
    /** /new 未建会话态暂存的原始文件，commitNewSession 后上传 */
    pendingFile?: File
    /** 上传中标记 */
    uploading?: boolean
}

const inputText = ref('')
const attachments = ref<InputAttachment[]>([])

// ——— 命令补全 ———
const commandSuggestionsVisible = ref(false)
/** 是否允许 `/` 触发命令补全：新会话页 centered 输入框会关闭它（面板与 Enter/方向键路由共用同一状态，必须在源头关） */
const commandSuggestionsEnabled = ref(true)
const commandSuggestions = ref<CommandInfo[]>([])
const commandSuggestionIndex = ref(0)
const suppressCommandSuggestionsOnce = ref(false)

// ——— @ 路径补全 ———
// 语义：@相对路径 → agent 工作区（/:id/workspace/tree）；@/绝对路径或盘符 → /api/files/tree。
// agentId 由 ChatInput 每次传入（chatState 在其作用域内；直接 import useChatState 会造成
// useChatState→router→HomeView→useChatInput 的模块环，故沿用 setSessionKeyResolver 同款的
// 调用方注入模式）。mentionAgentId 暂存最近一次值：目录确认后续探下一层时在 useChatInput
// 内部重拉，拿不到 ChatInput 的作用域。
const pathMentionVisible = ref(false)
const pathMentionEntries = ref<TreeEntry[]>([])
const pathMentionIndex = ref(0)
let pathMentionStart = -1   // 触发符在全文中的下标（替换区间起点）
let pathMentionEnd = -1     // token 尾（替换区间终点，即解析时光标）
let pathMentionAgentId: string | null = null
let pathMentionSeq = 0      // 过期守卫：新输入/关闭后自增，在飞响应作废
let pathMentionTimer: number | null = null
let pathMentionGuard: (()=>boolean) | null = null

// ——— 扩展触发补全引擎（TriggerCompletionEngine：消费扩展注册的 TriggerCompletionProvider，如 @ 提及） ———
const triggerCompletionVisible = ref(false)
const triggerCompletionTitle = ref('')
const triggerCompletionItems = ref<TriggerCompletionItem[]>([])
const triggerCompletionIndex = ref(0)
let triggerStart = -1
let triggerEnd = -1
let triggerSeq = 0

const closeTriggerCompletion = () => {
    triggerSeq++
    triggerCompletionVisible.value = false
    triggerCompletionTitle.value = ''
    triggerCompletionItems.value = []
    triggerCompletionIndex.value = 0
    triggerStart = -1
    triggerEnd = -1
}

function parseTriggerToken(text: string, caret: number, trigger: string): { start: number; end: number; query: string } | null {
    if (!trigger || caret < 0 || caret > text.length) return null
    let start = caret
    while (start > 0 && !/\s/.test(text[start - 1])) start--
    if (caret - start < trigger.length) return null
    if (!text.slice(start, caret).startsWith(trigger)) return null
    return { start, end: caret, query: text.slice(start + trigger.length, caret) }
}

/** 关闭文件补全面板并作废在飞请求（不戏 mentionAgentId——立刻重开会用新值覆盖） */
const closePathMention = () => {
    pathMentionSeq++
    pathMentionGuard = null
    if (pathMentionTimer !== null) {
        clearTimeout(pathMentionTimer)
        pathMentionTimer = null
    }
    pathMentionVisible.value = false
    pathMentionEntries.value = []
    pathMentionIndex.value = 0
    pathMentionStart = -1
    pathMentionEnd = -1
}

/** 输入事件驱动：按当前光标解析 '@' token 并拉取目录条目（120ms 防抖 + seq 过期守卫）。
 *  无 token / 无匹配 / 目录不存在 / 网络失败 → 静默收起。
 *  触发符固定 '@'。 */
const updatePathMention = (caret: number, agentId: string | null) => {
    const token = parseMentionToken(inputText.value, caret)
    if (!token) {
        closePathMention()
        return
    }
    const absolute = isAbsolutePathLike(token.query)
    if (!absolute && !agentId) {
        // 工作区补全没有 agent 无从列目录（新会话页未选 agent 等）
        closePathMention()
        return
    }
    const split = splitDirPrefix(token.query)
    let dirPath = split.dirPath
    if (absolute && dirPath === '') {
        // `@/`、`@/ro` 的目录部分在 split 后为空串：绝对分支空段指文件系统根 '/'
        dirPath = '/'
    }
    if (absolute && /^[a-zA-Z]:$/.test(dirPath)) {
        // 盘符根的 split 产物是裸盘符（'C:/x'、'C:/' → dirPath 'C:'，尾分隔符被吃掉），
        // 而服务端校验与服务端同口径要求盘符后带分隔符，补回 '/'
        dirPath += '/'
    }
    pathMentionVisible.value = false
    pathMentionEntries.value = []
    pathMentionStart = token.start
    pathMentionEnd = token.end
    pathMentionAgentId = agentId
    const seq = ++pathMentionSeq
    const prefix = split.prefix
    if (pathMentionTimer !== null) clearTimeout(pathMentionTimer)
    pathMentionTimer = window.setTimeout(() => {
        pathMentionTimer = null
        if (seq !== pathMentionSeq) return
        const settings = useUiSettingsStore()
        const gateway = () => JSON.stringify([settings.activeGatewayId, settings.apiBaseUrl, settings.token])
        const roots = () => useAgentsState().agentsList.find(a => a.id === agentId)?.additionalDirectories ?? []
        const scope = gateway()
        const dirs = roots().map(d => ({id:d.id,path:d.path}))
        const rootsKey = JSON.stringify(dirs)
        const isCurrent = () => seq === pathMentionSeq && scope === gateway() && rootsKey === JSON.stringify(roots().map(d=>({id:d.id,path:d.path})))
        const extraEntries = async (dir: typeof dirs[number], path: string) => {
            const result = await fetchTree(agentId as string, path, dir.id)
            return filterMentionEntries(result.entries, prefix).map(entry => ({
                ...entry, path: toSlash(dir.path).replace(/\/+$/, '') + '/' + entry.path
            }))
        }
        const match = absolute ? matchAdditionalDirectory(dirPath, dirs, true) : null
        const req = absolute
            ? match
                ? extraEntries(dirs.find(d=>d.id===match.directoryId)!, match.path)
                : fetchAbsoluteTree(dirPath).then(result=>filterMentionEntries(result.entries,prefix))
            : Promise.allSettled([
                fetchTree(agentId as string,dirPath).then(result=>filterMentionEntries(result.entries,prefix)),
                ...dirs.map(dir=>extraEntries(dir,dirPath)),
            ]).then(results=>results.flatMap(result=>result.status==='fulfilled'?result.value:[]))
        req.then(result => {
            if (!isCurrent()) return
            const entries = filterMentionEntries([...new Map(result.map(entry=>[entry.path,entry])).values()], prefix)
            if (entries.length === 0) {
                closePathMention()
                return
            }
            closeTriggerCompletion()
            pathMentionGuard = isCurrent
            pathMentionEntries.value = entries
            pathMentionIndex.value = 0
            pathMentionVisible.value = true
        }).catch(() => {
            // 目录不存在（404）/ 越界 / 网络错误：收起不打扰
            if (seq !== pathMentionSeq) return
            closePathMention()
        })
    }, 120)
}

// 回焦依赖调用方注入的 textarea 定位器（ChatInput setup 里用 textareaRef 注册）。
// 不能用 document.querySelector('textarea')：消息区 a2ui longText 字段等更靠前的
// textarea 常驻 DOM，会抢走焦点。selectCommand/confirmCommandSuggestion 的同款全局
// 查找是既有行为，未在本次一并改动。
let textareaResolver: (() => HTMLTextAreaElement | null) | null = null
const setTextareaResolver = (resolver: () => HTMLTextAreaElement | null) => {
    textareaResolver = resolver
}

/** 聚焦输入框并把光标落到指定位置（确认补全后使用） */
const focusTextareaAt = (caret: number) => {
    const el = textareaResolver?.() ?? null
    if (!el) return
    el.focus()
    el.setSelectionRange(caret, caret)
}

/** 聚焦输入框并把光标落到末尾（语音识别完成/外部追加文本后使用） */
const focusTextareaAtEnd = () => {
    const el = textareaResolver?.() ?? null
    if (!el || el.disabled) return
    el.focus({ preventScroll: true })
    const end = el.value.length
    el.setSelectionRange(end, end)
}

/** 确认一条文件补全：替换 [start, end) 为 '@'+entry.path；目录补 '/' 续探下一层，
 *  文件补空格并收起。替换区间是解析时的光标段，光标后的木选文本保留。 */
const confirmPathMention = (entry: TreeEntry) => {
    if (pathMentionStart < 0 || pathMentionEnd < 0) return
    if (!pathMentionGuard?.()) { closePathMention(); return }
    const isDir = entry.type === 'dir'
    const insert = FILE_MENTION_TRIGGER + entry.path + (isDir ? '/' : ' ')
    const before = inputText.value.slice(0, pathMentionStart)
    const after = inputText.value.slice(pathMentionEnd)
    inputText.value = before + insert + after
    const newCaret = pathMentionStart + insert.length
    const agentId = pathMentionAgentId
    if (isDir) {
        // 续探：收起旧列表（作废在飞请求），光标就位后按新文本重新解析（拉取该目录内容）
        closePathMention()
        nextTick(() => {
            focusTextareaAt(newCaret)
            updatePathMention(newCaret, agentId)
        })
    } else {
        closePathMention()
        nextTick(() => focusTextareaAt(newCaret))
    }
}

/** 输入事件驱动：通用触发补全引擎（按 priority 降序遍历扩展注册的 TriggerCompletionProvider）。
 *  首个命中 trigger 且返回非 null 数组的 provider 生效；返回 null 表示不适用当前上下文，继续尝试下一个。 */
const updateTriggerCompletion = (caret: number, stateSnapshot: HostStateSnapshot) => {
    const providers = registeredTriggerProviders.value
    if (providers.length === 0) {
        closeTriggerCompletion()
        return
    }
    const sorted = [...providers].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
    const candidates: Array<{ provider: (typeof sorted)[number]; token: { start: number; end: number; query: string } }> = []
    for (const provider of sorted) {
        const token = parseTriggerToken(inputText.value, caret, provider.trigger)
        if (token) candidates.push({ provider, token })
    }
    if (candidates.length === 0) {
        closeTriggerCompletion()
        return
    }
    const seq = ++triggerSeq
    void (async () => {
        for (const { provider, token } of candidates) {
            try {
                const items = await provider.query(token.query, stateSnapshot)
                if (seq !== triggerSeq) return
                if (items == null) continue
                if (items.length === 0) {
                    closeTriggerCompletion()
                    return
                }
                closePathMention()
                triggerStart = token.start
                triggerEnd = token.end
                triggerCompletionTitle.value = resolveLocalizedLabel(provider.title, i18n.global.locale.value, '')
                triggerCompletionItems.value = items
                triggerCompletionIndex.value = 0
                triggerCompletionVisible.value = true
                return
            } catch {
                if (seq !== triggerSeq) return
            }
        }
        if (seq === triggerSeq) closeTriggerCompletion()
    })()
}

/** 确认一条扩展触发补全：替换 [triggerStart, triggerEnd) 为 item.insertText */
const confirmTriggerCompletion = (item: TriggerCompletionItem) => {
    if (triggerStart < 0 || triggerEnd < 0) return
    const insert = item.insertText
    const before = inputText.value.slice(0, triggerStart)
    const after = inputText.value.slice(triggerEnd)
    inputText.value = before + insert + after
    const newCaret = triggerStart + insert.length
    closeTriggerCompletion()
    nextTick(() => focusTextareaAt(newCaret))
}

// ——— 其他 UI 状态 ———
export type VoiceInputState = 'idle' | 'recording' | 'transcribing'
const voiceState = ref<VoiceInputState>('idle')
const isRecording = computed(() => voiceState.value === 'recording')
const isTranscribing = computed(() => voiceState.value === 'transcribing')
const commandDropdownOpen = ref(false)
const modelDropdownOpen = ref(false)

// ——— 输入历史（每个 session 独立，本地持久化）———
const historyIndex = ref(-1)   // -1 = 不在历史浏览模式
const savedDraft = ref('')     // 进入历史浏览前暂存当前输入

// ——— 输入草稿 250ms 防抖落盘（避免打字期高频同步写 localStorage；清空/发送/切会话/卸载立即 flush）———
const DRAFT_SAVE_DEBOUNCE_MS = 250
let draftSaveTimer: ReturnType<typeof setTimeout> | null = null
let pendingDraft: { key: string; text: string } | null = null

const cancelPendingDraft = () => {
    if (draftSaveTimer !== null) {
        clearTimeout(draftSaveTimer)
        draftSaveTimer = null
    }
    pendingDraft = null
}

export const cancelPendingDraftFor = (key: string) => {
    if (pendingDraft && pendingDraft.key === key) {
        cancelPendingDraft()
    }
}

registerPendingDraftCanceler(cancelPendingDraftFor)

const flushPendingDraft = () => {
    const draft = pendingDraft
    cancelPendingDraft()
    if (draft) {
        useInputHistoryStore().setDraft(draft.key, draft.text)
    }
}

const scheduleDraftSave = (key: string, text: string) => {
    if (pendingDraft && pendingDraft.key !== key) {
        flushPendingDraft()
    } else if (draftSaveTimer !== null) {
        clearTimeout(draftSaveTimer)
        draftSaveTimer = null
    }
    pendingDraft = { key, text }
    draftSaveTimer = setTimeout(flushPendingDraft, DRAFT_SAVE_DEBOUNCE_MS)
}

if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', flushPendingDraft)
    window.addEventListener('beforeunload', flushPendingDraft)
}

// ——— 命令补全 watch（模块级，只注册一次）———
const { filterCommands, allCommands } = useCommandState()
watch(inputText, (val) => {
    // 用户编辑、发送清空或任何非本次预填写入的变更，立即失效待消费预填，避免残留污染后续会话切换
    if (pendingPrefill !== null && val !== pendingPrefill.text) {
        pendingPrefill = null
    }
    // 发送后 HomeView 乐观清空输入框等外部置空：补全面板随之收起（历史浏览/命令
    // 选择等同文件内的程序化修改各自显式关闭，这里兑底一切非 DOM 输入路径）
    // 按当前 session 记录输入框内容（草稿）：切换会话时恢复，发送时输入被清空、草稿随之清除。
    // /new 新会话页没有 sessionKey，落到按网关模式区分的哨兵 key 上（两侧服务器互不窜台）
    if (!val) {
        closePathMention()
        closeTriggerCompletion()
        const clearKey = _sessionKeyResolver?.() || newSessionDraftKeyFor(useUiSettingsStore().activeGatewayId)
        if (pendingDraft && pendingDraft.key !== clearKey) {
            flushPendingDraft()
        } else {
            cancelPendingDraft()
        }
        useInputHistoryStore().setDraft(clearKey, val)
    } else {
        scheduleDraftSave(_sessionKeyResolver?.() || newSessionDraftKeyFor(useUiSettingsStore().activeGatewayId), val)
    }

    const fromHistoryNavigation = suppressCommandSuggestionsOnce.value
    suppressCommandSuggestionsOnce.value = false

    if (commandSuggestionsEnabled.value
        && shouldOpenCommandSuggestions(val, fromHistoryNavigation)) {
        const query = val.slice(1)
        // 按会话能力决定是否过滤内置/扩展命令：capabilities.builtinCommands === false 时
        // 仅保留 prompt/skill 资源命令 + 客户端命令
        const caps = currentCommandCapabilities()
        const serverMatches = filterCommands.value(query).filter(cmd => isSessionCommandAllowed(caps, cmd))
        // 去重键同匹配口径：大小写不敏感（服务端 Taskbar 与客户端 taskbar 视为同名）
        const serverNames = new Set(serverMatches.map(cmd => cmd.name.toLowerCase()))
        // 客户端命令（clientCommands 注册表）不在服务端命令表里，按统一匹配规则合并、按 name 去重
        // （匹配语义见 utils/command-name-match：名字段子串，/what 也能命中 wait-what）
        const merged = [
            ...serverMatches,
            ...filterClientCommands(query).filter(cmd => isSessionCommandAllowed(caps, cmd) && !serverNames.has(cmd.name.toLowerCase())),
        ]
        // 命中强度分级排序（稳定）：精确 > 全名前缀 > 名字段精确 > 名字段子串。
        // 否则手打全名 + Enter 默认确认的 index 0 可能被弱命中抢占
        // （如 skill:x-taskbar 抢占 /taskbar，或 skill:wait-what 抢占 /wait 对应的 skill:wait）
        commandSuggestions.value = sortByCommandMatchRank(merged, query)
        commandSuggestionsVisible.value = commandSuggestions.value.length > 0
        commandSuggestionIndex.value = 0
    } else {
        commandSuggestions.value = []
        commandSuggestionsVisible.value = false
    }
})

// 附件草稿 watch（模块级，只注册一次）：与 inputText 同款按 session 持久化已上传附件元数据。
// 所有增删/清空/恢复均替换数组引用且无原地修改条目属性，无需 deep 递归追踪。
// 记录 restoreSessionDraft 刚写入的数组引用：Vue watch 默认 pre-flush（微任务异步触发），
// 按引用跳过可避免切会话恢复附件时触发冗余回写。
let lastRestoredAttachments: typeof attachments.value | null = null
watch(attachments, (list) => {
    if (toRaw(list) === lastRestoredAttachments) {
        lastRestoredAttachments = null
        return
    }
    lastRestoredAttachments = null
    useInputHistoryStore().setDraftAttachments(_sessionKeyResolver?.() || newSessionDraftKeyFor(useUiSettingsStore().activeGatewayId), list)
})

// ==================== Actions ====================

const selectCommand = (cmd: string) => {
    const name = cmd.slice(1).toLowerCase()
    const command = [...allCommands.value, ...getAllClientCommands()].find(item => item.name.toLowerCase() === name)
    if (command && !isSessionCommandAllowed(currentCommandCapabilities(), command)) return false
    inputText.value = cmd + ' '
    commandDropdownOpen.value = false
    commandSuggestionsVisible.value = false
    closePathMention()
    closeTriggerCompletion()
    const el = textareaResolver?.() ?? null
    if (el) el.focus()
    return true
}

/** 从命令补全列表中选择某条命令 */
const confirmCommandSuggestion = (cmd: CommandInfo) => {
    if (!isSessionCommandAllowed(currentCommandCapabilities(), cmd)) return
    inputText.value = `/${cmd.name} `
    commandSuggestionsVisible.value = false
    commandSuggestions.value = []
    closePathMention()
    closeTriggerCompletion()
    const el = textareaResolver?.() ?? null
    if (el) el.focus()
}

/** 关闭命令补全浮层 */
const closeSuggestions = () => {
    commandSuggestionsVisible.value = false
}

// ——— 语音识别（模块级单例）———
let speechService: SpeechRecognitionService | null = null
let silenceTimer: number | null = null
let recordingSessionSeq = 0
let hasSpokenInSegment = false
let hasSpokenInSession = false
let recognizedTextInSession = ''
let inFlightFlushes = 0
let micOpen = false
let activeAutoSendCallback: (() => void) | null = null

const clearSilenceTimer = () => {
    if (silenceTimer) {
        clearTimeout(silenceTimer)
        silenceTimer = null
    }
}

const resetVoiceSessionState = () => {
    voiceState.value = 'idle'
    hasSpokenInSegment = false
    hasSpokenInSession = false
    inFlightFlushes = 0
    micOpen = false
    clearSilenceTimer()
    activeAutoSendCallback = null
    releaseAudioControl(stopRecording)
}

const appendRecognizedText = (text: string) => {
    const trimmed = text.trim()
    if (!trimmed) {
        return
    }
    recognizedTextInSession = recognizedTextInSession
        ? `${recognizedTextInSession} ${trimmed}`
        : trimmed
    const cur = inputText.value
    const separator = (cur && !cur.endsWith('\n') && !cur.endsWith(' ')) ? ' ' : ''
    inputText.value = cur + separator + trimmed
}

const cancelRecordingSession = async () => {
    recordingSessionSeq++
    resetVoiceSessionState()
    if (speechService) {
        await speechService.cancel()
    }
}

const armSilenceTimer = (delayMs: number, sessionSeq: number) => {
    clearSilenceTimer()
    if (delayMs <= 0) {
        return
    }
    silenceTimer = window.setTimeout(() => {
        if (recordingSessionSeq === sessionSeq && voiceState.value !== 'idle') {
            console.log('Silence timeout triggered')
            void handleSilenceTimeout(sessionSeq)
        }
    }, delayMs)
}

const handleSilenceTimeout = async (sessionSeq: number) => {
    if (recordingSessionSeq !== sessionSeq || voiceState.value === 'idle') {
        return
    }
    if (!hasSpokenInSegment) {
        if (inFlightFlushes === 0) {
            await cancelRecordingSession()
            nextTick(() => focusTextareaAtEnd())
        }
        return
    }

    const settingsStore = useUiSettingsStore()
    if (settingsStore.asrAutoSend) {
        await finishRecording('silence')
        return
    }

    // Hot-mic continuation: keep mic open while transcribing the current segment
    hasSpokenInSegment = false
    voiceState.value = 'transcribing'
    inFlightFlushes++
    try {
        await speechService?.flush()
    } finally {
        if (recordingSessionSeq === sessionSeq) {
            inFlightFlushes = Math.max(0, inFlightFlushes - 1)
        }
    }

    if (recordingSessionSeq !== sessionSeq || !micOpen) {
        return
    }

    if (!hasSpokenInSegment && inFlightFlushes === 0) {
        await cancelRecordingSession()
        nextTick(() => focusTextareaAtEnd())
    }
}

const cancelPendingTranscription = () => {
    if (voiceState.value === 'recording') {
        return
    }
    if (voiceState.value === 'transcribing') {
        void cancelRecordingSession()
        return
    }
    recordingSessionSeq++
    clearSilenceTimer()
    activeAutoSendCallback = null
}

const finishRecording = async (reason: 'manual' | 'silence') => {
    if (voiceState.value === 'idle') {
        return
    }
    const sessionSeq = recordingSessionSeq
    const autoSendCb = activeAutoSendCallback
    const hasUnflushedSpeech = hasSpokenInSegment
    if (!hasUnflushedSpeech && inFlightFlushes === 0) {
        await cancelRecordingSession()
        nextTick(() => focusTextareaAtEnd())
        return
    }
    const shouldStopMic = micOpen
    micOpen = false
    hasSpokenInSegment = false
    voiceState.value = 'transcribing'
    clearSilenceTimer()

    if (shouldStopMic && speechService) {
        await speechService.stop({ discardBuffered: !hasUnflushedSpeech })
    }

    if (recordingSessionSeq !== sessionSeq) {
        return
    }

    const hadSpeech = hasSpokenInSession
    const recognized = recognizedTextInSession.trim()
    resetVoiceSessionState()

    const settingsStore = useUiSettingsStore()
    if (
        reason === 'silence'
        && hadSpeech
        && settingsStore.asrAutoSend
        && settingsStore.asrSilenceTimeout > 0
        && recognized !== ''
        && inputText.value.trim() !== ''
    ) {
        autoSendCb?.()
    } else {
        nextTick(() => focusTextareaAtEnd())
    }
}

const stopRecording = async () => {
    if (voiceState.value === 'recording' || (voiceState.value === 'transcribing' && micOpen)) {
        await finishRecording('manual')
    } else if (voiceState.value === 'transcribing') {
        await cancelRecordingSession()
    }
}

const handleMicClick = async (options?: { onAutoSend?: () => void }) => {
    const settingsStore = useUiSettingsStore()
    if (!settingsStore.isCurrentAsrConfigured) {
        const toast = useToast()
        toast.error(i18n.global.t('asr.notConfigured'))
        return
    }

    if (!speechService) {
        speechService = new SpeechRecognitionService(() => {
            const store = useUiSettingsStore()
            const language = store.asrLanguage === 'auto' ? store.language : store.asrLanguage
            return {
                engine: store.asrEngine,
                config: { ...store.currentAsrConfig, language },
            }
        })
    }

    if (voiceState.value === 'recording') {
        if (!hasSpokenInSegment && inFlightFlushes === 0) {
            await cancelRecordingSession()
            nextTick(() => focusTextareaAtEnd())
        } else {
            await finishRecording('manual')
        }
        return
    }

    if (voiceState.value === 'transcribing') {
        if (micOpen) {
            await finishRecording('manual')
        } else {
            await cancelRecordingSession()
            nextTick(() => focusTextareaAtEnd())
        }
        return
    }

    // START RECORDING
    const sessionSeq = ++recordingSessionSeq
    hasSpokenInSegment = false
    hasSpokenInSession = false
    recognizedTextInSession = ''
    inFlightFlushes = 0
    micOpen = true
    activeAutoSendCallback = options?.onAutoSend ?? null
    takeAudioControl('ChatInput', stopRecording)
    voiceState.value = 'recording'

    const timeoutMs = settingsStore.asrSilenceTimeout > 0
        ? Math.round(settingsStore.asrSilenceTimeout * 1000)
        : 0

    try {
        await speechService.start(
            (text: string, _isFinal: boolean) => {
                if (recordingSessionSeq !== sessionSeq) {
                    return
                }
                appendRecognizedText(text)
            },
            (runtimeError: Error) => {
                console.error('ASR runtime error:', runtimeError)
                if (recordingSessionSeq === sessionSeq) {
                    recordingSessionSeq++
                    resetVoiceSessionState()
                }
                useToast().error(runtimeError.message || i18n.global.t('asr.recognitionFailed'))
            },
            (rms: number) => {
                if (recordingSessionSeq !== sessionSeq || voiceState.value === 'idle') {
                    return
                }
                if (rms >= VOICE_ACTIVITY_RMS_THRESHOLD) {
                    hasSpokenInSegment = true
                    hasSpokenInSession = true
                    if (voiceState.value === 'transcribing') {
                        voiceState.value = 'recording'
                    }
                    if (timeoutMs > 0) {
                        armSilenceTimer(timeoutMs, sessionSeq)
                    }
                }
            },
        )
        if (voiceState.value === 'recording' && recordingSessionSeq === sessionSeq && timeoutMs > 0) {
            armSilenceTimer(Math.max(timeoutMs, 10000), sessionSeq)
        }
    } catch (error: any) {
        console.error('Failed to start recording:', error)
        if (recordingSessionSeq === sessionSeq) {
            recordingSessionSeq++
            resetVoiceSessionState()
        }

        const toast = useToast()
        toast.error(getMicrophoneErrorMessage(error))
    }
}

const handleInputFocus = () => {
    if (voiceState.value === 'recording' || (voiceState.value === 'transcribing' && micOpen)) {
        void finishRecording('manual')
    }
}

/** session key 解析回调（由外部设置，避免循环依赖） */
let _sessionKeyResolver: (() => string) | null = null

/** Current draft ownership, shared by actions that must not append after a route/gateway switch. */
const getDraftKey = (): string => _sessionKeyResolver?.() || newSessionDraftKeyFor(useUiSettingsStore().activeGatewayId)
/** Current session command capabilities. */
const currentCommandCapabilities = () => getSessionCapabilities(useSessionsState().findSessionLocal(_sessionKeyResolver?.() || ''))
const setSessionKeyResolver = (resolver: () => string) => {
    _sessionKeyResolver = resolver
}

/** 获取当前 session 的输入历史 */
const _getSessionHistory = (): string[] => {
    const key = _sessionKeyResolver?.() || ''
    if (!key) return []
    const historyStore = useInputHistoryStore()
    return historyStore.getHistory(key)
}

/** 将输入文本追加到指定 session 的历史记录；未传时回退到当前 session */
const pushInputHistory = (text: string, sessionKey?: string) => {
    pendingPrefill = null
    flushPendingDraft()
    const key = sessionKey?.trim() || _sessionKeyResolver?.() || ''
    if (!key) return
    const historyStore = useInputHistoryStore()
    historyStore.pushHistory(key, text)
    // 重置浏览指针
    historyIndex.value = -1
}

let pendingPrefill: { text: string; targetKey: string } | null = null

/** 将聊天路由路径解析为对应的草稿/会话键；非聊天路由返回 null */
export function resolveChatDraftKeyFromPath(path: string, gatewayId: string): string | null {
    if (typeof path !== 'string') return null
    const clean = path.split(/[?#]/)[0].replace(/\/+$/, '') || '/'
    if (clean === '/' || clean.toLowerCase() === '/new' || clean.toLowerCase() === '/chat') {
        return newSessionDraftKeyFor(gatewayId)
    }
    const m = /^\/chat\/([^/]+)$/i.exec(clean)
    if (!m) return null
    try {
        const decoded = decodeURIComponent(m[1])
        return decoded || null
    } catch {
        return null
    }
}

/** 在目标会话路由就绪（含同会话早退）时消费匹配该会话键的跨路由预填；键不匹配则丢弃防串会话 */
const consumePendingPrefill = (targetKey: string): string | null => {
    const current = pendingPrefill
    pendingPrefill = null
    if (!current) return null
    if (current.targetKey !== targetKey) return null
    return current.text
}

/** 回到已激活会话早退时调用：若存在绑定该会话的待消费预填则应用，否则仅清理过期/其他会话预填 */
const applyPendingPrefillForSession = (sessionKey: string) => {
    const prefill = consumePendingPrefill(sessionKey)
    if (prefill !== null) {
        cancelPendingDraft()
        inputText.value = prefill
        nextTick(() => focusTextareaAtEnd())
    }
}

/** 供扩展预填输入框：跨路由预填严格绑定目标 targetKey，绝不落为全局通配预填；同页直接写入当前输入框 */
const fillInput = (text: string, opts?: { targetKey?: string | null }) => {
    const currentKey = _sessionKeyResolver?.() || newSessionDraftKeyFor(useUiSettingsStore().activeGatewayId)
    const textareaMounted = Boolean(textareaResolver?.())
    const targetKey = opts?.targetKey ?? null
    if (targetKey && (!textareaMounted || targetKey !== currentKey)) {
        pendingPrefill = { text, targetKey }
        return
    }
    pendingPrefill = null
    inputText.value = text
    nextTick(() => focusTextareaAtEnd())
}

/** 会话切换时调用：把该 session 的草稿恢复到输入框（无草稿则清空），附件草稿同步恢复 */
const restoreSessionDraft = () => {
    // 切换会话时中止进行中的录音或丢弃在飞转写结果，避免写进新会话输入框或误触发跨会话发送
    if (voiceState.value !== 'idle') {
        void cancelRecordingSession()
    } else {
        cancelPendingTranscription()
    }
    const key = _sessionKeyResolver?.() || newSessionDraftKeyFor(useUiSettingsStore().activeGatewayId)
    const prefill = consumePendingPrefill(key)
    // 切会话前先落盘上一个会话尚未触发防抖的草稿（pendingDraft 捕获了切换前的 sessionKey；跨路由预填未改 inputText，不会误污染旧会话）
    flushPendingDraft()
    const historyStore = useInputHistoryStore()
    if (prefill !== null) {
        inputText.value = prefill
        nextTick(() => focusTextareaAtEnd())
    } else {
        inputText.value = historyStore.getDraft(key)
    }
    // 附件草稿恢复：id 是运行时标识，重新生成；释放旧本地 previewUrl 防内存泄漏
    for (const old of attachments.value) {
        if (old.previewUrl?.startsWith('blob:')) {
            try { URL.revokeObjectURL(old.previewUrl) } catch { /* ignore */ }
        }
    }
    const restoredAttachments: InputAttachment[] = historyStore.getDraftAttachments(key).map(a => ({
        ...a,
        id: createRuntimeId('attachment'),
    }))
    lastRestoredAttachments = restoredAttachments
    attachments.value = restoredAttachments
    // 切换会话退出历史浏览态
    historyIndex.value = -1
    savedDraft.value = ''
    closePathMention()
    closeTriggerCompletion()
}

/** 最近一次 IME compositionend 的时刻（performance.now()）。WebKit 下提交候选词的 Enter keydown
 *  在 compositionend 之后才派发（isComposing 已 false、keyCode 为 13），只能靠时间窗口兜底。 */
const lastCompositionEndAt = ref(0)

const handleCompositionEnd = () => {
    lastCompositionEndAt.value = performance.now()
}

const handleKeydown = (e: KeyboardEvent, onSend: () => void) => {
    // WebKit IME 提交候选词的纯 Enter 紧随 compositionend 到达且事件内无组合标记——视为组合期，
    // 面板确认 / 命令建议 / 发送一概不接管（选词不该触发任何一个）。必须放在首行；
    // 带 Ctrl / Cmd / Shift / Alt 的组合键（如 Ctrl+Enter 发送）不属 IME 选词，放行。
    if (isImeCommitEnter(e, lastCompositionEndAt.value)) return
    // ——— 补全面板键盘路由（@ 文件 / 扩展触发；两面板互斥不同屏）———
    // 与命令补全互斥（命令要求全文 ^/ 开头，补全 token 以 @ 或扩展触发符起头），各自判可见即可；
    // 历史浏览态优先（历史恢复时已显式收起面板，historyIndex!==-1 分支是双保险）。
    // Tab 仅在面板可见时拦截（否则保持原生焦点移动/ghost 建议等既有路由）；
    // Shift+Enter 保持换行不确认。
    const triggerPanelOpen = triggerCompletionVisible.value
    if ((pathMentionVisible.value || triggerPanelOpen) && historyIndex.value === -1) {
        // IME 组合期不接管（组合期 Enter 是确认候选词、方向键属于 IME）；
        // 带修饰键的方向键（Shift+↑↓ 跨行选文本）/ Shift+Tab（反向焦点移动）不劫持
        if (e.isComposing || e.keyCode === 229) return
        if (e.key === 'ArrowDown' && !e.shiftKey && !e.altKey && !e.metaKey) {
            e.preventDefault()
            if (triggerPanelOpen) {
                const count = triggerCompletionItems.value.length
                if (count > 0) triggerCompletionIndex.value = (triggerCompletionIndex.value + 1) % count
            } else {
                const count = pathMentionEntries.value.length
                if (count > 0) pathMentionIndex.value = (pathMentionIndex.value + 1) % count
            }
            return
        }
        if (e.key === 'ArrowUp' && !e.shiftKey && !e.altKey && !e.metaKey) {
            e.preventDefault()
            if (triggerPanelOpen) {
                const count = triggerCompletionItems.value.length
                if (count > 0) triggerCompletionIndex.value = (triggerCompletionIndex.value - 1 + count) % count
            } else {
                const count = pathMentionEntries.value.length
                if (count > 0) pathMentionIndex.value = (pathMentionIndex.value - 1 + count) % count
            }
            return
        }
        // Enter 确认只认无修饰键（Cmd/Ctrl+Enter 是发送键，不得被面板吞掉）
        if ((e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) || (e.key === 'Tab' && !e.ctrlKey && !e.shiftKey)) {
            e.preventDefault()
            if (triggerPanelOpen) {
                const selected = triggerCompletionItems.value[triggerCompletionIndex.value]
                if (selected) confirmTriggerCompletion(selected)
            } else {
                const selected = pathMentionEntries.value[pathMentionIndex.value]
                if (selected) confirmPathMention(selected)
            }
            return
        }
        if (e.key === 'Escape') {
            e.preventDefault()
            closePathMention()
            closeTriggerCompletion()
            return
        }
    }

    const arrowKeyPriority = decideArrowKeyPriority({
        key: e.key,
        commandSuggestionsVisible: commandSuggestionsVisible.value,
        historyIndex: historyIndex.value,
    })

    if (commandSuggestionsVisible.value) {
        if (arrowKeyPriority === 'suggestions' && e.key === 'ArrowDown') {
            e.preventDefault()
            commandSuggestionIndex.value = (commandSuggestionIndex.value + 1) % commandSuggestions.value.length
            return
        }
        if (arrowKeyPriority === 'suggestions' && e.key === 'ArrowUp') {
            e.preventDefault()
            commandSuggestionIndex.value =
                (commandSuggestionIndex.value - 1 + commandSuggestions.value.length) % commandSuggestions.value.length
            return
        }
        if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
            e.preventDefault()
            const selected = commandSuggestions.value[commandSuggestionIndex.value]
            if (selected) confirmCommandSuggestion(selected)
            return
        }
        if (e.key === 'Escape') {
            e.preventDefault()
            closeSuggestions()
            return
        }
    }

    // ——— 输入历史上下翻阅 ———
    const textarea = e.target as HTMLTextAreaElement
    if (e.key === 'ArrowUp' && !e.shiftKey && !e.altKey && !e.metaKey) {
        // 仅当光标在第一行时触发（多行文本中不拦截正常的光标移动）
        const cursorPos = textarea.selectionStart
        const textBeforeCursor = textarea.value.substring(0, cursorPos)
        if (!textBeforeCursor.includes('\n')) {
            const history = _getSessionHistory()
            if (history.length === 0) return

            e.preventDefault()
            if (historyIndex.value === -1) {
                // 首次进入历史浏览，保存当前草稿
                savedDraft.value = inputText.value
                historyIndex.value = history.length - 1
            } else if (historyIndex.value > 0) {
                historyIndex.value--
            }
            suppressCommandSuggestionsOnce.value = true
            closePathMention()
            closeTriggerCompletion()
            inputText.value = history[historyIndex.value]
            // 光标落开头：ArrowUp 触发条件是「光标在第一行」，而 v-model 重置 value 后
            // 浏览器把光标默认放到末尾——多行历史下再按 ArrowUp 会退化为普通光标
            // 上移，无法连续往前翻。开头永远在第一行，连续回溯不受历史内容行数影响。
            nextTick(() => focusTextareaAt(0))
            return
        }
    }

    if (e.key === 'ArrowDown' && !e.shiftKey && !e.altKey && !e.metaKey) {
        // 仅当光标在最后一行时触发
        const cursorPos = textarea.selectionStart
        const textAfterCursor = textarea.value.substring(cursorPos)
        if (!textAfterCursor.includes('\n')) {
            if (historyIndex.value !== -1) {
                e.preventDefault()
                const history = _getSessionHistory()
                if (historyIndex.value < history.length - 1) {
                    historyIndex.value++
                    suppressCommandSuggestionsOnce.value = true
                    closePathMention()
                    closeTriggerCompletion()
                    inputText.value = history[historyIndex.value]
                } else {
                    // 回到最新：恢复草稿
                    historyIndex.value = -1
                    suppressCommandSuggestionsOnce.value = true
                    closePathMention()
                    closeTriggerCompletion()
                    inputText.value = savedDraft.value
                }
                // 光标落末尾：ArrowDown 触发条件是「光标在最后一行」；显式落尾兜住
                // 恢复草稿与当前文本相同、DOM 不更新光标停留原处的边界，保证可连续往后翻。
                nextTick(() => focusTextareaAt(inputText.value.length))
                return
            }
        }
    }

    // 非上下键操作时，退出历史浏览模式（用户开始新输入）
    if (historyIndex.value !== -1 && e.key !== 'ArrowUp' && e.key !== 'ArrowDown') {
        historyIndex.value = -1
    }

    // 发送键由设置决定（设置 › 输入框 › 发送快捷键：Ctrl+Enter / Enter），IME 组合期不发送。
    // 必须留在末段：补全面板 / 命令建议的 Enter 确认先于此——Enter 发送模式下面板可见时
    // Enter 是「确认选中项」而不是发送
    if (isSendShortcut(e, useUiSettingsStore().sendShortcut)) {
        e.preventDefault()
        onSend()
    }
}

const closeDropdowns = () => {
    commandDropdownOpen.value = false
    modelDropdownOpen.value = false
}

/**
 * 选择/粘贴附件：
 * - 解禁所有文件类型（视频/音频/PDF/Office/二进制，上限 256MB）；
 * - 已有会话：立即 PUT 流式上传至服务端，拿到 url/path/size 元数据；
 * - /new 新会话页（尚无 sessionId）：先在内存持有 File + objectURL，点击发送
 *   commitNewSession 后由 uploadPendingAttachments 统一上传。
 */
const addAttachment = async (file: File, options?: { allowImages?: boolean; sessionId?: string }) => {
    const toast = useToast()
    if (file.size > MAX_ATTACHMENT_BYTES) {
        toast.error(i18n.global.t('chat.attachmentTooLarge'))
        return
    }
    const mimeType = file.type || 'application/octet-stream'
    const isImage = isSendableImageAttachment(file.name, mimeType, file.size)
    if (isImage && options?.allowImages === false) {
        toast.warning(i18n.global.t('chat.imageAttachmentRejected'))
        return
    }

    const id = createRuntimeId('attachment')
    const previewUrl = isImage && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(file)
        : undefined
    const sessionId = (options?.sessionId ?? _sessionKeyResolver?.() ?? '').trim()

    if (!sessionId) {
        // /new 新会话态：延迟到 commitNewSession 拿到 sessionId 后上传
        attachments.value = [
            ...attachments.value,
            {
                id,
                name: file.name || 'attachment',
                mimeType,
                size: file.size,
                previewUrl,
                pendingFile: file,
                uploading: false,
            },
        ]
        return
    }

    // 已有会话：先占位显示上传态，再流式 PUT 上传
    attachments.value = [
        ...attachments.value,
        {
            id,
            name: file.name || 'attachment',
            mimeType,
            size: file.size,
            previewUrl,
            uploading: true,
        },
    ]

    try {
        const saved = await uploadSessionAttachment(sessionId, file, true)
        const current = attachments.value
        const idx = current.findIndex(a => a.id === id)
        if (idx === -1) {
            // 用户在上传期间已删掉该附件
            if (previewUrl?.startsWith('blob:')) {
                try { URL.revokeObjectURL(previewUrl) } catch { /* ignore */ }
            }
            return
        }
        const next = [...current]
        next[idx] = {
            id,
            name: saved.name,
            mimeType: saved.mimeType || mimeType,
            size: saved.size,
            url: saved.url,
            path: saved.path,
            previewUrl,
            uploading: false,
        }
        attachments.value = next
    } catch (e: any) {
        console.error('Failed to upload attachment', e)
        if (previewUrl?.startsWith('blob:')) {
            try { URL.revokeObjectURL(previewUrl) } catch { /* ignore */ }
        }
        attachments.value = attachments.value.filter(a => a.id !== id)
        toast.error(e?.message || i18n.global.t('chat.attachmentUploadFailed', { name: file.name }))
    }
}

/** /new 首条消息发送前：将内存暂存的 pendingFile 并发 PUT 上传到新建的 sessionId。 */
export const uploadPendingAttachments = async (
    sessionId: string,
    list: InputAttachment[],
): Promise<InputAttachment[]> => {
    return Promise.all(
        list.map(async (item): Promise<InputAttachment> => {
            if (item.url && item.path) return item
            if (!item.pendingFile) {
                throw new Error(i18n.global.t('chat.attachmentUploadFailed', { name: item.name }))
            }
            const saved = await uploadSessionAttachment(sessionId, item.pendingFile, true)
            return {
                id: item.id,
                name: saved.name,
                mimeType: saved.mimeType || item.mimeType,
                size: saved.size,
                url: saved.url,
                path: saved.path,
                previewUrl: item.previewUrl,
                uploading: false,
            }
        }),
    )
}

/** 释放一组附件持有的本地 blob: previewUrl（发送成功确认不回滚后统一调用，防止内存泄漏） */
export const revokeAttachmentPreviews = (list: ReadonlyArray<{ previewUrl?: string }>): void => {
    for (const item of list) {
        if (item.previewUrl?.startsWith('blob:')) {
            try { URL.revokeObjectURL(item.previewUrl) } catch { /* ignore */ }
        }
    }
}

const removeAttachment = (id: string) => {
    const target = attachments.value.find(a => a.id === id)
    if (target?.previewUrl?.startsWith('blob:')) {
        try { URL.revokeObjectURL(target.previewUrl) } catch { /* ignore */ }
    }
    attachments.value = attachments.value.filter(a => a.id !== id)
}

/**
 * 外部追加文本到输入区（如文件树右键菜单的“发送 @引用 / 发送内容”）。
 *
 * 必须同步退出 history 浏览态：否则用户这一刻正在 ArrowUp 翻历史，
 * 追加后一旦再 ArrowDown 会被 handleKeydown “恢复到 savedDraft” 吃掉刚推送进来的内容。
 * 这个重置语义是 useChatInput 内部不变量的一部分，不应由调用方去戍 historyIndex 私有状态。
 *
 * 分隔策略：仅在当前文本不以空格/换行结尾 且 追加文本不以空格/换行起头时
 * 才补一个空格。fenceContent 返回的文本 \n 起头，这里就不会多出 trailing space。
 */
const appendText = (text: string) => {
    if (!text) return
    historyIndex.value = -1
    savedDraft.value = ''
    closePathMention()
    closeTriggerCompletion()
    const current = inputText.value
    if (!current) {
        inputText.value = text
    } else {
        const needsSep = !current.endsWith(' ') && !current.endsWith('\n')
            && !text.startsWith(' ') && !text.startsWith('\n')
        inputText.value = current + (needsSep ? ' ' : '') + text
    }
    nextTick(() => focusTextareaAtEnd())
}

// ==================== Export ====================

const clientCommands = computed(() => getAllClientCommands())

const _chatInputState = {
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
    handleKeydown,
    handleCompositionEnd,
    closeDropdowns,
    stopRecording,
    cancelRecording: cancelRecordingSession,
    cancelPendingTranscription,
    addAttachment,
    removeAttachment,
    appendText,
    fillInput,
    applyPendingPrefillForSession,
    commands: COMMANDS,
    clientCommands,
    commandSuggestionsVisible,
    commandSuggestionsEnabled,
    commandSuggestions,
    commandSuggestionIndex,
    confirmCommandSuggestion,
    closeSuggestions,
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
    focusTextareaAtEnd,
    pushInputHistory,
    restoreSessionDraft,
    setSessionKeyResolver,
    getDraftKey,
}

export function useChatInput() {
    return _chatInputState
}
