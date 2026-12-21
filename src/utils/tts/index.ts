import type { TTSEngine } from './types.ts'
import { EdgeTTS } from './edge-tts.ts'
import { CloudflareTTS } from './cloudflare-tts.ts'
import { GeminiTTS } from './gemini-tts.ts'

export function createTTSEngine(
    type: string,
    config: { baseUrl: string; accountId?: string; token: string; model: string; voice?: string; language?: 'zh' | 'en' },
): TTSEngine {
    if (type === 'cloudflare') {
        return new CloudflareTTS(config)
    }

    if (type === 'gemini') {
        return new GeminiTTS(config)
    }

    // Default to EdgeTTS
    return new EdgeTTS({ voice: config.voice })
}
