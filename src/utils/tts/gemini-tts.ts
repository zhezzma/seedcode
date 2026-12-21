import type { PcmTTSEngine, TTSStreamCallbacks } from './types.ts'
import { postHttp } from '../http-client.ts'

export const DEFAULT_GEMINI_TTS_BASE_URL = 'https://generativelanguage.googleapis.com'
export const DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.1-flash-tts-preview'
export const DEFAULT_GEMINI_TTS_VOICE = 'Aoede'

export function buildGeminiTtsUrl(baseUrl: string, model: string): string {
    const trimmedBase = baseUrl.trim().replace(/\/+$/, '') || DEFAULT_GEMINI_TTS_BASE_URL
    const normalizedBase = /^https?:\/\//i.test(trimmedBase) ? trimmedBase : `https://${trimmedBase}`
    const trimmedModel = (model.trim() || DEFAULT_GEMINI_TTS_MODEL).replace(/^models\//i, '')

    if (/\/v1beta\/models$/i.test(normalizedBase)) {
        return `${normalizedBase}/${encodeURIComponent(trimmedModel)}:generateContent`
    }

    if (/\/v1beta$/i.test(normalizedBase)) {
        return `${normalizedBase}/models/${encodeURIComponent(trimmedModel)}:generateContent`
    }

    return `${normalizedBase}/v1beta/models/${encodeURIComponent(trimmedModel)}:generateContent`
}

function base64ToBytes(b64: string): Uint8Array {
    const binary = atob(b64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i)
    }
    return bytes
}

export class GeminiTTS implements PcmTTSEngine {
    readonly streamFormat = 'pcm' as const
    private readonly config: {
        baseUrl: string
        token: string
        model?: string
        voice?: string
    }

    constructor(config: {
        baseUrl: string
        token: string
        model?: string
        voice?: string
    }) {
        this.config = config
    }

    async stream(
        text: string,
        callbacks: TTSStreamCallbacks,
        signal?: AbortSignal,
    ): Promise<void> {
        if (signal?.aborted) {
            return
        }

        const trimmedText = text.trim()
        if (!trimmedText) {
            callbacks.onError(new Error('TTS text is empty'))
            return
        }

        const token = this.config.token.trim()
        if (!token) {
            callbacks.onError(new Error('Gemini API key is missing'))
            return
        }

        const baseUrl = this.config.baseUrl.trim() || DEFAULT_GEMINI_TTS_BASE_URL
        const model = (this.config.model ?? '').trim() || DEFAULT_GEMINI_TTS_MODEL
        const voiceName = (this.config.voice ?? '').trim() || DEFAULT_GEMINI_TTS_VOICE
        const url = buildGeminiTtsUrl(baseUrl, model)

        try {
            const response = await postHttp(
                url,
                {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': token,
                },
                JSON.stringify({
                    contents: [
                        {
                            parts: [
                                {
                                    text: `Say the following: ${trimmedText}`,
                                },
                            ],
                        },
                    ],
                    generationConfig: {
                        responseModalities: ['AUDIO'],
                        speechConfig: {
                            voiceConfig: {
                                prebuiltVoiceConfig: {
                                    voiceName,
                                },
                            },
                        },
                    },
                }),
                signal,
            )

            if (signal?.aborted) {
                return
            }

            if (!response.ok) {
                const errText = response.text().trim()
                throw new Error(`Gemini TTS API error: HTTP ${response.status}${errText ? ` ${errText.slice(0, 200)}` : ''}`)
            }

            const data = response.json<{
                candidates?: Array<{
                    content?: {
                        parts?: Array<{
                            inlineData?: { mimeType?: string; data?: string }
                        }>
                    }
                }>
            }>()

            if (signal?.aborted) {
                return
            }

            const parts = data.candidates?.[0]?.content?.parts ?? []
            const chunks: Uint8Array[] = []
            for (const part of parts) {
                const b64 = part.inlineData?.data
                if (b64) {
                    chunks.push(base64ToBytes(b64))
                }
            }
            const totalLen = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
            if (totalLen === 0) {
                throw new Error('No audio data in Gemini TTS response')
            }

            const bytes = new Uint8Array(totalLen)
            let offset = 0
            for (const chunk of chunks) {
                bytes.set(chunk, offset)
                offset += chunk.byteLength
            }
            callbacks.onChunk(bytes)
            callbacks.onEnd()
        } catch (err: unknown) {
            if (signal?.aborted) {
                return
            }
            callbacks.onError(err instanceof Error ? err : new Error(String(err)))
        }
    }
}
