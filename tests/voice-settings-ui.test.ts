import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const settingsSource = readFileSync(path.join(root, 'src/views/SettingsView.vue'), 'utf8')
const speechRecognitionSource = readFileSync(path.join(root, 'src/utils/asr/speechRecognition.ts'), 'utf8')
const ttsFactorySource = readFileSync(path.join(root, 'src/utils/tts/index.ts'), 'utf8')
const zhSource = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
const enSource = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')

test('settings page configures Cloudflare Workers AI, Edge TTS voice, and Gemini TTS without Voice Gateway', () => {
  assert.doesNotMatch(settingsSource, /voice-gateway|VoiceGateway|fun-asr|FunASR|asrEngineFunAsr|ttsEngineQwen|'qwen'/)
  assert.match(settingsSource, /asrConfig:\s*\{[\s\S]*engine:\s*'cloudflare'[\s\S]*accountId:\s*''/)
  assert.match(settingsSource, /ttsConfig:\s*\{[\s\S]*engine:\s*'edge'[\s\S]*voice:\s*DEFAULT_EDGE_TTS_VOICE/)
  assert.match(settingsSource, /id="asr_settings_modal"[\s\S]*settings\.asrGeneralSettings[\s\S]*settings\.asrLanguage[\s\S]*editForm\.asrLanguage[\s\S]*settings\.asrSilenceTimeout[\s\S]*editForm\.asrSilenceTimeout[\s\S]*settings\.asrAutoSend[\s\S]*editForm\.asrAutoSend[\s\S]*settings\.asrModelSelection[\s\S]*settings\.asrEngineCloudflare[\s\S]*settings\.baseUrl[\s\S]*editForm\.asrConfig\.baseUrl[\s\S]*settings\.accountId[\s\S]*editForm\.asrConfig\.accountId[\s\S]*settings\.engineToken[\s\S]*editForm\.asrConfig\.token[\s\S]*editForm\.asrConfig\.model/)
  assert.match(settingsSource, /id="tts_settings_modal"[\s\S]*value="edge"[\s\S]*value="cloudflare"[\s\S]*value="gemini"[\s\S]*<template v-if="editForm\.ttsEngine === 'edge'">[\s\S]*settings\.ttsVoice[\s\S]*editForm\.ttsConfig\.voice[\s\S]*EDGE_TTS_VOICES[\s\S]*<template v-else>[\s\S]*editForm\.ttsConfig\.baseUrl[\s\S]*v-if="editForm\.ttsEngine === 'cloudflare'"[\s\S]*editForm\.ttsConfig\.accountId[\s\S]*editForm\.ttsConfig\.token[\s\S]*editForm\.ttsConfig\.model/)
  assert.match(settingsSource, /configStore\.saveTtsEngineConfig\('edge',\s*\{\s*voice:/)
  assert.match(settingsSource, /configStore\.saveTtsEngineConfig\('cloudflare',/)
  assert.match(settingsSource, /configStore\.saveTtsEngineConfig\('gemini',/)
})

test('engine factories use Cloudflare Workers AI, Edge TTS, and Gemini TTS only', () => {
  assert.doesNotMatch(speechRecognitionSource, /voice-gateway|VoiceGateway|fun-asr|FunASR/)
  assert.match(speechRecognitionSource, /new CloudflareASRService\(config\)/)
  assert.doesNotMatch(ttsFactorySource, /voice-gateway|VoiceGateway|qwen|QwenTTS/)
  assert.match(ttsFactorySource, /new CloudflareTTS\(config\)/)
  assert.match(ttsFactorySource, /new GeminiTTS\(config\)/)
  assert.match(ttsFactorySource, /new EdgeTTS\(\{\s*voice:\s*config\.voice\s*\}\)/)
})

test('i18n uses official Cloudflare/Gemini labels and removes Voice Gateway branding', () => {
  assert.doesNotMatch(zhSource, /Voice Gateway|asrEngineFunAsr|ttsEngineQwen/)
  assert.doesNotMatch(enSource, /Voice Gateway|asrEngineFunAsr|ttsEngineQwen/)
  assert.match(zhSource, /asrEngineCloudflare: 'Cloudflare Workers AI'/)
  assert.match(zhSource, /ttsEngineCloudflare: 'Cloudflare Workers AI'/)
  assert.match(zhSource, /ttsEngineGemini: 'Google Gemini TTS'/)
  assert.match(zhSource, /accountId: 'Account ID'/)
  assert.match(zhSource, /baseUrlPlaceholder: '例如: https:\/\/api\.cloudflare\.com'/)
  assert.match(zhSource, /cloudflareTtsModelPlaceholder: "默认: \{'@'\}cf\/deepgram\/aura-1"/)
  assert.match(zhSource, /ttsVoice: '朗读声音'/)
  assert.match(zhSource, /asrGeneralSettings: '通用参数'/)
  assert.match(zhSource, /asrModelSelection: '模型选择'/)
  assert.match(enSource, /asrEngineCloudflare: 'Cloudflare Workers AI'/)
  assert.match(enSource, /ttsEngineCloudflare: 'Cloudflare Workers AI'/)
  assert.match(enSource, /ttsEngineGemini: 'Google Gemini TTS'/)
  assert.match(enSource, /accountId: 'Account ID'/)
  assert.match(enSource, /baseUrlPlaceholder: 'e\.g\. https:\/\/api\.cloudflare\.com'/)
  assert.match(enSource, /cloudflareTtsModelPlaceholder: "Default: \{'@'\}cf\/deepgram\/aura-1"/)
  assert.match(enSource, /ttsVoice: 'Voice'/)
  assert.match(enSource, /asrGeneralSettings: 'General Parameters'/)
  assert.match(enSource, /asrModelSelection: 'Model Selection'/)
})
