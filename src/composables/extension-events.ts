// src/composables/extension-events.ts
// 客户端扩展事件总线：服务端扩展推送的瞬态 UI 事件（ext.goal_state / ext.tasklist_state 等）的统一订阅面。
// useChatState 按事件名前缀判别（isExtensionEvent）转发到本总线（switch default
// 分支 + attach handler + WS ext_event 各一处），各扩展视图按事件名订阅。
// 零扩展知识：总线只认事件名字符串，不感知任何具体扩展。
//
// 晚订阅重放缓存（per eventName + sessionKey）：
// 冷刷新或从 /new 首发消息时，attach/SSE 推送的 ext.* 快照可能早于扩展 UI bundle 加载/activate 完成；
// 总线为每个 (eventName, sessionKey) 保留最新一条快照（单事件上限 64 会话 LRU），
// 新监听器注册时立即回放，彻底消除「快照先到、扩展视图后挂」导致的静默丢事件。

/** 扩展事件名前缀（与服务端 EXTENSION_EVENT_PREFIX 同值，改须两仓同步）。 */
export const EXTENSION_EVENT_PREFIX = 'ext.'

/** 扩展事件判别（前缀契约）：带前缀 → 转发本总线；否则按核心事件走 switch。 */
export function isExtensionEvent(name: string): boolean {
    return name.startsWith(EXTENSION_EVENT_PREFIX)
}

/** 监听器：data = 事件载荷（SSE/WS JSON 解析产物）；sessionKey = 事件所在会话流
 *  （attach/run 流都按会话绑定，监听器据此归属到对应会话）。 */
export type ExtensionEventListener = (data: unknown, sessionKey?: string) => void

interface CachedExtensionEvent {
    data: unknown
    sessionKey?: string
    seq: number
}

const MAX_CACHED_SESSIONS_PER_EVENT = 64
const GLOBAL_CACHE_KEY = '__global__'

let eventSeq = 0
const listeners = new Map<string, Set<ExtensionEventListener>>()
const latestEvents = new Map<string, Map<string, CachedExtensionEvent>>()

/** 订阅扩展事件；返回注销函数。同名多监听器并存（都收到）；若已有缓存快照则立即回放最新态。 */
export function onExtensionEvent(
    name: string,
    fn: ExtensionEventListener,
    options?: { replay?: boolean },
): () => void {
    let set = listeners.get(name)
    if (!set) {
        set = new Set()
        listeners.set(name, set)
    }
    set.add(fn)

    if (options?.replay !== false) {
        const cached = latestEvents.get(name)
        if (cached && cached.size > 0) {
            const ordered = [...cached.values()].sort((a, b) => a.seq - b.seq)
            for (const entry of ordered) {
                try {
                    fn(entry.data, entry.sessionKey)
                } catch (e) {
                    console.error('[extension-events] replay listener failed:', name, e)
                }
            }
        }
    }

    return () => {
        set.delete(fn)
        if (set.size === 0 && listeners.get(name) === set) {
            listeners.delete(name)
        }
    }
}

/** 转发事件（useChatState 调用）：更新最新态缓存并扇出，单个监听器 throw 不饿死其余。 */
export function emitExtensionEvent(name: string, data: unknown, sessionKey?: string): void {
    let bySession = latestEvents.get(name)
    if (!bySession) {
        bySession = new Map()
        latestEvents.set(name, bySession)
    }
    const cacheKey = sessionKey ?? GLOBAL_CACHE_KEY
    bySession.delete(cacheKey)
    bySession.set(cacheKey, { data, sessionKey, seq: ++eventSeq })
    if (bySession.size > MAX_CACHED_SESSIONS_PER_EVENT) {
        const oldestKey = bySession.keys().next().value
        if (oldestKey !== undefined) bySession.delete(oldestKey)
    }

    const set = listeners.get(name)
    if (!set) return
    for (const fn of [...set]) {
        try {
            fn(data, sessionKey)
        } catch (e) {
            console.error('[extension-events] listener failed:', name, e)
        }
    }
}

/** 清除指定事件名（及可选 sessionKey）的晚订阅重放缓存。 */
export function clearExtensionEvent(name: string, sessionKey?: string): void {
    const bySession = latestEvents.get(name)
    if (!bySession) return
    if (sessionKey === undefined) {
        latestEvents.delete(name)
        return
    }
    bySession.delete(sessionKey)
    if (bySession.size === 0) latestEvents.delete(name)
}

/** 清空晚订阅重放缓存（切换网关/登出时调用）。 */
export function clearExtensionEventCache(): void {
    latestEvents.clear()
}
