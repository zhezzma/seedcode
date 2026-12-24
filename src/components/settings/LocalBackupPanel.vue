<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArchiveBoxIcon, ChevronRightIcon, FolderOpenIcon } from '@heroicons/vue/24/outline'
import { localServer, effectiveGatewayMode } from '../../composables/local-server'
import { isDesktopTauri } from '../../utils/environment'

interface BackupSummary {
    path: string
    files: number
    databases: number
    bytes: number
    startedAt: number | string
    finishedAt: number | string
}

class BackupRequestError extends Error {
    readonly status: number
    readonly code?: string
    constructor(status: number, message: string, code?: string) {
        super(message)
        this.status = status
        this.code = code
    }
}

const { locale } = useI18n()
const tr = (zh: string, en: string) => locale.value.toLowerCase().startsWith('zh') ? zh : en
const dialog = ref<HTMLDialogElement | null>(null)
const mode = ref<'create' | 'restore'>('create')
const parent = ref('')
const archive = ref('')
const directoryName = ref('')
const password = ref('')
const confirmation = ref('')
const credentialPassword = ref('')
const needsCredentialPassword = ref(false)
const retainedRestoreTarget = ref('')
const acknowledged = ref(false)
const checking = ref(false)
const available = ref(false)
const serverBusy = ref(false)
const running = ref(false)
const error = ref('')
const summary = ref<BackupSummary | null>(null)

const validDirectoryName = computed(() => {
    const name = directoryName.value
    return !!name && name !== '.' && name !== '..' && !/[\\/:*?"<>|\x00-\x1f]/.test(name)
        && name === name.trim() && !name.endsWith('.')
})
const targetDirectory = computed(() => {
    if (!parent.value || !validDirectoryName.value) return ''
    const separator = parent.value.includes('\\') ? '\\' : '/'
    return parent.value.replace(/[\\/]+$/, '') + separator + directoryName.value
})
const retainedRestoreNotice = computed(() => retainedRestoreTarget.value && targetDirectory.value === retainedRestoreTarget.value
    ? tr('此目录的加密数据已保留，请使用原加密密码执行 recover-key，不要重复恢复。', 'Encrypted data was retained in this directory. Recover the key with recover-key and the original encryption password; do not restore again.') : '')
const canRun = computed(() => available.value && !checking.value && !serverBusy.value && !running.value
    && localServer.state === 'running'
    && password.value.length >= 12 && password.value.length <= 1024
    && (mode.value === 'create'
        ? !!parent.value && password.value === confirmation.value
        : !!archive.value && !!targetDirectory.value && targetDirectory.value !== retainedRestoreTarget.value && acknowledged.value
            && (!needsCredentialPassword.value || [...credentialPassword.value].length >= 12)))

/** Deliberately bypass the mutable gateway API client. The capability and password may
 * only be sent to the bundled local child, never a remote URL or a redirect. */
async function request<T>(action: 'status' | 'create' | 'restore', body?: Record<string, string>): Promise<T> {
    const url = localServer.url
    const bearer = localServer.token
    const assertLocal = () => {
        if (!isDesktopTauri || !localServer.bundled || effectiveGatewayMode() !== 'local'
            || localServer.state !== 'running' || !url || !bearer
            || localServer.url !== url || localServer.token !== bearer
            || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) {
            throw new Error(tr('本地服务器不可用，请确认已连接本机。', 'The bundled local server is unavailable.'))
        }
    }
    assertLocal()
    const { invoke } = await import('@tauri-apps/api/core')
    const token = await invoke<string>('server_backup_token')
    assertLocal()
    if (!token) throw new Error(tr('备份能力不可用。', 'Backup capability unavailable.'))
    const response = await fetch(url + '/api/backup/' + action, {
        method: body ? 'POST' : 'GET',
        headers: {
            Authorization: 'Bearer ' + bearer,
            'X-Seed-Backup-Token': token,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        cache: 'no-store',
    })
    const result = await response.json()
    if (!response.ok || result?.ok !== true) {
        throw new BackupRequestError(response.status, typeof result?.error === 'string' ? result.error : `HTTP ${response.status}`,
            typeof result?.errorCode === 'string' ? result.errorCode : undefined)
    }
    return result.payload as T
}

function clearSecrets() {
    password.value = ''
    confirmation.value = ''
    credentialPassword.value = ''
}

async function refreshStatus() {
    if (checking.value || running.value) return
    checking.value = true
    error.value = ''
    available.value = false
    try {
        const status = await request<{ available: boolean; busy: boolean }>('status')
        available.value = status.available === true
        serverBusy.value = status.busy === true
    } catch (err) {
        error.value = err instanceof Error ? err.message : String(err)
    } finally { checking.value = false }
}

function openPanel() {
    needsCredentialPassword.value = false
    dialog.value?.showModal()
    void refreshStatus()
}

function closePanel() {
    if (running.value) return
    clearSecrets()
    dialog.value?.close()
}

function setMode(next: 'create' | 'restore') {
    if (running.value || mode.value === next) return
    needsCredentialPassword.value = false
    mode.value = next
    parent.value = ''
    archive.value = ''
    directoryName.value = ''
    clearSecrets()
    acknowledged.value = false
    error.value = ''
    summary.value = null
}

async function pick(kind: 'parent' | 'archive') {
    if (running.value) return
    try {
        const { open } = await import('@tauri-apps/plugin-dialog')
        const picked = await open(kind === 'archive'
            ? { directory: false, multiple: false, filters: [{ name: 'SeedCode Backup', extensions: ['seedbackup'] }] }
            : { directory: true, multiple: false })
        if (typeof picked !== 'string') return
        if (kind === 'archive') { archive.value = picked; needsCredentialPassword.value = false; credentialPassword.value = '' }
        else parent.value = picked
    } catch (err) {
        error.value = err instanceof Error ? err.message : String(err)
    }
}

async function run() {
    if (!canRun.value) return
    const operation = mode.value
    const body: Record<string, string> = operation === 'create'
        ? { directory: parent.value, password: password.value }
        : { file: archive.value, targetDirectory: targetDirectory.value, password: password.value,
            ...(needsCredentialPassword.value ? { credentialPassword: credentialPassword.value } : {}) }
    running.value = true
    error.value = ''
    summary.value = null
    try {
        summary.value = await request<BackupSummary>(operation, body)
    } catch (err) {
        const status = err instanceof BackupRequestError ? err.status : undefined
        const code = err instanceof BackupRequestError ? err.code : undefined
        const message = err instanceof Error ? err.message : String(err)
        // A definitive input/verification rejection leaves the server available for a manual retry.
        if (code === 'backup_credential_key_install_failed' && operation === 'restore') {
            // The server already published the encrypted data. Do not retry
            // restoration into that directory; recover the key offline instead.
            retainedRestoreTarget.value = body.targetDirectory!
            needsCredentialPassword.value = false
            available.value = false
            error.value = tr('已保留恢复目录中的加密数据，但本机密钥安装失败。请勿重复恢复到此目录；停止该目录对应的服务后，使用原加密密码执行 recover-key 恢复密钥。目录：', 'Encrypted data was retained, but local key installation failed. Do not restore to this directory again. Stop its server and use the original encryption password with recover-key. Directory: ') + retainedRestoreTarget.value
        } else if (code === 'backup_credential_password_required') {
            needsCredentialPassword.value = true
            error.value = tr('此备份中的凭据使用了不同的加密密码，请输入原加密密码后重试。', 'This backup requires its original credential encryption password. Enter it and try again.')
        } else if (code === 'backup_workspace_overlap') {
            error.value = tr('工作区与持久数据目录重叠。请将工作区移出数据目录后刷新状态再备份。', message)
            available.value = false
        } else if (code === 'backup_config_too_large') {
            error.value = tr('配置文件超过备份限制（32 MiB），请检查异常配置后再试。', message)
        } else if (status === 400) {
            error.value = tr('路径或密码不符合要求，请检查所选位置和密码。', message)
        } else if (status === 422) {
            error.value = operation === 'restore'
                ? tr('密码错误或备份文件损坏，未恢复任何数据。', message)
                : tr('备份数据未通过验证，请检查配置或文件完整性。', message)
        } else {
            // A disconnected response might have completed. Busy/permission failures
            // also require an explicit status refresh; never retry automatically.
            error.value = status === 409
                ? tr('备份操作正在进行、数据已变化或目标已存在，请检查目标并刷新状态。', message)
                : message
            available.value = false
        }
    } finally {
        clearSecrets()
        acknowledged.value = false
        running.value = false
    }
}
</script>

<template>
    <li>
        <button type="button" class="flex items-center justify-between gap-3 p-4 w-full text-left hover:bg-base-300 transition-colors"
            @click="openPanel">
            <span class="flex items-center gap-3 min-w-0">
                <ArchiveBoxIcon class="h-5 w-5 shrink-0 text-base-content/60" />
                <span class="min-w-0">
                    <span class="font-medium">{{ tr('备份与恢复', 'Backup & Restore') }}</span>
                    <span class="block text-xs text-base-content/50">{{ tr('本地加密备份，不覆盖当前数据', 'Encrypted local backups, no data overwrite') }}</span>
                </span>
            </span>
            <ChevronRightIcon class="h-5 w-5 shrink-0 text-base-content/40" />
        </button>
    </li>
    <Teleport to="body">
        <dialog ref="dialog" class="modal" @cancel.prevent="closePanel">
            <div class="modal-box max-w-lg space-y-4">
                <h3 class="font-bold text-lg">{{ tr('备份与恢复', 'Backup & Restore') }}</h3>
                <div class="grid grid-cols-2 gap-1 p-1 rounded-lg bg-base-200" role="group" :aria-label="tr('操作类型', 'Operation')">
                    <button type="button" class="btn btn-sm" :class="mode === 'create' ? 'btn-primary' : 'btn-ghost'" :disabled="running"
                        :aria-pressed="mode === 'create'" @click="setMode('create')">{{ tr('创建备份', 'Create backup') }}</button>
                    <button type="button" class="btn btn-sm" :class="mode === 'restore' ? 'btn-primary' : 'btn-ghost'" :disabled="running"
                        :aria-pressed="mode === 'restore'" @click="setMode('restore')">{{ tr('恢复备份', 'Restore backup') }}</button>
                </div>
                <div v-if="checking" class="flex items-center gap-2 text-sm text-base-content/70">
                    <span class="loading loading-spinner loading-xs" />{{ tr('正在检查本地备份能力…', 'Checking local backup availability…') }}
                </div>
                <div v-else-if="serverBusy" class="flex items-center gap-2 text-sm text-warning">
                    {{ tr('服务器已有备份操作，请完成后刷新状态。', 'A backup operation is running. Refresh when it completes.') }}
                </div>
                <p v-if="mode === 'create'" class="text-sm text-base-content/70">
                    {{ tr('选择保存目录。备份包含本地应用数据，并以密码加密。请妥善保管密码，遗失后无法恢复。', 'Choose a destination folder. Local app data is encrypted using your password. Keep it safe; a lost password cannot be recovered.') }}
                </p>
                <p v-else class="text-sm text-base-content/70">
                    {{ tr('将备份恢复到新的、不存在的目录。不会覆盖或切换当前数据目录。', 'Restore into a new, nonexistent directory. Current data will not be overwritten or switched.') }}
                </p>
                <div v-if="mode === 'restore'" class="space-y-1">
                    <label class="text-xs font-medium">{{ tr('备份文件', 'Backup file') }}</label>
                    <button type="button" :disabled="running" class="btn btn-outline btn-sm w-full justify-start gap-2 min-w-0" @click="pick('archive')">
                        <FolderOpenIcon class="h-4 w-4 shrink-0" /><span class="truncate">{{ archive || tr('选择 .seedbackup 文件', 'Choose a .seedbackup file') }}</span>
                    </button>
                </div>
                <div class="space-y-1">
                    <label class="text-xs font-medium">{{ mode === 'create' ? tr('保存目录', 'Destination folder') : tr('新目录的父目录', 'Parent of new directory') }}</label>
                    <button type="button" :disabled="running" class="btn btn-outline btn-sm w-full justify-start gap-2 min-w-0" @click="pick('parent')">
                        <FolderOpenIcon class="h-4 w-4 shrink-0" /><span class="truncate">{{ parent || tr('选择目录', 'Choose a folder') }}</span>
                    </button>
                </div>
                <div v-if="mode === 'restore'" class="space-y-1">
                    <label class="text-xs font-medium" for="backup-new-directory">{{ tr('新目录名称', 'New folder name') }}</label>
                    <input id="backup-new-directory" v-model="directoryName" :disabled="running" class="input input-bordered input-sm w-full" placeholder="seedcode-restored" />
                    <code v-if="targetDirectory" class="block text-xs text-base-content/60 break-all">{{ targetDirectory }}</code>
                </div>
                <div class="space-y-1">
                    <label class="text-xs font-medium" for="backup-password">{{ tr('备份密码（至少12个字符）', 'Backup password (at least 12 characters)') }}</label>
                    <input id="backup-password" v-model="password" :disabled="running" type="password" autocomplete="new-password"
                        maxlength="1024" class="input input-bordered input-sm w-full" />
                </div>
                <div v-if="mode === 'restore' && needsCredentialPassword" class="space-y-1">
                    <label class="text-xs font-medium" for="backup-credential-password">{{ tr('原数据加密密码', 'Original credential encryption password') }}</label>
                    <input id="backup-credential-password" v-model="credentialPassword" :disabled="running" type="password" autocomplete="off"
                        maxlength="1024" class="input input-bordered input-sm w-full" />
                </div>
                <div v-if="mode === 'create'" class="space-y-1">
                    <label class="text-xs font-medium" for="backup-confirm-password">{{ tr('确认密码', 'Confirm password') }}</label>
                    <input id="backup-confirm-password" v-model="confirmation" :disabled="running" type="password" autocomplete="new-password"
                        maxlength="1024" class="input input-bordered input-sm w-full" />
                    <p v-if="confirmation && confirmation !== password" class="text-xs text-error">{{ tr('两次密码不一致。', 'Passwords do not match.') }}</p>
                </div>
                <label v-else class="flex items-start gap-2 cursor-pointer text-sm">
                    <input v-model="acknowledged" type="checkbox" :disabled="running" class="checkbox checkbox-sm mt-0.5" />
                    <span>{{ tr('我确认恢复到新目录，并在完成后自行退出客户端、手动切换数据目录。', 'I confirm restoration to a new folder and will exit the client and switch data directories manually afterward.') }}</span>
                </label>
                <div v-if="running" role="status" class="rounded-lg bg-base-200 p-3 text-sm flex items-start gap-2">
                    <span class="loading loading-spinner loading-sm shrink-0" />
                    <span>{{ tr('正在处理，请勿退出客户端或重复提交。', 'Processing. Do not exit the client or submit again.') }}</span>
                </div>
                <p v-if="retainedRestoreNotice && !error" role="alert" class="text-sm text-warning break-words">{{ retainedRestoreNotice }}</p>
                <div v-if="error" role="alert" class="rounded-lg bg-error/10 text-error p-3 text-sm break-words">
                    <p>{{ error }}</p>
                    <p v-if="!available" class="text-xs mt-1">{{ tr('如果连接中断，请先刷新状态并检查目标目录，不要直接重试。', 'If the connection was interrupted, refresh status and check the destination before retrying.') }}</p>
                </div>
                <div v-if="summary" role="status" class="rounded-lg bg-success/10 p-3 text-sm space-y-2">
                    <p class="font-semibold text-success">{{ mode === 'create' ? tr('备份已完成', 'Backup complete') : tr('恢复已完成', 'Restore complete') }}</p>
                    <code class="block break-all">{{ summary.path }}</code>
                    <p class="text-base-content/70 text-xs">{{ tr('文件', 'Files') }} {{ summary.files }} · {{ tr('数据库', 'Databases') }} {{ summary.databases }}</p>
                    <p v-if="mode === 'restore'" class="text-xs text-base-content/70">
                        {{ tr('请先完全退出 SeedCode。保留原数据目录，编辑 SeedCode 程序同级 .env，将 DATA_DIR 设置为上述恢复目录后重新启动。当前服务不会自动切换。', 'Fully exit SeedCode. Keep the original data directory, edit the .env next to the SeedCode executable, set DATA_DIR to the restored folder above, then restart. The current server will not switch automatically.') }}
                    </p>
                </div>
                <div class="modal-action justify-between">
                    <button type="button" class="btn btn-ghost btn-sm" :disabled="checking || running" @click="refreshStatus">{{ tr('刷新状态', 'Refresh status') }}</button>
                    <div class="flex gap-2">
                        <button type="button" class="btn btn-sm" :disabled="running" @click="closePanel">{{ tr('关闭', 'Close') }}</button>
                        <button type="button" class="btn btn-primary btn-sm" :disabled="!canRun" @click="run">
                            {{ mode === 'create' ? tr('创建备份', 'Create backup') : tr('恢复到新目录', 'Restore to new folder') }}
                        </button>
                    </div>
                </div>
            </div>
        </dialog>
    </Teleport>
</template>
