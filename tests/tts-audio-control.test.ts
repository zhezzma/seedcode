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
      streamFormat: 'mpeg',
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
      streamFormat: 'mpeg',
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
      streamFormat: 'mpeg',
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
      streamFormat: 'mpeg',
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
})
