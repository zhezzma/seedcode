<script setup lang="ts">
/**
 * ExtensionOverlayHost — 宿主统一托管的扩展弹层与通用只读轨迹抽屉宿主。
 *
 * 1. activeModal：桌面端居中弹窗 / 移动端适配弹层；
 * 2. activeDrawer：桌面端右侧滑出 Drawer / 移动端全屏层；
 * 3. activeTraceDrawer：按需懒加载挂载 ExtensionTraceDrawer 通用只读轨迹回放抽屉。
 */
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { XMarkIcon } from '@heroicons/vue/24/outline'
import {
    activeDrawer,
    activeModal,
    activeTraceDrawer,
} from '../../extensions/extension-registry'
import { hasOpenNativeDialog } from '../../utils/dialog-registry'
import { NEW_SESSION_ROUTE_NAME } from '../../utils/route-helpers'
import { useMediaPreview } from '../../composables/useMediaPreview'
import { useWorkspaceViewer } from '../../composables/useWorkspaceViewer'
import { useChatState } from '../../composables/useChatState'
import ExtensionViewHost from './ExtensionViewHost.vue'
import SensitiveFormDialog from './SensitiveFormDialog.vue'
import { activeSensitiveForm, closeSensitiveForm } from '../../composables/extensions/sensitive-form'
import { useUiSettingsStore } from '../../stores/setting'

const ExtensionTraceDrawer = defineAsyncComponent(() => import('./ExtensionTraceDrawer.vue'))
const WorkspaceViewer = defineAsyncComponent(() => import('../workspace/WorkspaceViewer.vue'))
const WorkspaceContextMenu = defineAsyncComponent(() => import('../workspace/ContextMenu.vue'))
const traceDrawerRef = ref<{ cleanup?: () => void } | null>(null)
const route = useRoute()
const settings = useUiSettingsStore()
const chatState = useChatState()
const workspaceViewer = useWorkspaceViewer()
const isHomeRoute = computed(() => route.name === 'chat' || route.name === NEW_SESSION_ROUTE_NAME)
const hasExtensionOverlay = computed(() =>
    Boolean(activeTraceDrawer.value || activeModal.value || activeDrawer.value),
)
// Invalidate immediately, before the asynchronous manifest teardown or leave transition.
watch(() => [settings.activeGatewayId, settings.apiBaseUrl, settings.token], () => {
    activeTraceDrawer.value = null
    activeDrawer.value = null
    activeModal.value = null
    closeSensitiveForm()
}, { flush: 'sync' })

// 扩展弹层（TraceDrawer/Modal/Drawer）打开期间触发的文件查看/编辑提升至 z-[135]
// （位于 TraceDrawer z-[125] 之上、MediaPreviewOverlay z-[140] 之下）
watch(() => workspaceViewer.navigateSeq.value, () => {
    if (workspaceViewer.isActive.value && hasExtensionOverlay.value) {
        workspaceViewer.setElevated(true)
    }
}, { flush: 'sync' })

watch(hasExtensionOverlay, (open) => {
    if (!open) {
        if (!isHomeRoute.value && workspaceViewer.isActive.value) {
            workspaceViewer.close()
        } else {
            workspaceViewer.setElevated(false)
        }
    }
}, { flush: 'sync' })

const onTraceDrawerBeforeLeave = () => {
    traceDrawerRef.value?.cleanup?.()
}

const { lightboxOpen, fileViewerOpen } = useMediaPreview()

const fullModal = computed(() => activeModal.value?.size === 'full')
const fullViewportHeight = ref('100dvh')
watch(fullModal, (open, _previous, onCleanup) => {
    const viewport = window.visualViewport
    if (!open || !viewport) return
    const resize = () => { fullViewportHeight.value = `${viewport.height}px` }
    resize()
    viewport.addEventListener('resize', resize)
    onCleanup(() => viewport.removeEventListener('resize', resize))
})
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
    // 让位给更高层级的原生 <dialog open>（如 ConfirmPlugin）、媒体预览/文件查看弹层或提升态 WorkspaceViewer；
    // hasOpenNativeDialog 含扩展 shadowRoot 穿探，避免与隔离挂载扩展内的 dialog 双重关闭
    if (hasOpenNativeDialog() || lightboxOpen.value || fileViewerOpen.value || workspaceViewer.elevated.value) return
    if (activeSensitiveForm.value) {
        closeSensitiveForm()
        e.preventDefault()
        e.stopImmediatePropagation()
    } else if (activeTraceDrawer.value) {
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
        <div class="modal-box w-full max-h-[90vh] flex flex-col" :class="fullModal ? 'full-viewport-modal h-[90dvh] max-w-[95vw]' : modalSizeClass" :style="fullModal ? {'--full-viewport-height': fullViewportHeight} : undefined">
            <div class="modal-heading flex items-center justify-between gap-2 pb-3 border-b border-base-300 shrink-0">
                <h3 class="font-bold text-base truncate">{{ activeModal.title }}</h3>
                <button type="button" class="btn btn-ghost btn-xs btn-circle" @click="activeModal = null">
                    <XMarkIcon class="w-4 h-4" />
                </button>
            </div>
            <div class="modal-content flex-1 min-h-0 pt-3" :class="fullModal ? 'flex flex-col overflow-hidden' : 'overflow-y-auto'">
                <ExtensionViewHost
                    :class="fullModal ? 'flex-1 min-h-0 flex flex-col' : ''"
                    :key="`${activeModal.extensionId}:${activeModal.id}`"
                    :module="activeModal.view"
                    :extension-id="activeModal.extensionId"
                    :view-id="activeModal.id"
                    :view-props="activeModal.props"
                    :existing-scope-ref="activeModal.scopeRef"
                    :is-current="activeModal.isCurrent"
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
        <div class="fixed inset-0 app-backdrop" @click="activeDrawer = null"></div>
        <div class="relative z-10 h-full bg-base-100 border-l border-base-300 shadow-2xl flex flex-col" :class="drawerWidthClass" role="dialog" :aria-label="activeDrawer.title">
            <div v-if="!activeDrawer.hideHeader" class="flex items-center justify-between gap-2 px-4 py-3 border-b border-base-300 shrink-0">
                <h3 class="font-semibold text-base truncate">{{ activeDrawer.title }}</h3>
                <button type="button" class="btn btn-ghost btn-xs btn-circle" @click="activeDrawer = null">
                    <XMarkIcon class="w-4 h-4" />
                </button>
            </div>
            <!-- body 自身不垫 padding：扩展视图统一经 $attrs 拿到确定高度（与 WorkspacePanel / ExtensionRouteHostView / ExtensionPanelModal 约定一致），
                 由视图自管内边距与内部滚动；保留 overflow-y-auto 仅作为不自管滚动的简单视图的兜底。
                 契约：视图应为单个块级根节点；根节点若带 overflow-hidden 且不自管滚动，需自行加 shrink-0 以免被压扁裁切 -->
            <div class="flex-1 min-h-0 flex flex-col overflow-y-auto">
                <ExtensionViewHost
                    class="flex-1 min-h-0 flex flex-col"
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

    <!-- 4. 非 HomeView 路由上从扩展弹层（如 TraceDrawer）打开的文件查看/编辑层（z-[135]）。
         agentId 守卫：无选中 agent 时文件 API 无法归属，不渲染兜底层（agy 验收 P2）。 -->
    <WorkspaceViewer
        v-if="!isHomeRoute && workspaceViewer.isActive.value && workspaceViewer.elevated.value && chatState.agentsSelectedId"
        :agent-id="chatState.agentsSelectedId"
        :panel-visible="true"
        class="fixed inset-0 z-[135]"
    />
    <WorkspaceContextMenu
        v-if="!isHomeRoute && workspaceViewer.isActive.value && workspaceViewer.elevated.value && chatState.agentsSelectedId"
    />
    <SensitiveFormDialog v-if="activeSensitiveForm" :key="activeSensitiveForm.nonce" :prompt="activeSensitiveForm" />
</template>

<style scoped>
/* Full-size views own the complete content surface and header. */
.full-viewport-modal { padding:0; }
.full-viewport-modal > .modal-heading { padding:.75rem; }
/* A loading/failed extension may not have rendered a header. The host close
   control stays visible until the current mounted view is actually ready. */
.full-viewport-modal:has(> .modal-content > [data-seed-ext-ready="true"]) > .modal-heading { display:none; }
.full-viewport-modal > .modal-content { padding-top:0; }
@media (max-width:640px), (max-height:500px) {
    .full-viewport-modal { width:100%; max-width:100%; height:var(--full-viewport-height); max-height:var(--full-viewport-height); border-radius:0; align-self:start; padding:env(safe-area-inset-top) env(safe-area-inset-right) 0 env(safe-area-inset-left); }
}
</style>
