/**
 * WebSocket Notify Client (Browser Implementation)
 *
 * Connects to the server's WebSocket endpoint using standard Browser WebSocket API.
 */
import { useUiSettingsStore } from '../stores/setting'

// ==================== Types ====================

export interface WsMessage {
    type: string
    event?: string
    payload: any
}

type MessageCallback = (msg: WsMessage) => void
type StatusCallback = (connected: boolean) => void
type AuthFailedCallback = () => void
type ConnectingCallback = () => void

// ==================== State ====================

let ws: WebSocket | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let reconnectAttempt = 0
let isManualClose = false
let onMessageFn: MessageCallback | null = null
let onStatusFn: StatusCallback | null = null
let onAuthFailedFn: AuthFailedCallback | null = null
let onConnectingFn: ConnectingCallback | null = null
let lifecycleListenersBound = false

const RECONNECT_BASE_DELAY_MS = 2_000
const RECONNECT_MAX_DELAY_MS = 30_000
const RECONNECT_JITTER_RATIO = 0.2

// ==================== Helpers ====================

/**
 * Convert HTTP base URL to WebSocket URL
 * e.g. http://localhost:3000 → ws://localhost:3000/ws
 *      https://example.com   → wss://example.com/ws
 */
export function getWsUrl(): string {
    const settings = useUiSettingsStore()
    const rawBase = settings.apiBaseUrl?.trim()
    if (!rawBase) return ''

    try {
        const fallbackOrigin =
            typeof window !== 'undefined' && window.location?.origin
                ? window.location.origin
                : 'http://localhost'
        const url = new URL(rawBase, fallbackOrigin)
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

function clearReconnectTimer() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
    }
}

function nextReconnectDelay(): number {
    const expDelay = Math.min(RECONNECT_BASE_DELAY_MS * (2 ** reconnectAttempt), RECONNECT_MAX_DELAY_MS)
    reconnectAttempt++
    const jitter = (Math.random() * 2 - 1) * RECONNECT_JITTER_RATIO * expDelay
    return Math.max(500, Math.min(RECONNECT_MAX_DELAY_MS, Math.round(expDelay + jitter)))
}

function isDocumentHidden(): boolean {
    return typeof document !== 'undefined' && document.hidden
}

function handleVisibilityChange() {
    if (isDocumentHidden()) {
        // 切入后台暂停盲重连，等切回前台再立刻恢复
        clearReconnectTimer()
        return
    }
    if (!isManualClose && onMessageFn && !ws) {
        clearReconnectTimer()
        reconnectAttempt = 0
        openBrowserWs()
    }
}

function handleOnline() {
    if (!isManualClose && onMessageFn && !ws && !isDocumentHidden()) {
        clearReconnectTimer()
        reconnectAttempt = 0
        openBrowserWs()
    }
}

function bindLifecycleListeners() {
    if (lifecycleListenersBound) return
    lifecycleListenersBound = true
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibilityChange)
    }
    if (typeof window !== 'undefined') {
        window.addEventListener('online', handleOnline)
    }
}

function unbindLifecycleListeners() {
    if (!lifecycleListenersBound) return
    lifecycleListenersBound = false
    if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
    if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline)
    }
}

function scheduleReconnect() {
    if (reconnectTimer || isManualClose || !onMessageFn) return
    if (isDocumentHidden()) return
    const delay = nextReconnectDelay()
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        if (!isManualClose && onMessageFn && !isDocumentHidden()) {
            openBrowserWs()
        }
    }, delay)
}

function openBrowserWs() {
    if (isManualClose || !onMessageFn) return

    const wsUrl = getWsUrl()
    if (!wsUrl) {
        console.warn('[notify-client] No API base URL configured, skipping WS connection.')
        onStatusFn?.(false)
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
        onStatusFn?.(false)
        scheduleReconnect()
        return
    }
    onConnectingFn?.()

    socket.onopen = () => {
        if (ws !== socket) return
        reconnectAttempt = 0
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
            isManualClose = true
            unbindLifecycleListeners()
            if (onAuthFailedFn) onAuthFailedFn()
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

export function connectBrowserWs(
    onMessage: MessageCallback,
    onStatus?: StatusCallback,
    onAuthFailed?: AuthFailedCallback,
    onConnecting?: ConnectingCallback,
) {
    // Clean up previous connection
    disconnectBrowserWs()
    isManualClose = false
    reconnectAttempt = 0
    onMessageFn = onMessage
    onStatusFn = onStatus ?? null
    onAuthFailedFn = onAuthFailed ?? null
    onConnectingFn = onConnecting ?? null

    if (!getWsUrl()) {
        console.warn('[notify-client] No API base URL configured, skipping WS connection.')
        onStatusFn?.(false)
        return
    }

    bindLifecycleListeners()
    openBrowserWs()
}

export function disconnectBrowserWs() {
    isManualClose = true
    reconnectAttempt = 0
    onMessageFn = null
    onStatusFn = null
    onAuthFailedFn = null
    onConnectingFn = null
    clearReconnectTimer()
    unbindLifecycleListeners()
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

