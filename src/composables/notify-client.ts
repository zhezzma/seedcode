/**
 * WebSocket Notify Client (Browser Implementation)
 *
 * Connects to the server's WebSocket endpoint using standard Browser WebSocket API.
 */
import { useUiSettingsStore } from '../stores/setting'

// ==================== Types ====================

// Re-export specific types if needed, but mainly we deal with raw objects here
// and let the consumer validate.
import type { WsMessage } from './notify-server-connection'

type MessageCallback = (msg: WsMessage) => void
type StatusCallback = (connected: boolean) => void

// ==================== State ====================

let ws: WebSocket | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let isManualClose = false
let onMessageFn: MessageCallback | null = null
let onStatusFn: StatusCallback | null = null

const RECONNECT_DELAY = 5000 // 5 seconds

// ==================== Helpers ====================

/**
 * Convert HTTP base URL to WebSocket URL
 * e.g. http://localhost:3000 → ws://localhost:3000/ws
 *      https://example.com   → wss://example.com/ws
 */
export function getWsUrl(): string {
    const settings = useUiSettingsStore()
    const inTauri = typeof window !== 'undefined' && (Boolean((window as any).__TAURI_INTERNALS__) || Boolean((window as any).__TAURI__))
    const rawBase = settings.apiBaseUrl?.trim()
    const windowOrigin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : ''
    const effectiveBase = rawBase || (!inTauri ? windowOrigin : '')
    if (!effectiveBase) return ''

    try {
        const fallbackOrigin = windowOrigin || 'http://localhost'
        const url = new URL(effectiveBase, fallbackOrigin)
        if (url.protocol === 'https:') {
            url.protocol = 'wss:'
        } else if (url.protocol === 'http:') {
            url.protocol = 'ws:'
        } else if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
            return ''
        }
        const basePath = url.pathname.replace(/\/+$/, '')
        url.pathname = `${basePath}/ws`
        url.search = ''
        url.hash = ''
        return url.toString()
    } catch {
        return ''
    }
}

// ==================== Core ====================

function scheduleReconnect() {
    if (reconnectTimer) return
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        if (onMessageFn && onStatusFn) {
            connectBrowserWs(onMessageFn, onStatusFn)
        }
    }, RECONNECT_DELAY)
}

export function connectBrowserWs(onMessage: MessageCallback, onStatus?: StatusCallback) {
    // Clean up previous connection
    disconnectBrowserWs()
    isManualClose = false
    onMessageFn = onMessage
    if (onStatus) onStatusFn = onStatus

    const wsUrl = getWsUrl()
    if (!wsUrl) {
        console.warn('[notify-client] No API base URL configured, skipping WS connection.')
        return
    }

    const settings = useUiSettingsStore()
    const token = settings.token?.trim()

    // Browser WebSocket does not support custom headers.
    // Pass token as a query parameter instead.
    const urlWithAuth = token ? `${wsUrl}?token=${encodeURIComponent(token)}` : wsUrl

    console.log(`[notify-client] Connecting to ${wsUrl}...`)

    let socket: WebSocket
    try {
        socket = new WebSocket(urlWithAuth)
        ws = socket
    } catch (err) {
        console.error('[notify-client] Failed to create WebSocket:', err)
        scheduleReconnect()
        return
    }

    socket.onopen = () => {
        if (ws !== socket) return
        console.log('[notify-client] Connected! Listening for events...')
        if (onStatusFn) onStatusFn(true)
    }

    socket.onmessage = (event) => {
        if (ws !== socket) return
        try {
            const message = JSON.parse(event.data)
            if (onMessageFn) onMessageFn(message)
        } catch (err) {
            console.error('[notify-client] Failed to parse message:', err)
        }
    }

    socket.onclose = (event) => {
        if (ws !== socket) return
        console.log(`[notify-client] Disconnected. Code: ${event.code}, Reason: ${event.reason}`)
        ws = null
        if (onStatusFn) onStatusFn(false)

        // Auth failure — don't reconnect
        if (event.code === 4401 || event.reason?.includes('Unauthorized')) {
            console.error('[notify-client] Authentication failed. Stopping reconnect.')
            return
        }

        // Auto-reconnect unless manually closed
        if (!isManualClose) {
            scheduleReconnect()
        }
    }

    socket.onerror = (event) => {
        if (ws !== socket) return
        console.error('[notify-client] WebSocket error:', event)
    }
}

export function disconnectBrowserWs() {
    isManualClose = true
    if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
    }
    if (ws) {
        const oldWs = ws
        ws = null
        oldWs.onopen = null
        oldWs.onmessage = null
        oldWs.onclose = null
        oldWs.onerror = null
        oldWs.close()
    }
}

/**
 * 浏览器模式的 WS 上行原语：把一段 JSON 写进 socket。
 *
 * 保留而非随 ui_request/ui_response 协议一并删除：它是**传输原语**（与具体协议无关），
 * 与 Tauri 模式的 `notify_send` 命令对称；要删的是协议的实现（旧 sendRequest 的
 * type:'req' + id 配对 + 超时 + 响应匹配分支），不是客户端发消息的能力本身。
 */
export function sendBrowserWs(data: any) {
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(data))
    } else {
        console.warn('[notify-client] Cannot send message, WebSocket is not open.')
        // Optional: queue message or throw error
        throw new Error('WebSocket is not connected')
    }
}

