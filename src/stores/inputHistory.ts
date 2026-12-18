import { defineStore } from 'pinia'

export const INPUT_HISTORY_STORAGE_KEY = 'seedcode_input_history'
export const INPUT_DRAFTS_STORAGE_KEY = 'seedcode_input_drafts'
export const INPUT_DRAFT_ATTACHMENTS_STORAGE_KEY = 'seedcode_input_draft_attachments'
export const INPUT_HISTORY_ORDER_STORAGE_KEY = 'seedcode_input_history_order'
export const INPUT_DRAFTS_ORDER_STORAGE_KEY = 'seedcode_input_drafts_order'
export const INPUT_DRAFT_ATTACHMENTS_ORDER_STORAGE_KEY = 'seedcode_input_draft_attachments_order'
export const INPUT_HISTORY_MAX = 100
export const MAX_TOTAL_SESSIONS = 150
/** 单条输入历史长度上限（避免粘贴大段日志反复撑爆 localStorage） */
export const INPUT_HISTORY_ENTRY_MAX_LENGTH = 4000
/** 输入历史落盘总预算（UTF-16 字符数）：超预算按显式 LRU 从最早会话淘汰，仅影响落盘 */
export const INPUT_HISTORY_TOTAL_MAX_LENGTH = 1 * 1024 * 1024
export const INPUT_DRAFT_MAX_LENGTH = 20000
/** 文本草稿落盘总预算（UTF-16 字符数）：防止 150*20k=3MB 叠加附件与历史撑爆 5MB localStorage 配额 */
export const INPUT_DRAFTS_TOTAL_MAX_LENGTH = 1 * 1024 * 1024
/** 单会话附件草稿序列化长度上限：超限跳过落盘（内存保留，切会话可恢复，仅刷新后丢） */
export const INPUT_DRAFT_ATTACHMENTS_MAX_LENGTH = 2 * 1024 * 1024
/** 附件草稿落盘总预算：防止多会话累计撑爆 localStorage 配额（超预算从最早写入的会话开始整会话淘汰，仅影响落盘） */
export const INPUT_DRAFT_ATTACHMENTS_TOTAL_MAX_LENGTH = 2.5 * 1024 * 1024

/** 按 store 实例隔离的元数据（不跨 createPinia() 串状态）：
 *  - unpersistableKeySets：序列化超限的 session key，内存保留但跳过落盘，刷新后丢；
 *  - serializedAttachmentCaches：每个 session 附件草稿的已序列化 JSON 串缓存，
 *    供 setDraftAttachments 判重与 persistDraftAttachments 直接复用，避免重复 MB 级 JSON.stringify。 */
const unpersistableKeySets = new WeakMap<object, Set<string>>()
const serializedAttachmentCaches = new WeakMap<object, Map<string, string>>()

const getUnpersistableKeys = (store: object): Set<string> => {
    let keys = unpersistableKeySets.get(store)
    if (!keys) {
        keys = new Set<string>()
        unpersistableKeySets.set(store, keys)
    }
    return keys
}

const getSerializedAttachmentCache = (store: object): Map<string, string> => {
    let cache = serializedAttachmentCaches.get(store)
    if (!cache) {
        cache = new Map<string, string>()
        serializedAttachmentCaches.set(store, cache)
    }
    return cache
}

/** 按网关条目 id 取 /new 草稿哨兵 key（id 由调用方从激活条目取：store 不感知网关，避免循环依赖）。 */
export const newSessionDraftKeyFor = (gatewayId: string): string => `__new_session_${gatewayId}__`

export interface InputHistoryState {
    histories: Record<string, string[]>
    drafts: Record<string, string>
    draftAttachments: Record<string, PersistedDraftAttachment[]>
    historyOrder: string[]
    draftOrder: string[]
    attachmentOrder: string[]
}

/** 持久化的附件草稿条目（仅存服务端已上传的元数据，无 base64/正文；id 为运行时标识不落盘） */
export interface PersistedDraftAttachment {
    name: string
    mimeType: string
    url: string
    path: string
    size: number
}

const getStorage = (): Storage | null => {
    if (typeof localStorage === 'undefined') return null
    return localStorage
}

const parseOrderList = (raw: string | null | undefined): string[] => {
    if (!raw) return []
    try {
        const parsed = JSON.parse(raw)
        if (!Array.isArray(parsed)) return []
        const seen = new Set<string>()
        const result: string[] = []
        for (const item of parsed) {
            if (typeof item === 'string' && item && !seen.has(item)) {
                seen.add(item)
                result.push(item)
            }
        }
        return result
    } catch {
        return []
    }
}

/** 将已持久化 order 与 record 实际键集合对齐：剔除无效键、补齐旧无序数据中遗漏的键 */
const reconcileOrder = <T>(record: Record<string, T>, order?: string[]): string[] => {
    const result: string[] = []
    const seen = new Set<string>()
    if (order) {
        for (const key of order) {
            if (key in record && !seen.has(key)) {
                seen.add(key)
                result.push(key)
            }
        }
    }
    for (const key of Object.keys(record)) {
        if (!seen.has(key)) {
            seen.add(key)
            result.push(key)
        }
    }
    return result
}

const touchOrder = (order: string[], key: string) => {
    const idx = order.indexOf(key)
    if (idx !== -1) order.splice(idx, 1)
    order.push(key)
}

const removeFromOrder = (order: string[], key: string) => {
    const idx = order.indexOf(key)
    if (idx !== -1) order.splice(idx, 1)
}

/** 按显式 LRU 顺序从头部淘汰超出上限的会话，严禁淘汰当前正在写入的 protectedKey */
const pruneOldestSessions = <T>(
    record: Record<string, T>,
    order?: string[],
    max = MAX_TOTAL_SESSIONS,
    protectedKey?: string,
) => {
    const reconciled = reconcileOrder(record, order)
    if (order) {
        order.splice(0, order.length, ...reconciled)
    }
    const targetOrder = order ?? reconciled
    let excess = targetOrder.length - max
    if (excess <= 0) return

    let i = 0
    while (excess > 0 && i < targetOrder.length) {
        const candidate = targetOrder[i]
        if (protectedKey !== undefined && candidate === protectedKey) {
            i++
            continue
        }
        delete record[candidate]
        targetOrder.splice(i, 1)
        excess--
    }
}

const normalizeHistoryRecord = (
    value: unknown,
    order?: string[],
): { record: Record<string, string[]>; order: string[] } => {
    if (!value || typeof value !== 'object') return { record: {}, order: [] }

    const normalized: Record<string, string[]> = {}
    for (const [sessionKey, entries] of Object.entries(value)) {
        if (!sessionKey || !Array.isArray(entries)) continue

        const cleaned = entries
            .filter((entry): entry is string => typeof entry === 'string')
            .map(entry => entry.trim().slice(0, INPUT_HISTORY_ENTRY_MAX_LENGTH))
            .filter(Boolean)
            .slice(-INPUT_HISTORY_MAX)

        if (cleaned.length > 0) {
            normalized[sessionKey] = cleaned
        }
    }

    const nextOrder = reconcileOrder(normalized, order)
    pruneOldestSessions(normalized, nextOrder)
    return { record: normalized, order: nextOrder }
}

const normalizeDraftRecord = (
    value: unknown,
    order?: string[],
): { record: Record<string, string>; order: string[] } => {
    if (!value || typeof value !== 'object') return { record: {}, order: [] }

    const normalized: Record<string, string> = {}
    for (const [sessionKey, draft] of Object.entries(value)) {
        if (!sessionKey || typeof draft !== 'string') continue

        const truncated = draft.slice(0, INPUT_DRAFT_MAX_LENGTH)
        if (truncated) {
            normalized[sessionKey] = truncated
        }
    }

    const nextOrder = reconcileOrder(normalized, order)
    pruneOldestSessions(normalized, nextOrder)
    return { record: normalized, order: nextOrder }
}

const normalizeDraftAttachmentsRecord = (
    value: unknown,
    order?: string[],
): { record: Record<string, PersistedDraftAttachment[]>; order: string[] } => {
    if (!value || typeof value !== 'object') return { record: {}, order: [] }

    const normalized: Record<string, PersistedDraftAttachment[]> = {}
    for (const [sessionKey, list] of Object.entries(value)) {
        if (!sessionKey || !Array.isArray(list)) continue

        const cleaned = (list as unknown[])
            .filter((entry): entry is PersistedDraftAttachment =>
                !!entry && typeof entry === 'object'
                && typeof (entry as Record<string, unknown>).name === 'string'
                && typeof (entry as Record<string, unknown>).mimeType === 'string'
                && typeof (entry as Record<string, unknown>).url === 'string'
                && ((entry as Record<string, unknown>).url as string).length > 0
                && typeof (entry as Record<string, unknown>).path === 'string'
                && ((entry as Record<string, unknown>).path as string).length > 0
                && typeof (entry as Record<string, unknown>).size === 'number'
                && Number.isFinite((entry as Record<string, unknown>).size))

        if (cleaned.length > 0) {
            normalized[sessionKey] = cleaned
        }
    }

    const nextOrder = reconcileOrder(normalized, order)
    return { record: normalized, order: nextOrder }
}

const loadHistoryStateWithOrder = (
    storage: Storage | null | undefined,
): { histories: InputHistoryState['histories']; historyOrder: string[] } => {
    try {
        const raw = storage?.getItem(INPUT_HISTORY_STORAGE_KEY)
        if (!raw) return { histories: {}, historyOrder: [] }
        const storedOrder = parseOrderList(storage?.getItem(INPUT_HISTORY_ORDER_STORAGE_KEY))
        const { record, order } = normalizeHistoryRecord(JSON.parse(raw), storedOrder)
        return { histories: record, historyOrder: order }
    } catch (error) {
        console.error('Failed to load input history:', error)
        return { histories: {}, historyOrder: [] }
    }
}

const loadDraftsWithOrder = (
    storage: Storage | null | undefined,
): { drafts: Record<string, string>; draftOrder: string[] } => {
    try {
        const raw = storage?.getItem(INPUT_DRAFTS_STORAGE_KEY)
        if (!raw) return { drafts: {}, draftOrder: [] }
        const storedOrder = parseOrderList(storage?.getItem(INPUT_DRAFTS_ORDER_STORAGE_KEY))
        const { record, order } = normalizeDraftRecord(JSON.parse(raw), storedOrder)
        return { drafts: record, draftOrder: order }
    } catch (error) {
        console.error('Failed to load input drafts:', error)
        return { drafts: {}, draftOrder: [] }
    }
}

const loadDraftAttachmentsWithOrder = (
    storage: Storage | null | undefined,
): { draftAttachments: Record<string, PersistedDraftAttachment[]>; attachmentOrder: string[] } => {
    try {
        const raw = storage?.getItem(INPUT_DRAFT_ATTACHMENTS_STORAGE_KEY)
        if (!raw) return { draftAttachments: {}, attachmentOrder: [] }
        const storedOrder = parseOrderList(storage?.getItem(INPUT_DRAFT_ATTACHMENTS_ORDER_STORAGE_KEY))
        const { record, order } = normalizeDraftAttachmentsRecord(JSON.parse(raw), storedOrder)
        return { draftAttachments: record, attachmentOrder: order }
    } catch (error) {
        console.error('Failed to load input draft attachments:', error)
        return { draftAttachments: {}, attachmentOrder: [] }
    }
}

/** 按显式 LRU 顺序做总字节预算裁剪后序列化为 JSON 对象串（严禁淘汰 protectedKey，仅影响落盘） */
const serializeRecordWithBudget = <T>(
    record: Record<string, T>,
    order: string[],
    totalBudget: number,
    protectedKey?: string,
): { serialized: string; keptKeys: string[] } => {
    const entries: Array<{ key: string; serialized: string }> = []
    let totalLength = 2 // "{}"
    for (const k of order) {
        if (!(k in record)) continue
        const entry = `${JSON.stringify(k)}:${JSON.stringify(record[k])}`
        totalLength += entry.length + (entries.length > 0 ? 1 : 0)
        entries.push({ key: k, serialized: entry })
    }

    const kept: Array<{ key: string; serialized: string }> = []
    let remainingCount = entries.length
    for (const item of entries) {
        if (
            totalLength > totalBudget
            && (protectedKey === undefined || item.key !== protectedKey)
        ) {
            totalLength -= item.serialized.length + (remainingCount > 1 ? 1 : 0)
            remainingCount--
            continue
        }
        kept.push(item)
    }

    return {
        serialized: `{${kept.map(e => e.serialized).join(',')}}`,
        keptKeys: kept.map(e => e.key),
    }
}

export const useInputHistoryStore = defineStore('input-history', {
    state: (): InputHistoryState => {
        const storage = getStorage()
        const { histories, historyOrder } = loadHistoryStateWithOrder(storage)
        const { drafts, draftOrder } = loadDraftsWithOrder(storage)
        const { draftAttachments, attachmentOrder } = loadDraftAttachmentsWithOrder(storage)
        return {
            histories,
            drafts,
            draftAttachments,
            historyOrder,
            draftOrder,
            attachmentOrder,
        }
    },

    getters: {
        getHistory: (state) => (sessionKey: string): string[] => {
            if (!sessionKey) return []
            return state.histories[sessionKey] ?? []
        },

        getDraft: (state) => (sessionKey: string): string => {
            return state.drafts[sessionKey] ?? ''
        },

        getDraftAttachments: (state) => (sessionKey: string): PersistedDraftAttachment[] => {
            return state.draftAttachments[sessionKey] ?? []
        },
    },

    actions: {
        persistHistories(protectedKey?: string) {
            try {
                const storage = getStorage()
                if (!storage) return

                if (Object.keys(this.histories).length === 0) {
                    storage.removeItem(INPUT_HISTORY_STORAGE_KEY)
                    storage.removeItem(INPUT_HISTORY_ORDER_STORAGE_KEY)
                } else {
                    this.historyOrder = reconcileOrder(this.histories, this.historyOrder)
                    const { serialized, keptKeys } = serializeRecordWithBudget(
                        this.histories,
                        this.historyOrder,
                        INPUT_HISTORY_TOTAL_MAX_LENGTH,
                        protectedKey,
                    )
                    if (keptKeys.length === 0) {
                        storage.removeItem(INPUT_HISTORY_STORAGE_KEY)
                        storage.removeItem(INPUT_HISTORY_ORDER_STORAGE_KEY)
                    } else {
                        storage.setItem(INPUT_HISTORY_STORAGE_KEY, serialized)
                        storage.setItem(INPUT_HISTORY_ORDER_STORAGE_KEY, JSON.stringify(keptKeys))
                    }
                }
            } catch (error) {
                console.error('Failed to persist input history:', error)
            }
        },

        persistDrafts(protectedKey?: string) {
            try {
                const storage = getStorage()
                if (!storage) return

                if (Object.keys(this.drafts).length === 0) {
                    storage.removeItem(INPUT_DRAFTS_STORAGE_KEY)
                    storage.removeItem(INPUT_DRAFTS_ORDER_STORAGE_KEY)
                } else {
                    this.draftOrder = reconcileOrder(this.drafts, this.draftOrder)
                    const { serialized, keptKeys } = serializeRecordWithBudget(
                        this.drafts,
                        this.draftOrder,
                        INPUT_DRAFTS_TOTAL_MAX_LENGTH,
                        protectedKey,
                    )
                    if (keptKeys.length === 0) {
                        storage.removeItem(INPUT_DRAFTS_STORAGE_KEY)
                        storage.removeItem(INPUT_DRAFTS_ORDER_STORAGE_KEY)
                    } else {
                        storage.setItem(INPUT_DRAFTS_STORAGE_KEY, serialized)
                        storage.setItem(INPUT_DRAFTS_ORDER_STORAGE_KEY, JSON.stringify(keptKeys))
                    }
                }
            } catch (error) {
                console.error('Failed to persist input drafts:', error)
            }
        },

        /** 附件草稿落盘：超限会话跳过；剩余条目超总预算时按显式 LRU 顺序从头部整会话淘汰（严禁淘汰 protectedKey，内存保留） */
        persistDraftAttachments(storage?: Storage, protectedKey?: string) {
            try {
                const target = storage ?? getStorage()
                if (!target) return

                // 优先复用按实例缓存的已序列化附件串，并按显式 attachmentOrder 累计精确总长；淘汰只做 O(1) 减法
                const unpersistableKeys = getUnpersistableKeys(this)
                const serializedCache = getSerializedAttachmentCache(this)
                this.attachmentOrder = reconcileOrder(this.draftAttachments, this.attachmentOrder)
                const entries: Array<{ key: string; serialized: string }> = []
                let totalLength = 2 // "{}"
                for (const k of this.attachmentOrder) {
                    if (unpersistableKeys.has(k)) continue
                    const v = this.draftAttachments[k]
                    if (!v) continue
                    let serializedValue = serializedCache.get(k)
                    if (serializedValue === undefined) {
                        serializedValue = JSON.stringify(v)
                        serializedCache.set(k, serializedValue)
                    }
                    const entry = `${JSON.stringify(k)}:${serializedValue}`
                    totalLength += entry.length + (entries.length > 0 ? 1 : 0)
                    entries.push({ key: k, serialized: entry })
                }

                const kept: Array<{ key: string; serialized: string }> = []
                let remainingCount = entries.length
                for (const item of entries) {
                    if (
                        totalLength > INPUT_DRAFT_ATTACHMENTS_TOTAL_MAX_LENGTH
                        && (protectedKey === undefined || item.key !== protectedKey)
                    ) {
                        totalLength -= item.serialized.length + (remainingCount > 1 ? 1 : 0)
                        remainingCount--
                        continue
                    }
                    kept.push(item)
                }

                if (kept.length === 0) {
                    target.removeItem(INPUT_DRAFT_ATTACHMENTS_STORAGE_KEY)
                    target.removeItem(INPUT_DRAFT_ATTACHMENTS_ORDER_STORAGE_KEY)
                } else {
                    const serialized = `{${kept.map(e => e.serialized).join(',')}}`
                    target.setItem(INPUT_DRAFT_ATTACHMENTS_STORAGE_KEY, serialized)
                    target.setItem(
                        INPUT_DRAFT_ATTACHMENTS_ORDER_STORAGE_KEY,
                        JSON.stringify(kept.map(e => e.key)),
                    )
                }
            } catch (error) {
                console.error('Failed to persist input draft attachments:', error)
            }
        },

        pushHistory(sessionKey: string, text: string) {
            const key = sessionKey.trim()
            const trimmed = text.trim().slice(0, INPUT_HISTORY_ENTRY_MAX_LENGTH)
            if (!key || !trimmed) return

            const history = [...(this.histories[key] ?? [])]
            // 去重：连续相同输入不重复写入
            if (history.length > 0 && history[history.length - 1] === trimmed) return

            history.push(trimmed)
            if (history.length > INPUT_HISTORY_MAX) {
                history.splice(0, history.length - INPUT_HISTORY_MAX)
            }

            this.histories[key] = history
            touchOrder(this.historyOrder, key)
            pruneOldestSessions(this.histories, this.historyOrder, MAX_TOTAL_SESSIONS, key)
            this.persistHistories(key)
        },

        /** 记录 session 当前输入框内容（草稿）；空文本表示清除 */
        setDraft(sessionKey: string, text: string) {
            const key = sessionKey.trim()
            if (!key) return

            const value = text.slice(0, INPUT_DRAFT_MAX_LENGTH)
            if (!value) {
                if (key in this.drafts) {
                    delete this.drafts[key]
                    removeFromOrder(this.draftOrder, key)
                    this.persistDrafts()
                }
                return
            }

            if (this.drafts[key] === value) return
            this.drafts[key] = value
            touchOrder(this.draftOrder, key)
            pruneOldestSessions(this.drafts, this.draftOrder, MAX_TOTAL_SESSIONS, key)
            this.persistDrafts(key)
        },

        /** 记录 session 当前输入框附件（草稿）：仅持久化已上传至服务端的元数据，/new 本地暂存文件不落盘。 */
        setDraftAttachments(sessionKey: string, list: Array<Partial<PersistedDraftAttachment> & { id?: string }>) {
            const key = sessionKey.trim()
            if (!key) return

            const value: PersistedDraftAttachment[] = list
                .filter((a): a is PersistedDraftAttachment =>
                    !!a && typeof a.name === 'string'
                    && typeof a.mimeType === 'string'
                    && typeof a.url === 'string' && a.url.length > 0
                    && typeof a.path === 'string' && a.path.length > 0
                    && typeof a.size === 'number' && Number.isFinite(a.size))
                .map(({ name, mimeType, url, path, size }) => ({ name, mimeType, url, path, size }))

            const unpersistableKeys = getUnpersistableKeys(this)
            const serializedCache = getSerializedAttachmentCache(this)

            if (value.length === 0) {
                unpersistableKeys.delete(key)
                serializedCache.delete(key)
                if (key in this.draftAttachments) {
                    delete this.draftAttachments[key]
                    removeFromOrder(this.attachmentOrder, key)
                    this.persistDraftAttachments()
                }
                return
            }

            const serialized = JSON.stringify(value)

            // 去重早退（含超限内存副本的重复写入）：复用序列化缓存，不得触碰 unpersistable 标记
            if (key in this.draftAttachments) {
                let existingSerialized = serializedCache.get(key)
                if (existingSerialized === undefined) {
                    existingSerialized = JSON.stringify(this.draftAttachments[key])
                    serializedCache.set(key, existingSerialized)
                }
                if (existingSerialized === serialized) return
            }

            serializedCache.set(key, serialized)

            if (serialized.length > INPUT_DRAFT_ATTACHMENTS_MAX_LENGTH) {
                // 超限：内存保留（切会话可从 store 恢复），仅跳过落盘（刷新后丢）；
                // 立即 persistDraftAttachments 一次以排除残留的旧存储条目
                unpersistableKeys.add(key)
                this.draftAttachments[key] = value
                touchOrder(this.attachmentOrder, key)
                this.persistDraftAttachments(undefined, key)
                return
            }

            unpersistableKeys.delete(key)
            this.draftAttachments[key] = value
            touchOrder(this.attachmentOrder, key)
            this.persistDraftAttachments(undefined, key)
        },

        removeSessionHistory(sessionKey: string) {
            const key = sessionKey.trim()
            if (!key) return

            const hasHistory = key in this.histories
            const hasDraft = key in this.drafts
            const hasAttachments = key in this.draftAttachments
            if (!hasHistory && !hasDraft && !hasAttachments) return

            getUnpersistableKeys(this).delete(key)
            getSerializedAttachmentCache(this).delete(key)
            if (hasHistory) {
                delete this.histories[key]
                removeFromOrder(this.historyOrder, key)
                this.persistHistories()
            }
            if (hasDraft) {
                // 会话已删除，其输入草稿与附件草稿一并清理
                delete this.drafts[key]
                removeFromOrder(this.draftOrder, key)
                this.persistDrafts()
            }
            if (hasAttachments) {
                delete this.draftAttachments[key]
                removeFromOrder(this.attachmentOrder, key)
                this.persistDraftAttachments()
            }
        },

        clearAll() {
            const hadHistories = Object.keys(this.histories).length > 0
            const hadDrafts = Object.keys(this.drafts).length > 0
            const hadAttachments = Object.keys(this.draftAttachments).length > 0
            this.histories = {}
            this.drafts = {}
            this.draftAttachments = {}
            this.historyOrder = []
            this.draftOrder = []
            this.attachmentOrder = []
            getUnpersistableKeys(this).clear()
            getSerializedAttachmentCache(this).clear()
            if (hadHistories) this.persistHistories()
            if (hadDrafts) this.persistDrafts()
            if (hadAttachments) this.persistDraftAttachments()
        },
    },
})
