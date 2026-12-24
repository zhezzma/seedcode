import { normalizeDeviceGateway } from './device-pairing.ts'

export interface CredentialGateway { id: string; apiBaseUrl: string; token: string }
export interface CredentialProtectionFile {
    path: string
    scope: 'file' | 'extensions' | 'wechat-peers'
}
export interface CredentialProtectionStatus {
    state: 'plaintext' | 'enabled' | 'migrating' | 'locked'
    fresh: boolean
    recoveryConfigured: boolean
    busy: boolean
    canManage: boolean
    secure: boolean
    reason?: string
    blockedExtensions?: string[]
    files?: CredentialProtectionFile[]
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
    readonly code?: string
    constructor(status: number, code?: string) { super('Credential protection request failed'); this.status = status; this.code = code }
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
        if (!response.ok) {
            // Only stable, short machine codes are retained; do not render arbitrary server text.
            const failure = await response.json().catch(() => undefined)
            const code = typeof failure?.errorCode === 'string' && /^[a-z0-9_-]{1,80}$/.test(failure.errorCode) ? failure.errorCode : undefined
            throw new CredentialOperationError(response.status, code)
        }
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
    // Inventory is supplementary and may be absent on older servers or temporarily
    // unreadable. Do not render malformed or non-owner inventory.
    const { files, ...rest } = status
    if (!status.busy && status.reason !== 'owner-required' &&
        (status.state === 'plaintext' || status.state === 'enabled') &&
        Array.isArray(files) && files.length <= 10_000 &&
        files.every(file => file && typeof file.path === 'string' && file.path.length > 0 && file.path.length <= 4096 &&
            !/[\\:\u0000-\u001f\u007f]/.test(file.path) && file.path.split('/').every(part => part && part !== '.' && part !== '..') &&
            ['file','extensions','wechat-peers'].includes(file.scope))) {
        return { ...rest, files: files.map(({path,scope}) => ({path,scope})) }
    }
    return rest as CredentialProtectionStatus
}
export function credentialRejectionMessage(error: CredentialOperationError, tr: (zh: string, en: string) => string): string {
    switch (error.code) {
        case 'owner-required': return tr('仅服务器所有者可以修改凭据加密。','Only the server owner can change credential encryption.')
        case 'unsupported-restart': return tr('服务器不支持安全自动重启。','The server does not support safe automatic restart.')
        case 'extension-update-required': return tr('请先更新相关扩展，再刷新重试。','Update the affected extensions, then refresh.')
        case 'credential-invalid-password': return tr('密码不符合要求，至少 12 个字符。','The password must have at least 12 characters.')
        case 'credential-current-password-invalid': return tr('当前加密密码错误或无法验证。','The current encryption password is incorrect or could not be verified.')
        case 'credential-busy': return tr('服务器有正在运行的任务或连接，请等待结束后刷新。','The server has active work or connections. Wait for them to finish, then refresh.')
        case 'credential-state-changed': return tr('加密状态已变化，请刷新。','Encryption state changed. Refresh the settings.')
        case 'backup_workspace_overlap': return tr('数据目录中的子目录与其他项目工作区重叠，无法安全备份。','A data subdirectory overlaps a separate workspace, preventing safe backup.')
        case 'backup_config_too_large': return tr('配置文件超过备份大小限制。','A configuration file exceeds the backup size limit.')
        case 'credential-backup-space': return tr('磁盘空间不足，无法创建并验证备份。','Not enough disk space to create and verify the backup.')
        case 'credential-backup-permission': return tr('备份目录不可写，请检查服务器权限。','Backup storage is not writable. Check server permissions.')
        case 'credential-backup-data-changed': return tr('备份期间数据发生变化，请刷新后重试。','Data changed during backup. Refresh before retrying.')
        case 'credential-backup-destination': return tr('备份位置与数据、工作区或程序目录重叠。','The backup destination overlaps data, workspace or program folders.')
        case 'credential-backup-limit': return tr('数据超过备份大小或文件数量限制。','Data exceeds the backup size or file count limit.')
        case 'credential-backup-file': return tr('数据中存在链接文件、不支持的文件类型或名称冲突，无法安全备份。','A linked, unsupported or conflicting data file prevents safe backup.')
        case 'credential-backup-verification': return tr('备份中的数据无法通过完整性校验。','Backup contents failed integrity verification.')
        case 'credential-backup-failed': return tr('无法创建并验证加密前备份，凭据未改变。','Could not create and verify the backup. Credentials were not changed.')
        case 'credential-prepare-failed': return tr('加密准备失败，凭据未改变。','Credential protection preparation failed. Credentials were not changed.')
        case 'credential-request-too-large': return tr('请求内容超出限制。','Request exceeds size limit.')
        default: return tr('服务器拒绝操作（HTTP ' + error.status + '）。请刷新状态。', 'Server rejected the operation (HTTP ' + error.status + '). Refresh settings.')
    }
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
