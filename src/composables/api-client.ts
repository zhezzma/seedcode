/**
 * SeedAgent HTTP API Client
 * 
 * Central HTTP fetch wrapper for all REST API calls.
 * Reads apiBaseUrl and token from the settings store.
 */
import { useUiSettingsStore } from '../stores/setting'
import { useToast } from './useToast'
import { i18n } from '../i18n'
import { isLocalServerBooting, waitForLocalServerReady } from './local-server'

// ==================== Types ====================

export class ApiError extends Error {
    code: number
    readonly errorCode?: string
    constructor(message: string, code: number, errorCode?: string) {
        super(message)
        this.name = 'ApiError'
        this.code = code
        this.errorCode = errorCode
    }
}

// ==================== Internal Helpers ====================

function getBaseUrl(): string {
    const settings = useUiSettingsStore()
    const url = settings.apiBaseUrl?.trim()
    if (!url) throw new ApiError('API base URL not configured', 0)
    // Remove trailing slash
    return url.replace(/\/+$/, '')
}

function normalizeApiPath(path: string): string {
    const trimmed = path.trim()
    if (/^https?:\/\//i.test(trimmed)) {
        return trimmed
    }
    if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
        throw new ApiError(`Invalid API path: ${path}`, 400)
    }
    return trimmed
}

function resolveRequestUrl(path: string): { url: string; sameOrigin: boolean } {
    const normalized = normalizeApiPath(path)
    const base = getBaseUrl()
    // 普通相对路径（已由 normalizeApiPath 排除 // 与 /\）：直接拼接免双重 new URL() 开销
    if (!/^https?:\/\//i.test(normalized)) {
        return { url: `${base}${normalized}`, sameOrigin: true }
    }
    const fallbackOrigin =
        typeof window !== 'undefined' && window.location?.origin
            ? window.location.origin
            : 'http://localhost'
    const baseOrigin = new URL(base, fallbackOrigin).origin
    const parsed = new URL(normalized)
    return { url: parsed.toString(), sameOrigin: parsed.origin === baseOrigin }
}

function getHeaders(contentType?: string, includeAuth = true): Record<string, string> {
    const settings = useUiSettingsStore()
    const headers: Record<string, string> = {}
    if (includeAuth && settings.token?.trim()) {
        headers['Authorization'] = `Bearer ${settings.token.trim()}`
    }
    if (contentType) {
        headers['Content-Type'] = contentType
    }
    return headers
}

// 需要静默处理的错误码（调用方自己处理）
const SILENT_CODES = new Set([409, 404])

// A route may become hidden while a request is in flight. Evaluate the
// presentation policy at the point an error would otherwise be displayed.
type ErrorSilence = boolean | (() => boolean)
const isSilent = (silent: ErrorSilence) => typeof silent === 'function' ? silent() : silent

/**
 * fetch 层兜底提示：断网/服务器不可达/CORS 等 reject 不经过 handleResponse 的全局 toast，
 * 此处统一提示后原样抛出（ApiError 类错误已按 SILENT_CODES 规则处理过，不在此列）。
 * silent=true 供轮询类调用：不弹提示，由调用方内联展示错误。
 */
async function fetchWithToast(url: string, init: RequestInit, silent: ErrorSilence = false): Promise<Response> {
    // 内置服务端启动窗口内（bundled + local + 未 Running 过）先等服务端口真正监听再发：
    // 兜住 UI 提前渲染后组件级（如 HomeView 挂载期 watcher）抢跑的请求，避免连接拒绝报错。
    // 就绪后 / 非 bundled 构建 / remote 模式：isLocalServerBooting() 恒 false，零开销直通
    if (isLocalServerBooting()) await waitForLocalServerReady()
    try {
        return await fetch(url, init)
    } catch (e) {
        if (!isSilent(silent)) useToast().error((i18n.global as any).t('common.networkError'), 5000)
        throw e
    }
}

async function handleResponse<T>(response: Response, silent: ErrorSilence = false): Promise<T> {
    if (!response.ok) {
        let errorMessage = `HTTP ${response.status}`
        let errorCode: string | undefined
        try {
            const body = await response.json()
            if (body?.error) errorMessage = body.error
            if (typeof body?.errorCode === 'string' && body.errorCode) {
                errorCode = body.errorCode
            }
        } catch {
            // ignore parse errors
        }
        const err = new ApiError(errorMessage, response.status, errorCode)
        if (!isSilent(silent) && !SILENT_CODES.has(response.status)) {
            useToast().error(errorMessage, 5000)
        }
        throw err
    }
    const body = await response.json()
    // 严格信封：必须是对象且 ok === true，否则一律按错误处理（非对象 / ok !== true 不得回退返回裸 body）。
    // payload 允许缺省：{ ok: true } 是无返回值端点的合法空载荷，解包为 undefined 而非报错。
    if (body && typeof body === 'object' && body.ok === true) {
        return body.payload as T
    }
    const errorMessage = (body && typeof body === 'object' && typeof body.error === 'string' && body.error)
        ? body.error
        : 'Invalid API response envelope'
    const errorCode = (body && typeof body === 'object' && typeof body.errorCode === 'string' && body.errorCode)
        ? body.errorCode
        : undefined
    const statusCode = (body && typeof body === 'object' && typeof body.code === 'number')
        ? body.code
        : 500
    const err = new ApiError(errorMessage, statusCode, errorCode)
    if (!isSilent(silent)) {
        useToast().error(errorMessage, 5000)
    }
    throw err
}

// ==================== Public API ====================

/** silent=true 时错误不弹全局 toast（轮询场景由调用方内联处理） */
export async function apiGet<T = any>(path: string, silent: ErrorSilence = false, signal?: AbortSignal): Promise<T> {
    const { url, sameOrigin } = resolveRequestUrl(path)
    const response = await fetchWithToast(url, {
        method: 'GET',
        signal,
        headers: getHeaders(undefined, sameOrigin),
    }, silent)
    return handleResponse<T>(response, silent)
}

/** silent=true 时不弹全局错误 toast（后台自动命名等预期失败自回滚场景） */
export async function apiPost<T = any>(path: string, body?: any, silent: ErrorSilence = false): Promise<T> {
    const { url, sameOrigin } = resolveRequestUrl(path)
    const response = await fetchWithToast(url, {
        method: 'POST',
        headers: getHeaders('application/json', sameOrigin),
        body: body !== undefined ? JSON.stringify(body) : undefined,
    }, silent)
    return handleResponse<T>(response, silent)
}

export async function apiPut<T = any>(path: string, body?: any, silent: ErrorSilence = false): Promise<T> {
    const { url, sameOrigin } = resolveRequestUrl(path)
    const response = await fetchWithToast(url, {
        method: 'PUT',
        headers: getHeaders('application/json', sameOrigin),
        body: body !== undefined ? JSON.stringify(body) : undefined,
    }, silent)
    return handleResponse<T>(response, silent)
}

export async function apiPatch<T = any>(path: string, body?: any, silent: ErrorSilence = false): Promise<T> {
    const { url, sameOrigin } = resolveRequestUrl(path)
    const response = await fetchWithToast(url, {
        method: 'PATCH',
        headers: getHeaders('application/json', sameOrigin),
        body: body !== undefined ? JSON.stringify(body) : undefined,
    }, silent)
    return handleResponse<T>(response, silent)
}

export async function apiDelete<T = any>(path: string, silent: ErrorSilence = false): Promise<T> {
    const { url, sameOrigin } = resolveRequestUrl(path)
    const response = await fetchWithToast(url, {
        method: 'DELETE',
        headers: getHeaders(undefined, sameOrigin),
    }, silent)
    return handleResponse<T>(response, silent)
}

/**
 * Upload raw bytes via PUT (used for streaming session attachment uploads)
 */
export async function apiPutRaw<T = any>(
    path: string,
    body: Blob | File | ArrayBuffer | Uint8Array,
    contentType?: string,
    silent = false,
): Promise<T> {
    const { url, sameOrigin } = resolveRequestUrl(path)
    const response = await fetchWithToast(url, {
        method: 'PUT',
        headers: getHeaders(contentType || 'application/octet-stream', sameOrigin),
        body,
    }, silent)
    return handleResponse<T>(response, silent)
}

export interface UploadedSessionAttachment {
    id: string
    name: string
    url: string
    path: string
    mimeType: string
    size: number
}

/**
 * 上传会话级附件：PUT /api/sessions/:sessionId/attachments?name=<urlencoded>
 */
export async function uploadSessionAttachment(
    sessionId: string,
    file: File,
    silent = false,
): Promise<UploadedSessionAttachment> {
    const query = `name=${encodeURIComponent(file.name || 'attachment')}`
    return apiPutRaw<UploadedSessionAttachment>(
        `/api/sessions/${encodeURIComponent(sessionId)}/attachments?${query}`,
        file,
        file.type || 'application/octet-stream',
        silent,
    )
}

/**
 * Upload a file via multipart/form-data
 */
export async function apiUpload<T = any>(path: string, formData: FormData, silent = false): Promise<T> {
    const { url, sameOrigin } = resolveRequestUrl(path)
    const settings = useUiSettingsStore()
    const headers: Record<string, string> = {}
    if (sameOrigin && settings.token?.trim()) {
        headers['Authorization'] = `Bearer ${settings.token.trim()}`
    }
    // Do NOT set Content-Type — browser sets it with boundary for multipart
    const response = await fetchWithToast(url, {
        method: 'POST',
        headers,
        body: formData,
    }, silent)
    return handleResponse<T>(response, silent)
}

/**
 * Update a resource via multipart/form-data using PATCH
 */
export async function apiPatchMultipart<T = any>(path: string, formData: FormData): Promise<T> {
    const { url, sameOrigin } = resolveRequestUrl(path)
    const settings = useUiSettingsStore()
    const headers: Record<string, string> = {}
    if (sameOrigin && settings.token?.trim()) {
        headers['Authorization'] = `Bearer ${settings.token.trim()}`
    }
    const response = await fetchWithToast(url, {
        method: 'PATCH',
        headers,
        body: formData,
    })
    return handleResponse<T>(response)
}

/**
 * Get the full URL for a path (useful for SSE connections, etc.)
 */
export function getApiUrl(path: string): string {
    return resolveRequestUrl(path).url
}

/**
 * Get auth token for use in SSE or other non-standard requests
 */
export function getAuthToken(): string {
    const settings = useUiSettingsStore()
    return settings.token?.trim() || ''
}
