<script setup lang="ts">
/**
 * 扩展面板弹层：通过 ExtensionViewHost 动态挂载服务端下发的 extension-panel 视图（零硬编码 panel-registry）。
 */
import { computed, onBeforeUnmount, onMounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { XMarkIcon } from '@heroicons/vue/24/outline'
import { activeDrawer, activeModal, activeTraceDrawer, findExtensionViewById } from '../../extensions/extension-runtime'
import { hasOpenNativeDialog } from '../../extensions/host-capabilities'
import { useMediaPreview } from '../../composables/useMediaPreview'
import { resolveLocalizedLabel } from '../../extensions/types'
import ExtensionViewHost from './ExtensionViewHost.vue'

const props = defineProps<{
    extensionId: string
    extensionName: string
    viewId: string
}>()

const emit = defineEmits<{ (e: 'close'): void }>()

const { t, locale } = useI18n()
const { lightboxOpen, fileViewerOpen } = useMediaPreview()

const viewEntry = computed(() => findExtensionViewById(props.extensionId, props.viewId))

// 扩展热禁用导致视图注销时自动关闭弹层，避免停留在“未知面板类型”提示
watch(viewEntry, (next, prev) => {
    if (prev && !next) emit('close')
})
const modalTitle = computed(() => {
    const label = resolveLocalizedLabel(viewEntry.value?.label, locale.value, '')
    return label ? `${props.extensionName} · ${label}` : t('extensions.panelTitle', { name: props.extensionName })
})

const isWideModal = computed(() => viewEntry.value?.modalSize === 'lg' || viewEntry.value?.modalSize === 'xl')

const modalBoxClass = computed(() => {
    switch (viewEntry.value?.modalSize) {
        case 'sm':
            return 'max-w-sm'
        case 'lg':
            return 'w-11/12 max-w-3xl max-h-[85vh] flex flex-col'
        case 'xl':
            return 'w-11/12 max-w-5xl h-[82vh] max-h-[760px] flex flex-col p-0 overflow-hidden'
        default:
            return 'max-w-md'
    }
})

const onKeydown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return
    if (hasOpenNativeDialog() || lightboxOpen.value || fileViewerOpen.value) return
    if (activeTraceDrawer.value || activeModal.value || activeDrawer.value) return
    e.preventDefault()
    e.stopImmediatePropagation()
    emit('close')
}
onMounted(() => document.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown))
</script>

<template>
    <div class="modal modal-open !z-[110]">
        <div class="modal-box" :class="modalBoxClass">
            <div v-if="isWideModal"
                class="flex items-center justify-between gap-2 shrink-0"
                :class="viewEntry?.modalSize === 'xl' ? 'px-5 py-3.5 border-b border-base-300' : 'mb-4'">
                <h3 class="font-bold text-lg truncate">{{ modalTitle }}</h3>
                <button type="button" class="btn btn-ghost btn-sm btn-circle shrink-0"
                    :title="t('common.close')" :aria-label="t('common.close')"
                    @click="emit('close')">
                    <XMarkIcon class="w-5 h-5" />
                </button>
            </div>
            <h3 v-else class="font-bold text-lg mb-4">{{ modalTitle }}</h3>

            <div :class="viewEntry?.modalSize === 'xl' ? 'flex-1 min-h-0 flex flex-col overflow-hidden' : isWideModal ? 'flex-1 min-h-0 overflow-y-auto' : ''">
                <ExtensionViewHost
                    v-if="viewEntry"
                    :key="`${viewEntry.extensionId}:${viewEntry.id}:${viewEntry.hash ?? ''}`"
                    :entry="viewEntry"
                    :view-props="{ extensionId }"
                    :close-self="() => emit('close')"
                    :class="isWideModal ? 'flex-1 min-h-0 flex flex-col' : ''"
                />
                <p v-else class="text-sm text-base-content/60">
                    {{ t('extensions.unknownPanelType', { type: viewId }) }}
                </p>
            </div>

            <div v-if="!isWideModal" class="modal-action">
                <button class="btn btn-ghost" @click="emit('close')">
                    {{ t('common.close') }}
                </button>
            </div>
        </div>
        <div class="modal-backdrop" @click="emit('close')"></div>
    </div>
</template>
