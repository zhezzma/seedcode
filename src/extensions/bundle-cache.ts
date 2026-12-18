/**
 * 扩展前端 Bundle 加载器与持久化缓存（IndexedDB + 1.5s 超时穿透 + Blob URL import()）。
 *
 * 跨四端统一通路（桌面 seedui://、纯客户端 tauri.localhost、Android WebView、Web 同源）：
 * - 鉴权拉取：走带 Authorization Header 与 waitForLocalServerReady 门控的 fetch；
 * - 缓存键归一化：本地内置服务端固定为 "local-bundled"（免疫 18789..18798 端口浮动），
 *   同源空串归一为 window.location.origin；写新 hash 自动覆盖同槽旧值；
 * - 容错：IndexedDB 异常或 1.5s 无响应时静默穿透回内存 Map + 网络，绝不阻塞视图加载。
 */
import { useUiSettingsStore } from '../stores/setting'
import { effectiveGatewayMode, isLocalServerBootFailed, isLocalServerBooting, waitForLocalServerReady } from '../composables/local-server'
import { matchesExtensionCacheKey } from './extension-registry'
import { isSafeApiEndpoint, verifyBundleContentHash, verifyBundleEtag } from './extension-guards'
import type { ExtensionUiManifestEntry, ExtensionViewModule } from './types'

const DB_NAME = 'seed-ext-bundle-cache'
const STORE_NAME = 'bundles'
const DB_VERSION = 1
const IDB_TIMEOUT_MS = 1500

interface CachedRecord {
    slotKey: string
    hash: string
    /** 仅兼容旧库仅存 code 的历史记录；新写入只存 bytes，避免双倍持久化体积与序列化开销。 */
    code?: string
    bytes?: Uint8Array
    updatedAt: number
}

const memoryModuleCache = new Map<string, ExtensionViewModule>()
const inflightLoads = new Map<string, Promise<ExtensionViewModule>>()
/** 按扩展维度递增的逐出代际：防止在飞任务在 evict 之后回写脏缓存。 */
const evictionEpochs = new Map<string, number>()
/** 全局缓存清空代际：clearAllBundleCache() 时单调递增，防止全量清空前发起的在飞任务回写脏缓存。 */
let globalCacheEpoch = 0

let dbPromise: Promise<IDBDatabase | null> | null = null

function withTimeout<T>(p: Promise<T>, fallback: T, onTimeout?: () => void): Promise<T> {
    return new Promise((resolve) => {
        let settled = false
        const finish = (val: T) => {
            if (settled) return
            settled = true
            window.clearTimeout(timer)
            resolve(val)
        }
        const timer = window.setTimeout(() => {
            if (settled) return
            settled = true
            try {
                onTimeout?.()
            } catch {
                // ignore
            }
            resolve(fallback)
        }, IDB_TIMEOUT_MS)
        p.then(
            (val) => finish(val),
            () => finish(fallback),
        )
    })
}

function openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null)
    if (!dbPromise) {
        const pending = new Promise<IDBDatabase | null>((resolve) => {
            let settled = false
            const finish = (db: IDBDatabase | null) => {
                if (settled) {
                    if (db) {
                        try {
                            db.close()
                        } catch {
                            // ignore
                        }
                    }
                    return
                }
                settled = true
                window.clearTimeout(timer)
                resolve(db)
            }
            const timer = window.setTimeout(() => finish(null), IDB_TIMEOUT_MS)
            try {
                const req = indexedDB.open(DB_NAME, DB_VERSION)
                req.onupgradeneeded = () => {
                    const db = req.result
                    if (!db.objectStoreNames.contains(STORE_NAME)) {
                        db.createObjectStore(STORE_NAME, { keyPath: 'slotKey' })
                    }
                }
                req.onsuccess = () => finish(req.result)
                req.onerror = () => finish(null)
                req.onblocked = () => finish(null)
            } catch {
                finish(null)
            }
        }).then((db) => {
            if (!db && dbPromise === pending) {
                // 超时 / 失败 / blocked 不永久锁死缓存：清空引用允许后续调用重试
                dbPromise = null
            } else if (db) {
                db.onclose = () => {
                    if (dbPromise === pending) dbPromise = null
                }
                db.onversionchange = () => {
                    if (dbPromise === pending) dbPromise = null
                    try {
                        db.close()
                    } catch {
                        // ignore
                    }
                }
            }
            return db
        })
        dbPromise = pending
    }
    return dbPromise
}

async function idbGet(slotKey: string): Promise<CachedRecord | null> {
    const db = await openDb()
    if (!db) return null
    let tx: IDBTransaction | null = null
    return withTimeout(
        new Promise<CachedRecord | null>((resolve) => {
            try {
                tx = db.transaction(STORE_NAME, 'readonly')
                const req = tx.objectStore(STORE_NAME).get(slotKey)
                req.onsuccess = () => resolve((req.result as CachedRecord) ?? null)
                req.onerror = () => resolve(null)
                tx.onabort = () => resolve(null)
            } catch {
                resolve(null)
            }
        }),
        null,
        () => {
            try {
                tx?.abort()
            } catch {
                // ignore
            }
        },
    )
}

async function idbPut(record: CachedRecord): Promise<void> {
    const db = await openDb()
    if (!db) return
    let tx: IDBTransaction | null = null
    await withTimeout(
        new Promise<void>((resolve) => {
            try {
                tx = db.transaction(STORE_NAME, 'readwrite')
                tx.objectStore(STORE_NAME).put(record)
                tx.oncomplete = () => resolve()
                tx.onerror = () => resolve()
                tx.onabort = () => resolve()
            } catch {
                resolve()
            }
        }),
        undefined,
        () => {
            try {
                tx?.abort()
            } catch {
                // ignore
            }
        },
    )
}

async function touchIdbRecord(record: CachedRecord): Promise<void> {
    await idbPut(record)
}

const STALE_OTHER_GATEWAY_TTL_MS = 30 * 24 * 60 * 60 * 1000
/** 跨网关 30 天 TTL 与全库 LRU 上限扫描的最小间隔（启动首次 + 之后每 6 小时最多一次）。 */
const FULL_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000
/** IDB 命中回写刷新 updatedAt 的最小间隔（真 LRU：避免每次热读都写库）。 */
const LRU_TOUCH_INTERVAL_MS = 24 * 60 * 60 * 1000
/** IndexedDB bundle 缓存全局条目上限（超出按 updatedAt 淘汰非活跃最旧条目）。 */
const MAX_IDB_BUNDLE_ENTRIES = 80
let lastFullPruneAt = 0
let fullPruneInFlight = false

/** 清空全部内存与 IndexedDB bundle 缓存（登出/清数据时调用）。 */
export async function clearAllBundleCache(): Promise<void> {
    globalCacheEpoch += 1
    evictionEpochs.clear()
    memoryModuleCache.clear()
    inflightLoads.clear()
    lastFullPruneAt = 0
    const db = await openDb()
    if (!db) return
    let tx: IDBTransaction | null = null
    await withTimeout(
        new Promise<void>((resolve) => {
            try {
                tx = db.transaction(STORE_NAME, 'readwrite')
                tx.objectStore(STORE_NAME).clear()
                tx.oncomplete = () => resolve()
                tx.onerror = () => resolve()
                tx.onabort = () => resolve()
            } catch {
                resolve()
            }
        }),
        undefined,
        () => {
            try {
                tx?.abort()
            } catch {
                // ignore
            }
        },
    )
}

/** 清理 IndexedDB 中当前网关已删除视图/扩展的陈旧缓存，以及低频清理超过 30 天未访问的其他网关条目与超出上限的 LRU 旧项。
 *  注意：仅当传入全量全局清单（pruneMissingSlots=true）时才删缺失槽位；按 (gateway, extensionId, id, hash)
 *  精确匹配，避免跨 Agent 覆盖同一扩展时误删另一 Agent 的版本缓存。 */
export async function pruneStaleGatewayBundles(
    activeEntries: readonly ExtensionUiManifestEntry[],
    opts?: { pruneMissingSlots?: boolean },
): Promise<void> {
    const pruneMissingSlots = opts?.pruneMissingSlots ?? true
    const now = Date.now()
    const shouldRunFullPrune =
        !fullPruneInFlight &&
        (lastFullPruneAt === 0 || now - lastFullPruneAt >= FULL_PRUNE_INTERVAL_MS)
    if (!pruneMissingSlots && !shouldRunFullPrune) return

    if (shouldRunFullPrune) {
        fullPruneInFlight = true
    }
    try {
        const db = await openDb()
        if (!db) return
        const gatewayKey = resolveGatewayCacheKey()
        const gatewayPrefix = `${gatewayKey}\0`
        const activeVersionKeys = new Set(
            activeEntries
                .filter((e) => e.mode === 'bundle' && e.hash)
                .map((e) => `${gatewayPrefix}${e.extensionId}\0${e.id}\0${e.hash}`),
        )

        // 热路径：仅扫描当前网关键区间，openKeyCursor() 零反序列化删除失效槽位
        if (pruneMissingSlots) {
            let tx: IDBTransaction | null = null
            await withTimeout(
                new Promise<void>((resolve) => {
                    try {
                        tx = db.transaction(STORE_NAME, 'readwrite')
                        const store = tx.objectStore(STORE_NAME)
                        const range =
                            typeof IDBKeyRange !== 'undefined'
                                ? IDBKeyRange.bound(gatewayPrefix, `${gatewayKey}\u0001`, false, true)
                                : undefined
                        const req = store.openKeyCursor(range)
                        req.onsuccess = () => {
                            const cursor = req.result
                            if (!cursor) return
                            const slotKey = String(cursor.primaryKey)
                            if (slotKey.startsWith(gatewayPrefix) && !activeVersionKeys.has(slotKey)) {
                                store.delete(cursor.primaryKey)
                            }
                            cursor.continue()
                        }
                        tx.oncomplete = () => resolve()
                        tx.onerror = () => resolve()
                        tx.onabort = () => resolve()
                    } catch {
                        resolve()
                    }
                }),
                undefined,
                () => {
                    try {
                        tx?.abort()
                    } catch {
                        // ignore
                    }
                },
            )
        }

        // 低频维护路径（启动首次 / 每 6 小时一次）：跨网关 30 天 TTL 清理 + 全局 LRU 条目上限裁剪
        if (shouldRunFullPrune) {
            let tx: IDBTransaction | null = null
            let completed = false
            await withTimeout(
                new Promise<void>((resolve) => {
                    try {
                        tx = db.transaction(STORE_NAME, 'readwrite')
                        const store = tx.objectStore(STORE_NAME)
                        const survivors: Array<{ key: IDBValidKey; slotKey: string; updatedAt: number }> = []
                        const req = store.openCursor()
                        req.onsuccess = () => {
                            const cursor = req.result
                            if (!cursor) {
                                if (survivors.length > MAX_IDB_BUNDLE_ENTRIES) {
                                    let excess = survivors.length - MAX_IDB_BUNDLE_ENTRIES
                                    const evictable = survivors
                                        .filter((item) => !activeVersionKeys.has(item.slotKey))
                                        .sort((a, b) => a.updatedAt - b.updatedAt)
                                    for (const item of evictable) {
                                        if (excess <= 0) break
                                        store.delete(item.key)
                                        excess -= 1
                                    }
                                }
                                return
                            }
                            const rec = cursor.value as CachedRecord | undefined
                            const slotKey = typeof rec?.slotKey === 'string' ? rec.slotKey : String(cursor.key)
                            const isCurrentGateway = slotKey.startsWith(gatewayPrefix)
                            const updatedAt =
                                typeof rec?.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0
                            const expiredOtherGateway =
                                !isCurrentGateway &&
                                updatedAt > 0 &&
                                now - updatedAt > STALE_OTHER_GATEWAY_TTL_MS
                            if (expiredOtherGateway) {
                                cursor.delete()
                            } else {
                                survivors.push({ key: cursor.primaryKey, slotKey, updatedAt })
                            }
                            cursor.continue()
                        }
                        tx.oncomplete = () => {
                            completed = true
                            resolve()
                        }
                        tx.onerror = () => resolve()
                        tx.onabort = () => resolve()
                    } catch {
                        resolve()
                    }
                }),
                undefined,
                () => {
                    try {
                        tx?.abort()
                    } catch {
                        // ignore
                    }
                },
            )
            if (completed) {
                lastFullPruneAt = now
            }
        }
    } finally {
        if (shouldRunFullPrune) {
            fullPruneInFlight = false
        }
    }
}

export function resolveGatewayCacheKey(): string {
    if (effectiveGatewayMode() === 'local') return 'local-bundled'
    const settings = useUiSettingsStore()
    const base = settings.apiBaseUrl?.trim()
    if (!base) return typeof window !== 'undefined' ? window.location.origin : 'same-origin'
    return base.replace(/\/+$/, '')
}

async function fetchBundleSource(path: string): Promise<{ code: string; bytes: Uint8Array; etag: string | null }> {
    if (!path.startsWith('/api/extensions/') || !isSafeApiEndpoint(path)) {
        throw new Error(`Invalid extension UI bundle URL (must be relative /api/extensions/...): ${path}`)
    }
    if (isLocalServerBooting()) await waitForLocalServerReady()
    if (isLocalServerBootFailed()) {
        throw new Error(`Local server boot failed; aborted fetching extension UI bundle: ${path}`)
    }
    const settings = useUiSettingsStore()
    const base = (settings.apiBaseUrl?.trim() ?? '').replace(/\/+$/, '')
    const url = `${base}${path}`
    const headers: Record<string, string> = {}
    if (settings.token?.trim()) {
        headers['Authorization'] = `Bearer ${settings.token.trim()}`
    }
    const res = await fetch(url, { method: 'GET', headers })
    if (!res.ok) {
        throw new Error(`Failed to fetch extension UI bundle (${res.status}): ${path}`)
    }
    const etag = res.headers.get('etag')?.trim() || null
    const bytes =
        typeof res.arrayBuffer === 'function'
            ? new Uint8Array(await res.arrayBuffer())
            : new TextEncoder().encode(await res.text())
    const code = new TextDecoder().decode(bytes)
    return { code, bytes, etag }
}

async function importCodeAsEsm(code: string, extId: string, viewId: string): Promise<ExtensionViewModule> {
    const annotated = `${code}\n//# sourceURL=seed-ext://${encodeURIComponent(extId)}/${encodeURIComponent(viewId)}.mjs`
    const blobUrl = URL.createObjectURL(new Blob([annotated], { type: 'text/javascript' }))
    try {
        const ns = (await import(/* @vite-ignore */ blobUrl)) as {
            default?: ExtensionViewModule
            __css?: string
            activate?: ExtensionViewModule['activate']
            open?: ExtensionViewModule['open']
            mount?: ExtensionViewModule['mount']
        }
        const mod: ExtensionViewModule = ns.default && typeof ns.default === 'object'
            ? { ...ns.default }
            : {
                ...(ns.activate ? { activate: ns.activate } : {}),
                ...(ns.open ? { open: ns.open } : {}),
                ...(ns.mount ? { mount: ns.mount } : {}),
            }
        if (typeof ns.__css === 'string' && !mod.__css) {
            mod.__css = ns.__css
        }
        return mod
    } finally {
        URL.revokeObjectURL(blobUrl)
    }
}

export function viewCacheKey(entry: Pick<ExtensionUiManifestEntry, 'extensionId' | 'id' | 'hash'>): string {
    return `${resolveGatewayCacheKey()}\0${entry.extensionId}\0${entry.id}\0${entry.hash ?? ''}`
}

/** 同步读取已加载模块（供 VirtualMessageList 零异步跳变挂载）。 */
export function getLoadedViewModule(entry: Pick<ExtensionUiManifestEntry, 'extensionId' | 'id' | 'hash'>): ExtensionViewModule | undefined {
    if (!entry.hash) return undefined
    return memoryModuleCache.get(viewCacheKey(entry))
}

/** 清理某个扩展的全部内存模块缓存（热禁用或热更新时调用）。 */
export function evictExtensionModuleCache(extensionId: string): void {
    evictionEpochs.set(extensionId, (evictionEpochs.get(extensionId) ?? 0) + 1)
    for (const k of [...memoryModuleCache.keys()]) {
        if (matchesExtensionCacheKey(k, extensionId)) memoryModuleCache.delete(k)
    }
    for (const k of [...inflightLoads.keys()]) {
        if (matchesExtensionCacheKey(k, extensionId)) inflightLoads.delete(k)
    }
}

/** 加载扩展前端视图模块（内存命中 → IndexedDB hash 命中 → 鉴权网络拉取 + 落盘）。 */
export async function loadExtensionViewModule(entry: ExtensionUiManifestEntry): Promise<ExtensionViewModule> {
    if (!entry.url) {
        throw new Error(`Extension view ${entry.extensionId}/${entry.id} has no bundle url`)
    }
    if (!entry.hash) {
        throw new Error(`Extension view ${entry.extensionId}/${entry.id} is missing content hash`)
    }
    const modKey = viewCacheKey(entry)
    const cachedMod = memoryModuleCache.get(modKey)
    if (cachedMod) return cachedMod

    const inflight = inflightLoads.get(modKey)
    if (inflight) return inflight

    const startGlobalEpoch = globalCacheEpoch
    const startEpoch = evictionEpochs.get(entry.extensionId) ?? 0
    const isStillCurrent = () =>
        globalCacheEpoch === startGlobalEpoch &&
        (evictionEpochs.get(entry.extensionId) ?? 0) === startEpoch

    const task = (async () => {
        const wantHash = entry.hash!
        const bundleLabel = `${entry.extensionId}/${entry.id}`
        const slotKey = `${resolveGatewayCacheKey()}\0${entry.extensionId}\0${entry.id}\0${wantHash}`
        let code: string | null = null

        // 1. IndexedDB 持久化缓存（Android 后台重载/弱网秒开；读取时复核内容 SHA-256，校验不通过穿透回网络）
        const stored = await idbGet(slotKey)
        if (stored && stored.hash === wantHash) {
            try {
                let verifiedBytes: Uint8Array | null = null
                if (stored.bytes instanceof Uint8Array) {
                    verifyBundleContentHash(stored.bytes, wantHash, bundleLabel)
                    verifiedBytes = stored.bytes
                    code = new TextDecoder().decode(stored.bytes)
                } else if (typeof stored.code === 'string') {
                    const encoded = new TextEncoder().encode(stored.code)
                    verifyBundleContentHash(encoded, wantHash, bundleLabel)
                    verifiedBytes = encoded
                    code = stored.code
                }
                if (code !== null && verifiedBytes && isStillCurrent()) {
                    const now = Date.now()
                    const lastTouch =
                        typeof stored.updatedAt === 'number' && Number.isFinite(stored.updatedAt)
                            ? stored.updatedAt
                            : 0
                    if (now - lastTouch >= LRU_TOUCH_INTERVAL_MS) {
                        void touchIdbRecord({ slotKey, hash: wantHash, bytes: verifiedBytes, updatedAt: now })
                    }
                }
            } catch {
                code = null
            }
        }

        // 2. 鉴权网络拉取 + ETag 冲突拦截 + 逐字节 SHA-256 内容校验（fail-closed：失败立即抛错，绝不执行、绝不写缓存）
        if (code === null) {
            const fetched = await fetchBundleSource(entry.url!)
            verifyBundleEtag(fetched.etag, wantHash, bundleLabel)
            verifyBundleContentHash(fetched.bytes, wantHash, bundleLabel)
            code = fetched.code
            if (isStillCurrent()) {
                void idbPut({ slotKey, hash: wantHash, bytes: fetched.bytes, updatedAt: Date.now() })
            }
        }

        if (!isStillCurrent()) {
            throw new Error(`Extension bundle "${entry.extensionId}/${entry.id}" was evicted before evaluation`)
        }
        const mod = await importCodeAsEsm(code, entry.extensionId, entry.id)
        if (isStillCurrent()) {
            memoryModuleCache.set(modKey, mod)
            return mod
        }
        throw new Error(`Extension bundle "${entry.extensionId}/${entry.id}" was evicted during evaluation`)
    })()

    inflightLoads.set(modKey, task)
    try {
        return await task
    } finally {
        if (inflightLoads.get(modKey) === task) {
            inflightLoads.delete(modKey)
        }
    }
}
