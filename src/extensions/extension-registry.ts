/**
 * extension-registry.ts — 纯 TypeScript 响应式扩展注册面（零 .vue / router 依赖）。
 *
 * 供 composables（useChatMessages / clientCommands 等）及 Node 单元测试直接导入，
 * 运行时装配与网络/DOM 操作在 extension-runtime.ts 中完成。
 */
import { reactive, ref, shallowRef } from 'vue'
import type {
    ExtensionUiManifestEntry,
    ExtensionViewModule,
    ExtensionViewSlot,
    HostCommandRegistration,
    TraceDrawerOptions,
    TriggerCompletionProvider,
} from './types.ts'

export interface ActiveDrawerState {
    id: string
    extensionId: string
    title: string
    width: 'md' | 'lg' | 'xl'
    view: ExtensionViewModule<any>
    props: Record<string, unknown>
    /** 发起方的扩展作用域标识（隔离挂载时与原作用域绑定，防止跨作用域分裂或泄漏）。 */
    scopeRef?: object
    isolated?: boolean
    fromGlobalView?: boolean
}

export interface ActiveModalState {
    id: string
    extensionId: string
    title: string
    size: 'sm' | 'md' | 'lg' | 'xl'
    view: ExtensionViewModule<any>
    props: Record<string, unknown>
    scopeRef?: object
    isolated?: boolean
    fromGlobalView?: boolean
}

export interface ActiveTraceDrawerState {
    extensionId: string
    options: TraceDrawerOptions
    scopeRef?: object
    isolated?: boolean
    fromGlobalView?: boolean
}

/** 全局级插槽：归属网关全局启停语义，不应因当前聊天 Agent 禁用该扩展而在侧栏/管理面板中消失。 */
export const GLOBAL_VIEW_SLOTS = new Set<ExtensionViewSlot>([
    'sidebar-page',
    'sidebar-session-bucket',
    'create-action',
    'gateway-menu',
    'extension-panel',
])

export const manifestViews = ref<ExtensionUiManifestEntry[]>([])
export const globalManifestViews = ref<ExtensionUiManifestEntry[]>([])
export const globalManifestLoaded = ref(false)
export const globalManifestHydrated = ref(false)
export const manifestLoaded = ref(false)
export const manifestHydratedFromCache = ref(false)
export const activeHostLocale = ref('zh-CN')

function hasGlobalManifest(): boolean {
    return globalManifestLoaded.value || globalManifestHydrated.value || globalManifestViews.value.length > 0
}

/** 按结构化分段匹配缓存键的 extensionId（兼容 3 段 slotKey 与 4 段含 hash 的 module/slotKey）。 */
export function matchesExtensionCacheKey(key: string, extensionId: string, kind: 'module' | 'slot'): boolean {
    const parts = key.split('\0')
    const idxFromEnd = kind === 'module' ? 3 : 2
    if (parts.length > idxFromEnd && parts[parts.length - idxFromEnd] === extensionId) return true
    return kind === 'slot' && parts.length > 3 && parts[parts.length - 3] === extensionId
}

export const registeredExtensionCommands = ref<Array<HostCommandRegistration & { extensionId: string }>>([])
export const registeredTriggerProviders = ref<Array<TriggerCompletionProvider & { extensionId: string }>>([])
export const promptOptionsProviders = new Map<string, Set<() => Record<string, unknown> | undefined>>()
export const ghostSuggestions = reactive<Record<string, string>>({})
export const connectionTooltipLines = reactive<Record<string, string[]>>({})

export const activeDrawer = shallowRef<ActiveDrawerState | null>(null)
export const activeModal = shallowRef<ActiveModalState | null>(null)
export const activeTraceDrawer = shallowRef<ActiveTraceDrawerState | null>(null)

export function getExtensionViewsBySlot(
    slot: ExtensionViewSlot,
    opts?: { sessionOwner?: string },
): ExtensionUiManifestEntry[] {
    const useGlobal = GLOBAL_VIEW_SLOTS.has(slot) && hasGlobalManifest()
    const source = useGlobal ? globalManifestViews.value : manifestViews.value
    return source.filter((v) => {
        if (v.slot !== slot) return false
        if (v.match?.sessionOwner && v.match.sessionOwner !== opts?.sessionOwner) return false
        return true
    })
}

export function findExtensionViewById(extensionId: string, viewId: string): ExtensionUiManifestEntry | undefined {
    const inGlobal = globalManifestViews.value.find(
        (v) => GLOBAL_VIEW_SLOTS.has(v.slot) && v.extensionId === extensionId && v.id === viewId,
    )
    if (inGlobal) return inGlobal
    const inAgent = manifestViews.value.find((v) => v.extensionId === extensionId && v.id === viewId)
    if (inAgent && !(GLOBAL_VIEW_SLOTS.has(inAgent.slot) && hasGlobalManifest())) {
        return inAgent
    }
    return undefined
}

/** 校验指定视图条目是否仍属于当前最新 ui-manifest（防热禁用/热更新后的异步装载续体复活已回收扩展）。 */
export function isExtensionViewActive(
    entry: Pick<ExtensionUiManifestEntry, 'extensionId' | 'id' | 'hash'> & { slot?: ExtensionViewSlot },
): boolean {
    const matchEntry = (v: ExtensionUiManifestEntry) =>
        v.extensionId === entry.extensionId &&
        v.id === entry.id &&
        (v.hash ?? '') === (entry.hash ?? '')
    const hasGlobal = hasGlobalManifest()
    if (entry.slot && GLOBAL_VIEW_SLOTS.has(entry.slot) && hasGlobal) {
        return globalManifestViews.value.some(matchEntry)
    }
    if (globalManifestViews.value.some((v) => GLOBAL_VIEW_SLOTS.has(v.slot) && matchEntry(v))) {
        return true
    }
    return manifestViews.value.some((v) => {
        if (GLOBAL_VIEW_SLOTS.has(v.slot) && hasGlobal) return false
        return matchEntry(v)
    })
}

export function findToolCardView(toolName: string, details: unknown): ExtensionUiManifestEntry | undefined {
    const det = details && typeof details === 'object' && !Array.isArray(details)
        ? (details as Record<string, unknown>)
        : undefined
    const candidates = manifestViews.value.filter(
        (v) => v.slot === 'tool-card' && !v.match?.excludeToolNames?.includes(toolName),
    )
    // 第一优先：精确工具名或工具名前缀匹配（覆盖 calling 首帧前与历史记录，不受 detailsKey 兜底抢占）
    const byName = candidates.find(
        (v) =>
            Boolean(v.match?.toolNames?.includes(toolName))
            || Boolean(v.match?.toolNamePrefixes?.some((prefix) => toolName.startsWith(prefix))),
    )
    if (byName) return byName
    // 第二优先：按 details 契约字段匹配
    if (!det) return undefined
    return candidates.find((v) => Boolean(v.match?.detailsKey && det[v.match.detailsKey] !== undefined))
}

export function findMessageBlockView(customType: string): ExtensionUiManifestEntry | undefined {
    return manifestViews.value.find(
        (v) => v.slot === 'message-block' && v.match?.customTypes?.includes(customType),
    )
}

export function collectExtensionPromptOptions(): Record<string, unknown> {
    const merged: Record<string, unknown> = {}
    for (const set of promptOptionsProviders.values()) {
        for (const provider of set) {
            try {
                const extra = provider()
                if (extra && typeof extra === 'object') {
                    Object.assign(merged, extra)
                }
            } catch (e) {
                console.warn('[extension-registry] prompt options provider failed:', e)
            }
        }
    }
    return merged
}

function extractScopedSessionKey(compositeKey: string): string {
    const sep = compositeKey.indexOf(':')
    return sep >= 0 ? compositeKey.slice(sep + 1) : ''
}

export function getExtensionGhostSuggestion(sessionKey: string | undefined): string {
    const target = sessionKey ?? '*'
    let wildcardMatch = ''
    for (const [k, v] of Object.entries(ghostSuggestions)) {
        if (!v) continue
        const keyPart = extractScopedSessionKey(k)
        if (keyPart === target) return v
        if (keyPart === '*' && !wildcardMatch) wildcardMatch = v
    }
    return wildcardMatch
}

export function clearExtensionGhostSuggestion(sessionKey: string | undefined): void {
    const target = sessionKey ?? '*'
    for (const k of Object.keys(ghostSuggestions)) {
        if (extractScopedSessionKey(k) === target) {
            delete ghostSuggestions[k]
        }
    }
}

export function getExtensionConnectionTooltipLines(sessionKey: string | undefined): string[] {
    const out: string[] = []
    const target = sessionKey ?? '*'
    for (const [k, lines] of Object.entries(connectionTooltipLines)) {
        const keyPart = extractScopedSessionKey(k)
        if (keyPart === target || keyPart === '*') {
            out.push(...lines)
        }
    }
    return out
}
