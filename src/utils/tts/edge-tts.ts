import { generateSecMsGecToken, TRUSTED_CLIENT_TOKEN, CHROMIUM_FULL_VERSION } from './drm.ts'
import { isTauri } from '../environment.ts'
import { TTSEngine } from './types'

type configure = {
  voice?: string
  lang?: string
  outputFormat?: string
  rate?: string
  pitch?: string
  volume?: string
  timeout?: number
}

class EdgeTTS implements TTSEngine {
  readonly streamFormat = 'compressed' as const
  private voice: string
  private lang: string
  private outputFormat: string
  private rate: string
  private pitch: string
  private volume: string
  private timeout: number

  constructor({
    voice = 'zh-CN-XiaoyiNeural',
    lang = 'zh-CN',
    outputFormat = 'audio-24khz-48kbitrate-mono-mp3',
    rate = 'default',
    pitch = 'default',
    volume = 'default',
    timeout = 30000
  }: configure = {}) {
    this.voice = voice
    this.lang = lang
    this.outputFormat = outputFormat
    this.rate = rate
    this.pitch = pitch
    this.volume = volume
    this.timeout = timeout
  }

  async _connectWebSocket(signal?: AbortSignal): Promise<WebSocket | any> {
    if (signal?.aborted) {
      return null
    }

    const secToken = await generateSecMsGecToken()
    if (signal?.aborted) {
      return null
    }

    const url = `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${secToken}&Sec-MS-GEC-Version=1-${CHROMIUM_FULL_VERSION}`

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

    if (isTauri()) {
      // Tauri WebSocket Plugin - allows setting custom headers including User-Agent
      const module = await import('@tauri-apps/plugin-websocket')
      const TauriWebSocket = module.default

      const ws = await TauriWebSocket.connect(url, {
        headers: {
          "Pragma": "no-cache",
          "Cache-Control": "no-cache",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 Edg/144.0.0.0",
          "Origin": "http://localhost:18081",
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

      // Message queue for early messages before handler is set
      let messageQueue: any[] = []
      let messageHandler: ((ev: MessageEvent) => void) | null = null
      let closeHandler: ((ev: CloseEvent) => void) | null = null
      let pendingClose: CloseEvent | null = null
      let listenerCleanup: (() => void) | null = null

      const adapter: any = {
        readyState: 1,
        send: async (data: string | ArrayBuffer | Uint8Array) => {
          if (typeof data === 'string') {
            await ws.send(data)
          } else if (data instanceof ArrayBuffer) {
            await ws.send(Array.from(new Uint8Array(data)))
          } else if ((data as any) instanceof Uint8Array) {
            await ws.send(Array.from(data))
          }
        },
        close: () => {
          messageHandler = null
          messageQueue = []
          closeHandler = null
          pendingClose = null
          adapter.readyState = 3
          adapter.onerror = null
          adapter.onclose = null
          if (listenerCleanup) {
            try {
              listenerCleanup()
            } catch { }
            listenerCleanup = null
          }
          try {
            Promise.resolve(ws.disconnect()).catch(() => { })
          } catch { }
        },
        set onmessage(handler: ((ev: MessageEvent) => void) | null) {
          messageHandler = handler
          if (handler) {
            while (messageQueue.length > 0) {
              handler(messageQueue.shift())
            }
          }
        },
        onerror: null as any,
        get onclose() {
          return closeHandler
        },
        set onclose(handler: ((ev: CloseEvent) => void) | null) {
          closeHandler = handler
          if (handler && pendingClose) {
            const ev = pendingClose
            pendingClose = null
            handler(ev)
          }
        }
      }

      try {
        const listenerHandle = await Promise.resolve(ws.addListener((msg: any) => {
          if (msg.type === 'Text') {
            const event = { data: msg.data } as MessageEvent
            if (messageHandler) messageHandler(event)
            else messageQueue.push(event)
          } else if (msg.type === 'Binary') {
            const event = { data: new Uint8Array(msg.data).buffer } as MessageEvent
            if (messageHandler) messageHandler(event)
            else messageQueue.push(event)
          } else if (msg.type === 'Close') {
            adapter.readyState = 3
            const event = { code: msg.data?.code, reason: msg.data?.reason, wasClean: true } as CloseEvent
            if (closeHandler) {
              closeHandler(event)
            } else {
              pendingClose = event
            }
          }
        }) as any)

        if (typeof listenerHandle === 'function') {
          listenerCleanup = listenerHandle
        } else if (listenerHandle && typeof listenerHandle.unlisten === 'function') {
          listenerCleanup = () => listenerHandle.unlisten()
        } else if (listenerHandle && typeof listenerHandle.remove === 'function') {
          listenerCleanup = () => listenerHandle.remove()
        }

        if (signal?.aborted) {
          adapter.close()
          return null
        }

        await ws.send(configMessage)
        return adapter
      } catch (err) {
        adapter.close()
        throw err
      }

    } else {
      // Standard WebSocket for browsers
      const ws = new WebSocket(url)
      ws.binaryType = 'arraybuffer'

      return new Promise((resolve, reject) => {
        const cleanupHandshake = () => {
          signal?.removeEventListener('abort', onAbort)
        }

        const onAbort = () => {
          cleanupHandshake()
          ws.onopen = null
          ws.onerror = null
          ws.onclose = null
          try {
            ws.close()
          } catch { }
          resolve(null)
        }

        signal?.addEventListener('abort', onAbort, { once: true })

        ws.onopen = () => {
          cleanupHandshake()
          if (signal?.aborted) {
            try {
              ws.close()
            } catch { }
            resolve(null)
            return
          }
          try {
            ws.send(configMessage)
          } catch (err) {
            try {
              ws.close()
            } catch { }
            reject(err)
            return
          }
          resolve(ws)
        }
        ws.onerror = () => {
          cleanupHandshake()
          if (signal?.aborted) {
            resolve(null)
            return
          }
          reject(new Error(`WebSocket connection failed`))
        }
        ws.onclose = (e) => {
          cleanupHandshake()
          if (signal?.aborted) {
            resolve(null)
            return
          }
          reject(new Error(`WebSocket closed: code=${e.code}, reason=${e.reason || 'none'}`))
        }
      })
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

    let wsConnect: WebSocket | any = null
    let finished = false
    let timeout: ReturnType<typeof setTimeout> | null = null

    const clearTimer = () => {
      if (timeout) {
        clearTimeout(timeout)
        timeout = null
      }
    }

    const onAbort = () => {
      if (finished) return
      finished = true
      cleanup()
    }

    const cleanup = () => {
      clearTimer()
      signal?.removeEventListener('abort', onAbort)
      if (wsConnect) {
        const conn = wsConnect
        wsConnect = null
        try {
          conn.onmessage = null
          conn.onerror = null
          conn.onclose = null
          conn.close()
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
      wsConnect = await this._connectWebSocket(signal)
    } catch (e) {
      if (finished || signal?.aborted) {
        cleanup()
        return
      }
      fail(e)
      return
    }

    if (!wsConnect || finished || signal?.aborted) {
      cleanup()
      return
    }

    timeout = setTimeout(() => {
      fail('Timed out')
    }, this.timeout)

    wsConnect.onmessage = (event: MessageEvent) => {
      if (finished) return
      const data = event.data
      if (data instanceof ArrayBuffer) {
        const view = new Uint8Array(data)
        // Find "Path:audio\r\n" separator
        const separator = [80, 97, 116, 104, 58, 97, 117, 100, 105, 111, 13, 10]
        let matchIndex = -1
        const searchLimit = Math.min(view.length, 256)

        for (let i = 0; i < searchLimit - separator.length; i++) {
          let match = true
          for (let j = 0; j < separator.length; j++) {
            if (view[i + j] !== separator[j]) { match = false; break }
          }
          if (match) { matchIndex = i; break }
        }

        if (matchIndex !== -1) {
          callbacks.onChunk(view.slice(matchIndex + separator.length))
        }
      } else if (typeof data === 'string' && data.includes('Path:turn.end')) {
        succeed()
      }
    }

    wsConnect.onerror = (error: any) => {
      if (finished || signal?.aborted) {
        cleanup()
        return
      }
      fail(error)
    }

    wsConnect.onclose = (event: CloseEvent) => {
      if (finished || signal?.aborted) {
        cleanup()
        return
      }
      if (event?.code === 1000) {
        succeed()
      } else {
        fail(new Error(`WebSocket closed: code=${event?.code ?? 'unknown'}, reason=${event?.reason || 'none'}`))
      }
    }

    if (finished || !wsConnect) {
      return
    }

    if ('readyState' in wsConnect && wsConnect.readyState >= WebSocket.CLOSING) {
      fail(new Error('WebSocket closed before sending SSML'))
      return
    }

    const requestId = Array.from(window.crypto.getRandomValues(new Uint8Array(16)))
      .map(b => b.toString(16).padStart(2, '0')).join('')

    try {
      await wsConnect.send(`X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n` +
        `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${this.lang}">
          <voice name="${this.voice}">
              <prosody rate="${this.rate}" pitch="${this.pitch}" volume="${this.volume}">
                  ${text}
              </prosody>
          </voice>
      </speak>`)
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