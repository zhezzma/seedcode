import test from 'node:test'
import assert from 'node:assert/strict'
import {
    buildCloudflareAiRunUrl,
    CloudflareASRService,
    DEFAULT_CLOUDFLARE_ASR_MODEL,
    DEFAULT_CLOUDFLARE_BASE_URL,
    isOfficialCloudflareBaseUrl,
    pcmToWav,
    uint8ArrayToBase64,
} from '../src/utils/asr/cloudflare-asr.ts'

test('isOfficialCloudflareBaseUrl distinguishes official root from proxies and explicit ai/run URLs', () => {
    assert.equal(isOfficialCloudflareBaseUrl('https://api.cloudflare.com'), true)
    assert.equal(isOfficialCloudflareBaseUrl('https://api.cloudflare.com/'), true)
    assert.equal(isOfficialCloudflareBaseUrl('https://api.cloudflare.com/client/v4/accounts/acc123/ai/run'), false)
    assert.equal(isOfficialCloudflareBaseUrl('https://proxy.example.com'), false)
    assert.equal(isOfficialCloudflareBaseUrl(''), false)
})

test('buildCloudflareAiRunUrl supports official, proxy, and explicit ai/run base URLs', () => {
    assert.equal(
        buildCloudflareAiRunUrl(DEFAULT_CLOUDFLARE_BASE_URL, 'acc-123', DEFAULT_CLOUDFLARE_ASR_MODEL),
        'https://api.cloudflare.com/client/v4/accounts/acc-123/ai/run/@cf/openai/whisper-large-v3-turbo',
    )
    assert.equal(
        buildCloudflareAiRunUrl('https://proxy.example.com/', '', '@cf/openai/whisper-large-v3-turbo'),
        'https://proxy.example.com/client/v4/accounts/proxy/ai/run/@cf/openai/whisper-large-v3-turbo',
    )
    assert.equal(
        buildCloudflareAiRunUrl('https://api.cloudflare.com/client/v4/accounts/acc-1/ai/run/', '', '@cf/openai/whisper'),
        'https://api.cloudflare.com/client/v4/accounts/acc-1/ai/run/@cf/openai/whisper',
    )
    assert.equal(
        buildCloudflareAiRunUrl('api.cloudflare.com', 'acc-2', '@cf/openai/whisper-large-v3-turbo'),
        'https://api.cloudflare.com/client/v4/accounts/acc-2/ai/run/@cf/openai/whisper-large-v3-turbo',
    )
    assert.equal(
        buildCloudflareAiRunUrl('https://api.cloudflare.com/client/v4/', 'acc-3', '@cf/openai/whisper'),
        'https://api.cloudflare.com/client/v4/accounts/acc-3/ai/run/@cf/openai/whisper',
    )
})

test('pcmToWav wraps raw 16kHz PCM16 mono bytes in a valid 44-byte RIFF/WAVE header', () => {
    const pcm = new Uint8Array([1, 0, 2, 0, 3, 0, 4, 0])
    const wav = pcmToWav(pcm, 16000)
    assert.equal(wav.length, 44 + pcm.length)
    assert.equal(String.fromCharCode(...wav.subarray(0, 4)), 'RIFF')
    assert.equal(String.fromCharCode(...wav.subarray(8, 12)), 'WAVE')
    assert.deepEqual(Array.from(wav.subarray(44)), [1, 0, 2, 0, 3, 0, 4, 0])
    const view = new DataView(wav.buffer)
    assert.equal(view.getUint32(24, true), 16000)
    assert.equal(view.getUint32(40, true), pcm.length)
})

test('CloudflareASRService requires accountId only for official Cloudflare root URL', async () => {
    const official = new CloudflareASRService({
        baseUrl: 'https://api.cloudflare.com',
        accountId: '',
        token: 'cf-token',
    })
    await assert.rejects(() => official.start(() => {}), /Account ID/i)

    const proxy = new CloudflareASRService({
        baseUrl: 'https://proxy.example.com',
        accountId: '',
        token: 'proxy-token',
    })
    await proxy.start(() => {})
    await proxy.stop()
})

test('CloudflareASRService posts base64 WAV for turbo model and handles subarrays and API errors', async () => {
    const origFetch = globalThis.fetch
    let capturedUrl = ''
    let capturedInit: RequestInit | undefined
    let mockStatus = 200
    let mockBody: unknown = { result: { text: '你好世界' }, success: true, errors: [], messages: [] }

    globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
        capturedUrl = String(input)
        capturedInit = init
        return new Response(JSON.stringify(mockBody), {
            status: mockStatus,
            headers: { 'Content-Type': 'application/json' },
        })
    }) as typeof fetch

    try {
        const svc = new CloudflareASRService({
            baseUrl: 'https://api.cloudflare.com',
            accountId: 'acc-99',
            token: 'secret-token',
            model: '@cf/openai/whisper-large-v3-turbo',
            language: 'zh',
        })

        const results: Array<{ text: string; isFinal: boolean }> = []
        await svc.start((text, isFinal) => results.push({ text, isFinal }))

        // Pass subarray with non-zero byteOffset
        const backing = new Int16Array([99, 1000, -1000, 88])
        svc.sendAudio(backing.subarray(1, 3))
        await svc.stop()

        assert.equal(
            capturedUrl,
            'https://api.cloudflare.com/client/v4/accounts/acc-99/ai/run/@cf/openai/whisper-large-v3-turbo',
        )
        assert.equal(capturedInit?.method, 'POST')
        assert.equal((capturedInit?.headers as Record<string, string>)?.Authorization, 'Bearer secret-token')
        const sent = JSON.parse(String(capturedInit?.body))
        assert.equal(sent.language, 'zh')
        assert.equal(sent.audio, uint8ArrayToBase64(pcmToWav(new Uint8Array(backing.subarray(1, 3).buffer, 2, 4), 16000)))
        assert.deepEqual(results, [{ text: '你好世界', isFinal: true }])

        // Non-turbo whisper sends byte array
        const whisperSvc = new CloudflareASRService({
            baseUrl: 'https://proxy.example.com',
            token: 'proxy-token',
            model: '@cf/openai/whisper',
        })
        await whisperSvc.start(() => {})
        whisperSvc.sendAudio(new Int16Array([1, 2]))
        await whisperSvc.stop()
        const whisperBody = JSON.parse(String(capturedInit?.body))
        assert.ok(Array.isArray(whisperBody.audio))
        assert.equal(whisperBody.audio.length, 44 + 4)

        // Error response triggers onError
        mockStatus = 403
        mockBody = { success: false, errors: [{ message: 'Invalid API token' }] }
        const errs: Error[] = []
        await svc.start(() => {}, (err) => errs.push(err))
        svc.sendAudio(new Int16Array([1, 2]))
        await svc.stop()
        assert.equal(errs.length, 1)
        assert.match(errs[0].message, /Invalid API token/)

        // Non-JSON error response (e.g. CDN 502 HTML) preserves HTTP status and snippet
        globalThis.fetch = (async () => new Response('<html>Bad Gateway</html>', {
            status: 502,
            headers: { 'Content-Type': 'text/html' },
        })) as typeof fetch
        const nonJsonErrs: Error[] = []
        await svc.start(() => {}, (err) => nonJsonErrs.push(err))
        svc.sendAudio(new Int16Array([1, 2]))
        await svc.stop()
        assert.equal(nonJsonErrs.length, 1)
        assert.match(nonJsonErrs[0].message, /HTTP 502.*Bad Gateway/)
    } finally {
        globalThis.fetch = origFetch
    }
})

test('CloudflareASRService.flush buffers segment 2 while segment 1 transcribes and delivers results in order', async () => {
    const origFetch = globalThis.fetch
    let callIndex = 0
    const resolvers: Array<() => void> = []
    const capturedBodies: string[] = []

    globalThis.fetch = (async (_input: URL | RequestInfo, init?: RequestInit) => {
        const idx = ++callIndex
        capturedBodies.push(String(init?.body ?? ''))
        await new Promise<void>((resolve) => { resolvers.push(resolve) })
        return new Response(JSON.stringify({
            result: { text: idx === 1 ? '第一句' : '第二句' },
            success: true,
        }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        })
    }) as typeof fetch

    try {
        const svc = new CloudflareASRService({
            baseUrl: 'https://proxy.example.com',
            token: 'proxy-token',
            model: '@cf/openai/whisper-large-v3-turbo',
            language: 'zh',
        })
        const results: string[] = []
        await svc.start((text) => results.push(text))

        svc.sendAudio(new Int16Array([100, -100]))
        const flush1 = svc.flush()
        await new Promise((r) => setTimeout(r, 0))
        assert.equal(callIndex, 1)

        // Segment 2 arrives while segment 1 HTTP request is still in flight
        svc.sendAudio(new Int16Array([200, -200, 300]))
        const flush2 = svc.flush()

        resolvers[0]()
        await flush1
        assert.deepEqual(results, ['第一句'])

        await new Promise((r) => setTimeout(r, 0))
        assert.equal(callIndex, 2)
        resolvers[1]()
        await flush2

        assert.deepEqual(results, ['第一句', '第二句'])
        assert.notEqual(capturedBodies[0], capturedBodies[1])
        await svc.stop()
    } finally {
        globalThis.fetch = origFetch
    }
})

test('CloudflareASRService.cancel discards buffered audio and sends zero HTTP requests', async () => {
    const origFetch = globalThis.fetch
    let fetchCalls = 0
    globalThis.fetch = (async () => {
        fetchCalls++
        return new Response(JSON.stringify({ result: { text: 'should not happen' }, success: true }), { status: 200 })
    }) as typeof fetch

    try {
        const svc = new CloudflareASRService({
            baseUrl: 'https://proxy.example.com',
            token: 'proxy-token',
        })
        const results: string[] = []
        await svc.start((text) => results.push(text))
        svc.sendAudio(new Int16Array([1, 2, 3, 4]))
        await svc.cancel()
        await svc.stop()
        assert.equal(fetchCalls, 0)
        assert.deepEqual(results, [])
    } finally {
        globalThis.fetch = origFetch
    }
})

test('CloudflareASRService.stop({ discardBuffered: true }) keeps in-flight flush but discards trailing silence PCM', async () => {
    const origFetch = globalThis.fetch
    let fetchCalls = 0
    let resolveFirst!: () => void

    globalThis.fetch = (async () => {
        fetchCalls++
        await new Promise<void>((resolve) => { resolveFirst = resolve })
        return new Response(JSON.stringify({ result: { text: '有效语音' }, success: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        })
    }) as typeof fetch

    try {
        const svc = new CloudflareASRService({
            baseUrl: 'https://proxy.example.com',
            token: 'proxy-token',
        })
        const results: string[] = []
        await svc.start((text) => results.push(text))

        svc.sendAudio(new Int16Array([100, -100]))
        const flushP = svc.flush()
        await new Promise((r) => setTimeout(r, 0))
        assert.equal(fetchCalls, 1)

        // Trailing silence collected while mic stays open during flush
        svc.sendAudio(new Int16Array([0, 0, 0, 0]))
        const stopP = svc.stop({ discardBuffered: true })

        resolveFirst()
        await Promise.all([flushP, stopP])

        assert.equal(fetchCalls, 1, 'trailing silence must not trigger a second Whisper request')
        assert.deepEqual(results, ['有效语音'])
    } finally {
        globalThis.fetch = origFetch
    }
})

test('CloudflareASRService.cancel aborts in-flight flush HTTP request and suppresses late callbacks', async () => {
    const origFetch = globalThis.fetch
    let capturedSignal: AbortSignal | undefined

    globalThis.fetch = (async (_input: URL | RequestInfo, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined
        return await new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
                reject(new DOMException('Aborted', 'AbortError'))
            })
            setTimeout(() => {
                resolve(new Response(JSON.stringify({ result: { text: 'late' }, success: true }), { status: 200 }))
            }, 50)
        })
    }) as typeof fetch

    try {
        const svc = new CloudflareASRService({
            baseUrl: 'https://proxy.example.com',
            token: 'proxy-token',
        })
        const results: string[] = []
        const errors: Error[] = []
        await svc.start((text) => results.push(text), (err) => errors.push(err))
        svc.sendAudio(new Int16Array([10, 20]))
        const flushP = svc.flush()
        await new Promise((r) => setTimeout(r, 0))
        await svc.cancel()
        await flushP

        assert.equal(capturedSignal?.aborted, true)
        assert.deepEqual(results, [])
        assert.deepEqual(errors, [])
    } finally {
        globalThis.fetch = origFetch
    }
})

test('postHttp aborts stalled request on timeout', async () => {
    const { postHttp } = await import('../src/utils/http-client.ts')
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (_input: URL | RequestInfo, init?: RequestInit) => {
        return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
                reject(new DOMException('Aborted', 'AbortError'))
            })
        })
    }) as typeof fetch

    try {
        await assert.rejects(
            () => postHttp('https://proxy.example.com/test', {}, '{}', undefined, 25),
            /timed out/i,
        )
    } finally {
        globalThis.fetch = origFetch
    }
})
