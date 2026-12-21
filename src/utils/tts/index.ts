import type { TTSEngine } from './types'
import { QwenTTS } from './qwen-tts'
import { EdgeTTS } from './edge-tts'
import { VoiceGatewayTTS } from './voice-gateway'

export function createTTSEngine(
    type: string,
    config: { baseUrl: string; token: string; model: string; language?: 'zh' | 'en' },
): TTSEngine {
    if (type === 'qwen') {
        return new QwenTTS(config)
    }

    if (type === 'voice-gateway') {
        return new VoiceGatewayTTS(config)
    }

    // Default to EdgeTTS
    return new EdgeTTS()
}
