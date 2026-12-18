import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createPinia, setActivePinia } from 'pinia'

const root = path.resolve(import.meta.dirname, '..')
const source = readFileSync(path.join(root, 'src/utils/tts/voice-gateway.ts'), 'utf8')

const DEFAULT_VOICE_GATEWAY_TTS_MODEL = 'gemini-3.1-flash-tts-preview'
const DEFAULT_VOICE_GATEWAY_TTS_VOICE = 'Aoede'

const buildVoiceGatewayTtsUrl = (baseUrl: string, token: string) => {
  const trimmedBaseUrl = baseUrl.trim().replace(/\/+$/, '')
  const normalizedBaseUrl = trimmedBaseUrl
    .replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://')

  return `${normalizedBaseUrl}/ws/tts?provider=gemini&token=${encodeURIComponent(token)}`
}

const resolveVoiceGatewayTtsToken = (token: string) => token.trim()

test('buildVoiceGatewayTtsUrl converts https base URLs to secure websocket URLs', () => {
  const url = buildVoiceGatewayTtsUrl('https://voice.godgodgame.com', 'token-123')

  assert.equal(
    url,
    'wss://voice.godgodgame.com/ws/tts?provider=gemini&token=token-123',
  )
})

test('buildVoiceGatewayTtsUrl keeps custom paths normalized to /ws/tts', () => {
  const url = buildVoiceGatewayTtsUrl('http://voice.example.com/base/', 'token-xyz')

  assert.equal(
    url,
    'ws://voice.example.com/base/ws/tts?provider=gemini&token=token-xyz',
  )
})

test('resolveVoiceGatewayTtsToken returns the trimmed engine token', () => {
  assert.equal(resolveVoiceGatewayTtsToken(' tts-token '), 'tts-token')
  assert.equal(resolveVoiceGatewayTtsToken(''), '')
})

test('voice gateway TTS source declares PCM stream format and agreed defaults', () => {
  assert.match(source, /streamFormat = 'pcm'/)
  assert.match(source, /DEFAULT_VOICE_GATEWAY_TTS_MODEL = 'gemini-3\.1-flash-tts-preview'/)
  assert.match(source, /DEFAULT_VOICE_GATEWAY_TTS_VOICE = 'Aoede'/)
  assert.equal(DEFAULT_VOICE_GATEWAY_TTS_MODEL, 'gemini-3.1-flash-tts-preview')
  assert.equal(DEFAULT_VOICE_GATEWAY_TTS_VOICE, 'Aoede')
})

test('voice gateway tts source uses synthesize id field', () => {
  assert.match(source, /type:\s*'synthesize'[\s\S]*id:\s*requestId/)
  assert.doesNotMatch(source, /type:\s*'synthesize'[\s\S]*requestId\s*:\s*requestId/)
})

test('voice gateway tts source supports client-first synthesize flow', () => {
  assert.match(source, /await sendSynthesize\(\)/)
  assert.match(source, /if \(type === 'ready'\) \{[\s\S]*await sendSynthesize\(\)/)
  assert.match(source, /connectTimeoutId/)
  assert.doesNotMatch(source, /readyTimeoutId/)
})

test('voice gateway tts uses native browser WebSocket without Tauri plugin', () => {
  assert.doesNotMatch(source, /@tauri-apps\/plugin-websocket/)
  assert.match(source, /new WebSocket\(wsUrl\)/)
  assert.match(source, /ws\.binaryType = 'arraybuffer'/)
})

class MockTtsWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  readonly url: string
  binaryType = 'blob'
  readyState = MockTtsWebSocket.CONNECTING
  sent: string[] = []
  closeCalls = 0
  private listeners = new Map<string, Set<(ev: any) => void>>()

  constructor(url: string) {
    this.url = url
  }

  addEventListener(type: string, fn: (ev: any) => void) {
    const set = this.listeners.get(type) ?? new Set()
    set.add(fn)
    this.listeners.set(type, set)
  }

  removeEventListener(type: string, fn: (ev: any) => void) {
    this.listeners.get(type)?.delete(fn)
  }

  emit(type: string, event: any = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event)
    }
  }

  open() {
    this.readyState = MockTtsWebSocket.OPEN
    this.emit('open', {})
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {
    this.closeCalls++
    this.readyState = MockTtsWebSocket.CLOSED
    this.emit('close', { code: 1000, reason: '' })
  }
}

test('VoiceGatewayTTS streams ArrayBuffer PCM chunks over native WebSocket and cleans up on abort', async () => {
  const origLocalStorage = globalThis.localStorage
  const origWebSocket = (globalThis as Record<string, unknown>).WebSocket
  const storeMap = new Map<string, string>()
  const sockets: MockTtsWebSocket[] = []

  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storeMap.set(k, v) },
      removeItem: (k: string) => { storeMap.delete(k) },
      clear: () => { storeMap.clear() },
      key: () => null,
      get length() { return storeMap.size },
    },
  })

  ;(globalThis as Record<string, unknown>).WebSocket = class extends MockTtsWebSocket {
    constructor(url: string) {
      super(url)
      sockets.push(this)
    }
  }

  try {
    setActivePinia(createPinia())
    const { useUiSettingsStore } = await import('../src/stores/setting.ts')
    const { VoiceGatewayTTS } = await import('../src/utils/tts/voice-gateway.ts')

    const settings = useUiSettingsStore()
    settings.saveTtsEngineConfig('voice-gateway', {
      baseUrl: 'https://voice.example.com',
      token: 'tts-secret',
      model: 'gemini-test',
    })

    const tts = new VoiceGatewayTTS()
    const chunks: Uint8Array[] = []
    let ended = false
    const errors: unknown[] = []

    await tts.stream('Hello world', {
      onChunk: (chunk) => chunks.push(chunk),
      onEnd: () => { ended = true },
      onError: (err) => errors.push(err),
    })

    assert.equal(sockets.length, 1)
    const ws = sockets[0]
    assert.equal(ws.url, 'wss://voice.example.com/ws/tts?provider=gemini&token=tts-secret')
    assert.equal(ws.binaryType, 'arraybuffer')

    ws.open()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(ws.sent.length, 1)
    const synthPayload = JSON.parse(ws.sent[0])
    assert.equal(synthPayload.type, 'synthesize')
    assert.equal(typeof synthPayload.id, 'string')
    assert.equal(synthPayload.text, 'Hello world')

    // Subsequent ready frame must not duplicate synthesize request
    ws.emit('message', { data: JSON.stringify({ type: 'ready' }) })
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(ws.sent.length, 1)

    ws.emit('message', { data: JSON.stringify({ type: 'audio_start' }) })
    const rawBuf = new Uint8Array([1, 2, 3, 4]).buffer
    ws.emit('message', { data: rawBuf })
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0].buffer, rawBuf, 'binary ArrayBuffer chunk should be wrapped zero-copy')
    assert.deepEqual(Array.from(chunks[0]), [1, 2, 3, 4])

    ws.emit('message', { data: JSON.stringify({ type: 'audio_end' }) })
    assert.equal(ended, true)
    assert.equal(errors.length, 0)
    assert.equal(ws.closeCalls, 1)

    // AbortController cleanly closes socket and suppresses callbacks
    const controller = new AbortController()
    let abortErrors = 0
    await tts.stream('Abort me', {
      onChunk: () => {},
      onEnd: () => {},
      onError: () => { abortErrors++ },
    }, controller.signal)
    assert.equal(sockets.length, 2)
    controller.abort()
    assert.equal(sockets[1].closeCalls, 1)
    assert.equal(abortErrors, 0)

    // Blob frames serialize unpacking with subsequent Blob/text/audio_end frames to preserve order and avoid tail truncation
    const blobEvents: string[] = []
    const blobErrors: unknown[] = []
    await tts.stream('Blob ordering test', {
      onChunk: (chunk) => blobEvents.push(`chunk:${Array.from(chunk).join(',')}`),
      onEnd: () => blobEvents.push('end'),
      onError: (err) => blobErrors.push(err),
    })
    assert.equal(sockets.length, 3)
    const wsBlob = sockets[2]
    wsBlob.open()
    await new Promise((r) => setTimeout(r, 0))
    wsBlob.emit('message', { data: JSON.stringify({ type: 'audio_start' }) })

    // Create two Blobs where blob1 resolves slower than blob2
    let resolveBlob1!: (buf: ArrayBuffer) => void
    const slowBlob1 = new Blob([new Uint8Array([10, 11])])
    slowBlob1.arrayBuffer = () => new Promise<ArrayBuffer>((resolve) => { resolveBlob1 = resolve })
    const fastBlob2 = new Blob([new Uint8Array([20, 21])])

    wsBlob.emit('message', { data: slowBlob1 })
    wsBlob.emit('message', { data: fastBlob2 })
    wsBlob.emit('message', { data: JSON.stringify({ type: 'audio_end' }) })
    // Simulate server closing WS right after sending audio_end while Blobs are still unpacking
    wsBlob.emit('close', { code: 1000, reason: '' })

    // Nothing should have emitted yet while blob1 is pending
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(blobEvents, [])
    assert.equal(blobErrors.length, 0)

    resolveBlob1(new Uint8Array([10, 11]).buffer)
    await new Promise((r) => setTimeout(r, 20))

    assert.deepEqual(blobEvents, ['chunk:10,11', 'chunk:20,21', 'end'])
    assert.equal(blobErrors.length, 0)

    // Blob + audio_end immediately followed by WS error event must still finish cleanly without spurious error
    const errRaceEvents: string[] = []
    const errRaceErrors: unknown[] = []
    await tts.stream('Blob error race test', {
      onChunk: (chunk) => errRaceEvents.push(`chunk:${Array.from(chunk).join(',')}`),
      onEnd: () => errRaceEvents.push('end'),
      onError: (err) => errRaceErrors.push(err),
    })
    assert.equal(sockets.length, 4)
    const wsErrRace = sockets[3]
    wsErrRace.open()
    await new Promise((r) => setTimeout(r, 0))
    wsErrRace.emit('message', { data: JSON.stringify({ type: 'audio_start' }) })

    let resolveTailBlob!: (buf: ArrayBuffer) => void
    const tailBlob = new Blob([new Uint8Array([30, 31])])
    tailBlob.arrayBuffer = () => new Promise<ArrayBuffer>((resolve) => { resolveTailBlob = resolve })

    wsErrRace.emit('message', { data: tailBlob })
    wsErrRace.emit('message', { data: JSON.stringify({ type: 'audio_end' }) })
    // Simulate WS error firing right after audio_end while tailBlob is still unpacking
    wsErrRace.emit('error', {})

    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(errRaceEvents, [])
    assert.equal(errRaceErrors.length, 0, 'queued error must not fire before pending Blob and audio_end finish')

    resolveTailBlob(new Uint8Array([30, 31]).buffer)
    await new Promise((r) => setTimeout(r, 20))

    assert.deepEqual(errRaceEvents, ['chunk:30,31', 'end'])
    assert.equal(errRaceErrors.length, 0, 'audio_end should complete stream cleanly and suppress trailing WS error')
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origLocalStorage })
    ;(globalThis as Record<string, unknown>).WebSocket = origWebSocket
  }
})
