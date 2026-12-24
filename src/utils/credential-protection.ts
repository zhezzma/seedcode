import { normalizeDeviceGateway } from './device-pairing.ts'

export interface CredentialGateway { id: string; apiBaseUrl: string; token: string }
export interface CredentialProtectionStatus {
    state: 'plaintext' | 'enabled' | 'migrating' | 'locked'
    fresh: boolean
    recoveryConfigured: boolean
    busy: boolean
    canManage: boolean
    secure: boolean
    reason?: string
    blockedExtensions?: string[]
    bootId: string
    revision: string
}
export type CredentialProtectionOperation =
    | { action: 'enable' | 'set-password'; confirmed: true; password: string }
    | { action: 'change-password'; confirmed: true; oldPassword: string; newPassword: string }

export function sameCredentialGateway(left?: CredentialGateway | null, right?: CredentialGateway | null) {
    return !!left && !!right && left.id === right.id && left.apiBaseUrl === right.apiBaseUrl && left.token === right.token
}
export function secureCredentialGateway(gateway: CredentialGateway) {
    const base = normalizeDeviceGateway(gateway.apiBaseUrl)
    if (!base) return false
    const url = new URL(base)
    return url.protocol === 'https:' || url.protocol === 'http:' &&
        (url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.(?:\d+\.){2}\d+$/.test(url.hostname))
}
export function canManageCredentials(gateway: CredentialGateway, status: CredentialProtectionStatus) {
    return !!gateway.token && !!normalizeDeviceGateway(gateway.apiBaseUrl) && status.canManage && !status.busy && status.reason !== 'extension-update-required'
}
export class CredentialOperationError extends Error {
    readonly status: number
    constructor(status: number) { super('Credential protection request failed'); this.status = status }
}
async function request<T>(gateway: CredentialGateway, path: string, signal: AbortSignal, body?: CredentialProtectionOperation): Promise<T> {
    const base = normalizeDeviceGateway(gateway.apiBaseUrl)
    if (!base || !gateway.token) throw new CredentialOperationError(403)
    const controller = new AbortController()
    const abort = () => controller.abort()
    if (signal.aborted) abort()
    signal.addEventListener('abort', abort, {once:true})
    const timeout = setTimeout(abort, body ? 15 * 60_000 : 15_000)
    try {
        const response = await fetch(base + '/api/credential-protection/' + path, {
            method: body ? 'POST' : 'GET', headers: {
                Authorization: 'Bearer ' + gateway.token,
                ...(body ? {'Content-Type':'application/json'} : {})
            }, ...(body ? {body:JSON.stringify(body)} : {}), signal:controller.signal,
            redirect:'error', credentials:'omit', cache:'no-store'
        })
        if (!response.ok) throw new CredentialOperationError(response.status)
        const envelope = await response.json()
        if (envelope?.ok !== true || !('payload' in envelope)) throw new CredentialOperationError(502)
        return envelope.payload as T
    } finally { clearTimeout(timeout); signal.removeEventListener('abort',abort) }
}
export async function credentialProtectionStatus(gateway: CredentialGateway, signal: AbortSignal) {
    const status = await request<CredentialProtectionStatus>(gateway,'status',signal)
    if (!status || !['plaintext','enabled','migrating','locked'].includes(status.state) ||
        !['fresh','recoveryConfigured','busy','canManage','secure'].every(key => typeof status[key as keyof CredentialProtectionStatus] === 'boolean') ||
        typeof status.bootId !== 'string' || !status.bootId ||
        typeof status.revision !== 'string' || status.blockedExtensions !== undefined && (!Array.isArray(status.blockedExtensions) || !status.blockedExtensions.every(item => typeof item === 'string'))) throw new CredentialOperationError(502)
    return status
}
export function credentialOperationComplete(before: CredentialProtectionStatus, after: CredentialProtectionStatus, action: CredentialProtectionOperation['action']) {
    return after.bootId !== before.bootId && after.state === 'enabled' && after.recoveryConfigured && !after.busy && after.canManage &&
        (action !== 'change-password' || after.revision !== before.revision)
}

function wait(ms: number, signal: AbortSignal) {
    return new Promise<void>((resolve,reject) => {
        if (signal.aborted) { reject(new Error('Aborted')); return }
        const abort = () => { clearTimeout(timer); reject(new Error('Aborted')) }
        const timer = setTimeout(() => { signal.removeEventListener('abort',abort); resolve() }, ms)
        signal.addEventListener('abort',abort,{once:true})
    })
}
/** Only one POST. Lost acknowledgement is never a reason to repeat a password operation. */
export async function runCredentialProtection(gateway: CredentialGateway, before: CredentialProtectionStatus,
    operation: CredentialProtectionOperation, signal: AbortSignal, onRestart: () => void,
    pollDelay = 2000, pollLimit = 90) {
    if (!canManageCredentials(gateway,before) || signal.aborted ||
        (operation.action === 'enable' ? before.state !== 'plaintext' : before.state !== 'enabled') ||
        (operation.action === 'change-password' ? !before.recoveryConfigured : operation.action === 'set-password' && before.recoveryConfigured))
        throw new CredentialOperationError(403)
    let backupPath: string | undefined
    let acknowledged = false
    const action = operation.action
    try {
        const result = await request<{accepted:true;backupPath?:string}>(gateway,'operation',signal,operation)
        if (result?.accepted !== true) throw new CredentialOperationError(502)
        acknowledged = true; backupPath = typeof result.backupPath === 'string' ? result.backupPath : undefined
    } catch (error) {
        if (signal.aborted || error instanceof CredentialOperationError && error.status >= 400 && error.status < 500) throw error
    } finally {
        if ('password' in operation) operation.password = ''
        else { operation.oldPassword = ''; operation.newPassword = '' }
    }
    onRestart()
    const deadline = Date.now() + 180_000
    for (let index = 0; index < pollLimit && Date.now() < deadline; index++) {
        await wait(pollDelay,signal)
        try {
            const status = await credentialProtectionStatus(gateway,signal)
            if (credentialOperationComplete(before,status,action)) return {status,backupPath,acknowledged}
        } catch (error) { if (signal.aborted) throw error }
    }
    throw new CredentialOperationError(504)
}
