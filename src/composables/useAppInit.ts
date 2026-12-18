import { useNotify } from './useNotify'
import { useRoute } from 'vue-router'
import { useUiSettingsStore } from '../stores/setting'
import { useAgentsState } from './useAgentsState'
import { useChatState } from './useChatState'
import { useSessionsState } from './useSessionsState'
import { useModelsState } from './useModelsState'
import { connectServer, disconnectNotifyServer } from './notify-server-connection'
import { ensureLocalServerLoaded, waitForLocalServerReady, isLocalServerBootFailed, effectiveGatewayMode } from './local-server'
import { useCommandState } from './useCommandState'
import { isNewSession } from '../utils/route-helpers'
import { hydrateExtensionUiManifestFromCache, refreshExtensionUiManifest, resetExtensionUiManifestState } from '../extensions/extension-runtime'
import { effectScope, watch, type EffectScope } from 'vue'

let initPromise: Promise<void> | null = null
let pendingReinit = false
let agentManifestWatchScope: EffectScope | null = null

/**
 * Initializes all domain-specific state composables.
 * By calling these composables, we execute their `ensureInit()` logic
 * which will auto-load data from the HTTP API.
 */
export function useAppInit() {
    const route = useRoute()
    const agentsState = useAgentsState()
    const sessionsState = useSessionsState()
    const { loadModels } = useModelsState()
    const chatState = useChatState()
    const { loadCommands, setCurrentAgent } = useCommandState()
    const configStore = useUiSettingsStore()
    useNotify()

    const runInit = async () => {
        // 本地网关模式下先等内置服务端状态就绪（会把托管地址回填进 settings）：
        // init() 在 App setup 里与路由守卫并发执行，若不等待，首启时 localStorage
        // 里残留的旧远程 apiBaseUrl 会被下面的数据加载抢先使用
        await ensureLocalServerLoaded()
        if (!isLocalServerBootFailed()) {
            const hasSessionRouteParam = typeof route.params.sessionkey === 'string' && route.params.sessionkey.trim().length > 0
            if (hasSessionRouteParam && !chatState.agentsSelectedId) {
                hydrateExtensionUiManifestFromCache(undefined, { globalOnly: true })
            } else {
                const requestedAgentHint = isNewSession(route) && typeof route.query.agent === 'string'
                    ? route.query.agent
                    : ''
                const rememberedAgentHint = configStore.activeGateway?.lastNewSessionAgentId ?? ''
                const hintAgentId = chatState.agentsSelectedId || requestedAgentHint || rememberedAgentHint || undefined
                hydrateExtensionUiManifestFromCache(hintAgentId)
            }
        }
        // 再等内置服务端端口真正监听（node 冷启动 1~5s，Rust 侧 30s 超时转 failed）：
        // 窗口期内不发任何 API 请求，避免连接拒绝报错刷屏；启动画面由 App 门控展示。
        // 初始启动失败时跳过数据加载，由失败界面的「重启服务」（reload 重走本 init）接管
        await waitForLocalServerReady()
        if (isLocalServerBootFailed()) {
            resetExtensionUiManifestState({ error: 'Local server boot failed', markLoaded: true })
            return
        }

        // 未配置或 bundled 本地模式尚未完成首次引导时直接早退（与路由守卫口径对齐）：
        // 防止 bundled 首启进 /setup 时抢跑连本地网关，或未配置时在 getBaseUrl() 抛错；
        // 向导完成后由 SetupView 调 init({ force: true }) 启动初始化
        if (!configStore.isConfigured || (effectiveGatewayMode() === 'local' && !configStore.setupDone)) {
            void disconnectNotifyServer()
            return
        }

        // 已配置后立即并行发起 WS 连接与三路初始数据加载；
        // loadCommands 与 refreshExtensionUiManifest 仅依赖 loadAgents() 完成，
        // 不再被最慢的 loadSessions() 和 loadModels() 串行阻塞
        connectServer()

        const sessionsPromise = sessionsState.loadSessions()
        const modelsPromise = loadModels()

        const agentsChainPromise = (async () => {
            try {
                await agentsState.loadAgents()
            } catch (reason) {
                console.error('[AppInit] 初始数据加载失败:', reason)
            }

            // 加载完 agents 后，如果还没有选中的 agent，按优先级兜底：
            // ?agent=<id>（冷刷新/书签直接落在 /new?agent=x 时，路由 watcher 先于本 init
            // 执行，当时列表为空无法命中，这里兜底补选并校验存在性）> 用户上次在欢迎页
            // 明确选择的 agent（settingsStore 持久化，校验存在性）> 第一个 agent。
            let commandsPromise: Promise<void>
            if (!chatState.agentsSelectedId && agentsState.agentsList.length > 0) {
                const requestedAgent = isNewSession(route) && typeof route.query.agent === 'string'
                    ? route.query.agent
                    : ''
                const knownRequested = requestedAgent && agentsState.agentsList.some(a => a.id === requestedAgent)
                const settingsStore = useUiSettingsStore()
                // 记住的选择按激活网关条目隔离：各服务器 agent id 命名空间互不相通。
                // 此处已在 ensureLocalServerLoaded() 之后，bundled 标志已就绪，判定可信
                const rememberedAgent = settingsStore.activeGateway?.lastNewSessionAgentId ?? ''
                const knownRemembered = rememberedAgent && agentsState.agentsList.some(a => a.id === rememberedAgent)
                const targetAgentId = knownRequested
                    ? requestedAgent
                    : knownRemembered ? rememberedAgent : agentsState.agentsList[0].id
                chatState.selectAgent(targetAgentId)
                setCurrentAgent(targetAgentId)
                commandsPromise = loadCommands(targetAgentId)
            } else {
                setCurrentAgent(chatState.agentsSelectedId || undefined)
                commandsPromise = loadCommands(chatState.agentsSelectedId || undefined)
            }

            // 先注册切 agent 监听再首拉清单（独立 detached EffectScope 且幂等去重：
            // 避免多次 init 泄漏 watcher，也避免 SetupView 卸载时销毁全局 watcher）
            agentManifestWatchScope?.stop()
            const scope = effectScope(true)
            scope.run(() => {
                watch(
                    () => chatState.agentsSelectedId,
                    (nextAgentId, prevAgentId) => {
                        if (nextAgentId !== prevAgentId) {
                            void refreshExtensionUiManifest(nextAgentId || undefined)
                        }
                    },
                )
            })
            agentManifestWatchScope = scope

            const manifestPromise = refreshExtensionUiManifest(chatState.agentsSelectedId || undefined, { forceGlobal: true })
            const tailResults = await Promise.allSettled([commandsPromise, manifestPromise])
            for (const r of tailResults) {
                if (r.status === 'rejected') {
                    console.error('[AppInit] 启动并行任务失败:', r.reason)
                }
            }
        })()

        // allSettled 错误隔离：任一加载失败不应阻断其余加载
        const results = await Promise.allSettled([
            agentsChainPromise,
            sessionsPromise,
            modelsPromise,
        ])
        for (const r of results) {
            if (r.status === 'rejected') {
                console.error('[AppInit] 初始数据加载失败:', r.reason)
            }
        }
    }

    const startInit = (): Promise<void> => {
        const current = runInit().finally(() => {
            if (initPromise === current) {
                initPromise = null
            }
            if (pendingReinit) {
                pendingReinit = false
                void startInit()
            }
        })
        initPromise = current
        return current
    }

    const init = (options?: { force?: boolean }): Promise<void> => {
        if (initPromise) {
            if (options?.force) {
                pendingReinit = true
                return initPromise.then(
                    () => initPromise ?? Promise.resolve(),
                    () => initPromise ?? Promise.resolve(),
                )
            }
            return initPromise
        }
        return startInit()
    }

    return {
        init
    }
}
