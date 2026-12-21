import {
  generateSecMsGecToken,
  generateMuid,
  TRUSTED_CLIENT_TOKEN,
  SEC_MS_GEC_VERSION,
  EDGE_TTS_ORIGIN,
  EDGE_TTS_USER_AGENT
} from './drm.ts'
import { isTauri } from '../environment.ts'
import type { CompressedTTSEngine } from './types'

export const DEFAULT_EDGE_TTS_VOICE = 'zh-CN-XiaoyiNeural'

export interface EdgeTtsVoiceOption {
  value: string
  lang: string
  labelZh: string
  labelEn: string
}

export const EDGE_TTS_VOICES: readonly EdgeTtsVoiceOption[] = [
  { value: 'zh-CN-XiaoyiNeural', lang: 'zh-CN', labelZh: '晓伊 · 女声（普通话）', labelEn: 'Xiaoyi · Female (Mandarin)' },
  { value: 'zh-CN-XiaoxiaoNeural', lang: 'zh-CN', labelZh: '晓晓 · 女声（普通话）', labelEn: 'Xiaoxiao · Female (Mandarin)' },
  { value: 'zh-CN-YunxiNeural', lang: 'zh-CN', labelZh: '云希 · 男声（普通话）', labelEn: 'Yunxi · Male (Mandarin)' },
  { value: 'zh-CN-YunyangNeural', lang: 'zh-CN', labelZh: '云扬 · 男声（新闻播音）', labelEn: 'Yunyang · Male (News)' },
  { value: 'zh-CN-YunjianNeural', lang: 'zh-CN', labelZh: '云健 · 男声（沉稳）', labelEn: 'Yunjian · Male (Steady)' },
  { value: 'zh-CN-YunxiaNeural', lang: 'zh-CN', labelZh: '云夏 · 男童声（普通话）', labelEn: 'Yunxia · Boy (Mandarin)' },
  { value: 'zh-CN-liaoning-XiaobeiNeural', lang: 'zh-CN', labelZh: '晓北 · 女声（东北话）', labelEn: 'Xiaobei · Female (Liaoning)' },
  { value: 'zh-CN-shaanxi-XiaoniNeural', lang: 'zh-CN', labelZh: '晓妮 · 女声（陕西话）', labelEn: 'Xiaoni · Female (Shaanxi)' },
  { value: 'zh-TW-HsiaoChenNeural', lang: 'zh-TW', labelZh: '晓臻 · 女声（台湾）', labelEn: 'HsiaoChen · Female (Taiwan)' },
  { value: 'zh-TW-YunJheNeural', lang: 'zh-TW', labelZh: '云哲 · 男声（台湾）', labelEn: 'YunJhe · Male (Taiwan)' },
  { value: 'zh-HK-HiuMaanNeural', lang: 'zh-HK', labelZh: '晓曼 · 女声（粤语）', labelEn: 'HiuMaan · Female (Cantonese)' },
  { value: 'zh-HK-WanLungNeural', lang: 'zh-HK', labelZh: '云龙 · 男声（粤语）', labelEn: 'WanLung · Male (Cantonese)' },
  { value: 'en-US-EmmaMultilingualNeural', lang: 'en-US', labelZh: 'Emma · 女声（多语言/美式英语）', labelEn: 'Emma · Female (Multilingual US)' },
  { value: 'en-US-AndrewMultilingualNeural', lang: 'en-US', labelZh: 'Andrew · 男声（多语言/美式英语）', labelEn: 'Andrew · Male (Multilingual US)' },
  { value: 'en-US-AvaMultilingualNeural', lang: 'en-US', labelZh: 'Ava · 女声（多语言/美式英语）', labelEn: 'Ava · Female (Multilingual US)' },
  { value: 'en-US-BrianMultilingualNeural', lang: 'en-US', labelZh: 'Brian · 男声（多语言/美式英语）', labelEn: 'Brian · Male (Multilingual US)' },
  { value: 'en-US-AriaNeural', lang: 'en-US', labelZh: 'Aria · 女声（美式英语）', labelEn: 'Aria · Female (US English)' },
  { value: 'en-GB-HollieNeural', lang: 'en-GB', labelZh: 'Hollie · 女声（英式英语）', labelEn: 'Hollie · Female (UK English)' },
  { value: 'en-GB-OliverNeural', lang: 'en-GB', labelZh: 'Oliver · 男声（英式英语）', labelEn: 'Oliver · Male (UK English)' },
]

export function resolveEdgeVoiceLang(voice?: string): string {
  const match = (voice ?? '').trim().match(/^([a-z]{2,3}-[A-Z]{2})\b/)
  return match ? match[1] : 'zh-CN'
}

export const EDGE_TTS_TAURI_ONLY_CODE = 'EDGE_TTS_TAURI_ONLY' as const

export class EdgeTtsTauriOnlyError extends Error {
  readonly code = EDGE_TTS_TAURI_ONLY_CODE

  constructor() {
    super('Edge TTS is only supported in the Tauri desktop/mobile app because browsers block custom WebSocket headers. Please switch TTS engine to Cloudflare Workers AI or Gemini TTS in settings.')
    this.name = 'EdgeTtsTauriOnlyError'
  }
}

export function isEdgeTtsTauriOnlyError(err: unknown): err is EdgeTtsTauriOnlyError {
  return (
    err instanceof EdgeTtsTauriOnlyError ||
    (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === EDGE_TTS_TAURI_ONLY_CODE)
  )
}

export function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;'
      case '<': return '&lt;'
      case '>': return '&gt;'
      case '"': return '&quot;'
      case "'": return '&apos;'
      default: return ch
    }
  })
}

interface TauriWebSocketConnection {
  send(message: string | number[]): Promise<void>
  addListener(cb: (msg: any) => void): () => void
  disconnect(): Promise<void>
}

type configure = {
  voice?: string
  lang?: string
  outputFormat?: string
  rate?: string
  pitch?: string
  volume?: string
  timeout?: number
}

const AUDIO_PATH_SEPARATOR = [80, 97, 116, 104, 58, 97, 117, 100, 105, 111, 13, 10] // "Path:audio\r\n"

class EdgeTTS implements CompressedTTSEngine {
  readonly streamFormat = 'compressed' as const
  private voice: string
  private lang: string
  private outputFormat: string
  private rate: string
  private pitch: string
  private volume: string
  private timeout: number

  constructor({
    voice = DEFAULT_EDGE_TTS_VOICE,
    lang,
    outputFormat = 'audio-24khz-48kbitrate-mono-mp3',
    rate = 'default',
    pitch = 'default',
    volume = 'default',
    timeout = 30000
  }: configure = {}) {
    const resolvedVoice = voice.trim() || DEFAULT_EDGE_TTS_VOICE
    this.voice = resolvedVoice
    this.lang = (lang && lang.trim()) || resolveEdgeVoiceLang(resolvedVoice)
    this.outputFormat = outputFormat
    this.rate = rate
    this.pitch = pitch
    this.volume = volume
    this.timeout = timeout
  }

  buildSsml(text: string): string {
    return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${escapeXml(this.lang)}">
          <voice name="${escapeXml(this.voice)}">
              <prosody rate="${escapeXml(this.rate)}" pitch="${escapeXml(this.pitch)}" volume="${escapeXml(this.volume)}">
                  ${escapeXml(text)}
              </prosody>
          </voice>
      </speak>`
  }

  async _connectWebSocket(signal?: AbortSignal): Promise<TauriWebSocketConnection | null> {
    if (signal?.aborted) {
      return null
    }

    if (!isTauri()) {
      throw new EdgeTtsTauriOnlyError()
    }

    const secToken = generateSecMsGecToken()
    if (signal?.aborted) {
      return null
    }

    const url = `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${secToken}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`

    // Tauri WebSocket Plugin - allows setting custom headers including User-Agent & Origin
    const { default: TauriWebSocket } = await import('@tauri-apps/plugin-websocket')
    if (signal?.aborted) {
      return null
    }

    const ws = await TauriWebSocket.connect(url, {
      headers: {
        "Pragma": "no-cache",
        "Cache-Control": "no-cache",
        "User-Agent": EDGE_TTS_USER_AGENT,
        "Origin": EDGE_TTS_ORIGIN,
        "Cookie": `muid=${generateMuid()};`,
        "Accept-Encoding": "gzip, deflate, br, zstd",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"
      }
    })

    if (signal?.aborted) {
      try {
        await ws.disconnect()
      } catch { }
      return null
    }

    return ws
  }

  async stream(text: string, callbacks: {
    onChunk: (data: Uint8Array) => void,
    onEnd: () => void,
    onError: (err: any) => void
  }, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return
    }

    let ws: TauriWebSocketConnection | null = null
    let listenerCleanup: (() => void) | null = null
    let finished = false
    let timeout: ReturnType<typeof setTimeout> | null = null

    const clearTimer = () => {
      if (timeout) {
        clearTimeout(timeout)
        timeout = null
      }
    }

    const armTimeout = () => {
      clearTimer()
      timeout = setTimeout(() => {
        fail('Timed out')
      }, this.timeout)
    }

    const onAbort = () => {
      if (finished) return
      finished = true
      cleanup()
    }

    const cleanup = () => {
      clearTimer()
      signal?.removeEventListener('abort', onAbort)
      if (listenerCleanup) {
        try {
          listenerCleanup()
        } catch { }
        listenerCleanup = null
      }
      if (ws) {
        const conn = ws
        ws = null
        try {
          Promise.resolve(conn.disconnect()).catch(() => { })
        } catch { }
      }
    }

    const fail = (err: any) => {
      if (finished) return
      finished = true
      cleanup()
      callbacks.onError(err)
    }

    const succeed = () => {
      if (finished) return
      finished = true
      cleanup()
      callbacks.onEnd()
    }

    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      ws = await this._connectWebSocket(signal)
    } catch (e) {
      if (finished || signal?.aborted) {
        cleanup()
        return
      }
      fail(e)
      return
    }

    if (!ws || finished || signal?.aborted) {
      cleanup()
      return
    }

    try {
      // 先挂监听器再发 speech.config / SSML，避免早期响应丢失且无需适配器缓冲队列
      listenerCleanup = ws.addListener((msg: any) => {
        if (finished) return

        if (msg.type === 'Binary') {
          armTimeout()
          const view = new Uint8Array(msg.data)
          let matchIndex = -1
          const searchLimit = Math.min(view.length, 256)

          for (let i = 0; i <= searchLimit - AUDIO_PATH_SEPARATOR.length; i++) {
            let match = true
            for (let j = 0; j < AUDIO_PATH_SEPARATOR.length; j++) {
              if (view[i + j] !== AUDIO_PATH_SEPARATOR[j]) { match = false; break }
            }
            if (match) { matchIndex = i; break }
          }

          if (matchIndex !== -1) {
            callbacks.onChunk(view.subarray(matchIndex + AUDIO_PATH_SEPARATOR.length))
          }
          return
        }

        if (msg.type === 'Text') {
          const data = typeof msg.data === 'string' ? msg.data : ''
          if (data.includes('Path:turn.end')) {
            succeed()
          } else {
            armTimeout()
          }
          return
        }

        if (msg.type === 'Close') {
          if (signal?.aborted) {
            cleanup()
            return
          }
          const code = msg.data?.code
          const reason = msg.data?.reason
          if (code === 1000) {
            succeed()
          } else {
            fail(new Error(`WebSocket closed: code=${code ?? 'unknown'}, reason=${reason || 'none'}`))
          }
        }
      })
    } catch (e) {
      if (finished || signal?.aborted) {
        cleanup()
        return
      }
      fail(e)
      return
    }

    if (finished || !ws || signal?.aborted) {
      cleanup()
      return
    }

    armTimeout()

    const configMessage = `Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n
            {
              "context": {
                "synthesis": {
                  "audio": {
                    "metadataoptions": {
                      "sentenceBoundaryEnabled": "false",
                      "wordBoundaryEnabled": "true"
                    },
                    "outputFormat": "${this.outputFormat}"
                  }
                }
              }
            }
          `

    const requestId = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)))
      .map(b => b.toString(16).padStart(2, '0')).join('')

    try {
      await ws.send(configMessage)
      if (finished || !ws || signal?.aborted) {
        return
      }
      await ws.send(
        `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n` +
        this.buildSsml(text)
      )
    } catch (e) {
      if (finished || signal?.aborted) {
        cleanup()
        return
      }
      fail(e)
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
        onEnd: () => settle(() => resolve(new Blob(chunks as unknown as BufferSource[], { type: 'audio/mpeg' }))),
        onError: (err) => settle(() => reject(err))
      }, signal).catch((err) => settle(() => reject(err)))
    })
  }
}

export { EdgeTTS }