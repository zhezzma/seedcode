import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createPinia, setActivePinia } from 'pinia'

import { decodePcm16LeChunk } from '../src/utils/tts/pcm.ts'
import { playStreamWithMSE } from '../src/utils/tts/mse.ts'
import type { CompressedTTSEngine } from '../src/utils/tts/types.ts'

const root = path.resolve(import.meta.dirname, '..')
const ttsSource = readFileSync(path.join(root, 'src/composables/useTTS.ts'), 'utf8')
const mseSource = readFileSync(path.join(root, 'src/utils/tts/mse.ts'), 'utf8')

test('tts releases audio control after natural playback completion', () => {
  assert.match(ttsSource, /if \(currentReadingMsgId\.value === msgId\) \{[\s\S]*currentReadingMsgId\.value = null[\s\S]*releaseAudioControl\(stopPlayback\)/)
})

test('stopPlayback is a module-level singleton so audioManager lock identity matches across callers', () => {
  const stopIdx = ttsSource.indexOf('const stopPlayback = () =>')
  const exportIdx = ttsSource.indexOf('export function useTTS()')
  assert.ok(stopIdx >= 0 && exportIdx > stopIdx, 'stopPlayback must be defined at module scope before useTTS()')
  assert.doesNotMatch(ttsSource, /webkitAudioContext/)
})

test('useTTS wires playWithPCM to decodePcm16LeChunk and playWithMSE to playStreamWithMSE', () => {
  assert.match(ttsSource, /decodePcm16LeChunk\(data,\s*pendingByte\)/)
  assert.match(ttsSource, /playStreamWithMSE\(tts,\s*text,\s*signal,/)
  assert.match(mseSource, /const hasBufferedAudio = \(\): boolean =>/)
  assert.match(mseSource, /mediaSource\.readyState === 'closed'/)
  assert.match(mseSource, /sb\.addEventListener\('updateend',[\s\S]*?tryStartPlayback\(\)/)
})

test('decodePcm16LeChunk aligns 1+3 odd-byte split chunks into exact Float32 samples', () => {
  // Two Int16 LE samples: 16384 (0.5 -> [0x00, 0x40]) and -32768 (-1.0 -> [0x00, 0x80])
  const chunk1 = new Uint8Array([0x00])
  const chunk2 = new Uint8Array([0x40, 0x00, 0x80])

  const res1 = decodePcm16LeChunk(chunk1, null)
  assert.equal(res1.samples.length, 0)
  assert.equal(res1.pendingByte, 0x00)

  const res2 = decodePcm16LeChunk(chunk2, res1.pendingByte)
  assert.equal(res2.pendingByte, null)
  assert.equal(res2.samples.length, 2)
  assert.equal(res2.samples[0], 0.5)
  assert.equal(res2.samples[1], -1.0)
})

test('decodePcm16LeChunk respects non-zero byteOffset subarrays (even and odd splits)', () => {
  // Backing buffer with leading/trailing sentinel bytes to catch DataView offset bugs
  const backing = new Uint8Array([
    0xAA, 0xBB, 0xCC,       // offset 0..2 sentinel
    0x00, 0x40,             // offset 3..4: +16384 -> +0.5
    0x00, 0xC0,             // offset 5..6: -16384 -> -0.5
    0xDD, 0xEE, 0xFF,       // offset 7..9 sentinel
  ])

  const evenSlice = backing.subarray(3, 7)
  assert.equal(evenSlice.byteOffset, 3)
  const evenRes = decodePcm16LeChunk(evenSlice, null)
  assert.equal(evenRes.pendingByte, null)
  assert.deepEqual(Array.from(evenRes.samples), [0.5, -0.5])

  // Odd split on non-zero byteOffset subarrays: 3 bytes + 1 byte
  const oddFirst = backing.subarray(3, 6)
  const oddSecond = backing.subarray(6, 7)
  assert.equal(oddFirst.byteOffset, 3)
  assert.equal(oddSecond.byteOffset, 6)

  const r1 = decodePcm16LeChunk(oddFirst, null)
  assert.deepEqual(Array.from(r1.samples), [0.5])
  assert.equal(r1.pendingByte, 0x00)

  const r2 = decodePcm16LeChunk(oddSecond, r1.pendingByte)
  assert.deepEqual(Array.from(r2.samples), [-0.5])
  assert.equal(r2.pendingByte, null)
})

test('decodePcm16LeChunk handles trailing lone byte and empty chunks safely at end of stream', () => {
  const lone = decodePcm16LeChunk(new Uint8Array([0x7F]), null)
  assert.equal(lone.samples.length, 0)
  assert.equal(lone.pendingByte, 0x7F)

  const empty = decodePcm16LeChunk(new Uint8Array(0), lone.pendingByte)
  assert.equal(empty.samples.length, 0)
  assert.equal(empty.pendingByte, 0x7F)

  // 3-byte final chunk: emits 1 aligned sample and parks lone trailing byte without throwing
  const tailOdd = decodePcm16LeChunk(new Uint8Array([0x00, 0x40, 0x99]), null)
  assert.deepEqual(Array.from(tailOdd.samples), [0.5])
  assert.equal(tailOdd.pendingByte, 0x99)
})

interface MockMseHarness {
  events: string[]
  getLastAudio: () => MockAudio | null
  getLastMediaSource: () => MockMediaSource | null
  getLastSourceBuffer: () => MockSourceBuffer | null
  revokedUrls: string[]
  restore: () => void
}

class MockSourceBuffer {
  updating = false
  bufferedLength = 0
  throwOnBuffered = false
  appended: Uint8Array[] = []
  private listeners = new Map<string, Array<() => void>>()

  get buffered() {
    if (this.throwOnBuffered) {
      throw new DOMException('This SourceBuffer has been removed from the parent media source.', 'InvalidStateError')
    }
    return { length: this.bufferedLength }
  }

  addEventListener(type: string, fn: () => void) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  appendBuffer(data: BufferSource) {
    this.updating = true
    this.appended.push(data as Uint8Array)
  }

  finishUpdate(bufferedCount = 1) {
    this.updating = false
    this.bufferedLength = bufferedCount
    for (const fn of this.listeners.get('updateend') ?? []) {
      fn()
    }
  }
}

class MockMediaSource {
  readyState: 'closed' | 'open' | 'ended' = 'closed'
  endOfStreamCalls: Array<string | undefined> = []
  lastSourceBuffer: MockSourceBuffer | null = null
  private listeners = new Map<string, Array<() => void>>()
  private events: string[]

  constructor(events: string[]) {
    this.events = events
  }

  addEventListener(type: string, fn: () => void) {
    this.events.push(`ms.on:${type}`)
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  open() {
    this.readyState = 'open'
    for (const fn of this.listeners.get('sourceopen') ?? []) {
      fn()
    }
  }

  addSourceBuffer(_mime: string) {
    this.lastSourceBuffer = new MockSourceBuffer()
    return this.lastSourceBuffer
  }

  endOfStream(err?: string) {
    this.endOfStreamCalls.push(err)
    this.readyState = 'ended'
  }
}

class MockAudio {
  private _src = ''
  paused = true
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  playCalls = 0
  loadCalls = 0
  pauseCalls = 0
  removedAttrs: string[] = []
  private playResults: Array<() => Promise<void>>
  private onLoad?: () => void
  private events: string[]

  constructor(events: string[], playResults: Array<() => Promise<void>>, onLoad?: () => void) {
    this.events = events
    this.playResults = playResults
    this.onLoad = onLoad
    this.events.push('audio.new')
  }

  get src() {
    return this._src
  }

  set src(val: string) {
    this._src = val
    this.events.push('audio.src=')
  }

  load() {
    this.loadCalls++
    this.events.push('audio.load')
    this.onLoad?.()
  }

  play(): Promise<void> {
    this.playCalls++
    this.events.push(`audio.play#${this.playCalls}`)
    const next = this.playResults.shift()
    if (next) return next()
    this.paused = false
    return Promise.resolve()
  }

  pause() {
    this.pauseCalls++
    this.paused = true
  }

  removeAttribute(name: string) {
    this.removedAttrs.push(name)
  }
}

function installMockMse(options: {
  playResults?: Array<() => Promise<void>>
  syncSourceOpenOnLoad?: boolean
} = {}): MockMseHarness {
  const events: string[] = []
  const revokedUrls: string[] = []
  const playResults = [...(options.playResults ?? [])]
  let lastAudio: MockAudio | null = null
  let lastMs: MockMediaSource | null = null

  const origMediaSource = (globalThis as Record<string, unknown>).MediaSource
  const origAudio = (globalThis as Record<string, unknown>).Audio
  const origCreateObjectURL = URL.createObjectURL
  const origRevokeObjectURL = URL.revokeObjectURL

  ;(globalThis as Record<string, unknown>).MediaSource = class extends MockMediaSource {
    constructor() {
      super(events)
      lastMs = this
    }
  }
  ;(globalThis as Record<string, unknown>).Audio = class extends MockAudio {
    constructor(...args: unknown[]) {
      assert.equal(args.length, 0, 'new Audio() must be constructed without url argument')
      super(events, playResults, () => {
        if (options.syncSourceOpenOnLoad) {
          lastMs?.open()
        }
      })
      lastAudio = this
    }
  }
  URL.createObjectURL = () => 'blob:mock-mse-url'
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url)
  }

  return {
    events,
    getLastAudio: () => lastAudio,
    getLastMediaSource: () => lastMs,
    getLastSourceBuffer: () => lastMs?.lastSourceBuffer ?? null,
    revokedUrls,
    restore: () => {
      ;(globalThis as Record<string, unknown>).MediaSource = origMediaSource
      ;(globalThis as Record<string, unknown>).Audio = origAudio
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
    },
  }
}

test('playStreamWithMSE wires sourceopen before src/load, survives rejected unlock play, and cleans up 0-byte streams', async () => {
  const harness = installMockMse({
    syncSourceOpenOnLoad: true,
    playResults: [
      () => Promise.reject(new DOMException('No media yet', 'NotSupportedError')),
    ],
  })

  try {
    const controller = new AbortController()
    let emitEnd!: () => void
    let emitChunk!: (d: Uint8Array) => void
    const tts: CompressedTTSEngine = {
      streamFormat: 'compressed',
      ttsPromise: async () => new Blob(),
      stream: (_text, callbacks) => {
        emitChunk = callbacks.onChunk
        emitEnd = callbacks.onEnd
        return Promise.resolve()
      },
    }

    const done = playStreamWithMSE(tts, 'hello', controller.signal, { isActive: () => true })

    // Verify strict ordering: new Audio() -> sourceopen listener -> src= -> load() -> unlock play()
    assert.deepEqual(harness.events.slice(0, 5), [
      'audio.new',
      'ms.on:sourceopen',
      'audio.src=',
      'audio.load',
      'audio.play#1',
    ])

    // Let rejected initial unlock play settle — must NOT trigger cleanup
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(harness.revokedUrls.length, 0, 'rejected unlock play must never call cleanup()')

    // Empty chunk + onEnd (0-byte stream) must end stream and resolve cleanly
    emitChunk(new Uint8Array(0))
    emitEnd()
    await done

    assert.deepEqual(harness.getLastMediaSource()!.endOfStreamCalls, [undefined])
    assert.equal(harness.getLastAudio()!.playCalls, 1, '0-byte stream must not attempt playback after sourceopen')
    assert.deepEqual(harness.revokedUrls, ['blob:mock-mse-url'])
  } finally {
    harness.restore()
  }
})

test('playStreamWithMSE updateend state machine ignores AbortError and retries playback until ended', async () => {
  const harness = installMockMse({
    playResults: [
      // #1: synchronous gesture unlock rejects -> ignored
      () => Promise.reject(new DOMException('No source yet', 'NotSupportedError')),
      // #2: first updateend play rejects with AbortError -> must NOT cleanup
      () => Promise.reject(new DOMException('Interrupted', 'AbortError')),
      // #3: second updateend play succeeds
      () => {
        harness.getLastAudio()!.paused = false
        return Promise.resolve()
      },
    ],
  })

  try {
    const controller = new AbortController()
    let callbacksRef!: { onChunk: (d: Uint8Array) => void; onEnd: () => void }
    const tts: CompressedTTSEngine = {
      streamFormat: 'compressed',
      ttsPromise: async () => new Blob(),
      stream: (_text, callbacks) => {
        callbacksRef = callbacks
        return Promise.resolve()
      },
    }

    const done = playStreamWithMSE(tts, 'hello', controller.signal, { isActive: () => true })
    await new Promise((r) => setTimeout(r, 0))

    // Open MediaSource asynchronously
    harness.getLastMediaSource()!.open()
    const sb = harness.getLastSourceBuffer()!
    assert.ok(sb, 'SourceBuffer should be created on sourceopen')

    // Chunk 1 appended, not yet updated -> play must not be called yet
    callbacksRef.onChunk(new Uint8Array([1, 2, 3]))
    assert.equal(harness.getLastAudio()!.playCalls, 1)

    // First updateend -> play #2 (rejects with AbortError)
    sb.finishUpdate(1)
    assert.equal(harness.getLastAudio()!.playCalls, 2)
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(harness.revokedUrls.length, 0, 'AbortError must not trigger cleanup()')

    // Chunk 2 + updateend -> play #3 succeeds
    callbacksRef.onChunk(new Uint8Array([4, 5, 6]))
    sb.finishUpdate(1)
    assert.equal(harness.getLastAudio()!.playCalls, 3)
    assert.equal(harness.getLastAudio()!.paused, false)

    // Stream ends while playing -> endOfStream called, waits for audio.onended
    callbacksRef.onEnd()
    assert.deepEqual(harness.getLastMediaSource()!.endOfStreamCalls, [undefined])
    assert.equal(harness.revokedUrls.length, 0)

    harness.getLastAudio()!.onended?.()
    await done
    assert.deepEqual(harness.revokedUrls, ['blob:mock-mse-url'])
  } finally {
    harness.restore()
  }
})

test('playStreamWithMSE cleans up on non-AbortError play failure and guards removed/closed SourceBuffer', async () => {
  // Part A: non-AbortError play failure triggers cleanup
  const harnessA = installMockMse({
    syncSourceOpenOnLoad: true,
    playResults: [
      () => Promise.reject(new DOMException('unlock', 'NotSupportedError')),
      () => Promise.reject(new DOMException('blocked', 'NotAllowedError')),
    ],
  })

  try {
    const controller = new AbortController()
    let onChunk!: (d: Uint8Array) => void
    const tts: CompressedTTSEngine = {
      streamFormat: 'compressed',
      ttsPromise: async () => new Blob(),
      stream: (_text, callbacks) => {
        onChunk = callbacks.onChunk
        return Promise.resolve()
      },
    }

    const done = playStreamWithMSE(tts, 'hello', controller.signal, { isActive: () => true })
    await new Promise((r) => setTimeout(r, 0))
    onChunk(new Uint8Array([9, 9]))
    harnessA.getLastSourceBuffer()!.finishUpdate(1)
    await done
    assert.deepEqual(harnessA.revokedUrls, ['blob:mock-mse-url'])
  } finally {
    harnessA.restore()
  }

  // Part B: SourceBuffer.buffered throwing InvalidStateError & MediaSource closed do not throw
  const harnessB = installMockMse({
    syncSourceOpenOnLoad: true,
    playResults: [
      () => Promise.reject(new DOMException('unlock', 'NotSupportedError')),
    ],
  })

  try {
    const controller = new AbortController()
    let callbacksRef!: { onChunk: (d: Uint8Array) => void; onEnd: () => void }
    const tts: CompressedTTSEngine = {
      streamFormat: 'compressed',
      ttsPromise: async () => new Blob(),
      stream: (_text, callbacks) => {
        callbacksRef = callbacks
        return Promise.resolve()
      },
    }

    const done = playStreamWithMSE(tts, 'hello', controller.signal, { isActive: () => true })
    await new Promise((r) => setTimeout(r, 0))
    const sb = harnessB.getLastSourceBuffer()!
    const ms = harnessB.getLastMediaSource()!

    // Simulate SourceBuffer detached throwing InvalidStateError on buffered access during updateend/onEnd
    sb.throwOnBuffered = true
    callbacksRef.onChunk(new Uint8Array([1, 2]))
    assert.doesNotThrow(() => sb.finishUpdate(1))
    assert.equal(harnessB.getLastAudio()!.playCalls, 1, 'hasBufferedAudio() must return false when buffered throws')

    // Also verify readyState === 'closed' short-circuits before touching buffered
    ms.readyState = 'closed'
    assert.doesNotThrow(() => sb.finishUpdate(1))

    // Restore open so onEnd -> endOfStream -> hasBufferedAudio() catches InvalidStateError and cleans up
    ms.readyState = 'open'
    callbacksRef.onEnd()
    await done
    assert.deepEqual(harnessB.revokedUrls, ['blob:mock-mse-url'])
  } finally {
    harnessB.restore()
  }
})

test('EdgeTTS derives User-Agent from CHROMIUM_FULL_VERSION, uses official Origin, and fails fast outside Tauri', async () => {
  const {
    CHROMIUM_FULL_VERSION,
    CHROMIUM_MAJOR_VERSION,
    EDGE_TTS_ORIGIN,
    EDGE_TTS_USER_AGENT,
    generateSecMsGecToken,
  } = await import('../src/utils/tts/drm.ts')
  const {
    EdgeTTS,
    EDGE_TTS_TAURI_ONLY_CODE,
    EdgeTtsTauriOnlyError,
    isEdgeTtsTauriOnlyError,
  } = await import('../src/utils/tts/edge-tts.ts')
  const edgeSource = readFileSync(path.join(root, 'src/utils/tts/edge-tts.ts'), 'utf8')

  assert.equal(CHROMIUM_MAJOR_VERSION, CHROMIUM_FULL_VERSION.split('.')[0])
  assert.match(EDGE_TTS_USER_AGENT, new RegExp(`Chrome/${CHROMIUM_MAJOR_VERSION}\\.0\\.0\\.0`))
  assert.match(EDGE_TTS_USER_AGENT, new RegExp(`Edg/${CHROMIUM_MAJOR_VERSION}\\.0\\.0\\.0`))
  assert.equal(EDGE_TTS_ORIGIN, 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold')
  assert.doesNotMatch(edgeSource, /localhost:18081/)
  assert.doesNotMatch(edgeSource, /new WebSocket\(/)
  assert.equal(EDGE_TTS_TAURI_ONLY_CODE, 'EDGE_TTS_TAURI_ONLY')

  const token = await generateSecMsGecToken()
  assert.match(token, /^[0-9A-F]{64}$/)

  await assert.rejects(
    () => new EdgeTTS()._connectWebSocket(),
    (err: unknown) =>
      err instanceof EdgeTtsTauriOnlyError &&
      err.code === EDGE_TTS_TAURI_ONLY_CODE &&
      isEdgeTtsTauriOnlyError(err) &&
      /Voice Gateway/i.test(err.message),
  )

  // ttsPromise (Blob fallback) rejects with typed EdgeTtsTauriOnlyError
  await assert.rejects(
    () => new EdgeTTS().ttsPromise('hello'),
    (err: unknown) => isEdgeTtsTauriOnlyError(err) && err.code === EDGE_TTS_TAURI_ONLY_CODE,
  )

  // stream (MSE path) forwards typed EdgeTtsTauriOnlyError via onError
  let streamErr: unknown = null
  await new EdgeTTS().stream('hello', {
    onChunk: () => {},
    onEnd: () => {},
    onError: (err) => {
      streamErr = err
    },
  })
  assert.ok(isEdgeTtsTauriOnlyError(streamErr), 'stream onError must receive EdgeTtsTauriOnlyError outside Tauri')

  // Guard helper accepts coded objects and rejects unrelated errors
  assert.equal(isEdgeTtsTauriOnlyError({ code: EDGE_TTS_TAURI_ONLY_CODE }), true)
  assert.equal(isEdgeTtsTauriOnlyError(new Error('other')), false)
  assert.equal(isEdgeTtsTauriOnlyError(null), false)
})

test('useTTS surfaces EdgeTtsTauriOnlyError from MSE/Blob playback as bilingual toast guidance', () => {
  assert.match(ttsSource, /import \{ isEdgeTtsTauriOnlyError \} from '\.\.\/utils\/tts\/edge-tts\.ts'/)
  assert.match(ttsSource, /import \{ useToast \} from '\.\/useToast'/)
  assert.match(ttsSource, /import \{ i18n \} from '\.\.\/i18n'/)
  assert.match(
    ttsSource,
    /catch \(error\) \{[\s\S]*?if \(isEdgeTtsTauriOnlyError\(error\)[\s\S]*?useToast\(\)\.error\(i18n\.global\.t\('tts\.edgeTauriOnly'\)\)/,
    'readAloud catch block must toast i18n tts.edgeTauriOnly when EdgeTtsTauriOnlyError is caught',
  )
  assert.match(
    ttsSource,
    /const playWithMSE =[\s\S]*?isEdgeTtsTauriOnlyError\(err\)[\s\S]*?if \(fatalError\) throw fatalError/,
    'playWithMSE must rethrow EdgeTtsTauriOnlyError so readAloud catch can toast it',
  )
  assert.match(
    ttsSource,
    /const playWithBlob =[\s\S]*?reject\(fatalError\)[\s\S]*?isEdgeTtsTauriOnlyError\(e\)/,
    'playWithBlob must reject with EdgeTtsTauriOnlyError so readAloud catch can toast it',
  )
})

test('FunASR respects Int16Array byteOffset/byteLength and drops dead result-partially-generated case', () => {
  const funAsrSource = readFileSync(path.join(root, 'src/utils/asr/fun-asr.ts'), 'utf8')
  assert.match(funAsrSource, /new Uint8Array\(pcmData\.buffer,\s*pcmData\.byteOffset,\s*pcmData\.byteLength\)/)
  assert.doesNotMatch(funAsrSource, /result-partially-generated/)
  assert.doesNotMatch(funAsrSource, /^import\s+.*from\s+['"]@tauri-apps\/plugin-websocket['"]/m)
})

test('EdgeTTS escapes XML special characters at SSML boundary and removes legacy browser WebSocket adapter', async () => {
  const { EdgeTTS, escapeXml } = await import('../src/utils/tts/edge-tts.ts')
  const edgeSource = readFileSync(path.join(root, 'src/utils/tts/edge-tts.ts'), 'utf8')

  assert.doesNotMatch(edgeSource, /messageQueue/)
  assert.doesNotMatch(edgeSource, /const adapter\b/)
  assert.equal(escapeXml(`a < b & "c" > 'd'`), 'a &lt; b &amp; &quot;c&quot; &gt; &apos;d&apos;')

  const tts = new EdgeTTS({
    voice: `zh-CN"bad`,
    lang: `zh&CN`,
    rate: `+10%<`,
    pitch: `0'>`,
    volume: `default"`,
  })
  const ssml = tts.buildSsml(`1 < 2 & "hello" > 'world'`)
  assert.match(ssml, /xml:lang="zh&amp;CN"/)
  assert.match(ssml, /name="zh-CN&quot;bad"/)
  assert.match(ssml, /rate="\+10%&lt;"/)
  assert.match(ssml, /pitch="0&apos;&gt;"/)
  assert.match(ssml, /volume="default&quot;"/)
  assert.match(ssml, /1 &lt; 2 &amp; &quot;hello&quot; &gt; &apos;world&apos;/)
})

test('EdgeTTS stream attaches Tauri listener before sending config/SSML and renews inactivity timeout on frames', async () => {
  const { EdgeTTS } = await import('../src/utils/tts/edge-tts.ts')

  const events: string[] = []
  const sent: Array<string | number[]> = []
  let listener: ((msg: any) => void) | null = null
  let disconnectCalls = 0
  let unlistenCalls = 0

  const mockWs = {
    addListener: (cb: (msg: any) => void) => {
      events.push('addListener')
      listener = cb
      return () => {
        unlistenCalls++
        listener = null
      }
    },
    send: async (msg: string | number[]) => {
      events.push(`send:${sent.length}`)
      sent.push(msg)
    },
    disconnect: async () => {
      disconnectCalls++
    },
  }

  // Part A: chunks arriving every 25ms keep a 55ms inactivity timeout alive beyond 110ms
  const tts = new EdgeTTS({ timeout: 55 })
  ;(tts as any)._connectWebSocket = async () => mockWs

  const chunks: Uint8Array[] = []
  let ended = false
  let streamError: unknown = null

  await tts.stream(`A & B < C`, {
    onChunk: (c) => chunks.push(c),
    onEnd: () => { ended = true },
    onError: (e) => { streamError = e },
  })

  // Listener must be attached BEFORE sending configMessage and SSML
  assert.deepEqual(events.slice(0, 3), ['addListener', 'send:0', 'send:1'])
  assert.match(String(sent[0]), /Path:speech\.config/)
  assert.match(String(sent[1]), /Path:ssml/)
  assert.match(String(sent[1]), /A &amp; B &lt; C/)

  const headerBytes = Array.from(new TextEncoder().encode('X-RequestId:1\r\nPath:audio\r\n'))
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 25))
    listener?.({ type: 'Binary', data: [...headerBytes, i + 10] })
  }

  assert.equal(streamError, null, 'periodic chunks must renew inactivity timeout')
  assert.equal(chunks.length, 4)
  assert.deepEqual(chunks.map((c) => Array.from(c)), [[10], [11], [12], [13]])

  listener?.({ type: 'Text', data: 'Path:turn.end\r\n' })
  assert.equal(ended, true)
  assert.equal(unlistenCalls, 1)
  assert.equal(disconnectCalls, 1)

  // Part B: prolonged silence triggers inactivity timeout
  const ttsTimeout = new EdgeTTS({ timeout: 40 })
  let timedOutErr: unknown = null
  let timeoutDisconnects = 0
  ;(ttsTimeout as any)._connectWebSocket = async () => ({
    addListener: () => () => {},
    send: async () => {},
    disconnect: async () => { timeoutDisconnects++ },
  })

  await ttsTimeout.stream('silent', {
    onChunk: () => {},
    onEnd: () => {},
    onError: (e) => { timedOutErr = e },
  })
  await new Promise((r) => setTimeout(r, 70))
  assert.equal(timedOutErr, 'Timed out')
  assert.equal(timeoutDisconnects, 1)
})

test('QwenTTS lazy-loads Tauri WebSocket and fails fast outside Tauri', async () => {
  const qwenSource = readFileSync(path.join(root, 'src/utils/tts/qwen-tts.ts'), 'utf8')
  assert.doesNotMatch(qwenSource, /^import\s+.*from\s+['"]@tauri-apps\/plugin-websocket['"]/m)
  assert.match(qwenSource, /await import\('@tauri-apps\/plugin-websocket'\)/)

  const origLocalStorage = globalThis.localStorage
  const storeMap = new Map<string, string>()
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

  try {
    setActivePinia(createPinia())
    const { useUiSettingsStore } = await import('../src/stores/setting.ts')
    const { QwenTTS } = await import('../src/utils/tts/qwen-tts.ts')
    useUiSettingsStore().saveTtsEngineConfig('qwen', { token: 'qwen-key', model: 'qwen3-tts' })

    let err: unknown = null
    await new QwenTTS().stream('hello', {
      onChunk: () => {},
      onEnd: () => {},
      onError: (e) => { err = e },
    })
    assert.ok(err instanceof Error && /Tauri/i.test(err.message))
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origLocalStorage })
  }
})

test('FunASR aborts in-flight connection when stop() is called during start() and enforces bounded audio backpressure', async () => {
  const origLocalStorage = globalThis.localStorage
  const storeMap = new Map<string, string>()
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

  try {
    setActivePinia(createPinia())
    const { useUiSettingsStore } = await import('../src/stores/setting.ts')
    const { FunASRService, FUN_ASR_MAX_PENDING_AUDIO_CHUNKS } = await import('../src/utils/asr/fun-asr.ts')

    useUiSettingsStore().saveAsrEngineConfig('fun-asr', { token: 'fun-key', model: 'fun-asr-realtime' })

    // 1. Fails fast outside Tauri
    await assert.rejects(
      () => new FunASRService()._connectWebSocket('fun-key'),
      /Tauri/i,
    )

    // 2. stop() called while _connectWebSocket is still pending immediately disconnects on resolution
    const service1 = new FunASRService()
    let resolveConnect!: (ws: any) => void
    ;(service1 as any)._connectWebSocket = () => new Promise((resolve) => { resolveConnect = resolve })

    const startPromise = service1.start(() => {})
    await service1.stop()

    let lateDisconnected = 0
    let lateSent = 0
    resolveConnect({
      addListener: () => () => {},
      send: async () => { lateSent++ },
      disconnect: async () => { lateDisconnected++ },
    })
    await startPromise

    assert.equal(lateDisconnected, 1, 'late-resolving FunASR socket must disconnect immediately after stop()')
    assert.equal(lateSent, 0, 'aborted FunASR start must not send run-task')

    // 3. Bounded backpressure queue: max 1 in-flight send, drops oldest chunks beyond cap
    const service2 = new FunASRService()
    const sentPayloads: Array<string | number[]> = []
    let activeSends = 0
    let maxConcurrentSends = 0
    const pendingSendResolvers: Array<() => void> = []
    let service2Listener: ((msg: any) => void) | null = null

    ;(service2 as any)._connectWebSocket = async () => ({
      addListener: (cb: (msg: any) => void) => {
        service2Listener = cb
        return () => { service2Listener = null }
      },
      send: (msg: string | number[]) => {
        if (typeof msg === 'string') {
          sentPayloads.push(msg)
          return Promise.resolve()
        }
        activeSends++
        maxConcurrentSends = Math.max(maxConcurrentSends, activeSends)
        sentPayloads.push(msg)
        return new Promise<void>((resolve) => {
          pendingSendResolvers.push(() => {
            activeSends--
            resolve()
          })
        })
      },
      disconnect: async () => {},
    })

    await service2.start(() => {})
    assert.equal(sentPayloads.length, 1, 'run-task sent on start')

    const totalChunks = FUN_ASR_MAX_PENDING_AUDIO_CHUNKS + 6
    const sendPromises: Promise<void>[] = []
    for (let i = 1; i <= totalChunks; i++) {
      sendPromises.push(service2.sendAudio(new Int16Array([i])))
    }

    // Drain all queued sends one by one
    while (pendingSendResolvers.length > 0) {
      const next = pendingSendResolvers.shift()!
      next()
      await new Promise((r) => setTimeout(r, 0))
    }
    await Promise.all(sendPromises)

    assert.equal(maxConcurrentSends, 1, 'FunASR must serialize audio ws.send calls (in-flight <= 1)')
    const audioFrames = sentPayloads.slice(1) as number[][]
    // First frame started immediately + at most FUN_ASR_MAX_PENDING_AUDIO_CHUNKS retained in queue
    assert.equal(audioFrames.length, 1 + FUN_ASR_MAX_PENDING_AUDIO_CHUNKS)
    const sentIds = audioFrames.map((bytes) => bytes[0])
    assert.equal(sentIds[0], 1, 'first frame was already in-flight')
    assert.equal(sentIds[sentIds.length - 1], totalChunks, 'newest frame must be preserved under backpressure')

    await service2.stop()
    service2Listener?.({ type: 'Text', data: JSON.stringify({ header: { event: 'task-finished' } }) })

    // 4. stop() is re-entrancy safe and waits for in-flight audio frame before sending finish-task
    const service3 = new FunASRService()
    const sendLog: string[] = []
    let resolveInFlightAudio!: () => void
    let service3Listener: ((msg: any) => void) | null = null

    ;(service3 as any)._connectWebSocket = async () => ({
      addListener: (cb: (msg: any) => void) => {
        service3Listener = cb
        return () => { service3Listener = null }
      },
      send: (msg: string | number[]) => {
        if (typeof msg === 'string') {
          const parsed = JSON.parse(msg)
          sendLog.push(parsed.header.action)
          return Promise.resolve()
        }
        sendLog.push(`audio:${msg[0]}`)
        return new Promise<void>((resolve) => {
          resolveInFlightAudio = () => {
            sendLog.push(`audio:${msg[0]}:done`)
            resolve()
          }
        })
      },
      disconnect: async () => {},
    })

    await service3.start(() => {})
    const p1 = service3.sendAudio(new Int16Array([7]))
    const p2 = service3.sendAudio(new Int16Array([8]))

    // Call stop() twice concurrently while audio:7 is in-flight
    const stopA = service3.stop()
    const stopB = service3.stop()

    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(sendLog, ['run-task', 'audio:7'], 'finish-task must wait for in-flight audio frame')

    resolveInFlightAudio()
    await Promise.all([p1, p2, stopA, stopB])

    assert.deepEqual(
      sendLog,
      ['run-task', 'audio:7', 'audio:7:done', 'finish-task'],
      'stop() must drop queued audio:8, send finish-task after audio:7 settles, and ignore re-entrant stop()',
    )
    service3Listener?.({ type: 'Text', data: JSON.stringify({ header: { event: 'task-finished' } }) })
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origLocalStorage })
  }
})

test('playStreamWithMSE cleans up and calls onError on appendBuffer throw and aborts updating SourceBuffer in cleanup', async () => {
  const harness = installMockMse({ syncSourceOpenOnLoad: true })
  try {
    const controller = new AbortController()
    let onChunk!: (d: Uint8Array) => void
    const tts: CompressedTTSEngine = {
      streamFormat: 'compressed',
      ttsPromise: async () => new Blob(),
      stream: (_text, callbacks) => {
        onChunk = callbacks.onChunk
        return Promise.resolve()
      },
    }

    const errors: unknown[] = []
    const done = playStreamWithMSE(tts, 'hello', controller.signal, {
      isActive: () => true,
      onError: (err) => errors.push(err),
    })

    const sb = harness.getLastSourceBuffer()!
    let abortCalls = 0
    ;(sb as any).abort = () => { abortCalls++ }
    const quotaErr = new DOMException('Quota exceeded', 'QuotaExceededError')
    sb.appendBuffer = () => { throw quotaErr }

    onChunk(new Uint8Array([1, 2, 3]))
    await done

    assert.equal(errors.length, 1)
    assert.equal(errors[0], quotaErr)
    assert.deepEqual(harness.revokedUrls, ['blob:mock-mse-url'])
    assert.equal(harness.getLastAudio()!.loadCalls, 2, 'cleanup must call audio.load() to release media pipeline')
    assert.equal(abortCalls, 0, 'abort() must not be called when sb.updating is false')
  } finally {
    harness.restore()
  }

  // Part B: cleanup aborts SourceBuffer when mediaSource is open and sb.updating is true
  const harnessB = installMockMse({ syncSourceOpenOnLoad: true })
  try {
    const controller = new AbortController()
    let onChunk!: (d: Uint8Array) => void
    const tts: CompressedTTSEngine = {
      streamFormat: 'compressed',
      ttsPromise: async () => new Blob(),
      stream: (_text, callbacks) => {
        onChunk = callbacks.onChunk
        return Promise.resolve()
      },
    }
    const done = playStreamWithMSE(tts, 'hello', controller.signal, { isActive: () => true })
    const sb = harnessB.getLastSourceBuffer()!
    let abortCalls = 0
    ;(sb as any).abort = () => { abortCalls++ }
    onChunk(new Uint8Array([1, 2, 3]))
    assert.equal(sb.updating, true)
    controller.abort()
    await done
    assert.equal(abortCalls, 1, 'cleanup must call sb.abort() when mediaSource is open and sb.updating is true')
  } finally {
    harnessB.restore()
  }
})

test('FunASR propagates sendRunTask failure and surfaces runtime task-failed via onError without useToast', async () => {
  const funAsrSource = readFileSync(path.join(root, 'src/utils/asr/fun-asr.ts'), 'utf8')
  assert.doesNotMatch(funAsrSource, /useToast/)

  const origLocalStorage = globalThis.localStorage
  const storeMap = new Map<string, string>()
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

  try {
    setActivePinia(createPinia())
    const { useUiSettingsStore } = await import('../src/stores/setting.ts')
    const { FunASRService } = await import('../src/utils/asr/fun-asr.ts')
    useUiSettingsStore().saveAsrEngineConfig('fun-asr', { token: 'fun-key', model: 'fun-asr-realtime' })

    // 1. sendRunTask failure rejects start() and disconnects ws
    const service1 = new FunASRService()
    let disconnected1 = 0
    ;(service1 as any)._connectWebSocket = async () => ({
      addListener: () => () => {},
      send: async () => { throw new Error('send run-task failed') },
      disconnect: async () => { disconnected1++ },
    })
    await assert.rejects(() => service1.start(() => {}), /send run-task failed/)
    assert.equal(disconnected1, 1)

    // 2. runtime task-failed invokes onError and cleans up
    const service2 = new FunASRService()
    let listener2: ((msg: any) => void) | null = null
    let disconnected2 = 0
    ;(service2 as any)._connectWebSocket = async () => ({
      addListener: (cb: (msg: any) => void) => { listener2 = cb; return () => { listener2 = null } },
      send: async () => {},
      disconnect: async () => { disconnected2++ },
    })
    const runtimeErrors: Error[] = []
    await service2.start(() => {}, (err) => runtimeErrors.push(err))
    listener2?.({ type: 'Text', data: JSON.stringify({ header: { event: 'task-failed', error_message: 'quota exceeded' } }) })
    assert.equal(runtimeErrors.length, 1)
    assert.match(runtimeErrors[0].message, /quota exceeded/)
    assert.equal(disconnected2, 1)

    // 3. startup task-failed arriving before start() resolves rejects start() with real error and does NOT fire runtime onError
    const service3 = new FunASRService()
    let listener3: ((msg: any) => void) | null = null
    let disconnected3 = 0
    ;(service3 as any)._connectWebSocket = async () => ({
      addListener: (cb: (msg: any) => void) => { listener3 = cb; return () => { listener3 = null } },
      send: async () => {
        listener3?.({ type: 'Text', data: JSON.stringify({ header: { event: 'task-failed', error_message: 'invalid model param' } }) })
      },
      disconnect: async () => { disconnected3++ },
    })
    const startupRuntimeErrors: Error[] = []
    await assert.rejects(
      () => service3.start(() => {}, (err) => startupRuntimeErrors.push(err)),
      /invalid model param/,
    )
    assert.equal(startupRuntimeErrors.length, 0, 'startup task-failed must reject start() directly without invoking runtime onError')
    assert.equal(disconnected3, 1)

    // 4. startup task-failed + different send() error during sendRunTask must still reject with startupError instead of resolving silently
    const service4 = new FunASRService()
    let listener4: ((msg: any) => void) | null = null
    let disconnected4 = 0
    ;(service4 as any)._connectWebSocket = async () => ({
      addListener: (cb: (msg: any) => void) => { listener4 = cb; return () => { listener4 = null } },
      send: async () => {
        listener4?.({ type: 'Text', data: JSON.stringify({ header: { event: 'task-failed', error_message: 'auth rejected' } }) })
        throw new Error('ws closed while sending run-task')
      },
      disconnect: async () => { disconnected4++ },
    })
    const startupRuntimeErrors4: Error[] = []
    await assert.rejects(
      () => service4.start(() => {}, (err) => startupRuntimeErrors4.push(err)),
      /auth rejected/,
    )
    assert.equal(startupRuntimeErrors4.length, 0, 'startup task-failed followed by send error must reject start() with task-failed error')
    assert.equal(disconnected4, 1)
    assert.equal((service4 as any).startupError, null, 'startupError must be cleared after rejection')
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origLocalStorage })
  }
})

test('downsampleTo16kPcm resamples 48kHz to 16kHz and AudioProcessor guards concurrent start()', async () => {
  const { downsampleTo16kPcm, AudioProcessor } = await import('../src/utils/asr/audioProcessor.ts')

  // 48kHz linear ramp of 48 samples -> 16kHz 16 samples
  const input48k = new Float32Array(48)
  for (let i = 0; i < 48; i++) input48k[i] = i / 47
  const pcm16k = downsampleTo16kPcm(input48k, 48000)
  assert.equal(pcm16k.length, 16)
  assert.equal(pcm16k[0], 0)
  assert.ok(pcm16k[15] > 30000)

  // 16kHz passthrough
  const pcmSame = downsampleTo16kPcm(new Float32Array([0, 0.5, -1]), 16000)
  assert.deepEqual(Array.from(pcmSame), [0, Math.trunc(0.5 * 0x7FFF), -0x8000])

  // Non-finite sample rates (NaN / Infinity / -Infinity) safely fall back to passthrough quantization
  const pcmNan = downsampleTo16kPcm(new Float32Array([0, 0.5, -1]), Number.NaN)
  assert.deepEqual(Array.from(pcmNan), [0, Math.trunc(0.5 * 0x7FFF), -0x8000])
  const pcmInf = downsampleTo16kPcm(new Float32Array([0, 0.5, -1]), Number.POSITIVE_INFINITY)
  assert.deepEqual(Array.from(pcmInf), [0, Math.trunc(0.5 * 0x7FFF), -0x8000])

  // stop() swallows rejected AudioContext.close() without unhandledRejection
  const procWithRejectClose = new AudioProcessor()
  let closeCalled = 0
  ;(procWithRejectClose as any).context = {
    close: () => {
      closeCalled++
      return Promise.reject(new Error('already closed'))
    },
  }
  assert.doesNotThrow(() => procWithRejectClose.stop())
  assert.equal(closeCalled, 1)
  await new Promise((r) => setTimeout(r, 0))

  // AudioProcessor concurrent start(): canceled first getUserMedia stops its tracks immediately on resolution
  const origNavigator = globalThis.navigator
  const resolvers: Array<(stream: any) => void> = []
  let stoppedTracks = 0
  const makeStream = () => ({
    getTracks: () => [{ stop: () => { stoppedTracks++ } }],
  })

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: () => new Promise((resolve) => { resolvers.push(resolve) }),
      },
    },
  })

  try {
    const processor = new AudioProcessor()
    const p1 = processor.start(() => {})
    processor.stop()
    resolvers[0](makeStream())
    await p1
    assert.equal(stoppedTracks, 1, 'late-resolving MediaStream after stop() must stop tracks immediately')
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNavigator })
  }
})
