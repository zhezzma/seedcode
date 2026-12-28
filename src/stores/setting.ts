import type { WorkspaceRepoRef } from "../utils/workspace-repo.ts"
import { defineStore } from 'pinia'
import { normalizeSidebarPins } from '../utils/sidebar-navigation.ts'
import { normalizeLastPage, normalizeStartPage, type StartPage } from '../utils/start-page.ts'
import { i18n } from '../i18n/index.ts'
import { gatewayHostLabel } from '../utils/gateway-url.ts'
import { createRuntimeId } from '../utils/runtime-id.ts'
import { type SendShortcut, DEFAULT_SEND_SHORTCUT, normalizeSendShortcut } from '../utils/send-shortcut.ts'
import { DEFAULT_EDGE_TTS_VOICE } from '../utils/tts/edge-tts.ts'
import {
    DEFAULT_CLOUDFLARE_ASR_MODEL,
    DEFAULT_CLOUDFLARE_BASE_URL,
    isOfficialCloudflareBaseUrl,
} from '../utils/asr/cloudflare-asr.ts'
import { DEFAULT_CLOUDFLARE_TTS_MODEL } from '../utils/tts/cloudflare-tts.ts'
import {
    DEFAULT_GEMINI_TTS_BASE_URL,
    DEFAULT_GEMINI_TTS_MODEL,
    DEFAULT_GEMINI_TTS_VOICE,
} from '../utils/tts/gemini-tts.ts'

export type ASREngineType = 'cloudflare'
export type TTSEngineType = 'edge' | 'cloudflare' | 'gemini'
export type AsrLanguageSetting = 'auto' | 'zh' | 'en'
export type BusySendBehavior = 'steer' | 'follow'

export const DEFAULT_ASR_SILENCE_TIMEOUT = 1.5
export const MAX_ASR_SILENCE_TIMEOUT = 60

export const normalizeAsrLanguage = (value: unknown): AsrLanguageSetting => {
    return value === 'zh' || value === 'en' ? value : 'auto'
}

export const isAsrConfigReady = (
    config: Partial<EngineConfig<ASREngineType>> | null | undefined,
): boolean => {
    const baseUrl = (config?.baseUrl ?? '').trim()
    const token = (config?.token ?? '').trim()
    if (!token || !baseUrl) {
        return false
    }
    if (isOfficialCloudflareBaseUrl(baseUrl) && !(config?.accountId ?? '').trim()) {
        return false
    }
    return true
}

export const isTtsConfigReady = (
    engine: TTSEngineType,
    config: Partial<EngineConfig<TTSEngineType>> | null | undefined,
): boolean => {
    if (engine === 'edge') {
        return true
    }
    const baseUrl = (config?.baseUrl ?? '').trim()
    const token = (config?.token ?? '').trim()
    if (!token || !baseUrl) {
        return false
    }
    if (engine === 'cloudflare' && isOfficialCloudflareBaseUrl(baseUrl) && !(config?.accountId ?? '').trim()) {
        return false
    }
    return true
}

export const normalizeAsrSilenceTimeout = (value: unknown): number => {
    const num = typeof value === 'number'
        ? value
        : typeof value === 'string' && value.trim() !== ''
            ? Number(value)
            : Number.NaN
    if (!Number.isFinite(num)) {
        return DEFAULT_ASR_SILENCE_TIMEOUT
    }
    const clamped = Math.max(0, Math.min(MAX_ASR_SILENCE_TIMEOUT, num))
    return Math.round(clamped * 10) / 10
}

export type GatewayType = 'local' | 'remote'

export type BuiltinWorkspacePanelTab = 'files' | 'git' | 'agent' | 'settings'
export type ExtensionWorkspacePanelTab = `ext:${string}:${string}`
export type WorkspacePanelTab = BuiltinWorkspacePanelTab | ExtensionWorkspacePanelTab

/**
 * 网关账号（profile）：一台服务器 + 一份连接凭据 + 该服务器上的新会话页 agent 记忆。
 * - local：bundled 构建的内置服务端，id 固定 LOCAL_GATEWAY_ID，apiBaseUrl/token 由
 *   local-server 托管写入（端口漂移、首次生成 UUID），用户不可编辑。
 * - remote：用户维护的远程 seedagent 服务器，可任意增删改。
 * lastNewSessionAgentId 按条目隔离：各服务器 agent id 命名空间互不相通，
 * 共用单值会在切换时互相覆盖/窜台。
 */
export interface GatewayProfile {
    id: string
    type: GatewayType
    name: string
    apiBaseUrl: string
    token: string
    lastNewSessionAgentId: string
    /** Session and extension IDs belong to this gateway only. */
    lastPage?: string
}

/** 托管 local 条目的固定 id：bundled 守卫、reconcile 与草稿哨兵都依赖它稳定。 */
export const LOCAL_GATEWAY_ID = 'local'

export interface EngineConfig<T extends string> {
    engine: T
    baseUrl: string
    accountId?: string
    token: string
    model: string
    voice?: string
}

export interface UiSettings {
    /** 生效值：等于激活 remote 条目的 apiBaseUrl/token；激活 local 条目时由
     *  local-server 托管覆写（条目是账号模型镜像，reload 恢复靠这两个顶层值）。
     *  所有 API/SSE/WS 消费方只读这两个字段，不感知多网关。 */
    apiBaseUrl: string
    token: string
    /** 全部网关账号；local 条目最多一条且仅 bundled 构建存在。 */
    gateways: GatewayProfile[]
    /** 当前激活的 gateway id；顶层 apiBaseUrl/token 随它派生。 */
    activeGatewayId: string
    /** 首次引导是否已完成：bundled 本地模式下 apiBaseUrl 由服务托管、恒为已配置，
     *  是否弹回主界面只能以"跑完过向导"为准（否则永远进不了引导页） */
    setupDone: boolean
    startPage: StartPage
    theme: 'light' | 'dark'
    isSidebarCollapsed: boolean
    isSidebarGrouped: boolean
    /** null = default extension entries; [] = user intentionally unpinned all. */
    sidebarNavigationPins: string[] | null
    /** 桌面端会话页左侧的 session tree rail（minimap 快速定位条）显隐 */
    isSessionTreeRailVisible: boolean
    asrEngine: ASREngineType
    ttsEngine: TTSEngineType
    asrConfigs: EngineConfig<ASREngineType>[]
    ttsConfigs: EngineConfig<TTSEngineType>[]
    asrLanguage: AsrLanguageSetting
    asrSilenceTimeout: number
    asrAutoSend: boolean
    autoSendCommands: boolean
    busySendBehavior: BusySendBehavior
    sendShortcut: SendShortcut  // 输入框发送键（设置 › 输入框 › 发送快捷键），默认 Ctrl+Enter
    assistantMsgMerge: boolean
    language: 'zh' | 'en'
    showAllProviders: boolean  // 是否显示没有 apiKey 的提供商
    workspacePanel: {
        open: boolean
        width: number
        tab: WorkspacePanelTab
        pinnedTabs: string[] | null
        repoByAgent: Record<string, WorkspaceRepoRef>
        /** 可折叠区域的展开状态，跨 session 持久化。
         *  - history: Git tab 的提交历史（默认展开，主要内容）
         *  - agentFiles: Files tab 的 agent 配置目录（默认折叠，次要内容） */
        bottomSections: {
            history: boolean
            agentFiles: boolean
            workspaceFiles: boolean
            additionalDirectories: boolean
        }
        /** Git tab 提交历史区高度（px），拖动顶部 handle 调整，跨 session 持久化。 */
        historyHeight: number
        /** Files tab Agent 配置区高度（px），拖动顶部 handle 调整，跨 session 持久化。 */
        agentFilesHeight: number
        /** Files tab 关联目录高度（px），独立持久化。 */
        additionalDirectoriesHeight: number
        statusGroups: {
            staged: boolean
            unstaged: boolean
        }
    }
}

const CONFIG_KEY = 'openclaw_config'
const DEFAULT_LOCAL_GATEWAY_NAME = '本地服务'

/** Git 提交历史区高度常量：单一来源（store 持久化形状的归属），
 * useWorkspacePanel / WorkspaceTabGit / 本文件 defaults 共用，防多处硬编码漂移。 */
export const WORKSPACE_HISTORY_MIN_HEIGHT = 100
export const WORKSPACE_HISTORY_DEFAULT_HEIGHT = 240
/** Files tab Agent 配置区高度常量：与 history 区同规格。 */
export const WORKSPACE_AGENT_FILES_MIN_HEIGHT = 100
export const WORKSPACE_AGENT_FILES_DEFAULT_HEIGHT = 240
export const WORKSPACE_ADDITIONAL_DIRECTORIES_MIN_HEIGHT = 80
export const WORKSPACE_ADDITIONAL_DIRECTORIES_DEFAULT_HEIGHT = 180
const DEFAULT_REMOTE_GATEWAY_NAME = '默认服务器'

/** 条目名称兜底：留空时 local 用默认名、remote 用地址 host（再退默认名）。 */
const resolveGatewayName = (type: GatewayType, name: string, apiBaseUrl: string): string => {
    if (name.trim() !== '') return name
    if (type === 'local') return DEFAULT_LOCAL_GATEWAY_NAME
    return gatewayHostLabel(apiBaseUrl) || DEFAULT_REMOTE_GATEWAY_NAME
}

const generateGatewayId = (): string => createRuntimeId('gw')

const defaultAsrConfigs = (): EngineConfig<ASREngineType>[] => ([
    { engine: 'cloudflare', baseUrl: DEFAULT_CLOUDFLARE_BASE_URL, accountId: '', token: '', model: DEFAULT_CLOUDFLARE_ASR_MODEL },
])

const defaultTtsConfigs = (): EngineConfig<TTSEngineType>[] => ([
    { engine: 'edge', baseUrl: '', token: '', model: '', voice: DEFAULT_EDGE_TTS_VOICE },
    { engine: 'cloudflare', baseUrl: DEFAULT_CLOUDFLARE_BASE_URL, accountId: '', token: '', model: DEFAULT_CLOUDFLARE_TTS_MODEL },
    { engine: 'gemini', baseUrl: DEFAULT_GEMINI_TTS_BASE_URL, token: '', model: DEFAULT_GEMINI_TTS_MODEL, voice: DEFAULT_GEMINI_TTS_VOICE },
])

const getDefaultEngineConfig = <T extends string>(
    defaults: EngineConfig<T>[],
    engine: T,
): EngineConfig<T> => {
    const config = defaults.find((item) => item.engine === engine)
    return config ? { ...config } : { engine, baseUrl: '', token: '', model: '' }
}

const normalizeEngineConfig = <T extends string>(
    config: Partial<EngineConfig<T>> | null | undefined,
    fallback: EngineConfig<T>,
): EngineConfig<T> => {
    const normalized: EngineConfig<T> = {
        engine: (config?.engine ?? fallback.engine) as T,
        baseUrl: typeof config?.baseUrl === 'string' ? config.baseUrl : fallback.baseUrl,
        token: typeof config?.token === 'string' ? config.token : fallback.token,
        model: typeof config?.model === 'string' ? config.model : fallback.model,
    }
    const voice = typeof config?.voice === 'string' && config.voice.trim() !== ''
        ? config.voice.trim()
        : fallback.voice
    if (voice !== undefined) {
        normalized.voice = voice
    }
    const accountId = typeof config?.accountId === 'string'
        ? config.accountId
        : fallback.accountId
    if (accountId !== undefined) {
        normalized.accountId = accountId
    }
    return normalized
}

const mergeEngineConfigs = <T extends string>(
    defaults: EngineConfig<T>[],
    saved: unknown,
): EngineConfig<T>[] => {
    const merged = defaults.map((config) => ({ ...config }))

    if (!Array.isArray(saved)) {
        return merged
    }

    for (const rawItem of saved) {
        if (!rawItem || typeof rawItem !== 'object') {
            continue
        }

        const item = rawItem as Partial<EngineConfig<T>>
        const engine = typeof item.engine === 'string' ? item.engine as T : null
        if (!engine) {
            continue
        }

        const existingIndex = merged.findIndex((config) => config.engine === engine)
        if (existingIndex < 0) {
            continue
        }
        merged[existingIndex] = normalizeEngineConfig(item, merged[existingIndex])
    }

    return merged
}

const upsertConfigInList = <T extends string>(
    list: EngineConfig<T>[],
    config: EngineConfig<T>,
): EngineConfig<T>[] => {
    const next = list.map((item) => ({ ...item }))
    const index = next.findIndex((item) => item.engine === config.engine)

    if (index >= 0) {
        next[index] = { ...config }
    } else {
        next.push({ ...config })
    }

    return next
}

const normalizeBusySendBehavior = (value: unknown): BusySendBehavior => {
    return value === 'steer' || value === 'follow' ? value : 'follow'
}

/**
 * 规范化网关列表（GatewayProfile[] + activeGatewayId）。
 * local 条目 id 强制归一为 LOCAL_GATEWAY_ID 且最多保留一条，保证
 * syncSettings / switchGateway / 草稿哨兵的不变量。
 */
const migrateGateways = (parsed: any): {
    gateways: GatewayProfile[]
    activeGatewayId: string
} => {
    if (!Array.isArray(parsed?.gateways)) {
        return { gateways: [], activeGatewayId: '' }
    }

    const gateways: GatewayProfile[] = []
    for (const raw of parsed.gateways) {
        if (!raw || typeof raw !== 'object') continue
        const item = raw as Partial<GatewayProfile>
        const type: GatewayType = item.type === 'local' ? 'local' : 'remote'
        const id = type === 'local'
            ? LOCAL_GATEWAY_ID
            : (typeof item.id === 'string' && item.id.trim() !== '' ? item.id : generateGatewayId())
        gateways.push({
            id,
            type,
            name: resolveGatewayName(type, typeof item.name === 'string' ? item.name : '', typeof item.apiBaseUrl === 'string' ? item.apiBaseUrl : ''),
            apiBaseUrl: typeof item.apiBaseUrl === 'string' ? item.apiBaseUrl : '',
            token: typeof item.token === 'string' ? item.token : '',
            lastNewSessionAgentId: typeof item.lastNewSessionAgentId === 'string' ? item.lastNewSessionAgentId : '',
            lastPage: normalizeLastPage(item.lastPage),
        })
    }
    const seen = new Set<string>()
    let localSeen = false
    const deduped = gateways.filter((g) => {
        if (seen.has(g.id)) return false
        if (g.type === 'local') {
            if (localSeen) return false
            localSeen = true
        }
        seen.add(g.id)
        return true
    })
    const activeGatewayId = typeof parsed.activeGatewayId === 'string'
        && deduped.some((g) => g.id === parsed.activeGatewayId)
        ? parsed.activeGatewayId
        : (deduped[0]?.id ?? '')
    return { gateways: deduped, activeGatewayId }
}

const migrateLegacyVoiceSettings = (parsed: any, next: UiSettings): UiSettings => {
    let asrConfigs = mergeEngineConfigs(defaultAsrConfigs(), parsed?.asrConfigs)
    let ttsConfigs = mergeEngineConfigs(defaultTtsConfigs(), parsed?.ttsConfigs)

    if (Array.isArray(parsed?.asrConfigs)) {
        const hasCloudflare = parsed.asrConfigs.some((item: any) => item?.engine === 'cloudflare')
        const legacyVg = parsed.asrConfigs.find((item: any) => item?.engine === 'voice-gateway')
        const legacyToken = typeof legacyVg?.token === 'string' ? legacyVg.token.trim() : ''
        if (!hasCloudflare && legacyVg && typeof legacyVg === 'object' && legacyToken !== '') {
            const fallback = asrConfigs.find((item) => item.engine === 'cloudflare')!
            const legacyBaseUrl = typeof legacyVg.baseUrl === 'string' && legacyVg.baseUrl.trim() !== ''
                ? legacyVg.baseUrl
                : fallback.baseUrl
            asrConfigs = upsertConfigInList(asrConfigs, normalizeEngineConfig({
                engine: 'cloudflare',
                baseUrl: legacyBaseUrl,
                token: legacyVg.token,
                model: legacyVg.model,
            }, fallback))
        }
    }

    let migratedLegacyGemini = false
    if (Array.isArray(parsed?.ttsConfigs)) {
        const hasGemini = parsed.ttsConfigs.some((item: any) => item?.engine === 'gemini')
        const legacyVg = parsed.ttsConfigs.find((item: any) => item?.engine === 'voice-gateway')
        const legacyToken = typeof legacyVg?.token === 'string' ? legacyVg.token.trim() : ''
        if (!hasGemini && legacyVg && typeof legacyVg === 'object' && legacyToken !== '') {
            const fallback = ttsConfigs.find((item) => item.engine === 'gemini')!
            const legacyBaseUrl = typeof legacyVg.baseUrl === 'string' && legacyVg.baseUrl.trim() !== ''
                ? legacyVg.baseUrl
                : fallback.baseUrl
            ttsConfigs = upsertConfigInList(ttsConfigs, normalizeEngineConfig({
                engine: 'gemini',
                baseUrl: legacyBaseUrl,
                token: legacyVg.token,
                model: legacyVg.model,
            }, fallback))
            migratedLegacyGemini = true
        }
    }

    // Upgrade deprecated @cf/myshell-ai/melotts (HTTP 410) saved between transitional commits.
    const cfTtsIdx = ttsConfigs.findIndex((item) => item.engine === 'cloudflare')
    if (cfTtsIdx >= 0 && ttsConfigs[cfTtsIdx].model.trim() === '@cf/myshell-ai/melotts') {
        ttsConfigs[cfTtsIdx] = { ...ttsConfigs[cfTtsIdx], model: DEFAULT_CLOUDFLARE_TTS_MODEL }
    }

    const asrEngine: ASREngineType = 'cloudflare'
    const rawTtsEngine = parsed?.ttsEngine
    const ttsEngine: TTSEngineType = rawTtsEngine === 'cloudflare' || rawTtsEngine === 'gemini'
        ? rawTtsEngine
        : rawTtsEngine === 'voice-gateway' && migratedLegacyGemini
            ? 'gemini'
            : 'edge'

    return {
        ...next,
        asrEngine,
        ttsEngine,
        asrConfigs,
        ttsConfigs,
        asrLanguage: normalizeAsrLanguage(parsed?.asrLanguage),
        asrSilenceTimeout: normalizeAsrSilenceTimeout(parsed?.asrSilenceTimeout),
        asrAutoSend: typeof parsed?.asrAutoSend === 'boolean' ? parsed.asrAutoSend : false,
        busySendBehavior: normalizeBusySendBehavior(next.busySendBehavior),
    }
}

const getDefaultSettings = (): UiSettings => ({
    apiBaseUrl: '',
    token: '',
    gateways: [],
    activeGatewayId: '',
    setupDone: false,
    startPage: 'home',
    theme: typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    isSidebarCollapsed: false,
    isSidebarGrouped: false,
    sidebarNavigationPins: null,
    isSessionTreeRailVisible: true,
    asrEngine: 'cloudflare',
    ttsEngine: 'edge',
    asrConfigs: defaultAsrConfigs(),
    ttsConfigs: defaultTtsConfigs(),
    asrLanguage: 'auto',
    asrSilenceTimeout: DEFAULT_ASR_SILENCE_TIMEOUT,
    asrAutoSend: false,
    autoSendCommands: true,
    busySendBehavior: 'follow',
    sendShortcut: DEFAULT_SEND_SHORTCUT,
    assistantMsgMerge: true,
    language: 'zh',
    showAllProviders: true,
    workspacePanel: {
        open: false,
        width: 360,
        tab: 'files',
        pinnedTabs: null,
        repoByAgent: {},
        bottomSections: {
            history: true,
            agentFiles: false,
            workspaceFiles: true,
            additionalDirectories: true,
        },
        historyHeight: WORKSPACE_HISTORY_DEFAULT_HEIGHT,
        agentFilesHeight: WORKSPACE_AGENT_FILES_DEFAULT_HEIGHT,
        additionalDirectoriesHeight: WORKSPACE_ADDITIONAL_DIRECTORIES_DEFAULT_HEIGHT,
        statusGroups: {
            staged: true,
            unstaged: true,
        },
    },
})

const pickKnownKeys = <T extends Record<string, any>>(defaults: T, source: unknown): Partial<T> => {
    const picked: Partial<T> = {}
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
        return picked
    }
    const record = source as Record<string, unknown>
    for (const key of Object.keys(defaults) as Array<keyof T>) {
        if (record[key as string] !== undefined) {
            picked[key] = record[key as string] as T[keyof T]
        }
    }
    return picked
}

const loadConfig = (): UiSettings => {
    try {
        const saved = localStorage.getItem(CONFIG_KEY)
        if (saved) {
            const parsed = JSON.parse(saved)

            const defaults = getDefaultSettings()
            // workspacePanel 需要深合并，防止子对象字段缺省时丢失默认值；同时按默认键白名单剔除废弃旧字段
            const parsedWsPanel = parsed?.workspacePanel
            const mergedWsPanel: UiSettings['workspacePanel'] = {
                ...defaults.workspacePanel,
                ...pickKnownKeys(defaults.workspacePanel, parsedWsPanel),
                repoByAgent: parsedWsPanel?.repoByAgent && typeof parsedWsPanel.repoByAgent === 'object' && !Array.isArray(parsedWsPanel.repoByAgent)
                    ? { ...parsedWsPanel.repoByAgent }
                    : defaults.workspacePanel.repoByAgent,
                bottomSections: {
                    ...defaults.workspacePanel.bottomSections,
                    ...pickKnownKeys(defaults.workspacePanel.bottomSections, parsedWsPanel?.bottomSections),
                },
                statusGroups: {
                    ...defaults.workspacePanel.statusGroups,
                    ...pickKnownKeys(defaults.workspacePanel.statusGroups, parsedWsPanel?.statusGroups),
                },
            }
            const { gateways, activeGatewayId } = migrateGateways(parsed)
            const activeEntry = gateways.find((g) => g.id === activeGatewayId) ?? null
            // 激活 remote 条目 → 条目值即生效值；local/空 → 沿用托管值
            const fallbackUrl = typeof parsed.apiBaseUrl === 'string' ? parsed.apiBaseUrl : ''
            const fallbackToken = typeof parsed.token === 'string' ? parsed.token : ''
            const useActiveRemote = activeEntry !== null && activeEntry.type === 'remote'
            const effectiveUrl = useActiveRemote ? activeEntry.apiBaseUrl : fallbackUrl
            const effectiveToken = useActiveRemote ? activeEntry.token : fallbackToken
            const merged: UiSettings = {
                ...defaults,
                ...pickKnownKeys(defaults, parsed),
                apiBaseUrl: effectiveUrl,
                token: effectiveToken,
                gateways,
                activeGatewayId,
                asrConfigs: defaults.asrConfigs,
                ttsConfigs: defaults.ttsConfigs,
                workspacePanel: mergedWsPanel,
            }

            const normalized = migrateLegacyVoiceSettings(parsed, merged)
            // 发送快捷键：老配置无此字段 / 手改坏值回落默认，随下方「规范化后回写」落盘
            normalized.sendShortcut = normalizeSendShortcut(normalized.sendShortcut)
            normalized.sidebarNavigationPins = normalizeSidebarPins(normalized.sidebarNavigationPins)
            normalized.workspacePanel.pinnedTabs = normalizeSidebarPins(normalized.workspacePanel.pinnedTabs)
            normalized.startPage = normalizeStartPage(normalized.startPage)
            const serializedSaved = JSON.stringify(parsed)
            const serializedNormalized = JSON.stringify(normalized)

            if (serializedSaved !== serializedNormalized) {
                localStorage.setItem(CONFIG_KEY, serializedNormalized)
            }

            return normalized
        }
    } catch (e) {
        console.error('Failed to load config:', e)
    }
    return getDefaultSettings()
}

export const useUiSettingsStore = defineStore('ui-settings', {
    state: (): UiSettings => loadConfig(),

    getters: {
        isConfigured: (state) => state.apiBaseUrl.trim() !== '' && state.token.trim() !== '',
        activeGateway: (state): GatewayProfile | null =>
            state.gateways.find((g) => g.id === state.activeGatewayId) ?? null,
        isDark: (state) => state.theme === 'dark',
        getAsrConfig: (state) => (engine?: ASREngineType) => {
            const targetEngine = engine ?? state.asrEngine
            return state.asrConfigs.find((item) => item.engine === targetEngine) ?? getDefaultEngineConfig(defaultAsrConfigs(), targetEngine)
        },
        getTtsConfig: (state) => (engine?: TTSEngineType) => {
            const targetEngine = engine ?? state.ttsEngine
            return state.ttsConfigs.find((item) => item.engine === targetEngine) ?? getDefaultEngineConfig(defaultTtsConfigs(), targetEngine)
        },
        currentAsrConfig(): EngineConfig<ASREngineType> {
            return this.getAsrConfig(this.asrEngine)
        },
        currentTtsConfig(): EngineConfig<TTSEngineType> {
            return this.getTtsConfig(this.ttsEngine)
        },
        isCurrentAsrConfigured(): boolean {
            return isAsrConfigReady(this.currentAsrConfig)
        },
        isCurrentTtsConfigured(): boolean {
            return isTtsConfigReady(this.ttsEngine, this.currentTtsConfig)
        },
    },

    actions: {
        persist() {
            try {
                localStorage.setItem(CONFIG_KEY, JSON.stringify(this.$state))
            } catch (e) {
                console.error('Failed to persist config:', e)
            }
        },

        save(newConfig?: Partial<UiSettings>) {
            if (newConfig) Object.assign(this.$state, newConfig)
            this.persist()
        },

        clear() {
            Object.assign(this.$state, getDefaultSettings())
            try {
                localStorage.removeItem(CONFIG_KEY)
            } catch (e) {
                console.error('Failed to clear config:', e)
            }
        },

        saveAsrEngineConfig(engine: ASREngineType, patch: Partial<Omit<EngineConfig<ASREngineType>, 'engine'>>) {
            const current = this.getAsrConfig(engine)
            this.asrConfigs = upsertConfigInList(this.asrConfigs, normalizeEngineConfig({ ...current, engine, ...patch }, current))
            this.persist()
        },

        saveTtsEngineConfig(engine: TTSEngineType, patch: Partial<Omit<EngineConfig<TTSEngineType>, 'engine'>>) {
            const current = this.getTtsConfig(engine)
            this.ttsConfigs = upsertConfigInList(this.ttsConfigs, normalizeEngineConfig({ ...current, engine, ...patch }, current))
            this.persist()
        },

        // ---------- 网关账号（GatewayProfile）管理 ----------

        /** 顶层生效值同步：apiBaseUrl/token 永远等于激活条目（remote）或托管 local 的值。 */
        syncActiveGatewayEffective() {
            const active = this.activeGateway
            if (!active || active.type !== 'remote') return
            this.apiBaseUrl = active.apiBaseUrl
            this.token = active.token
        },

        addGateway(profile: Omit<GatewayProfile, 'id' | 'lastNewSessionAgentId'> & Partial<Pick<GatewayProfile, 'id' | 'lastNewSessionAgentId'>>): GatewayProfile {
            const entry: GatewayProfile = {
                // local 条目 id 恒为 LOCAL_GATEWAY_ID（同迁移规则，见 migrateGateways）
                id: profile.type === 'local'
                    ? LOCAL_GATEWAY_ID
                    : (profile.id && profile.id.trim() !== '' ? profile.id : generateGatewayId()),
                type: profile.type,
                name: resolveGatewayName(profile.type, profile.name, profile.apiBaseUrl),
                apiBaseUrl: profile.apiBaseUrl,
                token: profile.token,
                lastNewSessionAgentId: profile.lastNewSessionAgentId ?? '',
            }
            // 同 id 覆盖（upsert 语义：tunnel 引导等场景按 id 落条）
            const index = this.gateways.findIndex((g) => g.id === entry.id)
            if (index >= 0) {
                this.gateways[index] = entry
            } else {
                this.gateways.push(entry)
            }
            this.persist()
            return entry
        },

        updateGateway(id: string, patch: Partial<Omit<GatewayProfile, 'id' | 'type'>>) {
            const target = this.gateways.find((g) => g.id === id)
            if (!target) return
            // 名称与 addGateway 同一兜底规则：清空名称字段保存不留空白条目
            const next: GatewayProfile = {
                ...target,
                ...patch,
                id: target.id,
                type: target.type,
                name: resolveGatewayName(target.type, patch.name ?? target.name, patch.apiBaseUrl ?? target.apiBaseUrl),
            }
            if (target.type === 'remote' && next.apiBaseUrl !== target.apiBaseUrl) next.lastPage = undefined
            const index = this.gateways.findIndex((g) => g.id === id)
            this.gateways[index] = next
            if (id === this.activeGatewayId) this.syncActiveGatewayEffective()
            this.persist()
        },

        removeGateway(id: string) {
            const index = this.gateways.findIndex((g) => g.id === id)
            if (index < 0) return
            this.gateways.splice(index, 1)
            if (this.activeGatewayId === id) {
                // 删激活条目：回落第一个剩余条目（无剩余则清空，由向导接管）。
                // local 条目的顶层值不在此处写（其 url/token 由 local-server 托管，
                // 就绪后 syncSettings 覆写）；但必须清掉被删 remote 的残留生效值，
                // 否则 UI 显示 local 激活而 API 仍打向已删除服务器
                this.activeGatewayId = this.gateways[0]?.id ?? ''
                const active = this.activeGateway
                if (active) {
                    this.apiBaseUrl = active.apiBaseUrl
                    this.token = active.token
                } else {
                    this.apiBaseUrl = ''
                    this.token = ''
                }
            }
            this.persist()
        },

        setActiveGateway(id: string) {
            if (!this.gateways.some((g) => g.id === id)) return
            this.activeGatewayId = id
            this.syncActiveGatewayEffective()
            this.persist()
        },

        /**
         * local 条目保活/自洁：bundled=true 确保有且仅有一条托管 local 条目（空壳保号，
         * 端口/token 由 local-server 就绪后写入）；bundled=false 剔除——
         * 未打包构建（Web/Android）没有内嵌服务端，留着会污染账号菜单。
         * 激活的 local 条目被剔除时回落第一个 remote 条目。
         */
        reconcileLocalGateway(bundled: boolean) {
            const localIndex = this.gateways.findIndex((g) => g.type === 'local')
            if (bundled) {
                if (localIndex < 0) {
                    this.addGateway({ id: LOCAL_GATEWAY_ID, type: 'local', name: DEFAULT_LOCAL_GATEWAY_NAME, apiBaseUrl: '', token: '' })
                }
                // bundled 全新安装：gateways 空转来的迁移产物只有空壳 local 条目且未激活。
                // 不激活则 effectiveGatewayMode() 落到 remote，引导页本地卡片不可达
                // （原默认 gatewayMode='local' 的行为回归）
                if (!this.activeGatewayId && this.gateways.length > 0) {
                    this.setActiveGateway(this.gateways[0].id)
                }
            } else if (localIndex >= 0) {
                this.removeGateway(this.gateways[localIndex].id)
            }
        },

        /** 新会话页最后选中的 agent 写入激活条目（per-gateway，不窜台）。 */
        setLastNewSessionAgentId(id: string) {
            const active = this.activeGateway
            if (!active) return
            active.lastNewSessionAgentId = id
            this.persist()
        },

        rememberPage(path: string) {
            const active = this.activeGateway
            const page = normalizeLastPage(path)
            if (!active || !page) return
            // Another tab may have signed out, changed credentials or switched
            // gateways. Navigation must never write our stale settings snapshot.
            try {
                const raw = localStorage.getItem(CONFIG_KEY)
                if (!raw) return
                const saved = JSON.parse(raw) as UiSettings
                if (saved.activeGatewayId !== active.id) return
                const gateway = saved.gateways.find(g => g.id === active.id)
                if (!gateway || gateway.type !== active.type || gateway.apiBaseUrl !== active.apiBaseUrl || gateway.token !== active.token) return
                active.lastPage = page
                if (gateway.lastPage === page) return
                gateway.lastPage = page
                localStorage.setItem(CONFIG_KEY, JSON.stringify(saved))
            } catch (error) {
                console.error('Failed to remember last page:', error)
            }
        },

        toggleSidebarCollapsed() {
            this.isSidebarCollapsed = !this.isSidebarCollapsed
            this.persist()
        },

        toggleSidebarGrouped() {
            this.isSidebarGrouped = !this.isSidebarGrouped
            this.persist()
        },

        toggleSessionTreeRail() {
            this.isSessionTreeRailVisible = !this.isSessionTreeRailVisible
            this.persist()
        },

        applyTheme(t: 'light' | 'dark') {
            document.documentElement.setAttribute('data-theme', t)
        },

        toggleTheme() {
            this.theme = this.theme === 'dark' ? 'light' : 'dark'
            this.applyTheme(this.theme)
            this.persist()
        },

        initTheme() {
            this.applyTheme(this.theme)
        },

        setLanguage(lang: 'zh' | 'en') {
            this.language = lang
            i18n.global.locale.value = lang
            this.persist()
        },

        initLanguage() {
            const lang = this.language
            i18n.global.locale.value = lang
        },
    },
})
