/**
 * 聊天域共享纯类型定义（零内部运行时依赖）
 */


// ==================== 模型协议 ====================

// https://github.com/earendil-works/pi/blob/main/packages/ai/src/types.ts
// https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md
export type KnownApi =
    | 'openai-completions'
    | 'mistral-conversations'
    | 'openai-responses'
    | 'azure-openai-responses'
    | 'openai-codex-responses'
    | 'anthropic-messages'
    | 'bedrock-converse-stream'
    | 'google-generative-ai'
    | 'google-vertex'
    | 'google-interactions'
    | 'pi-messages'

// ==================== 附件与排队 ====================

export interface EditMessageIdentity {
    expectedBranchId: number
    expectedTipId: string | null
}

/** Exact replacement of both media channels; display metadata stays local. */
export interface EditMessageMedia {
    images: Array<{ url: string }>
    attachments: Array<{ url: string; name: string }>
}

export interface EditMessageRequest extends EditMessageIdentity {
    entryId: string
    requestId: string
    newText: string
    media: EditMessageMedia
}

export interface EditMessageSubmission {
    sessionId: string
    request: EditMessageRequest
    optimisticContent: UserMessageContent
}

export type UserMessageContent = string | Array<{ type: 'text'; text: string } | (PromptImageBlock & { data: '' })>

export interface PromptImageBlock {
    type: 'image'
    url: string
    mimeType: string
}

export type PendingSendMode = 'follow' | 'steer'

// ==================== 通用 Messaging（默认 false 会话能力） ====================
// 与普通 steer/follow-up 队列完全分离：服务端以 requestId 为唯一幂等键，
// 客户端乐观气泡、快照对账、重试全部按 requestId 精确匹配，绝不按文本匹配。
// 线协议复用现有 GET /api/chat/:sessionId/messages（可选 messaging 快照）与
// POST /api/chat/:sessionId/messages（与 /chat 同口径媒体校验），不新增 WS/SSE。

/** 服务端 pending 快照图片引用 */
export interface MessagingImageRef {
    url: string
    mimeType: string
}

/** 服务端 pending 快照附件引用（与 POST /chat 的 attachments 同口径） */
export interface MessagingAttachmentRef {
    url: string
    name: string
    size: number
}

/** POST /api/chat/:sessionId/messages 请求体（与 /chat 共用媒体校验；identity 由宿主计算，客户端不传） */
export interface MessagingPostBody {
    requestId: string
    retryOf?: string
    prompt: string
    images?: PromptImageBlock[]
    attachments?: Array<{ name: string; url: string; mimeType?: string; size?: number }>
}

export type MessagingReceiptStatus = 'pending' | 'delivered' | 'unsent' | 'cancelled'

/** POST 回执（标准 reply 信封 payload） */
export interface MessagingReceipt {
    requestId: string
    status: MessagingReceiptStatus
    entryId?: string
    withdrawn?: true
}

/** GET /messages 的 messaging.pending 条目（text 原文，媒体独立） */
export interface MessagingSnapshotPendingItem {
    requestId: string
    text: string
    timestamp: number
    images?: MessagingImageRef[]
    attachments?: MessagingAttachmentRef[]
    status: 'pending' | 'unsent'
}

/** GET /messages 的 messaging.delivered 条目（requestId → entryId 精确对账） */
export interface MessagingSnapshotDeliveredItem {
    requestId: string
    entryId: string
    timestamp: number
}

/** GET /messages 的可选 messaging 快照（仅 messaging 会话） */
export interface MessagingSnapshot {
    revision: number
    pending: MessagingSnapshotPendingItem[]
    delivered: MessagingSnapshotDeliveredItem[]
    cancelled: string[]
    withdrawn: string[]
}

export type MessagingItemStatus = 'pending' | 'unsent' | 'delivered' | 'failed' | 'cancelled'

/**
 * 客户端 messaging 展示条目：服务端 pending/unsent 与本地乐观/失败统一按 requestId 对账。
 * 只保留一份当前待显示 items[]（含尚未确认的本地 posting/failed），不长期保存
 * server/local/delivered 三份状态。
 */
export interface MessagingQueueItem {
    requestId: string
    /** 展示文本（原文 + 附件标记行，供气泡复用渲染） */
    text: string
    prompt?: string
    timestamp: number
    images?: PromptImageBlock[]
    attachments?: MessagingAttachmentRef[]
    status: MessagingItemStatus
    entryId?: string
    /** 本地乐观条目（尚未被快照确认）；快照确认后为 false */
    local?: boolean
    /** 失败原因（status === 'failed'） */
    error?: string
    /** 本地 POST 请求体（重试复用同一 requestId 与内容；服务端条目无此字段） */
    requestBody?: MessagingPostBody
    /** Hide after explicit withdrawal while waiting for the authoritative receipt. */
    withdrawn?: true
}

/** 单会话 messaging 队列状态（与 pendingQueue 完全分离，绝不按文本匹配） */
export interface MessagingQueueState {
    /** 服务端权威快照版本号（0 = 尚未收到快照；单调递增门禁） */
    revision: number
    /** 当前待显示条目（服务端已确认项 + 未被接收的在途/失败本地项） */
    items: MessagingQueueItem[]
}

export interface PendingItem {
    /** 服务端排队账本签发的 entryId（删除/对账的唯一凭据） */
    id: string
    /** 原始文本（可能含服务端追加的附件标记行；展示时经 extractAttachmentsFromText 拆分） */
    text: string
    /** 附带图片数量（服务端 queue_state 轻量广播字段，非零时携带） */
    imageCount?: number
    /** 图片引用块（来自服务端 imageUrls 或本机入队副本，供缩略图渲染） */
    images?: PromptImageBlock[]
    mode: PendingSendMode
    /** 本地展示用时间戳（快照下发时不携带，落地时取当下） */
    timestamp: number
    /** 来源标记（服务端 queue_state 广播）：extension = 扩展注入的受保护回执 */
    source?: 'user' | 'extension'
    /** 扩展回执可读预览文案（由服务端 InputEntry.data.queuePreview 透传） */
    queuePreview?: string
}

// ==================== 会话与原始消息 ====================

export interface SessionTreeEntry {
    id: string
    parentId: string | null
    type: string
    role?: string
    timestamp?: string
    preview?: string
    [key: string]: any
}

export interface ChatMessage {
    id?: string
    role: 'user' | 'assistant' | 'system' | 'toolResult'
    sender?: { key?: string; name: string; avatar?: string }
    content: any
    timestamp?: number
    model?: string
    provider?: string
    api?: KnownApi | (string & {})
    stopReason?: string
    errorMessage?: string
    toolCallId?: string
    isError?: boolean
    details?: any
    entryId?: string
    parentEntryId?: string | null
    toolName?: string // 历史 /messages 与流式 tool_execution_end 的 toolResult 均携带（tasklist 提取器两条路径都依赖）
    /** pi 消息通用字段：display=false 面向模型（扩展注入的隐性提醒等），不进用户聊天记录 */
    display?: boolean
    /** 展示类 custom（面板/图片卡/命令回执）：服务端 /messages 投影与 SSE live
     *  统一为 type==='custom_message' + role==='assistant' + customType ——
     *  展示层按 customType 决定并入前一条 assistant 气泡或独立成泡 */
    type?: string
    customType?: string
}

/** 会话内本地回执条目（`!!` 的 bash-receipt：master 裁决排除≈不存档，仅客户端驻留）：
 *  在 ChatMessage 基础上多一个定位锚。 */
export interface LocalReceipt extends ChatMessage {
    /** 登记时所在位置前一条 durable 消息的 entryId（null = 当时会话无 durable 消息）
     *  ——重挂定位用，取代 timestamp 比较（免客户端/服务端钟差错位） */
    anchor: string | null
}

export interface ChatAttachment {
    id: string
    name: string
    mimeType: string
    size: number
    url?: string
    path?: string
    previewUrl?: string
    pendingFile?: File
    uploading?: boolean
}

export interface LiveToolPatch {
    arguments?: any
    toolResult?: any
    toolDetails?: any
    toolState?: 'calling' | 'success' | 'error'
    toolError?: string
}

export interface ChatSessionData {
    /** Branch of the latest authoritative full message snapshot. */
    settledBranchId?: number;
    /** Native tip of the same settled message snapshot, not the visible last message. */
    settledLeafId?: string | null;
    chatMessages: ChatMessage[]
    /** 仅在 SSE 活跃期存活的历史工具卡增量补丁（避免高频 tool_execution_update 原地改写 chatMessages 击穿 settledResult） */
    liveToolPatches: Record<string, LiveToolPatch>
    /** busy 期间 steer/follow-up 的排队队列（服务端权威，快照整体替换） */
    pendingQueue: PendingItem[]
    /** 队列快照版本号：applyQueueSnapshot 乱序防护门禁 */
    queueRev?: number
    /** 当前 run 的在途本地发送文本（sendMessage / retry / edit 启动时登记）：user 回显与
     * 排队条目同文本或本机发送回显到达时凭此跳过回显处理（乐观气泡/乐观分支已覆盖，
     * 避免重复 append 第二个气泡）。随 run 生命周期在 resetStreamState 兑底清零 */
    inFlightSendTexts?: string[]
    /** Exact user input for the accepted edit, not a count-only queue fingerprint. */
    inFlightEditEcho?: { requestId: string; signature: string; optimisticId: string; entryId?: string; startSeen?: boolean; endSeen?: boolean }
    /** 会话内本地回执（!! bash-receipt：服务端不存档）：chatMessages 被服务端
     * 权威数据整体替换后由 remountLocalReceipts 重挂（见 utils/chat-attach.ts） */
    localReceipts?: LocalReceipt[]
    // Branch navigation uses a flat entry list, not a nested tree payload.
    sessionTree: SessionTreeEntry[] | null
    /** 已确认不支持 branching 或显式拉取过仍无树（防止空闲缓存切回对 sessionTree === null 反复重打 /entries） */
    sessionTreeUnavailable?: boolean
    sessionLeafId: string | null
    chatStream: any[] | null
    chatSending: boolean
    /** A lost edit transport is resolving the authoritative branch. */
    editReconciling?: boolean
    chatRunId: string | null
    chatLoading: boolean
    /** 上下文压缩进行中（compaction_start/end 事件驱动；手动 /compact、阈值自动压缩、
     * 扩展触发的在线压缩均适用）。瞬态：随 resetStreamState 兑底清零防断连残留 */
    compacting?: boolean
    /** 通用 messaging 队列（默认 false 能力；与 pendingQueue 完全分离，按 requestId 对账） */
    messagingQueue?: MessagingQueueState
}

// ==================== 展示层消息投影 ====================

export interface DisplayBlock {
    type: 'text' | 'tool' | 'image' | 'thinking' | 'error' | 'unknown' | 'compacting' | 'ext-block'
    /** ext-block 专用：服务端 custom_message 或双面 InputEntry 的 customType 与原始结构化载荷 */
    extCustomType?: string
    extPayload?: unknown
    text?: string
    /** thinking 块专用：仍处于流式增长中（delta 正落在该块上）→ 纯文本直播，不做 markdown 渲染。
     * 语义是「曾经增长过」（保守，交错推理防抖见 chat-attach.markLiveStreamBlock） */
    streaming?: boolean
    /** thinking 块专用：最近一个 delta 落在该块上（正在思考）→ 三点动画亮。
     * 覆盖式单标记，正文 delta 到达即转移走（三点随思考结束消失），
     * 见 chat-attach.markActiveStreamBlock */
    active?: boolean
    toolCallId?: string
    toolName?: string
    toolArgs?: any
    toolResult?: any
    toolState?: 'calling' | 'success' | 'error'
    toolError?: string
    toolDetails?: any
    error?: string // For top-level message errors
    source?: {
        type: 'url'
        media_type?: string
        rawUrl?: string
        url?: string
        name?: string
    }
}

export interface DisplayMessage {
    id: string
    role: 'user' | 'assistant' | 'system'
    blocks: DisplayBlock[]
    timestamp?: number
    entryId?: string
    parentEntryId?: string | null
    /** 通用消息发送者元信息（seed.message 投影） */
    sender?: { key?: string; name: string; avatar?: string }
    /** 合并气泡（assistantMsgMerge）下组内最后一条 entry 的 id；
     *  fork 等以「气泡末尾」为锚点的操作应优先用它，entryId 保持指向组内第一条
     *  （会话树跳转的反向定位依赖该语义，不可改动） */
    lastEntryId?: string
    /** Actual assistant entries merged into this bubble, for exact content-search navigation. */
    mergedEntryIds?: string[]
    /** steer / follow-up 排队中标识：气泡半透明 + 徽标，无 entryId 时操作按钮自动隐藏 */
    pending?: PendingSendMode
    /** 通用 messaging 乐观/排队气泡状态（与 pending 分离，按 requestId 对账） */
    messaging?: {
        requestId: string
        status: MessagingItemStatus
        error?: string
        local?: boolean
        canRetry?: boolean
    }
}

export interface ChatStateShape {
    chatMessages: ChatMessage[]
    liveToolPatches?: Record<string, LiveToolPatch>
    chatStream: any[] | null
    chatSending?: boolean
    chatRunId?: string | null
    chatLoading?: boolean
    sessionKey?: string
    /** busy 期间 steer/follow-up 的本地排队队列（会话页消息末尾追加为半透明气泡） */
    pendingQueue?: PendingItem[]
    /** 上下文压缩进行中（compaction_start/end 事件驱动），消息列表尾部追加瞬态压缩行 */
    compacting?: boolean
    [key: string]: any
}
