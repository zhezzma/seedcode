<script setup lang="ts">
import { ref, watch, computed, nextTick, onBeforeUnmount } from 'vue'
import { useAgentsState, type AgentInfo, type AdditionalDirectory } from '../../composables/useAgentsState'
import { useModelsState } from '../../composables/useModelsState'
import { useToast } from '../../composables/useToast'
import { useConfirm } from '../../composables/useConfirm'
import { useI18n } from 'vue-i18n'
import { useUiSettingsStore } from '../../stores/setting'
import {
    PhotoIcon,
    XMarkIcon,
    UserCircleIcon,
    SparklesIcon,
    CpuChipIcon,
    FaceSmileIcon,
    TagIcon,
    LightBulbIcon
} from '@heroicons/vue/24/outline'
import WorkspacePathField from '../workspace/WorkspacePathField.vue'
import type { WorkspaceResolvePayload } from '../../composables/useWorkspaceBinding'
import AdditionalDirectoriesField from './AdditionalDirectoriesField.vue'
import ModelSelectDropdown from '../models/ModelSelectDropdown.vue'
import { THINKING_LEVELS } from '../../utils/thinking-levels'


const props = defineProps<{
    show: boolean
    mode: 'add' | 'edit'
    agentData?: AgentInfo
    focusDirectories?: boolean
}>()

const emit = defineEmits<{
    (e: 'close'): void
    (e: 'saved', agentId: string): void
}>()

const agentsState = useAgentsState()
const modelsState = useModelsState()
const toast = useToast()
const confirm = useConfirm()
const { t } = useI18n()
const settingsStore = useUiSettingsStore()
// A form is bound to the server that provided its draft. Never submit a draft
// after switching gateway, address, or credential, even within the same tick.
const gatewayIdentity = () => JSON.stringify([settingsStore.activeGatewayId, settingsStore.apiBaseUrl, settingsStore.token])
let openGateway: string | null = null
let openGeneration = 0
const formActive = ref(false)
const formIsCurrent = (generation = openGeneration) => props.show && formActive.value
    && generation === openGeneration && openGateway === gatewayIdentity()
function invalidateForm() {
    if (confirmingClose.value && confirm.show && confirm.title === t('additionalDirectories.discardTitle')) confirm.cancel()
    formActive.value = false
    openGateway = null
    openGeneration++
}
watch(gatewayIdentity, () => {
    if (!formActive.value) return
    invalidateForm()
    emit('close')
}, { flush: 'sync' })
onBeforeUnmount(invalidateForm)



// Available models (already a ComputedRef from useModelsState)
const availableModels = modelsState.availableModels

// Form data
const formData = ref({
    id: '',
    name: '',
    description: '',
    defaultModel: '',
    defaultProvider: '',
    // 默认对齐服务端 DEFAULT_AGENT_CONFIG.defaultThinkingLevel: "high"，保留既有创建行为
    defaultThinkingLevel: 'high',
    workspaceDir: '',
    avatarFile: null as File | null,
    avatarPreview: ''
})

// Workspace 联动预填（spec §5.1）：校验通过后按 basename 预填 id/name，
// 仅当对应字段为空且未被用户手动改过时生效（touched 脏标记防覆盖）。
const additionalDirectories = ref<AdditionalDirectory[]>([])
const originalDirectories = ref<AdditionalDirectory[]>([])
const directoriesValid = ref(true)
const directoryField = ref<InstanceType<typeof AdditionalDirectoriesField> | null>(null)
const directorySection = ref<HTMLElement | null>(null)
const resolvedPrimaryPath = ref('')
const confirmingClose = ref(false)
const directoriesChanged = computed(() => additionalDirectories.value.length !== originalDirectories.value.length
    || additionalDirectories.value.some((directory, index) => {
        const original = originalDirectories.value[index]
        return !original || directory.id !== original.id || directory.name.trim() !== original.name || directory.path.trim() !== original.path
    }))

const idTouched = ref(false)
const nameTouched = ref(false)

const slugOf = (b: string) => b.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "")

// 智能体 ID 规则（与后端 AgentManager.create 同源）：英文字母开头 + 字母/数字/下划线/连字符。
// id 会进对外 sessionId（`${agentId}-<convId>`）与 per-session 目录名，非法字符后端直接拒绝
const AGENT_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/

const onWorkspaceValidated = ({ basename, result }: { basename: string; result: WorkspaceResolvePayload | null }) => {
    if (!formIsCurrent()) return
    resolvedPrimaryPath.value = result?.resolved.path ?? ''
    if (!basename) return
    // 字段联动（spec §5.1）：仅当字段为空且未被手动改过时预填
    if (props.mode === 'add' && !idTouched.value && !formData.value.id) {
        const slug = slugOf(basename)
        // 预填仅限合规 id（首字母须为英文字母，AGENT_ID_RE）：数字开头等不合规
        // slug 不预填，避免提交按钮静默禁用且无错误提示
        if (slug && AGENT_ID_RE.test(slug)) formData.value.id = slug
    }
    if (!nameTouched.value && !formData.value.name) formData.value.name = basename
}

const isBusy = ref(false)
const fileInput = ref<HTMLInputElement | null>(null)

// Watch for show changes to reset/populate form
watch(() => props.show, (newVal) => {
    if (newVal) {
        openGateway = gatewayIdentity()
        openGeneration++
        formActive.value = true
        isBusy.value = false
        confirmingClose.value = false
        const generation = openGeneration
        originalDirectories.value = props.mode === 'edit' ? (props.agentData?.additionalDirectories ?? []).map(row => ({ ...row })) : []
        additionalDirectories.value = originalDirectories.value.map(row => ({ ...row }))
        directoriesValid.value = originalDirectories.value.length === 0
        resolvedPrimaryPath.value = props.mode === 'edit' ? props.agentData?.workspaceDir ?? '' : ''
        // Reset file input
        if (fileInput.value) fileInput.value.value = ''

        if (props.mode === 'edit' && props.agentData) {
            // Populate form with existing data
            formData.value = {
                id: props.agentData.id,
                name: props.agentData.name || '',
                description: props.agentData.description || '',
                defaultModel: props.agentData.defaultModel || '',
                defaultProvider: props.agentData.defaultProvider || '',
                defaultThinkingLevel: props.agentData?.defaultThinkingLevel || 'high',
                // 必须用 raw 原始值（服务端 GET 详情提供 workspaceDirRaw）；
                // 用解析/规范化值会把默认 agent 一保存就绑到自身 workspace
                workspaceDir: props.agentData?.workspaceDirRaw || '',
                avatarFile: null,
                avatarPreview: props.agentData.avatar || ''
            }
            idTouched.value = false
            nameTouched.value = false
        } else {
            // Reset form for add mode
            formData.value = {
                id: '',
                name: '',
                description: '',
                defaultModel: '',
                defaultProvider: '',
                defaultThinkingLevel: 'high',
                workspaceDir: '',
                avatarFile: null,
                avatarPreview: ''
            }
            idTouched.value = false
            nameTouched.value = false
        }
        if (props.focusDirectories) void nextTick(() => {
            const section = directorySection.value
            if (!formIsCurrent(generation) || !section) return
            section.scrollIntoView({ block: 'start' })
            section.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus({ preventScroll: true })
        })
    } else invalidateForm()
}, { immediate: true })

// 智能体 ID 规则已上移至 slugOf 附近（预填联动同源使用）

const primaryChanged = computed(() => formData.value.workspaceDir.trim() !== (props.mode === 'edit'
    ? props.agentData?.workspaceDirRaw?.trim() || ''
    : ''))
const isFormValid = computed(() => {
    if (!formIsCurrent()) return false
    if (props.mode === 'add' && !AGENT_ID_RE.test(formData.value.id.trim())) return false
    return !(directoriesChanged.value || primaryChanged.value) || directoriesValid.value
})

const submitLabel = computed(() => {
    return isBusy.value ? t('common.saving') : (props.mode === 'add' ? t('common.create') : t('common.save'))
})

const headerTitle = computed(() => {
    return props.mode === 'add' ? t('agent.addTitle') : t('agent.editTitle')
})

const handleClose = async () => {
    const generation = openGeneration
    if (!formIsCurrent(generation) || isBusy.value || confirmingClose.value) return
    if (directoriesChanged.value) {
        confirmingClose.value = true
        try {
            if (!await confirm.confirm(t('additionalDirectories.discardText'), t('additionalDirectories.discardTitle'), { danger: true })) return
        } finally {
            if (generation === openGeneration) confirmingClose.value = false
        }
    }
    if (formIsCurrent(generation)) emit('close')
}

// Model selection helper
const selectedModelValue = computed({
    get: () => {
        if (formData.value.defaultProvider && formData.value.defaultModel) {
            return `${formData.value.defaultProvider}/${formData.value.defaultModel}`
        }
        return formData.value.defaultModel || ''
    },
    set: (val: string) => {
        if (!val) {
            formData.value.defaultProvider = ''
            formData.value.defaultModel = ''
            return
        }
        if (val.includes('/')) {
            const [p, ...m] = val.split('/')
            formData.value.defaultProvider = p
            formData.value.defaultModel = m.join('/')
        } else {
            formData.value.defaultProvider = ''
            formData.value.defaultModel = val
        }
    }
})

const triggerFileInput = () => {
    if (formIsCurrent()) fileInput.value?.click()
}

const handleFileChange = (event: Event) => {
    const generation = openGeneration
    if (!formIsCurrent(generation)) return
    const input = event.target as HTMLInputElement
    if (input.files && input.files[0]) {
        const file = input.files[0]
        formData.value.avatarFile = file

        const reader = new FileReader()
        reader.onload = (e) => {
            if (formIsCurrent(generation) && formData.value.avatarFile === file) formData.value.avatarPreview = e.target?.result as string
        }
        reader.readAsDataURL(file)
    }
}

const submitForm = async () => {
    const generation = openGeneration
    if (!formIsCurrent(generation) || !isFormValid.value || isBusy.value || confirmingClose.value) return
    isBusy.value = true
    try {
        const data = new FormData()
        data.append('id', formData.value.id.trim())

        // Append fields if they have value
        if (formData.value.name) data.append('name', formData.value.name)
        if (formData.value.description) data.append('description', formData.value.description)
        if (formData.value.defaultModel) data.append('defaultModel', formData.value.defaultModel)
        if (formData.value.defaultProvider) data.append('defaultProvider', formData.value.defaultProvider)
        // 思考等级始终提交（默认 high，对齐服务端 DEFAULT_AGENT_CONFIG），服务端解析 + 枚举校验
        data.append('defaultThinkingLevel', formData.value.defaultThinkingLevel)

        // workspaceDir 按字段存在守卫提交：
        // - 编辑态：载荷含 workspaceDirRaw 字段时始终提交（有值 = 更新绑定，空串 = 明确解除绑定）；
        //   载荷缺该字段（旧网关）时仅在用户主动填写了非空路径时提交，避免改名/换头像等无关编辑静默清空既有绑定。
        // - 创建态：填了才提交。
        if (props.mode === 'edit') {
            if ('workspaceDirRaw' in (props.agentData ?? {}) || formData.value.workspaceDir) {
                data.append('workspaceDir', formData.value.workspaceDir || '')
            }
        } else if (formData.value.workspaceDir) {
            data.append('workspaceDir', formData.value.workspaceDir || '')
        }

        if (formData.value.avatarFile) {
            data.append('avatar', formData.value.avatarFile)
        }

        if (directoriesChanged.value) {
            const rows = directoryField.value?.directoriesForSave()
            if (!rows) throw new Error(t('additionalDirectories.invalid'))
            data.append('additionalDirectories', JSON.stringify(rows))
        }

        if (!formIsCurrent(generation)) return
        if (props.mode === 'add') {
            await agentsState.createAgent(data)
        } else {
            await agentsState.updateAgent(data)
        }

        if (!formIsCurrent(generation)) return
        emit('saved', formData.value.id)
        emit('close')
    } catch (e: any) {
        if (formIsCurrent(generation)) toast.error(e.message || String(e))
    } finally {
        if (generation === openGeneration) isBusy.value = false
    }
}

// Mobile check for responsive adjustments if needed
// DaisyUI modal is responsive by default, but we ensure full width on mobile
</script>

<template>
    <dialog v-if="show" class="modal modal-open" open>
        <div
            class="modal-box w-full md:w-11/12 max-w-3xl p-0 bg-base-100 overflow-hidden shadow-2xl rounded-2xl md:h-auto h-full max-h-full md:max-h-[90vh] flex flex-col">
            <!-- Header -->
            <div
                class="px-6 py-4 border-b border-base-300 flex items-center justify-between bg-base-100/50 backdrop-blur-sm sticky top-0 z-20 shrink-0">
                <div class="flex items-center gap-3">
                    <div class="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center text-primary">
                        <SparklesIcon class="w-6 h-6" />
                    </div>
                    <div>
                        <h3 class="font-bold text-lg leading-tight">{{ headerTitle }}</h3>
                        <p class="text-xs text-base-content/50 font-medium">{{ mode === 'edit' ? formData.id :
                            t('agent.addTitle') }}</p>
                    </div>
                </div>
                <button class="btn btn-ghost btn-sm btn-circle" :disabled="isBusy || confirmingClose" :aria-label="t('common.close')" @click="handleClose">
                    <XMarkIcon class="w-5 h-5" />
                </button>
            </div>

            <div class="flex-1 overflow-y-auto custom-scrollbar p-6 md:p-8">
                <!-- 单列布局：档案头（头像 + ID/名称）→ workspace → 描述 → 模型设置 -->
                <div class="flex flex-col gap-5">

                    <!-- Profile Header: Avatar + ID/Name（同行排布，窄屏上下堆叠） -->
                    <div class="flex flex-col sm:flex-row gap-5 sm:gap-6">

                        <!-- Avatar uploader -->
                        <div class="relative group cursor-pointer shrink-0 self-center sm:self-start" @click="triggerFileInput">
                            <div
                                class="avatar placeholder ring-4 ring-base-200 ring-offset-2 ring-offset-base-100 rounded-full transition-all duration-300 group-hover:ring-primary/50 group-hover:shadow-lg">
                                <div
                                    class="bg-neutral text-neutral-content rounded-full w-24 h-24 md:w-28 md:h-28 shadow-inner overflow-hidden flex items-center justify-center">
                                    <img v-if="formData.avatarPreview" :src="formData.avatarPreview"
                                        class="object-cover w-full h-full transition-transform duration-500 group-hover:scale-105" />
                                    <span v-else class="text-5xl md:text-6xl select-none animate-pulse-slow">🤖</span>
                                </div>
                            </div>

                            <!-- Overlay -->
                            <div
                                class="absolute inset-0 bg-black/40 rounded-full opacity-0 group-hover:opacity-100 flex flex-col items-center justify-center transition-opacity duration-300 text-white gap-1.5">
                                <PhotoIcon class="w-7 h-7" />
                                <span class="text-[10px] font-bold uppercase tracking-wider">{{ t('agent.form.uploadAvatar')
                                    }}</span>
                            </div>

                            <input ref="fileInput" type="file" accept="image/*" class="hidden"
                                @change="handleFileChange" />
                        </div>

                        <!-- ID + Name -->
                        <div class="flex-1 min-w-0 flex flex-col gap-4 w-full">
                            <!-- ID Field -->
                            <div class="form-control w-full">
                                <label class="label pt-0 pb-1.5">
                                    <span class="label-text font-bold text-sm flex items-center gap-1.5 opacity-80">
                                        <TagIcon class="w-4 h-4" />
                                        {{ t('agent.form.id') }}
                                        <span class="text-error" v-if="mode === 'add'">*</span>
                                    </span>
                                </label>
                                <input v-model="formData.id" type="text" :placeholder="t('agent.form.idPlaceholder')"
                                    class="input input-bordered w-full font-mono text-sm focus:border-primary focus:ring-2 focus:ring-primary/20 transition-all"
                                    :disabled="mode === 'edit'" @input="idTouched = true"
                                    :class="{ 'input-error': mode === 'add' && !AGENT_ID_RE.test(formData.id.trim()) && formData.id.length > 0 }" />
                                <label class="label" v-if="mode === 'add' && idTouched && formData.id && !AGENT_ID_RE.test(formData.id.trim())">
                                    <span class="label-text-alt text-error">{{ t('agent.form.idError') }}</span>
                                </label>
                            </div>

                            <!-- Name Field -->
                            <div class="form-control w-full">
                                <label class="label pt-0 pb-1.5">
                                    <span class="label-text font-bold text-sm flex items-center gap-1.5 opacity-80">
                                        <UserCircleIcon class="w-4 h-4" />
                                        {{ t('agent.form.name') }}
                                    </span>
                                </label>
                                <input v-model="formData.name" type="text"
                                    :placeholder="t('agent.form.namePlaceholder')" @input="nameTouched = true"
                                    class="input input-bordered w-full focus:border-primary focus:ring-2 focus:ring-primary/20 transition-all" />
                            </div>
                        </div>
                    </div>

                    <!-- Workspace Directory Field (spec §5.1) -->
                    <div class="form-control">
                        <WorkspacePathField v-model="formData.workspaceDir"
                            :agent-id="mode === 'edit' ? agentData?.id : undefined"
                            @validated="onWorkspaceValidated" />
                    </div>

                    <div ref="directorySection" class="scroll-mt-3">
                        <AdditionalDirectoriesField ref="directoryField" v-model="additionalDirectories"
                        :original-directories="originalDirectories" :agent-id="mode === 'edit' ? agentData?.id : undefined"
                        :primary-path="resolvedPrimaryPath || (mode === 'edit' && !formData.workspaceDir && !agentData?.workspaceDirRaw ? agentData?.workspaceDir : undefined)"
                        :disabled="isBusy || confirmingClose" @valid="directoriesValid = $event" />
                    </div>

                    <!-- Description -->
                    <div class="form-control w-full">
                        <label class="label pt-0 pb-1.5">
                            <span class="label-text font-bold text-sm flex items-center gap-1.5 opacity-80">
                                <FaceSmileIcon class="w-4 h-4" />
                                {{ t('agent.form.description') }}
                            </span>
                        </label>
                        <textarea v-model="formData.description"
                            class="textarea w-full textarea-bordered h-28 focus:border-primary focus:ring-2 focus:ring-primary/20 transition-all resize-none text-base leading-relaxed"
                            :placeholder="t('agent.noDescriptionFallback')"></textarea>
                    </div>

                    <!-- 默认模型（复用共享 ModelSelectDropdown -> ModelSelectMenuContent；点 X 清空经桥接置空 provider/model） -->
                    <div class="form-control w-full">
                        <label class="label pt-0 pb-1.5">
                            <span class="label-text font-bold text-sm flex items-center gap-1.5 opacity-80">
                                <CpuChipIcon class="w-4 h-4" />
                                {{ t('agent.form.defaultModel') }}
                            </span>
                        </label>
                        <ModelSelectDropdown v-model="selectedModelValue" :available-models="availableModels"
                            variant="input" :placeholder="t('agent.form.modelPlaceholder')" clearable include-provider />
                    </div>

                    <!-- 思考等级：与 AgentOverview 设置页同款枚举（off..max） -->
                    <div class="form-control w-full">
                        <label class="label pt-0 pb-1.5">
                            <span class="label-text font-bold text-sm flex items-center gap-1.5 opacity-80">
                                <LightBulbIcon class="w-4 h-4" />
                                {{ t('chat.thinkingLevel') }}
                            </span>
                        </label>
                        <select v-model="formData.defaultThinkingLevel" class="select select-bordered w-full">
                            <option v-for="level in THINKING_LEVELS" :key="level" :value="level">
                                {{ t(`chat.thinkingLevels.${level}`) }}
                            </option>
                        </select>
                    </div>

                </div>

            </div>

            <!-- Footer -->
            <div
                class="px-6 py-4 border-t border-base-300 flex justify-end gap-3 bg-base-100 sticky bottom-0 z-20 shrink-0">
                <button class="btn btn-ghost hover:bg-base-200" :disabled="isBusy || confirmingClose" @click="handleClose">{{ t('common.cancel') }}</button>
                <button class="btn btn-primary min-w-[120px] shadow-lg shadow-primary/20" @click="submitForm"
                    :disabled="!isFormValid || isBusy || confirmingClose">
                    <span v-if="isBusy" class="loading loading-spinner text-primary-content"></span>
                    {{ submitLabel }}
                </button>
            </div>
        </div>

        <form class="modal-backdrop" @submit.prevent="handleClose">
            <button type="submit" class="cursor-default" :disabled="isBusy || confirmingClose">close</button>
        </form>
    </dialog>
</template>

<style scoped>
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

.custom-scrollbar::-webkit-scrollbar {
    width: 6px;
    height: 6px;
}

.custom-scrollbar::-webkit-scrollbar-track {
    background: transparent;
}

.custom-scrollbar::-webkit-scrollbar-thumb {
    /* daisyUI 5 主题变量是 --color-base-*（旧版 --bc/--fallback-bc 已不存在） */
    background-color: color-mix(in oklab, var(--color-base-content) 20%, transparent);
    border-radius: 3px;
}

.custom-scrollbar::-webkit-scrollbar-thumb:hover {
    background-color: color-mix(in oklab, var(--color-base-content) 30%, transparent);
}
</style>
