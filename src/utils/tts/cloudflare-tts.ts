import type { BlobTTSEngine } from './types.ts'
import { postHttp } from '../http-client.ts'
import {
    buildCloudflareAiRunUrl,
    DEFAULT_CLOUDFLARE_BASE_URL,
    isOfficialCloudflareBaseUrl,
} from '../asr/cloudflare-asr.ts'

export const DEFAULT_CLOUDFLARE_TTS_MODEL = '@cf/deepgram/aura-1'
export const DEFAULT_CLOUDFLARE_TTS_SPEAKER = 'asteria'

function base64ToBytes(b64: string): Uint8Array {
    const binary = atob(b64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i)
    }
    return bytes
}

function isWavBytes(bytes: Uint8Array): boolean {
    return (
        bytes.length >= 12
        && bytes[0] === 0x52 // R
        && bytes[1] === 0x49 // I
        && bytes[2] === 0x46 // F
        && bytes[3] === 0x46 // F
        && bytes[8] === 0x57 // W
        && bytes[9] === 0x41 // A
        && bytes[10] === 0x56 // V
        && bytes[11] === 0x45 // E
    )
}

export class CloudflareTTS implements BlobTTSEngine {
    readonly streamFormat = 'blob' as const
    private readonly config: {
        baseUrl: string
        accountId?: string
        token: string
        model?: string
        voice?: string
        language?: 'zh' | 'en'
    }

    constructor(config: {
        baseUrl: string
        accountId?: string
        token: string
        model?: string
        voice?: string
        language?: 'zh' | 'en'
    }) {
        this.config = config
    }

    async ttsPromise(text: string, signal?: AbortSignal): Promise<Blob> {
        const trimmedText = text.trim()
        if (!trimmedText) {
            throw new Error('TTS text is empty')
        }

        const token = this.config.token.trim()
        if (!token) {
            throw new Error('Cloudflare API token is missing')
        }

        const baseUrl = this.config.baseUrl.trim() || DEFAULT_CLOUDFLARE_BASE_URL
        const accountId = (this.config.accountId ?? '').trim()
        if (isOfficialCloudflareBaseUrl(baseUrl) && !accountId) {
            throw new Error('Cloudflare Account ID is required for the official API')
        }

        const model = (this.config.model ?? '').trim() || DEFAULT_CLOUDFLARE_TTS_MODEL
        const language = this.config.language ?? 'zh'
        const voice = (this.config.voice ?? '').trim() || DEFAULT_CLOUDFLARE_TTS_SPEAKER

        const payload = model.toLowerCase().includes('melotts')
            ? { prompt: trimmedText, lang: language }
            : { text: trimmedText, speaker: voice, encoding: 'mp3' }

        const url = buildCloudflareAiRunUrl(baseUrl, accountId, model)
        const response = await postHttp(
            url,
            {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
            },
            JSON.stringify(payload),
            signal,
        )

        if (!response.ok) {
            const errText = response.text().trim()
            throw new Error(`Cloudflare TTS API error: HTTP ${response.status}${errText ? ` ${errText.slice(0, 200)}` : ''}`)
        }

        const contentType = response.contentType.toLowerCase()
        if (contentType.includes('application/json')) {
            const data = response.json<{
                result?: { audio?: string }
                audio?: string
                success?: boolean
                errors?: Array<{ message?: string }>
            }>()
            if (data?.success === false) {
                const detail = data.errors?.map((e) => e.message).filter(Boolean).join('; ')
                throw new Error(detail || 'Cloudflare TTS API error')
            }
            const b64 = data?.result?.audio ?? data?.audio
            if (!b64 || typeof b64 !== 'string') {
                throw new Error('No audio data in Cloudflare TTS response')
            }
            const bytes = base64ToBytes(b64)
            if (bytes.byteLength === 0) {
                throw new Error('Empty audio data in Cloudflare TTS response')
            }
            const mime = isWavBytes(bytes) ? 'audio/wav' : 'audio/mpeg'
            return new Blob([bytes as unknown as BufferSource], { type: mime })
        }

        const bytes = response.bytes
        if (bytes.byteLength === 0) {
            throw new Error('Empty audio data in Cloudflare TTS response')
        }
        const mime = isWavBytes(bytes)
            ? 'audio/wav'
            : (contentType.startsWith('audio/') ? contentType.split(';')[0] : 'audio/mpeg')
        return new Blob([bytes as unknown as BufferSource], { type: mime })
    }
}
