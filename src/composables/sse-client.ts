/**
 * SSE Streaming Client for SeedAgent Chat API
 * 
 * Uses fetch() + ReadableStream to parse SSE from POST /api/chat/:sessionId/chat
 * 
 * SSE Events:
 * - message_start
 * - text_delta -> { delta: string }
 * - thinking_delta -> { delta: string }
 * - tool_start -> { toolName: string }
 * - tool_update -> { partialResult: any }
 * - tool_end -> { toolName: string, isError: boolean }
 * - message_end
 * - turn_end
 * - agent_settled (0.80.6: 重试/压缩/continuation 全部完成后触发)
 * - done -> { message: string }
 */

import { ApiError, getApiUrl, getAuthToken } from './api-client'
import type { PromptAttachmentRef } from '../utils/prompt-images'
import type { EditMessageRequest, PromptImageBlock } from '../types/chat'

export type { PromptAttachmentRef }

// ==================== Types ====================

export interface SSEEvent {
    event: string
    data: any
}

export interface SSEConnection {
    /** Abort the SSE connection */
    abort: () => void
    /** Promise that resolves when the stream is complete */
    done: Promise<void>
}

export type SSEEventHandler = (event: SSEEvent) => void

// ==================== SSE Client ====================

/** POST /api/chat/:sessionId/chat 请求体（允许扩展通过 registerPromptOptionsProvider 附加字段） */
export interface ChatPromptBody {
    prompt: string
    images?: PromptImageBlock[]
    attachments?: PromptAttachmentRef[]
    provider?: string
    model?: string
    thinkingLevel?: string
    [key: string]: unknown
}

/** SSE 公共建连骨架（GET attach 与 POST chat/retry/edit 共用）。
 * onOpen：response.ok 时（首字节前）回调——/retry /edit 的 handler 先 navigate 再
 * return Response，headers 到达即蕴含导航已提交，重写流用它提前锁定「不回滚」。 */
function openSSE(
    path: string,
    init: { method: 'GET' } | { method: 'POST'; body: Record<string, unknown> },
    onEvent: SSEEventHandler,
    onError?: (error: Error) => void,
    onOpen?: () => void,
): SSEConnection {
    const controller = new AbortController()
    const url = getApiUrl(path)
    const token = getAuthToken()

    const headers: Record<string, string> = {
        'Accept': 'text/event-stream',
    }
    if (init.method === 'POST') {
        headers['Content-Type'] = 'application/json'
    }
    if (token) {
        headers['Authorization'] = `Bearer ${token}`
    }

    const done = fetchSSE(url, {
        method: init.method,
        headers,
        body: init.method === 'POST' ? JSON.stringify(init.body) : undefined,
        signal: controller.signal,
    }, onEvent, onError, onOpen)

    return {
        abort: () => controller.abort(),
        done,
    }
}

/**
 * Start an SSE streaming chat session
 */
export function startChatSSE(
    sessionId: string,
    body: ChatPromptBody,
    onEvent: SSEEventHandler,
    onError?: (error: Error) => void
): SSEConnection {
    return openSSE(`/api/chat/${sessionId}/chat`, { method: 'POST', body }, onEvent, onError)
}

/**
 * Attach to a session SSE stream (without sending a prompt).
 *
 * 服务端语义：
 * - 流中：message_state -> ...events -> done
 * - 非流：message_state -> done
 */
export function attachSessionSSE(
    sessionId: string,
    onEvent: SSEEventHandler,
    onError?: (error: Error) => void,
    options?: { afterEntryId?: string }
): SSEConnection {
    const path = `/api/chat/${sessionId}/attach${options?.afterEntryId ? `?afterEntryId=${encodeURIComponent(options.afterEntryId)}` : ''}`
    return openSSE(path, { method: 'GET' }, onEvent, onError)
}

/**
 * Start retry SSE stream — POSTs to /retry with { entryId }, streams new response
 */
export function startRetrySSE(
    sessionId: string,
    body: { entryId: string },
    onEvent: SSEEventHandler,
    onError?: (error: Error) => void,
    onOpen?: () => void,
): SSEConnection {
    return openSSE(`/api/chat/${sessionId}/retry`, { method: 'POST', body }, onEvent, onError, onOpen)
}

/**
 * Start edit SSE stream — POSTs to /edit with the full replacement submission, streams new response
 */
export function startEditSSE(
    sessionId: string,
    body: EditMessageRequest,
    onEvent: SSEEventHandler,
    onError?: (error: Error) => void,
    onOpen?: () => void,
): SSEConnection {
    return openSSE(`/api/chat/${sessionId}/edit`, { method: 'POST', body: { ...body } }, onEvent, onError, onOpen)
}

// ==================== Internal SSE Parser ====================

async function fetchSSE(
    url: string,
    init: RequestInit,
    onEvent: SSEEventHandler,
    onError?: (error: Error) => void,
    onOpen?: () => void,
): Promise<void> {
    try {
        const response = await fetch(url, init)

        if (!response.ok) {
            let errorMessage = `HTTP ${response.status}`
            let errorCode: string | undefined
            try {
                const text = await response.text()
                const parsed = JSON.parse(text)
                // 服务端 fail() 信封是 { ok:false, error, errorCode? }（response.ts）
                const detail = parsed?.error
                if (detail) errorMessage = String(detail)
                if (typeof parsed?.errorCode === 'string' && parsed.errorCode) {
                    errorCode = parsed.errorCode
                }
            } catch (e) {
                // 非 2xx 读体期间用户 abort：response.text() 同样遵循 signal，抛出的
                // AbortError 必须原样上抛交外层静默判定——在此吞掉会误转为 ApiError
                // ('HTTP <status>')，让正常中止多弹一个错误 toast
                if (e instanceof Error && e.name === 'AbortError') throw e
                // ignore
            }
            throw new ApiError(errorMessage, response.status, errorCode)
        }

        // 响应头已到且状态 2xx：对重写类端点，服务端 handler 已完成流前状态变更
        //（/retry /edit 的 navigate 先于 return Response）——此刻起失败不再回滚乐观更新。
        // 置于 body-null 检查之前：2xx 已蕴含导航提交，body 异常不该把客户端带回旧分支
        onOpen?.()

        if (!response.body) {
            throw new Error('Response body is null')
        }

        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let currentEvent = ''
        let currentData = ''

        const dispatchEvent = (label: string) => {
            if (!currentEvent && !currentData) return
            try {
                let parsedData: any = currentData
                try {
                    parsedData = JSON.parse(currentData)
                } catch {
                    // keep as string
                }
                onEvent({
                    event: currentEvent || 'message',
                    data: parsedData,
                })
            } catch (e) {
                console.error(`[SSE] ${label} error:`, e)
            }
            currentEvent = ''
            currentData = ''
        }

        const processLine = (line: string) => {
            const trimmed = line.trim()

            if (trimmed === '') {
                // Empty line = dispatch event
                dispatchEvent('Event handler')
            } else if (trimmed.startsWith('event:')) {
                currentEvent = trimmed.slice(6).trim()
            } else if (trimmed.startsWith('data:')) {
                const dataContent = trimmed.slice(5).trim()
                currentData = currentData ? currentData + '\n' + dataContent : dataContent
            } else if (trimmed.startsWith(':')) {
                // Comment, ignore
            }
        }

        try {
            while (true) {
                const { done, value } = await reader.read()
                if (done) break

                buffer += decoder.decode(value, { stream: true })

                // Process complete lines
                const lines = buffer.split('\n')
                // Keep the last incomplete line in buffer
                buffer = lines.pop() || ''

                for (const line of lines) {
                    processLine(line)
                }
            }

            // Flush trailing UTF-8 bytes and parse any final line lacking a trailing newline
            buffer += decoder.decode()
            if (buffer) {
                for (const line of buffer.split('\n')) {
                    processLine(line)
                }
                buffer = ''
            }
        } finally {
            reader.releaseLock()
        }

        // Process any remaining data in buffer
        dispatchEvent('Final event handler')
    } catch (error: any) {
        if (error?.name === 'AbortError') {
            // Normal abort, not an error
            return
        }
        console.error('[SSE] Connection error:', error)
        onError?.(error instanceof Error ? error : new Error(String(error)))
    }
}
