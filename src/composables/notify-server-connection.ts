import { ref } from 'vue'
import { useUiSettingsStore } from '../stores/setting'
import { isTauri as detectTauri } from '../utils/environment.ts'
import { connectBrowserWs, disconnectBrowserWs, getWsUrl } from './notify-client'

// ==================== Types ====================

export interface WsMessage {
    type: string
    event?: string
    payload: any
}

type MessageHandler = (msg: WsMessage) => void

interface NotifyConnectionStatePayload {
    state: 'connected' | 'disconnected' | 'auth_failed'
    connId: number
}

// ==================== State ====================

export const isTauri = detectTauri()
const listeners: MessageHandler[] = []
export const isConnected = ref(false)

let tauriUnlisteners: (() => void)[] = []
let tauriConnSeq = 0
let authFailedKey: string | null = null
let manuallyDisconnected = false


// ==================== Public API ====================

export function onServerMessage(handler: MessageHandler): () => void {
    listeners.push(handler)
    return () => {
        const idx = listeners.indexOf(handler)
        if (idx >= 0) listeners.splice(idx, 1)
    }
}

function getAuthKey(): string {
    const wsUrl = getWsUrl()
    const token = useUiSettingsStore().token?.trim() || ''
    return `${wsUrl}\0${token}`
}

export function connectServer() {
    manuallyDisconnected = false
    authFailedKey = null
    if (isTauri) {
        initTauriConnection()
    } else {
        initBrowserConnection()
    }
}

export async function disconnectNotifyServer() {
    manuallyDisconnected = true
    authFailedKey = null
    isConnected.value = false
    if (isTauri) {
        const seq = ++tauriConnSeq
        cleanupTauriListeners()
        try {
            const { invoke } = await import('@tauri-apps/api/core')
            if (seq !== tauriConnSeq) return
            await invoke('notify_disconnect')
        } catch (err) {
            console.warn('[notify-server-connection] notify_disconnect failed:', err)
        }
    } else {
        disconnectBrowserWs()
    }
}

let lastCheckTime = 0;

export function checkConnection() {
    if (manuallyDisconnected) {
        return
    }
    const now = Date.now();
    // Throttle checks to once every 5 seconds to avoid spamming if focus events fire rapidly
    if (now - lastCheckTime < 5000) {
        return;
    }
    lastCheckTime = now;

    if (isTauri) {
        void checkTauriConnection()
        return
    }

    if (isConnected.value) {
        return
    }
    if (authFailedKey !== null && authFailedKey === getAuthKey()) {
        return
    }
    console.log('[notify-server-connection] Connection inactive, reconnecting...')
    connectServer()
}

async function checkTauriConnection() {
    if (manuallyDisconnected) {
        return
    }
    if (authFailedKey !== null && authFailedKey === getAuthKey()) {
        return
    }
    try {
        const { invoke } = await import('@tauri-apps/api/core')
        const active = await invoke<boolean>('notify_check')
        if (manuallyDisconnected) {
            return
        }
        if (!active && !isConnected.value) {
            if (authFailedKey !== null && authFailedKey === getAuthKey()) {
                return
            }
            console.log('[notify-server-connection] Tauri connection task inactive, reconnecting...')
            connectServer()
        }
    } catch (err) {
        console.warn('[notify-server-connection] notify_check failed, falling back:', err)
        if (manuallyDisconnected) {
            return
        }
        if (!isConnected.value && (authFailedKey === null || authFailedKey !== getAuthKey())) {
            connectServer()
        }
    }
}

// ==================== Internal: Message Dispatch ====================

function dispatchMessage(msg: WsMessage) {
    if (msg.type === 'event' && msg.event === 'hello_ok') {
        isConnected.value = true
        // Fall through to notify other listeners (e.g. for logging)
    }

    for (const handler of [...listeners]) {
        try {
            handler(msg)
        } catch (err) {
            console.error('[notify-server-connection] Listener error:', err)
        }
    }
}

// ==================== Internal: Browser Implementation ====================

function initBrowserConnection() {
    const connAuthKey = getAuthKey()
    connectBrowserWs((msg) => {
        dispatchMessage(msg)
    }, (connected) => {
        if (connected) {
            authFailedKey = null
        } else {
            isConnected.value = false
        }
    }, () => {
        isConnected.value = false
        authFailedKey = connAuthKey
    })
}

// ==================== Internal: Tauri Implementation ====================

async function initTauriConnection() {
    const seq = ++tauriConnSeq
    let unlistenMessage: (() => void) | null = null
    let unlistenState: (() => void) | null = null
    try {
        const { invoke } = await import('@tauri-apps/api/core')
        const { listen } = await import('@tauri-apps/api/event')
        if (seq !== tauriConnSeq) return

        // Clean up any existing listeners before creating new ones
        cleanupTauriListeners()

        const settings = useUiSettingsStore()
        const wsUrl = getWsUrl()

        if (!wsUrl) {
            console.warn('[server-connection] No API base URL configured, skipping Tauri WS connection.')
            return
        }

        const token = settings.token?.trim() || undefined
        const connAuthKey = `${wsUrl}\0${token ?? ''}`
        const parsedWsUrl = new URL(wsUrl)
        const origin = `${parsedWsUrl.protocol === 'wss:' ? 'https:' : 'http:'}//${parsedWsUrl.host}`

        // Listen for messages from Rust
        unlistenMessage = await listen<string>('notify://message', (event) => {
            if (seq !== tauriConnSeq) return
            try {
                const msg: WsMessage = JSON.parse(event.payload)
                dispatchMessage(msg)
            } catch (err) {
                console.error('[server-connection] Failed to parse Tauri message:', err)
            }
        })
        if (seq !== tauriConnSeq) {
            unlistenMessage()
            unlistenMessage = null
            return
        }

        // Listen for connection state changes
        unlistenState = await listen<NotifyConnectionStatePayload>('notify://connection-state', (event) => {
            if (seq !== tauriConnSeq || event.payload.connId !== seq) return
            if (event.payload.state === 'connected') {
                authFailedKey = null
            } else if (event.payload.state === 'auth_failed') {
                authFailedKey = connAuthKey
            }
            if (event.payload.state !== 'connected') {
                isConnected.value = false
            }
        })
        if (seq !== tauriConnSeq) {
            unlistenState()
            unlistenMessage()
            unlistenState = null
            unlistenMessage = null
            return
        }
        tauriUnlisteners.push(unlistenMessage, unlistenState)

        // Start connection
        await invoke('notify_connect', { url: wsUrl, token: token || null, origin, connId: seq })
        if (seq !== tauriConnSeq) return
        console.log('[server-connection] Tauri notify_connect invoked successfully')

    } catch (err) {
        if (seq === tauriConnSeq) {
            cleanupTauriListeners()
        }
        unlistenState?.()
        unlistenMessage?.()
        console.error('[server-connection] Failed to initialize Tauri connection:', err)
    }
}

function cleanupTauriListeners() {
    if (tauriUnlisteners.length > 0) {
        tauriUnlisteners.forEach(unlisten => unlisten())
        tauriUnlisteners = []
    }
}
