import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const source = readFileSync(path.join(root, 'src/utils/asr/speechRecognition.ts'), 'utf8')
const chatInputSource = readFileSync(path.join(root, 'src/composables/useChatInput.ts'), 'utf8')
const microphoneErrorsSource = readFileSync(path.join(root, 'src/utils/microphone-errors.ts'), 'utf8')

test('legacy speech recognition startup initializes microphone before connecting ASR engine', () => {
  assert.match(source, /await this\.audioProcessor\.start\(/)
  assert.match(
    source,
    /await this\.audioProcessor\.start\([\s\S]*const engine = this\.createEngine\(selection\.engine, selection\.config\)[\s\S]*this\.currentEngine = engine[\s\S]*await engine\.start\(onResult,\s*runtimeErrorHandler\)/,
  )
})

test('chat input delegates microphone errors to the shared error helper', () => {
  assert.match(chatInputSource, /getMicrophoneErrorMessage\(error\)/)
  assert.match(microphoneErrorsSource, /NotFoundError/)
  assert.match(microphoneErrorsSource, /Requested device not found/)
  assert.match(microphoneErrorsSource, /未找到可用的麦克风设备/)
})

test('SpeechRecognitionService guards stop+restart races during startup and swallows aborted start errors', async () => {
  const { SpeechRecognitionService } = await import('../src/utils/asr/speechRecognition.ts')
  const defaultSelection = () => ({
    engine: 'cloudflare',
    config: { baseUrl: 'https://api.cloudflare.com', accountId: 'acc-1', token: 'test-token', model: '@cf/openai/whisper-large-v3-turbo' },
  })

  // Case 1: stop() called while audioProcessor.start() is pending -> stops mic on late resolve, never creates engine
  {
    const svc = new SpeechRecognitionService(defaultSelection)
    let resolveAudio!: () => void
    let audioStopCalls = 0
    let engineCreated = 0
    ;(svc as any).audioProcessor = {
      start: () => new Promise<void>((resolve) => { resolveAudio = resolve }),
      stop: () => { audioStopCalls++ },
    }
    ;(svc as any).createEngine = () => {
      engineCreated++
      return { start: async () => {}, sendAudio: async () => {}, stop: async () => {} }
    }

    const startP = svc.start(() => {})
    await svc.stop()
    resolveAudio()
    await startP

    assert.equal(audioStopCalls, 1, 'late-resolved audioProcessor must be stopped immediately after stop()')
    assert.equal(engineCreated, 0, 'cancelled startup must not create an ASR engine')
  }

  // Case 2: stop() during engine1.start() followed immediately by start() #2 ->
  // engine1 abort error is swallowed (no toast) and must NOT kill engine2
  {
    const svc = new SpeechRecognitionService(defaultSelection)
    let audioStopCalls = 0
    let audioCallback: ((pcm: Int16Array) => void) | null = null
    ;(svc as any).audioProcessor = {
      start: async (cb: (pcm: Int16Array) => void) => { audioCallback = cb },
      stop: () => { audioStopCalls++ },
    }

    let rejectEngine1!: (err: Error) => void
    let engine1Stops = 0
    let engine2Stops = 0
    const engine2Audio: Int16Array[] = []
    let engineIndex = 0
    ;(svc as any).createEngine = () => {
      engineIndex++
      if (engineIndex === 1) {
        return {
          start: () => new Promise<void>((_resolve, reject) => { rejectEngine1 = reject }),
          sendAudio: async () => {},
          stop: async () => {
            engine1Stops++
            rejectEngine1(new Error('Cloudflare ASR connection aborted'))
          },
        }
      }
      return {
        start: async () => {},
        sendAudio: async (pcm: Int16Array) => { engine2Audio.push(pcm) },
        stop: async () => { engine2Stops++ },
      }
    }

    const start1 = svc.start(() => {})
    await new Promise((r) => setTimeout(r, 0))

    // User stops session 1 during connect and immediately starts session 2
    await svc.stop()
    const start2 = svc.start(() => {})
    await Promise.all([start1, start2])

    assert.equal(engine1Stops, 1)
    assert.equal(engine2Stops, 0, 'stale session 1 catch must not stop session 2')
    assert.equal(audioStopCalls, 1, 'only explicit stop() should stop audioProcessor, not stale catch')

    // Session 2 is active and receives audio
    const sample = new Int16Array([123, -456])
    audioCallback?.(sample)
    assert.equal(engine2Audio.length, 1)
    assert.equal(engine2Audio[0], sample)

    await svc.stop()
    assert.equal(engine2Stops, 1)
  }

  // Case 3: Genuine engine startup failure without stop() cleans up and rethrows
  {
    const svc = new SpeechRecognitionService(defaultSelection)
    let audioStopCalls = 0
    let engineStops = 0
    ;(svc as any).audioProcessor = {
      start: async () => {},
      stop: () => { audioStopCalls++ },
    }
    ;(svc as any).createEngine = () => ({
      start: async () => { throw new Error('connect timeout') },
      sendAudio: async () => {},
      stop: async () => { engineStops++ },
    })

    await assert.rejects(() => svc.start(() => {}), /connect timeout/)
    assert.equal(audioStopCalls, 1)
    assert.equal(engineStops, 1)
  }

  // Case 4: HTTP/API errors emitted from engine.stop() must still reach onError (not swallowed)
  {
    const svc = new SpeechRecognitionService(defaultSelection)
    let savedOnError: ((err: Error) => void) | undefined
    ;(svc as any).audioProcessor = {
      start: async () => {},
      stop: () => {},
    }
    ;(svc as any).createEngine = () => ({
      start: async (_onResult: any, onError?: (err: Error) => void) => {
        savedOnError = onError
      },
      sendAudio: async () => {},
      stop: async () => {
        savedOnError?.(new Error('Cloudflare ASR API error: HTTP 401'))
      },
    })

    const receivedErrors: Error[] = []
    await svc.start(() => {}, (err) => receivedErrors.push(err))
    await svc.stop()
    assert.equal(receivedErrors.length, 1, 'stop() must not swallow errors emitted during engine finalization')
    assert.match(receivedErrors[0].message, /HTTP 401/)
  }
})

test('SpeechRecognitionService.flush keeps microphone live and cancel stops mic without calling stop()', async () => {
  const { SpeechRecognitionService } = await import('../src/utils/asr/speechRecognition.ts')
  const defaultSelection = () => ({
    engine: 'cloudflare',
    config: { baseUrl: 'https://proxy.example.com', token: 'test-token', model: '@cf/openai/whisper-large-v3-turbo' },
  })

  const svc = new SpeechRecognitionService(defaultSelection)
  let audioStopCalls = 0
  let flushCalls = 0
  let cancelCalls = 0
  let stopCalls = 0
  let audioCallback: ((pcm: Int16Array) => void) | null = null
  const receivedAudio: Int16Array[] = []

  ;(svc as any).audioProcessor = {
    start: async (cb: (pcm: Int16Array) => void) => { audioCallback = cb },
    stop: () => { audioStopCalls++ },
  }
  ;(svc as any).createEngine = () => ({
    start: async () => {},
    sendAudio: (pcm: Int16Array) => { receivedAudio.push(pcm) },
    flush: async () => { flushCalls++ },
    cancel: async () => { cancelCalls++ },
    stop: async () => { stopCalls++ },
  })

  await svc.start(() => {})
  await svc.flush()
  assert.equal(flushCalls, 1)
  assert.equal(audioStopCalls, 0, 'flush() must keep the microphone live')

  const seg2 = new Int16Array([42, -42])
  audioCallback?.(seg2)
  assert.equal(receivedAudio.length, 1)
  assert.equal(receivedAudio[0], seg2)

  await svc.cancel()
  assert.equal(audioStopCalls, 1, 'cancel() must stop the microphone')
  assert.equal(cancelCalls, 1, 'cancel() must invoke engine.cancel()')
  assert.equal(stopCalls, 0, 'cancel() must not fall back to engine.stop() when cancel() is implemented')
})

test('SpeechRecognitionService.cancel aborts stoppingEngine during stop() and forwards stop options', async () => {
  const { SpeechRecognitionService } = await import('../src/utils/asr/speechRecognition.ts')
  const defaultSelection = () => ({
    engine: 'cloudflare',
    config: { baseUrl: 'https://proxy.example.com', token: 'test-token', model: '@cf/openai/whisper-large-v3-turbo' },
  })

  const svc = new SpeechRecognitionService(defaultSelection)
  let savedOnError: ((err: Error) => void) | undefined
  let resolveStop!: () => void
  let cancelCalls = 0
  let receivedStopOptions: unknown

  ;(svc as any).audioProcessor = {
    start: async () => {},
    stop: () => {},
  }
  ;(svc as any).createEngine = () => ({
    start: async (_onResult: any, onError?: (err: Error) => void) => {
      savedOnError = onError
    },
    sendAudio: () => {},
    cancel: async () => {
      cancelCalls++
      savedOnError?.(new Error('late error after cancel'))
      resolveStop()
    },
    stop: async (options?: unknown) => {
      receivedStopOptions = options
      await new Promise<void>((resolve) => { resolveStop = resolve })
    },
  })

  const errors: Error[] = []
  await svc.start(() => {}, (err) => errors.push(err))
  const stopP = svc.stop({ discardBuffered: true })
  await new Promise((r) => setTimeout(r, 0))
  await svc.cancel()
  await stopP

  assert.deepEqual(receivedStopOptions, { discardBuffered: true })
  assert.equal(cancelCalls, 1, 'cancel() must still abort engine while stop() is awaiting')
  assert.equal(errors.length, 0, 'late errors emitted after cancel() must be suppressed')
})
