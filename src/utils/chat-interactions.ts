/**
 * 聊天交互契约的信任边界校验与纯投影（零 Vue / composable 依赖）：
 * - 引用回复：user 消息 meta.replyTo → ReplyQuoteTarget；
 * - 交互卡片：custom_message.content.interaction → InteractionDescriptor。
 *
 * 两者只认服务端结构化字段：缺失或类型不符即视为不存在——不回落到正文文本里猜协议，
 * 也不把原始载荷（模型 JSON 等）渲染出来。
 */
import type { ChatMessage, InteractionDescriptor, ReplyQuoteTarget } from '../types/chat.ts'

export function parseReplyQuote(meta: unknown): ReplyQuoteTarget | null {
    if (!meta || typeof meta !== 'object') return null
    const replyTo = (meta as { replyTo?: unknown }).replyTo
    if (!replyTo || typeof replyTo !== 'object') return null
    const { entryId, quote } = replyTo as { entryId?: unknown; quote?: unknown }
    if (typeof entryId !== 'string' || !entryId || typeof quote !== 'string') return null
    return { entryId, quote }
}

export function parseInteraction(content: unknown): InteractionDescriptor | null {
    if (!content || typeof content !== 'object' || Array.isArray(content)) return null
    const raw = (content as { interaction?: unknown }).interaction
    if (!raw || typeof raw !== 'object') return null
    const { id, label, kind } = raw as { id?: unknown; label?: unknown; kind?: unknown }
    if (typeof id !== 'string' || !id || typeof label !== 'string' || (kind !== 'answer' && kind !== 'approval')) {
        return null
    }
    return { id, label, kind }
}

/** 当前分支内一张可待处理的交互卡：entryId = custom_message 条目自身的真实 id（定位锚） */
export interface InteractionCard {
    entryId: string
    extensionId: string
    interaction: InteractionDescriptor
}

/** 当前分支可见历史中带交互描述的 custom_message，保持消息时间序。
 *  resolveOwner：按 customType 解析所属扩展（已注册 message-block 视图才有主），无主卡片不收。 */
export function collectInteractionCards(
    messages: readonly ChatMessage[],
    resolveOwner: (customType: string) => string | undefined,
): InteractionCard[] {
    const cards: InteractionCard[] = []
    for (const message of messages) {
        if (message.type !== 'custom_message' || !message.entryId || !message.customType || message.display === false) continue
        const extensionId = resolveOwner(message.customType)
        if (!extensionId) continue
        const interaction = parseInteraction(message.content)
        if (interaction) cards.push({ entryId: message.entryId, extensionId, interaction })
    }
    return cards
}

/** 按所属扩展分组：pending 账本以扩展为批量查询单位 */
export function groupCardsByExtension(
    cards: readonly InteractionCard[],
): Map<string, InteractionCard[]> {
    const groups = new Map<string, InteractionCard[]>()
    for (const card of cards) {
        const group = groups.get(card.extensionId)
        if (group) group.push(card)
        else groups.set(card.extensionId, [card])
    }
    return groups
}

/** 可见卡片 ∩ 各扩展 pending 账本：只留下当前分支里确实还挂起的交互，保持消息时间序 */
export function intersectPendingInteractions(
    cards: readonly InteractionCard[],
    pendingByExtension: ReadonlyMap<string, readonly string[]>,
): InteractionCard[] {
    return cards.filter(card => pendingByExtension.get(card.extensionId)?.includes(card.interaction.id) === true)
}

/** 引用目标在给定可见历史中对应的 custom_message（须 display !== false 且仍由已注册 message-block 视图渲染才可定位） */
export function findReplyTargetCard(
    target: ReplyQuoteTarget | undefined,
    messages: readonly ChatMessage[],
    hasMessageBlockView: (customType: string) => boolean,
): ChatMessage | undefined {
    if (!target) return undefined
    return messages.find(message => message.type === 'custom_message'
        && message.entryId === target.entryId
        && !!message.customType
        && message.display !== false
        && hasMessageBlockView(message.customType))
}

/** 交互卡签名：卡片增删 / 归属扩展变化（如 ui-manifest 晚于消息到达）才触发重查 */
export function interactionCardsSignature(cards: readonly InteractionCard[]): string {
    return cards.map(card => `${card.extensionId}:${card.entryId}:${card.interaction.id}`).join('\n')
}
