<script setup lang="ts">
import { ref, reactive, computed, watch } from 'vue'
import { useModelsState, type OAuthCredentials, type OpenAICompletionsCompat, type AnthropicMessagesCompat, type OpenAIResponsesCompat } from '../../composables/useModelsState'
import type { KnownApi } from '../../types/chat'
import { useToast } from '../../composables/useToast'
import { useI18n } from 'vue-i18n'
import { EyeIcon, EyeSlashIcon } from '@heroicons/vue/24/outline'
import OAuthFlowPanel from './OAuthFlowPanel.vue'

const props = defineProps<{
    show: boolean
    mode: 'add' | 'edit'
    custom?: boolean
    initialData?: {
        id: string
        baseUrl?: string
        authMode?: 'none' | 'apiKey' | 'oauth'
        supportsOAuth?: boolean
        oauth?: 'radius'
        api: KnownApi
        apiKey?: string
        oauthCredentials?: OAuthCredentials
        headers?: Record<string, string>
        compat?: OpenAICompletionsCompat | AnthropicMessagesCompat | OpenAIResponsesCompat
    }
}>()

const isReadonly = computed(() => props.mode === 'edit' && props.custom === false)

const emit = defineEmits<{
    (e: 'close'): void
    (e: 'saved', providerId: string): void
}>()

const { t } = useI18n()
const toast = useToast()
const { saveProvider, loadModels, providers } = useModelsState()

const formData = reactive({
    id: '',
    baseUrl: '',
    // none = 无鉴权自定义网关（服务端 authMode: "none"，keyless）：不发 apiKey / oauthCredentials
    authMode: 'apiKey' as 'apiKey' | 'oauth' | 'none',
    apiKey: '',
    api: 'openai-completions' as KnownApi,
    headers: '',
    compat: {} as Record<string, unknown>,
})
const hasOAuthCredentials = ref(false)
const isClearingOAuth = ref(false)
const showApiKey = ref(false)
const isSubmitting = ref(false)
const hasAttemptedSubmit = ref(false)
/** 新增自定义 oauth:"radius" 时先 POST 创建 provider，成功后才允许内嵌 OAuth 面板发起登录，
 * 避免对尚未创建/已存在的同名 provider 误登录；创建后该 id 即当前面板的登录目标。 */
const createdOAuthProviderId = ref('')

// ── Compat 字段定义（按 provider api 类型区分） ──
// compat 是 provider 级设置：pi 文档明确“provider 级设一次对该 provider 下所有模型生效”。
type CompatFieldDef =
    | { kind: 'bool'; name: string; labelKey: string }
    | { kind: 'enum'; name: string; labelKey: string; options: string[] }

const OPENAI_COMPAT_FIELDS: CompatFieldDef[] = [
    { kind: 'bool', name: 'supportsReasoningEffort', labelKey: 'provider.compat.supportsReasoningEffort' },
    { kind: 'bool', name: 'supportsDeveloperRole', labelKey: 'provider.compat.supportsDeveloperRole' },
    { kind: 'bool', name: 'supportsStore', labelKey: 'provider.compat.supportsStore' },
    { kind: 'bool', name: 'supportsUsageInStreaming', labelKey: 'provider.compat.supportsUsageInStreaming' },
    { kind: 'bool', name: 'supportsFinishReason', labelKey: 'provider.compat.supportsFinishReason' },
    { kind: 'bool', name: 'supportsStrictMode', labelKey: 'provider.compat.supportsStrictMode' },
    { kind: 'bool', name: 'supportsOpenAIGrammarTools', labelKey: 'provider.compat.supportsOpenAIGrammarTools' },
    { kind: 'bool', name: 'supportsThinkingTokenBudget', labelKey: 'provider.compat.supportsThinkingTokenBudget' },
    { kind: 'enum', name: 'thinkingTokenBudgetField', labelKey: 'provider.compat.thinkingTokenBudgetField', options: ['thinking_token_budget', 'thinking_budget', 'thinking_budget_tokens'] },
    { kind: 'bool', name: 'supportsMidConvoSystemMessages', labelKey: 'provider.compat.supportsMidConvoSystemMessages' },
    { kind: 'bool', name: 'supportsMidConvoToolAdditions', labelKey: 'provider.compat.supportsMidConvoToolAdditions' },
    { kind: 'bool', name: 'requiresToolResultName', labelKey: 'provider.compat.requiresToolResultName' },
    { kind: 'bool', name: 'requiresAssistantAfterToolResult', labelKey: 'provider.compat.requiresAssistantAfterToolResult' },
    { kind: 'bool', name: 'requiresNonNullAssistantContent', labelKey: 'provider.compat.requiresNonNullAssistantContent' },
    { kind: 'bool', name: 'requiresToolsWithToolHistory', labelKey: 'provider.compat.requiresToolsWithToolHistory' },
    { kind: 'bool', name: 'requiresThinkingAsText', labelKey: 'provider.compat.requiresThinkingAsText' },
    { kind: 'bool', name: 'requiresReasoningContentOnAssistantMessages', labelKey: 'provider.compat.requiresReasoningContentOnAssistantMessages' },
    { kind: 'bool', name: 'zaiToolStream', labelKey: 'provider.compat.zaiToolStream' },
    { kind: 'bool', name: 'sendSessionAffinityHeaders', labelKey: 'provider.compat.sendSessionAffinityHeaders' },
    { kind: 'bool', name: 'supportsLongCacheRetention', labelKey: 'provider.compat.supportsLongCacheRetention' },
    { kind: 'enum', name: 'cacheControlFormat', labelKey: 'provider.compat.cacheControlFormat', options: ['anthropic'] },
    { kind: 'enum', name: 'maxTokensField', labelKey: 'provider.compat.maxTokensField', options: ['max_completion_tokens', 'max_tokens'] },
    { kind: 'enum', name: 'thinkingFormat', labelKey: 'provider.compat.thinkingFormat', options: ['openai', 'openrouter', 'deepseek', 'together', 'baseten', 'zai', 'qwen', 'chat-template', 'qwen-chat-template', 'string-thinking', 'ant-ling'] },
    { kind: 'enum', name: 'sessionAffinityFormat', labelKey: 'provider.compat.sessionAffinityFormat', options: ['openai', 'openai-nosession', 'openrouter'] },
    { kind: 'enum', name: 'promptCacheKeyMode', labelKey: 'provider.compat.promptCacheKeyMode', options: ['auto', 'disabled', 'enabled'] },
]

// 无 UI 的字段（嵌套对象与标量数字）：编辑 provider 时必须透传，否则 PATCH 会冲掉 models.json 里的配置。
const OPENAI_NON_UI_COMPAT_KEYS = ['chatTemplateKwargs', 'chatTemplateArgs', 'openRouterRouting', 'vercelGatewayRouting', 'vllmPriority'] as const

const ANTHROPIC_COMPAT_FIELDS: CompatFieldDef[] = [
    { kind: 'bool', name: 'forceAdaptiveThinking', labelKey: 'provider.compat.forceAdaptiveThinking' },
    { kind: 'bool', name: 'allowEmptySignature', labelKey: 'provider.compat.allowEmptySignature' },
    { kind: 'bool', name: 'supportsEagerToolInputStreaming', labelKey: 'provider.compat.supportsEagerToolInputStreaming' },
    { kind: 'bool', name: 'supportsCacheControlOnTools', labelKey: 'provider.compat.supportsCacheControlOnTools' },
    { kind: 'bool', name: 'supportsStrictTools', labelKey: 'provider.compat.supportsStrictTools' },
    { kind: 'bool', name: 'supportsMidConvoEffort', labelKey: 'provider.compat.supportsMidConvoEffort' },
    { kind: 'bool', name: 'supportsMidConvoSystemMessages', labelKey: 'provider.compat.supportsMidConvoSystemMessages' },
    { kind: 'bool', name: 'supportsMidConvoToolChanges', labelKey: 'provider.compat.supportsMidConvoToolChanges' },
    { kind: 'bool', name: 'supportsMessageThreads', labelKey: 'provider.compat.supportsMessageThreads' },
    { kind: 'bool', name: 'supportsLongCacheRetention', labelKey: 'provider.compat.supportsLongCacheRetention' },
    { kind: 'bool', name: 'sendSessionAffinityHeaders', labelKey: 'provider.compat.sendSessionAffinityHeaders' },
    { kind: 'bool', name: 'supportsTemperature', labelKey: 'provider.compat.supportsTemperature' },
    { kind: 'enum', name: 'sessionAffinityFormat', labelKey: 'provider.compat.sessionAffinityFormat', options: ['openrouter'] },
]

// 无 UI 的复杂字段（如 allowedFallbackModels 降级模型列表）：同上必须透传。
const ANTHROPIC_NON_UI_COMPAT_KEYS = ['allowedFallbackModels'] as const

// 其余协议暂无 UI 编辑项：显式切到这些协议时保留其适用字段，切离时剔除。
const BEDROCK_NON_UI_COMPAT_KEYS = ['supportsStrictMode', 'supportsReasoningReplay'] as const
const MISTRAL_NON_UI_COMPAT_KEYS = ['supportsMidConvoSystemMessages', 'supportsStrictMode'] as const
const GOOGLE_NON_UI_COMPAT_KEYS = ['supportsStrictMode', 'thinkingConfig', 'requiresToolCallId'] as const

const OPENAI_RESPONSES_COMPAT_FIELDS: CompatFieldDef[] = [
    { kind: 'bool', name: 'supportsDeveloperRole', labelKey: 'provider.compat.supportsDeveloperRole' },
    { kind: 'bool', name: 'supportsStrictMode', labelKey: 'provider.compat.supportsStrictMode' },
    { kind: 'bool', name: 'supportsOpenAIGrammarTools', labelKey: 'provider.compat.supportsOpenAIGrammarTools' },
    { kind: 'bool', name: 'supportsAdditionalTools', labelKey: 'provider.compat.supportsAdditionalTools' },
    { kind: 'bool', name: 'supportsToolSearch', labelKey: 'provider.compat.supportsToolSearch' },
    { kind: 'bool', name: 'supportsExplicitPromptCacheMode', labelKey: 'provider.compat.supportsExplicitPromptCacheMode' },
    { kind: 'bool', name: 'supportsMidConvoEffort', labelKey: 'provider.compat.supportsMidConvoEffort' },
    { kind: 'bool', name: 'supportsMaxOutputTokens', labelKey: 'provider.compat.supportsMaxOutputTokens' },
    { kind: 'bool', name: 'supportsMidConvoSystemMessages', labelKey: 'provider.compat.supportsMidConvoSystemMessages' },
    { kind: 'bool', name: 'supportsLongCacheRetention', labelKey: 'provider.compat.supportsLongCacheRetention' },
    { kind: 'enum', name: 'sessionAffinityFormat', labelKey: 'provider.compat.sessionAffinityFormat', options: ['openai', 'openai-nosession', 'openrouter'] },
    { kind: 'enum', name: 'promptCacheKeyMode', labelKey: 'provider.compat.promptCacheKeyMode', options: ['auto', 'disabled', 'enabled'] },
]

const compatFields = computed<CompatFieldDef[]>(() => {
    if (formData.api === 'anthropic-messages') return ANTHROPIC_COMPAT_FIELDS
    if (formData.api === 'openai-completions') return OPENAI_COMPAT_FIELDS
    // azure/codex 同用 openai-responses wire 协议，compat 字段集一致（pi-ai 类型按 api 联合分派）。
    if (formData.api === 'openai-responses') return OPENAI_RESPONSES_COMPAT_FIELDS
    if (formData.api === 'azure-openai-responses') return OPENAI_RESPONSES_COMPAT_FIELDS
    if (formData.api === 'openai-codex-responses') return OPENAI_RESPONSES_COMPAT_FIELDS
    return []
})

const hasCompatFields = computed(() => compatFields.value.length > 0)

/** 内嵌 OAuth 面板的登录目标：编辑用表单 id；新增自定义 radius 仅在 provider 创建成功后才有 id。 */
const oauthProviderId = computed(() => props.mode === 'add' ? createdOAuthProviderId.value : formData.id)

// bool 字段的三态 select：'' = 默认(不写) / 'true' / 'false'。
function getBoolCompat(name: string): string {
    const v = formData.compat[name]
    if (v === true) return 'true'
    if (v === false) return 'false'
    return ''
}
function setBoolCompat(name: string, next: string) {
    if (next === 'true') formData.compat[name] = true
    else if (next === 'false') formData.compat[name] = false
    else delete formData.compat[name]
}

// enum 字段的 select：'' = 默认(不写) / 具体值。
function getEnumCompat(name: string): string {
    const v = formData.compat[name]
    return typeof v === 'string' ? v : ''
}
function setEnumCompat(name: string, next: string) {
    if (next) formData.compat[name] = next
    else delete formData.compat[name]
}

// Watch for initial data
watch(() => props.show, (newVal) => {
    if (newVal) {
        if (props.mode === 'edit' && props.initialData) {
            formData.id = props.initialData.id
            formData.baseUrl = props.initialData.baseUrl || ''
            // 内置 provider 正常不会出现 none（服务端手改 overlay 的边缘态）：回落 apiKey，
            // 避免下拉无该选项时显示空白
            const initialAuthMode = props.initialData.authMode === 'none' && !props.custom ? 'apiKey' : props.initialData.authMode
            formData.authMode = initialAuthMode || (props.initialData.supportsOAuth ? 'oauth' : 'apiKey')
            formData.api = props.initialData.api as KnownApi
            formData.apiKey = props.initialData.apiKey || ''
            hasOAuthCredentials.value = Boolean(props.initialData.oauthCredentials)
            formData.headers = props.initialData.headers ? JSON.stringify(props.initialData.headers, null, 2) : ''
            // 深拷避免表单编辑直接窜改到 state.providers 里的原始对象
            //（含 chatTemplateKwargs / routing 等嵌套字段）。
            // 注意：initialData.compat 是 Vue reactive Proxy，structuredClone 对 Proxy
            // 会抛 DataCloneError；compat 全是 JSON-safe 数据，用 JSON 深拷。
            formData.compat = JSON.parse(JSON.stringify(props.initialData.compat ?? {}))
        } else {
            // Reset for add
            formData.id = ''
            formData.baseUrl = ''
            formData.authMode = 'apiKey'
            formData.apiKey = ''
            hasOAuthCredentials.value = false
            formData.api = 'openai-completions'
            formData.headers = ''
            formData.compat = {}
        }
        // 重开弹窗统一回到密文态（避免上一个 provider 的明文展示状态残留）
        showApiKey.value = false
        isClearingOAuth.value = false
        hasAttemptedSubmit.value = false
        createdOAuthProviderId.value = ''
    }
}, { immediate: true })

// 独立缓存 headers 的 JSON.parse 校验，避免编辑 id / baseUrl 时重复解析大段 headers 文本
const headersError = computed(() => {
    if (isReadonly.value || !formData.headers.trim()) return ''
    try {
        const parsed = JSON.parse(formData.headers)
        if (
            parsed === null
            || typeof parsed !== 'object'
            || Array.isArray(parsed)
            || !Object.values(parsed).every((v) => typeof v === 'string')
        ) {
            return t('provider.invalidJson')
        }
        return ''
    } catch {
        return t('provider.invalidJson')
    }
})

const validationErrors = computed(() => {
    const errors: Record<string, string> = {}
    if (!formData.id.trim()) {
        errors.id = t('provider.validation.idRequired')
    }
    // 非 OAuth 时，baseUrl 必填；apiKey 允许留空以支持无密钥或后续补填的提供商。
    if (formData.authMode !== 'oauth' && (props.custom || props.mode === 'add') && !formData.baseUrl.trim()) {
        errors.baseUrl = t('provider.validation.baseUrlRequired')
    }
    if (headersError.value) {
        errors.headers = headersError.value
    }
    return errors
})

const isFormValid = computed(() => Object.keys(validationErrors.value).length === 0)

type ValidationField = 'id' | 'baseUrl' | 'headers'

function shouldShowError(field: ValidationField): boolean {
    return !!validationErrors.value[field] && (hasAttemptedSubmit.value || formData[field] !== '')
}

const modalTitle = computed(() => {
    return props.mode === 'add' ? t('provider.addTitle') : t('provider.editTitle')
})

const submitLabel = computed(() => {
    return isSubmitting.value ? t('common.saving') : t('common.save')
})

const handleClose = () => {
    if (createdOAuthProviderId.value) {
        emit('saved', createdOAuthProviderId.value)
    }
    emit('close')
}

const handleOAuthCompleted = async () => {
    hasOAuthCredentials.value = true
    try {
        await loadModels()
    } catch {
        // loadModels 失败不阻断弹窗内已完成的 OAuth 状态展示
    }
}

const handleClearOAuth = async () => {
    if (!formData.id || isClearingOAuth.value) return
    isClearingOAuth.value = true
    try {
        // 用当前已落盘 provider 的其余字段回传，避免新增后首次清凭据时把 headers/compat 冲掉；
        // 仅显式清除 oauthCredentials，不碰其他配置。
        const current = providers.value.find((provider) => provider.id === formData.id) ?? props.initialData
        await saveProvider({
            id: formData.id,
            baseUrl: current?.baseUrl,
            authMode: 'oauth',
            oauthCredentials: null,
            api: current?.api ?? formData.api,
            headers: current?.headers,
            compat: current?.compat,
        })
        hasOAuthCredentials.value = false
    } catch (err: any) {
        toast.error(err?.message || t('provider.saveFailed'))
    } finally {
        isClearingOAuth.value = false
    }
}

const handleSubmit = async () => {
    hasAttemptedSubmit.value = true
    if (!isFormValid.value) return

    isSubmitting.value = true
    try {
        let parsedHeaders: Record<string, string> | undefined = undefined
        if (isReadonly.value) {
            parsedHeaders = props.initialData?.headers
        } else if (formData.headers && formData.headers.trim()) {
            parsedHeaders = JSON.parse(formData.headers)
        }

        const shouldSendApiKey = formData.authMode === 'apiKey'
            && (!!formData.apiKey.trim() || props.mode === 'add' || props.initialData?.apiKey !== undefined || hasOAuthCredentials.value)
        const apiKeyPayload = shouldSendApiKey ? formData.apiKey : undefined

        // compat：普通保存（api 未变）原样保留全部字段（含无 UI 的嵌套/未知字段，UI 清除
        // 已在 setter 中 delete）；仅显式切换 api 时按新协议适用字段过滤，去掉不适用项。
        const apiChanged = props.mode === 'edit' && !!props.initialData && props.initialData.api !== formData.api
        const compat: Record<string, unknown> = {}
        // 仅编辑且协议未变时整份保留；新增（含创建后二次保存）与显式切换都按当前协议白名单过滤。
        if (props.mode === 'edit' && !apiChanged) {
            for (const [k, v] of Object.entries(formData.compat)) {
                if (v !== undefined) compat[k] = v
            }
        } else {
            const nonUiKeys = formData.api === 'openai-completions'
                ? OPENAI_NON_UI_COMPAT_KEYS
                : formData.api === 'anthropic-messages'
                    ? ANTHROPIC_NON_UI_COMPAT_KEYS
                    : formData.api === 'bedrock-converse-stream'
                        ? BEDROCK_NON_UI_COMPAT_KEYS
                        : formData.api === 'mistral-conversations'
                            ? MISTRAL_NON_UI_COMPAT_KEYS
                            : formData.api === 'google-generative-ai' || formData.api === 'google-vertex'
                                ? GOOGLE_NON_UI_COMPAT_KEYS
                                : []
            const allowedNames = new Set<string>([
                ...compatFields.value.map((f) => f.name),
                ...nonUiKeys,
            ])
            for (const [k, v] of Object.entries(formData.compat)) {
                if (v !== undefined && allowedNames.has(k)) compat[k] = v
            }
        }

        // 自定义/新增 provider：显式声明 authMode（none / apiKey / oauth）；
        // 非自定义内置 provider 在 oauth 模式下凭据由内嵌 OAuthFlowPanel 直接写入 auth.json，
        // 点击保存仅同步其他字段时省略 authMode，避免服务端 400 要求重传 oauthCredentials。
        const isCustomProviderForm = props.custom || props.mode === 'add'
        const explicitAuthMode = isCustomProviderForm
            ? formData.authMode
            : (formData.authMode === 'oauth' ? undefined : formData.authMode)

        // 新增自定义 OAuth 即 oauth:"radius"（服务端唯一支持的自定义 OAuth）；编辑已有
        // radius 保持原样（省略不清凭证），显式切离 oauth 才发 null 去掉 oauth 标记。
        const existingRadiusOAuth = props.initialData?.oauth === 'radius' || Boolean(createdOAuthProviderId.value)
        const oauthPayload: 'radius' | null | undefined =
            formData.authMode === 'oauth'
                ? (props.mode === 'add' && !existingRadiusOAuth ? 'radius' : undefined)
                : (existingRadiusOAuth ? null : undefined)

        const baseUrlPayload: string | undefined =
            formData.authMode === 'oauth' && !formData.baseUrl.trim()
                ? (props.initialData?.baseUrl ? '' : undefined)
                : formData.baseUrl

        const isFirstOAuthCreate = props.mode === 'add' && formData.authMode === 'oauth' && !createdOAuthProviderId.value

        await saveProvider({
            id: formData.id,
            baseUrl: baseUrlPayload,
            authMode: explicitAuthMode,
            oauth: oauthPayload,
            apiKey: apiKeyPayload,
            api: formData.api,
            headers: parsedHeaders,
            compat: Object.keys(compat).length > 0
                ? (compat as OpenAICompletionsCompat | AnthropicMessagesCompat | OpenAIResponsesCompat)
                : undefined,
        })

        if (isFirstOAuthCreate) {
            // 服务端要求 provider 已存在才能发起 OAuth 登录：先创建成功，再激活内嵌面板登录。
            createdOAuthProviderId.value = formData.id
            return
        }

        const savedId = formData.id
        createdOAuthProviderId.value = ''
        emit('saved', savedId)
        handleClose()
    } catch (err: any) {
        toast.error(err.message || t('provider.saveFailed'))
    } finally {
        isSubmitting.value = false
    }
}
</script>

<template>
    <dialog v-if="show" class="modal modal-open" open>
        <div class="modal-box w-11/12 max-w-3xl">
            <h3 class="font-bold text-lg mb-6">{{ modalTitle }}</h3>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div v-if="mode === 'add'" class="form-control md:col-span-2">
                    <label class="label"><span class="label-text">{{ $t('provider.id') }} <span
                                class="text-error">*</span></span></label>
                    <input v-model="formData.id" type="text" placeholder="e.g. openai, anthropic"
                        class="input input-bordered w-full font-mono" :class="{ 'input-error': shouldShowError('id') }"
                        :disabled="Boolean(createdOAuthProviderId)" />
                    <p v-if="shouldShowError('id')" class="text-error text-xs mt-1">
                        {{ validationErrors.id }}
                    </p>
                </div>

                <div class="form-control ">
                    <label class="label"><span class="label-text">{{ $t('provider.baseUrl') }}
                        <span v-if="formData.authMode !== 'oauth'" class="text-error">*</span>
                    </span></label>
                    <input v-model="formData.baseUrl" type="text" placeholder="https://...com/v1"
                        class="input input-bordered w-full" :disabled="isReadonly"
                        :class="{ 'input-error': shouldShowError('baseUrl') }" />
                    <p v-if="shouldShowError('baseUrl')" class="text-error text-xs mt-1">
                        {{ validationErrors.baseUrl }}
                    </p>
                </div>

                <div class="form-control">
                    <label class="label"><span class="label-text">{{ $t('provider.apiType') }}</span></label>
                    <select v-model="formData.api" class="select select-bordered w-full" :disabled="isReadonly">
                        <option value="openai-completions">{{ $t('provider.apiOpenAI') }}</option>
                        <option value="mistral-conversations">{{ $t('provider.apiMistral') }}</option>
                        <option value="openai-responses">{{ $t('provider.apiOpenAIResponses') }}</option>
                        <option value="azure-openai-responses">{{ $t('provider.apiAzureOpenAIResponses') }}</option>
                        <option value="openai-codex-responses">{{ $t('provider.apiOpenAICodexResponses') }}</option>
                        <option value="anthropic-messages">{{ $t('provider.apiAnthropic') }}</option>
                        <option value="bedrock-converse-stream">{{ $t('provider.apiBedrock') }}</option>
                        <option value="google-generative-ai">{{ $t('provider.apiGoogle') }}</option>
                        <option value="google-vertex">{{ $t('provider.apiGoogleVertex') }}</option>
                        <option value="google-interactions">{{ $t('provider.apiGoogleInteractions') }}</option>
                        <option value="pi-messages">{{ $t('provider.apiPiMessages') }}</option>
                    </select>
                </div>


                <div class="form-control">
                    <label class="label"><span class="label-text">{{ $t('provider.authType') }}</span></label>
                    <select v-model="formData.authMode" class="select select-bordered w-full">
                        <option value="apiKey">{{ $t('provider.authTypeApiKey') }}</option>
                        <option v-if="mode === 'add' || (mode === 'edit' && (initialData?.supportsOAuth || initialData?.authMode === 'oauth'))" value="oauth">
                            {{ mode === 'add' || initialData?.oauth === 'radius' ? $t('provider.authTypeOAuthRadius') : $t('provider.authTypeOAuth') }}
                        </option>
                        <!-- none = 无鉴权网关（keyless）：服务端 authMode: "none" -->
                        <option v-if="custom || mode === 'add'" value="none">{{ $t('provider.authTypeNone') }}</option>
                    </select>
                </div>

                <!-- 认证凭据区：apiKey 走密钥输入；oauth 直接内嵌交互式 OAuth 流程（同弹窗处理）；none 不渲染 -->
                <div v-if="formData.authMode === 'apiKey'" class="form-control">
                    <label class="label"><span class="label-text">{{ $t('settings.apiKey') }}</span></label>
                    <div class="join w-full">
                        <input v-model="formData.apiKey" :type="showApiKey ? 'text' : 'password'" placeholder="sk-..."
                            class="input input-bordered join-item flex-1" />
                        <button type="button" @click="showApiKey = !showApiKey" class="btn btn-ghost join-item"
                            tabindex="-1">
                            <EyeSlashIcon v-if="showApiKey" class="w-4 h-4" />
                            <EyeIcon v-else class="w-4 h-4" />
                        </button>
                    </div>
                </div>
                <div v-else-if="formData.authMode === 'oauth'" class="form-control md:col-span-2">
                    <OAuthFlowPanel
                        v-if="oauthProviderId"
                        :active="show && formData.authMode === 'oauth'"
                        :provider-id="oauthProviderId"
                        :has-credentials="hasOAuthCredentials"
                        :clearing="isClearingOAuth"
                        @completed="handleOAuthCompleted"
                        @clear="handleClearOAuth"
                    />
                    <p v-else class="text-xs text-base-content/60">{{ $t('provider.oauthRadiusCreateFirst') }}</p>
                </div>

                <div class="form-control md:col-span-2">
                    <label class="label">
                        <span class="label-text">{{ $t('provider.customHeaders') }}</span>
                        <span class="label-text-alt text-base-content/50">{{ $t('common.optional') }}</span>
                    </label>
                    <textarea v-model="formData.headers" rows="3"
                        class="textarea textarea-bordered w-full font-mono text-sm"
                        :class="{ 'textarea-error': shouldShowError('headers') }"
                        placeholder='{"X-Proxy-Region": "us-west"}' :disabled="isReadonly"></textarea>
                    <p v-if="shouldShowError('headers')" class="text-error text-xs mt-1">
                        {{ validationErrors.headers }}
                    </p>
                </div>

                <!-- Provider Compatibility (按 api 类型区分) -->
                <div v-if="hasCompatFields" class="form-control md:col-span-2 mt-2">
                    <label class="label">
                        <span class="label-text font-semibold">{{ $t('provider.compat.title') }}</span>
                    </label>
                    <p class="text-xs text-base-content/60 mb-2">{{ $t('provider.compat.hint') }}</p>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div v-for="field in compatFields" :key="field.name"
                            class="flex items-center justify-between gap-3">
                            <span class="text-sm flex-1 min-w-0" :title="field.name">{{ $t(field.labelKey) }}</span>
                            <select v-if="field.kind === 'bool'"
                                :value="getBoolCompat(field.name)"
                                @change="setBoolCompat(field.name, ($event.target as HTMLSelectElement).value)"
                                class="select select-bordered select-sm w-32 shrink-0" :disabled="isReadonly">
                                <option value="">{{ $t('provider.compat.default') }}</option>
                                <option value="true">{{ $t('provider.compat.yes') }}</option>
                                <option value="false">{{ $t('provider.compat.no') }}</option>
                            </select>
                            <select v-else
                                :value="getEnumCompat(field.name)"
                                @change="setEnumCompat(field.name, ($event.target as HTMLSelectElement).value)"
                                class="select select-bordered select-sm w-44 shrink-0 font-mono" :disabled="isReadonly">
                                <option value="">{{ $t('provider.compat.default') }}</option>
                                <option v-for="opt in field.options" :key="opt" :value="opt">{{ opt }}</option>
                            </select>
                        </div>
                    </div>
                </div>
            </div>

            <div class="modal-action">
                <button @click="handleClose" class="btn">{{ $t('common.cancel') }}</button>
                <button @click="handleSubmit" class="btn btn-primary" :disabled="isSubmitting || isClearingOAuth">{{
                    submitLabel
                    }}</button>
            </div>
        </div>
        <form method="dialog" class="modal-backdrop">
            <button @click="handleClose">{{ $t('common.close') }}</button>
        </form>
    </dialog>
</template>
