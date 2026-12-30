/**
 * 发送队列（pending queue）客户端模型——服务端权威，本地零持久化。
 *
 * busy 期间 steer / follow-up 的文本与附件已在服务端排队。队列的唯一权威是
 * seedagent 侧的引擎 inbox：入队时签发 id，客户端本地条目的 id 即服务端签发的 entryId。
 *
 * 客户端视图的三个同步通道（收到即整体替换，本地不做任何猜测性修剪）：
 * - attach 快照：message_state 事件携带 pendingQueue（刷新/切会话/重连对齐）；
 * - WS 广播：服务端账本任何变更（入队/回显出账/删除/abort 清账）广播
 *   queue_state 快照，多窗口收敛；
 * - DELETE 响应：单条删除后返回删除后的权威快照。
 *
 * 附件统一解析策略：
 * - 非图片附件直接从服务端 `entry.text` 中的锚定标记行解析（与 MessageBubble 共用
 *   `extractAttachmentsFromText`），刷新/多窗口下 chips 不丢；
 * - 图片由服务端 `imageUrls` 短地址广播（兜底保留本机刚入队时的 `images`）。
 */

import type { PendingItem, PromptImageBlock, ReplyQuoteTarget } from '../types/chat.ts'
import { extractAttachmentsFromText } from './attachment-markers.ts'
import { parseReplyQuote } from './chat-interactions.ts'

/** 服务端队列条目载荷（sse-adapter QueueStateEntry / queue_state 广播） */
export interface ServerQueueEntry {
    id: string
    mode: 'steer' | 'followUp'
    text: string
    imageCount?: number
    imageUrls?: string[]
    source?: 'user' | 'extension'
    queuePreview?: string
    /** 交互回答的结构化引用回复（服务端 QueueStateEntry 透传；客户端只认结构化字段） */
    replyTo?: ReplyQuoteTarget
}

export interface QueueSnapshotTarget {
    queueRev?: number
    pendingQueue: PendingItem[]
}

export function applyQueueSnapshot(
    target: QueueSnapshotTarget,
    queueRev: number | undefined,
    entries: ServerQueueEntry[] | null | undefined,
): void {
    if (typeof queueRev === 'number' && typeof target.queueRev === 'number' && queueRev <= target.queueRev) {
        return
    }
    const prevImagesById = new Map<string, PromptImageBlock[]>()
    for (const prev of target.pendingQueue) {
        if (prev.images && prev.images.length > 0) {
            prevImagesById.set(prev.id, prev.images)
        }
    }
    const next = toPendingItems(entries).map((item) => {
        const merged: PendingItem = { ...item }
        if ((!merged.images || merged.images.length === 0) && (merged.imageCount ?? 0) > 0) {
            const localImages = prevImagesById.get(item.id)
            if (localImages) merged.images = localImages
        }
        return merged
    })
    if (typeof queueRev === 'number') {
        target.queueRev = queueRev
    }
    target.pendingQueue = next
}

// ==================== 在途本地发送判别 ====================

export interface InFlightSendTarget {
    inFlightSendTexts?: string[]
}

export function consumeInFlightSend(target: InFlightSendTarget, text: string, replyTo?: ReplyQuoteTarget | null): boolean {
    // 交互回答回显（带结构化 replyTo）不是本机在途发送：不得吞掉在途登记，
    // 也不得被在途登记误判（短展示可能与本地发送文本相同）。
    if (replyTo) return false
    const list = target.inFlightSendTexts
    if (!list || list.length === 0 || !text) return false
    const idx = list.indexOf(text)
    if (idx < 0) return false
    target.inFlightSendTexts = [...list.slice(0, idx), ...list.slice(idx + 1)]
    return true
}

// ==================== 纯函数 ====================

/** 把 SSE / 历史消息的 user content 归一为纯文本（string 或 [{type:'text'}] blocks） */
export function extractUserText(content: unknown): string {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''

    const parts: string[] = []
    for (const block of content) {
        if (
            block && typeof block === 'object'
            && (block as any).type === 'text'
            && typeof (block as any).text === 'string'
        ) {
            parts.push((block as any).text)
        }
    }
    return parts.join('\n')
}

/** 统计 SSE / 历史 user content 数组内的图片块数量 */
export function extractUserImageCount(content: unknown): number {
    if (!Array.isArray(content)) return 0
    let count = 0
    for (const block of content) {
        if (block && typeof block === 'object' && (block as any).type === 'image') {
            count += 1
        }
    }
    return count
}

/**
 * 构造在途发送与回显对账键：
 * - 纯文本（无图无附件）保持原文；
 * - 带图片或非图片附件时，剥离文本中的服务端附件标记行后以 `(plainText, imageCount, attachmentCount)`
 *   归一化编码，确保客户端乐观发送（未拼标记行）与服务端 SSE 回显（含标记行）精确命中，不产生双气泡。
 */
export function buildUserEchoKey(text: string, imageCount = 0, extraAttachmentCount = 0): string {
    const parsed = extractAttachmentsFromText(text)
    const attCount = parsed.attachments.length + extraAttachmentCount
    if (imageCount > 0 || attCount > 0) {
        const plain = parsed.text.trim()
        return `${plain}\u0000[images:${imageCount}][att:${attCount}]`
    }
    return text
}

/**
 * 服务端 steer / followUp 是两条独立队列：按「各自队头 + 归一化回显指纹」识别回显；
 * 两条队头同指纹时取更早入队者（回退全局 FIFO）。未命中返回 null（交给服务端快照修正）。
 *
 * 交互回答回显（带结构化 replyTo）与普通回显明确分离：
 * - 带 replyTo 的 echo：只按 replyTo.entryId 精确匹配（同名回答靠不同 entryId 区分），
 *   普通项不得被误消费；
 * - 不带 replyTo 的 echo：不得消费带 replyTo 的回答项（文本相同也不行）。
 */
export function consumeQueueHead(
    queue: PendingItem[],
    text: string,
    imageCount = 0,
    replyTo?: ReplyQuoteTarget | null,
): { item: PendingItem; rest: PendingItem[] } | null {
    if (queue.length === 0) return null
    if (replyTo) {
        const idx = queue.findIndex(item => item.replyTo?.entryId === replyTo.entryId)
        if (idx < 0) return null
        return { item: queue[idx], rest: [...queue.slice(0, idx), ...queue.slice(idx + 1)] }
    }
    const targetKey = buildUserEchoKey(text, imageCount)
    if (!targetKey) return null

    const matchesItem = (item: PendingItem) =>
        !item.replyTo && buildUserEchoKey(item.text, item.imageCount ?? 0) === targetKey

    const steerHead = queue.findIndex(i => i.mode === 'steer')
    const followHead = queue.findIndex(i => i.mode === 'follow')

    let idx = -1
    if (steerHead >= 0 && matchesItem(queue[steerHead])) idx = steerHead
    if (followHead >= 0 && matchesItem(queue[followHead]) && (idx < 0 || followHead < idx)) {
        idx = followHead
    }
    if (idx < 0) return null

    return { item: queue[idx], rest: [...queue.slice(0, idx), ...queue.slice(idx + 1)] }
}

/** 服务端快照载荷 → 本地展示模型（透传 imageUrls 与解析出的非图片附件 chips） */
export function toPendingItems(entries: ServerQueueEntry[] | null | undefined): PendingItem[] {
    if (!Array.isArray(entries)) return []
    return entries
        .filter(entry =>
            !!entry && typeof entry === 'object'
            && typeof entry.id === 'string' && entry.id.length > 0
            && typeof entry.text === 'string'
            && (entry.mode === 'steer' || entry.mode === 'followUp'))
        .map(entry => {
            const urls = Array.isArray(entry.imageUrls)
                ? entry.imageUrls.filter((u): u is string => typeof u === 'string' && u.length > 0)
                : []
            const imageCount = typeof entry.imageCount === 'number' && entry.imageCount > 0
                ? Math.floor(entry.imageCount)
                : urls.length
            const images: PromptImageBlock[] | undefined = urls.length > 0
                ? urls.map((url) => ({ type: 'image' as const, url, mimeType: 'image/png' }))
                : undefined
            // 结构化 replyTo 只原样透传（entryId + quote），普通正文不参与交互协议
            const replyTo = parseReplyQuote({ replyTo: entry.replyTo })
            return {
                id: entry.id,
                mode: entry.mode === 'followUp' ? 'follow' as const : 'steer' as const,
                text: entry.text,
                ...(imageCount > 0 ? { imageCount } : {}),
                ...(images ? { images } : {}),
                timestamp: Date.now(),
                ...(entry.source === 'extension' ? { source: 'extension' as const } : {}),
                ...(typeof entry.queuePreview === 'string' && entry.queuePreview ? { queuePreview: entry.queuePreview } : {}),
                ...(replyTo ? { replyTo } : {}),
            }
        })
}
