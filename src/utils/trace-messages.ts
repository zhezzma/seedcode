import type { DisplayBlock, DisplayMessage } from '../composables/useChatMessages'
import { isAbortErrorMessage, markErroredToolBlocks } from './chatMessageRender.ts'
import { toolResultText } from './tool-result-media.ts'

export interface TraceMessageProjectorOptions {
    convertContent: (content: any) => DisplayBlock[]
    /** 展示窗口上限（正整数；缺省或非有限正数表示不裁剪） */
    maxMessages?: number
    /** 滑窗裁剪头部消息时的回调（供调用方同步清理被裁消息关联的 A2UI surface 等资源） */
    onDropMessages?: (dropped: readonly DisplayMessage[]) => void
}

export interface TraceMessageProjectorSnapshot {
    messages: DisplayMessage[]
    omittedCount: number
    projectedEntryCount: number
}

export interface TraceMessageProjector {
    append(fresh: readonly any[]): boolean
    reset(nextConvertContent?: (content: any) => DisplayBlock[]): void
    getSnapshot(): TraceMessageProjectorSnapshot
}

/**
 * 增量轨迹投影状态机：仅消费新增 fresh 条目，复用既有 DisplayMessage 引用，
 * 仅在收到 toolResult 时浅替换被更新的那一条消息，并在超过 maxMessages 时滚动裁剪头部窗口。
 *
 * 与主会话 useChatMessages 保持同一套 DisplayBlock 字段契约：
 * - toolResult 回填 toolState ('success' | 'error') / toolResult / toolError / toolDetails；
 * - thinking 块正文在 b.text（而非 b.thinking）；
 * - 带 errorMessage 的 assistant 消息（出错或中止）将其中未执行的 toolCall 收敛为 error 终态，
 *   防止轨迹里永久转圈。
 */
export function createTraceMessageProjector(
    options: TraceMessageProjectorOptions,
): TraceMessageProjector {
    let convertContent = options.convertContent
    const maxMessages = typeof options.maxMessages === 'number'
        && Number.isFinite(options.maxMessages)
        && options.maxMessages > 0
        ? Math.floor(options.maxMessages)
        : Number.POSITIVE_INFINITY

    let messages: DisplayMessage[] = []
    let omittedCount = 0
    let projectedEntryCount = 0
    const toolIndex = new Map<string, { absIndex: number; blockIndex: number }>()

    function reset(nextConvertContent?: (content: any) => DisplayBlock[]): void {
        if (nextConvertContent) {
            convertContent = nextConvertContent
        }
        messages = []
        omittedCount = 0
        projectedEntryCount = 0
        toolIndex.clear()
    }

    function append(fresh: readonly any[]): boolean {
        if (fresh.length === 0) return false
        let next: DisplayMessage[] | null = null

        for (let i = 0; i < fresh.length; i++) {
            const entryIndex = projectedEntryCount++
            const raw = fresh[i]
            const entry = raw?.message && typeof raw.message === 'object' ? raw.message : raw
            if (!entry || typeof entry !== 'object') continue
            const role = entry.role

            if (role === 'toolResult') {
                const callId = entry.toolCallId
                const loc = typeof callId === 'string' && callId ? toolIndex.get(callId) : undefined
                if (!loc) continue
                const current = next ?? messages
                const idx = loc.absIndex - omittedCount
                if (idx < 0 || idx >= current.length) continue
                const prevMsg = current[idx]
                const prevBlock = prevMsg.blocks[loc.blockIndex]
                if (!prevBlock || prevBlock.type !== 'tool') continue

                const updatedBlock: DisplayBlock = {
                    ...prevBlock,
                    toolResult: entry.content,
                    ...(entry.details !== undefined ? { toolDetails: entry.details } : {}),
                }
                const isError = Boolean(entry.isError) || entry.details?.status === 'error'
                if (isError) {
                    updatedBlock.toolState = 'error'
                    if (entry.isError) {
                        const extracted = toolResultText(entry.content)
                        updatedBlock.toolError = extracted !== null
                            ? extracted
                            : (typeof entry.content === 'string' ? entry.content : JSON.stringify(entry.content))
                    } else {
                        updatedBlock.toolError = entry.details?.error || 'Unknown error'
                    }
                } else {
                    updatedBlock.toolState = 'success'
                }

                if (next === null) next = messages.slice()
                const updatedBlocks = prevMsg.blocks.slice()
                updatedBlocks[loc.blockIndex] = updatedBlock
                next[idx] = { ...prevMsg, blocks: updatedBlocks }
                continue
            }

            if (role !== 'user' && role !== 'assistant') continue

            const blocks = convertContent(entry.content).filter((b) => {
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
            if (next === null) next = messages.slice()
            const absIndex = omittedCount + next.length
            for (let bi = 0; bi < blocks.length; bi++) {
                const b = blocks[bi]
                if (b.type === 'tool' && b.toolCallId) {
                    toolIndex.set(b.toolCallId, { absIndex, blockIndex: bi })
                }
            }
            next.push({
                id: raw?.id || entry.id || `trace-${entryIndex}`,
                role,
                blocks,
                timestamp: entry.timestamp ?? raw?.timestamp,
            })
        }

        if (next === null) return false
        let dropped: DisplayMessage[] | null = null
        if (next.length > maxMessages) {
            const dropCount = next.length - maxMessages
            dropped = next.slice(0, dropCount)
            for (let d = 0; d < dropCount; d++) {
                const droppedAbs = omittedCount + d
                for (const b of dropped[d].blocks) {
                    if (b.type === 'tool' && b.toolCallId && toolIndex.get(b.toolCallId)?.absIndex === droppedAbs) {
                        toolIndex.delete(b.toolCallId)
                    }
                }
            }
            next = next.slice(dropCount)
            omittedCount += dropCount
        }
        messages = next
        if (dropped && options.onDropMessages) {
            options.onDropMessages(dropped)
        }
        return true
    }

    function getSnapshot(): TraceMessageProjectorSnapshot {
        return {
            messages,
            omittedCount,
            projectedEntryCount,
        }
    }

    return {
        append,
        reset,
        getSnapshot,
    }
}

/**
 * 将只读轨迹抽屉拉取的原始 entries（subagents / team-chat / acp-agents 同契约）
 * 一次性投影为 MessageBubble 可直接渲染的 DisplayMessage[]。
 */
export function projectTraceEntriesToMessages(
    rawEntries: readonly any[],
    convert: (content: any) => DisplayBlock[],
): DisplayMessage[] {
    const projector = createTraceMessageProjector({
        convertContent: convert,
        maxMessages: Number.POSITIVE_INFINITY,
    })
    projector.append(rawEntries)
    return projector.getSnapshot().messages
}
