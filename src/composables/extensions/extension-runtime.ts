/**
 * extension-runtime.ts — 客户端扩展运行时中枢（零具体扩展知识）。
 *
 * 职责：
 * 1. 拉取 GET /api/extensions/ui-manifest（支持 agentId 级四级覆盖与禁用），并预加载聊天页高频插槽；
 * 2. 为每个 extensionId 维护 ExtensionDisposableScope：样式常驻至禁用/hash 变化、热禁用时原子清理
 *    activate() 副作用、斜杠命令、触发补全 Provider、首包参数 Provider、幽灵建议与 Tooltip 行；
 * 3. 构造标准 ExtensionHostContext 供扩展前端视图调用宿主原语；
 * 4. 管理全局宿主弹层（openDrawer / openModal / openTraceDrawer）。
 */
import { computed, effectScope, nextTick, reactive, ref, watch, type Component, type EffectScope } from 'vue'
import { navigateTo } from '../../utils/navigation-bridge'
import { activeSensitiveForm, openSensitiveForm, closeSensitiveForm } from './sensitive-form'
import { ApiError, apiDelete, apiGet, apiPatch, apiPost, apiPut, getAuthToken } from '../api-client'
import { clearExtensionEventCache, clearExtensionEventsForExtension, isExtensionEvent, onExtensionEvent, recordExtensionEventSubscription } from '../extension-events'
import { onServerMessage } from '../notify-server-connection'
import { attachToSessionIfNeeded, useChatState } from '../useChatState'
import { useCommandState } from '../useCommandState'
import { getSessionCapabilities, useSessionsState } from '../useSessionsState'
import { useAgentsState } from '../useAgentsState'
import { useModelsState } from '../useModelsState'
import { useUiSettingsStore } from '../../stores/setting'
import { useToast } from '../useToast'
import { i18n } from '../../i18n'
import { useConfirm } from '../useConfirm'
import { useMediaPreview } from '../useMediaPreview'
import { useWorkspaceViewer } from '../useWorkspaceViewer'
import { makeExtensionWorkspaceTabId, useWorkspacePanel } from '../useWorkspacePanel'
import { isAbsolutePath, isAssetUrl, toSlash } from '../../utils/tool-file-paths'
import { matchAdditionalDirectory } from '../../utils/markdown-file-path.ts'
import { clearWorkspacePathCaches, openWorkspacePathWithDiff } from '../open-workspace-path'
import { resolveChatDraftKeyFromPath, useChatInput } from '../useChatInput'
import { effectiveGatewayMode, isLocalServerBooting, waitForLocalServerReady } from '../local-server'
import { resolveMediaUrl } from '../../utils/media-url'
import { openExternalLink } from '../../utils/external-link'
import { readClipboard, writeClipboard } from '../../utils/clipboard'
import { pauseOtherChatMedia, registerExclusiveChatMedia } from '../../utils/chat-media'
import { releaseAudioControl, takeAudioControl } from '../../utils/audioManager'
import { isMobile as isMobileUa, isTauri } from '../../utils/environment'
import {
    clearAllBundleCache,
    evictExtensionModuleCache,
    getLoadedViewModule,
    loadExtensionViewModule,
    pruneStaleGatewayBundles,
    resolveGatewayCacheKey,
} from './bundle-cache'
import { hasHostRouteActionsSlot } from '../../extensions/host-capabilities'
import { hasOpenNativeDialog } from '../../utils/dialog-registry'
import {
    areManifestViewsEqual,
    clearAllCachedManifests,
    deleteCachedManifest,
    deleteGatewayManifests,
    deleteOtherAgentManifests,
    extractViewIdFromActivatedKey,
    makeActivatedViewKey,
    readCachedManifest,
    readCachedManifestPair,
    resolveManifestErrorAction,
    shouldHydrateAgentOnSwitch,
    validateManifestSdkVersion,
    writeCachedManifest,
    writeCachedManifestPair,
} from '../../extensions/manifest-cache'
import { mountVueWithHostContext } from './shared-runtime'
import {
    ensureLayeredExtensionCss,
    resolveExtensionApiPath as checkResolveExtensionApiPath,
    type ResolvedExtensionApiPath,
} from '../../extensions/extension-guards'
import {
    activeDrawer,
    activeModal,
    activeTraceDrawer,
    clearExtensionGhostSuggestion,
    collectExtensionPromptOptions,
    connectionTooltipLines,
    findExtensionViewById,
    findMessageBlockView,
    findToolCardView,
    getExtensionConnectionTooltipLines,
    getExtensionGhostSuggestion,
    getExtensionViewsBySlot,
    ghostSuggestions,
    GLOBAL_VIEW_SLOTS,
    globalManifestHydrated,
    globalManifestLoaded,
    globalManifestViews,
    isExtensionViewActive,
    manifestLoaded,
    manifestViews,
    promptOptionsProviders,
    registerExtensionCommand,
    registerExtensionTriggerProvider,
    selectGlobalManifestSource,
    registeredExtensionCommands,
    registeredTriggerProviders,
} from '../../extensions/extension-registry'
export {
    activeDrawer,
    activeModal,
    activeTraceDrawer,
    clearExtensionGhostSuggestion,
    collectExtensionPromptOptions,
    findExtensionViewById,
    isExtensionViewActive,
    findMessageBlockView,
    findToolCardView,
    getExtensionConnectionTooltipLines,
    getExtensionGhostSuggestion,
    getExtensionViewsBySlot,
    globalManifestLoaded,
}
import {
    resolveLocalizedLabel,
    type ExtensionHostContext,
    type ExtensionUiManifestEntry,
    type ExtensionUiManifestResponse,
    type ExtensionViewModule,
    type ExtensionViewSlot,
    type HostEnvSnapshot,
    type HostPlatform,
    type HostStateSnapshot,
} from '../../extensions/types'

const PRELOAD_SLOTS = new Set<ExtensionViewSlot>([
    'chat-dock',
    'chat-header-action',
    'chat-header-center',
    'chat-input-action',
    'tool-card',
    'message-block',
    'sidebar-section',
    'gateway-menu',
    'headless',
])

const HOST_EXTENSION_UI_SDK_VERSION = 1

interface ViewActivationRecord {
    viewId: string
    activeKey: string
    isGlobal: boolean
    disposers: Set<() => void>
    effectScope: EffectScope
}

interface ExtensionDisposableScope {
    extensionId: string
    disposed: boolean
    activatedKeys: Set<string>
    viewActivations: Map<string, ViewActivationRecord>
    disposers: Set<() => void>
    styleEls: Map<string, HTMLStyleElement>
    shared: Map<string, unknown>
}

let manifestRequestSeq = 0
type InflightManifestRefresh = {
    key: string
    promise: Promise<void>
}
let inflightManifestRefresh: InflightManifestRefresh | null = null
type PendingManifestFollowUp = {
    agentId: string | undefined
    forceGlobal: boolean
    notifyOtherAgents: boolean
}
let pendingFollowUpRefresh: PendingManifestFollowUp | null = null

/** 原子取出并清空 trailing-edge 补刷请求。读写统一经本函数：外层函数直接置 null 会被 TS 的流敏感
 *  收窄带进闭包（闭包内被收窄为 null → 对象类型变 never），经函数返回类型读取则始终保持完整联合类型。 */
function takePendingFollowUpRefresh(): PendingManifestFollowUp | null {
    const pending = pendingFollowUpRefresh
    pendingFollowUpRefresh = null
    return pending
}
let lastRequestedAgentId: string | undefined
let lastNetworkVerifiedAgentId: string | undefined
let lastHydratedAgentId: string | undefined
let lastGatewayKey: string | null = null
let pendingForceGlobal = false
let pendingNotifyOtherAgents = false
let seenInitialHelloOk = false

/** 最近一次 ui-manifest 拉取错误（非空时路由宿主展示重试页而非误跳转首页）。 */
export const manifestError = ref<string | null>(null)
/** ui-manifest 是否正在后台/切网关刷新中（用于路由宿主避免在刷新窗口内误跳转首页）。 */
export const manifestRefreshing = ref(false)
/** 按扩展隔离的作用域回收代数：仅递增被回收的 extensionId，避免单扩展热启停引发全应用无关扩展卸载重建。 */
const scopeEpochs = reactive<Record<string, number>>({})
/** 切网关全局代数：仅在网关切换时递增。 */
export const gatewayEpoch = ref(0)

export function getExtensionScopeEpoch(extensionId: string): number {
    return (gatewayEpoch.value * 1_000_000) + (scopeEpochs[extensionId] ?? 0)
}

function bumpExtensionScopeEpoch(extensionId: string): void {
    scopeEpochs[extensionId] = (scopeEpochs[extensionId] ?? 0) + 1
}

const scopes = new Map<string, ExtensionDisposableScope>()

function createScopeInstance(extensionId: string): ExtensionDisposableScope {
    return {
        extensionId,
        disposed: false,
        activatedKeys: new Set(),
        viewActivations: new Map(),
        disposers: new Set(),
        styleEls: new Map(),
        shared: new Map(),
    }
}

function getOrCreateScope(extensionId: string): ExtensionDisposableScope {
    let scope = scopes.get(extensionId)
    if (!scope) {
        scope = createScopeInstance(extensionId)
        scopes.set(extensionId, scope)
    }
    return scope
}

function resolveGatewayBaseUrl(): string {
    const base = (useUiSettingsStore().apiBaseUrl?.trim() ?? '').replace(/\/+$/, '')
    if (/^https?:\/\//i.test(base)) return base
    const fallbackOrigin =
        typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
            ? window.location.origin
            : 'http://localhost'
    if (!base) return fallbackOrigin
    try {
        return new URL(base, fallbackOrigin).toString().replace(/\/+$/, '')
    } catch {
        return fallbackOrigin
    }
}

/** 边界守卫解析器：快路径零 new URL() 返回相对路径激活 api-client 快路径，慢路径走完整 URL 规范化。 */
function resolveExtensionApiTarget(extensionId: string, rawPath: string): ResolvedExtensionApiPath {
    return checkResolveExtensionApiPath(extensionId, rawPath, resolveGatewayBaseUrl())
}

function disposeActivationRecord(act: ViewActivationRecord, extensionId: string): void {
    try {
        act.effectScope.stop()
    } catch (e) {
        console.warn('[extension-runtime] activation effectScope stop error:', extensionId, act.viewId, e)
    }
    for (const fn of [...act.disposers].reverse()) {
        try {
            fn()
        } catch (e) {
            console.warn('[extension-runtime] activation disposer error:', extensionId, act.viewId, e)
        }
    }
    act.disposers.clear()
}

function teardownScopeInstance(scope: ExtensionDisposableScope): void {
    if (scope.disposed) return
    scope.disposed = true
    if (activeDrawer.value?.scopeRef === scope) activeDrawer.value = null
    if (activeModal.value?.scopeRef === scope) activeModal.value = null
    if (activeSensitiveForm.value?.scopeRef === scope) closeSensitiveForm(activeSensitiveForm.value)
    if (activeTraceDrawer.value?.scopeRef === scope) activeTraceDrawer.value = null
    for (const act of [...scope.viewActivations.values()].reverse()) {
        disposeActivationRecord(act, scope.extensionId)
    }
    scope.viewActivations.clear()
    for (const fn of [...scope.disposers].reverse()) {
        try {
            fn()
        } catch (e) {
            console.warn('[extension-runtime] disposer error:', scope.extensionId, e)
        }
    }
    scope.disposers.clear()
    scope.activatedKeys.clear()
    scope.shared.clear()
    for (const el of scope.styleEls.values()) {
        el.remove()
    }
    scope.styleEls.clear()
}

function clearExtensionRegistrySideEffects(
    extensionId: string,
    opts?: { preserveGlobalOverlays?: boolean },
): void {
    const preserveGlobal = Boolean(opts?.preserveGlobalOverlays)
    if (!preserveGlobal) {
        registeredExtensionCommands.value = registeredExtensionCommands.value.filter(
            (c) => c.extensionId !== extensionId,
        )
        registeredTriggerProviders.value = registeredTriggerProviders.value.filter(
            (p) => p.extensionId !== extensionId,
        )
        promptOptionsProviders.delete(extensionId)
        shadowStyleSheetCache.delete(extensionId)
    }
    for (const k of Object.keys(ghostSuggestions)) {
        if (k.startsWith(`${extensionId}:`)) delete ghostSuggestions[k]
    }
    for (const k of Object.keys(connectionTooltipLines)) {
        if (k.startsWith(`${extensionId}:`)) delete connectionTooltipLines[k]
    }
    if (activeDrawer.value?.extensionId === extensionId && !(preserveGlobal && activeDrawer.value.fromGlobalView)) {
        activeDrawer.value = null
    }
    if (activeModal.value?.extensionId === extensionId && !(preserveGlobal && activeModal.value.fromGlobalView)) {
        activeModal.value = null
    }
    if (activeSensitiveForm.value?.extensionId === extensionId && !preserveGlobal) closeSensitiveForm(activeSensitiveForm.value)
    if (activeTraceDrawer.value?.extensionId === extensionId && !(preserveGlobal && activeTraceDrawer.value.fromGlobalView)) {
        activeTraceDrawer.value = null
    }
}

const isolatedStyleRefs = new Map<string, { el: HTMLStyleElement; count: number }>()
const shadowStyleSheetCache = new Map<string, Map<string, CSSStyleSheet>>()
const playingMediaByHost = new WeakMap<Element, Set<HTMLMediaElement>>()

/** 注入扩展样式：常规挂载入全局扩展作用域并按内容去重常驻至禁用/hash 变化；隔离挂载（如 AgentDetail 跨 agent 视图）按内容引用计数去重并随实例回收。 */
export function ensureViewStyleInjected(
    extensionId: string,
    viewId: string,
    css: string | undefined,
    shadowRoot?: ShadowRoot | null,
    instanceDisposers?: Set<() => void>,
): void {
    if (!css || !css.trim()) return
    const layeredCss = ensureLayeredExtensionCss(extensionId, css)
    if (!layeredCss) return
    if (shadowRoot) {
        const shadowCss = `@layer properties, ext-components, ext-utilities;\n${layeredCss}`
        try {
            let extSheets = shadowStyleSheetCache.get(extensionId)
            let sheet = extSheets?.get(layeredCss)
            if (!sheet) {
                sheet = new CSSStyleSheet()
                sheet.replaceSync(shadowCss)
                if (!extSheets) {
                    extSheets = new Map()
                    shadowStyleSheetCache.set(extensionId, extSheets)
                }
                extSheets.set(layeredCss, sheet)
            }
            if (!shadowRoot.adoptedStyleSheets.includes(sheet)) {
                shadowRoot.adoptedStyleSheets = [...shadowRoot.adoptedStyleSheets, sheet]
            }
            const boundSheet = sheet
            instanceDisposers?.add(() => {
                shadowRoot.adoptedStyleSheets = shadowRoot.adoptedStyleSheets.filter((s) => s !== boundSheet)
            })
            return
        } catch {
            const style = document.createElement('style')
            style.textContent = shadowCss
            shadowRoot.appendChild(style)
            instanceDisposers?.add(() => style.remove())
            return
        }
    }
    if (instanceDisposers) {
        const refKey = `${extensionId}\0${layeredCss}`
        let entry = isolatedStyleRefs.get(refKey)
        if (!entry) {
            const el = document.createElement('style')
            el.dataset.seedExt = `${extensionId}:${viewId}:isolated`
            el.textContent = layeredCss
            document.head.appendChild(el)
            entry = { el, count: 0 }
            isolatedStyleRefs.set(refKey, entry)
        }
        entry.count += 1
        let released = false
        instanceDisposers.add(() => {
            if (released) return
            released = true
            entry!.count -= 1
            if (entry!.count <= 0) {
                entry!.el.remove()
                if (isolatedStyleRefs.get(refKey) === entry) {
                    isolatedStyleRefs.delete(refKey)
                }
            }
        })
        return
    }
    const scope = getOrCreateScope(extensionId)
    // 同扩展多视图共享完全相同 CSS 内容时复用同一 <style>，绝不就地改写已去重节点的 textContent
    for (const el of scope.styleEls.values()) {
        if (el.textContent === layeredCss) return
    }
    const styleKey = `${extensionId}:${viewId}:${scope.styleEls.size}`
    const el = document.createElement('style')
    el.dataset.seedExt = `${extensionId}:${viewId}`
    el.textContent = layeredCss
    document.head.appendChild(el)
    scope.styleEls.set(styleKey, el)
}

function detectPlatform(): HostPlatform {
    if (!isTauri()) return 'web'
    if (isMobileUa()) return 'android'
    return effectiveGatewayMode() === 'local' ? 'desktop-bundled' : 'desktop-remote'
}

function readEnvSnapshot(): HostEnvSnapshot {
    const settings = useUiSettingsStore()
    const isMobile =
        typeof window !== 'undefined'
            ? window.innerWidth < 1024 || isMobileUa()
            : false
    return {
        platform: detectPlatform(),
        isMobile,
        theme: settings.isDark ? 'dark' : 'light',
        locale: settings.language || 'zh-CN',
    }
}

/** 模块级共享 env.onChange 扇出中心：独立 detached effectScope + 单一 Vue watch + 单一 matchMedia 监听，归零自动注销。 */
const envChangeListeners = new Set<(snap: HostEnvSnapshot) => void>()
let stopSharedEnvWatch: (() => void) | null = null

function subscribeSharedEnvChange(listener: (snap: HostEnvSnapshot) => void): () => void {
    envChangeListeners.add(listener)
    if (!stopSharedEnvWatch) {
        const settings = useUiSettingsStore()
        const notifyEnvChange = () => {
            const snap = readEnvSnapshot()
            for (const fn of [...envChangeListeners]) {
                try {
                    fn(snap)
                } catch (e) {
                    console.warn('[extension-runtime] env.onChange listener error:', e)
                }
            }
        }
        // 使用独立 detached effectScope，防止首个订阅者所在组件/扩展卸载时连带销毁全应用共享 watch
        const sharedEnvScope = effectScope(true)
        sharedEnvScope.run(() => {
            watch(() => [settings.isDark, settings.language, detectPlatform()], notifyEnvChange)
        })
        let stopMediaQuery: (() => void) | null = null
        if (!isMobileUa() && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
            const mql = window.matchMedia('(max-width: 1023px)')
            let lastMobile = readEnvSnapshot().isMobile
            const onMediaChange = () => {
                const nextMobile = readEnvSnapshot().isMobile
                if (nextMobile !== lastMobile) {
                    lastMobile = nextMobile
                    notifyEnvChange()
                }
            }
            if (typeof mql.addEventListener === 'function') {
                mql.addEventListener('change', onMediaChange)
                stopMediaQuery = () => mql.removeEventListener('change', onMediaChange)
            }
        }
        stopSharedEnvWatch = () => {
            sharedEnvScope.stop()
            stopMediaQuery?.()
        }
    }
    return () => {
        envChangeListeners.delete(listener)
        if (envChangeListeners.size === 0 && stopSharedEnvWatch) {
            stopSharedEnvWatch()
            stopSharedEnvWatch = null
        }
    }
}

export function readStateSnapshot(): HostStateSnapshot {
    const chatState = useChatState()
    const sessionsState = useSessionsState()
    const agentsState = useAgentsState()
    const modelsState = useModelsState()
    const key = chatState.sessionKey || undefined
    const session = key ? sessionsState.findSessionLocal(key) : null
    return {
        sessionKey: key,
        branchId: chatState.settledBranchId,
        queueRevision: chatState.queueRevision,
        session: (session as unknown as HostStateSnapshot['session']) ?? null,
        agentId: chatState.agentsSelectedId || '',
        isBusy: Boolean(chatState.chatSending || chatState.chatRunId),
        agents: (agentsState.agentsList ?? []) as unknown as HostStateSnapshot['agents'],
        availableModels: modelsState.availableModels?.value ?? [],
    }
}

function avatarFingerprint(avatar: string | null | undefined): string {
    if (!avatar) return ''
    if (avatar.length <= 48) return avatar
    const mid = avatar.length >> 1
    return `${avatar.length}:${avatar.slice(0, 16)}:${avatar.slice(mid, mid + 16)}:${avatar.slice(-16)}`
}

/** 模块级共享 state.onChange 扇出中心：独立 detached effectScope 托管三分片 computed + 单一数组 watch，归零自动清理。 */
const stateChangeListeners = new Set<(snap: HostStateSnapshot) => void>()
let stopSharedStateWatch: (() => void) | null = null

function subscribeSharedStateChange(listener: (snap: HostStateSnapshot) => void): () => void {
    stateChangeListeners.add(listener)
    if (!stopSharedStateWatch) {
        // 使用独立 detached effectScope，避免首个订阅者卸载时连带停止共享 computed 与 watch
        const sharedStateScope = effectScope(true)
        sharedStateScope.run(() => {
            const sharedAgentsFingerprint = computed(() =>
                ((useAgentsState().agentsList ?? []) as unknown as HostStateSnapshot['agents'])
                    .map((a) => `${a.id}:${a.name}:${avatarFingerprint(a.avatar)}:${a.description ?? ''}:${a.defaultProvider ?? ''}:${a.defaultModel ?? ''}:${a.defaultThinkingLevel ?? ''}`)
                    .join(','),
            )
            const sharedModelsFingerprint = computed(() =>
                ((useModelsState().availableModels?.value ?? []) as HostStateSnapshot['availableModels'])
                    .map((g) => `${g.provider}:${g.id ?? ''}:${g.name ?? ''}:${g.custom ? 1 : 0}:${g.models.map((m) => `${m.id}:${m.name}:${m.provider ?? ''}:${m.reasoning ? 1 : 0}:${m.thinkingLevelMap ? Object.keys(m.thinkingLevelMap).join('/') : ''}`).join(';')}`)
                    .join(','),
            )
            const sharedSessionFingerprint = computed(() => {
                const chatState = useChatState()
                const sessionsState = useSessionsState()
                const key = chatState.sessionKey || undefined
                const sess = (key ? sessionsState.findSessionLocal(key) : null) as unknown as HostStateSnapshot['session']
                const caps = sess?.capabilities
                const capsBits = caps
                    ? `${caps.branching ? 1 : 0}${caps.messageRewrite ? 1 : 0}${caps.steer ? 1 : 0}${caps.modelConfig ? 1 : 0}${caps.compaction ? 1 : 0}${caps.builtinCommands ? 1 : 0}${caps.workspace ? 1 : 0}${caps.imageAttachments ? 1 : 0}${caps.schedulable ? 1 : 0}${caps.rename === false ? 0 : 1}${caps.sessionInfo === false ? 0 : 1}`
                    : ''
                const sessKeyPart = sess
                    ? `${sess.id}|${sess.agentId}|${sess.agentName ?? ''}|${sess.name ?? ''}|${sess.model ?? ''}|${sess.modelProvider ?? ''}|${sess.thinkingLevel ?? ''}|${sess.sessionCategory ?? ''}|${sess.ownerExtensionId ?? ''}|${sess.ownerDisabled ? 1 : 0}|${sess.iconSvg ?? ''}|${sess.groupLabel ?? ''}|${sess.archived ? 1 : 0}|${sess.deleted ? 1 : 0}|${sess.pinned ? 1 : 0}|${capsBits}`
                    : ''
                const agentId = chatState.agentsSelectedId || ''
                const isBusy = Boolean(chatState.chatSending || chatState.chatRunId)
                return `${key ?? ''}|${agentId}|${isBusy ? 1 : 0}|${chatState.settledBranchId ?? ''}|${chatState.queueRevision ?? ''}|${sessKeyPart}`
            })
            watch(
                [sharedSessionFingerprint, sharedAgentsFingerprint, sharedModelsFingerprint],
                () => {
                    const snap = readStateSnapshot()
                    for (const fn of [...stateChangeListeners]) {
                        try {
                            fn(snap)
                        } catch (e) {
                            console.warn('[extension-runtime] state.onChange listener error:', e)
                        }
                    }
                },
            )
        })
        stopSharedStateWatch = () => {
            sharedStateScope.stop()
        }
    }
    return () => {
        stateChangeListeners.delete(listener)
        if (stateChangeListeners.size === 0 && stopSharedStateWatch) {
            stopSharedStateWatch()
            stopSharedStateWatch = null
        }
    }
}

/** 创建绑定到指定扩展（及可选实例清理集 / 隔离作用域）的 ExtensionHostContext。 */
export function createHostContext(
    extensionId: string,
    opts?: {
        instanceDisposers?: Set<() => void>
        /** Only a real mounted view can initiate the host sensitive input dialog. */
        allowSensitiveForm?: () => boolean
        allowClipboardRead?: (event: MouseEvent) => boolean
        activationDisposers?: Set<() => void>
        closeSelf?: () => void
        isCurrent?: () => boolean
        isForeground?: () => boolean
        /** 为 true 时使用实例自有作用域（不进入全局聊天 agent 裁剪表，供 AgentDetail 跨 agent 视图使用）。 */
        isolatedScope?: boolean
        /** 复用已有的作用域实例（用于隔离作用域打开的 modal/drawer 共享同一 scope.shared 与生命周期）。 */
        existingScopeRef?: object
        /** 是否源自全局插槽（用于切 Agent 清理时保留全局弹层不被误杀）。 */
        fromGlobalView?: boolean
        /** 内部使用：activate 期间追踪新增副作用键，成功激活后关闭录制并清空，失败时整体回滚。 */
        rollbackActive?: { value: boolean }
        rollbackGhostKeys?: Set<string>
        rollbackTooltipKeys?: Set<string>
    },
): ExtensionHostContext {
    let scope: ExtensionDisposableScope
    if (opts?.existingScopeRef && typeof (opts.existingScopeRef as ExtensionDisposableScope).disposers?.add === 'function') {
        scope = opts.existingScopeRef as ExtensionDisposableScope
    } else if (opts?.isolatedScope) {
        scope = createScopeInstance(extensionId)
        opts.instanceDisposers?.add(() => teardownScopeInstance(scope))
    } else {
        scope = getOrCreateScope(extensionId)
    }
    let instanceActive = true
    opts?.instanceDisposers?.add(() => { instanceActive = false })
    // A mounted view belongs to one transport identity; activation contexts are long-lived.
    const viewSettings = opts?.instanceDisposers ? useUiSettingsStore() : undefined
    const viewGateway = viewSettings && { id: viewSettings.activeGatewayId, base: viewSettings.apiBaseUrl, token: viewSettings.token }
    const isContextCurrent = () => instanceActive && !scope.disposed && opts?.isCurrent?.() !== false
        && (!viewGateway || (viewSettings?.activeGatewayId === viewGateway.id && viewSettings.apiBaseUrl === viewGateway.base && viewSettings.token === viewGateway.token))
    const canPresentUi = () => !scope.disposed && (!opts?.isForeground || (isContextCurrent() && opts.isForeground()))
    // Keep background data requests working, but evaluate their error toast
    // policy when the request finishes, rather than only when it starts.
    const errorSilence = (silent?: boolean) =>
        opts?.isForeground ? () => Boolean(silent) || !canPresentUi() : silent
    const isIsolatedOverlay = Boolean(opts?.isolatedScope || (opts?.existingScopeRef && scopes.get(extensionId) !== scope))
    const fromGlobalView = Boolean(opts?.fromGlobalView)
    const isRecordingRollback = () => (opts?.rollbackActive ? opts.rollbackActive.value : true)
    const trackDisposer = (fn: () => void, instanceScoped = false): (() => void) => {
        const target = instanceScoped && opts?.instanceDisposers
            ? opts.instanceDisposers
            : (opts?.activationDisposers ?? scope.disposers)
        let done = false
        const wrapped = () => {
            if (done) return
            done = true
            target.delete(wrapped)
            fn()
        }
        target.add(wrapped)
        return wrapped
    }

    const assertActive = () => {
        if (!isContextCurrent() && !scope.disposed) throw new Error('Extension view is no longer current')
        if (scope.disposed) {
            throw new Error(`Extension "${extensionId}" is disabled`)
        }
    }

    // Legacy navigate(path); fillInput(text) pairing is synchronous and local to this context.
    // Explicit targetKey remains supported for asynchronous callers.
    let pendingNavTargetKey: string | null = null
    let pendingNavSeq = 0
    const ctx: ExtensionHostContext = {
        extensionId,
        shared: scope.shared,
        get locale() {
            return useUiSettingsStore().language || 'zh-CN'
        },
        get session() {
            const s = readStateSnapshot()
            return { key: s.sessionKey, agentId: s.agentId }
        },
        api: {
            get: (rawPath, o) => {
                assertActive()
                const path = resolveExtensionApiTarget(extensionId, rawPath).target
                return apiGet(path, errorSilence(o?.silent))
            },
            post: (rawPath, body, o) => {
                assertActive()
                const path = resolveExtensionApiTarget(extensionId, rawPath).target
                return apiPost(path, body, errorSilence(o?.silent))
            },
            put: (rawPath, body, o) => {
                assertActive()
                const path = resolveExtensionApiTarget(extensionId, rawPath).target
                return apiPut(path, body, errorSilence(o?.silent))
            },
            patch: (rawPath, body, o) => {
                assertActive()
                const path = resolveExtensionApiTarget(extensionId, rawPath).target
                return apiPatch(path, body, errorSilence(o?.silent))
            },
            delete: (rawPath, o) => {
                assertActive()
                const path = resolveExtensionApiTarget(extensionId, rawPath).target
                return apiDelete(path, errorSilence(o?.silent))
            },
            ext: (subPath, init) => {
                assertActive()
                const normalizedSub =
                    !subPath || subPath === '/'
                        ? ''
                        : subPath.startsWith('/?')
                            ? subPath.slice(1)
                            : subPath.startsWith('/') || subPath.startsWith('?')
                                ? subPath
                                : `/${subPath}`
                const full = `/api/extensions/${encodeURIComponent(extensionId)}${normalizedSub}`
                const path = resolveExtensionApiTarget(extensionId, full).target
                const method = init?.method ?? 'GET'
                const silent = errorSilence(init?.silent)
                if (method === 'POST') return apiPost(path, init?.body, silent)
                if (method === 'PUT') return apiPut(path, init?.body, silent)
                if (method === 'PATCH') return apiPatch(path, init?.body, silent)
                if (method === 'DELETE') return apiDelete(path, silent)
                return apiGet(path, silent)
            },
            fetch: async (rawPath, init) => {
                assertActive()
                const base = resolveGatewayBaseUrl()
                const { target, isRelative, sameOrigin } = checkResolveExtensionApiPath(extensionId, rawPath, base)
                if (isLocalServerBooting()) await waitForLocalServerReady()
                assertActive()
                const headers = new Headers(init?.headers)
                const token = getAuthToken()
                if (token && !headers.has('Authorization') && sameOrigin) {
                    headers.set('Authorization', `Bearer ${token}`)
                }
                const url = isRelative ? `${base}${target}` : target
                return fetch(url, { ...init, headers })
            },
            resolveMediaUrl: (url) => resolveMediaUrl(url, useUiSettingsStore().apiBaseUrl) ?? url,
            getBaseUrl: () => (useUiSettingsStore().apiBaseUrl?.trim() ?? '').replace(/\/+$/, ''),
        },
        events: {
            on: (eventName, fn, options) => {
                if (scope.disposed) return () => {}
                if (!isExtensionEvent(eventName)) {
                    throw new Error(`Extension "${extensionId}" cannot subscribe to non-extension event "${eventName}"`)
                }
                const releaseSubscription = recordExtensionEventSubscription(extensionId, eventName)
                const unsub = onExtensionEvent(
                    eventName,
                    (data, key) => {
                        if (!scope.disposed) fn(data as any, key)
                    },
                    options,
                )
                return trackDisposer(() => {
                    releaseSubscription()
                    unsub()
                }, true)
            },
            onSessionChange: (fn) => {
                if (scope.disposed) return () => {}
                const chatState = useChatState()
                const stop = watch(
                    () => chatState.sessionKey || undefined,
                    (next) => {
                        if (!scope.disposed) fn(next)
                    },
                )
                return trackDisposer(stop, true)
            },
        },
        state: {
            get: () => readStateSnapshot(),
            onChange: (fn) => {
                if (scope.disposed) return () => {}
                const unsub = subscribeSharedStateChange((snap) => {
                    if (!scope.disposed) fn(snap)
                })
                return trackDisposer(unsub, true)
            },
        },
        env: {
            get: () => readEnvSnapshot(),
            onChange: (fn) => {
                if (scope.disposed) return () => {}
                const unsub = subscribeSharedEnvChange((snap) => {
                    if (!scope.disposed) fn(snap)
                })
                return trackDisposer(unsub, true)
            },
        },
        ui: {
            openSensitiveForm: options => {
                if (opts?.allowSensitiveForm?.() !== true || !opts.instanceDisposers || document.hidden || !isContextCurrent() || !canPresentUi()) return
                const dispose = openSensitiveForm(extensionId, options?.id, scope)
                if (dispose) trackDisposer(dispose, true)
            },
            toast: {
                success: (m, d) => { if (canPresentUi()) useToast().success(m, d) },
                error: (m, d) => { if (canPresentUi()) useToast().error(m, d) },
                warning: (m, d) => { if (canPresentUi()) useToast().warning(m, d) },
                info: (m, d) => { if (canPresentUi()) useToast().info(m, d) },
            },
            confirm: async (o) => {
                if (!canPresentUi()) return false
                return useConfirm().confirm(o.message, o.title, {
                    confirmText: o.confirmText,
                    cancelText: o.cancelText,
                    danger: o.danger,
                })
            },
            navigate: (path) => {
                if (!canPresentUi()) return
                const targetKey = typeof path === 'string'
                    ? resolveChatDraftKeyFromPath(path, useUiSettingsStore().activeGatewayId)
                    : null
                const navSeq = ++pendingNavSeq
                pendingNavTargetKey = targetKey
                queueMicrotask(() => {
                    if (pendingNavSeq === navSeq) pendingNavTargetKey = null
                })
                navigateTo(path)
            },
            attachToSession: (key) => {
                if (!canPresentUi()) return
                attachToSessionIfNeeded(key)
            },
            refreshSessions: async () => {
                if (scope.disposed) return
                await useSessionsState().loadSessions()
            },
            refreshAgents: async () => {
                if (scope.disposed) return
                await useAgentsState().loadAgents()
            },
            openDrawer: (o) => {
                if (!canPresentUi() || !isContextCurrent()) return () => {}
                const settings = useUiSettingsStore()
                const { activeGatewayId, apiBaseUrl, token } = settings
                const entry = {
                    id: o.id,
                    extensionId,
                    title: o.title,
                    width: o.width ?? 'lg',
                    hideHeader: o.hideHeader === true,
                    isCurrent: (): boolean => activeDrawer.value === entry
                        && settings.activeGatewayId === activeGatewayId
                        && settings.apiBaseUrl === apiBaseUrl && settings.token === token,
                    view: o.view,
                    props: o.props ?? {},
                    scopeRef: scope,
                    isolated: isIsolatedOverlay,
                    fromGlobalView,
                }
                activeDrawer.value = entry
                return () => {
                    if (activeDrawer.value === entry) {
                        activeDrawer.value = null
                    }
                }
            },
            openModal: (o) => {
                if (!canPresentUi() || !isContextCurrent()) return () => {}
                const settings = useUiSettingsStore()
                const { activeGatewayId, apiBaseUrl, token } = settings
                const entry = {
                    id: o.id,
                    extensionId,
                    title: o.title,
                    size: o.size ?? 'lg',
                    isCurrent: (): boolean => activeModal.value === entry
                        && settings.activeGatewayId === activeGatewayId
                        && settings.apiBaseUrl === apiBaseUrl && settings.token === token,
                    view: o.view,
                    props: o.props ?? {},
                    scopeRef: scope,
                    isolated: isIsolatedOverlay,
                    fromGlobalView,
                }
                activeModal.value = entry
                return () => {
                    if (activeModal.value === entry) {
                        activeModal.value = null
                    }
                }
            },
            openTraceDrawer: (options) => {
                if (!canPresentUi() || !isContextCurrent()) return () => {}
                const settings = useUiSettingsStore()
                const { activeGatewayId, apiBaseUrl, token } = settings
                const entry = {
                    extensionId,
                    options,
                    isCurrent: (): boolean => activeTraceDrawer.value === entry
                        && settings.activeGatewayId === activeGatewayId
                        && settings.apiBaseUrl === apiBaseUrl && settings.token === token,
                    scopeRef: scope,
                    isolated: isIsolatedOverlay,
                    fromGlobalView,
                }
                activeTraceDrawer.value = entry
                return () => {
                    if (activeTraceDrawer.value === entry) {
                        activeTraceDrawer.value = null
                    }
                }
            },
            openLightbox: (src) => {
                if (!canPresentUi()) return
                useMediaPreview().openLightbox(src)
            },
            openWorkspaceFile: async (path, fileOpts) => {
                const settings = useUiSettingsStore()
                const { activeGatewayId, apiBaseUrl, token } = settings
                const session = readStateSnapshot()
                const isCurrent = () => {
                    const current = readStateSnapshot()
                    return canPresentUi() && isContextCurrent()
                        && settings.activeGatewayId === activeGatewayId && settings.apiBaseUrl === apiBaseUrl && settings.token === token
                        && current.sessionKey === session.sessionKey && current.agentId === session.agentId
                }
                if (!path || !isCurrent()) return false
                const viewer = useWorkspaceViewer()
                if (fileOpts?.preferDiff) return openWorkspacePathWithDiff(path, () => useChatState().agentsSelectedId || '', viewer, isCurrent, id=>useAgentsState().agentsList.find(a=>a.id===id)?.additionalDirectories??[])
                // Preserve viewer navigation history; only discard unsaved edits after confirmation.
                const previous = viewer.current.value
                if (viewer.dirty.value) {
                    const confirm = useConfirm().confirm
                    if (!await confirm((i18n.global as any).t('workspace.unsavedChanges'), (i18n.global as any).t('common.confirm'))) return false
                    if (!isCurrent() || viewer.current.value !== previous) return false
                }
                const additional = matchAdditionalDirectory(path,useAgentsState().agentsList.find(a=>a.id===session.agentId)?.additionalDirectories??[])
                if (additional) viewer.openFile(additional.path,false,additional.directoryId)
                else if (isAbsolutePath(path) || isAssetUrl(path)) viewer.openAbsolute(toSlash(path))
                else viewer.openFile(toSlash(path))
                return true
            },
            openWorkspaceDiff: (o) => {
                if (!canPresentUi()) return
                useWorkspaceViewer().openDiff(o as any)
            },
            openWorkspaceTab: (viewId) => {
                if (!canPresentUi() || isIsolatedOverlay) return
                const trimmed = typeof viewId === 'string' ? viewId.trim() : ''
                if (!trimmed) return
                const chatState = useChatState()
                if (!chatState.agentsSelectedId) return
                if (!getSessionCapabilities(chatState.currentSession).workspace) return
                const sessionOwner = chatState.currentSession?.ownerExtensionId
                const match = getExtensionViewsBySlot('workspace-tab', { sessionOwner, sessionCategory: chatState.currentSession?.sessionCategory }).find(
                    (v) => v.extensionId === extensionId && v.id === trimmed,
                )
                if (!match) return
                const panel = useWorkspacePanel()
                panel.setTab(makeExtensionWorkspaceTabId(extensionId, match.id))
                panel.open()
            },
            openExternalLink: (url) => {
                if (!canPresentUi()) return
                openExternalLink(url)
            },
            writeClipboard: async (text) => {
                if (!canPresentUi()) return false
                try {
                    await writeClipboard(text)
                    return true
                } catch {
                    return false
                }
            },
            readClipboard: async event => {
                const foreground = () => !document.hidden && document.hasFocus() && isContextCurrent() && canPresentUi()
                if (!event?.isTrusted || event.type !== 'click' || event.eventPhase === Event.NONE
                    || !navigator.userActivation?.isActive || !opts?.instanceDisposers
                    || opts.allowClipboardRead?.(event) !== true || !foreground()) throw new Error('Clipboard requires a current user click')
                const settings = useUiSettingsStore()
                const { activeGatewayId, apiBaseUrl, token } = settings
                const text = await readClipboard()
                if (!foreground() || settings.activeGatewayId !== activeGatewayId || settings.apiBaseUrl !== apiBaseUrl || settings.token !== token)
                    throw new Error('Clipboard view is no longer current')
                return text
            },
            renderMarkdown: async (content) => {
                if (scope.disposed) throw new Error("Extension disposed")
                const { renderPortableMarkdown } = await import("../../utils/markdown/portable-markdown")
                if (scope.disposed) throw new Error("Extension disposed")
                return renderPortableMarkdown(content)
            },
            getMarkdownEditorAssets: async () => {
                if (scope.disposed) throw new Error("Extension disposed")
                const { getMarkdownEditorAssets } = await import("../../utils/markdown/editor-loader")
                if (scope.disposed) throw new Error("Extension disposed")
                return getMarkdownEditorAssets()
            },
            bindExclusiveMedia: (el) => {
                if (scope.disposed) return () => {}
                el.setAttribute('data-ext-exclusive-media', '1')
                const unregisterMedia = registerExclusiveChatMedia(el)
                // 穿透 ShadowRoot 查找外层 [data-seed-ext-host]，保证 shadowDom: true 下虚拟列表离屏保活同样生效
                const findExtHost = (node: Node | null): Element | null => {
                    let cur: Node | null = node
                    while (cur) {
                        if (cur instanceof Element) {
                            const hit = cur.closest('[data-seed-ext-host]')
                            if (hit) return hit
                        }
                        const root = cur.getRootNode?.()
                        if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) {
                            cur = root.host
                        } else {
                            break
                        }
                    }
                    return null
                }
                let markedHost: Element | null = null
                const onPlay = () => {
                    if (opts?.isForeground && !canPresentUi()) {
                        el.pause()
                        onStop()
                        return
                    }
                    pauseOtherChatMedia(el)
                    el.setAttribute('data-ext-media-playing', '1')
                    const host = findExtHost(el)
                    if (host) {
                        markedHost = host
                        let activeSet = playingMediaByHost.get(host)
                        if (!activeSet) {
                            activeSet = new Set()
                            playingMediaByHost.set(host, activeSet)
                        }
                        activeSet.add(el)
                        host.setAttribute('data-ext-media-playing', '1')
                    }
                }
                const onStop = () => {
                    el.removeAttribute('data-ext-media-playing')
                    const host = markedHost ?? findExtHost(el)
                    markedHost = null
                    if (host) {
                        const activeSet = playingMediaByHost.get(host)
                        activeSet?.delete(el)
                        if (!activeSet || activeSet.size === 0) {
                            host.removeAttribute('data-ext-media-playing')
                        }
                    }
                }
                el.addEventListener('play', onPlay)
                el.addEventListener('pause', onStop)
                el.addEventListener('ended', onStop)
                el.addEventListener('emptied', onStop)
                el.addEventListener('error', onStop)
                if (!el.paused) onPlay()
                // A retained route can stay mounted after leaving the screen.
                // Stop its active media without affecting any other context.
                const stopForegroundWatch = opts?.isForeground
                    ? watch(canPresentUi, (foreground) => {
                        if (!foreground && !el.paused) {
                            el.pause()
                            onStop()
                        }
                    }, { flush: 'sync' })
                    : undefined
                return trackDisposer(() => {
                    stopForegroundWatch?.()
                    if (opts?.isForeground && !el.paused) el.pause()
                    el.removeEventListener('play', onPlay)
                    el.removeEventListener('pause', onStop)
                    el.removeEventListener('ended', onStop)
                    el.removeEventListener('emptied', onStop)
                    el.removeEventListener('error', onStop)
                    el.removeAttribute('data-ext-exclusive-media')
                    unregisterMedia()
                    onStop()
                }, true)
            },
            takeAudioControl: (onStop) => {
                if (!canPresentUi()) return () => {}
                const stopWrapper = () => {
                    onStop()
                }
                // 同时暂停正在播放的聊天内嵌 <audio>/<video>，避免媒体声回灌麦克风
                pauseOtherChatMedia(null)
                takeAudioControl(`ext:${extensionId}`, stopWrapper)
                // 直接登记在扩展级 scope.disposers（而非单视图 activationDisposers），
                // 确保切会话/重激活视图后调用仍可随扩展卸载正确回收
                let released = false
                const release = () => {
                    if (released) return
                    released = true
                    scope.disposers.delete(release)
                    releaseAudioControl(stopWrapper)
                }
                scope.disposers.add(release)
                return release
            },
            setConnectionTooltipLines: (sessionKey, lines) => {
                if (scope.disposed) return
                const k = `${extensionId}:${sessionKey ?? '*'}`
                if (isRecordingRollback()) opts?.rollbackTooltipKeys?.add(k)
                if (lines.length === 0) delete connectionTooltipLines[k]
                else connectionTooltipLines[k] = [...lines]
            },
            // 只读探测：不 gate scope.disposed（查询无副作用，且 Escape 分层等场景
            // 需要在弹层自身的 scope 存活期之外也能得到准确答案）
            hasHeaderSlot: () => hasHostRouteActionsSlot(),
            hasOpenDialog: () => hasOpenNativeDialog(),
            ...(opts?.closeSelf ? { closeSelf: () => { if (isContextCurrent()) opts.closeSelf?.() } } : {}),
        },
        commands: {
            register: (cmd) => {
                if (scope.disposed) return () => {}
                return trackDisposer(registerExtensionCommand(extensionId, cmd), true)
            },
        },
        input: {
            registerTriggerProvider: (provider) => {
                if (scope.disposed) return () => {}
                return trackDisposer(registerExtensionTriggerProvider(extensionId, provider), true)
            },
            registerPromptOptionsProvider: (provider) => {
                if (scope.disposed) return () => {}
                let set = promptOptionsProviders.get(extensionId)
                if (!set) {
                    set = new Set()
                    promptOptionsProviders.set(extensionId, set)
                }
                set.add(provider)
                return trackDisposer(() => {
                    promptOptionsProviders.get(extensionId)?.delete(provider)
                }, true)
            },
            setGhostSuggestion: (sessionKey, text) => {
                if (scope.disposed) return
                const k = `${extensionId}:${sessionKey ?? '*'}`
                if (isRecordingRollback()) opts?.rollbackGhostKeys?.add(k)
                if (!text) delete ghostSuggestions[k]
                else ghostSuggestions[k] = text
            },
            fillInput: (text, fillOpts) => {
                if (!canPresentUi()) return
                const navTarget = pendingNavTargetKey
                pendingNavTargetKey = null
                pendingNavSeq += 1
                const targetKey = fillOpts?.targetKey !== undefined ? fillOpts.targetKey : navTarget
                useChatInput().fillInput(text, { targetKey })
            },
        },
        mountVue: <P extends Record<string, unknown>>(
            comp: Component,
            container: HTMLElement,
            initialProps: P,
        ) => {
            const handle = mountVueWithHostContext(comp, container, initialProps, ctx)
            const disposeMount = trackDisposer(() => handle.unmount(), true)
            return {
                update: handle.update,
                unmount: disposeMount,
            }
        },
    }

    return ctx
}

/** 执行模块一次性 activate(ctx)（按视图独立记录 effectScope 与 disposers，切 Agent 或失败时精确原子清理）。 */
export function ensureViewActivated(entry: ExtensionUiManifestEntry, mod: ExtensionViewModule): void {
    if (!mod.activate) return
    const scope = getOrCreateScope(entry.extensionId)
    const key = makeActivatedViewKey(entry.id, entry.hash)
    if (scope.activatedKeys.has(key)) return
    const viewDisposers = new Set<() => void>()
    const rollbackActive = { value: true }
    const rollbackGhostKeys = new Set<string>()
    const rollbackTooltipKeys = new Set<string>()
    const detachedEffectScope = effectScope(true)
    const isGlobal = GLOBAL_VIEW_SLOTS.has(entry.slot)
    try {
        const ctx = createHostContext(entry.extensionId, {
            activationDisposers: viewDisposers,
            fromGlobalView: isGlobal,
            rollbackActive,
            rollbackGhostKeys,
            rollbackTooltipKeys,
        })
        const cleanup = detachedEffectScope.run(() => mod.activate!(ctx))
        if (typeof cleanup === 'function') {
            viewDisposers.add(cleanup)
        }
        rollbackActive.value = false
        rollbackGhostKeys.clear()
        rollbackTooltipKeys.clear()
        scope.viewActivations.set(key, {
            viewId: entry.id,
            activeKey: key,
            isGlobal,
            disposers: viewDisposers,
            effectScope: detachedEffectScope,
        })
        scope.activatedKeys.add(key)
    } catch (e) {
        rollbackActive.value = false
        detachedEffectScope.stop()
        for (const fn of [...viewDisposers].reverse()) {
            try {
                fn()
            } catch {
                // ignore rollback error
            }
        }
        viewDisposers.clear()
        for (const k of rollbackGhostKeys) delete ghostSuggestions[k]
        for (const k of rollbackTooltipKeys) delete connectionTooltipLines[k]
        rollbackGhostKeys.clear()
        rollbackTooltipKeys.clear()
        console.error(`[extension-runtime] activate failed (${entry.extensionId}/${entry.id}):`, e)
    }
}

function collectPreloadViews(
    agentViews: readonly ExtensionUiManifestEntry[],
    globalViews: readonly ExtensionUiManifestEntry[],
): ExtensionUiManifestEntry[] {
    return [
        ...selectGlobalManifestSource(agentViews, globalViews).filter(v => GLOBAL_VIEW_SLOTS.has(v.slot)),
        ...agentViews.filter(v => !GLOBAL_VIEW_SLOTS.has(v.slot)),
    ].filter(v => v.mode === 'bundle' && PRELOAD_SLOTS.has(v.slot))
}

function preloadManifestBundles(views: readonly ExtensionUiManifestEntry[], seq: number): void {
    if (views.length === 0) return
    void Promise.allSettled(
        views.map(async (v) => {
            try {
                const mod = await loadExtensionViewModule(v)
                if (seq !== manifestRequestSeq || !isExtensionViewActive(v)) return
                if (!v.shadowDom) {
                    ensureViewStyleInjected(v.extensionId, v.id, mod.__css, null)
                }
                ensureViewActivated(v, mod)
            } catch (err) {
                console.warn(`[extension-runtime] preload failed (${v.extensionId}/${v.id}):`, err)
            }
        }),
    )
}

// Track the global views actually applied, including the agent fallback.
let appliedGlobalViews: readonly ExtensionUiManifestEntry[] = []

function commitManifestDiff(
    nextViews: ExtensionUiManifestEntry[],
    nextGlobalViews: ExtensionUiManifestEntry[],
    opts?: { bumpVersionEvenIfUnchanged?: boolean },
): { changed: boolean; detachedScopes: ExtensionDisposableScope[] } {
    const agentChanged = !areManifestViewsEqual(manifestViews.value, nextViews)
    const globalChanged = !areManifestViewsEqual(globalManifestViews.value, nextGlobalViews)
    const effectiveGlobalViews = selectGlobalManifestSource(nextViews, nextGlobalViews)
        .filter(v => GLOBAL_VIEW_SLOTS.has(v.slot))
    const effectiveGlobalChanged = !areManifestViewsEqual(appliedGlobalViews, effectiveGlobalViews)
    if (!agentChanged && !globalChanged && !effectiveGlobalChanged) {
        if (opts?.bumpVersionEvenIfUnchanged) {
            manifestVersion.value += 1
        }
        return { changed: false, detachedScopes: [] }
    }

    // 区分全局槽位与 Agent 级槽位变更：
    // 切到禁用了某扩展的 Agent 时，若该扩展的全局槽位（如 sidebar-page / extension-panel）仍全局启用且未变更，
    // 仅清理其 Agent 级注册副作用与失效的聊天槽位激活键，绝不误杀整扩展作用域导致正在编辑的全局页与弹层被销毁。
    const prevAgentMap = new Map<string, string>()
    for (const v of manifestViews.value) {
        if (!GLOBAL_VIEW_SLOTS.has(v.slot)) {
            prevAgentMap.set(`${v.extensionId}\0${v.id}`, v.hash ?? '')
        }
    }
    const nextAgentMap = new Map<string, string>()
    for (const v of nextViews) {
        if (!GLOBAL_VIEW_SLOTS.has(v.slot)) {
            nextAgentMap.set(`${v.extensionId}\0${v.id}`, v.hash ?? '')
        }
    }
    const prevGlobalMap = new Map<string, string>()
    for (const v of appliedGlobalViews) {
        if (GLOBAL_VIEW_SLOTS.has(v.slot)) {
            prevGlobalMap.set(`${v.extensionId}\0${v.id}`, v.hash ?? '')
        }
    }
    const nextGlobalMap = new Map<string, string>()
    const nextGlobalExts = new Set<string>()
    for (const v of effectiveGlobalViews) {
        if (GLOBAL_VIEW_SLOTS.has(v.slot)) {
            nextGlobalMap.set(`${v.extensionId}\0${v.id}`, v.hash ?? '')
            nextGlobalExts.add(v.extensionId)
        }
    }
    const nextExtIds = new Set<string>([
        ...nextViews.filter(v => !GLOBAL_VIEW_SLOTS.has(v.slot)).map(v => v.extensionId),
        ...nextGlobalExts,
    ])

    const extsToDispose = new Set<string>()
    const extsToClearAgentEffects = new Set<string>()
    for (const extId of scopes.keys()) {
        if (!nextExtIds.has(extId)) extsToDispose.add(extId)
    }
    // 全局视图消失或 hash 变更 → 整扩展回收
    for (const [k, prevHash] of prevGlobalMap.entries()) {
        const nextHash = nextGlobalMap.get(k)
        if (nextHash === undefined || nextHash !== prevHash) {
            extsToDispose.add(k.split('\0')[0])
        }
    }
    // Agent 视图 hash 变更（热更新）或无活跃全局视图时视图消失 → 整扩展回收；
    // 若仍有活跃且未变的全局视图，仅清理 Agent 级副作用（命令/补全/提示等）并移除失效激活键，保住全局页与弹层。
    for (const [k, prevHash] of prevAgentMap.entries()) {
        const extId = k.split('\0')[0]
        const nextHash = nextAgentMap.get(k)
        if (nextHash !== undefined && nextHash !== prevHash) {
            extsToDispose.add(extId)
        } else if (nextHash === undefined) {
            if (nextGlobalExts.has(extId)) {
                extsToClearAgentEffects.add(extId)
            } else {
                extsToDispose.add(extId)
            }
        }
    }

    // 先摘离旧作用域引用、逐出旧模块缓存并同步推进 scopeEpochs，再更新响应式清单让 Vue 在单次 flush 内完成卸载与新挂载，
    // 待 nextTick 卸载完成后再销毁旧样式与 disposers，消除“先删样式/标 disposed 再卸载”的闪烁与热更新二次重挂。
    const detachedScopes: ExtensionDisposableScope[] = []
    for (const extId of extsToDispose) {
        const oldScope = scopes.get(extId)
        if (oldScope) {
            scopes.delete(extId)
            detachedScopes.push(oldScope)
            bumpExtensionScopeEpoch(extId)
        }
        clearExtensionRegistrySideEffects(extId)
        const keepHashes = new Set<string>()
        for (const v of nextViews) {
            if (!GLOBAL_VIEW_SLOTS.has(v.slot) && v.extensionId === extId && v.hash) keepHashes.add(v.hash)
        }
        for (const v of effectiveGlobalViews) {
            if (v.extensionId === extId && v.hash) keepHashes.add(v.hash)
        }
        evictExtensionModuleCache(extId, keepHashes.size > 0 ? { keepHashes } : undefined)
    }
    for (const extId of extsToClearAgentEffects) {
        if (extsToDispose.has(extId)) continue
        clearExtensionRegistrySideEffects(extId, { preserveGlobalOverlays: true })
        const scope = scopes.get(extId)
        if (scope) {
            for (const [activeKey, act] of [...scope.viewActivations.entries()]) {
                if (!nextGlobalMap.has(`${extId}\0${act.viewId}`) && !nextAgentMap.has(`${extId}\0${act.viewId}`)) {
                    disposeActivationRecord(act, extId)
                    scope.viewActivations.delete(activeKey)
                    scope.activatedKeys.delete(activeKey)
                }
            }
            for (const activeKey of [...scope.activatedKeys]) {
                const viewId = extractViewIdFromActivatedKey(activeKey)
                if (!nextGlobalMap.has(`${extId}\0${viewId}`) && !nextAgentMap.has(`${extId}\0${viewId}`)) {
                    scope.activatedKeys.delete(activeKey)
                }
            }
        }
    }

    if (agentChanged) {
        manifestViews.value = nextViews
    }
    if (globalChanged) {
        globalManifestViews.value = nextGlobalViews
    }
    appliedGlobalViews = effectiveGlobalViews
    if (globalChanged || effectiveGlobalChanged || opts?.bumpVersionEvenIfUnchanged) {
        manifestVersion.value += 1
    }

    return { changed: true, detachedScopes }
}

async function teardownDetachedScopes(detachedScopes: ExtensionDisposableScope[]): Promise<void> {
    if (detachedScopes.length === 0) return
    await nextTick()
    for (const oldScope of detachedScopes) {
        teardownScopeInstance(oldScope)
    }
}

/** 原子重置扩展清单与运行时作用域（用于本地服务启动失败等终止路径）。 */
export function resetExtensionUiManifestState(opts?: { error?: string; markLoaded?: boolean }): void {
    manifestRequestSeq += 1
    inflightManifestRefresh = null
    pendingFollowUpRefresh = null
    manifestRefreshing.value = false
    const allExtIds = new Set<string>([
        ...scopes.keys(),
        ...manifestViews.value.map((v) => v.extensionId),
        ...globalManifestViews.value.map((v) => v.extensionId),
    ])
    for (const extId of allExtIds) {
        const oldScope = scopes.get(extId)
        if (oldScope) {
            scopes.delete(extId)
            teardownScopeInstance(oldScope)
            bumpExtensionScopeEpoch(extId)
        }
        clearExtensionRegistrySideEffects(extId)
        evictExtensionModuleCache(extId, { includeMemory: true })
    }
    shadowStyleSheetCache.clear()
    useSessionsState().clearDetachedSessions()
    manifestViews.value = []
    globalManifestViews.value = []
    appliedGlobalViews = []
    globalManifestLoaded.value = false
    globalManifestHydrated.value = false
    lastNetworkVerifiedAgentId = undefined
    lastHydratedAgentId = undefined
    pendingForceGlobal = false
    pendingNotifyOtherAgents = false
    manifestVersion.value += 1
    if (opts?.error !== undefined) {
        manifestError.value = opts.error
    }
    if (opts?.markLoaded) {
        manifestLoaded.value = true
    }
}

/** 从浏览器持久化缓存同步预水合扩展清单（0ms 渲染，并利用 IndexedDB 预加载已缓存 .mjs）。 */
export function hydrateExtensionUiManifestFromCache(
    agentId?: string,
    opts?: { globalOnly?: boolean },
): boolean {
    const currentGatewayKey = resolveGatewayCacheKey()
    const globalOnly = Boolean(opts?.globalOnly)
    const { global: cachedGlobal, agent: cachedAgent } = readCachedManifestPair(
        currentGatewayKey,
        globalOnly ? undefined : agentId,
        HOST_EXTENSION_UI_SDK_VERSION,
    )
    if (!cachedGlobal && !cachedAgent) return false

    if (cachedGlobal) {
        globalManifestHydrated.value = true
    }

    const nextGlobalViews = cachedGlobal ? cachedGlobal.views : globalManifestViews.value
    const nextViews = globalOnly
        ? manifestViews.value
        : agentId
            ? (cachedAgent ? cachedAgent.views : manifestViews.value)
            : (cachedGlobal ? cachedGlobal.views : manifestViews.value)

    const { detachedScopes } = commitManifestDiff(nextViews, nextGlobalViews)
    lastGatewayKey = currentGatewayKey
    if (!globalOnly) {
        lastRequestedAgentId = agentId
        if (agentId && cachedAgent) {
            lastHydratedAgentId = agentId
        } else if (!agentId && cachedGlobal) {
            lastHydratedAgentId = undefined
        }
    }
    if (detachedScopes.length > 0) {
        void teardownDetachedScopes(detachedScopes)
    }
    if (globalOnly) {
        preloadManifestBundles(collectPreloadViews([], globalManifestViews.value), manifestRequestSeq)
    } else {
        preloadManifestBundles(collectPreloadViews(manifestViews.value, globalManifestViews.value), manifestRequestSeq)
    }
    return true
}

/** 拉取/刷新 ui-manifest，并处理切网关 / 禁用 / 视图变更清理与聊天页高频插槽预加载。 */
export async function refreshExtensionUiManifest(
    agentId?: string,
    opts?: { forceGlobal?: boolean; notifyOtherAgents?: boolean },
): Promise<void> {
    if (opts?.forceGlobal) pendingForceGlobal = true
    if (opts?.notifyOtherAgents) pendingNotifyOtherAgents = true
    const currentGatewayKey = resolveGatewayCacheKey()
    const refreshKey = `${currentGatewayKey}\0${agentId ?? ''}\0${pendingForceGlobal ? 1 : 0}\0${pendingNotifyOtherAgents ? 1 : 0}`
    if (inflightManifestRefresh && inflightManifestRefresh.key === refreshKey) {
        if (opts?.forceGlobal || opts?.notifyOtherAgents) {
            // 有在途同键刷新时若新到达热更新/强刷请求（如扩展 A 启停未完紧接扩展 B 启停触发 extensions_ui_changed），
            // 记录 trailing-edge 补刷一次而不是静默丢弃，确保 B 的 UI 清单绝不漏刷。
            const prev = takePendingFollowUpRefresh()
            pendingFollowUpRefresh = {
                agentId,
                forceGlobal: Boolean(prev?.forceGlobal || opts?.forceGlobal),
                notifyOtherAgents: Boolean(prev?.notifyOtherAgents || opts?.notifyOtherAgents),
            }
        }
        return inflightManifestRefresh.promise
    }
    // 未命中同键合并、即将开启新 task：若存在旧 agent 残留的 pendingFollowUpRefresh，
    // 将其 forceGlobal/notifyOtherAgents 标记合入本次新请求后清空，防止后续 task 结束时把界面回滚到旧 agent。
    const stale = takePendingFollowUpRefresh()
    if (stale?.forceGlobal) pendingForceGlobal = true
    if (stale?.notifyOtherAgents) pendingNotifyOtherAgents = true
    const taskRefreshKey = `${currentGatewayKey}\0${agentId ?? ''}\0${pendingForceGlobal ? 1 : 0}\0${pendingNotifyOtherAgents ? 1 : 0}`
    const seq = ++manifestRequestSeq
    manifestRefreshing.value = true
    lastRequestedAgentId = agentId
    // 先占槽再启动任务：finally 按槽位对象身份清槽——不在初始化器内引用 task（TS2454 / TDZ），
    // 且任务在首个 await 前同步抛错完成时槽位也能被正确释放，不会残留已落定的 Promise。
    // 占位 Promise 仅在 IIFE 同步段（首 await 之前，期间不会重入本函数）可见，随后即被真实任务 Promise 替换。
    const slot: InflightManifestRefresh = { key: taskRefreshKey, promise: Promise.resolve() }
    inflightManifestRefresh = slot
    slot.promise = (async () => {
    try {
        const gatewayChanged = lastGatewayKey !== null && lastGatewayKey !== currentGatewayKey
        if (gatewayChanged) {
            // 同步更新网关键防止并发刷新重复触发网关清理
            lastGatewayKey = currentGatewayKey
            globalManifestLoaded.value = false
            globalManifestHydrated.value = false
            manifestLoaded.value = false
            lastNetworkVerifiedAgentId = undefined
            lastHydratedAgentId = undefined
            seenInitialHelloOk = false
            pendingForceGlobal = true
            clearWorkspacePathCaches()
            clearExtensionEventCache()
            useSessionsState().clearDetachedSessions()
            // 切换网关时立即清空旧网关视图与作用域，避免新网关请求失败时旧网关扩展残留运行
            const staleExts = new Set<string>([
                ...scopes.keys(),
                ...manifestViews.value.map((v) => v.extensionId),
                ...globalManifestViews.value.map((v) => v.extensionId),
            ])
            const detachedOnSwitch: ExtensionDisposableScope[] = []
            for (const extId of staleExts) {
                const oldScope = scopes.get(extId)
                if (oldScope) {
                    scopes.delete(extId)
                    detachedOnSwitch.push(oldScope)
                }
                clearExtensionRegistrySideEffects(extId)
                evictExtensionModuleCache(extId, { includeMemory: true })
            }
            shadowStyleSheetCache.clear()
            manifestViews.value = []
            globalManifestViews.value = []
            appliedGlobalViews = []
            manifestVersion.value += 1
            if (detachedOnSwitch.length > 0) {
                await nextTick()
                for (const oldScope of detachedOnSwitch) {
                    teardownScopeInstance(oldScope)
                }
            }
            gatewayEpoch.value += 1
            if (seq !== manifestRequestSeq) return
            hydrateExtensionUiManifestFromCache(agentId)
        } else if (shouldHydrateAgentOnSwitch(agentId, lastHydratedAgentId)) {
            const cachedForAgent = readCachedManifest(currentGatewayKey, agentId, HOST_EXTENSION_UI_SDK_VERSION)
            if (cachedForAgent) {
                const { detachedScopes } = commitManifestDiff(cachedForAgent.views, globalManifestViews.value)
                lastHydratedAgentId = agentId
                if (detachedScopes.length > 0) {
                    void teardownDetachedScopes(detachedScopes)
                }
                preloadManifestBundles(collectPreloadViews(cachedForAgent.views, globalManifestViews.value), seq)
            }
        }
        const shouldFetchGlobal = pendingForceGlobal || !globalManifestLoaded.value || gatewayChanged || !agentId
        const shouldNotifyOtherAgents = pendingNotifyOtherAgents
        const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''
        let globalFetchError: unknown = null
        const [res, globalRes] = await Promise.all([
            apiGet<ExtensionUiManifestResponse>(`/api/extensions/ui-manifest${query}`, true),
            shouldFetchGlobal && agentId
                ? apiGet<ExtensionUiManifestResponse>('/api/extensions/ui-manifest', true).catch((err) => {
                    globalFetchError = err
                    return null
                })
                : Promise.resolve(null),
        ])
        if (seq !== manifestRequestSeq) return

        if (shouldFetchGlobal && agentId && globalFetchError) {
            if (globalFetchError instanceof ApiError && (globalFetchError.code === 401 || globalFetchError.code === 403)) {
                throw globalFetchError
            }
        }

        const agentCheck = validateManifestSdkVersion(
            res,
            HOST_EXTENSION_UI_SDK_VERSION,
            agentId ? `agent:${agentId}` : 'global',
        )
        const globalCheck = shouldFetchGlobal && agentId && !globalFetchError
            ? validateManifestSdkVersion(globalRes, HOST_EXTENSION_UI_SDK_VERSION, 'global')
            : null

        if (!agentCheck.ok || (globalCheck && !globalCheck.ok)) {
            const mismatchErrors: string[] = []
            let nextErrViews = manifestViews.value
            let nextErrGlobalViews = globalManifestViews.value

            if (!agentCheck.ok) {
                console.warn(`[extension-runtime] ${agentCheck.errorMessage}`)
                mismatchErrors.push(agentCheck.errorMessage)
                deleteGatewayManifests(currentGatewayKey)
                nextErrViews = []
                nextErrGlobalViews = []
                globalManifestLoaded.value = false
                globalManifestHydrated.value = false
                pendingForceGlobal = true
                lastHydratedAgentId = undefined
                lastNetworkVerifiedAgentId = undefined
            } else if (agentId) {
                nextErrViews = agentCheck.views
                writeCachedManifest(currentGatewayKey, agentId, agentCheck.sdkVersion, agentCheck.views)
                lastGatewayKey = currentGatewayKey
                lastNetworkVerifiedAgentId = agentId
                lastHydratedAgentId = agentId
            }

            if (globalCheck && !globalCheck.ok) {
                console.warn(`[extension-runtime] ${globalCheck.errorMessage}`)
                mismatchErrors.push(globalCheck.errorMessage)
                deleteCachedManifest(currentGatewayKey, undefined)
                nextErrGlobalViews = []
                globalManifestLoaded.value = false
                globalManifestHydrated.value = false
                pendingForceGlobal = true
            }

            manifestError.value = mismatchErrors.join('; ')
            const { detachedScopes } = commitManifestDiff(nextErrViews, nextErrGlobalViews, {
                bumpVersionEvenIfUnchanged: shouldNotifyOtherAgents,
            })
            if (shouldNotifyOtherAgents) {
                pendingNotifyOtherAgents = false
            }
            if (detachedScopes.length > 0) {
                await teardownDetachedScopes(detachedScopes)
                if (seq !== manifestRequestSeq) return
            }
            return
        }

        const nextViews = agentCheck.views
        const nextGlobalViews = !agentId
            ? nextViews
            : globalCheck
                ? globalCheck.views
                : globalManifestViews.value

        if (agentId && globalCheck) {
            writeCachedManifestPair(currentGatewayKey, {
                agent: { agentId, sdkVersion: agentCheck.sdkVersion, views: nextViews },
                global: { sdkVersion: globalCheck.sdkVersion, views: nextGlobalViews },
            })
        } else {
            writeCachedManifest(currentGatewayKey, agentId, agentCheck.sdkVersion, nextViews)
        }

        if (shouldFetchGlobal && agentId && globalFetchError && !globalManifestLoaded.value) {
            manifestError.value = globalFetchError instanceof Error ? globalFetchError.message : String(globalFetchError)
        } else {
            manifestError.value = null
        }
        if (shouldFetchGlobal && !globalFetchError) {
            pendingForceGlobal = false
        } else if (shouldFetchGlobal && globalFetchError) {
            console.warn('[extension-runtime] global ui-manifest refresh failed; keeping pendingForceGlobal:', globalFetchError)
        }

        lastGatewayKey = currentGatewayKey
        lastNetworkVerifiedAgentId = agentId
        lastHydratedAgentId = agentId
        if (!agentId || globalCheck) {
            globalManifestLoaded.value = true
            globalManifestHydrated.value = false
        }

        if (shouldNotifyOtherAgents && (!shouldFetchGlobal || !globalFetchError)) {
            deleteOtherAgentManifests(currentGatewayKey, agentId)
        }

        const { detachedScopes } = commitManifestDiff(nextViews, nextGlobalViews, {
            bumpVersionEvenIfUnchanged: shouldNotifyOtherAgents,
        })
        if (shouldNotifyOtherAgents) {
            pendingNotifyOtherAgents = false
        }

        if (detachedScopes.length > 0) {
            await teardownDetachedScopes(detachedScopes)
            if (seq !== manifestRequestSeq) return
        }

        // 异步清理 IndexedDB：仅在刷新全量全局清单成功时裁剪已移除槽位，切 Agent 不误逐出其他 Agent 的缓存；
        // unionForPrune 始终包含全局与当前 Agent 活跃视图，保护活跃全局视图不被全库 LRU 误淘汰
        const pruneMissingSlots = Boolean(shouldFetchGlobal && !globalFetchError)
        const unionForPrune = [...nextGlobalViews, ...nextViews]
        void pruneStaleGatewayBundles(unionForPrune, { pruneMissingSlots })

        // 清单提交后在后台并行预加载高频插槽（含全局 PRELOAD_SLOTS 如 gateway-menu）+ headless 扩展，不阻塞调用方建立 WS 对账连接
        preloadManifestBundles(collectPreloadViews(nextViews, nextGlobalViews), seq)
    } catch (e) {
        if (seq !== manifestRequestSeq) return
        manifestError.value = e instanceof Error ? e.message : String(e)
        const statusCode = e instanceof ApiError ? e.code : undefined
        const errAction = resolveManifestErrorAction({
            statusCode,
            agentId,
            lastNetworkVerifiedAgentId,
            lastHydratedAgentId,
        })
        if (errAction.deleteAgentCache && agentId) {
            deleteCachedManifest(currentGatewayKey, agentId)
        }
        if (errAction.clearGlobal) {
            deleteGatewayManifests(currentGatewayKey)
        }
        // 切换 Agent 或鉴权失败时 fail-closed：经 commitManifestDiff + teardownDetachedScopes
        // 完整回收旧作用域与 activatedKeys，保证恢复后命令/补全器可重新 activate()。
        if (errAction.clearAgent || errAction.clearGlobal) {
            const nextErrViews = errAction.clearAgent ? [] : manifestViews.value
            const nextErrGlobalViews = errAction.clearGlobal ? [] : globalManifestViews.value
            if (errAction.clearGlobal) {
                globalManifestLoaded.value = false
                globalManifestHydrated.value = false
            }
            const { detachedScopes } = commitManifestDiff(nextErrViews, nextErrGlobalViews)
            if (errAction.clearAgent) {
                lastHydratedAgentId = undefined
                lastNetworkVerifiedAgentId = undefined
            }
            if (detachedScopes.length > 0) {
                void teardownDetachedScopes(detachedScopes)
            }
        }
        console.warn('[extension-runtime] failed to load ui-manifest:', e)
    } finally {
        if (seq === manifestRequestSeq) {
            manifestRefreshing.value = false
            if (!manifestLoaded.value) {
                manifestLoaded.value = true
            }
        }
        if (inflightManifestRefresh === slot) {
            inflightManifestRefresh = null
        }
        // 仅当本任务仍是最新任务时才消费补刷请求；若已有更新任务在途，补刷归属其 finally 消费，不得被旧任务抢走。
        if (seq === manifestRequestSeq) {
            const followUp = takePendingFollowUpRefresh()
            if (followUp) {
                await refreshExtensionUiManifest(followUp.agentId, {
                    forceGlobal: followUp.forceGlobal,
                    notifyOtherAgents: followUp.notifyOtherAgents,
                })
            }
        }
    }
    })()
    return slot.promise
}

/** 扩展 UI 清单变更计数：每次刷新或收到 extensions_ui_changed 时递增，供按 agent 独立拉取清单的页面联动刷新。 */
export const manifestVersion = ref(0)

/** 同步读取指定 agentId 的本地缓存扩展视图清单（供智能体详情页切换 Agent 时零闪烁预填）。 */
export function readCachedExtensionViewsForAgent(
    agentId: string,
    slot?: ExtensionViewSlot,
): ExtensionUiManifestEntry[] {
    const cached = readCachedManifest(resolveGatewayCacheKey(), agentId || undefined, HOST_EXTENSION_UI_SDK_VERSION)
    if (!cached) return []
    return slot ? cached.views.filter((v) => v.slot === slot) : cached.views
}

/** 按指定 agentId 独立查询扩展视图清单（不改写全局聊天 agent 视图缓存，供智能体详情页 agent-tab 使用）。 */
export async function fetchExtensionViewsForAgent(
    agentId: string,
    slot?: ExtensionViewSlot,
): Promise<ExtensionUiManifestEntry[]> {
    const gatewayKey = resolveGatewayCacheKey()
    const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''
    const res = await apiGet<ExtensionUiManifestResponse>(`/api/extensions/ui-manifest${query}`, true)
    const check = validateManifestSdkVersion(
        res,
        HOST_EXTENSION_UI_SDK_VERSION,
        agentId ? `agent:${agentId}` : 'global',
    )
    if (!check.ok) {
        console.warn(`[extension-runtime] ${check.errorMessage}`)
        deleteCachedManifest(gatewayKey, agentId || undefined)
        throw new Error(check.errorMessage)
    }
    const views = check.views
    writeCachedManifest(gatewayKey, agentId || undefined, check.sdkVersion, views)
    return slot ? views.filter((v) => v.slot === slot) : views
}

/** 清空全部扩展本地缓存（manifest + IndexedDB bundle + workspace 路径缓存 + 扩展事件重放缓存），供登出/清数据调用。 */
export async function clearAllExtensionCaches(): Promise<void> {
    clearAllCachedManifests()
    clearWorkspacePathCaches()
    clearExtensionEventCache()
    await clearAllBundleCache()
}

/** 触发 create-action 类型视图的点击逻辑（按需加载 bundle 后调用 open(ctx) 或打开 modal）。 */
export async function invokeCreateActionView(entry: ExtensionUiManifestEntry): Promise<void> {
    if (!isExtensionViewActive(entry)) return
    const mod = getLoadedViewModule(entry) ?? (await loadExtensionViewModule(entry))
    if (!isExtensionViewActive(entry)) return
    if (!entry.shadowDom) {
        ensureViewStyleInjected(entry.extensionId, entry.id, mod.__css, null)
    }
    ensureViewActivated(entry, mod)
    const ctx = createHostContext(entry.extensionId, {
        fromGlobalView: GLOBAL_VIEW_SLOTS.has(entry.slot),
    })
    if (mod.open) {
        await mod.open(ctx)
    } else if (mod.mount) {
        const title = resolveLocalizedLabel(entry.label, readEnvSnapshot().locale, entry.extensionName)
        ctx.ui.openModal({
            id: entry.id,
            title,
            size: entry.modalSize ?? 'xl',
            view: mod,
        })
    }
}

// ── 全局 WS 监听：扩展热启停实时同步 + WS 重连后对账 ui-manifest ───────────
onServerMessage((msg: any) => {
    if (msg?.type === 'event' && msg.event === 'extensions_ui_changed') {
        const payload = msg.payload
        if (!payload || typeof payload !== 'object') return
        const extId = typeof payload.extensionId === 'string' && payload.extensionId ? payload.extensionId : undefined
        const action = typeof payload.action === 'string' ? payload.action : undefined
        const evAgentId = typeof payload.agentId === 'string' && payload.agentId ? payload.agentId : undefined
        if (extId && action === 'uninstalled') {
            evictExtensionModuleCache(extId, { includeMemory: true })
            if (!evAgentId) {
                clearExtensionEventsForExtension(extId, { dropSubscriptions: true })
            }
        }
        const cmdState = useCommandState()
        let manifestRefreshPromise: Promise<void> | null = null
        if (evAgentId) {
            deleteCachedManifest(resolveGatewayCacheKey(), evAgentId)
            cmdState.invalidateAgent(evAgentId)
            if (cmdState.currentAgentId.value === evAgentId) {
                void cmdState.forceReload({ silent: true, preserveCurrentAgent: true })
            }
            if (lastRequestedAgentId === evAgentId) {
                manifestRefreshPromise = refreshExtensionUiManifest(evAgentId)
            } else {
                manifestVersion.value += 1
            }
        } else {
            cmdState.clearAllLoaded()
            void cmdState.forceReload({ silent: true, preserveCurrentAgent: true })
            manifestRefreshPromise = refreshExtensionUiManifest(lastRequestedAgentId, {
                forceGlobal: true,
                notifyOtherAgents: true,
            })
        }
        void (async () => {
            if (manifestRefreshPromise) {
                await manifestRefreshPromise
            }
            if (extId && !evAgentId && (action === 'disabled' || action === 'updated')) {
                clearExtensionEventsForExtension(extId, { dropSubscriptions: false })
            }
            const sessionsState = useSessionsState()
            void sessionsState.loadSessions({ silent: true }).catch(() => {})
            for (const view of getExtensionViewsBySlot('sidebar-session-bucket')) {
                if (view.mode !== 'declarative' || !view.endpoint) continue
                const bucketKey = `ext:${view.extensionId}:${view.id}`
                const loaded = sessionsState.extensionBuckets[bucketKey]
                if (!loaded) continue
                void sessionsState.loadExtensionBucketSessions(
                    bucketKey,
                    view.endpoint,
                    loaded.page ?? 1,
                    loaded.pageSize ?? 50,
                    { silent: true },
                )
            }
            const key = useChatState().sessionKey
            if (!key) return
            const inSessions = Boolean(sessionsState.sessionsResult?.sessions?.some((s) => s.id === key))
            const inBuckets = Object.values(sessionsState.extensionBuckets).some((b) =>
                Boolean(b?.sessions?.some((s) => s.id === key)),
            )
            if (!inSessions && !inBuckets) {
                void sessionsState.refreshSessionInfoInPlace(key)
            }
        })()
    } else if (msg?.type === 'event' && msg.event === 'hello_ok') {
        if (!seenInitialHelloOk) {
            seenInitialHelloOk = true
            if (!manifestError.value && (globalManifestLoaded.value || manifestRefreshing.value)) return
        }
        if (manifestLoaded.value || manifestError.value) {
            // 首拉失败恢复或断线重连握手后刷新清单以收敛最新扩展面
            void refreshExtensionUiManifest(lastRequestedAgentId, { forceGlobal: true, notifyOtherAgents: true })
        }
    }
})
