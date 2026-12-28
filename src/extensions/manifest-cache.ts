/**
 * manifest-cache.ts — 扩展 UI 清单（ui-manifest）浏览器持久化缓存、规范化比对与状态机辅助（纯 TypeScript，零 Vue/Router 依赖）。
 *
 * 能力：
 * - 按 gatewayKey + (global | agentId) 分桶持久化到 localStorage（首帧同步读取，0ms 唤醒 UI）；
 * - 30 天 TTL + 时钟回拨防护 + 最大 24 条 LRU 上限 + QuotaExceededError 自适应淘汰；
 * - 递归稳定序列化对比 areManifestViewsEqual，后台对账无变更时跳过状态提交与重渲；
 * - 严格入口校验 + 原型污染防御（Object.create(null) + 不安全键过滤）。
 */
import type { ExtensionUiManifestEntry, ExtensionUiManifestResponse } from './types.ts'
import { isSafeApiEndpoint, sanitizeExtensionSvg } from './extension-guards.ts'

const MANIFEST_CACHE_SCHEMA_VERSION = 1
export const MANIFEST_CACHE_STORAGE_KEY = 'seed-ext-ui-manifest-cache:v1'
export const MANIFEST_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const MANIFEST_CACHE_MAX_ENTRIES = 24
export const MANIFEST_CACHE_REWRITE_THROTTLE_MS = 60 * 60 * 1000
export const MANIFEST_CACHE_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const VALID_VIEW_MODES = new Set(['bundle', 'declarative'])
const SESSION_CATEGORY_VIEW_SLOTS = new Set([
    'chat-header-action', 'chat-header-center', 'chat-mobile-top', 'chat-dock',
    'chat-message-footer', 'chat-input-action', 'workspace-tab', 'session-settings',
])
const VALID_MODAL_SIZES = new Set(['sm', 'md', 'lg', 'xl'])
const MATCH_STRING_ARRAY_FIELDS = ['toolNames', 'toolNamePrefixes', 'excludeToolNames', 'customTypes'] as const

export interface CachedManifestRecord {
    sdkVersion: number
    views: ExtensionUiManifestEntry[]
    updatedAt: number
}

export interface StorageLike {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
    removeItem(key: string): void
}

interface ManifestCacheEnvelope {
    version: number
    entries: Record<string, CachedManifestRecord>
}

function createEmptyEntriesMap(): Record<string, CachedManifestRecord> {
    return Object.create(null) as Record<string, CachedManifestRecord>
}

function resolveDefaultStorage(): StorageLike | null {
    try {
        if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
            return globalThis.localStorage
        }
    } catch {
        // 沙箱或隐私模式禁止访问 localStorage 时静默降级
    }
    return null
}

function isOmittedJsonValue(v: unknown): boolean {
    return v === undefined || typeof v === 'function' || typeof v === 'symbol'
}

/** 递归稳定序列化：按字典序排列对象键并忽略 undefined/function/symbol 属性，保留数组原有顺序。 */
export function canonicalSerialize(value: unknown): string {
    if (isOmittedJsonValue(value)) {
        return 'null'
    }
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value) ?? 'null'
    }
    if (Array.isArray(value)) {
        return `[${value.map((item) => (isOmittedJsonValue(item) ? 'null' : canonicalSerialize(item))).join(',')}]`
    }
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj).sort()
    const parts: string[] = []
    for (const key of keys) {
        const prop = obj[key]
        if (isOmittedJsonValue(prop)) continue
        parts.push(`${JSON.stringify(key)}:${canonicalSerialize(prop)}`)
    }
    return `{${parts.join(',')}}`
}

/** 精确判断两份 ui-manifest 视图列表是否完全一致（含顺序、字段、嵌套 match/label/iconSvg/hash）。 */
export function areManifestViewsEqual(
    a: readonly ExtensionUiManifestEntry[],
    b: readonly ExtensionUiManifestEntry[],
): boolean {
    if (a === b) return true
    if (a.length !== b.length) return false
    return canonicalSerialize(a) === canonicalSerialize(b)
}

export function makeManifestCacheKey(gatewayKey: string, agentId?: string): string {
    const trimmed = agentId?.trim()
    return trimmed ? `${gatewayKey}\0agent\0${trimmed}` : `${gatewayKey}\0global`
}

export function makeActivatedViewKey(viewId: string, hash?: string): string {
    return `${viewId}\0${hash ?? 'nohash'}`
}

export function extractViewIdFromActivatedKey(activeKey: string): string {
    const sep = activeKey.lastIndexOf('\0')
    return sep >= 0 ? activeKey.slice(0, sep) : activeKey
}

export function shouldHydrateAgentOnSwitch(
    agentId: string | undefined,
    lastHydratedAgentId: string | undefined,
): boolean {
    return Boolean(agentId && agentId !== lastHydratedAgentId)
}

export function resolveManifestErrorAction(input: {
    statusCode?: number
    agentId?: string
    lastNetworkVerifiedAgentId?: string
    lastHydratedAgentId?: string
}): { clearAgent: boolean; clearGlobal: boolean; deleteAgentCache: boolean } {
    if (input.statusCode === 401 || input.statusCode === 403) {
        return { clearAgent: true, clearGlobal: true, deleteAgentCache: false }
    }
    if (input.statusCode === 404) {
        return {
            clearAgent: true,
            clearGlobal: false,
            deleteAgentCache: Boolean(input.agentId),
        }
    }
    const clearAgent =
        (input.lastNetworkVerifiedAgentId !== undefined && input.agentId !== input.lastNetworkVerifiedAgentId) ||
        input.lastHydratedAgentId !== input.agentId
    return { clearAgent, clearGlobal: false, deleteAgentCache: false }
}

function isNonEmptySafeId(v: unknown): v is string {
    return typeof v === 'string' && v.length > 0 && !v.includes('\0')
}

function isStringArray(v: unknown): v is string[] {
    return Array.isArray(v) && v.every((item) => typeof item === 'string')
}

export function isValidManifestEntry(v: unknown): v is ExtensionUiManifestEntry {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false
    const rec = v as Record<string, unknown>
    if (!isNonEmptySafeId(rec.extensionId) || !isNonEmptySafeId(rec.id)) return false
    if (typeof rec.slot !== 'string' || rec.slot.length === 0) return false
    if (typeof rec.mode !== 'string' || !VALID_VIEW_MODES.has(rec.mode)) return false
    if ((rec.slot === 'chat-header-center' || rec.slot === 'chat-mobile-top' || rec.slot === 'session-settings') && rec.mode !== 'bundle') return false
    if (rec.mode === 'bundle') {
        if (typeof rec.url !== 'string' || !rec.url.startsWith('/api/extensions/') || !isSafeApiEndpoint(rec.url)) return false
        if (typeof rec.hash !== 'string' || rec.hash.length === 0) return false
    }
    if (rec.endpoint !== undefined && !isSafeApiEndpoint(rec.endpoint)) {
        return false
    }
    if (rec.slot === 'sidebar-session-bucket' && rec.mode === 'declarative' && !isSafeApiEndpoint(rec.endpoint)) {
        return false
    }
    if (rec.iconSvg !== undefined && typeof rec.iconSvg !== 'string') {
        return false
    }
    if (rec.modalSize !== undefined && (typeof rec.modalSize !== 'string' || !VALID_MODAL_SIZES.has(rec.modalSize))) {
        return false
    }
    if (rec.match !== undefined) {
        if (!rec.match || typeof rec.match !== 'object' || Array.isArray(rec.match)) return false
        const m = rec.match as Record<string, unknown>
        for (const field of MATCH_STRING_ARRAY_FIELDS) {
            if (m[field] !== undefined && !isStringArray(m[field])) return false
        }
        if (m.sessionOwner !== undefined && typeof m.sessionOwner !== 'string') return false
        if (m.sessionCategory !== undefined && (typeof m.sessionCategory !== 'string' || !m.sessionCategory.trim() || !SESSION_CATEGORY_VIEW_SLOTS.has(rec.slot))) return false
        if (m.detailsKey !== undefined && typeof m.detailsKey !== 'string') return false
    }
    return true
}

/** 规范化并净化单条 manifest 视图（对 iconSvg 执行严格 SVG 白名单净化）。 */
function sanitizeManifestEntry(entry: ExtensionUiManifestEntry): ExtensionUiManifestEntry {
    if (entry.iconSvg === undefined) return entry
    const cleanSvg = sanitizeExtensionSvg(entry.iconSvg)
    if (cleanSvg === entry.iconSvg) return entry
    if (cleanSvg === undefined) {
        const { iconSvg: _dropped, ...rest } = entry
        return rest
    }
    return { ...entry, iconSvg: cleanSvg }
}

/** 过滤非法条目并对每条 manifest 视图执行客户端安全规范化（用于缓存水合与实时清单入库）。 */
export function sanitizeManifestViews(views: readonly unknown[]): ExtensionUiManifestEntry[] {
    const out: ExtensionUiManifestEntry[] = []
    for (const item of views) {
        if (!isValidManifestEntry(item)) continue
        out.push(sanitizeManifestEntry(item))
    }
    return out
}

export type ManifestSdkValidationResult =
    | { ok: true; sdkVersion: number; views: ExtensionUiManifestEntry[] }
    | { ok: false; errorMessage: string }

/**
 * 严格校验服务端 ui-manifest 响应的 sdkVersion（fail-closed）：
 * 仅当 `res?.sdkVersion === expectedSdkVersion` 时返回净化后的视图与已校验版本号；
 * 缺失、非数字或不匹配时一律拒绝，防止不兼容清单被加载或覆写宿主常量进 localStorage。
 */
export function validateManifestSdkVersion(
    res: ExtensionUiManifestResponse | null | undefined,
    expectedSdkVersion: number,
    context: string,
): ManifestSdkValidationResult {
    const serverVersion = res?.sdkVersion
    if (serverVersion !== expectedSdkVersion) {
        return {
            ok: false,
            errorMessage: `SDK version mismatch (${context}): server=${String(serverVersion)}, host=${expectedSdkVersion}`,
        }
    }
    const views = Array.isArray(res?.views) ? sanitizeManifestViews(res.views) : []
    return { ok: true, sdkVersion: serverVersion, views }
}

function isTimestampValid(updatedAt: unknown, now: number): updatedAt is number {
    if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return false
    if (updatedAt > now + MANIFEST_CACHE_MAX_CLOCK_SKEW_MS) return false
    if (now - updatedAt > MANIFEST_CACHE_TTL_MS) return false
    return true
}

function readEnvelope(storage: StorageLike): ManifestCacheEnvelope {
    const entries = createEmptyEntriesMap()
    try {
        const raw = storage.getItem(MANIFEST_CACHE_STORAGE_KEY)
        if (!raw) return { version: MANIFEST_CACHE_SCHEMA_VERSION, entries }
        const parsed = JSON.parse(raw) as Partial<ManifestCacheEnvelope> | null
        if (
            !parsed ||
            typeof parsed !== 'object' ||
            parsed.version !== MANIFEST_CACHE_SCHEMA_VERSION ||
            !parsed.entries ||
            typeof parsed.entries !== 'object' ||
            Array.isArray(parsed.entries)
        ) {
            return { version: MANIFEST_CACHE_SCHEMA_VERSION, entries }
        }
        for (const [k, v] of Object.entries(parsed.entries)) {
            if (UNSAFE_OBJECT_KEYS.has(k)) continue
            entries[k] = v
        }
        return {
            version: MANIFEST_CACHE_SCHEMA_VERSION,
            entries,
        }
    } catch {
        return { version: MANIFEST_CACHE_SCHEMA_VERSION, entries }
    }
}

function pruneExpiredEntries(entries: Record<string, CachedManifestRecord>, now: number): void {
    for (const [key, rec] of Object.entries(entries)) {
        if (
            !rec ||
            typeof rec !== 'object' ||
            !isTimestampValid(rec.updatedAt, now) ||
            !Array.isArray(rec.views)
        ) {
            delete entries[key]
        }
    }
}

function findOldestEvictableKey(
    entries: Record<string, CachedManifestRecord>,
    protectedKeys: ReadonlySet<string>,
): string | null {
    let oldestKey: string | null = null
    let oldestTime = Infinity
    for (const [k, rec] of Object.entries(entries)) {
        if (protectedKeys.has(k)) continue
        const ts = typeof rec?.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : -Infinity
        if (ts < oldestTime) {
            oldestTime = ts
            oldestKey = k
        }
    }
    return oldestKey
}

function extractValidRecord(
    entries: Record<string, CachedManifestRecord>,
    key: string,
    expectedSdkVersion: number,
    now: number,
): CachedManifestRecord | null {
    if (!Object.hasOwn(entries, key)) return null
    const rec = entries[key]
    if (!rec || typeof rec !== 'object') return null
    if (rec.sdkVersion !== expectedSdkVersion) return null
    if (!isTimestampValid(rec.updatedAt, now)) return null
    if (!Array.isArray(rec.views) || !rec.views.every(isValidManifestEntry)) return null
    return {
        sdkVersion: rec.sdkVersion,
        views: rec.views.map(sanitizeManifestEntry),
        updatedAt: rec.updatedAt,
    }
}

/** 同步读取本地持久化清单缓存；不存在、过期、时钟异常、损坏或 sdkVersion 不匹配时返回 null。 */
export function readCachedManifest(
    gatewayKey: string,
    agentId: string | undefined,
    expectedSdkVersion: number,
    opts?: { storage?: StorageLike | null; now?: number },
): CachedManifestRecord | null {
    const storage = opts?.storage !== undefined ? opts.storage : resolveDefaultStorage()
    if (!storage) return null
    const now = opts?.now ?? Date.now()
    const env = readEnvelope(storage)
    const key = makeManifestCacheKey(gatewayKey, agentId)
    return extractValidRecord(env.entries, key, expectedSdkVersion, now)
}

/** 单次反序列化同时读取当前网关的 global 与可选 agentId 清单缓存（消除首屏双次 JSON.parse）。 */
export function readCachedManifestPair(
    gatewayKey: string,
    agentId: string | undefined,
    expectedSdkVersion: number,
    opts?: { storage?: StorageLike | null; now?: number },
): { global: CachedManifestRecord | null; agent: CachedManifestRecord | null } {
    const storage = opts?.storage !== undefined ? opts.storage : resolveDefaultStorage()
    if (!storage) return { global: null, agent: null }
    const now = opts?.now ?? Date.now()
    const env = readEnvelope(storage)
    const global = extractValidRecord(env.entries, makeManifestCacheKey(gatewayKey, undefined), expectedSdkVersion, now)
    const trimmedAgent = agentId?.trim()
    const agent = trimmedAgent
        ? extractValidRecord(env.entries, makeManifestCacheKey(gatewayKey, trimmedAgent), expectedSdkVersion, now)
        : null
    return { global, agent }
}

function isQuotaExceededError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false
    const e = err as { name?: unknown; code?: unknown; message?: unknown }
    if (
        e.name === 'QuotaExceededError' ||
        e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
        e.code === 22 ||
        e.code === 1014
    ) {
        return true
    }
    if (
        typeof e.message === 'string' &&
        /QuotaExceededError|NS_ERROR_DOM_QUOTA_REACHED|exceeded the quota/i.test(e.message)
    ) {
        return true
    }
    return false
}

function applyManifestEntry(
    entries: Record<string, CachedManifestRecord>,
    key: string,
    sdkVersion: number,
    views: readonly ExtensionUiManifestEntry[],
    now: number,
): boolean {
    const existing = Object.hasOwn(entries, key) ? entries[key] : undefined
    if (
        existing &&
        existing.sdkVersion === sdkVersion &&
        Array.isArray(existing.views) &&
        areManifestViewsEqual(existing.views, views) &&
        typeof existing.updatedAt === 'number' &&
        Number.isFinite(existing.updatedAt) &&
        now >= existing.updatedAt &&
        now - existing.updatedAt < MANIFEST_CACHE_REWRITE_THROTTLE_MS
    ) {
        return false
    }
    entries[key] = {
        sdkVersion,
        views: [...views],
        updatedAt: now,
    }
    return true
}

function persistEnvelope(
    storage: StorageLike,
    env: ManifestCacheEnvelope,
    protectedKeys: ReadonlySet<string>,
): boolean {
    while (Object.keys(env.entries).length > MANIFEST_CACHE_MAX_ENTRIES) {
        const victim = findOldestEvictableKey(env.entries, protectedKeys)
        if (!victim) break
        delete env.entries[victim]
    }

    while (true) {
        try {
            storage.setItem(MANIFEST_CACHE_STORAGE_KEY, JSON.stringify(env))
            return true
        } catch (err) {
            if (!isQuotaExceededError(err)) {
                return false
            }
            const victim = findOldestEvictableKey(env.entries, protectedKeys)
            if (!victim) {
                return false
            }
            delete env.entries[victim]
        }
    }
}

/** 写入本地持久化清单缓存；内容一致且未回拨时钟且距上次落盘不足 1 小时时跳过重复写入；配额满时自动淘汰最旧条目。 */
export function writeCachedManifest(
    gatewayKey: string,
    agentId: string | undefined,
    sdkVersion: number,
    views: readonly ExtensionUiManifestEntry[],
    opts?: { storage?: StorageLike | null; now?: number },
): boolean {
    const storage = opts?.storage !== undefined ? opts.storage : resolveDefaultStorage()
    if (!storage) return false
    const now = opts?.now ?? Date.now()
    const env = readEnvelope(storage)
    pruneExpiredEntries(env.entries, now)

    const key = makeManifestCacheKey(gatewayKey, agentId)
    if (!applyManifestEntry(env.entries, key, sdkVersion, views, now)) {
        return false
    }
    return persistEnvelope(storage, env, new Set([key]))
}

/** 单次读改写同时持久化当前网关的 agent 与 global 清单缓存（合并连续两次 localStorage 读写）。 */
export function writeCachedManifestPair(
    gatewayKey: string,
    pair: {
        agent?: { agentId: string | undefined; sdkVersion: number; views: readonly ExtensionUiManifestEntry[] }
        global?: { sdkVersion: number; views: readonly ExtensionUiManifestEntry[] }
    },
    opts?: { storage?: StorageLike | null; now?: number },
): boolean {
    const storage = opts?.storage !== undefined ? opts.storage : resolveDefaultStorage()
    if (!storage) return false
    const now = opts?.now ?? Date.now()
    const env = readEnvelope(storage)
    pruneExpiredEntries(env.entries, now)

    const protectedKeys = new Set<string>()
    let mutated = false
    if (pair.agent) {
        const agentKey = makeManifestCacheKey(gatewayKey, pair.agent.agentId)
        protectedKeys.add(agentKey)
        if (applyManifestEntry(env.entries, agentKey, pair.agent.sdkVersion, pair.agent.views, now)) {
            mutated = true
        }
    }
    if (pair.global) {
        const globalKey = makeManifestCacheKey(gatewayKey, undefined)
        protectedKeys.add(globalKey)
        if (applyManifestEntry(env.entries, globalKey, pair.global.sdkVersion, pair.global.views, now)) {
            mutated = true
        }
    }
    if (!mutated) return false
    return persistEnvelope(storage, env, protectedKeys)
}

/** 删除指定网关下的全部清单缓存（鉴权失败/切网关清理用）。 */
export function deleteGatewayManifests(
    gatewayKey: string,
    opts?: { storage?: StorageLike | null },
): void {
    const storage = opts?.storage !== undefined ? opts.storage : resolveDefaultStorage()
    if (!storage) return
    try {
        const env = readEnvelope(storage)
        const prefix = `${gatewayKey}\0`
        let changed = false
        for (const k of Object.keys(env.entries)) {
            if (k.startsWith(prefix)) {
                delete env.entries[k]
                changed = true
            }
        }
        if (changed) {
            storage.setItem(MANIFEST_CACHE_STORAGE_KEY, JSON.stringify(env))
        }
    } catch {
        // ignore storage errors
    }
}

/** 清空全部扩展清单缓存（登出/清数据时调用）。 */
export function clearAllCachedManifests(opts?: { storage?: StorageLike | null }): void {
    const storage = opts?.storage !== undefined ? opts.storage : resolveDefaultStorage()
    if (!storage) return
    try {
        storage.removeItem(MANIFEST_CACHE_STORAGE_KEY)
    } catch {
        // ignore storage errors
    }
}
/** 删除指定网关下除 keepAgentId 之外的全部 Agent 级清单缓存（extensions_ui_changed / hello_ok 全局通知用）。 */
export function deleteOtherAgentManifests(
    gatewayKey: string,
    keepAgentId?: string,
    opts?: { storage?: StorageLike | null },
): void {
    const storage = opts?.storage !== undefined ? opts.storage : resolveDefaultStorage()
    if (!storage) return
    try {
        const env = readEnvelope(storage)
        const agentPrefix = `${gatewayKey}\0agent\0`
        const keepKey = keepAgentId?.trim() ? makeManifestCacheKey(gatewayKey, keepAgentId) : undefined
        let changed = false
        for (const k of Object.keys(env.entries)) {
            if (k.startsWith(agentPrefix) && k !== keepKey) {
                delete env.entries[k]
                changed = true
            }
        }
        if (changed) {
            storage.setItem(MANIFEST_CACHE_STORAGE_KEY, JSON.stringify(env))
        }
    } catch {
        // ignore storage errors
    }
}

export function deleteCachedManifest(
    gatewayKey: string,
    agentId?: string,
    opts?: { storage?: StorageLike | null },
): void {
    const storage = opts?.storage !== undefined ? opts.storage : resolveDefaultStorage()
    if (!storage) return
    try {
        const env = readEnvelope(storage)
        const key = makeManifestCacheKey(gatewayKey, agentId)
        if (!Object.hasOwn(env.entries, key)) return
        delete env.entries[key]
        storage.setItem(MANIFEST_CACHE_STORAGE_KEY, JSON.stringify(env))
    } catch {
        // ignore storage errors
    }
}
