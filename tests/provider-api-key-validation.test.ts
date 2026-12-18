import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const providerFormSource = readFileSync(path.join(root, 'src/components/models/ProviderFormModal.vue'), 'utf8')
const setupViewSource = readFileSync(path.join(root, 'src/views/SetupView.vue'), 'utf8')

test('provider create and edit forms do not require a non-empty API key', () => {
    assert.doesNotMatch(providerFormSource, /errors\.apiKey/, 'provider modal must not block save when API key is empty')
    assert.doesNotMatch(providerFormSource, /provider\.validation\.apiKeyRequired/, 'provider modal must not show API key as required')
    assert.doesNotMatch(setupViewSource, /!modelApiKey\.value(?![.\w])/, 'setup model provider creation must allow an empty API key')
})

test('SetupView trims customProviderId, passes authMode only for custom providers, and scopes keyless ollama preset to custom providers', () => {
    assert.match(setupViewSource, /const finalProviderId = isCustom \? customProviderId\.value\.trim\(\) : modelProviderId\.value/)
    assert.match(setupViewSource, /const isCustomProvider = !existingProvider \|\| existingProvider\.custom/)
    assert.match(setupViewSource, /const isKeylessPreset = isCustomProvider && finalProviderId === 'ollama' && !modelApiKey\.value\.trim\(\)/)
    assert.match(setupViewSource, /const explicitAuthMode = isCustomProvider\s*\?\s*\(isKeylessPreset \? 'none' as const : 'apiKey' as const\)\s*:\s*undefined/)
    assert.match(setupViewSource, /authMode: explicitAuthMode,/)
})
