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

export interface ExtensionEventSubscribeOptions {
    /** 是否在订阅瞬间回放已缓存的历史快照（默认 `true`）。 */
    replay?: boolean
    /** 仅作用于历史快照回放过滤：只回放匹配该 sessionKey 的缓存快照，不过滤后续实时事件推送。 */
    sessionKey?: string
}

interface CachedExtensionEvent {
    data: unknown
    sessionKey?: string
}

const MAX_CACHED_EVENTS = 64
const MAX_CACHED_SESSIONS_PER_EVENT = 64
const GLOBAL_CACHE_KEY = Symbol('global')
type ExtensionEventCacheKey = string | typeof GLOBAL_CACHE_KEY

const listeners = new Map<string, Set<ExtensionEventListener>>()
const latestEvents = new Map<string, Map<ExtensionEventCacheKey, CachedExtensionEvent>>()
/** 按扩展 scope 记录关联过的 ext.* 事件名，仅在全局卸载/更新/全局禁用时按扩展精准清除 latestEvents 键。 */
const subscribedEventsByExtension = new Map<string, Set<string>>()
/** 当前处于活跃状态的扩展监听器引用计数（extensionId -> Map<eventName, count>），用于跨扩展共享事件保护。 */
const activeEventsByExtension = new Map<string, Map<string, number>>()

function hasAnyActiveSubscriber(eventName: string, excludeExtensionId?: string): boolean {
    for (const [extId, events] of activeEventsByExtension) {
        if (extId !== excludeExtensionId && (events.get(eventName) ?? 0) > 0) {
            return true
        }
    }
    return false
}

/** 记录某个扩展订阅的扩展事件名（由 extension-runtime ctx.events.on 调用），返回幂等引用计数释放回调。 */
export function recordExtensionEventSubscription(extensionId: string, eventName: string): () => void {
    if (!extensionId || !isExtensionEvent(eventName)) return () => {}
    let set = subscribedEventsByExtension.get(extensionId)
    if (!set) {
        set = new Set()
        subscribedEventsByExtension.set(extensionId, set)
    }
    set.add(eventName)

    let activeCounts = activeEventsByExtension.get(extensionId)
    if (!activeCounts) {
        activeCounts = new Map()
        activeEventsByExtension.set(extensionId, activeCounts)
    }
    activeCounts.set(eventName, (activeCounts.get(eventName) ?? 0) + 1)

    let released = false
    return () => {
        if (released) return
        released = true
        if (activeEventsByExtension.get(extensionId) !== activeCounts) return
        const next = (activeCounts.get(eventName) ?? 0) - 1
        if (next > 0) {
            activeCounts.set(eventName, next)
        } else {
            activeCounts.delete(eventName)
            if (activeCounts.size === 0) {
                activeEventsByExtension.delete(extensionId)
            }
        }
    }
}

/** 仅清除指定扩展已订阅事件在 latestEvents 中的缓存快照（切 Agent 绝不调用）。
 *  - dropSubscriptions === true（如 uninstalled）：移除该扩展的活跃订阅计数并保护其他活跃扩展共享的事件缓存，同时移除历史事件名记录；
 *  - dropSubscriptions !== true（如 disabled / updated）：不粗暴抹杀存活监听器的引用计数，仅在事件已无任何活跃订阅者（计数归 0）时回收缓存。 */
export function clearExtensionEventsForExtension(extensionId: string, opts?: { dropSubscriptions?: boolean }): void {
    const dropSubscriptions = Boolean(opts?.dropSubscriptions)
    if (dropSubscriptions) {
        activeEventsByExtension.delete(extensionId)
    }
    const names = subscribedEventsByExtension.get(extensionId)
    if (!names) return
    for (const name of names) {
        if (!hasAnyActiveSubscriber(name, dropSubscriptions ? extensionId : undefined)) {
            latestEvents.delete(name)
        }
    }
    if (dropSubscriptions) {
        subscribedEventsByExtension.delete(extensionId)
    }
}

/** 清除指定会话在各扩展事件缓存中的快照（会话删除/清理时调用），内层为空时顺带回收外层事件键。 */
export function clearExtensionEventsForSession(sessionKey: string): void {
    if (!sessionKey) return
    for (const [name, bySession] of latestEvents) {
        if (bySession.delete(sessionKey) && bySession.size === 0) {
            latestEvents.delete(name)
        }
    }
}

/** 订阅扩展事件；返回注销函数。同名多监听器并存（都收到）；若已有缓存快照则立即回放最新态（可按 sessionKey 过滤回放）。 */
export function onExtensionEvent(
    name: string,
    fn: ExtensionEventListener,
    options?: ExtensionEventSubscribeOptions,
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
            if (options?.sessionKey !== undefined) {
                const target = cached.get(options.sessionKey)
                if (target) {
                    try {
                        fn(target.data, target.sessionKey)
                    } catch (e) {
                        console.error('[extension-events] replay listener failed:', name, e)
                    }
                }
            } else {
                // Map 插入序即为最近写入序；浅拷贝防止回调重入修改 Map
                for (const entry of [...cached.values()]) {
                    try {
                        fn(entry.data, entry.sessionKey)
                    } catch (e) {
                        console.error('[extension-events] replay listener failed:', name, e)
                    }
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
    if (bySession) {
        latestEvents.delete(name)
    } else {
        bySession = new Map()
    }
    latestEvents.set(name, bySession)
    if (latestEvents.size > MAX_CACHED_EVENTS) {
        const oldestEvent = latestEvents.keys().next().value
        if (oldestEvent !== undefined) latestEvents.delete(oldestEvent)
    }

    const cacheKey: ExtensionEventCacheKey = sessionKey ?? GLOBAL_CACHE_KEY
    bySession.delete(cacheKey)
    bySession.set(cacheKey, { data, sessionKey })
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

/** 清空晚订阅重放缓存（切换网关/登出时调用）。 */
export function clearExtensionEventCache(): void {
    latestEvents.clear()
    subscribedEventsByExtension.clear()
    activeEventsByExtension.clear()
}
