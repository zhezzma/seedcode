import WebSocket from '@tauri-apps/plugin-websocket'

import { useUiSettingsStore } from '../../stores/setting'
import { createRuntimeId } from '../runtime-id'
import type { PcmTTSEngine } from './types'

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
                    Promise.resolve(conn.disconnect()).catch((error) => {
                        console.warn('Error disconnecting Voice Gateway TTS websocket:', error)
                    })
                } catch (error) {
                    console.warn('Error disconnecting Voice Gateway TTS websocket:', error)
                }
            }
        }

        const sendSynthesize = async () => {
            if (!ws || synthesizeSent || finished || signal?.aborted) {
                return
            }

            synthesizeSent = true
            clearConnectTimeout()
            armSessionTimeout()

            await ws.send(JSON.stringify({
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

        signal?.addEventListener('abort', onAbort, { once: true })

        connectTimeoutId = setTimeout(() => {
            fail(new Error('Voice Gateway TTS connect timeout'))
        }, CONNECT_TIMEOUT_MS)

        try {
            ws = await WebSocket.connect(wsUrl)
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

        try {
            listenerCleanup = ws.addListener(async (msg: any) => {
                if (finished) {
                    return
                }

                if (msg.type === 'Binary') {
                    if (!audioStarted) {
                        fail(new Error('Received audio before audio_start'))
                        return
                    }

                    armSessionTimeout()
                    callbacks.onChunk(new Uint8Array(msg.data))
                    return
                }

                if (msg.type === 'Text') {
                    try {
                        const message = JSON.parse(msg.data as string)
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
                    return
                }

                if (msg.type === 'Close') {
                    if (!finished) {
                        const code = msg.data?.code
                        const reason = msg.data?.reason
                        fail(new Error(`Voice Gateway TTS connection closed: ${code ?? 'unknown'} ${reason ?? ''}`.trim()))
                    }
                }
            })
        } catch (err) {
            if (!finished && !signal?.aborted) {
                fail(err)
            } else {
                disconnect()
            }
            return
        }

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
}
