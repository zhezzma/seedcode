import type { ASREngine, ASRStopOptions } from './types.ts'
import { postHttp } from '../http-client.ts'

export const DEFAULT_CLOUDFLARE_BASE_URL = 'https://api.cloudflare.com'
export const DEFAULT_CLOUDFLARE_ASR_MODEL = '@cf/openai/whisper-large-v3-turbo'

export function isOfficialCloudflareBaseUrl(baseUrl: string): boolean {
    const trimmed = baseUrl.trim().replace(/\/+$/, '')
    if (!trimmed) {
        return false
    }
    try {
        const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
        if (parsed.hostname.toLowerCase() !== 'api.cloudflare.com') {
            return false
        }
        return !/\/client\/v4\/accounts\/[^/]+\/ai\/run\/?$/i.test(parsed.pathname)
    } catch {
        return false
    }
}

export function buildCloudflareAiRunUrl(baseUrl: string, accountId: string, model: string): string {
    const trimmedBase = baseUrl.trim().replace(/\/+$/, '') || DEFAULT_CLOUDFLARE_BASE_URL
    const normalizedBase = /^https?:\/\//i.test(trimmedBase) ? trimmedBase : `https://${trimmedBase}`
    const normalizedModel = model.trim().replace(/^\/+/, '')

    if (/\/ai\/run$/i.test(normalizedBase)) {
        return `${normalizedBase}/${normalizedModel}`
    }

    const effectiveAccountId = accountId.trim() || 'proxy'
    if (/\/client\/v4$/i.test(normalizedBase)) {
        return `${normalizedBase}/accounts/${encodeURIComponent(effectiveAccountId)}/ai/run/${normalizedModel}`
    }

    return `${normalizedBase}/client/v4/accounts/${encodeURIComponent(effectiveAccountId)}/ai/run/${normalizedModel}`
}

export function pcmToWav(pcm: Uint8Array, sampleRate: number): Uint8Array {
    const numChannels = 1
    const bitsPerSample = 16
    const byteRate = (sampleRate * numChannels * bitsPerSample) / 8
    const blockAlign = (numChannels * bitsPerSample) / 8
    const dataLen = pcm.length
    const buf = new ArrayBuffer(44 + dataLen)
    const view = new DataView(buf)

    const writeStr = (offset: number, str: string) => {
        for (let i = 0; i < str.length; i++) {
            view.setUint8(offset + i, str.charCodeAt(i))
        }
    }

    writeStr(0, 'RIFF')
    view.setUint32(4, 36 + dataLen, true)
    writeStr(8, 'WAVE')
    writeStr(12, 'fmt ')
    view.setUint32(16, 16, true)
    view.setUint16(20, 1, true)
    view.setUint16(22, numChannels, true)
    view.setUint32(24, sampleRate, true)
    view.setUint32(28, byteRate, true)
    view.setUint16(32, blockAlign, true)
    view.setUint16(34, bitsPerSample, true)
    writeStr(36, 'data')
    view.setUint32(40, dataLen, true)

    const result = new Uint8Array(buf)
    result.set(pcm, 44)
    return result
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
    const chunkSize = 0x8000
    let binary = ''
    for (let i = 0; i < bytes.length; i += chunkSize) {
        const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
        binary += String.fromCharCode(...slice)
    }
    return btoa(binary)
}

interface CloudflareAsrConfig {
    baseUrl: string
    accountId: string
    token: string
    model: string
    language: 'zh' | 'en'
}

interface CloudflareAiResponse {
    result?: {
        text?: string
        transcription_info?: {
            text?: string
        }
    }
    text?: string
    success?: boolean
    errors?: Array<{ message?: string }>
}

export class CloudflareASRService implements ASREngine {
    private readonly config: {
        baseUrl: string
        accountId?: string
        token: string
        model?: string
        language?: 'zh' | 'en'
    }
    private active = false
    private pcmChunks: Uint8Array[] = []
    private onResultCallback: ((text: string, isFinal: boolean) => void) | null = null
    private onErrorCallback: ((error: Error) => void) | null = null
    private sessionConfig: CloudflareAsrConfig | null = null
    private sessionAbortController: AbortController | null = null
    private transcribeChain: Promise<void> = Promise.resolve()

    constructor(config: {
        baseUrl: string
        accountId?: string
        token: string
        model?: string
        language?: 'zh' | 'en'
    }) {
        this.config = config
    }

    private getConfig(): CloudflareAsrConfig {
        return {
            baseUrl: this.config.baseUrl.trim() || DEFAULT_CLOUDFLARE_BASE_URL,
            accountId: (this.config.accountId ?? '').trim(),
            token: this.config.token.trim(),
            model: (this.config.model ?? '').trim() || DEFAULT_CLOUDFLARE_ASR_MODEL,
            language: this.config.language ?? 'zh',
        }
    }

    async start(
        onResult: (text: string, isFinal: boolean) => void,
        onError?: (error: Error) => void,
    ): Promise<void> {
        const config = this.getConfig()
        if (!config.token) {
            throw new Error('Cloudflare API token is missing. Please configure it in settings.')
        }
        if (!config.baseUrl) {
            throw new Error('Cloudflare Base URL is missing. Please configure it in settings.')
        }
        if (isOfficialCloudflareBaseUrl(config.baseUrl) && !config.accountId) {
            throw new Error('Cloudflare Account ID is required for the official API.')
        }

        if (this.sessionAbortController) {
            this.sessionAbortController.abort()
            this.sessionAbortController = null
        }

        this.pcmChunks = []
        this.onResultCallback = onResult
        this.onErrorCallback = onError ?? null
        this.sessionConfig = config
        this.sessionAbortController = new AbortController()
        this.transcribeChain = Promise.resolve()
        this.active = true
    }

    sendAudio(pcmData: Int16Array): void {
        if (!this.active || pcmData.byteLength === 0) {
            return
        }
        const copy = new Uint8Array(pcmData.byteLength)
        copy.set(new Uint8Array(pcmData.buffer, pcmData.byteOffset, pcmData.byteLength))
        this.pcmChunks.push(copy)
    }

    private enqueueTranscription(chunks: Uint8Array[]): Promise<void> {
        const config = this.sessionConfig
        const onResult = this.onResultCallback
        const onError = this.onErrorCallback
        const controller = this.sessionAbortController
        if (!config || !controller || controller.signal.aborted || chunks.length === 0) {
            return this.transcribeChain
        }

        const totalLen = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
        if (totalLen === 0) {
            return this.transcribeChain
        }

        const rawPcm = new Uint8Array(totalLen)
        let offset = 0
        for (const chunk of chunks) {
            rawPcm.set(chunk, offset)
            offset += chunk.byteLength
        }

        const wav = pcmToWav(rawPcm, 16000)
        const modelLower = config.model.toLowerCase()
        const body = modelLower.includes('whisper-large') || modelLower.includes('turbo')
            ? { audio: uint8ArrayToBase64(wav), language: config.language }
            : { audio: Array.from(wav) }

        const url = buildCloudflareAiRunUrl(config.baseUrl, config.accountId, config.model)
        const payload = JSON.stringify(body)

        const run = async () => {
            if (controller.signal.aborted) {
                return
            }
            try {
                const response = await postHttp(
                    url,
                    {
                        Authorization: `Bearer ${config.token}`,
                        'Content-Type': 'application/json',
                    },
                    payload,
                    controller.signal,
                )

                if (controller.signal.aborted) {
                    return
                }

                const rawText = response.text()
                let data: CloudflareAiResponse | null = null
                if (rawText.trim()) {
                    try {
                        data = JSON.parse(rawText) as CloudflareAiResponse
                    } catch {
                        data = null
                    }
                }

                if (!response.ok || data?.success === false) {
                    const detail = data?.errors?.map((e) => e.message).filter(Boolean).join('; ')
                    const fallback = rawText.trim().slice(0, 200)
                    throw new Error(detail || `Cloudflare ASR API error: HTTP ${response.status}${fallback ? ` ${fallback}` : ''}`)
                }

                if (!data) {
                    throw new Error('Cloudflare ASR API returned non-JSON response')
                }

                const text = String(
                    data.result?.text
                    ?? data.result?.transcription_info?.text
                    ?? data.text
                    ?? '',
                ).trim()

                if (text && !controller.signal.aborted) {
                    onResult?.(text, true)
                }
            } catch (err: unknown) {
                if (controller.signal.aborted) {
                    return
                }
                const error = err instanceof Error ? err : new Error(String(err))
                onError?.(error)
            }
        }

        const next = this.transcribeChain.then(run, run)
        this.transcribeChain = next
        return next
    }

    async flush(): Promise<void> {
        if (!this.active) {
            return
        }
        const chunks = this.pcmChunks
        this.pcmChunks = []
        if (chunks.length === 0) {
            await this.transcribeChain
            return
        }
        await this.enqueueTranscription(chunks)
    }

    async cancel(): Promise<void> {
        this.active = false
        this.pcmChunks = []
        if (this.sessionAbortController) {
            this.sessionAbortController.abort()
            this.sessionAbortController = null
        }
        this.sessionConfig = null
        this.onResultCallback = null
        this.onErrorCallback = null
        this.transcribeChain = Promise.resolve()
    }

    async stop(options?: ASRStopOptions): Promise<void> {
        const wasActive = this.active
        this.active = false

        const chunks = this.pcmChunks
        this.pcmChunks = []
        const controller = this.sessionAbortController

        let waitPromise = this.transcribeChain
        if (wasActive && !options?.discardBuffered && chunks.length > 0) {
            waitPromise = this.enqueueTranscription(chunks)
        }

        await waitPromise

        if (this.sessionAbortController === controller) {
            this.sessionConfig = null
            this.onResultCallback = null
            this.onErrorCallback = null
            this.sessionAbortController = null
        }
    }
}
