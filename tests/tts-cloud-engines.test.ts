import test from 'node:test'
import assert from 'node:assert/strict'
import { CloudflareTTS, DEFAULT_CLOUDFLARE_TTS_MODEL } from '../src/utils/tts/cloudflare-tts.ts'
import {
    buildGeminiTtsUrl,
    DEFAULT_GEMINI_TTS_BASE_URL,
    DEFAULT_GEMINI_TTS_MODEL,
    GeminiTTS,
} from '../src/utils/tts/gemini-tts.ts'
import { createTTSEngine } from '../src/utils/tts/index.ts'
import { EdgeTTS } from '../src/utils/tts/edge-tts.ts'

test('createTTSEngine routes edge, cloudflare, and gemini engines', () => {
    const edge = createTTSEngine('edge', { baseUrl: '', token: '', model: '', voice: 'en-US-AriaNeural' })
    assert.ok(edge instanceof EdgeTTS)
    assert.equal(edge.streamFormat, 'compressed')

    const cf = createTTSEngine('cloudflare', { baseUrl: 'https://api.cloudflare.com', accountId: 'acc', token: 'tok', model: DEFAULT_CLOUDFLARE_TTS_MODEL })
    assert.ok(cf instanceof CloudflareTTS)
    assert.equal(DEFAULT_CLOUDFLARE_TTS_MODEL, '@cf/deepgram/aura-1')
    assert.equal(cf.streamFormat, 'blob')

    const gemini = createTTSEngine('gemini', { baseUrl: DEFAULT_GEMINI_TTS_BASE_URL, token: 'key', model: DEFAULT_GEMINI_TTS_MODEL })
    assert.ok(gemini instanceof GeminiTTS)
    assert.equal(gemini.streamFormat, 'pcm')
})

test('CloudflareTTS handles MeloTTS JSON base64 WAV and Aura binary MP3 responses', async () => {
    const origFetch = globalThis.fetch
    let capturedUrl = ''
    let capturedBody: Record<string, unknown> = {}

    try {
        const fakeWav = new Uint8Array([
            0x52, 0x49, 0x46, 0x46,
            0x04, 0x00, 0x00, 0x00,
            0x57, 0x41, 0x56, 0x45,
        ])
        const b64Wav = btoa(String.fromCharCode(...fakeWav))
        globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
            capturedUrl = String(input)
            capturedBody = JSON.parse(String(init?.body))
            return new Response(JSON.stringify({ result: { audio: b64Wav }, success: true }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            })
        }) as typeof fetch

        const melo = new CloudflareTTS({
            baseUrl: 'https://api.cloudflare.com',
            accountId: 'acc-1',
            token: 'cf-key',
            model: '@cf/myshell-ai/melotts',
            language: 'zh',
        })
        const wavBlob = await melo.ttsPromise('你好')
        assert.equal(capturedUrl, 'https://api.cloudflare.com/client/v4/accounts/acc-1/ai/run/@cf/myshell-ai/melotts')
        assert.deepEqual(capturedBody, { prompt: '你好', lang: 'zh' })
        assert.equal(wavBlob.type, 'audio/wav')
        assert.deepEqual(Array.from(new Uint8Array(await wavBlob.arrayBuffer())), Array.from(fakeWav))

        const fakeMp3 = new Uint8Array([0x49, 0x44, 0x33, 0x03])
        globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
            capturedUrl = String(input)
            capturedBody = JSON.parse(String(init?.body))
            return new Response(fakeMp3, {
                status: 200,
                headers: { 'Content-Type': 'audio/mpeg' },
            })
        }) as typeof fetch

        const aura = new CloudflareTTS({
            baseUrl: 'https://proxy.example.com',
            token: 'proxy-key',
            model: '@cf/deepgram/aura-1',
            voice: 'asteria',
        })
        const mp3Blob = await aura.ttsPromise('Hello')
        assert.equal(capturedUrl, 'https://proxy.example.com/client/v4/accounts/proxy/ai/run/@cf/deepgram/aura-1')
        assert.deepEqual(capturedBody, { text: 'Hello', speaker: 'asteria', encoding: 'mp3' })
        assert.equal(mp3Blob.type, 'audio/mpeg')
        assert.deepEqual(Array.from(new Uint8Array(await mp3Blob.arrayBuffer())), Array.from(fakeMp3))

        // 0-byte binary response is rejected
        globalThis.fetch = (async () => new Response(new Uint8Array(0), {
            status: 200,
            headers: { 'Content-Type': 'audio/mpeg' },
        })) as typeof fetch
        await assert.rejects(() => aura.ttsPromise('Empty'), /Empty audio data/)
    } finally {
        globalThis.fetch = origFetch
    }
})

test('buildGeminiTtsUrl and GeminiTTS call native generateContent and emit PCM chunks', async () => {
    assert.equal(
        buildGeminiTtsUrl('https://generativelanguage.googleapis.com', 'gemini-3.1-flash-tts-preview'),
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-tts-preview:generateContent',
    )
    assert.equal(
        buildGeminiTtsUrl('https://proxy.example.com/', 'models/gemini-3.1-flash-tts-preview'),
        'https://proxy.example.com/v1beta/models/gemini-3.1-flash-tts-preview:generateContent',
    )
    assert.equal(
        buildGeminiTtsUrl('https://proxy.example.com/v1beta/models/', 'gemini-test'),
        'https://proxy.example.com/v1beta/models/gemini-test:generateContent',
    )
    assert.equal(
        buildGeminiTtsUrl('https://generativelanguage.googleapis.com/v1beta', 'gemini-test'),
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent',
    )
    assert.equal(
        buildGeminiTtsUrl('proxy.example.com', 'gemini-test'),
        'https://proxy.example.com/v1beta/models/gemini-test:generateContent',
    )

    const origFetch = globalThis.fetch
    let capturedUrl = ''
    let capturedHeaders: Record<string, string> = {}
    let capturedBody: Record<string, any> = {}

    const pcmBytes1 = new Uint8Array([10, 0, 20, 0])
    const pcmBytes2 = new Uint8Array([30, 0])
    const b64Pcm1 = btoa(String.fromCharCode(...pcmBytes1))
    const b64Pcm2 = btoa(String.fromCharCode(...pcmBytes2))

    globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
        capturedUrl = String(input)
        capturedHeaders = init?.headers as Record<string, string>
        capturedBody = JSON.parse(String(init?.body))
        return new Response(
            JSON.stringify({
                candidates: [
                    {
                        content: {
                            parts: [
                                { inlineData: { mimeType: 'audio/L16;rate=24000', data: b64Pcm1 } },
                                { inlineData: { mimeType: 'audio/L16;rate=24000', data: b64Pcm2 } },
                            ],
                        },
                    },
                ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
    }) as typeof fetch

    try {
        const tts = new GeminiTTS({
            baseUrl: 'https://proxy.example.com',
            token: 'gw-key',
            model: 'gemini-3.1-flash-tts-preview',
            voice: 'Aoede',
        })

        const chunks: Uint8Array[] = []
        let ended = false
        const errors: unknown[] = []
        await tts.stream('你好世界', {
            onChunk: (c) => chunks.push(c),
            onEnd: () => { ended = true },
            onError: (e) => errors.push(e),
        })

        assert.equal(capturedUrl, 'https://proxy.example.com/v1beta/models/gemini-3.1-flash-tts-preview:generateContent')
        assert.equal(capturedHeaders['x-goog-api-key'], 'gw-key')
        assert.deepEqual(capturedBody.generationConfig.responseModalities, ['AUDIO'])
        assert.equal(capturedBody.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Aoede')
        assert.equal(chunks.length, 1)
        assert.deepEqual(Array.from(chunks[0]), [10, 0, 20, 0, 30, 0])
        assert.equal(ended, true)
        assert.equal(errors.length, 0)

        // HTTP error surfaces via onError
        globalThis.fetch = (async () => new Response('quota exceeded', { status: 429 })) as typeof fetch
        const httpErrors: Error[] = []
        await tts.stream('fail', {
            onChunk: () => {},
            onEnd: () => {},
            onError: (e) => httpErrors.push(e),
        })
        assert.equal(httpErrors.length, 1)
        assert.match(httpErrors[0].message, /HTTP 429.*quota exceeded/)

        // Pre-aborted signal suppresses fetch and callbacks
        const controller = new AbortController()
        controller.abort()
        let called = false
        globalThis.fetch = (async () => {
            called = true
            throw new Error('should not be called')
        }) as typeof fetch
        let abortCallbacks = 0
        await tts.stream('skip', {
            onChunk: () => { abortCallbacks++ },
            onEnd: () => { abortCallbacks++ },
            onError: () => { abortCallbacks++ },
        }, controller.signal)
        assert.equal(called, false)
        assert.equal(abortCallbacks, 0)
    } finally {
        globalThis.fetch = origFetch
    }
})
