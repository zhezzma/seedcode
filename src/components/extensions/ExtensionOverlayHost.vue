<script setup lang="ts">
/**
 * ExtensionOverlayHost — 宿主统一托管的扩展弹层与通用只读轨迹抽屉宿主。
 *
 * 1. activeModal：桌面端居中弹窗 / 移动端适配弹层；
 * 2. activeDrawer：桌面端右侧滑出 Drawer / 移动端全屏层；
 * 3. activeTraceDrawer：按需懒加载挂载 ExtensionTraceDrawer 通用只读轨迹回放抽屉。
 */
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { XMarkIcon } from '@heroicons/vue/24/outline'
import {
    activeDrawer,
    activeModal,
    activeTraceDrawer,
} from '../../extensions/extension-registry'
import { hasOpenNativeDialog } from '../../extensions/host-capabilities'
import { useMediaPreview } from '../../composables/useMediaPreview'
import ExtensionViewHost from './ExtensionViewHost.vue'
import { useUiSettingsStore } from '../../stores/setting'

const ExtensionTraceDrawer = defineAsyncComponent(() => import('./ExtensionTraceDrawer.vue'))
const traceDrawerRef = ref<{ cleanup?: () => void } | null>(null)
const settings = useUiSettingsStore()
// Invalidate immediately, before the asynchronous manifest teardown or leave transition.
watch(() => [settings.activeGatewayId, settings.apiBaseUrl, settings.token], () => {
    activeTraceDrawer.value = null
    activeDrawer.value = null
}, { flush: 'sync' })

const onTraceDrawerBeforeLeave = () => {
    traceDrawerRef.value?.cleanup?.()
}

const { lightboxOpen, fileViewerOpen } = useMediaPreview()

const modalSizeClass = computed(() => {
    switch (activeModal.value?.size) {
        case 'sm': return 'max-w-sm'
        case 'md': return 'max-w-md'
        case 'xl': return 'max-w-4xl'
        default: return 'max-w-2xl'
    }
})

const drawerWidthClass = computed(() => {
    switch (activeDrawer.value?.width) {
        case 'md': return 'w-full sm:w-[420px]'
        case 'xl': return 'w-full sm:w-[760px]'
        default: return 'w-full sm:w-[560px]'
    }
})

const onGlobalKeydown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return
    // 让位给更高层级的原生 <dialog open>（如 ConfirmPlugin）或媒体预览/文件查看弹层；
    // hasOpenNativeDialog 含扩展 shadowRoot 穿探，避免与隔离挂载扩展内的 dialog 双重关闭
    if (hasOpenNativeDialog() || lightboxOpen.value || fileViewerOpen.value) return
    if (activeTraceDrawer.value) {
        activeTraceDrawer.value = null
        e.preventDefault()
        e.stopImmediatePropagation()
    } else if (activeModal.value) {
        activeModal.value = null
        e.preventDefault()
        e.stopImmediatePropagation()
    } else if (activeDrawer.value) {
        activeDrawer.value = null
        e.preventDefault()
        e.stopImmediatePropagation()
    }
}

onMounted(() => {
    document.addEventListener('keydown', onGlobalKeydown)
})

onBeforeUnmount(() => {
    document.removeEventListener('keydown', onGlobalKeydown)
})
</script>

<template>
    <!-- 1. 宿主托管 Modal（!z-[120] 覆盖 DaisyUI .modal 默认 999，确保层级低于 TraceDrawer/Lightbox） -->
    <div v-if="activeModal" class="modal modal-open !z-[120]">
        <div class="modal-box w-full max-h-[90vh] flex flex-col" :class="modalSizeClass">
            <div class="flex items-center justify-between gap-2 pb-3 border-b border-base-300 shrink-0">
                <h3 class="font-bold text-base truncate">{{ activeModal.title }}</h3>
                <button type="button" class="btn btn-ghost btn-xs btn-circle" @click="activeModal = null">
                    <XMarkIcon class="w-4 h-4" />
                </button>
            </div>
            <div class="flex-1 min-h-0 overflow-y-auto pt-3">
                <ExtensionViewHost
                    :key="`${activeModal.extensionId}:${activeModal.id}`"
                    :module="activeModal.view"
                    :extension-id="activeModal.extensionId"
                    :view-id="activeModal.id"
                    :view-props="activeModal.props"
                    :existing-scope-ref="activeModal.scopeRef"
                    :isolated="Boolean(activeModal.isolated)"
                    :from-global-view="Boolean(activeModal.fromGlobalView)"
                    :close-self="() => { activeModal = null }"
                />
            </div>
        </div>
        <div class="modal-backdrop" @click="activeModal = null"></div>
    </div>

    <!-- 2. 宿主托管右侧 Drawer（移动端自动全宽） -->
    <div v-if="activeDrawer" class="fixed inset-0 z-[115] flex justify-end">
        <div class="fixed inset-0 bg-black/40" @click="activeDrawer = null"></div>
        <div class="relative z-10 h-full bg-base-100 border-l border-base-300 shadow-2xl flex flex-col" :class="drawerWidthClass">
            <div class="flex items-center justify-between gap-2 px-4 py-3 border-b border-base-300 shrink-0">
                <h3 class="font-semibold text-base truncate">{{ activeDrawer.title }}</h3>
                <button type="button" class="btn btn-ghost btn-xs btn-circle" @click="activeDrawer = null">
                    <XMarkIcon class="w-4 h-4" />
                </button>
            </div>
            <div class="flex-1 min-h-0 overflow-y-auto p-4">
                <ExtensionViewHost
                    :key="`${activeDrawer.extensionId}:${activeDrawer.id}`"
                    :module="activeDrawer.view"
                    :extension-id="activeDrawer.extensionId"
                    :view-id="activeDrawer.id"
                    :view-props="activeDrawer.props"
                    :existing-scope-ref="activeDrawer.scopeRef"
                    :is-current="activeDrawer.isCurrent"
                    :isolated="Boolean(activeDrawer.isolated)"
                    :from-global-view="Boolean(activeDrawer.fromGlobalView)"
                    :close-self="() => { activeDrawer = null }"
                />
            </div>
        </div>
    </div>

    <!-- 3. 通用只读 TraceDrawer 原语（按需懒加载；桌面右侧滑出 / 移动端 85vh 底部半屏圆角弹出） -->
    <Transition
        enter-active-class="transition-opacity duration-200"
        leave-active-class="transition-opacity duration-200"
        enter-from-class="opacity-0"
        leave-to-class="opacity-0"
        @before-leave="onTraceDrawerBeforeLeave"
    >
        <ExtensionTraceDrawer
            v-if="activeTraceDrawer"
            ref="traceDrawerRef"
            :drawer="activeTraceDrawer"
            @close="activeTraceDrawer = null"
        />
    </Transition>
</template>
