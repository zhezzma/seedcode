<script setup lang="ts">
import type { SidebarNavigationEntry } from '../config/navigation'

defineProps<{ entry: SidebarNavigationEntry; pinned: boolean; collapsed?: boolean; hoverUnpin?: boolean }>()
defineEmits<{ open: []; toggle: [] }>()
</script>

<template>
    <div class="group flex shrink-0 items-center rounded-xl min-w-0 select-none hover:bg-base-300/80"
        :class="[entry.active && 'bg-base-300', collapsed && 'lg:justify-center']">
        <button type="button" class="flex flex-1 min-w-0 items-center gap-3 px-1 py-1.5 text-left cursor-pointer rounded-xl"
            :class="collapsed && 'lg:justify-center'" :title="entry.label" :aria-label="entry.label"
            :aria-current="entry.active ? 'page' : undefined" @click="$emit('open')">
            <span class="h-5 w-5 shrink-0 flex items-center justify-center transition-colors"
                :class="entry.active ? 'text-primary' : 'text-base-content/65 group-hover:text-base-content'">
                <span v-if="entry.iconSvg" class="h-5 w-5 flex items-center justify-center [&>svg]:w-5 [&>svg]:h-5" v-html="entry.iconSvg" />
                <component :is="entry.icon" v-else class="h-5 w-5" />
            </span>
            <span class="font-medium text-sm truncate"
                :class="[entry.active ? 'font-semibold' : 'text-base-content/75', collapsed && 'lg:hidden']">{{ entry.label }}</span>
        </button>
        <button type="button" class="shrink-0 grid place-items-center h-8 w-8 rounded-lg cursor-pointer hover:bg-base-300 text-base-content/50 hover:text-base-content"
            :class="[collapsed && 'lg:hidden', hoverUnpin && pinned && 'sidebar-unpin-on-hover']" :aria-pressed="pinned"
            :aria-label="$t(pinned ? 'sidebar.navigationUnpin' : 'sidebar.navigationPin', { label: entry.label })"
            :title="$t(pinned ? 'sidebar.navigationUnpin' : 'sidebar.navigationPin', { label: entry.label })"
            @click="$emit('toggle')">
            <svg viewBox="0 0 24 24" class="size-4" fill="none" stroke="currentColor" stroke-width="1.6"
                stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M8 3h8l-1 5 3 3v2h-5v7l-1 1-1-1v-7H6v-2l3-3-1-5z" :fill="pinned ? 'currentColor' : 'none'" />
                <path v-if="pinned" d="M4 4l16 16" class="stroke-[var(--app-sidebar-bg)]" stroke-width="3.5" />
                <path v-if="pinned" d="M4 4l16 16" />
            </svg>
        </button>
    </div>
</template>

<style scoped>
/* A touch device must never depend on hover, even with a wide viewport. */
@media (min-width: 1024px) and (hover: hover) and (pointer: fine) {
    .sidebar-unpin-on-hover {
        opacity: 0;
        transition: opacity 150ms ease;
    }
    .group:hover .sidebar-unpin-on-hover,
    .group:focus-within .sidebar-unpin-on-hover {
        opacity: 1;
    }
}
</style>
