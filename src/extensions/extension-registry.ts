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
    hideHeader?: boolean
    isCurrent?: () => boolean
    view: ExtensionViewModule<any>
    props: Record<string, unknown>
    /** 发起方的扩展作用域标识（隔离挂载时与原作用域绑定，防止跨作用域分裂或泄漏）。 */
    scopeRef?: object
    isolated?: boolean
    fromGlobalView?: boolean
}

export interface ActiveModalState {
    isCurrent?: () => boolean
    id: string
    extensionId: string
    title: string
    size: 'sm' | 'md' | 'lg' | 'xl' | 'full'
    view: ExtensionViewModule<any>
    props: Record<string, unknown>
    scopeRef?: object
    isolated?: boolean
    fromGlobalView?: boolean
}

export interface ActiveTraceDrawerState {
    extensionId: string
    options: TraceDrawerOptions
    isCurrent?: () => boolean
    scopeRef?: object
    isolated?: boolean
    fromGlobalView?: boolean
}

/** 全局级插槽：归属网关全局启停语义，不应因当前聊天 Agent 禁用该扩展而在侧栏/管理面板中消失。 */
export const GLOBAL_VIEW_SLOTS = new Set<ExtensionViewSlot>([
    'sidebar-page',
    'sidebar-section',
    'sidebar-session-bucket',
    'page',
    'create-action',
    'gateway-menu',
    'extension-panel',
    'extension-settings',
])

export const manifestViews = ref<ExtensionUiManifestEntry[]>([])
export const globalManifestViews = ref<ExtensionUiManifestEntry[]>([])
export const globalManifestLoaded = ref(false)
export const globalManifestHydrated = ref(false)
export const manifestLoaded = ref(false)

export function selectGlobalManifestSource(
    agentViews: readonly ExtensionUiManifestEntry[],
    globalViews: readonly ExtensionUiManifestEntry[],
): readonly ExtensionUiManifestEntry[] {
    return globalManifestLoaded.value || globalManifestHydrated.value || globalViews.length > 0
        ? globalViews
        : agentViews
}

/** 按结构化 4 段缓存键（gatewayKey\0extensionId\0viewId\0hash）严格匹配 extensionId，避免跨扩展同名 viewId 误匹配。 */
export function matchesExtensionCacheKey(key: string, extensionId: string): boolean {
    const parts = key.split('\0')
    return parts.length === 4 && parts[1] === extensionId
}

// Registrations are immutable entries; shallow refs preserve identity for exact unregistration.
export const registeredExtensionCommands = shallowRef<Array<HostCommandRegistration & { extensionId: string }>>([])
export const registeredTriggerProviders = shallowRef<Array<TriggerCompletionProvider & { extensionId: string }>>([])

export function registerExtensionCommand(extensionId: string, cmd: HostCommandRegistration): () => void {
    const entry = { ...cmd, extensionId }
    registeredExtensionCommands.value = [
        ...registeredExtensionCommands.value.filter(c => c.extensionId !== extensionId || c.name !== cmd.name),
        entry,
    ]
    return () => {
        registeredExtensionCommands.value = registeredExtensionCommands.value.filter(c => c !== entry)
    }
}

export function registerExtensionTriggerProvider(extensionId: string, provider: TriggerCompletionProvider): () => void {
    const entry = { ...provider, extensionId }
    registeredTriggerProviders.value = [...registeredTriggerProviders.value, entry]
    return () => {
        registeredTriggerProviders.value = registeredTriggerProviders.value.filter(p => p !== entry)
    }
}
export const promptOptionsProviders = new Map<string, Set<() => Record<string, unknown> | undefined>>()
export const ghostSuggestions = reactive<Record<string, string>>({})
export const connectionTooltipLines = reactive<Record<string, string[]>>({})

export const activeDrawer = shallowRef<ActiveDrawerState | null>(null)
export const activeModal = shallowRef<ActiveModalState | null>(null)
export const activeTraceDrawer = shallowRef<ActiveTraceDrawerState | null>(null)

/** 全局槽位统一数据源：全局清单已加载/已水合/非空时只认 globalManifestViews，否则回退 manifestViews。 */
function selectGlobalSource(): readonly ExtensionUiManifestEntry[] {
    return selectGlobalManifestSource(manifestViews.value, globalManifestViews.value)
}

export function getExtensionViewsBySlot(
    slot: ExtensionViewSlot,
    opts?: { sessionOwner?: string; sessionCategory?: string },
): ExtensionUiManifestEntry[] {
    const source = GLOBAL_VIEW_SLOTS.has(slot) ? selectGlobalSource() : manifestViews.value
    return source.filter((v) => {
        if (v.slot !== slot) return false
        if (v.match?.sessionOwner && v.match.sessionOwner !== opts?.sessionOwner) return false
        if (v.match?.sessionCategory && v.match.sessionCategory !== opts?.sessionCategory) return false
        return true
    })
}

export function findExtensionViewById(extensionId: string, viewId: string): ExtensionUiManifestEntry | undefined {
    const inGlobal = selectGlobalSource().find(
        (v) => GLOBAL_VIEW_SLOTS.has(v.slot) && v.extensionId === extensionId && v.id === viewId,
    )
    if (inGlobal) return inGlobal
    return manifestViews.value.find(
        (v) => !GLOBAL_VIEW_SLOTS.has(v.slot) && v.extensionId === extensionId && v.id === viewId,
    )
}

/** 校验指定视图条目是否仍属于当前最新 ui-manifest（防热禁用/热更新后的异步装载续体复活已回收扩展）。 */
export function isExtensionViewActive(
    entry: Pick<ExtensionUiManifestEntry, 'extensionId' | 'id' | 'hash'> & { slot?: ExtensionViewSlot },
): boolean {
    const matchEntry = (v: ExtensionUiManifestEntry) =>
        v.extensionId === entry.extensionId &&
        v.id === entry.id &&
        (v.hash ?? '') === (entry.hash ?? '')
    if (entry.slot) {
        const source = GLOBAL_VIEW_SLOTS.has(entry.slot) ? selectGlobalSource() : manifestViews.value
        return source.some((v) => v.slot === entry.slot && matchEntry(v))
    }
    if (selectGlobalSource().some((v) => GLOBAL_VIEW_SLOTS.has(v.slot) && matchEntry(v))) {
        return true
    }
    return manifestViews.value.some((v) => !GLOBAL_VIEW_SLOTS.has(v.slot) && matchEntry(v))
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
