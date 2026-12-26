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
    assert.match(
        modelsStateSource,
        /export function isProviderConfigured\(p: Pick<ProviderConfig, 'apiKey' \| 'oauthCredentials' \| 'custom' \| 'authMode'>\): boolean \{\s*return !!p\.apiKey \|\| !!p\.oauthCredentials \|\| \(p\.custom && p\.authMode === 'none'\)\s*\}/,
    )
    assert.doesNotMatch(modelsStateSource, /type\?:\s*'api_key'/)
    assert.doesNotMatch(modelsStateSource, /\btype:\s*providerData\.type\b/)

    assert.doesNotMatch(modelDetailSource, /\bOAuthProviders\b/)
    assert.doesNotMatch(modelDetailSource, /\bprovider\.type\b/)
    assert.doesNotMatch(modelDetailSource, /\bOAuthModal\b/)
    assert.match(modelDetailSource, /supportsOAuth:\s*provider\.supportsOAuth/)
    assert.match(modelDetailSource, /authMode:\s*provider\.authMode/)

    assert.doesNotMatch(providerFormSource, /\bOAuthProviders\b/)
    assert.doesNotMatch(providerFormSource, /\bformData\.type\b/)
    assert.doesNotMatch(providerFormSource, /value="api_key"/)
    assert.match(providerFormSource, /v-model="formData\.authMode"/)
    assert.match(providerFormSource, /<option value="apiKey">/)
    assert.match(
        providerFormSource,
        /<option v-if="mode === 'add' \|\| \(mode === 'edit' && \(initialData\?\.supportsOAuth \|\| initialData\?\.authMode === 'oauth'\)\)" value="oauth">/,
        'OAuth option must render for add (custom radius) and for edit only when supportsOAuth or existing authMode === oauth',
    )
})

test('ProviderFormModal: new chat protocols, compat fidelity on ordinary save, and custom oauth radius create-then-login', () => {
    const providerFormSource = readFileSync(path.join(root, 'src/components/models/ProviderFormModal.vue'), 'utf8')
    const oauthPanelSource = readFileSync(path.join(root, 'src/components/models/OAuthFlowPanel.vue'), 'utf8')

    // 新协议选项
    assert.match(providerFormSource, /<option value="google-interactions">/)
    assert.match(providerFormSource, /<option value="pi-messages">/)

    // 普通保存保留全部 compat（含无 UI 字段）；显式切协议才按新协议过滤
    assert.match(providerFormSource, /const apiChanged = props\.mode === 'edit' && !!props\.initialData && props\.initialData\.api !== formData\.api/)
    assert.match(providerFormSource, /if \(props\.mode === 'edit' && !apiChanged\) \{\s*for \(const \[k, v\] of Object\.entries\(formData\.compat\)\)/)
    assert.match(providerFormSource, /const allowedNames = new Set<string>\(\[[\s\S]*?\.\.\.compatFields\.value\.map/)
    assert.match(providerFormSource, /OPENAI_NON_UI_COMPAT_KEYS/)
    assert.match(providerFormSource, /ANTHROPIC_NON_UI_COMPAT_KEYS/)

    // 新增自定义 oauth:"radius"：先 POST 创建再让 OAuth 面板登录，不提前用未创建 id 发起登录
    assert.match(providerFormSource, /const createdOAuthProviderId = ref\(''\)/)
    assert.match(providerFormSource, /const oauthProviderId = computed\(\(\) => props\.mode === 'add' \? createdOAuthProviderId\.value : formData\.id\)/)
    assert.match(providerFormSource, /<OAuthFlowPanel[\s\S]*?v-if="oauthProviderId"/)
    assert.doesNotMatch(providerFormSource, /:provider-id="formData\.id"/)
    assert.match(providerFormSource, /props\.mode === 'add' && !existingRadiusOAuth \? 'radius' : undefined/)
    assert.match(providerFormSource, /const isFirstOAuthCreate = props\.mode === 'add' && formData\.authMode === 'oauth' && !createdOAuthProviderId\.value/)
    assert.match(providerFormSource, /if \(isFirstOAuthCreate\) \{[\s\S]*?createdOAuthProviderId\.value = formData\.id/)

    // GitHub Copilot 域名提示允许空文本，其他输入仍要求非空
    assert.match(oauthPanelSource, /const allowsEmptyInput = computed\(\(\) => \{[\s\S]*?GitHub Enterprise URL\\\/domain[\s\S]*?blank for github\\\.com/)
    assert.match(oauthPanelSource, /:disabled="\(!userInput && !allowsEmptyInput\) \|\| isSubmittingInput"/)
    assert.match(oauthPanelSource, /if \(\(!userInput\.value && !allowsEmptyInput\.value\) \|\| isSubmittingInput\.value\) return/)
})

test('OAuth credentials are strictly separated from apiKey across state, detail, and provider form', () => {
    assert.match(
        modelsStateSource,
        /export interface OAuthCredentials \{\s*access: string\s*refresh: string\s*expires: number\s*\[key: string\]: unknown\s*\}/,
    )
    assert.match(modelsStateSource, /oauthCredentials\?:\s*OAuthCredentials/)
    assert.match(modelsStateSource, /oauthCredentials\?:\s*OAuthCredentials \| null/)
    assert.match(modelsStateSource, /\.\.\.\(patchApiKey !== undefined \? \{ apiKey: patchApiKey \} : \{\}\)/)
    assert.match(modelsStateSource, /\.\.\.\(patchOAuthCredentials !== undefined \? \{ oauthCredentials: patchOAuthCredentials \} : \{\}\)/)
    assert.match(modelsStateSource, /provider\.models\.filter\(model => model\.availableForChat\)/)

    assert.match(modelDetailSource, /oauthCredentials:\s*provider\.oauthCredentials/)

    assert.match(providerFormSource, /oauthCredentials\?:\s*OAuthCredentials/)
    assert.match(providerFormSource, /hasOAuthCredentials\.value = Boolean\(props\.initialData\.oauthCredentials\)/)
    assert.match(providerFormSource, /<div v-if="formData\.authMode === 'apiKey'" class="form-control">/)
    assert.match(providerFormSource, /<div v-else-if="formData\.authMode === 'oauth'" class="form-control md:col-span-2">/)
    assert.match(providerFormSource, /<OAuthFlowPanel\b/)
    assert.doesNotMatch(
        providerFormSource,
        /const shouldSendApiKey = formData\.authMode !== 'none'/,
        'oauth mode must never send credentials via apiKey',
    )
    assert.match(providerFormSource, /const shouldSendApiKey = formData\.authMode === 'apiKey'/)
    assert.match(
        providerFormSource,
        /formData\.authMode === 'oauth' \? undefined : formData\.authMode/,
    )
    assert.match(providerFormSource, /oauthCredentials:\s*null,/)
    assert.match(providerFormSource, /apiKey:\s*apiKeyPayload,/)
})
