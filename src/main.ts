import { createApp } from 'vue'
import { createPinia } from 'pinia'
import './style/main.css'
import App from './App.vue'
import router from './router'
import { i18n } from "./i18n";
import { parseGatewayHashBootstrap, applyGatewayHashBootstrap, stripHashFromUrl } from './utils/gateway-hash'
import { useUiSettingsStore } from './stores/setting'
import { extractHashPair } from './utils/gateway-qr'
import { addPairedGateway, DeviceRequestError, deviceLabel, pairingErrorKey, redeemGatewayPairing } from './utils/device-pairing'
import { useToast } from './composables/useToast'
import { isTauri } from './composables/notify-server-connection'
import { installNativeCopyInterceptor } from './utils/clipboard'
import { registerNavigator } from './utils/navigation-bridge'
import { installSeedSharedRuntime } from './composables/extensions/shared-runtime'
import MarkdownRenderer from './components/chat/MarkdownRenderer.vue'
import { A2UIRenderer } from './components/a2ui'
import ToolDiffView from './components/chat/ToolDiffView.vue'
import ToolInvocation from './components/chat/ToolInvocation.vue'
import AgentAvatar from './components/agents/AgentAvatar.vue'
import ModelSelectMenuContent from './components/models/ModelSelectMenuContent.vue'

// 桌面端拦截选中复制（Ctrl+C/右键菜单/Ctrl+X）改走原生剪贴板写入，
// 否则内容进不了 Windows 剪贴板历史（内部自带环境判断，非 Tauri 环境为 no-op）
installNativeCopyInterceptor()

const app = createApp(App)
app.use(i18n)
app.use(createPinia())

// 隧道移动端引导：必须在 router/mount 之前完成——任何组件 setup 期的 API 调用
// （api-client.getBaseUrl() 在 apiBaseUrl 为空时直接 throw）都依赖 settings 已写入。
// pinia install 后即可在组件外使用 store。
// 仅浏览器环境执行：Tauri 客户端（桌面/Android）不会也不应被 #token 引导触碰
//（否则 origin 是 tauri:// 伪协议，会写坏 apiBaseUrl）。
async function bootstrapGateway() {
    if (isTauri) return
    const pair = extractHashPair(window.location.hash)
    if (pair.found) {
        try {
            // Clear the fragment before network or persistence; failures never
            // fall back to a legacy owner token (including a mixed fragment).
            history.replaceState(null, '', stripHashFromUrl(window.location.href))
            if (!pair.pairCode) throw new DeviceRequestError(400)
            const base = `${window.location.origin}${window.location.pathname}`.replace(/\/+$/, '')
            const credential = await redeemGatewayPairing(base, pair.pairCode, deviceLabel())
            const settings = useUiSettingsStore()
            const entry = addPairedGateway(settings,base,credential.token)
            settings.setActiveGateway(entry.id)
            settings.save({setupDone:true})
        } catch (error) {
            useToast().error(String(i18n.global.t(pairingErrorKey(error))), 0)
        }
        return
    }
    try {
        const legacy = parseGatewayHashBootstrap(window.location.hash)
        if (legacy) {
            history.replaceState(null, '', stripHashFromUrl(window.location.href))
            applyGatewayHashBootstrap(useUiSettingsStore(), window.location.origin, legacy)
        }
    } catch { /* Do not print a URL or a credential. */ }
}
void bootstrapGateway().then(() => {
app.use(router)
registerNavigator((to) => router.push(to))

// 挂载宿主共享 Vue 运行时与核心原语组件（供动态加载的扩展前端视图复用 appContext）
installSeedSharedRuntime(app, {
    MarkdownRenderer,
    A2UIRenderer,
    ToolDiffView,
    ToolCard: ToolInvocation,
    AgentAvatar,
    ModelSelectMenuContent,
})

app.mount('#app')
})
