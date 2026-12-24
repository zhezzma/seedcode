<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRightIcon, ShieldCheckIcon } from '@heroicons/vue/24/outline'
import { useUiSettingsStore } from '../../stores/setting'
import { canManageCredentials, credentialProtectionStatus, CredentialOperationError, runCredentialProtection, sameCredentialGateway, secureCredentialGateway, type CredentialGateway, type CredentialProtectionOperation, type CredentialProtectionStatus } from '../../utils/credential-protection'

const { locale } = useI18n()
const tr = (zh:string,en:string) => locale.value.toLowerCase().startsWith('zh') ? zh : en
const config = useUiSettingsStore()
const dialog = ref<HTMLDialogElement>()
const status = ref<CredentialProtectionStatus>()
const phase = ref<'idle'|'checking'|'running'|'restarting'>('idle')
const action = ref<CredentialProtectionOperation['action']>()
const password = ref('')
const confirmation = ref('')
const oldPassword = ref('')
const confirmed = ref(false)
const error = ref('')
const success = ref(false)
const backupPath = ref('')
let pinned: CredentialGateway | undefined
let controller: AbortController | undefined
const current = () => config.activeGateway
const managed = computed(() => !!status.value && !!current() && canManageCredentials(current()!,status.value))
const busy = computed(() => phase.value !== 'idle')
const valid = computed(() => managed.value && !!action.value && !busy.value && confirmed.value &&
    password.value.length >= 12 && password.value.length <= 1024 && password.value === confirmation.value &&
    (action.value !== 'change-password' || oldPassword.value.length >= 12 && oldPassword.value.length <= 1024 && oldPassword.value !== password.value))
const stateLabel = computed(() => {
    switch(status.value?.state) {
        case 'plaintext': return tr('未启用','Not enabled')
        case 'enabled': return tr('已启用','Enabled')
        case 'migrating': return tr('加密未完成','Encryption interrupted')
        case 'locked': return tr('凭据已锁定','Credentials locked')
        default: return tr('未知','Unknown')
    }
})
function clearSecrets() { password.value = ''; confirmation.value = ''; oldPassword.value = ''; confirmed.value = false }
function close() {
    controller?.abort(); controller = undefined; pinned = undefined; phase.value = 'idle'; status.value = undefined
    clearSecrets(); action.value = undefined; success.value = false; error.value = ''; backupPath.value = ''; dialog.value?.close()
}
watch(() => [current()?.id,current()?.apiBaseUrl,current()?.token],() => { if (pinned && !sameCredentialGateway(pinned,current())) close() },{flush:'sync'})
onUnmounted(close)
async function refresh() {
    if (busy.value || !current()) return
    pinned = {...current()!}; controller?.abort()
    const gateway = pinned, active = new AbortController()
    controller = active; phase.value = 'checking'; status.value = undefined; action.value = undefined; error.value = ''; success.value = false; backupPath.value = ''; clearSecrets()
    try {
        const next = await credentialProtectionStatus(gateway,active.signal)
        if (!active.signal.aborted && sameCredentialGateway(gateway,current())) status.value = next
    } catch {
        if (!active.signal.aborted) error.value = tr('无法确认当前服务器的凭据加密状态。请确认服务器支持此功能并刷新。','Could not verify encryption status. Confirm the server supports this feature and refresh.')
    } finally { if (controller === active) phase.value = 'idle' }
}
function open() { dialog.value?.showModal(); void refresh() }
function select(next: CredentialProtectionOperation['action']) { clearSecrets(); error.value = ''; success.value = false; backupPath.value = ''; action.value = next }
async function run() {
    if (!valid.value || !pinned || !status.value || !sameCredentialGateway(pinned,current()) || !action.value) return
    const gateway = pinned, before = status.value, active = new AbortController()
    controller?.abort(); controller = active; phase.value = 'running'; error.value = ''; success.value = false
    const operation: CredentialProtectionOperation = action.value === 'change-password'
        ? {action:action.value,confirmed:true,oldPassword:oldPassword.value,newPassword:password.value}
        : {action:action.value,confirmed:true,password:password.value}
    clearSecrets()
    try {
        const result = await runCredentialProtection(gateway,before,operation,active.signal,() => { if (controller === active) phase.value = 'restarting' })
        if (controller !== active || active.signal.aborted) return
        status.value = result.status; success.value = result.acknowledged; backupPath.value = result.backupPath || ''; action.value = undefined
        if (!result.acknowledged) error.value = tr('服务器加密状态已更新，但未收到本次操作的确认，无法验证本次提交的密码。', 'The server encryption state changed, but this operation was not acknowledged. The submitted password is not verified.')
    } catch (cause) {
        if (controller !== active || active.signal.aborted) return
        status.value = undefined; action.value = undefined
        error.value = cause instanceof CredentialOperationError && cause.status >= 400 && cause.status < 500
            ? tr('操作被服务器拒绝。请确认当前权限、密码和服务器任务状态，然后刷新。','Server rejected the operation. Check permissions, password and active tasks, then refresh.')
            : tr('尚未确认操作结果。服务器可能仍在处理，请稍后刷新；不要重复提交密码。','Operation not confirmed. The server may still be processing. Refresh later; do not submit the password again.')
    } finally {
        if (controller === active) { phase.value = 'idle'; clearSecrets() }
    }
}
</script>

<template>
    <li>
        <button type="button" class="flex items-center justify-between gap-3 p-4 w-full text-left hover:bg-base-300 transition-colors" @click="open">
            <span class="flex items-center gap-3 min-w-0">
                <ShieldCheckIcon class="h-5 w-5 shrink-0 text-base-content/60" />
                <span class="font-medium">{{ tr('凭据加密','Credential encryption') }}</span>
            </span>
            <ChevronRightIcon class="h-5 w-5 shrink-0 text-base-content/40" />
        </button>
    </li>
    <Teleport to="body">
        <dialog ref="dialog" class="modal" @cancel.prevent="close">
            <div class="modal-box max-w-md space-y-4 min-w-0">
                <h3 class="font-bold text-lg">{{ tr('凭据加密','Credential encryption') }}</h3>
                <div v-if="status" class="flex justify-between items-center gap-2 rounded-xl bg-base-200 p-3">
                    <span class="flex items-center gap-2 text-sm"><ShieldCheckIcon class="size-5 text-base-content/60" />{{ tr('加密状态','Encryption status') }}</span>
                    <span class="badge badge-soft" :class="status.state === 'enabled' ? 'badge-success' : status.state === 'locked' ? 'badge-error' : 'badge-warning'">{{ stateLabel }}</span>
                </div>
                <div v-if="busy" role="status" class="flex items-center gap-2 text-sm text-base-content/70">
                    <span class="loading loading-spinner loading-xs shrink-0" />{{ phase === 'checking' ? tr('正在检查服务器…','Checking server…') : phase === 'running' ? tr('服务器正在备份和更新加密设置…','Server is backing up and updating encryption…') : tr('等待服务器重启并确认加密状态…','Waiting for restart and verification…') }}
                </div>
                <div v-if="error" role="alert" class="text-sm text-error break-words">{{ error }}</div>
                <div v-if="success" role="status" class="rounded-lg bg-success/10 p-3 text-success text-sm">{{ tr('加密设置已生效。','Encryption settings verified.') }}<code v-if="backupPath" class="block mt-1 break-all text-xs">{{ backupPath }}</code></div>
                <template v-if="status && !busy">
                    <p v-if="status.canManage && !status.busy && action && (!current() || !secureCredentialGateway(current()!) || !status.secure)" class="text-sm text-warning">{{ tr('当前使用 HTTP，密码可能被截获。建议在可信网络中操作。','This HTTP connection may expose your password. Use a trusted network.') }}</p>
                    <div v-if="status.reason === 'extension-update-required'" class="text-sm text-warning space-y-1">
                        <p>{{ tr('请先更新以下扩展再启用加密。','Update the following extensions before enabling encryption.') }}</p>
                        <ul v-if="status.blockedExtensions?.length" class="list-disc pl-5 break-words">
                            <li v-for="name in status.blockedExtensions" :key="name">{{ name }}</li>
                        </ul>
                        <p class="text-xs">{{ tr('更新后点击刷新。','Refresh after updating.') }}</p>
                    </div>
                    <p v-else-if="status.reason === 'unsupported-restart'" class="text-sm text-warning">{{ tr('当前服务器不支持自动重启，请在服务器本机操作。','This server does not support automatic restart. Manage encryption on the server itself.') }}</p>
                    <p v-else-if="!status.canManage" class="text-sm text-warning">{{ tr('需要服务器所有者身份才能修改加密设置。','Only the server owner can change encryption settings.') }}</p>
                    <p v-else-if="status.busy" class="text-sm text-warning">{{ tr('服务器正在执行其他操作，请稍后刷新。','Another operation is running. Refresh later.') }}</p>
                    <p v-else-if="status.state === 'locked' || status.state === 'migrating'" class="text-sm text-warning">{{ tr('请在服务器本机恢复加密访问。','Recover encrypted access on the server itself.') }}</p>
                    <template v-else-if="!action">
                        <p class="text-sm text-base-content/70">{{ status.state === 'plaintext' ? tr('为服务器保存的模型与扩展凭据启用加密。请妥善保存密码。','Encrypt the server’s stored model and extension credentials. Keep your password safe.') : tr('凭据已加密。保留加密数据目录和密码，即可恢复原有加密访问。','Credentials are encrypted. Retain the encrypted data directory and password to recover access.') }}</p>
                        <button type="button" class="btn btn-primary btn-sm" :disabled="!managed" @click="select(status.state === 'plaintext' ? 'enable' : status.recoveryConfigured ? 'change-password' : 'set-password')">{{ status.state === 'plaintext' ? tr('启用加密','Enable encryption') : status.recoveryConfigured ? tr('修改加密密码','Change encryption password') : tr('设置加密密码','Set encryption password') }}</button>
                    </template>
                    <div v-else class="space-y-3">
                        <p class="text-sm text-base-content/70">{{ tr('服务器将在操作前自动创建加密备份，并在完成后重新启动。正在执行的任务不会被强制终止。','The server creates an encrypted backup before the operation and restarts afterward. Active tasks will not be forcibly stopped.') }}</p>
                        <label v-if="action === 'change-password'" class="fieldset">
                            <span class="label">{{ tr('当前密码','Current password') }}</span>
                            <input v-model="oldPassword" type="password" autocomplete="current-password" maxlength="1024" class="input w-full" />
                        </label>
                        <label class="fieldset">
                            <span class="label">{{ action === 'change-password' ? tr('新密码','New password') : tr('加密密码','Encryption password') }}</span>
                            <input v-model="password" type="password" autocomplete="new-password" maxlength="1024" class="input w-full" :placeholder="tr('至少 12 个字符','At least 12 characters')" />
                        </label>
                        <label class="fieldset">
                            <span class="label">{{ tr('确认密码','Confirm password') }}</span>
                            <input v-model="confirmation" type="password" autocomplete="new-password" maxlength="1024" class="input w-full" />
                        </label>
                        <label class="flex items-start gap-2 text-sm"><input v-model="confirmed" type="checkbox" class="checkbox checkbox-sm shrink-0" /><span>{{ tr('我已保存密码，并确认操作和服务器重启。','I have saved the password and confirm this operation and server restart.') }}</span></label>
                        <div class="flex flex-wrap gap-2">
                            <button class="btn btn-ghost btn-sm" type="button" @click="action = undefined; clearSecrets()">{{ tr('取消','Cancel') }}</button>
                            <button class="btn btn-primary btn-sm" type="button" :disabled="!valid" @click="run">{{ action === 'enable' ? tr('启用加密','Enable encryption') : tr('确认修改','Confirm change') }}</button>
                        </div>
                    </div>
                </template>
                <div class="modal-action">
                    <button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="refresh">{{ tr('刷新','Refresh') }}</button>
                    <button class="btn btn-sm" type="button" @click="close">{{ tr('关闭','Close') }}</button>
                </div>
            </div>
        </dialog>
    </Teleport>
</template>
