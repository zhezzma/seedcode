<script setup lang="ts">
import { computed, ref, onUnmounted, watch } from 'vue'
import { useModelsState, type OAuthPrompt } from '../../composables/useModelsState'
import { useI18n } from 'vue-i18n'
import {
    ArrowTopRightOnSquareIcon,
    ArrowPathIcon,
    TrashIcon,
    ChevronRightIcon,
    ClipboardDocumentIcon,
    CheckIcon,
    CheckCircleIcon,
    ExclamationCircleIcon,
} from '@heroicons/vue/24/outline'
import { openExternalLink } from '../../utils/external-link'
import { writeClipboard } from '../../utils/clipboard'

const props = defineProps<{
    active: boolean
    providerId: string
    hasCredentials: boolean
    clearing?: boolean
}>()

const emit = defineEmits<{
    (e: 'completed'): void
    (e: 'clear'): void
}>()

const { t } = useI18n()
const { startOAuth, pollOAuthStatus, submitOAuthInput, abortOAuthSession } = useModelsState()

const sessionId = ref('')
const status = ref<'idle' | 'pending' | 'waiting_for_input' | 'completed' | 'failed'>('idle')
const url = ref('')
const instructions = ref('')
const prompt = ref<OAuthPrompt | null>(null)
const signedInLabel = ref('')
const userInput = ref('')
const error = ref('')
const isSubmittingInput = ref(false)
const submittingOptionId = ref('')
const copiedKind = ref<'code' | 'url' | null>(null)
const copyUrlFailed = ref(false)
/** 已登录态默认展示状态卡片，仅在用户主动点「重新登录」时启动新会话，避免编辑 headers/compat 误开登录。 */
const flowStarted = ref(false)

let pollTimer: ReturnType<typeof setInterval> | null = null
let copyTimer: ReturnType<typeof setTimeout> | null = null
let flowSeq = 0
let pollSeq = 0
let pollDeadline = 0

/** 识别后端 device_code 通知（如 "Enter user code: CLBK-LRVH"），拆出授权码用于大字展示与一键复制。 */
const parsedDeviceCode = computed(() => {
    const raw = instructions.value.trim()
    const match = raw.match(/^([^:：]+[:：]\s*)([A-Za-z0-9-]{4,32})$/)
    if (!match) return null
    return {
        label: match[1].replace(/[:：]\s*$/, '').trim(),
        code: match[2].trim(),
    }
})

/** GitHub Copilot OAuth 首步询问 GitHub Enterprise 域名，提示明确说明留空 = github.com；
 * 仅该 text 提示允许提交空文本，其余 text/secret 输入仍必须非空。 */
const allowsEmptyInput = computed(() => {
    const current = prompt.value
    if (!current || current.type !== 'text') return false
    return /GitHub Enterprise URL\/domain/i.test(current.message)
        && /blank for github\.com/i.test(current.message)
})

const clearCopyFeedback = () => {
    if (copyTimer !== null) clearTimeout(copyTimer)
    copyTimer = null
    copiedKind.value = null
    copyUrlFailed.value = false
}

const copyText = async (kind: 'code' | 'url', text: string) => {
    if (!text) return
    const seq = flowSeq
    const isCurrent = () => seq === flowSeq &&
        (kind === 'url' ? url.value === text : parsedDeviceCode.value?.code === text)
    try {
        await writeClipboard(text)
        if (!isCurrent()) return
        clearCopyFeedback()
        copiedKind.value = kind
        copyTimer = setTimeout(clearCopyFeedback, 2000)
    } catch {
        if (isCurrent() && kind === 'url') {
            clearCopyFeedback()
            copyUrlFailed.value = true
        }
    }
}

const copyDeviceCode = () => copyText('code', parsedDeviceCode.value?.code || '')
const copyAuthUrl = () => copyText('url', url.value)
watch(url, clearCopyFeedback)

const stopPolling = () => {
    if (pollTimer !== null) {
        clearInterval(pollTimer)
        pollTimer = null
    }
}

const cancelPolling = () => {
    pollSeq++
    stopPolling()
}

const abortActiveSession = () => {
    const sid = sessionId.value
    sessionId.value = ''
    if (sid && status.value !== 'completed') {
        abortOAuthSession(sid).catch(err => console.error('Failed to abort session:', err))
    }
}

const resetFlowState = () => {
    flowSeq++
    cancelPolling()
    pollDeadline = 0
    abortActiveSession()
    status.value = 'idle'
    url.value = ''
    instructions.value = ''
    prompt.value = null
    signedInLabel.value = ''
    userInput.value = ''
    error.value = ''
    isSubmittingInput.value = false
    submittingOptionId.value = ''
    clearCopyFeedback()
    flowStarted.value = false
}

// 开始 OAuth 流程
const startFlow = async () => {
    if (!props.active || !props.providerId) return
    const seq = ++flowSeq
    cancelPolling()
    pollDeadline = Date.now() + OAUTH_POLL_MAX_MS
    abortActiveSession()
    flowStarted.value = true
    status.value = 'pending'
    url.value = ''
    instructions.value = ''
    prompt.value = null
    signedInLabel.value = ''
    userInput.value = ''
    error.value = ''
    isSubmittingInput.value = false
    submittingOptionId.value = ''
    clearCopyFeedback()

    try {
        const res = await startOAuth(props.providerId)
        if (seq !== flowSeq) {
            if (res?.sessionId) {
                abortOAuthSession(res.sessionId).catch(() => {})
            }
            return
        }
        sessionId.value = res.sessionId
        status.value = res.status || 'pending'
        url.value = res.url || ''
        instructions.value = res.instructions || ''
        prompt.value = res.prompt ?? null
        signedInLabel.value = res.signedInLabel || ''

        if (status.value === 'completed') {
            error.value = ''
            emit('completed')
            return
        }
        if (status.value === 'failed') {
            error.value = t('common.error')
            return
        }
        startPolling(seq)
    } catch (err: any) {
        if (seq !== flowSeq) return
        status.value = 'failed'
        error.value = err?.message || t('common.error')
    }
}

// 轮询状态更新（支持 document.hidden 暂停、pollSeq 代次隔离与 15 分钟超时上限，防止遗忘弹窗永久空转或与 submitValue 竞争）
const OAUTH_POLL_MAX_MS = 15 * 60 * 1000
const MAX_CONSECUTIVE_POLL_ERRORS = 5
const startPolling = (seq: number, immediate = false) => {
    cancelPolling()
    if (seq !== flowSeq || !sessionId.value) return
    const pSeq = pollSeq
    let inFlight = false
    let consecutiveErrors = 0
    const deadline = pollDeadline || (Date.now() + OAUTH_POLL_MAX_MS)
    const tick = async () => {
        if (seq !== flowSeq || pSeq !== pollSeq || inFlight || document.hidden) return
        const timedOut = Date.now() >= deadline
        if (timedOut) {
            stopPolling()
        }
        inFlight = true
        try {
            const res = await pollOAuthStatus(sessionId.value)
            if (seq !== flowSeq || pSeq !== pollSeq) return
            consecutiveErrors = 0
            status.value = res.status
            prompt.value = res.prompt ?? null
            url.value = res.url || ''
            instructions.value = res.instructions || ''
            if (res.signedInLabel) signedInLabel.value = res.signedInLabel

            if (res.status === 'completed') {
                error.value = ''
                stopPolling()
                emit('completed')
            } else if (res.status === 'failed') {
                error.value = res.error || t('common.error')
                stopPolling()
            } else if (timedOut) {
                status.value = 'failed'
                error.value = t('provider.sessionExpired', 'Session expired, please try again')
            } else if (res.error) {
                error.value = res.error
            }
        } catch (err: any) {
            if (seq !== flowSeq || pSeq !== pollSeq) return
            // session 不存在（被清理）或超时兜底拉取失败时停止轮询；持续网络异常达到上限后停表并内联报错
            if (timedOut || err?.code === 404 || err?.message?.includes('not found')) {
                stopPolling()
                status.value = 'failed'
                error.value = t('provider.sessionExpired', 'Session expired, please try again')
            } else if (++consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
                stopPolling()
                status.value = 'failed'
                error.value = err?.message || t('common.error')
            }
        } finally {
            inFlight = false
        }
    }
    pollTimer = setInterval(tick, 2000)
    if (immediate) {
        void tick()
    }
}

const submitValue = async (value: string, optionId = '') => {
    if (!sessionId.value) return
    const seq = flowSeq
    // 提交前先递增 pollSeq 并停表，防止在飞旧轮询晚到把旧 prompt 复活或与新状态互相覆盖
    cancelPolling()
    isSubmittingInput.value = true
    submittingOptionId.value = optionId
    error.value = ''
    try {
        await submitOAuthInput(sessionId.value, value)
        if (seq !== flowSeq) return
        userInput.value = ''
        prompt.value = null
        status.value = 'pending'
        startPolling(seq, true)
    } catch (err: any) {
        if (seq !== flowSeq) return
        error.value = err?.message || t('common.error')
        startPolling(seq)
    } finally {
        if (seq === flowSeq) {
            isSubmittingInput.value = false
            submittingOptionId.value = ''
        }
    }
}

const handleSelectOption = async (optionId: string) => {
    if (isSubmittingInput.value) return
    await submitValue(optionId, optionId)
}

// 提交用户手动输入（验证码 / 手动粘贴的回调 URL 等）
const handleSubmit = async () => {
    if ((!userInput.value && !allowsEmptyInput.value) || isSubmittingInput.value) return
    await submitValue(userInput.value)
}

const openAuthUrl = () => {
    if (!url.value) return
    openExternalLink(url.value)
}

watch(
    () => [props.active, props.providerId] as const,
    ([isActive, providerId], prev) => {
        const prevActive = prev?.[0] ?? false
        const prevProviderId = prev?.[1] ?? ''
        if (!isActive || !providerId) {
            resetFlowState()
            return
        }
        if (isActive !== prevActive || providerId !== prevProviderId) {
            resetFlowState()
            if (!props.hasCredentials) {
                void startFlow()
            }
        }
    },
    { immediate: true },
)

onUnmounted(resetFlowState)
</script>

<template>
    <div class="rounded-xl border border-base-300/80 bg-base-200/40 p-4 space-y-3.5">
        <!-- 已登录且未主动发起重登：单行清爽状态条 + 重新登录 / 清除 -->
        <div v-if="hasCredentials && !flowStarted" class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-2.5 text-sm">
                <CheckCircleIcon class="w-5 h-5 text-success shrink-0" />
                <span class="font-medium text-base-content">{{ $t('provider.authSuccess', 'Login successful!') }}</span>
            </div>
            <div class="flex items-center gap-2">
                <button
                    type="button"
                    class="btn btn-sm bg-base-100 border-base-300 hover:bg-base-200 gap-1.5"
                    :disabled="clearing"
                    @click="startFlow"
                >
                    <ArrowPathIcon class="w-3.5 h-3.5" />
                    {{ $t('provider.login', 'Login') }}
                </button>
                <button
                    type="button"
                    class="btn btn-ghost btn-sm text-error hover:bg-error/10 gap-1"
                    :disabled="clearing"
                    @click="emit('clear')"
                >
                    <span v-if="clearing" class="loading loading-spinner loading-xs"></span>
                    <TrashIcon v-else class="w-3.5 h-3.5" />
                    {{ $t('common.clear') }}
                </button>
            </div>
        </div>

        <!-- 未登录且未启动流程（如刚点过「清除凭据」）：提供手动启动按钮，避免空框 -->
        <div v-else-if="!flowStarted" class="flex flex-wrap items-center justify-between gap-3">
            <span class="text-sm text-base-content/70">{{ $t('provider.authInstructions', 'Please complete the authorization in the opened browser window.') }}</span>
            <button type="button" class="btn btn-primary btn-sm gap-1.5" @click="startFlow">
                <ArrowTopRightOnSquareIcon class="w-4 h-4" />
                {{ $t('provider.login', 'Login') }}
            </button>
        </div>

        <!-- OAuth 交互流主体（单层无套娃设计） -->
        <template v-else>
            <!-- Loading Spinner -->
            <div v-if="status === 'pending' && !url && !prompt" class="flex items-center justify-center gap-2.5 py-5 text-sm text-base-content/65">
                <span class="loading loading-spinner loading-sm text-primary"></span>
                <span>{{ $t('common.processing', 'Processing...') }}</span>
            </div>

            <!-- Device Code 突出展示 + 一键复制（无 device code 时仅展示简洁说明行） -->
            <div
                v-if="instructions && status !== 'completed'"
                :class="parsedDeviceCode
                    ? 'flex flex-wrap items-center justify-between gap-3 rounded-lg bg-base-100 border border-base-300/80 px-4 py-3'
                    : ''"
            >
                <div class="min-w-0 flex-1">
                    <!-- 服务端下发的说明 / 提示 / 报错常含 URL：wrap-anywhere 让其在行满处断行 -->
                    <p class="text-xs text-base-content/60 wrap-anywhere">
                        {{ parsedDeviceCode ? parsedDeviceCode.label : instructions }}
                    </p>
                    <div
                        v-if="parsedDeviceCode"
                        class="mt-1 font-mono text-xl font-semibold tracking-[0.18em] text-base-content select-all"
                    >
                        {{ parsedDeviceCode.code }}
                    </div>
                </div>
                <button
                    v-if="parsedDeviceCode"
                    type="button"
                    class="btn btn-sm gap-1.5 shrink-0"
                    :class="copiedKind === 'code' ? 'btn-success btn-soft' : 'btn-ghost bg-base-200/70 hover:bg-base-200'"
                    @click="copyDeviceCode"
                >
                    <CheckIcon v-if="copiedKind === 'code'" class="w-4 h-4" />
                    <ClipboardDocumentIcon v-else class="w-4 h-4" />
                    {{ copiedKind === 'code' ? $t('common.copied') : $t('common.copy') }}
                </button>
            </div>

            <!-- Auth URL: 主操作打开浏览器，次操作复制当前登录链接；窄屏自然换行。 -->
            <div v-if="url && (status === 'pending' || status === 'waiting_for_input')" class="flex flex-wrap items-center justify-between gap-3 pt-0.5">
                <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-2 text-sm font-medium text-base-content">
                        <span>{{ $t('provider.authStep1', 'Step 1: Authorize in Browser') }}</span>
                        <span class="loading loading-dots loading-xs text-primary/70"></span>
                    </div>
                    <p class="text-xs text-base-content/60 mt-0.5">
                        {{ $t('provider.authInstructions', 'Please complete the authorization in the opened browser window.') }}
                    </p>
                </div>
                <div class="flex flex-wrap items-center gap-2 shrink-0 max-w-full">
                    <button type="button" class="btn btn-sm gap-1.5"
                        :class="copiedKind === 'url' ? 'btn-success btn-soft' : 'bg-base-100 border-base-300 hover:bg-base-200'"
                        @click="copyAuthUrl">
                        <CheckIcon v-if="copiedKind === 'url'" class="w-4 h-4" />
                        <ClipboardDocumentIcon v-else class="w-4 h-4" />
                        <span aria-live="polite">{{ copiedKind === 'url' ? $t('common.copied') : $t('provider.copyLoginLink') }}</span>
                    </button>
                    <button type="button" class="btn btn-primary btn-sm gap-1.5" @click="openAuthUrl">
                        {{ $t('provider.openBrowser', 'Open Browser') }}
                        <ArrowTopRightOnSquareIcon class="w-4 h-4" />
                    </button>
                </div>
                <div v-if="copyUrlFailed" class="w-full min-w-0 space-y-1.5">
                    <p class="text-xs text-base-content/70" role="status">{{ $t('provider.copyLoginLinkFailed') }}</p>
                    <input :value="url" readonly type="text" class="input input-sm input-bordered bg-base-100 w-full font-mono text-xs"
                        :aria-label="$t('provider.copyLoginLink')" @focus="($event.target as HTMLInputElement).select()" />
                </div>
            </div>

            <!-- 交互提示：select 卡片列表 / 文本与密钥输入（无嵌套紫框、无黑框 btn-outline） -->
            <div v-if="status === 'waiting_for_input' && prompt" class="space-y-2.5">
                <div class="text-sm font-medium text-base-content">
                    <span class="wrap-anywhere" style="white-space: pre-line">{{ prompt.message || $t('provider.manualCodeHint') }}</span>
                </div>

                <div v-if="prompt.type === 'select' && prompt.options && prompt.options.length > 0" class="flex flex-col gap-2">
                    <button
                        v-for="option in prompt.options"
                        :key="option.id"
                        type="button"
                        class="group flex w-full items-center justify-between gap-3 rounded-lg border border-base-300/90 bg-base-100 px-3.5 py-2.5 text-left transition-all duration-150 hover:border-primary/60 hover:bg-primary/[0.04] active:scale-[0.995] disabled:opacity-55 disabled:pointer-events-none cursor-pointer"
                        :disabled="isSubmittingInput"
                        @click="handleSelectOption(option.id)"
                    >
                        <div class="min-w-0 flex-1">
                            <div class="text-sm font-medium text-base-content group-hover:text-primary transition-colors wrap-anywhere">
                                {{ option.label }}
                                <!-- pi-ai 1.12：应用侧推荐项（AuthPrompt.select.default），标亮而非预选，仍需用户点击 -->
                                <span v-if="prompt.default === option.id" class="badge badge-primary badge-xs ml-1.5 align-middle">{{ $t('provider.recommended') }}</span>
                            </div>
                            <div v-if="option.description" class="text-xs text-base-content/60 mt-0.5 wrap-anywhere">
                                {{ option.description }}
                            </div>
                        </div>
                        <span
                            v-if="isSubmittingInput && submittingOptionId === option.id"
                            class="loading loading-spinner loading-xs text-primary shrink-0"
                        ></span>
                        <ChevronRightIcon
                            v-else
                            class="w-4 h-4 text-base-content/35 group-hover:text-primary group-hover:translate-x-0.5 transition-all shrink-0"
                        />
                    </button>
                </div>

                <div v-else class="flex gap-2">
                    <input
                        v-model="userInput"
                        :type="prompt.type === 'secret' ? 'password' : 'text'"
                        :placeholder="prompt.placeholder || '...'"
                        class="input input-bordered input-sm bg-base-100 flex-1 min-w-0"
                        @keyup.enter="handleSubmit"
                        :disabled="isSubmittingInput"
                    />
                    <button
                        type="button"
                        @click="handleSubmit"
                        class="btn btn-primary btn-sm shrink-0"
                        :disabled="(!userInput && !allowsEmptyInput) || isSubmittingInput"
                    >
                        <span v-if="isSubmittingInput" class="loading loading-spinner loading-xs"></span>
                        {{ $t('common.submit', 'Submit') }}
                    </button>
                </div>
            </div>

            <!-- Success State -->
            <div v-if="status === 'completed'" class="flex items-center gap-2.5 rounded-lg border border-success/30 bg-success/10 px-3.5 py-2.5 text-sm text-success">
                <CheckCircleIcon class="w-5 h-5 shrink-0" />
                <span class="wrap-anywhere font-medium">{{ signedInLabel || $t('provider.authSuccess', 'Login successful!') }}</span>
            </div>

            <!-- Error State -->
            <div v-if="error" class="flex items-center gap-2.5 rounded-lg border border-error/30 bg-error/10 px-3.5 py-2.5 text-sm text-error">
                <ExclamationCircleIcon class="w-5 h-5 shrink-0" />
                <span class="wrap-anywhere flex-1">{{ error }}</span>
                <button type="button" class="btn btn-ghost btn-xs text-error hover:bg-error/15 shrink-0 gap-1" @click="startFlow">
                    <ArrowPathIcon class="w-3.5 h-3.5" />
                    {{ $t('provider.login', 'Login') }}
                </button>
            </div>
        </template>
    </div>
</template>
