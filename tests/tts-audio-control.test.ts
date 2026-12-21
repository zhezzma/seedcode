import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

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

  removeEventListener(type: string, fn: () => void) {
    const list = this.listeners.get(type)
    if (!list) return
    const idx = list.indexOf(fn)
    if (idx !== -1) list.splice(idx, 1)
  }

  open() {
    this.readyState = 'open'
    for (const fn of [...(this.listeners.get('sourceopen') ?? [])]) {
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
    SEC_MS_GEC_VERSION,
    EDGE_TTS_ORIGIN,
    EDGE_TTS_USER_AGENT,
    generateMuid,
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
  assert.equal(SEC_MS_GEC_VERSION, `2-${CHROMIUM_FULL_VERSION}`)
  assert.match(EDGE_TTS_USER_AGENT, new RegExp(`Chrome/${CHROMIUM_MAJOR_VERSION}\\.0\\.0\\.0`))
  assert.match(EDGE_TTS_USER_AGENT, new RegExp(`Edg/${CHROMIUM_MAJOR_VERSION}\\.0\\.0\\.0`))
  assert.equal(EDGE_TTS_ORIGIN, 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold')
  assert.match(edgeSource, /Sec-MS-GEC-Version=\$\{SEC_MS_GEC_VERSION\}/)
  assert.doesNotMatch(edgeSource, /Sec-MS-GEC-Version=1-/)
  assert.match(edgeSource, /"Cookie":\s*`muid=\$\{generateMuid\(\)\};`/)
  assert.doesNotMatch(edgeSource, /localhost:18081/)
  assert.doesNotMatch(edgeSource, /new WebSocket\(/)
  assert.equal(EDGE_TTS_TAURI_ONLY_CODE, 'EDGE_TTS_TAURI_ONLY')

  const token = generateSecMsGecToken()
  assert.match(token, /^[0-9A-F]{16}-[0-9A-F]{64}$/)
  assert.equal(
    generateSecMsGecToken(1791888000),
    '492D7694A183A45E-56E821F95D4579C5B7C7E33DC7303FF379EC36D510213555BBBB9EB17EF15876',
  )
  assert.match(generateMuid(), /^[0-9A-F]{32}$/)

  await assert.rejects(
    () => new EdgeTTS()._connectWebSocket(),
    (err: unknown) =>
      err instanceof EdgeTtsTauriOnlyError &&
      err.code === EDGE_TTS_TAURI_ONLY_CODE &&
      isEdgeTtsTauriOnlyError(err) &&
      /Cloudflare Workers AI|Gemini TTS/i.test(err.message),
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
    /catch \(error\) \{[\s\S]*?if \(isEdgeTtsTauriOnlyError\(error\)[\s\S]*?const msg = i18n\.global\.t\('tts\.edgeTauriOnly'\)[\s\S]*?override\?\.onError\?\.\(msg\)[\s\S]*?useToast\(\)\.error\(msg\)/,
    'readAloud catch block must toast i18n tts.edgeTauriOnly and notify override.onError when EdgeTtsTauriOnlyError is caught',
  )
  assert.match(
    ttsSource,
    /const playWithMSE =[\s\S]*?if \(!signal\.aborted && !fatalError\) \{\s*fatalError = err\s*\}[\s\S]*?if \(fatalError\) throw fatalError/,
    'playWithMSE must rethrow non-abort stream errors so readAloud catch can toast them',
  )
  assert.match(
    ttsSource,
    /const playWithBlob =[\s\S]*?reject\(fatalError\)[\s\S]*?isEdgeTtsTauriOnlyError\(e\)/,
    'playWithBlob must reject with EdgeTtsTauriOnlyError so readAloud catch can toast it',
  )
})

test('useTTS readAloud supports preview override with readiness check and inline onError callback', () => {
  assert.match(ttsSource, /export interface TtsReadAloudOverride \{[\s\S]*engine:\s*TTSEngineType[\s\S]*config:\s*EngineConfig<TTSEngineType>[\s\S]*language\?:\s*'zh' \| 'en'[\s\S]*onError\?:\s*\(message:\s*string\)\s*=>\s*void/)
  assert.match(ttsSource, /const readAloud = async \(msgId: string, text: string, override\?: TtsReadAloudOverride\)/)
  assert.match(ttsSource, /if \(!isTtsConfigReady\(engine, config\)\) \{[\s\S]*override\?\.onError\?\.\(msg\)/)
  assert.match(ttsSource, /override\?\.onError\?\.\(message\)/)
})

test('createTTSEngine passes selected Edge voice and resolves locale for SSML', async () => {
  const { createTTSEngine } = await import('../src/utils/tts/index.ts')
  const { DEFAULT_EDGE_TTS_VOICE, EDGE_TTS_VOICES, EdgeTTS, resolveEdgeVoiceLang } = await import('../src/utils/tts/edge-tts.ts')

  assert.equal(resolveEdgeVoiceLang('en-US-AriaNeural'), 'en-US')
  assert.equal(resolveEdgeVoiceLang('zh-TW-HsiaoChenNeural'), 'zh-TW')
  assert.equal(resolveEdgeVoiceLang('zh-CN-liaoning-XiaobeiNeural'), 'zh-CN')
  assert.equal(resolveEdgeVoiceLang(''), 'zh-CN')
  assert.ok(EDGE_TTS_VOICES.some((v) => v.value === DEFAULT_EDGE_TTS_VOICE))

  const customEngine = createTTSEngine('edge', {
    baseUrl: '',
    token: '',
    model: '',
    voice: 'en-US-AriaNeural',
  })
  assert.ok(customEngine instanceof EdgeTTS)
  const customSsml = customEngine.buildSsml('Hello')
  assert.match(customSsml, /xml:lang="en-US"/)
  assert.match(customSsml, /name="en-US-AriaNeural"/)

  const defaultEngine = createTTSEngine('edge', {
    baseUrl: '',
    token: '',
    model: '',
    voice: '   ',
  })
  assert.ok(defaultEngine instanceof EdgeTTS)
  const defaultSsml = defaultEngine.buildSsml('你好')
  assert.match(defaultSsml, /xml:lang="zh-CN"/)
  assert.match(defaultSsml, new RegExp(`name="${DEFAULT_EDGE_TTS_VOICE}"`))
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

test('computePcmRms returns normalized amplitude for silence and speech', async () => {
  const { computePcmRms, VOICE_ACTIVITY_RMS_THRESHOLD } = await import('../src/utils/asr/audioProcessor.ts')
  assert.equal(computePcmRms(new Int16Array(0)), 0)
  assert.equal(computePcmRms(new Int16Array([0, 0, 0, 0])), 0)
  assert.ok(computePcmRms(new Int16Array([4000, -4000, 4000, -4000])) > VOICE_ACTIVITY_RMS_THRESHOLD)
  assert.ok(computePcmRms(new Int16Array([100, -100, 100, -100])) < VOICE_ACTIVITY_RMS_THRESHOLD)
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
