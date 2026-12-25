<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useUiSettingsStore, LOCAL_GATEWAY_ID } from '../stores/setting'
import { localServer, effectiveGatewayMode, restartLocalServer } from '../composables/local-server'
import { useModelsState } from '../composables/useModelsState'
import type { KnownApi } from '../types/chat'
import { useAgentsState } from '../composables/useAgentsState'
import { useAppInit } from '../composables/useAppInit'
import { isTauri, isDesktopTauri } from '../utils/environment'
import { initializeFreshCredentials, canContinueInitialCredentials } from '../utils/setup-credential-migration'
import { canManageCredentials, credentialProtectionStatus, runCredentialProtection, sameCredentialGateway, secureCredentialGateway, type CredentialGateway, type CredentialProtectionStatus } from '../utils/credential-protection'
import { addPairedGateway, defaultSetupGateway, DeviceRequestError, deviceLabel, normalizeDeviceGateway, pairingErrorKey, pairingFromAddress, redeemGatewayPairing } from '../utils/device-pairing'

import {
    ArrowRightIcon,
    EyeIcon,
    EyeSlashIcon,
    ServerIcon,
    UserCircleIcon,
    CpuChipIcon,
    SparklesIcon,
    CubeIcon,
    GlobeAltIcon,
    KeyIcon,
    PhotoIcon
} from '@heroicons/vue/24/outline'

const router = useRouter()
const { t, locale } = useI18n()
const tr = (zh: string, en: string) => locale.value.toLowerCase().startsWith('zh') ? zh : en
const configStore = useUiSettingsStore()
const modelsState = useModelsState()
const agentsState = useAgentsState()
const appInit = useAppInit()

// Wizard State
const currentStep = ref(1)
const steps = computed(() => [
    { id: 1, title: t('setup.steps.connect'), icon: ServerIcon },
    { id: 2, title: t('setup.steps.model'), icon: CpuChipIcon },
    { id: 3, title: t('setup.steps.agent'), icon: UserCircleIcon }
])

// Step 1: Connection State
const apiBaseUrl = ref(defaultSetupGateway(window.location.origin, isTauri()))
const authToken = ref('')
const usePairCode = ref(true)
const pairCode = ref('')
let pairingAbort: AbortController | undefined
onUnmounted(() => pairingAbort?.abort())
const isLoading = ref(false)
const error = ref('')
const showPassword = ref(false)
// 引导页名称输入：写入网关条目（GatewayProfile.name），留空走 store 兜底
const gatewayName = ref('')

// 内置服务端模式（Tauri + bundled）：本地服务由应用托管，
// 引导页不再要求手填网关地址；"连接远程服务器"是显式的高级选项
const isLocalMode = computed(() => effectiveGatewayMode() === 'local')
const showRemoteForm = ref(!isLocalMode.value)

// Native status decides whether the installation is genuinely fresh. The
// optional password never enters the gateway store or an HTTP request.
const setupEncryptionEligible = computed(() => isDesktopTauri && localServer.bundled && isLocalMode.value && !showRemoteForm.value && currentStep.value === 1)
const freshEncryption = ref(false)
const checkingFresh = ref(false)
const setupEncryptionPassword = ref('')
const setupEncryptionConfirmation = ref('')
const setupEncryptionRetry = ref(false)
const setupEncryptionObserved = ref<'plaintext'|'enabled'>()
const validSetupEncryption = computed(() => canContinueInitialCredentials(setupEncryptionPassword.value, setupEncryptionConfirmation.value, setupEncryptionRetry.value))
function resolveSetupEncryptionRetry() { setupEncryptionRetry.value = false; clearSetupEncryption(); error.value = '' }
let freshRevision = 0
let setupDisposed = false
function clearSetupEncryption() { setupEncryptionPassword.value = ''; setupEncryptionConfirmation.value = '' }
async function checkFreshEncryption() {
    const rev = ++freshRevision
    freshEncryption.value = false
    setupEncryptionObserved.value = undefined
    checkingFresh.value = false
    if (!setupEncryptionEligible.value || localServer.state !== 'running') {
        clearSetupEncryption()
        return
    }
    checkingFresh.value = true
    try {
        const { invoke } = await import('@tauri-apps/api/core')
        if (!setupEncryptionEligible.value || rev !== freshRevision) return
        const status = await invoke<{ fresh?: boolean; state?: string; busy?: boolean }>('credential_migration_status')
        if (!setupDisposed && rev === freshRevision && setupEncryptionEligible.value) {
            freshEncryption.value = status.fresh === true && status.state === 'plaintext' && status.busy === false
            if (status.busy === false && (status.state === 'plaintext' || status.state === 'enabled')) setupEncryptionObserved.value = status.state
        }
    } catch { /* Setup remains available when the native optional feature is unavailable. */ }
    finally { if (!setupDisposed && rev === freshRevision) checkingFresh.value = false }
}
watch([setupEncryptionEligible, () => localServer.state], () => { void checkFreshEncryption() }, { immediate: true })
onUnmounted(() => { setupDisposed = true; freshRevision++; clearSetupEncryption() })

function waitForFreshRestart(previousPid: number | null): Promise<void> {
    // Native returns only after its restart operation, but the event carrying
    // the refreshed gateway can arrive later. Do not request models on the old child.
    const ready = () => localServer.state === 'running' && !!localServer.url && !!localServer.token && (previousPid == null || localServer.pid !== previousPid)
    if (ready()) return Promise.resolve()
    return new Promise((resolve, reject) => {
        const stop = watch([() => localServer.state, () => localServer.pid, () => localServer.url, () => localServer.token], () => {
            if (ready()) { clearTimeout(timer); stop(); resolve() }
            else if (localServer.state === 'failed') { clearTimeout(timer); stop(); reject(new Error('Local server restart failed')) }
        })
        const timer = setTimeout(() => { stop(); reject(new Error('Local server restart was not confirmed')) }, 15_000)
    })
}


// Step 2: Model State
const modelProviderId = ref('openai')
const customProviderId = ref('')
const modelBaseUrl = ref('https://api.openai.com/v1')
const modelApiKey = ref('')
const modelApiType = ref<KnownApi>('openai-completions')
const modelIsSubmitting = ref(false)
const modelEncryptionPassword = ref('')
const modelEncryptionConfirmation = ref('')
const modelEncryptionStatus = ref<CredentialProtectionStatus>()
const checkingModelEncryption = ref(false)
const modelEncryptionUncertain = ref(false)
const modelEncryptionRetry = ref(false)
const modelEncryptionObserved = ref<'plaintext'|'enabled'>()
function resolveModelEncryptionRetry() { modelEncryptionRetry.value = false; clearModelEncryption(); error.value = '' }
let modelEncryptionGateway: CredentialGateway | undefined
let modelEncryptionAbort: AbortController | undefined
const validModelEncryption = computed(() => canContinueInitialCredentials(modelEncryptionPassword.value, modelEncryptionConfirmation.value, modelEncryptionRetry.value))
function clearModelEncryption() { modelEncryptionPassword.value = ''; modelEncryptionConfirmation.value = '' }
async function checkModelEncryption() {
    modelEncryptionAbort?.abort()
    modelEncryptionGateway = undefined; modelEncryptionStatus.value = undefined; modelEncryptionObserved.value = undefined; checkingModelEncryption.value = false
    clearModelEncryption()
    const selected = configStore.activeGateway
    if (currentStep.value !== 2 || selected?.type !== 'remote') return
    const gateway = {...selected}, active = new AbortController()
    modelEncryptionAbort = active; checkingModelEncryption.value = true
    try {
        const status = await credentialProtectionStatus(gateway,active.signal)
        if (!active.signal.aborted && sameCredentialGateway(gateway,configStore.activeGateway)) {
            if (status.fresh && status.state === 'plaintext' && canManageCredentials(gateway,status)) {
                modelEncryptionGateway = gateway; modelEncryptionStatus.value = status
            }
            if (!status.busy && (status.state === 'plaintext' || status.state === 'enabled')) {
                if (status.state === 'plaintext' || status.recoveryConfigured) {
                    modelEncryptionUncertain.value = false
                    modelEncryptionObserved.value = status.state
                }
            }
        }
    } catch { /* Optional feature unavailable; never infer successful encryption. */ }
    finally { if (modelEncryptionAbort === active) checkingModelEncryption.value = false }
}
watch(() => [currentStep.value,configStore.activeGateway?.id,configStore.activeGateway?.apiBaseUrl,configStore.activeGateway?.token],() => {
    modelEncryptionUncertain.value = modelEncryptionRetry.value; void checkModelEncryption()
},{flush:'sync'})
onUnmounted(() => { modelEncryptionAbort?.abort(); clearModelEncryption() })

async function enableBeforeModel() {
    if (!modelEncryptionPassword.value && !modelEncryptionConfirmation.value) return
    const gateway = modelEncryptionGateway, before = modelEncryptionStatus.value, active = new AbortController()
    if (!validModelEncryption.value || !gateway || !before || !sameCredentialGateway(gateway,configStore.activeGateway))
        throw Error(tr('请刷新加密状态并检查密码。','Refresh encryption status and check your password.'))
    modelEncryptionAbort?.abort(); modelEncryptionAbort = active
    const operation = {action:'enable' as const,confirmed:true as const,password:modelEncryptionPassword.value}
    clearModelEncryption()
    modelEncryptionRetry.value = true
    modelEncryptionUncertain.value = true
    try {
        const current = await credentialProtectionStatus(gateway,active.signal)
        if (!current.fresh || current.state !== 'plaintext' || !canManageCredentials(gateway,current))
            throw Error('Encryption not available')
        const result = await runCredentialProtection(gateway,current,operation,active.signal,()=>{})
        if (!result.acknowledged || active.signal.aborted || !sameCredentialGateway(gateway,configStore.activeGateway)) throw Error('Encryption operation not confirmed')
        modelEncryptionStatus.value = undefined; modelEncryptionUncertain.value = false; modelEncryptionRetry.value = false
    } catch {
        throw Error(tr('未确认加密成功。请刷新加密状态后再继续，不会保存模型密钥。','Encryption not confirmed. Refresh encryption status before continuing; the model key has not been saved.'))
    } finally { operation.password = ''; clearModelEncryption() }
}

const providerOptions: Array<{ id: string, name: string, baseUrl: string, api: KnownApi }> = [
    { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', api: 'openai-completions' },
    { id: 'anthropic', name: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1', api: 'anthropic-messages' },
    { id: 'google', name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', api: 'google-generative-ai' },
    { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', api: 'openai-completions' },
    { id: 'ollama', name: 'Ollama', baseUrl: 'http://localhost:11434/v1', api: 'openai-completions' },
    { id: 'custom', name: 'Custom', baseUrl: '', api: 'openai-completions' }
]

watch(modelProviderId, (newId) => {
    const provider = providerOptions.find(p => p.id === newId)
    if (provider && newId !== 'custom') {
        modelBaseUrl.value = provider.baseUrl
        modelApiType.value = provider.api
    } else if (newId === 'custom') {
        modelBaseUrl.value = ''
    }
})

// Step 3: Agent State
const agentName = ref(t('setup.agentStep.defaultDescription'))
const avatarFile = ref<File | null>(null)
const avatarPreview = ref('')
const fileInput = ref<HTMLInputElement | null>(null) // Add ref for file input
const agentIsSubmitting = ref(false)

const triggerFileInput = () => {
    fileInput.value?.click()
}

const handleFileChange = (event: Event) => {
    const input = event.target as HTMLInputElement
    if (input.files && input.files[0]) {
        const file = input.files[0]
        avatarFile.value = file

        const reader = new FileReader()
        reader.onload = (e) => {
            avatarPreview.value = e.target?.result as string
        }
        reader.readAsDataURL(file)
    }
}

// --- Step 1: Connection Logic ---

// 本地模式：服务端由 Rust 托管，无需手填地址；就绪后写 local 条目并进入后续步骤
const handleLocalSubmit = async () => {
    if (isLoading.value || !validSetupEncryption.value) return
    isLoading.value = true
    error.value = ''

    // Empty input intentionally skips native initialization. A rejected
    // password is never silently treated as consent to continue in plaintext.
    if (setupEncryptionPassword.value || setupEncryptionConfirmation.value) {
        const password = setupEncryptionPassword.value, confirmation = setupEncryptionConfirmation.value
        const eligible = setupEncryptionEligible.value && freshEncryption.value && localServer.state === 'running'
        const previousPid = localServer.pid
        setupEncryptionRetry.value = true
        clearSetupEncryption()
        try {
            const { invoke } = await import('@tauri-apps/api/core')
            await initializeFreshCredentials(password, confirmation, eligible && setupEncryptionEligible.value, invoke, () => waitForFreshRestart(previousPid))
            setupEncryptionRetry.value = false
        } catch {
            error.value = tr('未能确认凭据加密完成，请检查本地服务状态后重试。', 'Credential encryption could not be confirmed. Check the local server and retry.')
            isLoading.value = false
            void checkFreshEncryption()
            return
        } finally { clearSetupEncryption() }
        if (setupDisposed) return
    }

    try {
        const profileName = gatewayName.value.trim()
        const existingLocal = configStore.gateways.find((g) => g.id === LOCAL_GATEWAY_ID)
        if (existingLocal) {
            // 保留条目上的 lastNewSessionAgentId（迁移来的本地 agent 记忆）：
            // addGateway 是整条目 upsert，会把记忆字段清掉
            // 名称留空时不覆盖：保留条目已有名称
            configStore.updateGateway(LOCAL_GATEWAY_ID, {
                apiBaseUrl: localServer.url ?? '',
                token: localServer.token ?? '',
                ...(profileName ? { name: profileName } : {}),
            })
        } else {
            configStore.addGateway({
                id: LOCAL_GATEWAY_ID,
                type: 'local',
                name: profileName || t('gateway.localManaged'),
                apiBaseUrl: localServer.url ?? '',
                token: localServer.token ?? '',
            })
        }
        configStore.setActiveGateway(LOCAL_GATEWAY_ID)
        if (localServer.url && localServer.token) {
            configStore.save({
                apiBaseUrl: localServer.url,
                token: localServer.token,
            })
        }
        await checkNextSteps()
    } catch (e: any) {
        error.value = e instanceof Error ? e.message : t('setup.connectionFailed')
        console.error(e)
        isLoading.value = false
    }
}

const restartServer = () => { restartLocalServer() }

const handleConnectionSubmit = async () => {
    if (isLoading.value) return
    let url = apiBaseUrl.value.trim()
    const token = authToken.value.trim()
    try {
        const pair = pairingFromAddress(url)
        if (pair) { url = pair.apiBaseUrl; apiBaseUrl.value = url; pairCode.value = pair.pairCode; usePairCode.value = true; authToken.value = '' }
    } catch (e) { apiBaseUrl.value = url.split('#')[0] ?? ''; error.value = t(pairingErrorKey(e)); return }

    // Validate
    if (!url) {
        error.value = t('setup.enterGatewayUrl')
        return
    }
    if (usePairCode.value ? !pairCode.value.trim() : !token) {
        error.value = usePairCode.value ? t('devices.enterCode') : t('setup.enterToken')
        return
    }

    // Validate URL format (HTTP API)
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
        error.value = t('setup.gatewayUrlFormatError')
        return
    }

    isLoading.value = true
    error.value = ''

    try {
        if (usePairCode.value) {
            const base = normalizeDeviceGateway(url)
            if (!base) throw new DeviceRequestError(400)
            const controller = new AbortController()
            pairingAbort = controller
            const initialGateway = JSON.stringify(configStore.activeGateway)
            const name = gatewayName.value
            let credential
            try { credential = await redeemGatewayPairing(base,pairCode.value.trim(),deviceLabel(name),controller.signal) }
            finally { if (pairingAbort === controller) pairingAbort = undefined }
            if (controller.signal.aborted || JSON.stringify(configStore.activeGateway) !== initialGateway) { isLoading.value = false; return }
            pairCode.value = ''
            const entry = addPairedGateway(configStore,base,credential.token,name)
            configStore.setActiveGateway(entry.id)
            await checkNextSteps()
            return
        }
        // Save configuration first
        // 远程模式：创建（或按 URL 复用）第一个远程条目并激活
        const profileName = gatewayName.value.trim()
        const existing = configStore.gateways.find(
            (g) => g.type === 'remote' && g.apiBaseUrl.replace(/\/+$/, '') === url.replace(/\/+$/, ''),
        )
        if (existing) {
            // 名称留空时不覆盖：保留条目已有名称
            configStore.updateGateway(existing.id, { token, ...(profileName ? { name: profileName } : {}) })
            configStore.setActiveGateway(existing.id)
        } else {
            // 留空时 addGateway 内部兜底为地址 host 标识
            const entry = configStore.addGateway({ type: 'remote', name: profileName, apiBaseUrl: url, token })
            configStore.setActiveGateway(entry.id)
        }

        // Connection successful.
        // Determine if we need to show Model/Agent setup steps.
        await checkNextSteps()

    } catch (e: any) {
        // Connection failed, show error
        if (usePairCode.value && e instanceof DeviceRequestError && e.status === 401) pairCode.value = ''
        error.value = usePairCode.value ? t(pairingErrorKey(e)) : t('setup.connectionFailed')
        isLoading.value = false
    }
}

const checkNextSteps = async () => {
    try {
        // Load Models
        await modelsState.loadModels()
        // If no providers/models exist, go to Step 2
        if (modelsState.availableModels.value.length === 0) {
            currentStep.value = 2
            isLoading.value = false
            return
        }

        // Load Agents
        await agentsState.loadAgents()
        // If no agents exist, go to Step 3
        if (agentsState.agentsList.length === 0) {
            currentStep.value = 3
            isLoading.value = false
            return
        }

        // All good, go Home
        configStore.save({ setupDone: true })
        void appInit.init({ force: true })
        router.push('/')
    } catch (e) {
        console.error("Failed to check next steps", e)
        isLoading.value = false // Let user stay on step 1 to retry or maybe fail gracefully?
        error.value = t('setup.connectionFailed')
    }
}

// --- Step 2: Model Logic ---

const handleModelSubmit = async () => {
    if (modelIsSubmitting.value || checkingModelEncryption.value || modelEncryptionUncertain.value || !validModelEncryption.value) return
    const isCustom = modelProviderId.value === 'custom'
    const finalProviderId = isCustom ? customProviderId.value.trim() : modelProviderId.value

    if (!finalProviderId || !modelBaseUrl.value) {
        error.value = t('setup.modelStep.errorMissingFields')
        return
    }

    modelIsSubmitting.value = true
    error.value = ''

    try {
        await enableBeforeModel()
        // Save provider
        // 仅对自定义 provider 显式传 authMode（内置 provider 不发 authMode，避免服务端 400 拒绝）：
        // - 本地免 key 预设（ollama）留空 key 视为 keyless（authMode: 'none'）；
        // - 其他自定义 provider 留空 key 显式传 authMode: 'apiKey'，防止被服务端静默归为 keyless 可用网关。
        const existingProvider = modelsState.providers.value.find(p => p.id === finalProviderId)
        const isCustomProvider = !existingProvider || existingProvider.custom
        const isKeylessPreset = isCustomProvider && finalProviderId === 'ollama' && !modelApiKey.value.trim()
        const explicitAuthMode = isCustomProvider
            ? (isKeylessPreset ? 'none' as const : 'apiKey' as const)
            : undefined

        await modelsState.saveProvider({
            id: finalProviderId,
            baseUrl: modelBaseUrl.value,
            authMode: explicitAuthMode,
            apiKey: isKeylessPreset ? undefined : modelApiKey.value,
            api: modelApiType.value
        })

        // Sync models (fetch from provider)
        // Note: syncModels triggers a fetch from the provider url.
        try {
            await modelsState.syncModels(finalProviderId)
        } catch (syncErr) {
            console.warn("Sync failed, but provider saved.", syncErr)
            // Even if sync fails, we might want to proceed or warn?
            // User can manually add models later.
        }

        // Refresh models list
        await modelsState.loadModels()

        // Go to Step 3
        currentStep.value = 3
    } catch (e: any) {
        error.value = e.message || t('setup.modelStep.errorSave')
    } finally {
        modelIsSubmitting.value = false
    }
}
// Removed skipModelStep function (Step 2 is mandatory)

// --- Step 3: Agent Logic ---

const handleAgentSubmit = async () => {
    if (!agentName.value) return

    agentIsSubmitting.value = true
    error.value = ''

    try {
        // Find a default model to use
        let defaultModel = ''
        let defaultProvider = ''

        const models = modelsState.availableModels.value
        if (models.length > 0) {
            const firstGroup = models[0]
            if (firstGroup.models.length > 0) {
                defaultProvider = firstGroup.id
                defaultModel = firstGroup.models[0].id // Use the first available model
            }
        }

        // Create Agent
        const data = new FormData()
        data.append('id', 'main') // Default ID for the first agent
        data.append('name', agentName.value)
        data.append('description', t('setup.agentStep.defaultDescription'))
        if (avatarFile.value) {
            data.append('avatar', avatarFile.value)
        }

        if (defaultModel && defaultProvider) {
            data.append('defaultModel', defaultModel)
            data.append('defaultProvider', defaultProvider)
        }

        await agentsState.createAgent(data)

        // Finish
        configStore.save({ setupDone: true })
        void appInit.init({ force: true })
        router.push('/')
    } catch (e: any) {
        error.value = e.message || t('setup.agentStep.errorCreate')
    } finally {
        agentIsSubmitting.value = false
    }
}

</script>

<template>
    <div
        class="relative h-full min-h-0 overflow-y-auto bg-gradient-to-br from-base-300 via-base-200 to-base-300 dark:from-base-100 dark:via-base-100 dark:to-base-100 flex flex-col items-center p-4">
        <!-- Decorative background elements -->
        <div class="absolute inset-0 overflow-hidden pointer-events-none">
            <div class="absolute -top-40 -right-40 w-80 h-80 bg-primary/10 rounded-full blur-3xl"></div>
            <div class="absolute -bottom-40 -left-40 w-80 h-80 bg-secondary/10 rounded-full blur-3xl"></div>
        </div>

        <div
            class="card shrink-0 my-auto bg-base-100/80 dark:bg-base-200/90 backdrop-blur-xl shadow-2xl w-full max-w-md border border-base-300 relative z-10 transition-all duration-500">
            <div class="card-body min-w-0 p-5 sm:p-8">
                <!-- Header -->
                <div class="text-center mb-8">
                    <div class="text-6xl mb-4 animate-bounce">🦀</div>
                    <h1
                        class="text-3xl font-bold bg-gradient-to-r from-primary to-secondary bg-clip-text text-transparent">
                        Seedcode
                    </h1>
                    <!-- Steps Indicator -->
                    <ul class="steps steps-sm w-full mt-6">
                        <li v-for="step in steps" :key="step.id" class="step"
                            :class="{ 'step-primary': currentStep >= step.id }">
                            {{ step.title }}
                        </li>
                    </ul>
                </div>

                <!-- Error message -->
                <div v-if="error" role="alert" class="alert alert-error alert-soft mb-4">
                    <svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5 shrink-0" fill="none" viewBox="0 0 24 24"
                        stroke="currentColor">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                            d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                    </svg>
                    <span>{{ error }}</span>
                </div>


                <!-- Step 1a: Local bundled server card（内置服务端托管，无需手填地址） -->
                <div v-if="currentStep === 1 && isLocalMode && !showRemoteForm" class="space-y-6 animate-fade-in">
                    <div class="rounded-2xl border border-base-300 bg-base-200/60 p-5">
                        <div class="flex items-center gap-3">
                            <ServerIcon class="h-6 w-6 text-primary" />
                            <div class="flex-1">
                                <p class="font-medium">{{ $t('setup.localServerTitle') }}</p>
                                <p class="text-xs opacity-60">{{ $t('setup.localServerDesc') }}</p>
                            </div>
                            <span v-if="localServer.state === 'running'" class="badge badge-success badge-soft gap-1.5">
                                <span class="inline-block h-1.5 w-1.5 rounded-full bg-success animate-pulse"></span>
                                {{ $t('setup.localServerRunning') }}
                            </span>
                            <span v-else-if="localServer.state === 'failed'" class="badge badge-error badge-soft">
                                {{ $t('setup.localServerFailed') }}
                            </span>
                            <span v-else class="badge badge-warning badge-soft gap-1.5">
                                <span class="loading loading-spinner loading-xs"></span>
                                {{ $t('setup.localServerStarting') }}
                            </span>
                        </div>
                        <p v-if="localServer.state === 'running' && localServer.url"
                            class="mt-2 font-mono text-xs opacity-50">{{ localServer.url }}</p>
                        <div v-if="localServer.state === 'failed'" class="mt-2 space-y-2">
                            <p class="text-xs text-error">{{ localServer.lastError }}</p>
                            <button type="button" class="btn btn-outline btn-xs" @click="restartServer">
                                {{ $t('setup.localServerRetry') }}
                            </button>
                        </div>
                    </div>

                    <!-- Server Name -->
                    <fieldset class="fieldset min-w-0">
                        <legend class="fieldset-legend text-sm font-medium">
                            <ServerIcon class="w-4 h-4 inline mr-1" />
                            {{ $t('gateway.serverName') }}
                        </legend>
                        <input v-model="gatewayName" :disabled="isLoading" type="text" class="input w-full focus:input-primary transition-all" />
                        <p class="label text-xs opacity-60 whitespace-normal break-words">{{ $t('gateway.serverNamePlaceholder') }}</p>
                    </fieldset>

                    <fieldset v-if="freshEncryption" class="fieldset min-w-0 space-y-1">
                        <legend class="fieldset-legend text-sm font-medium">
                            <KeyIcon class="w-4 h-4 inline mr-1" />{{ tr('凭据加密（可选，推荐）', 'Credential encryption (optional, recommended)') }}
                        </legend>
                        <input v-model="setupEncryptionPassword" type="password" autocomplete="new-password" maxlength="1024" class="input w-full" :disabled="isLoading" :placeholder="tr('设置加密密码（至少 12 个字符）', 'Encryption password (at least 12 characters)')" :aria-label="tr('加密密码', 'Encryption password')" />
                        <input v-if="setupEncryptionPassword || setupEncryptionConfirmation" v-model="setupEncryptionConfirmation" type="password" autocomplete="new-password" maxlength="1024" class="input w-full" :disabled="isLoading" :placeholder="tr('再次输入加密密码', 'Confirm encryption password')" :aria-label="tr('确认加密密码', 'Confirm encryption password')" />
                        <p class="label text-xs opacity-60 whitespace-normal break-words">{{ tr('留空可跳过，之后也能在设置中启用。保留加密数据目录并记住密码，即可恢复凭据。', 'Leave blank to skip and enable from Settings later. Keep the encrypted data directory and remember your password to recover credentials.') }}</p>
                        <p v-if="setupEncryptionConfirmation && !validSetupEncryption" class="text-xs text-error">{{ tr('密码至少 12 个字符且两次输入必须一致。', 'Use at least 12 characters and matching passwords.') }}</p>
                    </fieldset>

                    <div v-if="setupEncryptionRetry && !isLoading" class="space-y-2 text-sm text-warning" role="status">
                        <p>{{ tr('上次加密未确认。请重试，或明确选择继续。','Previous encryption was not confirmed. Retry or explicitly choose to continue.') }}</p>
                        <button v-if="setupEncryptionObserved" type="button" class="btn btn-outline btn-sm w-full" :disabled="checkingFresh" @click="resolveSetupEncryptionRetry">{{ setupEncryptionObserved === 'enabled' ? tr('使用已加密状态继续','Continue with encryption enabled') : tr('明确跳过加密','Explicitly skip encryption') }}</button>
                        <button v-else type="button" class="btn btn-outline btn-sm w-full" :disabled="checkingFresh" @click="checkFreshEncryption">{{ tr('刷新加密状态','Refresh encryption status') }}</button>
                    </div>
                    <button type="button" @click="handleLocalSubmit"
                        class="btn btn-primary btn-block gap-2 h-12 text-base shadow-lg hover:shadow-primary/25 transition-all"
                        :disabled="isLoading || checkingFresh || !validSetupEncryption || localServer.state !== 'running'">
                        <span v-if="isLoading || localServer.state !== 'running'"
                            class="loading loading-spinner loading-sm"></span>
                        <template v-else>
                            {{ $t('setup.startUsing') }}
                            <ArrowRightIcon class="h-5 w-5" />
                        </template>
                    </button>

                    <button type="button" class="btn btn-ghost btn-sm btn-block opacity-60"
                        :disabled="isLoading" @click="showRemoteForm = true">
                        {{ $t('setup.useRemoteServer') }}
                    </button>
                </div>

                <!-- Step 1b: Remote Connection Form -->
                <form v-if="currentStep === 1 && !(isLocalMode && !showRemoteForm)"
                    @submit.prevent="handleConnectionSubmit" class="space-y-6 animate-fade-in">
                    <!-- 本地模式下显式切来远程，给个返回入口 -->
                    <button v-if="isLocalMode" type="button" class="btn btn-ghost btn-sm opacity-60"
                        :disabled="isLoading" @click="showRemoteForm = false">
                        ← {{ $t('setup.useLocalServer') }}
                    </button>

                    <!-- Gateway URL -->
                    <fieldset class="fieldset min-w-0">
                        <legend class="fieldset-legend text-sm font-medium">
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5"
                                stroke="currentColor" class="w-4 h-4 inline mr-1">
                                <path stroke-linecap="round" stroke-linejoin="round"
                                    d="M5.25 14.25h13.5m-13.5 0a3 3 0 0 1-3-3m3 3a3 3 0 1 0 0 6h13.5a3 3 0 1 0 0-6m-16.5-3a3 3 0 0 1 3-3h13.5a3 3 0 0 1 3 3m-19.5 0a4.5 4.5 0 0 1 .9-2.7L5.737 5.1a3.375 3.375 0 0 1 2.7-1.35h7.126c1.062 0 2.062.5 2.7 1.35l2.587 3.45a4.5 4.5 0 0 1 .9 2.7m0 0a3 3 0 0 1-3 3m0 3h.008v.008h-.008v-.008Zm0-6h.008v.008h-.008v-.008Zm-3 6h.008v.008h-.008v-.008Zm0-6h.008v.008h-.008v-.008Z" />
                            </svg>
                            {{ $t('setup.gatewayUrl') }}
                        </legend>
                        <input v-model="apiBaseUrl" :disabled="isLoading" type="text" class="input w-full focus:input-primary transition-all"
                            placeholder="http://localhost:18789" />
                        <p class="label text-xs opacity-60 whitespace-normal break-words">{{ $t('setup.gatewayUrlHint') }}</p>
                    </fieldset>

                    <!-- Auth Token -->
                    <fieldset class="fieldset min-w-0">
                        <legend class="fieldset-legend text-sm font-medium">
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5"
                                stroke="currentColor" class="w-4 h-4 inline mr-1">
                                <path stroke-linecap="round" stroke-linejoin="round"
                                    d="M15.75 5.25a3 3 0 0 1 3 3m3 0a6 6 0 0 1-7.029 5.912c-.563-.097-1.159.026-1.563.43L10.5 17.25H8.25v2.25H6v2.25H2.25v-2.818c0-.597.237-1.17.659-1.591l6.499-6.499c.404-.404.527-1 .43-1.563A6 6 0 1 1 21.75 8.25Z" />
                            </svg>
                            {{ $t('devices.credentials') }}
                        </legend>
                        <div class="grid grid-cols-2 gap-2 mb-1 min-w-0">
                            <button class="btn btn-sm min-w-0 h-auto min-h-8 whitespace-normal py-1" :class="usePairCode ? 'btn-primary' : 'btn-ghost'" type="button" :disabled="isLoading" @click="usePairCode=true; authToken=''">{{ $t('devices.code') }}</button>
                            <button class="btn btn-sm min-w-0 h-auto min-h-8 whitespace-normal py-1" :class="!usePairCode ? 'btn-primary' : 'btn-ghost'" type="button" :disabled="isLoading" @click="usePairCode=false; pairCode=''">{{ $t('devices.legacyToken') }}</button>
                        </div>
                        <input v-if="usePairCode" v-model="pairCode" type="password" autocomplete="off" class="input w-full" :placeholder="$t('devices.enterCode')" :disabled="isLoading" />
                        <div v-else class="relative">
                            <input v-model="authToken" :disabled="isLoading" :type="showPassword ? 'text' : 'password'"
                                class="input w-full pr-12 focus:input-primary transition-all"
                                :placeholder="$t('setup.enterTokenPlaceholder')" />
                            <button type="button" @click="showPassword = !showPassword"
                                class="absolute right-3 top-1/2 -translate-y-1/2 btn btn-ghost btn-xs btn-circle">
                                <EyeSlashIcon v-if="showPassword" class="h-4 w-4" />
                                <EyeIcon v-else class="h-4 w-4" />
                            </button>
                        </div>
                        <p class="label text-xs opacity-60 whitespace-normal break-words">{{ usePairCode ? $t('devices.importHint') : $t('devices.legacyHint') }}</p>
                    </fieldset>

                    <!-- Server Name -->
                    <fieldset class="fieldset min-w-0">
                        <legend class="fieldset-legend text-sm font-medium">
                            <ServerIcon class="w-4 h-4 inline mr-1" />
                            {{ $t('gateway.serverName') }}
                        </legend>
                        <input v-model="gatewayName" :disabled="isLoading" type="text" class="input w-full focus:input-primary transition-all" />
                        <p class="label text-xs opacity-60 whitespace-normal break-words">{{ $t('gateway.serverNamePlaceholder') }}</p>
                    </fieldset>

                    <button type="submit"
                        class="btn btn-primary btn-block gap-2 h-12 text-base shadow-lg hover:shadow-primary/25 transition-all"
                        :disabled="isLoading">
                        <span v-if="isLoading" class="loading loading-spinner loading-sm"></span>
                        <template v-else>
                            {{ $t('setup.startUsing') }}
                            <ArrowRightIcon class="h-5 w-5" />
                        </template>
                    </button>
                </form>

                <!-- Step 2: Model Configuration -->
                <div v-if="currentStep === 2" class="space-y-6 animate-fade-in">
                    <p class="text-sm opacity-70 text-center">{{ $t('setup.modelStep.description') }}</p>

                    <!-- Provider -->
                    <fieldset class="fieldset min-w-0">
                        <legend class="fieldset-legend text-sm font-medium">
                            <CubeIcon class="w-4 h-4 inline mr-1" />
                            {{ $t('setup.modelStep.providerId') }}
                        </legend>
                        <select v-model="modelProviderId" class="select w-full focus:select-primary transition-all">
                            <option disabled value="">{{ $t('setup.modelStep.selectProvider') }}</option>
                            <option v-for="opt in providerOptions" :key="opt.id" :value="opt.id">
                                {{ opt.name }}
                            </option>
                        </select>
                        <div v-if="modelProviderId === 'custom'" class="mt-2 animate-fade-in">
                            <input v-model="customProviderId" type="text" class="input w-full focus:input-primary"
                                :placeholder="$t('setup.modelStep.customProvider')" />
                        </div>
                    </fieldset>

                    <!-- Base URL -->
                    <fieldset class="fieldset min-w-0">
                        <legend class="fieldset-legend text-sm font-medium">
                            <GlobeAltIcon class="w-4 h-4 inline mr-1" />
                            {{ $t('setup.modelStep.baseUrl') }}
                        </legend>
                        <input v-model="modelBaseUrl" type="text"
                            class="input w-full focus:input-primary transition-all"
                            :placeholder="$t('setup.modelStep.baseUrl')" />
                    </fieldset>

                    <!-- API Key -->
                    <fieldset class="fieldset min-w-0">
                        <legend class="fieldset-legend text-sm font-medium">
                            <KeyIcon class="w-4 h-4 inline mr-1" />
                            {{ $t('setup.modelStep.apiKey') }}
                        </legend>
                        <div class="relative">
                            <input v-model="modelApiKey" :type="showPassword ? 'text' : 'password'"
                                class="input w-full pr-12 focus:input-primary transition-all" placeholder="sk-..." />
                            <button type="button" @click="showPassword = !showPassword"
                                class="absolute right-3 top-1/2 -translate-y-1/2 btn btn-ghost btn-xs btn-circle">
                                <EyeSlashIcon v-if="showPassword" class="h-4 w-4" />
                                <EyeIcon v-else class="h-4 w-4" />
                            </button>
                        </div>
                    </fieldset>

                    <fieldset v-if="modelEncryptionStatus" class="fieldset min-w-0 space-y-1">
                        <legend class="fieldset-legend text-sm font-medium">{{ tr('凭据加密（推荐，可选）','Credential encryption (recommended, optional)') }}</legend>
                        <p class="text-xs text-base-content/70">{{ tr('设置密码后，服务器将先启用加密再保存模型密钥。留空则跳过。','Set a password to encrypt credentials before saving the model key. Leave blank to skip.') }}</p>
                        <p v-if="modelEncryptionGateway && (!secureCredentialGateway(modelEncryptionGateway) || !modelEncryptionStatus.secure)" class="text-xs text-warning">{{ tr('当前使用 HTTP，密码可能被截获。建议在可信网络中操作。','This HTTP connection may expose your password. Use a trusted network.') }}</p>
                        <input v-model="modelEncryptionPassword" type="password" autocomplete="new-password" maxlength="1024" class="input w-full" :disabled="modelIsSubmitting" :placeholder="tr('加密密码（至少 12 个字符）','Encryption password (at least 12 characters)')" />
                        <input v-if="modelEncryptionPassword || modelEncryptionConfirmation" v-model="modelEncryptionConfirmation" type="password" autocomplete="new-password" maxlength="1024" class="input w-full" :disabled="modelIsSubmitting" :placeholder="tr('确认加密密码','Confirm encryption password')" />
                    </fieldset>
                    <button v-if="modelEncryptionUncertain && !modelIsSubmitting" type="button" class="btn btn-outline btn-sm w-full" :disabled="checkingModelEncryption" @click="checkModelEncryption">{{ tr('刷新加密状态','Refresh encryption status') }}</button>
                    <div v-if="modelEncryptionRetry && !modelEncryptionUncertain && !modelIsSubmitting" class="space-y-2 text-sm text-warning" role="status">
                        <p>{{ tr('上次加密未确认。请重试，或明确选择继续。','Previous encryption was not confirmed. Retry or explicitly choose to continue.') }}</p>
                        <button v-if="modelEncryptionObserved" type="button" class="btn btn-outline btn-sm w-full" :disabled="checkingModelEncryption" @click="resolveModelEncryptionRetry">{{ modelEncryptionObserved === 'enabled' ? tr('使用已加密状态继续','Continue with encryption enabled') : tr('明确跳过加密','Explicitly skip encryption') }}</button>
                    </div>
                    <button @click="handleModelSubmit"
                        class="btn btn-primary btn-block h-12 shadow-lg hover:shadow-primary/25 transition-all"
                        :disabled="modelIsSubmitting || checkingModelEncryption || modelEncryptionUncertain || !validModelEncryption">
                        <span v-if="modelIsSubmitting" class="loading loading-spinner loading-sm"></span>
                        {{ $t('setup.modelStep.next') }}
                    </button>
                </div>

                <!-- Step 3: Agent Creation -->
                <div v-if="currentStep === 3" class="space-y-6 animate-fade-in">
                    <p class="text-sm opacity-70 text-center">{{ $t('setup.agentStep.description') }}</p>

                    <!-- Avatar Uploader (Centered) -->
                    <div class="flex flex-col items-center gap-6">
                        <div class="relative group cursor-pointer" @click="triggerFileInput">
                            <div
                                class="avatar placeholder ring-4 ring-base-200 ring-offset-2 ring-offset-base-100 rounded-full transition-all duration-300 group-hover:ring-primary/50 group-hover:shadow-lg">
                                <div
                                    class="bg-neutral text-neutral-content rounded-full w-32 h-32 shadow-inner overflow-hidden flex items-center justify-center">
                                    <img v-if="avatarPreview" :src="avatarPreview"
                                        class="object-cover w-full h-full transition-transform duration-500 group-hover:scale-105" />
                                    <span v-else class="text-6xl select-none animate-pulse-slow">🤖</span>
                                </div>
                            </div>

                            <!-- Overlay -->
                            <div
                                class="absolute inset-0 bg-black/40 rounded-full opacity-0 group-hover:opacity-100 flex flex-col items-center justify-center transition-opacity duration-300 text-white gap-2">
                                <PhotoIcon class="w-8 h-8" />
                                <span class="text-xs font-bold uppercase tracking-wider">{{
                                    $t('setup.agentStep.uploadAvatar') ||
                                    'Upload' }}</span>
                            </div>

                            <input ref="fileInput" type="file" accept="image/*" class="hidden"
                                @change="handleFileChange" />
                        </div>
                    </div>

                    <!-- Identity Fields -->
                    <fieldset class="fieldset min-w-0">
                        <legend class="fieldset-legend text-sm font-medium">
                            <SparklesIcon class="w-4 h-4 inline mr-1" />
                            {{ $t('setup.agentStep.name') }}
                        </legend>
                        <input v-model="agentName" type="text" class="input w-full focus:input-primary transition-all"
                            :placeholder="$t('setup.agentStep.namePlaceholder')" />
                    </fieldset>

                    <button @click="handleAgentSubmit"
                        class="btn btn-primary btn-block h-12 text-base shadow-lg hover:shadow-primary/25 transition-all"
                        :disabled="agentIsSubmitting">
                        <span v-if="agentIsSubmitting" class="loading loading-spinner loading-sm"></span>
                        {{ $t('setup.agentStep.finish') }}
                    </button>
                </div>


            </div>
        </div>
    </div>
</template>

<style scoped>
@keyframes fade-in {
    from {
        opacity: 0;
        transform: translateY(10px);
    }

    to {
        opacity: 1;
        transform: translateY(0);
    }
}

.animate-fade-in {
    animation: fade-in 0.3s ease-out forwards;
}

.animate-pulse-slow {
    animation: pulse 3s cubic-bezier(0.4, 0, 0.6, 1) infinite;
}

@keyframes pulse {

    0%,
    100% {
        opacity: 1;
    }

    50% {
        opacity: .7;
    }
}
</style>
