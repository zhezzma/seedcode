import { isTauri } from './environment.ts'

export interface HttpResponse {
    ok: boolean
    status: number
    contentType: string
    bytes: Uint8Array
    text(): string
    json<T = unknown>(): T
}

function makeHttpResponse(status: number, contentType: string, bytes: Uint8Array): HttpResponse {
    let cachedText: string | null = null
    const text = () => {
        if (cachedText === null) {
            cachedText = new TextDecoder().decode(bytes)
        }
        return cachedText
    }
    return {
        ok: status >= 200 && status < 300,
        status,
        contentType,
        bytes,
        text,
        json<T = unknown>() {
            return JSON.parse(text()) as T
        },
    }
}

export const DEFAULT_HTTP_TIMEOUT_MS = 60_000

/**
 * 发起 POST 请求：在 Tauri 桌面/移动端使用 @tauri-apps/plugin-http（绕过 WebView CORS），
 * 在浏览器 / Node 测试环境使用原生 fetch。
 */
export async function postHttp(
    url: string,
    headers: Record<string, string>,
    body: string,
    signal?: AbortSignal,
    timeoutMs: number = DEFAULT_HTTP_TIMEOUT_MS,
): Promise<HttpResponse> {
    const fetchFn = isTauri()
        ? (await import('@tauri-apps/plugin-http')).fetch
        : globalThis.fetch

    const controller = new AbortController()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const onCallerAbort = () => controller.abort(signal?.reason)
    if (signal) {
        if (signal.aborted) {
            controller.abort(signal.reason)
        } else {
            signal.addEventListener('abort', onCallerAbort, { once: true })
        }
    }

    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
            timedOut = true
            controller.abort()
        }, timeoutMs)
    }

    try {
        const response = await fetchFn(url, {
            method: 'POST',
            headers,
            body,
            signal: controller.signal,
        })
        const buffer = await response.arrayBuffer()
        return makeHttpResponse(
            response.status,
            response.headers.get('content-type') ?? '',
            new Uint8Array(buffer),
        )
    } catch (err) {
        if (timedOut) {
            throw new Error('HTTP request timed out')
        }
        throw err
    } finally {
        if (timer !== null) {
            clearTimeout(timer)
        }
        if (signal) {
            signal.removeEventListener('abort', onCallerAbort)
        }
    }
}
