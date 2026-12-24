<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRightIcon, FolderOpenIcon, ShieldCheckIcon } from '@heroicons/vue/24/outline'
import { effectiveGatewayMode, localServer } from '../../composables/local-server'
import { isDesktopTauri } from '../../utils/environment'
import { useToast } from '../../composables/useToast'

const props = defineProps<{ standalone?: boolean }>()
type State = 'plaintext' | 'enabled' | 'migrating' | 'locked'
type Action = 'migrate' | 'import-and-migrate' | 'resume' | 'recover' | 'recover-sync' | 'set-recovery-password' | 'change-password'
interface MigrationStatus { state: State; busy: boolean; serverRunning: boolean; markerPresent: boolean; syncPending: boolean; recoveryConfigured: boolean }
interface MigrationResult { state: 'enabled'; backupPath?: string }
const { locale } = useI18n()
const toast = useToast()
const tr = (zh: string, en: string) => locale.value.toLowerCase().startsWith('zh') ? zh : en
const dialog = ref<HTMLDialogElement | null>(null)
const status = ref<MigrationStatus>()
const result = ref<MigrationResult>()
const checking = ref(false)
const running = ref(false)
const picking = ref(false)
const error = ref('')
const step = ref(1)
const existingKey = ref(false)
const enabledAction = ref<'set-recovery-password' | 'change-password'>()
const backupDirectory = ref('')
const oldPassword = ref('')
const recoveryPassword = ref('')
const recoveryConfirmation = ref('')
const sourceDirectory = ref('')
const confirmed = ref(false)
let revision = 0
let disposed = false
const isLocal = () => isDesktopTauri && localServer.bundled && effectiveGatewayMode() === 'local'
const action = computed<Action | undefined>(() => {
    if (status.value?.syncPending) return 'recover-sync'
    if (status.value?.state === 'enabled') return enabledAction.value
    if (status.value?.state === 'plaintext') return existingKey.value ? 'import-and-migrate' : 'migrate'
    if (status.value?.state === 'migrating') return 'resume'
    if (status.value?.state === 'locked' && status.value.markerPresent) return 'recover'
})
const changingPassword = computed(() => action.value === 'change-password')
const needsBackup = computed(() => action.value === 'migrate' || action.value === 'import-and-migrate' || changingPassword.value)
const needsSource = computed(() => action.value === 'import-and-migrate')
const confirmRecoveryPassword = computed(() => action.value === 'migrate' || action.value === 'set-recovery-password' || changingPassword.value || action.value === 'resume' && !status.value?.recoveryConfigured)
const needsRecoveryPassword = computed(() => !!action.value && action.value !== 'recover-sync')
const busy = computed(() => running.value || checking.value || picking.value)
const available = computed(() => Boolean(action.value && status.value && !status.value.busy && (!needsBackup.value || status.value.serverRunning)))
const canRun = computed(() => isLocal() && available.value && !busy.value && confirmed.value
    && (!needsSource.value || !!sourceDirectory.value)
    && (!changingPassword.value || oldPassword.value.length >= 12 && oldPassword.value.length <= 1024 && oldPassword.value !== recoveryPassword.value)
    && (!needsRecoveryPassword.value || recoveryPassword.value.length >= 12 && recoveryPassword.value.length <= 1024 && (!confirmRecoveryPassword.value || recoveryPassword.value === recoveryConfirmation.value))
    && (!needsBackup.value || !!backupDirectory.value))
const badge = computed(() => status.value?.state === 'enabled' ? 'badge-success' : status.value?.state === 'locked' ? 'badge-error' : 'badge-warning')
const stateLabel = computed(() => {
    if(status.value?.syncPending) return tr('凭据操作未完成', 'Credential operation interrupted')
    switch(status.value?.state) {
        case 'enabled': return tr('已启用', 'Enabled')
        case 'plaintext': return tr('未启用', 'Not enabled')
        case 'migrating': return tr('加密未完成', 'Encryption interrupted')
        case 'locked': return tr('凭据已锁定', 'Credentials locked')
        default: return tr('未知状态', 'Unknown status')
    }
})
function clearSecrets() { oldPassword.value = ''; recoveryPassword.value = ''; recoveryConfirmation.value = ''; confirmed.value = false }
function resetForm() { clearSecrets(); backupDirectory.value = ''; sourceDirectory.value = ''; existingKey.value = false; enabledAction.value = undefined; step.value = 1 }
function assertLocal() { if (!isLocal()) throw new Error(tr('此操作仅适用于本机桌面服务。', 'This action is only available for the bundled local desktop server.')) }
function validStatus(value: MigrationStatus) {
    return value && ['plaintext', 'enabled', 'migrating', 'locked'].includes(value.state)
        && typeof value.busy === 'boolean' && typeof value.serverRunning === 'boolean' && typeof value.markerPresent === 'boolean' && typeof value.syncPending === 'boolean' && typeof value.recoveryConfigured === 'boolean'
}
async function refreshStatus() {
    if (running.value || checking.value || picking.value) return
    const rev = ++revision
    status.value = undefined; resetForm(); checking.value = true; error.value = ''
    try {
        assertLocal()
        const { invoke } = await import('@tauri-apps/api/core')
        assertLocal()
        const next = await invoke<MigrationStatus>('credential_migration_status')
        if (!validStatus(next)) throw new Error(tr('未能确认凭据状态。', 'Credential status could not be verified.'))
        if (!disposed && rev === revision) status.value = next
    } catch (err) {
        if (!disposed && rev === revision) error.value = err instanceof Error ? err.message : String(err)
    } finally { if (!disposed && rev === revision) checking.value = false }
}
function openPanel() { if (!isLocal()) return; result.value = undefined; dialog.value?.showModal(); void refreshStatus() }
function closePanel() { if (running.value || picking.value) return; ++revision; checking.value = false; resetForm(); status.value = undefined; result.value = undefined; dialog.value?.close() }
onUnmounted(() => { disposed = true; ++revision; resetForm() })
async function pick(kind: 'backup' | 'source') {
    if (busy.value) return
    picking.value = true; error.value = ''
    try {
        assertLocal()
        const { open } = await import('@tauri-apps/plugin-dialog')
        const file = await open({ title: kind === 'backup' ? tr('选择加密备份目录', 'Choose encrypted backup folder') : tr('选择已有加密数据目录', 'Choose existing encrypted data folder'), directory: true, multiple: false })
        if (disposed || !isLocal() || typeof file !== 'string') return
        if (kind === 'backup') backupDirectory.value = file
        else sourceDirectory.value = file
        confirmed.value = false
    } catch (err) { if (!disposed) error.value = err instanceof Error ? err.message : String(err) }
    finally { picking.value = false }
}
async function run() {
    if (!canRun.value || !action.value) return
    const options = {
        action: action.value,
        confirmed: true,
        ...(needsBackup.value ? { backupDirectory: backupDirectory.value } : {}),
        ...(needsSource.value ? { sourceDirectory: sourceDirectory.value } : {}),
        ...(changingPassword.value ? { oldPassword: oldPassword.value, newPassword: recoveryPassword.value } : needsRecoveryPassword.value ? { recoveryPassword: recoveryPassword.value } : {}),
    }
    running.value = true; error.value = ''; result.value = undefined
    clearSecrets()
    try {
        assertLocal()
        const { invoke } = await import('@tauri-apps/api/core')
        assertLocal()
        const next = await invoke<MigrationResult>('credential_migrate', { options })
        if (!next || next.state !== 'enabled') throw new Error(tr('未确认加密成功，请刷新状态。', 'Encryption was not confirmed. Refresh its status.'))
        toast.success(tr('凭据加密已启用', 'Credential encryption enabled'))
        if (!disposed) { result.value = next; status.value = { state: 'enabled', busy: false, serverRunning: true, markerPresent: true, syncPending: false, recoveryConfigured: options.action !== 'recover-sync' || status.value?.recoveryConfigured === true }; resetForm() }
    } catch (err) {
        // A failed or interrupted call may have changed disk state. Never retry with stale inputs.
        if (!disposed) { status.value = undefined; resetForm(); error.value = err instanceof Error ? err.message : String(err) }
    } finally {
        if ('recoveryPassword' in options) options.recoveryPassword = ''
        if ('oldPassword' in options) options.oldPassword = ''
        if ('newPassword' in options) options.newPassword = ''
        clearSecrets(); running.value = false
    }
}
</script>

<template>
    <button v-if="props.standalone" type="button" class="btn btn-outline btn-sm gap-2" @click="openPanel">
        <ShieldCheckIcon class="size-4" />{{ tr('恢复加密访问', 'Recover encrypted access') }}
    </button>
    <li v-else>
        <button type="button" class="flex items-center justify-between gap-3 p-4 w-full text-left hover:bg-base-300 transition-colors" @click="openPanel">
            <span class="flex items-center gap-3 min-w-0">
                <ShieldCheckIcon class="h-5 w-5 shrink-0 text-base-content/60" />
                <span class="min-w-0"><span class="font-medium">{{ tr('凭据加密', 'Credential encryption') }}</span>
                    <span class="block text-xs text-base-content/50">{{ tr('启用加密、修改密码或恢复访问', 'Enable encryption, change password or recover access') }}</span></span>
            </span>
            <ChevronRightIcon class="h-5 w-5 shrink-0 text-base-content/40" />
        </button>
    </li>
    <Teleport to="body">
        <dialog ref="dialog" class="modal" @cancel.prevent="closePanel">
            <div class="modal-box max-w-lg space-y-4">
                <h3 class="font-bold text-lg">{{ tr('凭据加密', 'Credential encryption') }}</h3>
                <div v-if="checking" class="flex items-center gap-2 text-sm text-base-content/70"><span class="loading loading-spinner loading-xs" />{{ tr('正在检查本地数据状态…', 'Checking local data…') }}</div>
                <div v-else-if="status" class="flex items-center justify-between gap-2 rounded-xl bg-base-200 p-3">
                    <span class="flex items-center gap-2 text-sm"><ShieldCheckIcon class="size-5 text-base-content/60" />{{ tr('加密状态', 'Encryption status') }}</span>
                    <span class="badge badge-soft" :class="badge">{{ stateLabel }}</span>
                </div>
                <p v-if="status?.busy" class="text-sm text-warning" role="status">{{ tr('已有凭据操作正在执行，请稍后刷新。', 'A credential operation is already running. Refresh later.') }}</p>
                <div v-if="status?.state === 'enabled' && !status.syncPending && !enabledAction" class="space-y-2 text-sm text-base-content/75">
                    <p>{{ tr('本地凭据已加密。只要加密的数据目录保留，重装系统或更换电脑时，可以使用加密密码解锁原主密钥。', 'Local credentials are encrypted. As long as the encrypted data directory is retained, the encryption password can unlock the original master key after reinstalling or moving to another computer.') }}</p>
                    <p>{{ tr('此处不会更换现有主密钥。跨机器轮换密钥需协调所有安装，不可单独重置。', 'This wizard does not replace the existing master key. Rotation must be coordinated across installations.') }}</p>
                    <p v-if="!status.recoveryConfigured" class="text-warning">{{ tr('尚未设置加密密码。请设置后再依赖密码恢复。', 'No encryption password configured. Set one before relying on password recovery.') }}</p>
                    <div class="flex flex-wrap gap-2">
                        <button v-if="!status.recoveryConfigured" type="button" class="btn btn-outline btn-sm" :disabled="busy || status.busy" @click="enabledAction = 'set-recovery-password'; step = 2">{{ tr('设置加密密码', 'Set encryption password') }}</button>
                        <button v-else type="button" class="btn btn-outline btn-sm" :disabled="busy || status.busy || !status.serverRunning" @click="enabledAction = 'change-password'; step = 2">{{ tr('修改加密密码', 'Change encryption password') }}</button>
                    </div>
                    <div v-if="result?.backupPath" class="rounded-lg bg-success/10 p-3 text-success"><span class="font-medium">{{ tr('操作前加密备份', 'Encrypted backup before operation') }}</span><code class="block break-all text-xs mt-1">{{ result.backupPath }}</code></div>
                </div>
                <div v-else-if="status?.state === 'locked' && !status.markerPresent && !status.syncPending" class="text-sm text-warning">
                    {{ tr('无法确认原有主密钥和加密标记。为避免丢失数据，此向导不会生成新密钥覆盖，请先恢复原始加密标记及对应主密钥。', 'The original master key and encryption marker could not be verified. This wizard will not generate a replacement. Recover the original marker and matching key first.') }}
                </div>
                <template v-else-if="action && status">
                    <div v-if="needsBackup && !status.serverRunning" class="text-sm text-warning">{{ tr('启用加密前需要创建并验证备份。请先启动本地服务。', 'Start the local server before enabling encryption so it can create and verify a backup.') }}</div>
                    <div v-if="step === 1" class="space-y-3">
                        <p v-if="status.state === 'plaintext'" class="text-sm text-base-content/70">{{ tr('选择加密方式。启用前会创建加密备份，完成后重新启动服务。工作中的任务不会被强制中止。', 'Choose an encryption option. A backup is created before enabling encryption, then the service restarts. Active tasks will not be forcibly interrupted.') }}</p>
                        <div v-if="status.state === 'plaintext'" class="space-y-2" role="radiogroup" :aria-label="tr('主密钥来源', 'Master key source')">
                            <label class="flex gap-3 rounded-xl border border-base-300 p-3 cursor-pointer" :class="!existingKey ? 'border-primary bg-primary/5' : ''">
                                <input type="radio" class="radio radio-primary radio-sm mt-0.5" :value="false" v-model="existingKey" name="credential-key-source" :disabled="busy" />
                                <span><span class="font-medium text-sm">{{ tr('生成新主密钥', 'Generate a new master key') }}</span><span class="block text-xs text-base-content/60 mt-1">{{ tr('首次启用时自动生成随机主密钥，使用加密密码保护。', 'For first-time activation; a random master key is generated and protected by your encryption password.') }}</span></span>
                            </label>
                            <label class="flex gap-3 rounded-xl border border-base-300 p-3 cursor-pointer" :class="existingKey ? 'border-primary bg-primary/5' : ''">
                                <input type="radio" class="radio radio-primary radio-sm mt-0.5" :value="true" v-model="existingKey" name="credential-key-source" :disabled="busy" />
                                <span><span class="font-medium text-sm">{{ tr('使用已有主密钥', 'Use an existing master key') }}</span><span class="block text-xs text-base-content/60 mt-1">{{ tr('已有另一台电脑的加密数据目录和加密密码，需要同步同一套凭据。', 'Use an encrypted data folder and encryption password from another computer to synchronize the same credentials.') }}</span></span>
                            </label>
                        </div>
                        <p v-else-if="action === 'recover-sync'" class="text-sm text-base-content/70">{{ tr('上次凭据同步或密钥域合并尚未完成，将使用本地恢复记录恢复，不需要远端数据。', 'A credential sync or key-domain join was interrupted. Recover using its local recovery record; no remote data is needed.') }}</p>
                        <p v-else-if="status.state === 'migrating'" class="text-sm text-base-content/70">{{ tr('上一次加密尚未完成。继续加密不会重置原有主密钥，也不会重新创建备份。', 'The previous encryption operation was interrupted. Continue without replacing the original key or creating a second backup.') }}</p>
                        <p v-else class="text-sm text-base-content/70">{{ tr('输入此前设置的加密密码，从保留的本地加密数据中恢复主密钥，然后重新启动服务。不会覆盖已有主密钥。', 'Enter the encryption password set earlier. Restore the master key from retained local encrypted data before restarting the server. The existing key will not be overwritten.') }}</p>
                    </div>
                    <div v-else class="space-y-3">
                        <div v-if="needsBackup" class="space-y-2">
                            <h4 class="font-medium text-sm">{{ tr('1. 加密备份', '1. Encrypted backup') }}</h4>
                            <button type="button" class="btn btn-outline btn-sm w-full justify-start min-w-0" :disabled="busy" @click="pick('backup')"><FolderOpenIcon class="size-4 shrink-0" /><span class="truncate">{{ backupDirectory || tr('选择备份目录', 'Choose backup folder') }}</span></button>
                            <p class="text-xs text-base-content/60">{{ changingPassword ? tr('修改前的备份使用旧加密密码保护。', 'The backup before the change uses the old encryption password.') : tr('备份使用下方的加密密码进行加密，无需单独设置密码。', 'The backup is encrypted using the encryption password below; no separate password is required.') }}</p>
                        </div>
                        <div v-if="needsRecoveryPassword" class="space-y-2">
                            <h4 class="font-medium text-sm">{{ needsBackup ? tr('2. 加密密码', '2. Encryption password') : tr('加密密码', 'Encryption password') }}</h4>
                            <button v-if="needsSource" type="button" class="btn btn-outline btn-sm w-full justify-start min-w-0" :disabled="busy" @click="pick('source')"><FolderOpenIcon class="size-4 shrink-0" /><span class="truncate">{{ sourceDirectory || tr('选择已有加密数据目录', 'Choose existing encrypted data folder') }}</span></button>
                            <template v-if="changingPassword">
                                <label for="migration-old-password" class="text-xs font-medium">{{ tr('旧加密密码', 'Old encryption password') }}</label>
                                <input id="migration-old-password" type="password" v-model="oldPassword" autocomplete="current-password" maxlength="1024" class="input input-bordered input-sm w-full" :disabled="busy" @input="confirmed = false" />
                            </template>
                            <label for="migration-recovery-password" class="text-xs font-medium">{{ changingPassword ? tr('新加密密码（至少 12 个字符）', 'New encryption password (at least 12 characters)') : tr('加密密码（至少 12 个字符）', 'Encryption password (at least 12 characters)') }}</label>
                            <input id="migration-recovery-password" type="password" v-model="recoveryPassword" :autocomplete="confirmRecoveryPassword ? 'new-password' : 'current-password'" maxlength="1024" class="input input-bordered input-sm w-full" :disabled="busy" @input="confirmed = false" />
                            <input v-if="confirmRecoveryPassword" :aria-label="tr('再次输入加密密码', 'Confirm encryption password')" type="password" v-model="recoveryConfirmation" autocomplete="new-password" maxlength="1024" class="input input-bordered input-sm w-full" :placeholder="tr('再次输入加密密码', 'Confirm encryption password')" :disabled="busy" @input="confirmed = false" />
                            <p v-if="confirmRecoveryPassword && recoveryConfirmation && recoveryPassword !== recoveryConfirmation" class="text-xs text-error">{{ tr('两次加密密码不一致', 'Encryption passwords do not match') }}</p>
                            <p v-if="changingPassword" class="text-xs text-base-content/60">{{ tr('仅修改保护主密钥的加密密码，不更换主密钥或重写凭据；旧备份仍可能需要旧密码。其他同步安装需协调更新。', 'Only the password protecting the master key changes; credentials and the key are unchanged. Older backups may still need the old password. Coordinate updates on other synchronized installations.') }}</p>
                            <p v-else class="text-xs text-base-content/60">{{ tr('请记住加密密码。只要保留原加密数据目录，密码即可恢复主密钥。若原主密钥丢失且忘记密码，将无法恢复。', 'Remember this encryption password. As long as the original encrypted data directory is retained, it can restore the master key. If the original key and the password are both lost, the credentials cannot be recovered.') }}</p>
                        </div>
                        <label class="flex items-start gap-2 rounded-lg bg-base-200 p-3 cursor-pointer"><input type="checkbox" class="checkbox checkbox-sm mt-0.5 shrink-0" v-model="confirmed" :disabled="busy" />
                            <span class="text-sm">{{ changingPassword ? tr('我确认备份使用旧加密密码，同意停止本地服务并修改加密密码。', 'I understand the backup uses the old encryption password and authorize stopping the local server and changing the password.') : needsBackup ? tr('我理解备份与凭据恢复使用此密码，同意停止本地服务并启用加密。', 'I understand the backup uses this encryption password and authorize stopping the local server and enabling encryption.') : action === 'recover-sync' ? tr('我确认使用本地恢复记录恢复未完成的凭据操作。', 'I authorize recovery of the interrupted local credential operation.') : tr('我确认使用匹配的主密钥，恢复加密访问本地凭据加密。', 'I confirm the matching master key and authorize recovery of local credential protection.') }}</span>
                        </label>
                    </div>
                </template>
                <p v-if="running" class="flex items-center gap-2 text-sm text-base-content/70" role="status"><span class="loading loading-spinner loading-sm" />{{ tr('正在验证并执行，请勿关闭应用…', 'Verifying and applying changes. Keep the application open…') }}</p>
                <p v-if="error" class="text-sm text-error break-words" role="alert">{{ error }}</p>
                <div class="modal-action justify-between flex-wrap gap-2">
                    <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="refreshStatus">{{ tr('刷新状态', 'Refresh status') }}</button>
                    <div class="flex gap-2">
                        <button v-if="step === 2 && action" type="button" class="btn btn-sm" :disabled="busy" @click="step = 1; enabledAction = undefined; clearSecrets()">{{ tr('上一步', 'Back') }}</button>
                        <button v-else type="button" class="btn btn-sm" :disabled="running || picking" @click="closePanel">{{ tr('关闭', 'Close') }}</button>
                        <button v-if="action && step === 1" type="button" class="btn btn-primary btn-sm" :disabled="busy || !available" @click="step = 2">{{ tr('下一步', 'Next') }}</button>
                        <button v-else-if="action && step === 2" type="button" class="btn btn-primary btn-sm" :disabled="!canRun" @click="run">{{ changingPassword ? tr('修改加密密码', 'Change encryption password') : needsBackup ? tr('启用加密', 'Enable encryption') : action === 'set-recovery-password' ? tr('保存加密密码', 'Save encryption password') : tr('恢复加密访问', 'Recover encrypted access') }}</button>
                    </div>
                </div>
            </div>
        </dialog>
    </Teleport>
</template>
