/**
 * A2UI v1.0 renderer→agent 上行通道（HTTP RPC）。
 *
 * 通道：POST /api/a2ui/events（seedagent 核心路由）。
 * - action → 服务端面板 handler 注册表（question/questionnaire 提交）。
 * 响应体 { messages: agent_to_renderer[] } 由调用方应用（聊天面板 → Surface 注册表）。
 */

import { apiPost } from './api-client'
import { A2UI_VERSION, type CallRendererFunctionMessage } from '../components/a2ui/types'

// 纯谓词（版本硬切 / catalog 解析）实现在零依赖的 types.ts，便于 node 原生测试
export { isSupportedA2uiMessage, isSurfaceCatalogAllowed, isComponentCatalogAllowed } from '../components/a2ui/types'

/** renderer→agent 上行端点（seedagent 核心路由） */
const A2UI_EVENTS_ENDPOINT = '/api/a2ui/events'

/** 响应 messages 过滤：仅接受 v1.0 envelope（防御非协议内容混入应用链）；非空输入全部被滤掉时告警 */
function filterResponseMessages(messages: unknown): A2uiResponseMessage[] {
    if (!Array.isArray(messages)) return []
    const filtered = messages.filter((m): m is A2uiResponseMessage =>
        m != null && typeof m === 'object' && (m as { version?: unknown }).version === A2UI_VERSION)
    if (messages.length > 0 && filtered.length === 0) {
        console.warn('[A2UI] response messages all rejected by version filter:', messages)
    }
    return filtered
}

// ==================== HTTP 上行 ====================

export interface A2uiResponseMessage {
    version: string
    updateDataModel?: { surfaceId: string; path?: string; value: any }
    updateComponents?: { surfaceId: string; components: unknown[] }
    deleteSurface?: { surfaceId: string }
    callRendererFunction?: CallRendererFunctionMessage['callRendererFunction']
    [key: string]: any
}

/** 面板 action 上送；响应 messages 交调用方应用 */
export async function sendA2uiAction(input: {
    surfaceId: string
    name: string
    sourceComponentId: string
    context: Record<string, unknown>
    surfaces: Record<string, Record<string, any>>
}): Promise<A2uiResponseMessage[]> {
    const payload = await apiPost<{ messages?: A2uiResponseMessage[] }>(A2UI_EVENTS_ENDPOINT, {
        version: A2UI_VERSION,
        action: {
            name: input.name,
            surfaceId: input.surfaceId,
            sourceComponentId: input.sourceComponentId,
            timestamp: new Date().toISOString(),
            context: input.context,
        },
        surfaces: input.surfaces,
    })
    return filterResponseMessages(payload?.messages)
}
