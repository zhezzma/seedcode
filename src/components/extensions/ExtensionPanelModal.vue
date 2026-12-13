<script setup lang="ts">
/**
 * 扩展面板弹层：通过 ExtensionViewHost 动态挂载服务端下发的 extension-panel 视图（零硬编码 panel-registry）。
 */
import { computed, onBeforeUnmount, onMounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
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
        <div class="modal-box max-w-md">
            <h3 class="font-bold text-lg mb-4">{{ modalTitle }}</h3>

            <ExtensionViewHost
                v-if="viewEntry"
                :key="`${viewEntry.extensionId}:${viewEntry.id}:${viewEntry.hash ?? ''}`"
                :entry="viewEntry"
                :view-props="{ extensionId }"
                :close-self="() => emit('close')"
            />
            <p v-else class="text-sm text-base-content/60">
                {{ t('extensions.unknownPanelType', { type: viewId }) }}
            </p>

            <div class="modal-action">
                <button class="btn btn-ghost" @click="emit('close')">
                    {{ t('common.close') }}
                </button>
            </div>
        </div>
        <div class="modal-backdrop" @click="emit('close')"></div>
    </div>
</template>
