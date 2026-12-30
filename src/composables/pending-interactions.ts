/**
 * 待处理交互账本追踪器（纯逻辑：零组件 / DOM / 网络直接依赖，fetch 注入）。
 *
 * 契约：按扩展批量 GET /api/extensions/:extensionId/sessions/:sessionId/interactions
 * → payload { pending: string[] }（扩展内交互 id，与卡片 content.interaction.id 同域）。
 *
 * 约束：
 * - 只为「当前分支可见卡片所属的扩展」发请求，按扩展合批，不逐卡轮询；
 * - 作用域（网关身份 + 会话 + 分支）变化即中止在途请求并清空旧账本，迟到响应一律丢弃，
 *   不把别的会话 / 网关的待处理项串显到当前会话；
 * - 同扩展在飞期间的再次触发合并为「落定后补拉一轮」（防状态变更早于在飞请求
 *   落盘的陈旧窗口），不并发叠加请求；
 * - 单个扩展请求失败静默：保留其同作用域内的上次账本，交给下一次触发校准。
 */
import { shallowRef, type ShallowRef } from 'vue'
import type { InteractionCard } from '../utils/chat-interactions.ts'

export interface PendingInteractionsTarget {
    /** 作用域键（网关身份 + 会话 + 分支）：变化即作废在途请求与旧账本 */
    scope: string
    sessionId: string
    /** extensionId → 该扩展在当前分支可见的交互卡；无卡片的扩展不发请求 */
    groups: ReadonlyMap<string, readonly InteractionCard[]>
}

export interface PendingInteractionsTracker {
    /** 当前作用域各扩展的 pending 账本（extensionId → pending id 列表） */
    readonly pending: ShallowRef<ReadonlyMap<string, readonly string[]>>
    load(target: PendingInteractionsTarget): void
    dispose(): void
}

/** 响应信任边界校验：{ pending: string[] } 以外一律按空账本处理 */
export function parsePendingIds(payload: unknown): string[] {
    const pending = (payload as { pending?: unknown } | null | undefined)?.pending
    if (!Array.isArray(pending)) return []
    return pending.filter((id): id is string => typeof id === 'string' && id.length > 0)
}

interface Flight {
    controller: AbortController
    timer: ReturnType<typeof setTimeout>
    queued: boolean
}

/** 单次在途请求超时：没有新触发时不重试、不轮询 */
const STALE_FLIGHT_MS = 15_000

export function createPendingInteractionsTracker(
    fetchPending: (extensionId: string, sessionId: string, signal: AbortSignal) => Promise<unknown>,
): PendingInteractionsTracker {
    const pending = shallowRef<ReadonlyMap<string, readonly string[]>>(new Map())
    let ledgerScope = ''
    let groups: ReadonlyMap<string, readonly InteractionCard[]> = new Map()
    const flights = new Map<string, Flight>()

    const cancel = (extensionId: string): void => {
        const flight = flights.get(extensionId)
        if (!flight) return
        flights.delete(extensionId)
        clearTimeout(flight.timer)
        flight.controller.abort()
    }

    const start = (extensionId: string, sessionId: string): void => {
        const controller = new AbortController()
        const finish = (ids?: readonly string[]): void => {
            if (flights.get(extensionId) !== flight) return
            flights.delete(extensionId)
            clearTimeout(flight.timer)
            if (ids) {
                const next = new Map(pending.value)
                next.set(extensionId, ids)
                pending.value = next
            }
            if (flight.queued && groups.has(extensionId)) start(extensionId, sessionId)
        }
        const flight: Flight = {
            controller,
            timer: setTimeout(() => {
                controller.abort()
                finish()
            }, STALE_FLIGHT_MS),
            queued: false,
        }
        flights.set(extensionId, flight)
        // 各扩展独立落账/补拉；超时也释放飞行槽，不要求 HTTP 实现响应 abort。
        void Promise.resolve()
            .then(() => controller.signal.aborted ? undefined : fetchPending(extensionId, sessionId, controller.signal))
            .then(payload => finish(parsePendingIds(payload)), () => finish())
    }

    const dispose = (): void => {
        for (const extensionId of flights.keys()) cancel(extensionId)
        groups = new Map()
        ledgerScope = ''
        pending.value = new Map()
    }

    const load = (target: PendingInteractionsTarget): void => {
        if (ledgerScope !== target.scope) {
            dispose()
            ledgerScope = target.scope
        }
        groups = target.groups
        for (const extensionId of flights.keys()) {
            if (!groups.has(extensionId)) cancel(extensionId)
        }
        const stale = [...pending.value.keys()].filter(extensionId => !groups.has(extensionId))
        if (stale.length > 0) {
            const next = new Map(pending.value)
            for (const extensionId of stale) next.delete(extensionId)
            pending.value = next
        }
        for (const extensionId of groups.keys()) {
            const flight = flights.get(extensionId)
            if (flight) flight.queued = true
            else start(extensionId, target.sessionId)
        }
    }

    return { pending, load, dispose }
}
