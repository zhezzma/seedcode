import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const chatInputSource = readFileSync(path.join(root, 'src/composables/useChatInput.ts'), 'utf8')
const chatInputVueSource = readFileSync(path.join(root, 'src/components/chat/ChatInput.vue'), 'utf8')
const zhSource = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
const enSource = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')

test('chat input microphone gating uses normalized ASR readiness getters', () => {
  assert.match(chatInputSource, /if \(!settingsStore\.isCurrentAsrConfigured\)/)
  assert.doesNotMatch(chatInputSource, /settingsStore\.asrToken/)
  assert.doesNotMatch(chatInputSource, /settingsStore\.asrModel/)
  assert.match(chatInputSource, /i18n\.global\.t\('asr\.notConfigured'\)/)
  assert.match(zhSource, /asr:\s*\{[\s\S]*notConfigured:/)
  assert.match(enSource, /asr:\s*\{[\s\S]*notConfigured:/)
})

test('chat input guards hot-mic flush, discards trailing silence, and keeps send shortcut unified', () => {
  assert.match(chatInputSource, /if \(recordingSessionSeq !== sessionSeq \|\| !micOpen\)/)
  assert.match(chatInputSource, /discardBuffered:\s*!hasUnflushedSpeech/)
  assert.doesNotMatch(chatInputSource, /if \(isSendShortcut\(e, useUiSettingsStore\(\)\.sendShortcut\)\) \{[\s\S]{0,80}stopRecording\(\)/)
})

test('chat input microphone visibility follows current ASR readiness', () => {
  assert.match(chatInputVueSource, /settingsStore\.isCurrentAsrConfigured/)
})
