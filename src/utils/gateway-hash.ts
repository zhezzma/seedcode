/**
 * 移动端网关 hash 引导。
 *
 * 远程分享链接二维码内容：http://<vps-ip>:<port>/#token=<访问令牌>
 * 手机扫码打开后，前端启动时（main.ts，早于任何 API 调用）解析 hash：
 *   - 有 token → upsert remote 网关条目并激活（apiBaseUrl = window.location.origin，同源服务端；
 *     注意 api-client.getBaseUrl() 在 apiBaseUrl 为空时直接 throw，必须先写入）
 *   - 抹掉 hash（history.replaceState），避免令牌留在地址栏/历史记录
 *   - setupDone = true 跳过首次引导向导，直接进 UI
 */
import { gatewayHostLabel } from './gateway-url.ts'
// hash 令牌提取与可打印性白名单与网关扫码共用单一实现（utils/gateway-qr.ts）：
// 两侧令牌最终都会进 Authorization 头，统一保留 base64 裸 `+` 并校验可打印 ASCII
import { extractHashPair, extractHashToken } from './gateway-qr.ts'

export interface GatewayHashBootstrap {
    token: string
}

/**
 * 解析 hash 中的网关引导参数。
 * 支持格式：#token=xxx（大小写不敏感，及 & 其他参数）；token 为空、缺失或非法返回 null。
 * 复用 gateway-qr.ts 的 extractHashToken：不把裸 `+` 转空格（修复含 `+` 的 base64 令牌被拒），
 * 并强制过可打印 ASCII 白名单——坏链接整体返回 null，不写 settings。
 */
export function parseGatewayHashBootstrap(hash: string): GatewayHashBootstrap | null {
    if (extractHashPair(hash).found) return null
    const { token } = extractHashToken(hash)
    return token ? { token } : null
}

/** settings 桥接：最小结构化接口（与 useUiSettingsStore() 返回值鸭子类型兼容，避免 utils 反向依赖 stores） */
export interface GatewaySettingsBridge {
    readonly gateways: ReadonlyArray<{ id: string; type: string; apiBaseUrl: string }>
    addGateway(input: { type: 'remote'; name: string; apiBaseUrl: string; token: string }): { id: string }
    updateGateway(id: string, patch: { token: string }): unknown
    setActiveGateway(id: string): unknown
    save(patch: { setupDone: boolean }): unknown
}

/**
 * 应用引导结果到 settings store（apiBaseUrl 取当前 origin，同源直连）。
 * 手机浏览器无内嵌服务端：upsert 一个 remote 网关条目并激活（同源地址已存在
 * 则仅更新 token），顶层 apiBaseUrl/token 由 setActiveGateway 同步写入——
 * api-client.getBaseUrl() 在 apiBaseUrl 为空时直接 throw，必须先写入。
 */
export function applyGatewayHashBootstrap(
    settings: GatewaySettingsBridge,
    origin: string,
    bootstrap: GatewayHashBootstrap,
): void {
    const normalized = (url: string) => url.replace(/\/+$/, '')
    const existing = settings.gateways.find(
        (g) => g.type === 'remote' && normalized(g.apiBaseUrl) === normalized(origin),
    )
    if (existing) {
        settings.updateGateway(existing.id, { token: bootstrap.token })
        settings.setActiveGateway(existing.id)
    } else {
        const entry = settings.addGateway({
            type: 'remote',
            name: gatewayHostLabel(origin) || origin,
            apiBaseUrl: origin,
            token: bootstrap.token,
        })
        settings.setActiveGateway(entry.id)
    }
    settings.save({ setupDone: true })
}

/** 抹掉 URL 中的 hash（保留 path + search），令牌不留在地址栏与历史记录。 */
export function stripHashFromUrl(url: string): string {
    const hashIndex = url.indexOf('#')
    return hashIndex >= 0 ? url.slice(0, hashIndex) : url
}
