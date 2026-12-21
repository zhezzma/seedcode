import type { PcmTTSEngine, TTSStreamCallbacks } from './types.ts'

export const DEFAULT_GEMINI_TTS_BASE_URL = 'https://generativelanguage.googleapis.com'
export const DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.1-flash-tts-preview'
export const DEFAULT_GEMINI_TTS_VOICE = 'Aoede'

export function buildGeminiTtsUrl(baseUrl: string, model: string): string {
    const trimmedBase = baseUrl.trim().replace(/\/+$/, '') || DEFAULT_GEMINI_TTS_BASE_URL
    const trimmedModel = (model.trim() || DEFAULT_GEMINI_TTS_MODEL).replace(/^models\//i, '')

    if (/\/v1beta\/models$/i.test(trimmedBase)) {
        return `${trimmedBase}/${encodeURIComponent(trimmedModel)}:generateContent`
    }

    return `${trimmedBase}/v1beta/models/${encodeURIComponent(trimmedModel)}:generateContent`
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
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': token,
                },
                body: JSON.stringify({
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
            })

            if (signal?.aborted) {
                return
            }

            if (!response.ok) {
                const errText = await response.text().catch(() => '')
                throw new Error(`Gemini TTS API error: HTTP ${response.status}${errText ? ` ${errText.slice(0, 200)}` : ''}`)
            }

            const data = (await response.json()) as {
                candidates?: Array<{
                    content?: {
                        parts?: Array<{
                            inlineData?: { mimeType?: string; data?: string }
                        }>
                    }
                }>
            }

            if (signal?.aborted) {
                return
            }

            const audioPart = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)
            const b64 = audioPart?.inlineData?.data
            if (!b64) {
                throw new Error('No audio data in Gemini TTS response')
            }

            const bytes = base64ToBytes(b64)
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
