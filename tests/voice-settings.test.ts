import test from 'node:test'
import assert from 'node:assert/strict'
import { createPinia, setActivePinia } from 'pinia'

class MemoryStorage implements Storage {
    private data = new Map<string, string>()

    get length() {
        return this.data.size
    }

    clear() {
        this.data.clear()
    }

    getItem(key: string) {
        return this.data.has(key) ? this.data.get(key)! : null
    }

    key(index: number) {
        return Array.from(this.data.keys())[index] ?? null
    }

    removeItem(key: string) {
        this.data.delete(key)
    }

    setItem(key: string, value: string) {
        this.data.set(key, value)
    }
}

const originalLocalStorage = globalThis.localStorage
const storage = new MemoryStorage()
Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
})

const createStore = async () => {
    setActivePinia(createPinia())
    const mod = await import('../src/stores/setting.ts')
    return mod.useUiSettingsStore()
}

test.after(() => {
    Object.defineProperty(globalThis, 'localStorage', {
        value: originalLocalStorage,
        configurable: true,
    })
})

test.beforeEach(() => {
    storage.clear()
})

test('defaults voice settings to official Cloudflare Workers AI, Edge TTS, and Gemini TTS configs', async () => {
    const store = await createStore()

    assert.equal(store.asrEngine, 'cloudflare')
    assert.equal(store.ttsEngine, 'edge')
    assert.deepEqual(store.asrConfigs, [
        {
            engine: 'cloudflare',
            baseUrl: 'https://api.cloudflare.com',
            accountId: '',
            token: '',
            model: '@cf/openai/whisper-large-v3-turbo',
        },
    ])
    assert.deepEqual(store.ttsConfigs, [
        { engine: 'edge', baseUrl: '', token: '', model: '', voice: 'zh-CN-XiaoyiNeural' },
        {
            engine: 'cloudflare',
            baseUrl: 'https://api.cloudflare.com',
            accountId: '',
            token: '',
            model: '@cf/deepgram/aura-1',
        },
        {
            engine: 'gemini',
            baseUrl: 'https://generativelanguage.googleapis.com',
            token: '',
            model: 'gemini-3.1-flash-tts-preview',
            voice: 'Aoede',
        },
    ])
})

test('readiness gating requires accountId for official Cloudflare URL but not for proxy', async () => {
    const store = await createStore()

    // Official root without accountId -> not configured
    store.saveAsrEngineConfig('cloudflare', {
        baseUrl: 'https://api.cloudflare.com',
        accountId: '',
        token: 'cf-token',
    })
    assert.equal(store.isCurrentAsrConfigured, false)

    // Official root with accountId -> configured
    store.saveAsrEngineConfig('cloudflare', { accountId: 'acc-123' })
    assert.equal(store.isCurrentAsrConfigured, true)

    // Proxy without accountId -> configured
    store.saveAsrEngineConfig('cloudflare', {
        baseUrl: 'https://proxy.example.com',
        accountId: '',
        token: 'gw-token',
    })
    assert.equal(store.isCurrentAsrConfigured, true)

    // TTS readiness
    store.save({ ttsEngine: 'edge' })
    assert.equal(store.isCurrentTtsConfigured, true)

    store.save({ ttsEngine: 'cloudflare' })
    store.saveTtsEngineConfig('cloudflare', { baseUrl: 'https://api.cloudflare.com', accountId: '', token: 'cf-token' })
    assert.equal(store.isCurrentTtsConfigured, false)
    store.saveTtsEngineConfig('cloudflare', { accountId: 'acc-456' })
    assert.equal(store.isCurrentTtsConfigured, true)

    store.save({ ttsEngine: 'gemini' })
    assert.equal(store.isCurrentTtsConfigured, false)
    store.saveTtsEngineConfig('gemini', { token: 'gemini-key' })
    assert.equal(store.isCurrentTtsConfigured, true)
})

test('migrates legacy voice-gateway, fun-asr, and qwen configs to cloudflare, edge, and gemini', async () => {
    storage.setItem('openclaw_config', JSON.stringify({
        asrEngine: 'voice-gateway',
        ttsEngine: 'voice-gateway',
        asrConfigs: [
            { engine: 'fun-asr', baseUrl: '', token: 'old-fun', model: 'fun-asr-realtime' },
            { engine: 'voice-gateway', baseUrl: 'https://proxy.example.com', token: 'vg-asr-tok', model: 'whisper-v3' },
        ],
        ttsConfigs: [
            { engine: 'qwen', baseUrl: '', token: 'old-qwen', model: 'qwen3-tts' },
            { engine: 'voice-gateway', baseUrl: 'https://proxy.example.com', token: 'vg-tts-tok', model: 'gemini-3.1-flash-tts-preview' },
            { engine: 'edge', baseUrl: '', token: '', model: '' },
        ],
    }))

    const store = await createStore()
    assert.equal(store.asrEngine, 'cloudflare')
    assert.equal(store.ttsEngine, 'gemini')
    assert.deepEqual(store.getAsrConfig('cloudflare'), {
        engine: 'cloudflare',
        baseUrl: 'https://proxy.example.com',
        accountId: '',
        token: 'vg-asr-tok',
        model: 'whisper-v3',
    })
    assert.deepEqual(store.getTtsConfig('gemini'), {
        engine: 'gemini',
        baseUrl: 'https://proxy.example.com',
        token: 'vg-tts-tok',
        model: 'gemini-3.1-flash-tts-preview',
        voice: 'Aoede',
    })
    assert.deepEqual(store.getTtsConfig('edge'), {
        engine: 'edge',
        baseUrl: '',
        token: '',
        model: '',
        voice: 'zh-CN-XiaoyiNeural',
    })
})

test('does NOT migrate unconfigured legacy voice-gateway entries with empty token', async () => {
    storage.setItem('openclaw_config', JSON.stringify({
        asrEngine: 'voice-gateway',
        ttsEngine: 'voice-gateway',
        asrConfigs: [
            { engine: 'voice-gateway', baseUrl: 'https://legacy.example.com', token: '', model: 'whisper-old' },
        ],
        ttsConfigs: [
            { engine: 'voice-gateway', baseUrl: 'https://legacy.example.com', token: '   ', model: 'gemini-old' },
        ],
    }))

    const store = await createStore()
    assert.equal(store.asrEngine, 'cloudflare')
    assert.equal(store.ttsEngine, 'edge')
    assert.equal(store.getAsrConfig('cloudflare').baseUrl, 'https://api.cloudflare.com')
    assert.equal(store.getAsrConfig('cloudflare').token, '')
    assert.equal(store.getTtsConfig('gemini').baseUrl, 'https://generativelanguage.googleapis.com')
    assert.equal(store.getTtsConfig('gemini').token, '')
})

test('persists and normalizes general ASR settings (language, silence timeout, auto-send)', async () => {
    const { normalizeAsrSilenceTimeout } = await import('../src/stores/setting.ts')
    assert.equal(normalizeAsrSilenceTimeout(-5), 0)
    assert.equal(normalizeAsrSilenceTimeout(120), 60)
    assert.equal(normalizeAsrSilenceTimeout('bad'), 1.5)
    assert.equal(normalizeAsrSilenceTimeout(2.56), 2.6)

    const store = await createStore()
    assert.equal(store.asrLanguage, 'auto')
    assert.equal(store.asrSilenceTimeout, 1.5)
    assert.equal(store.asrAutoSend, false)

    store.save({
        asrLanguage: 'en',
        asrSilenceTimeout: 4.5,
        asrAutoSend: true,
    })

    const reloaded = await createStore()
    assert.equal(reloaded.asrLanguage, 'en')
    assert.equal(reloaded.asrSilenceTimeout, 4.5)
    assert.equal(reloaded.asrAutoSend, true)

    storage.setItem('openclaw_config', JSON.stringify({
        asrLanguage: 'invalid',
        asrSilenceTimeout: 999,
        asrAutoSend: 'yes',
    }))
    const normalized = await createStore()
    assert.equal(normalized.asrLanguage, 'auto')
    assert.equal(normalized.asrSilenceTimeout, 60)
    assert.equal(normalized.asrAutoSend, false)
})

test('migrates deprecated @cf/myshell-ai/melotts config to @cf/deepgram/aura-1', async () => {
    storage.setItem('openclaw_config', JSON.stringify({
        ttsEngine: 'cloudflare',
        ttsConfigs: [
            {
                engine: 'cloudflare',
                baseUrl: 'https://api.cloudflare.com',
                accountId: 'acc-1',
                token: 'cf-tok',
                model: '@cf/myshell-ai/melotts',
            },
        ],
    }))

    const store = await createStore()
    assert.equal(store.getTtsConfig('cloudflare').model, '@cf/deepgram/aura-1')
})

test('isTtsConfigReady validates edge, cloudflare, and gemini configs independently of store state', async () => {
    const { isTtsConfigReady } = await import('../src/stores/setting.ts')
    assert.equal(isTtsConfigReady('edge', {}), true)
    assert.equal(isTtsConfigReady('cloudflare', { baseUrl: 'https://api.cloudflare.com', accountId: '', token: 'tok' }), false)
    assert.equal(isTtsConfigReady('cloudflare', { baseUrl: 'https://api.cloudflare.com', accountId: 'acc', token: 'tok' }), true)
    assert.equal(isTtsConfigReady('cloudflare', { baseUrl: 'https://proxy.example.com', accountId: '', token: 'tok' }), true)
    assert.equal(isTtsConfigReady('cloudflare', { baseUrl: 'https://proxy.example.com', token: '' }), false)
    assert.equal(isTtsConfigReady('gemini', { baseUrl: 'https://generativelanguage.googleapis.com', token: '' }), false)
    assert.equal(isTtsConfigReady('gemini', { baseUrl: 'https://generativelanguage.googleapis.com', token: 'gem-tok' }), true)
})

test('isAsrConfigReady validates cloudflare official and proxy ASR configs independently of store state', async () => {
    const { isAsrConfigReady } = await import('../src/stores/setting.ts')
    assert.equal(isAsrConfigReady({ baseUrl: 'https://api.cloudflare.com', accountId: '', token: 'tok' }), false)
    assert.equal(isAsrConfigReady({ baseUrl: 'https://api.cloudflare.com', accountId: 'acc', token: 'tok' }), true)
    assert.equal(isAsrConfigReady({ baseUrl: 'https://proxy.example.com', accountId: '', token: 'tok' }), true)
    assert.equal(isAsrConfigReady({ baseUrl: 'https://proxy.example.com', token: '' }), false)
    assert.equal(isAsrConfigReady({ baseUrl: '', token: 'tok' }), false)
})
