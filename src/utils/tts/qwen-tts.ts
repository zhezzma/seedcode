import { useUiSettingsStore } from '../../stores/setting'
import { TTSEngine } from './types'
import { pcm16ToWav } from './voice-gateway'
import WebSocket from '@tauri-apps/plugin-websocket';

const SESSION_TIMEOUT_MS = 15000

export class QwenTTS implements TTSEngine {
    readonly streamFormat = 'pcm' as const

    constructor() { }

    private getApiKey(): string {
        const store = useUiSettingsStore()
        return store.getTtsConfig('qwen').token
    }

    private getModel(): string {
        const store = useUiSettingsStore()
        return store.getTtsConfig('qwen').model || 'qwen3-tts-flash-realtime'
    }

    private getWebSocketUrl(): string {
        return 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime'
    }

    async stream(text: string, callbacks: {
        onChunk: (data: Uint8Array) => void,
        onEnd: () => void,
        onError: (err: any) => void
    }, signal?: AbortSignal): Promise<void> {
        if (signal?.aborted) {
            return
        }

        const apiKey = this.getApiKey()
        if (!apiKey) {
            callbacks.onError('Missing API Key for Qwen TTS')
            return
        }

        let ws: WebSocket | null = null
        let finished = false
        let listenerCleanup: (() => void) | null = null
        let sessionTimeout: ReturnType<typeof setTimeout> | null = null
        let finishTimer: ReturnType<typeof setTimeout> | null = null

        const clearSessionTimeout = () => {
            if (sessionTimeout) {
                clearTimeout(sessionTimeout)
                sessionTimeout = null
            }
        }

        const clearFinishTimer = () => {
            if (finishTimer) {
                clearTimeout(finishTimer)
                finishTimer = null
            }
        }

        const onAbort = () => {
            if (finished) return
            finished = true
            disconnect()
        }

        const disconnect = () => {
            clearSessionTimeout()
            clearFinishTimer()
            signal?.removeEventListener('abort', onAbort)

            if (listenerCleanup) {
                try {
                    listenerCleanup()
                } catch (e) { }
                listenerCleanup = null
            }

            if (ws) {
                const conn = ws
                ws = null
                try {
                    Promise.resolve(conn.disconnect()).catch(() => { })
                } catch (e) { }
            }
        }

        const fail = (err: any) => {
            if (finished) return
            finished = true
            disconnect()
            callbacks.onError(err)
        }

        const succeed = () => {
            if (finished) return
            finished = true
            disconnect()
            callbacks.onEnd()
        }

        const armSessionTimeout = () => {
            clearSessionTimeout()
            sessionTimeout = setTimeout(() => {
                fail('Connection/Protocol timeout')
            }, SESSION_TIMEOUT_MS)
        }

        // Helper to Base64 decode
        const base64ToUint8Array = (base64: string) => {
            const binaryString = window.atob(base64)
            const len = binaryString.length
            const bytes = new Uint8Array(len)
            for (let i = 0; i < len; i++) {
                bytes[i] = binaryString.charCodeAt(i)
            }
            return bytes
        }

        signal?.addEventListener('abort', onAbort, { once: true })

        try {
            console.log('Connecting to Qwen TTS via Tauri WebSocket...');
            // Use Tauri WebSocket with Header Auth
            const url = `${this.getWebSocketUrl()}?model=${this.getModel()}`
            ws = await WebSocket.connect(url, {
                headers: {
                    Authorization: `bearer ${apiKey}`
                }
            });
        } catch (e) {
            if (finished || signal?.aborted) {
                disconnect()
                return
            }
            fail(e)
            return
        }

        if (finished || signal?.aborted) {
            disconnect()
            return
        }

        armSessionTimeout()

        const sendEvent = async (event: any) => {
            if (ws && !finished && !signal?.aborted) {
                try {
                    // Add event_id as per example
                    event.event_id = `event_${Date.now()}`
                    await ws.send(JSON.stringify(event))
                } catch (e) {
                    if (!finished && !signal?.aborted) {
                        console.error('Send event error', e)
                        fail(e)
                    }
                }
            }
        }

        let listenerHandle: any
        try {
            listenerHandle = await Promise.resolve(ws.addListener((msg: any) => {
                if (finished) return;

                if (msg.type === 'Text') {
                    try {
                        const event = JSON.parse(msg.data as string);
                        const type = event.type;

                        if (type === 'error') {
                            const errMsg = event.error?.message || 'Unknown Error'
                            if (event.error?.code) {
                                console.error('Qwen Error Code:', event.error.code)
                            }
                            fail(new Error(errMsg))
                        } else if (type === 'response.audio.delta') {
                            const b64 = event.delta
                            if (b64) {
                                armSessionTimeout()
                                const data = base64ToUint8Array(b64)
                                callbacks.onChunk(data)
                            }
                        } else if (type === 'response.done') {
                            // Response finished
                        } else if (type === 'session.finished') {
                            succeed()
                        }
                    } catch (err) {
                        console.error('Qwen TTS Msg Error', err)
                    }
                } else if (msg.type === 'Close') {
                    if (!finished) {
                        const closeData = msg.data as { code?: number, reason?: string } | undefined;
                        if (closeData?.code === 1000) {
                            succeed();
                        } else {
                            fail(new Error(`WebSocket closed: ${closeData?.code} ${closeData?.reason ?? ''}`));
                        }
                    }
                }
            }) as any);
        } catch (err) {
            if (!finished && !signal?.aborted) {
                fail(err)
            } else {
                disconnect()
            }
            return
        }

        if (typeof listenerHandle === 'function') {
            listenerCleanup = listenerHandle
        } else if (listenerHandle && typeof listenerHandle.unlisten === 'function') {
            listenerCleanup = () => listenerHandle.unlisten()
        } else if (listenerHandle && typeof listenerHandle.remove === 'function') {
            listenerCleanup = () => listenerHandle.remove()
        }

        if (finished || signal?.aborted) {
            disconnect()
            return
        }

        // 1. Update Session
        await sendEvent({
            type: "session.update",
            session: {
                voice: "Serena",
                mode: "server_commit",
                response_format: "pcm",
                sample_rate: 24000,
                language_type: "Auto"
            }
        })

        // 2. Send Text
        await sendEvent({
            type: "input_text_buffer.append",
            text: text
        })

        // 3. Finish (Delay slightly to allow processing)
        if (!finished && !signal?.aborted) {
            finishTimer = setTimeout(async () => {
                finishTimer = null
                await sendEvent({ type: "session.finish" })
            }, 1000)
        }
    }


    async ttsPromise(text: string, signal?: AbortSignal): Promise<Blob> {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(new Error('Aborted'))
                return
            }

            const chunks: Uint8Array[] = []
            let settled = false

            const onAbort = () => {
                if (settled) return
                settled = true
                reject(new Error('Aborted'))
            }

            const settle = (fn: () => void) => {
                if (settled) return
                settled = true
                signal?.removeEventListener('abort', onAbort)
                fn()
            }

            signal?.addEventListener('abort', onAbort, { once: true })

            this.stream(text, {
                onChunk: (data) => chunks.push(data),
                onEnd: () => {
                    // Concatenate all chunks
                    const totalLength = chunks.reduce((acc, chunk) => acc + chunk.length, 0)
                    const concatenated = new Uint8Array(totalLength)
                    let offset = 0
                    for (const chunk of chunks) {
                        concatenated.set(chunk, offset)
                        offset += chunk.length
                    }

                    // Add WAV header
                    const wavData = pcm16ToWav(concatenated, 24000, 1, 16)
                    settle(() => resolve(new Blob([wavData] as any, { type: 'audio/wav' })))
                },
                onError: (err) => settle(() => reject(err))
            }, signal).catch((err) => settle(() => reject(err)))
        })
    }
}
