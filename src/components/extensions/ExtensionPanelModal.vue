<script setup lang="ts">
/**
 * 扩展面板弹层：通过 ExtensionViewHost 动态挂载服务端下发的 extension-panel / extension-settings 视图（零硬编码 panel-registry）。
 */
import { computed, onBeforeUnmount, onMounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { XMarkIcon } from '@heroicons/vue/24/outline'
import {
    activeDrawer,
    activeModal,
    activeTraceDrawer,
    findExtensionViewById,
    globalManifestLoaded,
} from '../../extensions/extension-registry'
import {
    manifestRefreshing,
    refreshExtensionUiManifest,
} from '../../composables/extensions/extension-runtime'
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

// 仅在清单已就绪且非刷新中、视图仍不存在时自动关闭弹层（避免首载/刷新期间误关）
watch(
    [viewEntry, globalManifestLoaded, manifestRefreshing],
    ([next, loaded, refreshing]) => {
        if (loaded && !refreshing && !next) emit('close')
    },
    { immediate: true },
)
const isSettingsModal = computed(() => viewEntry.value?.slot === 'extension-settings')
const isWideModal = computed(() => viewEntry.value?.modalSize === 'lg' || viewEntry.value?.modalSize === 'xl')
const isHeaderModal = computed(() => isWideModal.value || isSettingsModal.value)

const modalTitle = computed(() => {
    if (isSettingsModal.value) {
        return t('extensions.settingsTitle', { name: props.extensionName })
    }
    const label = resolveLocalizedLabel(viewEntry.value?.label, locale.value, '')
    return label ? `${props.extensionName} · ${label}` : t('extensions.panelTitle', { name: props.extensionName })
})

const modalBoxClass = computed(() => {
    if (isSettingsModal.value) {
        switch (viewEntry.value?.modalSize) {
            case 'sm':
                return 'w-11/12 max-w-md max-h-[85vh] flex flex-col'
            case 'lg':
                return 'w-11/12 max-w-3xl max-h-[85vh] flex flex-col'
            case 'xl':
                return 'w-11/12 max-w-5xl h-[85vh] max-h-[780px] flex flex-col p-0 overflow-hidden'
            default:
                return 'w-11/12 max-w-xl max-h-[85vh] flex flex-col'
        }
    }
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
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return
    if (hasOpenNativeDialog() || lightboxOpen.value || fileViewerOpen.value) return
    if (activeTraceDrawer.value || activeModal.value || activeDrawer.value) return
    e.preventDefault()
    e.stopImmediatePropagation()
    emit('close')
}
onMounted(() => {
    document.addEventListener('keydown', onKeydown)
    if (!viewEntry.value && !globalManifestLoaded.value && !manifestRefreshing.value) {
        void refreshExtensionUiManifest(undefined, { forceGlobal: true }).finally(() => {
            if (!viewEntry.value) emit('close')
        })
    }
})
onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown))
</script>

<template>
    <div class="modal modal-open !z-[110]">
        <div class="modal-box" :class="modalBoxClass">
            <div v-if="isHeaderModal"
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

            <div :class="viewEntry?.modalSize === 'xl' ? 'flex-1 min-h-0 flex flex-col overflow-hidden' : isHeaderModal ? 'flex-1 min-h-0 flex flex-col overflow-y-auto' : ''">
                <ExtensionViewHost
                    v-if="viewEntry"
                    :key="`${viewEntry.extensionId}:${viewEntry.id}:${viewEntry.hash ?? ''}`"
                    :entry="viewEntry"
                    :view-props="{ extensionId }"
                    :close-self="() => emit('close')"
                    :class="isHeaderModal ? 'flex-1 min-h-0 flex flex-col' : ''"
                />
                <div v-else-if="!globalManifestLoaded || manifestRefreshing" class="flex justify-center p-8">
                    <span class="loading loading-spinner"></span>
                </div>
            </div>

            <div v-if="!isHeaderModal" class="modal-action">
                <button class="btn btn-ghost" @click="emit('close')">
                    {{ t('common.close') }}
                </button>
            </div>
        </div>
        <div class="modal-backdrop" @click="emit('close')"></div>
    </div>
</template>
