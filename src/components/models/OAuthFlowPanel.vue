<script setup lang="ts">
import { ref, onUnmounted, watch } from 'vue'
import { useModelsState, type OAuthPrompt } from '../../composables/useModelsState'
import { useI18n } from 'vue-i18n'
import { ArrowTopRightOnSquareIcon, InformationCircleIcon, ArrowPathIcon, TrashIcon } from '@heroicons/vue/24/outline'
import { openExternalLink } from '../../utils/external-link'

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
/** 已登录态默认展示状态卡片，仅在用户主动点「重新登录」时启动新会话，避免编辑 headers/compat 误开登录。 */
const flowStarted = ref(false)

let pollTimer: ReturnType<typeof setInterval> | null = null
let flowSeq = 0
let pollSeq = 0
let pollDeadline = 0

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

const submitValue = async (value: string) => {
    if (!sessionId.value) return
    const seq = flowSeq
    // 提交前先递增 pollSeq 并停表，防止在飞旧轮询晚到把旧 prompt 复活或与新状态互相覆盖
    cancelPolling()
    isSubmittingInput.value = true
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
        if (seq === flowSeq) isSubmittingInput.value = false
    }
}

const handleSelectOption = async (optionId: string) => {
    if (isSubmittingInput.value) return
    await submitValue(optionId)
}

// 提交用户手动输入（验证码 / 手动粘贴的回调 URL 等）
const handleSubmit = async () => {
    if (!userInput.value || isSubmittingInput.value) return
    await submitValue(userInput.value)
}

const openAuthUrl = () => {
    if (!url.value) return
    openExternalLink(url.value)
}

// 显式类型实参必不可少：未标注的解构参数带默认值时，TS 会在泛型签名实例化之前就拿
// MaybeUndefined<T, Immediate>（未解析的条件类型）去检查默认值，任何默认值都无法通过（TS2322）。
// 给出类型实参后签名先行实例化，旧值类型落为 readonly [boolean, string] | undefined，默认值才能正常通过检查。
watch<readonly [boolean, string], true>(
    () => [props.active, props.providerId] as const,
    ([isActive, providerId], [prevActive, prevProviderId] = [false, '']) => {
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

onUnmounted(() => {
    resetFlowState()
})
</script>

<template>
    <div class="rounded-lg border border-base-300 bg-base-200/30 p-4 space-y-3">
        <!-- 已登录且未主动发起重登：展示已登录态 + 重新登录 / 清除凭据 -->
        <div v-if="hasCredentials && !flowStarted" class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-2 text-sm">
                <span class="badge badge-success badge-sm">OAuth</span>
                <span class="font-medium">{{ $t('provider.authSuccess', 'Login successful!') }}</span>
            </div>
            <div class="flex items-center gap-2">
                <button type="button" class="btn btn-primary btn-sm gap-1.5" :disabled="clearing" @click="startFlow">
                    <ArrowPathIcon class="w-4 h-4" />
                    {{ $t('provider.login', 'Login') }}
                </button>
                <button type="button" class="btn btn-ghost btn-sm text-error gap-1" :disabled="clearing" @click="emit('clear')">
                    <span v-if="clearing" class="loading loading-spinner loading-xs"></span>
                    <TrashIcon v-else class="w-4 h-4" />
                    {{ $t('common.clear') }}
                </button>
            </div>
        </div>

        <!-- 未登录且未启动流程（如刚点过「清除凭据」）：提供手动启动按钮，避免空框 -->
        <div v-else-if="!flowStarted" class="flex flex-wrap items-center justify-between gap-3">
            <span class="text-sm opacity-70">{{ $t('provider.authInstructions', 'Please complete the authorization in the opened browser window.') }}</span>
            <button type="button" class="btn btn-primary btn-sm gap-1.5" @click="startFlow">
                <ArrowTopRightOnSquareIcon class="w-4 h-4" />
                {{ $t('provider.login', 'Login') }}
            </button>
        </div>

        <!-- OAuth 交互流主体 -->
        <template v-else>
            <!-- Loading Spinner -->
            <div v-if="status === 'pending' && !url && !prompt" class="flex flex-col items-center py-4">
                <span class="loading loading-spinner loading-md text-primary"></span>
                <p class="mt-2 text-sm opacity-60">{{ $t('common.processing', 'Processing...') }}</p>
            </div>

            <!-- Instructions -->
            <!-- 服务端下发的说明 / 提示 / 报错常含 URL：wrap-anywhere 让其在行满处断行（.alert / .label 是 grid/flex，break-words 不改 min-content 无效） -->
            <p v-if="instructions && status !== 'completed'" class="text-sm opacity-80 border-l-2 border-primary pl-3 py-1 bg-base-200/60 rounded-r wrap-anywhere">
                {{ instructions }}
            </p>

            <!-- Auth URL: Open Browser -->
            <div v-if="url && status !== 'completed'" class="bg-base-100 p-3.5 rounded-lg border border-base-300">
                <div class="flex items-start gap-3">
                    <InformationCircleIcon class="w-5 h-5 text-info shrink-0 mt-0.5" />
                    <div class="text-sm flex-1 min-w-0">
                        <p class="font-semibold mb-1">{{ $t('provider.authStep1', 'Step 1: Authorize in Browser') }}</p>
                        <p class="opacity-70 mb-3">{{ $t('provider.authInstructions', 'Please complete the authorization in the opened browser window.') }}</p>
                        <button type="button" class="btn btn-primary btn-sm gap-2" @click="openAuthUrl">
                            {{ $t('provider.openBrowser', 'Open Browser') }}
                            <ArrowTopRightOnSquareIcon class="w-4 h-4" />
                        </button>
                    </div>
                </div>
            </div>

            <!-- 交互提示：区分 select 选项列表（如 OpenAI Codex / Anthropic 登录方式选择）与文本/密钥输入 -->
            <div v-if="status === 'waiting_for_input' && prompt" class="bg-primary/5 p-3.5 rounded-lg border border-primary/20 space-y-2.5">
                <label class="label py-0">
                    <span class="label-text font-bold text-primary wrap-anywhere" style="white-space: pre-line">{{ prompt.message || $t('provider.manualCodeHint') }}</span>
                </label>

                <div v-if="prompt.type === 'select' && prompt.options && prompt.options.length > 0" class="flex flex-col gap-2">
                    <button
                        v-for="option in prompt.options"
                        :key="option.id"
                        type="button"
                        class="btn btn-outline btn-sm h-auto py-2.5 px-3 justify-start text-left flex-col items-start gap-0.5 font-normal"
                        :disabled="isSubmittingInput"
                        @click="handleSelectOption(option.id)"
                    >
                        <span class="font-medium text-sm wrap-anywhere">{{ option.label }}</span>
                        <span v-if="option.description" class="text-xs opacity-70 wrap-anywhere">{{ option.description }}</span>
                    </button>
                </div>

                <div v-else class="flex gap-2">
                    <input
                        v-model="userInput"
                        :type="prompt.type === 'secret' ? 'password' : 'text'"
                        :placeholder="prompt.placeholder || '...'"
                        class="input input-bordered flex-1 min-w-0"
                        @keyup.enter="handleSubmit"
                        :disabled="isSubmittingInput"
                    />
                    <button
                        type="button"
                        @click="handleSubmit"
                        class="btn btn-primary shrink-0"
                        :disabled="!userInput || isSubmittingInput"
                    >
                        <span v-if="isSubmittingInput" class="loading loading-spinner loading-xs"></span>
                        {{ $t('common.submit', 'Submit') }}
                    </button>
                </div>
            </div>

            <!-- Success State -->
            <div v-if="status === 'completed'" class="alert alert-success text-sm py-2.5">
                <svg xmlns="http://www.w3.org/2000/svg" class="stroke-current shrink-0 h-5 w-5" fill="none" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                <span class="wrap-anywhere">{{ signedInLabel || $t('provider.authSuccess', 'Login successful!') }}</span>
            </div>

            <!-- Error State -->
            <div v-if="error" class="alert alert-error text-sm py-2.5">
                <svg xmlns="http://www.w3.org/2000/svg" class="stroke-current shrink-0 h-5 w-5" fill="none" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                <span class="wrap-anywhere flex-1">{{ error }}</span>
                <button type="button" class="btn btn-ghost btn-xs shrink-0" @click="startFlow">
                    <ArrowPathIcon class="w-3.5 h-3.5" />
                    {{ $t('provider.login', 'Login') }}
                </button>
            </div>
        </template>
    </div>
</template>
