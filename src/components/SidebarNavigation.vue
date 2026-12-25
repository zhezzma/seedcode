<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { EllipsisHorizontalIcon } from '@heroicons/vue/24/outline'
import { useUiSettingsStore } from '../stores/setting'
import { useFloatingMenuDismiss } from '../composables/useFloatingMenuDismiss'
import type { SidebarNavigationEntry } from '../config/navigation'
import { initialSidebarPins, toggleSidebarPin } from '../utils/sidebar-navigation'
import SidebarNavRow from './SidebarNavRow.vue'

const props = defineProps<{ entries: SidebarNavigationEntry[]; collapsed: boolean }>()
const store = useUiSettingsStore()
const route = useRoute()

const pins = computed(() => store.sidebarNavigationPins ?? initialSidebarPins(props.entries))
const pinned = computed(() => {
    const byId = new Map(props.entries.map(entry => [entry.id, entry]))
    return pins.value.flatMap(id => {
        const entry = byId.get(id)
        return entry ? [entry] : []
    })
})
const unpinned = computed(() => props.entries.filter(entry => !pins.value.includes(entry.id)))
const hiddenActive = computed(() => unpinned.value.some(entry => entry.active))

function togglePin(id: string) {
    store.save({ sidebarNavigationPins: toggleSidebarPin(pins.value, id) })
}

const menuOpen = ref(false)
const trigger = ref<HTMLElement | null>(null)
const panel = ref<HTMLElement | null>(null)
const position = ref<Record<string, string>>({})

function updatePosition() {
    const rect = trigger.value?.getBoundingClientRect()
    if (!rect) return
    const margin = 8
    // A mobile keyboard/zoom can shrink the visual viewport independently of the layout viewport.
    const viewport = window.visualViewport
    const leftEdge = viewport?.offsetLeft ?? 0
    const topEdge = viewport?.offsetTop ?? 0
    const viewportWidth = viewport?.width ?? window.innerWidth
    const rightEdge = leftEdge + viewportWidth
    const bottomEdge = topEdge + (viewport?.height ?? window.innerHeight)
    const width = Math.max(0, Math.min(Math.max(rect.width, 236), viewportWidth - 2 * margin))
    const rail = props.collapsed && window.innerWidth >= 1024
    const left = rail ? rect.right + margin : rect.left
    const below = bottomEdge - Math.max(rect.bottom, topEdge) - 2 * margin
    const above = Math.min(rect.top, bottomEdge) - topEdge - 2 * margin
    const showAbove = !rail && below < 220 && above > below
    const top = rail
        ? Math.max(topEdge + margin, Math.min(rect.top, bottomEdge - 320))
        : Math.max(rect.bottom, topEdge) + margin
    position.value = {
        left: Math.max(leftEdge + margin, Math.min(left, rightEdge - width - margin)) + 'px',
        width: width + 'px',
        maxHeight: Math.max(0, Math.min(400, rail ? bottomEdge - top - margin : showAbove ? above : below)) + 'px',
        ...(showAbove
            ? { bottom: window.innerHeight - Math.min(rect.top, bottomEdge) + margin + 'px' }
            : { top: top + 'px' }),
    }
}
function closeMenu() { menuOpen.value = false }
function toggleMenu() {
    if (menuOpen.value) return closeMenu()
    updatePosition()
    menuOpen.value = true
}
function openEntry(entry: SidebarNavigationEntry) {
    closeMenu()
    entry.open()
}
useFloatingMenuDismiss(menuOpen, closeMenu, {
    isInside: target => Boolean(trigger.value?.contains(target) || panel.value?.contains(target)),
    onViewportChange: updatePosition,
})
watch(menuOpen, (open, _, onCleanup) => {
    if (!open) return
    const viewport = window.visualViewport
    // Space iframe clicks do not bubble to the host document.
    window.addEventListener('blur', closeMenu)
    viewport?.addEventListener('resize', updatePosition)
    viewport?.addEventListener('scroll', updatePosition)
    onCleanup(() => {
        window.removeEventListener('blur', closeMenu)
        viewport?.removeEventListener('resize', updatePosition)
        viewport?.removeEventListener('scroll', updatePosition)
    })
})
// Pin changes, including extension registration and removal, move the anchor.
watch(() => pinned.value.length, () => {
    if (menuOpen.value) updatePosition()
}, { flush: 'post' })
watch([() => props.collapsed, () => route.fullPath, () => store.activeGatewayId], closeMenu)
</script>

<template>
    <nav class="shrink-0 px-3 flex flex-col gap-1" :aria-label="$t('sidebar.navigationLabel')">
        <!-- Even with many explicit pins the conversation list and More stay accessible. -->
        <div v-if="pinned.length" class="flex flex-col gap-1 max-h-[30vh] overflow-y-auto min-h-0">
            <SidebarNavRow v-for="entry in pinned" :key="entry.id" :entry="entry" pinned :collapsed="collapsed"
                @open="openEntry(entry)" @toggle="togglePin(entry.id)" />
        </div>
        <button ref="trigger" type="button" class="flex items-center gap-3 px-1 py-1.5 rounded-xl w-full text-left cursor-pointer hover:bg-base-300/80"
            :class="[collapsed && 'lg:justify-center', hiddenActive && 'bg-base-300']"
            :aria-label="$t('sidebar.navigationMore')" :title="$t('sidebar.navigationMore')"
            :aria-expanded="menuOpen" @click="toggleMenu">
            <EllipsisHorizontalIcon class="h-5 w-5 shrink-0" :class="hiddenActive ? 'text-primary' : 'text-base-content/65'" />
            <span class="font-medium text-sm text-base-content/75" :class="collapsed && 'lg:hidden'">{{ $t('sidebar.navigationMore') }}</span>
        </button>
        <Teleport to="body">
            <div v-if="menuOpen" ref="panel" role="region" :aria-label="$t('sidebar.navigationMore')" @click.stop
                :style="position" class="fixed z-[160] rounded-xl border border-base-300 bg-base-100 p-1.5 shadow-xl overflow-y-auto">
                <div v-if="unpinned.length && pinned.length" class="px-2 pt-1 pb-1 text-xs text-base-content/50">{{ $t('sidebar.navigationOther') }}</div>
                <SidebarNavRow v-for="entry in unpinned" :key="entry.id" :entry="entry" :pinned="false"
                    @open="openEntry(entry)" @toggle="togglePin(entry.id)" />
                <div v-if="pinned.length" class="px-2 pt-2 pb-1 text-xs text-base-content/50" :class="unpinned.length > 0 && 'mt-1 border-t border-base-300'">{{ $t('sidebar.navigationPinned') }}</div>
                <SidebarNavRow v-for="entry in pinned" :key="entry.id" :entry="entry" pinned
                    @open="openEntry(entry)" @toggle="togglePin(entry.id)" />
            </div>
        </Teleport>
    </nav>
</template>
