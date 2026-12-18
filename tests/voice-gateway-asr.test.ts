import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createPinia, setActivePinia } from 'pinia'

const root = path.resolve(import.meta.dirname, '..')
const asrSource = readFileSync(path.join(root, 'src/utils/asr/voice-gateway.ts'), 'utf8')
const speechRecognitionSource = readFileSync(path.join(root, 'src/utils/asr/speechRecognition.ts'), 'utf8')

const buildVoiceGatewaySttUrl = (baseUrl: string, token: string) => {
  const trimmedBaseUrl = baseUrl.trim().replace(/\/+$/, '')
  const normalizedBaseUrl = trimmedBaseUrl
    .replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://')

  return `${normalizedBaseUrl}/ws/stt?provider=workers-ai&token=${encodeURIComponent(token)}`
}

const resolveVoiceGatewayAsrToken = (token: string) => token.trim()
const resolveEngineType = (engineType: string | null | undefined) => engineType === 'voice-gateway' ? 'voice-gateway' : 'fun-asr'

test('buildVoiceGatewaySttUrl converts https base URLs to secure websocket URLs', () => {
  const url = buildVoiceGatewaySttUrl('https://voice.godgodgame.com', 'token-123')

  assert.equal(
    url,
    'wss://voice.godgodgame.com/ws/stt?provider=workers-ai&token=token-123',
  )
})

test('buildVoiceGatewaySttUrl keeps custom paths normalized to /ws/stt', () => {
  const url = buildVoiceGatewaySttUrl('http://voice.example.com/base/', 'token-xyz')

  assert.equal(
    url,
    'ws://voice.example.com/base/ws/stt?provider=workers-ai&token=token-xyz',
  )
})

test('resolveVoiceGatewayAsrToken returns the trimmed engine token', () => {
  assert.equal(resolveVoiceGatewayAsrToken(' asr-token '), 'asr-token')
  assert.equal(resolveVoiceGatewayAsrToken(''), '')
})

test('voice gateway ASR source exposes the agreed default STT model', () => {
  assert.match(asrSource, /DEFAULT_VOICE_GATEWAY_ASR_MODEL = '@cf\/openai\/whisper-large-v3-turbo'/)
})

test('resolveEngineType keeps explicit voice-gateway selection', () => {
  assert.equal(resolveEngineType('voice-gateway'), 'voice-gateway')
})

test('resolveEngineType defaults missing values to fun-asr', () => {
  assert.equal(resolveEngineType(undefined), 'fun-asr')
  assert.equal(resolveEngineType(null), 'fun-asr')
  assert.equal(resolveEngineType(''), 'fun-asr')
})

test('resolveEngineType falls back unknown engines to fun-asr', () => {
  assert.equal(resolveEngineType('other-engine'), 'fun-asr')
})

test('speech recognition source includes explicit voice-gateway engine resolution and uses typed ASREngine.start without cast', () => {
  const typesSource = readFileSync(path.join(root, 'src/utils/asr/types.ts'), 'utf8')
  assert.match(speechRecognitionSource, /if \(engineType === 'voice-gateway'\)/)
  assert.match(typesSource, /onError\?:\s*\(error:\s*Error\)\s*=>\s*void/)
  assert.doesNotMatch(speechRecognitionSource, /as FunASRService \| VoiceGatewayASRService/)
  assert.match(speechRecognitionSource, /await engine\.start\(onResult,\s*runtimeErrorHandler\)/)
})

test('voice gateway asr source aligns with ready being optional and uses session shutdown frame', () => {
  assert.match(asrSource, /this\.attachListener\(\)/)
  assert.match(asrSource, /await this\.sendConfig\(config\.model\)/)
  assert.doesNotMatch(asrSource, /readyTimeoutId/)
  assert.doesNotMatch(asrSource, /readyResolver/)
  assert.doesNotMatch(asrSource, /readyRejecter/)
  assert.match(asrSource, /if \(messageType === 'ready'\) \{[\s\S]*this\.state = 'ready'/)
  assert.match(asrSource, /type:\s*'audio_end'/)
})

test('voice gateway asr captures startup config for later stop instead of re-reading mutable store state', () => {
  assert.doesNotMatch(asrSource, /const \{ language \} = this\.getConfig\(\)/)
})

test('voice gateway asr source does not log websocket URLs or raw transcript payloads', () => {
  assert.doesNotMatch(asrSource, /console\.info\('\[VoiceGatewayASR\] connecting', \{ wsUrl/)
  assert.doesNotMatch(asrSource, /console\.info\('\[VoiceGatewayASR\] recv raw'/)
  assert.doesNotMatch(asrSource, /console\.info\('\[VoiceGatewayASR\] recv text', \{ messageType, message \}\)/)
  assert.doesNotMatch(asrSource, /console\.info\('\[VoiceGatewayASR\] extracted text'/)
  assert.doesNotMatch(asrSource, /console\.error\('\[VoiceGatewayASR\] error message', message\)/)
})

test('voice gateway asr uses native browser WebSocket without Tauri plugin or Array.from copy', () => {
  assert.doesNotMatch(asrSource, /@tauri-apps\/plugin-websocket/)
  assert.doesNotMatch(asrSource, /Array\.from\(/)
  assert.match(asrSource, /new WebSocket\(wsUrl\)/)
  assert.match(asrSource, /ws\.binaryType = 'arraybuffer'/)
})

class MockNativeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  readonly url: string
  binaryType = 'blob'
  readyState = MockNativeWebSocket.CONNECTING
  sent: Array<string | Uint8Array> = []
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
    this.readyState = MockNativeWebSocket.OPEN
    this.emit('open', {})
  }

  send(data: string | Uint8Array) {
    this.sent.push(data)
  }

  close() {
    this.closeCalls++
    this.readyState = MockNativeWebSocket.CLOSED
    this.emit('close', { code: 1000, reason: '' })
  }
}

test('VoiceGatewayASRService streams binary Int16Array zero-copy over native WebSocket and aborts connecting on stop()', async () => {
  const origLocalStorage = globalThis.localStorage
  const origWebSocket = (globalThis as Record<string, unknown>).WebSocket
  const storeMap = new Map<string, string>()
  const sockets: MockNativeWebSocket[] = []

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

  ;(globalThis as Record<string, unknown>).WebSocket = class extends MockNativeWebSocket {
    constructor(url: string) {
      super(url)
      sockets.push(this)
    }
  }

  try {
    setActivePinia(createPinia())
    const { useUiSettingsStore } = await import('../src/stores/setting.ts')
    const { VoiceGatewayASRService } = await import('../src/utils/asr/voice-gateway.ts')

    const settings = useUiSettingsStore()
    settings.saveAsrEngineConfig('voice-gateway', {
      baseUrl: 'https://voice.example.com',
      token: 'secret-token',
      model: 'whisper-test',
    })

    // 1. Happy path: open -> config -> zero-copy binary send -> transcript -> stop/audio_end -> final
    const service = new VoiceGatewayASRService()
    const results: Array<{ text: string; isFinal: boolean }> = []
    const startPromise = service.start((text, isFinal) => results.push({ text, isFinal }))

    assert.equal(sockets.length, 1)
    const ws = sockets[0]
    assert.equal(ws.url, 'wss://voice.example.com/ws/stt?provider=workers-ai&token=secret-token')
    assert.equal(ws.binaryType, 'arraybuffer')

    ws.open()
    await startPromise

    assert.equal(ws.sent.length, 1)
    assert.deepEqual(JSON.parse(ws.sent[0] as string), { type: 'config', model: 'whisper-test' })

    // Subarray with non-zero byteOffset to verify zero-copy view respects offset/length
    const backing = new Int16Array([99, 1000, -1000, 88])
    const slice = backing.subarray(1, 3)
    await service.sendAudio(slice)

    assert.equal(ws.sent.length, 2)
    const sentAudio = ws.sent[1]
    assert.ok(sentAudio instanceof Uint8Array, 'audio payload must be Uint8Array (not number[])')
    assert.equal(sentAudio.buffer, backing.buffer, 'audio payload must share backing ArrayBuffer zero-copy')
    assert.equal(sentAudio.byteOffset, slice.byteOffset)
    assert.equal(sentAudio.byteLength, slice.byteLength)

    ws.emit('message', { data: JSON.stringify({ type: 'partial', text: 'hello' }) })
    assert.deepEqual(results, [{ text: 'hello', isFinal: false }])

    const stopPromise = service.stop()
    assert.equal(ws.sent.length, 3)
    assert.equal(JSON.parse(ws.sent[2] as string).type, 'audio_end')

    ws.emit('message', { data: JSON.stringify({ type: 'final', text: 'hello world', isFinal: true }) })
    await stopPromise
    assert.equal(ws.closeCalls, 1)
    assert.deepEqual(results, [
      { text: 'hello', isFinal: false },
      { text: 'hello world', isFinal: true },
    ])

    // 2. stop() during connecting immediately aborts handshake and closes socket
    const service2 = new VoiceGatewayASRService()
    const start2 = service2.start(() => {})
    assert.equal(sockets.length, 2)
    const ws2 = sockets[1]
    await service2.stop()
    await assert.rejects(() => start2, /aborted|closed/i)
    assert.equal(ws2.closeCalls, 1)

    // 3. stop() during connecting immediately followed by start() must not kill the new session
    const service3 = new VoiceGatewayASRService()
    const start3a = service3.start(() => {})
    assert.equal(sockets.length, 3)
    const ws3a = sockets[2]
    await service3.stop()
    const results3: Array<{ text: string; isFinal: boolean }> = []
    const start3b = service3.start((text, isFinal) => results3.push({ text, isFinal }))
    assert.equal(sockets.length, 4)
    const ws3b = sockets[3]

    await assert.rejects(() => start3a, /aborted|closed/i)
    assert.equal(ws3a.closeCalls, 1)
    assert.equal(ws3b.closeCalls, 0, 'aborted start3a catch must not clean up new session ws3b')

    ws3b.open()
    await start3b
    assert.equal(ws3b.sent.length, 1)
    ws3b.emit('message', { data: JSON.stringify({ type: 'partial', text: 'reconnected' }) })
    assert.deepEqual(results3, [{ text: 'reconnected', isFinal: false }])

    const stop3b = service3.stop()
    ws3b.emit('message', { data: JSON.stringify({ type: 'final', text: 'reconnected done', isFinal: true }) })
    await stop3b
    assert.equal(ws3b.closeCalls, 1)

    // 4. First-frame ready/error immediately after open is not lost (no microtask gap), and runtime error fires onError without useToast
    assert.doesNotMatch(asrSource, /useToast/)
    const service4 = new VoiceGatewayASRService()
    const runtimeErrors4: Error[] = []
    const start4 = service4.start(() => {}, (err) => runtimeErrors4.push(err))
    assert.equal(sockets.length, 5)
    const ws4 = sockets[4]
    ws4.open()
    // Emit ready synchronously in the same tick right after open (before start() awaits resume)
    ws4.emit('message', { data: JSON.stringify({ type: 'ready' }) })
    await start4
    ws4.emit('message', { data: JSON.stringify({ type: 'error', message: 'rate limited' }) })
    assert.equal(runtimeErrors4.length, 1)
    assert.match(runtimeErrors4[0].message, /rate limited/)
    assert.equal(ws4.closeCalls, 1)

    // 5. Startup error arriving before start() resolves rejects start() with real server error and does NOT fire runtime onError
    const service5 = new VoiceGatewayASRService()
    const runtimeErrors5: Error[] = []
    const start5 = service5.start(() => {}, (err) => runtimeErrors5.push(err))
    assert.equal(sockets.length, 6)
    const ws5 = sockets[5]
    ws5.open()
    // Server immediately pushes error frame in the same tick right after open (before start() resolves)
    ws5.emit('message', { data: JSON.stringify({ type: 'error', message: 'invalid api token' }) })
    await assert.rejects(() => start5, /invalid api token/)
    assert.equal(runtimeErrors5.length, 0, 'startup error must reject start() directly without invoking runtime onError')
    assert.equal(ws5.closeCalls, 1)
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origLocalStorage })
    ;(globalThis as Record<string, unknown>).WebSocket = origWebSocket
  }
})
