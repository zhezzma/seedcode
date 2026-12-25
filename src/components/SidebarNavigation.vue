<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useUiSettingsStore } from '../stores/setting'
import { useFloatingMenuDismiss } from '../composables/useFloatingMenuDismiss'
import type { SidebarNavigationEntry } from '../config/navigation'
import { initialSidebarPins, sidebarMenuPlacement, toggleSidebarPin } from '../utils/sidebar-navigation'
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
    // A mobile keyboard/zoom can shrink the visual viewport independently of the layout viewport.
    const viewport = window.visualViewport
    const placement = sidebarMenuPlacement(rect, {
        left: viewport?.offsetLeft ?? 0,
        top: viewport?.offsetTop ?? 0,
        width: viewport?.width ?? window.innerWidth,
        height: viewport?.height ?? window.innerHeight,
    }, panel.value ? panel.value.scrollHeight + 2 : undefined)
    position.value = {
        left: placement.left + 'px',
        top: placement.top + 'px',
        width: placement.width + 'px',
        maxHeight: placement.maxHeight + 'px',
    }
}
function closeMenu() { menuOpen.value = false }
function toggleMenu() {
    if (menuOpen.value) return closeMenu()
    updatePosition()
    menuOpen.value = true
    void nextTick(updatePosition)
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
watch([() => pinned.value.length, () => unpinned.value.length], () => {
    if (menuOpen.value) updatePosition()
}, { flush: 'post' })
watch([() => props.collapsed, () => route.fullPath, () => store.activeGatewayId], closeMenu)
</script>

<template>
    <nav class="shrink-0 px-3 flex flex-col gap-1" :aria-label="$t('sidebar.navigationLabel')">
        <!-- Even with many explicit pins the conversation list and More stay accessible. -->
        <div v-if="pinned.length" class="flex flex-col gap-1 max-h-[30vh] overflow-y-auto min-h-0">
            <SidebarNavRow v-for="entry in pinned" :key="entry.id" :entry="entry" pinned :collapsed="collapsed" hover-unpin
                @open="openEntry(entry)" @toggle="togglePin(entry.id)" />
        </div>
        <button ref="trigger" type="button" class="flex items-center gap-3 px-1 py-1.5 rounded-xl w-full text-left cursor-pointer hover:bg-base-300/80"
            :class="[collapsed && 'lg:justify-center', hiddenActive && 'bg-base-300']"
            :aria-label="$t('sidebar.navigationMore')" :title="$t('sidebar.navigationMore')"
            :aria-expanded="menuOpen" @click="toggleMenu">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"
                class="h-5 w-5 shrink-0" :class="hiddenActive ? 'text-primary' : 'text-base-content/65'">
                <circle cx="7" cy="7" r="3.1" />
                <circle cx="17" cy="7" r="3.1" />
                <circle cx="7" cy="17" r="3.1" />
                <circle cx="17" cy="17" r="3.1" />
            </svg>
            <span class="font-medium text-sm text-base-content/75" :class="collapsed && 'lg:hidden'">{{ $t('sidebar.navigationMore') }}</span>
        </button>
        <Teleport to="body">
            <div v-if="menuOpen" ref="panel" role="region" :aria-label="$t('sidebar.navigationMore')" @click.stop
                :style="position" class="fixed z-[160] rounded-xl border border-base-300 bg-base-100 p-1.5 shadow-xl overflow-y-auto">
                <SidebarNavRow v-for="entry in unpinned" :key="entry.id" :entry="entry" :pinned="false"
                    @open="openEntry(entry)" @toggle="togglePin(entry.id)" />
                <p v-if="!unpinned.length" class="px-3 py-2 text-xs text-base-content/55">{{ $t('sidebar.navigationAllPinned') }}</p>
            </div>
        </Teleport>
    </nav>
</template>
