<script setup lang="ts">
/**
 * 起始页面选择（设置页专用）。
 *
 * 不用原生 <select>：安卓 WebView 的原生弹层按触发器宽度排版，窄按钮会把
 * "上次使用的页面" 这类长选项挤成竖排，且各厂商系统表现不一、无法用 CSS 控制。
 * 这里改为应用内自绘菜单：传送至 body + fixed 定位，最小宽度与触发器对齐、
 * 选项单行显示，在桌面和触屏上表现一致。
 */
import { computed, nextTick, ref } from 'vue'
import { CheckIcon, ChevronDownIcon } from '@heroicons/vue/24/outline'
import { useFloatingMenuDismiss } from '../../composables/useFloatingMenuDismiss'

defineOptions({ inheritAttrs: false })
const props = defineProps<{
    options: Array<{ value: string; label: string }>
    modelValue: string
    /** 当前值不在 options 中时展示的占位（例如所选扩展已被移除）。 */
    unavailableLabel?: string
}>()
const emit = defineEmits<{ (e: 'update:modelValue', value: string): void }>()

const open = ref(false)
const triggerRef = ref<HTMLElement | null>(null)
const menuRef = ref<HTMLElement | null>(null)
const menuStyle = ref<Record<string, string>>({})

const currentLabel = computed(() =>
    props.options.find(page => page.value === props.modelValue)?.label ?? props.unavailableLabel ?? props.modelValue,
)

/** 紧贴触发器下方、左缘对齐；超出视口右侧时左移；下方放不下则改向上弹出。 */
const updatePosition = () => {
    const trigger = triggerRef.value, menu = menuRef.value
    if (!trigger || !menu) return
    const anchor = trigger.getBoundingClientRect()
    const margin = 8
    const width = Math.max(anchor.width, menu.scrollWidth)
    const left = Math.max(margin, Math.min(anchor.left, window.innerWidth - width - margin))
    const below = window.innerHeight - anchor.bottom - margin
    const style: Record<string, string> = {
        position: 'fixed',
        minWidth: `${Math.ceil(anchor.width)}px`,
        left: `${Math.round(left)}px`,
    }
    if (menu.scrollHeight <= below || below >= anchor.top - margin) {
        style.top = `${Math.round(anchor.bottom + 4)}px`
    } else {
        style.bottom = `${Math.round(window.innerHeight - anchor.top + 4)}px`
    }
    menuStyle.value = style
}

const toggle = async () => {
    if (open.value) {
        open.value = false
        return
    }
    open.value = true
    // 先以不可见状态挂载以量取真实尺寸，再定位并显示，避免闪动。
    menuStyle.value = { position: 'fixed', visibility: 'hidden' }
    await nextTick()
    updatePosition()
    menuStyle.value = { ...menuStyle.value, visibility: 'visible' }
}

const close = (restoreFocus = false) => {
    open.value = false
    if (restoreFocus) triggerRef.value?.focus()
}

const choose = (value: string) => {
    if (value !== props.modelValue) emit('update:modelValue', value)
    close(true)
}

useFloatingMenuDismiss(open, () => close(), {
    isInside: target => Boolean(triggerRef.value?.contains(target) || menuRef.value?.contains(target)),
    onViewportChange: () => { if (open.value) updatePosition() },
})
</script>

<template>
    <button ref="triggerRef" type="button" v-bind="$attrs" class="btn btn-sm btn-ghost gap-1 px-2 font-normal normal-case"
        aria-haspopup="listbox" :aria-expanded="open" @click="toggle" @keydown.down.prevent="toggle">
        <span class="max-w-[40vw] truncate sm:max-w-[16rem]">{{ currentLabel }}</span>
        <ChevronDownIcon class="h-4 w-4 shrink-0 text-base-content/60" :class="open ? 'rotate-180' : ''" />
    </button>
    <Teleport to="body">
        <ul v-if="open" ref="menuRef" role="listbox" :aria-label="typeof $attrs['aria-label'] === 'string' ? $attrs['aria-label'] : undefined" :style="menuStyle"
            class="menu z-[200] rounded-box border border-base-300 bg-base-100 p-1 shadow-xl">
            <li v-for="page in options" :key="page.value" role="option" :aria-selected="page.value === modelValue">
                <button type="button" class="whitespace-nowrap" @click="choose(page.value)">
                    <span class="truncate">{{ page.label }}</span>
                    <CheckIcon v-if="page.value === modelValue" class="h-4 w-4 shrink-0 text-primary" />
                </button>
            </li>
            <li v-if="!options.some(page => page.value === modelValue)" role="option" aria-selected="true" aria-disabled="true">
                <button type="button" class="whitespace-nowrap text-base-content/50" disabled>
                    <span class="truncate">{{ unavailableLabel ?? modelValue }}</span>
                    <CheckIcon class="h-4 w-4 shrink-0 text-primary" />
                </button>
            </li>
        </ul>
    </Teleport>
</template>
