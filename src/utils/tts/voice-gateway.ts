import { useUiSettingsStore } from '../../stores/setting.ts'
import { createRuntimeId } from '../runtime-id.ts'
import type { PcmTTSEngine } from './types.ts'

export const DEFAULT_VOICE_GATEWAY_TTS_MODEL = 'gemini-3.1-flash-tts-preview'
export const DEFAULT_VOICE_GATEWAY_TTS_VOICE = 'Aoede'

const CONNECT_TIMEOUT_MS = 10000
const SESSION_INACTIVITY_TIMEOUT_MS = 15000

export function resolveVoiceGatewayTtsToken(token: string): string {
    return token.trim()
}

export function buildVoiceGatewayTtsUrl(baseUrl: string, token: string): string {
    const trimmedBaseUrl = baseUrl.trim().replace(/\/+$/, '')
    const normalizedBaseUrl = trimmedBaseUrl
        .replace(/^https:\/\//i, 'wss://')
        .replace(/^http:\/\//i, 'ws://')

    return `${normalizedBaseUrl}/ws/tts?provider=gemini&token=${encodeURIComponent(token)}`
}

interface VoiceGatewayTtsConfig {
    token: string
    model: string
    voice: string
    baseUrl: string
    language: 'zh' | 'en'
}

export class VoiceGatewayTTS implements PcmTTSEngine {
    readonly streamFormat = 'pcm' as const

    private getConfig(): VoiceGatewayTtsConfig {
        const store = useUiSettingsStore()
        const config = store.getTtsConfig('voice-gateway')

        return {
            token: resolveVoiceGatewayTtsToken(config.token),
            model: config.model.trim() || DEFAULT_VOICE_GATEWAY_TTS_MODEL,
            voice: DEFAULT_VOICE_GATEWAY_TTS_VOICE,
            baseUrl: config.baseUrl.trim(),
            language: store.language,
        }
    }

    async stream(text: string, callbacks: {
        onChunk: (data: Uint8Array) => void,
        onEnd: () => void,
        onError: (err: any) => void
    }, signal?: AbortSignal): Promise<void> {
        if (signal?.aborted) {
            return
        }

        const trimmedText = text.trim()
        if (!trimmedText) {
            callbacks.onError(new Error('TTS text is empty'))
            return
        }

        const config = this.getConfig()
        if (!config.token) {
            callbacks.onError(new Error('Voice Gateway TTS token is missing'))
            return
        }

        if (!config.baseUrl) {
            callbacks.onError(new Error('Voice Gateway URL is missing'))
            return
        }

        const wsUrl = buildVoiceGatewayTtsUrl(config.baseUrl, config.token)
        const requestId = createRuntimeId('tts')

        let ws: WebSocket | null = null
        let audioStarted = false
        let finished = false
        let synthesizeSent = false
        let listenerCleanup: (() => void) | null = null
        let connectTimeoutId: ReturnType<typeof setTimeout> | null = null
        let sessionTimeoutId: ReturnType<typeof setTimeout> | null = null

        const clearConnectTimeout = () => {
            if (connectTimeoutId) {
                clearTimeout(connectTimeoutId)
                connectTimeoutId = null
            }
        }

        const clearSessionTimeout = () => {
            if (sessionTimeoutId) {
                clearTimeout(sessionTimeoutId)
                sessionTimeoutId = null
            }
        }

        const armSessionTimeout = () => {
            clearSessionTimeout()
            sessionTimeoutId = setTimeout(() => {
                fail(new Error('Voice Gateway TTS session inactivity timeout'))
            }, SESSION_INACTIVITY_TIMEOUT_MS)
        }

        const onAbort = () => {
            if (finished) {
                return
            }
            finished = true
            disconnect()
        }

        const disconnect = () => {
            clearConnectTimeout()
            clearSessionTimeout()
            signal?.removeEventListener('abort', onAbort)

            if (listenerCleanup) {
                try {
                    listenerCleanup()
                } catch (error) {
                    console.warn('Error removing Voice Gateway TTS listener:', error)
                }
                listenerCleanup = null
            }

            if (ws) {
                const conn = ws
                ws = null
                try {
                    if (conn.readyState === WebSocket.CONNECTING || conn.readyState === WebSocket.OPEN) {
                        conn.close()
                    }
                } catch (error) {
                    console.warn('Error closing Voice Gateway TTS websocket:', error)
                }
            }
        }

        const sendSynthesize = async () => {
            if (!ws || ws.readyState !== WebSocket.OPEN || synthesizeSent || finished || signal?.aborted) {
                return
            }

            synthesizeSent = true
            clearConnectTimeout()
            armSessionTimeout()

            ws.send(JSON.stringify({
                type: 'synthesize',
                id: requestId,
                text: trimmedText,
                model: config.model,
                voice: config.voice,
                language: config.language,
            }))
        }

        const fail = (error: unknown) => {
            if (finished) {
                return
            }
            finished = true
            disconnect()
            callbacks.onError(error instanceof Error ? error : new Error(String(error)))
        }

        const succeed = () => {
            if (finished) {
                return
            }
            finished = true
            disconnect()
            callbacks.onEnd()
        }

        const handleBinaryChunk = (chunk: Uint8Array) => {
            if (finished) {
                return
            }
            if (!audioStarted) {
                fail(new Error('Received audio before audio_start'))
                return
            }

            armSessionTimeout()
            callbacks.onChunk(chunk)
        }

        signal?.addEventListener('abort', onAbort, { once: true })

        connectTimeoutId = setTimeout(() => {
            fail(new Error('Voice Gateway TTS connect timeout'))
        }, CONNECT_TIMEOUT_MS)

        try {
            ws = new WebSocket(wsUrl)
            ws.binaryType = 'arraybuffer'
        } catch (error) {
            if (finished || signal?.aborted) {
                disconnect()
                return
            }
            fail(error)
            return
        }

        if (finished || signal?.aborted) {
            disconnect()
            return
        }

        const conn = ws

        const onOpen = async () => {
            if (finished || signal?.aborted) {
                disconnect()
                return
            }

            try {
                await sendSynthesize()
            } catch (error) {
                if (!finished && !signal?.aborted) {
                    fail(error)
                }
            }
        }

        let pendingQueue: Promise<void> | null = null

        const enqueue = (task: () => void | Promise<void>) => {
            const run = async () => {
                if (finished) {
                    return
                }
                try {
                    await task()
                } catch (error) {
                    fail(error)
                }
            }
            const next = pendingQueue ? pendingQueue.then(run) : run()
            const tracked = next.finally(() => {
                if (pendingQueue === tracked) {
                    pendingQueue = null
                }
            })
            pendingQueue = tracked
        }

        const processTextMessage = async (data: string) => {
            if (finished) {
                return
            }
            try {
                const message = JSON.parse(data)
                const type = String(message?.type || '').toLowerCase()

                if (type === 'ready') {
                    await sendSynthesize()
                    return
                }

                if (type === 'audio_start') {
                    audioStarted = true
                    armSessionTimeout()
                    return
                }

                if (type === 'audio_end') {
                    clearSessionTimeout()
                    succeed()
                    return
                }

                if (type === 'error') {
                    const errorMessage = String(message?.error || message?.message || 'Unknown Voice Gateway TTS error')
                    fail(new Error(errorMessage))
                }
            } catch (error) {
                fail(error)
            }
        }

        const onMessage = (event: MessageEvent) => {
            if (finished) {
                return
            }

            const data = event.data

            if (data instanceof ArrayBuffer) {
                if (pendingQueue) {
                    enqueue(() => handleBinaryChunk(new Uint8Array(data)))
                } else {
                    handleBinaryChunk(new Uint8Array(data))
                }
                return
            }

            if (ArrayBuffer.isView(data)) {
                const chunk = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                if (pendingQueue) {
                    enqueue(() => handleBinaryChunk(chunk))
                } else {
                    handleBinaryChunk(chunk)
                }
                return
            }

            if (typeof Blob !== 'undefined' && data instanceof Blob) {
                enqueue(async () => {
                    const buf = await data.arrayBuffer()
                    handleBinaryChunk(new Uint8Array(buf))
                })
                return
            }

            if (typeof data === 'string') {
                if (pendingQueue) {
                    enqueue(() => processTextMessage(data))
                } else {
                    void processTextMessage(data)
                }
            }
        }

        const onError = () => {
            const handleError = () => {
                if (!finished && !signal?.aborted) {
                    fail(new Error('Voice Gateway TTS WebSocket error'))
                }
            }
            if (pendingQueue) {
                enqueue(handleError)
            } else {
                handleError()
            }
        }

        const onClose = (event: CloseEvent) => {
            const handleClose = () => {
                if (!finished && !signal?.aborted) {
                    const code = event?.code
                    const reason = event?.reason
                    fail(new Error(`Voice Gateway TTS connection closed: ${code ?? 'unknown'} ${reason ?? ''}`.trim()))
                }
            }
            if (pendingQueue) {
                enqueue(handleClose)
            } else {
                handleClose()
            }
        }

        conn.addEventListener('open', onOpen)
        conn.addEventListener('message', onMessage)
        conn.addEventListener('error', onError)
        conn.addEventListener('close', onClose)

        listenerCleanup = () => {
            conn.removeEventListener('open', onOpen)
            conn.removeEventListener('message', onMessage)
            conn.removeEventListener('error', onError)
            conn.removeEventListener('close', onClose)
        }

        if (conn.readyState === WebSocket.OPEN) {
            await onOpen()
        }
    }
}
