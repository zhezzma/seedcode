import { gatewayHostLabel } from './gateway-url.ts'
import type { GatewaySettingsBridge } from './gateway-hash.ts'
import { extractHashPair, parseGatewayShareQr } from './gateway-qr.ts'

export type DeviceInfo = { id: string; label: string; createdAt: number; revokedAt?: number }
export type AuthSession = { kind: 'owner' } | { kind: 'device'; id: string; label: string }
export type Pairing = { id: string; code: string; expiresAt: number }
export type PairingStatus = { state: "active" | "expired" | "replaced" } | { state: "used"; device: DeviceInfo }
export class DeviceRequestError extends Error {
    readonly status: number
    constructor(status: number) { super('Device request failed'); this.status = status }
}
export function pairingErrorKey(error: unknown): 'devices.pairRejected' | 'devices.pairInvalid' | 'devices.pairFailed' {
    if (error instanceof DeviceRequestError) {
        if (error.status === 401) return 'devices.pairRejected'
        if (error.status === 400) return 'devices.pairInvalid'
    }
    return 'devices.pairFailed'
}
export function defaultSetupGateway(browserOrigin: string | undefined, native: boolean): string {
    return (!native && browserOrigin && normalizeDeviceGateway(browserOrigin)) || 'http://localhost:18789'
}
const codePattern = /^[A-Za-z0-9_-]{43}$/
export function normalizeDeviceGateway(raw: string): string | null {
    try {
        const u = new URL(raw.trim())
        if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) return null
        return `${u.origin}${u.pathname}`.replace(/\/+$/, '')
    } catch { return null }
}
export function deviceLabel(name?: string): string {
    return name?.trim().slice(0, 100) || (typeof navigator !== 'undefined' && /Android|iPhone|Mobile/i.test(navigator.userAgent) ? 'SeedCode Mobile' : 'SeedCode')
}
export function pairingFromAddress(raw: string): { apiBaseUrl: string; pairCode: string } | undefined {
    // Explicit pair intent: invalid pair links must fail, not enter legacy mode.
    const hash = raw.includes('#') ? raw.slice(raw.indexOf('#')) : ''
    if (!extractHashPair(hash).found) return undefined
    const parsed = parseGatewayShareQr(raw)
    if (!parsed || !('pairCode' in parsed)) throw new DeviceRequestError(400)
    return parsed
}
export async function deviceRequest<T>(apiBaseUrl: string, path: string, token: string | undefined,
    method: 'GET' | 'POST' | 'DELETE' = 'GET', body?: object, signal?: AbortSignal): Promise<T> {
    const base = normalizeDeviceGateway(apiBaseUrl)
    if (!base) throw new DeviceRequestError(400)
    const headers: Record<string,string> = {}
    if (token) headers.Authorization = `Bearer ${token}`
    if (body) headers['Content-Type'] = 'application/json'
    // Compose the caller's cancellation and a bounded deadline using APIs also
    // available in older Android WebViews (no AbortSignal.any/timeout requirement).
    const controller = new AbortController()
    const abort = () => controller.abort()
    if (signal?.aborted) abort()
    signal?.addEventListener('abort', abort, {once:true})
    const timeout = setTimeout(abort, 15_000)
    try {
        const response = await fetch(base + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}),
            cache: 'no-store', credentials: 'omit', redirect: 'error', signal: controller.signal })
        if (!response.ok) throw new DeviceRequestError(response.status)
        const envelope = await response.json()
        if (!envelope || envelope.ok !== true || !('payload' in envelope)) throw new DeviceRequestError(502)
        return envelope.payload as T
    } finally { clearTimeout(timeout); signal?.removeEventListener('abort', abort) }
}
export async function redeemGatewayPairing(apiBaseUrl: string, code: string, label: string, signal?: AbortSignal): Promise<{token:string;device:DeviceInfo}> {
    if (!codePattern.test(code) || !normalizeDeviceGateway(apiBaseUrl)) throw new DeviceRequestError(400)
    const payload = await deviceRequest<{token:string;device:DeviceInfo}>(apiBaseUrl,'/api/devices/redeem',undefined,'POST',{code,label:deviceLabel(label)},signal)
    if (!payload || typeof payload.token !== 'string' || !codePattern.test(payload.token) || payload.token === code ||
        !payload.device || typeof payload.device.id !== 'string' || !payload.device.id || typeof payload.device.label !== 'string') throw new DeviceRequestError(502)
    return payload
}
/** A paired device uses an independent remote profile. Never replace an existing
 * owner profile (even for the same server URL), or persist the one-time code. */
export function addPairedGateway(settings: GatewaySettingsBridge, apiBaseUrl: string, token: string, name = '') {
    return settings.addGateway({type:'remote',name:name.trim() || gatewayHostLabel(apiBaseUrl) || apiBaseUrl,apiBaseUrl,token})
}
export function makePairingLink(apiBaseUrl: string, code: string): string | null {
    const base=normalizeDeviceGateway(apiBaseUrl)
    if (!base || !codePattern.test(code)) return null
    const u=new URL(base)
    const hostname=u.hostname.replace(/\.$/,'')
    if (hostname === 'localhost' || hostname.endsWith('.localhost') || /^127\./.test(u.hostname) || u.hostname === '[::1]' || u.hostname === '0.0.0.0' || u.hostname === '[::]') return null
    return `${base}/#pair=${encodeURIComponent(code)}`
}
