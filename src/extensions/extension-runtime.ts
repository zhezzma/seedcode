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
import { effectScope, nextTick, reactive, ref, watch, type Component } from 'vue'
import router from '../router'
import { apiDelete, apiGet, apiPatch, apiPost, apiPut, getApiUrl, getAuthToken } from '../composables/api-client'
import { onExtensionEvent } from '../composables/extension-events'
import { onServerMessage } from '../composables/notify-server-connection'
import { attachToSessionIfNeeded, useChatState } from '../composables/useChatState'
import { useSessionsState } from '../composables/useSessionsState'
import { useAgentsState } from '../composables/useAgentsState'
import { useModelsState } from '../composables/useModelsState'
import { useUiSettingsStore } from '../stores/setting'
import { useToast } from '../composables/useToast'
import { useConfirm } from '../composables/useConfirm'
import { useMediaPreview } from '../composables/useMediaPreview'
import { useWorkspaceViewer } from '../composables/useWorkspaceViewer'
import { fetchRepos, fetchStatus, fetchTree } from '../composables/workspace-api'
import {
    findRepoFor,
    isAbsolutePath,
    isAssetUrl,
    joinPath,
    pickDiffMode,
    toRepoRelative,
    toSlash,
    toWorkspaceRelative,
} from '../utils/tool-file-paths'
import { useChatInput } from '../composables/useChatInput'
import { localServer, isLocalServerBooting, waitForLocalServerReady } from '../composables/local-server'
import { resolveMediaUrl } from '../utils/media-url'
import { openExternalLink } from '../utils/external-link'
import { writeClipboard } from '../utils/clipboard'
import { pauseOtherChatMedia, registerExclusiveChatMedia } from '../utils/chat-media'
import { isTauri } from '../composables/notify-server-connection'
import {
    evictExtensionModuleCache,
    getLoadedViewModule,
    loadExtensionViewModule,
    pruneStaleGatewayBundles,
    resolveGatewayCacheKey,
} from './bundle-cache'
import { mountVueWithHostContext } from './shared-runtime'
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
    globalManifestLoaded,
    globalManifestViews,
    isExtensionViewActive,
    manifestLoaded,
    manifestViews,
    promptOptionsProviders,
    registeredExtensionCommands,
    registeredTriggerProviders,
} from './extension-registry'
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
} from './types'

const PRELOAD_SLOTS = new Set<ExtensionViewSlot>([
    'chat-dock',
    'chat-header-action',
    'chat-input-action',
    'tool-card',
    'message-block',
    'headless',
])

const HOST_EXTENSION_UI_SDK_VERSION = 1

interface ExtensionDisposableScope {
    extensionId: string
    disposed: boolean
    activatedKeys: Set<string>
    disposers: Set<() => void>
    styleEls: Map<string, HTMLStyleElement>
    shared: Map<string, unknown>
}

let manifestRequestSeq = 0
let lastLoadedAgentId: string | undefined
let lastGatewayKey: string | null = null

/** 最近一次 ui-manifest 拉取错误（非空时路由宿主展示重试页而非误跳转首页）。 */
export const manifestError = ref<string | null>(null)
/** 按扩展隔离的作用域回收代数：仅递增被回收的 extensionId，避免单扩展热启停引发全应用无关扩展卸载重建。 */
export const scopeEpochs = reactive<Record<string, number>>({})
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

function isSameGatewayOrigin(url: string): boolean {
    try {
        const fallbackOrigin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost'
        const base = (useUiSettingsStore().apiBaseUrl?.trim() ?? '').replace(/\/+$/, '')
        const gatewayOrigin = new URL(base || fallbackOrigin, fallbackOrigin).origin
        const targetOrigin = new URL(url, gatewayOrigin).origin
        return targetOrigin === gatewayOrigin
    } catch {
        return false
    }
}

/** 边界守卫：经 URL 规范化（消解 .. / // / 相对路径）后禁止任意扩展通过 ctx.api.* 跨界请求其他扩展专属路由（/api/extensions/<otherId>/*），放行全局目录 /api/extensions 与自身路由。 */
function assertExtensionApiPathAllowed(extensionId: string, rawPath: string): void {
    const fallbackOrigin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost'
    const base = (useUiSettingsStore().apiBaseUrl?.trim() ?? '').replace(/\/+$/, '')
    let gatewayOrigin = fallbackOrigin
    try {
        gatewayOrigin = new URL(base || fallbackOrigin, fallbackOrigin).origin
    } catch {
        gatewayOrigin = fallbackOrigin
    }
    const isAbsolute = rawPath.startsWith('http://') || rawPath.startsWith('https://') || rawPath.startsWith('//')
    if (isAbsolute && !isSameGatewayOrigin(rawPath)) return
    let pathname = rawPath
    try {
        const normalizedInput = isAbsolute ? rawPath : (rawPath.startsWith('/') ? rawPath : `/${rawPath}`)
        pathname = new URL(normalizedInput, gatewayOrigin).pathname
    } catch {
        throw new Error(`Extension "${extensionId}" provided an invalid API path`)
    }
    const collapsed = pathname.replace(/\/{2,}/g, '/')
    const match = /^\/api\/extensions\/([^/]+)(?:\/|$)/i.exec(collapsed)
    if (!match?.[1]) return
    let targetSeg = match[1]
    try {
        targetSeg = decodeURIComponent(targetSeg)
    } catch {
        // 保持原始段名校验
    }
    const targetNorm = targetSeg.trim().toLowerCase()
    const selfNorm = extensionId.trim().toLowerCase()
    if (targetNorm && targetNorm !== selfNorm && targetNorm !== 'ui-manifest') {
        throw new Error(`Extension "${extensionId}" is not allowed to call another extension's API ("${targetSeg}")`)
    }
}

function teardownScopeInstance(scope: ExtensionDisposableScope): void {
    if (scope.disposed) return
    scope.disposed = true
    if (activeDrawer.value?.scopeRef === scope) activeDrawer.value = null
    if (activeModal.value?.scopeRef === scope) activeModal.value = null
    if (activeTraceDrawer.value?.scopeRef === scope) activeTraceDrawer.value = null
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

function clearExtensionRegistrySideEffects(extensionId: string): void {
    registeredExtensionCommands.value = registeredExtensionCommands.value.filter(
        (c) => c.extensionId !== extensionId,
    )
    registeredTriggerProviders.value = registeredTriggerProviders.value.filter(
        (p) => p.extensionId !== extensionId,
    )
    promptOptionsProviders.delete(extensionId)
    for (const k of Object.keys(ghostSuggestions)) {
        if (k.startsWith(`${extensionId}:`)) delete ghostSuggestions[k]
    }
    for (const k of Object.keys(connectionTooltipLines)) {
        if (k.startsWith(`${extensionId}:`)) delete connectionTooltipLines[k]
    }
    if (activeDrawer.value?.extensionId === extensionId) activeDrawer.value = null
    if (activeModal.value?.extensionId === extensionId) activeModal.value = null
    if (activeTraceDrawer.value?.extensionId === extensionId) activeTraceDrawer.value = null
}

/** 原子回收某个扩展的全部运行时副作用（热禁用 / hash 变化 / 切网关时调用）。 */
export function disposeExtensionScope(extensionId: string): void {
    const scope = scopes.get(extensionId)
    if (scope) {
        scopes.delete(extensionId)
        teardownScopeInstance(scope)
        bumpExtensionScopeEpoch(extensionId)
    }
    clearExtensionRegistrySideEffects(extensionId)
    evictExtensionModuleCache(extensionId)
}

const FORBIDDEN_HOST_LAYER_RE = /@layer\s+(?:theme|base|components|utilities)\b/i

/** 校验并规范化扩展 CSS：构建产物必须仅使用 properties / ext-components / ext-utilities 层并带扩展作用域；
 *  绝不因匹配到任意 @layer 就裸放行未隔离样式。 */
function ensureLayeredExtensionCss(extensionId: string, css: string): string {
    const scopeMarker = `[data-seed-ext-scope=${JSON.stringify(extensionId)}]`
    if (/@layer\b/i.test(css)) {
        if (FORBIDDEN_HOST_LAYER_RE.test(css)) {
            console.warn(`[extension-runtime] Rejected unscoped host @layer CSS from extension "${extensionId}"`)
            return ''
        }
        if (!css.includes(scopeMarker) && !/@layer\s+properties\b/i.test(css)) {
            console.warn(`[extension-runtime] Rejected @layer CSS missing scope "${scopeMarker}" from extension "${extensionId}"`)
            return ''
        }
        return css
    }
    return `@layer ext-components{:where(${scopeMarker}){${css}}}`
}

const isolatedStyleRefs = new Map<string, { el: HTMLStyleElement; count: number }>()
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
            const sheet = new CSSStyleSheet()
            sheet.replaceSync(shadowCss)
            shadowRoot.adoptedStyleSheets = [...shadowRoot.adoptedStyleSheets, sheet]
            instanceDisposers?.add(() => {
                shadowRoot.adoptedStyleSheets = shadowRoot.adoptedStyleSheets.filter((s) => s !== sheet)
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
    if (!isTauri) return 'web'
    if (/Android|iPhone|iPad|iPod/i.test(navigator.userAgent)) return 'android'
    return localServer.bundled ? 'desktop-bundled' : 'desktop-remote'
}

function readEnvSnapshot(): HostEnvSnapshot {
    const settings = useUiSettingsStore()
    const isMobile =
        typeof window !== 'undefined'
            ? window.innerWidth < 1024 || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
            : false
    return {
        platform: detectPlatform(),
        isMobile,
        theme: settings.isDark ? 'dark' : 'light',
        locale: settings.language || 'zh-CN',
    }
}

function readStateSnapshot(): HostStateSnapshot {
    const chatState = useChatState()
    const sessionsState = useSessionsState()
    const agentsState = useAgentsState()
    const modelsState = useModelsState()
    const key = chatState.sessionKey || undefined
    const session = key ? sessionsState.findSessionLocal(key) : null
    return {
        sessionKey: key,
        session: (session as unknown as HostStateSnapshot['session']) ?? null,
        agentId: chatState.agentsSelectedId || '',
        isBusy: Boolean(chatState.chatSending || chatState.chatRunId),
        agents: (agentsState.agentsList ?? []) as unknown as HostStateSnapshot['agents'],
        availableModels: modelsState.availableModels?.value ?? [],
    }
}

/** 创建绑定到指定扩展（及可选实例清理集 / 隔离作用域）的 ExtensionHostContext。 */
export function createHostContext(
    extensionId: string,
    opts?: {
        instanceDisposers?: Set<() => void>
        closeSelf?: () => void
        /** 为 true 时使用实例自有作用域（不进入全局聊天 agent 裁剪表，供 AgentDetail 跨 agent 视图使用）。 */
        isolatedScope?: boolean
        /** 复用已有的作用域实例（用于隔离作用域打开的 modal/drawer 共享同一 scope.shared 与生命周期）。 */
        existingScopeRef?: object
        /** 内部使用：activate 期间追踪新增 disposers，失败时可整体回滚，同时真实写入 scope.disposers 避免退订泄漏。 */
        rollbackRecorder?: Set<() => void>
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
    const trackDisposer = (fn: () => void, instanceScoped = false): (() => void) => {
        const target = instanceScoped && opts?.instanceDisposers ? opts.instanceDisposers : scope.disposers
        let done = false
        const wrapped = () => {
            if (done) return
            done = true
            target.delete(wrapped)
            opts?.rollbackRecorder?.delete(wrapped)
            fn()
        }
        target.add(wrapped)
        if (target === scope.disposers) {
            opts?.rollbackRecorder?.add(wrapped)
        }
        return wrapped
    }

    const assertActive = () => {
        if (scope.disposed) {
            throw new Error(`Extension "${extensionId}" is disabled`)
        }
    }

    const ctx: ExtensionHostContext = {
        extensionId,
        shared: scope.shared,
        get locale() {
            return readEnvSnapshot().locale
        },
        get session() {
            const s = readStateSnapshot()
            return { key: s.sessionKey, agentId: s.agentId }
        },
        api: {
            get: (path, o) => {
                assertActive()
                assertExtensionApiPathAllowed(extensionId, path)
                return apiGet(path, o?.silent)
            },
            post: (path, body, o) => {
                assertActive()
                assertExtensionApiPathAllowed(extensionId, path)
                return apiPost(path, body, o?.silent)
            },
            put: (path, body, o) => {
                assertActive()
                assertExtensionApiPathAllowed(extensionId, path)
                return apiPut(path, body, o?.silent)
            },
            patch: (path, body, o) => {
                assertActive()
                assertExtensionApiPathAllowed(extensionId, path)
                return apiPatch(path, body, o?.silent)
            },
            delete: (path, o) => {
                assertActive()
                assertExtensionApiPathAllowed(extensionId, path)
                return apiDelete(path, o?.silent)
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
                assertExtensionApiPathAllowed(extensionId, full)
                const method = init?.method ?? 'GET'
                const silent = init?.silent
                if (method === 'POST') return apiPost(full, init?.body, silent)
                if (method === 'PUT') return apiPut(full, init?.body, silent)
                if (method === 'PATCH') return apiPatch(full, init?.body, silent)
                if (method === 'DELETE') return apiDelete(full, silent)
                return apiGet(full, silent)
            },
            fetch: async (path, init) => {
                assertActive()
                assertExtensionApiPathAllowed(extensionId, path)
                if (isLocalServerBooting()) await waitForLocalServerReady()
                const isAbsolute = path.startsWith('http://') || path.startsWith('https://')
                const url = isAbsolute ? path : getApiUrl(path)
                const headers = new Headers(init?.headers)
                const token = getAuthToken()
                if (token && !headers.has('Authorization') && (!isAbsolute || isSameGatewayOrigin(url))) {
                    headers.set('Authorization', `Bearer ${token}`)
                }
                return fetch(url, { ...init, headers })
            },
            resolveMediaUrl: (url) => resolveMediaUrl(url, useUiSettingsStore().apiBaseUrl) ?? url,
            getBaseUrl: () => (useUiSettingsStore().apiBaseUrl?.trim() ?? '').replace(/\/+$/, ''),
        },
        events: {
            on: (eventName, fn) => {
                if (scope.disposed) return () => {}
                const unsub = onExtensionEvent(eventName, (data, key) => {
                    if (!scope.disposed) fn(data as any, key)
                })
                return trackDisposer(unsub, true)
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
                const stop = watch(
                    () => {
                        const s = readStateSnapshot()
                        const sess = s.session
                        const caps = sess?.capabilities
                        const capsBits = caps
                            ? `${caps.branching ? 1 : 0}${caps.steer ? 1 : 0}${caps.modelConfig ? 1 : 0}${caps.compaction ? 1 : 0}${caps.builtinCommands ? 1 : 0}${caps.workspace ? 1 : 0}${caps.imageAttachments ? 1 : 0}${caps.schedulable ? 1 : 0}${caps.rename === false ? 0 : 1}${caps.sessionInfo === false ? 0 : 1}`
                            : ''
                        const sessKeyPart = sess
                            ? `${sess.id}|${sess.agentId}|${sess.agentName ?? ''}|${sess.name ?? ''}|${sess.model ?? ''}|${sess.modelProvider ?? ''}|${sess.thinkingLevel ?? ''}|${sess.sessionCategory ?? ''}|${sess.ownerExtensionId ?? ''}|${sess.ownerDisabled ? 1 : 0}|${sess.icon ?? ''}|${sess.groupLabel ?? ''}|${sess.archived ? 1 : 0}|${sess.deleted ? 1 : 0}|${sess.pinned ? 1 : 0}|${capsBits}`
                            : ''
                        const agentsPart = s.agents
                            .map((a) => `${a.id}:${a.name}:${a.avatar ?? ''}:${a.description ?? ''}:${a.defaultProvider ?? ''}:${a.defaultModel ?? ''}:${a.defaultThinkingLevel ?? ''}`)
                            .join(',')
                        const modelsPart = s.availableModels
                            .map((g) => `${g.provider}:${g.id ?? ''}:${g.name ?? ''}:${g.custom ? 1 : 0}:${g.models.map((m) => `${m.id}:${m.name}:${m.provider ?? ''}:${m.reasoning ? 1 : 0}:${m.thinkingLevelMap ? Object.keys(m.thinkingLevelMap).join('/') : ''}`).join(';')}`)
                            .join(',')
                        return `${s.sessionKey ?? ''}|${s.agentId}|${s.isBusy ? 1 : 0}|${sessKeyPart}|${agentsPart}|${modelsPart}`
                    },
                    () => {
                        if (!scope.disposed) fn(readStateSnapshot())
                    },
                )
                return trackDisposer(stop, true)
            },
        },
        env: {
            get: () => readEnvSnapshot(),
            onChange: (fn) => {
                if (scope.disposed) return () => {}
                const settings = useUiSettingsStore()
                let lastMobile = readEnvSnapshot().isMobile
                const stop = watch(
                    () => [settings.isDark, settings.language],
                    () => {
                        if (!scope.disposed) fn(readEnvSnapshot())
                    },
                )
                const onResize = () => {
                    if (scope.disposed) return
                    const snap = readEnvSnapshot()
                    if (snap.isMobile !== lastMobile) {
                        lastMobile = snap.isMobile
                        fn(snap)
                    }
                }
                if (typeof window !== 'undefined') {
                    window.addEventListener('resize', onResize, { passive: true })
                }
                return trackDisposer(() => {
                    stop()
                    if (typeof window !== 'undefined') {
                        window.removeEventListener('resize', onResize)
                    }
                }, true)
            },
        },
        ui: {
            toast: {
                success: (m, d) => { if (!scope.disposed) useToast().success(m, d) },
                error: (m, d) => { if (!scope.disposed) useToast().error(m, d) },
                warning: (m, d) => { if (!scope.disposed) useToast().warning(m, d) },
                info: (m, d) => { if (!scope.disposed) useToast().info(m, d) },
            },
            confirm: async (o) => {
                if (scope.disposed) return false
                return useConfirm().confirm(o.message, o.title, {
                    confirmText: o.confirmText,
                    cancelText: o.cancelText,
                    danger: o.danger,
                })
            },
            navigate: (path) => {
                if (scope.disposed) return
                void router.push(path)
            },
            attachToSession: (key) => {
                if (scope.disposed) return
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
                if (scope.disposed) return () => {}
                activeDrawer.value = {
                    id: o.id,
                    extensionId,
                    title: o.title,
                    width: o.width ?? 'lg',
                    view: o.view,
                    props: o.props ?? {},
                    scopeRef: scope,
                }
                return () => {
                    if (activeDrawer.value?.id === o.id && activeDrawer.value?.extensionId === extensionId) {
                        activeDrawer.value = null
                    }
                }
            },
            openModal: (o) => {
                if (scope.disposed) return () => {}
                activeModal.value = {
                    id: o.id,
                    extensionId,
                    title: o.title,
                    size: o.size ?? 'lg',
                    view: o.view,
                    props: o.props ?? {},
                    scopeRef: scope,
                }
                return () => {
                    if (activeModal.value?.id === o.id && activeModal.value?.extensionId === extensionId) {
                        activeModal.value = null
                    }
                }
            },
            openTraceDrawer: (options) => {
                if (scope.disposed) return () => {}
                activeTraceDrawer.value = { extensionId, options, scopeRef: scope }
                return () => {
                    if (activeTraceDrawer.value?.extensionId === extensionId) {
                        activeTraceDrawer.value = null
                    }
                }
            },
            openLightbox: (src) => {
                if (scope.disposed) return
                useMediaPreview().openLightbox(src)
            },
            openWorkspaceFile: (path, opts) => {
                if (scope.disposed) return
                const viewer = useWorkspaceViewer()
                const agentId = useChatState().agentsSelectedId || ''
                if (!opts?.preferDiff) {
                    if (isAbsolutePath(path) || isAssetUrl(path)) {
                        viewer.openAbsolute(toSlash(path))
                    } else {
                        viewer.openFile(toSlash(path))
                    }
                    return
                }
                if (isAssetUrl(path) || !agentId) {
                    viewer.openAbsolute(toSlash(path))
                    return
                }
                void (async () => {
                    try {
                        const [treeRes, reposRes] = await Promise.all([
                            fetchTree(agentId, ''),
                            fetchRepos(agentId),
                        ])
                        const root = treeRes.root
                        const repos = reposRes.repos
                        const abs = isAbsolutePath(path) ? toSlash(path) : joinPath(root, path)
                        const wsRel = toWorkspaceRelative(root, abs)
                        if (!wsRel) {
                            viewer.openAbsolute(abs)
                            return
                        }
                        const repo = findRepoFor(wsRel, repos)
                        if (!repo) {
                            viewer.openAbsolute(abs)
                            return
                        }
                        const repoRel = toRepoRelative(repo, wsRel)
                        const status = await fetchStatus(agentId, repo)
                        const mode = pickDiffMode(status, repoRel)
                        if (!mode) {
                            viewer.openAbsolute(abs)
                            return
                        }
                        const deleted =
                            mode !== 'untracked' &&
                            status[mode].some((c) => c.path === repoRel && c.status === 'D')
                        if (useChatState().agentsSelectedId !== agentId) {
                            viewer.openAbsolute(abs)
                            return
                        }
                        viewer.openDiff({ repo, mode, file: repoRel, deleted })
                    } catch {
                        if (isAbsolutePath(path)) viewer.openAbsolute(toSlash(path))
                        else if (useChatState().agentsSelectedId === agentId) viewer.openFile(toSlash(path))
                    }
                })()
            },
            openWorkspaceDiff: (o) => {
                if (scope.disposed) return
                useWorkspaceViewer().openDiff(o as any)
            },
            openExternalLink: (url) => {
                if (scope.disposed) return
                openExternalLink(url)
            },
            writeClipboard: async (text) => {
                if (scope.disposed) return false
                try {
                    await writeClipboard(text)
                    return true
                } catch {
                    return false
                }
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
                return trackDisposer(() => {
                    el.removeEventListener('play', onPlay)
                    el.removeEventListener('pause', onStop)
                    el.removeEventListener('ended', onStop)
                    el.removeAttribute('data-ext-exclusive-media')
                    unregisterMedia()
                    onStop()
                }, true)
            },
            setConnectionTooltipLines: (sessionKey, lines) => {
                if (scope.disposed) return
                const k = `${extensionId}:${sessionKey ?? '*'}`
                if (lines.length === 0) delete connectionTooltipLines[k]
                else connectionTooltipLines[k] = [...lines]
            },
            ...(opts?.closeSelf ? { closeSelf: opts.closeSelf } : {}),
        },
        commands: {
            register: (cmd) => {
                if (scope.disposed) return () => {}
                const entry = { ...cmd, extensionId }
                registeredExtensionCommands.value = [
                    ...registeredExtensionCommands.value.filter(
                        (c) => !(c.extensionId === extensionId && c.name === cmd.name),
                    ),
                    entry,
                ]
                return trackDisposer(() => {
                    registeredExtensionCommands.value = registeredExtensionCommands.value.filter((c) => c !== entry)
                }, true)
            },
        },
        input: {
            registerTriggerProvider: (provider) => {
                if (scope.disposed) return () => {}
                const entry = { ...provider, extensionId }
                registeredTriggerProviders.value = [...registeredTriggerProviders.value, entry]
                return trackDisposer(() => {
                    registeredTriggerProviders.value = registeredTriggerProviders.value.filter((p) => p !== entry)
                }, true)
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
                if (!text) delete ghostSuggestions[k]
                else ghostSuggestions[k] = text
            },
            fillInput: (text) => {
                if (scope.disposed) return
                useChatInput().inputText.value = text
            },
        },
        mountVue: <P extends Record<string, unknown>>(
            comp: Component,
            container: HTMLElement,
            initialProps: P,
        ) => mountVueWithHostContext(comp, container, initialProps, ctx),
    }

    return ctx
}

/** 执行模块一次性 activate(ctx)（在独立 detached effectScope 中运行，失败时回滚已登记副作用，允许重试）。 */
export function ensureViewActivated(entry: ExtensionUiManifestEntry, mod: ExtensionViewModule): void {
    if (!mod.activate) return
    const scope = getOrCreateScope(entry.extensionId)
    const key = `${entry.id}:${entry.hash ?? 'nohash'}`
    if (scope.activatedKeys.has(key)) return
    const rollbackDisposers = new Set<() => void>()
    const detachedEffectScope = effectScope(true)
    try {
        const ctx = createHostContext(entry.extensionId, { rollbackRecorder: rollbackDisposers })
        const cleanup = detachedEffectScope.run(() => mod.activate!(ctx))
        if (typeof cleanup === 'function') {
            scope.disposers.add(cleanup)
            rollbackDisposers.add(cleanup)
        }
        scope.disposers.add(() => detachedEffectScope.stop())
        scope.activatedKeys.add(key)
    } catch (e) {
        detachedEffectScope.stop()
        for (const fn of [...rollbackDisposers]) {
            try {
                fn()
            } catch {
                // ignore rollback error
            }
        }
        console.error(`[extension-runtime] activate failed (${entry.extensionId}/${entry.id}):`, e)
    }
}

/** 拉取/刷新 ui-manifest，并处理切网关 / 禁用 / 视图变更清理与聊天页高频插槽预加载。 */
export async function refreshExtensionUiManifest(
    agentId?: string,
    opts?: { forceGlobal?: boolean },
): Promise<void> {
    const seq = ++manifestRequestSeq
    const currentGatewayKey = resolveGatewayCacheKey()
    const gatewayChanged = lastGatewayKey !== null && lastGatewayKey !== currentGatewayKey
    if (gatewayChanged) {
        // 同步更新网关键防止并发刷新重复触发网关清理
        lastGatewayKey = currentGatewayKey
        globalManifestLoaded.value = false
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
            evictExtensionModuleCache(extId)
        }
        manifestViews.value = []
        globalManifestViews.value = []
        manifestVersion.value += 1
        if (detachedOnSwitch.length > 0) {
            await nextTick()
            for (const oldScope of detachedOnSwitch) {
                teardownScopeInstance(oldScope)
            }
            gatewayEpoch.value += 1
        }
        if (seq !== manifestRequestSeq) return
    }
    try {
        const shouldFetchGlobal = Boolean(opts?.forceGlobal) || !globalManifestLoaded.value || gatewayChanged || !agentId
        const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''
        const [res, globalRes] = await Promise.all([
            apiGet<ExtensionUiManifestResponse>(`/api/extensions/ui-manifest${query}`, true),
            shouldFetchGlobal && agentId
                ? apiGet<ExtensionUiManifestResponse>('/api/extensions/ui-manifest', true).catch(() => null)
                : Promise.resolve(null),
        ])
        if (seq !== manifestRequestSeq) return

        if (typeof res?.sdkVersion === 'number' && res.sdkVersion !== HOST_EXTENSION_UI_SDK_VERSION) {
            console.warn(
                `[extension-runtime] SDK version mismatch: server=${res.sdkVersion}, host=${HOST_EXTENSION_UI_SDK_VERSION}`,
            )
        }

        manifestError.value = null
        lastGatewayKey = currentGatewayKey
        lastLoadedAgentId = agentId

        const nextViews = Array.isArray(res?.views) ? res.views : []
        const nextGlobalViews = !agentId
            ? nextViews
            : globalRes && Array.isArray(globalRes.views)
                ? globalRes.views
                : globalManifestViews.value
        if (!agentId || (globalRes && Array.isArray(globalRes.views))) {
            globalManifestLoaded.value = true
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
        for (const v of globalManifestViews.value) {
            if (GLOBAL_VIEW_SLOTS.has(v.slot)) {
                prevGlobalMap.set(`${v.extensionId}\0${v.id}`, v.hash ?? '')
            }
        }
        const nextGlobalMap = new Map<string, string>()
        const nextGlobalExts = new Set<string>()
        for (const v of nextGlobalViews) {
            if (GLOBAL_VIEW_SLOTS.has(v.slot)) {
                nextGlobalMap.set(`${v.extensionId}\0${v.id}`, v.hash ?? '')
                nextGlobalExts.add(v.extensionId)
            }
        }
        const nextExtIds = new Set<string>([
            ...nextViews.map((v) => v.extensionId),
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

        // 先摘离旧作用域引用并逐出旧模块缓存，再更新响应式清单让 Vue 正常 unmount 旧组件，
        // 待 nextTick 卸载完成后再销毁旧样式与 disposers，消除“先删样式/标 disposed 再卸载”的闪烁与抛错窗口。
        const detachedScopes: ExtensionDisposableScope[] = []
        for (const extId of extsToDispose) {
            const oldScope = scopes.get(extId)
            if (oldScope) {
                scopes.delete(extId)
                detachedScopes.push(oldScope)
            }
            clearExtensionRegistrySideEffects(extId)
            evictExtensionModuleCache(extId)
        }
        for (const extId of extsToClearAgentEffects) {
            if (extsToDispose.has(extId)) continue
            clearExtensionRegistrySideEffects(extId)
            const scope = scopes.get(extId)
            if (scope) {
                for (const activeKey of [...scope.activatedKeys]) {
                    const viewPart = activeKey.slice(0, activeKey.lastIndexOf(':'))
                    const viewId = viewPart.slice(extId.length + 1)
                    if (!nextGlobalMap.has(`${extId}\0${viewId}`) && !nextAgentMap.has(`${extId}\0${viewId}`)) {
                        scope.activatedKeys.delete(activeKey)
                    }
                }
            }
        }

        manifestViews.value = nextViews
        globalManifestViews.value = nextGlobalViews
        manifestVersion.value += 1

        if (detachedScopes.length > 0) {
            await nextTick()
            for (const oldScope of detachedScopes) {
                teardownScopeInstance(oldScope)
                bumpExtensionScopeEpoch(oldScope.extensionId)
            }
        }
        if (seq !== manifestRequestSeq) return

        // 异步清理 IndexedDB：仅在刷新全量全局清单时裁剪已移除槽位，切 Agent 不误逐出其他 Agent 的缓存
        const unionForPrune = shouldFetchGlobal ? [...nextGlobalViews, ...nextViews] : nextViews
        void pruneStaleGatewayBundles(unionForPrune, { pruneMissingSlots: shouldFetchGlobal })

        // 清单提交后在后台并行预加载高频插槽 + headless 扩展，不阻塞调用方建立 WS 对账连接
        const preloadTargets = nextViews.filter((v) => v.mode === 'bundle' && PRELOAD_SLOTS.has(v.slot))
        void Promise.allSettled(
            preloadTargets.map(async (v) => {
                try {
                    const mod = await loadExtensionViewModule(v)
                    if (seq !== manifestRequestSeq || !isExtensionViewActive(v)) return
                    ensureViewStyleInjected(v.extensionId, v.id, mod.__css, null)
                    ensureViewActivated(v, mod)
                } catch (err) {
                    console.warn(`[extension-runtime] preload failed (${v.extensionId}/${v.id}):`, err)
                }
            }),
        )
    } catch (e) {
        if (seq !== manifestRequestSeq) return
        manifestError.value = e instanceof Error ? e.message : String(e)
        // 切换 Agent 拉取清单失败时 fail-closed：清空旧 Agent 视图与命令副作用，避免跨 Agent 残留脏视图
        if (agentId !== lastLoadedAgentId) {
            const prevAgentExts = new Set(
                manifestViews.value.filter((v) => !GLOBAL_VIEW_SLOTS.has(v.slot)).map((v) => v.extensionId),
            )
            for (const extId of prevAgentExts) {
                clearExtensionRegistrySideEffects(extId)
            }
            manifestViews.value = []
            lastLoadedAgentId = agentId
            manifestVersion.value += 1
        }
        console.warn('[extension-runtime] failed to load ui-manifest:', e)
    } finally {
        if (seq === manifestRequestSeq && !manifestLoaded.value) {
            manifestLoaded.value = true
        }
    }
}

export function waitForExtensionUiManifest(): Promise<void> {
    if (manifestLoaded.value) return Promise.resolve()
    return new Promise((resolve) => {
        const stop = watch(
            manifestLoaded,
            (loaded) => {
                if (loaded) {
                    stop()
                    resolve()
                }
            },
            { immediate: true },
        )
    })
}

/** 扩展 UI 清单变更计数：每次刷新或收到 extensions_ui_changed 时递增，供按 agent 独立拉取清单的页面联动刷新。 */
export const manifestVersion = ref(0)

/** 按指定 agentId 独立查询扩展视图清单（不改写全局聊天 agent 视图缓存，供智能体详情页 agent-tab 使用）。 */
export async function fetchExtensionViewsForAgent(
    agentId: string,
    slot?: ExtensionViewSlot,
): Promise<ExtensionUiManifestEntry[]> {
    const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''
    const res = await apiGet<ExtensionUiManifestResponse>(`/api/extensions/ui-manifest${query}`, true)
    const views = Array.isArray(res?.views) ? res.views : []
    return slot ? views.filter((v) => v.slot === slot) : views
}

/** 触发 create-action 类型视图的点击逻辑（按需加载 bundle 后调用 open(ctx) 或打开 modal）。 */
export async function invokeCreateActionView(entry: ExtensionUiManifestEntry): Promise<void> {
    if (!isExtensionViewActive(entry)) return
    const mod = getLoadedViewModule(entry) ?? (await loadExtensionViewModule(entry))
    if (!isExtensionViewActive(entry)) return
    ensureViewStyleInjected(entry.extensionId, entry.id, mod.__css, null)
    ensureViewActivated(entry, mod)
    const ctx = createHostContext(entry.extensionId)
    if (mod.open) {
        await mod.open(ctx)
    } else if (mod.mount) {
        const title = resolveLocalizedLabel(entry.label, readEnvSnapshot().locale, entry.extensionName)
        ctx.ui.openModal({
            id: entry.id,
            title,
            size: 'xl',
            view: mod,
        })
    }
}

// ── 全局 WS 监听：扩展热启停实时同步 + WS 重连后对账 ui-manifest ───────────
onServerMessage((msg: any) => {
    if (msg?.type === 'event' && msg.event === 'extensions_ui_changed') {
        void refreshExtensionUiManifest(lastLoadedAgentId, { forceGlobal: true })
    } else if (msg?.type === 'event' && msg.event === 'hello_ok' && manifestLoaded.value) {
        // 断线期间可能错过了 extensions_ui_changed，重连握手后刷新清单以收敛被禁用/更新的扩展面
        void refreshExtensionUiManifest(lastLoadedAgentId, { forceGlobal: true })
    }
})
