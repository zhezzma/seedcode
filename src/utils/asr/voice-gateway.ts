import type { ASREngine } from './types.ts'

export const DEFAULT_VOICE_GATEWAY_ASR_MODEL = '@cf/openai/whisper-large-v3-turbo'

const CONNECT_TIMEOUT_MS = 10000
const FINAL_TIMEOUT_MS = 5000

export function resolveVoiceGatewayAsrToken(token: string): string {
    return token.trim()
}

export function buildVoiceGatewaySttUrl(baseUrl: string, token: string): string {
    const trimmedBaseUrl = baseUrl.trim().replace(/\/+$/, '')
    const normalizedBaseUrl = trimmedBaseUrl
        .replace(/^https:\/\//i, 'wss://')
        .replace(/^http:\/\//i, 'ws://')

    return `${normalizedBaseUrl}/ws/stt?provider=workers-ai&token=${encodeURIComponent(token)}`
}

export type ConnectionState = 'idle' | 'connecting' | 'ready' | 'streaming' | 'stopping' | 'closed'

interface VoiceGatewayConfig {
    token: string
    model: string
    baseUrl: string
    language: 'zh' | 'en'
}

export class VoiceGatewayASRService implements ASREngine {
    private ws: WebSocket | null = null
    private state: ConnectionState = 'idle'
    private onResultCallback: ((text: string, isFinal: boolean) => void) | null = null
    private onErrorCallback: ((error: Error) => void) | null = null
    private stopPromise: Promise<void> | null = null
    private stopResolver: (() => void) | null = null
    private finalTimeoutId: ReturnType<typeof setTimeout> | null = null
    private listenerCleanup: (() => void) | null = null
    private abortConnect: ((error?: Error) => void) | null = null
    private configSent: boolean = false
    private sessionConfig: VoiceGatewayConfig | null = null
    private sessionSeq: number = 0
    private startupCompleted: boolean = false
    private startupError: Error | null = null
    private readonly config: { baseUrl: string; token: string; model?: string; language?: 'zh' | 'en' }

    constructor(config: { baseUrl: string; token: string; model?: string; language?: 'zh' | 'en' }) {
        this.config = config
    }

    private getConfig(): VoiceGatewayConfig {
        return {
            token: resolveVoiceGatewayAsrToken(this.config.token),
            model: (this.config.model ?? '').trim() || DEFAULT_VOICE_GATEWAY_ASR_MODEL,
            baseUrl: this.config.baseUrl.trim(),
            language: this.config.language ?? 'zh',
        }
    }

    async start(
        onResult: (text: string, isFinal: boolean) => void,
        onError?: (error: Error) => void,
    ): Promise<void> {
        if (this.state === 'connecting' || this.state === 'ready' || this.state === 'streaming') {
            console.warn('Voice Gateway ASR is already running.')
            return
        }

        const config = this.getConfig()

        if (!config.token) {
            throw new Error('ASR token is missing. Please configure it in settings.')
        }

        if (!config.baseUrl) {
            throw new Error('Voice Gateway URL is missing. Please configure it in settings.')
        }

        const seq = ++this.sessionSeq
        const wsUrl = buildVoiceGatewaySttUrl(config.baseUrl, config.token)
        this.onResultCallback = onResult
        this.onErrorCallback = onError ?? null
        this.state = 'connecting'
        this.configSent = false
        this.sessionConfig = config
        this.startupCompleted = false
        this.startupError = null

        try {
            console.info('[VoiceGatewayASR] connecting', { model: config.model, language: config.language })
            const ws = new WebSocket(wsUrl)
            ws.binaryType = 'arraybuffer'
            this.ws = ws

            // 建连前同步挂好消息监听器，彻底消除 open 后微任务空窗期丢首帧 ready/error/close 的竞态
            // 注意：先同步执行 attachListener() 再 await waitForOpen(ws)，绝不在 waitForOpen 之前插微任务让 stop() 提前切入
            this.attachListener()
            await this.waitForOpen(ws)

            if (this.startupError) {
                const err = this.startupError
                this.startupError = null
                throw err
            }

            if (this.sessionSeq !== seq || this.ws !== ws) {
                throw new Error('Voice Gateway ASR connection closed during startup')
            }

            const stateAfterOpen = this.state as ConnectionState
            if (stateAfterOpen === 'closed' || stateAfterOpen === 'stopping') {
                throw new Error('Voice Gateway ASR connection closed during startup')
            }

            console.info('[VoiceGatewayASR] connected')
            await this.sendConfig(config.model)

            if (this.startupError) {
                const err = this.startupError
                this.startupError = null
                throw err
            }

            const stateAfterSetup = this.state as ConnectionState
            if (this.sessionSeq !== seq || this.ws !== ws || stateAfterSetup === 'closed' || stateAfterSetup === 'stopping') {
                throw new Error('Voice Gateway ASR connection closed during startup')
            }

            this.state = 'ready'
            this.startupCompleted = true
        } catch (error) {
            console.error('Failed to start Voice Gateway ASR:', error)
            const startError = error instanceof Error ? error : new Error(String(error))
            if (this.sessionSeq === seq) {
                this.cleanup()
            }
            throw startError
        } finally {
            this.startupError = null
        }
    }

    async sendAudio(pcmData: Int16Array): Promise<void> {
        if (
            !this.ws
            || this.ws.readyState !== WebSocket.OPEN
            || !this.configSent
            || (this.state !== 'connecting' && this.state !== 'ready' && this.state !== 'streaming')
        ) {
            return
        }

        const view = new Uint8Array(pcmData.buffer, pcmData.byteOffset, pcmData.byteLength)

        try {
            this.ws.send(view)
            if (this.state === 'connecting' || this.state === 'ready') {
                this.state = 'streaming'
            }
        } catch (error) {
            console.error('Failed to send Voice Gateway audio data:', error)
        }
    }

    async stop(): Promise<void> {
        if (this.stopPromise) {
            return this.stopPromise
        }

        if (
            !this.ws
            || this.state === 'idle'
            || this.state === 'closed'
            || this.state === 'connecting'
            || this.ws.readyState !== WebSocket.OPEN
        ) {
            this.cleanup()
            return
        }

        const sessionConfig = this.sessionConfig
        const language = sessionConfig?.language ?? this.getConfig().language
        this.state = 'stopping'

        this.stopPromise = new Promise<void>((resolve) => {
            this.stopResolver = resolve
        })

        this.finalTimeoutId = setTimeout(() => {
            this.finishStop()
        }, FINAL_TIMEOUT_MS)

        try {
            this.ws.send(JSON.stringify({
                type: 'audio_end',
                language,
            }))
        } catch (error) {
            console.error('Failed to send Voice Gateway audio_end:', error)
            this.finishStop()
        }

        return this.stopPromise
    }

    private waitForOpen(ws: WebSocket): Promise<void> {
        if (ws.readyState === WebSocket.OPEN) {
            return Promise.resolve()
        }

        return new Promise<void>((resolve, reject) => {
            let settled = false
            let connectTimeoutId: ReturnType<typeof setTimeout> | null = setTimeout(() => {
                settle(() => reject(new Error('Voice Gateway ASR connect timeout')))
            }, CONNECT_TIMEOUT_MS)

            const settle = (fn: () => void) => {
                if (settled) {
                    return
                }
                settled = true
                if (connectTimeoutId) {
                    clearTimeout(connectTimeoutId)
                    connectTimeoutId = null
                }
                ws.removeEventListener('open', onOpen)
                ws.removeEventListener('error', onError)
                ws.removeEventListener('close', onClose)
                if (this.abortConnect === abort) {
                    this.abortConnect = null
                }
                fn()
            }

            const onOpen = () => settle(() => resolve())
            const onError = () => settle(() => reject(new Error('Voice Gateway ASR WebSocket connection error')))
            const onClose = (event: CloseEvent) => {
                settle(() => reject(new Error(`Voice Gateway ASR closed during connect: ${event.code ?? 'unknown'} ${event.reason ?? ''}`.trim())))
            }
            const abort = (err?: Error) => {
                settle(() => reject(err ?? new Error('Voice Gateway ASR connection aborted')))
            }

            this.abortConnect = abort
            ws.addEventListener('open', onOpen)
            ws.addEventListener('error', onError)
            ws.addEventListener('close', onClose)
        })
    }

    private finishStop(): void {
        this.clearFinalTimeout()

        const resolve = this.stopResolver
        this.stopResolver = null
        this.stopPromise = null
        this.cleanup()
        resolve?.()
    }

    private clearFinalTimeout(): void {
        if (this.finalTimeoutId) {
            clearTimeout(this.finalTimeoutId)
            this.finalTimeoutId = null
        }
    }

    private async sendConfig(model: string): Promise<void> {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.configSent) {
            return
        }

        this.configSent = true
        const payload = {
            type: 'config',
            model,
        }
        this.ws.send(JSON.stringify(payload))
    }

    private attachListener(): void {
        const ws = this.ws
        if (!ws) {
            return
        }

        const onMessage = (event: MessageEvent) => {
            if (this.ws !== ws) {
                return
            }

            if (typeof event.data === 'string') {
                try {
                    const message = JSON.parse(event.data)
                    const messageType = String(message?.type || '').toLowerCase()

                    if (messageType === 'ready') {
                        this.state = 'ready'
                        return
                    }

                    if (messageType === 'error') {
                        const errorMessage = String(message?.error || message?.message || 'Unknown ASR error')
                        console.error('[VoiceGatewayASR] error:', errorMessage)
                        const err = new Error(`Voice Gateway ASR error: ${errorMessage}`)
                        if (!this.startupCompleted) {
                            this.startupError = err
                            this.cleanup(err)
                            return
                        }
                        const onError = this.onErrorCallback
                        if (this.state === 'stopping') {
                            this.finishStop()
                        } else {
                            this.cleanup()
                        }
                        onError?.(err)
                        return
                    }

                    const text = this.extractText(message)
                    const isFinal = Boolean(message?.isFinal ?? message?.final ?? messageType === 'final')

                    if (text) {
                        this.onResultCallback?.(text, isFinal)
                    }

                    if (isFinal) {
                        if (this.state === 'stopping') {
                            this.finishStop()
                        } else if (this.state !== 'closed') {
                            this.state = 'ready'
                        }
                    } else if (text && (this.state === 'ready' || this.state === 'streaming')) {
                        this.state = 'streaming'
                    }
                } catch (error) {
                    console.error('Failed to parse Voice Gateway message:', error)
                }
            }
            // Voice Gateway STT does not currently require binary server messages.
        }

        const onError = () => {
            if (this.ws !== ws) {
                return
            }
            console.error('[VoiceGatewayASR] websocket error')
        }

        const onClose = (event: CloseEvent) => {
            if (this.ws !== ws) {
                return
            }
            // 握手期的 close 由 waitForOpen 的 close listener 负责 reject start()，避免提前 cleanup 吞掉准确错误码
            if (this.abortConnect) {
                return
            }
            console.warn('[VoiceGatewayASR] close', { code: event.code, reason: event.reason })

            if (this.stopResolver) {
                this.finishStop()
                return
            }

            this.cleanup()
        }

        ws.addEventListener('message', onMessage)
        ws.addEventListener('error', onError)
        ws.addEventListener('close', onClose)

        this.listenerCleanup = () => {
            ws.removeEventListener('message', onMessage)
            ws.removeEventListener('error', onError)
            ws.removeEventListener('close', onClose)
        }
    }

    private cleanup(abortError?: Error): void {
        this.sessionSeq++
        this.clearFinalTimeout()

        const abortConnect = this.abortConnect
        this.abortConnect = null
        abortConnect?.(abortError)

        if (this.listenerCleanup) {
            try {
                this.listenerCleanup()
            } catch (error) {
                console.warn('Error removing Voice Gateway websocket listener:', error)
            }
            this.listenerCleanup = null
        }

        const ws = this.ws
        this.ws = null
        if (ws) {
            try {
                if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
                    ws.close()
                }
            } catch (error) {
                console.warn('Error closing Voice Gateway websocket:', error)
            }
        }

        this.state = 'closed'
        this.startupCompleted = false
        this.onResultCallback = null
        this.onErrorCallback = null
        this.configSent = false
        this.sessionConfig = null
    }

    private extractText(message: Record<string, any>): string {
        return String(
            message?.text
            ?? message?.transcript
            ?? message?.result?.text
            ?? message?.data?.text
            ?? '',
        )
    }
}
