<script setup lang="ts">
/**
 * VSCode 风格的可折叠 section：
 * - header 始终可见，点击 toggle；左侧 chevron + 标题 + 可选 count 徽章
 * - 可选 #actions slot：放右侧操作按钮（如 + 文件 / + 目录），与 toggle 按钮平级，
 *   点击不会触发 section 折叠/展开（不嵌在 toggle button 内，事件天然不冒泡）
 * - body 在 open 时固定高度（默认 240px）、内部独立滚动
 * - 可选 resizable：title 上方（区块顶边界）渲染拖动 handle，向上拖增大高度；拖动期间本地
 *   dragHeight 实时刷新，pointerup 才 emit 一次 resize（父组件持久化），
 *   与 WorkspacePanel 宽度 splitter 同模式；上限按父容器高度动态 clamp
 * - 视觉风格匹配 daisyUI 主题；header 用 base-200 底色与 panel 区分
 *
 * 父组件持有 open 状态（受控），方便持久化到 settings store。
 */
import { computed, ref, onUnmounted } from 'vue'
import { useElementSize } from '@vueuse/core'
import { ChevronRightIcon, ChevronDownIcon } from '@heroicons/vue/24/outline'

const props = withDefaults(defineProps<{
    title: string
    open: boolean
    /** 可选数量徽章（如提交数、文件数） */
    count?: number | null
    /** body 固定高度，单位 px。默认 240。 */
    maxHeight?: number
    /** 可选受控高度（px）：传入时优先于 maxHeight，配合 resizable 使用。 */
    height?: number | null
    /** 可拖动高度下限（px），默认 100；上限始终按父容器高度动态 clamp。 */
    minHeight?: number
    /** 开启后 body 顶部渲染拖动 handle，拖动调整高度，mouseup 时 emit resize。 */
    resizable?: boolean
    /** 折叠时保留内部树的组件实例与展开状态。 */
    keepMounted?: boolean
    /** Shared vertical budget supplied by the parent when multiple sections resize. */
    maxResizeHeight?: number
}>(), {
    count: null,
    maxHeight: 240,
    height: null,
    minHeight: 100,
    resizable: false,
    keepMounted: false,
})

const emit = defineEmits<{ toggle: [open: boolean]; resize: [height: number]; resizePreview: [height: number | null] }>()

// ── resizable 拖动 ─────────────────────────────────────────────
// 拖动期间用 dragHeight 驱动 UI（避免每帧 emit）；null 表示未在拖动。
const rootRef = ref<HTMLElement | null>(null)
const headerRef = ref<HTMLElement | null>(null)
const handleRef = ref<HTMLElement | null>(null)
const { height: headerHeight } = useElementSize(headerRef)
const { height: handleHeight } = useElementSize(handleRef)
const chromeHeight = computed(() => 1 + headerHeight.value + (props.resizable && props.open ? handleHeight.value : 0))
defineExpose({ chromeHeight })
const dragHeight = ref<number | null>(null)
let dragStartY = 0
let dragStartHeight = 0
let dragPointerId: number | null = null
/** 上方（RepoSelector + commit bar / 状态区）至少保留的空间。 */
const RESERVED_ABOVE = 160

const effectiveHeight = computed(() => dragHeight.value ?? props.height ?? props.maxHeight)
const bodyStyle = computed(() => ({ height: `${effectiveHeight.value}px` }))

/** 动态上限：父容器（tab 内容区）高度减去上方保留空间，避免把上面状态区完全挤没。
 *  父容器本身过矮（不足以容纳下限 + 保留空间）时以父容器为硬上限——
 *  下限不再优先于上限，避免溢出把状态区挤没；置不到父容器时不设限。 */
function clampHeight(h: number): number {
    if (props.maxResizeHeight !== undefined) return Math.max(0, Math.min(props.maxResizeHeight, Math.max(props.minHeight, h)))
    const parentH = rootRef.value?.parentElement?.clientHeight ?? 0
    if (parentH <= 0) return Math.max(props.minHeight, h)
    return Math.min(parentH, Math.max(props.minHeight, Math.min(parentH - RESERVED_ABOVE, h)))
}

function detachResizeListeners() {
    document.removeEventListener('pointermove', onPointerMove)
    document.removeEventListener('pointerup', onPointerUp)
    document.removeEventListener('pointercancel', onPointerCancel)
}

// pointer 事件（鼠标 + 触屏统一）：拖动开始才挂全局监听，结束即卸——不拖动的
// section（resizable=false / 未展开）零全局监听开销，也不会因错过 pointerup 悬挂
function onResizePointerDown(e: PointerEvent) {
    if (dragPointerId !== null || !e.isPrimary || e.button !== 0) return
    dragPointerId = e.pointerId
    dragStartY = e.clientY
    dragStartHeight = effectiveHeight.value
    dragHeight.value = dragStartHeight
    document.body.style.cursor = 'row-resize'
    document.addEventListener('pointermove', onPointerMove)
    document.addEventListener('pointerup', onPointerUp)
    document.addEventListener('pointercancel', onPointerCancel)
    // 捕获到 handle：拖动中移出窗口/快速甩动时 pointerup 也必达（否则悬挂拖动态）
    try { (e.currentTarget as HTMLElement)?.setPointerCapture?.(e.pointerId) } catch { /* 已释放时忽略 */ }
    e.preventDefault()
}
function onPointerMove(e: PointerEvent) {
    if (dragHeight.value === null || e.pointerId !== dragPointerId) return
    // handle 在区块顶部：鼠标/手指向上 → 高度增加
    dragHeight.value = clampHeight(dragStartHeight + (dragStartY - e.clientY))
    emit('resizePreview', dragHeight.value)
}
function onPointerUp(e: PointerEvent) {
    if (dragHeight.value === null || e.pointerId !== dragPointerId) return
    dragPointerId = null
    const h = dragHeight.value
    dragHeight.value = null
    document.body.style.cursor = ''
    detachResizeListeners()
    if (h !== dragStartHeight) emit('resize', h)
    emit('resizePreview', null)
}
function onPointerCancel(e: PointerEvent) {
    if (dragHeight.value === null || e.pointerId !== dragPointerId) return
    dragPointerId = null
    dragHeight.value = null
    document.body.style.cursor = ''
    detachResizeListeners()
    emit('resizePreview', null)
}

function onHeaderClick() {
    emit('toggle', !props.open)
}

onUnmounted(() => {
    // mid-drag 时组件被卸载（切 tab / 关面板）：残留监听与全局光标一并清理
    detachResizeListeners()
    document.body.style.cursor = ''
})
</script>

<template>
    <div ref="rootRef" class="border-t border-base-300 shrink-0">
        <!-- 拖动 handle：仅 resizable 且展开时显示；位于 title 上方（区块顶边界），
             向上拖增大 body 高度；pointer 事件鼠标/触屏统一，touch-none 阻止拖动时页面滚动 -->
        <div v-if="resizable && open" ref="handleRef"
            role="separator" aria-orientation="horizontal" :aria-label="title"
            class="h-2 flex items-center justify-center cursor-row-resize hover:bg-primary/40 transition-colors shrink-0 touch-none"
            :class="{ 'bg-primary/40': dragHeight !== null }" @pointerdown="onResizePointerDown">
            <span class="h-0.5 w-8 rounded-full bg-base-content/20 pointer-events-none" />
        </div>
        <!-- header：toggle button + 可选 actions slot 平级；统一 bg-base-200/50 看上去是一行 -->
        <div ref="headerRef" class="flex items-stretch bg-base-300/50">
            <button type="button"
                class="flex-1 flex items-center gap-1 px-2 py-1.5 hover:bg-base-300 text-xs font-semibold uppercase tracking-wide text-base-content/70 select-none"
                :aria-label="title" :aria-expanded="open" @click="onHeaderClick">
                <ChevronDownIcon v-if="open" class="h-3.5 w-3.5 shrink-0" />
                <ChevronRightIcon v-else class="h-3.5 w-3.5 shrink-0" />
                <span class="flex-1 text-left truncate">{{ title }}</span>
                <span v-if="count !== null && count > 0"
                    class="text-[10px] font-mono normal-case text-base-content/50 shrink-0">
                    {{ count }}
                </span>
            </button>
            <div v-if="$slots.actions" class="flex items-center gap-0.5 pr-1 shrink-0">
                <slot name="actions" />
            </div>
        </div>
        <div v-if="open || keepMounted" v-show="open" data-section-body class="overflow-y-auto" :style="bodyStyle">
            <slot />
        </div>
    </div>
</template>
