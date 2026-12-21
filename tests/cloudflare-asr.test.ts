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
