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
import type { ExtensionUiManifestEntry, ExtensionViewModule } from './types'

export { matchesExtensionCacheKey }

const DB_NAME = 'seed-ext-bundle-cache'
const STORE_NAME = 'bundles'
const DB_VERSION = 1
const IDB_TIMEOUT_MS = 1500

interface CachedRecord {
    slotKey: string
    hash: string
    code: string
    updatedAt: number
}

const memoryCodeCache = new Map<string, { hash: string; code: string }>()
const memoryModuleCache = new Map<string, ExtensionViewModule>()
const inflightLoads = new Map<string, Promise<ExtensionViewModule>>()
/** 按扩展维度递增的逐出代际：防止在飞任务在 evict 之后回写脏缓存。 */
const evictionEpochs = new Map<string, number>()

let dbPromise: Promise<IDBDatabase | null> | null = null

function withTimeout<T>(p: Promise<T>, fallback: T): Promise<T> {
    return new Promise((resolve) => {
        const timer = window.setTimeout(() => resolve(fallback), IDB_TIMEOUT_MS)
        p.then(
            (val) => {
                window.clearTimeout(timer)
                resolve(val)
            },
            () => {
                window.clearTimeout(timer)
                resolve(fallback)
            },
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
    return withTimeout(
        new Promise<CachedRecord | null>((resolve) => {
            try {
                const tx = db.transaction(STORE_NAME, 'readonly')
                const req = tx.objectStore(STORE_NAME).get(slotKey)
                req.onsuccess = () => resolve((req.result as CachedRecord) ?? null)
                req.onerror = () => resolve(null)
            } catch {
                resolve(null)
            }
        }),
        null,
    )
}

async function idbPut(record: CachedRecord): Promise<void> {
    const db = await openDb()
    if (!db) return
    await withTimeout(
        new Promise<void>((resolve) => {
            try {
                const tx = db.transaction(STORE_NAME, 'readwrite')
                tx.objectStore(STORE_NAME).put(record)
                tx.oncomplete = () => resolve()
                tx.onerror = () => resolve()
            } catch {
                resolve()
            }
        }),
        undefined,
    )
}

const STALE_OTHER_GATEWAY_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** 清空全部内存与 IndexedDB bundle 缓存（登出/清数据时调用）。 */
export async function clearAllBundleCache(): Promise<void> {
    for (const extId of [...evictionEpochs.keys()]) {
        evictionEpochs.set(extId, (evictionEpochs.get(extId) ?? 0) + 1)
    }
    memoryModuleCache.clear()
    memoryCodeCache.clear()
    inflightLoads.clear()
    const db = await openDb()
    if (!db) return
    await withTimeout(
        new Promise<void>((resolve) => {
            try {
                const tx = db.transaction(STORE_NAME, 'readwrite')
                tx.objectStore(STORE_NAME).clear()
                tx.oncomplete = () => resolve()
                tx.onerror = () => resolve()
            } catch {
                resolve()
            }
        }),
        undefined,
    )
}

/** 清理 IndexedDB 中当前网关已删除视图/扩展的陈旧缓存，以及超过 30 天未访问的其他网关条目。
 *  注意：仅当传入全量全局清单（pruneMissingSlots=true）时才删缺失槽位；按 (gateway, extensionId, id, hash)
 *  精确匹配，避免跨 Agent 覆盖同一扩展时误删另一 Agent 的版本缓存。 */
export async function pruneStaleGatewayBundles(
    activeEntries: readonly ExtensionUiManifestEntry[],
    opts?: { pruneMissingSlots?: boolean },
): Promise<void> {
    const db = await openDb()
    if (!db) return
    const pruneMissingSlots = opts?.pruneMissingSlots ?? true
    const gatewayPrefix = `${resolveGatewayCacheKey()}\0`
    const activeVersionKeys = new Set(
        activeEntries
            .filter((e) => e.mode === 'bundle' && e.hash)
            .map((e) => `${gatewayPrefix}${e.extensionId}\0${e.id}\0${e.hash}`),
    )
    const now = Date.now()
    await withTimeout(
        new Promise<void>((resolve) => {
            try {
                const tx = db.transaction(STORE_NAME, 'readwrite')
                const store = tx.objectStore(STORE_NAME)
                const req = store.openCursor()
                req.onsuccess = () => {
                    const cursor = req.result
                    if (!cursor) return
                    const rec = cursor.value as CachedRecord | undefined
                    const slotKey = typeof rec?.slotKey === 'string' ? rec.slotKey : String(cursor.key)
                    const isCurrentGateway = slotKey.startsWith(gatewayPrefix)
                    const expiredOtherGateway =
                        !isCurrentGateway &&
                        typeof rec?.updatedAt === 'number' &&
                        now - rec.updatedAt > STALE_OTHER_GATEWAY_TTL_MS
                    const isActiveVersion =
                        activeVersionKeys.has(slotKey)
                        || (typeof rec?.hash === 'string' && activeVersionKeys.has(`${slotKey}\0${rec.hash}`))
                    if ((pruneMissingSlots && isCurrentGateway && !isActiveVersion) || expiredOtherGateway) {
                        cursor.delete()
                    }
                    cursor.continue()
                }
                tx.oncomplete = () => resolve()
                tx.onerror = () => resolve()
            } catch {
                resolve()
            }
        }),
        undefined,
    )
}

export function resolveGatewayCacheKey(): string {
    if (effectiveGatewayMode() === 'local') return 'local-bundled'
    const settings = useUiSettingsStore()
    const base = settings.apiBaseUrl?.trim()
    if (!base) return typeof window !== 'undefined' ? window.location.origin : 'same-origin'
    return base.replace(/\/+$/, '')
}

function isSameOriginAsGateway(url: string, base: string): boolean {
    try {
        const fallbackOrigin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost'
        const gatewayOrigin = new URL(base || fallbackOrigin, fallbackOrigin).origin
        const targetOrigin = new URL(url, gatewayOrigin).origin
        return targetOrigin === gatewayOrigin
    } catch {
        return false
    }
}

async function fetchBundleSource(path: string): Promise<{ code: string; etag: string | null }> {
    if (!path.startsWith('/api/extensions/')) {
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
    return { code: await res.text(), etag }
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
        if (matchesExtensionCacheKey(k, extensionId, 'module')) memoryModuleCache.delete(k)
    }
    for (const k of [...memoryCodeCache.keys()]) {
        if (matchesExtensionCacheKey(k, extensionId, 'slot')) memoryCodeCache.delete(k)
    }
    for (const k of [...inflightLoads.keys()]) {
        if (matchesExtensionCacheKey(k, extensionId, 'module')) inflightLoads.delete(k)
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

    const startEpoch = evictionEpochs.get(entry.extensionId) ?? 0
    const isStillCurrent = () => (evictionEpochs.get(entry.extensionId) ?? 0) === startEpoch

    const task = (async () => {
        const wantHash = entry.hash!
        const slotKey = `${resolveGatewayCacheKey()}\0${entry.extensionId}\0${entry.id}\0${wantHash}`
        let code: string | null = null

        // 1. 内存源码表
        const memCode = memoryCodeCache.get(slotKey)
        if (memCode && memCode.hash === wantHash) {
            code = memCode.code
        }

        // 2. IndexedDB 持久化缓存（Android 后台重载/弱网秒开）
        if (code === null) {
            const stored = await idbGet(slotKey)
            if (stored && stored.hash === wantHash && typeof stored.code === 'string') {
                code = stored.code
                if (isStillCurrent()) {
                    memoryCodeCache.set(slotKey, { hash: wantHash, code })
                }
            }
        }

        // 3. 鉴权网络拉取 + ETag 防哈希投毒校验后写回缓存
        if (code === null) {
            const fetched = await fetchBundleSource(entry.url!)
            code = fetched.code
            const cleanEtag = fetched.etag?.replace(/^W\//i, '').replace(/^"|"$/g, '')
            const hashVerified = !cleanEtag || cleanEtag === wantHash
            if (isStillCurrent() && hashVerified) {
                memoryCodeCache.set(slotKey, { hash: wantHash, code })
                void idbPut({ slotKey, hash: wantHash, code, updatedAt: Date.now() })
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
