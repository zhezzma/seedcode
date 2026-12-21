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

/**
 * 发起 POST 请求：在 Tauri 桌面/移动端使用 @tauri-apps/plugin-http（绕过 WebView CORS），
 * 在浏览器 / Node 测试环境使用原生 fetch。
 */
export async function postHttp(
    url: string,
    headers: Record<string, string>,
    body: string,
    signal?: AbortSignal,
): Promise<HttpResponse> {
    const fetchFn = isTauri()
        ? (await import('@tauri-apps/plugin-http')).fetch
        : globalThis.fetch

    const response = await fetchFn(url, {
        method: 'POST',
        headers,
        body,
        signal,
    })
    const buffer = await response.arrayBuffer()
    return makeHttpResponse(
        response.status,
        response.headers.get('content-type') ?? '',
        new Uint8Array(buffer),
    )
}
