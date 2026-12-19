import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const modelsStateSource = readFileSync(path.join(root, 'src/composables/useModelsState.ts'), 'utf8')
const modelDetailSource = readFileSync(path.join(root, 'src/components/models/ModelDetail.vue'), 'utf8')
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
    assert.doesNotMatch(setupViewSource, /\bproviderType\b/, 'SetupView must not derive legacy provider type')
    assert.doesNotMatch(setupViewSource, /saveProvider\(\{[\s\S]*?\btype:/, 'SetupView must not send legacy type field')
})

test('Models authMode + supportsOAuth contract: removes OAuthProviders, resolveProviderAuthMode, and legacy ProviderConfig.type', () => {
    assert.doesNotMatch(modelsStateSource, /\bOAuthProviders\b/)
    assert.doesNotMatch(modelsStateSource, /\bresolveProviderAuthMode\b/)
    assert.match(modelsStateSource, /supportsOAuth\?:\s*boolean/)
    assert.match(modelsStateSource, /export function isProviderConfigured\(p: Pick<ProviderConfig, 'apiKey' \| 'custom' \| 'authMode'>\): boolean \{\s*return !!p\.apiKey \|\| \(p\.custom && p\.authMode === 'none'\)\s*\}/)
    assert.doesNotMatch(modelsStateSource, /type\?:\s*'api_key'/)
    assert.doesNotMatch(modelsStateSource, /\btype:\s*providerData\.type\b/)

    assert.doesNotMatch(modelDetailSource, /\bOAuthProviders\b/)
    assert.doesNotMatch(modelDetailSource, /\bprovider\.type\b/)
    assert.match(modelDetailSource, /v-if="provider\.supportsOAuth"/)
    assert.match(modelDetailSource, /authMode:\s*provider\.authMode/)

    assert.doesNotMatch(providerFormSource, /\bOAuthProviders\b/)
    assert.doesNotMatch(providerFormSource, /\bformData\.type\b/)
    assert.doesNotMatch(providerFormSource, /value="api_key"/)
    assert.match(providerFormSource, /v-model="formData\.authMode"/)
    assert.match(providerFormSource, /<option value="apiKey">/)
    assert.match(
        providerFormSource,
        /<option v-if="mode === 'edit' && \(initialData\?\.supportsOAuth \|\| initialData\?\.authMode === 'oauth'\)" value="oauth">/,
        'OAuth option must only render in edit mode when supportsOAuth or existing authMode === oauth',
    )
})
