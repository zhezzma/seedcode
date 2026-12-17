<script setup lang="ts">
/**
 * 共用模型选择下拉壳（统一 AgentFormModal 与 AgentOverview）：
 * - 内部复用 ModelSelectMenuContent（不改动其 props/events 契约）
 * - 仅在 dropdownOpen === true 时动态绑定 document/window 监听，关闭与卸载即清理，避免常驻监听泄漏
 * - variant="input"：表单输入框样式（向上弹出，支持清空按钮）
 * - variant="pill"：概览页紧凑胶囊按钮（移动端 fixed 向上弹出，桌面端 absolute 向下弹出）
 */
import { computed, onBeforeUnmount, onDeactivated, ref } from 'vue'
import { ChevronUpIcon, CpuChipIcon, XMarkIcon } from '@heroicons/vue/24/outline'
import ModelSelectMenuContent from './ModelSelectMenuContent.vue'
import { resolveModelLabel, type ModelGroup } from './model-label'

const props = withDefaults(defineProps<{
    availableModels: ModelGroup[]
    modelValue: string
    variant?: 'input' | 'pill'
    placeholder?: string
    title?: string
    clearable?: boolean
    includeProvider?: boolean
    unknownSuffix?: string
    showUnknownCurrent?: boolean
}>(), {
    variant: 'input',
    clearable: false,
    includeProvider: false,
    showUnknownCurrent: true,
})

const emit = defineEmits<{
    (e: 'update:modelValue', value: string): void
    (e: 'select', value: string): void
}>()

const dropdownOpen = ref(false)
const dropdownRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLElement | null>(null)
const dropdownStyle = ref<Record<string, string>>({})

const resolvedLabel = computed(() =>
    resolveModelLabel(props.availableModels, props.modelValue, {
        includeProvider: props.includeProvider,
        emptyLabel: props.placeholder,
        unknownSuffix: props.unknownSuffix,
    }),
)

const updateDropdownPosition = () => {
    if (props.variant !== 'pill') return
    if (window.innerWidth >= 640) {
        dropdownStyle.value = {}
        return
    }
    const rect = triggerRef.value?.getBoundingClientRect()
    if (!rect) return
    const spaceAbove = rect.top - 16
    const spaceBelow = window.innerHeight - rect.bottom - 16
    if (spaceAbove < 384 && spaceBelow > spaceAbove) {
        const availableSpace = spaceBelow
        dropdownStyle.value = {
            top: `${rect.bottom + 8}px`,
            maxHeight: `${Math.max(160, Math.min(384, availableSpace))}px`,
        }
    } else {
        const availableSpace = spaceAbove
        dropdownStyle.value = {
            bottom: `${window.innerHeight - rect.top + 8}px`,
            maxHeight: `${Math.max(160, Math.min(384, availableSpace))}px`,
        }
    }
}

let listenersBound = false

const handleDocumentClick = (event: MouseEvent) => {
    const target = event.target as Node | null
    if (!dropdownOpen.value || !target) return
    if (!dropdownRef.value?.contains(target)) {
        closeDropdown()
    }
}

const handleViewportChange = () => {
    if (dropdownOpen.value) {
        updateDropdownPosition()
    }
}

const bindListeners = () => {
    if (listenersBound) return
    listenersBound = true
    document.addEventListener('click', handleDocumentClick)
    if (props.variant === 'pill') {
        window.addEventListener('resize', handleViewportChange)
        window.addEventListener('scroll', handleViewportChange, true)
    }
}

const unbindListeners = () => {
    if (!listenersBound) return
    listenersBound = false
    document.removeEventListener('click', handleDocumentClick)
    window.removeEventListener('resize', handleViewportChange)
    window.removeEventListener('scroll', handleViewportChange, true)
}

const closeDropdown = () => {
    dropdownOpen.value = false
    unbindListeners()
}

const toggleDropdown = () => {
    if (dropdownOpen.value) {
        closeDropdown()
    } else {
        dropdownOpen.value = true
        updateDropdownPosition()
        bindListeners()
    }
}

const handleSelect = (modelId: string) => {
    closeDropdown()
    emit('update:modelValue', modelId)
    emit('select', modelId)
}

const clearSelection = () => {
    closeDropdown()
    emit('update:modelValue', '')
    emit('select', '')
}

onDeactivated(closeDropdown)
onBeforeUnmount(closeDropdown)
</script>

<template>
    <div v-if="variant === 'input'" ref="dropdownRef" class="dropdown dropdown-top w-full"
        :class="{ 'dropdown-open': dropdownOpen }">
        <button ref="triggerRef" type="button" @click.stop="toggleDropdown"
            class="input input-bordered w-full flex items-center justify-between gap-2 text-left font-normal cursor-pointer"
            :title="title">
            <span class="truncate min-w-0" :class="{ 'opacity-40': !modelValue }">
                {{ resolvedLabel }}
            </span>
            <span v-if="clearable && modelValue" role="button" :title="$t('common.clear')"
                class="btn btn-ghost btn-xs btn-circle shrink-0"
                @click.stop="clearSelection">
                <XMarkIcon class="w-3.5 h-3.5" />
            </span>
            <ChevronUpIcon class="w-4 h-4 shrink-0 opacity-50 transition-transform"
                :class="{ 'rotate-180': dropdownOpen }" />
        </button>
        <div v-if="dropdownOpen"
            class="dropdown-content shadow-xl bg-base-100 rounded-box border border-base-300 z-[100] w-full max-h-96 overflow-hidden flex flex-col mb-2">
            <ModelSelectMenuContent :available-models="availableModels"
                :current-model="modelValue"
                :show-unknown-current="showUnknownCurrent"
                @select="handleSelect" />
        </div>
    </div>

    <div v-else ref="dropdownRef" class="flex-1 min-w-0 max-w-[250px] flex flex-col items-end gap-1 relative">
        <button ref="triggerRef" type="button" @click.stop="toggleDropdown"
            class="btn btn-ghost btn-sm gap-2 font-normal rounded-full border border-base-content/20 hover:border-base-content/40 hover:bg-base-300 transition-all w-full justify-between"
            :title="title">
            <span class="flex items-center gap-2 min-w-0 flex-1">
                <CpuChipIcon class="h-4 w-4 shrink-0" />
                <span class="truncate">{{ resolvedLabel }}</span>
            </span>
            <ChevronUpIcon class="h-3 w-3 shrink-0 opacity-50 transition-transform"
                :class="{ 'rotate-180': dropdownOpen }" />
        </button>

        <div v-if="dropdownOpen" :style="dropdownStyle"
            class="fixed left-4 right-4 shadow-xl bg-base-100 rounded-box border border-base-300 z-[120] max-h-96 overflow-hidden flex flex-col sm:absolute sm:left-auto sm:right-0 sm:top-full sm:mt-2 sm:w-[22rem] sm:max-w-[calc(100vw-2rem)]">
            <ModelSelectMenuContent :available-models="availableModels"
                :current-model="modelValue"
                :show-unknown-current="showUnknownCurrent"
                @select="handleSelect" />
        </div>
    </div>
</template>
