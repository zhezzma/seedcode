<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { observeNativeModalOpen } from '../utils/dialog-registry'
import { useToast, type Toast, type ToastType } from '../composables/useToast'
import {
    CheckCircleIcon,
    XCircleIcon,
    InformationCircleIcon,
    ExclamationTriangleIcon,
    XMarkIcon
} from '@heroicons/vue/24/outline'

const { toasts, remove } = useToast()
const layer = ref<HTMLElement | null>(null)
const supportsPopover = typeof HTMLElement !== 'undefined'
    && typeof HTMLElement.prototype.showPopover === 'function'
    && typeof HTMLElement.prototype.hidePopover === 'function'
let stopObserving: (() => void) | undefined

// A manual popover shares the browser top layer with native modal dialogs.
// Newly admitted dialogs are placed above earlier top-layer entries, so promote
// an existing notification again after an admission. No modal or focus is moved.
function promote() {
    const element = layer.value
    if (!supportsPopover || !element?.isConnected) return
    if (element.matches(':popover-open')) element.hidePopover()
    element.showPopover()
}

function showWhenNeeded() {
    if (!supportsPopover || !layer.value?.isConnected || !toasts.value.length) return
    if (!layer.value.matches(':popover-open')) promote()
    stopObserving ??= observeNativeModalOpen(promote, layer.value.ownerDocument)
}

function afterLeave() {
    if (toasts.value.length || layer.value?.childElementCount) return
    stopObserving?.()
    stopObserving = undefined
    if (supportsPopover && layer.value?.matches(':popover-open')) layer.value.hidePopover()
}

onMounted(showWhenNeeded)
watch(() => toasts.value.length, showWhenNeeded, { flush: 'post' })
onBeforeUnmount(() => { stopObserving?.() })

const getAlertClass = (type: ToastType) => {
    switch (type) {
        case 'success': return 'alert-success text-white'
        case 'error': return 'alert-error text-white'
        case 'warning': return 'alert-warning text-white'
        case 'info': return 'alert-info text-white'
        default: return 'alert-info text-white'
    }
}

const getIcon = (type: ToastType) => {
    switch (type) {
        case 'success': return CheckCircleIcon
        case 'error': return XCircleIcon
        case 'warning': return ExclamationTriangleIcon
        case 'info': return InformationCircleIcon
        default: return InformationCircleIcon
    }
}

const handleToastClick = (toast: Toast) => {
    if (toast.onClick) {
        toast.onClick()
        remove(toast.id)
    }
}
</script>

<template>
    <Teleport to="body">
        <div ref="layer" class="host-toast-layer z-[9999] pointer-events-none" :popover="supportsPopover ? 'manual' : undefined">
            <TransitionGroup name="toast-fade" @after-leave="afterLeave">
                <div v-for="toast in toasts" :key="toast.id"
                    class="alert host-toast-card shadow-lg pointer-events-auto flex items-center p-3"
                    :class="[getAlertClass(toast.type), { 'cursor-pointer hover:opacity-90': toast.onClick }]"
                    @click="handleToastClick(toast)">
                    <component :is="getIcon(toast.type)" class="w-6 h-6 stroke-current shrink-0" />
                    <!-- 消息里常有路径 / URL / 报错等无空格长串：wrap-anywhere 让它在行满处断行（否则撑破限宽的 toast），min-w-0 允许 flex 子项收缩 -->
                    <span class="flex-1 min-w-0 text-sm font-medium wrap-anywhere">{{ toast.message }}</span>
                    <button @click.stop="remove(toast.id)" class="btn btn-ghost btn-sm btn-circle text-current">
                        <XMarkIcon class="w-5 h-5" />
                    </button>
                </div>
            </TransitionGroup>
        </div>
    </Teleport>
</template>

<style scoped>
/* Reset native popover UA inset, margin, border, background and overflow; keep
   exactly the former viewport-relative top-center notification placement. */
.host-toast-layer {
    position: fixed;
    inset: 1rem auto auto 50%;
    transform: translateX(-50%);
    width: max-content;
    max-width: calc(100vw - 2rem);
    margin: 0;
    padding: 0;
    border: 0;
    overflow: visible;
    background: transparent;
    color: inherit;
    display: flex;
    flex-direction: column;
    gap: .5rem;
}
.host-toast-layer[popover]:not(:popover-open) {
    display: none;
}
.host-toast-layer::backdrop {
    background: transparent;
    pointer-events: none;
}
.host-toast-card {
    min-width: min(300px, calc(100vw - 2rem));
    max-width: 100%;
}

.toast-fade-enter-active,
.toast-fade-leave-active {
    transition: opacity 0.3s ease, transform 0.3s ease;
}

.toast-fade-enter-from,
.toast-fade-leave-to {
    opacity: 0;
    transform: translateY(-20px);
}
</style>
