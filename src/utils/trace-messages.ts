import type { DisplayBlock, DisplayMessage } from '../composables/useChatMessages'
import { isAbortErrorMessage, markErroredToolBlocks } from './chatMessageRender.ts'
import { toolResultText } from './tool-result-media.ts'

/**
 * 将只读轨迹抽屉拉取的原始 entries（subagents / team-chat / acp-agents 同契约）
 * 投影为 MessageBubble 可直接渲染的 DisplayMessage[]。
 *
 * 与主会话 useChatMessages 保持同一套 DisplayBlock 字段契约：
 * - toolResult 回填 toolState ('success' | 'error') / toolResult / toolError / toolDetails；
 * - thinking 块正文在 b.text（而非 b.thinking）；
 * - 带 errorMessage 的 assistant 消息（出错或中止）将其中未执行的 toolCall 收敛为 error 终态，
 *   防止轨迹里永久转圈。
 */
export function projectTraceEntriesToMessages(
    rawEntries: readonly any[],
    convert: (content: any) => DisplayBlock[],
): DisplayMessage[] {
    const out: DisplayMessage[] = []
    const toolBlocksById = new Map<string, DisplayBlock>()

    for (let i = 0; i < rawEntries.length; i++) {
        const raw = rawEntries[i]
        const entry = raw?.message && typeof raw.message === 'object' ? raw.message : raw
        if (!entry || typeof entry !== 'object') continue
        const role = entry.role
        if (role === 'toolResult') {
            const callId = entry.toolCallId || entry.id
            const target = callId ? toolBlocksById.get(callId) : undefined
            if (target && target.type === 'tool') {
                target.toolResult = entry.content
                if (entry.details !== undefined) target.toolDetails = entry.details

                const isError = Boolean(entry.isError) || entry.details?.status === 'error'
                if (isError) {
                    target.toolState = 'error'
                    if (entry.isError) {
                        const extracted = toolResultText(entry.content)
                        target.toolError = extracted !== null
                            ? extracted
                            : (typeof entry.content === 'string' ? entry.content : JSON.stringify(entry.content))
                    } else {
                        target.toolError = entry.details?.error || 'Unknown error'
                    }
                } else {
                    target.toolState = 'success'
                }
            }
            continue
        }
        if (role !== 'user' && role !== 'assistant') continue

        const blocks = convert(entry.content).filter((b) => {
            if (b.type === 'text') return typeof b.text === 'string' && b.text.trim().length > 0
            if (b.type === 'thinking') return typeof b.text === 'string' && b.text.trim().length > 0
            return true
        })

        const msgAborted = role === 'assistant' && isAbortErrorMessage(entry.errorMessage)
        if (msgAborted && blocks.length === 0) continue

        if (role === 'assistant' && entry.errorMessage) {
            markErroredToolBlocks(blocks, entry.errorMessage)
            if (!msgAborted) {
                blocks.push({ type: 'error', error: entry.errorMessage })
            }
        }

        if (!blocks.length) continue
        for (const b of blocks) {
            if (b.type === 'tool' && b.toolCallId) {
                toolBlocksById.set(b.toolCallId, b)
            }
        }
        out.push({
            id: raw?.id || entry.id || entry.entryId || `trace-${i}`,
            role,
            blocks,
            timestamp: entry.timestamp ?? raw?.timestamp,
        })
    }
    return out
}
