import { reactive, computed } from 'vue'
import { apiGet, apiPost, apiPatch, apiDelete } from './api-client'
import type { KnownApi } from '../types/chat'


// ==================== Types ====================

/** pi thinking levels. `off` 也是合法 key（用于标记模型不可关闭思考）。
 *  `xhigh` 和 `max` 需要 thinkingLevelMap 中显式映射才能使用。 */
export type ThinkingLevelKey = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * 三态：
 *  - 字段缺省       → 该级别支持，用 provider 默认映射
 *  - string         → 该级别支持，把此值发给 provider（如 reasoning_effort）
 *  - null           → 该级别不支持，UI 隐藏 / clamp 掉
 */
export type ThinkingLevelMap = Partial<Record<ThinkingLevelKey, string | null>>

/** 与上游 pi-ai `ModelCost` 对齐：基础费率 + 可选阶梯定价。 */
export interface ModelCostTier {
    inputTokensAbove: number
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
}

export interface ModelCost {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    tiers?: ModelCostTier[]
}

/** A single model entry returned by the API */
export interface AvailableModel {
    id: string
    name: string
    /** 模型类型：chat 缺省；image 生图 / classifier 决策裁判（不进会话模型选择器）。 */
    type?: 'chat' | 'image' | 'classifier'
    /** 协议适配器：GET 投影回传（chat 为继承/兑底的 resolved 值）；非 chat 必填；
     * PATCH 传 null 显式清除（merge 语义下省略无法清除，对齐 thinkingLevelMap 模式）。 */
    api?: string | null
    // Optional overrides
    contextWindow?: number
    maxTokens?: number
    cost?: ModelCost
    reasoning?: boolean
    input?: string[]
    /** null 仅用于 PATCH 时显式删除后端已存的 map（后端 merge 语义下省略无法清除）。 */
    thinkingLevelMap?: ThinkingLevelMap | null
    compat?: OpenAICompletionsCompat | AnthropicMessagesCompat | OpenAIResponsesCompat
}

/** OAuth 凭据对象（与服务端 GET/PATCH /api/models 契约对齐） */
export interface OAuthCredentials {
    access: string
    refresh: string
    expires: number
    [key: string]: unknown
}

/** Provider configuration in models.json */
export interface ProviderConfig {
    baseUrl?: string
    // none = 无鉴权网关（服务端 authMode: "none"，keyless）
    authMode?: 'none' | 'apiKey' | 'oauth'
    supportsOAuth?: boolean
    oauth?: 'radius'
    apiKey?: string
    oauthCredentials?: OAuthCredentials
    api: KnownApi
    headers?: Record<string, string>
    models: AvailableModel[]
    custom: boolean
    compat?: OpenAICompletionsCompat | AnthropicMessagesCompat | OpenAIResponsesCompat
}

/** Shape of the API response payload for /api/models */
export interface ModelsState {
    providers: Record<string, ProviderConfig>
}

// Flat model for UI
export interface ModelOption {
    id: string       // "provider/model"
    name: string     // display name
    provider: string
    model: string
}

/** chat-template thinkingFormat 的 chat_template_kwargs 值。 */
export type ChatTemplateKwargValue =
    | string
    | number
    | boolean
    | null
    | {
        $var: 'thinking.enabled' | 'thinking.effort' | 'thinking.budget'
        omitWhenOff?: boolean
    }

/** OpenRouter provider routing 偏好（结构复杂，客户端不编辑，仅透传）。 */
export type OpenRouterRouting = Record<string, unknown>

/** Vercel AI Gateway routing 偏好。 */
export interface VercelGatewayRouting {
    only?: string[]
    order?: string[]
}

export interface OpenAICompletionsCompat {
    supportsStore?: boolean
    supportsDeveloperRole?: boolean
    supportsReasoningEffort?: boolean
    supportsUsageInStreaming?: boolean
    supportsFinishReason?: boolean
    maxTokensField?: 'max_completion_tokens' | 'max_tokens'
    requiresToolResultName?: boolean
    requiresAssistantAfterToolResult?: boolean
    requiresNonNullAssistantContent?: boolean
    requiresToolsWithToolHistory?: boolean
    requiresThinkingAsText?: boolean
    requiresReasoningContentOnAssistantMessages?: boolean
    thinkingFormat?: 'openai' | 'openrouter' | 'deepseek' | 'together' | 'baseten' | 'zai' | 'qwen' | 'chat-template' | 'qwen-chat-template' | 'string-thinking' | 'ant-ling'
    /** thinkingFormat=chat-template 时发送的 chat_template_kwargs；无 UI，保存时必须透传。 */
    chatTemplateKwargs?: Record<string, ChatTemplateKwargValue>
    /** thinkingFormat=baseten 时发送的 chat_template_args；无 UI，保存时必须透传。 */
    chatTemplateArgs?: Record<string, ChatTemplateKwargValue>
    /** OpenRouter routing；无 UI，保存时必须透传。 */
    openRouterRouting?: OpenRouterRouting
    /** Vercel AI Gateway routing；无 UI，保存时必须透传。 */
    vercelGatewayRouting?: VercelGatewayRouting
    zaiToolStream?: boolean
    /** 思考 token 预算字段的开关（配合 thinkingTokenBudgetField）。 */
    supportsThinkingTokenBudget?: boolean
    /** 思考 token 预算请求字段名（vLLM/Qwen/llama.cpp 各不同）。 */
    thinkingTokenBudgetField?: 'thinking_token_budget' | 'thinking_budget' | 'thinking_budget_tokens'
    /** 是否支持 OpenAI 自定义工具的 Lark/regex 语法格式。 */
    supportsOpenAIGrammarTools?: boolean
    /** 是否接受对话中段 system/developer 消息。 */
    supportsMidConvoSystemMessages?: boolean
    /** 对话中段是否可引入新工具（需 supportsMidConvoSystemMessages）。 */
    supportsMidConvoToolAdditions?: boolean
    supportsStrictMode?: boolean
    cacheControlFormat?: 'anthropic'
    sendSessionAffinityHeaders?: boolean
    sessionAffinityFormat?: 'openai' | 'openai-nosession' | 'openrouter'
    /** prompt_cache_key 发送策略（auto=官方端点/长缓存时发；enabled=强制；disabled=不发）。 */
    promptCacheKeyMode?: 'auto' | 'disabled' | 'enabled'
    supportsLongCacheRetention?: boolean
    /** vLLM 调度优先级（顶层 priority 字段）。 */
    vllmPriority?: number
}

/** api: "anthropic-messages" 专用 compat 字段。 */
export interface AnthropicMessagesCompat {
    supportsEagerToolInputStreaming?: boolean
    supportsLongCacheRetention?: boolean
    sendSessionAffinityHeaders?: boolean
    sessionAffinityFormat?: 'openrouter'
    supportsCacheControlOnTools?: boolean
    supportsTemperature?: boolean
    forceAdaptiveThinking?: boolean
    allowEmptySignature?: boolean
    supportsStrictTools?: boolean
    /** effort-only system 消息与思考绑定控制。 */
    supportsMidConvoEffort?: boolean
    /** 是否接受对话中段 system 角色消息。 */
    supportsMidConvoSystemMessages?: boolean
    /** 对话中段 tool_addition/tool_removal 块（需 supportsMidConvoSystemMessages）。 */
    supportsMidConvoToolChanges?: boolean
    /** anthropic message threads 续接（thread 字段；代理转发不丢字段时才开）。 */
    supportsMessageThreads?: boolean
    /** 服务端拒绝降级模型列表（含本地定价）；无 UI，保存时必须透传。 */
    allowedFallbackModels?: Array<{ provider: string; model: string; cost: ModelCost }>
}

/** api: "openai-responses" 专用 compat 字段。 */
export interface OpenAIResponsesCompat {
    supportsDeveloperRole?: boolean
    supportsStrictMode?: boolean
    supportsOpenAIGrammarTools?: boolean
    supportsAdditionalTools?: boolean
    supportsToolSearch?: boolean
    supportsExplicitPromptCacheMode?: boolean
    /** 对话中段 effort system 消息（同 anthropic；上游 OpenAIResponsesCompat 同字段）。 */
    supportsMidConvoEffort?: boolean
    supportsMaxOutputTokens?: boolean
    supportsMidConvoSystemMessages?: boolean
    sessionAffinityFormat?: 'openai' | 'openai-nosession' | 'openrouter'
    /** prompt_cache_key 发送策略（同 OpenAICompletionsCompat）。 */
    promptCacheKeyMode?: 'auto' | 'disabled' | 'enabled'
    supportsLongCacheRetention?: boolean
}


/** A provider derived from grouping available models */
export interface ProviderInfo extends ProviderConfig {
    id: string;
    name: string;
    provider: string; // same as id
}

// ==================== State ====================
const state = reactive<ModelsState>({
    providers: {}
})

// ==================== Derived Computeds（模块级，仅初始化一次）====================

/** Provider 是否已配置（可用于会话选择与默认侧栏展示）：有 apiKey、oauthCredentials 或自定义 keyless 网关 */
export function isProviderConfigured(p: Pick<ProviderConfig, 'apiKey' | 'oauthCredentials' | 'custom' | 'authMode'>): boolean {
    return !!p.apiKey || !!p.oauthCredentials || (p.custom && p.authMode === 'none')
}

/** All available models grouped by provider, filtered by auth availability（keyless 网关无 key 但可用） */
const availableModels = computed<ProviderInfo[]>(() => {
    const result: ProviderInfo[] = []
    for (const [id, config] of Object.entries(state.providers)) {
        // 无鉴权网关（authMode = none）无 apiKey 也可用；仅限自定义 provider（内置
        // provider 手改 overlay 的边缘态不误放行）；其余无 key 视为未配置
        if (!isProviderConfigured(config)) continue
        // 会话模型选择器只收 chat 模型：image/classifier 不支持 stream（type 缺省 = chat，兼容旧响应）。
        const chatOnly = { ...config, models: config.models?.filter(m => !m.type || m.type === 'chat') }
        result.push({ id, name: id, provider: id, ...chatOnly })
    }
    return result.sort((a, b) => {
        if (a.custom && !b.custom) return -1
        if (!a.custom && b.custom) return 1
        return 0
    })
})

/** Providers list */
const providers = computed<ProviderInfo[]>(() => {
    const result: ProviderInfo[] = []
    for (const [id, config] of Object.entries(state.providers)) {
        result.push({ id, name: id, provider: id, ...config })
    }
    return result.sort((a, b) => {
        if (a.custom && !b.custom) return -1
        if (!a.custom && b.custom) return 1
        return 0
    })
})

// ==================== Actions ====================

const loadModels = async () => {
    try {
        const result = await apiGet<Record<string, ProviderConfig>>('/api/models')
        state.providers = result
        return state.providers
    } catch (err: any) {
        console.error('Failed to load models config:', err)
        throw err
    }
}

const saveProvider = async (providerData: {
    id: string,
    baseUrl?: string,
    authMode?: 'none' | 'apiKey' | 'oauth',
    oauth?: 'radius' | null,
    apiKey?: string,
    oauthCredentials?: OAuthCredentials | null,
    api: KnownApi,
    headers?: Record<string, string>,
    compat?: OpenAICompletionsCompat | AnthropicMessagesCompat | OpenAIResponsesCompat
}) => {
    const existing = state.providers[providerData.id]
    // 本地镜像与服务端落盘形态对齐：authMode 'none' / 'oauth' 一律无 apiKey；发送了的空 key 视同已删除，
    // 避免刷新前旧密钥复活/陈旧 authMode 误判可用。
    const normalizedApiKey = providerData.authMode === 'none' || providerData.authMode === 'oauth'
        ? undefined
        : providerData.apiKey !== undefined ? (providerData.apiKey.trim() ? providerData.apiKey : undefined) : undefined
    if (existing) {
        const patchApiKey = providerData.authMode === 'none' || providerData.authMode === 'oauth'
            ? undefined
            : providerData.apiKey
        const patchOAuthCredentials = providerData.authMode === 'none' || providerData.authMode === 'apiKey'
            ? undefined
            : providerData.oauthCredentials
        const nextAuthMode = providerData.authMode
            ?? (patchOAuthCredentials !== undefined
                ? 'oauth'
                : normalizedApiKey
                    ? 'apiKey'
                    : existing.authMode)
        const trimmedBaseUrl = providerData.baseUrl?.trim()
        const patchBaseUrl: string | null | undefined = providerData.baseUrl !== undefined
            ? (trimmedBaseUrl
                ? trimmedBaseUrl
                : (existing.baseUrl && nextAuthMode === 'oauth' ? null : undefined))
            : undefined
        await apiPatch(`/api/models/providers/${providerData.id}`, {
            ...(patchBaseUrl !== undefined ? { baseUrl: patchBaseUrl } : {}),
            // undefined 字段不会序列化进 JSON：显式声明 authMode，缺省由服务端按凭据派生
            ...(providerData.authMode ? { authMode: providerData.authMode } : {}),
            ...(providerData.oauth !== undefined ? { oauth: providerData.oauth } : {}),
            ...(patchApiKey !== undefined ? { apiKey: patchApiKey } : {}),
            ...(patchOAuthCredentials !== undefined ? { oauthCredentials: patchOAuthCredentials } : {}),
            api: providerData.api,
            headers: providerData.headers ?? {},
            compat: providerData.compat ?? {},
        })
        const hasCompat = !!providerData.compat && Object.keys(providerData.compat).length > 0
        let nextApiKey: string | undefined
        let nextOAuthCredentials: OAuthCredentials | undefined
        if (providerData.authMode === 'none') {
            nextApiKey = undefined
            nextOAuthCredentials = undefined
        } else if (providerData.authMode === 'oauth') {
            nextApiKey = undefined
            nextOAuthCredentials = patchOAuthCredentials === null
                ? undefined
                : (patchOAuthCredentials !== undefined ? patchOAuthCredentials : existing.oauthCredentials)
        } else if (providerData.authMode === 'apiKey') {
            nextApiKey = patchApiKey !== undefined ? normalizedApiKey : existing.apiKey
            nextOAuthCredentials = undefined
        } else {
            nextApiKey = patchOAuthCredentials !== undefined
                ? undefined
                : (patchApiKey !== undefined ? normalizedApiKey : existing.apiKey)
            nextOAuthCredentials = patchApiKey !== undefined
                ? undefined
                : (patchOAuthCredentials === null
                    ? undefined
                    : (patchOAuthCredentials !== undefined ? patchOAuthCredentials : existing.oauthCredentials))
        }
        const nextBaseUrl = patchBaseUrl === null
            ? undefined
            : (patchBaseUrl !== undefined ? patchBaseUrl : (existing.baseUrl || undefined))
        const nextOAuth = providerData.oauth === null
            ? undefined
            : (providerData.oauth !== undefined ? providerData.oauth : existing.oauth)
        state.providers[providerData.id] = {
            ...existing,
            baseUrl: nextBaseUrl,
            ...(nextAuthMode ? { authMode: nextAuthMode } : {}),
            oauth: nextOAuth,
            apiKey: nextApiKey,
            oauthCredentials: nextOAuthCredentials,
            api: providerData.api,
            headers: providerData.headers ?? {},
            // compat 空时后端会删字段，本地 state 同步剔除，避免遗留 {}。
            ...(hasCompat ? { compat: providerData.compat } : { compat: undefined }),
        }
    } else {
        const nextAuthMode = providerData.authMode ?? (normalizedApiKey ? 'apiKey' : undefined)
        const normalizedBaseUrl = providerData.baseUrl?.trim() || undefined
        const normalizedOAuth = providerData.oauth ?? undefined
        const newProvider: ProviderConfig = {
            ...(normalizedBaseUrl ? { baseUrl: normalizedBaseUrl } : {}),
            ...(nextAuthMode ? { authMode: nextAuthMode } : {}),
            ...(normalizedOAuth ? { oauth: normalizedOAuth } : {}),
            apiKey: normalizedApiKey,
            api: providerData.api,
            headers: providerData.headers,
            compat: providerData.compat,
            models: [],
            custom: true
        }
        await apiPost('/api/models/providers', { id: providerData.id, ...newProvider })
        state.providers[providerData.id] = newProvider
    }
}

const deleteProvider = async (providerId: string) => {
    await apiDelete(`/api/models/providers/${providerId}`)
    delete state.providers[providerId]
}

const saveModel = async (providerId: string, model: AvailableModel) => {
    const provider = state.providers[providerId]
    if (!provider) throw new Error('Provider not found')
    const existingModelIndex = provider.models.findIndex(m => m.id === model.id)
    if (existingModelIndex !== -1) {
        await apiPatch(`/api/models/providers/${providerId}/models/${encodeURIComponent(model.id)}`, model)
        // 镜像后端 PATCH 的浅 merge 语义（{ ...existing, ...body }）：保留表单未涵盖的
        // 字段（如 per-model compat、headers），避免本地 state 被整对象替换冲掉、刷新前显示不一致。
        const merged: AvailableModel = { ...provider.models[existingModelIndex], ...model }
        // null 是发给后端的“删除”信号；后端 merge 后会 delete 该字段，本地同步剔除。
        if (model.thinkingLevelMap === null) {
            delete merged.thinkingLevelMap
        }
        // api 同款：null 表示清除（如非 chat 改回 chat 后旧类型 api 滞留）
        if (model.api === null) {
            delete merged.api
        }
        provider.models[existingModelIndex] = merged
    } else {
        await apiPost(`/api/models/providers/${providerId}/models`, model)
        provider.models.push(model)
    }
}

const deleteModel = async (providerId: string, modelId: string) => {
    const provider = state.providers[providerId]
    if (!provider) return
    await apiDelete(`/api/models/providers/${providerId}/models/${encodeURIComponent(modelId)}`)
    provider.models = provider.models.filter(m => m.id !== modelId)
}

const clearProviderModels = async (providerId: string) => {
    const provider = state.providers[providerId]
    if (!provider) throw new Error('Provider not found')

    const res = await apiDelete<{ message: string, deleted: number }>(`/api/models/providers/${providerId}/models`)
    provider.models = []
    return res
}

/**
 * Trigger sync models from the server.
 */
const syncModels = async (providerId: string) => {
    const provider = state.providers[providerId]
    if (!provider) throw new Error('Provider not found')

    try {
        const res = await apiPost<any>(`/api/models/providers/${providerId}/models/sync`, {})

        if (res && res.models) {
            provider.models = res.models
        }

        return { created: res?.models?.length || provider.models?.length || 0 }
    } catch (err: any) {
        console.error('Sync failed:', err)
        throw err
    }
}


/** 
 * OAuth 认证相关动作 
 */

export interface OAuthPromptOption {
    id: string
    label: string
    description?: string
}

export interface OAuthPrompt {
    type: 'select' | 'text' | 'secret' | 'manual_code' | string
    message: string
    placeholder?: string
    options?: OAuthPromptOption[]
}

// 启动 OAuth 流程，返回会话 ID 和 授权 URL / 首步交互提示
const startOAuth = async (provider: string) => {
    return await apiPost<{
        sessionId: string,
        url?: string,
        instructions?: string,
        status: 'pending' | 'waiting_for_input' | 'completed' | 'failed',
        prompt?: OAuthPrompt,
        signedInLabel?: string,
    }>(`/api/auth/oauth/${encodeURIComponent(provider)}`)
}

// 轮询 OAuth 状态（silent = true：避免 2s 轮询在短暂断网时重复弹全局 toast）
const pollOAuthStatus = async (sessionId: string) => {
    return await apiGet<{
        id: string,
        status: 'pending' | 'waiting_for_input' | 'completed' | 'failed',
        url?: string,
        instructions?: string,
        prompt?: OAuthPrompt,
        error?: string,
        signedInLabel?: string,
    }>(`/api/auth/oauth/${encodeURIComponent(sessionId)}`, true)
}

// 提交用户手动输入（验证码、手动粘贴的回调 URL 等）
const submitOAuthInput = async (sessionId: string, input: string) => {
    return await apiPost(`/api/auth/oauth/${encodeURIComponent(sessionId)}/input`, { input })
}

// 终止 OAuth 流程并释放资源（关闭弹窗/卸载时静默清理，避免已结束会话误弹 toast）
const abortOAuthSession = async (sessionId: string) => {
    return await apiDelete(`/api/auth/oauth/${encodeURIComponent(sessionId)}`, true)
}

// ==================== Export ====================

const _modelsState = {
    availableModels,
    providers,
    loadModels,
    saveProvider,
    deleteProvider,
    saveModel,
    deleteModel,
    clearProviderModels,
    syncModels,
    startOAuth,
    pollOAuthStatus,
    submitOAuthInput,
    abortOAuthSession
}

export function useModelsState() {
    return _modelsState
}
