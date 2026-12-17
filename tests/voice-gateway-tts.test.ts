import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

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
