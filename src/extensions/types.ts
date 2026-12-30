import type { Component, InjectionKey } from 'vue'

export type ExtensionViewSlot =
    | 'create-action'
    | 'chat-header-action'
    | 'chat-header-center'
    | 'chat-mobile-top'
    | 'chat-dock'
    | 'chat-message-footer'
    | 'chat-input-action'
    | 'tool-card'
    | 'message-block'
    | 'extension-panel'
    | 'extension-settings'
    | 'sidebar-page'
    | 'sidebar-section'
    | 'sidebar-session-bucket'
    | 'page'
    | 'agent-tab'
    | 'workspace-tab'
    | 'session-settings'
    | 'gateway-menu'
    | 'headless'

export interface ExtensionViewMatch {
    sessionOwner?: string
    /** Supported only on session-scoped UI slots that receive current session metadata. */
    sessionCategory?: string
    toolNames?: string[]
    toolNamePrefixes?: string[]
    excludeToolNames?: string[]
    detailsKey?: string
    customTypes?: string[]
}

export interface ExtensionBucketCapabilities {
    pinnable?: boolean
    archivable?: boolean
}

export interface ExtensionUiManifestEntry {
    extensionId: string
    extensionName: string
    id: string
    slot: ExtensionViewSlot
    mode: 'bundle' | 'declarative'
    order: number
    url?: string
    hash?: string
    label?: string | Record<string, string>
    iconSvg?: string
    modalSize?: 'sm' | 'md' | 'lg' | 'xl'
    shadowDom?: boolean
    hideHeaderBorder?: boolean
    overlayHeader?: boolean
    match?: ExtensionViewMatch
    category?: string
    endpoint?: string
    emptyLabel?: string | Record<string, string>
    bucketCapabilities?: ExtensionBucketCapabilities
}

export interface ExtensionUiManifestResponse {
    sdkVersion: number
    views: ExtensionUiManifestEntry[]
}

export interface ExtensionPanelSummary {
    id: string
    label?: string | Record<string, string>
    iconSvg?: string
}

export type HostPlatform = 'desktop-bundled' | 'desktop-remote' | 'android' | 'web'

export interface SessionCapabilities {
    branching: boolean
    messageRewrite: boolean
    steer: boolean
    sendAsSteer?: boolean
    modelConfig: boolean
    compaction: boolean
    builtinCommands: boolean
    workspace: boolean
    imageAttachments: boolean
    schedulable: boolean
    rename?: boolean
    sessionInfo?: boolean
}

export interface SessionDeleteActionMeta {
    label?: string | Record<string, string>
    confirmMessage?: string | Record<string, string>
}

export interface HostSessionSummary {
    id: string
    agentId: string
    agentName?: string
    name?: string
    model?: string
    modelProvider?: string
    thinkingLevel?: string
    sessionCategory?: string
    ownerExtensionId?: string
    ownerDisabled?: boolean
    iconSvg?: string
    groupLabel?: string
    capabilities?: SessionCapabilities
    archived?: boolean
    deleted?: boolean
    pinned?: boolean
}

export interface HostAgentInfo {
    id: string
    name: string
    avatar?: string
    description?: string
    defaultProvider?: string
    defaultModel?: string
    defaultThinkingLevel?: string
}

export interface HostModelInfo {
    id: string
    name: string
    provider?: string
    reasoning?: boolean
    thinkingLevelMap?: Record<string, string | null> | null
}

export interface HostModelGroup {
    provider: string
    id?: string
    name?: string
    custom?: boolean
    models: HostModelInfo[]
}

export interface HostStateSnapshot {
    sessionKey?: string
    /** 当前实际会话分支与原生收件箱队列版本（变更由 state.onChange 通知）。 */
    branchId?: number
    queueRevision?: number
    session?: HostSessionSummary | null
    agentId: string
    isBusy: boolean
    agents: HostAgentInfo[]
    availableModels: HostModelGroup[]
}

export interface HostEnvSnapshot {
    platform: HostPlatform
    isMobile: boolean
    theme: 'light' | 'dark'
    locale: string
}

export interface TraceDrawerTab {
    id: string
    label: string
    subtitle?: string
    status?: string
    agentName?: string
    turns?: number
    meta?: Record<string, unknown>
}

export interface TraceDrawerDeltaPayload {
    entries?: unknown[]
    baseOffset?: number
    total?: number
    status?: string
    done?: boolean
    turns?: number
}

export interface TraceDrawerOptions {
    title?: string
    tabs: TraceDrawerTab[]
    activeTabId?: string
    fetchEntries(tabId: string, offset: number): Promise<{ entries: unknown[]; total?: number; status?: string; done?: boolean; turns?: number }>
    subscribeDelta?(onDelta: (tabId: string, delta?: TraceDrawerDeltaPayload) => void, drawerCtx?: ExtensionHostContext): () => void
    headerView?: ExtensionViewModule<{ tab: TraceDrawerTab }>
    footerView?: ExtensionViewModule<{ tab: TraceDrawerTab }>
}

export interface TriggerCompletionItem {
    id: string
    label: string
    description?: string
    insertText: string
    badge?: string
}

export type LocalizedText = string | Record<string, string>

export interface TriggerCompletionProvider {
    trigger: string
    title?: LocalizedText
    priority?: number
    query(query: string, state: HostStateSnapshot): Promise<TriggerCompletionItem[] | null> | TriggerCompletionItem[] | null
}

export interface HostCommandRegistration {
    name: string
    description: LocalizedText
    dropdownLabel?: LocalizedText
    autoSend?: boolean
    intercept?: 'exact' | 'prefix'
    handler: (args: string) => void | Promise<void>
}

export interface ExtensionViewMountHandle<P = Record<string, unknown>> {
    update?(nextProps: P): void
    unmount(): void
}

export interface ExtensionViewModule<P = Record<string, unknown>> {
    /** Opt in to bounded, live route instance retention. Cached views receive routeActive and a unique headerTarget. */
    retainRoute?: boolean
    /** Pure synchronous navigation from validated extension shared state; undefined opens the entry page. */
    resolveNavigation?(ctx: ExtensionHostContext): string | undefined
    activate?(ctx: ExtensionHostContext): void | (() => void)
    open?(ctx: ExtensionHostContext): void | Promise<void>
    mount?(
        container: HTMLElement,
        ctx: ExtensionHostContext,
        initialProps: P,
    ): ExtensionViewMountHandle<P> | (() => void)
    __css?: string
}

export interface ExtensionHostContext {
    readonly extensionId: string
    readonly locale: string
    readonly session: { readonly key?: string; readonly agentId: string }
    readonly shared: Map<string, unknown>
    api: {
        get<T = any>(path: string, opts?: { silent?: boolean }): Promise<T>
        post<T = any>(path: string, body?: unknown, opts?: { silent?: boolean }): Promise<T>
        put<T = any>(path: string, body?: unknown, opts?: { silent?: boolean }): Promise<T>
        patch<T = any>(path: string, body?: unknown, opts?: { silent?: boolean }): Promise<T>
        delete<T = any>(path: string, opts?: { silent?: boolean }): Promise<T>
        ext<T = any>(
            subPath: string,
            init?: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown; silent?: boolean },
        ): Promise<T>
        fetch(path: string, init?: RequestInit): Promise<Response>
        resolveMediaUrl(url: string): string
        getBaseUrl(): string
    }
    events: {
        /**
         * 订阅扩展事件（服务端通过 `ext.*` 推送的瞬态 UI 事件）。
         *
         * - `options.replay`：是否在订阅瞬间回放已缓存的最新历史快照（默认 `true`）。
         * - `options.sessionKey`：仅作用于历史快照回放过滤（只回放匹配该会话的缓存快照），
         *   不会过滤后续实时推送事件，监听器仍需按回调参数 `sessionKey` 归属会话。
         */
        on<T = unknown>(
            eventName: `ext.${string}`,
            fn: (data: T, sessionKey?: string) => void,
            options?: {
                /** 是否在订阅瞬间回放已缓存的历史快照（默认 `true`）。 */
                replay?: boolean
                /** 仅作用于历史快照回放过滤：只回放匹配该 sessionKey 的缓存快照，不过滤后续实时推送。 */
                sessionKey?: string
            },
        ): () => void
        onSessionChange(fn: (sessionKey: string | undefined) => void): () => void
    }
    state: {
        get(): HostStateSnapshot
        onChange(fn: (snapshot: HostStateSnapshot) => void): () => void
    }
    env: {
        get(): HostEnvSnapshot
        onChange(fn: (env: HostEnvSnapshot) => void): () => void
    }
    ui: {
        toast: {
            success(msg: string, duration?: number): void
            error(msg: string, duration?: number): void
            warning(msg: string, duration?: number): void
            info(msg: string, duration?: number): void
        }
        confirm(opts: { title?: string; message: string; confirmText?: string; cancelText?: string; danger?: boolean }): Promise<boolean>
        navigate(path: string): void
        attachToSession(sessionKey: string): void
        refreshSessions(): Promise<void>
        refreshAgents(): Promise<void>
        openDrawer(opts: {
            id: string
            title: string
            width?: 'md' | 'lg' | 'xl'
            hideHeader?: boolean
            view: ExtensionViewModule<any>
            props?: Record<string, unknown>
        }): () => void
        openModal(opts: {
            id: string
            title: string
            size?: 'sm' | 'md' | 'lg' | 'xl' | 'full'
            view: ExtensionViewModule<any>
            props?: Record<string, unknown>
        }): () => void
        openTraceDrawer(opts: TraceDrawerOptions): () => void
        openLightbox(src: string): void
        openWorkspaceFile(path: string, opts?: { preferDiff?: boolean }): Promise<boolean>
        openWorkspaceDiff(opts: { repo: string; mode: 'working' | 'staged' | 'unstaged' | 'untracked' | 'commit'; file: string; ref?: string; deleted?: boolean }): void
        openWorkspaceTab(viewId: string): void
        openExternalLink(url: string): void
        writeClipboard(text: string): Promise<boolean>
        /** Read text only from a trusted, current foreground view button click. */
        readClipboard(event: MouseEvent): Promise<string>
        renderMarkdown(content: string): Promise<string>
        getMarkdownEditorAssets(): Promise<{ script: string; style: string }>
        bindExclusiveMedia(el: HTMLMediaElement): () => void
        takeAudioControl?(onStop: () => void): () => void
        setConnectionTooltipLines(sessionKey: string | undefined, lines: string[]): void
        /** 探测宿主扩展路由页头部操作条是否存在（顶栏动作区 Teleport 目标）；代替扩展自行 getElementById 探测宿主内部 DOM */
        hasHeaderSlot(): boolean
        /** 探测当前是否有打开的原生 <dialog>（含扩展宿主 shadow root 内）；Escape 分层关闭时防止双重关闭 */
        hasOpenDialog(): boolean
        /** Open a host-rendered form scoped to the extension service. No input values are returned to UI code. */
        openSensitiveForm(opts: { id: string }): void
        closeSelf?: () => void
    }
    commands: {
        register(cmd: HostCommandRegistration): () => void
    }
    input: {
        registerTriggerProvider(provider: TriggerCompletionProvider): () => void
        registerPromptOptionsProvider(provider: () => Record<string, unknown> | undefined): () => void
        setGhostSuggestion(sessionKey: string | undefined, text: string | null): void
        /** Fill current input, or specify targetKey for a different draft. Implicit navigate→fill pairing only applies in the same synchronous call. */
        fillInput(text: string, opts?: { targetKey?: string | null }): void
    }
    mountVue<P extends Record<string, unknown> = Record<string, unknown>>(
        component: Component,
        container: HTMLElement,
        initialProps: P,
    ): ExtensionViewMountHandle<P>
}

/** Common chat tool card. Full-screen preview is available in the chat tool-card slot. */
export interface ToolCardProps {
    toolName: string
    /** Object or unfinished JSON text while the tool call streams. */
    args?: Record<string, unknown> | string | null
    result?: unknown
    state?: "calling" | "success" | "error" | "aborted"
    errorMessage?: string
    /** Optional extension-specific heading. */
    title?: string
}

export type SharedComponentName =
    | 'MarkdownRenderer'
    | 'ToolDiffView'
    | 'ToolCard'
    | 'AgentAvatar'
    | 'ModelSelectMenuContent'

export interface SeedSharedRuntime {
    version: { sdk: number; vue: string }
    vue: Record<string, unknown>
    hostContextKey: InjectionKey<ExtensionHostContext>
    components: Record<SharedComponentName, Component>
}

export function resolveLocalizedLabel(
    label: string | Record<string, string> | undefined,
    locale: string,
    fallback: string,
): string {
    if (!label) return fallback
    if (typeof label === 'string') return label
    if (label[locale]) return label[locale]
    const lower = locale.toLowerCase()
    if (lower.startsWith('zh')) {
        return label['zh-CN'] ?? label['zh'] ?? Object.values(label)[0] ?? fallback
    }
    return label['en-US'] ?? label['en'] ?? Object.values(label)[0] ?? fallback
}
