import { createRouter, createWebHistory } from 'vue-router'
import { installStartPageGuards } from './start-page'
import { ApiError } from '../composables/api-client'
import { useUiSettingsStore } from '../stores/setting'
import { NEW_SESSION_ROUTE_NAME } from '../utils/route-helpers'
import { useSessionsState } from '../composables/useSessionsState'
import { ensureLocalServerLoaded, effectiveGatewayMode } from '../composables/local-server'

// Layouts
import MainLayout from '../layouts/MainLayout.vue'

// Views（首屏保留 HomeView，其余按路由懒加载）
import HomeView from '../views/HomeView.vue'

const router = createRouter({
    history: createWebHistory(),
    routes: [
        {
            path: '/setup',
            name: 'setup',
            component: () => import('../views/SetupView.vue')
        },
        {
            path: '/',
            component: MainLayout,
            meta: { requiresConfig: true },
            children: [
                {
                    path: '',
                    name: 'home',
                    redirect: { name: 'chat' }
                },
                {
                    path: 'chat/:sessionkey?',
                    name: 'chat',
                    component: HomeView
                },
                {
                    path: 'new',
                    name: NEW_SESSION_ROUTE_NAME,
                    component: HomeView
                },
                {
                    path: 'settings',
                    name: 'settings',
                    component: () => import('../views/SettingsView.vue')
                },
                {
                    path: 'extensions',
                    name: 'extensions',
                    component: () => import('../views/ExtensionsView.vue')
                },
                {
                    path: 'agents',
                    name: 'agents',
                    component: () => import('../views/AgentsView.vue')
                },
                {
                    path: 'models',
                    name: 'models',
                    component: () => import('../views/ModelsView.vue')
                },
                {
                    path: 'mcp',
                    name: 'mcp',
                    component: () => import('../views/McpView.vue')
                },
                {
                    path: 'logs',
                    name: 'logs',
                    component: () => import('../views/LogView.vue')
                },
                {
                    path: 'prompts',
                    name: 'prompts',
                    component: () => import('../views/PromptsView.vue')
                },
                {
                    path: 'ext/:extId/:viewId',
                    name: 'extension-view',
                    component: () => import('../components/extensions/ExtensionRouteHostView.vue')
                }
            ]
        }
    ]
})

// Navigation guard to check config
router.beforeEach(async (to, _from, next) => {
    await ensureLocalServerLoaded()
    const configStore = useUiSettingsStore()

    // If route requires config and user is not set up.
    // bundled 本地模式下 apiBaseUrl 由服务托管（syncSettings 抢先写入，
    // isConfigured 恒 true），是否首次引导只能看 setupDone；
    // remote（Android/Web/纯客户端）保持原 isConfigured 判断。
    const mode = effectiveGatewayMode()
    const needsSetup = mode === 'local' ? !configStore.setupDone : !configStore.isConfigured
    if (to.meta.requiresConfig && needsSetup) {
        next({ name: 'setup' })
        return
    }

    // If user is on setup page but already finished the wizard.
    // bundled 本地模式下 apiBaseUrl 由服务托管、恒为 isConfigured，
    // 弹回主界面必须看 setupDone，否则引导页永远进不去
    if (to.name === 'setup' && configStore.isConfigured && configStore.setupDone) {
        next({ name: 'home' })
        return
    }

    next()
})

installStartPageGuards(
    router,
    () => {
        const settings = useUiSettingsStore()
        return settings.startPage === 'last' ? settings.activeGateway?.lastPage : settings.startPage
    },
    async (id) => {
        try {
            const session = await useSessionsState().getSessionById(id, { throwOnError: true })
            return !!session && !session.deleted && !session.ownerDisabled
        } catch (error) {
            // Let the chat screen retry transient failures rather than losing the saved page.
            return !(error instanceof ApiError && error.code === 404)
        }
    },
)

router.afterEach((to, _from, failure) => {
    if (failure) return
    const id = to.name === 'extension-view' && typeof to.query.id === 'string' ? to.query.id : ''
    useUiSettingsStore().rememberPage(id ? `${to.path}?id=${encodeURIComponent(id)}` : to.path)
})

export default router