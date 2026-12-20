<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
    side: 'left' | 'right'
    open: boolean
}>()

const dividerPath = computed(() =>
    props.side === 'left' ? 'M9 3.75v16.5' : 'M15 3.75v16.5'
)

const chevronPath = computed(() => {
    if (props.side === 'left') {
        return props.open ? 'M16.25 9 13.25 12l3 3' : 'M13.75 9 16.75 12l-3 3'
    }
    return props.open ? 'M7.75 9 10.75 12l-3 3' : 'M10.25 9 7.25 12l3 3'
})
</script>

<template>
    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor"
        aria-hidden="true" data-slot="icon">
        <rect x="3" y="3.75" width="18" height="16.5" rx="2.25" stroke-linecap="round" stroke-linejoin="round" />
        <path stroke-linecap="round" stroke-linejoin="round" :d="dividerPath" />
        <path stroke-linecap="round" stroke-linejoin="round" :d="chevronPath" />
    </svg>
</template>
