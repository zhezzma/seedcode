<script lang="ts">
import { useMediaQuery } from '@vueuse/core'
import { isMobile } from '../../utils/environment'

const isNarrowViewport = useMediaQuery('(max-width: 1023px)')
const isMobileUA = isMobile()
</script>

<script setup lang="ts">
import {
    ClipboardIcon,
    SpeakerWaveIcon,
    StopIcon,
    ArrowPathIcon,
    ChevronLeftIcon,
    ChevronRightIcon,
    PencilSquareIcon,
    PaperClipIcon,
    XMarkIcon,
    DocumentIcon,
    PhotoIcon,
} from '@heroicons/vue/24/outline'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useMediaPreview } from '../../composables/useMediaPreview'
import { useI18n } from 'vue-i18n'
import MarkdownRenderer from './MarkdownRenderer.vue'
import { sessionMarkdownSource } from '../../utils/markdown-file-path'
import ToolInvocationHost from './ToolInvocationHost.vue'
import ThinkingBlock from './ThinkingBlock.vue'
import { A2UIRenderer } from '../a2ui'
import { handleA2UIAction } from '../../composables/useA2UIActions'
import { reservedImageStyle, recordImageElementDimensions } from '../../utils/imageDimensions'
import { resolveDisplayImageSrc } from '../../utils/session-image-gallery'
import { getSurface } from '../../composables/useA2UISurfaces'
import { useChatState } from '../../composables/useChatState'
import { getSessionCapabilities } from '../../composables/useSessionsState'
import { useTTS } from '../../composables/useTTS'
import { computeBlockKeys } from '../../utils/blockKeys'
import type { DisplayMessage, EditMessageIdentity, EditMessageSubmission } from '../../types/chat'
import { findMessageBlockView } from '../../extensions/extension-registry'
import { resolveLocalizedLabel, type ExtensionUiManifestEntry } from '../../extensions/types'
import ExtensionViewHost from '../extensions/ExtensionViewHost.vue'
import { extractAttachmentsFromText, formatAttachmentSize, isSendableImageAttachment, MAX_ATTACHMENT_BYTES } from '../../utils/attachment-markers'
import { buildEditMedia, buildOptimisticEditContent, canSubmitEdit, type EditDraftItem } from '../../utils/edit-message'
import { extractClipboardFiles } from '../../utils/clipboard-files'
import { isSendShortcut } from '../../utils/send-shortcut'
import { createRuntimeId } from '../../utils/runtime-id'
import { uploadSessionAttachment } from '../../composables/api-client'
import { useToast } from '../../composables/useToast'
import { downloadSessionAttachment, openSessionAttachment } from '../../composables/open-session-attachment'

export interface BranchInfo {
    siblings: string[]
    currentIndex: number
}

const props = defineProps<{
    message: DisplayMessage
    isLoading?: boolean
    isBusy?: boolean
    branchInfo?: BranchInfo | null
    /** 是否是最后一条消息，只有最后一条消息的 A2UI Surface 才允许交互 */
    isLastMessage?: boolean
    /** 分支尾锚：紧随其后的显示项不是本回合 assistant 回复（VirtualMessageList 计算）。
     *  user 气泡的分支导航门控：仅分支尾部的 user 消息需要承担导航锚点（尾部无已渲染
     *  回复或分支被续写后分叉点不再是末项），避免与 assistant 气泡的导航重复渲染 n/n */
    isBranchTail?: boolean
    /** 跳转定位闪光：rail/树跳转落到本气泡时短暂高亮（HomeView 定时清除） */
    flash?: boolean
    /** 覆盖助手显示名（代理轨迹抽屉传代理名）；不传用当前 agent 名 */
    agentName?: string
    /** 只读回放模式（如轨迹抽屉）：隐藏编辑/分叉/重试动作，且不借用主聊天的当前智能体头像 */
    readonly?: boolean
}>()

const emit = defineEmits<{
    (e: 'copy', msg: DisplayMessage): void
    (e: 'read-aloud', msg: DisplayMessage): void
    (e: 'retry', msg: DisplayMessage): void
    (e: 'fork', msg: DisplayMessage): void
    (e: 'edit', msg: DisplayMessage, submission: EditMessageSubmission, complete: (accepted: boolean) => void): void
    (e: 'navigate-branch', msg: DisplayMessage, direction: 'prev' | 'next'): void
}>()
const { t, locale } = useI18n()

// Session organization and message rewriting have independent capabilities.
const allowBranching = computed(() => !props.readonly && getSessionCapabilities(chatState.currentSession).branching)
const allowMessageRewrite = computed(() => !props.readonly && getSessionCapabilities(chatState.currentSession).messageRewrite)
// 窄屏/移动端助手消息取消气泡底色以保留阅读宽度；桌面暗色模式下使用参考配色气泡 #2a2a2a
const hiddenAssistantBubbleBg = computed(() => isNarrowViewport.value || isMobileUA)
const chatState = useChatState()
const markdownSource = computed(() => {
    // 回放轨迹可能属于另一个 agent，不借用主会话的工作目录。
    const session = chatState.currentSession
    if (props.readonly || !session || !getSessionCapabilities(session).workspace) return undefined
    return sessionMarkdownSource(session.agentId || chatState.agentsSelectedId, session.cwd, chatState.currentAgent?.workspaceDir)
})
const { currentReadingMsgId } = useTTS()

// A2UI action handling
function onA2UIAction(action: any, dataModel: Record<string, any>, surfaceId: string, sourceComponentId: string) {
    handleA2UIAction(action, dataModel, surfaceId, sourceComponentId)
}

// A2UI Action Block 友好展示：纯通用协议（优先读取服务端 action.displayLabel / action.displaySummary，
// 其次通用 context.label / context.value），零具体扩展字段硬编码、零旧数据回退。
function formatA2UIAction(block: any): { label: string; summary: string } {
    const name = block.a2uiEventName || ''
    const payload = block.a2uiPayload || {}
    const context = payload.action?.context || {}

    const resolvedDisplayLabel = resolveLocalizedLabel(payload.action?.displayLabel, locale.value, '')
    const label = resolvedDisplayLabel.trim()
        || name
        || t('chat.a2uiAction')

    const resolvedSummary = resolveLocalizedLabel(payload.action?.displaySummary, locale.value, '')
    if (resolvedSummary.trim()) {
        return { label, summary: resolvedSummary.trim() }
    }
    const sep = locale.value.toLowerCase().startsWith('zh') ? '：' : ': '
    if (typeof context.label === 'string' && context.label.trim()) {
        return { label, summary: `${t('chat.a2uiActionAnswerChoice')}${sep}${context.label.trim()}` }
    }
    if (typeof context.value === 'string' && context.value.trim()) {
        return { label, summary: `${t('chat.a2uiActionAnswerChoice')}${sep}${context.value.trim()}` }
    }
    return { label, summary: '' }
}

// Inline edit: text and media form one isolated draft. No disk deletion.
const isEditing = ref(false)
const editPreparing = ref(false)
const editSubmitting = ref(false)
const editText = ref('')
const editItems = ref<EditDraftItem[]>([])
const editTextareaRef = ref<HTMLTextAreaElement | null>(null)
const editFileInputRef = ref<HTMLInputElement | null>(null)
let editSessionId = ''
let editEntryId = ''
let editIdentity: EditMessageIdentity | null = null
let lastSubmission: { key: string; requestId: string } | null = null
let editGeneration = 0
const allowImages = computed(() => getSessionCapabilities(chatState.currentSession).imageAttachments)
const allowEdit = computed(() => allowMessageRewrite.value && !props.message.blocks.some(b => b.type === 'a2ui-action'))
const editCanSubmit = computed(() => Boolean(editIdentity)
    && canSubmitEdit(editText.value, editItems.value, Boolean(props.isBusy || editSubmitting.value)))
const editHasUploads = computed(() => editItems.value.some(item => item.uploading))

const adjustEditTextareaHeight = () => {
    const el = editTextareaRef.value
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
}

function revokeEditPreview(item: EditDraftItem) {
    if (item.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(item.previewUrl)
}

const resetEdit = () => {
    editGeneration++
    for (const item of editItems.value) revokeEditPreview(item)
    editItems.value = []
    isEditing.value = editPreparing.value = editSubmitting.value = false
    editText.value = ''
    editIdentity = null
    editSessionId = editEntryId = ''
    lastSubmission = null
}

const startEdit = async () => {
    if (editPreparing.value || props.isBusy || !props.message.entryId) return
    const sessionId = chatState.sessionKey
    const entryId = props.message.entryId
    const generation = ++editGeneration
    editSessionId = sessionId
    editPreparing.value = true
    const identity = await chatState.captureEditIdentity(entryId, sessionId)
    if (generation !== editGeneration) return
    editPreparing.value = false
    if (!identity || chatState.sessionKey !== sessionId || props.message.entryId !== entryId) return
    editSessionId = sessionId
    editEntryId = entryId
    editIdentity = identity
    lastSubmission = null

    const rawText = props.message.blocks.filter(b => b.type === 'text').map(b => b.text || '').join('\n')
    const parsed = extractAttachmentsFromText(rawText)
    editText.value = parsed.text
    editItems.value = [
        ...props.message.blocks.filter(b => b.type === 'image').map((block): EditDraftItem => ({
            id: createRuntimeId('edit-media'),
            kind: 'image',
            name: block.source?.name ?? block.source?.rawUrl?.split('/').pop() ?? t('chat.editImage'),
            url: block.source?.rawUrl,
            mimeType: block.source?.media_type,
            previewUrl: resolveDisplayImageSrc(block.source) || undefined,
        })),
        ...parsed.attachments.map((att): EditDraftItem => ({
            id: createRuntimeId('edit-media'),
            kind: 'attachment',
            name: att.name,
            url: att.url,
            marker: att,
        })),
    ]
    isEditing.value = true
    await nextTick()
    adjustEditTextareaHeight()
    editTextareaRef.value?.focus({ preventScroll: true })
    editTextareaRef.value?.scrollIntoView({ block: 'nearest' })
}

const cancelEdit = () => {
    if (!editSubmitting.value) resetEdit()
}

const removeEditAttachment = (id: string) => {
    if (editSubmitting.value) return
    const item = editItems.value.find(item => item.id === id)
    if (item) revokeEditPreview(item)
    editItems.value = editItems.value.filter(item => item.id !== id)
}

async function addEditAttachment(file: File) {
    if (!isEditing.value || editSubmitting.value || props.isBusy) return
    if (file.size > MAX_ATTACHMENT_BYTES) {
        useToast().error(t('chat.attachmentTooLarge'))
        return
    }
    const mimeType = file.type || 'application/octet-stream'
    const image = isSendableImageAttachment(file.name, mimeType, file.size)
    if (image && !allowImages.value) {
        useToast().warning(t('chat.imageAttachmentRejected'))
        return
    }
    const id = createRuntimeId('edit-media')
    const generation = editGeneration
    const sessionId = editSessionId
    const previewUrl = image ? URL.createObjectURL(file) : undefined
    editItems.value.push({ id, kind: image ? 'image' : 'attachment', name: file.name || 'attachment', previewUrl, uploading: true })
    const currentItem = () => generation === editGeneration && sessionId === editSessionId
        ? editItems.value.find(item => item.id === id) : undefined
    try {
        const saved = await uploadSessionAttachment(sessionId, file, true)
        const item = currentItem()
        // A removed or cancelled draft has already revoked the blob; the upload
        // may finish on disk, but must never reinsert a reference.
        if (!item) return
        Object.assign(item, {
            name: saved.name, url: saved.url, mimeType: saved.mimeType || mimeType, uploading: false,
            ...(image ? {} : { marker: { name: saved.name, url: saved.url, absPath: saved.path, sizeText: formatAttachmentSize(saved.size) } }),
        })
    } catch (error) {
        const item = currentItem()
        if (!item) return
        revokeEditPreview(item)
        item.previewUrl = undefined
        item.uploading = false
        item.failed = true
        useToast().error(error instanceof Error ? error.message : t('chat.attachmentUploadFailed', { name: file.name }))
    }
}

const handleEditFileChange = (event: Event) => {
    const input = event.target as HTMLInputElement
    for (const file of Array.from(input.files ?? [])) void addEditAttachment(file)
    input.value = ''
}

const handleEditPaste = (event: ClipboardEvent) => {
    const files = extractClipboardFiles(event.clipboardData)
    if (!files.length) return
    event.preventDefault()
    for (const file of files) void addEditAttachment(file)
}

function openEditAttachment(item: EditDraftItem) {
    if (item.kind === 'image' && item.previewUrl && !item.brokenPreview) {
        openLightbox(item.previewUrl)
    } else if (item.marker && !item.failed && !item.uploading) {
        void openSessionAttachment(item.marker)
    }
}

const submitEdit = () => {
    if (!editCanSubmit.value || !editIdentity || !editEntryId) return
    const media = buildEditMedia(editItems.value)
    const key = JSON.stringify([editText.value, media, editIdentity])
    if (lastSubmission?.key !== key) lastSubmission = { key, requestId: createRuntimeId('edit') }
    const submission: EditMessageSubmission = {
        sessionId: editSessionId,
        request: { ...editIdentity, entryId: editEntryId, newText: editText.value, media, requestId: lastSubmission.requestId },
        optimisticContent: buildOptimisticEditContent(editText.value, editItems.value),
    }
    const generation = editGeneration
    editSubmitting.value = true
    emit('edit', props.message, submission, accepted => {
        if (generation !== editGeneration) return
        editSubmitting.value = false
        if (accepted) resetEdit()
    })
}

const handleEditKeydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
        event.preventDefault()
        cancelEdit()
    } else if (isSendShortcut(event, 'ctrl-enter')) {
        event.preventDefault()
        submitEdit()
    }
}

watch(() => chatState.sessionKey, sessionId => {
    if ((isEditing.value || editPreparing.value) && sessionId !== editSessionId) resetEdit()
})
onBeforeUnmount(resetEdit)

// Helper functions
const formatTime = (timestamp?: number): string => {
    if (!timestamp) return ''
    const date = new Date(timestamp)
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

const isAvatarUrl = (avatar: string | null | undefined): boolean => {
    if (!avatar) return false
    return avatar.startsWith('http') || avatar.startsWith('data:') || avatar.startsWith('/')
}

// 当前 Agent 信息直接从 chatState 获取，无需额外 watch 和查询
/** 图片首次加载完成时记录自然尺寸（尺寸缓存），供后续渲染 aspect-ratio 预留空间
 *  （虚拟列表行重挂载时 <img> 全新 DOM，不预留会从 0 高度重新长高，行高跳变） */
const onBubbleImageLoad = (e: Event) => {
    const img = e.target as HTMLImageElement
    if (!img?.naturalWidth) return
    recordImageElementDimensions(img)
    // 同 src 被复用但内容重生成（自然尺寸变化）：用新比率即时修正 inline 预留
    //（:style 绑定无渲染不会重求值，变形会一直持续到下次重渲染）
    const fresh = reservedImageStyle(img.currentSrc || img.src)
    img.style.aspectRatio = fresh ? fresh.aspectRatio : ''
}

const currentAgent = computed(() => chatState.currentAgent)
const assistantName = computed(() => props.agentName || currentAgent.value?.name || 'Assistant')
const assistantAvatar = computed(() => {
    if (props.readonly) return null
    const avatar = currentAgent.value?.avatar
    return isAvatarUrl(avatar) ? avatar : null
})

// Parse user message blocks to extract attachment markers and image blocks
const userParsedBlocks = computed(() => {
    if (props.message.role !== 'user') return props.message.blocks || []
    if (!props.message.blocks) return []

    const result = [] as any[]

    for (const block of props.message.blocks) {
        if (block.type === 'text' && block.text) {
            const extracted = extractAttachmentsFromText(block.text)
            if (extracted.text) {
                result.push({ type: 'text', text: extracted.text })
            }
            for (const att of extracted.attachments) {
                result.push({
                    type: 'attachment',
                    fileName: att.name,
                    sizeText: att.sizeText,
                    absPath: att.absPath,
                    url: att.url,
                })
            }
        }
        // Handle URL image blocks
        else if (block.type === 'image') {
            const src = resolveDisplayImageSrc(block.source)
            if (src) {
                result.push({
                    type: 'image',
                    src,
                })
            }
        }
        else {
            result.push(block)
        }
    }

    return result
})

const userImages = computed(() => {
    return userParsedBlocks.value.filter(b => b.type === 'image')
})

const userAttachments = computed(() => {
    return userParsedBlocks.value.filter(b => b.type === 'attachment')
})

const downloadUploadedAttachment = (att: { fileName: string; absPath: string }) =>
    downloadSessionAttachment({ name: att.fileName, absPath: att.absPath })

const openUploadedAttachment = (att: { fileName: string; sizeText?: string; absPath: string; url: string }) =>
    openSessionAttachment({ name: att.fileName, sizeText: att.sizeText, absPath: att.absPath, url: att.url })

// 助手侧显示块：DisplayBlock + gallery 分组产物（连续 image 合并，不在 DisplayBlock 联合内）
type AssistantDisplayBlock = DisplayMessage['blocks'][number] | { type: 'image_gallery', images: DisplayMessage['blocks'][number][] }

// Parse assistant message blocks to group consecutive images
const assistantParsedBlocks = computed<AssistantDisplayBlock[]>(() => {
    if (props.message.role === 'user') return []
    const blocks = props.message.blocks || []
    const result: AssistantDisplayBlock[] = []
    let currentGallery: { type: 'image_gallery', images: DisplayMessage['blocks'][number][] } | null = null

    for (const block of blocks) {
        if (block.type === 'image') {
            if (!currentGallery) {
                currentGallery = { type: 'image_gallery', images: [] }
                result.push(currentGallery)
            }
            currentGallery.images.push(block)
        } else {
            currentGallery = null
            result.push(block)
        }
    }
    return result
})

const { openLightbox, downloadImage } = useMediaPreview()

// 助手侧块稳定键：流式期间 blocks 每帧重建（新对象引用），索引键在中段插入块时
// 会平移导致状态子组件（ThinkingBlock 展开/ToolInvocation 开合）丢失状态，
// 故用纯数据推导的稳定键（详见 utils/blockKeys.ts）。computed 缓存，仅 blocks 变化时重算。
const assistantBlockKeys = computed(() => computeBlockKeys(assistantParsedBlocks.value))

// 预索引当前消息中出现的 ext-block 视图条目，避免模板内对同一 customType 双次线性查找
const extBlockViewMap = computed(() => {
    const map = new Map<string, ExtensionUiManifestEntry>()
    for (const block of assistantParsedBlocks.value) {
        if (block.type === 'ext-block' && block.extCustomType && !map.has(block.extCustomType)) {
            const view = findMessageBlockView(block.extCustomType)
            if (view) map.set(block.extCustomType, view)
        }
    }
    return map
})
</script>

<template>
    <!-- 系统通知行（role === 'system'，如「回合已中止」等居中轻量胶囊） -->
    <div v-if="message.role === 'system'" class="flex justify-center my-2">
        <div class="badge badge-ghost text-xs text-base-content/60 py-2.5 px-3 gap-1.5 h-auto whitespace-normal text-center">
            <template v-for="(block, bIndex) in message.blocks" :key="'sys-' + bIndex">
                <span>{{ block.text }}</span>
            </template>
        </div>
    </div>
    <div v-else class="chat group" :data-editing="isEditing ? '' : undefined" :class="[message.role === 'user' ? 'chat-end' : 'chat-start', { 'bubble-flash': flash }]">
        <!-- Avatar -->
        <div class="chat-image avatar hidden md:block">
            <div class="w-10 rounded-full bg-base-300 flex items-center justify-center overflow-hidden">
                <template v-if="message.sender?.avatar">
                    <img v-if="isAvatarUrl(message.sender.avatar)" :src="message.sender.avatar" class="w-full h-full object-cover" />
                    <span v-else class="text-lg">{{ message.sender.avatar }}</span>
                </template>
                <template v-else-if="message.role === 'user'">
                    <span class="text-lg">👤</span>
                </template>
                <template v-else>
                    <img v-if="isAvatarUrl(assistantAvatar)" :src="assistantAvatar || undefined"
                        class="w-full h-full object-cover" />
                    <span v-else-if="assistantAvatar" class="text-lg">{{ assistantAvatar }}</span>
                    <span v-else class="text-lg">🤖</span>
                </template>
            </div>
        </div>
        <!-- Header：优先通用 sender.name，否则常规 user/assistant 名 -->
        <div class="chat-header opacity-70 text-xs mb-1">
            {{ message.sender?.name ?? (message.role === 'user' ? $t('chat.you') : assistantName) }}
            <!-- steer / follow-up 排队中徽标：回显命中后随气泡转正一起消失 -->
            <span v-if="message.pending"
                class="badge badge-ghost badge-xs ml-1 font-normal text-base-content/60 border-dashed border-base-content/20">
                {{ message.pending === 'follow' ? $t('chat.pendingQueue.followBadge') : $t('chat.pendingQueue.steerBadge') }}
            </span>
            <time v-if="message.timestamp" class="ml-1">{{ formatTime(message.timestamp) }}</time>
        </div>

        <!-- User Message Bubble -->
        <!-- pending（排队中）气泡：半透明标识未落盘状态，转正后恢复 -->
        <div v-if="message.role === 'user'"
            class="max-w-full md:max-w-[90%] chat-bubble user-chat-bubble bg-primary/10 text-base-content dark:bg-primary dark:text-primary-content dark:px-3.5 relative transition-opacity duration-200 px-2"
            :class="message.pending ? 'opacity-70' : ''">
            <div class="whitespace-normal flex flex-col gap-2  ">
                <!-- Keep the edit draft in normal flow, independent of the old bubble. -->
                <div v-if="isEditing" class="w-[min(32rem,68vw)] max-w-full min-w-0 flex flex-col gap-2"
                    @keydown="handleEditKeydown" data-testid="message-edit-draft">
                    <textarea ref="editTextareaRef" v-model="editText" rows="1" :disabled="editSubmitting"
                        :aria-label="$t('chat.editText')"
                        class="textarea textarea-bordered w-full bg-base-200 text-base-content text-sm resize-none min-h-[80px] max-h-[60vh] overflow-y-auto"
                        @input="adjustEditTextareaHeight" @paste="handleEditPaste" />
                    <div v-if="editItems.length" class="flex flex-wrap gap-2 min-w-0">
                        <div v-for="item in editItems" :key="item.id" data-testid="edit-media-item"
                            :data-media-kind="item.kind"
                            class="relative max-w-full rounded-lg border border-base-300 bg-base-200 text-base-content min-w-0">
                            <button v-if="item.kind === 'image'" type="button"
                                :disabled="!item.previewUrl || item.brokenPreview"
                                class="w-20 h-20 rounded-lg overflow-hidden flex items-center justify-center"
                                :aria-label="item.name" @click="openEditAttachment(item)">
                                <img v-if="item.previewUrl && !item.brokenPreview" :src="item.previewUrl"
                                    class="h-full w-full object-cover" :alt="item.name" @error="item.brokenPreview = true" />
                                <span v-else class="text-xs text-center px-1 opacity-70">
                                    <PhotoIcon class="w-6 h-6 mx-auto" />
                                    {{ $t('chat.editImageUnavailable') }}
                                </span>
                            </button>
                            <button v-else type="button" :disabled="item.uploading || item.failed || !item.marker"
                                class="flex gap-2 items-center p-2 pr-8 max-w-full min-w-0 text-left"
                                @click="openEditAttachment(item)">
                                <DocumentIcon class="w-7 h-7 shrink-0" />
                                <span class="flex flex-col min-w-0">
                                    <span class="text-xs truncate max-w-[9rem]" :title="item.name">{{ item.name }}</span>
                                    <span v-if="item.marker" class="text-xs opacity-60">{{ item.marker.sizeText }}</span>
                                </span>
                            </button>
                            <span v-if="item.uploading"
                                class="absolute inset-0 flex justify-center items-center rounded-lg bg-base-200/70"
                                :title="$t('chat.attachmentUploading')">
                                <span class="loading loading-spinner loading-sm" />
                            </span>
                            <span v-else-if="item.failed" class="block text-xs text-error px-1">{{ $t('chat.editUploadFailed') }}</span>
                            <button type="button" :disabled="editSubmitting"
                                :aria-label="$t('chat.editRemoveAttachment', { name: item.name })"
                                class="absolute right-0 top-0 btn btn-xs btn-circle bg-base-100 text-base-content border-base-300 z-10"
                                @click.stop="removeEditAttachment(item.id)">
                                <XMarkIcon class="w-4 h-4" />
                            </button>
                        </div>
                    </div>
                    <input ref="editFileInputRef" type="file" multiple class="hidden" @change="handleEditFileChange"
                        data-testid="edit-file-input" />
                    <div class="flex flex-wrap items-center gap-2">
                        <button type="button" class="btn btn-sm btn-ghost text-current"
                            :disabled="editSubmitting || isBusy" @click="editFileInputRef?.click()"
                            data-testid="edit-add-attachment">
                            <PaperClipIcon class="h-4 w-4" /> {{ $t('chat.editAddAttachment') }}
                        </button>
                        <span v-if="editHasUploads" class="text-xs opacity-70">{{ $t('chat.attachmentUploading') }}</span>
                    </div>
                </div>
                <div v-else>
                    <!-- Text blocks first -->
                    <template v-for="(block, bIndex) in userParsedBlocks" :key="'text-' + bIndex">
                        <MarkdownRenderer v-if="block.type === 'text'" :content="block.text || ''" :file-source="markdownSource" />

                        <!-- A2UI Action Block（用户对交互面板的操作记录） -->
                        <div v-else-if="block.type === 'a2ui-action'" class="my-1 min-w-[240px] max-w-sm">
                            <div
                                class="collapse collapse-arrow border border-base-content/10 bg-base-200/50 dark:bg-base-200 dark:text-base-content dark:border-base-300 shadow-sm rounded-lg">
                                <input type="checkbox" />
                                <div class="collapse-title p-2 min-h-0 flex items-center gap-2">
                                    <span class="text-lg opacity-80">⚡</span>
                                    <div class="flex flex-col flex-1 min-w-0 pr-2 gap-0.5">
                                        <span class="text-sm font-medium text-base-content/90 truncate">{{
                                            formatA2UIAction(block).label }}</span>
                                        <span v-if="formatA2UIAction(block).summary"
                                            class="text-xs text-base-content/60 truncate">{{
                                            formatA2UIAction(block).summary }}</span>
                                    </div>
                                </div>
                                <div class="collapse-content p-0 pb-2 px-3 cursor-text">
                                    <div
                                        class="text-[10px] font-semibold text-base-content/40 uppercase tracking-wider mb-1 mt-1">
                                        {{ $t('chat.a2uiActionRaw') }}</div>
                                    <pre
                                        class="text-[11px] leading-tight bg-base-300/50 p-2 rounded overflow-x-auto text-base-content/60 whitespace-pre-wrap max-h-60 overflow-y-auto">{{ JSON.stringify(block.a2uiPayload, null, 2) }}</pre>
                                </div>
                            </div>
                        </div>
                    </template>

                    <!-- Uploaded attachment cards (new session attachments contract) -->
                    <div v-if="userAttachments.length > 0" class="flex flex-wrap gap-2 mt-1">
                        <template v-for="(att, bIndex) in userAttachments" :key="'att-' + bIndex">
                            <div @click="openUploadedAttachment(att)"
                                class="group/att flex items-center gap-2 px-3 py-2 rounded-lg border border-base-content/30 dark:border-primary-content/30 bg-white/10 cursor-pointer hover:border-base-content/50 dark:hover:border-primary-content/50 hover:bg-white/20 transition-all duration-200">
                                <div class="w-8 h-8 rounded bg-white/20 flex items-center justify-center flex-shrink-0">
                                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"
                                        stroke-width="1.5" stroke="currentColor" class="w-5 h-5 opacity-80">
                                        <path stroke-linecap="round" stroke-linejoin="round"
                                            d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" />
                                    </svg>
                                </div>
                                <div class="flex-1 min-w-0 max-w-[160px]">
                                    <div class="text-xs font-medium truncate" :title="att.fileName">{{ att.fileName }}</div>
                                    <div class="text-xs opacity-60 truncate">{{ att.sizeText }} · {{ $t('chat.clickToOpenOrDownload') }}</div>
                                </div>
                                <button type="button" @click.stop="downloadUploadedAttachment(att)"
                                    class="btn btn-ghost btn-xs btn-circle shrink-0 opacity-70 hover:opacity-100"
                                    :title="$t('chat.downloadMedia')">
                                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2"
                                        stroke="currentColor" class="w-3.5 h-3.5">
                                        <path stroke-linecap="round" stroke-linejoin="round"
                                            d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
                                    </svg>
                                </button>
                            </div>
                        </template>
                    </div>

                    <!-- Image attachments section -->
                    <div v-if="userImages.length > 0" class="grid gap-2 mt-1 w-fit" :class="{
                        'grid-cols-1': userImages.length === 1,
                        'grid-cols-2 max-w-[240px] sm:max-w-[320px]': userImages.length === 2 || userImages.length === 4,
                        'grid-cols-3 max-w-[360px] sm:max-w-[480px]': userImages.length === 3 || userImages.length > 4
                    }">
                        <div v-for="(imgBlock, bIndex) in userImages" :key="'img-' + bIndex"
                            @click="openLightbox(imgBlock.src)"
                            class="group/att relative rounded-lg overflow-hidden border border-white/20 bg-black/20 cursor-pointer hover:border-white/40 transition-all duration-200"
                            :class="userImages.length > 1 ? 'aspect-square' : ''">
                            <img :src="imgBlock.src" class="w-full h-full"
                                :class="userImages.length === 1 ? 'max-w-full max-h-[300px] object-contain bg-white/10 flex-none' : 'object-cover'"
                                :style="reservedImageStyle(imgBlock.src)" @load="onBubbleImageLoad" />
                            <!-- Hover overlay -->
                            <div
                                class="absolute inset-0 bg-black/0 group-hover/att:bg-black/20 transition-all duration-200 flex items-center justify-center pointer-events-none">
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2"
                                    stroke="currentColor"
                                    class="w-6 h-6 text-white opacity-0 group-hover/att:opacity-100 transition-opacity duration-200">
                                    <path stroke-linecap="round" stroke-linejoin="round"
                                        d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607zM10.5 7.5v6m3-3h-6" />
                                </svg>
                            </div>
                            <!-- Download Button -->
                            <button @click.stop="downloadImage(imgBlock.src)"
                                class="absolute top-2 right-2 p-1.5 rounded-full bg-black/40 text-white border border-white/20 hover:bg-black/60 md:opacity-0 group-hover/att:opacity-100 transition-opacity z-10"
                                :title="$t('chat.downloadImage')">
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2"
                                    stroke="currentColor" class="w-4 h-4">
                                    <path stroke-linecap="round" stroke-linejoin="round"
                                        d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
                                </svg>
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
        <!-- User Actions (Hover) -->
        <div v-if="message.role === 'user'"
            class="chat-footer  transition-all duration-200 mt-1 flex items-center gap-1">
            <!-- Edit mode: show cancel & update -->
            <template v-if="isEditing">
                <button @click="cancelEdit" :disabled="editSubmitting" class="btn btn-ghost btn-sm text-base-content/60">
                    {{ $t('common.cancel') }}
                </button>
                <button @click="submitEdit" :disabled="!editCanSubmit" class="btn btn-sm btn-primary" data-testid="edit-submit">
                    <span v-if="editSubmitting" class="loading loading-spinner loading-xs" />
                    {{ $t('chat.editUpdate') }}
                </button>
            </template>
            <!-- Normal mode: show action buttons -->
            <template v-else>
                <button @click="emit('copy', message)"
                    class="btn btn-ghost btn-sm btn-circle text-base-content/60 hover:text-primary hover:bg-base-300"
                    :title="$t('common.copy')">
                    <ClipboardIcon class="h-4 w-4" />
                </button>
                <button v-if="!isBusy && message.entryId && allowEdit" @click="startEdit" :disabled="editPreparing"
                    class="btn btn-ghost btn-sm btn-circle text-base-content/60 hover:text-info hover:bg-info/10"
                    :title="$t('common.edit')">
                    <PencilSquareIcon class="h-4 w-4" />
                </button>
                <button v-if="!isLoading && message.entryId && allowBranching" @click="emit('fork', message)"
                    :disabled="chatState.isForkingEntry(message.lastEntryId ?? message.entryId)"
                    class="btn btn-ghost btn-sm btn-circle text-base-content/60 hover:text-secondary hover:bg-secondary/10 disabled:opacity-40 disabled:cursor-not-allowed"
                    :title="$t('chat.fork')">
                    <span v-if="chatState.isForkingEntry(message.lastEntryId ?? message.entryId)" class="loading loading-spinner h-4 w-4"></span>
                    <!-- git-fork 图标（heroicons 无对应图标，用 lucide git-fork 路径内联） -->
                    <svg v-else xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                        stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4">
                        <circle cx="12" cy="18" r="3" />
                        <circle cx="6" cy="6" r="3" />
                        <circle cx="18" cy="6" r="3" />
                        <path d="M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9" />
                        <path d="M12 12v3" />
                    </svg>
                </button>
                <button v-if="!isBusy && message.entryId && allowMessageRewrite" @click="emit('retry', message)"
                    class="btn btn-ghost btn-sm btn-circle text-base-content/60 hover:text-warning hover:bg-warning/10"
                    :title="$t('chat.retry')">
                    <ArrowPathIcon class="h-4 w-4" />
                </button>

                <!-- Branch Navigation（user 气泡锚点）：分支尾部没有已渲染 assistant 回复时
                     （停止产生的空 aborted 回复按设计零渲染、回复被删光），及分支被续写后
                     分叉点 user 消息不再是最末项时，user 消息是该分支唯一必现的导航锚点；
                     缺了这里，切到该分支（第一页）后无任何导航/操作，成为死胡同。
                     isBranchTail 门控避免与同回合 assistant 气泡的导航重复渲染同一个 n/n；
                     !isBusy 与 assistant 侧一致：run 期间两侧导航整体不渲染 -->
                <div v-if="!isBusy && allowBranching && isBranchTail && branchInfo && branchInfo.siblings.length > 1" class="flex items-center gap-0.5 ml-1">
                    <button @click="emit('navigate-branch', message, 'prev')" :aria-label="$t('chat.previousBranch')"
                        class="btn btn-ghost btn-xs btn-circle text-base-content/60 hover:text-primary hover:bg-base-300">
                        <ChevronLeftIcon class="h-3.5 w-3.5" />
                    </button>
                    <span class="text-xs text-base-content/50 min-w-[2rem] text-center select-none">
                        {{ branchInfo.currentIndex + 1 }}/{{ branchInfo.siblings.length }}
                    </span>
                    <button @click="emit('navigate-branch', message, 'next')" :aria-label="$t('chat.nextBranch')"
                        class="btn btn-ghost btn-xs btn-circle text-base-content/60 hover:text-primary hover:bg-base-300">
                        <ChevronRightIcon class="h-3.5 w-3.5" />
                    </button>
                </div>
            </template>
        </div>

        <!-- Assistant Message Bubble -->
        <!-- 桌面暗色模式对齐参考配色：#2a2a2a 气泡底色；窄屏/移动端保持透明铺满宽度 -->
        <div v-else class="max-w-full md:max-w-[90%] w-full relative chat-bubble" :class="hiddenAssistantBubbleBg ? 'pt-2 px-0 bg-transparent' : 'px-2 dark:bg-[var(--app-assistant-bubble)] dark:px-3.5 dark:py-2.5'">
            <div class="whitespace-normal flex flex-col gap-2 ">
                <!-- Loading indicator if empty or just waiting -->
                <div v-if="isLoading && (!message.blocks.length || (message.blocks.length === 1 && message.blocks[0].type === 'text' && !message.blocks[0].text))"
                    class="loading loading-dots loading-sm opacity-50 "></div>
                <template v-else v-for="(block, bIndex) in assistantParsedBlocks" :key="assistantBlockKeys[bIndex]">
                    <MarkdownRenderer v-if="block.type === 'text'" :content="block.text || ``" :streaming="block.streaming === true" :file-source="markdownSource" />
                    <ToolInvocationHost v-else-if="block.type === 'tool'" :toolName="block.toolName || 'Unknown Tool'"
                        :args="block.toolArgs || {}" :result="block.toolResult" :state="block.toolState"
                        :errorMessage="block.toolError" :details="block.toolDetails" />
                    <!-- A2UI 组件渲染 -->
                    <!-- a2uiSurfaceId 非空由 v-else-if 守卫保证，但守卫收窄无法穿透进事件闭包，需非空断言 -->
                    <A2UIRenderer v-else-if="block.type === 'a2ui' && block.a2uiComponents && block.a2uiSurfaceId"
                        :components="block.a2uiComponents"
                        :data-model="getSurface(block.a2uiSurfaceId)?.dataModel || {}" :root-ids="block.a2uiRootIds"
                        :disabled="!isLastMessage" class="my-2"
                        @action="(action: any, dm: any, sourceId: string) => onA2UIAction(action, dm, block.a2uiSurfaceId!, sourceId)" />
                    <!-- A2UI 加载中（流式接收，标签未闭合） -->
                    <div v-else-if="block.type === 'a2ui_loading'" class="my-2">
                        <div class="collapse collapse-arrow border border-base-300 bg-base-100 rounded-box">
                            <input type="checkbox" />
                            <div class="collapse-title text-sm font-medium opacity-70 flex items-center gap-2">
                                <span class="loading loading-spinner loading-xs"></span>
                                {{ $t('chat.a2ui_loading') }}
                            </div>
                            <div class="collapse-content">
                                <div
                                    class="opacity-50 text-xs font-mono border-t border-base-300 pt-2 mt-2 whitespace-pre-wrap break-all max-h-40 overflow-auto">
                                    {{ block.text }}</div>
                            </div>
                        </div>
                    </div>
                    <template v-else-if="block.type === 'image_gallery'">
                    <!-- 内层 v-if 是 vue-tsc 类型收窄需要的显式守卫（可选链表达 images 可能不存在，
                         但进入此分支时必为 gallery 形状）；直接用 block.images 会报 TS2339 -->
                    <div v-if="'images' in block" class="grid gap-2 my-1 w-fit" :class="{
                        'grid-cols-1': block.images.length === 1,
                        'grid-cols-2 max-w-[240px] sm:max-w-[320px]': block.images.length === 2 || block.images.length === 4,
                        'grid-cols-3 max-w-[360px] sm:max-w-[480px]': block.images.length === 3 || block.images.length > 4
                    }">
                        <div v-for="(imgBlock, i) in block.images" :key="i"
                            class="rounded-lg overflow-hidden border border-base-300 cursor-pointer relative group/att"
                            :class="block.images.length > 1 ? 'aspect-square' : ''"
                            @click="openLightbox(resolveDisplayImageSrc(imgBlock.source))">
                            <img :src="resolveDisplayImageSrc(imgBlock.source)" class="w-full h-full"
                                :class="block.images.length === 1 ? 'max-w-full max-h-[300px] object-contain flex-none' : 'object-cover'"
                                :style="reservedImageStyle(resolveDisplayImageSrc(imgBlock.source))" @load="onBubbleImageLoad" />
                            <div
                                class="absolute inset-0 bg-base-content/0 group-hover/att:bg-base-content/10 transition-all duration-200 flex items-center justify-center pointer-events-none">
                            </div>
                            <!-- Download Button -->
                            <button @click.stop="downloadImage(resolveDisplayImageSrc(imgBlock.source))"
                                class="absolute top-2 right-2 p-1.5 rounded-full bg-black/40 text-white border border-white/20 hover:bg-black/60 md:opacity-0 group-hover/att:opacity-100 transition-opacity z-10"
                                :title="$t('chat.downloadImage')">
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2"
                                    stroke="currentColor" class="w-4 h-4">
                                    <path stroke-linecap="round" stroke-linejoin="round"
                                        d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
                                </svg>
                            </button>
                        </div>
                    </div>
                    </template>
                    <!-- 思考块：默认折叠且内容零挂载；streaming（delta 正落在该块上）展开走纯文本直播。
                         数据驱动判定（流内活跃块标记），不依赖「是否最后一个块」位置启发——
                         交错推理/合并气泡 + 排队消息场景下位置启发会误判，增长中的思考被
                         错误送进 markdown 全量重渲热路径 -->
                    <ThinkingBlock v-else-if="block.type === 'thinking'"
                        :text="block.text || ''"
                        :streaming="block.streaming === true"
                        :active="block.active === true" :file-source="markdownSource" />
                    <!-- 瞬态压缩行（伪消息唯一块）：compaction_start → end 窗口内存在，
                         随窗口消失零痕迹 -->
                    <div v-else-if="block.type === 'compacting'" class="flex items-center gap-2 text-sm opacity-70 select-none py-1">
                        <span class="loading loading-dots loading-sm opacity-60"></span>
                        <span>{{ $t('chat.contextCompacting') }}</span>
                    </div>
                    <ExtensionViewHost
                        v-else-if="block.type === 'ext-block' && block.extCustomType && extBlockViewMap.has(block.extCustomType)"
                        :entry="extBlockViewMap.get(block.extCustomType)"
                        :view-props="{ customType: block.extCustomType, data: block.extPayload, entryId: message.entryId, isLastMessage }"
                    />
                    <div v-else-if="block.type === 'unknown'" class="alert alert-warning text-xs p-2 my-1">
                        <svg xmlns="http://www.w3.org/2000/svg" class="stroke-current shrink-0 h-4 w-4" fill="none"
                            viewBox="0 0 24 24">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                                d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                        </svg>
                        <span>Unknown block type: {{ block.text }}</span>
                    </div>
                    <div v-else-if="block.type === 'error'"
                        class="alert alert-error text-xs px-3 py-1 flex items-start gap-2">
                        <svg xmlns="http://www.w3.org/2000/svg" class="stroke-current shrink-0 h-5 w-5 mt-0.5"
                            fill="none" viewBox="0 0 24 24">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                                d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z" />
                        </svg>
                        <div class="flex-1">
                            <div class="font-bold">{{ $t('common.error') }}</div>
                            <div class="break-all">{{ block.error }}</div>
                        </div>
                    </div>
                </template>
            </div>
        </div>
        <!-- Assistant Actions (Fixed) -->
        <div v-if="message.role !== 'user'" class="chat-footer mt-1 flex items-center gap-1">
            <button @click="emit('copy', message)"
                class="btn btn-ghost btn-sm btn-circle text-base-content/60 hover:text-primary hover:bg-base-300"
                :title="$t('common.copy')">
                <ClipboardIcon class="h-4 w-4" />
            </button>
            <button @click="emit('read-aloud', message)"
                class="btn btn-ghost btn-sm btn-circle text-base-content/60 hover:text-primary hover:bg-base-300"
                :class="{ 'bg-success/15 text-success hover:bg-success/25': currentReadingMsgId === message.id }"
                :title="$t('chat.readAloud')">
                <template v-if="currentReadingMsgId === message.id">
                    <StopIcon class="h-4 w-4" />
                </template>
                <template v-else>
                    <SpeakerWaveIcon class="h-4 w-4" />
                </template>
            </button>
            <button v-if="!isLoading && message.entryId && allowBranching" @click="emit('fork', message)"
                :disabled="chatState.isForkingEntry(message.lastEntryId ?? message.entryId)"
                class="btn btn-ghost btn-sm btn-circle text-base-content/60 hover:text-secondary hover:bg-secondary/10 disabled:opacity-40 disabled:cursor-not-allowed"
                :title="$t('chat.fork')">
                <span v-if="chatState.isForkingEntry(message.lastEntryId ?? message.entryId)" class="loading loading-spinner h-4 w-4"></span>
                <!-- git-fork 图标（heroicons 无对应图标，用 lucide git-fork 路径内联） -->
                <svg v-else xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4">
                    <circle cx="12" cy="18" r="3" />
                    <circle cx="6" cy="6" r="3" />
                    <circle cx="18" cy="6" r="3" />
                    <path d="M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9" />
                    <path d="M12 12v3" />
                </svg>
            </button>
            <button v-if="!isBusy && message.entryId && allowMessageRewrite" @click="emit('retry', message)"
                class="btn btn-ghost btn-sm btn-circle text-base-content/60 hover:text-warning hover:bg-warning/10"
                :title="$t('chat.retry')">
                <ArrowPathIcon class="h-4 w-4" />
            </button>

            <!-- Branch Navigation -->
            <!-- busy 期间整块不渲染：运行中切分支会把会话级流状态泄漏到目标分支视图，
                 且服务端会替换在途 agent 的内存上下文导致 run 失踪；隐藏比禁用更简单一致
                 （服务端 409 兑底非 UI 路径） -->
            <div v-if="!isBusy && allowBranching && branchInfo && branchInfo.siblings.length > 1" class="flex items-center gap-0.5 ml-1">
                <button @click="emit('navigate-branch', message, 'prev')" :aria-label="$t('chat.previousBranch')"
                    class="btn btn-ghost btn-xs btn-circle text-base-content/60 hover:text-primary hover:bg-base-300">
                    <ChevronLeftIcon class="h-3.5 w-3.5" />
                </button>
                <span class="text-xs text-base-content/50 min-w-[2rem] text-center select-none">
                    {{ branchInfo.currentIndex + 1 }}/{{ branchInfo.siblings.length }}
                </span>
                <button @click="emit('navigate-branch', message, 'next')" :aria-label="$t('chat.nextBranch')"
                    class="btn btn-ghost btn-xs btn-circle text-base-content/60 hover:text-primary hover:bg-base-300">
                    <ChevronRightIcon class="h-3.5 w-3.5" />
                </button>
            </div>
        </div>
    </div>


</template>

<style scoped>

/* 跳转定位闪光：外圈光晕淡出，one-shot 动画（class 移除后重加可重放） */
.bubble-flash {
    animation: bubble-flash 900ms ease-out;
}

@keyframes bubble-flash {
    0% {
        /* daisyUI 5 主题变量是 --color-primary（旧版 --p 已不存在） */
        filter: drop-shadow(0 0 6px color-mix(in oklab, var(--color-primary) 55%, transparent));
    }
    100% {
        filter: drop-shadow(0 0 0 transparent);
    }
}

@media (max-width: 768px) {
    .chat {
        column-gap: 0 !important;
    }

    .chat-bubble::before {
        display: none !important;
    }
}
</style>
